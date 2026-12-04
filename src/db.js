const { Pool } = require('pg');

// Use SSL for any database that is not on this same machine.
// Neon, Render and other hosted Postgres providers all require SSL.
const url = process.env.DATABASE_URL || '';
const isLocal = !url || /@(localhost|127\.0\.0\.1|\[::1\])(:|\/)/.test(url);

const pool = new Pool({
  connectionString: url || undefined,
  ssl: isLocal ? false : { rejectUnauthorized: false },
});

module.exports = pool;
