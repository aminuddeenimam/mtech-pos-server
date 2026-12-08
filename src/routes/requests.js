// ITEM REQUESTS between branches ("please send us 5 × iPhone 11 screen") and NOTIFICATIONS (red / blue dots).
// Flow: branch A asks branch B → B sends (becomes a transfer) or declines → A confirms when the transfer arrives.
const express = require('express');
const { pool, tx, wrap, bad, forbidden, notFound, int, audit, docNo, branchOf, notify, doneNotify } = require('../lib');
const { createTransfer } = require('./stockops');

const r = express.Router();
const mine = (req, locId) => req.user.role === 'owner' || req.user.locationId === locId;
const locName = async (db, id) => ((await db.query('SELECT name FROM locations WHERE id = $1', [id])).rows[0] || {}).name || 'A branch';

async function loadRequest(db, id) {
  const { rows } = await db.query(
    `SELECT q.*, f.name AS from_name, t.name AS to_name, u.name AS user_name, rb.name AS responded_by_name, tr.transfer_no, tr.status AS transfer_status
     FROM item_requests q JOIN locations f ON f.id = q.from_location_id JOIN locations t ON t.id = q.to_location_id
     LEFT JOIN users u ON u.id = q.user_id LEFT JOIN users rb ON rb.id = q.responded_by LEFT JOIN transfers tr ON tr.id = q.transfer_id
     WHERE q.id = $1`, [id]);
  if (!rows[0]) return null;
  const q = rows[0];
  q.lines = (await db.query(
    `SELECT l.*, COALESCE(s.qty, 0) AS their_stock, COALESCE(m.qty, 0) AS our_stock FROM item_request_lines l
     LEFT JOIN stock s ON s.product_id = l.product_id AND s.location_id = $2
     LEFT JOIN stock m ON m.product_id = l.product_id AND m.location_id = $3
     WHERE l.request_id = $1 ORDER BY l.id`, [id, q.to_location_id, q.from_location_id])).rows;
  return q;
}

// list: box=incoming (asked of my branch) | outgoing (my branch asked) | all
r.get('/requests', wrap(async (req) => {
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const box = ['incoming', 'outgoing'].includes(req.query.box) ? req.query.box : 'all';
  const cond = loc == null ? 'TRUE' : box === 'incoming' ? 'q.to_location_id = $1' : box === 'outgoing' ? 'q.from_location_id = $1' : '(q.to_location_id = $1 OR q.from_location_id = $1)';
  const { rows } = await pool.query(
    `SELECT q.*, f.name AS from_name, t.name AS to_name, u.name AS user_name, tr.transfer_no,
       (SELECT COALESCE(SUM(qty),0)::int FROM item_request_lines WHERE request_id = q.id) AS units,
       (SELECT string_agg(qty || ' × ' || name, ', ' ORDER BY id) FROM item_request_lines WHERE request_id = q.id) AS summary
     FROM item_requests q JOIN locations f ON f.id = q.from_location_id JOIN locations t ON t.id = q.to_location_id
     LEFT JOIN users u ON u.id = q.user_id LEFT JOIN transfers tr ON tr.id = q.transfer_id
     WHERE ${cond} ORDER BY (q.status = 'open') DESC, q.created_at DESC LIMIT 300`, loc == null ? [] : [loc]);
  return { requests: rows };
}));

r.get('/requests/:id', wrap(async (req) => {
  const q = await loadRequest(pool, req.params.id);
  if (!q || !(mine(req, q.from_location_id) || mine(req, q.to_location_id))) throw notFound('Request not found');
  return { request: q };
}));

// Ask another branch for items
r.post('/requests', wrap(async (req) => {
  const b = req.body || {};
  const from = branchOf(req);
  const to = Number(b.toLocationId);
  if (!from) throw bad('Choose your branch first');
  if (!to || to === from) throw bad('Choose the branch you are asking');
  const lines = (b.lines || []).map((l) => ({ productId: Number(l.productId), qty: int(l.qty) })).filter((l) => l.productId && l.qty > 0);
  if (!lines.length) throw bad('Add the items you need');
  return tx(async (db) => {
    if (b.clientId) {
      const d = (await db.query('SELECT id FROM item_requests WHERE client_id = $1', [b.clientId])).rows[0];
      if (d) return { request: await loadRequest(db, d.id) };
    }
    const { rows: [q] } = await db.query(
      'INSERT INTO item_requests (client_id, request_no, from_location_id, to_location_id, note, user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, request_no',
      [b.clientId || null, docNo('RQ', b.clientId), from, to, String(b.note || ''), req.user.userId]);
    let units = 0;
    for (const l of lines) {
      const p = (await db.query('SELECT name FROM products WHERE id = $1 AND deleted_at IS NULL', [l.productId])).rows[0];
      if (!p) { const e = bad('Some items on this device are out of date (they were removed on the server). Refresh and add them again.'); e.code = 'STALE_ITEM'; throw e; }
      await db.query('INSERT INTO item_request_lines (request_id, product_id, name, qty) VALUES ($1,$2,$3,$4)', [q.id, l.productId, p.name, l.qty]);
      units += l.qty;
    }
    if (!units) throw bad('Add the items you need');
    await notify(db, { locationId: to, kind: 'request_new', level: 'action', title: `${await locName(db, from)} is asking for ${units} item${units === 1 ? '' : 's'}`,
      body: `${q.request_no}${b.note ? ` — ${b.note}` : ''}`, link: `#/requests?id=${q.id}`, refType: 'request', refId: q.id, actorId: req.user.userId });
    await audit(db, req, 'request', 'item_request', q.id, { to, units });
    return { request: await loadRequest(db, q.id) };
  });
}));

