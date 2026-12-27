import axios from 'axios';
import {
  airlockPolicyErrors,
  defaultReadonlyCacheDir,
  normalizeAirlockPolicy,
  readReadonlySyncCache,
  writeReadonlySyncCache,
  type ReadonlySyncSnapshot,
} from '@agenfk/core';

export const DEFAULT_SERVICE_TOKEN_ENV = 'AGENFK_HUB_SERVICE_TOKEN';
export const DEFAULT_HUB_URL_ENV = 'AGENFK_HUB_URL';

export interface ReadonlyHubSyncOptions {
  hubUrl?: string;
  tokenEnv?: string;
  cacheDir?: string;
  repo?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Injected HTTP GET for tests; defaults to axios.get. */
  httpGet?: (
    url: string,
    config: { headers: Record<string, string>; timeout: number; validateStatus: (s: number) => boolean },
  ) => Promise<{ status: number; headers: Record<string, any>; data: any }>;
}

export interface ReadonlyHubSyncResult {
  status: 'synced' | 'not-modified';
  hubUrl: string;
  orgId: string;
  revision: number;
  iocRevision: number;
  etag: string | null;
  syncedAt: string;
  airlockMode: string;
  flowCount: number;
  activeFlowId: string | null;
  cacheDir: string;
  syncFile?: string;
  flowsFile?: string;
  stateFile?: string | null;
}

export class ReadonlyHubSyncError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
    this.name = 'ReadonlyHubSyncError';
  }
}

function headerValue(headers: Record<string, any> | undefined, name: string): string | null {
  if (!headers || typeof headers !== 'object') return null;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return null;
}

/**
 * Perform a read-only Hub sync (`GET /v1/readonly/sync`) using a scoped service token,
 * supporting `If-None-Match` -> `304 Not Modified` and atomic local cache writes.
 */
