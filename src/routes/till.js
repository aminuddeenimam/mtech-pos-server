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
    `SELECT method, kind, COALESCE(SUM(amount),0) AS total FROM expenses WHERE cash_session_id = $1 AND deleted_at IS NULL GROUP BY method, kind`, [s.id]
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
  const outByKind = { expense: 0, boss: 0, remittance: 0 };
  for (const e of exp.rows) { expenses[e.method] += Number(e.total); outByKind[e.kind] += Number(e.total); }
  const expectedCash = money(Number(s.opening_float) + byMethod.cash - expenses.cash);
  return {
    session: s,
    sales: sales.rows[0],
    moneyIn: Object.fromEntries(Object.entries(byMethod).map(([k, v]) => [k, money(v)])),
    byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, money(v)])),
    expenses,
    outByKind,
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
r.get('/expenses', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const params = [loc]; let extra = '';
  if (req.query.from) { params.push(req.query.from); extra += ` AND e.timestamp >= $${params.length}`; }
  if (req.query.to) { params.push(req.query.to); extra += ` AND e.timestamp < $${params.length}`; }
  if (req.query.kind) { params.push(req.query.kind); extra += ` AND e.kind = $${params.length}`; }
  if (req.user.role === 'cashier') { params.push(req.user.userId); extra += ` AND e.user_id = $${params.length}`; } // cashiers see their own
  const { rows } = await pool.query(
    `SELECT e.id, e.client_id, e.location_id, e.user_id, e.category, e.amount, e.method, e.note, e.kind, e.reference, e.attachment_id, e.timestamp,
            u.name AS user_name, l.name AS location_name FROM expenses e LEFT JOIN users u ON u.id = e.user_id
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
  const kind = ['expense', 'boss', 'remittance'].includes(b.kind) ? b.kind : 'expense';
  if (b.clientId) {
    const dup = (await pool.query('SELECT * FROM expenses WHERE client_id = $1', [b.clientId])).rows[0];
    if (dup) return { expense: dup, duplicate: true };
  }
  let attachmentId = null;
  if (b.photo) {
    const m = /^data:(image\/(jpeg|png|webp));base64,[A-Za-z0-9+/]+={0,2}$/.exec(String(b.photo));
    if (!m) throw bad('The photo must be a picture');
    if (b.photo.length > 1500000) throw bad('The photo is too large');
    attachmentId = (await pool.query('INSERT INTO attachments (user_id, mime, data, bytes) VALUES ($1,$2,$3,$4) RETURNING id',
      [req.user.userId, m[1], b.photo, Math.round(b.photo.length * 0.75)])).rows[0].id;
  }
  // the day it happened: today by default, or an earlier day recorded late (never the future, at most a year back)
  let when = null;
  if (b.timestamp) {
    when = new Date(b.timestamp);
    if (Number.isNaN(when.getTime())) throw bad('The date is not valid');
    if (when.getTime() > Date.now() + 5 * 60 * 1000) throw bad('The date cannot be in the future');
    if (when.getTime() < Date.now() - 366 * 86400000) throw bad('The date is more than a year ago');
  }
  const lagosDay = (d) => new Date(d.getTime() + 3600000).toISOString().slice(0, 10);
  const lateEntry = when && lagosDay(when) !== lagosDay(new Date());
  // only today's money out counts against the till that is open now
  const session = lateEntry ? null : (await pool.query("SELECT id FROM cash_sessions WHERE location_id = $1 AND status = 'open'", [loc])).rows[0];
  const { rows } = await pool.query(
    `INSERT INTO expenses (client_id, location_id, user_id, category, amount, method, note, cash_session_id, timestamp, kind, reference, attachment_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9, now()), $10, $11, $12) RETURNING *`,
    [b.clientId || null, loc, req.user.userId, b.category || (kind === 'remittance' ? 'Paid to boss' : kind === 'boss' ? 'Boss request' : 'General'), amount,
      ['cash', 'transfer', 'pos', 'other'].includes(b.method) ? b.method : 'cash', b.note || '', session ? session.id : null, when ? when.toISOString() : null, kind, b.reference || '', attachmentId]
  );
  await audit(pool, req, kind === 'remittance' ? 'paid_to_boss' : kind === 'boss' ? 'boss_request' : 'create', 'expense', rows[0].id, { amount, category: b.category, kind, ...(lateEntry ? { forDay: lagosDay(when) } : {}) });
  return { expense: rows[0] };
}));

r.get('/attachments/:id', wrap(async (req) => {
  const { rows } = await pool.query(
    `SELECT a.data, e.location_id FROM attachments a LEFT JOIN expenses e ON e.attachment_id = a.id WHERE a.id = $1`, [req.params.id]);
  if (!rows[0]) throw notFound('Photo not found');
  if (req.user.role !== 'owner' && rows[0].location_id && rows[0].location_id !== req.user.locationId) throw notFound('Photo not found');
  return { data: rows[0].data };
}));

// Daily money report for one branch: received − expenses − boss requests − paid to boss = left at the branch
r.get('/reports/daily', wrap(async (req) => {
  const loc = branchOf(req);
  const day = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : new Date(Date.now() + 3600e3).toISOString().slice(0, 10);
  const from = new Date(`${day}T00:00:00+01:00`).toISOString(); const to = new Date(new Date(from).getTime() + 864e5).toISOString();
  const P = [from, to, loc];
  const pay = (await pool.query(
    `SELECT method, kind, COALESCE(SUM(amount),0) AS total, COUNT(*)::int AS n FROM payments
     WHERE timestamp >= $1 AND timestamp < $2 AND location_id = $3 GROUP BY method, kind`, P)).rows;
  const sales = (await pool.query(
    `SELECT COUNT(*)::int AS count, COALESCE(SUM(total),0) AS total, COALESCE(SUM(balance_due),0) AS credit
     FROM sales_v2 WHERE status = 'completed' AND timestamp >= $1 AND timestamp < $2 AND location_id = $3`, P)).rows[0];
  const out = (await pool.query(
    `SELECT e.id, e.kind, e.category, e.amount, e.method, e.note, e.reference, e.attachment_id, e.timestamp, u.name AS user_name
     FROM expenses e LEFT JOIN users u ON u.id = e.user_id
     WHERE e.deleted_at IS NULL AND e.timestamp >= $1 AND e.timestamp < $2 AND e.location_id = $3 ORDER BY e.timestamp`, P)).rows;
  const sumP = (f) => money(pay.filter(f).reduce((a, x) => a + Number(x.total), 0));
  const sumE = (k, m) => money(out.filter((e) => e.kind === k && (!m || e.method === m)).reduce((a, e) => a + Number(e.amount), 0));
  const received = sumP(() => true);
  const cashIn = sumP((x) => x.method === 'cash');
  const totals = {
    received, atSale: sumP((x) => ['sale', 'deposit'].includes(x.kind)), debtPayments: sumP((x) => x.kind === 'debt'), refunds: sumP((x) => x.kind === 'refund'),
    cash: cashIn, transfer: sumP((x) => x.method === 'transfer'), pos: sumP((x) => x.method === 'pos'), other: sumP((x) => x.method === 'other'),
    expenses: sumE('expense'), boss: sumE('boss'), paidToBoss: sumE('remittance'),
  };
  totals.left = money(received - totals.expenses - totals.boss - totals.paidToBoss);
  totals.cashLeft = money(cashIn - sumE('expense', 'cash') - sumE('boss', 'cash') - sumE('remittance', 'cash'));
  const branch = (await pool.query('SELECT name FROM locations WHERE id = $1', [loc])).rows[0];
  return { date: day, branch: branch ? branch.name : '', sales, totals, out };
}));

r.delete('/expenses/:id', requireRole('manager'), wrap(async (req) => {
  await pool.query('UPDATE expenses SET deleted_at = now(), updated_at = now() WHERE id = $1', [req.params.id]);
  await audit(pool, req, 'delete', 'expense', Number(req.params.id));
  return { ok: true };
}));

module.exports = r;
module.exports.sessionReport = sessionReport;
