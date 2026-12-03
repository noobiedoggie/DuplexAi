// WaveFlow for PC. Serves the WaveFlow UI on http://127.0.0.1:4848 and gives it the same native bridge as the
// Android app, backed by this PC: GGUF models run with llama.cpp (node-llama-cpp), apps like Roblox Studio and
// Blender plug in as MCP tools, and a link to the pool server lets a paired phone use this PC's models and tools.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.WAVEFLOW_PORT) || 4848;
const POOL_URL = process.env.WAVEFLOW_POOL || 'https://duplexai.noobiedoggie36.workers.dev';
const HOME = process.env.WAVEFLOW_HOME || path.join(os.homedir(), 'WaveFlow');
const MODELS = path.join(HOME, 'models');
const CONFIG = path.join(HOME, 'config.json');
const WEB = [path.join(HERE, 'web'), path.join(HERE, '../app/src/main/assets/web')].find(d => fs.existsSync(d));
const WIN = process.platform === 'win32';
fs.mkdirSync(MODELS, { recursive: true });

// ---------------------------------------------------------------- PC model catalog (bigger than the phone's)
const HF = 'https://huggingface.co/';
export const CATALOG = [
  ['qwen35-4b', 'Qwen3.5 4B', 'unsloth/Qwen3.5-4B-GGUF', 'Qwen3.5-4B-Q4_K_M.gguf', 2.74, 6, ['Fast', 'Tools']],
  ['qwen35-9b', 'Qwen3.5 9B', 'unsloth/Qwen3.5-9B-GGUF', 'Qwen3.5-9B-Q4_K_M.gguf', 5.68, 8, ['General', 'Tools']],
  ['qwen25-coder-14b', 'Qwen2.5 Coder 14B', 'Qwen/Qwen2.5-Coder-14B-Instruct-GGUF', 'qwen2.5-coder-14b-instruct-q4_k_m.gguf', 8.99, 12, ['Coding']],
  ['qwen3-14b', 'Qwen3 14B', 'ggml-org/Qwen3-14B-GGUF', 'Qwen3-14B-Q4_K_M.gguf', 9.0, 12, ['Reasoning', 'Tools']],
  ['gpt-oss-20b', 'gpt-oss 20B', 'ggml-org/gpt-oss-20b-GGUF', 'gpt-oss-20b-MXFP4.gguf', 12.11, 16, ['Reasoning', 'Tools']],
  ['devstral-24b', 'Devstral Small 2 24B', 'unsloth/Devstral-Small-2-24B-Instruct-2512-GGUF', 'Devstral-Small-2-24B-Instruct-2512-Q4_K_M.gguf', 14.33, 20, ['Coding agent']],
  ['gemma4-26b', 'Gemma 4 26B A4B', 'ggml-org/gemma-4-26B-A4B-it-GGUF', 'gemma-4-26B-A4B-it-Q4_0.gguf', 14.62, 18, ['General', 'Fast']],
  ['qwen35-27b', 'Qwen3.5 27B', 'unsloth/Qwen3.5-27B-GGUF', 'Qwen3.5-27B-Q4_K_M.gguf', 16.74, 24, ['Smart', 'Tools']],
  ['gemma4-31b', 'Gemma 4 31B', 'ggml-org/gemma-4-31B-it-GGUF', 'gemma-4-31B-it-Q4_0.gguf', 17.99, 24, ['Smart']],
  ['glm47-flash', 'GLM-4.7 Flash', 'unsloth/GLM-4.7-Flash-GGUF', 'GLM-4.7-Flash-Q4_K_M.gguf', 18.31, 24, ['Coding', 'Tools']],
  ['qwen3-coder-30b', 'Qwen3 Coder 30B A3B', 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF', 'Qwen3-Coder-30B-A3B-Instruct-Q4_K_M.gguf', 18.56, 24, ['Coding', 'Fast']],
  ['qwen35-35b', 'Qwen3.5 35B A3B', 'unsloth/Qwen3.5-35B-A3B-GGUF', 'Qwen3.5-35B-A3B-Q4_K_M.gguf', 22.02, 32, ['Best', 'Fast']],
].map(([id, name, repo, file, size, ram, tags]) => ({ id, name, kind: 'chat', repo, file, size, ram, tags, url: `${HF}${repo}/resolve/main/${file}` }));

// MCP servers people use the most get one-tap presets; anything else is added by command or URL.
export const PRESETS = {
  roblox: {
    name: 'Roblox Studio',
    help: 'In Roblox Studio open Assistant, click … then Manage MCP Servers, and turn on "Enable Studio as MCP server". Keep Studio open with a place loaded.',
    command: WIN ? path.join(process.env.LOCALAPPDATA || 'C:\\', 'Roblox', 'mcp.bat') : '/Applications/RobloxStudio.app/Contents/MacOS/StudioMCP', args: [],
  },
  blender: {
    name: 'Blender',
    help: 'Install uv (docs.astral.sh/uv) and run "uvx mcp-for-blender install-addon". In Blender enable the "MCP for Blender" add-on, then in the 3D view sidebar (N) open its tab and click "Connect to MCP server".',
    command: 'uvx', args: ['mcp-for-blender'], env: { DISABLE_TELEMETRY: 'true' },
  },
};

// ---------------------------------------------------------------- config + live state
const cfg = (() => { try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); } catch { return {}; } })();
cfg.mcp ||= [];
const saveCfg = () => fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));

