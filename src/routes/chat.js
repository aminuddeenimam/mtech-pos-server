// Staff chat: one "All branches" room for everyone at M-Tech.
// Messages are plain text (shown escaped in the app), at most 1000 characters; the owner can remove any message,
// everyone else only their own. Read position is kept per person so the app can show an unread dot.
const express = require('express');
const { pool, wrap, bad, notFound, forbidden, audit } = require('../lib');

const r = express.Router();
const MAX = 1000;
const SELECT = `SELECT m.id, m.client_id, m.user_id, m.body, m.created_at, m.deleted_at,
    u.name AS user_name, u.role AS user_role, u.photo_at AS user_photo_at, (u.photo IS NOT NULL) AS user_has_photo, l.name AS location_name
  FROM chat_messages m JOIN users u ON u.id = m.user_id LEFT JOIN locations l ON l.id = m.location_id`;
const view = (m) => (m.deleted_at ? { ...m, body: '' } : m);

async function unreadFor(userId) {
  return (await pool.query(
    `SELECT COUNT(*)::int AS n FROM chat_messages m
     WHERE m.deleted_at IS NULL AND m.user_id <> $1
       AND m.id > COALESCE((SELECT last_read_id FROM chat_reads WHERE user_id = $1), 0)
       AND m.created_at > now() - interval '30 days'`, [userId])).rows[0].n;
}

// newest unread message from someone else (for the pop-up)
async function latestFor(userId) {
  return (await pool.query(`${SELECT} WHERE m.deleted_at IS NULL AND m.user_id <> $1
      AND m.id > COALESCE((SELECT last_read_id FROM chat_reads WHERE user_id = $1), 0)
      AND m.created_at > now() - interval '30 days' ORDER BY m.id DESC LIMIT 1`, [userId])).rows[0] || null;
}

// GET /chat?after=ID (newer, for polling) or ?before=ID (older, for scrolling up); newest 60 by default
r.get('/chat', wrap(async (req) => {
  const after = Number(req.query.after) || 0; const before = Number(req.query.before) || 0;
  let rows;
  if (after) rows = (await pool.query(`${SELECT} WHERE m.id > $1 ORDER BY m.id LIMIT 200`, [after])).rows;
  else {
    rows = (await pool.query(`${SELECT} ${before ? 'WHERE m.id < $1' : ''} ORDER BY m.id DESC LIMIT 60`, before ? [before] : [])).rows.reverse();
  }
  // messages removed since the device last looked (so they disappear on every screen)
  const since = Number(req.query.since) || 0;
  const removed = since ? (await pool.query('SELECT id FROM chat_messages WHERE deleted_at > to_timestamp($1 / 1000.0)', [since])).rows.map((x) => x.id) : [];
  const lastRead = (await pool.query('SELECT last_read_id FROM chat_reads WHERE user_id = $1', [req.user.userId])).rows[0];
  return { messages: rows.map(view), removed, lastReadId: lastRead ? Number(lastRead.last_read_id) : 0, unread: await unreadFor(req.user.userId), now: Date.now() };
}));

r.get('/chat/unread', wrap(async (req) => ({ unread: await unreadFor(req.user.userId), latest: await latestFor(req.user.userId) })));

r.post('/chat', wrap(async (req) => {
  const b = req.body || {};
  const body = String(b.body == null ? '' : b.body).replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (!body) throw bad('Write a message');
  if (body.length > MAX) throw bad(`A message can be at most ${MAX} characters`);
  const clientId = b.clientId ? String(b.clientId).slice(0, 64) : null;
  // no flooding: at most 20 messages a minute per person
  const recent = (await pool.query("SELECT COUNT(*)::int AS n FROM chat_messages WHERE user_id = $1 AND created_at > now() - interval '1 minute'", [req.user.userId])).rows[0].n;
  if (recent >= 20) throw bad('You are sending messages too fast. Wait a minute.');
  const ins = await pool.query(
    `INSERT INTO chat_messages (client_id, user_id, location_id, body) VALUES ($1,$2,$3,$4)
     ON CONFLICT (client_id) DO NOTHING RETURNING id`, [clientId, req.user.userId, req.user.locationId || null, body]);
  const id = ins.rows[0] ? ins.rows[0].id : (await pool.query('SELECT id FROM chat_messages WHERE client_id = $1', [clientId])).rows[0].id;
  if (ins.rows[0]) { // a new message (not a resend): tell everyone else's phone
    const others = (await pool.query('SELECT id FROM users WHERE active AND id <> $1', [req.user.userId])).rows.map((x) => x.id);
    require('../push').pushTo(others, { title: `💬 ${req.user.name || 'Chat'}`, body: body.length > 140 ? body.slice(0, 137) + '…' : body, url: '#/chat', tag: 'chat' });
  }
  // your own message counts as read
  await pool.query(`INSERT INTO chat_reads (user_id, last_read_id) VALUES ($1,$2)
    ON CONFLICT (user_id) DO UPDATE SET last_read_id = GREATEST(chat_reads.last_read_id, EXCLUDED.last_read_id), updated_at = now()`, [req.user.userId, id]);
  return { message: (await pool.query(`${SELECT} WHERE m.id = $1`, [id])).rows[0] };
}));

r.post('/chat/read', wrap(async (req) => {
  const id = Number((req.body || {}).lastId) || 0;
  if (id > 0) {
    await pool.query(`INSERT INTO chat_reads (user_id, last_read_id) VALUES ($1,$2)
      ON CONFLICT (user_id) DO UPDATE SET last_read_id = GREATEST(chat_reads.last_read_id, EXCLUDED.last_read_id), updated_at = now()`, [req.user.userId, id]);
  }
  return { unread: await unreadFor(req.user.userId) };
}));

r.delete('/chat/:id', wrap(async (req) => {
  const m = (await pool.query('SELECT * FROM chat_messages WHERE id = $1 AND deleted_at IS NULL', [Number(req.params.id) || 0])).rows[0];
  if (!m) throw notFound('Message not found');
  if (m.user_id !== req.user.userId && req.user.role !== 'owner') throw forbidden('You can only remove your own messages');
  await pool.query('UPDATE chat_messages SET deleted_at = now() WHERE id = $1', [m.id]);
  if (m.user_id !== req.user.userId) await audit(pool, req, 'delete', 'chat_message', m.id, { by: 'owner' });
  return { ok: true };
}));

module.exports = r;
module.exports.unreadFor = unreadFor;
module.exports.latestFor = latestFor;
