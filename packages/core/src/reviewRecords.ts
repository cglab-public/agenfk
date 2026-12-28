/**
 * CGLAB-381 — who reviewed, read from the reviewer's own transcript.
 *
 * An independent review is only worth recording if the server can tell the
 * reviewer apart from the author. A request can claim any identity, so the
 * identity comes from the TRANSCRIPT the harness wrote for the reviewer:
 * - Claude Code: a sub-agent's transcript (`isSidechain`) carries the parent
 *   session and its own `agentId`; a separate session carries its own id.
 * - pi: the session header `{ type: 'session', id }`.
 * - omp: the same header; a subagent's transcript carries an id of its own.
 * - Codex: the `session_meta` record's `payload.id`.
 *
 * Only files under those harnesses' session folders are read - through
 * symlinks too - so a review record is never a way to read an arbitrary file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ompParentSessionIds, ompSessionRoots } from './ompSessions';

export interface Identity {
  client: string;
  sessionId: string;
  /** A sub-agent inside the session; null for the session's own thread. */
  agentId: string | null;
}

export interface TranscriptIdentity extends Identity {
  transcript: string;
  /** The latest timestamp in the transcript's records. */
  lastAt: string | null;
  /**
   * When the reviewer began reading (CGLAB-420): the last prompt it was given
   * (a reviewer continued with a new message reads again from there), else
   * its earliest record.
   */
  startedAt: string | null;
  /** When the file itself was last written. */
  mtime: string;
  /** Files the reviewer's tool calls edited: a reviewer that edits the card's tree is an author. */
  edits: string[];
  /** Whether the reviewer ran `agenfk verify` (or a status move): advancing cards is an author's act. */
  advancedCards: boolean;
}

export interface Finding {
  title: string;
  state: 'fixed' | 'rejected';
  /** How serious the finding is; the reviewer's judgement, optional. */
  severity?: 'HIGH' | 'MEDIUM' | 'LOW';
  reason?: string;
}

/** Harness folders under the home directory. omp's are listed as they are now: it has one per profile. */
const roots = (): Array<{ client: string; rel: string }> => [
  ...ROOTS,
  ...ompSessionRoots(os.homedir()).map((dir) => ({ client: 'omp', rel: path.relative(os.homedir(), dir) })),
];
const ROOTS: Array<{ client: string; rel: string }> = [
  { client: 'claude-code', rel: '.claude/projects' },
  { client: 'pi', rel: '.pi/agent/sessions' },
  { client: 'codex', rel: '.codex/sessions' },
  { client: 'antigravity', rel: '.gemini/antigravity-cli/brain' },
];

const realOr = (p: string) => { try { return fs.realpathSync(p); } catch { return null; } };

/** Which harness folder a transcript lives in, judged on its REAL path; null when none. */
export function transcriptRoot(file: string): { client: string; root: string; rel: string } | null {
  const real = realOr(path.resolve(file));
  if (!real) return null;
  for (const r of roots()) {
    const root = realOr(path.join(os.homedir(), r.rel));
    if (!root) continue;
    const rel = path.relative(root, real);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return { client: r.client, root, rel };
  }
  return null;
}

/**
 * Does the file sit where its harness writes a transcript for the identity it
 * names? Claude Code: `<project>/<session>.jsonl`, or a sub-agent's
 * `<project>/<session>/subagents/agent-<id>.jsonl` beside an existing parent
 * `<project>/<session>.jsonl`. pi and Codex name the session in the file name.
 * A cheap bar, not a proof: any agent running as the user can write a file
 * that passes it (noted on CGLAB-383).
 */
