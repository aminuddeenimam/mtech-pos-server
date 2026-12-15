// "Ask M-Tech AI": answers questions about the business from live POS numbers,
// fills in product details, and explains stock-take gaps.
// Needs ANTHROPIC_API_KEY (paid) or GEMINI_API_KEY (Google's free tier) on the server; without either the app hides AI features.
// If both are set, Claude is used.
const express = require('express');
const { pool, wrap, bad, HttpError, atLeast } = require('../lib');
const { summary } = require('./reports');
const { loadTake } = require('./stockops');

const r = express.Router();
const MODEL = process.env.AI_MODEL || 'claude-sonnet-5-5';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-flash-latest';
const provider = () => (process.env.ANTHROPIC_API_KEY ? 'claude' : process.env.GEMINI_API_KEY ? 'gemini' : null);
const enabled = () => !!provider();
const modelName = () => (provider() === 'claude' ? MODEL : provider() === 'gemini' ? GEMINI_MODEL : null);

// Gemini wants the talk to start with the user and to alternate; join back-to-back turns of the same side
function geminiTurns(messages) {
  const out = [];
  for (const m of messages) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    if (!out.length && role === 'model') continue;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts[0].text += '\n\n' + m.content;
    else out.push({ role, parts: [{ text: m.content }] });
  }
  return out;
}

// How hard Gemini "thinks" before answering. Deeper thinking = slower answers; shop questions need little.
// GEMINI_THINKING on the server can change it (minimal / low / medium / high). Product fill uses the lightest level.
const THINK = (process.env.GEMINI_THINKING || 'low').toLowerCase();
let thinkingOk = true; // turned off by itself if this model refuses the setting

function geminiBody({ system, messages, maxTokens, think }) {
  const generationConfig = { maxOutputTokens: Math.max(2048, maxTokens * 2) };
  if (thinkingOk && think) generationConfig.thinkingConfig = { thinkingLevel: think };
  return JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: geminiTurns(messages), generationConfig });
}
const geminiUrl = (stream) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
const partsText = (data) => ((((data.candidates || [])[0] || {}).content || {}).parts || [])
  .filter((x) => typeof x.text === 'string' && !x.thought).map((x) => x.text).join('');

async function geminiFail(res, opts, retry) {
  const data = await res.json().catch(() => ({}));
  const msg = (data && data.error && data.error.message) || '';
  if (res.status === 400 && thinkingOk && /think/i.test(msg)) { // model does not take the thinking setting: drop it and try again
    console.warn('Gemini refused thinkingLevel, retrying without it:', msg);
    thinkingOk = false;
    return retry();
  }
  if (res.status === 429) throw new HttpError(429, 'The free AI is busy (too many questions just now). Wait a minute and ask again.');
  console.error('Gemini error', res.status, msg);
  throw new HttpError(502, 'The AI service did not answer. Try again in a moment.');
}

// Google Gemini (free tier: no card needed; Google may use free-tier requests to improve its products)
async function callGemini(opts) {
  const res = await fetch(geminiUrl(false), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY }, body: geminiBody(opts),
  });
  if (!res.ok) return geminiFail(res, opts, () => callGemini(opts));
  const text = partsText(await res.json().catch(() => ({}))).trim();
  if (!text) throw new HttpError(502, 'The AI could not answer that. Try asking in a different way.');
  return text;
}

// Read a server-sent-events body and hand each "data:" JSON to fn
async function readSSE(res, fn) {
  const dec = new TextDecoder(); let buf = '';
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try { fn(JSON.parse(payload)); } catch { /* skip a broken line */ }
    }
  }
}

async function streamGemini(opts, onText) {
  const res = await fetch(geminiUrl(true), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY }, body: geminiBody(opts),
  });
  if (!res.ok) return geminiFail(res, opts, () => streamGemini(opts, onText));
  let all = '';
  await readSSE(res, (d) => { const t = partsText(d); if (t) { all += t; onText(t); } });
  return all;
}

async function streamClaude({ system, messages, maxTokens = 1200 }, onText) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages, stream: true }),
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    console.error('AI error', res.status, data && data.error);
    throw new HttpError(502, 'The AI service did not answer. Try again in a moment.');
  }
  let all = '';
  await readSSE(res, (d) => { if (d.type === 'content_block_delta' && d.delta && typeof d.delta.text === 'string') { all += d.delta.text; onText(d.delta.text); } });
  return all;
}

