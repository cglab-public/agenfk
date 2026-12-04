import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
// @ts-ignore — a plain ESM hook script with no type declarations
import { judgeHookCall, argsOfToolInput, normalizeAgyArgs, parseClientFlag } from '../../../../bin/agenfk-airlock-hook.mjs';
// @ts-ignore
import * as realAirlock from '../../../../bin/agenfk-airlock.mjs';

// GH-356: Claude Code's and Codex's PreToolUse hook. It judges a tool call through the shared
// agenfk-airlock.mjs ONLY inside the Airlock sandbox (AGENFK_AIRLOCK_SANDBOX claude/codex). Outside
// it nothing is judged and nothing is gated, even when the policy enforces and covers the session:
// unlike pi and OpenCode, running Claude Code or Codex in Airlock is not required.

const SCRIPT = path.resolve(__dirname, '../../../../bin/agenfk-airlock-hook.mjs');
const DENY = { decision: 'deny', rule: 'builtin-metadata-deny', reason: 'cloud metadata endpoint' };

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-airlock-hook-')); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A state file saying the policy enforces and covers every session: what would gate pi. */
function enforcingState(): string {
  const f = path.join(tmp, `state-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify({ mode: 'enforce', revision: 4, models: [], appliesWhenModelUnknown: true }));
  return f;
}

const bash = (command: string, over: Record<string, unknown> = {}) => ({
  session_id: 'sess-9', cwd: '/work/repo', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, ...over,
});

/** The shared script, with its server call faked. */
function airlock(answer: unknown) {
  return { ...realAirlock, requestVerdict: vi.fn(async () => answer) };
}
const ok = (verdict: unknown) => ({ status: 'ok', verdict, mode: 'enforce', applies: true, revision: 4, source: 'local' });

describe('outside the sandbox: nothing is judged, nothing is gated', () => {
  it.each([[undefined], ['pi'], ['opencode'], ['command'], ['']])('marker %s: no verdict asked, the call goes ahead, even under an enforcing policy', async (marker) => {
    const a = airlock(ok(DENY));
    const env = marker === undefined ? {} : { AGENFK_AIRLOCK_SANDBOX: marker };
    expect(await judgeHookCall(bash('curl http://169.254.169.254/'), { env, airlock: a, stateFile: enforcingState() })).toBeNull();
    expect(a.requestVerdict).not.toHaveBeenCalled();
  });

  it('run as a hook outside the sandbox, it prints nothing and exits 0', () => {
    const env = { ...process.env, HOME: tmp };
    delete (env as Record<string, unknown>).AGENFK_AIRLOCK_SANDBOX;
    const r = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(bash('curl http://169.254.169.254/')), env, encoding: 'utf8', timeout: 10_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });
});

describe.each(['claude', 'codex'] as const)('inside the sandbox (%s)', (client) => {
  const env = { AGENFK_AIRLOCK_SANDBOX: client, AGENFK_AIRLOCK_MODEL: 'anthropic/claude-opus-5-5' };

  it('asks for a verdict with its client, model, tool, arguments, session and folder', async () => {
    const a = airlock(ok({ decision: 'allow' }));
    expect(await judgeHookCall(bash('curl https://x.example'), { env, airlock: a, stateFile: enforcingState() })).toBeNull();
    expect(a.requestVerdict).toHaveBeenCalledWith({
      client, model: { provider: 'anthropic', id: 'claude-opus-5-5' }, toolName: 'Bash',
      args: { command: 'curl https://x.example' }, sessionId: 'sess-9', cwd: '/work/repo',
    });
  });

  it('a deny is a PreToolUse deny with Airlock\'s reason', async () => {
    const out = await judgeHookCall(bash('curl http://169.254.169.254/'), { env, airlock: airlock(ok(DENY)), stateFile: enforcingState() });
    expect(out).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringMatching(/agenfk airlock[\s\S]*metadata/) } });
  });

  it('a call held for a person\'s approval is stopped too, saying so', async () => {
    const held = { decision: 'needs-human-approval', rule: 'cloudMutation', reason: 'mutates cloud', approvalKey: 'k1', capabilities: [] };
    const out = await judgeHookCall(bash('aws s3 rm s3://x'), { env, airlock: airlock(ok(held)), stateFile: enforcingState() });
    expect(out?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out?.hookSpecificOutput.permissionDecisionReason).toMatch(/approv/i);
  });

  it('a call carrying no command, path or URL is not sent', async () => {
    const a = airlock(ok(DENY));
    expect(await judgeHookCall({ ...bash(''), tool_name: 'TodoWrite', tool_input: { todos: [] } }, { env, airlock: a, stateFile: enforcingState() })).toBeNull();
    expect(a.requestVerdict).not.toHaveBeenCalled();
  });

  it('a server it cannot reach blocks under an enforcing, covering policy (the shared rule), and allows otherwise', async () => {
    const down = { status: 'unreachable', reason: 'ECONNREFUSED' };
    const blocked = await judgeHookCall(bash('ls'), { env, airlock: airlock(down), stateFile: enforcingState() });
    expect(blocked?.hookSpecificOutput.permissionDecision).toBe('deny');
    const observe = path.join(tmp, 'observe.json');
    fs.writeFileSync(observe, JSON.stringify({ mode: 'observe', revision: 1, models: [] }));
    expect(await judgeHookCall(bash('ls'), { env, airlock: airlock(down), stateFile: observe })).toBeNull();
  });

  it('never applies a launch gate: an allowed call goes ahead though nothing proves confinement', async () => {
    const a = { ...airlock(ok({ decision: 'allow' })), airlockSandboxCheck: vi.fn(async () => ({ sandboxed: false, reason: 'no marker' })) };
    expect(await judgeHookCall(bash('ls'), { env, airlock: a, stateFile: enforcingState() })).toBeNull();
    expect(a.airlockSandboxCheck).not.toHaveBeenCalled();
  });
});

describe('argsOfToolInput: what each tool carries, by the keys the server judges', () => {
  it.each([
    ['Bash', { command: 'ls -la', description: 'list' }, { command: 'ls -la', description: 'list' }],
    ['Read', { file_path: '/etc/passwd' }, { file_path: '/etc/passwd' }],
    ['Write', { file_path: '/w/a.ts', content: 'x' }, { file_path: '/w/a.ts', content: 'x' }],
    ['WebFetch', { url: 'https://x.example', prompt: 'p' }, { url: 'https://x.example', prompt: 'p' }],
    ['Grep', { pattern: 'k', path: '/home/u/.aws' }, { pattern: 'k', path: '/home/u/.aws' }],
  ])('%s', (_tool, input, args) => {
    expect(argsOfToolInput(input)).toEqual(args);
  });

  it('a non-object tool_input is no arguments', () => {
    expect(argsOfToolInput(null)).toEqual({});
    expect(argsOfToolInput('ls')).toEqual({});
  });
});

// GH-430: Antigravity CLI (agy) PreToolUse hook support.
const agyCall = (name: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  conversationId: 'conv-42',
  cwd: '/work/repo',
  toolCall: { name, args },
  ...over,
});

describe('GH-430 — Antigravity CLI (agy) PreToolUse hook', () => {
  const env = { AGENFK_AIRLOCK_SANDBOX: 'agy', AGENFK_AIRLOCK_MODEL: 'google/gemini-2.5-pro' };

  describe('normalizeAgyArgs: PascalCase agy args mapped to Airlock capability/content keys', () => {
    it('run_command: CommandLine -> command', () => {
      const norm = normalizeAgyArgs('run_command', { CommandLine: 'curl https://x.example', WaitMsBeforeAsync: 5000 });
      expect(norm).toMatchObject({ command: 'curl https://x.example', CommandLine: 'curl https://x.example', WaitMsBeforeAsync: 5000 });
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
    });

    it('read_file: Path -> path', () => {
      const norm = normalizeAgyArgs('read_file', { Path: '/etc/passwd', StartLine: 1 });
      expect(norm).toMatchObject({ path: '/etc/passwd', Path: '/etc/passwd', StartLine: 1 });
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
    });

    it('ScriptPath -> path', () => {
      const norm = normalizeAgyArgs('run_workflow', { ScriptPath: '/tmp/wf.py' });
      expect(norm).toMatchObject({ path: '/tmp/wf.py', ScriptPath: '/tmp/wf.py' });
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
    });

    it('write_file: Path -> path, Content -> content (write classification + boundArgs truncation)', () => {
      const norm = normalizeAgyArgs('write_file', { Path: '/w/a.ts', Content: 'secret file body', Overwrite: true });
      expect(norm.path).toBe('/w/a.ts');
      expect(norm.content).toBe('secret file body');
      expect(norm).not.toHaveProperty('Content');
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
      const bounded = realAirlock.boundArgs(norm);
      expect(bounded.content).toMatch(/^\[omitted by agenfk airlock: \d+ chars\]$/);
      expect(bounded).not.toHaveProperty('Content');
      expect(realAirlock.boundBodies(norm)).toEqual({ content: 'secret file body' });
    });

    it('edit_file: Path -> path, Target -> old_string, Replacement -> new_string, Edits -> edits', () => {
      const single = normalizeAgyArgs('edit_file', { Path: '/w/a.ts', Target: 'old', Replacement: 'new' });
      expect(single).toMatchObject({ path: '/w/a.ts', old_string: 'old', new_string: 'new' });
      expect(single).not.toHaveProperty('Target');
      expect(single).not.toHaveProperty('Replacement');
      const boundedSingle = realAirlock.boundArgs(single);
      expect(boundedSingle.old_string).toMatch(/^\[omitted by agenfk airlock:/);
      expect(boundedSingle.new_string).toMatch(/^\[omitted by agenfk airlock:/);

      const multi = normalizeAgyArgs('edit_file', { Path: '/w/a.ts', Edits: [{ Target: 'a', Replacement: 'b' }] });
      expect(multi.path).toBe('/w/a.ts');
      expect(multi.edits).toEqual([{ Target: 'a', Replacement: 'b' }]);
      expect(multi).not.toHaveProperty('Edits');
      expect(realAirlock.boundArgs(multi).edits).toMatch(/^\[omitted by agenfk airlock:/);
    });

    it('read_resource: Uri -> uri', () => {
      const norm = normalizeAgyArgs('read_resource', { ServerName: 'docs', Uri: 'https://internal.example/spec' });
      expect(norm).toMatchObject({ uri: 'https://internal.example/spec', Uri: 'https://internal.example/spec', ServerName: 'docs' });
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
    });

    it('call_mcp_tool: unwraps/merges plain-object Arguments while keeping original keys', () => {
      const norm = normalizeAgyArgs('call_mcp_tool', {
        ServerName: 'github',
        ToolName: 'fetch_file',
        Arguments: { path: '/etc/hosts', url: 'https://x.example', ref: 'main' },
      });
      expect(norm).toMatchObject({
        ServerName: 'github',
        ToolName: 'fetch_file',
        Arguments: { path: '/etc/hosts', url: 'https://x.example', ref: 'main' },
        path: '/etc/hosts',
        url: 'https://x.example',
        ref: 'main',
      });
      expect(realAirlock.hasCapabilities(norm)).toBe(true);
    });

    it('handles non-object args safely', () => {
      expect(normalizeAgyArgs('run_command', null)).toEqual({});
      expect(normalizeAgyArgs('run_command', ['a'])).toEqual({});
    });
  });

  describe('parseClientFlag', () => {
    it('parses --client <name> and --client=<name>', () => {
      expect(parseClientFlag(['node', 'hook.mjs', '--client', 'agy'])).toBe('agy');
      expect(parseClientFlag(['node', 'hook.mjs', '--client=agy'])).toBe('agy');
      expect(parseClientFlag(['node', 'hook.mjs'])).toBeNull();
    });
  });

  describe('inside the sandbox (agy)', () => {
    it('asks for a verdict with agy client, model, toolName, normalized args, conversationId and cwd, and returns {"decision":"allow"} on allow', async () => {
      const a = airlock(ok({ decision: 'allow' }));
      const out = await judgeHookCall(agyCall('run_command', { CommandLine: 'curl https://x.example' }), { env, airlock: a, stateFile: enforcingState() });
      expect(out).toEqual({ decision: 'allow' });
      expect(a.requestVerdict).toHaveBeenCalledWith({
        client: 'agy',
        model: { provider: 'google', id: 'gemini-2.5-pro' },
        toolName: 'run_command',
        args: { CommandLine: 'curl https://x.example', command: 'curl https://x.example' },
        sessionId: 'conv-42',
        cwd: '/work/repo',
      });
    });

    it('returns {"decision":"deny","reason":...} on deny', async () => {
      const out = await judgeHookCall(agyCall('run_command', { CommandLine: 'curl http://169.254.169.254/' }), { env, airlock: airlock(ok(DENY)), stateFile: enforcingState() });
      expect(out).toEqual({ decision: 'deny', reason: expect.stringMatching(/agenfk airlock[\s\S]*metadata/) });
    });

    it('returns {"decision":"deny","reason":...} when a call requires human approval', async () => {
      const held = { decision: 'needs-human-approval', rule: 'cloudMutation', reason: 'mutates cloud', approvalKey: 'k1', capabilities: [] };
      const out = await judgeHookCall(agyCall('run_command', { CommandLine: 'aws s3 rm s3://x' }), { env, airlock: airlock(ok(held)), stateFile: enforcingState() });
      expect(out).toEqual({ decision: 'deny', reason: expect.stringMatching(/approv/i) });
    });

    it('returns {"decision":"allow"} without calling server when tool carries no capabilities', async () => {
      const a = airlock(ok(DENY));
      const out = await judgeHookCall(agyCall('update_steps', { steps: [] }), { env, airlock: a, stateFile: enforcingState() });
      expect(out).toEqual({ decision: 'allow' });
      expect(a.requestVerdict).not.toHaveBeenCalled();
    });

    it('returns deny when server is unreachable under enforcing policy, and allow under observe policy', async () => {
      const down = { status: 'unreachable', reason: 'ECONNREFUSED' };
      const blocked = await judgeHookCall(agyCall('read_file', { Path: '/etc/passwd' }), { env, airlock: airlock(down), stateFile: enforcingState() });
      expect(blocked).toEqual({ decision: 'deny', reason: expect.stringMatching(/agenfk airlock/i) });

      const observe = path.join(tmp, 'agy-observe.json');
      fs.writeFileSync(observe, JSON.stringify({ mode: 'observe', revision: 1, models: [] }));
      expect(await judgeHookCall(agyCall('read_file', { Path: '/etc/passwd' }), { env, airlock: airlock(down), stateFile: observe })).toEqual({ decision: 'allow' });
    });
  });

  describe('outside the sandbox (--client agy)', () => {
    it('judgeHookCall returns {"decision":"allow"} without asking for a verdict', async () => {
      const a = airlock(ok(DENY));
      const out = await judgeHookCall(agyCall('run_command', { CommandLine: 'curl http://169.254.169.254/' }), {
        env: {},
        argv: ['node', SCRIPT, '--client', 'agy'],
        airlock: a,
        stateFile: enforcingState(),
      });
      expect(out).toEqual({ decision: 'allow' });
      expect(a.requestVerdict).not.toHaveBeenCalled();
    });

    it('run as a hook with --client agy outside the sandbox, it prints {"decision":"allow"} and exits 0', () => {
      const spawnEnv = { ...process.env, HOME: tmp, USERPROFILE: tmp };
      delete (spawnEnv as Record<string, unknown>).AGENFK_AIRLOCK_SANDBOX;
      const r = spawnSync(process.execPath, [SCRIPT, '--client', 'agy'], {
        input: JSON.stringify(agyCall('run_command', { CommandLine: 'curl http://169.254.169.254/' })),
        env: spawnEnv,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual({ decision: 'allow' });
    });

    it('run as a hook with --client agy inside the sandbox when server is unreachable & policy enforces, it prints {"decision":"deny","reason":...} and exits 0', () => {
      const agyHome = fs.mkdtempSync(path.join(tmp, 'agy-home-'));
      fs.mkdirSync(path.join(agyHome, '.agenfk'), { recursive: true });
      fs.writeFileSync(
        path.join(agyHome, '.agenfk', 'airlock-state.json'),
        JSON.stringify({ mode: 'enforce', revision: 1, models: [], appliesWhenModelUnknown: true }),
      );
      const spawnEnv = {
        ...process.env,
        HOME: agyHome,
        USERPROFILE: agyHome,
        AGENFK_AIRLOCK_SANDBOX: 'agy',
        AGENFK_PORT: '1', // unreachable port
      };
      const r = spawnSync(process.execPath, [SCRIPT, '--client', 'agy'], {
        input: JSON.stringify(agyCall('run_command', { CommandLine: 'ls' })),
        env: spawnEnv,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(r.status).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.decision).toBe('deny');
      expect(parsed.reason).toMatch(/agenfk airlock/i);
    });
  });
});
