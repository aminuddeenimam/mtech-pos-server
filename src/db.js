const { Pool } = require('pg');

// Use SSL for any database that is not on this same machine.
// Neon, Render and other hosted Postgres providers all require SSL.
// Pull the real postgres:// address out of whatever was pasted, so quotes,
// a "DATABASE_URL=" prefix or a "psql" command around it do not break it.
const raw = process.env.DATABASE_URL || '';
const found = raw.match(/postgres(?:ql)?:\/\/[^\s'"`]+/);
const url = found ? found[0] : raw.trim();
const isLocal = !url || /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(url);

const pool = new Pool({
  connectionString: url || undefined,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

module.exports = pool;
