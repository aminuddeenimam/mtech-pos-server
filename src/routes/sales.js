// Sales (split payment, credit/debt, layaway), voids, returns, receipts
const express = require('express');
const { pool, tx, wrap, bad, notFound, forbidden, requireRole, atLeast, branchOf, money, int, audit, moveStock, docNo, getSetting, adjustBalance } = require('../lib');
const { resolveId } = require('./catalog');

const r = express.Router();
const METHODS = ['cash', 'transfer', 'pos', 'other'];

async function openSessionId(db, locationId) {
  const { rows } = await db.query("SELECT id FROM cash_sessions WHERE location_id = $1 AND status = 'open'", [locationId]);
  return rows[0] ? rows[0].id : null;
}

async function loadSale(db, id) {
  const { rows } = await db.query(
    `SELECT s.*, u.name AS cashier_name, l.name AS location_name, c.name AS customer_full_name, c.balance AS customer_balance
     FROM sales_v2 s LEFT JOIN users u ON u.id = s.user_id LEFT JOIN locations l ON l.id = s.location_id
     LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = $1`, [id]
  );
  if (!rows[0]) return null;
  const lines = await db.query('SELECT * FROM sale_lines_v2 WHERE sale_id = $1 ORDER BY id', [id]);
  const pays = await db.query('SELECT * FROM payments WHERE sale_id = $1 ORDER BY id', [id]);
  return { ...rows[0], lines: lines.rows, payments: pays.rows };
}

function stripCost(req, sale) {
  if (!sale || atLeast(req, 'manager')) return sale;
  return { ...sale, cost_total: undefined, lines: sale.lines.map(({ cost_price, ...l }) => l) }; // eslint-disable-line no-unused-vars
}

