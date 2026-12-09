// Purchase orders, branch transfers, stock take (physical count vs. system)
const express = require('express');
const { pool, tx, wrap, bad, notFound, forbidden, requireRole, branchOf, money, int, audit, moveStock, docNo, notify, doneNotify } = require('../lib');
const { resolveId, updateAverageCost } = require('./catalog');

const r = express.Router();
// Purchasing and starting/applying stock takes: managers. Transfers and counting: every branch's staff.
const M = requireRole('manager');

const mine = (req, locationId) => req.user.role === 'owner' || req.user.locationId === locationId;

// ================= PURCHASE ORDERS =================
async function loadPO(db, id) {
  const { rows } = await db.query(
    `SELECT po.*, s.name AS supplier_name, s.phone AS supplier_phone, l.name AS location_name, u.name AS user_name
     FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN locations l ON l.id = po.location_id
     LEFT JOIN users u ON u.id = po.user_id WHERE po.id = $1`, [id]
  );
  if (!rows[0]) return null;
  const lines = await db.query('SELECT * FROM po_lines WHERE po_id = $1 ORDER BY id', [id]);
  return { ...rows[0], lines: lines.rows };
}

r.get('/purchase-orders', M, wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT po.*, s.name AS supplier_name, l.name AS location_name,
       (SELECT COUNT(*)::int FROM po_lines WHERE po_id = po.id) AS line_count
     FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id LEFT JOIN locations l ON l.id = po.location_id
     WHERE ($1::int IS NULL OR po.location_id = $1) ORDER BY po.created_at DESC LIMIT 300`, [loc]
  );
  return { purchaseOrders: rows };
}));

r.get('/purchase-orders/:id', M, wrap(async (req) => {
  const po = await loadPO(pool, req.params.id);
  if (!po || !mine(req, po.location_id)) throw notFound('Purchase order not found');
  return { purchaseOrder: po };
}));

// body: { clientId, supplierId, locationId, lines: [{ productId, qty, unitCost }], status: draft|ordered, expectedDate, note }
r.post('/purchase-orders', M, wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  if (!Array.isArray(b.lines) || !b.lines.length) throw bad('Add at least one item');
  return tx(async (db) => {
    if (b.clientId) {
      const dup = await db.query('SELECT id FROM purchase_orders WHERE client_id = $1', [b.clientId]);
      if (dup.rows[0]) return { purchaseOrder: await loadPO(db, dup.rows[0].id) };
    }
    const { rows: [po] } = await db.query(
      `INSERT INTO purchase_orders (client_id, po_no, supplier_id, location_id, user_id, status, expected_date, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [b.clientId || null, docNo('PO', b.clientId), b.supplierId || null, loc, req.user.userId, b.status === 'draft' ? 'draft' : 'ordered', b.expectedDate || null, b.note || '']
    );
    let total = 0;
    for (const l of b.lines) {
      const productId = await resolveId(db, 'products', l.productId, l.productClientId);
      const p = productId && (await db.query('SELECT name, cost_price FROM products WHERE id = $1', [productId])).rows[0];
      if (!p) throw bad('A product on this order was not found');
      const qty = int(l.qty); if (qty <= 0) continue;
      const cost = l.unitCost != null ? money(l.unitCost) : Number(p.cost_price);
      total += qty * cost;
      await db.query('INSERT INTO po_lines (po_id, product_id, name, qty_ordered, unit_cost) VALUES ($1,$2,$3,$4,$5)', [po.id, productId, p.name, qty, cost]);
    }
    await db.query('UPDATE purchase_orders SET total_cost = $1 WHERE id = $2', [money(total), po.id]);
    await audit(db, req, 'create', 'purchase_order', po.id, { total });
    return { purchaseOrder: await loadPO(db, po.id) };
  });
}));

r.put('/purchase-orders/:id/status', M, wrap(async (req) => {
  const status = (req.body || {}).status;
  if (!['draft', 'ordered', 'cancelled'].includes(status)) throw bad('Status must be draft, ordered or cancelled');
  const po = await loadPO(pool, req.params.id);
  if (!po || !mine(req, po.location_id)) throw notFound('Purchase order not found');
  if (['received', 'partial'].includes(po.status) && status !== 'cancelled') throw bad('Goods already received on this order');
  await pool.query('UPDATE purchase_orders SET status = $1, updated_at = now() WHERE id = $2', [status, po.id]);
  return { purchaseOrder: await loadPO(pool, po.id) };
}));

