'use strict';
/* Duplex: chat UI. Talks to on-device models through window.DuplexNative (Android bridge)
   and to the shared API-key pool server over HTTPS. */

const $ = (s, el = document) => el.querySelector(s);
const N = window.DuplexNative || null;
const PC = window.WaveFlowPC || null; // set when this UI runs in WaveFlow for PC
const WHERE = PC ? 'this PC' : 'your phone';
const CTX = PC ? 16384 : 4096; // default on-device context length
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const icon = id => `<svg><use href="#${id}"/></svg>`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const S = {
  get(k, d) { try { const v = localStorage.getItem('duplex.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('duplex.' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const SYSTEM = `You are WaveFlow, a helpful assistant and expert software engineer. Be clear and concise and use Markdown.
When you write a complete file (web page, React component, script, SVG...), put the whole file in ONE fenced code block and write the file name after the language, like \`\`\`html index.html
Make web pages a single self-contained HTML file with inline CSS and JS. Write React components as one file with a default export; Tailwind CSS classes are available. Python runs in the browser with Pyodide, so avoid input() and local files.`;

// ---------------------------------------------------------------- on-device model catalog
const HF = 'https://huggingface.co/';
const CATALOG = PC?.catalog || [
  { id: 'qwen35-08b', name: 'Qwen3.5 0.8B', kind: 'chat', tags: ['Fast', 'General'], repo: 'ggml-org/Qwen3.5-0.8B-GGUF', file: 'Qwen3.5-0.8B-Q8_0.gguf', size: 0.83, ram: 2 },
  { id: 'qwen25-coder-1.5b', name: 'Qwen2.5 Coder 1.5B', kind: 'chat', tags: ['Coding', 'Fast'], repo: 'Qwen/Qwen2.5-Coder-1.5B-Instruct-GGUF', file: 'qwen2.5-coder-1.5b-instruct-q4_k_m.gguf', size: 1.12, ram: 3 },
  { id: 'qwen25-coder-3b', name: 'Qwen2.5 Coder 3B', kind: 'chat', tags: ['Coding'], repo: 'Qwen/Qwen2.5-Coder-3B-Instruct-GGUF', file: 'qwen2.5-coder-3b-instruct-q4_k_m.gguf', size: 2.1, ram: 4 },
  { id: 'gemma4-e2b', name: 'Gemma 4 E2B', kind: 'chat', tags: ['General', 'Multilingual'], repo: 'ggml-org/gemma-4-E2B-it-GGUF', file: 'gemma-4-E2B-it-Q4_0.gguf', size: 2.84, ram: 5 },
  { id: 'qwen35-4b', name: 'Qwen3.5 4B', kind: 'chat', tags: ['Reasoning', 'Coding'], repo: 'ggml-org/Qwen3.5-4B-GGUF', file: 'Qwen3.5-4B-Q4_K_M.gguf', size: 3.03, ram: 6 },
  { id: 'gemma4-e4b', name: 'Gemma 4 E4B', kind: 'chat', tags: ['General', 'Smart'], repo: 'ggml-org/gemma-4-E4B-it-GGUF', file: 'gemma-4-E4B-it-Q4_0.gguf', size: 4.59, ram: 8 },
  { id: 'qwen25-coder-7b', name: 'Qwen2.5 Coder 7B', kind: 'chat', tags: ['Coding', 'Best'], repo: 'Qwen/Qwen2.5-Coder-7B-Instruct-GGUF', file: 'qwen2.5-coder-7b-instruct-q4_k_m.gguf', size: 4.68, ram: 8 },
  { id: 'sdxs-512', name: 'SDXS 512', kind: 'image', tags: ['Image', 'Instant'], repo: 'concedo/sdxs-512-tinySDdistilled-GGUF', file: 'sdxs-512-tinySDdistilled_Q8_0.gguf', size: 0.68, ram: 2, steps: 1, cfg: 1, sampler: 'euler' },
  { id: 'sd-turbo', name: 'SD Turbo', kind: 'image', tags: ['Image', 'Quality'], repo: 'Green-Sky/SD-Turbo-GGUF', file: 'sd_turbo-f16-q8_0.gguf', size: 2.02, ram: 4, steps: 4, cfg: 1, sampler: 'euler_a' },
].map(m => ({ ...m, url: HF + m.repo + '/resolve/main/' + m.file }));
function allLocal() {
  const list = [...CATALOG, ...S.get('custom', [])];
  // On the PC, .gguf files copied into the models folder by hand show up too.
  if (PC) for (const file of localFiles) if (!list.some(m => m.file === file)) list.push({ id: 'file:' + file, name: file.replace(/\.gguf$/i, ''), kind: 'chat', file, tags: ['From your models folder'] });
  return list;
}

let device = { ramGB: 0, freeGB: 0 };
let localFiles = new Set();
let downloads = {};
function refreshFiles() {
  if (!N) return;
  try {
    localFiles = new Set(JSON.parse(N.localFiles()).map(f => f.file));
    downloads = JSON.parse(N.downloads());
    device = JSON.parse(N.deviceInfo());
  } catch (e) { console.error(e); }
}

// ---------------------------------------------------------------- chat storage (IndexedDB)
const DB = (() => {
  let dbp;
  const open = () => dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('duplex', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('chats', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((res, rej) => {
      const t = db.transaction('chats', mode);
      const req = fn(t.objectStore('chats'));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    all: () => tx('readonly', s => s.getAll()),
    put: c => tx('readwrite', s => s.put(c)),
    del: id => tx('readwrite', s => s.delete(id)),
    clear: () => tx('readwrite', s => s.clear()),
  };
})();

// ---------------------------------------------------------------- pool server client
const PROVIDERS = { openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google Gemini', openrouter: 'OpenRouter', groq: 'Groq', mistral: 'Mistral', deepseek: 'DeepSeek', xai: 'xAI' };
// The shared pool server, built into the app so nobody has to type an address.
const POOL_URL = 'https://duplexai.noobiedoggie36.workers.dev';

const Pool = {
  me: null,
  models: [],
  url: () => POOL_URL,
  async token() {
    let t = S.get('token');
    if (t) return t;
    const r = await this.fetch('/v1/register', { method: 'POST' });
    if (!r.ok) throw new Error('The WaveFlow server is unavailable right now. Try again in a moment.');
    t = (await r.json()).token;
    S.set('token', t);
    return t;
  },
  async call(path, opts = {}) {
    if (!this.url()) throw new Error('The shared pool is not set up in this version of WaveFlow yet.');
    const r = await this.fetch(path, {
      ...opts, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + await this.token() },
    });
    if (r.status === 401) S.set('token', null);
    if (!r.ok) {
      let m; try { m = (await r.json()).error; } catch { /* not json */ }
      throw Object.assign(new Error(m || `WaveFlow server error ${r.status}`), { status: r.status });
    }
    return r;
  },
  json: async (path, opts) => (await Pool.call(path, opts)).json(),
  async fetch(path, opts) {
    try { return await fetch(this.url() + path, opts); } catch (e) {
      if (e.name === 'AbortError') throw e;
      throw new Error("Can't reach the WaveFlow server. Check your internet connection and try again.");
    }
  },
  async refresh() {
    if (!this.url()) { this.me = null; this.models = []; }
    else {
      try {
        this.me = await this.json('/v1/me');
        this.models = this.me.eligible ? (await this.json('/v1/models')).models : [];
      } catch (e) { this.me = { error: e.message }; this.models = []; }
    }
    updateBadge();
    if (isOpen('settings')) renderSettings();
    if ($('#picker').classList.contains('open')) renderPicker();
  },
};

// ---------------------------------------------------------------- your PC, reached through the pool server
const PCLink = {
  models: null, // null while loading
  error: '',
  get: () => S.get('pc', null),
  /** Runs `method` on the paired PC; streamed events go to `on`, resolves with the final result. */
  async call(method, payload, on = {}, signal) {
    const res = await Pool.fetch('/v1/pc/call', {
      method: 'POST', signal, body: JSON.stringify({ method, payload }),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.get()?.token },
    });
    if (!res.ok) {
      let m; try { m = (await res.json()).error; } catch { /* not json */ }
      if (res.status === 401) { S.set('pc', null); m = 'This phone is no longer paired with your PC. Pair it again in Settings.'; }
      throw new Error(m || `WaveFlow server error ${res.status}`);
    }
    let result;
    await readLines(res, line => {
      const [ev, ...a] = JSON.parse(line);
      if (ev === 'error') throw new Error(a[0]);
      if (ev === 'done') result = a[0]; else on[ev]?.(...a);
    });
    return result;
  },
  async refresh() {
    if (PC || !this.get()) return;
    try { this.models = await this.call('models', {}); this.error = ''; } catch (e) { this.models = []; this.error = e.message; }
    if ($('#picker').classList.contains('open')) renderPicker();
  },
};
const pcChoices = () => (PCLink.models || []).map(m => ({ id: 'pc:' + m.file, name: m.name, kind: 'chat', type: 'pc', file: m.file, sub: 'Runs on ' + PCLink.get()?.name }));

// ---------------------------------------------------------------- native bridge plumbing
const pending = {};
window.Duplex = {
  _token: (id, t) => pending[id]?.token?.(t),
  _status: (id, s) => pending[id]?.status?.(s),
  _progress: (id, a, b) => pending[id]?.progress?.(a, b),
  _tool: (id, t) => pending[id]?.tool?.(t),
  _done: (id, s) => pending[id]?.done(s),
  _image: (id, d) => pending[id]?.done(d),
  _error: (id, m) => pending[id]?.error(m),
  _filesChanged: () => {
    refreshFiles();
    renderCatalog();
    if (model?.type === 'local' && !localFiles.has(model.file)) { model = null; S.set('model', null); updateModelUI(); }
  },
};
function nativeCall(method, payload, handlers) {
  const id = uid();
  return new Promise((resolve, reject) => {
    pending[id] = {
      ...handlers,
      done: v => { delete pending[id]; resolve(v); },
      error: m => { delete pending[id]; reject(new Error(m)); },
    };
    N[method](id, JSON.stringify(payload));
  });
}

// ---------------------------------------------------------------- state
let chats = [];
let chat = null;
let busy = null;
let attachments = [];
let model = S.get('model', null);
const ARTS = new WeakMap(); // message -> artifacts found while rendering it

// ---------------------------------------------------------------- markdown + artifacts
const EXT = { html: 'html', htm: 'html', svg: 'svg', xml: 'xml', jsx: 'jsx', tsx: 'tsx', react: 'jsx', python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', css: 'css', json: 'json', markdown: 'md', md: 'md', java: 'java', kotlin: 'kt', kt: 'kt', c: 'c', cpp: 'cpp', 'c++': 'cpp', csharp: 'cs', cs: 'cs', go: 'go', rust: 'rs', rs: 'rs', ruby: 'rb', php: 'php', swift: 'swift', sql: 'sql', yaml: 'yaml', yml: 'yaml', bash: 'sh', sh: 'sh', shell: 'sh', dart: 'dart', lua: 'lua' };
const BASE = { html: 'index', svg: 'image', jsx: 'App', tsx: 'App', py: 'main', js: 'script', ts: 'index', css: 'styles', json: 'data', md: 'README', java: 'Main', kt: 'Main', c: 'main', cpp: 'main', go: 'main', rs: 'main', sh: 'script' };
const PREVIEW = { html: 'html', htm: 'html', svg: 'svg', jsx: 'react', tsx: 'react', py: 'python', js: 'js', md: 'markdown' };
const KIND_LABEL = { html: 'Web page', svg: 'Image', react: 'React app', python: 'Python', js: 'JavaScript', markdown: 'Document' };
const MIME = { html: 'text/html', htm: 'text/html', svg: 'image/svg+xml', js: 'text/javascript', jsx: 'text/javascript', json: 'application/json', md: 'text/markdown', css: 'text/css', py: 'text/x-python', png: 'image/png' };
const extOf = name => (name.match(/\.(\w+)$/) || [])[1]?.toLowerCase() || '';

function fileName(lang, hint, code) {
  const fromHint = (hint.match(/[\w.\-/]+\.\w+/) || [])[0];
  const fromComment = (code.split('\n')[0].match(/^\s*(?:\/\/|#|<!--|\/\*|--)\s*([\w.\-]+\.\w{1,5})\b/) || [])[1];
  const name = (fromHint || fromComment || '').split('/').pop();
  if (name) return name;
  const ext = EXT[lang] || lang.replace(/\W/g, '') || 'txt';
  return (BASE[ext] || 'file') + '.' + ext;
}

let renderCtx = null; // set while rendering a chat message, so code blocks become artifact cards
marked.use({
  gfm: true,
  renderer: {
    html: ({ text }) => esc(text), // show raw HTML from the model as text, never inject it
    code({ text, lang, raw }) {
      const [l0 = '', ...rest] = (lang || '').trim().split(/\s+/);
      const language = l0.toLowerCase();
      const lines = text.split('\n').length;
      const ext = EXT[language] || language;
      if (renderCtx && (PREVIEW[ext] ? lines >= 6 : lines >= 20)) {
        const name = fileName(language, rest.join(' '), text);
        const kind = PREVIEW[extOf(name)];
        const arts = ARTS.get(renderCtx.msg);
        const idx = arts.push({ name, code: text, kind }) - 1;
        const tail = raw.trimEnd().split('\n').pop();
        const writing = renderCtx.streaming && !/^\s*(```|~~~)/.test(tail);
        return `<button class="art-card${writing ? ' writing' : ''}" data-art="${idx}">
          <span class="art-icon">${icon(kind === 'python' ? 'i-play' : kind ? 'i-code' : 'i-file')}</span>
          <span class="art-meta"><b>${esc(name)}</b><small>${writing ? `Writing… ${lines} lines` : `${KIND_LABEL[kind] || 'File'} · ${lines} lines`}</small></span>
          ${writing ? '' : `<span class="art-open">${kind ? 'Open' : 'View'}</span>`}</button>`;
      }
      const hl = !renderCtx?.streaming && hljs.getLanguage(language)
        ? hljs.highlight(text, { language, ignoreIllegals: true }).value : esc(text);
      return `<div class="code"><div class="code-head"><span>${esc(language || 'text')}</span><button data-copycode>${icon('i-copy')}Copy</button></div><pre><code class="hljs">${hl}</code></pre></div>`;
    },
  },
});
const sanitize = html => DOMPurify.sanitize(html, { ADD_TAGS: ['use'], ADD_ATTR: ['href'] });
// Links open outside the app (on the PC a plain link would replace the WaveFlow window).
DOMPurify.addHook('afterSanitizeAttributes', n => { if (n.tagName === 'A' && /^https?:/i.test(n.getAttribute('href') || '')) { n.target = '_blank'; n.rel = 'noopener'; } });

function renderMarkdown(text, msg, streaming) {
  let html = '';
  const t = text.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
  if (t) {
    const closed = !!t[2];
    html += `<details class="think${closed ? '' : ' live'}"${closed ? '' : ' open'}><summary><span>${closed ? 'Thought process' : 'Thinking…'}</span>${icon('i-chev')}</summary><div class="think-body">${esc(t[1].trim())}</div></details>`;
    text = text.slice(t[0].length);
  }
  ARTS.set(msg, []);
  renderCtx = { msg, streaming };
  try { html += sanitize(marked.parse(text)); } finally { renderCtx = null; }
  return html;
}

// ---------------------------------------------------------------- rendering
const statusHTML = s => `<div class="status-line"><span class="dots"><i></i><i></i><i></i></span>${esc(s || '')}</div>`;

const TOOL_IC = { running: 'i-tool', done: 'i-check', error: 'i-x' };
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
function toolChips(tools) {
  const groups = new Map(); // the same tool called again shows once, with a count
  for (const t of tools) {
    const k = t.server + '·' + t.name;
    const g = groups.get(k) || { ...t, count: 0 };
    groups.set(k, { ...g, state: t.state === 'running' || g.state === 'running' ? 'running' : t.state === 'error' ? 'error' : g.state === 'error' ? 'error' : t.state, count: g.count + 1 });
  }
  return [...groups.values()].map(t => `<span class="tool-chip ${t.state}">${icon(TOOL_IC[t.state] || 'i-tool')}${esc(t.server)} · ${esc(t.name)}${t.count > 1 ? ` ×${t.count}` : ''}</span>`).join('');
}
function messageBody(m) {
  let html = '';
  if (m.tools?.length) html += `<div class="tools">${toolChips(m.tools)}</div>`;
  if (m.image) html += `<div class="gen-image"><img src="${m.image}" alt="Generated image"><button data-saveimg aria-label="Download">${icon('i-down')}</button></div>`;
  else if (m.content) html += renderMarkdown(m.content, m, !m.done);
  else if (!m.done && m.progress) html += `<div class="img-progress">${esc(m.progress)}</div>`;
  else if (!m.done) html += statusHTML(m.status);
  if (m.sources?.length) html += `<div class="sources">${icon('i-globe')}<span>${esc(m.engine || 'Web')}</span>${m.sources.slice(0, 6).map((s, i) =>
    `<a href="${esc(/^https?:/i.test(s.url) ? s.url : '#')}" target="_blank" rel="noopener" title="${esc(s.title)}">${i + 1} · ${esc(/\./.test(s.title) || !hostOf(s.url).endsWith('google.com') ? s.title : hostOf(s.url))}</a>`).join('')}</div>`;
  if (m.searchNote) html += `<div class="search-note">Wikipedia only: ${esc(m.searchNote)}</div>`;
  if (m.error) html += `<div class="error">${esc(m.error)}</div>`;
  return html;
}

function messageEl(m, i) {
  const el = document.createElement('div');
  el.dataset.i = i;
  if (m.role === 'user') {
    el.className = 'msg user';
    const files = (m.files || []).map(f => `<div class="att">${icon('i-file')}${esc(f.name)}</div>`).join('');
    el.innerHTML = `<div class="bubble">${files}${esc(m.content)}</div>`;
    return el;
  }
  el.className = 'msg assistant' + (m.done ? ' done' : '');
  const isLast = i === chat.messages.length - 1;
  const speed = m.stats?.tps ? ` · ${m.stats.tps.toFixed(1)} tok/s` : '';
  el.innerHTML = `<div class="content">${messageBody(m)}</div>
    <div class="actions">${m.content ? `<button data-act="copy" aria-label="Copy">${icon('i-copy')}</button>` : ''}
    ${isLast ? `<button data-act="retry" aria-label="Retry">${icon('i-retry')}</button>` : ''}
    <span class="meta">${esc(m.model || '')}${speed}</span></div>`;
  return el;
}

function renderThread() {
  const box = $('#messages');
  box.innerHTML = '';
  (chat?.messages || []).forEach((m, i) => box.appendChild(messageEl(m, i)));
  document.getElementById('app').classList.toggle('has-messages', !!chat?.messages.length);
  scrollDown(true);
}

function scrollDown(force) {
  const t = $('#thread');
  if (force || t.scrollHeight - t.scrollTop - t.clientHeight < 160) t.scrollTop = t.scrollHeight;
}

/** Repaints the streaming message at most once per frame. */
function streamView(msg) {
  const el = $('#messages').lastElementChild;
  const body = $('.content', el);
  let raf = 0;
  const paint = () => { raf = 0; body.innerHTML = messageBody(msg); scrollDown(); };
  const later = () => { raf ||= requestAnimationFrame(paint); };
  return {
    append(t) { msg.content += t; later(); },
    status(s) { msg.status = s; later(); },
    progress(a, b) { msg.progress = `Painting… step ${a} / ${b}`; later(); },
    tool(t) { const l = msg.tools ||= []; const i = l.findIndex(x => x.n === t.n); if (i < 0) l.push(t); else l[i] = t; later(); },
    finish() { cancelAnimationFrame(raf); el.replaceWith(messageEl(msg, chat.messages.indexOf(msg))); scrollDown(); },
  };
}

function renderChatList() {
  const q = $('#searchChats').value.trim().toLowerCase();
  const list = chats.filter(c => !q || (c.title || '').toLowerCase().includes(q));
  $('#chatList').innerHTML = list.length ? list.map(c => `
    <div class="chat-item${c === chat ? ' active' : ''}" data-chat="${c.id}" role="button" tabindex="0">
      <span>${esc(c.title || 'New chat')}</span>
      <button class="del" data-delchat="${c.id}" aria-label="Delete chat">${icon('i-trash')}</button>
    </div>`).join('') : `<div class="empty-list">${q ? 'No matching chats' : 'Your chats will appear here'}</div>`;
}

function greet() {
  const h = new Date().getHours();
  $('#greeting').textContent = h < 5 ? 'Up late?' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
}

function updateModelUI() {
  $('#modelName').textContent = model ? model.name : 'Choose a model';
  const ln = model && logoName(model.name + ' ' + model.id, model.provider);
  $('#modelLogo').innerHTML = ln ? `<img class="logo" src="logos/${ln}.svg" alt="">` : '';
  $('#thinkBtn').hidden = !(model && (model.type === 'local' || model.type === 'pc') && model.kind === 'chat');
  $('#searchBtn').hidden = !model || (model.kind === 'image' && model.type === 'local'); // small on-device image models can't use it
  $('#input').placeholder = model?.kind === 'image' ? 'Describe an image…' : 'How can I help you today?';
}

function updateBadge() {
  const b = $('#poolBadge');
  const me = Pool.me;
  b.className = 'badge';
  if (!me || me.error) b.textContent = '';
  else if (me.eligible) b.textContent = `${me.used}/${me.limit}`;
  else { b.textContent = me.keys?.length ? 'Paused' : ''; b.classList.add('off'); }
}

// ---------------------------------------------------------------- toast, panels, sheets
let toastT;
function toast(text) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), 2600);
}
const app = document.getElementById('app');
const isOpen = id => $('#' + id).classList.contains('open');
function openPanel(id) {
  closeDrawer();
  closeSheet();
  $('#' + id).classList.add('open');
  $('#' + id).setAttribute('aria-hidden', 'false');
  if (id === 'models') { refreshFiles(); renderCatalog(); poll(); }
  if (id === 'settings') { renderSettings(); Pool.refresh(); }
}
function closePanel(id) {
  $('#' + id).classList.remove('open');
  $('#' + id).setAttribute('aria-hidden', 'true');
  if (id === 'artifact') setTimeout(() => { if (!isOpen('artifact')) $('#artFrame').srcdoc = ''; }, 450);
}
const openDrawer = () => { renderChatList(); app.classList.add('drawer-open'); };
const closeDrawer = () => app.classList.remove('drawer-open');
function openSheet() { refreshFiles(); renderPicker(); $('#picker').classList.add('open'); app.classList.add('sheet-open'); Pool.refresh(); PCLink.refresh(); }
function closeSheet() { document.querySelectorAll('.sheet.open').forEach(s => s.classList.remove('open')); app.classList.remove('sheet-open'); }

/** First launch: ask which model to install, recommending the biggest chat model that runs comfortably. */
function openOnboarding() {
  S.set('onboarded', true);
  const fits = CATALOG.filter(m => m.ram <= device.ramGB);
  const best = [...fits].reverse().find(m => m.kind === 'chat' && m.ram <= device.ramGB * 0.75) || fits[0] || CATALOG[0];
  $('#onboardHint').textContent = `Models run privately on ${WHERE}, even offline. ${PC ? 'This PC' : 'Your phone'} has ${Math.round(device.ramGB)} GB of RAM. You can add or remove models anytime.`;
  $('#onboardList').innerHTML = [best, ...fits.filter(m => m !== best)].map(m => `<button class="pick" data-dl="${esc(m.id)}">
    <span class="pick-ic">${logo(m.name, null, 'i-chip')}</span>
    <div><b>${esc(m.name)}${m === best ? ' <span class="tag rec">Recommended</span>' : ''}</b><small>${m.size.toFixed(1)} GB · ${esc(m.tags.join(' · '))}</small></div>
    <span class="dl-ic">${icon('i-down')}</span></button>`).join('');
  $('#onboard').classList.add('open');
  app.classList.add('sheet-open');
}

window.duplexBack = () => {
  for (const id of ['artifact', 'models', 'settings']) if (isOpen(id)) { closePanel(id); return true; }
  if (document.querySelector('.sheet.open')) { closeSheet(); return true; }
  if (app.classList.contains('drawer-open')) { closeDrawer(); return true; }
  return false;
};

// A short tick on key actions (needs the VIBRATE permission in the app).
const haptic = () => { try { navigator.vibrate?.(8); } catch { /* not supported */ } };

// ---------------------------------------------------------------- brand logos
// First match wins, so families (gemma, llama…) come before the companies that also host others.
const LOGOS = [
  [/claude|anthropic/, 'claude'], [/gemma/, 'google'], [/gemini|imagen|google/, 'gemini'], [/qwen|qwq/, 'qwen'],
  [/deepseek/, 'deepseek'], [/mistral|mixtral|codestral|ministral|magistral|pixtral|devstral/, 'mistral'],
  [/llama|meta/, 'meta'], [/grok|x-ai|xai/, 'grok'], [/kimi|moonshot/, 'kimi'], [/glm|zhipu|z-ai/, 'zhipu'],
  [/\bphi|microsoft/, 'microsoft'], [/nemotron|nvidia/, 'nvidia'], [/cohere|command-/, 'cohere'], [/sonar|perplexity/, 'perplexity'],
  [/minimax/, 'minimax'], [/sdxs|\bsd[\s_-]|stable|diffusion|sdxl/, 'stability'], [/gpt|dall-e|openai|chatgpt|codex|(^|[\s:/])o\d/, 'openai'],
];
const PROVIDER_LOGO = { openai: 'openai', anthropic: 'claude', gemini: 'gemini', mistral: 'mistral', deepseek: 'deepseek', xai: 'grok', groq: 'groq', openrouter: 'openrouter' };
const logoName = (text, provider) => LOGOS.find(([re]) => re.test(String(text).toLowerCase()))?.[1] || PROVIDER_LOGO[provider];
function logo(text, provider, fallback) {
  const name = logoName(text, provider);
  return name ? `<img class="logo" src="logos/${name}.svg" alt="">` : icon(fallback);
}

// ---------------------------------------------------------------- model picker
function localChoices() {
  return allLocal().filter(m => localFiles.has(m.file)).map(m => ({
    id: 'local:' + m.id, name: m.name, kind: m.kind, type: 'local', file: m.file,
    steps: m.steps, cfg: m.cfg, sampler: m.sampler, sub: (m.tags || []).join(' · ') || 'Custom model',
  }));
}

function renderPicker() {
  const q = ($('#pickSearch')?.value || '').toLowerCase();
  const item = c => `<button class="pick${model?.id === c.id ? ' on' : ''}" data-pick="${esc(c.id)}">
    <span class="pick-ic">${logo(c.name + ' ' + c.id, c.provider, c.kind === 'image' ? 'i-image' : c.type === 'local' ? 'i-chip' : 'i-cloud')}</span>
    <div><b>${esc(c.name)}</b><small>${esc(c.sub)}</small></div><span class="tick">${icon('i-check')}</span></button>`;
  const local = localChoices();
  let html = `<div class="pick-group">${icon('i-chip')}On this device</div>`;
  html += local.length ? local.map(item).join('')
    : `<div class="notice">No on-device models yet. Download one to chat offline.<div class="row"><button class="btn-grad btn-sm" data-open="models">Browse models</button></div></div>`;
  const pc = !PC && PCLink.get();
  if (pc) {
    html += `<div class="pick-group">${icon('i-pc')}On ${esc(pc.name)}</div>`;
    html += PCLink.error ? `<div class="error">${esc(PCLink.error)}</div>`
      : !PCLink.models ? `<div class="notice">${statusHTML('Reaching your PC…')}</div>`
      : pcChoices().map(item).join('') || '<div class="notice">No models on your PC yet. Download one in WaveFlow on your PC.</div>';
  }
  html += `<div class="pick-group">${icon('i-cloud')}Shared API</div>`;
  const me = Pool.me;
  if (!Pool.url()) html += `<div class="notice">The shared pool is not set up in this version of WaveFlow yet.</div>`;
  else if (!me) html += `<div class="notice">${statusHTML('Loading shared models…')}</div>`;
  else if (me.error) html += `<div class="error">${esc(me.error)}</div>`;
  else if (!me.eligible) html += `<div class="notice">${esc(me.reason || 'Add an API key to use shared models.')}<div class="row"><button class="btn-grad btn-sm" data-open="settings">Settings</button></div></div>`;
  else {
    const api = Pool.models.map(m => ({ id: 'api:' + m.id, name: m.name, kind: m.kind, type: 'api', provider: m.provider,
      sub: PROVIDERS[m.provider] + (m.kind === 'image' ? ' · Image' : '') + (m.cost ? ` · ${m.cost} credit${m.cost === 1 ? '' : 's'}` : '') }));
    if (api.length > 8) html += `<div class="card pick-search"><input id="pickSearch" placeholder="Search ${api.length} models" value="${esc(q)}"></div>`;
    html += api.filter(c => !q || c.name.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q)).map(item).join('') || '<div class="empty-list">No models</div>';
  }
  $('#pickerList').innerHTML = html;
  const s = $('#pickSearch');
  if (s && q) { s.focus(); s.setSelectionRange(q.length, q.length); }
}

function choose(id) {
  const c = [...localChoices(), ...pcChoices(), ...Pool.models.map(m => ({ id: 'api:' + m.id, name: m.name, kind: m.kind, type: 'api', provider: m.provider }))].find(x => x.id === id);
  if (!c) return;
  model = c;
  S.set('model', c);
  updateModelUI();
  closeSheet();
  haptic();
}

// ---------------------------------------------------------------- models page
function renderCatalog() {
  if (!isOpen('models')) return;
  $('#deviceInfo').textContent = N ? `${device.ramGB.toFixed(1)} GB RAM · ${device.freeGB.toFixed(1)} GB free${PC ? ' · ' + (device.gpu || 'no GPU found') : ''}` : 'Open WaveFlow on your phone to download models';
  const row = m => {
    const have = localFiles.has(m.file);
    const d = downloads[m.file];
    const busy = d && !have && d.status !== 'failed';
    const pct = d && d.total > 0 ? Math.floor(100 * d.done / d.total) : 0;
    const tight = device.ramGB && device.ramGB < m.ram;
    const size = m.size ? m.size.toFixed(1) + ' GB' : 'Custom';
    let sub, act, warn = '';
    if (have) {
      sub = `On ${WHERE} · ${size}`;
      act = model?.id === 'local:' + m.id ? `<span class="pill use">In use</span>` : `<button class="btn-soft" data-use="${esc(m.id)}">Use</button>`;
      act += `<button class="icon-btn" data-delmodel="${esc(m.file)}" aria-label="Delete ${esc(m.name)}">${icon('i-trash')}</button>`;
    } else if (busy) {
      sub = d.status === 'paused' ? 'Waiting for network…' : `Downloading… ${pct}%`;
      act = `<button class="icon-btn" data-cancel="${esc(m.file)}" aria-label="Cancel">${icon('i-x')}</button>`;
    } else {
      sub = d ? 'Download failed · tap to retry' : [size, ...(m.tags || [])].join(' · ');
      if (tight && !d) warn = ` · <span class="warn">needs ${m.ram} GB RAM</span>`;
      act = `<button class="dl-ic" data-dl="${esc(m.id)}" aria-label="Download ${esc(m.name)}">${icon('i-down')}</button>`;
    }
    return `<div class="mrow${have ? ' ready' : ''}">
      <span class="pick-ic">${logo(m.name + ' ' + (m.repo || m.file), null, m.kind === 'image' ? 'i-image' : 'i-chip')}</span>
      <div class="mrow-text"><b>${esc(m.name)}</b><small>${esc(sub)}${warn}</small>
        ${busy ? `<div class="progress"><i style="width:${pct}%"></i></div>` : ''}</div>
      <div class="mrow-act">${act}${m.custom ? `<button class="icon-btn" data-rmcustom="${esc(m.id)}" aria-label="Remove">${icon('i-x')}</button>` : ''}</div>
    </div>`;
  };
  const group = (title, list) => list.length ? `<div class="pick-group">${title}</div><div class="card list">${list.map(row).join('')}</div>` : '';
  const all = allLocal();
  $('#catalog').innerHTML = group('Chat & coding', all.filter(m => m.kind !== 'image')) + group('Images', all.filter(m => m.kind === 'image'));
}

let pollT = 0;
function poll() {
  refreshFiles();
  renderCatalog();
  clearTimeout(pollT);
  if (Object.values(downloads).some(d => d.status !== 'failed')) pollT = setTimeout(poll, 1000);
  if (!model) { const first = localChoices()[0]; if (first) { model = first; S.set('model', first); updateModelUI(); } }
}

// ---------------------------------------------------------------- settings page
function renderSettings() {
  const me = Pool.me;
  $('#ctxSize').value = String(S.get('ctx', CTX));
  renderPcSettings();
  $('#temperature').value = S.get('temp', 0.7);
  $('#tempVal').textContent = Number(S.get('temp', 0.7)).toFixed(2);
  let usage;
  if (!Pool.url()) usage = '<p><b>The shared pool is not set up in this version yet.</b></p>';
  else if (!me) usage = '<p>Loading…</p>';
  else if (me.error) usage = `<p>${esc(me.error)}</p>`;
  else {
    const pct = Math.min(100, 100 * me.used / me.limit);
    const hrs = Math.max(0, Math.ceil((me.resetsAt - Date.now()) / 3600e3));
    usage = `<div class="meter"><i style="width:${pct}%"></i></div>
      <div class="usage-line"><span>${me.used} / ${me.limit} credits used today</span><span>resets in ${hrs} h</span></div>
      ${me.limit > me.base ? `<div class="usage-line"><span>${me.base} base + ${me.limit - me.base} from your keys</span></div>` : ''}
      ${me.pool ? `<div class="pool-stat">${icon('i-cloud')}${me.pool.members} member${me.pool.members === 1 ? '' : 's'} sharing ${me.pool.keys} key${me.pool.keys === 1 ? '' : 's'}</div>` : ''}
      ${me.eligible ? '' : `<p style="margin-top:10px"><b>${esc(me.reason || '')}</b></p>`}`;
  }
  $('#usage').innerHTML = usage;
  const label = { active: 'Shared', paused: 'Paused today', invalid: 'Invalid' };
  $('#keyList').innerHTML = (me?.keys || []).map(k => `
    <div class="key-row"><span class="pick-ic">${logo(k.provider, k.provider, 'i-key')}</span>
      <div><b>${esc(PROVIDERS[k.provider] || k.provider)}</b><small>•••• ${esc(k.last4)} · ${k.models} model${k.models === 1 ? '' : 's'}${k.bonus ? ` · +${k.bonus} credits a day` : ''}${k.value ? ` (${esc(k.value)})` : ''}</small></div>
      <span class="pill ${k.status === 'active' ? '' : k.status}">${label[k.status] || k.status}</span>
      <button class="icon-btn" data-delkey="${k.id}" aria-label="Remove key">${icon('i-trash')}</button></div>`).join('')
    || '<p class="hint">No keys yet.</p>';
}

const MCP_LABEL = { connected: 'Connected', connecting: 'Connecting…', error: 'Not connected', off: 'Off' };
function renderPcSettings() {
  if (!PC) {
    const pc = PCLink.get();
    $('#pcPairForm').hidden = !!pc;
    $('#pcPaired').innerHTML = pc ? `<div class="key-row"><span class="pick-ic">${icon('i-pc')}</span>
      <div><b>${esc(pc.name)}</b><small>Pick its models in the model menu</small></div>
      <button class="btn-soft" data-unpair>Disconnect</button></div>` : '';
    return;
  }
  const st = PC.state;
  $('#phoneLink').innerHTML = `<div class="pool-stat">${icon('i-phone')}${st.link.online ? 'Ready: your phone can reach this PC' : 'Offline: connecting to the WaveFlow server…'}</div>`;
  $('#mcpList').innerHTML = st.mcp.map(s => `<div class="key-row">
      <span class="pick-ic">${s.preset ? `<img class="logo" src="logos/${s.preset}.svg" alt="">` : icon('i-tool')}</span>
      <div><b>${esc(s.name)}</b><small>${s.status === 'connected' ? `${s.tools} tool${s.tools === 1 ? '' : 's'}` : esc(s.error || MCP_LABEL[s.status] || s.status)}</small>
        ${s.status === 'error' && s.help ? `<small class="mcp-help">${esc(s.help)}</small>` : ''}</div>
      ${s.status === 'error' ? `<button class="btn-soft" data-mcpretry="${esc(s.id)}">Retry</button>` : `<span class="pill${s.status === 'connected' ? '' : ' paused'}">${MCP_LABEL[s.status] || s.status}</span>`}
      <button class="icon-btn" data-mcprm="${esc(s.id)}" aria-label="Remove ${esc(s.name)}">${icon('i-trash')}</button></div>`).join('')
    || '<p class="hint">No tools connected yet.</p>';
}
async function mcpAction(body) {
  const r = await PC.post('/pc/mcp', body);
  if (r.error) toast(r.error); else { PC.state = r; renderPcSettings(); }
  return !r.error;
}

// ---------------------------------------------------------------- artifacts viewer
const OUT_CSS = '<style>body{margin:0;font:14px/1.5 ui-monospace,Menlo,monospace;color:#0b1530}#out{white-space:pre-wrap;padding:14px}.err{color:#c4314b}.sys{color:#8a94ad}</style>';
const HEAD = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">';
const jsStr = s => JSON.stringify(s).replace(/</g, '\\u003c');
const OUT_JS = `const out=document.getElementById('out');const w=(c,a)=>{const d=document.createElement('div');d.className=c;d.textContent=a.map(x=>typeof x==='object'?JSON.stringify(x,null,2):String(x)).join(' ');out.appendChild(d)};`;

function buildPreview(a) {
  switch (a.kind) {
    case 'html': return /<html|<head|<body/i.test(a.code) ? a.code : HEAD + '</head><body>' + a.code;
    case 'svg': return HEAD + '</head><body style="margin:0;min-height:100vh;display:grid;place-items:center">' + a.code;
    case 'markdown': return HEAD + '<style>body{font:16px/1.6 system-ui;padding:16px;color:#0b1530}pre{background:#f6f8fc;padding:12px;border-radius:10px;overflow:auto}img{max-width:100%}</style></head><body>' + sanitize(marked.parse(a.code));
    case 'js': return `${HEAD}${OUT_CSS}</head><body><div id="out"></div><script>${OUT_JS}
      ['log','info','debug'].forEach(k=>console[k]=(...a)=>w('',a));console.warn=console.error=(...a)=>w('err',a);
      window.onerror=m=>w('err',[m]);</script><script>${a.code.replace(/<\/script/gi, '<\\/script')}</script>`;
    case 'python': return `${HEAD}${OUT_CSS}</head><body><div id="out"><div class="sys">Starting Python…</div></div>
      <script src="https://cdn.jsdelivr.net/npm/pyodide@0.29.5/pyodide.js"></script><script>${OUT_JS}const SRC=${jsStr(a.code)};
      (async()=>{try{const py=await loadPyodide({stdout:t=>w('',[t]),stderr:t=>w('err',[t])});out.innerHTML='';
      await py.loadPackagesFromImports(SRC);await py.runPythonAsync(SRC);w('sys',['\\n— finished —'])}catch(e){w('err',[String(e)])}})();</script>`;
    case 'react': {
      const name = (a.code.match(/export\s+default\s+(?:function|class)\s+(\w+)/) || a.code.match(/export\s+default\s+(\w+)\s*;?\s*$/m) || [])[1] || 'App';
      const src = a.code
        .replace(/^\s*import\s[\s\S]*?from\s*['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/export\s+default\s+(function|class)\s+/, '$1 ')
        .replace(/export\s+default\s+\w+\s*;?\s*$/m, '')
        .replace(/export\s+default\s+/, 'const App = ')
        .replace(/^(\s*)export\s+/gm, '$1')
        + `\nReactDOM.createRoot(document.getElementById('root')).render(React.createElement(${name}));`;
      return `${HEAD}<script src="https://cdn.tailwindcss.com/3.4.17"></script>
        <script src="https://unpkg.com/react@18.3.1/umd/react.production.min.js"></script>
        <script src="https://unpkg.com/react-dom@18.3.1/umd/react-dom.production.min.js"></script>
        <script src="https://unpkg.com/@babel/standalone@7.29.17/babel.min.js"></script></head><body><div id="root"></div><script>
        const {useState,useEffect,useRef,useMemo,useCallback,useReducer,useContext,createContext,Fragment}=React;
        try{new Function(Babel.transform(${jsStr(src)},{presets:['react',['typescript',{isTSX:true,allExtensions:true}]]}).code)()}
        catch(e){document.body.innerHTML='<pre style="color:#c4314b;padding:16px;white-space:pre-wrap">'+String(e).replace(/</g,'&lt;')+'</pre>'}</script>`;
    }
  }
  return '';
}

let currentArt = null;
function openArtifact(a) {
  currentArt = a;
  $('#artTitle').textContent = a.name;
  $('#artSub').textContent = `${KIND_LABEL[a.kind] || 'File'} · ${a.code.split('\n').length} lines`;
  const lang = extOf(a.name);
  $('#artCode code').innerHTML = hljs.getLanguage(lang) ? hljs.highlight(a.code, { language: lang, ignoreIllegals: true }).value : esc(a.code);
  $('#artTabs').style.display = a.kind ? '' : 'none';
  setArtTab(a.kind ? 'preview' : 'code');
  openPanel('artifact');
}
function setArtTab(tab) {
  document.querySelectorAll('#artTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $('#artBody').classList.toggle('code', tab === 'code');
  if (tab === 'preview' && currentArt) $('#artFrame').srcdoc = buildPreview(currentArt);
}

// ---------------------------------------------------------------- files: copy & save
async function copy(text) {
  try { await navigator.clipboard.writeText(text); }
  catch {
    const t = document.createElement('textarea');
    t.value = text;
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  toast('Copied');
}
function b64utf8(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function saveFile(name, b64) {
  const mime = MIME[extOf(name)] || 'text/plain';
  if (N) {
    const r = N.saveFile(name, mime, b64);
    toast(r.startsWith('error:') ? r.slice(6) : 'Saved to ' + r);
  } else {
    const a = document.createElement('a');
    a.href = `data:${mime};base64,${b64}`;
    a.download = name;
    a.click();
  }
}

// ---------------------------------------------------------------- sending & generation
function newChat() {
  chat = null;
  attachments = [];
  renderAttachments();
  renderThread();
  renderChatList();
}
async function saveChat() {
  if (!chat) return;
  chat.updated = Date.now();
  chats = [chat, ...chats.filter(c => c !== chat)];
  // Never persist transient render state.
  await DB.put({ ...chat, messages: chat.messages.map(({ status, progress, ...m }) => m) }).catch(e => console.error(e));
}

const stripThinking = s => s.replace(/^\s*<think>[\s\S]*?(<\/think>|$)\s*/, '');
// Models only know the world up to their training: tell them today's date and hand them fresh web results.
const today = () => new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
const webBlock = (web, max) => web
  ? `\n\nWaveFlow searched the web (${web.engine}) for the user's latest message. These results are newer than your training: when they are relevant, base your answer on them, prefer them over what you remember, and cite them like [1]. When they are not (a coding task, say), ignore them.\n\n${web.text.slice(0, max)}\n\n${web.sources.map((s, i) => `[${i + 1}] ${s.title}`).join('\n')}`
  : '\n\nNo web search was done for this message. For recent events or facts you are unsure of, say you are not sure instead of guessing.';
function buildHistory(m, web) {
  const msgs = chat.messages.filter(x => !x.error && !x.image && (x.content || x.files?.length)).map(x => ({
    role: x.role,
    content: x.role === 'user'
      ? (x.files || []).map(f => `<file name="${f.name}">\n${f.text}\n</file>\n\n`).join('') + x.content
      : stripThinking(x.content),
  }));
  if (msgs.at(-1)?.role === 'assistant' && !msgs.at(-1).content) msgs.pop();
  const system = `${SYSTEM}\nToday is ${today()}.${webBlock(web, m.type === 'local' && !PC ? 3000 : 8000)}`;
  // Keep the newest messages that fit the on-device context (≈3 chars per token, half the window, less the web results).
  if (m.type === 'local' || m.type === 'pc') {
    let budget = (m.type === 'pc' ? 16384 : S.get('ctx', CTX)) * 1.5 - (system.length - SYSTEM.length);
    let start = msgs.length;
    while (start > 0 && budget - msgs[start - 1].content.length > 0) budget -= msgs[--start].content.length;
    msgs.splice(0, Math.min(start, msgs.length - 1)); // always keep the newest message
    if (msgs.length > 1 && msgs[0].role === 'assistant') msgs.shift(); // templates expect a user turn first
  }
  return [{ role: 'system', content: system }, ...msgs];
}

async function readLines(res, onLine) {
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
      if (line) onLine(line);
    }
  }
}
const readSSE = (res, onEvent) => readLines(res, line => {
  if (!line.startsWith('data:') || line === 'data: [DONE]') return;
  let ev;
  try { ev = JSON.parse(line.slice(5)); } catch { return; }
  onEvent(ev);
});

async function send(text) {
  text = text.trim();
  if ((!text && !attachments.length) || busy) return;
  if (!model) { toast('Choose a model first'); openSheet(); return; }
  if (model.type === 'local' && !localFiles.has(model.file) && N) { refreshFiles(); if (!localFiles.has(model.file)) { toast('That model is not downloaded'); openPanel('models'); return; } }
  if (model.type === 'local' && !N) { toast('On-device models run in the WaveFlow Android app'); return; }
  haptic();
  if (!chat) { chat = { id: uid(), title: '', messages: [], created: Date.now() }; chats.unshift(chat); }
  chat.messages.push({ role: 'user', content: text, files: attachments });
  if (!chat.title) chat.title = (text || attachments[0]?.name || 'New chat').slice(0, 60);
  attachments = [];
  renderAttachments();
  $('#input').value = '';
  autosize();
  await generate();
}

async function generate() {
  const m = model;
  const msg = { role: 'assistant', content: '', model: m.name };
  chat.messages.push(msg);
  renderThread();
  renderChatList();
  const view = streamView(msg);
  const ctrl = new AbortController();
  busy = { stop: () => { ctrl.abort(); N?.stop(); } };
  setSending(true);
  try {
    let web = null;
    const asked = chat.messages.filter(x => x.role === 'user');
    if (S.get('search', true) && !(m.kind === 'image' && m.type === 'local') && asked.at(-1).content.trim()) {
      view.status('Searching the web…');
      web = await Pool.json('/v1/search', {
        method: 'POST', signal: ctrl.signal,
        body: JSON.stringify({ query: asked.at(-1).content, context: asked.at(-2)?.content, image: m.kind === 'image', lang: navigator.language }),
      }).catch(e => { if (e.name === 'AbortError') throw e; return null; }); // no search, still answer
      msg.searchNote = web?.note || undefined;
      if (web?.sources?.length) Object.assign(msg, { sources: web.sources, engine: web.engine }); else web = null;
      view.status('');
    }
    if (m.kind === 'image') {
      const asked1 = asked.at(-1).content;
      const prompt = web ? `${asked1}\n\nAbout the subject, from a web search: ${web.text.slice(0, 700)}` : asked1;
      if (m.type === 'local') {
        msg.image = await nativeCall('image', { file: m.file, prompt, steps: m.steps || 4, cfg: m.cfg || 1, sampler: m.sampler || 'euler_a' },
          { status: view.status, progress: view.progress });
      } else {
        view.status('Creating image…');
        msg.image = (await Pool.json('/v1/images', { method: 'POST', body: JSON.stringify({ model: m.id.slice(4), prompt }), signal: ctrl.signal })).image;
      }
    } else if (m.type === 'local') {
      msg.stats = await nativeCall('chat', {
        file: m.file, ctx: S.get('ctx', CTX), messages: buildHistory(m, web),
        maxTokens: 4096, temperature: S.get('temp', 0.7), thinking: S.get('think', false),
      }, { token: view.append, status: view.status, tool: view.tool });
    } else if (m.type === 'pc') {
      msg.stats = await PCLink.call('chat', {
        file: m.file, ctx: 16384, messages: buildHistory(m, web),
        maxTokens: 4096, temperature: S.get('temp', 0.7), thinking: S.get('think', false),
      }, { token: view.append, status: view.status, tool: view.tool }, ctrl.signal);
    } else if (PC) {
      // On the PC, shared API models run through the local server so they can use the connected MCP tools.
      await nativeCall('chat', { api: m.id.slice(4), poolToken: await Pool.token(), messages: buildHistory(m, web) },
        { token: view.append, status: view.status, tool: view.tool });
      Pool.refresh();
    } else {
      const res = await Pool.call('/v1/chat', { method: 'POST', body: JSON.stringify({ model: m.id.slice(4), messages: buildHistory(m, web) }), signal: ctrl.signal });
      // The server passes the provider's stream through: Anthropic events or OpenAI-style chunks.
      const anthropic = m.id.startsWith('api:anthropic:');
      let thinking = false;
      await readSSE(res, ev => {
        if (ev.error) throw new Error(ev.error.message || String(ev.error));
        if (anthropic) {
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') view.append(ev.delta.text);
          if (ev.type === 'message_delta' && ev.delta?.stop_reason === 'refusal') view.append('\n\n_The model declined to answer this request._');
          return;
        }
        const d = ev.choices?.[0]?.delta || {};
        const reasoning = d.reasoning_content || d.reasoning;
        if (reasoning) { if (!thinking) { view.append('<think>'); thinking = true; } view.append(reasoning); }
        if (d.content) { if (thinking) { view.append('</think>\n\n'); thinking = false; } view.append(d.content); }
      });
      if (thinking) view.append('</think>');
      Pool.refresh();
    }
  } catch (e) {
    if (e.name !== 'AbortError') msg.error = e.message || String(e);
    if (e.status === 403 || e.status === 429) Pool.refresh();
  } finally {
    busy = null;
    msg.done = true;
    view.finish();
    setSending(false);
    saveChat();
    renderChatList();
  }
}

function setSending(on) {
  const b = $('#sendBtn');
  b.innerHTML = icon(on ? 'i-stop' : 'i-up');
  b.setAttribute('aria-label', on ? 'Stop' : 'Send');
  b.classList.toggle('stop', on);
  syncSend();
}
const syncSend = () => { $('#sendBtn').disabled = !busy && !$('#input').value.trim() && !attachments.length; };
function autosize() {
  const t = $('#input');
  t.style.height = 'auto';
  t.style.height = Math.min(t.scrollHeight, 180) + 'px';
  syncSend();
}
function renderAttachments() {
  $('#attachments').innerHTML = attachments.map((f, i) => `<span class="att">${icon('i-file')}${esc(f.name)}<button data-rmatt="${i}" aria-label="Remove">${icon('i-x')}</button></span>`).join('');
  syncSend();
}

// ---------------------------------------------------------------- events
document.addEventListener('click', async e => {
  const t = e.target.closest('button, [data-chat], .chat-item');
  if (!t) return;
  const d = t.dataset;
  if (d.open) openPanel(d.open);
  else if (d.close) closePanel(d.close);
  else if (d.prompt) { $('#input').value = d.prompt; send(d.prompt); }
  else if (d.pick) choose(d.pick);
  else if (d.delchat) {
    e.stopPropagation();
    await DB.del(d.delchat);
    chats = chats.filter(c => c.id !== d.delchat);
    if (chat?.id === d.delchat) newChat(); else renderChatList();
  } else if (d.chat) { chat = chats.find(c => c.id === d.chat); renderThread(); renderChatList(); closeDrawer(); }
  else if (d.art) {
    const m = chat.messages[t.closest('.msg').dataset.i];
    const a = ARTS.get(m)?.[d.art];
    if (a && !t.classList.contains('writing')) openArtifact(a);
  } else if ('copycode' in d) copy(t.closest('.code').querySelector('pre').innerText);
  else if ('saveimg' in d) {
    const m = chat.messages[t.closest('.msg').dataset.i];
    saveFile(`waveflow-${Date.now()}.png`, m.image.split(',')[1]);
  } else if (d.act === 'copy') copy(stripThinking(chat.messages[t.closest('.msg').dataset.i].content));
  else if (d.act === 'retry' && !busy) { chat.messages.pop(); generate(); }
  else if (d.tab) setArtTab(d.tab);
  else if (d.dl) {
    const m = allLocal().find(x => x.id === d.dl);
    const err = N ? N.download(m.url, m.file) : 'Downloads work in the Android app';
    if (err) toast(err); else { toast(`Downloading ${m.name}…`); poll(); closeSheet(); }
  } else if (d.cancel) { N?.cancelDownload(d.cancel); poll(); }
  else if (d.delmodel) { if (confirm(`Delete this model from ${WHERE}?`)) N?.deleteFile(d.delmodel); }
  else if (d.use) { const c = localChoices().find(x => x.id === 'local:' + d.use); if (c) { model = c; S.set('model', c); updateModelUI(); closePanel('models'); toast(`Using ${c.name}`); } }
  else if (d.rmcustom) { S.set('custom', S.get('custom', []).filter(x => x.id !== d.rmcustom)); renderCatalog(); }
  else if (d.delkey) {
    try { await Pool.call('/v1/keys/' + d.delkey, { method: 'DELETE' }); toast('Key removed'); } catch (err) { toast(err.message); }
    Pool.refresh();
  } else if ('unpair' in d) { S.set('pc', null); PCLink.models = null; if (model?.type === 'pc') { model = null; S.set('model', null); updateModelUI(); } renderPcSettings(); }
  else if (d.mcpadd) mcpAction({ action: 'add', preset: d.mcpadd });
  else if (d.mcprm) mcpAction({ action: 'remove', id: d.mcprm });
  else if (d.mcpretry) mcpAction({ action: 'retry', id: d.mcpretry });
  else if ('skip' in d) closeSheet();
  else if (d.rmatt) { attachments.splice(+d.rmatt, 1); renderAttachments(); }
});

$('#sendBtn').onclick = () => busy ? busy.stop() : send($('#input').value);
$('#input').addEventListener('input', autosize);
$('#input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); send(e.target.value); }
});
$('#menuBtn').onclick = openDrawer;
$('#scrim').onclick = () => { closeDrawer(); closeSheet(); };
$('#newChatBtn').onclick = () => { newChat(); closeDrawer(); };
$('#newChatTop').onclick = newChat;
$('#modelPill').onclick = openSheet;
$('#searchChats').addEventListener('input', renderChatList);
$('#pickerList').addEventListener('input', e => { if (e.target.id === 'pickSearch') renderPicker(); });
$('#searchBtn').onclick = () => { const on = !S.get('search', true); S.set('search', on); $('#searchBtn').setAttribute('aria-pressed', on); };
$('#thinkBtn').onclick = () => { const on = !S.get('think', false); S.set('think', on); $('#thinkBtn').setAttribute('aria-pressed', on); };
$('#artCopy').onclick = () => currentArt && copy(currentArt.code);
$('#artDownload').onclick = () => currentArt && saveFile(currentArt.name, b64utf8(currentArt.code));

$('#fileInput').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (f.size > 300_000) return toast('File too large (max 300 KB)');
  const text = await f.text();
  if (/\u0000/.test(text.slice(0, 2000))) return toast('Only text and code files can be attached');
  attachments.push({ name: f.name, text });
  renderAttachments();
});

$('#ctxSize').addEventListener('change', e => S.set('ctx', +e.target.value));
$('#temperature').addEventListener('input', e => { S.set('temp', +e.target.value); $('#tempVal').textContent = (+e.target.value).toFixed(2); });
$('#keyAdd').onclick = async () => {
  const key = $('#keyInput').value.trim();
  if (!key) return toast('Paste a key first');
  const b = $('#keyAdd');
  b.disabled = true;
  b.textContent = 'Checking key…';
  try {
    const r = await Pool.json('/v1/keys', { method: 'POST', body: JSON.stringify({ key }) });
    $('#keyInput').value = '';
    haptic();
    toast(`${PROVIDERS[r.provider]} key added · ${r.models} model${r.models === 1 ? '' : 's'} unlocked${r.bonus ? ` · +${r.bonus} credits a day` : ''}`);
    Pool.refresh();
  } catch (err) { toast(err.message); }
  b.disabled = false;
  b.textContent = 'Add key to the pool';
};
$('#pcPairBtn').onclick = async () => {
  const code = $('#pcCode').value.replace(/\D/g, '');
  if (code.length !== 6) return toast('Type the 6-digit code shown on your PC');
  try {
    const r = await Pool.fetch('/v1/pc/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `WaveFlow server error ${r.status}`);
    S.set('pc', { token: j.token, name: j.name });
    $('#pcCode').value = '';
    haptic();
    toast(`Connected to ${j.name}`);
    PCLink.models = null;
    PCLink.refresh();
    renderPcSettings();
  } catch (e) { toast(e.message); }
};
$('#pcCodeBtn').onclick = async () => {
  const r = await PC.post('/pc/code');
  if (r.error) return toast(r.error);
  const mins = Math.round((r.expires - Date.now()) / 60e3);
  $('#pcCodeOut').innerHTML = `<div class="pair-code">${esc(r.code.slice(0, 3))} ${esc(r.code.slice(3))}</div>
    <p class="hint center">On your phone open WaveFlow, then Settings, Your PC, and type this code. It works once and expires in ${mins} minutes.</p>`;
};
$('#mcpAddBtn').onclick = async () => {
  const command = $('#mcpCmd').value.trim();
  if (!command) return toast('Type a command or an https:// URL');
  if (await mcpAction({ action: 'add', name: $('#mcpName').value.trim(), command })) { $('#mcpCmd').value = ''; $('#mcpName').value = ''; }
};
$('#clearChats').onclick = async () => {
  if (!confirm('Delete all chats? This cannot be undone.')) return;
  await DB.clear();
  chats = [];
  newChat();
  toast('All chats deleted');
};
$('#customAdd').onclick = () => {
  const url = $('#customUrl').value.trim();
  const file = decodeURIComponent(url.split('?')[0].split('/').pop() || '');
  if (!/^https:\/\//.test(url) || !/\.gguf$/i.test(file)) return toast('Paste an https link ending in .gguf');
  const list = S.get('custom', []);
  list.push({ id: 'custom-' + uid(), name: file.replace(/\.gguf$/i, ''), kind: $('#customKind').value, url, file, custom: true, tags: ['Custom'], steps: 4, cfg: 1, sampler: 'euler_a' });
  S.set('custom', list);
  $('#customUrl').value = '';
  renderCatalog();
};

// Edge swipe opens the chat drawer, swipe left closes it.
let touch = null;
document.addEventListener('touchstart', e => { const p = e.touches[0]; touch = { x: p.clientX, y: p.clientY }; }, { passive: true });
document.addEventListener('touchend', e => {
  if (!touch) return;
  const p = e.changedTouches[0];
  const dx = p.clientX - touch.x, dy = Math.abs(p.clientY - touch.y);
  if (dy < 60 && dx > 70 && touch.x < 40 && !document.querySelector('.panel.open')) openDrawer();
  if (dy < 60 && dx < -70 && app.classList.contains('drawer-open')) closeDrawer();
  touch = null;
}, { passive: true });

// ---------------------------------------------------------------- boot
(async () => {
  greet();
  if (PC) {
    $('#pcCard').hidden = true;
    $('#mcpCard').hidden = $('#phoneCard').hidden = false;
    $('#customKind').hidden = true; // image models run in the phone app only
    $('#models .hint').textContent = 'Models run privately on this PC, no internet needed once downloaded. Bigger models are smarter but need more RAM, and a graphics card makes them much faster.';
    window.addEventListener('pcstate', () => { if (isOpen('settings')) renderPcSettings(); });
  }
  refreshFiles();
  if (model?.type === 'local' && N && !localFiles.has(model.file)) model = null;
  updateModelUI();
  $('#thinkBtn').setAttribute('aria-pressed', S.get('think', false));
  $('#searchBtn').setAttribute('aria-pressed', S.get('search', true));
  chats = ((await DB.all().catch(() => [])) || []).sort((a, b) => b.updated - a.updated);
  renderChatList();
  renderThread();
  Pool.refresh();
  if (Object.keys(downloads).length) poll();
  if (N && !S.get('onboarded') && !localFiles.size && !Object.keys(downloads).length) openOnboarding();
})();