// ---------- Create a sale ----------
// body: { clientId, locationId, customerId|customerClientId, customerName, customerPhone, priceLevel,
//         lines: [{ productId|productClientId, name, qty, unitPrice, discount }], discount,
//         payments: [{ method, amount, reference }], note, timestamp, layaway }
r.post('/sales', wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  if (!b.clientId) throw bad('clientId is required');
  if (!Array.isArray(b.lines) || !b.lines.length) throw bad('The cart is empty');

  return tx(async (db) => {
    const dup = await db.query('SELECT id FROM sales_v2 WHERE client_id = $1', [b.clientId]);
    if (dup.rows[0]) return { sale: stripCost(req, await loadSale(db, dup.rows[0].id)), duplicate: true };

    const customerId = await resolveId(db, 'customers', b.customerId, b.customerClientId);
    let customer = null;
    if (customerId) {
      customer = (await db.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [customerId])).rows[0] || null;
    }

    // Lines
    let subtotal = 0, lineDiscounts = 0, costTotal = 0;
    const lines = [];
    for (const l of b.lines) {
      let productId = await resolveId(db, 'products', l.productId, l.productClientId);
      const qty = int(l.qty);
      if (qty <= 0) throw bad(`Quantity for ${l.name || 'an item'} must be at least 1`);
      let cost = 0, name = l.name, listPrice = null, wholesale = null;
      if (productId) {
        const p = (await db.query('SELECT name, cost_price, retail_price, wholesale_price FROM products WHERE id = $1', [productId])).rows[0];
        // an item this device still had from before a reset: keep the sale and its money, as a line with no stock item
        if (!p) productId = null;
        if (p) {
          cost = Number(p.cost_price); name = name || p.name; wholesale = Number(p.wholesale_price) || null;
          // the owner's set price for this kind of sale; the app may send the price it showed (offline)
          listPrice = l.listPrice != null ? money(l.listPrice)
            : (b.priceLevel === 'wholesale' && Number(p.wholesale_price) > 0 ? Number(p.wholesale_price) : Number(p.retail_price));
        }
      }
      if (!name) throw bad('Every line needs a name');
      const unitPrice = money(l.unitPrice);
      const discount = Math.min(money(l.discount), money(unitPrice * qty));
      const lineTotal = money(unitPrice * qty - discount);
      subtotal += unitPrice * qty; lineDiscounts += discount; costTotal += cost * qty;
      lines.push({ productId, name, qty, unitPrice, discount, lineTotal, cost, listPrice, wholesale });
    }
    subtotal = money(subtotal);
    const orderDiscount = Math.min(money(b.discount), money(subtotal - lineDiscounts));
    const discountTotal = money(lineDiscounts + orderDiscount);
    const total = money(subtotal - discountTotal);

    // Payments: what was handed over; cash beyond the total is change
    const pays = (b.payments || []).filter((p) => money(p.amount) > 0).map((p) => {
      if (!METHODS.includes(p.method)) throw bad(`Unknown payment method: ${p.method}`);
      return { method: p.method, amount: money(p.amount), reference: p.reference || '' };
    });
    const tendered = money(pays.reduce((a, p) => a + p.amount, 0));
    let change = 0;
    if (tendered > total) {
      const cash = pays.find((p) => p.method === 'cash');
      change = money(tendered - total);
      if (!cash || cash.amount < change) throw bad('Paid more than the total by transfer/POS — only cash can give change');
      cash.amount = money(cash.amount - change);
    }
    const paid = money(Math.min(tendered, total));
    const balanceDue = money(total - paid);
    const layaway = !!b.layaway;

    if (balanceDue > 0 && !customer) throw bad('To sell on credit, choose or add the customer first');

    // Warnings (never block a sale that already happened offline)
    const warnings = [];
    const sales = (await getSetting(db, 'sales')) || {};
    const discPct = subtotal > 0 ? (discountTotal / subtotal) * 100 : 0;
    if (!atLeast(req, 'manager') && discPct > Number(sales.cashierMaxDiscountPct ?? 10) + 0.001) warnings.push('discount_over_limit');
    if (customer && !layaway && balanceDue > 0 && Number(customer.credit_limit) > 0 && Number(customer.balance) + balanceDue > Number(customer.credit_limit)) warnings.push('over_credit_limit');

    const ts = b.timestamp ? new Date(b.timestamp) : new Date();
    const sessionId = await openSessionId(db, loc);
    const { rows: [sale] } = await db.query(
      `INSERT INTO sales_v2 (client_id, receipt_no, location_id, user_id, customer_id, customer_name, customer_phone, price_level, status,
         subtotal, discount_total, total, paid, balance_due, change_given, cost_total, note, cash_session_id, timestamp)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING id`,
      [b.clientId, b.receiptNo || docNo('R', b.clientId, ts), loc, req.user.userId, customer ? customer.id : null,
        customer ? customer.name : (b.customerName || ''), customer ? customer.phone : (b.customerPhone || ''),
        b.priceLevel === 'wholesale' ? 'wholesale' : 'retail', layaway ? 'layaway' : 'completed',
        subtotal, discountTotal, total, paid, balanceDue, change, money(costTotal), b.note || '', sessionId, ts]
    );

    for (const l of lines) {
      await db.query(
        `INSERT INTO sale_lines_v2 (sale_id, product_id, name, qty, unit_price, discount, line_total, cost_price, list_price, wholesale_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [sale.id, l.productId, l.name, l.qty, l.unitPrice, l.discount, l.lineTotal, l.cost, l.listPrice, l.wholesale]
      );
      if (l.productId) {
        const after = await moveStock(db, { productId: l.productId, locationId: loc, change: -l.qty, reason: 'sale', refType: 'sale', refId: sale.id, userId: req.user.userId, timestamp: ts });
        if (after !== null && after < 0) warnings.push(`negative_stock:${l.name}`);
      }
    }
    for (const p of pays) {
      if (p.amount <= 0) continue;
      await db.query(
        `INSERT INTO payments (location_id, user_id, customer_id, sale_id, kind, method, amount, reference, cash_session_id, timestamp)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [loc, req.user.userId, customer ? customer.id : null, sale.id, layaway ? 'deposit' : 'sale', p.method, p.amount, p.reference, sessionId, ts]
      );
    }
    if (customer) {
      const pts = Number(sales.loyaltyPointsPer1000 || 0) > 0 && !layaway ? Math.floor(paid / 1000) * Number(sales.loyaltyPointsPer1000) : 0;
      if (pts) await db.query('UPDATE customers SET loyalty_points = loyalty_points + $1, updated_at = now() WHERE id = $2', [pts, customer.id]);
      if (!layaway && balanceDue > 0) {
        const receipt = (await db.query('SELECT receipt_no FROM sales_v2 WHERE id = $1', [sale.id])).rows[0].receipt_no;
        await adjustBalance(db, { customerId: customer.id, amount: balanceDue, type: 'credit_sale', ref: receipt, locationId: loc, userId: req.user.userId, timestamp: ts });
      }
    }
    if (warnings.length) await audit(db, req, 'sale_warning', 'sale', sale.id, { warnings });
    return { sale: stripCost(req, await loadSale(db, sale.id)), warnings };
  });
}));

