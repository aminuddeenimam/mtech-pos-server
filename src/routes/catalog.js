// Products, stock levels, stock adjustments, bulk import, suppliers
const express = require('express');
const { pool, tx, wrap, bad, notFound, requireRole, atLeast, branchOf, money, int, audit, moveStock } = require('../lib');

const r = express.Router();

const PRODUCT_FIELDS = {
  name: 'name', sku: 'sku', barcode: 'barcode', category: 'category', brand: 'brand',
  compatibility: 'compatibility', unit: 'unit', costPrice: 'cost_price', retailPrice: 'retail_price',
  wholesalePrice: 'wholesale_price', wholesaleMinQty: 'wholesale_min_qty', trackStock: 'track_stock',
  supplierId: 'supplier_id', imageUrl: 'image_url', notes: 'notes', active: 'active',
};

function hideCost(req, p) {
  if (atLeast(req, 'manager')) return p;
  const { cost_price, ...rest } = p; // eslint-disable-line no-unused-vars
  if (req.user.role === 'viewer') { delete rest.wholesale_price; delete rest.wholesale_min_qty; delete rest.supplier_id; }
  return rest;
}

// Find a row id from either its server id or the app's offline client id
async function resolveId(db, table, id, clientId) {
  if (id) return Number(id);
  if (!clientId) return null;
  const { rows } = await db.query(`SELECT id FROM ${table} WHERE client_id = $1`, [clientId]);
  return rows[0] ? rows[0].id : null;
}

// ---------- Products ----------
r.get('/products', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT p.*, COALESCE(s.qty, 0) AS qty, COALESCE(s.reorder_point, 3) AS reorder_point,
            COALESCE(s.reorder_qty, 0) AS reorder_qty, COALESCE(s.shelf, '') AS shelf,
            (SELECT json_object_agg(st.location_id, st.qty) FROM stock st WHERE st.product_id = p.id) AS stock_by_branch
     FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.location_id = $1
     WHERE p.deleted_at IS NULL ORDER BY p.name`,
    [loc]
  );
  return { products: rows.map((p) => hideCost(req, p)) };
}));

r.get('/products/lookup', wrap(async (req) => {
  const code = String(req.query.code || '').trim();
  if (!code) throw bad('code is required');
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT p.*, COALESCE(s.qty,0) AS qty FROM products p LEFT JOIN stock s ON s.product_id = p.id AND s.location_id = $2
     WHERE p.deleted_at IS NULL AND (p.barcode = $1 OR p.sku = $1) LIMIT 1`, [code, loc]
  );
  if (!rows[0]) throw notFound('No product with that barcode');
  return { product: hideCost(req, rows[0]) };
}));

async function saveProduct(db, req, body, existingId = null) {
  const cols = [];
  const vals = [];
  for (const [k, col] of Object.entries(PRODUCT_FIELDS)) {
    if (body[k] === undefined) continue;
    let v = body[k];
    if (['cost_price', 'retail_price', 'wholesale_price'].includes(col)) v = money(v);
    if (col === 'wholesale_min_qty') v = int(v);
    if (col === 'barcode') v = v ? String(v).trim() : null;
    if (col === 'category') v = (v && String(v).trim()) || 'Uncategorized';
    if (col === 'cost_price' && !atLeast(req, 'manager') && existingId) continue; // cashiers can't change cost
    cols.push(col); vals.push(v);
  }
  if (existingId) {
    if (!cols.length) throw bad('Nothing to change');
    const sets = cols.map((c, i) => `${c} = $${i + 1}`).join(', ');
    const { rows } = await db.query(`UPDATE products SET ${sets}, updated_at = now() WHERE id = $${cols.length + 1} AND deleted_at IS NULL RETURNING *`, [...vals, existingId]);
    if (!rows[0]) throw notFound('Product not found');
    return rows[0];
  }
  if (!body.name || !String(body.name).trim()) throw bad('Product name is required');
  cols.push('client_id'); vals.push(body.clientId || null);
  const ph = cols.map((_, i) => `$${i + 1}`).join(', ');
  const { rows } = await db.query(
    `INSERT INTO products (${cols.join(', ')}) VALUES (${ph})
     ON CONFLICT (client_id) DO UPDATE SET updated_at = products.updated_at RETURNING *, (xmax = 0) AS inserted`, vals
  );
  return rows[0];
}

