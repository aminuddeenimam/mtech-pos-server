// Till sessions (open the day / end of day count) and expenses
const express = require('express');
const { pool, tx, wrap, bad, notFound, requireRole, branchOf, money, audit } = require('../lib');

const r = express.Router();

// Everything that happened in a session: the "Z report"
async function sessionReport(db, s) {
  const pays = await db.query(
    `SELECT method, kind, COALESCE(SUM(amount),0) AS total, COUNT(*)::int AS n FROM payments
     WHERE cash_session_id = $1 GROUP BY method, kind`, [s.id]
  );
  const exp = await db.query(
    `SELECT method, COALESCE(SUM(amount),0) AS total FROM expenses WHERE cash_session_id = $1 AND deleted_at IS NULL GROUP BY method`, [s.id]
  );
  const sales = await db.query(
    `SELECT COUNT(*) FILTER (WHERE status <> 'voided')::int AS count, COALESCE(SUM(total) FILTER (WHERE status <> 'voided'),0) AS total,
            COALESCE(SUM(balance_due) FILTER (WHERE status = 'completed'),0) AS credit_given,
            COALESCE(SUM(discount_total) FILTER (WHERE status <> 'voided'),0) AS discounts,
            COUNT(*) FILTER (WHERE status = 'voided')::int AS voids
     FROM sales_v2 WHERE cash_session_id = $1`, [s.id]
  );
  const byMethod = { cash: 0, transfer: 0, pos: 0, other: 0 };
  const byKind = { sale: 0, debt: 0, refund: 0, deposit: 0 };
  for (const p of pays.rows) { byMethod[p.method] += Number(p.total); byKind[p.kind] += Number(p.total); }
  const expenses = { cash: 0, transfer: 0, pos: 0, other: 0 };
  for (const e of exp.rows) expenses[e.method] = Number(e.total);
  const expectedCash = money(Number(s.opening_float) + byMethod.cash - expenses.cash);
  return {
    session: s,
    sales: sales.rows[0],
    moneyIn: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, money(v)])),
    byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, money(v)])),
    expenses,
    expectedCash,
  };
}

r.get('/till/current', wrap(async (req) => {
  const loc = branchOf(req);
  const { rows } = await pool.query(
    `SELECT s.*, u.name AS opened_by_name FROM cash_sessions s LEFT JOIN users u ON u.id = s.opened_by
     WHERE s.location_id = $1 AND s.status = 'open'`, [loc]
  );
  if (!rows[0]) return { session: null };
  return sessionReport(pool, rows[0]);
}));

r.post('/till/open', wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  const existing = await pool.query("SELECT * FROM cash_sessions WHERE location_id = $1 AND status = 'open'", [loc]);
  if (existing.rows[0]) return sessionReport(pool, existing.rows[0]);
  const { rows } = await pool.query(
    'INSERT INTO cash_sessions (client_id, location_id, opened_by, opening_float, note) VALUES ($1,$2,$3,$4,$5) RETURNING *',
    [b.clientId || null, loc, req.user.userId, money(b.openingFloat), b.note || '']
  );
  await audit(pool, req, 'open_till', 'cash_session', rows[0].id, { float: b.openingFloat });
  return sessionReport(pool, rows[0]);
}));

// End of day: count the cash, see the difference
r.post('/till/close', wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  if (b.countedCash === undefined || b.countedCash === null || b.countedCash === '') throw bad('Count the cash in the drawer and enter it');
  return tx(async (db) => {
    const s = (await db.query("SELECT * FROM cash_sessions WHERE location_id = $1 AND status = 'open' FOR UPDATE", [loc])).rows[0];
    if (!s) throw bad('The till is not open');
    const rep = await sessionReport(db, s);
    const counted = money(b.countedCash);
    const diff = money(counted - rep.expectedCash);
    const { rows } = await db.query(
      `UPDATE cash_sessions SET status = 'closed', closed_by = $1, closed_at = now(), expected_cash = $2, counted_cash = $3,
         difference = $4, note = CONCAT(note, CASE WHEN $5 <> '' THEN ' | ' || $5 ELSE '' END) WHERE id = $6 RETURNING *`,
      [req.user.userId, rep.expectedCash, counted, diff, b.note || '', s.id]
    );
    await audit(db, req, 'close_till', 'cash_session', s.id, { expected: rep.expectedCash, counted, diff });
    return sessionReport(db, rows[0]);
  });
}));

r.get('/till/sessions', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT s.*, o.name AS opened_by_name, c.name AS closed_by_name, l.name AS location_name
     FROM cash_sessions s LEFT JOIN users o ON o.id = s.opened_by LEFT JOIN users c ON c.id = s.closed_by
     JOIN locations l ON l.id = s.location_id
     WHERE ($1::int IS NULL OR s.location_id = $1) ORDER BY s.opened_at DESC LIMIT 200`, [loc]
  );
  return { sessions: rows };
}));

r.get('/till/sessions/:id', wrap(async (req) => {
  const { rows } = await pool.query(
    `SELECT s.*, o.name AS opened_by_name, c.name AS closed_by_name, l.name AS location_name FROM cash_sessions s
     LEFT JOIN users o ON o.id = s.opened_by LEFT JOIN users c ON c.id = s.closed_by JOIN locations l ON l.id = s.location_id WHERE s.id = $1`,
    [req.params.id]
  );
  if (!rows[0] || (req.user.role !== 'owner' && rows[0].location_id !== req.user.locationId)) throw notFound('Session not found');
  return sessionReport(pool, rows[0]);
}));

// ---------- Expenses ----------
r.get('/expenses', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const params = [loc]; let extra = '';
  if (req.query.from) { params.push(req.query.from); extra += ` AND e.timestamp >= $${params.length}`; }
  if (req.query.to) { params.push(req.query.to); extra += ` AND e.timestamp < $${params.length}`; }
  const { rows } = await pool.query(
    `SELECT e.*, u.name AS user_name, l.name AS location_name FROM expenses e LEFT JOIN users u ON u.id = e.user_id
     JOIN locations l ON l.id = e.location_id
     WHERE e.deleted_at IS NULL AND ($1::int IS NULL OR e.location_id = $1) ${extra} ORDER BY e.timestamp DESC LIMIT 500`, params
  );
  return { expenses: rows };
}));

r.post('/expenses', wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  const amount = money(b.amount);
  if (amount <= 0) throw bad('Enter the amount spent');
  const session = (await pool.query("SELECT id FROM cash_sessions WHERE location_id = $1 AND status = 'open'", [loc])).rows[0];
  const { rows } = await pool.query(
    `INSERT INTO expenses (client_id, location_id, user_id, category, amount, method, note, cash_session_id, timestamp)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9, now()))
     ON CONFLICT (client_id) DO UPDATE SET updated_at = expenses.updated_at RETURNING *`,
    [b.clientId || null, loc, req.user.userId, b.category || 'General', amount,
      ['cash', 'transfer', 'pos', 'other'].includes(b.method) ? b.method : 'cash', b.note || '', session ? session.id : null, b.timestamp || null]
  );
  await audit(pool, req, 'create', 'expense', rows[0].id, { amount, category: b.category });
  return { expense: rows[0] };
}));

r.delete('/expenses/:id', requireRole('manager'), wrap(async (req) => {
  await pool.query('UPDATE expenses SET deleted_at = now(), updated_at = now() WHERE id = $1', [req.params.id]);
  await audit(pool, req, 'delete', 'expense', Number(req.params.id));
  return { ok: true };
}));

module.exports = r;
