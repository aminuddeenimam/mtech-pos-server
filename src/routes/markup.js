// Mark-up balances and cash-outs.
// Each branch earns mark-up only on what customers have actually paid (see PAID_F in reports.js).
// Of the earned mark-up, the owner (CEO) gets markupCeoSharePct % of the positive mark-up; the shop (occupant) keeps the rest.
// Cash-outs are recorded against either side; what is left is "available". Unpaid invoices hold "receivable" mark-up.
// The owner sees only the owner's side; the branch manager sees both sides of their own branch.
const express = require('express');
const { pool, tx, wrap, bad, notFound, forbidden, requireRole, money, audit } = require('../lib');
const { PAID_F } = require('./reports');

const r = express.Router();
const M = requireRole('manager');
const sharePct = async (db = pool) => Number((((await db.query("SELECT value FROM settings WHERE key = 'sales'")).rows[0] || {}).value || {}).markupCeoSharePct || 0);
const scope = (req) => (req.user.role === 'owner' ? (Number(req.query.locationId || (req.body || {}).locationId) || null) : req.user.locationId);

async function balances(db, loc) {
  const full = `((sl.line_total / NULLIF(sl.qty,0)) - sl.list_price) * (sl.qty - sl.returned_qty)`;
  const rows = (await db.query(
    `SELECT l.id, l.name,
       COALESCE(SUM(GREATEST(${full} * ${PAID_F}, 0)),0) AS up_earned,
       COALESCE(SUM(${full} * ${PAID_F}),0) AS net_earned,
       COALESCE(SUM(GREATEST(${full} * (1 - ${PAID_F}), 0)),0) AS up_receivable,
       COALESCE(SUM(${full} * (1 - ${PAID_F})),0) AS net_receivable
     FROM locations l
     LEFT JOIN sales_v2 s ON s.location_id = l.id AND s.status IN ('completed','layaway')
     LEFT JOIN sale_lines_v2 sl ON sl.sale_id = s.id AND sl.list_price IS NOT NULL
     WHERE ($1::int IS NULL OR l.id = $1) GROUP BY l.id ORDER BY l.id`, [loc])).rows;
  const paid = (await db.query(
    `SELECT location_id, party, COALESCE(SUM(amount),0) AS amt FROM markup_payouts WHERE deleted_at IS NULL AND ($1::int IS NULL OR location_id = $1) GROUP BY 1, 2`, [loc])).rows;
  const out = (id, party) => Number((paid.find((p) => p.location_id === id && p.party === party) || {}).amt || 0);
  const pct = await sharePct(db);
  return { pct, branches: rows.map((b) => {
    const ownerEarned = money(Number(b.up_earned) * pct / 100);
    const ownerRcv = money(Number(b.up_receivable) * pct / 100);
    const branchEarned = money(Number(b.net_earned) - ownerEarned);
    const branchRcv = money(Number(b.net_receivable) - ownerRcv);
    return {
      id: b.id, name: b.name,
      owner: { earned: ownerEarned, receivable: ownerRcv, cashedOut: money(out(b.id, 'owner')), available: money(ownerEarned - out(b.id, 'owner')) },
      branch: { earned: branchEarned, receivable: branchRcv, cashedOut: money(out(b.id, 'branch')), available: money(branchEarned - out(b.id, 'branch')) },
    };
  }) };
}

const forOwner = (b) => ({ id: b.id, name: b.name, owner: b.owner }); // the owner does not see the shop's side

r.get('/markup/balance', M, wrap(async (req) => {
  const { pct, branches } = await balances(pool, scope(req));
  const list = req.user.role === 'owner' ? branches.map(forOwner) : branches;
  const sum = (side, k) => money(list.reduce((a, b) => a + (b[side] ? b[side][k] : 0), 0));
  const totals = { owner: { earned: sum('owner', 'earned'), receivable: sum('owner', 'receivable'), cashedOut: sum('owner', 'cashedOut'), available: sum('owner', 'available') } };
  if (req.user.role !== 'owner') totals.branch = { earned: sum('branch', 'earned'), receivable: sum('branch', 'receivable'), cashedOut: sum('branch', 'cashedOut'), available: sum('branch', 'available') };
  return { ceoSharePct: pct, branches: list, totals };
}));

r.get('/markup/payouts', M, wrap(async (req) => {
  const loc = scope(req);
  const rows = (await pool.query(
    `SELECT p.*, l.name AS location_name, u.name AS user_name FROM markup_payouts p JOIN locations l ON l.id = p.location_id LEFT JOIN users u ON u.id = p.user_id
     WHERE p.deleted_at IS NULL AND ($1::int IS NULL OR p.location_id = $1) AND ($2::boolean OR p.party = 'owner')
     ORDER BY p.timestamp DESC LIMIT 200`, [loc, req.user.role !== 'owner'])).rows;
  return { payouts: rows };
}));

// record a cash-out: { party: 'owner' | 'branch', amount, method, note, locationId (owner) }
r.post('/markup/payouts', M, wrap(async (req) => tx(async (db) => {
  const b = req.body || {};
  if (b.clientId) { const d = (await db.query('SELECT * FROM markup_payouts WHERE client_id = $1', [String(b.clientId)])).rows[0]; if (d) return { payout: d, duplicate: true }; }
  const loc = scope(req);
  if (!loc) throw bad('Choose the branch');
  const party = b.party === 'branch' ? 'branch' : b.party === 'owner' ? 'owner' : null;
  if (!party) throw bad('Choose whose mark-up is being cashed out');
  if (party === 'branch' && req.user.role === 'owner') throw forbidden("The shop's own mark-up is cashed out by the branch manager");
  const amount = money(Number(b.amount));
  if (!(amount > 0)) throw bad('Enter the amount');
  await db.query('SELECT pg_advisory_xact_lock(424242, $1)', [loc]); // one cash-out at a time per branch
  const bal = (await balances(db, loc)).branches[0];
  const avail = bal[party].available;
  if (amount > avail + 0.001) throw bad(`Only ₦${Math.max(avail, 0).toLocaleString('en-NG')} is available to cash out (mark-up on unpaid invoices is not available yet)`);
  const method = ['cash', 'transfer', 'pos', 'other'].includes(b.method) ? b.method : 'cash';
  const { rows: [p] } = await db.query(
    `INSERT INTO markup_payouts (client_id, location_id, party, amount, method, note, user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [b.clientId ? String(b.clientId).slice(0, 64) : null, loc, party, amount, method, String(b.note || '').slice(0, 200), req.user.userId]);
  await audit(db, req, 'markup_payout', 'markup_payout', p.id, { party, amount, method });
  return { payout: p };
})));

// undo a wrong entry (manager of that branch, or the owner for the owner's side)
r.delete('/markup/payouts/:id', M, wrap(async (req) => {
  const p = (await pool.query('SELECT * FROM markup_payouts WHERE id = $1 AND deleted_at IS NULL', [Number(req.params.id) || 0])).rows[0];
  if (!p) throw notFound('Not found');
  if (req.user.role === 'owner' ? p.party !== 'owner' : p.location_id !== req.user.locationId) throw forbidden('Not allowed');
  await pool.query('UPDATE markup_payouts SET deleted_at = now(), deleted_by = $1 WHERE id = $2', [req.user.userId, p.id]);
  await audit(pool, req, 'delete', 'markup_payout', p.id, { amount: p.amount, party: p.party });
  return { ok: true };
}));

module.exports = r;
