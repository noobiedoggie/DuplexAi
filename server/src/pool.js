// WaveFlow pool: members add API keys, every member with a working key can use every model behind
// every pooled key, up to DAILY_LIMIT credits per UTC day (bigger models use more credits per
// request, see modelCost). Hitting the limit pauses the member's
// own keys for everyone and blocks them from the pool until midnight UTC.
//
// Web-standard APIs only (fetch, Request/Response, WebCrypto), so the same code runs in the
// Cloudflare Durable Object (src/worker.js) and in the Node tests. `db` is { all(sql, ...p), run(sql, ...p) },
// both synchronous, so a check-then-update with no await in between is atomic.
import Anthropic from '@anthropic-ai/sdk';

const MAX_KEYS_PER_USER = 10;

/** Credits one request uses: roughly what the model costs the key owners, next to a small fast model. */
export function modelCost(provider, id, kind) {
  const m = String(id).toLowerCase();
  if (kind === 'image') return 5;
  if (provider === 'groq' || /:free\b|\bmini\b|nano|flash|haiku|lite|small|tiny|gemma|ministral|deepseek|\b\d{1,2}(\.\d)?b\b/.test(m)) return 1;
  if (/opus|\bo1\b|o3-pro|gpt-[\d.]+-pro|-heavy|ultra|deep-research/.test(m)) return 10;
  return 3;
}
const MAX_BODY = 2_000_000;

// ---------------------------------------------------------------- providers
export const PROVIDERS = {
  openai: 'https://api.openai.com/v1',
  anthropic: null, // official SDK
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  mistral: 'https://api.mistral.ai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  xai: 'https://api.x.ai/v1',
};
const NAMES = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google Gemini', openrouter: 'OpenRouter', groq: 'Groq', mistral: 'Mistral', deepseek: 'DeepSeek', xai: 'xAI' };

