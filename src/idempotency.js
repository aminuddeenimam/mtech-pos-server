// Sent-twice protection for every change (POST/PUT/DELETE) that carries a clientId in its body.
// The change is reserved BEFORE it is done (status 0 = being saved), so two copies arriving together cannot both run.
// The first successful answer is kept for 14 days; the same person sending the same change again
// (same method, path and clientId) gets that answer back and nothing is done a second time.
// A change that fails is un-reserved, so it can be tried again.
const { pool } = require('./lib');

module.exports = function idempotency(req, res, next) {
  if (!['POST', 'PUT', 'DELETE'].includes(req.method) || !req.user) return next();
  const cid = req.body && typeof req.body.clientId === 'string' ? req.body.clientId.slice(0, 64) : null;
  if (!cid || req.path.startsWith('/auth/')) return next();
  const key = [req.user.userId, req.method, req.path.slice(0, 300), cid];
  pool.query(`INSERT INTO request_log (user_id, method, path, client_id, status, response) VALUES ($1,$2,$3,$4,0,NULL)
              ON CONFLICT DO NOTHING RETURNING 1`, key)
    .then(async ({ rows }) => {
      if (!rows.length) { // already there: done before, or being saved right now
        const old = (await pool.query(`SELECT status, response, created_at < now() - interval '2 minutes' AS stale FROM request_log
          WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4`, key)).rows[0];
        if (old && old.status > 0) return res.status(old.status).json({ ...(old.response || {}), duplicate: true });
        if (!old || old.stale) { // left behind by a crash (or just removed): clear it and take this one
          await pool.query('DELETE FROM request_log WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4 AND status = 0', key);
          return module.exports(req, res, next);
        }
        return res.status(409).json({ error: 'This is already being saved. Wait a moment.', code: 'in_progress', retry: true });
      }
      let settled = false;
      const forget = () => { if (!settled) { settled = true; pool.query('DELETE FROM request_log WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4 AND status = 0', key).catch(() => {}); } };
      res.on('close', forget); // failed, crashed or the phone hung up before an answer: allow a retry
      const json = res.json.bind(res);
      res.json = (body) => {
        if (res.statusCode >= 300) { // failed: un-reserve BEFORE answering, so a quick retry is allowed
          settled = true;
          pool.query('DELETE FROM request_log WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4 AND status = 0', key)
            .catch(() => {}).finally(() => json(body));
          return res;
        }
        settled = true;
        const saved = body && typeof body === 'object' && JSON.stringify(body).length < 200000 ? body : { ok: true };
        // keep the answer before sending it, so a quick resend always finds it
        pool.query('UPDATE request_log SET status = $5, response = $6 WHERE user_id = $1 AND method = $2 AND path = $3 AND client_id = $4',
          [...key, res.statusCode, JSON.stringify(saved)])
          .catch(() => {}).finally(() => json(body));
        return res;
      };
      next();
    })
    .catch(next);
};
