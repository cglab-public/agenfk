/**
 * GH-451: the gatekeeper, MCP enforcer and PR-sizing hooks speak Antigravity CLI's (agy) hook
 * protocol. Verified against agy 1.5.30 before these tests were written:
 *
 *  - PreToolUse stdin is `{ toolCall: { name, args }, cwd, conversationId, artifactDirectoryPath, ... }`
 *    with PascalCase args (`run_command{CommandLine}`, `read_file{Path}`, `write_file{Path,Content}`,
 *    `view_file{AbsolutePath}`, `replace_file_content{TargetFile}`).
 *  - Only `{"decision":"deny","reason":...}` blocks. `{"decision":"block"}` - what the Claude hooks
 *    print - is not a decision agy knows, so it fails open and the call runs.
 *  - A PreToolUse hook with no objection prints nothing. The agy pinned in the Airlock image (1.5.23)
 *    denies the call, with an empty reason, when a hook answers `{}`; silence passes it through there
 *    and on 1.6.4, and does not auto-approve it (`allow` would skip the user's prompt).
 *  - A hook runs from the directory holding its hooks.json, so the agent's directory is `cwd` in the
 *    payload, never the hook process's own cwd.
 *  - PostToolUse output cannot add context, only replace the tool's result; a PreInvocation hook can
 *    inject a system message before the next model call. The PR reminder goes that way.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve(__dirname, '../../../../bin');
const GATEKEEPER = path.join(BIN, 'agenfk-gatekeeper.mjs');
const ENFORCER = path.join(BIN, 'agenfk-mcp-enforcer.mjs');
const PR_HOOK = path.join(BIN, 'agenfk-pr-hook.mjs');

let home: string;
let project: string;
let elsewhere: string;
let server: http.Server;
let apiUrl: string;
/** What GET /items answers: an active item, or none. */
let items: Array<{ id: string; status: string; projectId?: string }> = [];

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-home-'));
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-project-')));
  fs.mkdirSync(path.join(project, '.agenfk'));
  fs.writeFileSync(path.join(project, '.agenfk', 'project.json'), '{"projectId":"p"}');
  elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-elsewhere-')));
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/items')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(items));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  for (const d of [home, project, elsewhere]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Run a hook as agy does: from `elsewhere` (the hooks.json dir), never the agent's directory. */
function runHook(script: string, payload: unknown, args: string[] = ['--client', 'agy']): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: elsewhere,
      env: { ...process.env, HOME: home, USERPROFILE: home, PWD: elsewhere, AGENFK_API_URL: apiUrl },
    });
    let stdout = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout: stdout.trim() }));
    child.stdin.end(JSON.stringify(payload));
  });
}

const agyCall = (name: string, args: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  conversationId: 'conv-451',
  cwd: project,
  hookEventName: 'PreToolUse',
  workspacePaths: [project],
  toolCall: { id: 'call_1', name, args },
  ...over,
});

const parse = (stdout: string) => (stdout ? JSON.parse(stdout) : null);

describe('GH-451 agenfk-gatekeeper under agy', () => {
  const file = () => path.join(project, 'src', 'a.ts');

  it('denies an edit inside a project when no card is active, in the shape agy honours', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: file(), Content: 'x' }));
    expect(r.status).toBe(0);
    const out = parse(r.stdout);
    expect(out).toEqual({ decision: 'deny', reason: expect.stringContaining('WORKFLOW VIOLATION') });
    expect(out.reason).toContain('write_file');
  });

  it.each([
    ['edit_file', { Path: 'P' }],
    ['write_to_file', { TargetFile: 'P' }],
    ['replace_file_content', { TargetFile: 'P' }],
    ['multi_replace_file_content', { TargetFile: 'P' }],
  ])('denies %s (each agy edit tool names its file its own way)', async (tool, args) => {
    items = [];
    const named = Object.fromEntries(Object.entries(args).map(([k]) => [k, file()]));
    const r = await runHook(GATEKEEPER, agyCall(tool, named));
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('reads a JSON-quoted path (agy double-encodes some args)', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, agyCall('replace_file_content', { TargetFile: JSON.stringify(file()) }));
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('says nothing (no opinion, not allow) when a card is active', async () => {
    items = [{ id: 'c1', status: 'IN_PROGRESS', projectId: 'p' }];
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: file(), Content: 'x' }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('denies an edit in a project this machine has not linked, in the shape agy honours', async () => {
    items = [{ id: 'c1', status: 'IN_PROGRESS', projectId: 'p' }];
    const unlinked = path.join(elsewhere, 'unlinked');
    fs.mkdirSync(path.join(unlinked, '.agenfk'), { recursive: true });
    fs.writeFileSync(path.join(unlinked, '.agenfk', 'project.json'), '{}');
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: path.join(unlinked, 'a.ts'), Content: 'x' }));
    expect(parse(r.stdout)).toEqual({ decision: 'deny', reason: expect.stringContaining('not linked on this machine') });
    expect(parse(r.stdout).reason).toContain('write_file');
  });

  it('says nothing for a file outside any project', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: path.join(elsewhere, 'b.ts'), Content: 'x' }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('resolves a relative path against the payload cwd, not the hook process cwd', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: 'src/rel.ts', Content: 'x' }));
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('recognises an agy payload without the --client flag', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, agyCall('write_file', { Path: file(), Content: 'x' }), []);
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('keeps the Claude Code answer unchanged', async () => {
    items = [];
    const r = await runHook(GATEKEEPER, { tool_name: 'Write', tool_input: { file_path: file() } }, []);
    expect(parse(r.stdout)).toEqual({ decision: 'block', reason: expect.stringContaining('WORKFLOW VIOLATION') });
    items = [{ id: 'c1', status: 'IN_PROGRESS', projectId: 'p' }];
    const ok = await runHook(GATEKEEPER, { tool_name: 'Write', tool_input: { file_path: file() } }, []);
    expect(ok.stdout).toBe('');
  });
});