// Receive goods (all or part). body: { lines: [{ lineId, qty, unitCost }] }
r.post('/purchase-orders/:id/receive', M, wrap(async (req) => {
  return tx(async (db) => {
    const po = await loadPO(db, req.params.id);
    if (!po || !mine(req, po.location_id)) throw notFound('Purchase order not found');
    if (['received', 'cancelled'].includes(po.status)) throw bad(`This order is already ${po.status}`);
    const byId = Object.fromEntries(po.lines.map((l) => [l.id, l]));
    let any = false;
    for (const rl of (req.body || {}).lines || []) {
      const l = byId[rl.lineId]; const qty = int(rl.qty);
      if (!l || qty <= 0) continue;
      const cost = rl.unitCost != null ? money(rl.unitCost) : Number(l.unit_cost);
      await updateAverageCost(db, l.product_id, qty, cost);
      await moveStock(db, { productId: l.product_id, locationId: po.location_id, change: qty, reason: 'receive', unitCost: cost, refType: 'po', refId: po.id, userId: req.user.userId });
      await db.query('UPDATE po_lines SET qty_received = qty_received + $1, unit_cost = $2 WHERE id = $3', [qty, cost, l.id]);
      any = true;
    }
    if (!any) throw bad('Enter how many of each item arrived');
    const fresh = await loadPO(db, po.id);
    const done = fresh.lines.every((l) => l.qty_received >= l.qty_ordered);
    const total = fresh.lines.reduce((a, l) => a + l.qty_ordered * Number(l.unit_cost), 0);
    await db.query('UPDATE purchase_orders SET status = $1, total_cost = $2, updated_at = now() WHERE id = $3', [done ? 'received' : 'partial', money(total), po.id]);
    await audit(db, req, 'receive', 'purchase_order', po.id, { done });
    return { purchaseOrder: await loadPO(db, po.id) };
  });
}));

// What to buy: items at/below their reorder point, grouped by supplier (QuickBooks-style)
r.get('/reorder-suggestions', M, wrap(async (req) => {
  const loc = branchOf(req);
  const { rows } = await pool.query(
    `SELECT p.id AS product_id, p.name, p.brand, p.category, p.cost_price, p.supplier_id, sp.name AS supplier_name,
            s.qty, s.reorder_point, s.reorder_qty,
            CASE WHEN s.reorder_qty > 0 THEN s.reorder_qty ELSE GREATEST(s.reorder_point * 2 - s.qty, 1) END AS suggested_qty,
            (SELECT COALESCE(SUM(sl.qty),0)::int FROM sale_lines_v2 sl JOIN sales_v2 sa ON sa.id = sl.sale_id
              WHERE sl.product_id = p.id AND sa.location_id = $1 AND sa.status <> 'voided' AND sa.timestamp > now() - interval '30 days') AS sold_30d
     FROM stock s JOIN products p ON p.id = s.product_id LEFT JOIN suppliers sp ON sp.id = p.supplier_id
     WHERE s.location_id = $1 AND p.deleted_at IS NULL AND p.active AND p.track_stock AND s.qty <= s.reorder_point
     ORDER BY sp.name NULLS LAST, s.qty`, [loc]
  );
  return { suggestions: rows };
}));

// ================= TRANSFERS BETWEEN BRANCHES =================
async function loadTransfer(db, id) {
  const { rows } = await db.query(
    `SELECT t.*, f.name AS from_name, d.name AS to_name, u.name AS user_name, rb.name AS received_by_name
     FROM transfers t JOIN locations f ON f.id = t.from_location_id JOIN locations d ON d.id = t.to_location_id
     LEFT JOIN users u ON u.id = t.user_id LEFT JOIN users rb ON rb.id = t.received_by WHERE t.id = $1`, [id]
  );
  if (!rows[0]) return null;
  const lines = await db.query('SELECT * FROM transfer_lines WHERE transfer_id = $1 ORDER BY id', [id]);
  return { ...rows[0], lines: lines.rows };
}

