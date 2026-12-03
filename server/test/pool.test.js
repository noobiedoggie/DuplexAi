import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PoolCore, modelCost } from '../src/pool.js';

let orCredits = 320; // OpenRouter credits bought, for the key-value test

// Same shape as the Durable Object adapter in src/worker.js.
const sqlite = new DatabaseSync(':memory:');
const core = new PoolCore({ all: (q, ...p) => sqlite.prepare(q).all(...p), run: (q, ...p) => { sqlite.prepare(q).run(...p); } }, { DAILY_LIMIT: '9' });

// ---- fake upstream providers ------------------------------------------------------------------
const badKeys = new Set();
const seenKeys = [];
const bodies = []; // upstream request bodies, newest last
const sse = lines => new Response(lines.join(''), { headers: { 'content-type': 'text/event-stream' } });
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const h = new Headers(init.headers || (input instanceof Request ? input.headers : {}));
  const key = h.get('x-api-key') || h.get('x-goog-api-key') || (h.get('authorization') || '').replace('Bearer ', '');
  seenKeys.push(key);
  if (init.body) bodies.push(JSON.parse(init.body));
  if (badKeys.has(key)) return Response.json({ error: { message: 'invalid key' } }, { status: 401 });
  if (url === 'https://generativelanguage.googleapis.com/v1beta/openai/models') return Response.json({ data: [{ id: 'models/gemini-3-flash' }] });
  if (url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash:generateContent') {
    const prompt = JSON.parse(init.body).contents[0].parts[0].text;
    if (/nothing to find/.test(prompt)) return Response.json({ candidates: [{ content: { parts: [{ text: 'Hi!' }] } }] }); // answered without searching
    return Response.json({ candidates: [{ content: { parts: [{ text: 'A wooden log character holding a bat.' }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: 'https://vertexaisearch.cloud.google.com/r/1', title: 'knowyourmeme.com' } }] } }] });
  }
  // English and French Wikipedia find the article only without filler words; there is no "xx" Wikipedia.
  if (url.startsWith('https://xx.wikipedia.org/')) throw new TypeError('fetch failed');
  const wiki = url.match(/^https:\/\/(en|fr)\.wikipedia\.org\//)?.[1];
  if (wiki && url.includes('/w/rest.php/v1/search/page')) {
    const q = new URL(url).searchParams.get('q');
    return Response.json({ pages: /tung/i.test(q) && !/please|favor|plaît/.test(q) ? [{ key: 'Tung_Tung_Tung_Sahur', title: 'Tung Tung Tung Sahur', description: wiki === 'fr' ? 'personnage' : 'AI-generated character' }] : [] });
  }
  if (wiki && url.endsWith('/api/rest_v1/page/summary/Tung_Tung_Tung_Sahur')) return Response.json({ extract: wiki === 'fr' ? 'Un personnage de brainrot italien.' : 'An Italian brainrot character.' });
  if (url === 'https://openrouter.ai/api/v1/key') return Response.json({ data: { limit: null } });
  if (url === 'https://openrouter.ai/api/v1/models') return Response.json({ data: [{ id: 'meta-llama/llama-4-scout:free', name: 'Llama 4 Scout' }] });
  if (url === 'https://openrouter.ai/api/v1/credits') return Response.json({ data: { total_credits: orCredits, total_usage: 20 } });
  if (url === 'https://api.mistral.ai/v1/models') return Response.json({ detail: 'Invalid API Key' }, { status: 401 });
  if (url === 'https://api.openai.com/v1/models') return Response.json({ data: [{ id: 'gpt-test' }, { id: 'text-embedding-3' }, { id: 'gpt-image-1' }] });
  if (url === 'https://api.openai.com/v1/chat/completions') {
    if (!JSON.parse(init.body).stream) return Response.json({}, { headers: key.includes('rich') ? { 'x-ratelimit-limit-tokens': '10000000' } : {} }); // value probe
    return sse(['data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n', 'data: [DONE]\n\n']);
  }
  if (url.startsWith('https://api.anthropic.com/v1/models')) {
    return Response.json({ data: [{ type: 'model', id: 'claude-test', display_name: 'Claude Test', created_at: '2026-01-01T00:00:00Z', max_tokens: 1000 }], has_more: false, first_id: 'claude-test', last_id: 'claude-test' });
  }
  // Web search tools: nothing found for "nothing to find", an outage for keys with "down" in them.
  const found = init.body && !/nothing to find/.test(init.body);
  if (url === 'https://api.openai.com/v1/responses') {
    return Response.json({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: 'News from the web.',
      annotations: found ? [{ type: 'url_citation', url: 'https://news.example/a', title: 'Example News' }] : [] }] }] });
  }
  if (url.startsWith('https://api.anthropic.com/v1/messages') && JSON.parse(init.body).tools?.[0]?.type === 'web_search_20250305') {
    if (key.includes('down')) return Response.json({ type: 'error', error: { type: 'api_error', message: 'Overloaded' } }, { status: 500 });
    return Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [
      { type: 'server_tool_use', id: 's', name: 'web_search', input: { query: 'q' } },
      { type: 'web_search_tool_result', tool_use_id: 's', content: [{ type: 'web_search_result', url: 'https://fans.example/t', title: 'Fan wiki', encrypted_content: 'x' }] },
      { type: 'text', text: 'A wooden log with a bat.', citations: found ? [{ type: 'web_search_result_location', url: 'https://fans.example/t', title: 'Fan wiki', cited_text: 'log', encrypted_index: 'x' }] : null },
    ] });
  }
  if (url.startsWith('https://api.anthropic.com/v1/messages')) {
    const body = JSON.parse(init.body);
    if (!body.stream) { // value probe
      return Response.json({ id: 'm', type: 'message', role: 'assistant', content: [], model: body.model, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } },
        { headers: key.includes('rich') ? { 'anthropic-ratelimit-input-tokens-limit': '1000000' } : {} });
    }
    assert.equal(body.max_tokens, 1000);
    assert.equal(body.system, 'Be nice');
    assert.equal(body.stream, true);
    return sse(['event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Bonjour"}}\n\n']);
  }
  return new Response('not mocked: ' + url, { status: 500 });
};

