// ITEMS ISSUED TO THE BOSS — stock the owner collects from a branch without paying.
// For the accountant this is an owner's drawing: stock goes down, it is not a sale (no revenue, no mark-up)
// and not a loss. Staff record it; the owner confirms it (or rejects it, which puts the stock back).
const express = require('express');
const { pool, tx, wrap, bad, forbidden, notFound, atLeast, branchOf, money, int, audit, moveStock, docNo, notify } = require('../lib');
const { resolveId } = require('./catalog');

const r = express.Router();
const PURPOSES = ['personal', 'gift', 'resell', 'pay_later', 'other'];
const PURPOSE_LABEL = { personal: 'personal use', gift: 'gave to someone', resell: 'to sell elsewhere', pay_later: 'will pay later', other: 'other' };

async function load(db, id, seeCost) {
  const c = (await db.query(`SELECT b.*, l.name AS branch, u.name AS by_name, d.name AS decided_by_name
      FROM boss_collections b JOIN locations l ON l.id = b.location_id LEFT JOIN users u ON u.id = b.user_id LEFT JOIN users d ON d.id = b.decided_by
      WHERE b.id = $1`, [id])).rows[0];
  if (!c) return null;
  c.lines = (await db.query(`SELECT bl.product_id, p.name, p.brand, p.category, bl.qty, bl.unit_price${seeCost ? ', bl.unit_cost' : ''}
      FROM boss_collection_lines bl JOIN products p ON p.id = bl.product_id WHERE bl.collection_id = $1 ORDER BY bl.id`, [id])).rows
    .map((l) => ({ ...l, unit_price: Number(l.unit_price), ...(seeCost ? { unit_cost: Number(l.unit_cost) } : {}) }));
  c.total_value = Number(c.total_value);
  if (seeCost) c.total_cost = Number(c.total_cost); else delete c.total_cost;
  return c;
}

