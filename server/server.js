// WaveFlow pool server: members add API keys, every member with a working key can use every
// model behind every pooled key, up to DAILY_LIMIT requests per UTC day. Hitting the limit
// pauses the member's own keys for everyone and blocks them from the pool until midnight UTC.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';

const DAILY_LIMIT = Number(process.env.DAILY_LIMIT) || 50;
const MAX_KEYS_PER_USER = 10;
const MAX_BODY = 2_000_000;

// ---------------------------------------------------------------- storage & crypto
const DATA = process.env.DATA_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
fs.mkdirSync(DATA, { recursive: true });
const secretFile = path.join(DATA, 'secret.key');
const SECRET = process.env.POOL_SECRET
  ? crypto.createHash('sha256').update(process.env.POOL_SECRET).digest()
  : fs.existsSync(secretFile) ? fs.readFileSync(secretFile)
    : (() => { const k = crypto.randomBytes(32); fs.writeFileSync(secretFile, k, { mode: 0o600 }); return k; })();

const db = new DatabaseSync(path.join(DATA, 'pool.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, day TEXT, used INTEGER NOT NULL DEFAULT 0, created INTEGER);
  CREATE TABLE IF NOT EXISTS keys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, provider TEXT NOT NULL,
    enc TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, last4 TEXT, models TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created INTEGER);
`);

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', SECRET, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}
function decrypt(b64) {
  const buf = Buffer.from(b64, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', SECRET, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- daily quota
const today = () => new Date().toISOString().slice(0, 10);
const resetsAt = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
const usedToday = u => (u.day === today() ? u.used : 0);
const exhausted = u => usedToday(u) >= DAILY_LIMIT;
const q = {
  userByToken: db.prepare('SELECT * FROM users WHERE token_hash = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  addUser: db.prepare('INSERT INTO users (id, token_hash, day, used, created) VALUES (?, ?, ?, 0, ?)'),
  setUsage: db.prepare('UPDATE users SET day = ?, used = ? WHERE id = ?'),
  keysOf: db.prepare('SELECT * FROM keys WHERE user_id = ? ORDER BY id'),
  activeKeys: db.prepare("SELECT k.*, u.day AS u_day, u.used AS u_used FROM keys k JOIN users u ON u.id = k.user_id WHERE k.status = 'active'"),
  addKey: db.prepare('INSERT INTO keys (user_id, provider, enc, key_hash, last4, models, created) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  keyByHash: db.prepare('SELECT id FROM keys WHERE key_hash = ?'),
  delKey: db.prepare('DELETE FROM keys WHERE id = ? AND user_id = ?'),
  setKeyStatus: db.prepare('UPDATE keys SET status = ? WHERE id = ?'),
};
function addUsage(user, delta) {
  const used = Math.max(0, usedToday(user) + delta);
  q.setUsage.run(today(), used, user.id);
  user.day = today();
  user.used = used;
}
/** Keys that currently serve the pool: valid and owned by a member still under today's limit. */
const poolKeys = () => q.activeKeys.all().filter(k => !exhausted({ day: k.u_day, used: k.u_used }));

function eligibility(user) {
  const keys = q.keysOf.all(user.id);
  if (!keys.length) return { eligible: false, reason: 'Add an API key to join the pool and unlock shared models.' };
  if (!keys.some(k => k.status === 'active')) return { eligible: false, reason: 'Your API key stopped working. Add a valid key to use shared models.' };
  if (exhausted(user)) return { eligible: false, reason: `You reached today's limit of ${DAILY_LIMIT} requests. Your key is out of the pool and shared models unlock again at midnight UTC.` };
  return { eligible: true };
}

// ---------------------------------------------------------------- providers
const PROVIDERS = {
  openai: 'https://api.openai.com/v1',
  anthropic: null, // official SDK
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  xai: 'https://api.x.ai/v1',
};

function guessProviders(key) {
  if (key.startsWith('sk-ant-')) return ['anthropic'];
  if (key.startsWith('sk-or-')) return ['openrouter'];
  if (key.startsWith('gsk_')) return ['groq'];
  if (key.startsWith('AIza')) return ['gemini'];
  if (key.startsWith('xai-')) return ['xai'];
  if (key.startsWith('sk-')) return ['openai', 'deepseek'];
  return ['mistral'];
}