function guessProviders(key) {
  if (key.startsWith('sk-ant-')) return ['anthropic'];
  if (key.startsWith('sk-or-')) return ['openrouter'];
  if (key.startsWith('gsk_')) return ['groq'];
  if (key.startsWith('AIza') || key.startsWith('AQ.')) return ['gemini']; // AI Studio issues AQ. keys since mid-2026
  if (key.startsWith('xai-')) return ['xai'];
  if (key.startsWith('sk-proj-') || key.startsWith('sk-svcacct-')) return ['openai'];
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

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
async function upstreamError(res) {
  let msg = await res.text().catch(() => '');
  try { const j = [JSON.parse(msg)].flat()[0]; msg = j.error?.message || j.message || j.detail || msg; } catch { /* plain text */ } // Gemini wraps errors in an array, Mistral uses detail
  return new HttpError(res.status, `${res.status}: ${String(msg).slice(0, 300)}`);
}
function anthropicError(e) {
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return new HttpError(401, e.message);
  if (e instanceof Anthropic.RateLimitError) return new HttpError(429, e.message);
  if (e instanceof Anthropic.APIError) return new HttpError(e.status ?? 502, e.message);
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
    const r = await fetch(PROVIDERS.openrouter + '/key', { headers });
    if (!r.ok) throw await upstreamError(r);
  }
  const r = await fetch(PROVIDERS[provider] + '/models', { headers });
  if (!r.ok) throw await upstreamError(r);
  const data = (await r.json()).data || [];
  return data.map(m => {
    const id = String(m.id).replace(/^models\//, '');
    return { id, name: m.name || id, kind: kindOf(id) };
  }).filter(m => m.kind);
}

// ---------------------------------------------------------------- upstream calls
// Chat answers are streamed back untouched (Anthropic or OpenAI-style SSE) and decoded by the app,
// so the server spends no CPU per token and can't hit the Workers CPU limit on long answers.
const isFallbackModel = id => /^claude-(fable-5-[12]|mythos-5-[12]|opus-5|sonnet-5-5)/.test(id);

/** Merge consecutive same-role turns so every provider accepts the history. */
function normalize(messages) {
  const out = [];
  for (const m of messages) {
    if (m?.role === 'tool' && typeof m.content === 'string' && m.tool_call_id) { out.push({ role: 'tool', tool_call_id: String(m.tool_call_id), content: m.content }); continue; }
    if (m?.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      out.push({ role: 'assistant', content: typeof m.content === 'string' ? m.content : '', tool_calls: m.tool_calls.map(c => ({
        id: String(c.id), type: 'function', function: { name: String(c.function?.name), arguments: String(c.function?.arguments || '{}') },
        ...(c.extra_content && typeof c.extra_content === 'object' && { extra_content: c.extra_content }), // Gemini's thought signature must come back
      })) });
      continue;
    }
    if (!['system', 'user', 'assistant'].includes(m?.role) || typeof m.content !== 'string') continue;
    const last = out.at(-1);
    if (last && last.role === m.role && m.role !== 'system' && !last.tool_calls) last.content += '\n\n' + m.content;
    else out.push({ role: m.role, content: m.content });
  }
  return out;
}

const parseArgs = s => { try { return JSON.parse(s || '{}'); } catch { return {}; } };
/** OpenAI-style messages (tool_calls, role "tool") -> Anthropic turns (tool_use / tool_result blocks). */
function anthropicTurns(messages) {
  const turns = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content };
      const last = turns.at(-1);
      if (last?.role === 'user' && last.content[0]?.type === 'tool_result') last.content.push(block);
      else turns.push({ role: 'user', content: [block] });
    } else if (m.tool_calls) {
      turns.push({ role: 'assistant', content: [...(m.content ? [{ type: 'text', text: m.content }] : []),
        ...m.tool_calls.map(c => ({ type: 'tool_use', id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) }))] });
    } else turns.push({ role: m.role, content: m.content });
  }
  while (turns[0]?.role === 'assistant') turns.shift();
  return turns;
}
async function openAnthropic({ key, model, messages, tools }) {
  const client = new Anthropic({ apiKey: key, maxRetries: 0 });
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const params = {
    model: model.id, max_tokens: Math.min(model.max || 8192, 64000), messages: anthropicTurns(messages), stream: true, ...(system && { system }),
    ...(tools?.length && { tools: tools.map(t => ({ name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object' } })) }),
  };
  try {
    // Current Claude models may decline a request; the server-side fallback re-runs it on a fallback model.
    return await (isFallbackModel(model.id)
      ? client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
      : client.messages.create(params)
    ).asResponse();
  } catch (e) { throw anthropicError(e); }
}

async function openOpenAI({ provider, key, model, messages, tools }) {
  const res = await fetch(PROVIDERS[provider] + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: model.id, messages, stream: true, ...(tools?.length && { tools }) }),
  });
  if (!res.ok) throw await upstreamError(res);
  return res;
}

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function makeImage({ provider, key, model, prompt }) {
  if (provider === 'anthropic') throw new HttpError(400, 'Anthropic has no image generation models');
  const body = { model: model.id, prompt, n: 1 };
  if (/dall-e|grok/.test(model.id)) body.response_format = 'b64_json';
  const res = await fetch(PROVIDERS[provider] + '/images/generations', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await upstreamError(res);
  const img = (await res.json()).data?.[0] || {};
  if (img.b64_json) return `data:image/png;base64,${img.b64_json}`;
  if (img.url) {
    const r = await fetch(img.url);
    return `data:${r.headers.get('content-type') || 'image/png'};base64,${toBase64(new Uint8Array(await r.arrayBuffer()))}`;
  }
  throw new HttpError(502, 'The provider returned no image');
}

// ---------------------------------------------------------------- web search
const WIKI_HEADERS = { 'User-Agent': 'WaveFlow/1.0 (chat app web search)' }; // Wikipedia answers 403 without one, and Workers send none
// Filler words dropped before searching (the whole sentence is the fallback): "who is X" finds X's article. shortcut: English, Spanish, French, Portuguese, Italian
// and German only; other languages still get the plain search, add their words here if they need the retry.
const STOP = new Set(`a an the of to in on at for and or with me my you your i is are was what who how why when where which please can could would tell about make create generate draw paint picture image photo show give
el la los las un una de del que quien quién qué cómo es son por favor dame hazme haz crea genera dibuja imagen foto sobre
le les une des du qui quoi est sont sil plaît stp fais moi crée génère dessine
o os as um uma do da quem é são faz faça cria gera desenha imagem
il lo gli di che chi è per favore fai disegna immagine
der die das ein eine einen von wer was ist sind bitte mach erstelle zeichne bild mir`.split(/\s+/));

/** A Gemini model that can ground answers in Google Search. */
const searchModel = models => (models.find(m => m.id === 'gemini-flash-latest')
  || models.find(m => /flash/.test(m.id) && !/image|tts|live|audio|preview|exp/.test(m.id))
  || models.find(m => /flash/.test(m.id) && !/image|tts|live|audio/.test(m.id)))?.id;

/** Google Search through Gemini's grounding tool. Returns null when Gemini answered without searching. */
async function googleSearch(key, model, prompt) {
  const send = auth => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], tools: [{ google_search: {} }] }),
  });
  // AIza keys go in x-goog-api-key, the newer AQ. keys as a bearer token; try the other way if refused.
  const [first, second] = key.startsWith('AIza') ? [{ 'x-goog-api-key': key }, { Authorization: `Bearer ${key}` }] : [{ Authorization: `Bearer ${key}` }, { 'x-goog-api-key': key }];
  let res = await send(first);
  if (res.status === 401 || res.status === 403) res = await send(second);
  if (!res.ok) throw await upstreamError(res);
  const c = (await res.json()).candidates?.[0];
  const sources = uniqueSources((c?.groundingMetadata?.groundingChunks || []).map(g => g.web && { title: g.web.title, url: g.web.uri }));
  const text = (c?.content?.parts || []).map(p => p.text || '').join('').trim();
  return sources.length && text ? { text, sources } : null;
}