// ---------- List & view ----------
r.get('/sales', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const params = [];
  const where = ['1=1'];
  if (loc) { params.push(loc); where.push(`s.location_id = $${params.length}`); }
  if (req.query.from) { params.push(req.query.from); where.push(`s.timestamp >= $${params.length}`); }
  if (req.query.to) { params.push(req.query.to); where.push(`s.timestamp < $${params.length}`); }
  if (req.query.customerId) { params.push(req.query.customerId); where.push(`s.customer_id = $${params.length}`); }
  if (req.query.status) { params.push(req.query.status); where.push(`s.status = $${params.length}`); }
  if (req.query.unpaid) where.push('s.balance_due > 0');
  if (req.query.q) {
    params.push(`%${req.query.q}%`);
    where.push(`(s.receipt_no ILIKE $${params.length} OR s.customer_name ILIKE $${params.length} OR s.customer_phone ILIKE $${params.length})`);
  }
  const limit = Math.min(int(req.query.limit) || 200, 1000);
  const { rows } = await pool.query(
    `SELECT s.id, s.client_id, s.receipt_no, s.location_id, s.user_id, u.name AS cashier_name, s.customer_id, s.customer_name,
            s.status, s.subtotal, s.discount_total, s.total, s.paid, s.balance_due, s.refunded_total, s.timestamp,
            (SELECT string_agg(DISTINCT p.method, ',') FROM payments p WHERE p.sale_id = s.id) AS methods,
            (SELECT COALESCE(SUM(qty),0)::int FROM sale_lines_v2 WHERE sale_id = s.id) AS item_count
     FROM sales_v2 s LEFT JOIN users u ON u.id = s.user_id
     WHERE ${where.join(' AND ')} ORDER BY s.timestamp DESC LIMIT ${limit}`, params
  );
  return { sales: rows };
}));

async function saleForBranch(db, req, id) {
  const sale = await loadSale(db, id);
  if (!sale) throw notFound('Sale not found');
  if (req.user.role !== 'owner' && sale.location_id !== req.user.locationId) throw forbidden();
  return sale;
}

r.get('/sales/:id', wrap(async (req) => {
  const sale = await saleForBranch(pool, req, req.params.id);
  const rets = await pool.query('SELECT * FROM returns WHERE sale_id = $1 ORDER BY id', [sale.id]);
  return { sale: stripCost(req, { ...sale, returns: rets.rows }) };
}));

// ---------- Pay towards a layaway ----------
r.post('/sales/:id/pay', wrap(async (req) => {
  const b = req.body || {};
  if (!METHODS.includes(b.method)) throw bad('Choose how they paid');
  return tx(async (db) => {
    if (b.clientId && (await db.query('SELECT 1 FROM payments WHERE client_id = $1', [b.clientId])).rows[0]) {
      return { sale: await loadSale(db, req.params.id), duplicate: true };
    }
    const sale = await saleForBranch(db, req, req.params.id);
    if (sale.status !== 'layaway') throw bad('Only layaway sales take payments here. For debts, use the customer\'s page.');
    const amount = Math.min(money(b.amount), Number(sale.balance_due));
    if (amount <= 0) throw bad('Enter an amount');
    await db.query(
      `INSERT INTO payments (client_id, location_id, user_id, customer_id, sale_id, kind, method, amount, reference, cash_session_id)
       VALUES ($1,$2,$3,$4,$5,'deposit',$6,$7,$8,$9)`,
      [b.clientId || null, sale.location_id, req.user.userId, sale.customer_id, sale.id, b.method, amount, b.reference || '', await openSessionId(db, sale.location_id)]
    );
    const left = money(Number(sale.balance_due) - amount);
    await db.query(
      `UPDATE sales_v2 SET paid = paid + $1, balance_due = $2::numeric, status = CASE WHEN $2::numeric <= 0 THEN 'completed' ELSE status END, updated_at = now() WHERE id = $3`,
      [amount, left, sale.id]
    );
    return { sale: stripCost(req, await loadSale(db, sale.id)) };
  });
}));

