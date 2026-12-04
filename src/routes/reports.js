// Reports: dashboard, sales & profit, best/worst sellers, staff, debtors, stock value
const express = require('express');
const { pool, wrap, requireRole, atLeast, branchOf, money } = require('../lib');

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
  const out = {
    from, to,
    totals: {
      salesCount: totals.sales_count, gross: money(totals.gross), discounts: money(totals.discounts),
      netSales: money(totals.net_sales), refunds: money(totals.refunds),
      averageSale: totals.sales_count ? money(Number(totals.net_sales) / totals.sales_count) : 0,
      creditGiven: money(totals.still_owed_from_period),
      voids: voids.n, voidedValue: money(voids.total),
      ...(showMoney ? {
        cost, grossProfit, marginPct: Number(totals.net_sales) ? Math.round((grossProfit / Number(totals.net_sales)) * 1000) / 10 : 0,
        expenses: money(expenses), netProfit: money(grossProfit - expenses),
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
r.get('/reports/markup', requireRole('manager'), wrap(async (req) => {
  const { from, to } = range(req);
  const loc = req.user.role === 'owner' ? (Number(req.query.locationId) || null) : req.user.locationId;
  const P = [from, to, loc];
  const base = `FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
     WHERE s.status = 'completed' AND sl.list_price IS NOT NULL AND s.timestamp >= $1 AND s.timestamp < $2
       AND ($3::int IS NULL OR s.location_id = $3)`;
  const m = `((sl.line_total / NULLIF(sl.qty,0)) - sl.list_price) * (sl.qty - sl.returned_qty)`;
  const w = `CASE WHEN sl.wholesale_price > 0 THEN ((sl.line_total / NULLIF(sl.qty,0)) - sl.wholesale_price) * (sl.qty - sl.returned_qty) ELSE 0 END`;
  const cols = `COALESCE(SUM(GREATEST(${m},0)),0) AS markup_up, COALESCE(SUM(LEAST(${m},0)),0) AS markup_down,
                COALESCE(SUM(${m}),0) AS markup_net, COALESCE(SUM(${w}),0) AS over_wholesale,
                COUNT(*) FILTER (WHERE ${m} > 0)::int AS lines_above, COUNT(*) FILTER (WHERE ${m} < 0)::int AS lines_below,
                COALESCE(SUM(sl.qty - sl.returned_qty),0)::int AS qty, COALESCE(SUM(sl.line_total),0) AS revenue`;
  const totals = (await pool.query(`SELECT ${cols} ${base}`, P)).rows[0];
  const salesCfg = (await pool.query("SELECT value FROM settings WHERE key = 'sales'")).rows[0]?.value || {};
  const share = Number(salesCfg.markupStaffSharePct || 0);
  const staff = (await pool.query(
    `SELECT u.id, u.name, ${cols} ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id JOIN users u ON u.id = s.user_id')}
     GROUP BY u.id ORDER BY markup_net DESC`, P
  )).rows.map((x) => ({ ...x, staff_share: money(Math.max(Number(x.markup_up), 0) * share / 100) }));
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
            ROUND(sl.line_total / NULLIF(sl.qty,0), 2) AS sold_at, ${m} AS markup
     ${base.replace('JOIN sales_v2 s ON s.id = sl.sale_id', 'JOIN sales_v2 s ON s.id = sl.sale_id LEFT JOIN users u ON u.id = s.user_id')} AND ${m} < 0
     ORDER BY ${m} LIMIT 50`, P
  )).rows;
  return { from, to, staffSharePct: share, totals: { ...totals, staff_share_total: money(Number(totals.markup_up) * share / 100) }, staff, products, branches, byDay, belowOwnerPrice: below };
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

// Who owes, and how old the debt is
r.get('/reports/debtors', wrap(async (req) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.phone, c.business_name, c.balance, c.credit_limit,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp > now() - interval '30 days'),0) AS d0_30,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '30 days' AND s.timestamp > now() - interval '60 days'),0) AS d31_60,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '60 days' AND s.timestamp > now() - interval '90 days'),0) AS d61_90,
       COALESCE(SUM(s.balance_due) FILTER (WHERE s.timestamp <= now() - interval '90 days'),0) AS d90_plus,
       MIN(s.timestamp) FILTER (WHERE s.balance_due > 0) AS oldest_unpaid,
       (SELECT MAX(timestamp) FROM payments p WHERE p.customer_id = c.id AND p.kind = 'debt') AS last_payment
     FROM customers c LEFT JOIN sales_v2 s ON s.customer_id = c.id AND s.status = 'completed' AND s.balance_due > 0
     WHERE c.deleted_at IS NULL AND c.balance > 0 GROUP BY c.id ORDER BY c.balance DESC`
  );
  const total = rows.reduce((a, x) => a + Number(x.balance), 0);
  const aging = ['d0_30', 'd31_60', 'd61_90', 'd90_plus'].map((k) => ({ bucket: k, total: money(rows.reduce((a, x) => a + Number(x[k]), 0)) }));
  return { debtors: rows, total: money(total), aging };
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
  return { branches: rows.map((x) => (showCost ? x : { ...x, cost_value: undefined })) };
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

module.exports = r;
module.exports.summary = summary;