/** Claude's web search tool: Claude searches, reads the pages it finds and writes the brief with citations. */
async function claudeSearch(key, model, prompt) {
  const msg = await new Anthropic({ apiKey: key, maxRetries: 0 }).messages.create({
    model, max_tokens: 1024, messages: [{ role: 'user', content: prompt }],
    tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
  }).catch(e => { throw anthropicError(e); });
  const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  const sources = uniqueSources(msg.content.flatMap(b => b.citations || []));
  return sources.length && text ? { text, sources } : null;
}

/** OpenAI's web search tool, through the Responses API. */
async function openaiSearch(key, model, prompt) {
  const res = await fetch(PROVIDERS.openai + '/responses', {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: prompt, tools: [{ type: 'web_search' }] }),
  });
  if (!res.ok) throw await upstreamError(res);
  const parts = ((await res.json()).output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).filter(c => c.type === 'output_text');
  const text = parts.map(c => c.text).join('').trim();
  const sources = uniqueSources(parts.flatMap(c => c.annotations || []).filter(a => a.type === 'url_citation'));
  return sources.length && text ? { text, sources } : null;
}

/** Web links only, each once, at most 6. */
const uniqueSources = list => [...new Map(list.filter(s => /^https?:/.test(s?.url || ''))
  .map(s => [s.url, { title: s.title || new URL(s.url).hostname, url: s.url }])).values()].slice(0, 6);
const chatModel = (models, ...prefs) => prefs.map(re => models.find(m => m.kind === 'chat' && re.test(m.id))).find(Boolean)?.id;
/** Providers whose keys can search the whole web, and the model each searches with. */
const ENGINES = {
  gemini: { name: 'Google', model: searchModel, run: googleSearch },
  anthropic: { name: 'Web', model: ms => chatModel(ms, /haiku/, /sonnet/, /./), run: claudeSearch },
  openai: { name: 'Web', model: ms => chatModel(ms.filter(m => !/audio|realtime|tts|transcribe|search|nano|codex/.test(m.id)), /^gpt-.*mini/, /^gpt-/), run: openaiSearch },
};

/** Wikipedia, for everyone and as the fallback: the intros of the best matching articles, from the Wikipedia
 *  in the reader's language (lang like "fr-FR") when it has them, else English. */
async function wikiSearch(query, lang) {
  const code = String(lang || '').toLowerCase().split('-')[0].replace(/^nb$/, 'no'); // Norwegian Bokmål's Wikipedia is "no"
  const keywords = query.split(/\s+/).filter(w => !STOP.has(w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''))).join(' ');
  for (const wiki of new Set([/^[a-z]{2,3}$/.test(code) ? code : 'en', 'en'])) {
    const base = `https://${wiki}.wikipedia.org`;
    const find = async q => {
      try {
        const r = await fetch(`${base}/w/rest.php/v1/search/page?limit=3&q=${encodeURIComponent(q)}`, { headers: WIKI_HEADERS });
        return r.ok ? (await r.json()).pages || [] : [];
      } catch { return []; } // e.g. no Wikipedia in that language
    };
    let pages = await find(keywords || query);
    if (!pages.length && keywords && keywords !== query) pages = await find(query);
    if (!pages.length) continue;
    const intros = await Promise.all(pages.map(async p => {
      const r = await fetch(`${base}/api/rest_v1/page/summary/${encodeURIComponent(p.key)}`, { headers: WIKI_HEADERS }).catch(() => null);
      return r?.ok ? (await r.json()).extract : '';
    }));
    return {
      text: pages.map((p, i) => `${p.title}${p.description ? ` (${p.description})` : ''}: ${intros[i] || ''}`).join('\n\n'),
      sources: pages.map(p => ({ title: p.title, url: `${base}/wiki/${encodeURIComponent(p.key)}` })),
    };
  }
  return { text: '', sources: [] };
}