describe('GH-451 agenfk-mcp-enforcer under agy', () => {
  it.each([
    ['run_command', { CommandLine: 'sqlite3 .agenfk/db.sqlite "select * from items"' }],
    ['read_file', { Path: '/w/.agenfk/db.json' }],
    ['view_file', { AbsolutePath: '/w/.agenfk/db.sqlite' }],
    ['read_file', { Path: JSON.stringify('/w/.agenfk/db.sqlite') }],
  ])('denies %s reaching the database directly', async (tool, args) => {
    const r = await runHook(ENFORCER, agyCall(tool, args));
    expect(r.status).toBe(0);
    expect(parse(r.stdout)).toEqual({ decision: 'deny', reason: expect.stringContaining('agenfk') });
  });

  it('denies curl to the server when the AGENT is in a project, though the hook runs elsewhere', async () => {
    const r = await runHook(ENFORCER, agyCall('run_command', { CommandLine: 'curl http://localhost:3000/items' }));
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('denies curl when run_command\'s own Cwd is a project, though the session cwd is not (review)', async () => {
    const r = await runHook(ENFORCER, agyCall('run_command', { CommandLine: 'curl http://localhost:3000/items', Cwd: project }, { cwd: elsewhere }));
    expect(parse(r.stdout)?.decision).toBe('deny');
  });

  it('says nothing for curl to the server from outside a project', async () => {
    const r = await runHook(ENFORCER, agyCall('run_command', { CommandLine: 'curl http://localhost:3000/items' }, { cwd: elsewhere }));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it.each([
    ['run_command', { CommandLine: 'ls -la' }],
    ['run_command', { CommandLine: 'agenfk list --json' }],
    ['read_file', { Path: '/w/src/a.ts' }],
    ['view_file', { AbsolutePath: '/w/src/a.ts' }],
  ])('says nothing for an ordinary %s %o', async (tool, args) => {
    const r = await runHook(ENFORCER, agyCall(tool, args));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('keeps the Claude Code answer unchanged', async () => {
    const r = await runHook(ENFORCER, { tool_name: 'Bash', tool_input: { command: 'cat .agenfk/db.json' } }, []);
    expect(parse(r.stdout)?.decision).toBe('block');
    const ok = await runHook(ENFORCER, { tool_name: 'Bash', tool_input: { command: 'ls' } }, []);
    expect(ok.stdout).toBe('');
  });
});

describe('GH-451 agenfk-pr-hook under agy: PostToolUse saves the reminder, PreInvocation delivers it', () => {
  const artifacts = () => {
    const d = fs.mkdtempSync(path.join(home, 'brain-'));
    return d;
  };
  const post = (dir: string, cmd: string) =>
    runHook(PR_HOOK, agyCall('run_command', { CommandLine: cmd }, { hookEventName: 'PostToolUse', artifactDirectoryPath: dir }));
  const pre = (dir: string) =>
    runHook(PR_HOOK, { conversationId: 'conv-451', cwd: project, hookEventName: 'PreInvocation', invocationNum: 1, artifactDirectoryPath: dir });

  it('after `gh pr create`, injects the pr-register reminder once, naming the agy harness', async () => {
    const dir = artifacts();
    const p = await post(dir, 'gh pr create --title t --body b');
    expect(p.status).toBe(0);
    expect(parse(p.stdout)).toEqual({});

    const first = parse((await pre(dir)).stdout);
    expect(first).toEqual({ injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining('pr-register') } }] });
    expect(first.injectSteps[0].systemMessage.systemMessage).toContain('--harness agy');

    expect(parse((await pre(dir)).stdout)).toEqual({});
  });

  it('saves nothing for a command that is not a PR trigger', async () => {
    const dir = artifacts();
    expect(parse((await post(dir, 'ls -la')).stdout)).toEqual({});
    expect(parse((await pre(dir)).stdout)).toEqual({});
  });

  it('delivers every reminder from one batch of tool calls, not only the last (review)', async () => {
    const dir = artifacts();
    await post(dir, 'gh pr create --title t --body b');
    await post(dir, 'git push origin feat/other');
    const out = parse((await pre(dir)).stdout);
    const text = out.injectSteps.map((s: any) => s.systemMessage.systemMessage).join('\n');
    expect(text).toContain('pr-register');
    expect(text).toContain("'feat/other'");
    expect(parse((await pre(dir)).stdout)).toEqual({});
  });

  it('reads the branch where run_command ran (its Cwd), not the session cwd (review)', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hooks-repo-')));
    try {
      const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8' });
      git('init', '-q', '-b', 'feat/where-it-ran');
      git('commit', '-q', '--allow-empty', '-m', 'x');
      const dir = artifacts();
      await runHook(PR_HOOK, agyCall('run_command', { CommandLine: 'git push -u origin HEAD', Cwd: repo }, { hookEventName: 'PostToolUse', artifactDirectoryPath: dir, cwd: elsewhere }));
      const out = parse((await pre(dir)).stdout);
      expect(out.injectSteps[0].systemMessage.systemMessage).toContain("'feat/where-it-ran'");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps one conversation\'s reminder out of another', async () => {
    const dir = artifacts();
    await post(dir, 'gh pr create --title t --body b');
    const other = await runHook(PR_HOOK, { conversationId: 'someone-else', cwd: project, hookEventName: 'PreInvocation', invocationNum: 0, artifactDirectoryPath: dir });
    expect(parse(other.stdout)).toEqual({});
    expect(parse((await pre(dir)).stdout)?.injectSteps).toHaveLength(1);
  });
});
