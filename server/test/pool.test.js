import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PoolCore } from '../src/pool.js';

// Same shape as the Durable Object adapter in src/worker.js.
const sqlite = new DatabaseSync(':memory:');
const core = new PoolCore({ all: (q, ...p) => sqlite.prepare(q).all(...p), run: (q, ...p) => { sqlite.prepare(q).run(...p); } }, { DAILY_LIMIT: '3' });

// ---- fake upstream providers ------------------------------------------------------------------
const badKeys = new Set();
const seenKeys = [];
const sse = lines => new Response(lines.join(''), { headers: { 'content-type': 'text/event-stream' } });
globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  const h = new Headers(init.headers || (input instanceof Request ? input.headers : {}));
  const key = h.get('x-api-key') || (h.get('authorization') || '').replace('Bearer ', '');
  seenKeys.push(key);
  if (badKeys.has(key)) return Response.json({ error: { message: 'invalid key' } }, { status: 401 });
  if (url === 'https://generativelanguage.googleapis.com/v1beta/openai/models') return Response.json({ data: [{ id: 'models/gemini-test' }] });
  if (url === 'https://api.mistral.ai/v1/models') return Response.json({ detail: 'Invalid API Key' }, { status: 401 });
  if (url === 'https://api.openai.com/v1/models') return Response.json({ data: [{ id: 'gpt-test' }, { id: 'text-embedding-3' }, { id: 'gpt-image-1' }] });
  if (url === 'https://api.openai.com/v1/chat/completions') {
    return sse(['data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n', 'data: [DONE]\n\n']);
  }
  if (url.startsWith('https://api.anthropic.com/v1/models')) {
    return Response.json({ data: [{ type: 'model', id: 'claude-test', display_name: 'Claude Test', created_at: '2026-01-01T00:00:00Z', max_tokens: 1000 }], has_more: false, first_id: 'claude-test', last_id: 'claude-test' });
  }
  if (url.startsWith('https://api.anthropic.com/v1/messages')) {
    const body = JSON.parse(init.body);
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
  assert.deepEqual(await (await call(alice, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).json(), { provider: 'openai', models: 2 });
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).status, 409);

  // Bob pools an Anthropic key and can now use Alice's OpenAI model, and vice versa.
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-ant-bob-000000000' })).status, 200);
  const ids = (await (await call(bob, 'GET', '/v1/models')).json()).models.map(m => m.id);
  assert.deepEqual(ids.sort(), ['anthropic:claude-test', 'openai:gpt-image-1', 'openai:gpt-test']);
  assert.deepEqual((await (await call(bob, 'GET', '/v1/me')).json()).pool, { members: 2, keys: 2 });

  const r1 = await chat(bob, 'openai:gpt-test'); // the provider's stream is passed through untouched
  assert.match(r1.raw, /"content":"Hel".*"content":"lo".*\[DONE\]/s);
  assert.equal(seenKeys.at(-1), 'sk-alice-0000000000');

  const r2 = await chat(alice, 'anthropic:claude-test');
  assert.match(r2.raw, /text_delta.*Bonjour/);
  assert.equal(seenKeys.at(-1), 'sk-ant-bob-000000000');

  // Bob uses up his 3 requests: his key leaves the pool and he is locked out of everything.
  await chat(bob, 'openai:gpt-test');
  await chat(bob, 'openai:gpt-test');
  const me = await (await call(bob, 'GET', '/v1/me')).json();
  assert.equal(me.used, 3);
  assert.equal(me.eligible, false);
  assert.equal(me.keys[0].status, 'paused');
  assert.equal((await chat(bob, 'anthropic:claude-test')).status, 403);
  assert.equal((await chat(alice, 'anthropic:claude-test')).status, 404); // Bob's key is out of the pool
  assert.equal((await (await call(alice, 'GET', '/v1/me')).json()).used, 1); // the failed request was refunded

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
  assert.deepEqual(await (await call(dave, 'POST', '/v1/keys', { key: 'AQ.gemini-key-000000' })).json(), { provider: 'gemini', models: 1 });
  assert.equal((await (await call(dave, 'POST', '/v1/keys', { key: 'unknownformat000000' })).json()).error, 'Mistral rejected this key (401: Invalid API Key).');

  // Keys are encrypted at rest.
  const stored = sqlite.prepare('SELECT enc FROM keys').all().map(r => r.enc).join();
  assert.ok(!stored.includes('sk-carol'));
});