// list: ?status=pending|confirmed|rejected&from&to  (owner: one branch or all)
r.get('/boss-collections', wrap(async (req) => {
  if (req.user.role === 'viewer') throw forbidden('Not for viewers');
  const loc = branchOf(req, { required: false });
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  const status = ['pending', 'confirmed', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const seeCost = atLeast(req, 'manager');
  const { rows } = await pool.query(`SELECT b.id, b.doc_no, b.timestamp, b.status, b.purpose, b.note, b.total_value${seeCost ? ', b.total_cost' : ''},
      l.name AS branch, u.name AS by_name,
      (SELECT COALESCE(SUM(qty),0)::int FROM boss_collection_lines WHERE collection_id = b.id) AS units,
      (SELECT string_agg(p.name || ' ×' || bl.qty, ', ' ORDER BY bl.id) FROM boss_collection_lines bl JOIN products p ON p.id = bl.product_id WHERE bl.collection_id = b.id) AS items
    FROM boss_collections b JOIN locations l ON l.id = b.location_id LEFT JOIN users u ON u.id = b.user_id
    WHERE ($1::int IS NULL OR b.location_id = $1) AND ($2::text IS NULL OR b.status = $2)
      AND ($3::timestamptz IS NULL OR b.timestamp >= $3) AND ($4::timestamptz IS NULL OR b.timestamp < $4)
    ORDER BY b.timestamp DESC, b.id DESC LIMIT 500`, [loc, status, from, to]);
  const n = (x) => Number(x || 0);
  const live = rows.filter((x) => x.status !== 'rejected');
  return {
    collections: rows.map((x) => ({ ...x, total_value: n(x.total_value), ...(seeCost ? { total_cost: n(x.total_cost) } : {}) })),
    totals: { count: live.length, units: live.reduce((a, x) => a + x.units, 0), value: money(live.reduce((a, x) => a + n(x.total_value), 0)),
      ...(seeCost ? { cost: money(live.reduce((a, x) => a + n(x.total_cost), 0)) } : {}),
      pending: rows.filter((x) => x.status === 'pending').length },
  };
}));

r.get('/boss-collections/:id', wrap(async (req) => {
  if (req.user.role === 'viewer') throw forbidden('Not for viewers');
  const c = await load(pool, Number(req.params.id), atLeast(req, 'manager'));
  if (!c) throw notFound('Not found');
  if (req.user.role !== 'owner' && c.location_id !== req.user.locationId) throw forbidden('Not your branch');
  return { collection: c };
}));

// body: { clientId, lines: [{ productId | productClientId, qty }], purpose, note, timestamp?, locationId (owner) }
r.post('/boss-collections', wrap(async (req) => {
  if (!atLeast(req, 'cashier')) throw forbidden('Not allowed');
  const b = req.body || {};
  const loc = branchOf(req);
  const purpose = PURPOSES.includes(b.purpose) ? b.purpose : 'personal';
  if (!Array.isArray(b.lines) || !b.lines.length) throw bad('Add at least one item');
  if (b.lines.length > 200) throw bad('Too many lines');
  const when = b.timestamp ? new Date(b.timestamp) : new Date();
  if (isNaN(when) || when > new Date(Date.now() + 5 * 60e3)) throw bad('Wrong date');
  if (b.clientId) { // sent twice (offline resend): same answer
    const had = (await pool.query('SELECT id FROM boss_collections WHERE client_id = $1', [String(b.clientId)])).rows[0];
    if (had) return { collection: await load(pool, had.id, atLeast(req, 'manager')), duplicate: true };
  }
  const isOwner = req.user.role === 'owner';
  const id = await tx(async (db) => {
    const lines = [];
    for (const l of b.lines) {
      const pid = await resolveId(db, 'products', l.productId, l.productClientId);
      const qty = int(l.qty);
      if (!pid) throw bad('Unknown item');
      if (qty <= 0 || qty > 100000) throw bad('Quantity must be at least 1');
      const p = (await db.query('SELECT id, name, retail_price, cost_price FROM products WHERE id = $1 AND deleted_at IS NULL', [pid])).rows[0];
      if (!p) throw bad('Unknown item');
      const have = (await db.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = $2', [pid, loc])).rows[0];
      if (!have || have.qty < qty) throw bad(`Only ${have ? have.qty : 0} ${p.name} in stock here`);
      lines.push({ pid, qty, price: money(p.retail_price), cost: money(p.cost_price), name: p.name });
    }
    const totalValue = money(lines.reduce((a, l) => a + l.price * l.qty, 0));
    const totalCost = money(lines.reduce((a, l) => a + l.cost * l.qty, 0));
    const no = docNo('BOSS', b.clientId || `${Date.now()}${Math.random()}`, when);
    const c = (await db.query(`INSERT INTO boss_collections (client_id, doc_no, location_id, user_id, purpose, note, status, total_value, total_cost, decided_by, decided_at, timestamp)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [b.clientId || null, no, loc, req.user.userId, purpose, String(b.note || '').slice(0, 500), isOwner ? 'confirmed' : 'pending', totalValue, totalCost,
        isOwner ? req.user.userId : null, isOwner ? new Date() : null, when])).rows[0];
    for (const l of lines) {
      await db.query('INSERT INTO boss_collection_lines (collection_id, product_id, qty, unit_price, unit_cost) VALUES ($1,$2,$3,$4,$5)', [c.id, l.pid, l.qty, l.price, l.cost]);
      await moveStock(db, { productId: l.pid, locationId: loc, change: -l.qty, reason: 'owner_take', refType: 'boss', refId: c.id, note: `Issued to boss (${PURPOSE_LABEL[purpose]})`, userId: req.user.userId, timestamp: when });
    }
    await audit(db, req, 'boss_collection', 'boss_collection', c.id, { units: lines.reduce((a, l) => a + l.qty, 0), value: totalValue, purpose });
    if (!isOwner) {
      const units = lines.reduce((a, l) => a + l.qty, 0);
      await notify(db, { locationId: loc, kind: 'boss_collection', level: 'action', title: `Boss collection to confirm: ${units} item${units === 1 ? '' : 's'}`,
        body: `${lines.slice(0, 3).map((l) => `${l.name} ×${l.qty}`).join(', ')}${lines.length > 3 ? '…' : ''} · ₦${totalValue.toLocaleString('en-NG')}`,
        link: `#/boss?id=${c.id}`, refType: 'boss_collection', refId: c.id, actorId: req.user.userId });
    }
    return c.id;
  });
  return { collection: await load(pool, id, atLeast(req, 'manager')) };
}));

// owner only: confirm (it really was me) or reject (I did not take it: the stock goes back)
const decide = (action) => wrap(async (req) => {
  if (req.user.role !== 'owner') throw forbidden('Only the owner can confirm or reject');
  const id = Number(req.params.id);
  await tx(async (db) => {
    const c = (await db.query('SELECT * FROM boss_collections WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!c) throw notFound('Not found');
    if (c.status !== 'pending') throw bad(`Already ${c.status}`);
    await db.query('UPDATE boss_collections SET status = $2, decided_by = $3, decided_at = now(), decide_note = $4 WHERE id = $1',
      [id, action === 'confirm' ? 'confirmed' : 'rejected', req.user.userId, String((req.body || {}).note || '').slice(0, 300)]);
    if (action === 'reject') {
      const lines = (await db.query('SELECT product_id, qty FROM boss_collection_lines WHERE collection_id = $1', [id])).rows;
      for (const l of lines) await moveStock(db, { productId: l.product_id, locationId: c.location_id, change: l.qty, reason: 'owner_take', refType: 'boss', refId: id, note: 'Boss collection rejected by owner: put back', userId: req.user.userId });
    }
    await audit(db, req, `boss_collection_${action}`, 'boss_collection', id, {});
    await notify(db, { locationId: c.location_id, kind: 'boss_collection', level: 'info',
      title: action === 'confirm' ? `Boss confirmed ${c.doc_no}` : `Boss rejected ${c.doc_no}: stock put back`, body: (req.body || {}).note || '',
      link: `#/boss?id=${id}`, refType: 'boss_collection', refId: id, actorId: req.user.userId });
  });
  return { collection: await load(pool, id, true) };
});
r.post('/boss-collections/:id/confirm', decide('confirm'));
r.post('/boss-collections/:id/reject', decide('reject'));

module.exports = r;
module.exports.PURPOSE_LABEL = PURPOSE_LABEL;
