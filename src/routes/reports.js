// Reports: dashboard, sales & profit, best/worst sellers, staff, debtors, stock value
const express = require('express');
const { pool, wrap, requireRole, atLeast, branchOf, money, bad } = require('../lib');

// Share of an invoice that has been paid (0..1), after refunds; layaway and unpaid credit count as not yet paid.
const PAID_F = `(CASE WHEN s.status = 'completed' THEN GREATEST(0, LEAST(1, COALESCE((s.total - s.refunded_total - s.balance_due) / NULLIF(s.total - s.refunded_total, 0), 1))) ELSE 0 END)`;
const r = express.Router();

function range(req) {
  const to = req.query.to ? new Date(req.query.to) : new Date(Date.now() + 1000);
  const from = req.query.from ? new Date(req.query.from) : new Date(new Date(to).setDate(to.getDate() - 30));
  return { from: from.toISOString(), to: to.toISOString() };
}

// Main dashboard numbers for a period. Cashiers get sales only (no cost/profit).
async function summary(req, loc, from, to) {
  const P = [from, to, loc];
  const L = '($3::int IS NULL OR s.location_id = $3)';
  const totals = (await pool.query(
    `SELECT COUNT(*)::int AS sales_count,
            COALESCE(SUM(s.subtotal),0) AS gross, COALESCE(SUM(s.discount_total),0) AS discounts,
            COALESCE(SUM(s.total),0) AS total, COALESCE(SUM(s.refunded_total),0) AS refunds,
            COALESCE(SUM(s.total - s.refunded_total),0) AS net_sales,
            COALESCE(SUM(s.cost_total),0) AS cost,
            COALESCE(SUM(s.total - s.paid - s.balance_due),0) AS _x,
            COALESCE(SUM(s.balance_due),0) AS still_owed_from_period
     FROM sales_v2 s WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L}`, P
  )).rows[0];
  // cost of returned items comes back off the cost
  const retCost = (await pool.query(
    `SELECT COALESCE(SUM(rl.qty * sl.cost_price),0) AS c FROM return_lines rl JOIN sale_lines_v2 sl ON sl.id = rl.sale_line_id
     JOIN sales_v2 s ON s.id = sl.sale_id WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L}`, P
  )).rows[0].c;
  const cost = money(Number(totals.cost) - Number(retCost));
  const grossProfit = money(Number(totals.net_sales) - cost);
  const expenses = Number((await pool.query(
    `SELECT COALESCE(SUM(amount),0) AS t FROM expenses s WHERE deleted_at IS NULL AND timestamp >= $1 AND timestamp < $2 AND ${L}`, P
  )).rows[0].t);
  const money_in = (await pool.query(
    `SELECT method, kind, COALESCE(SUM(amount),0) AS total FROM payments s WHERE timestamp >= $1 AND timestamp < $2 AND ${L} GROUP BY method, kind`, P
  )).rows;
  const byDay = (await pool.query(
    `SELECT to_char(date_trunc('day', s.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS day,
            COUNT(*)::int AS sales, COALESCE(SUM(s.total - s.refunded_total),0) AS revenue,
            COALESCE(SUM(s.total - s.refunded_total - s.cost_total),0) AS profit
     FROM sales_v2 s WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L} GROUP BY 1 ORDER BY 1`, P
  )).rows;
  const byHour = (await pool.query(
    `SELECT EXTRACT(HOUR FROM s.timestamp AT TIME ZONE 'Africa/Lagos')::int AS hour, COUNT(*)::int AS sales, COALESCE(SUM(s.total),0) AS revenue
     FROM sales_v2 s WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L} GROUP BY 1 ORDER BY 1`, P
  )).rows;
  const products = (await pool.query(
    `SELECT sl.product_id, sl.name, p.category, SUM(sl.qty - sl.returned_qty)::int AS qty,
            COALESCE(SUM(sl.line_total * (sl.qty - sl.returned_qty)::numeric / NULLIF(sl.qty,0)),0) AS revenue,
            COALESCE(SUM((sl.line_total / NULLIF(sl.qty,0) - sl.cost_price) * (sl.qty - sl.returned_qty)),0) AS profit
     FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id LEFT JOIN products p ON p.id = sl.product_id
     WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L}
     GROUP BY sl.product_id, sl.name, p.category ORDER BY revenue DESC`, P
  )).rows;
  const byCategory = {};
  for (const p of products) {
    const c = p.category || 'Other';
    byCategory[c] = byCategory[c] || { category: c, qty: 0, revenue: 0, profit: 0 };
    byCategory[c].qty += p.qty; byCategory[c].revenue += Number(p.revenue); byCategory[c].profit += Number(p.profit);
  }
  const staff = (await pool.query(
    `SELECT u.id, u.name, u.commission_rate, COUNT(s.id)::int AS sales, COALESCE(SUM(s.total - s.refunded_total),0) AS revenue,
            COALESCE(SUM(s.total - s.refunded_total - s.cost_total),0) AS profit
     FROM sales_v2 s JOIN users u ON u.id = s.user_id
     WHERE s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L} GROUP BY u.id ORDER BY revenue DESC`, P
  )).rows.map((x) => ({ ...x, commission: money(Number(x.revenue) * Number(x.commission_rate) / 100) }));
  const branches = (await pool.query(
    `SELECT l.id, l.name, COUNT(s.id)::int AS sales, COALESCE(SUM(s.total - s.refunded_total),0) AS revenue,
            COALESCE(SUM(s.total - s.refunded_total - s.cost_total),0) AS profit
     FROM locations l LEFT JOIN sales_v2 s ON s.location_id = l.id AND s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2
     WHERE ($3::int IS NULL OR l.id = $3) GROUP BY l.id ORDER BY revenue DESC`, P
  )).rows;
  const voids = (await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(total),0) AS total FROM sales_v2 s WHERE status = 'voided' AND timestamp >= $1 AND timestamp < $2 AND ${L}`, P
  )).rows[0];

  const showMoney = atLeast(req, 'manager');
  // Mark-up belongs to the branch. The owner's figures are at the owner's price; the owner only sees the CEO share.
  let ceoShare;
  if (req.user.role === 'owner') {
    const MK = `GREATEST(sl.line_total / NULLIF(sl.qty,0) - sl.list_price, 0) * (sl.qty - sl.returned_qty)`;
    const mk = async (groupSel, groupBy) => (await pool.query(
      `SELECT ${groupSel} COALESCE(SUM(${MK}),0) AS m FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
       WHERE s.status = 'completed' AND sl.list_price IS NOT NULL AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L} ${groupBy}`, P)).rows;
    const total = Number((await mk('', ''))[0].m);
    const byD = Object.fromEntries((await mk(`to_char(date_trunc('day', s.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS k,`, 'GROUP BY 1')).map((x) => [x.k, Number(x.m)]));
    const byU = Object.fromEntries((await mk('s.user_id AS k,', 'GROUP BY 1')).map((x) => [x.k, Number(x.m)]));
    const byB = Object.fromEntries((await mk('s.location_id AS k,', 'GROUP BY 1')).map((x) => [x.k, Number(x.m)]));
    const byP = Object.fromEntries((await mk("COALESCE(sl.product_id::text, sl.name) AS k,", 'GROUP BY 1')).map((x) => [x.k, Number(x.m)]));
    totals.net_sales = Number(totals.net_sales) - total;
    byDay.forEach((d) => { const m = byD[d.day] || 0; d.revenue = Number(d.revenue) - m; d.profit = Number(d.profit) - m; });
    staff.forEach((x) => { const m = byU[x.id] || 0; x.revenue = Number(x.revenue) - m; x.profit = Number(x.profit) - m; x.commission = money(x.revenue * Number(x.commission_rate) / 100); });
    branches.forEach((x) => { const m = byB[x.id] || 0; x.revenue = Number(x.revenue) - m; x.profit = Number(x.profit) - m; });
    products.forEach((x) => { const m = byP[x.product_id != null ? String(x.product_id) : x.name] || 0; x.revenue = Number(x.revenue) - m; x.profit = Number(x.profit) - m; });
    for (const c of Object.values(byCategory)) { c.revenue = 0; c.profit = 0; }
    for (const x of products) { const c = byCategory[x.category || 'Other']; c.revenue += Number(x.revenue); c.profit += Number(x.profit); }
    const pct = Number((((await pool.query("SELECT value FROM settings WHERE key = 'sales'")).rows[0] || {}).value || {}).markupCeoSharePct || 0);
    // the CEO share is earned only on the part of each invoice that has been paid
    const earned = Number((await pool.query(
      `SELECT COALESCE(SUM(${MK} * ${PAID_F}),0) AS m FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
       WHERE s.status = 'completed' AND sl.list_price IS NOT NULL AND s.timestamp >= $1 AND s.timestamp < $2 AND ${L}`, P)).rows[0].m);
    ceoShare = { pct, amount: money(earned * pct / 100), receivable: money((total - earned) * pct / 100) };
  }
  const grossProfitOut = money(Number(totals.net_sales) - cost);
  const out = {
    from, to,
    totals: {
      salesCount: totals.sales_count, gross: money(totals.gross), discounts: money(totals.discounts),
      netSales: money(Number(totals.net_sales)), refunds: money(totals.refunds),
      averageSale: totals.sales_count ? money(Number(totals.net_sales) / totals.sales_count) : 0,
      creditGiven: money(totals.still_owed_from_period),
      voids: voids.n, voidedValue: money(voids.total),
      ...(showMoney ? {
        cost, grossProfit: grossProfitOut, marginPct: Number(totals.net_sales) ? Math.round((grossProfitOut / Number(totals.net_sales)) * 1000) / 10 : 0,
        expenses: money(expenses), netProfit: money(grossProfitOut - expenses + (ceoShare ? ceoShare.amount : 0)),
        ...(ceoShare ? { ceoSharePct: ceoShare.pct, ceoShare: ceoShare.amount, ceoShareReceivable: ceoShare.receivable, atOwnerPrice: true } : {}),
      } : {}),
    },
    moneyIn: money_in,
    byDay: byDay.map((d) => (showMoney ? d : { ...d, profit: undefined })),
    byHour,
    topProducts: products.slice(0, 15).map((p) => (showMoney ? p : { ...p, profit: undefined })),
    byCategory: Object.values(byCategory).sort((a, b) => b.revenue - a.revenue).map((c) => (showMoney ? c : { ...c, profit: undefined })),
    staff: showMoney ? staff : undefined,
    branches: showMoney ? branches : undefined,
  };
  return out;
}

r.get('/reports/summary', wrap(async (req) => {
  const { from, to } = range(req);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  return summary(req, loc, from, to);
}));

// Mark-up: selling above (or below) the owner's set price, and the gap to the wholesale price.
// Per line: markup = (price actually charged per unit - owner's price) x qty kept (returns excluded).
// Mark-up is EARNED only on the part of an invoice that has been paid; the unpaid part is RECEIVABLE mark-up.
// Layaway (goods not yet handed over) is all receivable until it is completed.
r.get('/reports/markup', requireRole('manager'), wrap(async (req) => {
  const { from, to } = range(req);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const P = [from, to, loc];
  const base = `FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
     WHERE s.status IN ('completed','layaway') AND sl.list_price IS NOT NULL AND s.timestamp >= $1 AND s.timestamp < $2
       AND ($3::int IS NULL OR s.location_id = $3)`;
  const full = `((sl.line_total / NULLIF(sl.qty,0)) - sl.list_price) * (sl.qty - sl.returned_qty)`; // whole invoice, paid or not
  const m = `(${full}) * ${PAID_F}`;                                                                  // earned (paid part)
  const rcv = `(${full}) * (1 - ${PAID_F})`;                                                           // receivable (unpaid part)
  const w = `CASE WHEN sl.wholesale_price > 0 THEN ((sl.line_total / NULLIF(sl.qty,0)) - sl.wholesale_price) * (sl.qty - sl.returned_qty) ELSE 0 END`;
  const cols = `COALESCE(SUM(GREATEST(${m},0)),0) AS markup_up, COALESCE(SUM(LEAST(${m},0)),0) AS markup_down,
                COALESCE(SUM(${m}),0) AS markup_net, COALESCE(SUM(${w}),0) AS over_wholesale,
                COALESCE(SUM(GREATEST(${rcv},0)),0) AS receivable_up, COALESCE(SUM(${rcv}),0) AS receivable_net,
                COUNT(*) FILTER (WHERE ${m} > 0)::int AS lines_above, COUNT(*) FILTER (WHERE ${m} < 0)::int AS lines_below,
                COALESCE(SUM(sl.qty - sl.returned_qty),0)::int AS qty, COALESCE(SUM(sl.line_total),0) AS revenue`;
  const totals = (await pool.query(`SELECT ${cols} ${base}`, P)).rows[0];
  const salesCfg = (await pool.query("SELECT value FROM settings WHERE key = 'sales'")).rows[0]?.value || {};
  const share = Number(salesCfg.markupCeoSharePct || 0); // the CEO's percentage of each branch's mark-up
  if (req.user.role === 'owner') {
    // the owner does not see branch mark-up — only the CEO share it produces
    const br = (await pool.query(
      `SELECT l.id, l.name, COALESCE(SUM(GREATEST(${m},0)),0) AS up, COALESCE(SUM(GREATEST(${rcv},0)),0) AS rcv ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id JOIN locations l ON l.id = s.location_id')} GROUP BY l.id ORDER BY l.id`, P)).rows;
    const days = (await pool.query(
      `SELECT to_char(date_trunc('day', s.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS day, COALESCE(SUM(GREATEST(${m},0)),0) AS up ${base} GROUP BY 1 ORDER BY 1`, P)).rows;
    const branchesOut = br.map((b) => ({ id: b.id, name: b.name, ceo_share: money(Number(b.up) * share / 100), ceo_share_receivable: money(Number(b.rcv) * share / 100) }));
    return { from, to, ownerView: true, ceoSharePct: share, ceoShare: money(branchesOut.reduce((a, b) => a + b.ceo_share, 0)),
      ceoShareReceivable: money(branchesOut.reduce((a, b) => a + b.ceo_share_receivable, 0)),
      branches: branchesOut, byDay: days.map((d) => ({ day: d.day, ceo_share: money(Number(d.up) * share / 100) })) };
  }
  const staff = (await pool.query(
    `SELECT u.id, u.name, ${cols} ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id JOIN users u ON u.id = s.user_id')}
     GROUP BY u.id ORDER BY markup_net DESC`, P
  )).rows.map((x) => ({ ...x, ceo_share: money(Math.max(Number(x.markup_up), 0) * share / 100), branch_keeps: money(Number(x.markup_net) - Math.max(Number(x.markup_up), 0) * share / 100) }));
  const products = (await pool.query(
    `SELECT sl.product_id, sl.name, ${cols} ${base} GROUP BY sl.product_id, sl.name ORDER BY markup_net DESC LIMIT 50`, P
  )).rows;
  const branches = (await pool.query(
    `SELECT l.id, l.name, ${cols} ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id JOIN locations l ON l.id = s.location_id')}
     GROUP BY l.id ORDER BY markup_net DESC`, P
  )).rows;
  const byDay = (await pool.query(
    `SELECT to_char(date_trunc('day', s.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS day, COALESCE(SUM(${m}),0) AS markup_net ${base} GROUP BY 1 ORDER BY 1`, P
  )).rows;
  const below = (await pool.query(
    `SELECT s.id AS sale_id, s.receipt_no, s.timestamp, u.name AS staff, sl.name, sl.qty, sl.list_price,
            ROUND(sl.line_total / NULLIF(sl.qty,0), 2) AS sold_at, ${full} AS markup
     ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id LEFT JOIN users u ON u.id = s.user_id')} AND ${full} < 0
     ORDER BY ${full} LIMIT 50`, P
  )).rows;
  const ceo = money(Number(totals.markup_up) * share / 100);
  const ceoR = money(Number(totals.receivable_up) * share / 100);
  return { from, to, ceoSharePct: share, totals: { ...totals, ceo_share: ceo, branch_keeps: money(Number(totals.markup_net) - ceo),
    ceo_share_receivable: ceoR, branch_receivable: money(Number(totals.receivable_net) - ceoR) }, staff, products, branches, byDay, belowOwnerPrice: below };
}));