function layoutError(where: { client: string; root: string; rel: string }, sessionId: string, agentId: string | null): string | null {
  const parts = where.rel.split(path.sep);
  const base = parts[parts.length - 1];
  if (where.client === 'claude-code') {
    if (agentId) {
      const ok = parts.length === 4 && parts[1] === sessionId && parts[2] === 'subagents' && base === `agent-${agentId}.jsonl`;
      if (!ok) return `the sub-agent transcript's layout does not match its session ${sessionId} and agent ${agentId} (<project>/<session>/subagents/agent-<id>.jsonl)`;
      if (!fs.existsSync(path.join(where.root, parts[0], `${sessionId}.jsonl`))) return `no parent session transcript ${sessionId}.jsonl sits beside the sub-agent's folder`;
      return null;
    }
    return parts.length === 2 && base === `${sessionId}.jsonl` ? null : `the transcript's name does not match its session ${sessionId} (<project>/<session>.jsonl)`;
  }
  if (where.client === 'antigravity') {
    const ok =
      parts.length === 4 &&
      parts[0] === sessionId &&
      parts[1] === '.system_generated' &&
      parts[2] === 'logs' &&
      (base === 'transcript.jsonl' || base === 'transcript_full.jsonl');
    return ok
      ? null
      : `the Antigravity transcript's layout does not match its conversation ${sessionId} (<conversation-id>/.system_generated/logs/transcript.jsonl)`;
  }
  // An omp subagent's transcript is named for its task and sits in its parent's session folder.
  if (where.client === 'omp' && ompParentSessionIds(where.rel).length) return null;
  return base.includes(sessionId) ? null : `the transcript's name does not match its session ${sessionId}`;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'write', 'apply_patch', 'edit_file', 'write_file']);

/** The files an omp edit changed, from its result: the call names them inside an edit script. */
function ompEditedFiles(rec: any): string[] {
  const m = rec.type === 'message' ? rec.message : null;
  if (m?.role !== 'toolResult' || m.isError || !EDIT_TOOLS.has(m.toolName)) return [];
  const files = Array.isArray(m.details?.perFileResults) ? m.details.perFileResults.filter((r: any) => !r?.isError) : [m.details];
  return files.map((r: any) => r?.path ?? r?.resolvedPath).filter((f: unknown): f is string => typeof f === 'string' && f.length > 0);
}

const SHELL_TOOLS = new Set(['Bash', 'bash', 'shell', 'exec_command', 'local_shell', 'run_command']);
const ADVANCES = /\bagenfk\s+(verify\b|update\b[^\n]*--status\b)/;

/** Unwrap a JSON-quoted string value when a harness (Antigravity) double-encodes tool args. */
function unwrapString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch { /* keep raw string */ }
  }
  return value;
}

/** Walk a record for tool calls: `{ name, input }` (Claude, pi), `{ name, arguments }` (Codex), or `{ name, args }` (Antigravity). */
function toolCalls(rec: unknown, out: Array<{ name: string; input: any }>, depth = 0): void {
  if (!rec || typeof rec !== 'object' || depth > 8) return;
  if (Array.isArray(rec)) { for (const x of rec) toolCalls(x, out, depth + 1); return; }
  const o = rec as any;
  if (typeof o.name === 'string' && (o.input !== undefined || o.arguments !== undefined || o.args !== undefined)) {
    let input = o.input ?? o.arguments ?? o.args;
    if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
    out.push({ name: o.name, input: input ?? {} });
  }
  for (const v of Object.values(o)) if (v && typeof v === 'object') toolCalls(v, out, depth + 1);
}

/**
 * CGLAB-420: a prompt the reviewer was given - the task, or a person's or a
 * coordinator's new message - and not a tool result handed back or a note the
 * harness injects (a cut-off, a hand-back reminder, an interruption), which
 * would move "when it began reading" to the end of the review. Claude Code
 * (type user), Codex (response_item, role user) and pi (message, role user).
 */