// ---------- Void a whole sale (manager) ----------
r.post('/sales/:id/void', requireRole('manager'), wrap(async (req) => {
  const reason = (req.body && req.body.reason) || '';
  if (!reason.trim()) throw bad('Give a reason for cancelling this sale');
  return tx(async (db) => {
    const sale = await saleForBranch(db, req, req.params.id);
    if (sale.status === 'voided') return { sale };
    if (Number(sale.refunded_total) > 0) throw bad('This sale already has a return. Return the remaining items instead.');
    for (const l of sale.lines) {
      if (l.product_id) await moveStock(db, { productId: l.product_id, locationId: sale.location_id, change: l.qty, reason: 'void', refType: 'sale', refId: sale.id, userId: req.user.userId });
    }
    const sessionId = await openSessionId(db, sale.location_id);
    for (const p of sale.payments.filter((x) => Number(x.amount) > 0)) {
      await db.query(
        `INSERT INTO payments (location_id, user_id, customer_id, sale_id, kind, method, amount, note, cash_session_id)
         VALUES ($1,$2,$3,$4,'refund',$5,$6,'Sale cancelled',$7)`,
        [sale.location_id, req.user.userId, sale.customer_id, sale.id, p.method, -Number(p.amount), sessionId]
      );
    }
    if (sale.customer_id && sale.status === 'completed' && Number(sale.balance_due) > 0) {
      await adjustBalance(db, { customerId: sale.customer_id, amount: -Number(sale.balance_due), type: 'void', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
    }
    await db.query(
      "UPDATE sales_v2 SET status = 'voided', void_reason = $1, voided_at = now(), voided_by = $2, balance_due = 0, updated_at = now() WHERE id = $3",
      [reason, req.user.userId, sale.id]
    );
    await audit(db, req, 'void', 'sale', sale.id, { receipt: sale.receipt_no, total: sale.total, reason });
    return { sale: await loadSale(db, sale.id) };
  });
}));

// ---------- Return some items ----------
// body: { clientId, lines: [{ saleLineId, qty }], refundMethod: cash|transfer|pos|account, restock, reason }
r.post('/sales/:id/returns', wrap(async (req) => {
  const b = req.body || {};
  const salesCfg = (await getSetting(pool, 'sales')) || {};
  if (!atLeast(req, 'manager') && !salesCfg.cashierCanReturn) throw forbidden('Ask a manager to do returns');
  if (!['cash', 'transfer', 'pos', 'account'].includes(b.refundMethod)) throw bad('Choose how to refund');
  return tx(async (db) => {
    if (b.clientId) {
      const dup = await db.query('SELECT id FROM returns WHERE client_id = $1', [b.clientId]);
      if (dup.rows[0]) return { sale: await loadSale(db, req.params.id), duplicate: true };
    }
    const sale = await saleForBranch(db, req, req.params.id);
    if (sale.status !== 'completed') throw bad('Only completed sales can have returns');
    const days = Number(salesCfg.returnDays || 0);
    if (days > 0 && !atLeast(req, 'manager') && Date.now() - new Date(sale.timestamp).getTime() > days * 86400000) {
      throw forbidden(`This sale is older than ${days} days (the return limit). Ask a manager.`);
    }
    const byId = Object.fromEntries(sale.lines.map((l) => [l.id, l]));
    let amount = 0;
    const lines = [];
    for (const rl of b.lines || []) {
      const l = byId[rl.saleLineId];
      const qty = int(rl.qty);
      if (!l || qty <= 0) continue;
      if (qty > l.qty - l.returned_qty) throw bad(`Only ${l.qty - l.returned_qty} of ${l.name} can still be returned`);
      const lineAmt = money((Number(l.line_total) / l.qty) * qty);
      amount += lineAmt;
      lines.push({ l, qty, lineAmt, toStock: rl.toStock !== undefined ? rl.toStock !== false : b.restock !== false });
    }
    if (!lines.length) throw bad('Choose what is being returned');
    amount = money(amount);
    if (b.refundMethod === 'account' && !sale.customer_id) throw bad('Refund to account needs a customer on the sale');

    const { rows: [ret] } = await db.query(
      `INSERT INTO returns (client_id, return_no, sale_id, location_id, user_id, customer_id, amount, refund_method, restock, reason)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [b.clientId || null, docNo('RT', b.clientId), sale.id, sale.location_id, req.user.userId, sale.customer_id, amount, b.refundMethod, lines.every((x) => x.toStock), b.reason || '']
    );
    for (const { l, qty, lineAmt, toStock } of lines) {
      await db.query('INSERT INTO return_lines (return_id, sale_line_id, product_id, qty, amount, to_stock) VALUES ($1,$2,$3,$4,$5,$6)', [ret.id, l.id, l.product_id, qty, lineAmt, toStock]);
      await db.query('UPDATE sale_lines_v2 SET returned_qty = returned_qty + $1 WHERE id = $2', [qty, l.id]);
      if (l.product_id && toStock) {
        await moveStock(db, { productId: l.product_id, locationId: sale.location_id, change: qty, reason: 'return', refType: 'return', refId: ret.id, userId: req.user.userId });
      } else if (!toStock) { // faulty: kept on the faulty list, not sellable
        await db.query(`INSERT INTO damaged_items (location_id, product_id, name, qty, cost_price, source, ref, sale_id, reason, user_id)
          VALUES ($1,$2,$3,$4,$5,'return',$6,$7,$8,$9)`, [sale.location_id, l.product_id, l.name, qty, l.cost_price, sale.receipt_no, sale.id, b.reason || '', req.user.userId]);
      }
    }
    // Money: first wipe any unpaid balance on this sale, then refund the rest
    let toRefund = amount;
    const owed = Number(sale.balance_due);
    if (owed > 0) {
      const cut = Math.min(owed, toRefund);
      await db.query('UPDATE sales_v2 SET balance_due = balance_due - $1 WHERE id = $2', [cut, sale.id]);
      await adjustBalance(db, { customerId: sale.customer_id, amount: -cut, type: 'return', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
      toRefund = money(toRefund - cut);
    }
    if (toRefund > 0) {
      if (b.refundMethod === 'account') {
        await adjustBalance(db, { customerId: sale.customer_id, amount: -toRefund, type: 'return', ref: sale.receipt_no, locationId: sale.location_id, userId: req.user.userId });
      } else {
        await db.query(
          `INSERT INTO payments (location_id, user_id, customer_id, sale_id, kind, method, amount, note, cash_session_id)
           VALUES ($1,$2,$3,$4,'refund',$5,$6,$7,$8)`,
          [sale.location_id, req.user.userId, sale.customer_id, sale.id, b.refundMethod, -toRefund, 'Return ' + (b.reason || ''), await openSessionId(db, sale.location_id)]
        );
      }
    }
    await db.query('UPDATE sales_v2 SET refunded_total = refunded_total + $1, updated_at = now() WHERE id = $2', [amount, sale.id]);
    await audit(db, req, 'return', 'sale', sale.id, { receipt: sale.receipt_no, amount, method: b.refundMethod });
    return { sale: stripCost(req, await loadSale(db, sale.id)), returnId: ret.id, amount };
  });
}));

module.exports = r;
module.exports.openSessionId = openSessionId;
module.exports.loadSale = loadSale;
module.exports.saleForBranch = saleForBranch;
module.exports.stripCost = stripCost;