// Money received: every payment in (sales, part payments of debts, layaway deposits) minus refunds,
// grouped by day / week / month / year, by method, and by customer.
r.get('/reports/money-received', requireRole('manager'), wrap(async (req) => {
  const { from, to } = range(req);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const group = ['day', 'week', 'month', 'year'].includes(req.query.group) ? req.query.group : 'day';
  const P = [from, to, loc];
  const W = `p.timestamp >= $1 AND p.timestamp < $2 AND ($3::int IS NULL OR p.location_id = $3)`;
  const periods = (await pool.query(
    `SELECT to_char(date_trunc('${group}', p.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS period,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'sale'),0) AS at_sale,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'debt'),0) AS debt_payments,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'deposit'),0) AS deposits,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'refund'),0) AS refunds,
       COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'cash'),0) AS cash,
       COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'transfer'),0) AS transfer,
       COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'pos'),0) AS pos,
       COALESCE(SUM(p.amount) FILTER (WHERE p.method = 'other'),0) AS other,
       COALESCE(SUM(p.amount),0) AS net, COUNT(*) FILTER (WHERE p.amount > 0)::int AS payments
     FROM payments p WHERE ${W} GROUP BY 1 ORDER BY 1`, P
  )).rows;
  const customers = (await pool.query(
    `SELECT p.customer_id, COALESCE(c.name, 'Walk-in customers') AS name, c.phone, c.type,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind IN ('sale','deposit')),0) AS paid_at_sale,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'debt'),0) AS debt_payments,
       COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'refund'),0) AS refunds,
       COALESCE(SUM(p.amount),0) AS total, COUNT(*) FILTER (WHERE p.amount > 0)::int AS payments,
       MAX(p.timestamp) AS last_payment, c.balance
     FROM payments p LEFT JOIN customers c ON c.id = p.customer_id
     WHERE ${W} GROUP BY p.customer_id, c.name, c.phone, c.type, c.balance ORDER BY total DESC`, P
  )).rows;
  const outs = (await pool.query(
    `SELECT to_char(date_trunc('${group}', e.timestamp AT TIME ZONE 'Africa/Lagos'), 'YYYY-MM-DD') AS period, e.kind, COALESCE(SUM(e.amount),0) AS total
     FROM expenses e WHERE e.deleted_at IS NULL AND e.timestamp >= $1 AND e.timestamp < $2 AND ($3::int IS NULL OR e.location_id = $3) GROUP BY 1, 2`, P
  )).rows;
  for (const o of outs) {
    let row = periods.find((x) => x.period === o.period);
    if (!row) { row = { period: o.period, at_sale: 0, debt_payments: 0, deposits: 0, refunds: 0, cash: 0, transfer: 0, pos: 0, other: 0, net: 0, payments: 0 }; periods.push(row); }
    row[{ expense: 'expenses', boss: 'boss', remittance: 'paid_to_boss' }[o.kind]] = Number(o.total);
  }
  periods.sort((a, b) => a.period.localeCompare(b.period));
  for (const x of periods) { x.expenses = Number(x.expenses || 0); x.boss = Number(x.boss || 0); x.paid_to_boss = Number(x.paid_to_boss || 0); x.left = money(Number(x.net) - x.expenses - x.boss - x.paid_to_boss); }
  const sum = (k) => money(periods.reduce((a, x) => a + Number(x[k]), 0));
  return { from, to, group, periods, customers,
    totals: { atSale: sum('at_sale'), debtPayments: sum('debt_payments'), deposits: sum('deposits'), refunds: sum('refunds'),
      cash: sum('cash'), transfer: sum('transfer'), pos: sum('pos'), other: sum('other'), net: sum('net'),
      expenses: sum('expenses'), boss: sum('boss'), paidToBoss: sum('paid_to_boss'), left: sum('left'),
      payments: periods.reduce((a, x) => a + x.payments, 0) } };
}));