const downloads = {}; // file -> { status, done, total, ctrl }
const mcp = new Map(); // server id -> { client, tools, status, error }
const link = { online: false };
let gpu = '';
const clients = new Set(); // open /pc/events streams

function files() {
  return fs.readdirSync(MODELS).filter(f => f.endsWith('.gguf')).map(f => ({ file: f, size: fs.statSync(path.join(MODELS, f)).size }));
}
export function state() {
  let freeGB = 0;
  try { const s = fs.statfsSync(MODELS); freeGB = s.bavail * s.bsize / 1e9; } catch { /* unknown */ }
  return {
    device: { ramGB: os.totalmem() / 1e9, freeGB, gpu },
    files: files(),
    downloads: Object.fromEntries(Object.entries(downloads).map(([f, d]) => [f, { status: d.status, done: d.done, total: d.total }])),
    mcp: cfg.mcp.map(s => {
      const live = mcp.get(s.id) || {};
      return { id: s.id, name: s.name, preset: s.preset, status: live.status || 'off', error: live.error, tools: live.tools?.length || 0, help: PRESETS[s.preset]?.help };
    }),
    link: { paired: !!cfg.pc, online: link.online },
  };
}
let pushT = 0;
function pushState() {
  pushT ||= setTimeout(() => {
    pushT = 0;
    const data = `data: ${JSON.stringify(state())}\n\n`;
    for (const res of clients) res.write(data);
  }, 300);
}

