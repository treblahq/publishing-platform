import type { DeliveryAdapter } from '@trebla/publishing-adapter-kit';
import { DeliveryError, validateWebEntityRevision, type WebEntityRevision } from '@trebla/publishing';

import { stageAndActivateEntity, type EntityStores } from './activate.js';

export interface R2WebConfig {
  publicBaseUrl: string;
  canonicalBaseUrl: string;
}

export interface R2WebPayload extends Record<string, unknown> {
  type: 'web.page';
  entity: WebEntityRevision;
}

interface Dependencies {
  stores: EntityStores | ((tenant: string) => EntityStores);
  request(url: string, init: RequestInit): Promise<Response>;
  now?: () => Date;
}

export function createR2WebAdapter(
  dependencies: Dependencies,
): DeliveryAdapter<R2WebConfig, R2WebPayload> {
  const now = dependencies.now ?? (() => new Date());
  return {
    manifest: {
      contractVersion: 1,
      name: 'web.r2',
      channels: ['web.page'],
      operations: ['publish'],
      capabilities: { providerIdempotency: true, reconciliation: true, asynchronousIngestion: false },
    },
    validate: ({ tenant, config, payload }) => Promise.resolve(validate(tenant, config, payload)),
    deliver: async ({ tenant, config, payload }) => {
      const validation = validate(tenant, config, payload);
      if (!validation.valid) throw new DeliveryError({
        code: 'R2_INVALID_ENTITY', category: 'terminal', message: validation.issues.join('; '),
      });
      const stores = resolveStores(dependencies, tenant);
      const url = new URL(payload.entity.canonicalPath, config.publicBaseUrl).toString();
      // Openings serves jobs from an independent public index. Check it before
      // activating a revision so a stale retry cannot replace a newer listing.
      const indexed = isIndexedListing(config, payload.entity);
      if (indexed && !await verifyPublicRoute(dependencies, url, config, payload.entity)) {
        throw new DeliveryError({
          code: 'R2_PUBLIC_ROUTE_NOT_READY', category: 'retryable',
          message: 'Public job data is not ready for this revision',
        });
      }
      const active = await stageAndActivateEntity(payload.entity, stores);
      for (let probe = indexed ? 1 : 0; probe < 2; probe += 1) {
        if (!await verifyPublicRoute(dependencies, url, config, payload.entity)) {
          throw new DeliveryError({
            code: 'R2_PUBLIC_ROUTE_NOT_READY',
            category: 'retryable',
            message: 'Activated R2 entity is not verified on its public route',
          });
        }
      }
      return receipt(tenant, active.kind, active.id, active.revision, url, now());
    },
    reconcile: async ({ tenant, config, payload }) => {
      let entity: WebEntityRevision;
      try { entity = validateWebEntityRevision(payload.entity); } catch { return { status: 'absent' }; }
      const active = await resolveStores(dependencies, tenant).manifests.find(entity.kind, entity.id);
      if (!active || active.revision !== entity.revision || active.contentSha256 !== entity.contentSha256) {
        return { status: 'absent' };
      }
      const url = new URL(entity.canonicalPath, config.publicBaseUrl).toString();
      if (!await verifyPublicRoute(dependencies, url, config, entity)) return { status: 'unknown' };
      return { status: 'found', receipt: receipt(tenant, active.kind, active.id, active.revision, url, now()) };
    },
  };
}

function resolveStores(dependencies: Dependencies, tenant: string): EntityStores {
  return typeof dependencies.stores === 'function' ? dependencies.stores(tenant) : dependencies.stores;
}

function validate(tenant: string, config: R2WebConfig, payload: Record<string, unknown>) {
  const issues: string[] = [];
  for (const [label, value] of [['public', config.publicBaseUrl], ['canonical', config.canonicalBaseUrl]] as const) {
    try { if (new URL(value).protocol !== 'https:') issues.push(`${label} base URL must use HTTPS`); }
    catch { issues.push(`${label} base URL is invalid`); }
  }
  if (payload.type !== 'web.page' || typeof payload.entity !== 'object' || payload.entity === null) {
    issues.push('R2 web entity is required');
  } else {
    try {
      if (validateWebEntityRevision(payload.entity).tenant !== tenant) {
        issues.push('R2 web entity tenant does not match delivery tenant');
      }
    } catch { issues.push('R2 web entity is invalid'); }
  }
  return issues.length === 0 ? { valid: true as const } : { valid: false as const, issues };
}

async function verifyPublicRoute(
  dependencies: Dependencies,
  url: string,
  config: R2WebConfig,
  entity: WebEntityRevision,
): Promise<boolean> {
  const indexed = isIndexedListing(config, entity);
  try {
    const response = await dependencies.request(url, {
      method: 'GET', redirect: indexed ? 'manual' : 'follow', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return false;
    const canonical = new URL(entity.canonicalPath, config.canonicalBaseUrl).toString();
    const html = await response.text();
    if (!indexed) return html.includes(escapeHtml(entity.title)) && html.includes(escapeHtml(canonical));
    if (response.status !== 200 || !response.headers.get('content-type')?.includes('text/html')
      || !html.includes(`<link rel="canonical" href="${canonical}/">`)) return false;
    return await matchesPublicJob(dependencies, entity);
  } catch { return false; }
}

function isIndexedListing(config: R2WebConfig, entity: WebEntityRevision): boolean {
  return entity.tenant === 'openings' && entity.kind === 'job'
    && config.canonicalBaseUrl === 'https://openings.dev'
    && config.publicBaseUrl === 'https://openings-dev-web-dfy.pages.dev'
    && /^gh_[a-f0-9]{24}$/u.test(entity.id) && entity.canonicalPath === '/jobs/' + entity.id;
}

async function matchesPublicJob(dependencies: Dependencies, entity: WebEntityRevision): Promise<boolean> {
  const root = 'https://raw.githubusercontent.com/openings-dev/data-pipeline/main/snapshots/opportunities/api/jobs/';
  const response = await dependencies.request(root + entity.id.slice(3, 5) + '.json', {
    method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8000),
  });
  if (response.status !== 200) return false;
  const bucket = await response.json() as { items?: Record<string, Record<string, unknown>> } | null;
  const job = bucket?.items?.[entity.id];
  if (!job || job.id !== entity.id || job.title !== entity.title || job.factualVersion !== 1
    || job.issueState !== 'open' || job.publicationHold || entity.status !== 'active') return false;
  // Match the producer's revision contract. Only freshness changes between
  // snapshots without a new publication.
  const bytes = new TextEncoder().encode(JSON.stringify({ ...job, freshness: undefined }));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const revision = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  return entity.revision === revision && entity.contentSha256 === revision;
}

function receipt(tenant: string, kind: string, id: string, revision: string, url: string, at: Date) {
  return {
    provider: 'web.r2', remoteId: `${tenant}:${kind}:${id}:${revision}`,
    remoteUrl: url, acceptedAt: at.toISOString(),
  };
}

function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export { stageAndActivateEntity } from './activate.js';
export type {
  ActiveManifest, ActiveManifestStore, EntityObjectStore, EntityStores,
} from './activate.js';
