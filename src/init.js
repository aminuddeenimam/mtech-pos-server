// Runs every time the server starts. Safe to run again and again:
// - creates any missing tables
// - creates the starting locations if they are missing
// - creates the owner login ONLY when there are no users at all
//   (so a restart never resets anyone's password)
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const pool = require('./db');

const STARTING_LOCATIONS = ['M-Tech General Merchandise', 'Mujahid Comms'];

async function initDatabase() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(schema);

  for (const name of STARTING_LOCATIONS) {
    await pool.query(
      'INSERT INTO locations (name) VALUES ($1) ON CONFLICT (name) DO NOTHING',
      [name]
    );
  }

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM users');
  if (rows[0].n === 0) {
    const hash = await bcrypt.hash('changeme123', 10);
    await pool.query(
      `INSERT INTO users (name, username, password_hash, role, location_id)
       VALUES ('Muhammad', 'muhammad', $1, 'owner', NULL)`,
      [hash]
    );
    console.log('Owner account created: username "muhammad" (change the password after first login)');
  }
  console.log('Database ready.');
}

module.exports = { initDatabase };