// The asked branch sends the items: becomes a transfer (they may send fewer, or a different quantity)
r.post('/requests/:id/send', wrap(async (req) => {
  const b = req.body || {};
  return tx(async (db) => {
    const q = await loadRequest(db, req.params.id);
    if (!q || !mine(req, q.to_location_id)) throw notFound('Request not found');
    if (q.status !== 'open') throw bad(`This request is already ${q.status}`);
    const lines = Array.isArray(b.lines) && b.lines.length ? b.lines : q.lines.map((l) => ({ productId: l.product_id, qty: l.qty }));
    const t = await createTransfer(db, req, { from: q.to_location_id, to: q.from_location_id, lines, note: b.note || `For request ${q.request_no}`, priceMode: b.priceMode, clientId: b.clientId, requestNo: q.request_no });
    await db.query("UPDATE item_requests SET status = 'sent', transfer_id = $1, responded_by = $2, response_note = $3, updated_at = now() WHERE id = $4",
      [t.id, req.user.userId, String(b.note || ''), q.id]);
    await doneNotify(db, 'request', q.id, 'request_new');
    await audit(db, req, 'request_send', 'item_request', q.id, { transfer: t.transfer_no });
    return { request: await loadRequest(db, q.id), transfer: t };
  });
}));

r.post('/requests/:id/decline', wrap(async (req) => {
  const b = req.body || {};
  return tx(async (db) => {
    const q = await loadRequest(db, req.params.id);
    if (!q || !mine(req, q.to_location_id)) throw notFound('Request not found');
    if (q.status !== 'open') throw bad(`This request is already ${q.status}`);
    await db.query("UPDATE item_requests SET status = 'declined', responded_by = $1, response_note = $2, updated_at = now() WHERE id = $3", [req.user.userId, String(b.note || ''), q.id]);
    await doneNotify(db, 'request', q.id, 'request_new');
    await notify(db, { locationId: q.from_location_id, kind: 'request_declined', title: `${q.to_name} cannot send ${q.request_no}`,
      body: b.note ? String(b.note) : 'Your request was declined.', link: `#/requests?id=${q.id}`, refType: 'request', refId: q.id, actorId: req.user.userId });
    return { request: await loadRequest(db, q.id) };
  });
}));

r.post('/requests/:id/cancel', wrap(async (req) => {
  return tx(async (db) => {
    const q = await loadRequest(db, req.params.id);
    if (!q || !mine(req, q.from_location_id)) throw notFound('Request not found');
    if (q.status !== 'open') throw bad(`This request is already ${q.status}`);
    await db.query("UPDATE item_requests SET status = 'cancelled', updated_at = now() WHERE id = $1", [q.id]);
    await doneNotify(db, 'request', q.id, 'request_new');
    await notify(db, { locationId: q.to_location_id, kind: 'request_cancelled', title: `${q.from_name} cancelled ${q.request_no}`, body: 'They no longer need these items.', link: `#/requests?id=${q.id}`, refType: 'request', refId: q.id, actorId: req.user.userId });
    return { request: await loadRequest(db, q.id) };
  });
}));

// ---------- Notifications ----------
// red = things waiting for this branch (requests to answer, transfers to receive); blue = unread messages
r.get('/notifications', wrap(async (req) => {
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const where = loc == null ? 'TRUE' : 'n.location_id = $2';
  const params = loc == null ? [req.user.userId] : [req.user.userId, loc];
  const { rows } = await pool.query(
    `SELECT n.*, l.name AS location_name, u.name AS actor_name, (r.user_id IS NOT NULL) AS read
     FROM notifications n JOIN locations l ON l.id = n.location_id LEFT JOIN users u ON u.id = n.actor_id
     LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
     WHERE ${where} ORDER BY n.id DESC LIMIT 40`, params);
  const lp = loc == null ? [] : [loc];
  const reqs = (await pool.query(`SELECT COUNT(*)::int AS n FROM item_requests WHERE status = 'open' ${loc == null ? '' : 'AND to_location_id = $1'}`, lp)).rows[0].n;
  const trs = (await pool.query(`SELECT COUNT(*)::int AS n FROM transfers WHERE status = 'sent' ${loc == null ? '' : 'AND to_location_id = $1'}`, lp)).rows[0].n;
  const unread = (await pool.query(
    `SELECT COUNT(*)::int AS n FROM notifications n LEFT JOIN notification_reads r ON r.notification_id = n.id AND r.user_id = $1
     WHERE r.user_id IS NULL AND n.created_at > now() - interval '30 days' AND ${where}`, params)).rows[0].n;
  const ch = require('./chat');
  const chat = await ch.unreadFor(req.user.userId);
  return { notifications: rows, counts: { requests: reqs, transfers: trs, action: reqs + trs, unread, chat }, chatLatest: chat ? await ch.latestFor(req.user.userId) : null };
}));

r.post('/notifications/read', wrap(async (req) => {
  const b = req.body || {};
  const loc = req.user.role === 'owner' ? null : req.user.locationId;
  if (b.all) {
    await pool.query(`INSERT INTO notification_reads (notification_id, user_id)
      SELECT id, $1 FROM notifications WHERE ($2::int IS NULL OR location_id = $2) ON CONFLICT DO NOTHING`, [req.user.userId, loc]);
  } else {
    const ids = (b.ids || []).map(Number).filter(Boolean);
    if (ids.length) await pool.query(`INSERT INTO notification_reads (notification_id, user_id)
      SELECT id, $1 FROM notifications WHERE id = ANY($2::int[]) AND ($3::int IS NULL OR location_id = $3) ON CONFLICT DO NOTHING`, [req.user.userId, ids, loc]);
  }
  return { ok: true };
}));

module.exports = r;
