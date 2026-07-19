let state = { user: null, tab: 'dies' };
let csrfToken = '';

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (csrfToken && options.method && options.method !== 'GET') headers['x-csrf-token'] = csrfToken;
  const r = await fetch(url, { ...options, headers });
  if (r.status === 401) return (location.href = '/login');
  if (!r.ok) throw new Error((await r.json()).error || 'Request failed');
  return r.json();
}

function can(role, groups) {
  const r = (role || '').toLowerCase();
  if (r === 'admin') return true;
  return groups.includes(r);
}

function tabsForRole(role) {
  const tabs = [{ key: 'dies', label: 'Die List' }];
  if (can(role, ['designer', 'account', 'project manager'])) tabs.unshift({ key: 'orders', label: 'Orders' });
  if (can(role, ['designer', 'project manager'])) tabs.push({ key: 'manage-dies', label: 'Add Die' });
  if (can(role, ['account'])) tabs.push({ key: 'bill', label: 'Bill Pending' });
  if ((role || '').toLowerCase() === 'admin') tabs.push({ key: 'admin', label: 'Admin' });
  return tabs;
}

async function loadSession() {
  const s = await api('/api/session');
  if (!s.authenticated) return (location.href = '/login');
  state.user = s.user;
  csrfToken = s.csrfToken || '';
  document.getElementById('who').textContent = `${s.user.name || s.user.username} (${s.user.role})`;
}

function renderTabs() {
  const tabs = tabsForRole(state.user.role);
  const box = document.getElementById('tabs');
  box.innerHTML = '';
  tabs.forEach(t => {
    const b = document.createElement('button');
    b.textContent = t.label;
    b.onclick = () => { state.tab = t.key; render(); };
    box.appendChild(b);
  });
  if (!tabs.some(t => t.key === state.tab)) state.tab = tabs[0].key;
}

async function renderDies() {
  const dies = await api('/api/dies/operator');
  const rows = dies.map(d => `<tr><td class="${d.urgent ? 'urgent' : ''}">${d.code || ''}</td><td>${d.name || ''}</td><td>${d.company || ''}</td><td>${d.urgent ? 'Yes' : 'No'}</td></tr>`).join('');
  return `<div class="card"><h3>Die List</h3><div class="table"><table><tr><th>Code</th><th>Name</th><th>Company</th><th>Urgent</th></tr>${rows}</table></div></div>`;
}

async function renderOrders() {
  const [orders, customers] = await Promise.all([api('/api/orders'), api('/api/customers')]);
  const rows = orders.map(o => `<tr><td>${o.orderNo || ''}</td><td>${o.company || ''}</td><td>${o.dieName || ''}</td><td>${o.dieNo || ''}</td><td>${o.status || ''}</td><td>${o.billStatus || ''}</td></tr>`).join('');
  return `<div class="card"><h3>Order Received</h3>
    <form id="orderForm" class="flex">
      <input name="orderNo" placeholder="Order No" required />
      <input name="dieName" placeholder="Die Name" required />
      <select name="company">${customers.map(c => `<option value="${c.name}">${c.name}</option>`).join('')}<option value="">-- New customer below --</option></select>
      <input name="newCustomer" placeholder="New customer name" />
      <input type="date" name="orderDate" required />
      <input type="date" name="expectedDate" required />
      <input name="qty" type="number" placeholder="Qty" required />
      <button type="submit">Save</button>
    </form>
  </div>
  <div class="card"><h3>Order List</h3><a href="/api/export/orders.xlsx">Excel Download</a><div class="table"><table><tr><th>Order</th><th>Company</th><th>Die</th><th>Die No</th><th>Status</th><th>Bill</th></tr>${rows}</table></div></div>`;
}

async function renderManageDies() {
  const [orders, parts, constants] = await Promise.all([api('/api/orders'), api('/api/masterParts'), api('/api/constants')]);
  const pending = orders.filter(o => !o.dieNo);
  return `<div class="card"><h3>Die No Create</h3>
    <form id="dieCreateForm" class="flex">
      <select name="orderId" required>${pending.map(o => `<option value="${o.id}">${o.orderNo || o.id} - ${o.dieName || ''}</option>`).join('')}</select>
      <select name="prefix" id="prefixSel">${constants.diePrefixes.map(p => `<option>${p}</option>`).join('')}</select>
      <input name="dieCode" id="dieCode" placeholder="Die Code" required />
      <button type="button" id="suggestBtn">Suggest</button>
      <input name="dieName" placeholder="Die Name" />
      <label><input type="checkbox" name="urgent" /> Urgent</label>
      <button type="submit">Create Die</button>
    </form>
    <small>Part templates are added from master parts automatically.</small>
  </div>
  <div class="card"><h3>Master Parts</h3>${parts.map(p => `<div>${p.code || ''} - ${p.name || ''}</div>`).join('')}</div>`;
}

