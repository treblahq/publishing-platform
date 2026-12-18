import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createD1DeliveryStore } from '../delivery/d1-delivery-store.js';
import { enqueueDueRetries } from './d1-retry.js';

function fixture(attempt: number) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync('apps/worker/migrations/0001_core.sql', 'utf8'));
  db.exec(`
    INSERT INTO tenants (id,name,enabled) VALUES ('openings','Openings',1);
    INSERT INTO producer_clients (id,tenant_id,name,enabled,secret_hash) VALUES ('client','openings','publisher',1,'hash');
    INSERT INTO publications (id,tenant_id,producer_client_id,source_type,source_id,revision,idempotency_key,envelope_json,state)
      VALUES ('pub','openings','client','job','job','1','key','{}','accepted');
    INSERT INTO deliveries (id,tenant_id,publication_id,delivery_key,adapter,operation,required,payload_json,state,lease_token)
      VALUES ('job','openings','pub','web','web.r2','publish',1,'{}','delivering',9);
  `);
  db.prepare(`INSERT INTO attempts (id,tenant_id,delivery_id,fencing_token,attempt_number,started_at)
    VALUES ('try','openings','job',9,?,datetime('now'))`).run(attempt);
  const database = {
    prepare(sql: string) {
      const query = db.prepare(sql);
      let args: SQLInputValue[] = [];
      return {
        bind(...values: unknown[]) { args = values as SQLInputValue[]; return this; },
        first: () => Promise.resolve(query.get(...args)),
        all: () => Promise.resolve({ results: query.all(...args) }),
        run: () => ({ meta: { changes: Number(query.run(...args).changes) } }),
      };
    },
    batch: (statements: unknown[]) => Promise.resolve(statements.map(s => (s as {run(): {meta: {changes: number}}}).run())),
  };
  return { db, database, store: createD1DeliveryStore(database, () => ({})) };
}

describe('automatic delivery retries', () => {
  it.each([[1, 5], [2, 15], [3, 60]] as const)('backs off after attempt %i for %i minutes', async (attempt, minutes) => {
    const { db, store, database } = fixture(attempt);
    await store.commit('openings', 'job', 9, 'retry_wait');
    const now = Date.now();
    const row = db.prepare('SELECT state,due_at FROM deliveries').get();
    expect(row?.state).toBe('retry_wait');
    expect(Math.abs(Date.parse(String(row?.due_at)) - now - minutes * 60000)).toBeLessThan(2000);
    expect(await enqueueDueRetries(database, 25, () => new Date(now + 60000))).toBe(0);
    expect(await enqueueDueRetries(database, 25, () => new Date(now + minutes * 60000 + 5000))).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n).toBe(1);
    db.close();
  });

  it.each([4, 162])('requires manual review after %i failed attempts', async attempt => {
    const { db, store } = fixture(attempt);
    await store.commit('openings', 'job', 9, 'retry_wait');
    expect(db.prepare('SELECT state,due_at FROM deliveries').get()).toMatchObject({state: 'needs_attention', due_at: null});
    db.close();
  });

  it('does not shorten a longer Retry-After', async () => {
    const { db, store } = fixture(1);
    await store.commit('openings', 'job', 9, 'retry_wait', undefined, '2099-01-02T03:04:05.000Z');
    expect(db.prepare('SELECT due_at FROM deliveries').get()?.due_at).toBe('2099-01-02T03:04:05.000Z');
    db.close();
  });

  it('quarantines legacy exhausted work without dispatching another message', async () => {
    const { db, database } = fixture(42);
    db.exec("UPDATE deliveries SET state='retry_wait', due_at='2026-01-01 01:00:00'");
    expect(await enqueueDueRetries(database, 25, () => new Date('2026-01-01T00:59:00Z'))).toBe(0);
    expect(await enqueueDueRetries(database, 25, () => new Date('2026-01-01T01:00:00Z'))).toBe(0);
    expect(db.prepare('SELECT state FROM deliveries').get()?.state).toBe('needs_attention');
    expect(db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n).toBe(0);
    db.close();
  });
});
