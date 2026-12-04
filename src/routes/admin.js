// Sign-in, staff, branches, settings, activity log
const express = require('express');
const bcrypt = require('bcryptjs');
const { signToken, authMiddleware } = require('../auth');
const { pool, wrap, bad, notFound, forbidden, requireRole, atLeast, audit, HttpError } = require('../lib');

const r = express.Router();

const publicUser = (u) => ({
  id: u.id, name: u.name, username: u.username, role: u.role,
  locationId: u.location_id, phone: u.phone || '', commissionRate: Number(u.commission_rate || 0), active: u.active,
});

r.post('/auth/login', wrap(async (req) => {
  const { username, password } = req.body || {};
  if (!username || !password) throw bad('Username and password required');
  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [String(username).trim().toLowerCase()]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    throw new HttpError(401, 'Invalid username or password');
  }
  if (!user.active) throw forbidden('This account has been switched off. Ask the owner.');
  await pool.query('INSERT INTO audit_log (user_id, location_id, action) VALUES ($1,$2,$3)', [user.id, user.location_id, 'login']);
  return { token: signToken(user), user: publicUser(user) };
}));

r.use(authMiddleware);

r.get('/auth/me', wrap(async (req) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
  if (!rows[0] || !rows[0].active) throw notFound('User not found');
  return { user: publicUser(rows[0]) };
}));

r.post('/auth/change-password', wrap(async (req) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) throw bad('Enter your current and new password');
  if (newPassword.length < 6) throw bad('New password must be at least 6 characters');
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
  if (!rows[0] || !(await bcrypt.compare(currentPassword, rows[0].password_hash))) throw bad('Current password is incorrect');
  await pool.query('UPDATE users SET password_hash = $1, updated_at = now() WHERE id = $2', [await bcrypt.hash(newPassword, 10), req.user.userId]);
  await audit(pool, req, 'change_password', 'user', req.user.userId);
  return { ok: true };
}));

// ---------- Branches ----------
r.get('/locations', wrap(async (req) => {
  const { rows } = req.user.role === 'owner'
    ? await pool.query('SELECT * FROM locations ORDER BY id')
    : await pool.query('SELECT * FROM locations WHERE active ORDER BY id'); // others can see names (for transfers)
  return { locations: rows };
}));

r.post('/locations', requireRole('owner'), wrap(async (req) => {
  const { name, code = '', address = '', phone = '' } = req.body || {};
  if (!name || !name.trim()) throw bad('Branch name is required');
  const { rows } = await pool.query(
    'INSERT INTO locations (name, code, address, phone) VALUES ($1,$2,$3,$4) RETURNING *',
    [name.trim(), code.trim().toUpperCase(), address, phone]
  );
  await audit(pool, req, 'create', 'location', rows[0].id, { name });
  return { location: rows[0] };
}));

r.put('/locations/:id', requireRole('owner'), wrap(async (req) => {
  const { name, code, address, phone, active } = req.body || {};
  const { rows } = await pool.query(
    `UPDATE locations SET name = COALESCE($1, name), code = COALESCE($2, code), address = COALESCE($3, address),
       phone = COALESCE($4, phone), active = COALESCE($5, active), updated_at = now() WHERE id = $6 RETURNING *`,
    [name ? name.trim() : null, code != null ? String(code).toUpperCase() : null, address, phone, active, req.params.id]
  );
  if (!rows[0]) throw notFound('Branch not found');
  await audit(pool, req, 'update', 'location', rows[0].id, req.body);
  return { location: rows[0] };
}));

// ---------- Staff ----------
r.get('/users', requireRole('manager'), wrap(async (req) => {
  const { rows } = req.user.role === 'owner'
    ? await pool.query('SELECT * FROM users ORDER BY active DESC, role, name')
    : await pool.query('SELECT * FROM users WHERE location_id = $1 ORDER BY active DESC, role, name', [req.user.locationId]);
  return { users: rows.map(publicUser) };
}));

