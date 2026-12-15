// Phone notifications: each phone/browser says yes once, then gets chat messages and branch alerts even when the app is closed.
const express = require('express');
const { pool, wrap, bad } = require('../lib');
const { keys, pushTo, okEndpoint, fcmReady } = require('../push');

const r = express.Router();

r.get('/push/key', wrap(async () => ({ publicKey: (await keys()).publicKey })));

// body: { subscription: { endpoint, keys: { p256dh, auth } } } — the phone now belongs to whoever is signed in
r.post('/push/subscribe', wrap(async (req) => {
  // the M-Tech Android app sends its Firebase address instead
  const fcm = (req.body || {}).fcmToken;
  if (fcm !== undefined) {
    if (typeof fcm !== 'string' || !/^[A-Za-z0-9_:.-]{20,4096}$/.test(fcm)) throw bad('This phone cannot get notifications');
    await pool.query(
      `INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES ($1,$2,'','')
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, created_at = now()`, [req.user.userId, 'fcm:' + fcm]);
    return { ok: true, android: true, ready: fcmReady() };
  }
  const s = (req.body || {}).subscription || {};
  const endpoint = String(s.endpoint || ''); const k = s.keys || {};
  if (!okEndpoint(endpoint) || endpoint.length > 1000) throw bad('This phone cannot get notifications');
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) throw bad('This phone cannot get notifications');
  await pool.query(
    `INSERT INTO push_subs (user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, created_at = now()`,
    [req.user.userId, endpoint, k.p256dh, k.auth]);
  const n = (await pool.query('SELECT COUNT(*)::int AS n FROM push_subs WHERE user_id = $1', [req.user.userId])).rows[0].n;
  return { ok: true, devices: n };
}));

// Signing out or turning it off on this phone
r.post('/push/unsubscribe', wrap(async (req) => {
  const endpoint = String((req.body || {}).endpoint || '');
  if (endpoint) await pool.query('DELETE FROM push_subs WHERE endpoint = $1 AND user_id = $2', [endpoint, req.user.userId]);
  return { ok: true };
}));

r.get('/push/status', wrap(async (req) => ({
  devices: (await pool.query('SELECT COUNT(*)::int AS n FROM push_subs WHERE user_id = $1', [req.user.userId])).rows[0].n,
  android: fcmReady(), // false until FIREBASE_SERVICE_ACCOUNT is set on the server
})));

r.post('/push/test', wrap(async (req) => {
  const sent = await pushTo([req.user.userId], { title: 'M-Tech POS', body: 'Notifications are working on this phone ✅', url: '#/settings', tag: 'test' });
  if (!sent) throw bad(!fcmReady() && (await pool.query("SELECT 1 FROM push_subs WHERE user_id = $1 AND endpoint LIKE 'fcm:%'", [req.user.userId])).rows.length
    ? 'This phone is ready, but the server is not connected to Firebase yet (FIREBASE_SERVICE_ACCOUNT on Render).'
    : 'No phone of yours is set up for notifications yet');
  return { sent };
}));

module.exports = r;