async function setBranchStockSettings(db, productId, locationId, body) {
  if (body.reorderPoint === undefined && body.reorderQty === undefined && body.shelf === undefined) return;
  await db.query(
    `INSERT INTO stock (product_id, location_id, qty, reorder_point, reorder_qty, shelf)
     VALUES ($1, $2, 0, COALESCE($3, 3), COALESCE($4, 0), COALESCE($5, ''))
     ON CONFLICT (product_id, location_id) DO UPDATE SET
       reorder_point = COALESCE($3, stock.reorder_point), reorder_qty = COALESCE($4, stock.reorder_qty),
       shelf = COALESCE($5, stock.shelf), updated_at = now()`,
    [productId, locationId, body.reorderPoint != null ? int(body.reorderPoint) : null, body.reorderQty != null ? int(body.reorderQty) : null, body.shelf != null ? body.shelf : null]
  );
}

r.post('/products', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const body = req.body || {};
  return tx(async (db) => {
    const p = await saveProduct(db, req, body);
    if (p.inserted !== false && loc) {
      await setBranchStockSettings(db, p.id, loc, body);
      if (int(body.qty) !== 0) {
        await moveStock(db, { productId: p.id, locationId: loc, change: int(body.qty), reason: 'opening', unitCost: p.cost_price, userId: req.user.userId });
      }
    }
    await audit(db, req, 'create', 'product', p.id, { name: p.name });
    return { product: hideCost(req, p) };
  });
}));

r.put('/products/:id', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  return tx(async (db) => {
    const p = await saveProduct(db, req, req.body || {}, Number(req.params.id)).catch((e) => {
      if (e.message === 'Nothing to change') return null; throw e;
    });
    if (loc) await setBranchStockSettings(db, Number(req.params.id), loc, req.body || {});
    await audit(db, req, 'update', 'product', Number(req.params.id), req.body);
    const { rows } = await db.query('SELECT * FROM products WHERE id = $1', [req.params.id]);
    return { product: hideCost(req, p || rows[0]) };
  });
}));

r.delete('/products/:id', requireRole('manager'), wrap(async (req) => {
  const { rows } = await pool.query('UPDATE products SET deleted_at = now(), updated_at = now() WHERE id = $1 RETURNING id, name', [req.params.id]);
  if (!rows[0]) throw notFound('Product not found');
  await audit(pool, req, 'delete', 'product', rows[0].id, { name: rows[0].name });
  return { ok: true };
}));

// Stock history for one product at one branch
r.get('/products/:id/history', wrap(async (req) => {
  const loc = branchOf(req, { required: false });
  const { rows } = await pool.query(
    `SELECT m.*, u.name AS user_name, l.name AS location_name FROM stock_movements m
     LEFT JOIN users u ON u.id = m.user_id LEFT JOIN locations l ON l.id = m.location_id
     WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2)
     ORDER BY m.timestamp DESC, m.id DESC LIMIT 500`, [req.params.id, loc]
  );
  const sales = await pool.query(
    `SELECT COALESCE(SUM(sl.qty - sl.returned_qty),0)::int AS sold_qty, COALESCE(SUM(sl.line_total),0) AS revenue
     FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id
     WHERE sl.product_id = $1 AND s.status <> 'voided' AND ($2::int IS NULL OR s.location_id = $2)`, [req.params.id, loc]
  );
  return { movements: rows, totals: sales.rows[0] };
}));

