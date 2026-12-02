import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'duplex-pool-'));
process.env.DAILY_LIMIT = '3';
const { createServer } = await import('./server.js');

// ---- fake upstream providers ------------------------------------------------------------------
const realFetch = globalThis.fetch;
const badKeys = new Set();
const sse = events => new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const anthropicSse = events => new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const seenKeys = [];

globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
  const h = new Headers(init.headers || (input instanceof Request ? input.headers : {}));
  const key = h.get('x-api-key') || (h.get('authorization') || '').replace('Bearer ', '');
  seenKeys.push(key);
  if (badKeys.has(key)) return Response.json({ error: { message: 'invalid key' } }, { status: 401 });

  if (url === 'https://api.openai.com/v1/models') {
    return Response.json({ data: [{ id: 'gpt-test' }, { id: 'text-embedding-3' }, { id: 'gpt-image-1' }] });
  }
  if (url === 'https://api.openai.com/v1/chat/completions') {
    return sse([{ choices: [{ delta: { content: 'Hel' } }] }, { choices: [{ delta: { content: 'lo' } }] }]);
  }
  if (url.startsWith('https://api.anthropic.com/v1/models')) {
    return Response.json({ data: [{ type: 'model', id: 'claude-test', display_name: 'Claude Test', created_at: '2026-01-01T00:00:00Z', max_tokens: 1000 }], has_more: false, first_id: 'claude-test', last_id: 'claude-test' });
  }
  if (url.startsWith('https://api.anthropic.com/v1/messages')) {
    const body = JSON.parse(init.body);
    assert.equal(body.max_tokens, 1000);
    assert.equal(body.system, 'Be nice');
    const msg = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-test', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } };
    return anthropicSse([
      { type: 'message_start', message: msg },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Bonjour' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]);
  }
  return new Response('not mocked: ' + url, { status: 500 });
};

// ---- helpers ----------------------------------------------------------------------------------
let server, base;
before(async () => {
  server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const call = (token, method, p, body) => fetch(base + p, {
  method,
  headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
  body: body && JSON.stringify(body),
});
const register = async () => (await (await call(null, 'POST', '/v1/register')).json()).token;
async function chat(token, model) {
  const res = await call(token, 'POST', '/v1/chat', { model, messages: [{ role: 'system', content: 'Be nice' }, { role: 'user', content: 'hi' }] });
  if (res.status !== 200) return { status: res.status, error: (await res.json()).error };
  const events = (await res.text()).split('\n\n').filter(Boolean).map(l => JSON.parse(l.slice(6)));
  return { status: 200, text: events.map(e => e.t || '').join(''), last: events.at(-1) };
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
  const added = await (await call(alice, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).json();
  assert.deepEqual(added, { provider: 'openai', models: 2 });
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-alice-0000000000' })).status, 409);

  // Bob pools an Anthropic key and can now use Alice's OpenAI model, and vice versa.
  assert.equal((await call(bob, 'POST', '/v1/keys', { key: 'sk-ant-bob-000000000' })).status, 200);
  const ids = (await (await call(bob, 'GET', '/v1/models')).json()).models.map(m => m.id);
  assert.deepEqual(ids.sort(), ['anthropic:claude-test', 'openai:gpt-image-1', 'openai:gpt-test']);

  const r1 = await chat(bob, 'openai:gpt-test');
  assert.equal(r1.text, 'Hello');
  assert.equal(seenKeys.at(-1), 'sk-alice-0000000000');
  assert.deepEqual(r1.last, { done: true, used: 1 });

  const r2 = await chat(alice, 'anthropic:claude-test');
  assert.equal(r2.text, 'Bonjour');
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
  const aliceModels = (await (await call(alice, 'GET', '/v1/models')).json()).models.map(m => m.id);
  assert.ok(!aliceModels.includes('anthropic:claude-test'));

  // Carol adds a second OpenAI key. Alice's key gets revoked upstream: her request (own key first)
  // retires it and falls over to Carol's, and from then on she is out of the pool.
  assert.equal((await call(carol, 'POST', '/v1/keys', { key: 'sk-carol-000000000' })).status, 200);
  badKeys.add('sk-alice-0000000000');
  const r3 = await chat(alice, 'openai:gpt-test');
  assert.equal(r3.text, 'Hello');
  assert.equal(seenKeys.at(-1), 'sk-carol-000000000');
  const aliceMe = await (await call(alice, 'GET', '/v1/me')).json();
  assert.equal(aliceMe.keys[0].status, 'invalid');
  assert.equal(aliceMe.eligible, false);
  assert.equal((await chat(alice, 'openai:gpt-test')).status, 403);

  // Rejected keys are never stored.
  badKeys.add('sk-bad-00000000000');
  assert.equal((await call(carol, 'POST', '/v1/keys', { key: 'sk-bad-00000000000', provider: 'openai' })).status, 400);
  assert.equal((await (await call(carol, 'GET', '/v1/me')).json()).keys.length, 1);
});
