-- M-Tech POS v2 — PostgreSQL schema
-- Safe to run on every start: everything is CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS.
-- Money is NUMERIC(14,2) in Naira. Quantities are INTEGER.

-- ---------- Branches ----------
CREATE TABLE IF NOT EXISTS locations (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE locations ADD COLUMN IF NOT EXISTS code TEXT;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS address TEXT DEFAULT '';
ALTER TABLE locations ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT '';
ALTER TABLE locations ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE locations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- ---------- Staff ----------
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL,
  location_id INTEGER REFERENCES locations(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
UPDATE users SET role = 'cashier' WHERE role = 'staff';
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('owner', 'manager', 'cashier', 'viewer'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- ---------- Suppliers ----------
CREATE TABLE IF NOT EXISTS suppliers (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  name TEXT NOT NULL,
  contact_person TEXT DEFAULT '',
  phone TEXT DEFAULT '',
  email TEXT DEFAULT '',
  address TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);

-- ---------- Products (one catalogue shared by every branch) ----------
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  name TEXT NOT NULL,
  sku TEXT DEFAULT '',
  barcode TEXT,
  category TEXT NOT NULL DEFAULT 'Uncategorized',
  brand TEXT DEFAULT '',
  compatibility TEXT DEFAULT '',          -- e.g. "iPhone 11 / 11 Pro"
  unit TEXT NOT NULL DEFAULT 'pcs',
  cost_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  retail_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  wholesale_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  wholesale_min_qty INTEGER NOT NULL DEFAULT 0, -- 0 = wholesale price only for wholesale customers
  track_stock BOOLEAN NOT NULL DEFAULT true,  -- false for services (e.g. screen fixing)
  supplier_id INTEGER REFERENCES suppliers(id),
  image_url TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode) WHERE barcode IS NOT NULL AND barcode <> '' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_products_updated ON products(updated_at);

-- Stock on hand per product per branch
CREATE TABLE IF NOT EXISTS stock (
  product_id INTEGER NOT NULL REFERENCES products(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  qty INTEGER NOT NULL DEFAULT 0,
  reorder_point INTEGER NOT NULL DEFAULT 3,   -- warn when qty <= this
  reorder_qty INTEGER NOT NULL DEFAULT 0,     -- suggested amount to buy (0 = top up to 2x reorder point)
  shelf TEXT DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (product_id, location_id)
);
CREATE INDEX IF NOT EXISTS idx_stock_updated ON stock(updated_at);

-- Every change to stock, with the reason. Stock history and audits come from here.
CREATE TABLE IF NOT EXISTS stock_movements (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  qty_change INTEGER NOT NULL,
  qty_after INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('opening','sale','void','return','receive','transfer_out','transfer_in','count','damage','correction','restock')),
  unit_cost NUMERIC(14,2),
  ref_type TEXT,
  ref_id INTEGER,
  note TEXT DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mov_product ON stock_movements(product_id, location_id, timestamp);

-- ---------- Customers ----------
CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  name TEXT NOT NULL,
  phone TEXT DEFAULT '',
  email TEXT DEFAULT '',
  address TEXT DEFAULT '',
  business_name TEXT DEFAULT '',
  type TEXT NOT NULL DEFAULT 'retail' CHECK (type IN ('retail','wholesale')),
  credit_limit NUMERIC(14,2) NOT NULL DEFAULT 0,   -- 0 = no limit
  discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0,    -- automatic discount for this customer
  balance NUMERIC(14,2) NOT NULL DEFAULT 0,        -- what they owe us (positive) or credit (negative)
  loyalty_points INTEGER NOT NULL DEFAULT 0,
  notes TEXT DEFAULT '',
  location_id INTEGER REFERENCES locations(id),    -- branch that created them
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_customers_updated ON customers(updated_at);

-- Every change to what a customer owes: + they owe more, - they owe less
CREATE TABLE IF NOT EXISTS customer_ledger (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  location_id INTEGER REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  type TEXT NOT NULL CHECK (type IN ('credit_sale','payment','return','void','adjustment')),
  ref TEXT DEFAULT '',
  amount NUMERIC(14,2) NOT NULL,
  balance_after NUMERIC(14,2) NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ledger_customer ON customer_ledger(customer_id, timestamp);

-- ---------- Sales ----------
CREATE TABLE IF NOT EXISTS sales_v2 (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE NOT NULL,
  receipt_no TEXT NOT NULL,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  customer_id INTEGER REFERENCES customers(id),
  customer_name TEXT DEFAULT '',
  customer_phone TEXT DEFAULT '',
  price_level TEXT NOT NULL DEFAULT 'retail' CHECK (price_level IN ('retail','wholesale')),
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','voided','layaway')),
  subtotal NUMERIC(14,2) NOT NULL DEFAULT 0,
  discount_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  total NUMERIC(14,2) NOT NULL DEFAULT 0,
  paid NUMERIC(14,2) NOT NULL DEFAULT 0,
  balance_due NUMERIC(14,2) NOT NULL DEFAULT 0,     -- left on credit (debt)
  change_given NUMERIC(14,2) NOT NULL DEFAULT 0,
  cost_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  refunded_total NUMERIC(14,2) NOT NULL DEFAULT 0,
  note TEXT DEFAULT '',
  void_reason TEXT DEFAULT '',
  voided_at TIMESTAMPTZ,
  voided_by INTEGER REFERENCES users(id),
  cash_session_id INTEGER,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sales_loc_time ON sales_v2(location_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_sales_customer ON sales_v2(customer_id);
CREATE INDEX IF NOT EXISTS idx_sales_updated ON sales_v2(updated_at);

CREATE TABLE IF NOT EXISTS sale_lines_v2 (
  id SERIAL PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales_v2(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price NUMERIC(14,2) NOT NULL,
  discount NUMERIC(14,2) NOT NULL DEFAULT 0,        -- total discount on this line
  line_total NUMERIC(14,2) NOT NULL,
  cost_price NUMERIC(14,2) NOT NULL DEFAULT 0,      -- snapshot, for profit
  returned_qty INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE sale_lines_v2 ADD COLUMN IF NOT EXISTS list_price NUMERIC(14,2);      -- owner's set price (retail or wholesale, per the sale) at the time
ALTER TABLE sale_lines_v2 ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC(14,2); -- wholesale price at the time
CREATE INDEX IF NOT EXISTS idx_sale_lines_sale ON sale_lines_v2(sale_id);
CREATE INDEX IF NOT EXISTS idx_sale_lines_product ON sale_lines_v2(product_id);

-- Money in and out: sale payments, debt repayments, refunds, layaway deposits
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  customer_id INTEGER REFERENCES customers(id),
  sale_id INTEGER REFERENCES sales_v2(id),
  kind TEXT NOT NULL CHECK (kind IN ('sale','debt','refund','deposit')),
  method TEXT NOT NULL CHECK (method IN ('cash','transfer','pos','other')),
  amount NUMERIC(14,2) NOT NULL,                    -- negative for refunds
  reference TEXT DEFAULT '',
  note TEXT DEFAULT '',
  cash_session_id INTEGER,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_loc_time ON payments(location_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);

-- ---------- Returns ----------
CREATE TABLE IF NOT EXISTS returns (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  return_no TEXT NOT NULL,
  sale_id INTEGER NOT NULL REFERENCES sales_v2(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  customer_id INTEGER REFERENCES customers(id),
  amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  refund_method TEXT NOT NULL CHECK (refund_method IN ('cash','transfer','pos','account')),
  restock BOOLEAN NOT NULL DEFAULT true,
  reason TEXT DEFAULT '',
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS return_lines (
  id SERIAL PRIMARY KEY,
  return_id INTEGER NOT NULL REFERENCES returns(id) ON DELETE CASCADE,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines_v2(id),
  product_id INTEGER REFERENCES products(id),
  qty INTEGER NOT NULL,
  amount NUMERIC(14,2) NOT NULL
);

-- ---------- Purchasing ----------
CREATE TABLE IF NOT EXISTS purchase_orders (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  po_no TEXT NOT NULL,
  supplier_id INTEGER REFERENCES suppliers(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'ordered' CHECK (status IN ('draft','ordered','partial','received','cancelled')),
  expected_date DATE,
  note TEXT DEFAULT '',
  total_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS po_lines (
  id SERIAL PRIMARY KEY,
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  qty_ordered INTEGER NOT NULL,
  qty_received INTEGER NOT NULL DEFAULT 0,
  unit_cost NUMERIC(14,2) NOT NULL DEFAULT 0
);

-- ---------- Transfers between branches ----------
CREATE TABLE IF NOT EXISTS transfers (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  transfer_no TEXT NOT NULL,
  from_location_id INTEGER NOT NULL REFERENCES locations(id),
  to_location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  received_by INTEGER REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','received','cancelled')),
  note TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS transfer_lines (
  id SERIAL PRIMARY KEY,
  transfer_id INTEGER NOT NULL REFERENCES transfers(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  qty INTEGER NOT NULL
);

ALTER TABLE transfer_lines ADD COLUMN IF NOT EXISTS unit_price NUMERIC(14,2);
ALTER TABLE transfers ADD COLUMN IF NOT EXISTS price_mode TEXT NOT NULL DEFAULT 'owner';

-- ---------- Stock take (physical count vs. what the system says) ----------
CREATE TABLE IF NOT EXISTS stock_takes (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  take_no TEXT NOT NULL,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  title TEXT NOT NULL DEFAULT 'Stock take',
  scope_category TEXT,                       -- NULL = every product
  status TEXT NOT NULL DEFAULT 'counting' CHECK (status IN ('counting','applied','cancelled')),
  started_by INTEGER REFERENCES users(id),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_by INTEGER REFERENCES users(id),
  applied_at TIMESTAMPTZ,
  note TEXT DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS stock_take_lines (
  id SERIAL PRIMARY KEY,
  stock_take_id INTEGER NOT NULL REFERENCES stock_takes(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  expected_qty INTEGER,                      -- system qty, fixed when the take is applied
  counted_qty INTEGER,                       -- NULL = not counted yet
  unit_cost NUMERIC(14,2) NOT NULL DEFAULT 0,
  counted_by INTEGER REFERENCES users(id),
  counted_at TIMESTAMPTZ,
  note TEXT DEFAULT '',
  UNIQUE (stock_take_id, product_id)
);

-- ---------- Till / end of day ----------
CREATE TABLE IF NOT EXISTS cash_sessions (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  opened_by INTEGER REFERENCES users(id),
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  opening_float NUMERIC(14,2) NOT NULL DEFAULT 0,
  closed_by INTEGER REFERENCES users(id),
  closed_at TIMESTAMPTZ,
  expected_cash NUMERIC(14,2),
  counted_cash NUMERIC(14,2),
  difference NUMERIC(14,2),
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_open_session ON cash_sessions(location_id) WHERE status = 'open';

-- ---------- Expenses (for real profit) ----------
CREATE TABLE IF NOT EXISTS expenses (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  category TEXT NOT NULL DEFAULT 'General',
  amount NUMERIC(14,2) NOT NULL,
  method TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','transfer','pos','other')),
  note TEXT DEFAULT '',
  cash_session_id INTEGER,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'expense';
ALTER TABLE expenses DROP CONSTRAINT IF EXISTS expenses_kind_check;
ALTER TABLE expenses ADD CONSTRAINT expenses_kind_check CHECK (kind IN ('expense','boss','remittance'));
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS reference TEXT DEFAULT '';
-- Photos (proof of payment to the boss, receipts). Kept apart so lists stay light.
CREATE TABLE IF NOT EXISTS attachments (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  mime TEXT NOT NULL,
  data TEXT NOT NULL,           -- data URL (compressed JPEG from the app)
  bytes INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS attachment_id INTEGER REFERENCES attachments(id);

-- ---------- Settings ----------
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- Who did what ----------
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  location_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  detail JSONB,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_time ON audit_log(timestamp);

-- Each branch's own selling price per item (incl. its mark-up). NULL = sell at the owner's price.
-- Private to the branch: the owner and other branches never receive it.
ALTER TABLE stock ADD COLUMN IF NOT EXISTS sell_price NUMERIC(14,2);

-- ===== Invoice edits, faulty items =====
-- new stock movement / ledger reasons
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check CHECK (reason IN
  ('opening','sale','void','return','receive','transfer_out','transfer_in','count','damage','correction','restock','edit','replace','repaired','owner_take'));
ALTER TABLE customer_ledger DROP CONSTRAINT IF EXISTS customer_ledger_type_check;
ALTER TABLE customer_ledger ADD CONSTRAINT customer_ledger_type_check CHECK (type IN ('credit_sale','payment','return','void','adjustment','edit'));

ALTER TABLE sales_v2 ADD COLUMN IF NOT EXISTS edit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales_v2 ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;

-- History of every change made to an invoice after the sale (edit / faulty swap)
CREATE TABLE IF NOT EXISTS sale_edits (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  sale_id INTEGER NOT NULL REFERENCES sales_v2(id) ON DELETE CASCADE,
  location_id INTEGER REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL DEFAULT 'edit' CHECK (kind IN ('edit','replace')),
  reason TEXT DEFAULT '',
  before JSONB,
  after JSONB,
  difference NUMERIC(14,2) NOT NULL DEFAULT 0,       -- + collected from customer, − given back
  settle_method TEXT DEFAULT '',
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sale_edits_sale ON sale_edits(sale_id);

-- Faulty / damaged items that came back (returns, edits, warranty swaps) or broke in the shop.
-- Kept out of sellable stock until sent back to the supplier, written off, or repaired (back to stock).
CREATE TABLE IF NOT EXISTS damaged_items (
  id SERIAL PRIMARY KEY,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  cost_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  source TEXT NOT NULL CHECK (source IN ('return','edit','replace','shop')),
  ref TEXT DEFAULT '',
  sale_id INTEGER REFERENCES sales_v2(id) ON DELETE SET NULL,
  reason TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held','supplier','written_off','repaired')),
  status_note TEXT DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS damaged_items_loc ON damaged_items(location_id, status);
ALTER TABLE return_lines ADD COLUMN IF NOT EXISTS to_stock BOOLEAN NOT NULL DEFAULT true;

-- ===== Item requests between branches, and notifications =====
CREATE TABLE IF NOT EXISTS item_requests (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  request_no TEXT NOT NULL,
  from_location_id INTEGER NOT NULL REFERENCES locations(id),   -- the branch that needs the items
  to_location_id INTEGER NOT NULL REFERENCES locations(id),     -- the branch asked to send them
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','sent','declined','cancelled','received')),
  note TEXT DEFAULT '',
  response_note TEXT DEFAULT '',
  transfer_id INTEGER REFERENCES transfers(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id),
  responded_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS item_request_lines (
  id SERIAL PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES item_requests(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0)
);
CREATE INDEX IF NOT EXISTS item_requests_to ON item_requests(to_location_id, status);
CREATE INDEX IF NOT EXISTS item_requests_from ON item_requests(from_location_id, status);

-- level 'action' = someone at that branch must do something (red dot) until done_at is set;
-- level 'info' = a message (blue dot) until read
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  location_id INTEGER REFERENCES locations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'info' CHECK (level IN ('action','info')),
  title TEXT NOT NULL,
  body TEXT DEFAULT '',
  link TEXT DEFAULT '',
  ref_type TEXT DEFAULT '',
  ref_id INTEGER,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  done_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_loc ON notifications(location_id, id DESC);
CREATE TABLE IF NOT EXISTS notification_reads (
  notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (notification_id, user_id)
);

-- ===== Automatic backups (kept on the server, compressed) =====
CREATE TABLE IF NOT EXISTS backups (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('daily','reset','manual')),
  note TEXT DEFAULT '',
  counts JSONB,
  bytes INTEGER NOT NULL DEFAULT 0,
  data BYTEA NOT NULL,                 -- gzip of the same JSON as "Download backup"
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS backups_kind ON backups(kind, created_at DESC);

-- ===== Security: server-side sessions, sign-in attempts, forced password change =====
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,                         -- random, unguessable
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  ip TEXT DEFAULT '',
  user_agent TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS login_attempts (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  ok BOOLEAN NOT NULL,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS login_attempts_user ON login_attempts(username, at);
CREATE INDEX IF NOT EXISTS login_attempts_ip ON login_attempts(ip, at);

-- Staff chat: one room for all branches
CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  location_id INTEGER REFERENCES locations(id),
  body TEXT NOT NULL CHECK (char_length(body) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS chat_messages_created_idx ON chat_messages (created_at);
CREATE TABLE IF NOT EXISTS chat_reads (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Stock-take money: where the value of missing / extra items goes (kept apart from customer debts and the till)
CREATE TABLE IF NOT EXISTS stock_take_settlements (
  id SERIAL PRIMARY KEY,
  stock_take_id INTEGER NOT NULL REFERENCES stock_takes(id),
  location_id INTEGER NOT NULL REFERENCES locations(id),
  kind TEXT NOT NULL CHECK (kind IN ('short','over')),
  treatment TEXT NOT NULL CHECK (treatment IN ('loss','gain','charge','offset','separate')),
  value NUMERIC(14,2) NOT NULL,              -- value found by the count
  amount NUMERIC(14,2) NOT NULL,             -- amount this record is about (to be paid, held, written off...)
  person_id INTEGER REFERENCES users(id),    -- who must pay (treatment = charge)
  paid NUMERIC(14,2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('open','closed')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS stock_take_settlements_open_idx ON stock_take_settlements (status, location_id);
CREATE TABLE IF NOT EXISTS stock_take_settlement_payments (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  settlement_id INTEGER NOT NULL REFERENCES stock_take_settlements(id),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT NOT NULL DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Mark-up cash-outs: money taken out of a branch's earned mark-up, for the owner (CEO share) or for the shop (occupant)
CREATE TABLE IF NOT EXISTS markup_payouts (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  party TEXT NOT NULL CHECK (party IN ('owner','branch')),
  amount NUMERIC(14,2) NOT NULL CHECK (amount > 0),
  method TEXT NOT NULL DEFAULT 'cash',
  note TEXT NOT NULL DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  deleted_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS markup_payouts_loc_idx ON markup_payouts (location_id, timestamp);

-- Faulty items: "good" = it was not faulty after all (a good return), back in stock; records can be edited or removed
ALTER TABLE damaged_items DROP CONSTRAINT IF EXISTS damaged_items_status_check;
ALTER TABLE damaged_items ADD CONSTRAINT damaged_items_status_check CHECK (status IN ('held','supplier','written_off','repaired','good'));
ALTER TABLE damaged_items ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE damaged_items ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id);

-- Profile picture (each person sets their own; small JPEG data URL) — used in chat and on staff ID cards
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_at TIMESTAMPTZ;

-- Sent-twice protection: a change sent again with the same clientId (e.g. after a dropped connection while
-- sending work saved offline) gets the first answer back instead of being done twice.
CREATE TABLE IF NOT EXISTS request_log (
  user_id INTEGER NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  client_id TEXT NOT NULL,
  status INTEGER NOT NULL,
  response JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, method, path, client_id)
);
CREATE INDEX IF NOT EXISTS request_log_created_idx ON request_log (created_at);

-- ===== Phone notifications (web push): one row per phone/browser that said yes =====
CREATE TABLE IF NOT EXISTS push_subs (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_ok TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS push_subs_user ON push_subs(user_id);

-- ===== Items issued to the boss (owner's drawings of stock): not a sale, not a loss =====
-- Staff record it at the branch (stock goes down at once); the owner confirms or rejects (rejected = stock put back).
CREATE TABLE IF NOT EXISTS boss_collections (
  id SERIAL PRIMARY KEY,
  client_id TEXT UNIQUE,
  doc_no TEXT NOT NULL,
  location_id INTEGER NOT NULL REFERENCES locations(id),
  user_id INTEGER REFERENCES users(id),
  purpose TEXT NOT NULL DEFAULT 'personal' CHECK (purpose IN ('personal','gift','resell','pay_later','other')),
  note TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected')),
  total_value NUMERIC(14,2) NOT NULL DEFAULT 0,   -- at the owner's price (what the branch is answerable for)
  total_cost NUMERIC(14,2) NOT NULL DEFAULT 0,    -- at cost (the accountant's drawings figure)
  decided_by INTEGER REFERENCES users(id),
  decided_at TIMESTAMPTZ,
  decide_note TEXT DEFAULT '',
  timestamp TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS boss_collections_loc ON boss_collections(location_id, timestamp);
CREATE TABLE IF NOT EXISTS boss_collection_lines (
  id SERIAL PRIMARY KEY,
  collection_id INTEGER NOT NULL REFERENCES boss_collections(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  unit_price NUMERIC(14,2) NOT NULL DEFAULT 0,
  unit_cost NUMERIC(14,2) NOT NULL DEFAULT 0
);