// ---------------------------------------------------------------- key value
// A key adds +1 daily credit per dollar it is worth, up to +500: its balance where the provider reports
// one (OpenRouter, DeepSeek), otherwise what its usage tier means was spent (OpenAI, Anthropic, read from
// rate-limit headers on a 1-token request). shortcut: other providers count as $0 until they expose a balance.
const OPENAI_TIERS = [[50e6, 1000, 5], [7e6, 250, 4], [3e6, 100, 3], [1e6, 50, 2], [0, 5, 1]]; // [tokens/min of a mini model, $, tier]
const ANTHROPIC_TIERS = [[1.8e6, 400, 4], [700e3, 200, 3], [200e3, 40, 2], [0, 5, 1]]; // [input tokens/min, $, tier]
export async function keyValue(provider, key, models) {
  const worth = (usd, value) => ({ bonus: Math.min(500, Math.max(0, Math.round(usd))), value });
  const balance = usd => worth(usd, `$${Math.max(0, Math.round(usd))} balance`);
  const tier = (table, perMin) => { const [, usd, t] = table.find(([min]) => perMin >= min); return worth(usd, `Tier ${t}`); };
  const pick = re => (models.find(m => m.kind === 'chat' && re.test(m.id)) || models.find(m => m.kind === 'chat'))?.id;
  const auth = { Authorization: `Bearer ${key}` };
  try {
    if (provider === 'openrouter') {
      const c = await fetch(PROVIDERS.openrouter + '/credits', { headers: auth });
      if (c.ok) { const d = (await c.json()).data || {}; return balance(d.total_credits - d.total_usage); }
      const k = (await (await fetch(PROVIDERS.openrouter + '/key', { headers: auth })).json()).data || {};
      if (k.limit_remaining != null) return balance(k.limit_remaining);
    } else if (provider === 'deepseek') {
      const infos = (await (await fetch('https://api.deepseek.com/user/balance', { headers: auth })).json()).balance_infos || [];
      const b = infos.find(i => i.currency === 'USD') || infos.find(i => i.currency === 'CNY');
      if (b) return balance(Number(b.total_balance) / (b.currency === 'CNY' ? 7.2 : 1));
    } else if (provider === 'openai') {
      const r = await fetch(PROVIDERS.openai + '/chat/completions', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: pick(/nano|mini/), messages: [{ role: 'user', content: 'Hi' }], max_completion_tokens: 16 }),
      });
      const tpm = Number(r.headers.get('x-ratelimit-limit-tokens'));
      if (r.ok && tpm) return tier(OPENAI_TIERS, tpm);
    } else if (provider === 'anthropic') {
      const r = await new Anthropic({ apiKey: key, maxRetries: 0 }).messages
        .create({ model: pick(/haiku/), max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] }).asResponse();
      const itpm = Number(r.headers.get('anthropic-ratelimit-input-tokens-limit'));
      if (itpm) return tier(ANTHROPIC_TIERS, itpm);
    }
  } catch { /* a key we can't value counts as $0 */ }
  return { bonus: 0, value: null };
}

