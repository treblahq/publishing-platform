import type { ArtifactReference, DeliveryReceipt, DeliveryState } from '@trebla/publishing';
import { validateDeliveryReceipt, validatePublicationEnvelope } from '@trebla/publishing';

import { MAX_ATTEMPTS, RETRY_MINUTES } from '../coordinator/d1-retry.js';
import type { DeliveryStateStore, DeliveryWork } from './consume.js';

interface Statement {
  bind(...values: unknown[]): Statement;
  first(): Promise<unknown>;
  all(): Promise<{ results?: unknown[] }>;
}

interface Database {
  prepare(sql: string): Statement;
  batch(statements: Statement[]): Promise<readonly { meta?: { changes?: number } }[]>;
}

interface DeliveryStore extends DeliveryStateStore {
  load(tenantId: string, deliveryId: string): Promise<DeliveryWork | null>;
}

export class StoredDeliveryIntegrityError extends Error {
  constructor() {
    super('Stored delivery integrity validation failed');
    this.name = 'StoredDeliveryIntegrityError';
  }
}

function validateStored<T>(validate: () => T): T {
  try { return validate(); } catch { throw new StoredDeliveryIntegrityError(); }
}

export function createD1DeliveryStore(
  database: Database,
  resolveConfig: (adapter: string, tenantId: string) => unknown,
  createId: () => string = () => crypto.randomUUID(),
): DeliveryStore {
  return {
    load: async (tenantId, deliveryId) => {
      const value = await database.prepare(`
        SELECT delivery.id, delivery.tenant_id, delivery.adapter, delivery.operation, delivery.state, delivery.lease_token,
               delivery.delivery_key, delivery.payload_json, publication.idempotency_key, publication.envelope_json,
               (SELECT json_group_array(json_object('provider', provider, 'remote_id', remote_id, 'receipt_json', receipt_json))
                FROM receipts WHERE tenant_id = delivery.tenant_id AND delivery_id = delivery.id) AS receipts_json
        FROM deliveries AS delivery
        JOIN publications AS publication ON publication.id = delivery.publication_id
        WHERE delivery.tenant_id = ? AND delivery.id = ? LIMIT 1
      `).bind(tenantId, deliveryId).first();
      const row = deliveryRow(value);
      if (row === undefined) return null;
      const { receipt, envelope, intent, payload } = validateStored(() => {
        if (!Number.isSafeInteger(row.lease_token) || row.lease_token < 0) throw new Error('Invalid stored lease token');
        const receipt = storedReceipt(record(value) ? value.receipts_json : undefined, row.adapter);
        const envelope = validatePublicationEnvelope(JSON.parse(row.envelope_json));
        const intent = envelope.deliveries.find((entry) => entry.id === row.delivery_key);
        if (row.tenant_id !== tenantId || envelope.identity.tenant !== tenantId || envelope.identity.idempotencyKey !== row.idempotency_key
          || intent?.adapter !== row.adapter || intent.operation !== row.operation
          || JSON.stringify(intent.payload) !== row.payload_json) throw new Error('Stored delivery does not match approved envelope');
        return { receipt, envelope, intent, payload: parsePayload(row.payload_json) };
      });
      const artifactPage = await database.prepare(`
        SELECT artifact.id, artifact.storage, artifact.sha256, artifact.byte_size,
               artifact.media_type, artifact.locator
        FROM artifacts AS artifact
        JOIN artifact_references AS reference ON reference.artifact_id = artifact.id
        WHERE reference.tenant_id = ? AND reference.delivery_id = ?
        ORDER BY artifact.id
      `).bind(tenantId, deliveryId).all();
      const artifactStorageIds = validateStored(() => {
        const storedArtifacts = (artifactPage.results ?? []).map(artifactRow);
        const storageIds: Record<string, string> = Object.create(null) as Record<string, string>;
        const usedStorageIds = new Set<string>();
        for (const artifact of envelope.artifacts) {
          const matches = storedArtifacts.filter((stored) => stored.storage === artifact.storage && stored.sha256 === artifact.sha256
            && stored.byteSize === artifact.byteSize && stored.mediaType === artifact.mediaType && stored.locator === artifact.locator);
          const matched = matches[0];
          if (matches.length !== 1 || matched === undefined || Object.hasOwn(storageIds, artifact.id) || usedStorageIds.has(matched.id)) {
            throw new Error('Stored artifacts do not match approved envelope');
          }
          storageIds[artifact.id] = matched.id;
          usedStorageIds.add(matched.id);
        }
        if (usedStorageIds.size !== storedArtifacts.length) throw new Error('Unexpected stored delivery artifact');
        return storageIds;
      });
      return {
        tenant: row.tenant_id,
        id: row.id,
        adapter: row.adapter,
        operation: row.operation,
        idempotencyKey: `${row.idempotency_key}:${row.delivery_key}`,
        config: resolveConfig(row.adapter, tenantId),
        payload,
        ...(intent.providerOptions === undefined ? {} : { providerOptions: intent.providerOptions }),
        artifacts: envelope.artifacts,
        artifactStorageIds,
        state: row.state as DeliveryState,
        leaseSnapshot: { state: row.state as DeliveryState, token: row.lease_token },
        ...(receipt === undefined ? {} : { receipt }),
      };
    },
    commit: async (tenantId, deliveryId, fencingToken, state, receipt, dueAt, safeArtifactIds = []) => {
      const statements = [stateStatement(database, tenantId, deliveryId, fencingToken, state, dueAt)];
      if (receipt !== undefined) {
        statements.push(receiptStatement(database, tenantId, deliveryId, fencingToken, receipt, createId()));
      }
      for (const artifactId of safeArtifactIds) {
        statements.push(safeArtifactStatement(database, tenantId, deliveryId, fencingToken, artifactId));
      }
      const [stateResult] = await database.batch(statements);
      if (stateResult?.meta?.changes !== 1) throw new Error('Cannot commit delivery with stale fencing token');
    },
  };
}