// ---- helpers ----------------------------------------------------------------------------------
const call = (token, method, path, body) => core.handle(new Request('https://pool.test' + path, {
  method,
  headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
  body: body && JSON.stringify(body),
}));
const register = async () => (await (await call(null, 'POST', '/v1/register')).json()).token;
async function chat(token, model) {
  const res = await call(token, 'POST', '/v1/chat', { model, messages: [{ role: 'system', content: 'Be nice' }, { role: 'user', content: 'hi' }] });
  return res.status === 200 ? { status: 200, raw: await res.text() } : { status: res.status, error: (await res.json()).error };
}

// ---- the pool rules ---------------------------------------------------------------------------
test('pool: shared access, daily limit pauses your key, bad keys are retired', async () => {
  const alice = await register();
  const bob = await register();
  const carol = await register();

  // No key → no shared models.
  assert.equal((await call(bob, 'GET', '/v1/models')).status, 403);
  assert.equal((await call(null, 'GET', '/v1/me')).status, 401);

  // Alice pools an OpenAI key; embeddings are filtered, image models kept.
  assert.deepEqual(await (await call(alice, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).json(), { provider: 'openai', models: 2, bonus: 0, value: null });
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).status, 409);

  // Bob pools an Anthropic key and can now use Alice's OpenAI model, and vice versa.
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-ant-bob-000000000' })).status, 200);
  const models = (await (await call(bob, 'GET', '/v1/models')).json()).models;
  assert.deepEqual(models.map(m => `${m.id}=${m.cost}`).sort(), ['anthropic:claude-test=3', 'openai:gpt-image-1=5', 'openai:gpt-test=3']);
  assert.deepEqual((await (await call(bob, 'GET', '/v1/me')).json()).pool, { members: 2, keys: 2 });

  const r1 = await chat(bob, 'openai:gpt-test'); // the provider's stream is passed through untouched
  assert.match(r1.raw, /"content":"Hel".*"content":"lo".*\[DONE\]/s);
  assert.equal(seenKeys.at(-1), 'sk-alice-0000000000');

  const r2 = await chat(alice, 'anthropic:claude-test');
  assert.match(r2.raw, /text_delta.*Bonjour/);
  assert.equal(seenKeys.at(-1), 'sk-ant-bob-000000000');

  // Bob uses up his 9 credits (3 per message): his key leaves the pool and he is locked out of everything.
  // On the way, an image (5 credits) is refused while he has only 3 left.
  await chat(bob, 'openai:gpt-test');
  const img = await call(bob, 'POST', '/v1/images', { model: 'openai:gpt-image-1', prompt: 'a wave' });
  assert.equal(img.status, 403);
  assert.match((await img.json()).error, /uses 5 credits and you have 3 left/);
  await chat(bob, 'openai:gpt-test');
  const me = await (await call(bob, 'GET', '/v1/me')).json();
  assert.equal(me.used, 9);
  assert.equal(me.eligible, false);
  assert.equal(me.keys[0].status, 'paused');
  assert.equal((await chat(bob, 'anthropic:claude-test')).status, 403);
  assert.equal((await chat(alice, 'anthropic:claude-test')).status, 404); // Bob's key is out of the pool
  assert.equal((await (await call(alice, 'GET', '/v1/me')).json()).used, 3); // the failed request was refunded

  // Carol adds a second OpenAI key. Alice's key gets revoked upstream: her request (own key first)
  // retires it and falls over to Carol's, and from then on she is out of the pool.
  assert.equal((await call(carol, 'POST', '/v1/keys', { key: 'sk-carol-000000000' })).status, 200);
  badKeys.add('sk-alice-0000000000');
  assert.equal((await chat(alice, 'openai:gpt-test')).status, 200);
  assert.equal(seenKeys.at(-1), 'sk-carol-000000000');
  const aliceMe = await (await call(alice, 'GET', '/v1/me')).json();
  assert.equal(aliceMe.keys[0].status, 'invalid');
  assert.equal(aliceMe.eligible, false);
  assert.equal((await chat(alice, 'openai:gpt-test')).status, 403);

  // Rejected keys are never stored.
  badKeys.add('sk-bad-00000000000');
  const bad = await call(carol, 'POST', '/v1/keys', { key: 'sk-bad-00000000000', provider: 'openai' });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'OpenAI rejected this key (401: invalid key).');
  assert.equal((await (await call(carol, 'GET', '/v1/me')).json()).keys.length, 1);

  // New-style Gemini keys (AQ.) go to Google; unknown formats name the provider that refused them.
  const dave = await register();
  assert.deepEqual(await (await call(dave, 'POST', '/v1/keys', { key: 'AQ.gemini-key-000000' })).json(), { provider: 'gemini', models: 1, bonus: 0, value: null });
  assert.equal((await (await call(dave, 'POST', '/v1/keys', { key: 'unknownformat000000' })).json()).error, 'Mistral rejected this key (401: Invalid API Key).');

  // Keys are encrypted at rest.
  const stored = sqlite.prepare('SELECT enc FROM keys').all().map(r => r.enc).join();
  assert.ok(!stored.includes('sk-carol'));
});

