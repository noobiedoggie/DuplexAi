// Cloudflare entry: every request goes to one Durable Object, whose built-in SQLite holds the pool.
// A single instance keeps the daily limits exact (its requests never race on the same rows).
import { DurableObject } from 'cloudflare:workers';
import { PoolCore } from './pool.js';

export class Pool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    this.core = new PoolCore({ all: (q, ...p) => sql.exec(q, ...p).toArray(), run: (q, ...p) => { sql.exec(q, ...p); } }, env);
  }

  fetch(request) {
    return this.core.handle(request);
  }
}

export default {
  fetch(request, env) {
    return env.POOL.get(env.POOL.idFromName('pool')).fetch(request);
  },
};