r.get('/transfers', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT t.*, f.name AS from_name, d.name AS to_name, (SELECT COALESCE(SUM(qty),0)::int FROM transfer_lines WHERE transfer_id = t.id) AS item_count,
       (SELECT COALESCE(SUM(qty * COALESCE(unit_price,0)),0) FROM transfer_lines WHERE transfer_id = t.id) AS total_value
     FROM transfers t JOIN locations f ON f.id = t.from_location_id JOIN locations d ON d.id = t.to_location_id
     WHERE ($1::int IS NULL OR t.from_location_id = $1 OR t.to_location_id = $1) ORDER BY t.created_at DESC LIMIT 300`, [loc]
  );
  return { transfers: rows };
}));

r.get('/transfers/:id', wrap(async (req) => {
  const t = await loadTransfer(pool, req.params.id);
  if (!t || !(mine(req, t.from_location_id) || mine(req, t.to_location_id))) throw notFound('Transfer not found');
  return { transfer: t };
}));

// Send stock to another branch. body: { clientId, locationId (from), toLocationId, lines: [{ productId, qty }], note }
// Create a transfer (also used when a branch sends the items another branch requested)
async function createTransfer(db, req, { from, to, lines, note, priceMode, clientId, requestNo }) {
  if (!to || to === from) throw bad('Choose a different branch to send to');
  if (!Array.isArray(lines) || !lines.length) throw bad('Add at least one item');
  if (clientId) {
    const dup = await db.query('SELECT id FROM transfers WHERE client_id = $1', [clientId]);
    if (dup.rows[0]) return loadTransfer(db, dup.rows[0].id);
  }
  const { rows: [t] } = await db.query(
    'INSERT INTO transfers (client_id, transfer_no, from_location_id, to_location_id, user_id, note, price_mode) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, transfer_no',
    [clientId || null, docNo('TR', clientId), from, to, req.user.userId, note || '', priceMode === 'selling' ? 'selling' : 'owner']
  );
  let units = 0;
  for (const l of lines) {
    const productId = await resolveId(db, 'products', l.productId, l.productClientId);
    const p = productId && (await db.query('SELECT name, retail_price FROM products WHERE id = $1', [productId])).rows[0];
    const qty = int(l.qty);
    if (!p) { const e = bad('Some items on this device are out of date (they were removed on the server). Refresh and add them again.'); e.code = 'STALE_ITEM'; throw e; }
    if (qty <= 0) continue;
    const price = l.unitPrice != null && l.unitPrice !== '' ? money(l.unitPrice) : Number(p.retail_price);
    await db.query('INSERT INTO transfer_lines (transfer_id, product_id, name, qty, unit_price) VALUES ($1,$2,$3,$4,$5)', [t.id, productId, p.name, qty, price]);
    await moveStock(db, { productId, locationId: from, change: -qty, reason: 'transfer_out', refType: 'transfer', refId: t.id, userId: req.user.userId });
    units += qty;
  }
  if (!units) throw bad('Add at least one item');
  const fromName = (await db.query('SELECT name FROM locations WHERE id = $1', [from])).rows[0].name;
  await notify(db, { locationId: to, kind: 'transfer_in', level: 'action', title: `${fromName} sent you ${units} item${units === 1 ? '' : 's'}`,
    body: `${t.transfer_no}${requestNo ? ` — for your request ${requestNo}` : ''}. Confirm when they arrive.`, link: `#/transfers?id=${t.id}`, refType: 'transfer', refId: t.id, actorId: req.user.userId });
  await audit(db, req, 'send', 'transfer', t.id, { to });
  return loadTransfer(db, t.id);
}

r.post('/transfers', wrap(async (req) => {
  const b = req.body || {};
  return tx(async (db) => ({ transfer: await createTransfer(db, req, { from: branchOf(req), to: Number(b.toLocationId), lines: b.lines, note: b.note, priceMode: b.priceMode, clientId: b.clientId }) }));
}));