// Sends the answer piece by piece as the AI writes it
async function streamAI(opts, onText) {
  if (!enabled()) throw new HttpError(503, 'AI is not switched on yet (no API key on the server)');
  const text = provider() === 'gemini' ? await streamGemini({ think: THINK, ...opts }, onText) : await streamClaude(opts, onText);
  if (!text.trim()) throw new HttpError(502, 'The AI could not answer that. Try asking in a different way.');
  return text.trim();
}

async function callClaude({ system, messages, maxTokens = 1200, think = THINK }) {
  if (!enabled()) throw new HttpError(503, 'AI is not switched on yet (no API key on the server)');
  if (provider() === 'gemini') return callGemini({ system, messages, maxTokens, think });
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': process.env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: maxTokens, system, messages }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('AI error', res.status, data && data.error);
    throw new HttpError(502, 'The AI service did not answer. Try again in a moment.');
  }
  return (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
}

const SYSTEM = `You are M-Tech AI, the assistant inside the point-of-sale system of M-Tech General Merchandise,
a mobile phone parts, screens and accessories business (wholesale and retail) in Kano, Nigeria, with several branches.
Answer the user's question using ONLY the JSON business data provided. Money is in Naira — write it like ₦12,500.
Be short, clear and practical: lead with the answer, then at most a few bullet points. Suggest a concrete next step when useful.
If the data does not contain the answer, say what is missing instead of guessing. Never invent numbers.
The user may write in English, Hausa or Pidgin — reply in the same language they used.`;

