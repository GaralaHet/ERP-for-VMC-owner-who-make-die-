const express = require('express');
const session = require('express-session');
const bodyParser = require('body-parser');
const bcrypt = require('bcryptjs');
const XLSX = require('xlsx');
const path = require('path');
const crypto = require('crypto');
const { load, save, nextId } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

const DIE_PREFIXES = ['JBD', 'JBT', 'JBE', 'JBP', 'JBN', 'JBF', 'JBR', 'JBA', 'JBO', 'JBC', 'DDC', 'BDC'];

const ROLE_PERMISSIONS = {
  admin: ['*'],
  designer: ['orders:read', 'orders:write', 'dies:read', 'dies:write', 'parts:read', 'parts:write', 'bom:read', 'bom:write', 'masters:read', 'masters:write', 'users:read'],
  operator: ['dies:read', 'parts:read', 'logs:read', 'logs:write', 'pauses:write'],
  account: ['orders:read', 'orders:write', 'bill:read', 'bill:write', 'bom:read'],
  'project manager': ['orders:read', 'dies:read', 'parts:read', 'bom:read', 'logs:read']
};

const COLLECTION_PERMS = {
  users: 'users',
  machines: 'masters',
  masterParts: 'masters',
  dies: 'dies',
  parts: 'parts',
  logs: 'logs',
  pauses: 'logs',
  materials: 'masters',
  orders: 'orders',
  customers: 'orders',
  bom: 'bom',
  shapeFormulas: 'masters',
  suppliers: 'masters'
};

app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.use(session({
  secret: process.env.SESSION_SECRET || 'molding-factory-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'strict',
    secure: process.env.COOKIE_SECURE === 'true'
  }
}));

app.use('/public', express.static(path.join(__dirname, 'public')));

const ipBucket = new Map();
function rateLimit(req, res, next) {
  const now = Date.now();
  const key = `${req.ip}:${req.path}`;
  const item = ipBucket.get(key) || { count: 0, resetAt: now + 60_000 };
  if (now > item.resetAt) {
    item.count = 0;
    item.resetAt = now + 60_000;
  }
  item.count += 1;
  ipBucket.set(key, item);
  if (item.count > 240) return res.status(429).json({ error: 'Too many requests' });
  next();
}

app.use(rateLimit);

function canonical(input) {
  return String(input || '').trim().toLowerCase();
}

function hashPassword(rawPassword) {
  return bcrypt.hashSync(canonical(rawPassword), 10);
}

function passwordMatches(user, rawPassword) {
  const incoming = canonical(rawPassword);
  const plain = canonical(user.passwordPlain);
  if (plain && plain === incoming) return true;
  if (!user.passwordHash) return false;
  return bcrypt.compareSync(incoming, user.passwordHash);
}

function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  const datePart = d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const timePart = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
  return `${datePart}, ${timePart}`;
}

function formatDuration(sec) {
  const total = Math.max(0, Number(sec) || 0);
  const hr = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  return `${hr} hr ${min} min`;
}

function hasPermission(role, permission) {
  const rolePerms = ROLE_PERMISSIONS[canonical(role)] || [];
  return rolePerms.includes('*') || rolePerms.includes(permission);
}

function authRequired(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: 'Authentication required' });
  next();
}

function csrfGuard(req, res, next) {
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(24).toString('hex');
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path === '/api/login') return next();
  const token = req.headers['x-csrf-token'];
  if (!token || token !== req.session.csrfToken) return res.status(403).json({ error: 'Invalid CSRF token' });
  next();
}

app.use(csrfGuard);

function requirePermission(domain, action) {
  return (req, res, next) => {
    const user = req.session.user;
    const role = user?.role;
    if (!user) return res.status(401).json({ error: 'Authentication required' });
    const perm = `${domain}:${action}`;
    if (!hasPermission(role, perm)) return res.status(403).json({ error: 'Permission denied' });
    next();
  };
}

function safeNumber(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizeInput(value) {
  if (Array.isArray(value)) return value.map(sanitizeInput);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  Object.keys(value).forEach(key => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    out[key] = sanitizeInput(value[key]);
  });
  return out;
}

function assignSafe(target, source) {
  if (!source || typeof source !== 'object') return target;
  Object.keys(source).forEach(key => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    target[key] = source[key];
  });
  return target;
}

function replaceCaseInsensitive(str, find, replaceWith) {
  const src = String(str || '');
  const target = String(find || '');
  if (!target) return src;
  const idx = src.toUpperCase().indexOf(target.toUpperCase());
  if (idx < 0) return src;
  return `${src.slice(0, idx)}${replaceWith}${src.slice(idx + target.length)}`;
}