r.post('/transfers/:id/receive', wrap(async (req) => {
  return tx(async (db) => {
    const t = await loadTransfer(db, req.params.id);
    if (!t) throw notFound('Transfer not found');
    if (!mine(req, t.to_location_id)) throw forbidden('Only the receiving branch can confirm this');
    if (t.status !== 'sent') throw bad(`This transfer is already ${t.status}`);
    for (const l of t.lines) {
      await moveStock(db, { productId: l.product_id, locationId: t.to_location_id, change: l.qty, reason: 'transfer_in', refType: 'transfer', refId: t.id, userId: req.user.userId });
    }
    await db.query("UPDATE transfers SET status = 'received', received_by = $1, received_at = now(), updated_at = now() WHERE id = $2", [req.user.userId, t.id]);
    await doneNotify(db, 'transfer', t.id);
    const units = t.lines.reduce((a, l) => a + Number(l.qty), 0);
    await notify(db, { locationId: t.from_location_id, kind: 'transfer_received', title: `${t.to_name || 'The branch'} received ${t.transfer_no}`, body: `${units} item${units === 1 ? '' : 's'} arrived.`, link: `#/transfers?id=${t.id}`, refType: 'transfer', refId: t.id, actorId: req.user.userId });
    const rq = (await db.query("UPDATE item_requests SET status = 'received', updated_at = now() WHERE transfer_id = $1 AND status = 'sent' RETURNING id", [t.id])).rows[0];
    if (rq) await doneNotify(db, 'request', rq.id);
    await audit(db, req, 'receive', 'transfer', t.id);
    return { transfer: await loadTransfer(db, t.id) };
  });
}));

r.post('/transfers/:id/cancel', wrap(async (req) => {
  return tx(async (db) => {
    const t = await loadTransfer(db, req.params.id);
    if (!t || !mine(req, t.from_location_id)) throw notFound('Transfer not found');
    if (t.status !== 'sent') throw bad(`This transfer is already ${t.status}`);
    for (const l of t.lines) {
      await moveStock(db, { productId: l.product_id, locationId: t.from_location_id, change: l.qty, reason: 'correction', note: 'Transfer cancelled', refType: 'transfer', refId: t.id, userId: req.user.userId });
    }
    await db.query("UPDATE transfers SET status = 'cancelled', updated_at = now() WHERE id = $1", [t.id]);
    await doneNotify(db, 'transfer', t.id);
    await notify(db, { locationId: t.to_location_id, kind: 'transfer_cancelled', title: `${t.transfer_no} was cancelled`, body: `${t.from_name || 'The sending branch'} cancelled this transfer — nothing is coming.`, link: `#/transfers?id=${t.id}`, refType: 'transfer', refId: t.id, actorId: req.user.userId });
    await db.query("UPDATE item_requests SET status = 'open', transfer_id = NULL, updated_at = now() WHERE transfer_id = $1", [t.id]);
    return { transfer: await loadTransfer(db, t.id) };
  });
}));

// ================= STOCK TAKE =================
// Count what is really on the shelf, compare with the system, then apply the differences.
async function loadTake(db, id) {
  const { rows } = await db.query(
    `SELECT t.*, l.name AS location_name, u.name AS started_by_name, a.name AS applied_by_name
     FROM stock_takes t JOIN locations l ON l.id = t.location_id LEFT JOIN users u ON u.id = t.started_by
     LEFT JOIN users a ON a.id = t.applied_by WHERE t.id = $1`, [id]
  );
  if (!rows[0]) return null;
  const t = rows[0];
  const lines = await db.query(
    `SELECT tl.*, p.name, p.brand, p.category, p.barcode, p.cost_price AS current_cost, p.retail_price, COALESCE(s.qty,0) AS system_qty,
            u.name AS counted_by_name
     FROM stock_take_lines tl JOIN products p ON p.id = tl.product_id
     LEFT JOIN stock s ON s.product_id = tl.product_id AND s.location_id = $2 LEFT JOIN users u ON u.id = tl.counted_by
     WHERE tl.stock_take_id = $1 ORDER BY p.category, p.name`, [id, t.location_id]
  );
  const out = lines.rows.map((l) => {
    const expected = t.status === 'applied' ? l.expected_qty : (l.counted_qty == null ? l.system_qty : l.expected_qty);
    const diff = l.counted_qty == null ? null : l.counted_qty - expected;
    // value gaps at cost; if no cost price is known yet, at the owner's selling price
    const cost = (t.status === 'applied' ? Number(l.unit_cost) : Number(l.current_cost)) || Number(l.retail_price);
    return { ...l, expected, diff, diff_value: diff == null ? null : money(diff * cost) };
  });
  const counted = out.filter((l) => l.counted_qty != null);
  const summary = {
    totalLines: out.length,
    counted: counted.length,
    notCounted: out.length - counted.length,
    matching: counted.filter((l) => l.diff === 0).length,
    short: counted.filter((l) => l.diff < 0).length,
    over: counted.filter((l) => l.diff > 0).length,
    shortQty: counted.filter((l) => l.diff < 0).reduce((a, l) => a + l.diff, 0),
    overQty: counted.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff, 0),
    shortValue: money(counted.filter((l) => l.diff < 0).reduce((a, l) => a + l.diff_value, 0)),
    overValue: money(counted.filter((l) => l.diff > 0).reduce((a, l) => a + l.diff_value, 0)),
  };
  summary.netValue = money(summary.shortValue + summary.overValue);
  summary.accuracyPct = counted.length ? Math.round((summary.matching / counted.length) * 1000) / 10 : null;
  return { ...t, lines: out, summary };
}

