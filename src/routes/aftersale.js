// After the sale: edit an invoice (change/add/remove items, exchange), swap a faulty item (warranty),
// and the list of faulty/damaged items each branch keeps until they go back to the supplier.
const express = require('express');
const { pool, tx, wrap, bad, forbidden, notFound, requireRole, atLeast, money, int, audit, moveStock, getSetting, adjustBalance } = require('../lib');
const { resolveId } = require('./catalog');
const { loadSale, openSessionId, saleForBranch, stripCost } = require('./sales');

const r = express.Router();
const METHODS = ['cash', 'transfer', 'pos', 'other'];

const snapshot = (sale, lines) => ({
  customer: sale.customer_name || '', total: Number(sale.total), paid: Number(sale.paid), owed: Number(sale.balance_due),
  discount: Number(sale.discount_total), note: sale.note || '',
  lines: lines.map((l) => ({ name: l.name, qty: Number(l.qty), price: Number(l.unit_price ?? l.unitPrice), total: Number(l.line_total ?? l.lineTotal) })),
});

async function addDamaged(db, { locationId, productId, name, qty, cost, source, ref, saleId, reason, userId }) {
  if (qty <= 0) return;
  await db.query(
    `INSERT INTO damaged_items (location_id, product_id, name, qty, cost_price, source, ref, sale_id, reason, user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [locationId, productId, name, qty, money(cost), source, ref || '', saleId || null, reason || '', userId]
  );
}

// ---------- Edit an invoice ----------
// body: { clientId, reason, customerId (null = walk-in, undefined = keep), note, discount (whole-invoice discount),
//         lines: [{ id? (existing line), productId, name, qty, unitPrice, discount }],
//         faulty: [{ productId, qty }]   — of the items coming back, how many are faulty (not back to stock)
//         settle: { method: cash|transfer|pos|other|credit }   — when the new total is higher
//         refund: { method: cash|transfer|pos|other|account }  — when the new total is lower }
r.post('/sales/:id/edit', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  const reason = String(b.reason || '').trim();
  if (!reason) throw bad('Say why the invoice is being changed');
  if (!Array.isArray(b.lines) || !b.lines.length) throw bad('An invoice needs at least one item. To cancel it, use Cancel sale.');
  return tx(async (db) => {
    if (b.clientId && (await db.query('SELECT 1 FROM sale_edits WHERE client_id = $1', [b.clientId])).rows[0]) {
      return { sale: stripCost(req, await loadSale(db, req.params.id)), duplicate: true };
    }
    const sale = await saleForBranch(db, req, req.params.id);
    await db.query('SELECT id FROM sales_v2 WHERE id = $1 FOR UPDATE', [sale.id]);
    if (sale.status === 'voided') throw bad('This sale was cancelled');
    if (sale.status === 'layaway') throw bad('Finish or cancel the layaway first');
    if (Number(sale.refunded_total) > 0) throw bad('This invoice already has a return, so it can no longer be edited. Use Return or Swap faulty instead.');

    // customer
    let customerId = sale.customer_id;
    if (b.customerId !== undefined) customerId = b.customerId ? await resolveId(db, 'customers', b.customerId, b.customerClientId) : null;
    const customer = customerId ? (await db.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [customerId])).rows[0] : null;
    if (customerId && !customer) throw bad('Customer not found');

    // new lines (existing lines keep their cost / owner's price from the day of the sale)
    const oldById = Object.fromEntries(sale.lines.map((l) => [l.id, l]));
    const lines = [];
    let subtotal = 0, lineDisc = 0, cost = 0;
    for (const l of b.lines) {
      const qty = int(l.qty);
      if (qty <= 0) throw bad(`Quantity for ${l.name || 'an item'} must be at least 1`);
      const old = l.id ? oldById[l.id] : null;
      if (l.id && !old) throw bad('An item on this invoice was not found — reload and try again');
      const productId = old && (!l.productId || Number(l.productId) === old.product_id) ? old.product_id : await resolveId(db, 'products', l.productId, l.productClientId);
      let name = l.name || (old && old.name), unitCost = 0, listPrice = null, wholesale = null;
      if (old && old.product_id === productId) {
        unitCost = Number(old.cost_price); listPrice = old.list_price; wholesale = old.wholesale_price; name = name || old.name;
      } else if (productId) {
        const p = (await db.query('SELECT name, cost_price, retail_price, wholesale_price FROM products WHERE id = $1', [productId])).rows[0];
        if (!p) throw bad('Product not found');
        name = name || p.name; unitCost = Number(p.cost_price); wholesale = Number(p.wholesale_price) || null;
        listPrice = sale.price_level === 'wholesale' && Number(p.wholesale_price) > 0 ? Number(p.wholesale_price) : Number(p.retail_price);
      }
      if (!name) throw bad('Every item needs a name');
      const unitPrice = money(l.unitPrice);
      if (unitPrice < 0) throw bad('Price cannot be negative');
      const discount = Math.min(money(l.discount), money(unitPrice * qty));
      const lineTotal = money(unitPrice * qty - discount);
      subtotal += unitPrice * qty; lineDisc += discount; cost += unitCost * qty;
      lines.push({ id: old && old.product_id === productId ? old.id : null, productId, name, qty, unitPrice, discount, lineTotal, unitCost, listPrice, wholesale });
    }
    subtotal = money(subtotal);
    const orderDisc = Math.min(money(b.discount ?? (Number(sale.discount_total) - sale.lines.reduce((a, l) => a + Number(l.discount), 0))), money(subtotal - lineDisc));
    const discountTotal = money(lineDisc + Math.max(0, orderDisc));
    const total = money(subtotal - discountTotal);
    const before = snapshot(sale, sale.lines);

    // ---- stock: compare quantities per product ----
    const qtyBy = (arr, key) => arr.reduce((m, l) => { const id = l[key]; if (id) m[id] = (m[id] || 0) + Number(l.qty); return m; }, {});
    const oldQ = qtyBy(sale.lines, 'product_id'); const newQ = qtyBy(lines, 'productId');
    const faulty = Object.fromEntries((b.faulty || []).map((f) => [Number(f.productId), int(f.qty)]));
    for (const pid of new Set([...Object.keys(oldQ), ...Object.keys(newQ)].map(Number))) {
      const diff = (newQ[pid] || 0) - (oldQ[pid] || 0);
      if (!diff) continue;
      if (diff > 0) { // more sold now
        await moveStock(db, { productId: pid, locationId: sale.location_id, change: -diff, reason: 'edit', refType: 'sale', refId: sale.id, note: `Invoice ${sale.receipt_no} edited`, userId: req.user.userId });
      } else { // items came back: good ones to stock, faulty ones to the faulty list
        const back = -diff; const bad_ = Math.min(back, faulty[pid] || 0);
        if (back - bad_ > 0) await moveStock(db, { productId: pid, locationId: sale.location_id, change: back - bad_, reason: 'edit', refType: 'sale', refId: sale.id, note: `Invoice ${sale.receipt_no} edited`, userId: req.user.userId });
        if (bad_ > 0) {
          const ol = sale.lines.find((l) => l.product_id === pid);
          await addDamaged(db, { locationId: sale.location_id, productId: pid, name: ol.name, qty: bad_, cost: ol.cost_price, source: 'edit', ref: sale.receipt_no, saleId: sale.id, reason, userId: req.user.userId });
        }
      }
    }

    // ---- money ----
    let paid = Number(sale.paid); let owed = Number(sale.balance_due);
    // the debt follows the invoice if the customer changes
    if (owed > 0 && customerId !== sale.customer_id) {
      if (!customerId) throw bad('This invoice is on credit, so it needs a customer');
      await adjustBalance(db, { customerId: sale.customer_id, amount: -owed, type: 'edit', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
      await adjustBalance(db, { customerId, amount: owed, type: 'edit', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
    }
    const difference = money(total - Number(sale.total));
    const sessionId = await openSessionId(db, sale.location_id);
    let settleMethod = '';
    if (difference > 0) {
      const m = (b.settle && b.settle.method) || '';
      settleMethod = m;
      if (m === 'credit') {
        if (!customerId) throw bad('To add the difference to their debt, choose the customer first');
        owed = money(owed + difference);
        await adjustBalance(db, { customerId, amount: difference, type: 'edit', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
      } else if (METHODS.includes(m)) {
        paid = money(paid + difference);
        await db.query(`INSERT INTO payments (location_id, user_id, customer_id, sale_id, kind, method, amount, note, cash_session_id)
          VALUES ($1,$2,$3,$4,'sale',$5,$6,$7,$8)`, [sale.location_id, req.user.userId, customerId, sale.id, m, difference, `Invoice edited: ${reason}`, sessionId]);
      } else throw bad(`The new total is ${difference} more — choose how the customer pays the difference`);
    } else if (difference < 0) {
      let give = -difference;
      const cut = Math.min(owed, give); // first reduce what they still owe on this invoice
      if (cut > 0) {
        owed = money(owed - cut); give = money(give - cut);
        await adjustBalance(db, { customerId: customerId || sale.customer_id, amount: -cut, type: 'edit', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
      }
      if (give > 0) {
        const m = (b.refund && b.refund.method) || '';
        settleMethod = m;
        if (m === 'account') {
          if (!customerId) throw bad('To keep the money on their account, choose the customer first');
          await adjustBalance(db, { customerId, amount: -give, type: 'edit', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
        } else if (METHODS.includes(m)) {
          await db.query(`INSERT INTO payments (location_id, user_id, customer_id, sale_id, kind, method, amount, note, cash_session_id)
            VALUES ($1,$2,$3,$4,'refund',$5,$6,$7,$8)`, [sale.location_id, req.user.userId, customerId, sale.id, m, -give, `Invoice edited: ${reason}`, sessionId]);
        } else throw bad(`The new total is lower — choose how to give back ${give}`);
        paid = money(paid - give);
      }
    }

    // ---- save the invoice ----
    const keep = lines.filter((l) => l.id).map((l) => l.id);
    await db.query('DELETE FROM sale_lines_v2 WHERE sale_id = $1 AND NOT (id = ANY($2::int[]))', [sale.id, keep]);
    for (const l of lines) {
      if (l.id) {
        await db.query('UPDATE sale_lines_v2 SET name = $1, qty = $2, unit_price = $3, discount = $4, line_total = $5 WHERE id = $6', [l.name, l.qty, l.unitPrice, l.discount, l.lineTotal, l.id]);
      } else {
        await db.query(`INSERT INTO sale_lines_v2 (sale_id, product_id, name, qty, unit_price, discount, line_total, cost_price, list_price, wholesale_price)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [sale.id, l.productId, l.name, l.qty, l.unitPrice, l.discount, l.lineTotal, l.unitCost, l.listPrice, l.wholesale]);
      }
    }
    await db.query(
      `UPDATE sales_v2 SET subtotal = $1, discount_total = $2, total = $3, paid = $4, balance_due = $5, cost_total = $6,
         customer_id = $7, customer_name = $8, customer_phone = $9, note = $10, edit_count = edit_count + 1, edited_at = now(), updated_at = now()
       WHERE id = $11`,
      [subtotal, discountTotal, total, money(paid), money(owed), money(cost), customerId,
        customer ? customer.name : (customerId === sale.customer_id ? sale.customer_name : ''), customer ? customer.phone : '',
        b.note !== undefined ? String(b.note) : sale.note, sale.id]
    );
    const after = await loadSale(db, sale.id);
    await db.query(`INSERT INTO sale_edits (client_id, sale_id, location_id, user_id, kind, reason, before, after, difference, settle_method)
      VALUES ($1,$2,$3,$4,'edit',$5,$6,$7,$8,$9)`,
      [b.clientId || null, sale.id, sale.location_id, req.user.userId, reason, JSON.stringify(before), JSON.stringify(snapshot(after, after.lines)), difference, settleMethod]);
    await audit(db, req, 'edit', 'sale', sale.id, { receipt: sale.receipt_no, reason, difference, from: before.total, to: total });
    return { sale: stripCost(req, after), difference };
  });
}));