// ---- tool calling and the PC relay -----------------------------------------------------------
test('tools pass through to OpenAI-style providers and are converted for Anthropic', async () => {
  const db = new DatabaseSync(':memory:');
  const c = new PoolCore({ all: (q, ...p) => db.prepare(q).all(...p), run: (q, ...p) => { db.prepare(q).run(...p); } }, {});
  const u = (await (await c.handle(new Request('https://pool.test/v1/register', { method: 'POST' }))).json()).token;
  const post = (path, body) => c.handle(new Request('https://pool.test' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + u }, body: JSON.stringify(body) }));
  await post('/v1/keys', { key: 'sk-tools-0000000000' });
  await post('/v1/keys', { key: 'sk-ant-tools-0000000' });
  const tools = [{ type: 'function', function: { name: 'blender__get_scene', description: 'Scene info', parameters: { type: 'object', properties: {} } } }];
  const messages = [
    { role: 'system', content: 'Be nice' }, { role: 'user', content: 'What is in my scene?' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'blender__get_scene', arguments: '{"x":1}' }, extra_content: { google: { thought_signature: 'sig' } } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'A cube' },
  ];
  assert.equal((await post('/v1/chat', { model: 'openai:gpt-test', messages, tools })).status, 200);
  assert.deepEqual(bodies.at(-1).tools, tools);
  assert.deepEqual(bodies.at(-1).messages.slice(2), messages.slice(2));

  assert.equal((await post('/v1/chat', { model: 'anthropic:claude-test', messages, tools })).status, 200);
  const a = bodies.at(-1);
  assert.deepEqual(a.tools, [{ name: 'blender__get_scene', description: 'Scene info', input_schema: { type: 'object', properties: {} } }]);
  assert.deepEqual(a.messages, [
    { role: 'user', content: 'What is in my scene?' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'blender__get_scene', input: { x: 1 } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'A cube' }] },
  ]);
});

