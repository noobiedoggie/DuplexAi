import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A fake pool server: answers chats with a tool call first, then with text that quotes the tool result.
const poolBodies = [];
const pool = http.createServer((req, res) => {
  let s = '';
  req.on('data', c => { s += c; });
  req.on('end', () => {
    if (req.url !== '/v1/chat') { res.writeHead(404); return res.end('{}'); }
    const body = JSON.parse(s);
    poolBodies.push(body);
    const result = body.messages.findLast(m => m.role === 'tool')?.content;
    const sse = o => `data: ${JSON.stringify(o)}\n\n`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (body.model.startsWith('anthropic:')) {
      if (!result) {
        res.write(sse({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'fake_3d__add_object' } }));
        res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"name":' } }));
        res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"Sphere"}' } }));
      } else res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Done: ${result}` } }));
    } else if (!result) {
      res.write(sse({ choices: [{ delta: { content: 'Let me look. ' } }] }));
      res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'fake_3d__get_scene_info', arguments: '' } }] } }] }));
      res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] }));
    } else res.write(sse({ choices: [{ delta: { content: `The scene has: ${result}` } }] }));
    res.end('data: [DONE]\n\n');
  });
}).listen(0);
await new Promise(r => pool.once('listening', r));

process.env.WAVEFLOW_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'waveflow-pc-'));
process.env.WAVEFLOW_POOL = `http://127.0.0.1:${pool.address().port}`;
process.env.WAVEFLOW_PORT = '48481';
process.env.WAVEFLOW_NO_WINDOW = '1';
const { start, toGbnf } = await import('../server.mjs');
const server = start();
await new Promise(r => server.once('listening', r));
after(() => { server.close(); pool.close(); server.closeAllConnections(); pool.closeAllConnections(); });

const BASE = 'http://127.0.0.1:48481';
const post = (p, body, headers = { 'X-WaveFlow': '1' }) => fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function chat(payload) {
  const lines = (await (await post('/pc/call', { method: 'chat', payload })).text()).trim().split('\n').map(l => JSON.parse(l));
  return { text: lines.filter(l => l[0] === 'token').map(l => l[1]).join(''), tools: lines.filter(l => l[0] === 'tool').map(l => l[1]), last: lines.at(-1) };
}

test('schemas from MCP servers become llama.cpp grammar schemas', () => {
  const s = toGbnf({
    type: 'object', $defs: { Vec: { type: 'array', items: { type: 'number' } } },
    properties: { name: { type: 'string', title: 'Name', default: 'x' }, size: { anyOf: [{ type: 'number' }, { type: 'null' }] }, pos: { $ref: '#/$defs/Vec' }, mode: { type: ['string', 'null'], enum: ['a', 'b'] } },
    required: ['name', 'missing'], additionalProperties: false,
  });
  assert.deepEqual(s, {
    type: 'object', required: ['name'], properties: {
      name: { type: 'string' }, size: { oneOf: [{ type: 'number' }, { type: 'null' }] }, pos: { type: 'array', items: { type: 'number' } }, mode: { enum: ['a', 'b'] },
    },
  });
  assert.deepEqual(toGbnf({ type: 'object' }), { type: 'object', additionalProperties: true });
});

test('only this PC\'s own window may call the server', async () => {
  assert.equal((await post('/pc/mcp', { action: 'retry' }, {})).status, 403); // no X-WaveFlow header
  assert.equal((await post('/pc/mcp', { action: 'retry' }, { 'X-WaveFlow': '1', Origin: 'https://evil.example' })).status, 403);
  const rebound = await new Promise(r => http.get({ port: 48481, path: '/', headers: { Host: 'evil.example:48481' } }, r)); // DNS rebinding
  assert.equal(rebound.statusCode, 403);
  rebound.resume();
  const html = await (await fetch(BASE + '/')).text();
  assert.match(html, /<script src="pc.js"><\/script>\s*<script src="app.js">/);
  assert.match(await (await fetch(BASE + '/pc.js')).text(), /window\.WaveFlowPC = \{"catalog":\[/);
  assert.equal((await fetch(BASE + '/../server.mjs')).status, 404);
});

test('MCP tools: API models call them through the pool (OpenAI and Anthropic streams)', async () => {
  let st = await (await post('/pc/mcp', { action: 'add', name: 'Fake 3D', command: `"${process.execPath}" ${path.join(import.meta.dirname, 'fake-mcp.mjs')}` })).json();
  const id = st.mcp[0].id;
  assert.equal(st.mcp[0].status, 'connecting');
  for (let i = 0; i < 100 && st.mcp[0].status === 'connecting'; i++) {
    await new Promise(r => setTimeout(r, 100));
    st = await (await post('/pc/mcp', { action: 'none' })).json();
  }
  assert.equal(st.mcp[0].status, 'connected', st.mcp[0].error);
  assert.equal(st.mcp[0].tools, 2);

  const messages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'What is in my scene?' }];
  const a = await chat({ api: 'openai:gpt-test', poolToken: 't', messages });
  assert.equal(a.text, 'Let me look. \n\nThe scene has: Objects: Cube');
  assert.deepEqual(a.tools.map(t => [t.server, t.name, t.state]), [['Fake 3D', 'get_scene_info', 'running'], ['Fake 3D', 'get_scene_info', 'done']]);
  assert.deepEqual(a.last, ['done', {}]);
  const second = poolBodies.at(-1);
  assert.equal(second.tools.length, 2);
  assert.deepEqual(second.messages.slice(2), [
    { role: 'assistant', content: 'Let me look. ', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'fake_3d__get_scene_info', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'Objects: Cube' },
  ]);

  const b = await chat({ api: 'anthropic:claude-test', poolToken: 't', messages });
  assert.equal(b.text, '\n\nDone: Added Sphere');
  assert.equal((await chat({ api: 'openai:gpt-test', poolToken: 't', messages })).text, 'Let me look. \n\nThe scene has: Objects: Cube, Sphere');

  st = await (await post('/pc/mcp', { action: 'remove', id })).json();
  assert.equal(st.mcp.length, 0);
});

test('local chat refuses a model that is not downloaded', async () => {
  const r = await chat({ file: 'nope.gguf', messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(r.last, ['error', 'That model is not downloaded on this PC.']);
});