// Who buys: walk-in vs retail vs wholesale customers, and the top customers (for pie charts)
r.get('/reports/customers', wrap(async (req) => {
  const { from, to } = range(req);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const P = [from, to, loc];
  const W = `s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2 AND ($3::int IS NULL OR s.location_id = $3)`;
  const segments = (await pool.query(
    `SELECT CASE WHEN s.customer_id IS NULL THEN 'walkin' ELSE c.type END AS segment,
       COUNT(*)::int AS sales, COALESCE(SUM(s.total - s.refunded_total),0) AS revenue,
       COUNT(DISTINCT s.customer_id)::int AS customers
     FROM sales_v2 s LEFT JOIN customers c ON c.id = s.customer_id WHERE ${W} GROUP BY 1 ORDER BY revenue DESC`, P
  )).rows;
  const top = (await pool.query(
    `SELECT c.id, c.name, c.phone, c.type, c.balance, COUNT(s.id)::int AS sales,
       COALESCE(SUM(s.total - s.refunded_total),0) AS revenue,
       COALESCE(SUM((SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.sale_id = s.id AND p.kind IN ('sale','deposit'))),0) AS paid_at_sale,
       (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.customer_id = c.id AND p.kind = 'debt' AND p.timestamp >= $1 AND p.timestamp < $2) AS debt_payments
     FROM sales_v2 s JOIN customers c ON c.id = s.customer_id WHERE ${W}
     GROUP BY c.id ORDER BY revenue DESC LIMIT 50`, P
  )).rows.map((x) => ({ ...x, credit_given: money(Number(x.revenue) - Number(x.paid_at_sale)) }));
  return { from, to, segments, top };
}));

