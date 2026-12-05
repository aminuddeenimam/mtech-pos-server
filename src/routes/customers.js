// Customers, debt repayments, statements
const express = require('express');
const { pool, tx, wrap, bad, notFound, requireRole, branchOf, money, audit, adjustBalance } = require('../lib');
const { openSessionId } = require('./sales');

const r = express.Router();

r.get('/customers', wrap(async (req) => {
  const params = [];
  let where = 'c.deleted_at IS NULL';
  if (req.query.q) { params.push(`%${req.query.q}%`); where += ` AND (c.name ILIKE $1 OR c.phone ILIKE $1 OR c.business_name ILIKE $1)`; }
  if (req.query.owing) where += ' AND c.balance > 0';
  const { rows } = await pool.query(
    `SELECT c.*,
       (SELECT MAX(timestamp) FROM sales_v2 s WHERE s.customer_id = c.id AND s.status <> 'voided') AS last_purchase,
       (SELECT COALESCE(SUM(total - refunded_total),0) FROM sales_v2 s WHERE s.customer_id = c.id AND s.status = 'completed') AS lifetime_spend
     FROM customers c WHERE ${where} ORDER BY c.balance DESC, c.name LIMIT 2000`, params
  );
  return { customers: rows };
}));

r.post('/customers', wrap(async (req) => {
  const b = req.body || {};
  if (!b.name || !b.name.trim()) throw bad('Customer name is required');
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `INSERT INTO customers (client_id, name, phone, email, address, business_name, type, credit_limit, discount_pct, notes, location_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (client_id) DO UPDATE SET updated_at = customers.updated_at RETURNING *`,
    [b.clientId || null, b.name.trim(), b.phone || '', b.email || '', b.address || '', b.businessName || '',
      b.type === 'wholesale' ? 'wholesale' : 'retail', money(b.creditLimit), money(b.discountPct), b.notes || '', loc]
  );
  await audit(pool, req, 'create', 'customer', rows[0].id, { name: b.name });
  return { customer: rows[0] };
}));

r.put('/customers/:id', wrap(async (req) => {
  const b = req.body || {};
  const managerOnly = b.creditLimit !== undefined || b.discountPct !== undefined || b.type !== undefined;
  if (managerOnly && req.user.role === 'cashier') throw bad('Only a manager can change credit limit, discount or customer type');
  const { rows } = await pool.query(
    `UPDATE customers SET name = COALESCE($1,name), phone = COALESCE($2,phone), email = COALESCE($3,email),
       address = COALESCE($4,address), business_name = COALESCE($5,business_name), type = COALESCE($6,type),
       credit_limit = COALESCE($7,credit_limit), discount_pct = COALESCE($8,discount_pct), notes = COALESCE($9,notes), updated_at = now()
     WHERE id = $10 AND deleted_at IS NULL RETURNING *`,
    [b.name, b.phone, b.email, b.address, b.businessName, b.type, b.creditLimit != null ? money(b.creditLimit) : null,
      b.discountPct != null ? money(b.discountPct) : null, b.notes, req.params.id]
  );
  if (!rows[0]) throw notFound('Customer not found');
  return { customer: rows[0] };
}));

