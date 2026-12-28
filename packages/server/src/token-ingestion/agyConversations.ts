import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

// Built-in Node 22+ sqlite module (same pattern as @agenfk/storage-sqlite).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sqlite = require('node:sqlite') as typeof import('node:sqlite');

/**
 * GH-411: agy's own record of its conversations, `<agyDir>/conversation_summaries.db`
 * (read-only). A subagent is a conversation of its own, and this is the only
 * place that says which conversation spawned it.
 */

/** `<agyDir>/brain/<convId>/.system_generated/logs/transcript.jsonl` -> `<agyDir>` */
export const agyDirOf = (transcript: string) => path.resolve(path.dirname(transcript), '..', '..', '..', '..');

/** Runs `read` on the database; undefined when it is absent, unreadable or not laid out as expected. */
function withDb<T>(agyDir: string, read: (db: InstanceType<typeof sqlite.DatabaseSync>) => T): T | undefined {
  const dbPath = path.join(agyDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return undefined;
  let db: InstanceType<typeof sqlite.DatabaseSync> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    return read(db);
  } catch {
    return undefined;
  } finally {
    try { db?.close(); } catch { /* ignore close errors */ }
  }
}

const spawners = new Map<string, string>();
const SPAWNER_CACHE_MAX = 10_000;

/**
 * The conversation that spawned this one, '' for one a person started (or when
 * it cannot be told). It never changes, so an answer read once is kept; a
 * conversation agy has not recorded yet is asked for again.
 */
function spawnerOf(agyDir: string, conversationId: string): string {
  const key = `${agyDir}\u0000${conversationId}`;
  const known = spawners.get(key);
  if (known !== undefined) return known;
  const row = withDb(agyDir, (db) => db
    .prepare('SELECT parent_conversation_id AS parent FROM conversation_summaries WHERE conversation_id = ?')
    .get(conversationId) as { parent?: unknown } | undefined);
  if (!row) return '';
  const parent = typeof row.parent === 'string' ? row.parent : '';
  if (spawners.size >= SPAWNER_CACHE_MAX) spawners.clear();
  spawners.set(key, parent);
  return parent;
}

/** The conversations above this one, nearest first, up to the one a person started (loops cut). */
export function agySpawnChain(agyDir: string, conversationId: string): string[] {
  const chain: string[] = [];
  const seen = new Set([conversationId]);
  for (let id = spawnerOf(agyDir, conversationId); id && !seen.has(id); id = spawnerOf(agyDir, id)) {
    seen.add(id);
    chain.push(id);
  }
  return chain;
}

/** Every conversation spawned under this one, at any depth. */
export function agyDescendants(agyDir: string, conversationId: string): string[] {
  const rows = withDb(agyDir, (db) => db
    .prepare("SELECT conversation_id AS id, parent_conversation_id AS parent FROM conversation_summaries WHERE parent_conversation_id <> ''")
    .all() as Array<{ id: string; parent: string }>) ?? [];
  const children = new Map<string, string[]>();
  for (const r of rows) children.set(r.parent, [...(children.get(r.parent) ?? []), r.id]);
  const found = new Set([conversationId]);
  // A Set visits what is added while it is walked.
  for (const id of found) for (const child of children.get(id) ?? []) found.add(child);
  found.delete(conversationId);
  return [...found];
}

/** Whether `dir` is a worktree agy made for a subagent, under its own data folder. */
export function isAgyWorktree(agyDir: string, dir: string): boolean {
  const rel = path.relative(path.join(agyDir, 'worktrees'), dir);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function workspaceOf(agyDir: string, conversationId: string): string | undefined {
  return withDb(agyDir, (db) => {
    const row = db
      .prepare('SELECT workspace_uris FROM conversation_summaries WHERE conversation_id = ?')
      .get(conversationId) as { workspace_uris?: unknown } | undefined;
    if (!row || typeof row.workspace_uris !== 'string' || !row.workspace_uris.trim()) return undefined;
    const uris = JSON.parse(row.workspace_uris);
    if (!Array.isArray(uris)) return undefined;
    for (const uri of uris) {
      if (typeof uri !== 'string') continue;
      if (uri.startsWith('file://')) {
        try {
          return fileURLToPath(uri);
        } catch {
          continue;
        }
      }
      if (path.isAbsolute(uri)) return uri;
    }
    return undefined;
  });
}

/**
 * The folder a conversation works for: its workspace, or, for a subagent in a
 * worktree agy made, its spawner's. That worktree sits under agy's data folder,
 * which is in no project's root - or in the wrong one's, a project at the home
 * folder. Undefined when agy has no `file://` workspace on record for it.
 */
export function resolveAgyCwd(transcript: string, conversationId: string): string | undefined {
  if (!conversationId) return undefined;
  const agyDir = agyDirOf(transcript);
  const own = workspaceOf(agyDir, conversationId);
  if (!own || !isAgyWorktree(agyDir, own)) return own;
  for (const spawner of agySpawnChain(agyDir, conversationId)) {
    const theirs = workspaceOf(agyDir, spawner);
    if (theirs && !isAgyWorktree(agyDir, theirs)) return theirs;
  }
  return own;
}
