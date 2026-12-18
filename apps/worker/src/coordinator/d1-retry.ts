interface Statement {
  bind(...values: unknown[]): Statement;
  all(): Promise<{ results?: unknown[] }>;
}
interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<readonly { meta?: { changes?: number } }[]>;
}

export const RETRY_MINUTES = [5, 15, 60] as const;
export const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;

export async function enqueueDueRetries(
  database: Database,
  limit: number,
  now: () => Date = () => new Date(),
): Promise<number> {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 100) throw new Error('Retry limit must be between 1 and 100');
  // Older rows use SQLite's space separator. Comparing it directly to ISO "T"
  // makes every retry due immediately for the rest of that UTC day.
  const page = await database.prepare(`SELECT id, tenant_id, lease_token,
      COALESCE((SELECT MAX(attempt_number) FROM attempts WHERE delivery_id = deliveries.id), 0) AS attempts
    FROM deliveries WHERE state = 'retry_wait' AND strftime('%Y-%m-%dT%H:%M:%fZ', due_at) <= ?
    ORDER BY due_at, id LIMIT ?`).bind(now().toISOString(), limit).all();
  let queued = 0;
  for (const value of page.results ?? []) {
    const row = retryRow(value);
    const exhausted = row.attempts >= MAX_ATTEMPTS;
    const statements = [];
    // Gate the outbox write inside the same transaction as the transition.
    // A second scheduler holding an old snapshot cannot reopen a sent row.
    if (!exhausted) {
      statements.push(database.prepare(`INSERT INTO outbox (id, tenant_id, delivery_id, event_type, payload_json, due_at)
        SELECT ?, tenant_id, id, 'delivery.retry', ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        FROM deliveries WHERE tenant_id = ? AND id = ? AND state = 'retry_wait' AND lease_token = ?
        ON CONFLICT(id) DO UPDATE SET dispatched_at = NULL, due_at = excluded.due_at, attempts = 0`)
        .bind(`retry:${row.tenantId}:${row.id}`, JSON.stringify({ deliveryId: row.id }), row.tenantId, row.id, row.token));
    }
    statements.push(database.prepare(`UPDATE deliveries SET state = ?, due_at = NULL,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE tenant_id = ? AND id = ? AND state = 'retry_wait' AND lease_token = ?`)
      .bind(exhausted ? 'needs_attention' : 'ready', row.tenantId, row.id, row.token));
    const results = await database.batch(statements);
    if (!exhausted && results[0]?.meta?.changes === 1) queued++;
  }
  return queued;
}

function retryRow(value: unknown) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid retry row');
  const row = value as Record<string, unknown>;
  if (typeof row.id !== 'string' || typeof row.tenant_id !== 'string'
    || typeof row.attempts !== 'number' || !Number.isSafeInteger(row.attempts) || row.attempts < 0
    || typeof row.lease_token !== 'number' || !Number.isSafeInteger(row.lease_token)) throw new Error('Invalid retry row');
  return { id: row.id, tenantId: row.tenant_id, attempts: row.attempts, token: row.lease_token };
}
