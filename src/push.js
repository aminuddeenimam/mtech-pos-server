// Phone notifications (web push). Works when the app is closed: Chrome/Android, installed iPhone web apps, computers.
// The server makes its own key pair the first time and keeps it in settings, so nothing has to be set up on Render.
const webpush = require('web-push');
const { pool } = require('./lib');

let ready = null;
let sender = (...a) => webpush.sendNotification(...a); // swapped out only by the tests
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
    const subs = (await pool.query('SELECT s.* FROM push_subs s JOIN users u ON u.id = s.user_id WHERE u.active AND s.user_id = ANY($1)', [ids])).rows;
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

module.exports = { keys, pushTo, branchPeople, okEndpoint, _setSender: (fn) => { sender = fn; } };