async function renderBillPending() {
  const orders = await api('/api/orders');
  const pending = orders.filter(o => o.billStatus === 'pending');
  return `<div class="card"><h3>Bill Pending</h3><div class="table"><table><tr><th>Order</th><th>Company</th><th>Action</th></tr>${pending.map(o => `<tr><td>${o.orderNo || ''}</td><td>${o.company || ''}</td><td><button data-pay="${o.id}">Mark Paid</button></td></tr>`).join('')}</table></div></div>`;
}

async function renderAdmin() {
  const [users, machines, materials, suppliers] = await Promise.all([api('/api/users'), api('/api/machines'), api('/api/materials'), api('/api/suppliers')]);
  return `<div class="card"><h3>Create User</h3><form id="userForm" class="flex">
    <input name="name" placeholder="Name" required />
    <input name="username" placeholder="Username" required />
    <input name="passwordPlain" placeholder="Password" required />
    <input name="role" placeholder="Role" required />
    <button type="submit">Create</button>
  </form></div>
  <div class="card"><h3>All Users</h3><div class="table"><table><tr><th>Name</th><th>Username</th><th>Role</th><th>Password</th></tr>${users.map(u => `<tr><td>${u.name || ''}</td><td>${u.username || ''}</td><td>${u.role || ''}</td><td>${u.passwordPlain || 'Reset Password'}</td></tr>`).join('')}</table></div></div>
  <div class="card"><h3>Machines</h3>${machines.map(m => `<div>${m.name} (${m.type})</div>`).join('')}</div>
  <div class="card"><h3>Materials</h3>${materials.map(m => `<div>${m.name} - ${m.density}</div>`).join('')}</div>
  <div class="card"><h3>Suppliers</h3>${suppliers.map(s => `<div>${s.name} - ${s.phone || ''}</div>`).join('')}</div>
  <div class="card"><a href="/api/export/machining.xlsx">Machining Log Excel Download</a></div>`;
}

async function render() {
  renderTabs();
  const view = document.getElementById('view');
  if (state.tab === 'dies') view.innerHTML = await renderDies();
  if (state.tab === 'orders') view.innerHTML = await renderOrders();
  if (state.tab === 'manage-dies') view.innerHTML = await renderManageDies();
  if (state.tab === 'bill') view.innerHTML = await renderBillPending();
  if (state.tab === 'admin') view.innerHTML = await renderAdmin();

  bindActions();
}

function bindActions() {
  const orderForm = document.getElementById('orderForm');
  if (orderForm) {
    orderForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(orderForm);
      const body = Object.fromEntries(fd.entries());
      if (body.expectedDate && body.orderDate && body.expectedDate < body.orderDate) {
        return alert('Expected date cannot be earlier than order date');
      }
      if (body.newCustomer) {
        await api('/api/customers', { method: 'POST', body: JSON.stringify({ name: body.newCustomer }) });
        body.company = body.newCustomer;
      }
      delete body.newCustomer;
      await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
      render();
    };
  }

  const suggestBtn = document.getElementById('suggestBtn');
  if (suggestBtn) {
    suggestBtn.onclick = async () => {
      const prefix = document.getElementById('prefixSel').value;
      const s = await api(`/api/dies/suggest/${prefix}`);
      document.getElementById('dieCode').value = s.suggestion;
    };
  }

  const dieCreateForm = document.getElementById('dieCreateForm');
  if (dieCreateForm) {
    dieCreateForm.onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(dieCreateForm);
      const body = Object.fromEntries(fd.entries());
      body.urgent = fd.get('urgent') === 'on';
      const masterParts = await api('/api/masterParts');
      body.parts = masterParts.map(p => ({ masterPartId: p.id, name: p.name, code: p.code, size: '' }));
      await api(`/api/orders/${body.orderId}/create-die`, { method: 'POST', body: JSON.stringify(body) });
      render();
    };
  }

  document.querySelectorAll('[data-pay]').forEach(btn => {
    btn.onclick = async () => {
      const id = btn.getAttribute('data-pay');
      const orders = await api('/api/orders');
      const order = orders.find(o => String(o.id) === id);
      await api(`/api/orders/${id}`, { method: 'PUT', body: JSON.stringify({ ...order, billStatus: 'paid' }) });
      render();
    };
  });

  const userForm = document.getElementById('userForm');
  if (userForm) {
    userForm.onsubmit = async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(userForm).entries());
      await api('/api/users', { method: 'POST', body: JSON.stringify(body) });
      render();
    };
  }
}

document.getElementById('logoutBtn').onclick = async () => {
  await api('/api/logout', { method: 'POST' });
  location.href = '/login';
};

(async () => {
  await loadSession();
  await render();
})();