// Stock received: from other branches (transfers in), from suppliers (purchase orders) and restocks
r.get('/reports/stock-received', requireRole('manager'), wrap(async (req) => {
  const { from, to } = range(req);
  const loc = branchOf(req);
  const transfers = (await pool.query(
    `SELECT t.id, t.transfer_no, t.received_at, f.name AS from_name, u.name AS received_by,
       (SELECT json_agg(json_build_object('name', tl.name, 'qty', tl.qty, 'price', COALESCE(tl.unit_price, p.retail_price)) ORDER BY tl.name)
        FROM transfer_lines tl JOIN products p ON p.id = tl.product_id WHERE tl.transfer_id = t.id) AS lines,
       (SELECT COALESCE(SUM(tl.qty),0)::int FROM transfer_lines tl WHERE tl.transfer_id = t.id) AS units,
       (SELECT COALESCE(SUM(tl.qty * COALESCE(tl.unit_price, p.retail_price)),0) FROM transfer_lines tl JOIN products p ON p.id = tl.product_id WHERE tl.transfer_id = t.id) AS value
     FROM transfers t JOIN locations f ON f.id = t.from_location_id LEFT JOIN users u ON u.id = t.received_by
     WHERE t.to_location_id = $3 AND t.status = 'received' AND t.received_at >= $1 AND t.received_at < $2 ORDER BY t.received_at DESC`, [from, to, loc]
  )).rows;
  const byBranch = {};
  for (const t of transfers) {
    const b = (byBranch[t.from_name] = byBranch[t.from_name] || { from: t.from_name, transfers: 0, units: 0, value: 0 });
    b.transfers++; b.units += t.units; b.value += Number(t.value);
  }
  const suppliers = (await pool.query(
    `SELECT COALESCE(sp.name, 'No supplier') AS supplier, COUNT(DISTINCT m.ref_id)::int AS orders, COALESCE(SUM(m.qty_change),0)::int AS units,
       COALESCE(SUM(m.qty_change * m.unit_cost),0) AS cost
     FROM stock_movements m JOIN purchase_orders po ON po.id = m.ref_id AND m.ref_type = 'po' LEFT JOIN suppliers sp ON sp.id = po.supplier_id
     WHERE m.reason = 'receive' AND m.location_id = $3 AND m.timestamp >= $1 AND m.timestamp < $2 GROUP BY 1 ORDER BY units DESC`, [from, to, loc]
  )).rows;
  const restock = (await pool.query(
    `SELECT COUNT(*)::int AS times, COALESCE(SUM(qty_change),0)::int AS units, COALESCE(SUM(qty_change * COALESCE(unit_cost,0)),0) AS cost
     FROM stock_movements WHERE reason IN ('restock','opening') AND qty_change > 0 AND location_id = $3 AND timestamp >= $1 AND timestamp < $2`, [from, to, loc]
  )).rows[0];
  return { from, to, transfers, byBranch: Object.values(byBranch), suppliers, restock };
}));

// Products that are not selling: in stock but no sales in N days
r.get('/reports/slow-movers', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req);
  const days = Math.min(Number(req.query.days) || 60, 365);
  const { rows } = await pool.query(
    `SELECT p.id, p.name, p.brand, p.category, s.qty, p.cost_price, (s.qty * p.cost_price) AS tied_up,
       (SELECT MAX(sa.timestamp) FROM sale_lines_v2 sl JOIN sales_v2 sa ON sa.id = sl.sale_id
         WHERE sl.product_id = p.id AND sa.location_id = $1 AND sa.status = 'completed') AS last_sold
     FROM stock s JOIN products p ON p.id = s.product_id
     WHERE s.location_id = $1 AND s.qty > 0 AND p.deleted_at IS NULL AND NOT EXISTS (
       SELECT 1 FROM sale_lines_v2 sl JOIN sales_v2 sa ON sa.id = sl.sale_id
       WHERE sl.product_id = p.id AND sa.location_id = $1 AND sa.status = 'completed' AND sa.timestamp > now() - ($2 || ' days')::interval)
     ORDER BY tied_up DESC LIMIT 300`, [loc, String(days)]
  );
  return { days, products: rows };
}));

