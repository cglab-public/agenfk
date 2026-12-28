import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeAirlockPolicy } from './policy';
import { DEFAULT_AIRLOCK_POLICY, type AirlockPolicy, type StoredAirlockPolicy } from './types';

function writePrivateFileAtomic(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let target = file;
  try { target = fs.realpathSync(file); } catch { /* not there yet */ }
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    if (process.getuid?.() === 0) {
      try {
        const st = fs.statSync(target);
        fs.chownSync(tmp, st.uid, st.gid);
      } catch { /* no existing file */ }
    }
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never created, or already renamed */ }
    throw e;
  }
}

function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end--;
  return s.slice(0, end);
}

export interface ReadonlySyncActiveFlow {
  flow: Record<string, unknown>;
  hubVersion: number;
  scope: string;
  targetId: string;
}

export interface ReadonlySyncFlowsSnapshot {
  active: ReadonlySyncActiveFlow | null;
  defaultFlowId: string | null;
  available: Array<Record<string, unknown>>;
  assignments: Array<{ scope: string; targetId: string; flowId: string }>;
}

export interface ReadonlySyncSnapshot {
  schemaVersion: 1;
  hubUrl: string;
  orgId: string;
  etag: string | null;
  revision: number;
  iocRevision: number;
  syncedAt: string;
  /** When the hub last answered, a "not modified" included (this machine's clock). Absent from a cache an older agenfk wrote. */
  checkedAt?: string;
  airlock: {
    policy: AirlockPolicy | null;
    revision: number;
    iocRevision: number;
    updatedAt: string | null;
  };
  flows: ReadonlySyncFlowsSnapshot;
}

export interface ReadonlyPolicyView {
  effective: AirlockPolicy;
  source: 'hub';
  revision: number;
  hubManaged: true;
  local: null;
  hub: StoredAirlockPolicy;
  readonlySync: {
    hubUrl: string;
    orgId: string;
    etag: string | null;
    iocRevision: number;
    syncedAt: string;
    checkedAt?: string;
  };
}

/**
 * Default directory for the read-only Hub sync cache (GH-432).
 * Can be overridden by `AGENFK_AIRLOCK_CACHE_DIR` or `--cache-dir`.
 */
export function defaultReadonlyCacheDir(home: string = os.homedir()): string {
  const fromEnv = process.env.AGENFK_AIRLOCK_CACHE_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(home, '.agenfk', 'airlock');
}

export function readonlySyncCachePath(cacheDir: string = defaultReadonlyCacheDir()): string {
  return path.join(cacheDir, 'readonly-sync.json');
}

export function readonlyFlowsCachePath(cacheDir: string = defaultReadonlyCacheDir()): string {
  return path.join(cacheDir, 'flows-snapshot.json');
}

/** Read and validate the local read-only sync snapshot, or null when missing/unreadable. */
export function readReadonlySyncCache(cacheDir: string = defaultReadonlyCacheDir()): ReadonlySyncSnapshot | null {
  try {
    const raw = fs.readFileSync(readonlySyncCachePath(cacheDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1) return null;
    if (typeof parsed.hubUrl !== 'string' || typeof parsed.orgId !== 'string') return null;
    if (!parsed.airlock || typeof parsed.airlock !== 'object') return null;
    return parsed as ReadonlySyncSnapshot;
  } catch {
    return null;
  }
}

/**
 * Atomically write the read-only sync snapshot (temp file + rename, 0600) to `cacheDir`.
 * Also writes `flows-snapshot.json` and updates the cold-start `airlock-state.json`.
 */
export function writeReadonlySyncCache(
  snapshot: ReadonlySyncSnapshot,
  cacheDir: string = defaultReadonlyCacheDir(),
  opts: { stateFile?: string } = {},
): { syncFile: string; flowsFile: string; stateFile: string | null } {
  const syncFile = readonlySyncCachePath(cacheDir);
  const flowsFile = readonlyFlowsCachePath(cacheDir);

  writePrivateFileAtomic(syncFile, JSON.stringify(snapshot, null, 2) + '\n');
  writePrivateFileAtomic(
    flowsFile,
    JSON.stringify(
      {
        schemaVersion: 1,
        hubUrl: snapshot.hubUrl,
        orgId: snapshot.orgId,
        etag: snapshot.etag,
        syncedAt: snapshot.syncedAt,
        flows: snapshot.flows,
      },
      null,
      2,
    ) + '\n',
  );

  let stateFile: string | null = null;
  if (snapshot.airlock.policy) {
    const effective = normalizeAirlockPolicy(snapshot.airlock.policy);
    const defaultDir = path.join(os.homedir(), '.agenfk', 'airlock');
    stateFile = opts.stateFile
      ?? (path.resolve(cacheDir) === path.resolve(defaultDir)
        ? path.join(os.homedir(), '.agenfk', 'airlock-state.json')
        : path.join(cacheDir, 'airlock-state.json'));
    const state = {
      mode: effective.mode,
      revision: snapshot.airlock.revision,
      source: 'hub',
      models: effective.models,
      appliesWhenModelUnknown: effective.appliesWhenModelUnknown,
      writtenAt: snapshot.syncedAt,
    };
    writePrivateFileAtomic(stateFile, JSON.stringify(state, null, 2) + '\n');
  }

  return { syncFile, flowsFile, stateFile };
}

/** Build a `StoredAirlockPolicy` from a read-only sync snapshot (null if org has no policy). */
export function storedPolicyFromReadonlyCache(snapshot: ReadonlySyncSnapshot): StoredAirlockPolicy | null {
  if (!snapshot.airlock.policy) return null;
  const normalized = normalizeAirlockPolicy(snapshot.airlock.policy);
  return {
    scope: 'hub',
    revision: snapshot.airlock.revision,
    policy: normalized,
    updatedAt: snapshot.airlock.updatedAt ?? snapshot.syncedAt,
    updatedBy: `hub ${stripTrailingSlashes(snapshot.hubUrl).toLowerCase()} org ${snapshot.orgId} (readonly)`,
    authority: 'hub',
    etag: snapshot.etag ?? undefined,
  };
}

/**
 * Convert a read-only sync snapshot into the same shape `GET /airlock/policy` returns,
 * so `agenfk airlock status --json` and `agenfk airlock <client>` work without `agenfk hub join`.
 */
export function readonlyCacheToPolicyView(snapshot: ReadonlySyncSnapshot): ReadonlyPolicyView {
  const stored = storedPolicyFromReadonlyCache(snapshot);
  const effective = stored ? stored.policy : normalizeAirlockPolicy(DEFAULT_AIRLOCK_POLICY);
  const hub: StoredAirlockPolicy = stored ?? {
    scope: 'hub',
    revision: snapshot.airlock.revision,
    policy: effective,
    updatedAt: snapshot.airlock.updatedAt ?? snapshot.syncedAt,
    updatedBy: `hub ${stripTrailingSlashes(snapshot.hubUrl).toLowerCase()} org ${snapshot.orgId} (readonly)`,
    authority: 'hub',
    etag: snapshot.etag ?? undefined,
  };
  return {
    effective,
    source: 'hub',
    revision: snapshot.airlock.revision,
    hubManaged: true,
    local: null,
    hub,
    readonlySync: {
      hubUrl: snapshot.hubUrl,
      orgId: snapshot.orgId,
      etag: snapshot.etag,
      iocRevision: snapshot.iocRevision,
      syncedAt: snapshot.syncedAt,
      ...(snapshot.checkedAt ? { checkedAt: snapshot.checkedAt } : {}),
    },
  };
}
