// Phone notifications (web push). Works when the app is closed: Chrome/Android, installed iPhone web apps, computers.
// The server makes its own key pair the first time and keeps it in settings, so nothing has to be set up on Render.
const webpush = require('web-push');
const { pool } = require('./lib');

let ready = null;
// web push for browsers, Firebase for the Android app (sub.endpoint starts with "fcm:"); swapped out only by the tests
let testSender = false;
const realSender = (sub, payload, opts) => (sub.endpoint.startsWith('fcm:') ? sendFcm(sub.endpoint.slice(4), JSON.parse(payload)) : webpush.sendNotification(sub, payload, opts));
let sender = realSender;
function keys() {
  if (!ready) {
    ready = (async () => {
      const row = (await pool.query("SELECT value FROM settings WHERE key = 'vapid'")).rows[0];
      let k = row && row.value;
      if (!k || !k.publicKey) {
        k = webpush.generateVAPIDKeys();
        await pool.query(`INSERT INTO settings (key, value) VALUES ('vapid', $1) ON CONFLICT (key) DO NOTHING`, [JSON.stringify(k)]);
        k = (await pool.query("SELECT value FROM settings WHERE key = 'vapid'")).rows[0].value; // another start may have won
      }
      webpush.setVapidDetails('https://aminuddeenimam.github.io/mtech-pos/', k.publicKey, k.privateKey);
      return k;
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// ---------- Android app: Google's Firebase Cloud Messaging ----------
// FIREBASE_SERVICE_ACCOUNT on Render = the whole service-account JSON from Firebase (private: never in the code or the app).
const jwt = require('jsonwebtoken');
let fcmCfg; let fcmToken = null; let fcmTokenUntil = 0;
function fcmAccount() {
  if (fcmCfg !== undefined) return fcmCfg;
  try {
    const a = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
    fcmCfg = a && a.client_email && a.private_key && a.project_id ? a : null;
  } catch { console.warn('FIREBASE_SERVICE_ACCOUNT is not valid JSON'); fcmCfg = null; }
  return fcmCfg;
}
const fcmReady = () => !!fcmAccount();
async function fcmAccess() {
  if (fcmToken && Date.now() < fcmTokenUntil) return fcmToken;
  const a = fcmAccount(); const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign({ iss: a.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }, a.private_key, { algorithm: 'RS256' });
  const res = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || !d.access_token) { const e = new Error('Firebase sign-in failed: ' + (d.error_description || d.error || res.status)); e.fatal = true; throw e; }
  fcmToken = d.access_token; fcmTokenUntil = Date.now() + (Number(d.expires_in || 3600) - 300) * 1000;
  return fcmToken;
}
async function sendFcm(token, p) {
  const a = fcmAccount();
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(a.project_id)}/messages:send`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + await fcmAccess() },
    body: JSON.stringify({ message: {
      token,
      notification: { title: p.title, body: p.body },
      data: { title: p.title, body: p.body, url: p.url || '', tag: p.tag || '' },
      android: { priority: 'HIGH', ttl: '86400s', notification: { channel_id: 'mtech_alerts', tag: p.tag || undefined, icon: 'ic_stat_mtech', color: '#0B1F3A', default_vibrate_timings: true } },
    } }),
  });
  if (res.ok) return;
  const d = await res.json().catch(() => ({}));
  const code = ((d.error || {}).details || []).map((x) => x.errorCode).find(Boolean) || (d.error || {}).status;
  const e = new Error('FCM ' + res.status + ' ' + (code || '')); e.statusCode = (code === 'UNREGISTERED' || (res.status === 400 && code === 'INVALID_ARGUMENT')) ? 410 : res.status;
  if (res.status === 401) fcmToken = null;
  throw e;
}

// Only the real push services may be called (stops the server being pointed at other addresses)
const PUSH_HOSTS = [/(^|\.)fcm\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/, /(^|\.)push\.api\.chromium\.org$/];
function okEndpoint(u) {
  try { const x = new URL(u); return x.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(x.hostname)); } catch { return false; }
}

// Send to these people's phones. Never throws: a failed notification must not stop a sale or a message.
async function pushTo(userIds, { title, body = '', url = '', tag = '' }) {
  try {
    const ids = [...new Set((userIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return 0;
    await keys();
    let subs = (await pool.query('SELECT s.* FROM push_subs s JOIN users u ON u.id = s.user_id WHERE u.active AND s.user_id = ANY($1)', [ids])).rows;
    if (!fcmReady() && !testSender) subs = subs.filter((x) => !x.endpoint.startsWith('fcm:')); // Android phones wait until Firebase is set up
    const payload = JSON.stringify({ title: String(title).slice(0, 120), body: String(body).slice(0, 240), url, tag });
    let sent = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 24 * 3600, urgency: 'high', timeout: 10000 });
        sent++;
        pool.query('UPDATE push_subs SET last_ok = now() WHERE id = $1', [s.id]).catch(() => {});
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await pool.query('DELETE FROM push_subs WHERE id = $1', [s.id]).catch(() => {}); // phone turned it off / app removed
        else console.warn('push failed', e.statusCode || e.message);
      }
    }));
    return sent;
  } catch (e) { console.warn('push error', e.message); return 0; }
}

// People who see a branch's notifications: that branch's staff and every owner
async function branchPeople(locationId, exceptUserId) {
  const { rows } = await pool.query(
    `SELECT id FROM users WHERE active AND (role = 'owner' OR location_id = $1) AND id <> $2`, [locationId, exceptUserId || 0]);
  return rows.map((r) => r.id);
}

// Checked once when the server starts: 'ok' (signed in to Google), 'off' (no key on Render) or 'error' (key refused)
let fcmCheck = 'off';
async function checkFcm() {
  if (!fcmReady()) { fcmCheck = process.env.FIREBASE_SERVICE_ACCOUNT ? 'error' : 'off'; if (fcmCheck === 'error') console.warn('Android notifications: FIREBASE_SERVICE_ACCOUNT is set but is not a complete service-account file'); return fcmCheck; }
  try { await fcmAccess(); fcmCheck = 'ok'; console.log(`Android notifications: connected to Firebase project ${fcmAccount().project_id}`); }
  catch (e) { fcmCheck = 'error'; console.warn('Android notifications:', e.message); }
  return fcmCheck;
}
const fcmStatus = () => fcmCheck;

module.exports = { keys, pushTo, branchPeople, okEndpoint, fcmReady, checkFcm, fcmStatus, _setSender: (fn) => { sender = fn; testSender = !!fn; },
  _real: () => { sender = realSender; testSender = false; fcmCfg = undefined; fcmToken = null; } };