// ---------- Swap a faulty item for a working one (warranty) — no money changes hands ----------
// body: { clientId, lines: [{ saleLineId, qty }], reason }
r.post('/sales/:id/replace', wrap(async (req) => {
  const b = req.body || {};
  const cfg = (await getSetting(pool, 'sales')) || {};
  if (!atLeast(req, 'manager') && !cfg.cashierCanReturn) throw forbidden('Ask a manager to swap faulty items');
  return tx(async (db) => {
    if (b.clientId && (await db.query('SELECT 1 FROM sale_edits WHERE client_id = $1', [b.clientId])).rows[0]) {
      return { sale: stripCost(req, await loadSale(db, req.params.id)), duplicate: true };
    }
    const sale = await saleForBranch(db, req, req.params.id);
    if (sale.status !== 'completed') throw bad('Only completed sales can have faulty items swapped');
    const byId = Object.fromEntries(sale.lines.map((l) => [l.id, l]));
    const done = [];
    for (const x of b.lines || []) {
      const l = byId[x.saleLineId]; const qty = int(x.qty);
      if (!l || qty <= 0) continue;
      if (!l.product_id) throw bad(`${l.name} is not a stock item`);
      if (qty > l.qty - l.returned_qty) throw bad(`Only ${l.qty - l.returned_qty} of ${l.name} were sold on this invoice`);
      await moveStock(db, { productId: l.product_id, locationId: sale.location_id, change: -qty, reason: 'replace', refType: 'sale', refId: sale.id, note: `Faulty swap on ${sale.receipt_no}`, userId: req.user.userId });
      await addDamaged(db, { locationId: sale.location_id, productId: l.product_id, name: l.name, qty, cost: l.cost_price, source: 'replace', ref: sale.receipt_no, saleId: sale.id, reason: b.reason || 'Faulty', userId: req.user.userId });
      done.push({ name: l.name, qty });
    }
    if (!done.length) throw bad('Choose the faulty item and how many');
    await db.query(`INSERT INTO sale_edits (client_id, sale_id, location_id, user_id, kind, reason, after) VALUES ($1,$2,$3,$4,'replace',$5,$6)`,
      [b.clientId || null, sale.id, sale.location_id, req.user.userId, b.reason || 'Faulty', JSON.stringify({ swapped: done })]);
    await audit(db, req, 'replace', 'sale', sale.id, { receipt: sale.receipt_no, swapped: done });
    return { sale: stripCost(req, await loadSale(db, sale.id)), swapped: done };
  });
}));