async function businessContext(req, question = '') {
  const owner = req.user.role === 'owner';
  const loc = owner ? (Number(req.query.locationId || (req.body && req.body.locationId)) || null) : req.user.locationId;
  const now = new Date();
  const startToday = new Date(new Date().toLocaleString('en-US', { timeZone: 'Africa/Lagos' }));
  startToday.setHours(0, 0, 0, 0);
  const d30 = new Date(now.getTime() - 30 * 864e5).toISOString();
  const d7 = new Date(now.getTime() - 7 * 864e5).toISOString();
  const trim = (s) => ({ totals: s.totals, topProducts: s.topProducts.slice(0, 10), byCategory: s.byCategory.slice(0, 8), staff: s.staff, branches: s.branches, byDay: s.byDay });
  const STOP = new Set(['the', 'and', 'for', 'how', 'many', 'much', 'what', 'where', 'which', 'have', 'has', 'any', 'our', 'all', 'stock', 'branch', 'branches', 'price', 'sell', 'selling', 'left', 'remain', 'remaining', 'nawa', 'akwai', 'ina', 'da', 'ne', 'ce', 'a', 'do', 'we', 'is', 'are', 'in', 'of', 'to', 'it']);
  const words = [...new Set(String(question).toLowerCase().split(/[^a-z0-9.+\/]+/).map((w) => w.replace(/^[.\/]+|[.\/]+$/g, '')).filter((w) => w.length >= 2 && !STOP.has(w)))].slice(0, 12);
  const rows = (sql, args) => pool.query(sql, args).then((x) => x.rows);

  // items the question mentions, with quantity at every branch ("do we have Y6 LCD?")
  const findItems = async () => {
    if (!words.length) return [];
    const prods = await rows('SELECT id, name, brand, retail_price FROM products WHERE deleted_at IS NULL');
    const scored = prods.map((p) => { const n = `${p.name} ${p.brand || ''}`.toLowerCase(); return { p, s: words.filter((w) => n.includes(w)).length }; })
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    const best = scored.length ? scored[0].s : 0;
    const pick = scored.filter((x) => x.s >= (best > 1 ? best : 1)).slice(0, 15).map((x) => x.p);
    if (!pick.length) return [];
    const st = await rows(
      `SELECT s.product_id, l.name AS branch, s.qty, COALESCE(s.sell_price, p.retail_price) AS price
       FROM stock s JOIN locations l ON l.id = s.location_id JOIN products p ON p.id = s.product_id WHERE s.product_id = ANY($1)`, [pick.map((p) => p.id)]);
    return pick.map((p) => ({ name: p.name, brand: p.brand, byBranch: st.filter((x) => x.product_id === p.id).map((x) => ({ branch: x.branch, qty: Number(x.qty), price: Number(x.price) })) }));
  };
  const lastTake = async () => {
    if (!atLeast(req, 'manager')) return null;
    const st = (await rows(`SELECT id FROM stock_takes WHERE ($1::int IS NULL OR location_id = $1) ORDER BY started_at DESC LIMIT 1`, [loc]))[0];
    if (!st) return null;
    const t = await loadTake(pool, st.id);
    return { title: t.title, status: t.status, startedAt: t.started_at, summary: t.summary,
      biggestGaps: t.lines.filter((l) => l.diff).sort((a, b) => Math.abs(b.diff_value) - Math.abs(a.diff_value)).slice(0, 15)
        .map((l) => ({ name: l.name, expected: l.expected, counted: l.counted_qty, diff: l.diff, value: l.diff_value })) };
  };

  // everything at once instead of one after another (each trip to the database adds a wait)
  const [today, week, month, debtors, low, stockTotals, matchingItems, branchRow, take] = await Promise.all([
    summary(req, loc, new Date(startToday.getTime() - 3600e3).toISOString(), now.toISOString()), // Lagos is UTC+1
    summary(req, loc, d7, now.toISOString()),
    summary(req, loc, d30, now.toISOString()),
    rows(`SELECT name, ${provider() === 'gemini' ? '' : 'phone, '}balance, credit_limit,
       (SELECT MIN(timestamp) FROM sales_v2 s WHERE s.customer_id = c.id AND s.balance_due > 0 AND s.status = 'completed') AS oldest_unpaid,
       (SELECT MAX(timestamp) FROM payments p WHERE p.customer_id = c.id AND p.kind = 'debt') AS last_payment
     FROM customers c WHERE deleted_at IS NULL AND balance > 0 ORDER BY balance DESC LIMIT 20`),
    rows(`SELECT p.name, p.brand, s.qty, s.reorder_point, l.name AS branch FROM stock s JOIN products p ON p.id = s.product_id
     JOIN locations l ON l.id = s.location_id
     WHERE p.deleted_at IS NULL AND p.track_stock AND s.qty <= s.reorder_point AND ($1::int IS NULL OR s.location_id = $1)
     ORDER BY s.qty LIMIT 40`, [loc]),
    // stock totals per branch (selling value; cost only for the owner)
    rows(`SELECT l.name AS branch, COUNT(*) FILTER (WHERE s.qty > 0)::int AS items_in_stock, COALESCE(SUM(s.qty) FILTER (WHERE s.qty > 0), 0)::int AS units,
       COALESCE(SUM(s.qty * COALESCE(s.sell_price, p.retail_price)) FILTER (WHERE s.qty > 0), 0)::bigint AS selling_value
       ${owner ? ', COALESCE(SUM(s.qty * p.cost_price) FILTER (WHERE s.qty > 0), 0)::bigint AS cost_value' : ''}
     FROM stock s JOIN products p ON p.id = s.product_id JOIN locations l ON l.id = s.location_id
     WHERE p.deleted_at IS NULL AND p.track_stock GROUP BY l.name ORDER BY l.name`),
    findItems(),
    loc ? rows('SELECT name FROM locations WHERE id = $1', [loc]) : Promise.resolve([{ name: 'All branches' }]),
    lastTake(),
  ]);
  const ctx = {
    now: now.toISOString(), stockTotals, matchingItems, branch: branchRow[0] && branchRow[0].name,
    userRole: req.user.role, today: trim(today), last7Days: trim(week), last30Days: trim(month),
    debtors, lowStock: low,
  };
  if (take) ctx.latestStockTake = take;
  return ctx;
}

r.get('/ai/status', wrap(async () => ({ enabled: enabled(), provider: provider(), model: modelName() })));