export async function runReadonlyHubSync(opts: ReadonlyHubSyncOptions): Promise<ReadonlyHubSyncResult> {
  const env = opts.env ?? process.env;
  const rawUrl = (opts.hubUrl ?? env[DEFAULT_HUB_URL_ENV] ?? '').trim();
  if (!rawUrl) {
    throw new ReadonlyHubSyncError(
      `Hub URL is required. Pass --hub-url <url> or set ${DEFAULT_HUB_URL_ENV}.`,
    );
  }
  let normalizedUrl: string;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('protocol must be http or https');
    }
    normalizedUrl = rawUrl.replace(/\/+$/, '');
  } catch {
    throw new ReadonlyHubSyncError(`Invalid Hub URL "${rawUrl}". Expected an http:// or https:// URL.`);
  }

  const tokenEnv = (opts.tokenEnv ?? DEFAULT_SERVICE_TOKEN_ENV).trim() || DEFAULT_SERVICE_TOKEN_ENV;
  const token = (env[tokenEnv] ?? '').trim();
  if (!token) {
    throw new ReadonlyHubSyncError(
      `Service token is missing. Set environment variable ${tokenEnv} (or specify --token-env <VAR>).`,
    );
  }

  const cacheDir = opts.cacheDir ? opts.cacheDir : defaultReadonlyCacheDir();
  const existing = readReadonlySyncCache(cacheDir);
  const sameHub = existing && existing.hubUrl.replace(/\/+$/, '').toLowerCase() === normalizedUrl.toLowerCase();

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  };
  if (sameHub && existing.etag) {
    headers['If-None-Match'] = existing.etag;
  }

  const query = opts.repo?.trim() ? `?repo=${encodeURIComponent(opts.repo.trim())}` : '';
  const url = `${normalizedUrl}/v1/readonly/sync${query}`;
  const httpGet = opts.httpGet ?? ((u, cfg) => axios.get(u, cfg));

  let res: { status: number; headers: Record<string, any>; data: any };
  try {
    res = await httpGet(url, {
      headers,
      timeout: opts.timeoutMs ?? 15_000,
      validateStatus: () => true,
    });
  } catch (e: any) {
    throw new ReadonlyHubSyncError(`Failed to reach Hub at ${normalizedUrl}: ${e?.message ?? String(e)}`);
  }

  if (res.status === 304 && existing) {
    // The rules are still the hub's: a launch with an age limit counts from now (GH-432).
    writeReadonlySyncCache({ ...existing, checkedAt: new Date().toISOString() }, cacheDir);
    const etag = headerValue(res.headers, 'etag') ?? existing.etag;
    return {
      status: 'not-modified',
      hubUrl: normalizedUrl,
      orgId: existing.orgId,
      revision: existing.revision,
      iocRevision: existing.iocRevision,
      etag,
      syncedAt: existing.syncedAt,
      airlockMode: existing.airlock.policy?.mode ?? 'off',
      flowCount: existing.flows?.available?.length ?? 0,
      activeFlowId: typeof existing.flows?.active?.flow?.id === 'string' ? existing.flows.active.flow.id : null,
      cacheDir,
    };
  }

  if (res.status !== 200) {
    const serverMsg = typeof res.data?.error === 'string' ? `: ${res.data.error}` : '';
    throw new ReadonlyHubSyncError(`Hub read-only sync failed (HTTP ${res.status})${serverMsg}`, res.status);
  }

  const body = res.data;
  if (!body || typeof body !== 'object' || typeof body.orgId !== 'string' || !body.airlock || typeof body.airlock !== 'object') {
    throw new ReadonlyHubSyncError('Hub returned an invalid read-only sync payload.');
  }

  let normalizedPolicy = null;
  if (body.airlock.policy !== null && body.airlock.policy !== undefined) {
    const errors = airlockPolicyErrors(body.airlock.policy);
    if (errors.length > 0) {
      throw new ReadonlyHubSyncError(`Hub returned an invalid Airlock policy: ${errors.join('; ')}`);
    }
    normalizedPolicy = normalizeAirlockPolicy(body.airlock.policy);
  }

  const etag = headerValue(res.headers, 'etag') ?? (typeof body.etag === 'string' ? body.etag : null);
  const syncedAt = typeof body.syncedAt === 'string' ? body.syncedAt : new Date().toISOString();
  const revision = Number(body.airlock.revision ?? body.revision ?? 0);
  const iocRevision = Number(body.airlock.iocRevision ?? body.iocRevision ?? 0);

  const flows = body.flows && typeof body.flows === 'object'
    ? {
        active: body.flows.active ?? null,
        defaultFlowId: typeof body.flows.defaultFlowId === 'string' ? body.flows.defaultFlowId : null,
        available: Array.isArray(body.flows.available) ? body.flows.available : [],
        assignments: Array.isArray(body.flows.assignments) ? body.flows.assignments : [],
      }
    : { active: null, defaultFlowId: null, available: [], assignments: [] };

  const snapshot: ReadonlySyncSnapshot = {
    schemaVersion: 1,
    hubUrl: normalizedUrl,
    orgId: body.orgId,
    etag,
    revision,
    iocRevision,
    syncedAt,
    checkedAt: new Date().toISOString(),
    airlock: {
      policy: normalizedPolicy,
      revision,
      iocRevision,
      updatedAt: typeof body.airlock.updatedAt === 'string' ? body.airlock.updatedAt : null,
    },
    flows,
  };

  const written = writeReadonlySyncCache(snapshot, cacheDir);

  return {
    status: 'synced',
    hubUrl: normalizedUrl,
    orgId: snapshot.orgId,
    revision: snapshot.revision,
    iocRevision: snapshot.iocRevision,
    etag: snapshot.etag,
    syncedAt: snapshot.syncedAt,
    airlockMode: normalizedPolicy?.mode ?? 'off',
    flowCount: flows.available.length,
    activeFlowId: typeof flows.active?.flow?.id === 'string' ? flows.active.flow.id : null,
    cacheDir,
    syncFile: written.syncFile,
    flowsFile: written.flowsFile,
    stateFile: written.stateFile,
  };
}