// ---------- History of an invoice ----------
r.get('/sales/:id/history', wrap(async (req) => {
  const sale = await saleForBranch(pool, req, req.params.id);
  const edits = await pool.query(`SELECT e.*, u.name AS user_name FROM sale_edits e LEFT JOIN users u ON u.id = e.user_id WHERE e.sale_id = $1 ORDER BY e.id`, [sale.id]);
  const rets = await pool.query(`SELECT r.*, u.name AS user_name,
      (SELECT json_agg(json_build_object('name', l.name, 'qty', rl.qty, 'amount', rl.amount, 'to_stock', rl.to_stock))
       FROM return_lines rl JOIN sale_lines_v2 l ON l.id = rl.sale_line_id WHERE rl.return_id = r.id) AS lines
    FROM returns r LEFT JOIN users u ON u.id = r.user_id WHERE r.sale_id = $1 ORDER BY r.id`, [sale.id]);
  return { edits: edits.rows, returns: rets.rows };
}));

// ---------- Faulty / damaged items ----------
const myLoc = (req, q) => (req.user.role === 'owner' ? (Number(q) || null) : req.user.locationId);

r.get('/damaged', wrap(async (req) => {
  const loc = myLoc(req, req.query.locationId);
  const status = ['held', 'supplier', 'written_off', 'repaired', 'good'].includes(req.query.status) ? req.query.status : null;
  const { rows } = await pool.query(
    `SELECT d.*, l.name AS location_name, u.name AS user_name, p.brand, p.category FROM damaged_items d
     JOIN locations l ON l.id = d.location_id LEFT JOIN users u ON u.id = d.user_id LEFT JOIN products p ON p.id = d.product_id
     WHERE d.deleted_at IS NULL AND ($1::int IS NULL OR d.location_id = $1) AND ($2::text IS NULL OR d.status = $2) ORDER BY d.created_at DESC LIMIT 1000`, [loc, status]);
  const items = atLeast(req, 'manager') ? rows : rows.map(({ cost_price, ...x }) => x); // eslint-disable-line no-unused-vars
  return { items };
}));

