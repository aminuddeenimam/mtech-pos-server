// Sent-twice protection for every change (POST/PUT/DELETE) that carries a clientId in its body.
// The first successful answer is kept for 14 days; the same person sending the same change again
// (same method, path and clientId) gets that answer back and nothing is done a second time.
const { pool } = require('./lib');

module.exports = function idempotency(req, res, next) {
  if (!['POST', 'PUT', 'DELETE'].includes(req.method) || !req.user) return next();
  const cid = req.body && typeof req.body.clientId === 'string' ? req.body.clientId.slice(0, 64) : null;
  if (!cid || req.path.startsWith('/auth/')) return next();
  const key = [req.user.userId, req.method, req.path.slice(0, 300), cid];
  pool.query('SELECT status, response FROM request_log WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4', key)
    .then(({ rows }) => {
      if (rows[0]) return res.status(rows[0].status).json({ ...(rows[0].response || {}), duplicate: true });
      const json = res.json.bind(res);
      res.json = (body) => {
        if (res.statusCode < 300) {
          pool.query('INSERT INTO request_log (user_id, method, path, client_id, status, response) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
            [...key, res.statusCode, body && typeof body === 'object' ? JSON.stringify(body).length < 200000 ? body : { ok: true } : { ok: true }]).catch(() => {});
        }
        return json(body);
      };
      next();
    })
    .catch(next);
};