const INJECTED = /^\s*(\[Request interrupted|\[handback-|Your response above was|Caveat: The messages below)/;
function isPrompt(rec: any): boolean {
  let text: string | null = null;
  if (rec.type === 'user') {
    const c = rec.message?.content;
    text = typeof c === 'string' ? c : Array.isArray(c) && c.some((x: any) => x?.type === 'text') ? c.filter((x: any) => x?.type === 'text').map((x: any) => String(x.text ?? '')).join(' ') : null;
    if (text !== null && rec.isMeta === true && !/sent a message/i.test(text)) return false;
  } else if (rec.type === 'response_item' && rec.payload?.role === 'user') {
    const c = rec.payload.content;
    text = Array.isArray(c) ? c.filter((x: any) => x?.type === 'input_text').map((x: any) => String(x.text ?? '')).join(' ') : null;
  } else if (rec.type === 'message' && rec.message?.role === 'user') {
    const c = rec.message.content;
    text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x: any) => x?.type === 'text').map((x: any) => String(x.text ?? '')).join(' ') : null;
  } else if (
    (rec.source === 'USER' || (rec.source === 'SYSTEM' && rec.type === 'SYSTEM_MESSAGE')) &&
    typeof rec.content === 'string'
  ) {
    text = rec.content;
  }
  return !!text && text.trim().length > 0 && !INJECTED.test(text);
}

/** Largest transcript read, so a huge file cannot pin the server. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

/**
 * Read a transcript's identity. Throws with a message fit for the caller when
 * the file is outside the harness folders or names no session.
 */
export function readTranscriptIdentity(file: string): TranscriptIdentity {
  if (typeof file !== 'string' || !file.trim()) throw new Error('transcript is required: the path of the reviewer\'s session log');
  const where = transcriptRoot(file);
  if (!where) throw new Error(`${file} is not a transcript in a harness session folder (~/${roots().map(r => r.rel).join(', ~/')})`);
  // Built from the resolved harness folder and the path inside it, and
  // checked to stay inside it: the file read is the one transcriptRoot vetted.
  // transcriptRoot already refuses an escape, so the guard never fires today;
  // it is kept as the resolve-then-startsWith check static analysis recognises.
  const real = path.resolve(where.root, where.rel);
  if (!real.startsWith(where.root + path.sep)) throw new Error(`${file} is not a transcript in a harness session folder`);
  const st = fs.statSync(real);
  if (!st.isFile()) throw new Error(`${file} is not a file`);
  if (st.size > MAX_TRANSCRIPT_BYTES) throw new Error(`${file} is larger than ${MAX_TRANSCRIPT_BYTES} bytes`);
  let sessionId: string | null = null;
  let agentId: string | null = null;
  let lastAt: string | null = null;
  // CGLAB-420: when the reviewer began - a change made after it cannot have been read.
  let firstAt: string | null = null;
  let promptAt: string | null = null;
  let hasAntigravityRecord = false;
  const calls: Array<{ name: string; input: any }> = [];
  const edited: string[] = [];
  for (const raw of fs.readFileSync(real, 'utf8').split('\n')) {
    if (!raw.trim()) continue;
    let rec: any;
    try { rec = JSON.parse(raw); } catch { continue; }
    if (!rec || typeof rec !== 'object') continue;
    toolCalls(rec, calls);
    if (where.client === 'omp') edited.push(...ompEditedFiles(rec));
    if (!sessionId) {
      if (typeof rec.sessionId === 'string') sessionId = rec.sessionId;
      else if (rec.type === 'session' && typeof rec.id === 'string') sessionId = rec.id;
      else if (rec.type === 'session_meta' && typeof rec.payload?.id === 'string') sessionId = rec.payload.id;
    }
    if (where.client === 'antigravity' && typeof rec.step_index === 'number' && typeof rec.created_at === 'string') {
      hasAntigravityRecord = true;
    }
    if (!agentId && rec.isSidechain === true && typeof rec.agentId === 'string') agentId = rec.agentId;
    const ts =
      typeof rec.timestamp === 'string'
        ? rec.timestamp
        : where.client === 'antigravity' && typeof rec.created_at === 'string'
          ? rec.created_at
          : null;
    if (ts && !Number.isNaN(Date.parse(ts)) && (!lastAt || Date.parse(ts) > Date.parse(lastAt))) lastAt = ts;
    if (ts && !Number.isNaN(Date.parse(ts)) && (!firstAt || Date.parse(ts) < Date.parse(firstAt))) firstAt = ts;
    const prompt = isPrompt(rec);
    if (prompt && ts && !Number.isNaN(Date.parse(ts)) && (!promptAt || Date.parse(ts) > Date.parse(promptAt))) promptAt = ts;
  }
  if (!sessionId && where.client === 'antigravity' && hasAntigravityRecord) {
    const firstSeg = where.rel.split(path.sep)[0];
    if (firstSeg && SESSION_ID.test(firstSeg)) sessionId = firstSeg;
  }
  if (!sessionId) throw new Error(`${file} names no session: it is not a transcript`);
  const layout = layoutError(where, sessionId, agentId);
  if (layout) throw new Error(`${file}: ${layout}`);
  const edits = [...new Set([...edited, ...calls.filter(c => EDIT_TOOLS.has(c.name))
    .map(c => unwrapString(c.input?.file_path ?? c.input?.path ?? c.input?.notebook_path ?? c.input?.Path))
    .filter((f): f is string => typeof f === 'string' && f.length > 0)])];
  const commandOf = (c: { input: any }) => {
    if (Array.isArray(c.input?.command)) return c.input.command.join(' ');
    return unwrapString(c.input?.command ?? c.input?.CommandLine);
  };
  const advancedCards = calls.some(c => SHELL_TOOLS.has(c.name) && typeof commandOf(c) === 'string' && ADVANCES.test(commandOf(c)!));
  return { client: where.client, sessionId, agentId, transcript: real, lastAt, startedAt: promptAt ?? firstAt, mtime: st.mtime.toISOString(), edits, advancedCards };
}