const SKIP = /(embed|whisper|tts|transcri|audio|realtime|moderation|rerank|guard|speech|search-preview|computer-use|davinci|babbage|aqa|^text-|veo|lyria)/;
function kindOf(id) {
  const s = id.toLowerCase();
  if (/(gpt-image|dall-e|imagen|grok-2-image|grok-imagine)/.test(s)) return 'image';
  if (SKIP.test(s)) return null;
  return 'chat';
}

class UpstreamError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function upstreamError(res) {
  let msg = await res.text().catch(() => '');
  try { const j = JSON.parse(msg); msg = j.error?.message || j.message || msg; } catch { /* plain text */ }
  return new UpstreamError(res.status, `${res.status}: ${String(msg).slice(0, 300)}`);
}
function anthropicError(e) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new UpstreamError(401, e.message);
  if (e instanceof Anthropic.RateLimitError) return new UpstreamError(429, e.message);
  if (e instanceof Anthropic.APIError) return new UpstreamError(e.status ?? 502, e.message);
  return e;
}

/** Validates a key by listing its models. Returns [{id, name, kind, max}]. */
async function listModels(provider, key) {
  if (provider === 'anthropic') {
    const out = [];
    try {
      for await (const m of new Anthropic({ apiKey: key, maxRetries: 1 }).models.list()) {
        out.push({ id: m.id, name: m.display_name || m.id, kind: 'chat', max: m.max_tokens || null });
      }
    } catch (e) { throw anthropicError(e); }
    return out;
  }
  const headers = { Authorization: `Bearer ${key}` };
  if (provider === 'openrouter') { // its model list is public, so check the key itself
    const r = await fetch(PROVIDERS.openrouter + '/key', { headers, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw await upstreamError(r);
  }
  const r = await fetch(PROVIDERS[provider] + '/models', { headers, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw await upstreamError(r);
  const data = (await r.json()).data || [];
  return data.map(m => {
    const id = String(m.id).replace(/^models\//, '');
    return { id, name: m.name || id, kind: kindOf(id) };
  }).filter(m => m.kind);
}

// ---------------------------------------------------------------- chat relays
const isFallbackModel = id => /^claude-(fable-5-[12]|mythos-5-[12]|opus-5|sonnet-5-5)/.test(id);

/** Merge consecutive same-role turns so every provider accepts the history. */
function normalize(messages) {
  const out = [];
  for (const m of messages) {
    if (!['system', 'user', 'assistant'].includes(m?.role) || typeof m.content !== 'string') continue;
    const last = out.at(-1);
    if (last && last.role === m.role && m.role !== 'system') last.content += '\n\n' + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

async function relayAnthropic({ key, model, messages, write, signal }) {
  const client = new Anthropic({ apiKey: key, maxRetries: 0 });
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const turns = messages.filter(m => m.role !== 'system');
  while (turns[0]?.role === 'assistant') turns.shift();
  const params = { model: model.id, max_tokens: Math.min(model.max || 8192, 64000), messages: turns, ...(system && { system }) };
  try {
    // Current Claude models may decline a request; the server-side fallback re-runs it on a fallback model.
    const stream = isFallbackModel(model.id)
      ? client.beta.messages.stream({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }, { signal })
      : client.messages.stream(params, { signal });
    for await (const ev of stream) {
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') write(ev.delta.text);
    }
    const final = await stream.finalMessage();
    if (final.stop_reason === 'refusal') write('\n\n_The model declined to answer this request._');
  } catch (e) { throw anthropicError(e); }
}

async function relayOpenAI({ provider, key, model, messages, write, signal }) {
  const res = await fetch(PROVIDERS[provider] + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: model.id, messages, stream: true }),
    signal,
  });
  if (!res.ok) throw await upstreamError(res);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let thinking = false;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:') || line === 'data: [DONE]') continue;
      let ev;
      try { ev = JSON.parse(line.slice(5)); } catch { continue; }
      if (ev.error) throw new UpstreamError(502, ev.error.message || 'Upstream error');
      const delta = ev.choices?.[0]?.delta || {};
      const reasoning = delta.reasoning_content || delta.reasoning; // DeepSeek / OpenRouter reasoning
      if (reasoning) { if (!thinking) { write('<think>'); thinking = true; } write(reasoning); }
      if (delta.content) { if (thinking) { write('</think>\n\n'); thinking = false; } write(delta.content); }
    }
  }
  if (thinking) write('</think>');
}

async function relayImage({ provider, key, model, prompt, signal }) {
  if (provider === 'anthropic') throw new UpstreamError(400, 'Anthropic has no image generation models');
  const body = { model: model.id, prompt, n: 1 };
  if (/dall-e|grok/.test(model.id)) body.response_format = 'b64_json';
  const res = await fetch(PROVIDERS[provider] + '/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await upstreamError(res);
  const img = (await res.json()).data?.[0] || {};
  if (img.b64_json) return `data:image/png;base64,${img.b64_json}`;
  if (img.url) {
    const r = await fetch(img.url, { signal });
    return `data:${r.headers.get('content-type') || 'image/png'};base64,${Buffer.from(await r.arrayBuffer()).toString('base64')}`;
  }
  throw new UpstreamError(502, 'The provider returned no image');
}

/** Own keys first, then everyone else's in random order. */
function candidates(user, provider, modelId) {
  const keys = poolKeys().filter(k => k.provider === provider && JSON.parse(k.models).some(m => m.id === modelId));
  const mine = keys.filter(k => k.user_id === user.id);
  const others = keys.filter(k => k.user_id !== user.id).sort(() => Math.random() - 0.5);
  return [...mine, ...others];
}

/** Runs fn with pooled keys until one works. Bad keys are retired, busy ones skipped. */
async function withPooledKey(user, modelRef, fn) {
  const sep = String(modelRef || '').indexOf(':');
  const provider = modelRef?.slice(0, sep);
  const modelId = modelRef?.slice(sep + 1);
  if (sep < 0 || !(provider in PROVIDERS)) throw new UpstreamError(400, 'Unknown model');
  const keys = candidates(user, provider, modelId).slice(0, 4);
  if (!keys.length) throw new UpstreamError(404, 'No key in the pool serves this model right now.');
  let last;
  for (const k of keys) {
    const model = JSON.parse(k.models).find(m => m.id === modelId);
    try {
      return await fn({ provider, key: decrypt(k.enc), model });
    } catch (e) {
      last = e;
      if (e.started) throw e; // output already streamed; can't switch keys mid-answer
      if ([401, 402, 403].includes(e.status)) q.setKeyStatus.run('invalid', k.id);
      else if (!(e.status === 429 || e.status >= 500 || !e.status)) throw e;
    }
  }
  throw last;
}

// ---------------------------------------------------------------- HTTP
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};
function send(res, status, body) {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw new UpstreamError(413, 'Request too large');
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new UpstreamError(400, 'Invalid JSON'); }
}
function auth(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return t ? q.userByToken.get(sha(t)) : undefined;
}
function meOf(user) {
  const paused = exhausted(user);
  return {
    used: usedToday(user), limit: DAILY_LIMIT, resetsAt: resetsAt(), ...eligibility(user),
    keys: q.keysOf.all(user.id).map(k => ({
      id: k.id, provider: k.provider, last4: k.last4, models: JSON.parse(k.models).length,
      status: k.status === 'invalid' ? 'invalid' : paused ? 'paused' : 'active',
    })),
  };
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname}`;
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
  if (route === 'GET /' || route === 'GET /health') return send(res, 200, { ok: true, name: 'waveflow-pool', limit: DAILY_LIMIT });

  if (route === 'POST /v1/register') {
    const token = crypto.randomBytes(32).toString('base64url');
    q.addUser.run(crypto.randomUUID(), sha(token), today(), Date.now());
    return send(res, 200, { token });
  }

  const user = auth(req);
  if (!user) return send(res, 401, { error: 'Unknown device. Reopen the app to register again.' });

  if (route === 'GET /v1/me') return send(res, 200, meOf(user));

  if (route === 'POST /v1/keys') {
    const { key: raw, provider: wanted } = await readJson(req);
    const key = String(raw || '').trim();
    if (key.length < 10 || /\s/.test(key)) return send(res, 400, { error: 'That does not look like an API key.' });
    if (q.keysOf.all(user.id).length >= MAX_KEYS_PER_USER) return send(res, 400, { error: 'Too many keys.' });
    if (q.keyByHash.get(sha(key))) return send(res, 409, { error: 'This key is already in the pool.' });
    if (wanted && !(wanted in PROVIDERS)) return send(res, 400, { error: 'Unknown provider.' });
    let lastErr;
    for (const provider of wanted ? [wanted] : guessProviders(key)) {
      try {
        const models = await listModels(provider, key);
        if (!models.length) throw new UpstreamError(400, 'This key has no usable models.');
        q.addKey.run(user.id, provider, encrypt(key), sha(key), key.slice(-4), JSON.stringify(models), Date.now());
        return send(res, 200, { provider, models: models.length });
      } catch (e) { lastErr = e; }
    }
    return send(res, 400, { error: `The key was rejected (${lastErr?.message || 'unknown error'}).` });
  }

  const delKey = url.pathname.match(/^\/v1\/keys\/(\d+)$/);
  if (req.method === 'DELETE' && delKey) {
    q.delKey.run(Number(delKey[1]), user.id);
    return send(res, 200, { ok: true });
  }

  const elig = eligibility(user);
  if (route === 'GET /v1/models') {
    if (!elig.eligible) return send(res, 403, { error: elig.reason });
    const seen = new Map();
    for (const k of poolKeys()) {
      for (const m of JSON.parse(k.models)) {
        const id = `${k.provider}:${m.id}`;
        if (!seen.has(id)) seen.set(id, { id, name: m.name, kind: m.kind, provider: k.provider });
      }
    }
    return send(res, 200, { models: [...seen.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name)) });
  }

  if (route === 'POST /v1/chat' || route === 'POST /v1/images') {
    const body = await readJson(req);
    if (!elig.eligible) return send(res, 403, { error: elig.reason });
    addUsage(user, 1); // counted up front so parallel requests can't overshoot the limit
    const ctrl = new AbortController();
    res.on('close', () => { if (!res.writableFinished) ctrl.abort(); });
    try {
      if (route === 'POST /v1/images') {
        const image = await withPooledKey(user, body.model, k => relayImage({ ...k, prompt: String(body.prompt || ''), signal: ctrl.signal }));
        return send(res, 200, { image, used: usedToday(user) });
      }
      const messages = normalize(body.messages || []);
      if (!messages.some(m => m.role === 'user')) throw new UpstreamError(400, 'No message to answer.');
      await withPooledKey(user, body.model, async k => {
        const state = { started: false };
        const write = t => {
          if (!state.started) {
            state.started = true;
            res.writeHead(200, { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
          }
          res.write(`data: ${JSON.stringify({ t })}\n\n`);
        };
        try {
          await (k.provider === 'anthropic' ? relayAnthropic : relayOpenAI)({ ...k, messages, write, signal: ctrl.signal });
        } catch (e) { e.started = state.started; throw e; }
        if (!state.started) write('');
      });
      res.end(`data: ${JSON.stringify({ done: true, used: usedToday(user) })}\n\n`);
    } catch (e) {
      if (!e.started) addUsage(user, -1); // nothing was delivered, don't charge the member
      if (ctrl.signal.aborted) return res.end();
      if (res.headersSent) return res.end(`data: ${JSON.stringify({ error: e.message })}\n\n`);
      return send(res, e.status >= 400 && e.status < 500 ? e.status : 502, { error: e.message || 'Upstream error' });
    }
    return;
  }

  send(res, 404, { error: 'Not found' });
}

export function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch(e => {
      if (!res.headersSent) send(res, e.status || 500, { error: e.message || 'Server error' });
      else res.end();
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 8787;
  createServer().listen(port, () => console.log(`waveflow-pool listening on :${port} (daily limit ${DAILY_LIMIT})`));
}
