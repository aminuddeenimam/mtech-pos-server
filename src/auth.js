// SIGN-IN SECURITY
// - Every sign-in is a server-side session (16 hours at most). Each request is checked against the database
//   (cached for a few seconds), so signing out, switching a person off, changing their role or password
//   ends their access immediately — a copied token is useless after that.
// - The role and branch always come from the database, never from the token.
// - Passwords: at least 8 characters, not common, not the username; bcrypt cost 12.
// - People whose password was set by someone else (new staff, reset, the default owner password) must choose
//   their own before they can do anything else — enforced here, not only in the app.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { pool } = require('./lib');

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error('JWT_SECRET environment variable is required');
if (JWT_SECRET.length < 32) console.warn('SECURITY WARNING: JWT_SECRET is short — use at least 32 random characters in the server settings.');

const SESSION_HOURS = 16; // one shop day; the app also forgets the sign-in when it is closed
const BCRYPT_COST = 12;

const COMMON = new Set(['12345678', '123456789', '1234567890', '87654321', 'password', 'password1', 'password123', 'passw0rd', 'qwerty123', 'qwertyui',
  'abcd1234', 'abc12345', '11111111', '00000000', '12341234', 'iloveyou', 'admin123', 'welcome1', 'changeme', 'changeme123', 'letmein1', 'mtech123', 'mtechpos', 'm-tech123']);
function passwordProblem(pw, username = '') {
  const p = String(pw || '');
  if (p.length < 8) return 'The password must be at least 8 characters';
  if (p.length > 128) return 'The password is too long';
  if (COMMON.has(p.toLowerCase())) return 'That password is too easy to guess — choose another';
  if (/^(.)\1+$/.test(p)) return 'That password is too easy to guess — choose another';
  if (username && p.toLowerCase().includes(String(username).toLowerCase())) return 'The password must not contain the username';
  if (!/[a-zA-Z]/.test(p) || !/[0-9]/.test(p)) return 'Use letters and numbers in the password';
  return null;
}

function signToken(sessionId, userId) {
  return jwt.sign({ sid: sessionId, uid: userId }, JWT_SECRET, { algorithm: 'HS256', expiresIn: `${SESSION_HOURS}h` });
}

async function createSession(db, user, req) {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO sessions (id, user_id, expires_at, ip, user_agent) VALUES ($1,$2, now() + ($3 || ' hours')::interval, $4, $5)`,
    [id, user.id, String(SESSION_HOURS), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 200)]
  );
  return signToken(id, user.id);
}

// short cache so every request does not hit the database; revocations clear it at once
const cache = new Map(); // sid -> { at, row }
const CACHE_MS = 15000;
function forget(sid) { if (sid) cache.delete(sid); else cache.clear(); }

async function revokeSessions(db, userId, { except } = {}) {
  await db.query('UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR id <> $2)', [userId, except || null]);
  for (const [sid, v] of cache) if (v.row && v.row.user_id === userId && sid !== except) cache.delete(sid);
}

const clientIp = (req) => String(req.ip || (req.socket && req.socket.remoteAddress) || '').slice(0, 64);

// Only these are allowed until someone who must change their password has done so
const MUST_CHANGE_OK = new Set(['/auth/me', '/auth/change-password', '/auth/logout', '/auth/logout-all']);

async function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Please sign in' });
  let payload;
  try { payload = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }); } catch {
    return res.status(401).json({ error: 'Your sign-in has expired, please sign in again' });
  }
  if (!payload.sid) return res.status(401).json({ error: 'Please sign in again' }); // tokens from before sessions
  try {
    let hit = cache.get(payload.sid);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
      const { rows } = await pool.query(
        `SELECT s.id, s.user_id, s.expires_at, s.revoked_at, s.last_seen_at, u.role, u.location_id, u.name, u.active, u.must_change_password
         FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = $1`, [payload.sid]);
      hit = { at: Date.now(), row: rows[0] || null };
      cache.set(payload.sid, hit);
      if (cache.size > 5000) cache.clear();
      if (hit.row && !hit.row.revoked_at && Date.now() - new Date(hit.row.last_seen_at).getTime() > 5 * 60 * 1000) {
        pool.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [payload.sid]).catch(() => {});
      }
    }
    const s = hit.row;
    if (!s || s.revoked_at || new Date(s.expires_at) < new Date() || s.user_id !== payload.uid) {
      return res.status(401).json({ error: 'You were signed out, please sign in again' });
    }
    if (!s.active) return res.status(401).json({ error: 'This account has been switched off' });
    req.user = { userId: s.user_id, role: s.role, locationId: s.location_id, name: s.name, sid: s.id, mustChange: s.must_change_password };
    if (s.must_change_password && !MUST_CHANGE_OK.has(req.path)) {
      return res.status(403).json({ error: 'Choose your own password first', code: 'MUST_CHANGE_PASSWORD' });
    }
    return next();
  } catch (e) {
    console.error('auth check failed', e.message);
    return res.status(503).json({ error: 'Could not check your sign-in, try again' });
  }
}

module.exports = { signToken, createSession, revokeSessions, forget, authMiddleware, passwordProblem, clientIp, BCRYPT_COST, SESSION_HOURS };