r.post('/users', requireRole('owner'), wrap(async (req) => {
  const { name, username, password, role, locationId, phone = '', commissionRate = 0 } = req.body || {};
  if (!name || !username || !password || !role) throw bad('Name, username, password and role are required');
  if (!['owner', 'manager', 'cashier'].includes(role)) throw bad('Role must be owner, manager or cashier');
  if (role !== 'owner' && !locationId) throw bad('Choose the branch this person works at');
  if (password.length < 6) throw bad('Password must be at least 6 characters');
  const { rows } = await pool.query(
    `INSERT INTO users (name, username, password_hash, role, location_id, phone, commission_rate)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [name.trim(), username.trim().toLowerCase(), await bcrypt.hash(password, 10), role, role === 'owner' ? null : locationId, phone, commissionRate]
  );
  await audit(pool, req, 'create', 'user', rows[0].id, { name, role, locationId });
  return { user: publicUser(rows[0]) };
}));

r.put('/users/:id', requireRole('owner'), wrap(async (req) => {
  const { name, role, locationId, phone, commissionRate, active, password } = req.body || {};
  if (Number(req.params.id) === req.user.userId && (active === false || (role && role !== 'owner'))) {
    throw bad("You can't switch off or demote your own owner account");
  }
  const hash = password ? (password.length < 6 ? (() => { throw bad('Password must be at least 6 characters'); })() : await bcrypt.hash(password, 10)) : null;
  const { rows } = await pool.query(
    `UPDATE users SET name = COALESCE($1, name), role = COALESCE($2, role),
       location_id = CASE WHEN COALESCE($2, role) = 'owner' THEN NULL ELSE COALESCE($3, location_id) END,
       phone = COALESCE($4, phone), commission_rate = COALESCE($5, commission_rate), active = COALESCE($6, active),
       password_hash = COALESCE($7, password_hash), updated_at = now()
     WHERE id = $8 RETURNING *`,
    [name, role, locationId, phone, commissionRate, active, hash, req.params.id]
  );
  if (!rows[0]) throw notFound('Staff member not found');
  await audit(pool, req, password ? 'reset_password' : 'update', 'user', rows[0].id, { name, role, locationId, active });
  return { user: publicUser(rows[0]) };
}));

// ---------- Settings ----------
r.get('/settings', wrap(async () => {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  return { settings: Object.fromEntries(rows.map((x) => [x.key, x.value])) };
}));

r.put('/settings/:key', requireRole('owner'), wrap(async (req) => {
  const value = req.body && req.body.value;
  if (value === undefined) throw bad('value is required');
  await pool.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [req.params.key, JSON.stringify(value)]
  );
  await audit(pool, req, 'update', 'settings', null, { key: req.params.key });
  return { ok: true };
}));

// ---------- Full backup (owner) ----------
// Everything in one JSON file, so the business never depends on a single database again.
const BACKUP_TABLES = ['locations', 'users', 'settings', 'suppliers', 'products', 'stock', 'customers', 'customer_ledger',
  'sales_v2', 'sale_lines_v2', 'payments', 'returns', 'return_lines', 'purchase_orders', 'po_lines', 'transfers', 'transfer_lines',
  'stock_takes', 'stock_take_lines', 'cash_sessions', 'expenses', 'stock_movements'];
r.get('/backup', requireRole('owner'), wrap(async (req) => {
  const out = { app: 'mtech-pos', version: 2, createdAt: new Date().toISOString(), tables: {} };
  for (const t of BACKUP_TABLES) {
    const { rows } = await pool.query(`SELECT * FROM ${t}`);
    out.tables[t] = t === 'users' ? rows.map(({ password_hash, ...u }) => u) : rows; // eslint-disable-line no-unused-vars
  }
  out.counts = Object.fromEntries(Object.entries(out.tables).map(([k, v]) => [k, v.length]));
  await audit(pool, req, 'backup', null, null, out.counts);
  return out;
}));

// ---------- Activity log ----------
r.get('/audit', requireRole('manager'), wrap(async (req) => {
  const params = [];
  let where = '1=1';
  if (req.user.role !== 'owner') { params.push(req.user.locationId); where = `a.location_id = $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
     WHERE ${where} ORDER BY a.timestamp DESC LIMIT 300`, params
  );
  return { entries: rows };
}));

module.exports = r;
module.exports.atLeast = atLeast;