// ---------------------------------------------------------------- downloads (resumable)
async function download(url, file) {
  if (!/^https:\/\//.test(url) || !/^[\w.-]+\.gguf$/i.test(file)) return 'Paste an https link ending in .gguf';
  if (downloads[file]?.status === 'running') return '';
  const part = path.join(MODELS, file + '.part');
  const d = downloads[file] = { status: 'running', done: 0, total: 0, ctrl: new AbortController() };
  pushState();
  (async () => {
    try {
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      const res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal: d.ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const resumed = res.status === 206;
      d.done = resumed ? have : 0;
      d.total = d.done + Number(res.headers.get('content-length') || 0);
      const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
      for await (const chunk of res.body) {
        if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
        d.done += chunk.length;
        pushState();
      }
      await new Promise((ok, fail) => out.end(e => (e ? fail(e) : ok())));
      fs.renameSync(part, path.join(MODELS, file));
      delete downloads[file];
    } catch (e) {
      if (d.ctrl.signal.aborted) delete downloads[file];
      else { d.status = 'failed'; console.error(`Download of ${file} failed:`, e.message); }
    }
    pushState();
  })();
  return '';
}
function cancelDownload(file) {
  downloads[file]?.ctrl.abort();
  delete downloads[file];
  fs.rmSync(path.join(MODELS, file + '.part'), { force: true });
  pushState();
}
function deleteFile(file) {
  if (!/^[\w.-]+\.gguf$/i.test(file)) return;
  return exclusive(async () => { // never pull a model out from under a running answer
    if (loaded?.file === file) { await loaded.model.dispose(); loaded = null; }
    fs.rmSync(path.join(MODELS, file), { force: true });
    pushState();
  });
}

// ---------------------------------------------------------------- MCP tools
async function connectMcp(s) {
  const old = mcp.get(s.id);
  const entry = { status: 'connecting', tools: [] };
  mcp.set(s.id, entry);
  pushState();
  await old?.client?.close().catch(() => {});
  try {
    if (!s.url && path.isAbsolute(s.command) && !fs.existsSync(s.command)) throw new Error(`${s.name} was not found on this PC.`);
    const client = new Client({ name: 'WaveFlow', version: '1.0.0' });
    const transport = s.url
      ? new StreamableHTTPClientTransport(new URL(s.url))
      : new StdioClientTransport({ command: s.command, args: s.args || [], env: { ...process.env, ...s.env }, stderr: 'ignore' });
    client.onclose = () => { if (entry.client === client) { entry.status = 'error'; entry.error = 'Disconnected. Tap retry after opening the app.'; pushState(); } };
    await withTimeout(client.connect(transport), 30_000, 'The app did not answer. Is it open?');
    entry.tools = (await client.listTools()).tools;
    Object.assign(entry, { client, status: 'connected', error: undefined });
  } catch (e) {
    entry.status = 'error';
    entry.error = e.code === 'ENOENT' ? `"${s.command}" is not installed on this PC.` : e.message;
  }
  pushState();
}
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);