// Item history: purchases, transfers and sales of one item (one branch, or all branches for the owner)
// query: from, to (ISO dates, optional), locationId (owner only; none = all branches)
r.get('/products/:id/activity', wrap(async (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) throw bad('Unknown item');
  const loc = branchOf(req, { required: false });
  const seeCost = atLeast(req, 'manager');
  const from = req.query.from ? new Date(req.query.from) : null;
  const to = req.query.to ? new Date(req.query.to) : null;
  if ((from && isNaN(from)) || (to && isNaN(to))) throw bad('Wrong date');
  const prod = (await pool.query('SELECT id, name, brand, category, retail_price, cost_price, track_stock FROM products WHERE id = $1', [id])).rows[0];
  if (!prod) throw notFound('Item not found');
  const A = [id, loc, from, to];
  const span = (col) => `($3::timestamptz IS NULL OR ${col} >= $3) AND ($4::timestamptz IS NULL OR ${col} < $4)`;

  const [purchases, transfers, sales, stock] = await Promise.all([
    // received on a purchase order, or restocked by hand
    pool.query(`SELECT m.id, m.timestamp, m.reason, m.qty_change AS qty, m.unit_cost, m.note, l.name AS branch, u.name AS by_name,
        po.id AS po_id, po.po_no, sp.name AS supplier
      FROM stock_movements m JOIN locations l ON l.id = m.location_id LEFT JOIN users u ON u.id = m.user_id
      LEFT JOIN purchase_orders po ON m.ref_type = 'po' AND po.id = m.ref_id LEFT JOIN suppliers sp ON sp.id = po.supplier_id
      WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND m.reason IN ('receive','restock') AND m.qty_change > 0 AND ${span('m.timestamp')}
      ORDER BY m.timestamp DESC, m.id DESC LIMIT 300`, A),
    // sent or received between branches
    pool.query(`SELECT t.id, t.transfer_no, t.status, t.created_at, t.received_at, tl.qty, fl.name AS from_branch, tl2.name AS to_branch,
        t.from_location_id, t.to_location_id, su.name AS sent_by, ru.name AS received_by
      FROM transfer_lines tl JOIN transfers t ON t.id = tl.transfer_id
      JOIN locations fl ON fl.id = t.from_location_id JOIN locations tl2 ON tl2.id = t.to_location_id
      LEFT JOIN users su ON su.id = t.user_id LEFT JOIN users ru ON ru.id = t.received_by
      WHERE tl.product_id = $1 AND ($2::int IS NULL OR t.from_location_id = $2 OR t.to_location_id = $2) AND ${span('t.created_at')}
      ORDER BY t.created_at DESC, t.id DESC LIMIT 300`, A),
    // every receipt this item was on
    pool.query(`SELECT s.id AS sale_id, s.receipt_no, s.timestamp, s.status, s.balance_due, s.total, l.name AS branch, u.name AS cashier,
        COALESCE(NULLIF(s.customer_name, ''), c.name, '') AS customer, sl.qty, sl.returned_qty, sl.unit_price, sl.discount, sl.line_total${seeCost ? ', sl.cost_price' : ''}
      FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id JOIN locations l ON l.id = s.location_id
      LEFT JOIN users u ON u.id = s.user_id LEFT JOIN customers c ON c.id = s.customer_id
      WHERE sl.product_id = $1 AND ($2::int IS NULL OR s.location_id = $2) AND ${span('s.timestamp')}
      ORDER BY s.timestamp DESC, s.id DESC LIMIT 300`, A),
    pool.query(`SELECT l.id, l.name, COALESCE(st.qty, 0)::int AS qty FROM locations l LEFT JOIN stock st ON st.location_id = l.id AND st.product_id = $1
      WHERE ($2::int IS NULL OR l.id = $2) ORDER BY l.id`, [id, loc]),
  ]);

  // totals over the whole period (not only the rows shown)
  const tot = (await pool.query(`SELECT
      COALESCE((SELECT SUM(qty_change) FROM stock_movements m WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND reason IN ('receive','restock') AND qty_change > 0 AND ${span('m.timestamp')}), 0)::int AS bought,
      COALESCE((SELECT SUM(qty_change * COALESCE(unit_cost, 0)) FROM stock_movements m WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND reason IN ('receive','restock') AND qty_change > 0 AND ${span('m.timestamp')}), 0) AS bought_cost,
      COALESCE((SELECT SUM(sl.qty) FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id WHERE sl.product_id = $1 AND ($2::int IS NULL OR s.location_id = $2) AND s.status <> 'voided' AND ${span('s.timestamp')}), 0)::int AS sold,
      COALESCE((SELECT SUM(sl.returned_qty) FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id WHERE sl.product_id = $1 AND ($2::int IS NULL OR s.location_id = $2) AND s.status <> 'voided' AND ${span('s.timestamp')}), 0)::int AS returned,
      COALESCE((SELECT SUM(sl.line_total * (sl.qty - sl.returned_qty) / NULLIF(sl.qty, 0)) FROM sale_lines_v2 sl JOIN sales_v2 s ON s.id = sl.sale_id WHERE sl.product_id = $1 AND ($2::int IS NULL OR s.location_id = $2) AND s.status <> 'voided' AND ${span('s.timestamp')}), 0) AS revenue,
      COALESCE((SELECT SUM(-qty_change) FROM stock_movements m WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND reason = 'transfer_out' AND ${span('m.timestamp')}), 0)::int AS sent,
      COALESCE((SELECT SUM(qty_change) FROM stock_movements m WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND reason = 'transfer_in' AND ${span('m.timestamp')}), 0)::int AS received,
      COALESCE((SELECT SUM(-qty_change) FROM stock_movements m WHERE m.product_id = $1 AND ($2::int IS NULL OR m.location_id = $2) AND reason = 'damage' AND ${span('m.timestamp')}), 0)::int AS damaged`, A)).rows[0];

  const n = (x) => Number(x || 0);
  return {
    product: { id: prod.id, name: prod.name, brand: prod.brand, category: prod.category, retail_price: n(prod.retail_price), ...(seeCost ? { cost_price: n(prod.cost_price) } : {}) },
    scope: loc ? 'branch' : 'all',
    stock: stock.rows,
    totals: { bought: tot.bought, sold: tot.sold - tot.returned, returned: tot.returned, revenue: Math.round(n(tot.revenue)), sent: tot.sent, received: tot.received, damaged: tot.damaged,
      ...(seeCost ? { bought_cost: Math.round(n(tot.bought_cost)) } : {}) },
    purchases: purchases.rows.map((x) => ({ ...x, unit_cost: seeCost ? n(x.unit_cost) : undefined })),
    // from this branch's point of view: out = sent away, in = arrived
    transfers: transfers.rows.map((x) => ({ ...x, direction: !loc ? 'between' : x.from_location_id === loc ? 'out' : 'in' })),
    sales: sales.rows.map((x) => ({ ...x, unit_price: n(x.unit_price), line_total: n(x.line_total), discount: n(x.discount), balance_due: n(x.balance_due), total: n(x.total),
      ...(seeCost ? { cost_price: n(x.cost_price) } : {}) })),
  };
}));