// ---------------------------------------------------------------- HTTP helpers
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
async function readJson(req) {
  if (Number(req.headers.get('content-length')) > MAX_BODY) throw new HttpError(413, 'Request too large');
  const text = await req.text();
  if (text.length > MAX_BODY) throw new HttpError(413, 'Request too large');
  try { return JSON.parse(text || '{}'); } catch { throw new HttpError(400, 'Invalid JSON'); }
}
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const b64 = bytes => btoa(String.fromCharCode(...bytes));
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const today = () => new Date().toISOString().slice(0, 10);
const resetsAt = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
const randomToken = () => toBase64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' })[c]);
const bearer = req => (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');

// ---------------------------------------------------------------- the pool
export class PoolCore {
  /** pcSocket(pcId) returns the live WebSocket of a linked PC (Durable Object only). */
  constructor(db, env = {}, pcSocket = () => null) {
    this.db = db;
    this.pcSocket = pcSocket;
    this.calls = new Map(); // relayed phone -> PC calls in flight: id -> { writer, ws }
    this.pairFails = { minute: 0, n: 0 };
    this.limit = Number(env.DAILY_LIMIT) || 100;
    this.secret = env.POOL_SECRET;
    db.run('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)');
    db.run('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, day TEXT, used INTEGER NOT NULL DEFAULT 0, created INTEGER)');
    db.run(`CREATE TABLE IF NOT EXISTS keys (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, provider TEXT NOT NULL,
      enc TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, last4 TEXT, models TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', created INTEGER)`);
    for (const col of ['bonus INTEGER NOT NULL DEFAULT 0', 'value TEXT', 'valued_on TEXT']) {
      try { db.run(`ALTER TABLE keys ADD COLUMN ${col}`); } catch { /* added on an earlier start */ }
    }
    db.run('CREATE TABLE IF NOT EXISTS pcs (id TEXT PRIMARY KEY, secret_hash TEXT UNIQUE NOT NULL, name TEXT, code TEXT, code_expires INTEGER, created INTEGER)');
    db.run('CREATE TABLE IF NOT EXISTS pc_links (token_hash TEXT PRIMARY KEY, pc_id TEXT NOT NULL, created INTEGER)');
  }

  // --- PC link: a PC registers, shows a short code, a phone redeems it and can then call the PC through this server
  async pcBySecret(secret) { return secret && this.db.all('SELECT * FROM pcs WHERE secret_hash = ?', await sha(secret))[0]; }
  async pcRoute(req, route) {
    if (route === 'POST /v1/pc/register') {
      const { name } = await readJson(req);
      const id = crypto.randomUUID();
      const secret = randomToken();
      this.db.run('INSERT INTO pcs (id, secret_hash, name, created) VALUES (?, ?, ?, ?)', id, await sha(secret), String(name || 'PC').slice(0, 40), Date.now());
      return json(200, { id, secret });
    }
    if (route === 'POST /v1/pc/code') {
      const pc = await this.pcBySecret(bearer(req));
      if (!pc) return json(401, { error: 'Unknown PC' });
      let code;
      do code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, '0');
      while (this.db.all('SELECT 1 FROM pcs WHERE code = ? AND code_expires > ?', code, Date.now()).length);
      const expires = Date.now() + 10 * 60_000;
      this.db.run('UPDATE pcs SET code = ?, code_expires = ? WHERE id = ?', code, expires, pc.id);
      return json(200, { code, expires });
    }
    if (route === 'POST /v1/pc/pair') {
      // shortcut: one global limit of 30 wrong codes a minute keeps guessing a 6-digit code impractical; per-IP limits if the pool grows.
      const minute = Math.floor(Date.now() / 60_000);
      if (this.pairFails.minute !== minute) this.pairFails = { minute, n: 0 };
      if (this.pairFails.n >= 30) return json(429, { error: 'Too many tries. Wait a minute and try again.' });
      const code = String((await readJson(req)).code || '').replace(/\D/g, '');
      const pc = code.length === 6 && this.db.all('SELECT * FROM pcs WHERE code = ? AND code_expires > ?', code, Date.now())[0];
      if (!pc) { this.pairFails.n++; return json(400, { error: 'That code is wrong or expired. Get a new one in WaveFlow on your PC.' }); }
      const token = randomToken();
      this.db.run('INSERT INTO pc_links (token_hash, pc_id, created) VALUES (?, ?, ?)', await sha(token), pc.id, Date.now());
      this.db.run('UPDATE pcs SET code = NULL WHERE id = ?', pc.id);
      return json(200, { token, name: pc.name });
    }
    if (route === 'POST /v1/pc/call') {
      const link = this.db.all('SELECT pc_id FROM pc_links WHERE token_hash = ?', await sha(bearer(req)))[0];
      if (!link) return json(401, { error: 'This phone is not connected to a PC anymore. Connect it again in Settings.' });
      const { method, payload } = await readJson(req);
      const ws = this.pcSocket(link.pc_id);
      if (!ws) return json(503, { error: 'Your PC is offline. Open WaveFlow on your PC and try again.' });
      const id = crypto.randomUUID();
      const { readable, writable } = new TransformStream();
      this.calls.set(id, { writer: writable.getWriter(), ws });
      ws.send(JSON.stringify({ id, method: String(method), payload }));
      return new Response(readable, { headers: { ...CORS, 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' } });
    }
    return json(404, { error: 'Not found' });
  }
  /** A message from a linked PC: {id, ev: [name, ...args], end}. Each event becomes one NDJSON line for the phone. */
  pcMessage(raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const call = this.calls.get(m.id);
    if (!call) return;
    const finish = () => { this.calls.delete(m.id); call.writer.close().catch(() => {}); };
    call.writer.write(enc.encode(JSON.stringify(m.ev) + '\n')).catch(() => { // the phone went away: stop the work on the PC
      this.calls.delete(m.id);
      try { call.ws.send(JSON.stringify({ id: m.id, method: 'cancel' })); } catch { /* PC gone too */ }
    });
    if (m.end) finish();
  }
  /** A PC socket closed: end its calls in flight. */
  pcGone(ws) {
    for (const [id, c] of this.calls) {
      if (c.ws !== ws) continue;
      this.calls.delete(id);
      c.writer.write(enc.encode(JSON.stringify(['error', 'Your PC disconnected.']) + '\n')).then(() => c.writer.close()).catch(() => {});
    }
  }

  // --- encryption at rest (AES-256-GCM)
  async cryptoKey() {
    if (!this._key) {
      let raw;
      if (this.secret) raw = await crypto.subtle.digest('SHA-256', enc.encode(this.secret));
      else {
        // shortcut: without a POOL_SECRET the key lives next to the data, so it only guards against leaked rows; set POOL_SECRET for real separation.
        let row = this.db.all("SELECT v FROM meta WHERE k = 'key'")[0];
        if (!row) { this.db.run("INSERT OR IGNORE INTO meta (k, v) VALUES ('key', ?)", b64(crypto.getRandomValues(new Uint8Array(32)))); row = this.db.all("SELECT v FROM meta WHERE k = 'key'")[0]; }
        raw = unb64(row.v);
      }
      this._key = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    }
    return this._key;
  }
  async encrypt(text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await this.cryptoKey(), enc.encode(text)));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv); out.set(ct, 12);
    return toBase64(out);
  }
  async decrypt(b64text) {
    const buf = unb64(b64text);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.subarray(0, 12) }, await this.cryptoKey(), buf.subarray(12)));
  }

  // --- quota
  user(id) { return this.db.all('SELECT * FROM users WHERE id = ?', id)[0]; }
  usedToday(u) { return u.day === today() ? u.used : 0; }
  /** Today's credits: the base allowance plus what the member's working keys are worth. */
  limitOf(userId) { return this.limit + this.db.all("SELECT COALESCE(SUM(bonus), 0) AS b FROM keys WHERE user_id = ? AND status = 'active'", userId)[0].b; }
  exhausted(u) { return this.usedToday(u) >= this.limitOf(u.id); }
  /** Re-values the member's keys once a day (balances go down as they are spent). */
  async valueKeys(userId) {
    await Promise.all(this.keysOf(userId).filter(k => k.status === 'active' && k.valued_on !== today()).map(async k => {
      const v = await keyValue(k.provider, await this.decrypt(k.enc), JSON.parse(k.models));
      this.db.run('UPDATE keys SET bonus = ?, value = ?, valued_on = ? WHERE id = ?', v.bonus, v.value, today(), k.id);
    }));
  }
  keysOf(userId) { return this.db.all('SELECT * FROM keys WHERE user_id = ? ORDER BY id', userId); }
  /** Keys that currently serve the pool: valid and owned by a member still under today's limit. */
  poolKeys() {
    return this.db.all("SELECT k.*, u.day AS u_day, u.used AS u_used FROM keys k JOIN users u ON u.id = k.user_id WHERE k.status = 'active'")
      .filter(k => !this.exhausted({ id: k.user_id, day: k.u_day, used: k.u_used }));
  }
  eligibility(u) {
    const keys = this.keysOf(u.id);
    if (!keys.length) return { eligible: false, reason: 'Add an API key to join the pool and unlock shared models.' };
    if (!keys.some(k => k.status === 'active')) return { eligible: false, reason: 'Your API key stopped working. Add a valid key to use shared models.' };
    if (this.exhausted(u)) return { eligible: false, reason: `You used all ${this.limitOf(u.id)} of today's credits. Your key is out of the pool and shared models unlock again at midnight UTC.` };
    return { eligible: true };
  }
  /** Atomic check-and-count: returns the eligibility verdict and charges `cost` credits if allowed. */
  charge(userId, cost) {
    const u = this.user(userId);
    const elig = this.eligibility(u);
    const left = this.limitOf(userId) - this.usedToday(u);
    if (elig.eligible && cost > left) return { eligible: false, reason: `This model uses ${cost} credits and you have ${left} left today. Pick a lighter model, or wait for midnight UTC.` };
    if (elig.eligible) this.db.run('UPDATE users SET used = CASE WHEN day = ? THEN used + ? ELSE ? END, day = ? WHERE id = ?', today(), cost, cost, today(), userId);
    return elig;
  }
  refund(userId, cost) { this.db.run('UPDATE users SET used = MAX(0, used - ?) WHERE id = ? AND day = ?', cost, userId, today()); }

  /** Runs fn with pooled keys until one works: own keys first, then others at random. Bad keys are retired. */
  async withPooledKey(userId, modelRef, fn) {
    const sep = String(modelRef || '').indexOf(':');
    const provider = modelRef?.slice(0, sep);
    const modelId = modelRef?.slice(sep + 1);
    if (sep < 0 || !(provider in PROVIDERS)) throw new HttpError(400, 'Unknown model');
    const keys = this.poolKeys().filter(k => k.provider === provider && JSON.parse(k.models).some(m => m.id === modelId));
    const mine = keys.filter(k => k.user_id === userId);
    const others = keys.filter(k => k.user_id !== userId).sort(() => Math.random() - 0.5);
    const order = [...mine, ...others].slice(0, 4);
    if (!order.length) throw new HttpError(404, 'No key in the pool serves this model right now.');
    let last;
    for (const k of order) {
      const model = JSON.parse(k.models).find(m => m.id === modelId);
      try {
        return await fn({ provider, key: await this.decrypt(k.enc), model });
      } catch (e) {
        last = e;
        if ([401, 402, 403].includes(e.status)) this.db.run("UPDATE keys SET status = 'invalid' WHERE id = ?", k.id);
        else if (!(e.status === 429 || e.status >= 500 || !e.status)) throw e;
      }
    }
    throw last;
  }

  me(u) {
    const paused = this.exhausted(u);
    const active = this.poolKeys();
    return {
      used: this.usedToday(u), limit: this.limitOf(u.id), base: this.limit, resetsAt: resetsAt(), ...this.eligibility(u),
      pool: { members: new Set(active.map(k => k.user_id)).size, keys: active.length },
      keys: this.keysOf(u.id).map(k => ({
        id: k.id, provider: k.provider, last4: k.last4, models: JSON.parse(k.models).length, bonus: k.status === 'invalid' ? 0 : k.bonus, value: k.value,
        status: k.status === 'invalid' ? 'invalid' : paused ? 'paused' : 'active',
      })),
    };
  }

  // --- routes
  async handle(req) {
    try {
      return await this.route(req);
    } catch (e) {
      return json(e.status >= 400 && e.status < 600 ? e.status : 500, { error: e.message || 'Server error' });
    }
  }

  async route(req) {
    const url = new URL(req.url);
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (route === 'GET /' || route === 'GET /health') return json(200, { ok: true, name: 'waveflow-pool', limit: this.limit });

    if (url.pathname.startsWith('/v1/pc/')) return this.pcRoute(req, route);
    if (route === 'POST /v1/register') {
      const token = randomToken();
      this.db.run('INSERT INTO users (id, token_hash, day, used, created) VALUES (?, ?, ?, 0, ?)', crypto.randomUUID(), await sha(token), today(), Date.now());
      return json(200, { token });
    }

    const token = bearer(req);
    const found = token && this.db.all('SELECT id FROM users WHERE token_hash = ?', await sha(token))[0];
    if (!found) return json(401, { error: 'Unknown device. Reopen the app to register again.' });
    const userId = found.id;

    if (route === 'GET /v1/me') { await this.valueKeys(userId); return json(200, this.me(this.user(userId))); }

    if (route === 'POST /v1/keys') {
      const { key: raw, provider: wanted } = await readJson(req);
      const key = String(raw || '').trim();
      if (key.length < 10 || /\s/.test(key)) return json(400, { error: 'That does not look like an API key.' });
      if (this.keysOf(userId).length >= MAX_KEYS_PER_USER) return json(400, { error: 'Too many keys.' });
      const keyHash = await sha(key);
      if (this.db.all('SELECT id FROM keys WHERE key_hash = ?', keyHash).length) return json(409, { error: 'This key is already in the pool.' });
      if (wanted && !(wanted in PROVIDERS)) return json(400, { error: 'Unknown provider.' });
      let firstErr, firstProvider;
      for (const provider of wanted ? [wanted] : guessProviders(key)) {
        try {
          const models = await listModels(provider, key);
          if (!models.length) throw new HttpError(400, 'This key has no usable models.');
          this.db.run('INSERT OR IGNORE INTO keys (user_id, provider, enc, key_hash, last4, models, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
            userId, provider, await this.encrypt(key), keyHash, key.slice(-4), JSON.stringify(models), Date.now());
          await this.valueKeys(userId);
          const added = this.db.all('SELECT bonus, value FROM keys WHERE key_hash = ?', keyHash)[0];
          return json(200, { provider, models: models.length, bonus: added.bonus, value: added.value });
        } catch (e) { if (!firstErr) { firstErr = e; firstProvider = provider; } } // report the most likely provider's answer
      }
      return json(400, { error: `${NAMES[firstProvider]} rejected this key (${firstErr.message}).` });
    }

    const delKey = url.pathname.match(/^\/v1\/keys\/(\d+)$/);
    if (req.method === 'DELETE' && delKey) {
      this.db.run('DELETE FROM keys WHERE id = ? AND user_id = ?', Number(delKey[1]), userId);
      return json(200, { ok: true });
    }

    if (route === 'GET /v1/models') {
      const elig = this.eligibility(this.user(userId));
      if (!elig.eligible) return json(403, { error: elig.reason });
      const seen = new Map();
      for (const k of this.poolKeys()) {
        for (const m of JSON.parse(k.models)) {
          const id = `${k.provider}:${m.id}`;
          if (!seen.has(id)) seen.set(id, { id, name: m.name, kind: m.kind, provider: k.provider, cost: modelCost(k.provider, m.id, m.kind) });
        }
      }
      return json(200, { models: [...seen.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name)) });
    }

    if (route === 'POST /v1/search') {
      const body = await readJson(req);
      const query = String(body.query || '').trim().slice(0, 400);
      if (!query) return json(400, { error: 'Nothing to search for.' });
      // Members (1 credit): the whole web, through a pooled key whose provider can search (own keys first, then
      // the others in random order, 3 tries at most). Wikipedia for everyone else and as the fallback.
      const engineOf = k => { const e = ENGINES[k.provider]; const model = e?.model(JSON.parse(k.models)); return model && { ...e, model }; };
      const keys = this.poolKeys().filter(engineOf);
      const order = [...keys.filter(k => k.user_id === userId), ...keys.filter(k => k.user_id !== userId).sort(() => Math.random() - 0.5)].slice(0, 3);
      let note = keys.length ? '' : 'No key in the pool can search the whole web yet. Add a Gemini, Claude or OpenAI key.';
      const elig = keys.length ? this.charge(userId, 1) : null;
      if (elig && !elig.eligible) note = elig.reason;
      if (elig?.eligible) {
        const earlier = body.context ? `Earlier message, for context: """${String(body.context).slice(0, 300)}"""\n` : '';
        const prompt = body.image
          ? `Search the web to find out what the people, characters, places or things in this image request look like, then describe their appearance in English (image models follow it best), in under 120 words.\n${earlier}Request: """${query}"""`
          : `Search the web, read the most useful pages, and write a factual brief (up to 400 words) with everything needed to answer this message well: key facts, names, numbers, dates, latest news, and the details an expert would mention. Write it in the language of the message.\n${earlier}Message: """${query}"""`;
        for (const k of order) {
          const e = engineOf(k);
          try {
            // Not withPooledKey: a failed search must never retire a key that works for chat.
            const found = await e.run(await this.decrypt(k.enc), e.model, prompt);
            if (found) return json(200, { engine: e.name, ...found });
            note = 'The web search found nothing.';
          } catch (err) {
            // Another member's provider error can quote part of their key, so only your own key's error is shown.
            note = `The web search failed${k.user_id === userId ? ` (${err.message})` : ''}.`;
          }
        }
        this.refund(userId, 1);
      }
      return json(200, { engine: 'Wikipedia', note, ...await wikiSearch(query, body.lang).catch(() => ({ text: '', sources: [] })) });
    }

    if (route === 'POST /v1/chat' || route === 'POST /v1/images') {
      const body = await readJson(req);
      const ref = String(body.model || '');
      const cost = modelCost(ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1), route === 'POST /v1/images' ? 'image' : 'chat');
      const elig = this.charge(userId, cost); // counted up front so parallel requests can't overshoot the limit
      if (!elig.eligible) return json(403, { error: elig.reason });
      try {
        if (route === 'POST /v1/images') {
          const image = await this.withPooledKey(userId, body.model, k => makeImage({ ...k, prompt: String(body.prompt || '') }));
          return json(200, { image });
        }
        const messages = normalize(body.messages || []);
        if (!messages.some(m => m.role === 'user')) throw new HttpError(400, 'No message to answer.');
        const tools = Array.isArray(body.tools) ? body.tools.filter(t => t?.function?.name) : [];
        const up = await this.withPooledKey(userId, body.model, k => (k.provider === 'anthropic' ? openAnthropic : openOpenAI)({ ...k, messages, tools }));
        return new Response(up.body, { headers: { ...CORS, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } });
      } catch (e) {
        this.refund(userId, cost); // nothing was delivered, don't charge the member
        throw e;
      }
    }

    return json(404, { error: 'Not found' });
  }
}