/** Connected tools with model-safe function names ("blender__get_scene_info"). */
function mcpTools() {
  const out = [];
  for (const s of cfg.mcp) {
    const live = mcp.get(s.id);
    if (live?.status !== 'connected') continue;
    const prefix = s.name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 20) || 'tool';
    for (const t of live.tools) {
      let fn = `${prefix}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 60);
      while (out.some(x => x.fn === fn)) fn += '_'; // two servers with the same name
      out.push({ fn, server: s, live, tool: t });
    }
  }
  return out;
}
async function callTool(t, args, emit, n) {
  const info = { n, server: t.server.name, name: t.tool.name };
  emit('tool', { ...info, state: 'running' });
  try {
    const r = await t.live.client.callTool({ name: t.tool.name, arguments: args || {} });
    const text = (r.content || []).map(c => (c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : JSON.stringify(c))).join('\n');
    emit('tool', { ...info, state: r.isError ? 'error' : 'done' });
    return (text || '(no output)').slice(0, 20_000);
  } catch (e) {
    emit('tool', { ...info, state: 'error' });
    return 'Error: ' + e.message;
  }
}

/** JSON Schema (from MCP servers) -> the subset llama.cpp grammars accept. */
const ANY = { oneOf: [{ type: ['string', 'number', 'boolean', 'null'] }, { type: 'object', additionalProperties: true }, { type: 'array', items: { type: ['string', 'number', 'boolean', 'null'] } }] };
export function toGbnf(s, root = s, depth = 0) {
  if (!s || typeof s !== 'object' || depth > 10) return ANY;
  if (s.$ref) return toGbnf(root.$defs?.[s.$ref.split('/').pop()] || root.definitions?.[s.$ref.split('/').pop()], root, depth + 1);
  const d = s.description ? { description: String(s.description).slice(0, 400) } : {};
  if ('const' in s) return { const: s.const, ...d };
  if (Array.isArray(s.enum)) return { enum: s.enum.filter(v => v === null || ['string', 'number', 'boolean'].includes(typeof v)), ...d };
  const alts = s.anyOf || s.oneOf;
  if (Array.isArray(alts)) return { oneOf: alts.map(a => toGbnf(a, root, depth + 1)), ...d };
  const types = [s.type].flat().filter(Boolean);
  if (types.length > 1) return { oneOf: types.map(type => toGbnf({ ...s, type }, root, depth + 1)), ...d };
  const type = types[0] || (s.properties ? 'object' : null);
  if (type === 'object') {
    const props = Object.fromEntries(Object.entries(s.properties || {}).map(([k, v]) => [k, toGbnf(v, root, depth + 1)]));
    if (!Object.keys(props).length) return { type: 'object', additionalProperties: true, ...d };
    return { type: 'object', properties: props, required: (s.required || []).filter(k => k in props), ...d };
  }
  if (type === 'array') return { type: 'array', items: toGbnf(s.items, root, depth + 1), ...d };
  if (['string', 'number', 'integer', 'boolean', 'null'].includes(type)) return { type, ...d };
  return ANY;
}

// ---------------------------------------------------------------- local models (llama.cpp)
let llamaP = null;
let loaded = null; // { file, ctx, model, context, seq }
let queue = Promise.resolve();
const exclusive = fn => { const run = queue.then(fn); queue = run.catch(() => {}); return run; };
const nlc = () => import('node-llama-cpp');
function llama() {
  llamaP ||= nlc().then(async ({ getLlama }) => {
    const l = await getLlama({ logLevel: 'error' });
    gpu = l.gpu ? (await l.getGpuDeviceNames().catch(() => [])).join(', ') || l.gpu : '';
    pushState();
    return l;
  });
  return llamaP;
}
async function getModel(file, ctx) {
  if (loaded?.file === file && loaded.ctx === ctx) return loaded;
  if (loaded) { await loaded.model.dispose(); loaded = null; }
  const l = await llama();
  const model = await l.loadModel({ modelPath: path.join(MODELS, file) });
  // Fits the context to free memory, up to what the user picked.
  const context = await model.createContext({ contextSize: { min: 2048, max: ctx } });
  return (loaded = { file, ctx, model, context, seq: context.getSequence() }); // one sequence, reused so earlier turns stay cached
}

async function chatLocal(p, emit, signal) {
  if (!/^[\w.-]+\.gguf$/i.test(p.file || '') || !fs.existsSync(path.join(MODELS, p.file))) throw new Error('That model is not downloaded on this PC.');
  return exclusive(async () => {
    emit('status', loaded?.file === p.file ? '' : 'Loading model into memory…');
    const { LlamaChatSession, defineChatSessionFunction } = await nlc();
    const { seq } = await getModel(p.file, Number(p.ctx) || 16384);
    emit('status', '');
    const msgs = p.messages || [];
    const history = msgs.slice(0, -1).map(m => (m.role === 'system' ? { type: 'system', text: m.content } : m.role === 'user' ? { type: 'user', text: m.content } : { type: 'model', response: [m.content] }));
    let n = 0;
    const tools = mcpTools();
    const functions = tools.length ? Object.fromEntries(tools.map(t => [t.fn, defineChatSessionFunction({
      description: t.tool.description || t.tool.name, params: toGbnf(t.tool.inputSchema), handler: args => callTool(t, args, emit, n++),
    })])) : undefined;
    const session = new LlamaChatSession({ contextSequence: seq, autoDisposeSequence: false });
    try {
      session.setChatHistory(history);
      let thinking = false;
      let started = false;
      let tokens = 0, t0 = 0; // speed counts from the first token, not prompt reading
      await session.prompt(msgs.at(-1)?.content || '', {
        functions, signal, stopOnAbortSignal: true, maxTokens: p.maxTokens || 4096, temperature: p.temperature ?? 0.7,
        ...(p.thinking ? {} : { budgets: { thoughtTokens: 0 } }),
        onResponseChunk(c) {
          t0 ||= Date.now();
          tokens += c.tokens.length;
          const thought = c.type === 'segment';
          if (thought && !p.thinking) return; // thinking is off: drop what the budget let through
          let text = c.text;
          if (!thought && !started) { text = text.trimStart(); started = !!text; } // no blank lines before the answer
          if (!text) return;
          if (thought !== thinking) { emit('token', thought ? '<think>' : '</think>\n\n'); thinking = thought; }
          emit('token', text);
        },
      });
      if (thinking) emit('token', '</think>');
      return { tps: t0 ? tokens / Math.max(0.001, (Date.now() - t0) / 1000) : 0 };
    } finally { session.dispose({ disposeSequence: false }); }
  });
}

// ---------------------------------------------------------------- shared API models (through the pool), with tools
/** Reads one streamed answer (Anthropic events or OpenAI-style chunks): emits text, returns text + tool calls. */
async function readAnswer(res, anthropic, emit) {
  let text = '';
  let thinking = false;
  const calls = [];
  const say = t => { text += t; emit('token', t); };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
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
      if (ev.error) throw new Error(ev.error.message || String(ev.error));
      if (anthropic) {
        if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') calls[ev.index] = { id: ev.content_block.id, name: ev.content_block.name, args: '' };
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') calls[ev.index].args += ev.delta.partial_json;
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') say(ev.delta.text);
        if (ev.type === 'message_delta' && ev.delta?.stop_reason === 'refusal') say('\n\n_The model declined to answer this request._');
        continue;
      }
      const d = ev.choices?.[0]?.delta || {};
      const reasoning = d.reasoning_content || d.reasoning;
      if (reasoning) { if (!thinking) { emit('token', '<think>'); thinking = true; } emit('token', reasoning); }
      if (d.content) { if (thinking) { emit('token', '</think>\n\n'); thinking = false; } say(d.content); }
      for (const tc of d.tool_calls || []) {
        let c = tc.index != null ? calls[tc.index] : calls.find(x => x.id === tc.id) || (!tc.id && calls.at(-1));
        if (!c) { c = { id: tc.id || `call_${calls.length}`, name: '', args: '' }; if (tc.index != null) calls[tc.index] = c; else calls.push(c); }
        if (tc.id) c.id = tc.id;
        c.name ||= tc.function?.name || '';
        c.args += tc.function?.arguments || '';
        if (tc.extra_content) c.extra = tc.extra_content;
      }
    }
  }
  if (thinking) emit('token', '</think>\n\n');
  return { text, calls: calls.filter(Boolean) };
}

async function chatApi(p, emit, signal) {
  const tools = mcpTools();
  const msgs = [...(p.messages || [])];
  const anthropic = p.api.startsWith('anthropic:');
  let n = 0;
  for (let step = 0; step < 15; step++) { // shortcut: 15 tool rounds per answer, raise it if long tasks get cut off
    const res = await fetch(POOL_URL + '/v1/chat', {
      method: 'POST', signal,
      headers: { Authorization: 'Bearer ' + p.poolToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: p.api, messages: msgs, tools: tools.map(t => ({ type: 'function', function: { name: t.fn, description: t.tool.description || t.tool.name, parameters: t.tool.inputSchema || { type: 'object' } } })) }),
    });
    if (!res.ok) throw Object.assign(new Error((await res.json().catch(() => ({}))).error || `WaveFlow server error ${res.status}`), { status: res.status });
    const { text, calls } = await readAnswer(res, anthropic, emit);
    if (!calls.length) return {};
    msgs.push({ role: 'assistant', content: text, tool_calls: calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' }, ...(c.extra && { extra_content: c.extra }) })) });
    for (const c of calls) {
      const t = tools.find(x => x.fn === c.name);
      let args = {};
      try { args = JSON.parse(c.args || '{}'); } catch { /* model sent broken JSON, the tool reports it */ }
      msgs.push({ role: 'tool', tool_call_id: c.id, content: t ? await callTool(t, args, emit, n++) : `Unknown tool ${c.name}` });
    }
    emit('token', '\n\n');
  }
  return {};
}

// ---------------------------------------------------------------- calls (from this PC's UI or a paired phone)
export async function call(method, payload, emit, signal) {
  try {
    if (method === 'chat') emit('done', await (payload.api ? chatApi(payload, emit, signal) : chatLocal(payload, emit, signal)));
    else if (method === 'models') {
      emit('done', files().map(f => ({ file: f.file, name: CATALOG.find(m => m.file === f.file)?.name || f.file.replace(/\.gguf$/i, '') })));
    } else emit('error', method === 'image' ? 'Image models run in the WaveFlow phone app.' : 'Unknown request');
  } catch (e) {
    if (signal?.aborted) emit('done', {});
    else emit('error', e.message || String(e));
  }
}

// ---------------------------------------------------------------- link to the pool server, so a paired phone can reach this PC
async function poolJson(p, opts = {}) {
  const r = await fetch(POOL_URL + p, { method: 'POST', ...opts, headers: { 'Content-Type': 'application/json', ...opts.headers } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || `WaveFlow server error ${r.status}`);
  return body;
}
async function ensurePc() {
  if (!cfg.pc) {
    const { id, secret } = await poolJson('/v1/pc/register', { body: JSON.stringify({ name: os.hostname() }) });
    cfg.pc = { id, secret };
    saveCfg();
  }
  return cfg.pc;
}
function connectLink() {
  if (!cfg.pc) { ensurePc().then(connectLink, () => setTimeout(connectLink, 30_000).unref()); return; }
  const ws = new WebSocket(POOL_URL.replace(/^http/, 'ws') + '/v1/pc/link', ['waveflow', cfg.pc.secret]);
  const runs = new Map();
  let ping = 0;
  ws.onopen = () => { link.online = true; pushState(); ping = setInterval(() => ws.send('ping'), 30_000); };
  ws.onmessage = async e => {
    if (e.data === 'pong') return;
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.method === 'cancel') return runs.get(m.id)?.abort();
    const ctrl = new AbortController();
    runs.set(m.id, ctrl);
    await call(m.method, m.payload || {}, (ev, ...args) => {
      if (ws.readyState === 1) ws.send(JSON.stringify({ id: m.id, ev: [ev, ...args], end: ev === 'done' || ev === 'error' }));
    }, ctrl.signal);
    runs.delete(m.id);
  };
  ws.onclose = () => {
    clearInterval(ping);
    runs.forEach(c => c.abort());
    link.online = false;
    pushState();
    setTimeout(connectLink, 5000).unref();
  };
  ws.onerror = () => {}; // onclose follows and reconnects
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
const SHIM = fs.readFileSync(path.join(HERE, 'pc.js'), 'utf8');
const sendJson = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const readBody = req => new Promise((ok, fail) => {
  let s = '';
  req.on('data', c => { s += c; if (s.length > 5e6) req.destroy(); });
  req.on('end', () => { try { ok(JSON.parse(s || '{}')); } catch (e) { fail(e); } });
});
const parseCommand = line => [...String(line).matchAll(/"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2]);

async function handle(req, res) {
  // Only this PC's own WaveFlow window may talk to us: blocks other websites (CSRF) and DNS rebinding.
  const host = req.headers.host || '';
  const okOrigin = o => !o || o === `http://127.0.0.1:${PORT}` || o === `http://localhost:${PORT}`;
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return sendJson(res, 403, { error: 'Forbidden' });
  const url = new URL(req.url, 'http://x');
  if (req.method === 'POST') {
    if (!okOrigin(req.headers.origin) || req.headers['x-waveflow'] !== '1') return sendJson(res, 403, { error: 'Forbidden' });
    const b = await readBody(req).catch(() => null);
    if (!b) return sendJson(res, 400, { error: 'Invalid JSON' });
    switch (url.pathname) {
      case '/pc/call': {
        const ctrl = new AbortController();
        res.on('close', () => ctrl.abort());
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache' });
        await call(b.method, b.payload || {}, (ev, ...args) => res.write(JSON.stringify([ev, ...args]) + '\n'), ctrl.signal);
        return res.end();
      }
      case '/pc/download': return sendJson(res, 200, { error: await download(b.url, b.file) });
      case '/pc/cancel': cancelDownload(b.file); return sendJson(res, 200, {});
      case '/pc/delete': await deleteFile(b.file); return sendJson(res, 200, {});
      case '/pc/code':
        try { return sendJson(res, 200, await poolJson('/v1/pc/code', { headers: { Authorization: 'Bearer ' + (await ensurePc()).secret } })); }
        catch (e) { return sendJson(res, 502, { error: e.message.startsWith('WaveFlow') ? e.message : "Can't reach the WaveFlow server. Check your internet connection." }); }
      case '/pc/mcp': {
        if (b.action === 'add') {
          const preset = PRESETS[b.preset];
          const [command, ...args] = preset ? [preset.command, ...preset.args] : /^https?:\/\//.test(b.command || '') ? [] : parseCommand(b.command);
          if (!preset && !command && !/^https?:\/\//.test(b.command || '')) return sendJson(res, 400, { error: 'Type a command or an https:// URL' });
          const s = { id: Math.random().toString(36).slice(2, 10), name: preset?.name || String(b.name || command || 'Tools').slice(0, 30), preset: b.preset,
            ...(preset || command ? { command, args, env: preset?.env } : { url: b.command }) };
          cfg.mcp.push(s);
          saveCfg();
          connectMcp(s);
        } else if (b.action === 'remove') {
          await mcp.get(b.id)?.client?.close().catch(() => {});
          mcp.delete(b.id);
          cfg.mcp = cfg.mcp.filter(s => s.id !== b.id);
          saveCfg();
        } else if (b.action === 'retry') {
          const s = cfg.mcp.find(x => x.id === b.id);
          if (s) connectMcp(s);
        }
        pushState();
        return sendJson(res, 200, state());
      }
      default: return sendJson(res, 404, { error: 'Not found' });
    }
  }
  if (url.pathname === '/pc/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify(state())}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }
  if (url.pathname === '/pc.js') {
    res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
    return res.end(`window.WaveFlowPC = ${JSON.stringify({ catalog: CATALOG, state: state() })};\n${SHIM}`);
  }
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(WEB, rel);
  if (!file.startsWith(path.resolve(WEB) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end('Not found'); }
  let body = fs.readFileSync(file);
  if (rel === 'index.html') body = body.toString().replace('<script src="app.js"></script>', '<script src="pc.js"></script>\n<script src="app.js"></script>');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(body);
}

/** Opens the UI as an app window (Edge or Chrome app mode on Windows), else in the default browser. */
function openWindow() {
  const url = `http://127.0.0.1:${PORT}/`;
  if (process.env.WAVEFLOW_NO_WINDOW) return;
  if (WIN) {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const exe = pf.flatMap(d => [path.join(d, 'Microsoft/Edge/Application/msedge.exe'), path.join(d, 'Google/Chrome/Application/chrome.exe')]).find(f => fs.existsSync(f));
    if (exe) spawn(exe, [`--app=${url}`, '--window-size=1100,820'], { detached: true, stdio: 'ignore' }).unref();
    else spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

export function start() {
  const server = http.createServer((req, res) => handle(req, res).catch(e => { console.error(e); if (!res.headersSent) sendJson(res, 500, { error: e.message }); else res.end(); }));
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') { console.log('WaveFlow is already running. Opening its window.'); openWindow(); setTimeout(() => process.exit(0), 500); }
    else throw e;
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`WaveFlow is running at http://127.0.0.1:${PORT}  (models are in ${MODELS})`);
    console.log('Keep this window open while you use WaveFlow. Close it to quit.');
    openWindow();
    llama().catch(e => console.error('Could not start llama.cpp:', e.message));
    cfg.mcp.forEach(connectMcp);
    connectLink();
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) start();