// ---------- Stock adjustments: restock, damage, correction, count ----------
// body: { productId | productClientId, mode: 'add' | 'set', qty, reason, unitCost, note, clientId }
r.post('/stock/adjust', wrap(async (req) => {
  const loc = branchOf(req);
  const b = req.body || {};
  const reason = b.reason || 'correction';
  if (!['restock', 'damage', 'correction', 'count'].includes(reason)) throw bad('Unknown reason');
  if (reason !== 'restock' && !atLeast(req, 'manager')) throw bad('Only a manager can correct or write off stock');
  return tx(async (db) => {
    if (b.clientId) {
      const dup = await db.query('SELECT qty_after FROM stock_movements WHERE client_id = $1', [b.clientId]);
      if (dup.rows[0]) return { qty: dup.rows[0].qty_after, duplicate: true };
    }
    const productId = await resolveId(db, 'products', b.productId, b.productClientId);
    if (!productId) throw bad('Product not found');
    const cur = await db.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = $2 FOR UPDATE', [productId, loc]);
    const current = cur.rows[0] ? cur.rows[0].qty : 0;
    let change = b.mode === 'set' ? int(b.qty) - current : int(b.qty);
    if (reason === 'damage') change = -Math.abs(change);
    if (change === 0) return { qty: current };
    if (reason === 'restock' && b.unitCost != null && change > 0) await updateAverageCost(db, productId, change, money(b.unitCost));
    const qty = await moveStock(db, { productId, locationId: loc, change, reason, unitCost: b.unitCost != null ? money(b.unitCost) : null, note: b.note || '', userId: req.user.userId, clientId: b.clientId || null });
    await audit(db, req, 'stock_' + reason, 'product', productId, { change, note: b.note });
    return { qty };
  });
}));

