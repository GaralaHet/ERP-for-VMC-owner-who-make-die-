// Simple file-based database. Data stored as JSON in data.json.
// No native modules needed, works on any Windows/NAS/Linux machine.
const fs = require("fs");
const path = require("path");

// DATA_DIR lets Docker mount a separate folder for data.json so the app
// code (image) and the data (volume) stay independent - rebuilding the
// image never touches your real data.
const DATA_DIR = process.env.DATA_DIR || __dirname;
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, "data.json");

function defaultData() {
  return {
    users: [
      // { id, username, passwordHash, passwordPlain, role, name }
      // passwordPlain kept alongside the hash so Admin can view/manage passwords in the UI
    ],
    machines: [], // { id, name, type } - type: "vmc" ke "edm", e.g. VMC-1, VMC-2, EDM-1
    masterParts: [], // { id, name, code } - global part catalog, designer/admin pick from this
    dies: [],       // { id, code, name, company, qty, note, urgent, createdAt }
    parts: [],      // { id, dieId, masterPartId, size, isComplete }
    logs: [],       // { id, partId, setupNumber, machineNo, operatorId, status, startTime, endTime, totalSeconds }
    pauses: [],     // { id, logId, pauseTime, resumeTime, reason }
    materials: [],  // { id, name, density } - g/cm3 density catalog, used by BOM weight calc
    orders: [],     // { id, orderNo, company, dieName, dieNo, orderDate, expectedDate, qty, note, status, hisabStatus, billStatus, createdAt }
    customers: [],  // { id, name } - customer master list, Order Received form ma dropdown + "add customer" mate
    bom: [],        // { id, orderId, materialId, length, width, height, weightKg, rate, cost, supplierId }
    shapeFormulas: [], // { id, name, equation } - custom volume formulas (mm^3) using L,W,H,D,PI, for BOM shapes beyond Cube/Round
    suppliers: []   // { id, name, phone, groupLink } - phone in international format (e.g. 91XXXXXXXXXX) for WhatsApp click-to-chat links; groupLink is the supplier's WhatsApp group invite link (https://chat.whatsapp.com/...) for the "group ma mokalo" button
  };
}

function load() {
  if (!fs.existsSync(DB_FILE)) {
    save(defaultData());
  }
  const raw = fs.readFileSync(DB_FILE, "utf-8");
  const data = JSON.parse(raw);
  const defaults = defaultData();
  let changed = false;
  Object.keys(defaults).forEach(key => {
    if (!(key in data)) { data[key] = defaults[key]; changed = true; }
  });
  if (changed) save(data);
  if (!data.suppliersMigrated) {
    (data.bom || []).forEach(line => {
      const name = (line.supplier || "").trim();
      if (name && !line.supplierId) {
        let sup = data.suppliers.find(s => s.name.toLowerCase() === name.toLowerCase());
        if (!sup) {
          sup = { id: nextId(data.suppliers), name, phone: "" };
          data.suppliers.push(sup);
        }
        line.supplierId = sup.id;
      }
    });
    data.suppliersMigrated = true;
    save(data);
  }
  if (!data.customersMigrated) {
    (data.orders || []).forEach(o => {
      const name = (o.company || "").trim();
      if (name && !data.customers.some(c => c.name.toLowerCase() === name.toLowerCase())) {
        data.customers.push({ id: nextId(data.customers), name });
      }
    });
    data.customersMigrated = true;
    save(data);
  }
  if (!data.machineTypesMigrated) {
    (data.machines || []).forEach(m => {
      if (!m.type) m.type = /edm/i.test(m.name) ? "edm" : "vmc";
    });
    data.machineTypesMigrated = true;
    save(data);
  }
  return data;
}

function save(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), "utf-8");
}

function nextId(arr) {
  return arr.length ? Math.max(...arr.map(x => x.id)) + 1 : 1;
}

module.exports = { load, save, nextId };
