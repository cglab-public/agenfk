import * as path from 'path';
import { ompParentSessionIds, ompSessionRoots, type PricesData, type StorageProvider } from '@agenfk/core';
import { ingestOnce, type IngestionSource } from './watcher';
import { parseClaudeCodeJsonl, hasSubagents } from './parsers/claude-code';
import { reattributeAgySubagents, reattributeNestedHelpers, reattributeSubagentUsage } from './reattribute';
import { agyDescendants } from './agyConversations';
import { parseCodexJsonl } from './parsers/codex';
import { parseOmpJsonl, parsePiJsonl } from './parsers/pi';
import { parseAgyJsonl } from './parsers/agy';

const jsonl = (rel: string) => rel.endsWith('.jsonl');
const isAgyTranscript = (rel: string) =>
  /^[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(rel.replace(/\\/g, '/'));
const alwaysOwnClaims = async () => true;

/**
 * Where each harness keeps its session logs (GH-389). Claude Code's folder
 * also holds `<session>/subagents/agent-*.jsonl`, whose records carry the
 * parent's session id and their own agentId. A session with that folder is
 * charged by each transcript's own claims (GH-398).
 */
export function defaultIngestionSources(
  home: string,
  env: Record<string, string | undefined>,
): IngestionSource[] {
  const claudeDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(home, '.claude');
  const codexDir = env.CODEX_HOME?.trim() || path.join(home, '.codex');
  const agyCliDir = env.AGY_DATA_DIR?.trim() || path.join(home, '.gemini', 'antigravity-cli');
  const agyIdeDir = env.ANTIGRAVITY_DATA_DIR?.trim() || path.join(home, '.gemini', 'antigravity');
  return [
    { client: 'claude-code', rootDir: path.join(claudeDir, 'projects'), matches: jsonl, parser: parseClaudeCodeJsonl, ownClaims: hasSubagents },
    { client: 'codex', rootDir: path.join(codexDir, 'sessions'), matches: jsonl, parser: parseCodexJsonl },
    { client: 'pi', rootDir: path.join(home, '.pi', 'agent', 'sessions'), matches: jsonl, parser: parsePiJsonl },
    ...ompSessionRoots(home, env).map((rootDir) => ({ client: 'omp', rootDir, matches: jsonl, parser: parseOmpJsonl })),
    { client: 'agy', rootDir: path.join(agyCliDir, 'brain'), matches: isAgyTranscript, parser: parseAgyJsonl, ownClaims: alwaysOwnClaims },
    { client: 'agy', rootDir: path.join(agyIdeDir, 'brain'), matches: isAgyTranscript, parser: parseAgyJsonl, ownClaims: alwaysOwnClaims },
  ];
}

export interface SessionRef {
  client: string;
  sessionId: string;
}

export interface UsageIngestion {
  /** One pass over every source. */
  runOnce(): Promise<number>;
  /** Ingest just these sessions' logs now, so their usage is current. */
  flush(sessions: SessionRef[]): Promise<number>;
  /** Poll every `intervalMs` until stop(). */
  start(): void;
  stop(): void;
}

/**
 * Local token ingestion (GH-389). Each turn its harness did not price is
 * priced from `prices` as it is read (GH-397). Per-turn events are written to
 * the local store only: this service has no hub hook, by design - per-turn forwarding is
 * what flooded the hub in beta.10 (BUG 9c27faf6). The hub sees usage only as
 * the per-transition totals the workflow attaches to its own events, and the
 * turns on no card as a few daily totals per project (usage/noCardUsage.ts).
 *
 * Passes never overlap: a flush asked for while a poll runs waits for it, so
 * the two cannot read the same appended bytes and race on the file's state.
 * Every session file name carries its session id (Claude Code
 * `<id>.jsonl` and `<id>/subagents/...`, pi `<ts>_<id>.jsonl`, Codex
 * `rollout-<ts>-<id>.jsonl`), which is how a flush finds them.
 */
export function createUsageIngestion(opts: {
  storage: StorageProvider;
  sources: IngestionSource[];
  intervalMs?: number;
  now?: () => Date;
  /** GH-397: the price table turns the harness did not price are priced from at ingestion. */
  prices?: () => Promise<PricesData | null>;
}): UsageIngestion {
  const now = opts.now ?? (() => new Date());
  // Stored when ingestion is set up, not at its first pass: a log written
  // between the two would otherwise count as backlog and never be read.
  const epoch: Promise<string> = opts.storage.ensureIngestionEpoch(now().toISOString());
  epoch.catch((e: Error) => console.error('[USAGE] could not store the ingestion epoch:', e.message));
  const getEpoch = () => epoch;

  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  serial(() => reattributeSubagentUsage(opts.storage))
    .catch((e: Error) => console.error('[USAGE] GH-398 re-attribution failed:', e.message));
  serial(() => reattributeNestedHelpers(opts.storage))
    .catch((e: Error) => console.error('[USAGE] GH-400 re-attribution failed:', e.message));
  serial(() => reattributeAgySubagents(opts.storage))
    .catch((e: Error) => console.error('[USAGE] GH-411 re-attribution failed:', e.message));

  const pass = (fileFilter?: (client: string, abs: string, rel: string) => boolean) =>
    serial(async () => ingestOnce({
      storage: opts.storage,
      sources: opts.sources,
      attributeEvents: true,
      epoch: await getEpoch(),
      ...(opts.prices ? { prices: opts.prices } : {}),
      ...(fileFilter ? { fileFilter } : {}),
    }));

  let timer: NodeJS.Timeout | null = null;
  let stopped = true;
  const tick = async () => {
    try { await pass(); } catch (e) {
      console.error('[USAGE] ingestion pass failed:', (e as Error).message);
    }
    if (!stopped) timer = setTimeout(tick, opts.intervalMs ?? 30_000);
  };

  return {
    runOnce: () => pass(),
    flush: async (sessions) => {
      if (!sessions.length) return 0;
      // GH-411: an agy subagent is a session of its own, and one with no card is on its spawner's.
      const agyDirs = opts.sources.filter((s) => s.client === 'agy').map((s) => path.dirname(s.rootDir));
      const wanted = sessions.flatMap((s) => (s.client === 'agy'
        ? [s, ...agyDirs.flatMap((dir) => agyDescendants(dir, s.sessionId)).map((sessionId) => ({ client: 'agy', sessionId }))]
        : [s]));
      return pass((client, _abs, rel) => wanted.some((s) => s.client === client
        // An omp subagent's file name does not carry its id, so all of those are read.
        && (rel.includes(s.sessionId) || (client === 'omp' && ompParentSessionIds(rel).length > 0))));
    },
    start: () => {
      if (!stopped) return;
      stopped = false;
      timer = setTimeout(tick, 0);
    },
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