// ---- Branch selling prices (each branch's own price incl. its mark-up) ----
// Set by the branch manager for their own branch only. The owner does not see or set them.
function sellPriceBranch(req) {
  if (req.user.role !== 'manager') throw bad('Selling prices are set by the branch manager');
  return req.user.locationId;
}
r.put('/stock/sell-price', wrap(async (req) => {
  const loc = sellPriceBranch(req);
  const b = req.body || {};
  const productId = Number(b.productId);
  const price = b.price === null || b.price === '' || b.price === undefined ? null : money(b.price);
  if (price !== null && !(price > 0)) throw bad('Enter a selling price above ₦0, or leave it empty to use the owner\'s price');
  return tx(async (db) => {
    const p = (await db.query('SELECT id FROM products WHERE id = $1 AND deleted_at IS NULL', [productId])).rows[0];
    if (!p) throw bad('Product not found');
    await db.query(`INSERT INTO stock (product_id, location_id, qty, sell_price) VALUES ($1, $2, 0, $3)
      ON CONFLICT (product_id, location_id) DO UPDATE SET sell_price = EXCLUDED.sell_price, updated_at = now()`, [productId, loc, price]);
    await audit(db, req, 'sell_price', 'product', productId, { locationId: loc, price });
    return { ok: true, productId, sellPrice: price };
  });
}));
// Fill many at once: owner's price + X% or + ₦X, rounded; only empty ones or all. Or clear them all.
r.post('/stock/sell-prices/fill', wrap(async (req) => {
  const loc = sellPriceBranch(req);
  const b = req.body || {};
  const mode = b.mode;
  if (!['percent', 'amount', 'clear'].includes(mode)) throw bad('Choose percent, amount or clear');
  const value = Number(b.value) || 0;
  if (mode !== 'clear' && value < 0) throw bad('The mark-up cannot be negative');
  const round = [0, 10, 50, 100, 500].includes(Number(b.roundTo)) ? Number(b.roundTo) : 50;
  const onlyEmpty = b.onlyEmpty !== false;
  return tx(async (db) => {
    let n;
    if (mode === 'clear') {
      n = (await db.query('UPDATE stock SET sell_price = NULL, updated_at = now() WHERE location_id = $1 AND sell_price IS NOT NULL', [loc])).rowCount;
    } else {
      const raw = mode === 'percent' ? 'p.retail_price * (1 + $2::numeric / 100)' : 'p.retail_price + $2::numeric';
      const priced = round ? `CEIL((${raw}) / ${round}) * ${round}` : `ROUND(${raw})`;
      n = (await db.query(
        `INSERT INTO stock (product_id, location_id, qty, sell_price)
         SELECT p.id, $1, 0, ${priced} FROM products p
         WHERE p.deleted_at IS NULL AND p.active AND p.retail_price > 0
         ON CONFLICT (product_id, location_id) DO UPDATE SET sell_price = EXCLUDED.sell_price, updated_at = now()
         WHERE ($3::boolean = false OR stock.sell_price IS NULL)`, [loc, value, onlyEmpty])).rowCount;
    }
    await audit(db, req, 'sell_price_fill', null, null, { locationId: loc, mode, value, round, onlyEmpty, count: n });
    return { ok: true, count: n };
  });
}));

// Weighted average cost across all branches (like QuickBooks' average cost)
async function updateAverageCost(db, productId, addQty, unitCost) {
  const { rows } = await db.query(
    `SELECT p.cost_price, COALESCE((SELECT SUM(GREATEST(qty,0)) FROM stock WHERE product_id = p.id),0)::int AS on_hand
     FROM products p WHERE p.id = $1 FOR UPDATE`, [productId]
  );
  if (!rows[0]) return;
  const oldCost = Number(rows[0].cost_price); const onHand = rows[0].on_hand;
  const newCost = onHand > 0 && oldCost > 0 ? (onHand * oldCost + addQty * unitCost) / (onHand + addQty) : unitCost;
  await db.query('UPDATE products SET cost_price = $1, updated_at = now() WHERE id = $2', [money(newCost), productId]);
}