function evaluateFormula(equation, values) {
  const eq = String(equation || '').trim();
  if (!eq) return 0;
  if (!/^[0-9+\-*/().\sA-Za-z_]+$/.test(eq)) throw new Error('Invalid formula characters');
  if (/[^A-Za-z_](?:process|global|require|Function|eval|constructor)[^A-Za-z_]/i.test(` ${eq} `)) throw new Error('Invalid formula token');
  const fn = new Function('L', 'W', 'H', 'D', 'PI', `return (${eq});`);
  const out = fn(values.L, values.W, values.H, values.D, Math.PI);
  return safeNumber(out, 0);
}

function getVolumeMm3(line, data) {
  const shape = String(line.shape || 'cube').toLowerCase();
  const L = safeNumber(line.length);
  const W = safeNumber(line.width);
  const H = safeNumber(line.height);
  const D = safeNumber(line.diameter);

  if (shape === 'cube') return L * W * H;
  if (shape === 'round') return Math.PI * Math.pow(D / 2, 2) * H;
  if (shape === 'count') return 0;

  const formula = (data.shapeFormulas || []).find(x => x.id === Number(line.shapeFormulaId) || canonical(x.name) === canonical(shape));
  if (!formula) return 0;
  return evaluateFormula(formula.equation, { L, W, H, D });
}

function computeBomLine(line, data) {
  const shape = String(line.shape || 'cube').toLowerCase();
  const qty = safeNumber(line.qty, 1);
  const rate = safeNumber(line.rate, 0);
  const material = (data.materials || []).find(m => m.id === Number(line.materialId));
  const density = safeNumber(material?.density, 0);

  if (shape === 'count') {
    line.weightKg = 0;
    line.cost = qty * rate;
    return line;
  }

  const volumeMm3 = getVolumeMm3(line, data);
  const weightKg = ((volumeMm3 / 1000) * density) / 1000;
  line.weightKg = Number(weightKg.toFixed(4));
  line.cost = Number((line.weightKg * rate).toFixed(2));
  return line;
}

function applyDieCode(baseCode, dieCode) {
  const input = String(baseCode || '').trim();
  if (!input) return '';
  const diePrefixMatch = String(dieCode || '').trim().match(/^([A-Za-z]+)\d+$/);
  const prefixPattern = diePrefixMatch ? `${diePrefixMatch[1]}0` : 'JBD0';
  if (input.toUpperCase().includes(prefixPattern.toUpperCase())) return replaceCaseInsensitive(input, prefixPattern, dieCode);
  if (input.toUpperCase().includes('JBD0')) return replaceCaseInsensitive(input, 'JBD0', dieCode);
  return `${input}-${dieCode}`;
}

function getPauseSeconds(data, logId, endIso) {
  const endTs = new Date(endIso).getTime();
  return (data.pauses || []).filter(p => Number(p.logId) === Number(logId)).reduce((sum, p) => {
    const start = new Date(p.pauseTime).getTime();
    const end = p.resumeTime ? new Date(p.resumeTime).getTime() : endTs;
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) return sum;
    return sum + (end - start) / 1000;
  }, 0);
}

function calcDieOrderStatus(order) {
  if (order.status) return order.status;
  if (!order.dieNo) return 'Received';
  return 'Die created';
}

app.get('/login', rateLimit, (req, res) => res.redirect('/public/login.html'));
app.get('/', rateLimit, (req, res) => {
  if (!req.session.user) return res.redirect('/login');
  return res.redirect('/public/app.html');
});