r.delete('/customers/:id', requireRole('manager'), wrap(async (req) => {
  const { rows } = await pool.query('SELECT balance FROM customers WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw notFound('Customer not found');
  if (Number(rows[0].balance) !== 0) throw bad('This customer still has a balance. Clear it first.');
  await pool.query('UPDATE customers SET deleted_at = now(), updated_at = now() WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

// Everything about one customer: details, sales, payments, running statement
r.get('/customers/:id', wrap(async (req) => {
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw notFound('Customer not found');
  const sales = await pool.query(
    `SELECT s.id, s.receipt_no, s.status, s.total, s.paid, s.balance_due, s.refunded_total, s.timestamp, l.name AS location_name,
       (SELECT json_agg(json_build_object('name', name, 'qty', qty, 'line_total', line_total)) FROM sale_lines_v2 WHERE sale_id = s.id) AS lines
     FROM sales_v2 s LEFT JOIN locations l ON l.id = s.location_id
     WHERE s.customer_id = $1 ORDER BY s.timestamp DESC LIMIT 500`, [req.params.id]
  );
  const pays = await pool.query(
    `SELECT p.*, u.name AS user_name FROM payments p LEFT JOIN users u ON u.id = p.user_id
     WHERE p.customer_id = $1 AND p.kind = 'debt' ORDER BY p.timestamp DESC LIMIT 500`, [req.params.id]
  );
  const ledger = await pool.query(
    `SELECT g.*, u.name AS user_name FROM customer_ledger g LEFT JOIN users u ON u.id = g.user_id
     WHERE g.customer_id = $1 ORDER BY g.timestamp, g.id`, [req.params.id]
  );
  const received = (await pool.query(
    `SELECT COALESCE(SUM(amount) FILTER (WHERE kind IN ('sale','deposit')),0) AS at_sale,
            COALESCE(SUM(amount) FILTER (WHERE kind = 'debt'),0) AS debt_payments,
            COALESCE(SUM(amount) FILTER (WHERE kind = 'refund'),0) AS refunds,
            COALESCE(SUM(amount),0) AS total, COUNT(*) FILTER (WHERE kind = 'debt')::int AS debt_payment_count
     FROM payments WHERE customer_id = $1`, [req.params.id]
  )).rows[0];
  return { customer: rows[0], sales: sales.rows, payments: pays.rows, statement: ledger.rows, received };
}));

// One click: every unpaid invoice for this customer, with its items, ready to print as a statement
r.get('/customers/:id/outstanding', wrap(async (req) => {
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw notFound('Customer not found');
  const inv = await pool.query(
    `SELECT s.id, s.receipt_no, s.timestamp, s.total, s.discount_total, s.refunded_total, s.balance_due,
            s.total - s.balance_due - s.refunded_total AS paid_so_far, l.name AS location_name, u.name AS cashier_name,
            EXTRACT(DAY FROM now() - s.timestamp)::int AS age_days,
            (SELECT json_agg(json_build_object('name', sl.name, 'qty', sl.qty - sl.returned_qty, 'unit_price', sl.unit_price,
                    'discount', sl.discount, 'line_total', sl.line_total) ORDER BY sl.id)
             FROM sale_lines_v2 sl WHERE sl.sale_id = s.id AND sl.qty > sl.returned_qty) AS lines
     FROM sales_v2 s LEFT JOIN locations l ON l.id = s.location_id LEFT JOIN users u ON u.id = s.user_id
     WHERE s.customer_id = $1 AND s.status = 'completed' AND s.balance_due > 0
     ORDER BY s.timestamp`, [req.params.id]
  );
  const invoiceTotal = inv.rows.reduce((a, s) => a + Number(s.balance_due), 0);
  return {
    customer: rows[0],
    invoices: inv.rows,
    totalOutstanding: Math.round(invoiceTotal * 100) / 100,
    // balance can differ from the invoices if an opening balance or adjustment was entered
    accountBalance: Number(rows[0].balance),
    generatedAt: new Date().toISOString(),
  };
}));

// Owner/manager: set an opening balance or fix a mistake (e.g. debts carried over from the paper book)
r.post('/customers/:id/adjust', requireRole('manager'), wrap(async (req) => {
  const amount = money((req.body || {}).amount);
  const note = String((req.body || {}).note || '').trim();
  if (!amount) throw bad('Enter the amount (+ they owe more, - they owe less)');
  if (!note) throw bad('Add a note explaining this change');
  return tx(async (db) => {
    const bal = await adjustBalance(db, { customerId: Number(req.params.id), amount, type: 'adjustment', ref: note, locationId: branchOf(req, { required: false }), userId: req.user.userId });
    if (bal === null) throw notFound('Customer not found');
    await audit(db, req, 'balance_adjustment', 'customer', Number(req.params.id), { amount, note });
    return { balance: bal };
  });
}));

// ---------- Debt repayment ----------
// Pays off the oldest unpaid sales first, so "how old is this debt" stays correct.
r.post('/customers/:id/payments', wrap(async (req) => {
  const b = req.body || {};
  if (!['cash', 'transfer', 'pos', 'other'].includes(b.method)) throw bad('Choose how they paid');
  const amount = money(b.amount);
  if (amount <= 0) throw bad('Enter the amount paid');
  const loc = branchOf(req);
  return tx(async (db) => {
    if (b.clientId) {
      const dup = await db.query('SELECT 1 FROM payments WHERE client_id = $1', [b.clientId]);
      if (dup.rows[0]) return { customer: (await db.query('SELECT * FROM customers WHERE id = $1', [req.params.id])).rows[0], duplicate: true };
    }
    const c = (await db.query('SELECT * FROM customers WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!c) throw notFound('Customer not found');
    const { rows: [pay] } = await db.query(
      `INSERT INTO payments (client_id, location_id, user_id, customer_id, sale_id, kind, method, amount, reference, note, cash_session_id, timestamp)
       VALUES ($1,$2,$3,$4,$5,'debt',$6,$7,$8,$9,$10, COALESCE($11, now())) RETURNING *`,
      [b.clientId || null, loc, req.user.userId, c.id, Array.isArray(b.saleIds) && b.saleIds.length === 1 ? Number(b.saleIds[0]) : null,
        b.method, amount, b.reference || '', b.note || '', await openSessionId(db, loc), b.timestamp || null]
    );
    let left = amount;
    // If the customer says which invoices they're paying, clear those first; then oldest first
    const chosen = Array.isArray(b.saleIds) ? b.saleIds.map(Number).filter(Boolean) : [];
    const owing = await db.query(
      `SELECT id, balance_due FROM sales_v2 WHERE customer_id = $1 AND balance_due > 0 AND status = 'completed'
       ORDER BY (id = ANY($2::int[])) DESC, timestamp FOR UPDATE`, [c.id, chosen]
    );
    for (const s of owing.rows) {
      if (left <= 0) break;
      const cut = Math.min(left, Number(s.balance_due));
      await db.query('UPDATE sales_v2 SET balance_due = balance_due - $1, paid = paid + $1, updated_at = now() WHERE id = $2', [cut, s.id]);
      left = money(left - cut);
    }
    await adjustBalance(db, { customerId: c.id, amount: -amount, type: 'payment', ref: b.method + (b.reference ? ' ' + b.reference : ''), locationId: loc, userId: req.user.userId, timestamp: b.timestamp || null });
    const { rows: [updated] } = await db.query('SELECT * FROM customers WHERE id = $1', [c.id]);
    await audit(db, req, 'debt_payment', 'customer', c.id, { amount, method: b.method });
    return { customer: updated, payment: pay, overpaid: left > 0 ? left : 0 };
  });
}));

module.exports = r;
