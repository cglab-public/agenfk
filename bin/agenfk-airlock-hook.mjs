#!/usr/bin/env node
/**
 * AgEnFK Airlock — the PreToolUse hook for Claude Code, Codex (GH-356), and Antigravity CLI (agy, GH-430).
 *
 * Inside the Airlock sandbox (AGENFK_AIRLOCK_SANDBOX is claude, codex, or agy) every tool call that
 * carries a command, a local path or a URL is judged through the shared ~/.agenfk/bin/agenfk-airlock.mjs,
 * as pi's and OpenCode's are; a deny, or a call that needs a person's approval, is answered with a
 * PreToolUse deny (Claude/Codex read hookSpecificOutput.permissionDecision; agy reads {decision, reason}).
 *
 * Outside the sandbox it does nothing for Claude Code and Codex, and returns {"decision":"allow"} for agy:
 * running these clients in Airlock is not required, so there is no launch gate.
 *
 * Claude Code gets this hook from the launcher (claude --settings); Codex from ~/.codex/hooks.json;
 * Antigravity CLI (agy) from ~/.gemini/config/hooks.json under "agenfk-airlock" with `--client agy`.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

/** The sandbox markers this hook judges for: the launcher sets one per client. */
const JUDGED_CLIENTS = new Set(['claude', 'codex', 'agy']);

const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

/** Parse `--client <name>` or `--client=<name>` from argv. */
export function parseClientFlag(argv = process.argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--client' && typeof argv[i + 1] === 'string') return text(argv[i + 1]);
    if (typeof arg === 'string' && arg.startsWith('--client=')) return text(arg.slice('--client='.length));
  }
  return null;
}

function isAgyFormat(input, { client, argv } = {}) {
  return client === 'agy' || parseClientFlag(argv) === 'agy' || isPlainObject(input?.toolCall);
}

/** A tool call's input as the arguments the server judges: Claude's and Codex's keys are already its keys. */
export function argsOfToolInput(input) {
  return isPlainObject(input) ? { ...input } : {};
}

/**
 * Normalize Antigravity CLI (agy) PascalCase tool args to Airlock's capability and content keys.
 * Original non-content keys are preserved; PascalCase content keys are replaced by their canonical
 * lowercase keys so Airlock's write classification and boundArgs() truncation apply without leaking
 * raw bodies under unmapped keys. For `call_mcp_tool`, plain-object `Arguments` are unwrapped/merged
 * into the normalized args while keeping original keys too.
 */
export function normalizeAgyArgs(toolName, args) {
  if (!isPlainObject(args)) return {};
  const out = { ...args };
  if (toolName === 'call_mcp_tool' && isPlainObject(args.Arguments)) {
    for (const [key, value] of Object.entries(args.Arguments)) {
      if (out[key] === undefined) out[key] = value;
    }
  }
  const mapKey = (from, to, removeSource = false) => {
    if (out[from] !== undefined) {
      if (out[to] === undefined) out[to] = out[from];
      if (removeSource) delete out[from];
    }
  };
  mapKey('CommandLine', 'command');
  mapKey('Path', 'path');
  mapKey('ScriptPath', 'path');
  mapKey('Uri', 'uri');
  mapKey('Content', 'content', true);
  mapKey('Target', 'old_string', true);
  mapKey('Replacement', 'new_string', true);
  mapKey('Edits', 'edits', true);
  return out;
}

const denyClaudeCodex = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
const denyAgy = (reason) => ({ decision: 'deny', reason });
const allowAgy = () => ({ decision: 'allow' });

async function loadAirlock() {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agenfk-airlock.mjs');
  try { return await import(pathToFileURL(script).href); } catch { return null; }
}

/**
 * The hook's answer to one PreToolUse call:
 * - For Claude Code / Codex: a deny object, or null to let it through.
 * - For Antigravity CLI (agy): `{ decision: 'deny', reason }` or `{ decision: 'allow' }`.
 * `airlock` (the shared script's exports), `stateFile`, and `argv` are given by tests.
 */
export async function judgeHookCall(input, { env = process.env, argv = process.argv, airlock, stateFile } = {}) {
  const client = env.AGENFK_AIRLOCK_SANDBOX;
  const agy = isAgyFormat(input, { client, argv });
  const deny = agy ? denyAgy : denyClaudeCodex;
  const allow = () => (agy ? allowAgy() : null);

  if (!JUDGED_CLIENTS.has(client)) return allow();
  const a = airlock ?? await loadAirlock();
  if (!a) {
    // The shared script is missing in the machine: the install is broken. Refuse while the policy enforces.
    let mode;
    try { mode = JSON.parse(fs.readFileSync(stateFile ?? '', 'utf8'))?.mode; } catch { mode = undefined; }
    return mode === 'enforce'
      ? deny('[agenfk airlock] agenfk-airlock.mjs is missing in this machine, and the Airlock policy enforces, so this tool call is refused. Reinstall AgEnFK (agenfk upgrade).')
      : allow();
  }
  const toolName = agy ? String(input?.toolCall?.name ?? '') : String(input?.tool_name ?? '');
  const args = agy ? normalizeAgyArgs(toolName, input?.toolCall?.args) : argsOfToolInput(input?.tool_input);
  if (!a.hasCapabilities(args)) return allow();
  const model = a.sessionModel(env.AGENFK_AIRLOCK_MODEL ?? null);
  const sessionId = text(agy ? input?.conversationId : input?.session_id);
  const cwd = text(input?.cwd);
  const result = await a.requestVerdict({
    client,
    model,
    toolName,
    args,
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
  });
  if (result?.status === 'ok' && result.verdict) {
    const message = a.blockMessage(result.verdict);
    return message ? deny(message) : allow();
  }
  // The shared rule: block only when the policy last known enforces and covers this session.
  const fallback = a.decideWhenUnreachable(null, stateFile ?? a.defaultStateFile(), { client, model });
  return fallback.block ? deny(fallback.reason) : allow();
}

function readStdin(timeoutMs = 2000) {
  return new Promise((resolve) => {
    let data = '';
    const timer = setTimeout(() => resolve(data), timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => { clearTimeout(timer); resolve(data); });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(data); });
  });
}

const isMain = (() => {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch { return false; }
})();

if (isMain) {
  const agyCli = parseClientFlag(process.argv) === 'agy';
  // Outside the sandbox: nothing to read, nothing to say (agy expects {"decision":"allow"}).
  if (!JUDGED_CLIENTS.has(process.env.AGENFK_AIRLOCK_SANDBOX)) {
    if (agyCli) process.stdout.write(JSON.stringify(allowAgy()));
    process.exit(0);
  }
  (async () => {
    let input = null;
    try { input = JSON.parse(await readStdin()); } catch { input = null; }
    const out = await judgeHookCall(input);
    if (out) process.stdout.write(JSON.stringify(out));
    process.exit(0);
  })().catch(() => {
    if (agyCli || process.env.AGENFK_AIRLOCK_SANDBOX === 'agy') {
      process.stdout.write(JSON.stringify(allowAgy()));
    }
    process.exit(0);
  });
}