r.get('/stock-takes', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT t.*, l.name AS location_name,
       (SELECT COUNT(*)::int FROM stock_take_lines WHERE stock_take_id = t.id) AS total_lines,
       (SELECT COUNT(*)::int FROM stock_take_lines WHERE stock_take_id = t.id AND counted_qty IS NOT NULL) AS counted_lines
     FROM stock_takes t JOIN locations l ON l.id = t.location_id
     WHERE ($1::int IS NULL OR t.location_id = $1) ORDER BY t.started_at DESC LIMIT 100`, [loc]
  );
  return { stockTakes: rows };
}));

r.get('/stock-takes/:id', wrap(async (req) => {
  const t = await loadTake(pool, req.params.id);
  if (!t || !mine(req, t.location_id)) throw notFound('Stock take not found');
  return { stockTake: t };
}));

// Start a count. body: { clientId, locationId, title, category (optional) }
r.post('/stock-takes', M, wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  return tx(async (db) => {
    if (b.clientId) {
      const dup = await db.query('SELECT id FROM stock_takes WHERE client_id = $1', [b.clientId]);
      if (dup.rows[0]) return { stockTake: await loadTake(db, dup.rows[0].id) };
    }
    const title = b.title || `Stock take ${new Date().toLocaleString('en-GB', { month: 'long', year: 'numeric' })}`;
    const { rows: [t] } = await db.query(
      'INSERT INTO stock_takes (client_id, take_no, location_id, title, scope_category, started_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [b.clientId || null, docNo('ST', b.clientId), loc, title, b.category || null, req.user.userId]
    );
    await db.query(
      `INSERT INTO stock_take_lines (stock_take_id, product_id, unit_cost)
       SELECT $1, p.id, p.cost_price FROM products p
       WHERE p.deleted_at IS NULL AND p.track_stock AND ($2::text IS NULL OR p.category = $2)`, [t.id, b.category || null]
    );
    await audit(db, req, 'start', 'stock_take', t.id, { title });
    return { stockTake: await loadTake(db, t.id) };
  });
}));

// Enter counts. body: { lines: [{ productId | barcode, qty, mode: 'set' | 'add', note }] }
// 'add' is for scanning one by one; 'set' is for typing the full count.
r.put('/stock-takes/:id/count', wrap(async (req) => {
  return tx(async (db) => {
    const t = (await db.query('SELECT * FROM stock_takes WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!t || !mine(req, t.location_id)) throw notFound('Stock take not found');
    if (t.status !== 'counting') throw bad('This stock take is closed');
    const results = [];
    for (const l of (req.body || {}).lines || []) {
      let productId = Number(l.productId) || null;
      if (!productId && l.barcode) {
        productId = ((await db.query("SELECT id FROM products WHERE barcode = $1 AND deleted_at IS NULL", [String(l.barcode).trim()])).rows[0] || {}).id;
        if (!productId) { results.push({ barcode: l.barcode, error: 'Unknown barcode' }); continue; }
      }
      // A product not on the sheet (e.g. new, or another category) is added when found on the shelf
      await db.query(
        `INSERT INTO stock_take_lines (stock_take_id, product_id, unit_cost)
         SELECT $1, id, cost_price FROM products WHERE id = $2 ON CONFLICT (stock_take_id, product_id) DO NOTHING`, [t.id, productId]
      );
      const sys = ((await db.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = $2', [productId, t.location_id])).rows[0] || { qty: 0 }).qty;
      const q = int(l.qty);
      const { rows } = await db.query(
        `UPDATE stock_take_lines SET
           counted_qty = CASE WHEN $3 = 'add' THEN COALESCE(counted_qty, 0) + $4 ELSE $4 END,
           expected_qty = $5, counted_by = $6, counted_at = now(), note = COALESCE($7, note)
         WHERE stock_take_id = $1 AND product_id = $2 RETURNING counted_qty`,
        [t.id, productId, l.mode === 'add' ? 'add' : 'set', q, sys, req.user.userId, l.note || null]
      );
      results.push({ productId, counted: rows[0].counted_qty, expected: sys, diff: rows[0].counted_qty - sys });
    }
    await db.query('UPDATE stock_takes SET updated_at = now() WHERE id = $1', [t.id]);
    return { results };
  });
}));

// Apply: correct the stock to what was counted. body: { zeroUncounted: false }
// Where the value of missing / extra items goes, chosen when the stock take is applied.
//   missing: loss (shop carries it) | charge (a staff member must pay it) | separate (owner decides later)
//   extra:   gain (shop keeps it) | offset (covers the missing value first) | separate (owner decides later)
const SHORT_T = ['loss', 'charge', 'separate'];
const OVER_T = ['gain', 'offset', 'separate'];
async function settleTake(db, req, t, b) {
  const short = money(-t.summary.shortValue); const over = money(t.summary.overValue);
  const sh = b.shortage || {}; const ov = b.surplus || {};
  const sT = SHORT_T.includes(sh.treatment) ? sh.treatment : 'loss';
  const oT = OVER_T.includes(ov.treatment) ? ov.treatment : 'gain';
  const out = [];
  const add = async (row) => {
    const { rows } = await db.query(
      `INSERT INTO stock_take_settlements (stock_take_id, location_id, kind, treatment, value, amount, person_id, status, note, created_by, closed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $8 = 'closed' THEN now() END) RETURNING *`,
      [t.id, t.location_id, row.kind, row.treatment, row.value, row.amount, row.person || null, row.status, String(row.note || '').slice(0, 300), req.user.userId]);
    out.push(rows[0]);
  };
  // extra first: it may cover part of the missing value
  const offset = oT === 'offset' ? Math.min(over, short) : 0;
  if (over > 0) {
    if (oT === 'offset') {
      await add({ kind: 'over', treatment: 'offset', value: over, amount: offset, status: 'closed', note: ov.note });
      if (over - offset > 0) await add({ kind: 'over', treatment: 'gain', value: over, amount: money(over - offset), status: 'closed', note: 'Left over after covering the missing value' });
    } else await add({ kind: 'over', treatment: oT, value: over, amount: over, status: oT === 'separate' ? 'open' : 'closed', note: ov.note });
  }
  const left = money(short - offset);
  if (short > 0 && left > 0) {
    let amount = left;
    if (sT === 'charge') {
      const pid = Number(sh.personId);
      const person = pid && (await db.query('SELECT id, name, location_id FROM users WHERE id = $1 AND active', [pid])).rows[0];
      if (!person) throw bad('Choose who must pay for the missing items');
      // the amount to pay can be set (for example at selling price); never negative, at most 20x the counted value
      if (sh.amount != null && sh.amount !== '') {
        amount = money(Number(sh.amount));
        if (!(amount > 0) || amount > left * 20 + 1e6) throw bad('Check the amount to be paid');
      }
      await add({ kind: 'short', treatment: 'charge', value: short, amount, person: person.id, status: 'open', note: sh.note });
      await notify(db, { locationId: person.location_id, kind: 'stock_charge', level: 'action', title: `Stock take: ${person.name} to pay ₦${amount.toLocaleString('en-NG')}`, body: `For missing items in ${t.take_no}.`, link: '#/stocktake', refType: 'stock_take', refId: t.id, actorId: req.user.userId });
    } else await add({ kind: 'short', treatment: sT, value: short, amount, status: sT === 'separate' ? 'open' : 'closed', note: sh.note });
  }
  return out;
}

const SETTLE_SELECT = `SELECT st.*, t.take_no, t.title, l.name AS location_name, u.name AS person_name, c.name AS created_by_name
  FROM stock_take_settlements st JOIN stock_takes t ON t.id = st.stock_take_id JOIN locations l ON l.id = st.location_id
  LEFT JOIN users u ON u.id = st.person_id LEFT JOIN users c ON c.id = st.created_by`;
async function loadSettlement(db, id) {
  const s = (await db.query(`${SETTLE_SELECT} WHERE st.id = $1`, [id])).rows[0];
  if (!s) return null;
  s.payments = (await db.query('SELECT p.*, u.name AS user_name FROM stock_take_settlement_payments p LEFT JOIN users u ON u.id = p.user_id WHERE settlement_id = $1 ORDER BY id', [id])).rows;
  return s;
}

// list: managers see their branch, the owner all (or one branch); everyone sees amounts they themselves must pay
r.get('/stock-take-settlements', wrap(async (req) => {
  const status = ['open', 'closed'].includes(req.query.status) ? req.query.status : null;
  const params = []; const where = [];
  if (status) { params.push(status); where.push(`st.status = $${params.length}`); }
  if (req.query.stockTakeId) { params.push(Number(req.query.stockTakeId)); where.push(`st.stock_take_id = $${params.length}`); }
  if (req.user.role === 'owner') {
    const loc = Number(req.query.locationId) || null;
    if (loc) { params.push(loc); where.push(`st.location_id = $${params.length}`); }
  } else if (req.user.role === 'manager') {
    params.push(req.user.locationId, req.user.userId); where.push(`(st.location_id = $${params.length - 1} OR st.person_id = $${params.length})`);
  } else { params.push(req.user.userId); where.push(`st.person_id = $${params.length}`); }
  const rows = (await pool.query(`${SETTLE_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY st.status DESC, st.created_at DESC LIMIT 200`, params)).rows;
  return { settlements: rows };
}));

// record money paid for missing items (manager of that branch or the owner)
r.post('/stock-take-settlements/:id/pay', M, wrap(async (req) => tx(async (db) => {
  const b = req.body || {};
  const s = (await db.query('SELECT * FROM stock_take_settlements WHERE id = $1 FOR UPDATE', [Number(req.params.id) || 0])).rows[0];
  if (!s || !mine(req, s.location_id)) throw notFound('Not found');
  if (b.clientId) { const dup = (await db.query('SELECT id FROM stock_take_settlement_payments WHERE client_id = $1', [String(b.clientId)])).rows[0]; if (dup) return { settlement: await loadSettlement(db, s.id) }; }
  if (s.treatment !== 'charge' || s.status !== 'open') throw bad('There is nothing to pay on this');
  if (s.person_id === req.user.userId && req.user.role !== 'owner') throw forbidden('Another manager or the owner must record your payment');
  const amount = money(Number(b.amount));
  const due = money(Number(s.amount) - Number(s.paid));
  if (!(amount > 0)) throw bad('Enter the amount paid');
  if (amount > due + 0.001) throw bad(`Only ₦${due.toLocaleString('en-NG')} is left to pay`);
  const method = ['cash', 'transfer', 'pos', 'deduction'].includes(b.method) ? b.method : 'cash';
  await db.query('INSERT INTO stock_take_settlement_payments (client_id, settlement_id, amount, method, note, user_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [b.clientId ? String(b.clientId).slice(0, 64) : null, s.id, amount, method, String(b.note || '').slice(0, 200), req.user.userId]);
  const paid = money(Number(s.paid) + amount);
  await db.query(`UPDATE stock_take_settlements SET paid = $1, status = CASE WHEN $1 >= amount THEN 'closed' ELSE status END,
    closed_at = CASE WHEN $1 >= amount THEN now() ELSE closed_at END WHERE id = $2`, [paid, s.id]);
  await audit(db, req, 'pay', 'stock_take_settlement', s.id, { amount, method });
  return { settlement: await loadSettlement(db, s.id) };
})));

// owner decides on one kept separate, or forgives / changes what is left to pay
r.post('/stock-take-settlements/:id/decide', requireRole('owner'), wrap(async (req) => tx(async (db) => {
  const b = req.body || {};
  const s = (await db.query('SELECT * FROM stock_take_settlements WHERE id = $1 FOR UPDATE', [Number(req.params.id) || 0])).rows[0];
  if (!s) throw notFound('Not found');
  if (s.status !== 'open') throw bad('This is already settled');
  const to = String(b.treatment || '');
  if (s.kind === 'short') {
    if (!['loss', 'charge'].includes(to)) throw bad('Choose: shop carries it, or someone must pay');
    if (to === 'charge') {
      const pid = Number(b.personId);
      const person = pid && (await db.query('SELECT id, name, location_id FROM users WHERE id = $1 AND active', [pid])).rows[0];
      if (!person) throw bad('Choose who must pay');
      const amount = b.amount != null && b.amount !== '' ? money(Number(b.amount)) : money(Number(s.amount));
      if (!(amount > Number(s.paid))) throw bad('Check the amount to be paid');
      await db.query(`UPDATE stock_take_settlements SET treatment = 'charge', person_id = $1, amount = $2, decided_by = $3, decided_at = now() WHERE id = $4`, [person.id, amount, req.user.userId, s.id]);
      await notify(db, { locationId: person.location_id, kind: 'stock_charge', level: 'action', title: `Stock take: ${person.name} to pay ₦${amount.toLocaleString('en-NG')}`, body: 'For missing items, decided by the owner.', link: '#/stocktake', refType: 'stock_take', refId: s.stock_take_id, actorId: req.user.userId });
    } else {
      // the shop carries what is still unpaid
      await db.query(`UPDATE stock_take_settlements SET treatment = CASE WHEN paid > 0 THEN treatment ELSE 'loss' END, amount = CASE WHEN paid > 0 THEN paid ELSE amount END,
        status = 'closed', closed_at = now(), decided_by = $1, decided_at = now(), note = CASE WHEN paid > 0 THEN trim(note || ' · rest forgiven by owner') ELSE note END WHERE id = $2`, [req.user.userId, s.id]);
    }
  } else {
    if (to !== 'gain') throw bad('Extra items can only go to the shop');
    await db.query(`UPDATE stock_take_settlements SET treatment = 'gain', status = 'closed', closed_at = now(), decided_by = $1, decided_at = now() WHERE id = $2`, [req.user.userId, s.id]);
  }
  await audit(db, req, 'decide', 'stock_take_settlement', s.id, { to });
  return { settlement: await loadSettlement(db, s.id) };
})));

r.post('/stock-takes/:id/apply', M, wrap(async (req) => {
  return tx(async (db) => {
    const t = await loadTake(db, req.params.id);
    if (!t || !mine(req, t.location_id)) throw notFound('Stock take not found');
    if (t.status !== 'counting') throw bad('This stock take is already closed');
    const zero = !!(req.body || {}).zeroUncounted;
    let changed = 0;
    for (const l of t.lines) {
      let diff = l.diff;
      if (l.counted_qty == null) {
        if (!zero || l.system_qty === 0) continue;
        diff = -l.system_qty;
        await db.query('UPDATE stock_take_lines SET counted_qty = 0, expected_qty = $1 WHERE id = $2', [l.system_qty, l.id]);
      }
      await db.query('UPDATE stock_take_lines SET unit_cost = $1 WHERE id = $2', [l.current_cost, l.id]);
      if (!diff) continue;
      await moveStock(db, { productId: l.product_id, locationId: t.location_id, change: diff, reason: 'count', unitCost: l.current_cost, refType: 'stock_take', refId: t.id, note: t.take_no, userId: req.user.userId });
      changed++;
    }
    await db.query("UPDATE stock_takes SET status = 'applied', applied_by = $1, applied_at = now(), updated_at = now() WHERE id = $2", [req.user.userId, t.id]);
    const final = await loadTake(db, t.id);
    const settlements = await settleTake(db, req, final, req.body || {});
    await audit(db, req, 'apply', 'stock_take', t.id, { changed, net: final.summary.netValue, settlements: settlements.map((x) => `${x.kind}:${x.treatment}:${x.amount}`) });
    return { stockTake: final, changed, settlements };
  });
}));

r.post('/stock-takes/:id/cancel', M, wrap(async (req) => {
  const { rows } = await pool.query("UPDATE stock_takes SET status = 'cancelled', updated_at = now() WHERE id = $1 AND status = 'counting' RETURNING id", [req.params.id]);
  if (!rows[0]) throw bad('Only an open stock take can be cancelled');
  return { ok: true };
}));

module.exports = r;
module.exports.loadTake = loadTake;
module.exports.createTransfer = createTransfer;