// Record something that broke in the shop (takes it out of sellable stock)
r.post('/damaged', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  const loc = req.user.role === 'owner' ? Number(b.locationId) : req.user.locationId;
  if (!loc) throw bad('Choose the branch');
  const qty = int(b.qty);
  if (qty <= 0) throw bad('Enter how many');
  return tx(async (db) => {
    const p = (await db.query('SELECT id, name, cost_price FROM products WHERE id = $1 AND deleted_at IS NULL', [Number(b.productId)])).rows[0];
    if (!p) throw bad('Choose the item');
    await moveStock(db, { productId: p.id, locationId: loc, change: -qty, reason: 'damage', note: b.reason || 'Damaged in shop', userId: req.user.userId });
    await addDamaged(db, { locationId: loc, productId: p.id, name: p.name, qty, cost: p.cost_price, source: 'shop', ref: '', reason: b.reason || '', userId: req.user.userId });
    await audit(db, req, 'damaged', 'product', p.id, { qty, locationId: loc, reason: b.reason });
    return { ok: true };
  });
}));

// Status of a faulty record. "repaired" and "good" (not faulty after all) are back in sellable stock;
// "held", "supplier" and "written_off" are out of stock. Any status can be changed again to fix a mistake:
// the stock is moved in or out to match.
const STATUSES = ['held', 'supplier', 'written_off', 'repaired', 'good'];
const IN_STOCK = (s) => s === 'repaired' || s === 'good';
const LABEL = { held: 'Kept as faulty', supplier: 'Sent to supplier', written_off: 'Written off', repaired: 'Repaired', good: 'Good return (not faulty)' };
async function damagedFor(db, req, id) {
  const d = (await db.query('SELECT * FROM damaged_items WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [Number(id) || 0])).rows[0];
  if (!d) throw notFound('Not found');
  if (req.user.role !== 'owner' && d.location_id !== req.user.locationId) throw forbidden();
  return d;
}
async function restock(db, req, d, change, note) {
  if (!change || !d.product_id) return;
  await moveStock(db, { productId: d.product_id, locationId: d.location_id, change, reason: change > 0 ? 'repaired' : 'damage', note, refType: 'damaged', refId: d.id, userId: req.user.userId });
}

r.put('/damaged/:id', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  if (!STATUSES.includes(b.status)) throw bad('Choose what happened to it');
  return tx(async (db) => {
    const d = await damagedFor(db, req, req.params.id);
    if (d.status === b.status) {
      await db.query('UPDATE damaged_items SET status_note = $1, updated_at = now() WHERE id = $2', [String(b.note || '').slice(0, 300), d.id]);
      return { ok: true };
    }
    const was = IN_STOCK(d.status); const now = IN_STOCK(b.status);
    if (!was && now) await restock(db, req, d, d.qty, `${LABEL[b.status]}${b.note ? ' — ' + b.note : ''}`);
    if (was && !now) await restock(db, req, d, -d.qty, `Corrected: ${LABEL[d.status]} → ${LABEL[b.status]}`);
    await db.query('UPDATE damaged_items SET status = $1, status_note = $2, updated_at = now() WHERE id = $3', [b.status, String(b.note || '').slice(0, 300), d.id]);
    await audit(db, req, 'damaged_status', 'damaged', d.id, { from: d.status, to: b.status, note: b.note });
    return { ok: true };
  });
}));