app.post('/api/login', (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const username = canonical(body.username);
  const password = body.password;

  const user = (data.users || []).find(u => canonical(u.username) === username);
  if (!user || !passwordMatches(user, password)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  req.session.user = { id: user.id, username: user.username, role: user.role, name: user.name };
  res.json({ ok: true, user: req.session.user });
});

app.post('/api/logout', authRequired, (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

app.get('/api/session', (req, res) => {
  if (!req.session.user) return res.json({ authenticated: false });
  if (!req.session.csrfToken) req.session.csrfToken = crypto.randomBytes(24).toString('hex');
  res.json({ authenticated: true, user: req.session.user, csrfToken: req.session.csrfToken });
});

app.get('/api/constants', authRequired, (req, res) => {
  res.json({ diePrefixes: DIE_PREFIXES, rolePermissions: ROLE_PERMISSIONS });
});

app.get('/api/dies/suggest/:prefix', authRequired, requirePermission('orders', 'write'), (req, res) => {
  const prefix = String(req.params.prefix || '').toUpperCase();
  if (!DIE_PREFIXES.includes(prefix)) return res.status(400).json({ error: 'Invalid prefix' });
  const data = load();
  let max = 0;
  (data.dies || []).forEach(d => {
    const code = String(d.code || '').toUpperCase();
    if (!code.startsWith(prefix)) return;
    const suffix = code.slice(prefix.length);
    if (/^\d+$/.test(suffix)) max = Math.max(max, Number(suffix));
  });
  res.json({ suggestion: `${prefix}${max + 1}` });
});

app.get('/api/dies/operator', authRequired, requirePermission('dies', 'read'), (req, res) => {
  const data = load();
  const dies = [...(data.dies || [])].sort((a, b) => {
    if (!!a.urgent !== !!b.urgent) return a.urgent ? -1 : 1;
    return new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime();
  });
  res.json(dies);
});

app.get('/api/dies/:id/detail', authRequired, requirePermission('dies', 'read'), (req, res) => {
  const data = load();
  const dieId = Number(req.params.id);
  const die = (data.dies || []).find(d => d.id === dieId);
  if (!die) return res.status(404).json({ error: 'Die not found' });

  const parts = (data.parts || []).filter(p => p.dieId === dieId).map(p => {
    const partLogs = (data.logs || []).filter(l => l.partId === p.id);
    return { ...p, logs: partLogs };
  });
  res.json({ die, parts });
});

app.post('/api/orders/:id/create-die', authRequired, requirePermission('orders', 'write'), (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const orderId = Number(req.params.id);
  const order = (data.orders || []).find(o => o.id === orderId);
  if (!order) return res.status(404).json({ error: 'Order not found' });

  const dieCode = String(body.dieCode || '').trim();
  if (!dieCode) return res.status(400).json({ error: 'Die code required' });

  order.dieNo = dieCode;
  order.status = 'Die created';

  const die = {
    id: nextId(data.dies),
    orderId,
    code: dieCode,
    name: body.dieName || order.dieName || 'Untitled Die',
    company: order.company,
    qty: order.qty,
    note: body.note || order.note || '',
    urgent: !!body.urgent,
    createdAt: new Date().toISOString()
  };
  data.dies.push(die);

  const parts = Array.isArray(body.parts) ? body.parts : [];
  parts.forEach(p => {
    const code = applyDieCode(p.code || p.name || 'PART', dieCode);
    data.parts.push({
      id: nextId(data.parts),
      dieId: die.id,
      bomId: null,
      masterPartId: p.masterPartId || null,
      name: p.name || '',
      code,
      size: p.size || '',
      isComplete: false
    });
  });

  save(data);
  res.json({ ok: true, order, die });
});

app.post('/api/logs/start', authRequired, requirePermission('logs', 'write'), (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const partId = Number(body.partId);
  const startTime = body.startTime || new Date().toISOString();

  const log = {
    id: nextId(data.logs),
    partId,
    setupNumber: body.setupNumber || '',
    machineNo: body.machineNo || '',
    operatorId: req.session.user.id,
    operatorName: req.session.user.name,
    status: 'running',
    startTime,
    endTime: null,
    totalSeconds: 0
  };
  data.logs.push(log);
  save(data);
  res.json(log);
});

app.post('/api/logs/:id/pause', authRequired, requirePermission('pauses', 'write'), (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const logId = Number(req.params.id);
  const log = (data.logs || []).find(l => l.id === logId);
  if (!log) return res.status(404).json({ error: 'Log not found' });
  if (log.status === 'done') return res.status(400).json({ error: 'Cannot pause completed log' });

  const pause = {
    id: nextId(data.pauses),
    logId,
    pauseTime: body.pauseTime || new Date().toISOString(),
    resumeTime: null,
    reason: body.reason || ''
  };
  data.pauses.push(pause);
  log.status = 'paused';
  save(data);
  res.json(pause);
});

app.post('/api/logs/:id/resume/:pauseId', authRequired, requirePermission('pauses', 'write'), (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const log = (data.logs || []).find(l => l.id === Number(req.params.id));
  const pause = (data.pauses || []).find(p => p.id === Number(req.params.pauseId) && p.logId === Number(req.params.id));
  if (!log || !pause) return res.status(404).json({ error: 'Log/pause not found' });
  pause.resumeTime = body.resumeTime || new Date().toISOString();
  log.status = 'running';
  save(data);
  res.json({ ok: true, pause, log });
});

app.post('/api/logs/:id/stop', authRequired, requirePermission('logs', 'write'), (req, res) => {
  const data = load();
  const body = sanitizeInput(req.body);
  const log = (data.logs || []).find(l => l.id === Number(req.params.id));
  if (!log) return res.status(404).json({ error: 'Log not found' });

  const endTime = body.endTime || new Date().toISOString();
  const startTs = new Date(log.startTime).getTime();
  const endTs = new Date(endTime).getTime();
  if (endTs < startTs) return res.status(400).json({ error: 'End time cannot be earlier than start time' });

  const total = (endTs - startTs) / 1000;
  const paused = getPauseSeconds(data, log.id, endTime);
  log.endTime = endTime;
  log.totalSeconds = Math.max(0, Math.round(total - paused));
  log.status = 'done';

  save(data);
  res.json(log);
});

app.post('/api/bom/calculate', authRequired, requirePermission('bom', 'write'), (req, res) => {
  const data = load();
  const line = computeBomLine(sanitizeInput(req.body), data);
  res.json(line);
});

app.get('/api/orders/:id/total-material-cost', authRequired, requirePermission('bom', 'read'), (req, res) => {
  const data = load();
  const orderId = Number(req.params.id);
  const total = (data.bom || []).filter(x => x.orderId === orderId).reduce((s, x) => s + safeNumber(x.cost), 0);
  res.json({ total: Number(total.toFixed(2)) });
});

app.get('/api/export/orders.xlsx', authRequired, requirePermission('orders', 'read'), (req, res) => {
  const data = load();
  const wb = XLSX.utils.book_new();
  const mainRows = [[
    'Sr No', 'Order No', 'Company', 'Die Name', 'Die No', 'Order Date', 'Expected Date', 'Qty', 'Status', 'Bill Status', 'Note'
  ]];

  (data.orders || []).forEach((o, idx) => {
    mainRows.push([
      idx + 1,
      o.orderNo || '',
      o.company || '',
      o.dieName || '',
      o.dieNo || '',
      o.orderDate || '',
      o.expectedDate || '',
      o.qty || '',
      o.status || calcDieOrderStatus(o),
      o.billStatus || 'pending',
      o.note || ''
    ]);
  });

  const mainWs = XLSX.utils.aoa_to_sheet(mainRows);

  (data.orders || []).forEach((o, idx) => {
    const sr = idx + 1;
    const sheetName = `ORDER_${sr}`;
    const lines = (data.bom || []).filter(b => Number(b.orderId) === Number(o.id));
    const detailRows = [['GO BACK'], [], ['Part ID', 'Shape', 'Material', 'Qty', 'Weight Kg', 'Rate', 'Cost', 'Supplier']];
    lines.forEach(line => {
      const material = (data.materials || []).find(m => m.id === Number(line.materialId));
      const supplier = (data.suppliers || []).find(s => s.id === Number(line.supplierId));
      detailRows.push([
        line.partId || '',
        line.shape || '',
        material?.name || '',
        line.qty || '',
        line.weightKg || '',
        line.rate || '',
        line.cost || '',
        supplier?.name || line.supplier || ''
      ]);
    });
    const dws = XLSX.utils.aoa_to_sheet(detailRows);
    dws['A1'].l = { Target: `#'MAIN'!A1` };
    XLSX.utils.book_append_sheet(wb, dws, sheetName);

    const cell = `A${sr + 1}`;
    if (mainWs[cell]) mainWs[cell].l = { Target: `#'${sheetName}'!A1` };
  });

  XLSX.utils.book_append_sheet(wb, mainWs, 'MAIN');

  const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="01_ORDER_LIST.xlsx"');
  res.send(out);
});

app.get('/api/export/machining.xlsx', authRequired, requirePermission('logs', 'read'), (req, res) => {
  const data = load();
  const rows = [['Log ID', 'Part ID', 'Machine', 'Operator', 'Start', 'End', 'Status', 'Duration']];
  (data.logs || []).forEach(log => {
    rows.push([
      log.id,
      log.partId,
      log.machineNo || '',
      log.operatorName || '',
      formatDateTime(log.startTime),
      formatDateTime(log.endTime),
      log.status,
      formatDuration(log.totalSeconds)
    ]);
  });

  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Machining Log');
  const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="machining-log.xlsx"');
  res.send(out);
});

app.get('/api/:collection', authRequired, (req, res) => {
  const collection = req.params.collection;
  const domain = COLLECTION_PERMS[collection];
  if (!domain) return res.status(404).json({ error: 'Unknown collection' });
  if (!hasPermission(req.session.user.role, `${domain}:read`)) return res.status(403).json({ error: 'Permission denied' });

  const data = load();
  let out = data[collection] || [];

  if (collection === 'orders') {
    out = out.map(o => ({ ...o, status: calcDieOrderStatus(o), billStatus: o.billStatus || 'pending' }));
  }

  if (collection === 'users') {
    out = out.map(u => ({
      ...u,
      passwordPlain: u.passwordPlain || 'Reset Password',
      needsReset: !u.passwordPlain || !u.passwordHash
    }));
  }

  res.json(out);
});

app.post('/api/:collection', authRequired, (req, res) => {
  const collection = req.params.collection;
  const domain = COLLECTION_PERMS[collection];
  if (!domain) return res.status(404).json({ error: 'Unknown collection' });
  if (!hasPermission(req.session.user.role, `${domain}:write`)) return res.status(403).json({ error: 'Permission denied' });

  const data = load();
  const body = sanitizeInput(req.body);
  const payload = assignSafe({}, body);
  payload.id = nextId(data[collection] || []);

  if (collection === 'users') {
    if (!payload.passwordPlain) return res.status(400).json({ error: 'Password required' });
    payload.passwordHash = hashPassword(payload.passwordPlain);
  }

  if (collection === 'orders') {
    payload.createdAt = payload.createdAt || new Date().toISOString();
    payload.status = payload.status || 'Received';
    payload.billStatus = payload.billStatus || 'pending';
  }

  if (collection === 'dies') {
    payload.createdAt = payload.createdAt || new Date().toISOString();
  }

  if (collection === 'bom') {
    computeBomLine(payload, data);
  }

  if (collection === 'parts' && payload.code && payload.dieId) {
    const die = (data.dies || []).find(d => d.id === Number(payload.dieId));
    if (die) payload.code = applyDieCode(payload.code, die.code);
  }

  data[collection].push(payload);
  save(data);
  res.status(201).json(payload);
});

app.put('/api/:collection/:id', authRequired, (req, res) => {
  const collection = req.params.collection;
  const domain = COLLECTION_PERMS[collection];
  if (!domain) return res.status(404).json({ error: 'Unknown collection' });
  if (!hasPermission(req.session.user.role, `${domain}:write`)) return res.status(403).json({ error: 'Permission denied' });

  const data = load();
  const body = sanitizeInput(req.body);
  const arr = data[collection] || [];
  const id = Number(req.params.id);
  const idx = arr.findIndex(x => Number(x.id) === id);
  if (idx === -1) return res.status(404).json({ error: 'Record not found' });

  const updated = arr[idx];
  assignSafe(updated, body);
  updated.id = id;

  if (collection === 'users' && body.passwordPlain) {
    updated.passwordHash = hashPassword(body.passwordPlain);
  }

  if (collection === 'orders') {
    updated.status = updated.status || 'Received';
    updated.billStatus = updated.billStatus || 'pending';
    if (updated.status === 'Completed' && !updated.completedDate) {
      updated.completedDate = new Date().toISOString().slice(0, 10);
    }
    if (updated.status !== 'Completed') {
      updated.completedDate = '';
    }
  }

  if (collection === 'bom') {
    computeBomLine(updated, data);
  }

  if (collection === 'parts' && body.code) {
    const die = (data.dies || []).find(d => d.id === Number(updated.dieId));
    if (die) updated.code = applyDieCode(body.code, die.code);
  }

  save(data);
  res.json(updated);
});

app.delete('/api/:collection/:id', authRequired, (req, res) => {
  const collection = req.params.collection;
  const domain = COLLECTION_PERMS[collection];
  if (!domain) return res.status(404).json({ error: 'Unknown collection' });
  if (!hasPermission(req.session.user.role, `${domain}:write`)) return res.status(403).json({ error: 'Permission denied' });

  const data = load();
  const arr = data[collection] || [];
  const id = Number(req.params.id);
  const idx = arr.findIndex(x => Number(x.id) === id);
  if (idx === -1) return res.status(404).json({ error: 'Record not found' });

  if (collection === 'users') {
    const target = arr[idx];
    if (target.id === req.session.user.id) return res.status(400).json({ error: 'Admin cannot delete own account' });
    if (canonical(target.role) === 'admin') {
      const admins = arr.filter(u => canonical(u.role) === 'admin');
      if (admins.length <= 1) return res.status(400).json({ error: 'Cannot delete last admin' });
    }
  }

  const [deleted] = arr.splice(idx, 1);
  save(data);
  res.json({ ok: true, deleted });
});

app.listen(PORT, () => {
  console.log(`Molding Factory App running on http://localhost:${PORT}`);
});
