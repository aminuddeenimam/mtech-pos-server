// The Express app (server.js starts it; tests import it directly)
require('dotenv').config({ quiet: true });
const express = require('express');
const cors = require('cors');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // Render sits in front: use the real visitor address for rate limits

// ---------- Security headers (an API: nothing here should ever be shown as a page or framed) ----------
app.use((req, res, next) => {
  res.set({
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'no-store',
  });
  next();
});

// ---------- Only the M-Tech app may call the server from a browser ----------
const ALLOWED = new Set(['https://aminuddeenimam.github.io', ...String(process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)]);
const isAllowed = (origin) => !origin || ALLOWED.has(origin) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
app.use(cors({
  origin: (origin, cb) => cb(null, isAllowed(origin)),
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  maxAge: 600,
}));
app.use((req, res, next) => (isAllowed(req.headers.origin) ? next() : res.status(403).json({ error: 'Not allowed' })));

// ---------- Simple rate limits (per network address) ----------
function limiter({ windowMs, max, message, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (now - v.start > windowMs) hits.delete(k); }, windowMs).unref();
  return (req, res, next) => {
    const k = key(req); const now = Date.now();
    let v = hits.get(k);
    if (!v || now - v.start > windowMs) { v = { start: now, n: 0 }; hits.set(k, v); }
    v.n += 1;
    if (v.n > max) { res.set('Retry-After', String(Math.ceil((v.start + windowMs - now) / 1000))); return res.status(429).json({ error: message }); }
    return next();
  };
}
// a whole shop shares one internet address, so this is generous; it stops floods, not normal work
app.use('/api', limiter({ windowMs: 5 * 60 * 1000, max: 3000, message: 'Too many requests — slow down and try again in a few minutes' }));
app.use('/api/auth/login', limiter({ windowMs: 15 * 60 * 1000, max: 60, message: 'Too many sign-in attempts from this network. Wait 15 minutes.' }));
app.use('/api/ai', limiter({ windowMs: 60 * 60 * 1000, max: 120, message: 'The assistant has had a lot of questions this hour — try again later' }));

// Bodies: photos are limited to ~1.5 MB; imports are small
app.use(express.json({ limit: '4mb', strict: true }));
app.use((err, req, res, next) => { // bad or too-large JSON
  if (err && (err.type === 'entity.too.large')) return res.status(413).json({ error: 'That is too large to send' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request was not understood' });
  return next(err);
});

app.get('/api/health', (req, res) => res.json({ ok: true, version: 2, androidPush: require('./push').fcmStatus() }));

app.use('/api', require('./routes/admin')); // login is public; everything after it needs a valid sign-in
app.use('/api', require('./routes/catalog'));
app.use('/api', require('./routes/sales'));
app.use('/api', require('./routes/aftersale')); // edit invoice, faulty swap, faulty items
app.use('/api', require('./routes/requests')); // item requests between branches, notifications
app.use('/api', require('./routes/chat')); // staff chat (all branches)
app.use('/api', require('./routes/markup')); // mark-up balances and cash-outs
app.use('/api', require('./routes/customers'));
app.use('/api', require('./routes/till'));
app.use('/api', require('./routes/reports'));
app.use('/api', require('./routes/sync'));
app.use('/api', require('./routes/ai'));
app.use('/api', require('./routes/push')); // phone notifications
app.use('/api', require('./routes/boss')); // items issued to the boss
app.use('/api', require('./routes/stockops')); // manager-only router: keep last

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((req, res) => res.status(404).json({ error: 'Not found' }));
// last line of defence: never show internal errors
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server' });
});

module.exports = app;