// Fix a faulty record: fewer items than recorded (the rest were fine and go back to stock), or a new reason
r.put('/damaged/:id/edit', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  return tx(async (db) => {
    const d = await damagedFor(db, req, req.params.id);
    const qty = b.qty == null ? d.qty : int(b.qty);
    if (qty <= 0) throw bad('To remove all of it, delete the record instead');
    if (qty > d.qty) throw bad(`It can only go down (from ${d.qty}). For more faulty items, add a new record.`);
    if (qty < d.qty && !IN_STOCK(d.status)) await restock(db, req, d, d.qty - qty, `Faulty record corrected: ${d.qty} → ${qty}`);
    await db.query('UPDATE damaged_items SET qty = $1, reason = $2, updated_at = now() WHERE id = $3', [qty, b.reason != null ? String(b.reason).slice(0, 300) : d.reason, d.id]);
    await audit(db, req, 'damaged_edit', 'damaged', d.id, { qty: [d.qty, qty], reason: b.reason });
    return { ok: true };
  });
}));

// Remove a record made by mistake: items that were taken out of stock for it go back into stock
r.delete('/damaged/:id', requireRole('manager'), wrap(async (req) => tx(async (db) => {
  const d = await damagedFor(db, req, req.params.id);
  if (!IN_STOCK(d.status)) await restock(db, req, d, d.qty, 'Faulty record removed (made by mistake)');
  await db.query('UPDATE damaged_items SET deleted_at = now(), deleted_by = $1 WHERE id = $2', [req.user.userId, d.id]);
  await audit(db, req, 'delete', 'damaged', d.id, { name: d.name, qty: d.qty, status: d.status });
  return { ok: true };
})));

module.exports = r;
