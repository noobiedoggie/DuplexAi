import { DurableObject } from 'cloudflare:workers';
import { PoolCore } from './pool.js';

// One Durable Object holds the whole pool (SQLite) and the WebSockets of linked PCs.
export class Pool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.core = new PoolCore(
      { all: (q, ...p) => sql.exec(q, ...p).toArray(), run: (q, ...p) => { sql.exec(q, ...p); } },
      env,
      pcId => ctx.getWebSockets(pcId)[0] || null,
    );
    // PCs ping every 30 s; answering here keeps the socket alive without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== '/v1/pc/link') return this.core.handle(request);
    // A PC opens its link with the subprotocols ["waveflow", <secret>], which keeps the secret out of URLs and logs.
    const [, secret] = (request.headers.get('Sec-WebSocket-Protocol') || '').split(',').map(s => s.trim());
    const pc = request.headers.get('Upgrade') === 'websocket' && await this.core.pcBySecret(secret);
    if (!pc) return new Response('Unknown PC', { status: 401 });
    for (const old of this.ctx.getWebSockets(pc.id)) old.close(4000, 'Replaced by a new connection');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [pc.id]);
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': 'waveflow' } });
  }

  webSocketMessage(ws, message) { this.core.pcMessage(message); }
  webSocketClose(ws) { this.core.pcGone(ws); }
  webSocketError(ws) { this.core.pcGone(ws); }
}

export default { fetch(request, env) { return env.POOL.get(env.POOL.idFromName('pool')).fetch(request); } };