test('PC link: pair with a one-time code, then calls are relayed to the PC and streamed back', async () => {
  const db = new DatabaseSync(':memory:');
  const sockets = new Map();
  const c = new PoolCore({ all: (q, ...p) => db.prepare(q).all(...p), run: (q, ...p) => { db.prepare(q).run(...p); } }, {}, id => sockets.get(id));
  const post = (path, body, token) => c.handle(new Request('https://pool.test' + path, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: JSON.stringify(body || {}) }));

  const pc = await (await post('/v1/pc/register', { name: 'Gaming PC' })).json();
  assert.equal((await post('/v1/pc/code', {}, 'wrong')).status, 401);
  const { code } = await (await post('/v1/pc/code', {}, pc.secret)).json();
  assert.match(code, /^\d{6}$/);
  assert.equal((await post('/v1/pc/pair', { code: code === '000000' ? '111111' : '000000' })).status, 400);
  const phone = await (await post('/v1/pc/pair', { code })).json();
  assert.equal(phone.name, 'Gaming PC');
  assert.equal((await post('/v1/pc/pair', { code })).status, 400); // codes work once
  assert.equal((await post('/v1/pc/call', { method: 'models' }, 'nope')).status, 401);
  assert.equal((await post('/v1/pc/call', { method: 'models' }, phone.token)).status, 503); // PC offline

  const ws = { sent: [], send(m) { this.sent.push(JSON.parse(m)); } };
  sockets.set(pc.id, ws);
  const res = await post('/v1/pc/call', { method: 'chat', payload: { file: 'm.gguf' } }, phone.token);
  const { id, method, payload } = ws.sent[0];
  assert.deepEqual({ method, payload }, { method: 'chat', payload: { file: 'm.gguf' } });
  c.pcMessage(JSON.stringify({ id, ev: ['token', 'Hel'] }));
  c.pcMessage(JSON.stringify({ id, ev: ['token', 'lo'] }));
  c.pcMessage(JSON.stringify({ id, ev: ['done', { tps: 9 }], end: true }));
  assert.equal(await res.text(), '["token","Hel"]\n["token","lo"]\n["done",{"tps":9}]\n');

  // The PC drops mid-answer: the phone gets an error line.
  const res2 = await post('/v1/pc/call', { method: 'chat' }, phone.token);
  c.pcGone(ws);
  assert.match(await res2.text(), /PC disconnected/);

  // The phone stops reading: the PC is told to cancel.
  const res3 = await post('/v1/pc/call', { method: 'chat' }, phone.token);
  await res3.body.cancel();
  c.pcMessage(JSON.stringify({ id: ws.sent.at(-1).id, ev: ['token', 'x'] }));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(ws.sent.at(-1).method, 'cancel');
});

test('bigger models use more credits', () => {
  const cost = (p, id, kind) => modelCost(p, id, kind);
  assert.equal(cost('anthropic', 'claude-haiku-4-5'), 1);
  assert.equal(cost('gemini', 'gemini-3-flash'), 1);
  assert.equal(cost('openai', 'gpt-5.5-mini'), 1);
  assert.equal(cost('openai', 'o1-mini'), 1);
  assert.equal(cost('groq', 'llama-3.3-70b-versatile'), 1);
  assert.equal(cost('openrouter', 'meta-llama/llama-4-scout:free'), 1);
  assert.equal(cost('anthropic', 'claude-sonnet-5'), 3);
  assert.equal(cost('openai', 'gpt-5.5'), 3);
  assert.equal(cost('gemini', 'gemini-3-pro'), 3);
  assert.equal(cost('anthropic', 'claude-opus-5-5'), 10);
  assert.equal(cost('openai', 'gpt-5.5-pro'), 10);
  assert.equal(cost('openai', 'o1'), 10);
  assert.equal(cost('openai', 'gpt-image-2', 'image'), 5);
});

test('keys worth more give more daily credits, re-valued every day', async () => {
  const add = async key => { const t = await register(); return [t, await (await call(t, 'POST', '/v1/keys', { key })).json()]; };
  const [erin, or] = await add('sk-or-v1-rich-000000000');
  assert.deepEqual(or, { provider: 'openrouter', models: 1, bonus: 300, value: '$300 balance' });
  const me = await (await call(erin, 'GET', '/v1/me')).json();
  assert.deepEqual([me.base, me.limit, me.keys[0].bonus], [9, 309, 300]);

  assert.deepEqual((await add('sk-rich-openai-0000000'))[1], { provider: 'openai', models: 2, bonus: 250, value: 'Tier 4' });
  assert.deepEqual((await add('sk-ant-rich-000000000'))[1], { provider: 'anthropic', models: 1, bonus: 200, value: 'Tier 3' });

  // Tomorrow the balance is lower and so is the bonus.
  orCredits = 120;
  sqlite.prepare("UPDATE keys SET valued_on = '2000-01-01'").run();
  assert.equal((await (await call(erin, 'GET', '/v1/me')).json()).limit, 9 + 100);
});