// Who owes, and how old the debt is. With a branch: only debts from that branch's sales.
r.get('/reports/debtors', wrap(async (req) => {
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.phone, c.business_name, c.balance AS account_balance, c.credit_limit,
       COALESCE(SUM(s.balance_due),0) AS branch_owed,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp > now() - interval '30 days'),0) AS d0_30,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '30 days' AND s.timestamp > now() - interval '60 days'),0) AS d31_60,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '60 days' AND s.timestamp > now() - interval '90 days'),0) AS d61_90,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '90 days'),0) AS d90_plus,
       MIN(s.timestamp) AS oldest_unpaid, COUNT(s.id)::int AS unpaid_invoices,
       (SELECT MAX(timestamp) FROM payments p WHERE p.customer_id = c.id AND p.kind = 'debt') AS last_payment
     FROM customers c LEFT JOIN sales_v2 s ON s.customer_id = c.id AND s.status = 'completed' AND s.balance_due > 0 AND ($1::int IS NULL OR s.location_id = $1)
     WHERE c.deleted_at IS NULL GROUP BY c.id
     HAVING ($1::int IS NULL AND c.balance > 0) OR COALESCE(SUM(s.balance_due),0) > 0
     ORDER BY CASE WHEN $1::int IS NULL THEN c.balance ELSE COALESCE(SUM(s.balance_due),0) END DESC`, [loc]
  );
  // all branches: the full account balance (includes opening balances); one branch: what was owed from its sales
  const debtors = rows.map((x) => ({ ...x, balance: loc ? Number(x.branch_owed) : Number(x.account_balance) }));
  const total = debtors.reduce((a, x) => a + Number(x.balance), 0);
  const aging = ['d0_30', 'd31_60', 'd61_90', 'd90_plus'].map((k) => ({ bucket: k, total: money(debtors.reduce((a, x) => a + Number(x[k]), 0)) }));
  const byBranch = (await pool.query(
    `SELECT l.id, l.name, COALESCE(SUM(s.balance_due),0) AS owed, COUNT(DISTINCT s.customer_id)::int AS customers, COUNT(s.id)::int AS invoices
     FROM locations l LEFT JOIN sales_v2 s ON s.location_id = l.id AND s.status = 'completed' AND s.balance_due > 0
     WHERE ($1::int IS NULL OR l.id = $1) GROUP BY l.id ORDER BY owed DESC`, [loc])).rows;
  return { debtors, total: money(total), aging, byBranch, locationId: loc };
}));

// One card per branch: sales, profit, money in, expenses, boss, debts, stock value
r.get('/reports/branches', requireRole('owner'), wrap(async (req) => {
  const { from, to } = range(req);
  const { rows } = await pool.query(
    `SELECT l.id, l.name,
       (SELECT COUNT(*)::int FROM sales_v2 s WHERE s.location_id = l.id AND s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2) AS sales,
       (SELECT COALESCE(SUM(total - refunded_total),0) FROM sales_v2 s WHERE s.location_id = l.id AND s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2) AS revenue,
       (SELECT COALESCE(SUM(total - refunded_total - cost_total),0) FROM sales_v2 s WHERE s.location_id = l.id AND s.status = 'completed' AND s.timestamp >= $1 AND s.timestamp < $2) AS profit,
       (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.location_id = l.id AND p.timestamp >= $1 AND p.timestamp < $2) AS received,
       (SELECT COALESCE(SUM(amount),0) FROM expenses e WHERE e.location_id = l.id AND e.deleted_at IS NULL AND e.kind = 'expense' AND e.timestamp >= $1 AND e.timestamp < $2) AS expenses,
       (SELECT COALESCE(SUM(amount),0) FROM expenses e WHERE e.location_id = l.id AND e.deleted_at IS NULL AND e.kind = 'boss' AND e.timestamp >= $1 AND e.timestamp < $2) AS boss,
       (SELECT COALESCE(SUM(amount),0) FROM expenses e WHERE e.location_id = l.id AND e.deleted_at IS NULL AND e.kind = 'remittance' AND e.timestamp >= $1 AND e.timestamp < $2) AS paid_to_boss,
       (SELECT COALESCE(SUM(balance_due),0) FROM sales_v2 s WHERE s.location_id = l.id AND s.status = 'completed') AS debts,
       (SELECT COALESCE(SUM(GREATEST(st.qty,0) * p.retail_price),0) FROM stock st JOIN products p ON p.id = st.product_id AND p.deleted_at IS NULL WHERE st.location_id = l.id) AS stock_value,
       (SELECT COALESCE(SUM(GREATEST(st.qty,0)),0)::int FROM stock st JOIN products p ON p.id = st.product_id AND p.deleted_at IS NULL WHERE st.location_id = l.id) AS units
     FROM locations l WHERE l.active ORDER BY l.id`, [from, to]
  );
  return { from, to, branches: rows.map((b) => ({ ...b, left: money(Number(b.received) - Number(b.expenses) - Number(b.boss) - Number(b.paid_to_boss)) })) };
}));

// Stock value, low stock, negative stock
r.get('/reports/stock', wrap(async (req) => {
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const { rows } = await pool.query(
    `SELECT l.id AS location_id, l.name AS location_name, COUNT(s.product_id) FILTER (WHERE s.qty > 0)::int AS products_in_stock,
            COALESCE(SUM(GREATEST(s.qty,0)),0)::int AS units,
            COALESCE(SUM(GREATEST(s.qty,0) * p.cost_price),0) AS cost_value,
            COALESCE(SUM(GREATEST(s.qty,0) * p.retail_price),0) AS retail_value,
            COUNT(*) FILTER (WHERE s.qty <= s.reorder_point AND s.qty > 0)::int AS low,
            COUNT(*) FILTER (WHERE s.qty = 0)::int AS out_of_stock,
            COUNT(*) FILTER (WHERE s.qty < 0)::int AS negative
     FROM locations l LEFT JOIN stock s ON s.location_id = l.id
     LEFT JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.track_stock
     WHERE ($1::int IS NULL OR l.id = $1) GROUP BY l.id ORDER BY l.id`, [loc]
  );
  const showCost = atLeast(req, 'manager');
  // grand total over the branches in view: distinct items, pieces, value
  const t = (await pool.query(
    `SELECT COUNT(DISTINCT s.product_id) FILTER (WHERE s.qty > 0)::int AS items_in_stock,
            COALESCE(SUM(GREATEST(s.qty,0)),0)::int AS units,
            COALESCE(SUM(GREATEST(s.qty,0) * p.cost_price),0) AS cost_value,
            COALESCE(SUM(GREATEST(s.qty,0) * p.retail_price),0) AS retail_value,
            (SELECT COUNT(*)::int FROM products WHERE deleted_at IS NULL AND active) AS catalog_items
     FROM stock s JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.track_stock
     JOIN locations l ON l.id = s.location_id AND l.active
     WHERE ($1::int IS NULL OR s.location_id = $1)`, [loc])).rows[0];
  const totals = { ...t, branches: rows.length };
  if (!showCost) delete totals.cost_value;
  return { branches: rows.map((x) => (showCost ? x : { ...x, cost_value: undefined })), totals };
}));

// Stock by type (category): items and pieces per branch, all branches together (owner) or one branch (manager)
r.get('/reports/stock-by-type', wrap(async (req) => {
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const showCost = atLeast(req, 'manager');
  const rows = (await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(p.category), ''), 'Other') AS type, s.location_id,
            COUNT(DISTINCT s.product_id) FILTER (WHERE s.qty > 0)::int AS items,
            COALESCE(SUM(GREATEST(s.qty,0)),0)::int AS units,
            COALESCE(SUM(GREATEST(s.qty,0) * p.retail_price),0) AS retail_value,
            COALESCE(SUM(GREATEST(s.qty,0) * p.cost_price),0) AS cost_value
     FROM stock s JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.track_stock
     JOIN locations l ON l.id = s.location_id AND l.active
     WHERE ($1::int IS NULL OR s.location_id = $1) GROUP BY 1, 2`, [loc])).rows;
  const totals = (await pool.query(
    `SELECT COALESCE(NULLIF(TRIM(p.category), ''), 'Other') AS type, COUNT(DISTINCT s.product_id) FILTER (WHERE s.qty > 0)::int AS items
     FROM stock s JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.track_stock JOIN locations l ON l.id = s.location_id AND l.active
     WHERE ($1::int IS NULL OR s.location_id = $1) GROUP BY 1`, [loc])).rows;
  const branches = (await pool.query('SELECT id, name FROM locations WHERE active AND ($1::int IS NULL OR id = $1) ORDER BY id', [loc])).rows;
  const types = {};
  for (const r0 of rows) {
    const t = types[r0.type] || (types[r0.type] = { type: r0.type, items: 0, units: 0, retail_value: 0, cost_value: 0, byBranch: {} });
    t.units += r0.units; t.retail_value += Number(r0.retail_value); t.cost_value += Number(r0.cost_value);
    t.byBranch[r0.location_id] = { items: r0.items, units: r0.units };
  }
  for (const t0 of totals) if (types[t0.type]) types[t0.type].items = t0.items;
  const list = Object.values(types).map((t) => ({ ...t, retail_value: money(t.retail_value), cost_value: showCost ? money(t.cost_value) : undefined }))
    .sort((a, b) => b.units - a.units);
  return { branches, types: list };
}));