/** Findings as recorded: each fixed, or rejected with a reason. Throws on anything else. */
export function parseFindings(value: unknown): Finding[] {
  if (!Array.isArray(value)) throw new Error("findings must be a list of { title, state: fixed|rejected, severity?: HIGH|MEDIUM|LOW, reason? } (an empty list when the review found nothing)");
  return value.map((f, i) => {
    if (!f || typeof f !== 'object') throw new Error(`finding ${i + 1} must be an object`);
    const { title, state, severity, reason } = f as any;
    if (typeof title !== 'string' || !title.trim()) throw new Error(`finding ${i + 1} needs a title`);
    if (state !== 'fixed' && state !== 'rejected') throw new Error(`finding '${title}' must be fixed or rejected (was ${JSON.stringify(state)})`);
    if (state === 'rejected' && (typeof reason !== 'string' || !reason.trim())) throw new Error(`finding '${title}' is rejected without a reason`);
    if (severity !== undefined && severity !== 'HIGH' && severity !== 'MEDIUM' && severity !== 'LOW') throw new Error(`finding '${title}' severity must be HIGH, MEDIUM or LOW (was ${JSON.stringify(severity)})`);
    return { title, state, ...(severity ? { severity } : {}), ...(typeof reason === 'string' && reason.trim() ? { reason } : {}) };
  });
}

/** An author identity reported on verify, or null when it is not one. */
export function parseActor(value: unknown): Identity | null {
  if (!value || typeof value !== 'object') return null;
  const { client, sessionId, agentId } = value as any;
  if (typeof client !== 'string' || !client.trim() || typeof sessionId !== 'string' || !sessionId.trim()) return null;
  return { client, sessionId, agentId: typeof agentId === 'string' && agentId.trim() ? agentId : null };
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * The author the harness that launched this process names (BUG e78e78d2): the
 * MCP validate path used to read only Claude Code's variable, so a Codex
 * author left no identity and a self-review passed with a warning.
 */
export function actorFromEnv(env: NodeJS.ProcessEnv = process.env): { client: string; sessionId: string } | undefined {
  const claude = env.CLAUDE_CODE_SESSION_ID;
  if (typeof claude === 'string' && SESSION_ID.test(claude)) return { client: 'claude-code', sessionId: claude };
  const codex = env.CODEX_THREAD_ID;
  if (typeof codex === 'string' && SESSION_ID.test(codex)) return { client: 'codex', sessionId: codex };
  return undefined;
}