// ---------- Bulk import (Excel/CSV rows already parsed by the app) ----------
// Matches existing products by barcode, then SKU, then exact name. Sets this branch's qty if given.
r.post('/products/import', requireRole('manager'), wrap(async (req) => {
  const loc = branchOf(req);
  const rows = (req.body && req.body.rows) || [];
  if (!Array.isArray(rows) || !rows.length) throw bad('No rows to import');
  if (rows.length > 5000) throw bad('Import at most 5,000 rows at a time');
  let created = 0, updated = 0; const errors = [];
  await tx(async (db) => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const name = String(row.name || '').trim();
      if (!name) { errors.push({ row: i + 1, error: 'Missing name' }); continue; }
      const barcode = row.barcode ? String(row.barcode).trim() : '';
      const sku = row.sku ? String(row.sku).trim() : '';
      const { rows: found } = await db.query(
        `SELECT id FROM products WHERE deleted_at IS NULL AND (
           ($1 <> '' AND barcode = $1) OR ($2 <> '' AND sku = $2) OR lower(name) = lower($3)) ORDER BY (barcode = $1) DESC LIMIT 1`,
        [barcode, sku, name]
      );
      const body = {
        name, sku, barcode: barcode || null, category: row.category, brand: row.brand, compatibility: row.compatibility,
        unit: row.unit, costPrice: row.costPrice, retailPrice: row.retailPrice ?? row.sellPrice,
        wholesalePrice: row.wholesalePrice, reorderPoint: row.reorderPoint ?? row.lowStockThreshold,
      };
      Object.keys(body).forEach((k) => (body[k] === undefined || body[k] === '') && delete body[k]);
      let id;
      if (found[0]) { id = found[0].id; await saveProduct(db, req, body, id).catch(() => {}); updated++; }
      else { id = (await saveProduct(db, req, body)).id; created++; }
      await setBranchStockSettings(db, id, loc, body);
      if (row.qty !== undefined && row.qty !== '' && row.qty !== null) {
        const cur = await db.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = $2', [id, loc]);
        const change = int(row.qty) - (cur.rows[0] ? cur.rows[0].qty : 0);
        if (change) await moveStock(db, { productId: id, locationId: loc, change, reason: 'opening', userId: req.user.userId, note: 'Import' });
      }
    }
    await audit(db, req, 'import', 'product', null, { created, updated, errors: errors.length });
  });
  return { created, updated, errors };
}));

// ---------- Suppliers ----------
r.get('/suppliers', wrap(async () => {
  const { rows } = await pool.query(
    `SELECT s.*, (SELECT COUNT(*)::int FROM products p WHERE p.supplier_id = s.id AND p.deleted_at IS NULL) AS product_count
     FROM suppliers s WHERE s.deleted_at IS NULL ORDER BY s.name`
  );
  return { suppliers: rows };
}));

r.post('/suppliers', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  if (!b.name || !b.name.trim()) throw bad('Supplier name is required');
  const { rows } = await pool.query(
    `INSERT INTO suppliers (client_id, name, contact_person, phone, email, address, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (client_id) DO UPDATE SET updated_at = suppliers.updated_at RETURNING *`,
    [b.clientId || null, b.name.trim(), b.contactPerson || '', b.phone || '', b.email || '', b.address || '', b.notes || '']
  );
  await audit(pool, req, 'create', 'supplier', rows[0].id, { name: b.name });
  return { supplier: rows[0] };
}));

r.put('/suppliers/:id', requireRole('manager'), wrap(async (req) => {
  const b = req.body || {};
  const { rows } = await pool.query(
    `UPDATE suppliers SET name = COALESCE($1,name), contact_person = COALESCE($2,contact_person), phone = COALESCE($3,phone),
      email = COALESCE($4,email), address = COALESCE($5,address), notes = COALESCE($6,notes), updated_at = now()
     WHERE id = $7 AND deleted_at IS NULL RETURNING *`,
    [b.name, b.contactPerson, b.phone, b.email, b.address, b.notes, req.params.id]
  );
  if (!rows[0]) throw notFound('Supplier not found');
  return { supplier: rows[0] };
}));

r.delete('/suppliers/:id', requireRole('manager'), wrap(async (req) => {
  await pool.query('UPDATE suppliers SET deleted_at = now(), updated_at = now() WHERE id = $1', [req.params.id]);
  return { ok: true };
}));

module.exports = r;
module.exports.resolveId = resolveId;
module.exports.updateAverageCost = updateAverageCost;
module.exports.hideCost = hideCost;