// Zakat: what the business holds that zakat is counted on (owner only). Cash, bank and debts owed are entered by the owner.
// Live gold & silver prices in naira per gram (world spot price in US dollars x today's dollar rate), kept 6 hours.
// Sources: api.gold-api.com (spot price per troy ounce) and open.er-api.com (USD -> NGN). Both free, no key.
const TROY_OZ_G = 31.1034768;
let metalCache = null;
async function fetchJSON(url) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
  try { const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(String(r.status)); return await r.json(); } finally { clearTimeout(t); }
}
async function metalPrices(force = false) {
  if (!force && metalCache && Date.now() - metalCache.fetched < 6 * 3600e3) return metalCache;
  try {
    const [g, s, fx] = await Promise.all([fetchJSON('https://api.gold-api.com/price/XAU'), fetchJSON('https://api.gold-api.com/price/XAG').catch(() => null), fetchJSON('https://open.er-api.com/v6/latest/USD')]);
    const ngn = Number(fx && fx.rates && fx.rates.NGN); const goldUsd = Number(g && g.price); const silverUsd = Number(s && s.price);
    if (!(ngn > 0) || !(goldUsd > 0)) throw new Error('bad data');
    metalCache = {
      fetched: Date.now(), at: new Date().toISOString(), usdNgn: money(ngn), goldUsdOz: money(goldUsd),
      goldNgnGram: money(goldUsd * ngn / TROY_OZ_G), silverNgnGram: silverUsd > 0 ? money(silverUsd * ngn / TROY_OZ_G) : null,
      priceTime: g.updatedAt || null, fxTime: fx.time_last_update_utc || null, sources: ['api.gold-api.com', 'open.er-api.com'],
    };
  } catch (e) {
    if (!metalCache) return { error: 'Live gold price not available right now — type it in' };
    return { ...metalCache, stale: true };
  }
  return metalCache;
}

r.get('/reports/zakat', requireRole('owner'), wrap(async (req) => {
  const live = await metalPrices(req.query.refresh === '1');
  // goods sent between branches and not yet received (out of one branch's stock, not yet in the other's)
  const transit = (await pool.query(
    `SELECT COALESCE(SUM(tl.qty * COALESCE(tl.unit_price, p.retail_price)),0) AS owner_value, COALESCE(SUM(tl.qty * p.cost_price),0) AS cost_value,
            COALESCE(SUM(tl.qty * COALESCE(NULLIF(p.wholesale_price,0), p.retail_price)),0) AS wholesale_value, COALESCE(SUM(tl.qty),0)::int AS units
     FROM transfer_lines tl JOIN transfers t ON t.id = tl.transfer_id AND t.status = 'sent' JOIN products p ON p.id = tl.product_id`)).rows[0];
  // cash the tills that are open now should hold
  const { sessionReport } = require('./till');
  const open = (await pool.query("SELECT cs.*, l.name AS location_name FROM cash_sessions cs JOIN locations l ON l.id = cs.location_id WHERE cs.status = 'open'")).rows;
  const tills = [];
  for (const s0 of open) tills.push({ branch: s0.location_name, expectedCash: (await sessionReport(pool, s0)).expectedCash });
  // faulty items kept in the shop (not for sale — left out of zakat, shown for information)
  const faulty = (await pool.query(`SELECT COALESCE(SUM(qty),0)::int AS units FROM damaged_items WHERE status = 'held' AND deleted_at IS NULL`)).rows[0];

  const stock = (await pool.query(
    `SELECT COALESCE(SUM(GREATEST(s.qty,0) * p.retail_price),0) AS owner_value, COALESCE(SUM(GREATEST(s.qty,0) * p.cost_price),0) AS cost_value,
            COALESCE(SUM(GREATEST(s.qty,0) * COALESCE(NULLIF(p.wholesale_price,0), p.retail_price)),0) AS wholesale_value,
            COALESCE(SUM(GREATEST(s.qty,0)),0)::int AS units, COUNT(*) FILTER (WHERE p.cost_price IS NULL OR p.cost_price = 0)::int AS missing_cost
     FROM stock s JOIN products p ON p.id = s.product_id AND p.deleted_at IS NULL AND p.track_stock JOIN locations l ON l.id = s.location_id AND l.active
     WHERE s.qty > 0`)).rows[0];
  // money customers owe: recent debts (likely to be paid) and debts older than a year (doubtful)
  const owed = (await pool.query(
    `SELECT COALESCE(SUM(balance_due) FILTER (WHERE timestamp >= now() - interval '365 days'),0) AS recent,
            COALESCE(SUM(balance_due) FILTER (WHERE timestamp <  now() - interval '365 days'),0) AS old
     FROM sales_v2 WHERE status = 'completed' AND balance_due > 0`)).rows[0];
  const settings = (await pool.query("SELECT value FROM settings WHERE key = 'zakat'")).rows[0];
  return {
    stock: { ownerValue: money(stock.owner_value), costValue: money(stock.cost_value), wholesaleValue: money(stock.wholesale_value), units: stock.units, missingCost: stock.missing_cost },
    receivables: { recent: money(owed.recent), old: money(owed.old) },
    transit: { ownerValue: money(transit.owner_value), costValue: money(transit.cost_value), wholesaleValue: money(transit.wholesale_value), units: transit.units },
    tills: { total: money(tills.reduce((a, t) => a + t.expectedCash, 0)), open: tills },
    faultyUnits: faulty.units,
    live,
    saved: settings ? settings.value : null,
  };
}));