// body: { question, history: [{ role, content }] }
// Same as /ai/ask but sends the answer as it is written (one JSON object per line):
// {"t":"words"} ... then {"done":true} or {"error":"message"}
r.post('/ai/ask-stream', async (req, res) => {
  const t0 = Date.now(); let tFirst = 0;
  const q = String((req.body || {}).question || '').trim();
  if (!q) return res.status(400).json({ error: 'Type a question' });
  if (q.length > 2000) return res.status(400).json({ error: 'That question is too long' });
  if (!enabled()) return res.status(503).json({ error: 'AI is not switched on yet (no API key on the server)' });
  let started = false;
  const send = (o) => {
    if (!started) { started = true; res.status(200).set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }); res.flushHeaders(); }
    res.write(JSON.stringify(o) + '\n');
  };
  try {
    const ctx = await businessContext(req, q);
    const tCtx = Date.now();
    send({ status: 'thinking' }); // tells the phone the question arrived
    const history = Array.isArray(req.body.history) ? req.body.history.slice(-6).filter((m) => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string') : [];
    await streamAI({
      system: SYSTEM,
      messages: [...history, { role: 'user', content: `Business data (JSON):\n${JSON.stringify(ctx)}\n\nQuestion: ${q}` }],
    }, (t) => { if (!tFirst) tFirst = Date.now(); send({ t }); });
    send({ done: true });
    console.log(`AI ask (${provider()}): data ${tCtx - t0}ms, first words ${tFirst ? tFirst - t0 : '-'}ms, total ${Date.now() - t0}ms`);
    pool.query('INSERT INTO audit_log (user_id, location_id, action, detail) VALUES ($1,$2,$3,$4)', [req.user.userId, req.user.locationId || null, 'ai_ask', JSON.stringify({ q: q.slice(0, 300) })]).catch(() => {});
  } catch (e) {
    const msg = e instanceof HttpError ? e.message : 'The AI service did not answer. Try again in a moment.';
    if (!(e instanceof HttpError)) console.error('AI stream error', e);
    if (started) send({ error: msg }); else return res.status(e.status || 502).json({ error: msg });
  }
  res.end();
});

r.post('/ai/ask', wrap(async (req) => {
  const q = String((req.body || {}).question || '').trim();
  if (!q) throw bad('Type a question');
  if (q.length > 2000) throw bad('That question is too long');
  const ctx = await businessContext(req, q);
  const history = Array.isArray(req.body.history) ? req.body.history.slice(-6).filter((m) => ['user', 'assistant'].includes(m.role) && typeof m.content === 'string') : [];
  const answer = await callClaude({
    system: SYSTEM,
    messages: [...history, { role: 'user', content: `Business data (JSON):\n${JSON.stringify(ctx)}\n\nQuestion: ${q}` }],
  });
  await pool.query('INSERT INTO audit_log (user_id, location_id, action, detail) VALUES ($1,$2,$3,$4)', [req.user.userId, req.user.locationId || null, 'ai_ask', JSON.stringify({ q: q.slice(0, 300) })]);
  return { answer };
}));

// Turn "ip 11 pro screen incell" into clean product fields
r.post('/ai/product-fill', wrap(async (req) => {
  const text = String((req.body || {}).text || '').trim();
  if (!text) throw bad('Describe the product');
  const cats = (await pool.query("SELECT DISTINCT category FROM products WHERE deleted_at IS NULL AND category <> '' LIMIT 60")).rows.map((x) => x.category);
  const out = await callClaude({
    maxTokens: 400,
    system: `You turn a shop worker's short description of a mobile phone part or accessory into clean product fields.
Reply with ONLY a JSON object: {"name": string, "category": string, "brand": string, "compatibility": string, "unit": "pcs"}.
Name: clear and searchable, e.g. "iPhone 11 Pro Screen (Incell)". Prefer one of these existing categories when it fits: ${JSON.stringify(cats)}.
Brand = the phone brand it fits (Apple, Samsung, Tecno, Infinix, itel, Xiaomi, Oppo, ...) or the accessory maker.
Compatibility = phone models it fits. Leave a field "" if unsure.`,
    messages: [{ role: 'user', content: text }],
  });
  const m = out.match(/\{[\s\S]*\}/);
  try { return { product: JSON.parse(m ? m[0] : out) }; } catch { throw bad('Could not understand that, try describing it differently'); }
}));

module.exports = r;
module.exports._test = { callClaude, provider, businessContext, streamAI };
