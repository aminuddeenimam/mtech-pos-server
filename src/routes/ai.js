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

// Google Gemini (free tier: no card needed; Google may use free-tier requests to improve its products)
async function callGemini({ system, messages, maxTokens }) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(GEMINI_MODEL)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: geminiTurns(messages),
      // room for the model's own thinking as well as the answer
      generationConfig: { maxOutputTokens: Math.max(4096, maxTokens * 4) },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) throw new HttpError(429, 'The free AI is busy (too many questions just now). Wait a minute and ask again.');
  if (!res.ok) {
    console.error('Gemini error', res.status, data && data.error && data.error.message);
    throw new HttpError(502, 'The AI service did not answer. Try again in a moment.');
  }
  const parts = (((data.candidates || [])[0] || {}).content || {}).parts || [];
  const text = parts.filter((x) => typeof x.text === 'string' && !x.thought).map((x) => x.text).join('').trim();
  if (!text) throw new HttpError(502, 'The AI could not answer that. Try asking in a different way.');
  return text;
}

async function callClaude({ system, messages, maxTokens = 1200 }) {
  if (!enabled()) throw new HttpError(503, 'AI is not switched on yet (no API key on the server)');
  if (provider() === 'gemini') return callGemini({ system, messages, maxTokens });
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
  const [today, week, month] = await Promise.all([
    summary(req, loc, new Date(startToday.getTime() - 3600e3).toISOString(), now.toISOString()), // Lagos is UTC+1
    summary(req, loc, d7, now.toISOString()),
    summary(req, loc, d30, now.toISOString()),
  ]);
  const trim = (s) => ({ totals: s.totals, topProducts: s.topProducts.slice(0, 10), byCategory: s.byCategory.slice(0, 8), staff: s.staff, branches: s.branches, byDay: s.byDay });
  const debtors = (await pool.query(
    `SELECT name, ${provider() === 'gemini' ? '' : 'phone, '}balance, credit_limit,
       (SELECT MIN(timestamp) FROM sales_v2 s WHERE s.customer_id = c.id AND s.balance_due > 0 AND s.status = 'completed') AS oldest_unpaid,
       (SELECT MAX(timestamp) FROM payments p WHERE p.customer_id = c.id AND p.kind = 'debt') AS last_payment
     FROM customers c WHERE deleted_at IS NULL AND balance > 0 ORDER BY balance DESC LIMIT 20`
  )).rows;
  const low = (await pool.query(
    `SELECT p.name, p.brand, s.qty, s.reorder_point, l.name AS branch FROM stock s JOIN products p ON p.id = s.product_id
     JOIN locations l ON l.id = s.location_id
     WHERE p.deleted_at IS NULL AND p.track_stock AND s.qty <= s.reorder_point AND ($1::int IS NULL OR s.location_id = $1)
     ORDER BY s.qty LIMIT 40`, [loc]
  )).rows;
  // stock totals per branch (selling value; cost only for the owner)
  const stockTotals = (await pool.query(
    `SELECT l.name AS branch, COUNT(*) FILTER (WHERE s.qty > 0)::int AS items_in_stock, COALESCE(SUM(s.qty) FILTER (WHERE s.qty > 0), 0)::int AS units,
       COALESCE(SUM(s.qty * COALESCE(s.sell_price, p.retail_price)) FILTER (WHERE s.qty > 0), 0)::bigint AS selling_value
       ${owner ? ', COALESCE(SUM(s.qty * p.cost_price) FILTER (WHERE s.qty > 0), 0)::bigint AS cost_value' : ''}
     FROM stock s JOIN products p ON p.id = s.product_id JOIN locations l ON l.id = s.location_id
     WHERE p.deleted_at IS NULL AND p.track_stock GROUP BY l.name ORDER BY l.name`)).rows;
  // items the question mentions, with quantity at every branch ("do we have Y6 LCD?")
  const STOP = new Set(['the', 'and', 'for', 'how', 'many', 'much', 'what', 'where', 'which', 'have', 'has', 'any', 'our', 'all', 'stock', 'branch', 'branches', 'price', 'sell', 'selling', 'left', 'remain', 'remaining', 'nawa', 'akwai', 'ina', 'da', 'ne', 'ce', 'a', 'do', 'we', 'is', 'are', 'in', 'of', 'to', 'it']);
  const words = [...new Set(String(question).toLowerCase().split(/[^a-z0-9.+\/]+/).map((w) => w.replace(/^[.\/]+|[.\/]+$/g, '')).filter((w) => w.length >= 2 && !STOP.has(w)))].slice(0, 12);
  let matchingItems = [];
  if (words.length) {
    const prods = (await pool.query('SELECT id, name, brand, retail_price FROM products WHERE deleted_at IS NULL')).rows;
    const scored = prods.map((p) => { const n = `${p.name} ${p.brand || ''}`.toLowerCase(); return { p, s: words.filter((w) => n.includes(w)).length }; })
      .filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
    const best = scored.length ? scored[0].s : 0;
    const pick = scored.filter((x) => x.s >= (best > 1 ? best : 1)).slice(0, 15).map((x) => x.p);
    if (pick.length) {
      const st = (await pool.query(
        `SELECT s.product_id, l.name AS branch, s.qty, COALESCE(s.sell_price, p.retail_price) AS price
         FROM stock s JOIN locations l ON l.id = s.location_id JOIN products p ON p.id = s.product_id WHERE s.product_id = ANY($1)`, [pick.map((p) => p.id)])).rows;
      matchingItems = pick.map((p) => ({ name: p.name, brand: p.brand, byBranch: st.filter((x) => x.product_id === p.id).map((x) => ({ branch: x.branch, qty: Number(x.qty), price: Number(x.price) })) }));
    }
  }
  const ctx = {
    now: now.toISOString(), stockTotals, matchingItems, branch: loc ? (await pool.query('SELECT name FROM locations WHERE id = $1', [loc])).rows[0]?.name : 'All branches',
    userRole: req.user.role, today: trim(today), last7Days: trim(week), last30Days: trim(month),
    debtors, lowStock: low,
  };
  if (atLeast(req, 'manager')) {
    const st = (await pool.query(
      `SELECT id FROM stock_takes WHERE ($1::int IS NULL OR location_id = $1) ORDER BY started_at DESC LIMIT 1`, [loc]
    )).rows[0];
    if (st) {
      const t = await loadTake(pool, st.id);
      ctx.latestStockTake = { title: t.title, status: t.status, startedAt: t.started_at, summary: t.summary,
        biggestGaps: t.lines.filter((l) => l.diff).sort((a, b) => Math.abs(b.diff_value) - Math.abs(a.diff_value)).slice(0, 15)
          .map((l) => ({ name: l.name, expected: l.expected, counted: l.counted_qty, diff: l.diff, value: l.diff_value })) };
    }
  }
  return ctx;
}

r.get('/ai/status', wrap(async () => ({ enabled: enabled(), provider: provider(), model: modelName() })));

// body: { question, history: [{ role, content }] }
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
module.exports._test = { callClaude, provider, businessContext };
