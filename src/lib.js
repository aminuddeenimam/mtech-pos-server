// Shared helpers: transactions, errors, permissions, money.
const pool = require('./db');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);
const forbidden = (msg = 'You do not have permission to do this') => new HttpError(403, msg);
const notFound = (msg = 'Not found') => new HttpError(404, msg);

// Run fn(client) inside a transaction.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Wrap an async route so thrown errors become JSON responses.
const wrap = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined && !res.headersSent) res.json(out);
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json(err.code ? { error: err.message, code: err.code } : { error: err.message });
    if (err.code === '23505') return res.status(409).json({ error: 'That already exists (duplicate)' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server' });
  }
};

// ---------- Roles ----------
// owner:   everything, every branch
// manager: everything at their branch except staff, branches and settings; sees cost and profit
// cashier: sell, take debt payments, add customers, view stock; no cost prices, no voids/returns
const RANK = { viewer: 0, cashier: 1, manager: 2, owner: 3 };
const atLeast = (req, role) => RANK[req.user.role] >= RANK[role];
function requireRole(role) {
  return (req, res, next) => (atLeast(req, role) ? next() : res.status(403).json({ error: 'You do not have permission to do this' }));
}

// Which branch is this request about? Owner picks any; others are locked to their own.
function branchOf(req, { required = true } = {}) {
  let id;
  if (req.user.role === 'owner') {
    id = Number(req.query.locationId || (req.body && req.body.locationId)) || null;
  } else {
    id = req.user.locationId;
  }
  if (required && !id) throw bad('Choose a branch first');
  return id;
}

const money = (n) => Math.round(Number(n || 0) * 100) / 100;
const int = (n) => Math.trunc(Number(n || 0));

async function audit(db, req, action, entity, entityId, detail) {
  await db.query(
    'INSERT INTO audit_log (user_id, location_id, action, entity, entity_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
    [req.user.userId, req.user.locationId || null, action, entity, entityId || null, detail ? JSON.stringify(detail) : null]
  );
}

// Change stock for one product at one branch and record why. Returns new qty.
async function moveStock(db, { productId, locationId, change, reason, unitCost = null, refType = null, refId = null, note = '', userId = null, clientId = null, timestamp = null }) {
  const { rows: p } = await db.query('SELECT track_stock FROM products WHERE id = $1', [productId]);
  if (!p[0]) throw bad(`Product ${productId} not found`);
  if (!p[0].track_stock) return null;
  const { rows } = await db.query(
    `INSERT INTO stock (product_id, location_id, qty) VALUES ($1, $2, $3)
     ON CONFLICT (product_id, location_id) DO UPDATE SET qty = stock.qty + EXCLUDED.qty, updated_at = now()
     RETURNING qty`,
    [productId, locationId, change]
  );
  const after = rows[0].qty;
  await db.query(
    `INSERT INTO stock_movements (client_id, product_id, location_id, qty_change, qty_after, reason, unit_cost, ref_type, ref_id, note, user_id, timestamp)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, COALESCE($12, now()))`,
    [clientId, productId, locationId, change, after, reason, unitCost, refType, refId, note, userId, timestamp]
  );
  return after;
}

// Short human number from a client id, e.g. R-261204-7KQ2M
function docNo(prefix, clientId, when = new Date()) {
  const d = new Date(when);
  const ymd = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  const tail = String(clientId || Math.random().toString(36)).replace(/[^a-z0-9]/gi, '').slice(-5).toUpperCase();
  return `${prefix}-${ymd}-${tail}`;
}

// Change what a customer owes and write it to their ledger
async function adjustBalance(db, { customerId, amount, type, ref = '', locationId = null, userId = null, timestamp = null }) {
  if (!customerId || !Number(amount)) return null;
  const { rows } = await db.query('UPDATE customers SET balance = balance + $1, updated_at = now() WHERE id = $2 RETURNING balance', [money(amount), customerId]);
  if (!rows[0]) return null;
  await db.query(
    `INSERT INTO customer_ledger (customer_id, location_id, user_id, type, ref, amount, balance_after, timestamp)
     VALUES ($1,$2,$3,$4,$5,$6,$7, COALESCE($8, now()))`,
    [customerId, locationId, userId, type, ref, money(amount), rows[0].balance, timestamp]
  );
  return Number(rows[0].balance);
}

async function getSetting(db, key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0] ? rows[0].value : null;
}

module.exports = { pool, HttpError, bad, forbidden, notFound, tx, wrap, requireRole, atLeast, branchOf, money, int, audit, moveStock, docNo, getSetting, adjustBalance };

// ---- Notifications to a branch (red dot = action needed, blue dot = message) ----
async function notify(db, { locationId, kind, level = 'info', title, body = '', link = '', refType = '', refId = null, actorId = null }) {
  if (!locationId) return;
  const { rows: [n] } = await db.query(
    `INSERT INTO notifications (location_id, kind, level, title, body, link, ref_type, ref_id, actor_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [locationId, kind, level, title, body, link, refType, refId, actorId]
  );
  // phone notification once the change is really saved (the notice may be part of a bigger save that could still be undone)
  setTimeout(async () => {
    try {
      if (!(await pool.query('SELECT 1 FROM notifications WHERE id = $1', [n.id])).rows.length) return;
      const push = require('./push');
      await push.pushTo(await push.branchPeople(locationId, actorId), { title, body, url: link || '#/dashboard', tag: `n${n.id}` });
    } catch (e) { console.warn('notify push', e.message); }
  }, process.env.NODE_ENV === 'test' ? 50 : 1500);
}
// An action has been dealt with (e.g. transfer received, request answered): clear its red dot
async function doneNotify(db, refType, refId, kind) {
  await db.query(`UPDATE notifications SET done_at = now() WHERE ref_type = $1 AND ref_id = $2 AND level = 'action' AND done_at IS NULL ${kind ? 'AND kind = $3' : ''}`,
    kind ? [refType, refId, kind] : [refType, refId]);
}
module.exports.notify = notify;
module.exports.doneNotify = doneNotify;