test('web search: Google through a pooled Gemini key for members, Wikipedia otherwise', async () => {
  const search = (t, body) => call(t, 'POST', '/v1/search', body).then(r => r.json());
  const guest = await register(); // no key: Wikipedia, and the keyword retry finds the article
  const wiki = await search(guest, { query: 'please draw me a tung tung tung sahur', image: true });
  assert.equal(wiki.engine, 'Wikipedia');
  assert.deepEqual(wiki.sources, [{ title: 'Tung Tung Tung Sahur', url: 'https://en.wikipedia.org/wiki/Tung_Tung_Tung_Sahur' }]);
  assert.match(wiki.text, /AI-generated character\): An Italian brainrot character/);
  assert.match(wiki.note, /Add an API key/); // the app tells guests why they only get Wikipedia
  // In the reader's language when that Wikipedia has it (filler words of their language dropped on the retry)...
  const fr = await search(guest, { query: "génère une image de tung tung tung sahur s'il te plaît", lang: 'fr-FR' });
  assert.deepEqual(fr.sources, [{ title: 'Tung Tung Tung Sahur', url: 'https://fr.wikipedia.org/wiki/Tung_Tung_Tung_Sahur' }]);
  assert.match(fr.text, /personnage\): Un personnage de brainrot italien/);
  // ...else English, even when that language has no Wikipedia at all.
  const es = await search(guest, { query: 'dibuja a tung tung tung sahur por favor', lang: 'xx' });
  assert.equal(es.sources[0].url, 'https://en.wikipedia.org/wiki/Tung_Tung_Tung_Sahur');
  assert.deepEqual((await search(guest, { query: 'zzz', lang: 'fr' })).sources, []);

  const gina = await register();
  assert.equal((await call(gina, 'POST', '/v1/keys', { key: 'AIza-gina-000000000000' })).status, 200);
  const g = await search(gina, { query: 'tung tung tung sahur', image: true });
  assert.equal(g.engine, 'Google');
  assert.equal(g.text, 'A wooden log character holding a bat.');
  assert.equal(seenKeys.at(-1), 'AIza-gina-000000000000'); // her own key, sent as x-goog-api-key
  assert.match(bodies.at(-1).contents[0].parts[0].text, /what .* look like.*in English/);
  assert.equal((await (await call(gina, 'GET', '/v1/me')).json()).used, 1);

  // Nothing found by any key that can search: Wikipedia instead, and the credit is refunded.
  const none = await search(gina, { query: 'nothing to find' });
  assert.deepEqual([none.engine, none.note], ['Wikipedia', 'The web search found nothing.']);
  assert.equal((await (await call(gina, 'GET', '/v1/me')).json()).used, 1);
  assert.equal((await call(gina, 'POST', '/v1/search', { query: ' ' })).status, 400);
  await search(gina, { query: 'quién ganó ayer' });
  assert.match(bodies.at(-1).contents[0].parts[0].text, /in the language of the message/);
});

test('web search through Claude and OpenAI keys, and the next key when one fails', async () => {
  const search = (t, body) => call(t, 'POST', '/v1/search', body).then(r => r.json());
  const member = async key => { const t = await register(); assert.equal((await call(t, 'POST', '/v1/keys', { key })).status, 200); return t; };

  const ann = await member('sk-ant-ann-0000000000');
  assert.deepEqual(await search(ann, { query: 'tung tung tung sahur' }),
    { engine: 'Web', text: 'A wooden log with a bat.', sources: [{ title: 'Fan wiki', url: 'https://fans.example/t' }] });
  assert.deepEqual([seenKeys.at(-1), bodies.at(-1).model, bodies.at(-1).tools], ['sk-ant-ann-0000000000', 'claude-test', [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }]]);

  const otto = await member('sk-otto-000000000000');
  assert.deepEqual(await search(otto, { query: 'latest news' }),
    { engine: 'Web', text: 'News from the web.', sources: [{ title: 'Example News', url: 'https://news.example/a' }] });
  assert.deepEqual([bodies.at(-1).model, bodies.at(-1).tools], ['gpt-test', [{ type: 'web_search' }]]);

  const dana = await member('sk-ant-down-000000000');
  const r = await search(dana, { query: 'tung tung tung sahur' });
  assert.notEqual(r.engine, 'Wikipedia'); // her key is down, another member's key searched
  assert.ok(seenKeys.includes('sk-ant-down-000000000'));
  assert.equal((await (await call(dana, 'GET', '/v1/me')).json()).used, 1);
});
