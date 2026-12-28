/**
 * GH-432 (77fc7a0d): `agenfk airlock --require-enforce <client>`. The session runs
 * enforced though the org observes, or it does not start: exit 125 and one line of JSON
 * with the reason, before the client (so before any model call).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { airlockMarkerRequiresEnforce, normalizeAirlockPolicy, verifyAirlockSessionMarker } from '@agenfk/core';
import { runAirlockLaunch, AirlockLaunchError, type LaunchDeps, type LaunchOptions } from '../airlock/launch';
import { runAirlockExec, type ExecDeps } from '../airlock/exec';
import { registerAirlockCommands, clientArgsOf } from '../commands/airlock';
import type { SandboxSpec } from '../airlock/spec';

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const TOKEN = 'airlock-report-token-0123456789abcdef';
const CAPS = ['sandboxed-commands', 'machine-image', 'require-enforce'];
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const policy = (mode: string) => normalizeAirlockPolicy({ mode, hosts: { allow: ['api.github.com'], deny: [] } });
const view = (over: Record<string, unknown> = {}) => ({ effective: policy('observe'), source: 'hub', revision: 3, hub: {}, local: null, capabilities: CAPS, ...over });

function deps(over: Partial<LaunchDeps> = {}) {
  const runtime = {
    id: 'fake',
    check: vi.fn(async () => ({ ok: true as const, warnings: [] })),
    launch: vi.fn(async (_s: SandboxSpec) => ({ pid: 9, kill: vi.fn(() => true), exited: Promise.resolve({ code: 0, signal: null }) })),
    dispose: vi.fn(async () => undefined),
  };
  const log: string[] = [];
  const d = {
    fetchPolicy: vi.fn(async () => view()),
    runtime,
    reportToken: () => TOKEN,
    startRelay: vi.fn(async (_o: any) => ({ host: '127.0.0.1', port: 47001, close: vi.fn(async () => undefined) })),
    env: { OPENAI_API_KEY: 'sk-fake' }, home: '/home/u', cwd: '/work/repo', tmpDir: '/tmp/t', apiUrl: 'http://localhost:3123',
    readJson: () => null, exists: () => false, runtimePackageDir: '/home/u/.agenfk/smolvm/1', installDirs: [],
    log: (m: string) => { log.push(m); }, warn: vi.fn(), onSignal: vi.fn(() => () => undefined),
    listDir: () => [], realpath: (p: string) => p, isDirectory: () => false, platform: 'darwin', ensurePrivateDir: vi.fn(),
    agenfkVersion: () => '2.2.0', projectId: () => 'p-1', ...over,
  } as unknown as LaunchDeps;
  return { d, runtime, log, startRelay: (d as any).startRelay as ReturnType<typeof vi.fn> };
}
const launch = (d: LaunchDeps, opts: Partial<LaunchOptions> = {}) => runAirlockLaunch('pi', ['--model', 'openai/x'], { keyEnv: [], requireEnforce: true, ...opts }, d);

describePosix('a launch that requires enforce, the org observing', () => {
  it('runs enforced: its machine\'s network, its marker, and it says why', async () => {
    const t = deps();
    expect(await launch(t.d)).toBe(0);
    const spec = t.runtime.launch.mock.calls[0][0];
    expect(spec.network.mode).toBe('enforce');
    expect(spec.requireEnforce).toBe(true);
    const relay = t.startRelay.mock.calls[0][0];
    expect(relay.requireMarker).toBe(true);
    expect(airlockMarkerRequiresEnforce(verifyAirlockSessionMarker(TOKEN, relay.marker())!)).toBe(true);
    expect(t.log.join('\n')).toMatch(/policy enforce, required by this launch \(the organization's is observe\)/);
  });

  it('without the flag it observes, as before', async () => {
    const t = deps();
    await launch(t.d, { requireEnforce: undefined });
    const spec = t.runtime.launch.mock.calls[0][0];
    expect(spec.network.mode).toBe('observe');
    expect(spec.requireEnforce).toBeUndefined();
    expect(airlockMarkerRequiresEnforce(verifyAirlockSessionMarker(TOKEN, t.startRelay.mock.calls[0][0].marker())!)).toBe(false);
  });

  it('stays enforced when the policy is read again while it runs', async () => {
    const seen: string[] = [];
    let end: (e: { code: number; signal: null }) => void = () => undefined;
    const t = deps({ policyPollMs: 5 });
    (t.runtime as any).launch = vi.fn(async () => ({ pid: 9, kill: vi.fn(() => true), exited: new Promise((r) => { end = r; }) }));
    (t.runtime as any).updateNetwork = vi.fn(async (_w: string, next: () => Promise<SandboxSpec | null>) => {
      seen.push(String((await next())?.network.mode));
      if (seen.length === 2) end({ code: 0, signal: null });
      return 'unchanged';
    });
    await launch(t.d);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(new Set(seen)).toEqual(new Set(['enforce']));
  });
});

describePosix('the org turns its policy off while the session runs', () => {
  it.each([[true, 'enforce'], [undefined, null]])('requireEnforce %s: the machine is handed %s', async (requireEnforce, expected) => {
    let end: (e: { code: number; signal: null }) => void = () => undefined;
    let reads = 0;
    const seen: unknown[] = [];
    const t = deps({ policyPollMs: 5, fetchPolicy: vi.fn(async () => (reads++ ? view({ effective: policy('off') }) : view()) as any) });
    (t.runtime as any).launch = vi.fn(async () => ({ pid: 9, kill: vi.fn(() => true), exited: new Promise((r) => { end = r; }) }));
    (t.runtime as any).updateNetwork = vi.fn(async (_w: string, next: () => Promise<SandboxSpec | null>) => {
      seen.push((await next())?.network.mode ?? null);
      end({ code: 0, signal: null });
      return 'unchanged';
    });
    await launch(t.d, { requireEnforce });
    expect(seen[0]).toBe(expected);
  });
});

describePosix('the project\'s override enforces while the org observes', () => {
  it('the launch is enforced without the flag, and says why; the org\'s own enforce needs no saying', async () => {
    const stored = (mode: string) => ({ policy: policy(mode), revision: 3 });
    const project = deps({ fetchPolicy: vi.fn(async () => view({ effective: policy('enforce'), hub: stored('observe') }) as any) });
    await launch(project.d, { requireEnforce: undefined });
    expect(project.runtime.launch.mock.calls[0][0]).toMatchObject({ network: { mode: 'enforce' } });
    expect(project.log.join('\n')).toMatch(/policy enforce, set for this project \(the organization's is observe\)/);
    const org = deps({ fetchPolicy: vi.fn(async () => view({ effective: policy('enforce'), hub: stored('enforce') }) as any) });
    await launch(org.d, { requireEnforce: undefined });
    expect(org.log.join('\n')).not.toMatch(/set for this project/);
  });
});

describePosix('it refuses to start, with a reason a script can read', () => {
  const refused = async (over: Partial<LaunchDeps>, opts: Partial<LaunchOptions> = {}) => {
    const t = deps(over);
    const e = await launch(t.d, opts).then(() => null, (x) => x);
    expect(t.runtime.launch).not.toHaveBeenCalled();
    expect(e).toBeInstanceOf(AirlockLaunchError);
    return (e as AirlockLaunchError).reason;
  };
  const answers = (v: unknown) => ({ fetchPolicy: vi.fn(async () => v as any) });
  const synced = (readonlySync: Record<string, unknown>) => answers(view({ readonlySync }));

  it('no-server: nothing answers', async () => {
    expect(await refused({ fetchPolicy: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) })).toBe('no-server');
  });
  it('no-server: only the synced rules answer, and nothing would judge the tool calls', async () => {
    expect(await refused(answers(view({ capabilities: undefined, readonlySync: { checkedAt: ago(0) } })))).toBe('no-server');
  });
  it('server-too-old: a server that cannot hold one launch to enforce', async () => {
    expect(await refused(answers(view({ capabilities: ['sandboxed-commands', 'machine-image'] })))).toBe('server-too-old');
  });
  it('no-policy and policy-off are told apart', async () => {
    expect(await refused(answers(view({ effective: policy('off'), hub: null, local: null, source: 'local' })))).toBe('no-policy');
    expect(await refused(answers(view({ effective: policy('off') })))).toBe('policy-off');
  });
  it('policy-too-old: synced rules last checked over 24 hours ago, or at no known time', async () => {
    expect(await refused(synced({ checkedAt: ago(25) }))).toBe('policy-too-old');
    expect(await refused(synced({ syncedAt: ago(25) }))).toBe('policy-too-old');
    expect(await refused(synced({}))).toBe('policy-too-old');
    expect(await refused(synced({ checkedAt: ago(3) }), { maxPolicyAgeHours: 2 })).toBe('policy-too-old');
  });
  it('sandbox-unavailable: no runtime here, or its machine does not start', async () => {
    const t = deps();
    (t.runtime as any).check = vi.fn(async () => ({ ok: false, reason: 'no /dev/kvm' }));
    expect((await launch(t.d).catch((e) => e)).reason).toBe('sandbox-unavailable');
    const u = deps();
    (u.runtime as any).launch = vi.fn(async () => { throw new Error('agent did not become ready'); });
    const e = await launch(u.d).catch((x) => x);
    expect(e.reason).toBe('sandbox-unavailable');
    expect(e.message).toContain('agent did not become ready');
  });

  it('rules checked within the limit start, and a server with the hub\'s own rules has no age limit', async () => {
    for (const v of [view({ readonlySync: { checkedAt: ago(23), syncedAt: ago(500) } }), view()]) {
      expect(await launch(deps(answers(v)).d)).toBe(0);
    }
    expect(await launch(deps(synced({ checkedAt: ago(30) })).d, { maxPolicyAgeHours: 48 })).toBe(0);
  });
});

describe('the command line', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  const run = async (argv: string[], fail?: Error) => {
    const launched = vi.fn(async () => { if (fail) throw fail; return 0; });
    const exit = vi.fn();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerAirlockCommands(program, { launch: launched, exit });
    await program.parseAsync(['node', 'agenfk', 'airlock', ...argv]);
    return { launched, exit, lines: err.mock.calls.map((c) => String(c[0])) };
  };

  it('reads the flag and the age limit before the client\'s name; after it they are the client\'s', async () => {
    const a = await run(['--require-enforce', '--max-policy-age', '6', '--key-env', 'K', 'agy', '-p', 'hi']);
    expect(a.launched).toHaveBeenCalledWith('agy', ['-p', 'hi'], { keyEnv: ['K'], requireEnforce: true, maxPolicyAgeHours: 6 });
    const b = await run(['agy', '--require-enforce']);
    expect(b.launched).toHaveBeenCalledWith('agy', ['--require-enforce'], { keyEnv: [] });
  });

  it.each(['0', '-1', 'soon', ''])('refuses an age limit of "%s"', (v) => {
    expect(() => clientArgsOf(['node', 'agenfk', 'airlock', '--require-enforce', `--max-policy-age=${v}`, 'agy'], 'agy')).toThrow(/--max-policy-age/);
  });

  it('a refusal exits 125 and ends with one line of JSON', async () => {
    const r = await run(['--require-enforce', 'agy'], new AirlockLaunchError('The rules are old.', 'policy-too-old'));
    expect(r.exit).toHaveBeenCalledWith(125);
    expect(JSON.parse(r.lines.at(-1)!)).toEqual({ airlock: 'refused', reason: 'policy-too-old', message: 'The rules are old.' });
  });

  it('a refusal with no reason of its own, a bad option included, is launch-refused', async () => {
    expect(JSON.parse((await run(['--require-enforce', 'agy'], new Error('boom'))).lines.at(-1)!).reason).toBe('launch-refused');
    const bad = await run(['--require-enforce', '--max-policy-age', 'soon', 'agy']);
    expect(bad.exit).toHaveBeenCalledWith(125);
    expect(JSON.parse(bad.lines.at(-1)!).reason).toBe('launch-refused');
  });

  it('without the flag a refusal exits 1 with text only, as before', async () => {
    const r = await run(['agy'], new AirlockLaunchError('The policy is off.', 'policy-off'));
    expect(r.exit).toHaveBeenCalledWith(1);
    expect(r.lines.join('\n')).not.toContain('"airlock"');
  });

  it('exec takes the flag too', async () => {
    const exec = vi.fn(async () => 0);
    const program = new Command();
    registerAirlockCommands(program, { exec, exit: vi.fn() });
    await program.parseAsync(['node', 'agenfk', 'airlock', 'exec', '--require-enforce', '--cwd', '/w', '--', 'npm test']);
    expect(exec).toHaveBeenCalledWith('npm test', expect.objectContaining({ cwd: '/w', requireEnforce: true }));
  });
});

describePosix('exec --require-enforce, the org observing', () => {
  const run = async (requireEnforce?: boolean) => {
    const t = deps();
    await runAirlockExec('npm test', { cwd: '/work/repo', requireEnforce }, { ...t.d, error: vi.fn(), env: {} } as unknown as ExecDeps);
    return t.runtime.launch.mock.calls[0][0];
  };
  it('runs the command in an enforced sandbox; without the flag it observes', async () => {
    expect(await run(true)).toMatchObject({ requireEnforce: true, network: { mode: 'enforce' } });
    expect((await run()).network.mode).toBe('observe');
  });
});