// remember the owner's last zakat figures (gold price, cash, bank, debts, date)
r.put('/reports/zakat', requireRole('owner'), wrap(async (req) => {
  const b = req.body || {};
  const num = (x) => { const v = Number(x); return Number.isFinite(v) && v >= 0 && v < 1e13 ? money(v) : 0; };
  const value = { goldPrice: num(b.goldPrice), cash: num(b.cash), bank: num(b.bank), other: num(b.other), payables: num(b.payables),
    basis: ['owner', 'cost', 'wholesale'].includes(b.basis) ? b.basis : 'owner', includeOld: !!b.includeOld,
    hawlDate: /^\d{4}-\d{2}-\d{2}$/.test(String(b.hawlDate || '')) ? b.hawlDate : null,
    useLive: b.useLive !== false, nisabBy: b.nisabBy === 'silver' ? 'silver' : 'gold', useTills: b.useTills !== false,
    // the owner's own extra lines: things the business owns (+) or owes / must pay (−)
    lines: (Array.isArray(b.lines) ? b.lines : []).slice(0, 50).map((l) => ({ name: String(l.name || '').slice(0, 80), amount: num(l.amount), kind: l.kind === 'owe' ? 'owe' : 'own' })).filter((l) => l.name || l.amount),
    savedAt: new Date().toISOString() };
  await pool.query(`INSERT INTO settings (key, value) VALUES ('zakat', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [value]);
  return { saved: value };
}));

r.get('/reports/stock-movements', requireRole('manager'), wrap(async (req) => {
  const { from, to } = range(req);
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT m.reason, COUNT(*)::int AS n, SUM(m.qty_change)::int AS qty, COALESCE(SUM(m.qty_change * COALESCE(m.unit_cost, p.cost_price)),0) AS value
     FROM stock_movements m JOIN products p ON p.id = m.product_id
     WHERE m.timestamp >= $1 AND m.timestamp < $2 AND ($3::int IS NULL OR m.location_id = $3) GROUP BY m.reason`, [from, to, loc]
  );
  return { from, to, movements: rows };
}));

// ---------- Inventory & sales summary (the branch's monthly / daily report) ----------
// Report lines follow the shop's own summary sheets
const REPORT_LINES = ['Android Screens', 'iPhone Screens', 'Samsung Screens', 'Touchpads', 'Glass OCA', 'Back Covers', 'Batteries',
  'Charging Points', 'Flex Cables', 'Glass Camera Lens', 'Front Camera', 'Case', 'Leather', 'Home Key', 'Speaker', 'Other Items'];
const SCREEN_LINES = ['Android Screens', 'iPhone Screens', 'Samsung Screens'];
function reportLine(p) {
  const c = String(p.category || '').toLowerCase(); const n = String(p.name || '').toLowerCase(); const b = String(p.brand || '').toLowerCase();
  const t = `${c} ${n}`;
  if (/screen|lcd|display|combo|oled|incell/.test(c) || (!c && /screen|lcd|display/.test(n))) {
    if (/iphone|apple/.test(c) || /apple|iphone/.test(b) || /^iphone|\biphone\b/.test(n)) return 'iPhone Screens';
    if (/samsung/.test(c) || /samsung/.test(b)) return 'Samsung Screens';
    return 'Android Screens';
  }
  if (/touch|sensor|digitizer/.test(t)) return 'Touchpads';
  if (/\boca\b/.test(t)) return 'Glass OCA';
  if (/back ?cover|housing|back ?glass|back ?door/.test(t)) return 'Back Covers';
  if (/batter/.test(t)) return 'Batteries';
  if (/charg/.test(t)) return 'Charging Points';
  if (/flex/.test(t)) return 'Flex Cables';
  if (/camera ?lens|glass camera|lens/.test(t)) return 'Glass Camera Lens';
  if (/camera/.test(t)) return 'Front Camera';
  if (/leather/.test(t)) return 'Leather';
  if (/\bcase\b|cover case|pouch/.test(t)) return 'Case';
  if (/home ?(key|button)/.test(t)) return 'Home Key';
  if (/speaker|buzzer|ringer|earpiece/.test(t)) return 'Speaker';
  return 'Other Items';
}
// which stock changes belong where in the report
const BUCKET = { receive: 'received', restock: 'received', opening: 'received', transfer_in: 'fromBranches',
  sale: 'sold', void: 'sold', return: 'sold', edit: 'sold', replace: 'sold',
  owner_take: 'boss', transfer_out: 'toBranches', damage: 'damaged' }; // anything else (count, correction, repaired) = stock-take & corrections