function storedReceipt(value: unknown, adapter: string): DeliveryReceipt | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error('Invalid stored receipts');
  const rows: unknown = JSON.parse(value);
  if (!Array.isArray(rows) || rows.length > 1) throw new Error('Conflicting stored receipts');
  if (rows.length === 0) return undefined;
  const row: unknown = rows[0];
  if (!record(row) || typeof row.receipt_json !== 'string') throw new Error('Invalid stored receipt');
  const receipt = validateDeliveryReceipt(JSON.parse(row.receipt_json));
  if (receipt.provider !== adapter || receipt.provider !== row.provider || receipt.remoteId !== row.remote_id) {
    throw new Error('Stored receipt does not match delivery provider');
  }
  return receipt;
}

function safeArtifactStatement(database: Database, tenant: string, delivery: string, token: number, artifact: string) {
  return database.prepare(`UPDATE artifact_references SET safe_to_delete = 1,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE tenant_id = ? AND delivery_id = ? AND artifact_id = ?
      AND EXISTS (SELECT 1 FROM deliveries WHERE tenant_id = ? AND id = ? AND lease_token = ?)`)
    .bind(tenant, delivery, artifact, tenant, delivery, token);
}

function stateStatement(database: Database, tenant: string, id: string, token: number, state: DeliveryState, dueAt?: string) {
  if (state === 'retry_wait') {
    // Keep attempt history and the lease check in the same atomic update.
    return database.prepare(`WITH retry AS (
        SELECT COALESCE(MAX(attempt_number), 0) AS n FROM attempts WHERE tenant_id = ? AND delivery_id = ?
      )
      UPDATE deliveries SET (state, due_at) = (
        SELECT CASE WHEN n >= ? THEN 'needs_attention' ELSE 'retry_wait' END,
          CASE WHEN n < ? THEN MAX(COALESCE(?, ''), strftime('%Y-%m-%dT%H:%M:%fZ','now',
            CASE n WHEN 3 THEN ? WHEN 2 THEN ? ELSE ? END)) ELSE NULL END FROM retry
      ), lease_expires_at = NULL, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE tenant_id = ? AND id = ? AND lease_token = ?`)
      .bind(tenant, id, MAX_ATTEMPTS, MAX_ATTEMPTS, dueAt ?? null,
        ...RETRY_MINUTES.map(minutes => `+${String(minutes)} minutes`).reverse(), tenant, id, token);
  }
  return database.prepare(`UPDATE deliveries SET state = ?, lease_expires_at = NULL, due_at = NULL,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE tenant_id = ? AND id = ? AND lease_token = ?`).bind(state, tenant, id, token);
}

function receiptStatement(
  database: Database,
  tenant: string,
  delivery: string,
  token: number,
  receipt: DeliveryReceipt,
  id: string,
) {
  return database.prepare(`INSERT INTO receipts
    (id, tenant_id, delivery_id, provider, remote_id, receipt_json)
    SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM deliveries WHERE tenant_id = ? AND id = ? AND lease_token = ?
    )
    ON CONFLICT(delivery_id, provider, remote_id) DO UPDATE SET
      receipt_json = json_set(excluded.receipt_json, '$.acceptedAt', json_extract(receipts.receipt_json, '$.acceptedAt'))
    WHERE receipts.tenant_id = excluded.tenant_id
      AND EXISTS (SELECT 1 FROM deliveries WHERE tenant_id = ? AND id = ? AND lease_token = ?)`)
    .bind(id, tenant, delivery, receipt.provider, receipt.remoteId, JSON.stringify(receipt), tenant, delivery, token,
      tenant, delivery, token);
}

function deliveryRow(value: unknown) {
  if (!record(value)) return undefined;
  for (const key of ['id', 'tenant_id', 'adapter', 'operation', 'state', 'delivery_key', 'idempotency_key', 'payload_json', 'envelope_json']) {
    if (typeof value[key] !== 'string') return undefined;
  }
  return value as unknown as Record<'id' | 'tenant_id' | 'adapter' | 'operation' | 'state' | 'delivery_key' | 'idempotency_key' | 'payload_json' | 'envelope_json', string> & { lease_token: number };
}

function artifactRow(value: unknown): ArtifactReference {
  if (!record(value)) throw new Error('Invalid delivery artifact row');
  return {
    id: String(value.id), storage: String(value.storage) as ArtifactReference['storage'],
    sha256: String(value.sha256), byteSize: Number(value.byte_size),
    mediaType: String(value.media_type), locator: String(value.locator),
  };
}

function parsePayload(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  if (!record(parsed)) throw new Error('Invalid delivery payload');
  return parsed;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
