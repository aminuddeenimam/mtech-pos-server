// End-to-end tests against a real Postgres. Run: DATABASE_URL=... JWT_SECRET=x node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
const pool = require('../src/db');
const app = require('../src/app');
const { initDatabase } = require('../src/init');

let base, server;
const tokens = {};
const ids = {};

async function call(who, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(tokens[who] ? { authorization: 'Bearer ' + tokens[who] } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  return { status: res.status, ...data };
}
const ok = async (...a) => { const r = await call(...a); assert.ok(r.status < 300, `${a[1]} ${a[2]} -> ${r.status} ${r.error || ''}`); return r; };
const money2 = (x) => Math.round(x * 100) / 100;
const n = Number;

test.before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  // simulate the v1 database that exists on Neon today
  await pool.query(`
    CREATE TABLE locations (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE users (id SERIAL PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('owner','staff')), location_id INTEGER REFERENCES locations(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    CREATE TABLE items (id SERIAL PRIMARY KEY, name TEXT);
    CREATE TABLE sales (id SERIAL PRIMARY KEY);
    INSERT INTO locations (name) VALUES ('M-Tech General Merchandise'), ('Mujahid Comms');
  `);
  await initDatabase();
  await initDatabase(); // must be safe to run twice
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.after(async () => { server.close(); await pool.end(); });

// Sign in like the app does: someone whose password was set by another person must choose their own first
const PW = {};
async function signIn(username, password) {
  const u = username.toLowerCase();
  const r = await call(null, 'POST', '/auth/login', { username, password: PW[u] || password });
  assert.equal(r.status, 200, `sign in ${username}: ${JSON.stringify(r)}`);
  if (r.mustChangePassword) {
    const blocked = await fetch(`${base}/products`, { headers: { authorization: `Bearer ${r.token}` } });
    assert.equal(blocked.status, 403, 'nothing else works until the password is changed');
    const np = `${password}x`;
    const c = await fetch(`${base}/auth/change-password`, { method: 'POST', headers: { authorization: `Bearer ${r.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ currentPassword: PW[u] || password, newPassword: np }) });
    assert.equal(c.status, 200, 'password changed');
    PW[u] = np;
  }
  return r.token;
}

test('migration: old tables gone, 5 branches, owner created', async () => {
  const t = await pool.query("SELECT to_regclass('items') AS i, to_regclass('sales') AS s");
  assert.equal(t.rows[0].i, null); assert.equal(t.rows[0].s, null);
  const l = await pool.query('SELECT name FROM locations ORDER BY id');
  assert.deepEqual(l.rows.map((x) => x.name), ['M-Tech Main Branch', 'Mujahid Comms', 'M-Tech Al-Madina Plaza', 'M-Tech Dansuleka', 'M-Tech Store']);
  // the starting password works only to choose a new one
  const r = await call(null, 'POST', '/auth/login', { username: 'muhammad', password: 'changeme123' });
  assert.equal(r.status, 200); assert.equal(r.mustChangePassword, true);
  tokens.owner = r.token;
  assert.equal((await call('owner', 'GET', '/settings')).status, 403, 'blocked until the password is changed');
  assert.equal((await call('owner', 'POST', '/auth/change-password', { currentPassword: 'changeme123', newPassword: '12345678' })).status, 400, 'common password refused');
  await ok('owner', 'POST', '/auth/change-password', { currentPassword: 'changeme123', newPassword: 'newpass99' });
  ids.main = 1; ids.mjc = 2; ids.amp = 3;
  const s = await ok('owner', 'GET', '/settings');
  assert.equal(s.settings.business.address, '');
});

test('staff: create manager and cashier; cashier is locked to own branch', async () => {
  await ok('owner', 'POST', '/users', { name: 'Aisha', username: 'aisha', password: 'Shop2pass9', role: 'manager', locationId: ids.main });
  const c = await ok('owner', 'POST', '/users', { name: 'Sani', username: 'sani', password: 'Shop2pass9', role: 'cashier', locationId: ids.main, commissionRate: 2 });
  ids.cashier = c.user.id;
  tokens.manager = await signIn('aisha', 'Shop2pass9');
  tokens.cashier = await signIn('SANI', 'Shop2pass9');
  assert.equal((await call('cashier', 'POST', '/users', { name: 'x', username: 'x', password: 'xxxxxx', role: 'owner' })).status, 403);
  assert.equal((await call('cashier', 'POST', '/products', { name: 'x' })).status, 403);
  assert.equal((await call('cashier', 'POST', '/stock-takes', {})).status, 403);
});

test('products: create with opening stock, barcode lookup, cashier cannot see cost', async () => {
  const a = await ok('manager', 'POST', '/products', { clientId: 'p-a', name: 'iPhone 11 Screen', category: 'Screens', brand: 'Apple', barcode: '111', costPrice: 10000, retailPrice: 15000, wholesalePrice: 13000, qty: 10, reorderPoint: 3 });
  const b = await ok('manager', 'POST', '/products', { clientId: 'p-b', name: 'Type-C Cable', category: 'Cables', costPrice: 500, retailPrice: 1000, qty: 50 });
  const svc = await ok('manager', 'POST', '/products', { name: 'Screen fixing labour', category: 'Services', retailPrice: 2000, trackStock: false });
  ids.a = a.product.id; ids.b = b.product.id; ids.svc = svc.product.id;
  // same clientId again = no duplicate
  const again = await ok('manager', 'POST', '/products', { clientId: 'p-a', name: 'iPhone 11 Screen', qty: 10 });
  assert.equal(again.product.id, ids.a);
  const list = await ok('cashier', 'GET', '/products');
  const pa = list.products.find((p) => p.id === ids.a);
  assert.equal(pa.qty, 10); assert.equal(pa.cost_price, undefined);
  const lk = await ok('cashier', 'GET', '/products/lookup?code=111');
  assert.equal(lk.product.id, ids.a);
});

test('sale: split cash + transfer with change, stock goes down', async () => {
  const r = await ok('cashier', 'POST', '/sales', {
    clientId: 's1', lines: [{ productId: ids.a, qty: 2, unitPrice: 15000 }, { productId: ids.svc, qty: 1, unitPrice: 2000 }],
    payments: [{ method: 'transfer', amount: 20000 }, { method: 'cash', amount: 15000 }],
  });
  assert.equal(n(r.sale.total), 32000);
  assert.equal(n(r.sale.change_given), 3000);
  assert.equal(n(r.sale.balance_due), 0);
  assert.equal(r.sale.payments.find((p) => p.method === 'cash').amount, '12000.00');
  const dup = await ok('cashier', 'POST', '/sales', { clientId: 's1', lines: [{ productId: ids.a, qty: 2, unitPrice: 15000 }] });
  assert.equal(dup.duplicate, true);
  const p = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a);
  assert.equal(p.qty, 8);
  ids.s1 = r.sale.id;
});

test('credit sale needs a customer; balances, invoices and outstanding view', async () => {
  const no = await call('cashier', 'POST', '/sales', { clientId: 's2x', lines: [{ productId: ids.b, qty: 1, unitPrice: 1000 }], payments: [] });
  assert.equal(no.status, 400);
  const c = await ok('cashier', 'POST', '/customers', { clientId: 'c1', name: 'Musa Phones', phone: '0803', type: 'wholesale' });
  ids.c1 = c.customer.id;
  // invoice 1: 3 screens wholesale, pays 9,000 now
  await ok('cashier', 'POST', '/sales', { clientId: 's2', customerClientId: 'c1', priceLevel: 'wholesale',
    lines: [{ productId: ids.a, qty: 3, unitPrice: 13000 }], payments: [{ method: 'cash', amount: 9000 }], timestamp: '2026-10-01T10:00:00Z' });
  // invoice 2: 10 cables, nothing paid
  await ok('cashier', 'POST', '/sales', { clientId: 's3', customerId: ids.c1, lines: [{ productId: ids.b, qty: 10, unitPrice: 1000 }], payments: [] });
  let cust = await ok('cashier', 'GET', `/customers/${ids.c1}`);
  assert.equal(n(cust.customer.balance), 30000 + 10000);
  const out = await ok('cashier', 'GET', `/customers/${ids.c1}/outstanding`);
  assert.equal(out.invoices.length, 2);
  assert.equal(out.totalOutstanding, 40000);
  assert.equal(out.invoices[0].lines[0].name, 'iPhone 11 Screen');
  assert.ok(out.invoices[0].age_days > 30);
  // pays 35,000: clears the old invoice (30k) first, 5k off the newer
  await ok('cashier', 'POST', `/customers/${ids.c1}/payments`, { clientId: 'pay1', amount: 35000, method: 'transfer' });
  await ok('cashier', 'POST', `/customers/${ids.c1}/payments`, { clientId: 'pay1', amount: 35000, method: 'transfer' }); // replay = no double
  const out2 = await ok('cashier', 'GET', `/customers/${ids.c1}/outstanding`);
  assert.equal(out2.invoices.length, 1);
  assert.equal(out2.totalOutstanding, 5000);
  cust = await ok('cashier', 'GET', `/customers/${ids.c1}`);
  assert.equal(n(cust.customer.balance), 5000);
  assert.deepEqual(cust.statement.map((e) => e.type), ['credit_sale', 'credit_sale', 'payment']);
  assert.equal(n(cust.statement.at(-1).balance_after), 5000);
  // pay a chosen invoice
  const inv = out2.invoices[0].id;
  await ok('cashier', 'POST', `/customers/${ids.c1}/payments`, { amount: 5000, method: 'cash', saleIds: [inv] });
  assert.equal((await ok('cashier', 'GET', `/customers/${ids.c1}/outstanding`)).invoices.length, 0);
});

test('returns: cashier blocked, manager refunds and restocks', async () => {
  const s = await ok('manager', 'GET', `/sales/${ids.s1}`);
  const line = s.sale.lines.find((l) => l.product_id === ids.a);
  assert.equal((await call('cashier', 'POST', `/sales/${ids.s1}/returns`, { lines: [{ saleLineId: line.id, qty: 1 }], refundMethod: 'cash' })).status, 403);
  const before = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a).qty;
  const r = await ok('manager', 'POST', `/sales/${ids.s1}/returns`, { clientId: 'ret1', lines: [{ saleLineId: line.id, qty: 1 }], refundMethod: 'cash', reason: 'faulty' });
  assert.equal(r.amount, 15000);
  const after = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a).qty;
  assert.equal(after, before + 1);
  assert.equal((await call('manager', 'POST', `/sales/${ids.s1}/returns`, { lines: [{ saleLineId: line.id, qty: 2 }], refundMethod: 'cash' })).status, 400);
});

test('void: manager cancels a sale, stock and money go back', async () => {
  const s = await ok('cashier', 'POST', '/sales', { clientId: 's4', lines: [{ productId: ids.b, qty: 5, unitPrice: 1000 }], payments: [{ method: 'pos', amount: 5000 }] });
  assert.equal((await call('cashier', 'POST', `/sales/${s.sale.id}/void`, { reason: 'x' })).status, 403);
  assert.equal((await call('manager', 'POST', `/sales/${s.sale.id}/void`, {})).status, 400);
  const v = await ok('manager', 'POST', `/sales/${s.sale.id}/void`, { reason: 'Wrong item rung' });
  assert.equal(v.sale.status, 'voided');
  assert.equal(v.sale.payments.find((p) => p.kind === 'refund').amount, '-5000.00');
  const qty = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.b).qty;
  assert.equal(qty, 50 - 10);
});

test('layaway: items held, deposits, completes when paid', async () => {
  const c = await ok('cashier', 'POST', '/customers', { name: 'Hauwa' });
  const s = await ok('cashier', 'POST', '/sales', { clientId: 'lay1', layaway: true, customerId: c.customer.id, lines: [{ productId: ids.a, qty: 1, unitPrice: 15000 }], payments: [{ method: 'cash', amount: 5000 }] });
  assert.equal(s.sale.status, 'layaway');
  assert.equal(n((await ok('cashier', 'GET', `/customers/${c.customer.id}`)).customer.balance), 0);
  const p = await ok('cashier', 'POST', `/sales/${s.sale.id}/pay`, { amount: 10000, method: 'transfer' });
  assert.equal(p.sale.status, 'completed');
});

test('till: open, sell, expense, close shows expected cash and difference', async () => {
  await ok('cashier', 'POST', '/till/open', { openingFloat: 10000 });
  await ok('cashier', 'POST', '/sales', { clientId: 't1', lines: [{ productId: ids.b, qty: 2, unitPrice: 1000 }], payments: [{ method: 'cash', amount: 5000 }] });
  await ok('cashier', 'POST', '/sales', { clientId: 't2', lines: [{ productId: ids.b, qty: 1, unitPrice: 1000 }], payments: [{ method: 'transfer', amount: 1000 }] });
  await ok('cashier', 'POST', '/expenses', { amount: 500, category: 'Transport', method: 'cash' });
  const cur = await ok('cashier', 'GET', '/till/current');
  assert.equal(cur.expectedCash, 10000 + 2000 - 500);
  const closed = await ok('cashier', 'POST', '/till/close', { countedCash: 11000 });
  assert.equal(n(closed.session.difference), -500);
  assert.equal(closed.moneyIn.transfer, 1000);
});

test('purchase order: partial then full receive, average cost updates', async () => {
  const sup = await ok('manager', 'POST', '/suppliers', { name: 'Lagos Parts Ltd', phone: '0809' });
  const po = await ok('manager', 'POST', '/purchase-orders', { supplierId: sup.supplier.id, lines: [{ productId: ids.a, qty: 10, unitCost: 12000 }] });
  const lineId = po.purchaseOrder.lines[0].id;
  const qtyBefore = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a).qty;
  let r = await ok('manager', 'POST', `/purchase-orders/${po.purchaseOrder.id}/receive`, { lines: [{ lineId, qty: 4 }] });
  assert.equal(r.purchaseOrder.status, 'partial');
  r = await ok('manager', 'POST', `/purchase-orders/${po.purchaseOrder.id}/receive`, { lines: [{ lineId, qty: 6 }] });
  assert.equal(r.purchaseOrder.status, 'received');
  const p = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a);
  assert.equal(p.qty, qtyBefore + 10);
  assert.ok(n(p.cost_price) > 10000 && n(p.cost_price) < 12000, 'average cost between old and new');
});

test('transfer: send to another branch, receive there', async () => {
  const t = await ok('manager', 'POST', '/transfers', { toLocationId: ids.mjc, lines: [{ productId: ids.b, qty: 7 }] });
  const mainQty = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.b).qty;
  assert.equal((await call('manager', 'POST', `/transfers/${t.transfer.id}/receive`)).status, 403); // manager is at the sending branch
  await ok('owner', 'POST', `/transfers/${t.transfer.id}/receive`);
  const mjc = (await ok('owner', 'GET', `/products?locationId=${ids.mjc}`)).products.find((x) => x.id === ids.b);
  assert.equal(mjc.qty, 7);
  assert.equal(mainQty, 40 - 3 - 7);
});

test('item history: purchases, transfers and sales of one item; costs only for managers', async () => {
  // screen A: bought on a PO (4 + 6 at 12,000), sold on s1 (2) and others
  const a = await ok('manager', 'GET', `/products/${ids.a}/activity`);
  assert.equal(a.scope, 'branch');
  assert.equal(a.product.name, 'iPhone 11 Screen');
  const po = a.purchases.filter((x) => x.po_no);
  assert.deepEqual(po.map((x) => x.qty).sort(), [4, 6]);
  assert.equal(po[0].supplier, 'Lagos Parts Ltd');
  assert.equal(po[0].unit_cost, 12000);
  assert.ok(a.totals.bought >= 10 && a.totals.bought_cost >= 120000);
  const s1 = a.sales.find((x) => x.qty === 2 && x.unit_price === 15000);
  assert.ok(s1 && s1.receipt_no && s1.cashier, 'sale shows receipt and cashier');
  assert.ok(a.totals.sold >= 2);
  // cable B: sent 7 to the other branch
  const b = await ok('manager', 'GET', `/products/${ids.b}/activity`);
  const t = b.transfers.find((x) => x.qty === 7);
  assert.equal(t.direction, 'out'); assert.equal(t.status, 'received');
  assert.equal(b.totals.sent, 7);
  // the other branch sees it as arriving
  const bm = await ok('owner', 'GET', `/products/${ids.b}/activity?locationId=${ids.mjc}`);
  assert.equal(bm.transfers.find((x) => x.qty === 7).direction, 'in');
  assert.equal(bm.totals.received, 7);
  // owner, all branches
  const all = await ok('owner', 'GET', `/products/${ids.b}/activity`);
  assert.equal(all.scope, 'all'); assert.ok(all.stock.length >= 2);
  // a cashier sees the history but no costs
  const c = await ok('cashier', 'GET', `/products/${ids.a}/activity`);
  assert.equal(c.totals.bought_cost, undefined); assert.equal(c.product.cost_price, undefined);
  assert.ok(c.purchases.every((x) => x.unit_cost === undefined));
  assert.ok(c.sales.every((x) => x.cost_price === undefined));
  // date filter: nothing in the future
  const fut = await ok('manager', 'GET', `/products/${ids.a}/activity?from=2099-01-01`);
  assert.equal(fut.sales.length + fut.purchases.length + fut.transfers.length, 0);
  assert.equal((await call('manager', 'GET', '/products/abc/activity')).status, 400);
  assert.equal((await call('manager', 'GET', '/products/999999/activity')).status, 404);
});

test('boss collections: recorded by staff, stock goes down, owner confirms or rejects; report adds up', async () => {
  const stockOf = async (pid) => (await pool.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = (SELECT location_id FROM users WHERE username = $2)', [pid, 'sani'])).rows[0];
  const cashierLoc = (await pool.query("SELECT location_id FROM users WHERE username = 'sani'")).rows[0];
  void cashierLoc;
  const before = (await stockOf(ids.a)).qty;
  const c1 = await ok('cashier', 'POST', '/boss-collections', { clientId: 'boss-test-1', lines: [{ productId: ids.a, qty: 1 }], purpose: 'personal', note: 'for home' });
  assert.equal(c1.collection.status, 'pending');
  assert.equal(c1.collection.total_cost, undefined, 'cashier does not see cost');
  assert.equal((await stockOf(ids.a)).qty, before - 1, 'stock goes down at once');
  const again = await ok('cashier', 'POST', '/boss-collections', { clientId: 'boss-test-1', lines: [{ productId: ids.a, qty: 1 }] });
  assert.ok(again.duplicate); assert.equal((await stockOf(ids.a)).qty, before - 1, 'sent twice = done once');
  assert.equal((await call('cashier', 'POST', '/boss-collections', { lines: [{ productId: ids.a, qty: 999999 }] })).status, 400);
  assert.equal((await call('cashier', 'POST', '/boss-collections', { lines: [] })).status, 400);
  assert.equal((await call('manager', 'POST', `/boss-collections/${c1.collection.id}/confirm`, {})).status, 403, 'only the owner confirms');
  const conf = await ok('owner', 'POST', `/boss-collections/${c1.collection.id}/confirm`, {});
  assert.equal(conf.collection.status, 'confirmed'); assert.ok(conf.collection.total_cost >= 0);
  assert.equal((await call('owner', 'POST', `/boss-collections/${c1.collection.id}/reject`, {})).status, 400, 'already decided');
  const c2 = await ok('cashier', 'POST', '/boss-collections', { clientId: 'boss-test-2', lines: [{ productId: ids.a, qty: 1 }], purpose: 'gift' });
  assert.equal((await stockOf(ids.a)).qty, before - 2);
  await ok('owner', 'POST', `/boss-collections/${c2.collection.id}/reject`, { note: 'not me' });
  assert.equal((await stockOf(ids.a)).qty, before - 1, 'rejected: stock put back');
  const list = await ok('manager', 'GET', '/boss-collections');
  assert.ok(list.collections.length >= 2); assert.equal(list.totals.units, 1, 'rejected ones do not count');

  // the report: today only, the item shows exactly 1 issued to boss, and every line adds up
  const from = new Date(Date.now() - 3600e3).toISOString(); const to = new Date(Date.now() + 3600e3).toISOString();
  const rep = await ok('manager', 'GET', `/reports/stock-summary?from=${from}&to=${to}`);
  const all = await ok('manager', 'GET', '/reports/stock-summary?from=2000-01-01&to=2100-01-01');
  for (const R of [rep, all]) {
    for (const l of [...R.lines, { line: 'TOTAL', ...R.totals }]) {
      const q = l.opening.qty + l.received.qty + l.fromBranches.qty - l.sold.qty - l.boss.qty - l.toBranches.qty - l.damaged.qty + l.adjust.qty;
      assert.equal(q, l.closing.qty, `${l.line}: units add up`);
      const v = l.opening.value + l.received.value + l.fromBranches.value - l.sold.value - l.boss.value - l.toBranches.value - l.damaged.value + l.adjust.value;
      assert.ok(Math.abs(v - l.closing.value) < 0.05, `${l.line}: value adds up (${v} vs ${l.closing.value})`);
    }
  }
  assert.equal(rep.totals.boss.qty, 1);
  assert.equal(all.totals.opening.qty, 0, 'before anything, stock was 0');
  assert.ok(all.totals.sales.money > 0 && all.accounts.sales > 0);
  assert.ok(typeof all.accounts.collectionRate === 'number' && all.accounts.collectionRate <= 100);
  assert.equal(all.lines.length, 16);
  assert.equal((await call('cashier', 'GET', `/reports/stock-summary?from=${from}&to=${to}`)).status, 403);
  // the owner records his own: confirmed straight away
  const own = await ok('owner', 'POST', `/boss-collections?locationId=${(await pool.query("SELECT location_id FROM users WHERE username = 'sani'")).rows[0].location_id}`, { lines: [{ productId: ids.a, qty: 1 }], locationId: (await pool.query("SELECT location_id FROM users WHERE username = 'sani'")).rows[0].location_id });
  assert.equal(own.collection.status, 'confirmed');
});

test('stock take: count, gaps, apply corrects stock; sales during count are kept', async () => {
  const st = await ok('manager', 'POST', '/stock-takes', { title: 'November count' });
  const id = st.stockTake.id;
  const sysA = st.stockTake.lines.find((l) => l.product_id === ids.a).expected;
  // scan 3 screens one by one by barcode, then fix by typing
  for (let i = 0; i < 3; i++) await ok('manager', 'PUT', `/stock-takes/${id}/count`, { lines: [{ barcode: '111', qty: 1, mode: 'add' }] });
  await ok('manager', 'PUT', `/stock-takes/${id}/count`, { lines: [{ productId: ids.a, qty: sysA - 2, mode: 'set' }] }); // 2 missing
  // a sale happens after counting — must not be undone by applying
  await ok('cashier', 'POST', '/sales', { clientId: 'during', lines: [{ productId: ids.a, qty: 1, unitPrice: 15000 }], payments: [{ method: 'cash', amount: 15000 }] });
  const view = await ok('manager', 'GET', `/stock-takes/${id}`);
  assert.equal(view.stockTake.summary.short, 1);
  assert.equal(view.stockTake.summary.shortQty, -2);
  assert.ok(view.stockTake.summary.shortValue < 0);
  assert.equal(view.stockTake.summary.notCounted, 1); // the cable (service not tracked)
  const ap = await ok('manager', 'POST', `/stock-takes/${id}/apply`, {});
  assert.equal(ap.changed, 1);
  assert.deepEqual(ap.settlements.map((x) => [x.kind, x.treatment, x.status]), [['short', 'loss', 'closed']], 'by default the shop carries the missing value');
  const qty = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a).qty;
  assert.equal(qty, sysA - 2 - 1);
  const hist = await ok('manager', 'GET', `/products/${ids.a}/history`);
  assert.equal(hist.movements[0].reason, 'count');
  assert.equal((await call('manager', 'PUT', `/stock-takes/${id}/count`, { lines: [{ productId: ids.a, qty: 1 }] })).status, 400);
});

test('stock take money: staff must pay, keep separate for the owner, extra covers missing', async () => {
  const take = async (shortA, overB) => {
    const st = await ok('manager', 'POST', '/stock-takes', { title: 'Check' });
    const id = st.stockTake.id; const L = st.stockTake.lines;
    const a = L.find((l) => l.product_id === ids.a).expected; const b = L.find((l) => l.product_id === ids.b).expected;
    await ok('manager', 'PUT', `/stock-takes/${id}/count`, { lines: [{ productId: ids.a, qty: a - shortA, mode: 'set' }, { productId: ids.b, qty: b + overB, mode: 'set' }] });
    return id;
  };
  // 1) missing value charged to the cashier, at a chosen amount
  let id = await take(1, 0);
  assert.equal((await call('manager', 'POST', `/stock-takes/${id}/apply`, { shortage: { treatment: 'charge' } })).status, 400, 'must choose who pays');
  let ap = await ok('manager', 'POST', `/stock-takes/${id}/apply`, { shortage: { treatment: 'charge', personId: ids.cashier, amount: 20000, note: 'Screen missing' } });
  const ch = ap.settlements.find((x) => x.kind === 'short');
  assert.equal(ch.treatment, 'charge'); assert.equal(ch.status, 'open'); assert.equal(n(ch.amount), 20000);
  const mineList = await ok('cashier', 'GET', '/stock-take-settlements');
  assert.ok(mineList.settlements.some((x) => x.id === ch.id), 'the person sees what they must pay');
  assert.equal((await call('cashier', 'POST', `/stock-take-settlements/${ch.id}/pay`, { amount: 1000 })).status, 403, 'cannot record own payment');
  assert.equal((await call('manager', 'POST', `/stock-take-settlements/${ch.id}/pay`, { amount: 25000 })).status, 400, 'no overpaying');
  await ok('manager', 'POST', `/stock-take-settlements/${ch.id}/pay`, { amount: 5000, method: 'cash', clientId: 'stp1' });
  await ok('manager', 'POST', `/stock-take-settlements/${ch.id}/pay`, { amount: 5000, method: 'cash', clientId: 'stp1' }); // sent twice
  let s1 = (await ok('manager', 'GET', '/stock-take-settlements')).settlements.find((x) => x.id === ch.id);
  assert.equal(n(s1.paid), 5000); assert.equal(s1.status, 'open');
  // owner forgives the rest
  assert.equal((await call('manager', 'POST', `/stock-take-settlements/${ch.id}/decide`, { treatment: 'loss' })).status, 403, 'only the owner decides');
  await ok('owner', 'POST', `/stock-take-settlements/${ch.id}/decide`, { treatment: 'loss' });
  s1 = (await ok('owner', 'GET', '/stock-take-settlements')).settlements.find((x) => x.id === ch.id);
  assert.equal(s1.status, 'closed'); assert.equal(n(s1.amount), 5000);
  // 2) keep separate -> owner decides someone pays -> paid in full -> closed
  id = await take(1, 0);
  ap = await ok('manager', 'POST', `/stock-takes/${id}/apply`, { shortage: { treatment: 'separate' } });
  const sep = ap.settlements[0];
  assert.equal(sep.treatment, 'separate'); assert.equal(sep.status, 'open');
  await ok('owner', 'POST', `/stock-take-settlements/${sep.id}/decide`, { treatment: 'charge', personId: ids.manager || ids.cashier });
  const due = n((await ok('owner', 'GET', '/stock-take-settlements')).settlements.find((x) => x.id === sep.id).amount);
  await ok('owner', 'POST', `/stock-take-settlements/${sep.id}/pay`, { amount: due, method: 'transfer' });
  assert.equal((await ok('owner', 'GET', '/stock-take-settlements?status=open')).settlements.some((x) => x.id === sep.id), false, 'paid in full = settled');
  // 3) extra covers the missing value
  id = await take(1, 5);
  ap = await ok('manager', 'POST', `/stock-takes/${id}/apply`, { shortage: { treatment: 'charge', personId: ids.cashier }, surplus: { treatment: 'offset' } });
  const kinds = ap.settlements.map((x) => `${x.kind}:${x.treatment}`);
  assert.ok(kinds.includes('over:offset'), kinds.join());
  const sum = ap.stockTake.summary;
  if (sum.overValue >= -sum.shortValue) assert.ok(!kinds.includes('short:charge'), 'nothing left to pay when extra covers it all');
  else assert.ok(kinds.includes('short:charge'));
});

test('reports: summary, profit hidden from cashier, debtors, stock value', async () => {
  const m = await ok('manager', 'GET', '/reports/summary');
  assert.ok(m.totals.salesCount >= 6);
  assert.ok(m.totals.grossProfit > 0);
  assert.ok(m.topProducts.length > 0);
  assert.ok(m.staff.find((s) => s.name === 'Sani').commission > 0);
  const c = await ok('cashier', 'GET', '/reports/summary');
  assert.equal(c.totals.grossProfit, undefined);
  assert.equal(c.staff, undefined);
  const d = await ok('owner', 'GET', '/reports/debtors');
  assert.equal(d.total, 0);
  const sv = await ok('owner', 'GET', '/reports/stock');
  assert.equal(sv.branches.length, 5);
  await ok('manager', 'GET', '/reorder-suggestions');
  await ok('manager', 'GET', '/reports/slow-movers');
});

test('import: matches by barcode/name, creates new, sets qty', async () => {
  const r = await ok('manager', 'POST', '/products/import', { rows: [
    { name: 'iPhone 11 Screen', barcode: '111', qty: 20, retailPrice: 16000 },
    { name: 'Samsung A10 Battery', category: 'Batteries', costPrice: 2500, retailPrice: 4000, qty: 12 },
    { name: '' },
  ] });
  assert.equal(r.updated, 1); assert.equal(r.created, 1); assert.equal(r.errors.length, 1);
  const p = (await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a);
  assert.equal(p.qty, 20); assert.equal(n(p.retail_price), 16000);
});

test('sync pull: full and incremental', async () => {
  const full = await ok('cashier', 'GET', '/sync/pull');
  assert.ok(full.products.length >= 4 && full.sales.length >= 5 && full.locations.length === 5);
  assert.equal(full.products[0].cost_price, undefined);
  const inc = await ok('cashier', 'GET', `/sync/pull?since=${encodeURIComponent(full.serverTime)}`);
  assert.equal(inc.full, false);
  const cutoff = new Date(full.serverTime).getTime() - 5000;
  assert.ok(inc.sales.every((x) => new Date(x.updated_at).getTime() > cutoff));
  await pool.query("UPDATE sales_v2 SET updated_at = now() - interval '1 hour'");
  const later = await ok('cashier', 'GET', `/sync/pull?since=${encodeURIComponent(new Date().toISOString())}`);
  assert.equal(later.sales.length, 0);
});

test('owner: change password, opening debt balance, AI off without key', async () => {
  assert.equal((await call(null, 'POST', '/auth/login', { username: 'muhammad', password: 'changeme123' })).status, 401, 'old password no longer works');
  const c = await ok('owner', 'POST', '/customers', { name: 'Old book debtor' });
  const a = await ok('owner', 'POST', `/customers/${c.customer.id}/adjust`, { amount: 25000, note: 'Carried over from paper book' });
  assert.equal(a.balance, 25000);
  const st = await ok('cashier', 'GET', '/ai/status');
  assert.equal(st.enabled, !!process.env.ANTHROPIC_API_KEY);
  // turning off a staff account blocks their login
  await ok('owner', 'PUT', `/users/${ids.cashier}`, { active: false });
  assert.equal((await call(null, 'POST', '/auth/login', { username: 'sani', password: PW.sani })).status, 403);
  assert.equal((await call('cashier', 'GET', '/products')).status, 401, 'switching off also ends their current sign-in at once');
  await ok('owner', 'PUT', `/users/${ids.cashier}`, { active: true }); // back on for the next tests
  tokens.cashier = await signIn('sani', 'Shop2pass9');
});

test('mark-up: selling above/below owner price, staff share', async () => {
  tokens.cashier2 = (await ok('owner', 'POST', '/users', { name: 'Bello', username: 'bello', password: 'Shop2pass9', role: 'cashier', locationId: 1 }), await signIn('bello', 'Shop2pass9'));
  await ok('owner', 'PUT', '/settings/sales', { value: { cashierMaxDiscountPct: 10, markupCeoSharePct: 50, loyaltyPointsPer1000: 0 } });
  await ok('manager', 'POST', '/products', { clientId: 'mk', name: 'Markup test item', costPrice: 1000, retailPrice: 2000, wholesalePrice: 1500, qty: 20 });
  const pid = (await ok('manager', 'GET', '/products')).products.find((p) => p.name === 'Markup test item').id;
  // sells 3 at 2,500 (owner price 2,000) => +1,500 mark-up; 1,000 over wholesale x3 = 3,000
  await ok('cashier2', 'POST', '/sales', { clientId: 'mk1', lines: [{ productId: pid, qty: 3, unitPrice: 2500 }], payments: [{ method: 'cash', amount: 7500 }] });
  // sells 1 at 1,800 => -200
  await ok('cashier2', 'POST', '/sales', { clientId: 'mk2', lines: [{ productId: pid, qty: 1, unitPrice: 1800 }], payments: [{ method: 'cash', amount: 1800 }] });
  const r = await ok('manager', 'GET', '/reports/markup');
  const b = r.staff.find((s) => s.name === 'Bello');
  assert.equal(Number(b.markup_up), 1500);
  assert.equal(Number(b.markup_down), -200);
  assert.equal(Number(b.markup_net), 1300);
  assert.equal(Number(b.over_wholesale), 3000 + 300);
  assert.equal(b.ceo_share, 750);
  assert.equal(r.totals.ceo_share, 750);
  assert.equal(r.totals.branch_keeps, 1300 - 750);
  assert.equal(r.belowOwnerPrice[0].name, 'Markup test item');
  assert.equal((await call('cashier2', 'GET', '/reports/markup')).status, 403);
  // the owner sees only the CEO share, not the mark-up
  const o = await ok('owner', 'GET', '/reports/markup');
  assert.equal(o.ownerView, true); assert.equal(o.ceoShare, 750);
  assert.equal(o.staff, undefined); assert.equal(o.totals, undefined); assert.equal(o.belowOwnerPrice, undefined);
  // owner's sales figures are at the owner's price: the +1,500 mark-up is taken out
  const mgr = await ok('manager', 'GET', '/reports/summary');
  const own = await ok('owner', 'GET', '/reports/summary?locationId=1');
  assert.equal(Math.round(mgr.totals.netSales - own.totals.netSales), 1500);
  assert.equal(own.totals.ceoShare, 750);
});

test('mark-up is earned only when the invoice is paid; receivable mark-up; cash-outs for owner and shop', async () => {
  const pid = (await ok('manager', 'GET', '/products')).products.find((p) => p.name === 'Markup test item').id;
  const before = await ok('manager', 'GET', '/reports/markup');
  const bal0 = (await ok('manager', 'GET', '/markup/balance')).branches[0];
  const cust = await ok('cashier2', 'POST', '/customers', { name: 'Credit Kabiru' });
  // 2 at 3,000 (owner price 2,000) = +2,000 mark-up, sold fully on credit
  await ok('cashier2', 'POST', '/sales', { clientId: 'mkc1', customerId: cust.customer.id, lines: [{ productId: pid, qty: 2, unitPrice: 3000 }], payments: [] });
  let r = await ok('manager', 'GET', '/reports/markup');
  assert.equal(Number(r.totals.markup_net) - Number(before.totals.markup_net), 0, 'nothing earned while unpaid');
  assert.equal(Number(r.totals.receivable_net) - Number(before.totals.receivable_net), 2000, 'all of it receivable');
  assert.equal(r.totals.ceo_share_receivable - before.totals.ceo_share_receivable, 1000, '50% share of the receivable');
  // customer pays half the invoice -> half the mark-up is earned
  await ok('cashier2', 'POST', `/customers/${cust.customer.id}/payments`, { method: 'cash', amount: 3000 });
  r = await ok('manager', 'GET', '/reports/markup');
  assert.equal(Number(r.totals.markup_net) - Number(before.totals.markup_net), 1000);
  assert.equal(Number(r.totals.receivable_net) - Number(before.totals.receivable_net), 1000);
  const o = await ok('owner', 'GET', '/reports/markup');
  assert.ok(o.ceoShareReceivable >= 500, 'owner sees his receivable share');
  // balances: owner side +500 earned, shop side +500 earned
  let bal = (await ok('manager', 'GET', '/markup/balance')).branches[0];
  assert.equal(bal.owner.earned - bal0.owner.earned, 500); assert.equal(bal.branch.earned - bal0.branch.earned, 500);
  const ownerAvail = bal.owner.available; const shopAvail = bal.branch.available;
  // cash out: never more than available
  assert.equal((await call('manager', 'POST', '/markup/payouts', { party: 'owner', amount: ownerAvail + 1 })).status, 400);
  await ok('manager', 'POST', '/markup/payouts', { clientId: 'mp1', party: 'owner', amount: 500, method: 'transfer', note: 'Weekly to CEO' });
  await ok('manager', 'POST', '/markup/payouts', { clientId: 'mp1', party: 'owner', amount: 500 }); // sent twice = once
  await ok('manager', 'POST', '/markup/payouts', { party: 'branch', amount: 200, method: 'cash' });
  bal = (await ok('manager', 'GET', '/markup/balance')).branches[0];
  assert.equal(bal.owner.available, money2(ownerAvail - 500)); assert.equal(bal.branch.available, money2(shopAvail - 200));
  // the owner sees only his side and his cash-outs; cannot cash out the shop's side
  const ob = await ok('owner', 'GET', '/markup/balance?locationId=1');
  assert.equal(ob.branches[0].branch, undefined); assert.equal(ob.totals.branch, undefined);
  assert.ok((await ok('owner', 'GET', '/markup/payouts')).payouts.every((p) => p.party === 'owner'));
  assert.equal((await call('owner', 'POST', '/markup/payouts', { locationId: 1, party: 'branch', amount: 1 })).status, 403);
  assert.equal((await call('cashier2', 'GET', '/markup/balance')).status, 403);
  // undo a wrong entry
  const mine = (await ok('manager', 'GET', '/markup/payouts')).payouts.find((p) => p.party === 'branch' && Number(p.amount) === 200);
  await ok('manager', 'DELETE', `/markup/payouts/${mine.id}`);
  assert.equal((await ok('manager', 'GET', '/markup/balance')).branches[0].branch.available, money2(shopAvail));
});

test('backup: owner only, all tables, no password hashes', async () => {
  assert.equal((await call('manager', 'GET', '/backup')).status, 403);
  const b = await ok('owner', 'GET', '/backup');
  assert.ok(b.counts.products >= 4 && b.counts.sales_v2 >= 5 && b.counts.customer_ledger >= 1);
  assert.ok(b.tables.users.every((u) => u.password_hash === undefined));
});

test('reports: money received by period and customer, who buys, stock received', async () => {
  const m = await ok('manager', 'GET', '/reports/money-received?group=month');
  assert.ok(m.periods.length >= 1);
  assert.ok(m.totals.debtPayments >= 40000, 'part payments of debts are counted');
  assert.ok(m.customers.find((c) => c.name === 'Musa Phones' && Number(c.debt_payments) >= 40000));
  assert.equal(m.totals.net, m.totals.cash + m.totals.transfer + m.totals.pos + m.totals.other);
  const c = await ok('cashier2', 'GET', '/reports/customers');
  assert.ok(c.segments.find((s) => s.segment === 'walkin'));
  assert.ok(c.segments.find((s) => s.segment === 'wholesale'));
  const sr = await ok('owner', 'GET', '/reports/stock-received?locationId=2');
  assert.equal(sr.byBranch[0].from, 'M-Tech Main Branch');
  assert.equal(sr.byBranch[0].units, 7);
});

test('staff: a manager can add a cashier only at their own branch', async () => {
  assert.equal((await call('manager', 'POST', '/users', { name: 'X', username: 'mgrx', password: 'Shop2pass9', role: 'manager', locationId: 1 })).status, 403);
  const u = await ok('manager', 'POST', '/users', { name: 'Hadiza', username: 'hadiza', password: 'Shop2pass9', role: 'cashier', locationId: 3 });
  assert.equal(u.user.locationId, 1, 'forced to the manager branch');
  assert.equal((await call('manager', 'PUT', `/users/${u.user.id}`, { role: 'owner' })).status, 403);
  await ok('manager', 'PUT', `/users/${u.user.id}`, { phone: '0801' });
  const owner = (await ok('owner', 'GET', '/users')).users.find((x) => x.role === 'owner');
  assert.equal((await call('manager', 'PUT', `/users/${owner.id}`, { active: false })).status, 403);
});

test('transfers by any staff with prices; stock take counting by cashier, applying by manager', async () => {
  const p = (await ok('cashier2', 'GET', '/products')).products.find((x) => x.name === 'Markup test item');
  const t = await ok('cashier2', 'POST', '/transfers', { toLocationId: 2, priceMode: 'selling', lines: [{ productId: p.id, qty: 2, unitPrice: 2600 }] });
  assert.equal(t.transfer.price_mode, 'selling');
  assert.equal(Number(t.transfer.lines[0].unit_price), 2600);
  const list = await ok('cashier2', 'GET', '/transfers');
  assert.equal(Number(list.transfers.find((x) => x.id === t.transfer.id).total_value), 5200);
  assert.equal((await call('cashier2', 'POST', '/purchase-orders', { lines: [{ productId: p.id, qty: 1 }] })).status, 403);
  assert.equal((await call('cashier2', 'POST', '/stock-takes', {})).status, 403);
  const st = await ok('manager', 'POST', '/stock-takes', { title: 'Cashier counts' });
  await ok('cashier2', 'PUT', `/stock-takes/${st.stockTake.id}/count`, { lines: [{ productId: p.id, qty: 1 }] });
  assert.equal((await call('cashier2', 'POST', `/stock-takes/${st.stockTake.id}/apply`, {})).status, 403);
  await ok('manager', 'POST', `/stock-takes/${st.stockTake.id}/cancel`, {});
});

test('boss requests and payments to the boss with a photo; daily report; branch cards; debts per branch', async () => {
  const photo = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes').toString('base64');
  await ok('cashier2', 'POST', '/expenses', { kind: 'boss', amount: 3000, method: 'cash', note: 'Fuel for boss car' });
  const rem = await ok('cashier2', 'POST', '/expenses', { kind: 'remittance', amount: 5000, method: 'transfer', reference: 'TRF123', photo, clientId: 'rem1' });
  assert.ok(rem.expense.attachment_id);
  assert.equal((await ok('cashier2', 'POST', '/expenses', { kind: 'remittance', amount: 5000, clientId: 'rem1' })).duplicate, true);
  const ph = await ok('owner', 'GET', `/attachments/${rem.expense.attachment_id}`);
  assert.equal(ph.data, photo);
  assert.equal((await call('cashier2', 'POST', '/expenses', { kind: 'remittance', amount: 1, photo: 'not-a-picture' })).status, 400);
  const d = await ok('manager', 'GET', '/reports/daily');
  assert.equal(d.totals.paidToBoss, 5000); assert.equal(d.totals.boss, 3000);
  assert.equal(d.totals.left, Math.round((d.totals.received - d.totals.expenses - 3000 - 5000) * 100) / 100);
  assert.ok(d.out.find((e) => e.kind === 'remittance' && e.reference === 'TRF123' && e.attachment_id));
  const mr = await ok('manager', 'GET', '/reports/money-received?group=day');
  assert.equal(mr.totals.paidToBoss, 5000);
  const b = await ok('owner', 'GET', '/reports/branches');
  const main = b.branches.find((x) => x.name === 'M-Tech Main Branch');
  assert.equal(Number(main.paid_to_boss), 5000); assert.equal(Number(main.boss), 3000);
  assert.equal((await call('manager', 'GET', '/reports/branches')).status, 403);
  const all = await ok('owner', 'GET', '/reports/debtors');
  assert.ok(all.byBranch.length === 5);
  const one = await ok('owner', 'GET', '/reports/debtors?locationId=2');
  assert.ok(one.debtors.every((x) => Number(x.branch_owed) > 0));
});

test('viewer: a shop member only sees selling price and availability, cannot change or see anything else', async () => {
  const v = await ok('manager', 'POST', '/users', { name: 'Bala', username: 'bala', password: 'Shop2pass9', role: 'viewer', locationId: 1 });
  assert.equal(v.user.role, 'viewer'); assert.equal(v.user.locationId, 1);
  tokens.viewer = await signIn('bala', 'Shop2pass9');
  const pull = await ok('viewer', 'GET', '/sync/pull');
  const p = pull.products.find((x) => x.id === ids.a);
  assert.ok(n(p.retail_price) > 0, 'sees selling price');
  assert.equal(p.cost_price, undefined); assert.equal(p.wholesale_price, undefined, 'no wholesale price');
  assert.ok(pull.stock.some((x) => x.product_id === ids.a), 'sees availability');
  assert.deepEqual([pull.customers.length, pull.sales.length, pull.suppliers.length], [0, 0, 0]);
  assert.equal(pull.settings.sales, undefined, 'no mark-up settings');
  const list = await ok('viewer', 'GET', '/products');
  assert.ok(list.products.every((x) => x.wholesale_price === undefined && x.cost_price === undefined));
  for (const [m, path, body] of [['GET', '/reports/summary'], ['GET', '/reports/stock'], ['GET', '/reports/markup'], ['GET', '/customers'],
    ['GET', '/users'], ['GET', '/settings'], ['GET', '/expenses'], ['GET', '/transfers'], ['GET', '/stock-takes'],
    ['POST', '/products', { name: 'Hack', retailPrice: 1 }], ['PUT', `/products/${ids.a}`, { retailPrice: 1 }],
    ['POST', '/sales', { clientId: 'v1', lines: [] }], ['POST', '/stock/adjust', { productId: ids.a, change: 5 }],
    ['POST', '/expenses', { amount: 100 }], ['POST', '/transfers', { toLocationId: 2, lines: [] }], ['POST', '/users', { name: 'x' }]]) {
    assert.equal((await call('viewer', m, path, body)).status, 403, `${m} ${path} must be refused`);
  }
  const before = (await ok('owner', 'GET', `/products/${ids.a}`).catch(() => null));
  assert.ok(before === null || n(before.product.retail_price) > 1, 'price unchanged');
  // a manager can switch a viewer to cashier and back, but not to manager
  assert.equal((await call('manager', 'PUT', `/users/${v.user.id}`, { role: 'manager' })).status, 403);
});

test('selling price per item: set by the branch manager, private to that branch, owner never sees it', async () => {
  const stockOf = (pull, pid, loc) => pull.stock.find((x) => x.product_id === pid && x.location_id === loc);
  // only a branch manager may set them
  assert.equal((await call('owner', 'PUT', '/stock/sell-price', { productId: ids.a, price: 17000 })).status, 400);
  assert.equal((await call('cashier', 'PUT', '/stock/sell-price', { productId: ids.a, price: 17000 })).status, 400);
  assert.equal((await call('manager', 'PUT', '/stock/sell-price', { productId: ids.a, price: -5 })).status, 400);
  await ok('manager', 'PUT', '/stock/sell-price', { productId: ids.a, price: 17000 });
  // fill the empty ones with +10%, rounded up to ₦50 — the one already set stays
  const f = await ok('manager', 'POST', '/stock/sell-prices/fill', { mode: 'percent', value: 10, roundTo: 50 });
  assert.ok(f.count >= 1);
  const mine = await ok('cashier', 'GET', '/sync/pull');
  assert.equal(n(stockOf(mine, ids.a, 1).sell_price), 17000, 'kept the price set by hand');
  assert.equal(n(stockOf(mine, ids.b, 1).sell_price), 1100, '₦1,000 + 10% = ₦1,100');
  // owner and other branches do not receive branch 1's selling prices
  const own = await ok('owner', 'GET', '/sync/pull');
  assert.ok(own.stock.every((x) => x.sell_price === undefined), 'owner sees no selling prices');
  const t2 = (await ok('owner', 'POST', '/users', { name: 'Musa', username: 'musa2', password: 'Shop2pass9', role: 'cashier', locationId: 2 }), await signIn('musa2', 'Shop2pass9'));
  tokens.other = t2;
  const other = await ok('other', 'GET', '/sync/pull');
  assert.equal((stockOf(other, ids.a, 1) || {}).sell_price, undefined, 'branch 2 cannot see branch 1 prices');
  // fill "all" overwrites; clear removes
  await ok('manager', 'POST', '/stock/sell-prices/fill', { mode: 'amount', value: 500, roundTo: 0, onlyEmpty: false });
  const after = await ok('manager', 'GET', '/sync/pull');
  const retailA = n((await ok('manager', 'GET', '/products')).products.find((x) => x.id === ids.a).retail_price);
  assert.equal(n(stockOf(after, ids.a, 1).sell_price), retailA + 500, 'owner price + ₦500, overwriting the one set by hand');
  await ok('manager', 'POST', '/stock/sell-prices/fill', { mode: 'clear' });
  assert.equal(stockOf(await ok('manager', 'GET', '/sync/pull'), ids.a, 1).sell_price, null);
});

test('after the sale: edit invoice, faulty swap, returns to stock or faulty list, invoice history', async () => {
  const q = async (pid) => n((await pool.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = 1', [pid])).rows[0]?.qty || 0);
  const bal = async (cid) => n((await pool.query('SELECT balance FROM customers WHERE id = $1', [cid])).rows[0].balance);
  const k = await ok('cashier', 'POST', '/customers', { clientId: 'ck', name: 'Kabir Edit', phone: '0800' });
  const cid = k.customer.id;
  const a0 = await q(ids.a), b0 = await q(ids.b);
  const s = (await ok('cashier', 'POST', '/sales', { clientId: 'ed1', customerId: cid,
    lines: [{ productId: ids.a, qty: 1, unitPrice: 15000 }, { productId: ids.b, qty: 2, unitPrice: 1000 }], payments: [{ method: 'cash', amount: 10000 }] })).sale;
  assert.equal(n(s.balance_due), 7000); assert.equal(await bal(cid), 7000);
  const la = s.lines.find((l) => l.product_id === ids.a), lb = s.lines.find((l) => l.product_id === ids.b);

  // cashiers cannot edit; a reason is required
  assert.equal((await call('cashier', 'POST', `/sales/${s.id}/edit`, { reason: 'x', lines: [{ id: la.id, qty: 1, unitPrice: 15000 }] })).status, 403);
  assert.equal((await call('manager', 'POST', `/sales/${s.id}/edit`, { lines: [{ id: la.id, qty: 1, unitPrice: 15000 }] })).status, 400);

  // 1) one of the two b's came back faulty: total 17,000 -> 16,000, the debt drops by 1,000, the faulty one is not restocked
  let e = await ok('manager', 'POST', `/sales/${s.id}/edit`, { clientId: 'e1', reason: 'Customer returned one faulty part',
    lines: [{ id: la.id, productId: ids.a, qty: 1, unitPrice: 15000 }, { id: lb.id, productId: ids.b, qty: 1, unitPrice: 1000 }], faulty: [{ productId: ids.b, qty: 1 }] });
  assert.equal(e.difference, -1000); assert.equal(n(e.sale.total), 16000); assert.equal(n(e.sale.balance_due), 6000);
  assert.equal(await bal(cid), 6000);
  assert.equal(await q(ids.b), b0 - 2, 'faulty item did not go back to stock');
  // same clientId again does nothing
  await ok('manager', 'POST', `/sales/${s.id}/edit`, { clientId: 'e1', reason: 'again', lines: [{ id: la.id, qty: 9, unitPrice: 1 }] });
  assert.equal(n((await ok('manager', 'GET', `/sales/${s.id}`)).sale.total), 16000);

  // 2) customer takes one more a, pays the difference in cash
  assert.equal((await call('manager', 'POST', `/sales/${s.id}/edit`, { reason: 'one more', lines: [{ id: la.id, qty: 2, unitPrice: 15000 }, { id: lb.id, qty: 1, unitPrice: 1000 }] })).status, 400, 'must say how the difference is paid');
  e = await ok('manager', 'POST', `/sales/${s.id}/edit`, { clientId: 'e2', reason: 'Took one more', settle: { method: 'cash' },
    lines: [{ id: la.id, qty: 2, unitPrice: 15000 }, { id: lb.id, qty: 1, unitPrice: 1000 }] });
  assert.equal(n(e.sale.total), 31000); assert.equal(n(e.sale.paid), 25000); assert.equal(n(e.sale.balance_due), 6000);
  assert.equal(await q(ids.a), a0 - 2);
  assert.equal(e.sale.edit_count, 2);

  // 3) exchange: swap b for the service item, lower total refunded to their account (store credit)
  e = await ok('manager', 'POST', `/sales/${s.id}/edit`, { clientId: 'e3', reason: 'Exchange', refund: { method: 'account' },
    lines: [{ id: la.id, qty: 2, unitPrice: 15000 }, { productId: ids.svc, qty: 1, unitPrice: 0 }] });
  assert.equal(n(e.sale.total), 30000); assert.equal(await bal(cid), 5000, 'debt reduced by the 1,000 difference');
  assert.equal(await q(ids.b), b0 - 1, 'exchanged b went back to stock');

  // 4) warranty swap of a faulty a: one more a leaves stock, no money moves
  const la2 = e.sale.lines.find((l) => l.product_id === ids.a);
  const r1 = await ok('manager', 'POST', `/sales/${s.id}/replace`, { clientId: 'rp1', reason: 'Screen not working', lines: [{ saleLineId: la2.id, qty: 1 }] });
  assert.equal(n(r1.sale.total), 30000); assert.equal(await q(ids.a), a0 - 3);

  // 5) return one a as faulty for cash; afterwards the invoice can no longer be edited
  const ret = await ok('manager', 'POST', `/sales/${s.id}/returns`, { clientId: 'rf1', refundMethod: 'cash', reason: 'Faulty', lines: [{ saleLineId: la2.id, qty: 1, toStock: false }] });
  assert.equal(await q(ids.a), a0 - 3, 'faulty return not restocked');
  assert.equal((await call('manager', 'POST', `/sales/${s.id}/edit`, { reason: 'x', settle: { method: 'cash' }, lines: [{ id: la2.id, qty: 2, unitPrice: 15000 }] })).status, 400);
  assert.ok(ret.amount > 0);

  // history shows 3 edits + 1 swap + 1 return
  const h = await ok('manager', 'GET', `/sales/${s.id}/history`);
  assert.equal(h.edits.length, 4); assert.equal(h.returns.length, 1);
  assert.equal(h.edits[0].before.total, 17000); assert.equal(h.edits[0].after.total, 16000);

  // faulty list: 1 b (edit) + 1 a (swap) + 1 a (return)
  const d = (await ok('manager', 'GET', '/damaged?status=held')).items.filter((x) => x.sale_id === s.id);
  assert.equal(d.length, 3); assert.deepEqual(d.map((x) => x.source).sort(), ['edit', 'replace', 'return']);
  const cashierView = (await ok('cashier', 'GET', '/damaged')).items;
  assert.ok(cashierView.every((x) => x.cost_price === undefined));
  // repaired -> back to stock
  const swap = d.find((x) => x.source === 'replace');
  await ok('manager', 'PUT', `/damaged/${swap.id}`, { status: 'repaired', note: 'fixed' });
  assert.equal(await q(ids.a), a0 - 2);
  await ok('manager', 'PUT', `/damaged/${swap.id}`, { status: 'repaired' });
  assert.equal(await q(ids.a), a0 - 2, 'same status again never adds stock twice');
  // it was a mistake: not repaired, it was a good return -> label changes, stock stays
  await ok('manager', 'PUT', `/damaged/${swap.id}`, { status: 'good' });
  assert.equal(await q(ids.a), a0 - 2);
  // and the other way: actually faulty after all -> back out of stock
  await ok('manager', 'PUT', `/damaged/${swap.id}`, { status: 'held' });
  assert.equal(await q(ids.a), a0 - 3);
  await ok('manager', 'PUT', `/damaged/${swap.id}`, { status: 'good' });
  assert.equal(await q(ids.a), a0 - 2);
  await ok('manager', 'PUT', `/damaged/${d.find((x) => x.source === 'edit').id}`, { status: 'supplier', note: 'sent back to supplier' });
  // broke in the shop
  await ok('manager', 'POST', '/damaged', { productId: ids.b, qty: 1, reason: 'Dropped' });
  assert.equal(await q(ids.b), b0 - 2);
  assert.equal((await call('cashier', 'POST', '/damaged', { productId: ids.b, qty: 1 })).status, 403);
  // fix records made by mistake
  await ok('manager', 'POST', '/damaged', { productId: ids.b, qty: 3, reason: 'Box wet' });
  assert.equal(await q(ids.b), b0 - 5);
  const wet = (await ok('manager', 'GET', '/damaged?status=held')).items.find((x) => x.reason === 'Box wet');
  assert.equal((await call('manager', 'PUT', `/damaged/${wet.id}/edit`, { qty: 4 })).status, 400, 'can only go down');
  await ok('manager', 'PUT', `/damaged/${wet.id}/edit`, { qty: 1, reason: 'Only one was wet' });
  assert.equal(await q(ids.b), b0 - 3, 'the 2 that were fine go back to stock');
  assert.equal((await call('cashier', 'DELETE', `/damaged/${wet.id}`)).status, 403);
  await ok('manager', 'DELETE', `/damaged/${wet.id}`);
  assert.equal(await q(ids.b), b0 - 2, 'deleting puts the item back');
  assert.ok(!(await ok('manager', 'GET', '/damaged')).items.some((x) => x.id === wet.id), 'gone from the list');
  await ok('manager', 'DELETE', `/damaged/${swap.id}`);
  assert.equal(await q(ids.a), a0 - 2, 'deleting a good-return record does not add stock again');
});

test('item requests between branches, with red/blue notifications', async () => {
  const q = async (pid, loc) => n((await pool.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = $2', [pid, loc])).rows[0]?.qty || 0);
  const b1 = await q(ids.b, 1), b2 = await q(ids.b, 2);
  const waiting = (await ok('other', 'GET', '/notifications')).counts.transfers; // transfers from earlier tests not yet received
  // branch 2 asks branch 1 for 3 × b
  assert.equal((await call('other', 'POST', '/requests', { toLocationId: 2, lines: [{ productId: ids.b, qty: 1 }] })).status, 400, 'cannot ask yourself');
  const rq = (await ok('other', 'POST', '/requests', { clientId: 'rq1', toLocationId: 1, note: 'Customer waiting', lines: [{ productId: ids.b, qty: 3 }] })).request;
  assert.equal(rq.status, 'open'); assert.equal(rq.lines[0].qty, 3);
  let nm = await ok('manager', 'GET', '/notifications');
  assert.equal(nm.counts.requests, 1, 'red dot at branch 1');
  assert.match(nm.notifications[0].title, /asking for 3 items/);
  assert.ok(nm.counts.unread >= 1);
  // branch 2 cannot answer its own request; branch 1 cashier sends 2 of the 3
  assert.equal((await call('other', 'POST', `/requests/${rq.id}/send`, {})).status, 404);
  const sent = await ok('cashier', 'POST', `/requests/${rq.id}/send`, { clientId: 'rqs1', lines: [{ productId: ids.b, qty: 2 }], note: 'Only 2 left' });
  assert.equal(sent.request.status, 'sent'); assert.equal(sent.transfer.lines[0].qty, 2);
  assert.equal(await q(ids.b, 1), b1 - 2);
  assert.equal((await ok('manager', 'GET', '/notifications')).counts.requests, 0, 'red dot cleared once answered');
  let no = await ok('other', 'GET', '/notifications');
  assert.equal(no.counts.transfers, waiting + 1, 'branch 2 has a transfer to receive');
  assert.match(no.notifications[0].title, /sent you 2 items/);
  // branch 2 receives: request done, branch 1 told
  await ok('other', 'POST', `/transfers/${sent.transfer.id}/receive`);
  assert.equal(await q(ids.b, 2), b2 + 2);
  assert.equal((await ok('other', 'GET', `/requests/${rq.id}`)).request.status, 'received');
  assert.equal((await ok('other', 'GET', '/notifications')).counts.transfers, waiting);
  assert.match((await ok('manager', 'GET', '/notifications')).notifications[0].title, /received/);
  // decline with a reason
  const rq2 = (await ok('other', 'POST', '/requests', { toLocationId: 1, lines: [{ productId: ids.a, qty: 1 }] })).request;
  await ok('manager', 'POST', `/requests/${rq2.id}/decline`, { note: 'We have none' });
  no = await ok('other', 'GET', '/notifications');
  assert.match(no.notifications[0].title, /cannot send/); assert.equal(no.notifications[0].body, 'We have none');
  assert.equal((await call('manager', 'POST', `/requests/${rq2.id}/send`, {})).status, 400, 'already declined');
  // cancel by the asking branch only
  const rq3 = (await ok('other', 'POST', '/requests', { toLocationId: 1, lines: [{ productId: ids.a, qty: 1 }] })).request;
  assert.equal((await call('manager', 'POST', `/requests/${rq3.id}/cancel`)).status, 404);
  await ok('other', 'POST', `/requests/${rq3.id}/cancel`);
  assert.equal((await ok('manager', 'GET', '/notifications')).counts.requests, 0);
  // lists
  const inc = (await ok('manager', 'GET', '/requests?box=incoming')).requests; const out = (await ok('other', 'GET', '/requests?box=outgoing')).requests;
  assert.equal(inc.length, 3); assert.equal(out.length, 3); assert.ok(inc[0].summary.includes('×'));
  // a plain transfer also notifies the receiving branch; cancelling tells them nothing is coming
  const t = (await ok('manager', 'POST', '/transfers', { toLocationId: 2, lines: [{ productId: ids.b, qty: 1 }] })).transfer;
  assert.equal((await ok('other', 'GET', '/notifications')).counts.transfers, waiting + 1);
  await ok('manager', 'POST', `/transfers/${t.id}/cancel`);
  no = await ok('other', 'GET', '/notifications');
  assert.equal(no.counts.transfers, waiting); assert.match(no.notifications[0].title, /cancelled/);
  // read all → blue dot gone; owner sees every branch
  await ok('other', 'POST', '/notifications/read', { all: true });
  assert.equal((await ok('other', 'GET', '/notifications')).counts.unread, 0);
  assert.ok((await ok('manager', 'GET', '/notifications')).counts.unread > 0, 'reads are per person');
  assert.ok((await ok('owner', 'GET', '/notifications')).notifications.length >= 6);
});

test('security: guessing blocked, sign-out really ends access, forged tokens and other websites refused', async () => {
  // 5 wrong passwords for one name from one address -> locked for 15 minutes, even with the right password
  for (let i = 0; i < 5; i++) assert.equal((await call(null, 'POST', '/auth/login', { username: 'bello', password: `wrong${i}pass` })).status, 401);
  const locked = await call(null, 'POST', '/auth/login', { username: 'bello', password: PW.bello });
  assert.equal(locked.status, 429); assert.match(locked.error, /Wait 15 minutes/);
  // unknown usernames give the same answer as wrong passwords
  const unknown = await call(null, 'POST', '/auth/login', { username: 'nobody-here', password: 'whatever12' });
  assert.equal(unknown.status, 401); assert.equal(unknown.error, 'Invalid username or password');
  await pool.query("DELETE FROM login_attempts WHERE username = 'bello'");

  // sign out ends the sign-in on the server: the same token stops working
  const t = await signIn('aisha', 'Shop2pass9');
  tokens.tmp = t;
  await ok('tmp', 'GET', '/products');
  await ok('tmp', 'POST', '/auth/logout');
  assert.equal((await call('tmp', 'GET', '/products')).status, 401, 'token dead after sign out');
  // sign out everywhere
  tokens.a1 = await signIn('aisha', 'Shop2pass9'); tokens.a2 = await signIn('aisha', 'Shop2pass9');
  await ok('a1', 'POST', '/auth/logout-all');
  assert.equal((await call('a2', 'GET', '/products')).status, 401);
  // changing someone's role ends their sign-ins (no old powers left in a token)
  tokens.manager = await signIn('aisha', 'Shop2pass9');
  const me = (await ok('manager', 'GET', '/auth/me')).user;
  await ok('owner', 'PUT', `/users/${me.id}`, { role: 'cashier' });
  assert.equal((await call('manager', 'GET', '/products')).status, 401);
  await ok('owner', 'PUT', `/users/${me.id}`, { role: 'manager' });
  tokens.manager = await signIn('aisha', 'Shop2pass9');
  // a password reset by the owner: signed out everywhere and must choose a new one
  await ok('owner', 'PUT', `/users/${me.id}`, { password: 'Temp4reset9' });
  assert.equal((await call('manager', 'GET', '/products')).status, 401);
  delete PW.aisha; tokens.manager = await signIn('aisha', 'Temp4reset9');
  await ok('manager', 'GET', '/products');

  // forged / tampered tokens
  const jwt = require('jsonwebtoken');
  tokens.forged = jwt.sign({ sid: 'made-up', uid: 1 }, 'some-other-secret');
  assert.equal((await call('forged', 'GET', '/products')).status, 401);
  tokens.none = jwt.sign({ sid: 'x', uid: 1 }, '', { algorithm: 'none' });
  assert.equal((await call('none', 'GET', '/products')).status, 401);
  tokens.old = jwt.sign({ userId: 1, role: 'owner' }, process.env.JWT_SECRET); // old-style token without a session
  assert.equal((await call('old', 'GET', '/products')).status, 401);

  // weak passwords refused for new staff
  for (const pw of ['short1', '12345678', 'abcdefgh', 'zara2024zara']) {
    assert.equal((await call('owner', 'POST', '/users', { name: 'Zara', username: 'zara2024', password: pw, role: 'cashier', locationId: 1 })).status, 400, pw);
  }

  // another website cannot call the server from a browser; security headers present
  const evil = await fetch(`${base}/health`.replace('/health', '/products'), { headers: { origin: 'https://evil.example.com', authorization: `Bearer ${tokens.owner}` } });
  assert.equal(evil.status, 403);
  const h = await fetch(`${base}/health`, { headers: { origin: 'https://aminuddeenimam.github.io' } });
  assert.equal(h.headers.get('access-control-allow-origin'), 'https://aminuddeenimam.github.io');
  assert.equal(h.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(h.headers.get('x-frame-options'), 'DENY');
  assert.ok(h.headers.get('strict-transport-security'));
  assert.equal(h.headers.get('x-powered-by'), null);
  // oversized body refused
  const big = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'x', password: 'y'.repeat(5 * 1024 * 1024) }) });
  assert.equal(big.status, 413);
  // a fake "photo" that is not a picture is refused
  assert.equal((await call('manager', 'POST', '/expenses', { amount: 100, kind: 'expense', photo: 'data:image/png;base64,<script>alert(1)</script>' })).status, 400);
});

test('money paid to the boss on an earlier day; old items left on a device', async () => {
  const day = (d) => new Date(d.getTime() + 3600000).toISOString().slice(0, 10);
  const threeAgo = new Date(Date.now() - 3 * 86400000);
  const ts = new Date(day(threeAgo) + 'T12:00:00+01:00').toISOString();
  const e = await ok('cashier', 'POST', '/expenses', { kind: 'remittance', amount: 250000, method: 'transfer', timestamp: ts });
  assert.equal(e.expense.cash_session_id, null, 'a late entry does not touch the till that is open today');
  const rep = await ok('cashier', 'GET', `/reports/daily?date=${day(threeAgo)}`);
  assert.equal(n(rep.totals.paidToBoss), 250000, 'shows on the day it was paid');
  const fut = await call('cashier', 'POST', '/expenses', { kind: 'remittance', amount: 1000, timestamp: new Date(Date.now() + 2 * 86400000).toISOString() });
  assert.equal(fut.status, 400, 'no future days');
  assert.equal((await call('cashier', 'POST', '/expenses', { kind: 'remittance', amount: 1000, timestamp: 'not a date' })).status, 400);
  // an item id the server no longer has (left on a device from before a reset)
  const tr = await call('manager', 'POST', '/transfers', { toLocationId: ids.mjc, lines: [{ productId: 987654, qty: 1 }] });
  assert.equal(tr.status, 400); assert.equal(tr.code, 'STALE_ITEM', 'clear answer, not "Add at least one item"');
  const rq = await call('manager', 'POST', '/requests', { toLocationId: ids.mjc, lines: [{ productId: 987654, qty: 1 }] });
  assert.equal(rq.code, 'STALE_ITEM');
  const sale = await call('cashier', 'POST', '/sales', { clientId: 'stale1', lines: [{ productId: 987654, name: 'Old screen', qty: 1, unitPrice: 5000 }], payments: [{ method: 'cash', amount: 5000 }] });
  assert.ok(sale.status < 300, 'the sale and its money are kept: ' + sale.error);
});

test('staff chat: one room for all branches, unread dot, safe text, owner can remove', async () => {
  const m1 = await ok('manager', 'POST', '/chat', { clientId: 'ch1', body: '  Who has Y6 2017 LCD? <script>alert(1)</script>  ' });
  assert.equal(m1.message.body, 'Who has Y6 2017 LCD? <script>alert(1)</script>', 'kept as plain text (the app shows it escaped), trimmed');
  assert.equal((await ok('manager', 'POST', '/chat', { clientId: 'ch1', body: 'again' })).message.id, m1.message.id, 'sent twice offline = one message');
  const seen = await ok('cashier', 'GET', '/chat');
  assert.ok(seen.messages.some((m) => m.id === m1.message.id && m.user_name === 'Aisha'));
  assert.ok(seen.unread >= 1, 'others see it as unread');
  assert.equal((await ok('manager', 'GET', '/chat/unread')).unread, 0, 'own message is not unread');
  assert.ok((await ok('cashier', 'GET', '/notifications')).counts.chat >= 1, 'the bell knows too');
  assert.equal((await ok('cashier', 'POST', '/chat/read', { lastId: m1.message.id })).unread, 0);
  const m2 = await ok('cashier', 'POST', '/chat', { body: 'Main branch has 4' });
  assert.ok((await ok('cashier', 'GET', `/chat?after=${m1.message.id}`)).messages.some((m) => m.id === m2.message.id), 'polling for new ones');
  assert.equal((await call('cashier', 'DELETE', `/chat/${m1.message.id}`)).status, 403, 'not your message');
  await ok('cashier', 'DELETE', `/chat/${m2.message.id}`);
  await ok('owner', 'DELETE', `/chat/${m1.message.id}`);
  const after = await ok('manager', 'GET', '/chat');
  assert.equal(after.messages.find((m) => m.id === m1.message.id).body, '', 'removed text is gone');
  assert.equal((await call('manager', 'POST', '/chat', { body: '   ' })).status, 400);
  assert.equal((await call('manager', 'POST', '/chat', { body: 'x'.repeat(1001) })).status, 400);
  let last;
  for (let i = 0; i < 21; i++) last = await call('manager', 'POST', '/chat', { body: 'spam ' + i });
  assert.equal(last.status, 400, 'no flooding');
});

test('profile picture: own only, image only, small; stock totals across branches', async () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  await ok('cashier', 'PUT', '/auth/me/photo', { photo: png });
  const me = await ok('cashier', 'GET', '/auth/me');
  assert.equal(me.user.hasPhoto, true); assert.match(me.user.staffNo, /^MT-\d{4}$/);
  assert.equal((await ok('manager', 'GET', `/users/${me.user.id}/photo`)).photo, png, 'colleagues can see it');
  assert.equal((await call('cashier', 'PUT', '/auth/me/photo', { photo: 'data:text/html;base64,PGgxPg==' })).status, 400, 'only pictures');
  assert.equal((await call('cashier', 'PUT', '/auth/me/photo', { photo: 'data:image/png;base64,' + 'A'.repeat(500000) })).status, 400, 'not too big');
  await ok('cashier', 'PUT', '/auth/me/photo', { photo: null });
  assert.equal((await ok('cashier', 'GET', '/auth/me')).user.hasPhoto, false);
  const st = await ok('owner', 'GET', '/reports/stock');
  assert.ok(st.totals.units >= 0 && st.totals.items_in_stock >= 0 && 'cost_value' in st.totals);
  assert.equal(st.totals.units, st.branches.reduce((a, b) => a + b.units, 0), 'total = sum of branches');
  assert.equal((await ok('cashier', 'GET', '/reports/stock')).totals.cost_value, undefined, 'cashier sees no cost');
});

test('stock by type across branches; zakat figures private to the owner', async () => {
  const t = await ok('owner', 'GET', '/reports/stock-by-type');
  const st = await ok('owner', 'GET', '/reports/stock');
  assert.equal(t.types.reduce((a, x) => a + x.units, 0), st.totals.units, 'types add up to total pieces');
  for (const x of t.types) assert.equal(Object.values(x.byBranch).reduce((a, b) => a + b.units, 0), x.units, 'branches add up per type');
  assert.equal((await ok('cashier', 'GET', '/reports/stock-by-type')).types.every((x) => x.cost_value === undefined), true);
  const z = await ok('owner', 'GET', '/reports/zakat');
  assert.ok(z.stock.ownerValue >= 0 && 'recent' in z.receivables);
  assert.ok(z.live && (z.live.goldNgnGram > 0 || z.live.error), 'live gold price or a clear message');
  assert.ok('total' in z.tills && 'units' in z.transit);
  await ok('owner', 'PUT', '/reports/zakat', { lines: [{ name: 'Generator for sale', amount: 300000, kind: 'own' }, { name: 'Rent due', amount: 450000, kind: 'owe' }, { name: '', amount: 0 }], nisabBy: 'silver' });
  const zs = (await ok('owner', 'GET', '/reports/zakat')).saved;
  assert.equal(zs.lines.length, 2, 'empty lines dropped'); assert.equal(zs.lines[1].kind, 'owe'); assert.equal(zs.nisabBy, 'silver');
  await ok('owner', 'PUT', '/reports/zakat', { goldPrice: 150000, cash: 2000000, bank: 5000000, payables: 1000000, basis: 'cost', hawlDate: '2026-03-01' });
  assert.equal((await ok('owner', 'GET', '/reports/zakat')).saved.bank, 5000000);
  assert.equal((await call('manager', 'GET', '/reports/zakat')).status, 403);
  assert.equal((await call('manager', 'PUT', '/reports/zakat', { cash: 1 })).status, 403);
  assert.equal((await ok('cashier', 'GET', '/settings')).settings.zakat, undefined, 'staff never see the zakat figures');
  assert.equal((await ok('cashier', 'GET', '/sync/pull')).settings.zakat, undefined);
});

test('a change sent twice (same clientId) is done once — safe resend of offline work', async () => {
  const q = async (pid) => n((await pool.query('SELECT qty FROM stock WHERE product_id = $1 AND location_id = 1', [pid])).rows[0]?.qty || 0);
  const q0 = await q(ids.b);
  const body = { clientId: 'dup-adj-1', productId: ids.b, qty: 2, reason: 'correction', note: 'resend test' };
  await ok('manager', 'POST', '/stock/adjust', body);
  const again = await ok('manager', 'POST', '/stock/adjust', body);
  assert.equal(again.duplicate, true);
  const q1 = await q(ids.b);
  const moves = (await pool.query("SELECT COUNT(*)::int AS n FROM stock_movements WHERE note = 'resend test'")).rows[0].n;
  assert.equal(moves, 1, 'stock moved once, not twice');
  // faulty record and till close have no clientId check of their own: the safety net covers them
  await ok('manager', 'POST', '/damaged', { clientId: 'dup-dmg-1', productId: ids.b, qty: 1, reason: 'resend' });
  await ok('manager', 'POST', '/damaged', { clientId: 'dup-dmg-1', productId: ids.b, qty: 1, reason: 'resend' });
  assert.equal((await ok('manager', 'GET', '/damaged')).items.filter((x) => x.reason === 'resend').length, 1);
  // someone else sending the same clientId is not mixed up with it
  const other = await call('cashier', 'POST', '/chat', { clientId: 'dup-adj-1', body: 'hello' });
  assert.ok(other.status < 300 && !other.duplicate);
});

test('reset: needs password + RESET; zero stock of one branch; wipe sales keeps products', async () => {
  assert.equal((await call('manager', 'POST', '/admin/reset', { parts: ['stock'], confirm: 'RESET', password: 'Shop2pass9' })).status, 403);
  assert.equal((await call('owner', 'POST', '/admin/reset', { parts: ['stock'], confirm: 'RESET', password: 'wrong' })).status, 400);
  assert.equal((await call('owner', 'POST', '/admin/reset', { parts: ['stock'], confirm: 'reset', password: 'newpass99' })).status, 400);
  await ok('owner', 'POST', '/admin/reset', { parts: ['stock'], confirm: 'RESET', password: 'newpass99', locationId: 2 });
  const mjc = (await ok('owner', 'GET', '/products?locationId=2')).products;
  assert.ok(mjc.every((p) => p.qty === 0));
  const main = (await ok('owner', 'GET', '/products?locationId=1')).products;
  assert.ok(main.some((p) => p.qty > 0), 'other branches untouched');
  const salesBefore = (await ok('owner', 'GET', '/sales')).sales.length;
  const r = await ok('owner', 'POST', '/admin/reset', { parts: ['sales'], confirm: 'RESET', password: 'newpass99' });
  assert.ok(r.done.sales > 0);
  // an automatic backup was kept on the server before deleting, and it still has the sales
  assert.ok(r.done.backupId, 'backup made before reset');
  const list = (await ok('owner', 'GET', '/backups')).backups;
  assert.ok(list.some((b) => b.id === r.done.backupId && b.kind === 'reset' && b.bytes > 0));
  const bk = await ok('owner', 'GET', `/backups/${r.done.backupId}`);
  assert.ok(bk.tables.sales_v2.length >= salesBefore && bk.tables.sales_v2.length > 0, 'backup holds the deleted sales');
  assert.ok(bk.tables.users.every((u) => u.password_hash === undefined), 'no passwords in backups');
  assert.equal((await call('manager', 'GET', '/backups')).status, 403);
  // daily automatic backup: once per day
  const { dailyBackup } = require('../src/routes/admin');
  const d1 = await dailyBackup(); assert.ok(d1 && d1.id, 'first daily backup saved');
  assert.equal(await dailyBackup(), null, 'not twice in the same day');
  assert.equal((await ok('owner', 'GET', '/sales')).sales.length, 0);
  assert.ok((await ok('owner', 'GET', '/customers')).customers.every((c) => Number(c.balance) === 0));
  assert.ok((await ok('owner', 'GET', '/products')).products.length > 0);
  const st = await ok('owner', 'GET', '/settings');
  assert.ok(st.settings.lastReset);
  await ok('owner', 'POST', '/admin/reset', { parts: 'everything', confirm: 'RESET', password: 'newpass99' });
  assert.equal((await ok('owner', 'GET', '/products')).products.length, 0);
  assert.equal((await ok('owner', 'GET', '/users')).users.length >= 3, true, 'staff kept');
});

test('phone notifications: turn on, chat and branch alerts reach the right phones, sign-out stops them', async () => {
  process.env.NODE_ENV = 'test';
  const sent = [];
  require('../src/push')._setSender(async (sub, payload) => {
    if (sub.endpoint.includes('gone')) { const e = new Error('gone'); e.statusCode = 410; throw e; }
    sent.push({ ep: sub.endpoint.split('/').pop(), p: JSON.parse(payload) });
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const FCM = 'https://fcm.googleapis.com/fcm/send/';
  const sub = (name) => ({ subscription: { endpoint: FCM + name, keys: { p256dh: 'BKey' + name, auth: 'auth' + name } } });

  const k = await ok('owner', 'GET', '/push/key');
  assert.ok(k.publicKey && k.publicKey.length > 40, 'server made its own key');
  assert.equal((await ok('owner', 'GET', '/push/key')).publicKey, k.publicKey, 'same key every time');
  const st = await ok('owner', 'GET', '/settings');
  assert.equal(st.settings.vapid, undefined, 'the private push key never goes to the app');
  assert.equal((await call('owner', 'PUT', '/settings/vapid', { value: {} })).status, 400, 'nobody can overwrite it');

  // only real push services
  const evil = await call('owner', 'POST', '/push/subscribe', { subscription: { endpoint: 'https://evil.example.com/x', keys: { p256dh: 'a', auth: 'b' } } });
  assert.equal(evil.status, 400);
  assert.equal((await call('owner', 'POST', '/push/subscribe', { subscription: { endpoint: 'http://fcm.googleapis.com/x', keys: { p256dh: 'a', auth: 'b' } } })).status, 400);

  await ok('owner', 'POST', '/push/subscribe', sub('owner1'));
  await ok('manager', 'POST', '/push/subscribe', sub('mgr1'));
  await ok('cashier', 'POST', '/push/subscribe', sub('cash1'));
  await ok('viewer', 'POST', '/push/subscribe', sub('view1'));

  // chat: everyone except the writer
  sent.length = 0;
  await ok('manager', 'POST', '/chat', { body: 'Customer is coming for 2 iPhone 11 screens' });
  await wait(300);
  const chatTo = sent.filter((x) => x.p.tag === 'chat').map((x) => x.ep).sort();
  assert.deepEqual(chatTo, ['cash1', 'owner1', 'view1']);
  assert.match(sent[0].p.title, /💬/); assert.match(sent[0].p.body, /iPhone 11/); assert.equal(sent[0].p.url, '#/chat');

  // branch alert: that branch's staff + owners, not the person who did it, not other branches
  const me = await ok('manager', 'GET', '/auth/me').catch(() => null);
  sent.length = 0;
  const { notify } = require('../src/lib');
  const mgrId = (await pool.query("SELECT u.id, u.location_id FROM push_subs s JOIN users u ON u.id = s.user_id WHERE endpoint LIKE '%mgr1'")).rows[0];
  await notify(pool, { locationId: mgrId.location_id, kind: 'transfer_in', level: 'action', title: 'Dansuleka sent you 3 items', link: '#/transfers?id=9', actorId: mgrId.id });
  await wait(400);
  const to = sent.map((x) => x.ep).sort();
  assert.ok(to.includes('owner1'), 'owner told');
  assert.ok(!to.includes('mgr1'), 'not the person who did it');
  assert.equal(sent.find((x) => x.ep === 'owner1').p.url, '#/transfers?id=9');
  void me;

  // an alert that is part of a save that gets undone is never sent
  sent.length = 0;
  const client = await pool.connect();
  try { await client.query('BEGIN'); await notify(client, { locationId: mgrId.location_id, kind: 'x', title: 'undone', actorId: null }); await client.query('ROLLBACK'); } finally { client.release(); }
  await wait(300);
  assert.equal(sent.length, 0, 'nothing sent for a cancelled save');

  // a phone that removed the app is forgotten
  await ok('manager', 'POST', '/push/subscribe', sub('gone1'));
  await ok('manager', 'POST', '/push/test');
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM push_subs WHERE endpoint LIKE '%gone1'")).rows[0].n, 0);

  // signing out on a phone: the next chat no longer reaches it; the same phone can be taken by another person
  await ok('owner', 'POST', '/push/unsubscribe', { endpoint: FCM + 'owner1' });
  await ok('cashier', 'POST', '/push/subscribe', sub('view1')); // viewer's phone now used by the cashier
  sent.length = 0;
  await ok('manager', 'POST', '/chat', { body: 'second' });
  await wait(300);
  assert.deepEqual(sent.map((x) => x.ep).sort(), ['cash1', 'view1']);
  assert.equal((await pool.query("SELECT u.username FROM push_subs s JOIN users u ON u.id = s.user_id WHERE endpoint LIKE '%view1'")).rows[0].username.length > 0, true);
});

test('two copies of the same change arriving together are saved once', async () => {
  const pid = (await pool.query('SELECT id FROM products LIMIT 1')).rows[0];
  const body = { clientId: 'race-chat-1', body: 'race test' };
  const rs = await Promise.all([1, 2, 3, 4].map(() => call('owner', 'POST', '/chat', body)));
  assert.ok(rs.every((r) => r.status < 300 || r.code === 'in_progress'), JSON.stringify(rs.map((r) => r.status)));
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE body = 'race test'")).rows[0].n, 1);
  // a failed change can be tried again with the same clientId
  const bad1 = await call('owner', 'POST', '/chat', { clientId: 'race-empty', body: '' });
  assert.equal(bad1.status, 400);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM request_log WHERE client_id = 'race-empty'")).rows[0].n, 0, 'failure is not remembered');
  const good = await call('owner', 'POST', '/chat', { clientId: 'race-empty', body: 'now ok' });
  assert.ok(good.status < 300 && !good.duplicate);
  void pid;
});

test('Android app notifications go through Firebase with the server key; a removed app is forgotten', async () => {
  const push = require('../src/push');
  push._real();
  const { generateKeyPairSync } = require('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const realFetch = global.fetch; const calls = [];
  // bad token formats are refused
  assert.equal((await call('cashier', 'POST', '/push/subscribe', { fcmToken: 'x' })).status, 400);
  assert.equal((await call('cashier', 'POST', '/push/subscribe', { fcmToken: 'abc def<script>' + 'x'.repeat(30) })).status, 400);
  const TOK = 'dGVzdC1mY20tdG9rZW4:APA91b' + 'Q'.repeat(60);
  const r = await ok('cashier', 'POST', '/push/subscribe', { fcmToken: TOK });
  assert.equal(r.android, true); assert.equal(r.ready, false, 'not ready before the key is on the server');
  // without the key nothing is sent and the test button says why
  const t0 = await call('cashier', 'POST', '/push/test');
  if (t0.status === 400) assert.match(t0.error, /Firebase/);

  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({ project_id: 'mtech-pos-test', client_email: 'svc@mtech-pos-test.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  push._real();
  global.fetch = async (url, o) => {
    const u = String(url);
    if (u.startsWith('https://oauth2.googleapis.com/token')) { calls.push({ u, body: String(o.body) }); return new Response(JSON.stringify({ access_token: 'ya29.test', expires_in: 3600 }), { status: 200 }); }
    if (u.startsWith('https://fcm.googleapis.com/v1/')) {
      const b = JSON.parse(o.body); calls.push({ u, auth: o.headers.authorization, msg: b.message });
      if (b.message.token.startsWith('gone')) return new Response(JSON.stringify({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }), { status: 404 });
      return new Response(JSON.stringify({ name: 'projects/x/messages/1' }), { status: 200 });
    }
    return realFetch(url, o);
  };
  try {
    assert.equal((await ok('cashier', 'GET', '/push/status')).android, true);
    const sent = await ok('cashier', 'POST', '/push/test');
    assert.ok(sent.sent >= 1);
    const tokenCall = calls.find((c) => c.u.includes('oauth2'));
    assert.match(tokenCall.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/);
    const m = calls.find((c) => c.u.includes('/projects/mtech-pos-test/messages:send'));
    assert.ok(m, 'sent to the right Firebase project');
    assert.equal(m.auth, 'Bearer ya29.test');
    assert.equal(m.msg.token, TOK);
    assert.equal(m.msg.android.priority, 'HIGH');
    assert.equal(m.msg.android.notification.channel_id, 'mtech_alerts');
    assert.equal(m.msg.data.url, '#/settings');
    // a phone where the app was removed is forgotten
    await ok('cashier', 'POST', '/push/subscribe', { fcmToken: 'gone' + 'Z'.repeat(40) });
    await ok('cashier', 'POST', '/push/test');
    assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM push_subs WHERE endpoint LIKE 'fcm:gone%'")).rows[0].n, 0);
    assert.equal(calls.filter((c) => c.u.includes('oauth2')).length, 1, 'Google sign-in reused, not repeated for every message');
    // signing out on the Android phone
    await ok('cashier', 'POST', '/push/unsubscribe', { endpoint: 'fcm:' + TOK });
    assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM push_subs WHERE endpoint = $1', ['fcm:' + TOK])).rows[0].n, 0);
  } finally { global.fetch = realFetch; delete process.env.FIREBASE_SERVICE_ACCOUNT; push._real(); }
});