async function stockSummary({ loc, from, to, seeCost }) {
  const L = [loc, from, to];
  const [prods, sold, acc] = await Promise.all([
    pool.query(`
      WITH cur AS (SELECT product_id, SUM(qty)::int AS qty FROM stock WHERE ($1::int IS NULL OR location_id = $1) GROUP BY 1),
      after_from AS (SELECT product_id, SUM(qty_change)::int AS q FROM stock_movements WHERE ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 GROUP BY 1),
      after_to AS (SELECT product_id, SUM(qty_change)::int AS q FROM stock_movements WHERE ($1::int IS NULL OR location_id = $1) AND timestamp >= $3 GROUP BY 1),
      inside AS (SELECT product_id, json_object_agg(reason, q) AS by_reason FROM
        (SELECT product_id, reason, SUM(qty_change)::int AS q FROM stock_movements WHERE ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3 GROUP BY 1, 2) x GROUP BY 1)
      SELECT p.id, p.name, p.brand, p.category, p.retail_price, p.cost_price,
        COALESCE(cur.qty, 0) - COALESCE(af.q, 0) AS opening, COALESCE(cur.qty, 0) - COALESCE(at.q, 0) AS closing, i.by_reason
      FROM products p LEFT JOIN cur ON cur.product_id = p.id LEFT JOIN after_from af ON af.product_id = p.id
      LEFT JOIN after_to at ON at.product_id = p.id LEFT JOIN inside i ON i.product_id = p.id
      WHERE p.track_stock AND (cur.qty IS NOT NULL OR i.by_reason IS NOT NULL)`, L),
    // money from receipts in the period (returns taken off)
    pool.query(`SELECT sl.product_id, SUM(sl.qty - sl.returned_qty)::int AS qty,
        SUM(sl.line_total * (sl.qty - sl.returned_qty) / NULLIF(sl.qty, 0)) AS money,
        SUM(COALESCE(sl.cost_price, 0) * (sl.qty - sl.returned_qty)) AS cost
      FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
      WHERE s.status <> 'voided' AND ($1::int IS NULL OR s.location_id = $1) AND s.timestamp >= $2 AND s.timestamp < $3 GROUP BY 1`, L),
    pool.query(`SELECT
        (SELECT COALESCE(SUM(amount), 0) FROM customer_ledger WHERE ($1::int IS NULL OR location_id = $1) AND timestamp < $2) AS owed_start,
        (SELECT COALESCE(SUM(amount), 0) FROM customer_ledger WHERE ($1::int IS NULL OR location_id = $1) AND timestamp < $3) AS owed_end,
        (SELECT COALESCE(SUM(total - refunded_total), 0) FROM sales_v2 WHERE status <> 'voided' AND ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3) AS sales,
        (SELECT COUNT(*)::int FROM sales_v2 WHERE status <> 'voided' AND ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3) AS receipts,
        (SELECT json_object_agg(method, a) FROM (SELECT method, SUM(amount) AS a FROM payments WHERE ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3 GROUP BY 1) x) AS by_method,
        (SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'debt'), 0) FROM payments WHERE ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3) AS debt_paid,
        (SELECT json_object_agg(kind, a) FROM (SELECT kind, SUM(amount) AS a FROM expenses WHERE deleted_at IS NULL AND ($1::int IS NULL OR location_id = $1) AND timestamp >= $2 AND timestamp < $3 GROUP BY 1) y) AS out_by_kind`, L),
  ]);
  const n = (x) => Number(x || 0);
  const soldBy = new Map(sold.rows.map((x) => [x.product_id, x]));
  const blank = () => ({ qty: 0, value: 0, cost: 0 });
  const KEYS = ['opening', 'received', 'fromBranches', 'sold', 'boss', 'toBranches', 'damaged', 'adjust', 'closing'];
  const lines = new Map(REPORT_LINES.map((l) => [l, { line: l, ...Object.fromEntries(KEYS.map((k) => [k, blank()])), sales: { qty: 0, money: 0, cost: 0, list: 0 } }]));
  for (const p of prods.rows) {
    const L2 = lines.get(reportLine(p));
    const price = n(p.retail_price); const cost = n(p.cost_price);
    const add = (k, q) => { if (!q) return; L2[k].qty += q; L2[k].value += q * price; L2[k].cost += q * cost; };
    add('opening', p.opening); add('closing', p.closing);
    for (const [reason, q] of Object.entries(p.by_reason || {})) {
      const bkt = BUCKET[reason] || 'adjust';
      // out-going buckets are shown as positive numbers
      add(bkt, ['sold', 'boss', 'toBranches', 'damaged'].includes(bkt) ? -q : q);
    }
    const sl = soldBy.get(p.id);
    if (sl) { L2.sales.qty += sl.qty; L2.sales.money += n(sl.money); L2.sales.cost += n(sl.cost); L2.sales.list += sl.qty * price; }
  }
  const out = [...lines.values()].map((l) => {
    const r2 = { line: l.line };
    for (const k of [...KEYS, 'sales']) {
      r2[k] = k === 'sales' ? { qty: l.sales.qty, money: money(l.sales.money), list: money(l.sales.list), ...(seeCost ? { cost: money(l.sales.cost) } : {}) }
        : { qty: l[k].qty, value: money(l[k].value), ...(seeCost ? { cost: money(l[k].cost) } : {}) };
    }
    return r2;
  });
  const sum = (k, f = 'value') => money(out.reduce((a, l) => a + (l[k][f] || 0), 0));
  const tot = {};
  for (const k of [...KEYS]) tot[k] = { qty: out.reduce((a, l) => a + l[k].qty, 0), value: sum(k), ...(seeCost ? { cost: sum(k, 'cost') } : {}) };
  tot.sales = { qty: out.reduce((a, l) => a + l.sales.qty, 0), money: sum('sales', 'money'), ...(seeCost ? { cost: sum('sales', 'cost') } : {}) };
  const a = acc.rows[0];
  const owedStart = money(a.owed_start); const owedEnd = money(a.owed_end); const sales = money(a.sales);
  const due = owedStart + sales;
  const pay = a.by_method || {}; const outK = a.out_by_kind || {};
  return {
    lines: out, totals: tot,
    // sold at the owner's price vs what customers actually paid
    markup: money(tot.sales.money - out.reduce((x, l) => x + l.sales.list, 0)),
    ...(seeCost ? { grossProfit: money(tot.sales.money - tot.sales.cost) } : {}),
    accounts: { owedStart, sales, receipts: a.receipts, owedEnd, collected: money(due - owedEnd), collectionRate: due > 0 ? Math.round(((due - owedEnd) / due) * 1000) / 10 : 100,
      debtPaid: money(a.debt_paid), received: money(Object.values(pay).reduce((x, v) => x + n(v), 0)),
      byMethod: { cash: money(pay.cash), transfer: money(pay.transfer), pos: money(pay.pos), other: money(pay.other) } },
    disbursement: { paidToBoss: money(outK.remittance), bossRequests: money(outK.boss), expenses: money(outK.expense) },
  };
}

// GET /reports/stock-summary?from&to (ISO; to is exclusive)  — managers and owner
r.get('/reports/stock-summary', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const from = new Date(req.query.from); const to = new Date(req.query.to);
  if (isNaN(from) || isNaN(to) || to <= from) throw bad('Choose a period');
  const branch = loc ? (await pool.query('SELECT name FROM locations WHERE id = $1', [loc])).rows[0] : null;
  const data = await stockSummary({ loc, from, to, seeCost: req.user.role === 'owner' || atLeast(req, 'manager') });
  return { branch: branch ? branch.name : 'All branches', from: from.toISOString(), to: to.toISOString(), generatedAt: new Date().toISOString(), ...data };
}));

module.exports = r;
module.exports.PAID_F = PAID_F;
module.exports.summary = summary;
module.exports.reportLine = reportLine;
module.exports.stockSummary = stockSummary;
