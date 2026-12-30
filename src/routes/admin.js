const zlib = require('zlib');
// Sign-in, staff, branches, settings, activity log
const express = require('express');
const bcrypt = require('bcryptjs');
const { createSession, revokeSessions, authMiddleware, passwordProblem, clientIp, BCRYPT_COST } = require('../auth');
const { pool, tx, wrap, bad, notFound, forbidden, requireRole, atLeast, audit, HttpError, moveStock } = require('../lib');

const r = express.Router();

const publicUser = (u) => ({
  id: u.id, name: u.name, username: u.username, role: u.role,
  locationId: u.location_id, phone: u.phone || '', commissionRate: Number(u.commission_rate || 0), active: u.active,
  mustChangePassword: Boolean(u.must_change_password),
  hasPhoto: Boolean(u.photo), photoAt: u.photo_at || null,
  staffNo: `MT-${String(u.id).padStart(4, '0')}`, since: u.created_at || null,
});

// ---------- Sign-in, with protection against password guessing ----------
// 5 wrong tries for a username from one device/network → 15 minutes wait; 20 wrong tries from one network → 15 minutes;
// 30 wrong tries on one account from anywhere in an hour → 30 minutes. Every try is recorded.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-' + Math.random(), 10);
async function tooManyTries(username, ip) {
  const { rows: [c] } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE username = $1 AND ip = $2 AND at > now() - interval '15 minutes')::int AS pair,
            COUNT(*) FILTER (WHERE ip = $2 AND at > now() - interval '15 minutes')::int AS by_ip,
            COUNT(*) FILTER (WHERE username = $1 AND at > now() - interval '60 minutes')::int AS by_user
     FROM login_attempts WHERE NOT ok AND at > now() - interval '60 minutes' AND (username = $1 OR ip = $2)`, [username, ip]);
  if (c.pair >= 5 || c.by_ip >= 20) return 'Too many wrong tries. Wait 15 minutes, then try again.';
  if (c.by_user >= 30) return 'This account is protected after many wrong tries. Wait 30 minutes or ask the owner.';
  return null;
}
async function checkPassword(user, password) {
  // always do the slow check, so a wrong username takes as long as a wrong password (no guessing which names exist)
  const ok = await bcrypt.compare(String(password), user ? user.password_hash : DUMMY_HASH);
  return Boolean(user) && ok;
}

r.post('/auth/login', wrap(async (req) => {
  const { username, password } = req.body || {};
  if (!username || !password || typeof username !== 'string' || typeof password !== 'string') throw bad('Username and password required');
  if (username.length > 60 || password.length > 128) throw new HttpError(401, 'Invalid username or password');
  const name = username.trim().toLowerCase();
  const ip = clientIp(req);
  const wait = await tooManyTries(name, ip);
  if (wait) throw new HttpError(429, wait);
  const user = (await pool.query('SELECT * FROM users WHERE username = $1', [name])).rows[0];
  const good = await checkPassword(user, password);
  await pool.query('INSERT INTO login_attempts (username, ip, ok) VALUES ($1,$2,$3)', [name, ip, good]);
  if (!good) throw new HttpError(401, 'Invalid username or password');
  if (!user.active) throw forbidden('This account has been switched off. Ask the owner.');
  // stronger hashing for passwords saved before
  if (bcrypt.getRounds(user.password_hash) < BCRYPT_COST) {
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [await bcrypt.hash(password, BCRYPT_COST), user.id]);
  }
  const token = await createSession(pool, user, req);
  await pool.query('INSERT INTO audit_log (user_id, location_id, action, detail) VALUES ($1,$2,$3,$4)', [user.id, user.location_id, 'login', JSON.stringify({ ip })]);
  return { token, user: publicUser(user), mustChangePassword: user.must_change_password };
}));

r.use(authMiddleware);
r.use(require('../idempotency')); // a change sent twice is done once

// Viewers (shop members) may only look items up: selling price and availability. Everything else is refused here.
const VIEWER_ALLOWED = [['GET', /^\/auth\/me$/], ['POST', /^\/auth\/change-password$/], ['GET', /^\/locations$/],
  ['GET', /^\/sync\/pull$/], ['GET', /^\/products$/], ['GET', /^\/products\/lookup$/],
  ['GET', /^\/auth\/me$/], ['PUT', /^\/auth\/me\/photo$/], ['GET', /^\/users\/\d+\/photo$/],
  ['GET', /^\/push\/(key|status)$/], ['POST', /^\/push\/(subscribe|unsubscribe|test)$/],
  ['GET', /^\/chat$/], ['GET', /^\/chat\/unread$/], ['POST', /^\/chat$/], ['POST', /^\/chat\/read$/], ['DELETE', /^\/chat\/\d+$/]];
r.use((req, res, next) => {
  if (req.user.role !== 'viewer') return next();
  if (VIEWER_ALLOWED.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  return res.status(403).json({ error: 'This account can only check prices and availability' });
});

r.get('/auth/me', wrap(async (req) => {
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
  if (!rows[0] || !rows[0].active) throw notFound('User not found');
  return { user: publicUser(rows[0]) };
}));

// Profile picture: everyone sets (or removes) their own. Small JPEG/PNG/WebP only.
const PHOTO_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
r.put('/auth/me/photo', wrap(async (req) => {
  const photo = (req.body || {}).photo;
  if (photo === null || photo === '') {
    await pool.query('UPDATE users SET photo = NULL, photo_at = now() WHERE id = $1', [req.user.userId]);
    return { ok: true, hasPhoto: false };
  }
  if (typeof photo !== 'string' || !PHOTO_RE.test(photo)) throw bad('Choose a JPG or PNG picture');
  if (photo.length > 400000) throw bad('The picture is too big');
  await pool.query('UPDATE users SET photo = $1, photo_at = now() WHERE id = $2', [photo, req.user.userId]);
  await audit(pool, req, 'photo', 'user', req.user.userId, {});
  return { ok: true, hasPhoto: true };
}));
// anyone signed in can see a colleague's picture (chat, staff list, ID cards)
r.get('/users/:id/photo', wrap(async (req) => {
  const u = (await pool.query('SELECT photo, photo_at FROM users WHERE id = $1', [Number(req.params.id) || 0])).rows[0];
  if (!u) throw notFound('Not found');
  return { photo: u.photo || null, photoAt: u.photo_at || null };
}));

r.post('/auth/change-password', wrap(async (req) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || !newPassword) throw bad('Enter your current and new password');
  const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
  const wait = await tooManyTries(rows[0].username, clientIp(req));
  if (wait) throw new HttpError(429, wait);
  const good = await checkPassword(rows[0], currentPassword);
  if (!good) {
    await pool.query('INSERT INTO login_attempts (username, ip, ok) VALUES ($1,$2,false)', [rows[0].username, clientIp(req)]);
    throw bad('Current password is incorrect');
  }
  const problem = passwordProblem(newPassword, rows[0].username);
  if (problem) throw bad(problem);
  if (await bcrypt.compare(newPassword, rows[0].password_hash)) throw bad('Choose a password different from the current one');
  await pool.query('UPDATE users SET password_hash = $1, must_change_password = false, password_changed_at = now(), updated_at = now() WHERE id = $2',
    [await bcrypt.hash(newPassword, BCRYPT_COST), req.user.userId]);
  await revokeSessions(pool, req.user.userId, { except: req.user.sid }); // every other device must sign in again
  require('../auth').forget(req.user.sid); // this sign-in is now free to work
  await audit(pool, req, 'change_password', 'user', req.user.userId);
  return { ok: true };
}));

// Sign out: ends this sign-in on the server too
r.post('/auth/logout', wrap(async (req) => {
  await pool.query('UPDATE sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [req.user.sid]);
  require('../auth').forget(req.user.sid);
  return { ok: true };
}));
// Sign out on every phone and computer (e.g. a phone was lost)
r.post('/auth/logout-all', wrap(async (req) => {
  await revokeSessions(pool, req.user.userId);
  await audit(pool, req, 'logout_all', 'user', req.user.userId);
  return { ok: true };
}));
// Owner: sign a staff member out everywhere
r.post('/users/:id/logout-all', requireRole('owner'), wrap(async (req) => {
  await revokeSessions(pool, Number(req.params.id));
  await audit(pool, req, 'logout_all', 'user', Number(req.params.id));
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

r.post('/users', requireRole('manager'), wrap(async (req) => {
  let { name, username, password, role, locationId, phone = '', commissionRate = 0 } = req.body || {};
  if (req.user.role === 'manager') {
    if (!['cashier', 'viewer'].includes(role)) throw forbidden('A manager can only add cashiers and viewers');
    locationId = req.user.locationId; // always their own branch
  }
  if (!name || !username || !password || !role) throw bad('Name, username, password and role are required');
  if (!['owner', 'manager', 'cashier', 'viewer'].includes(role)) throw bad('Role must be owner, manager, cashier or viewer');
  if (role !== 'owner' && !locationId) throw bad('Choose the branch this person works at');
  if (typeof username !== 'string' || !/^[a-z0-9._-]{3,40}$/i.test(username.trim())) throw bad('Username: 3–40 letters, numbers, dot, dash or underscore');
  const problem = passwordProblem(password, username.trim());
  if (problem) throw bad(problem);
  const { rows } = await pool.query(
    `INSERT INTO users (name, username, password_hash, role, location_id, phone, commission_rate, must_change_password)
     VALUES ($1,$2,$3,$4,$5,$6,$7,true) RETURNING *`, // they choose their own password at first sign-in
    [String(name).trim().slice(0, 80), username.trim().toLowerCase(), await bcrypt.hash(password, BCRYPT_COST), role, role === 'owner' ? null : locationId, phone, commissionRate]
  );
  await audit(pool, req, 'create', 'user', rows[0].id, { name, role, locationId });
  return { user: publicUser(rows[0]) };
}));

r.put('/users/:id', requireRole('manager'), wrap(async (req) => {
  let { name, role, locationId, phone, commissionRate, active, password } = req.body || {};
  if (req.user.role === 'manager') {
    const t = (await pool.query('SELECT role, location_id FROM users WHERE id = $1', [req.params.id])).rows[0];
    if (!t || !['cashier', 'viewer'].includes(t.role) || t.location_id !== req.user.locationId) throw forbidden('A manager can only change cashiers and viewers at their own branch');
    if (role && !['cashier', 'viewer'].includes(role)) throw forbidden('A manager cannot promote staff');
    locationId = undefined; // stays at this branch (can switch between cashier and viewer)
  }
  if (Number(req.params.id) === req.user.userId && (active === false || (role && role !== 'owner'))) {
    throw bad("You can't switch off or demote your own owner account");
  }
  let hash = null;
  if (password) {
    const target = (await pool.query('SELECT username FROM users WHERE id = $1', [req.params.id])).rows[0];
    const problem = passwordProblem(password, target && target.username);
    if (problem) throw bad(problem);
    hash = await bcrypt.hash(password, BCRYPT_COST);
  }
  const before = (await pool.query('SELECT role, location_id, active FROM users WHERE id = $1', [req.params.id])).rows[0];
  const { rows } = await pool.query(
    `UPDATE users SET name = COALESCE($1, name), role = COALESCE($2, role),
       location_id = CASE WHEN COALESCE($2, role) = 'owner' THEN NULL ELSE COALESCE($3, location_id) END,
       phone = COALESCE($4, phone), commission_rate = COALESCE($5, commission_rate), active = COALESCE($6, active),
       password_hash = COALESCE($7, password_hash), must_change_password = CASE WHEN $7::text IS NULL THEN must_change_password ELSE true END,
       updated_at = now()
     WHERE id = $8 RETURNING *`,
    [name, role, locationId, phone, commissionRate, active, hash, req.params.id]
  );
  if (!rows[0]) throw notFound('Staff member not found');
  // a new password, being switched off, or a new role/branch ends all their current sign-ins
  if (hash || !rows[0].active || (before && (before.role !== rows[0].role || before.location_id !== rows[0].location_id))) {
    await revokeSessions(pool, rows[0].id);
  }
  await audit(pool, req, password ? 'reset_password' : 'update', 'user', rows[0].id, { name, role, locationId, active });
  return { user: publicUser(rows[0]) };
}));

// ---------- Settings ----------
r.get('/settings', wrap(async () => {
  const { rows } = await pool.query("SELECT key, value FROM settings WHERE key NOT IN ('zakat', 'vapid')"); // owner's zakat figures and the push key stay private
  return { settings: Object.fromEntries(rows.map((x) => [x.key, x.value])) };
}));

r.put('/settings/:key', requireRole('owner'), wrap(async (req) => {
  const value = req.body && req.body.value;
  if (value === undefined) throw bad('value is required');
  if (req.params.key === 'vapid') throw bad('That setting cannot be changed here');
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
  'sales_v2', 'sale_lines_v2', 'payments', 'markup_payouts', 'returns', 'return_lines', 'purchase_orders', 'po_lines', 'transfers', 'transfer_lines', 'item_requests', 'item_request_lines', 'damaged_items', 'sale_edits',
  'stock_takes', 'stock_take_lines', 'stock_take_settlements', 'stock_take_settlement_payments', 'cash_sessions', 'expenses', 'stock_movements'];
async function snapshot(db) {
  const out = { app: 'mtech-pos', version: 2, createdAt: new Date().toISOString(), tables: {} };
  for (const t of BACKUP_TABLES) {
    const { rows } = await db.query(`SELECT * FROM ${t}`);
    out.tables[t] = t === 'users' ? rows.map(({ password_hash, ...u }) => u) // eslint-disable-line no-unused-vars
      : t === 'settings' ? rows.filter((x) => x.key !== 'vapid') : rows; // the push key never goes into a backup file
  }
  out.counts = Object.fromEntries(Object.entries(out.tables).map(([k, v]) => [k, v.length]));
  return out;
}
// Save a backup on the server (compressed). Daily ones: the newest 30 are kept; reset/manual ones: the newest 50.
async function saveBackup(db, kind, note = '', userId = null) {
  const snap = await snapshot(db);
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(snap)));
  const { rows: [b] } = await db.query('INSERT INTO backups (kind, note, counts, bytes, data, user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, created_at',
    [kind, note, JSON.stringify(snap.counts), gz.length, gz, userId]);
  await db.query(`DELETE FROM backups WHERE kind = $1 AND id NOT IN (SELECT id FROM backups WHERE kind = $1 ORDER BY id DESC LIMIT $2)`, [kind, kind === 'daily' ? 30 : 50]);
  return b;
}
// Once a day (checked every hour while the server is awake)
async function tidySecurity() {
  await pool.query("DELETE FROM login_attempts WHERE at < now() - interval '30 days'");
  await pool.query("DELETE FROM sessions WHERE expires_at < now() - interval '7 days'");
  await pool.query("DELETE FROM request_log WHERE created_at < now() - interval '14 days'");
}
async function dailyBackup() {
  await tidySecurity().catch(() => {});
  const last = (await pool.query("SELECT created_at FROM backups WHERE kind = 'daily' ORDER BY id DESC LIMIT 1")).rows[0];
  if (last && Date.now() - new Date(last.created_at).getTime() < 22 * 3600 * 1000) return null;
  const has = (await pool.query('SELECT (SELECT COUNT(*) FROM products) + (SELECT COUNT(*) FROM sales_v2) + (SELECT COUNT(*) FROM customers) AS n')).rows[0];
  if (!Number(has.n)) return null; // nothing to keep yet
  return saveBackup(pool, 'daily', 'Automatic daily backup');
}

r.get('/backup', requireRole('owner'), wrap(async (req) => {
  const out = await snapshot(pool);
  await audit(pool, req, 'backup', null, null, out.counts);
  return out;
}));

// Backups kept on the server
r.get('/backups', requireRole('owner'), wrap(async () => {
  const { rows } = await pool.query(`SELECT b.id, b.kind, b.note, b.counts, b.bytes, b.created_at, u.name AS user_name FROM backups b LEFT JOIN users u ON u.id = b.user_id ORDER BY b.id DESC LIMIT 100`);
  return { backups: rows };
}));
r.get('/backups/:id', requireRole('owner'), wrap(async (req) => {
  const b = (await pool.query('SELECT data FROM backups WHERE id = $1', [req.params.id])).rows[0];
  if (!b) throw bad('Backup not found');
  return JSON.parse(zlib.gunzipSync(b.data).toString('utf8'));
}));
r.post('/backups', requireRole('owner'), wrap(async (req) => {
  const b = await saveBackup(pool, 'manual', String((req.body || {}).note || 'Saved by hand'), req.user.userId);
  return { backup: b };
}));

// ---------- Reset (owner) ----------
// parts: stock | sales | customers | products | purchasing | transfers | stocktakes   (or 'everything')
// Keeps staff, branches and settings. Needs the owner's password and the word RESET.
const RESET_PARTS = ['stock', 'sales', 'customers', 'products', 'purchasing', 'transfers', 'stocktakes'];
r.post('/admin/reset', requireRole('owner'), wrap(async (req) => {
  const b = req.body || {};
  if (b.confirm !== 'RESET') throw bad('Type RESET to confirm');
  const me = (await pool.query('SELECT username, password_hash FROM users WHERE id = $1', [req.user.userId])).rows[0];
  const wait = me && await tooManyTries(me.username, clientIp(req));
  if (wait) throw new HttpError(429, wait);
  if (!me || !(await bcrypt.compare(String(b.password || ''), me.password_hash))) {
    if (me) await pool.query('INSERT INTO login_attempts (username, ip, ok) VALUES ($1,$2,false)', [me.username, clientIp(req)]);
    throw bad('Your password is incorrect');
  }
  let parts = Array.isArray(b.parts) ? b.parts.filter((x) => RESET_PARTS.includes(x)) : [];
  const everything = b.parts === 'everything' || (Array.isArray(b.parts) && b.parts.includes('everything'));
  if (everything) parts = [...RESET_PARTS];
  if (!parts.length) throw bad('Choose what to reset');
  // things that depend on each other
  if (parts.includes('products')) parts.push('stock', 'sales', 'purchasing', 'transfers', 'stocktakes');
  if (parts.includes('customers')) parts.push('sales');
  parts = [...new Set(parts)];
  const loc = Number(b.locationId) || null;
  const done = {};
  // automatic backup of everything, kept on the server, before anything is deleted
  const saved = await saveBackup(pool, 'reset', `Before reset: ${parts.join(', ')}`, req.user.userId);
  done.backupId = saved.id;
  await tx(async (db) => {
    const del = async (sql) => (await db.query(sql)).rowCount;
    if (parts.includes('sales')) {
      done.returns = await del('DELETE FROM return_lines') + await del('DELETE FROM returns');
      done.payments = await del('DELETE FROM payments');
      done.sales = await del('DELETE FROM sales_v2'); // lines cascade
      await del('DELETE FROM markup_payouts'); // mark-up cash-outs belong to those sales
      await del('DELETE FROM expenses'); await del('DELETE FROM cash_sessions');
      await del('DELETE FROM customer_ledger');
      await db.query('UPDATE customers SET balance = 0, loyalty_points = 0, updated_at = now()');
      await db.query("DELETE FROM stock_movements WHERE reason IN ('sale','void','return','edit','replace')");
      await del('DELETE FROM damaged_items WHERE sale_id IS NOT NULL');
    }
    if (parts.includes('customers')) done.customers = await del('DELETE FROM customers');
    if (everything && !loc) { done.chat = await del('DELETE FROM chat_messages'); await del('DELETE FROM chat_reads'); } // a fresh app starts with an empty chat
    if (parts.includes('stocktakes')) { await del('DELETE FROM stock_take_settlement_payments'); await del('DELETE FROM stock_take_settlements'); done.stockTakes = await del('DELETE FROM stock_takes'); }
    if (parts.includes('transfers')) { await del('DELETE FROM item_requests'); await del("DELETE FROM notifications WHERE ref_type IN ('transfer','request')"); done.transfers = await del('DELETE FROM transfers'); }
    if (parts.includes('purchasing')) {
      done.purchaseOrders = await del('DELETE FROM purchase_orders');
      await db.query('UPDATE products SET supplier_id = NULL');
      done.suppliers = await del('DELETE FROM suppliers');
    }
    if (parts.includes('stock') || parts.includes('products')) { // items issued to the boss are stock records
      await db.query("DELETE FROM notifications WHERE ref_type = 'boss_collection' AND ($1::int IS NULL OR location_id = $1)", [loc]);
      done.bossCollections = (await db.query('DELETE FROM boss_collections WHERE ($1::int IS NULL OR location_id = $1)', [loc])).rowCount;
    }
    if (parts.includes('products')) {
      await del('DELETE FROM damaged_items');
      await del('DELETE FROM stock_movements'); await del('DELETE FROM stock');
      done.products = await del('DELETE FROM products');
    } else if (parts.includes('stock')) {
      // keep the products, set the stock to zero (one branch or all) and record why
      // one statement for all items (row-by-row was too slow on the live database and timed out)
      const r = await db.query(`
        WITH old AS (
          SELECT s.product_id, s.location_id, s.qty FROM stock s JOIN products p ON p.id = s.product_id
          WHERE p.track_stock AND s.qty <> 0 AND ($1::int IS NULL OR s.location_id = $1) FOR UPDATE OF s),
        upd AS (
          UPDATE stock s SET qty = 0, updated_at = now() FROM old
          WHERE s.product_id = old.product_id AND s.location_id = old.location_id RETURNING s.product_id)
        INSERT INTO stock_movements (product_id, location_id, qty_change, qty_after, reason, note, user_id)
        SELECT product_id, location_id, -qty, 0, 'correction', 'Stock reset to zero', $2 FROM old`, [loc, req.user.userId]);
      done.stockZeroed = r.rowCount;
    }
    await audit(db, req, 'reset', null, null, { parts, locationId: loc, done });
  });
  // every device sees a new reset marker and reloads a fresh copy
  await pool.query(`INSERT INTO settings (key, value, updated_at) VALUES ('lastReset', $1, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(new Date().toISOString())]);
  return { ok: true, parts, done };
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
module.exports.dailyBackup = dailyBackup;
module.exports.tooManyTries = tooManyTries;
module.exports.tidySecurity = tidySecurity;
