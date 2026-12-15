// Offline sync: the app asks "what changed since X?" and keeps a full copy on the device.
// Writes go through the normal endpoints with a clientId, so replaying them after being offline is safe.
const express = require('express');
const { pool, wrap, atLeast } = require('../lib');
const { hideCost } = require('./catalog');

const r = express.Router();

r.get('/sync/pull', wrap(async (req) => {
  const serverTime = new Date().toISOString();
  // accept an ISO date or a millisecond number (older app versions); anything unreadable = full sync
  const raw = req.query.since;
  let since = raw ? new Date(/^\d+$/.test(raw) ? Number(raw) : raw) : null;
  if (since && Number.isNaN(since.getTime())) since = null;
  const full = !since;
  if (!since) since = new Date(0);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  // Small overlap so a write committing during the last pull is not missed
  const s = new Date(since.getTime() - 5000).toISOString();

  const [products, stock, customers, suppliers, locations, settings, users] = await Promise.all([
    pool.query('SELECT * FROM products WHERE updated_at > $1', [s]),
    pool.query('SELECT * FROM stock WHERE updated_at > $1', [s]),
    pool.query('SELECT * FROM customers WHERE updated_at > $1', [s]),
    pool.query('SELECT * FROM suppliers WHERE updated_at > $1', [s]),
    pool.query('SELECT * FROM locations ORDER BY id'),
    pool.query("SELECT key, value FROM settings WHERE key NOT IN ('zakat', 'vapid')"), // private owner figures and the push key never go to devices
    pool.query('SELECT id, name, role, location_id, active FROM users'),
  ]);
  // A branch's selling prices are its own business: only that branch's staff receive them
  const myLoc = req.user.role === 'owner' ? -1 : req.user.locationId;
  stock.rows.forEach((row) => { if (row.location_id !== myLoc) delete row.sell_price; });
  if (req.user.role === 'viewer') {
    const biz = settings.rows.find((x) => x.key === 'business');
    return {
      serverTime, full,
      products: products.rows.map((p) => hideCost(req, p)),
      stock: stock.rows.map(({ product_id, location_id, qty, shelf, sell_price, updated_at }) => ({ product_id, location_id, qty, shelf, sell_price, updated_at })),
      customers: [], suppliers: [], sales: [],
      locations: locations.rows.map(({ id, name, active }) => ({ id, name, active })),
      settings: biz ? { business: { name: biz.value.name, logo: biz.value.logo } } : {},
      users: users.rows.filter((u) => u.id === req.user.userId),
    };
  }
  const salesQ = await pool.query(
    `SELECT s.*, u.name AS cashier_name FROM sales_v2 s LEFT JOIN users u ON u.id = s.user_id
     WHERE s.updated_at > $1 AND ($2::int IS NULL OR s.location_id = $2) ${full ? "AND s.timestamp > now() - interval '90 days'" : ''}
     ORDER BY s.timestamp DESC LIMIT 5000`, [s, loc]
  );
  const ids = salesQ.rows.map((x) => x.id);
  const [lines, pays] = ids.length
    ? await Promise.all([
      pool.query('SELECT * FROM sale_lines_v2 WHERE sale_id = ANY($1::int[]) ORDER BY id', [ids]),
      pool.query('SELECT * FROM payments WHERE sale_id = ANY($1::int[]) ORDER BY id', [ids]),
    ])
    : [{ rows: [] }, { rows: [] }];
  const manager = atLeast(req, 'manager');
  const sales = salesQ.rows.map((x) => ({
    ...x,
    cost_total: manager ? x.cost_total : undefined,
    lines: lines.rows.filter((l) => l.sale_id === x.id).map((l) => (manager ? l : { ...l, cost_price: undefined })),
    payments: pays.rows.filter((p) => p.sale_id === x.id),
  }));

  return {
    serverTime,
    full,
    products: products.rows.map((p) => hideCost(req, p)),
    stock: stock.rows,
    customers: customers.rows,
    suppliers: manager ? suppliers.rows : [],
    sales,
    locations: locations.rows,
    settings: Object.fromEntries(settings.rows.map((x) => [x.key, x.value])),
    users: users.rows,
  };
}));

module.exports = r;
