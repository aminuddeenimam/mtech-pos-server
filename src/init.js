// Runs every time the server starts. Safe to run again and again:
// - creates any missing tables / columns
// - removes the old v1 tables, but only when they are empty
// - creates the branches if missing
// - creates the owner login ONLY when there are no users at all
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const pool = require('./db');

const BRANCHES = [
  ['M-Tech Main Branch', 'MAIN'],
  ['M-Tech Al-Madina Plaza', 'AMP'],
  ['M-Tech Dansuleka', 'DSK'],
  ['M-Tech Store', 'STR'],
  ['Mujahid Comms', 'MJC'],
];

const DEFAULT_SETTINGS = {
  business: {
    name: 'M-Tech General Merchandise',
    legalName: 'Muhammad M-Tech Mobile Parts Hub',
    phone: '09026272813',
    address: '', // company-wide; each branch has its own address for its receipts
    tiktok: '@Muhammad_mtech',
    currency: '₦',
  },
  receipt: {
    footer: 'Thank you for your patronage!',
    showLogo: true,
  },
  sales: {
    cashierMaxDiscountPct: 10,       // cashiers can't give more than this without a manager
    allowNegativeStock: true,        // offline sales may oversell; it is flagged in reports
    loyaltyPointsPer1000: 1,         // 1 point per ₦1,000 spent (0 = off)
    markupCeoSharePct: 20,           // the CEO's percentage of each branch's mark-up (selling above the owner's price)
  },
};

async function dropIfEmpty(table) {
  const { rows } = await pool.query('SELECT to_regclass($1) AS t', [table]);
  if (!rows[0].t) return;
  const c = await pool.query(`SELECT COUNT(*)::int AS n FROM ${table}`);
  if (c.rows[0].n === 0) {
    await pool.query(`DROP TABLE ${table} CASCADE`);
    console.log(`Removed empty old table: ${table}`);
  } else {
    console.log(`Kept old table ${table} (${c.rows[0].n} rows) — migrate it before removing`);
  }
}

async function initDatabase() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);

  // Old v1 tables, replaced by products/stock/sales_v2/stock_movements
  for (const t of ['stock_adjustments', 'sale_lines', 'sales', 'items']) await dropIfEmpty(t);

  // The first setup named the main shop "M-Tech General Merchandise"
  await pool.query(
    `UPDATE locations SET name = 'M-Tech Main Branch'
     WHERE name = 'M-Tech General Merchandise'
       AND NOT EXISTS (SELECT 1 FROM locations WHERE name = 'M-Tech Main Branch')`
  );
  for (const [name, code] of BRANCHES) {
    await pool.query(
      `INSERT INTO locations (name, code) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET code = COALESCE(locations.code, EXCLUDED.code)`,
      [name, code]
    );
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    await pool.query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [key, JSON.stringify(value)]
    );
  }

  // CEO share of mark-up was added later: give existing shops the 20% the owner asked for (once; owner can change it after)
  await pool.query(`UPDATE settings SET value = (value - 'markupStaffSharePct') || '{"markupCeoSharePct": 20}'::jsonb
    WHERE key = 'sales' AND NOT (value ? 'markupCeoSharePct')`);

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n === 0) {
    const hash = await bcrypt.hash('changeme123', 12);
    await pool.query(
      `INSERT INTO users (name, username, password_hash, role, location_id, must_change_password)
       VALUES ('Muhammad', 'muhammad', $1, 'owner', NULL, true)`, // the starting password must be changed at first sign-in
      [hash]
    );
    console.log('Owner account created: username "muhammad" (change the password after first login)');
  }
  // anyone still using the starting password must choose a new one (enforced by the server)
  for (const u of (await pool.query('SELECT id, password_hash FROM users WHERE NOT must_change_password')).rows) {
    if (await bcrypt.compare('changeme123', u.password_hash)) await pool.query('UPDATE users SET must_change_password = true WHERE id = $1', [u.id]);
  }
  console.log('Database ready.');
}

module.exports = { initDatabase, DEFAULT_SETTINGS };
