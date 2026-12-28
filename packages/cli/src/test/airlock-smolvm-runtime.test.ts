/**
 * CGLAB-696 task 1: the smolvm Airlock runtime. One persistent machine per
 * workspace (the folder Airlock is launched from), started for a session and
 * stopped when the last one leaves. The guest sees only what is mounted: the
 * workspace and the client's state, at their host paths; what the spec keeps
 * unwritable inside them is bound read-only in the guest, and what it keeps
 * unreadable is hidden. Tested with a fake smolvm CLI; the last block runs the
 * real one where it is installed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import http from 'http';
import net from 'net';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizeAirlockPolicy } from '@agenfk/core';
import { buildSandboxSpec, type SandboxSession, type SandboxSpec } from '../airlock/spec';
import { vmTestBase } from './helpers/vmTestBase';
import type { ProxyDecision } from '../airlock/runtime';
import { allowListArgs, EgressService, GATEWAY, networkKey, resolverTokenOf, type Route } from '../airlock/egress';
import {
  SmolvmRuntime,
  SMOLVM_VERSION,
  loopbackRouteScript,
  machineNameOf,
  guestPlanOf,
  guestSetupScript,
  runAirlockReset,
  platformBindLines,
  platformInstallOf,
  PLATFORM_INSTALL_SCRIPT,
  CONTAINED_INSTALL,
  KILL_INSTALL_CGROUP,
  INSTALL_TIMEOUT,
  LOCK_TIMEOUT_MS,
  GUEST_PLATFORM_ROOT,
  COMMAND_IN_NAMESPACE,
  WATCHDOG,
  SESSION_LEADER,
  sessionStart,
  KILL_CGROUP,
  ROOTDIR_FN,
  DNS_RESOLVER_ADDRESS,
  DNS_UNPROTECTED_MARK,
  resolverDenyOf,
  resolverAllowOf,
  guestDnsScript,
  type EgressBroker,
  type SmolvmResult,
} from '../airlock/smolvm';

const IMAGE = 'ghcr.io/cglab-public/agenfk-airlock-base:test';

type Machine = { state: 'running' | 'stopped'; labels: Record<string, string>; image: string };

const flag = (args: string[], ...names: string[]): string | undefined => {
  for (const n of names) {
    const i = args.indexOf(n);
    if (i >= 0) return args[i + 1];
  }
  return undefined;
};

/** The smolvm CLI, as far as the runtime uses it: machines, mounts, exec, version. */
function fakeSmolvm(init: { machines?: Record<string, Machine>; version?: string; startFails?: string; missing?: boolean; stopTakesMs?: number; stopFails?: string; execFails?: (args: string[]) => string | null; execStdout?: (args: string[]) => string } = {}) {
  const machines = new Map<string, Machine>(Object.entries(init.machines ?? {}));
  const mounts = new Map<string, Array<{ source: string; target: string; readOnly: boolean }>>();
  const calls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const copied: Array<{ args: string[]; src: string; dest: string; content: string | null }> = [];
  const ok = (stdout = ''): SmolvmResult => ({ code: 0, stdout, stderr: '' });
  const fail = (stderr: string): SmolvmResult => ({ code: 1, stdout: '', stderr });
  const run = vi.fn(async (args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): Promise<SmolvmResult> => {
    if (init.missing) throw Object.assign(new Error('spawn smolvm ENOENT'), { code: 'ENOENT' });
    calls.push({ args, env: opts.env });
    if (args[0] === '--version') return ok(`smolvm ${init.version ?? SMOLVM_VERSION}\n`);
    expect(args[0]).toBe('machine');
    const name = flag(args, '--name', '-n') as string;
    const m = machines.get(name);
    switch (args[1]) {
      case 'ls':
        return ok(JSON.stringify([...machines].map(([n, v]) => ({ name: n, state: v.state, labels: v.labels, image: v.image }))));
      case 'create': {
        const labels: Record<string, string> = {};
        args.forEach((a, i) => {
          if (a === '--label') {
            const [k, ...v] = args[i + 1].split('=');
            labels[k] = v.join('=');
          }
        });
        machines.set(name, { state: 'stopped', labels, image: flag(args, '-I', '--image') as string });
        return ok();
      }
      case 'delete':
        if (!m) return fail('vm not found');
        machines.delete(name);
        return ok();
      case 'start':
        if (init.startFails) return fail(init.startFails);
        if (!m) return fail('vm not found');
        m.state = 'running';
        return ok();
      case 'stop':
        // A real stop takes a while: long enough for another session to join meanwhile.
        if (init.stopTakesMs) await new Promise((r) => setTimeout(r, init.stopTakesMs));
        if (init.stopFails) return fail(init.stopFails);
        if (m) m.state = 'stopped';
        mounts.delete(name);
        return ok();
      case 'mount':
        if (args[2] === 'ls') return ok(JSON.stringify(mounts.get(name) ?? []));
        if (args[2] === 'add') {
          const [source, target, ro] = (flag(args, '-v', '--volume') as string).split(':');
          const list = mounts.get(name) ?? [];
          if (list.some((x) => x.target === target)) return fail(`${target} already has an attached mount`);
          list.push({ source, target, readOnly: ro === 'ro' });
          mounts.set(name, list);
          return ok();
        }
        return fail('unknown mount verb');
      case 'cp': {
        // What was copied in, read now: the launcher may remove its file once copied.
        const [src, dest] = args.slice(-2);
        let content: string | null = null;
        try { content = fs.readFileSync(src, 'utf8'); } catch { /* not a file */ }
        copied.push({ args, src, dest, content });
        return ok();
      }
      case 'exec': {
        const failed = init.execFails?.(args);
        return failed ? fail(failed) : ok(init.execStdout?.(args) ?? '');
      }
      case 'update':
        if (!m) return fail('vm not found');
        if (m.state === 'running') return fail('machine must be stopped');
        return ok();
      default:
        return fail(`unknown verb ${args[1]}`);
    }
  });
  const verbs = () => calls.filter((c) => c.args[0] === 'machine').map((c) => c.args[1]);
  const execs = () => calls.filter((c) => c.args[1] === 'exec').map((c) => c.args);
  return { run, calls, machines, mounts, verbs, execs, copied };
}

// The smolvm runtime runs on macOS and Linux only (check() refuses Windows): what it does with Unix
// sockets, sh and POSIX file modes is tested there.
const describePosix = process.platform === 'win32' ? describe.skip : describe;

function fakeEgress(): EgressBroker & { ensure: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; updateNetwork: ReturnType<typeof vi.fn>; watch: ReturnType<typeof vi.fn>; addRoute: ReturnType<typeof vi.fn>; emit(d: ProxyDecision): void; unwatched: number; routes: Route[] } {
  const listeners = new Set<(d: ProxyDecision) => void>();
  // Short: route sockets are Unix socket paths.
  const sockets = fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'agenfk-rs-'));
  let n = 0;
  const broker = {
    unwatched: 0,
    routes: [] as Route[],
    routeSocket: vi.fn(() => path.join(sockets, `${n++}.sock`)),
    addRoute: vi.fn((_machine: string, route: Route) => {
      broker.routes.push(route);
      return () => { broker.routes = broker.routes.filter((r) => r !== route); };
    }),
    ensure: vi.fn(async () => ({ address: '127.0.0.1:47001', token: 'a'.repeat(64) })),
    stop: vi.fn(async () => undefined),
    updateNetwork: vi.fn(async () => undefined),
    watch: vi.fn((_machine: string, fn: (d: ProxyDecision) => void) => {
      listeners.add(fn);
      return () => { listeners.delete(fn); broker.unwatched++; };
    }),
    emit: (d: ProxyDecision) => { for (const l of listeners) l(d); },
  };
  return broker;
}

/** The host side of `smolvm machine exec` for the session: exits when told to. */
function fakeSpawn() {
  const children: Array<EventEmitter & { pid: number; kill: ReturnType<typeof vi.fn>; finish(code: number | null, signal?: string | null): void }> = [];
  const spawn = vi.fn((_file: string, _args: string[]) => {
    const child = Object.assign(new EventEmitter(), {
      pid: 5000 + children.length,
      kill: vi.fn(() => true),
      finish(code: number | null, signal: string | null = null) { child.emit('exit', code, signal); },
    });
    children.push(child);
    return child;
  });
  return { spawn, children };
}

let root: string;
let home: string;
let workspace: string;
let agentDir: string;
let stagedDir: string;
let stateDir: string;
let tmpDir: string;

function session(over: Partial<SandboxSession> = {}): SandboxSession {
  return {
    client: 'pi',
    home,
    workspace,
    tempDirs: [tmpDir],
    inferenceHosts: ['api.openai.com'],
    serverPort: 3123,
    installDirs: [path.join(home, '.agenfk-system')],
    gitDir: path.join(workspace, '.git'),
    piAgentDir: agentDir,
    ...over,
  };
}
const specOf = (over: Partial<SandboxSession> = {}): SandboxSpec =>
  buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'] } }), session(over));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(vmTestBase(), 'agenfk-smolvm-')));
  home = path.join(root, 'home');
  workspace = path.join(root, 'work', 'repo');
  agentDir = path.join(home, '.pi', 'agent');
  tmpDir = path.join(root, 'tmp');
  stagedDir = path.join(tmpDir, 'agenfk-airlock-pi-x');
  stateDir = path.join(root, 'state');
  for (const d of [
    path.join(workspace, '.agenfk'), path.join(workspace, '.git', 'hooks'), path.join(workspace, 'packages', 'a', '.agenfk'),
    path.join(workspace, 'node_modules', 'dep', '.agenfk'),
    path.join(agentDir, 'extensions'), path.join(agentDir, 'sessions'), stagedDir, path.join(home, '.ssh'),
  ]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n');
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{"fake":"not-a-key"}\n');
  fs.writeFileSync(path.join(home, '.ssh', 'id_fake'), 'fake\n');
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function runtime({ smolvm: givenSmolvm, egress: givenEgress, ...over }: Record<string, unknown> = {}) {
  const smolvm = (givenSmolvm as ReturnType<typeof fakeSmolvm>) ?? fakeSmolvm();
  const egress = (givenEgress as ReturnType<typeof fakeEgress>) ?? fakeEgress();
  const sp = fakeSpawn();
  const watchdog = { stopped: 0, start: vi.fn((_args: string[], _env?: NodeJS.ProcessEnv) => ({ stop: () => { watchdog.stopped++; } })) };
  const rt = new SmolvmRuntime({
    image: IMAGE,
    smolvm: smolvm.run,
    spawn: sp.spawn as any,
    platform: 'darwin',
    arch: 'arm64',
    kvmAccessible: () => false,
    stateDir,
    egress,
    uid: 503,
    gid: 20,
    isTTY: false,
    hostEnv: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8', OPENAI_API_KEY: 'sk-fake-not-real', PATH: '/host/bin' },
    pidAlive: (pid: number) => pid === process.pid,
    processIdentity: (pid: number) => (pid === process.pid ? 'boot-1/this' : null),
    startWatchdog: watchdog.start,
    reaperCommand: ['/usr/bin/node', '/opt/agenfk/cli.js'],
    ...over,
  });
  return { rt, smolvm, egress, sp, watchdog };
}

const cmd = () => ({ file: 'pi', args: ['--approve'], cwd: workspace });
/** Another session in the machine, alive (this process). */
function liveSession(name: string, id = 'other', network: SandboxSpec['network'] = specOf().network) {
  const sessions = path.join(stateDir, 'machines', name, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, `${id}.json`), JSON.stringify({ pid: process.pid }));
  // The network policy and file protections the machine was started under, as the session that started it records them.
  fs.writeFileSync(path.join(stateDir, 'machines', name, 'network.json'), networkKey(network));
  const plan = guestPlanOf(specOf(), workspace);
  fs.writeFileSync(path.join(stateDir, 'machines', name, 'protections.json'), JSON.stringify({ pinned: plan.pinned, writable: plan.writable, readOnly: plan.readOnly, hidden: plan.hidden }));
  fs.writeFileSync(path.join(stateDir, 'machines', name, 'injection.json'), JSON.stringify(specOf().maskedEnv.map((m) => [m.name, [...m.injectHosts].sort()]).sort()));
}
/** The mounts this session's plan makes, as `mount ls` lists them. */
const sameMounts = () => guestPlanOf(specOf(), workspace).mounts.map((m) => ({ source: m.host, target: m.guest, readOnly: false }));
const running = (name: string): Machine => ({ state: 'running', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } });
/** Let the launch's queued smolvm calls run. */
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('SmolvmRuntime.check', () => {
  it('refuses to run sessions as root: root in the guest undoes every protection (story review)', async () => {
    const r = await runtime({ uid: 0 }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/root/);
  });

  it('a missing smolvm: says how AgEnFK installs it (CGLAB-696 task 6)', async () => {
    const r = await runtime({ smolvm: fakeSmolvm({ missing: true }) }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/agenfk airlock install/);
  });

  it('refuses Windows, and says why', async () => {
    const r = await runtime({ platform: 'win32' }).rt.check();
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/Windows/);
  });

  it('refuses an Intel Mac: smolvm needs Apple Silicon', async () => {
    const r = await runtime({ arch: 'x64' }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/Apple Silicon/);
  });

  it('refuses Linux without a usable /dev/kvm, and says how to get one', async () => {
    const r = await runtime({ platform: 'linux', arch: 'x64', kvmAccessible: () => false }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/\/dev\/kvm/);
    expect((r as { reason: string }).reason).toMatch(/kvm group|virtuali[sz]ation/i);
  });

  it('accepts Linux with /dev/kvm', async () => {
    expect(await runtime({ platform: 'linux', arch: 'x64', kvmAccessible: () => true }).rt.check()).toEqual({ ok: true, warnings: [] });
  });

  it('accepts Apple Silicon with the pinned smolvm', async () => {
    expect(await runtime().rt.check()).toEqual({ ok: true, warnings: [] });
  });

  it('refuses when smolvm is not installed, and says how to install it', async () => {
    const r = await runtime({ smolvm: fakeSmolvm({ missing: true }) }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/smolvm/);
    expect((r as { reason: string }).reason).toMatch(/install/i);
  });

  it('refuses another smolvm version, naming both', async () => {
    const r = await runtime({ smolvm: fakeSmolvm({ version: '1.31.0' }) }).rt.check();
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toContain('1.31.0');
    expect((r as { reason: string }).reason).toContain(SMOLVM_VERSION);
  });

  it('names itself after smolvm and its version', () => {
    expect(runtime().rt.id).toBe(`smolvm@${SMOLVM_VERSION}`);
  });
});

describe('machineNameOf', () => {
  it('is one name per workspace folder, stable, and a valid machine name', () => {
    expect(machineNameOf('/work/a')).toBe(machineNameOf('/work/a'));
    expect(machineNameOf('/work/a')).not.toBe(machineNameOf('/work/b'));
    expect(machineNameOf('/work/a')).toMatch(/^agenfk-[0-9a-f]{16}$/);
  });
});

describePosix('the machine of a workspace', () => {
  it('is created on the first launch from the image, with mediated networking, labelled with its workspace and image', async () => {
    const { rt, smolvm, sp } = runtime();
    const launched = rt.launch(specOf(), cmd());
    await launched;
    const name = machineNameOf(workspace);
    const create = smolvm.calls.find((c) => c.args[1] === 'create')!.args;
    expect(flag(create, '--name', '-n')).toBe(name);
    expect(flag(create, '-I', '--image')).toBe(IMAGE);
    expect(create).toContain('--net');
    expect(flag(create, '--net-backend')).toBe('virtio-net');
    expect(create).toContain('--trust-host-certs');
    expect(create).toContain(`agenfk.workspace=${workspace}`);
    expect(create).toContain(`agenfk.image=${IMAGE}`);
    // An inert workload, not the image's own command: nothing runs as root before the protections.
    expect(create.slice(-2)).toEqual(['--', 'true']);
    // Never smolvm's own escape hatches.
    for (const f of ['--allow-system-mounts', '--ssh-agent', '--docker-socket', '--nested', '--use-host-proxy']) expect(create).not.toContain(f);
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('is started behind the egress interceptor, whose token goes in the environment and never on the command line', async () => {
    const { rt, smolvm, egress } = runtime();
    await rt.launch(specOf(), cmd());
    const start = smolvm.calls.find((c) => c.args[1] === 'start')!;
    expect(start.args).toContain('--mediated-egress');
    expect(flag(start.args, '--egress-interceptor')).toBe('127.0.0.1:47001');
    expect(start.env?.SMOLVM_INTERCEPTOR_TOKEN).toBe('a'.repeat(64));
    expect(start.args.join(' ')).not.toContain('a'.repeat(64));
    expect(egress.ensure).toHaveBeenCalledWith(machineNameOf(workspace), expect.objectContaining({ network: expect.any(Object) }));
  });

  it('is given the policy\'s allow list before it starts, from an empty one', async () => {
    const { rt, smolvm } = runtime();
    const spec = specOf();
    await rt.launch(spec, cmd());
    const update = smolvm.calls.find((c) => c.args[1] === 'update')!.args;
    expect(update).toEqual(['machine', 'update', '--name', machineNameOf(workspace), ...allowListArgs(spec.network)]);
    const v = smolvm.verbs();
    expect(v.indexOf('update')).toBeLessThan(v.indexOf('start'));
  });

  it('is reused when it exists with the same image: started, not created again', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'stopped', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } } } });
    await runtime({ smolvm }).rt.launch(specOf(), cmd());
    expect(smolvm.verbs()).not.toContain('create');
    expect(smolvm.verbs()).not.toContain('delete');
    expect(smolvm.verbs()).toContain('start');
  });

  it('is made again when the base image changed', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'stopped', image: 'old', labels: { 'agenfk.workspace': workspace, 'agenfk.image': 'old' } } } });
    await runtime({ smolvm }).rt.launch(specOf(), cmd());
    const v = smolvm.verbs();
    expect(v.indexOf('delete')).toBeGreaterThanOrEqual(0);
    expect(v.indexOf('delete')).toBeLessThan(v.indexOf('create'));
    expect(smolvm.machines.get(name)?.labels['agenfk.image']).toBe(IMAGE);
  });

  it('is refused when a machine of that name belongs to another workspace: nothing is started', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'stopped', image: IMAGE, labels: { 'agenfk.workspace': '/somewhere/else', 'agenfk.image': IMAGE } } } });
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/\/somewhere\/else/);
    expect(smolvm.verbs()).not.toContain('start');
    expect(smolvm.verbs()).not.toContain('delete');
    // Not this workspace's machine: the failed launch's cleanup leaves it alone.
    expect(smolvm.verbs()).not.toContain('stop');
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('is joined, not started again, while another session runs it', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'running', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } } } });
    const egress = fakeEgress();
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    const { rt, sp } = runtime({ smolvm, egress });
    await rt.launch(specOf(), cmd());
    expect(smolvm.verbs()).not.toContain('start');
    expect(egress.ensure).not.toHaveBeenCalled();
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('refuses a launch smolvm cannot start, with what smolvm said; nothing runs and nothing is left registered', async () => {
    const smolvm = fakeSmolvm({ startFails: 'Error: hypervisor refused' });
    const egress = fakeEgress();
    const { rt, sp } = runtime({ smolvm, egress });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/hypervisor refused/);
    expect(sp.spawn).not.toHaveBeenCalled();
    expect(egress.stop).toHaveBeenCalled();
    const sessions = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
    expect(fs.existsSync(sessions) ? fs.readdirSync(sessions) : []).toEqual([]);
  });
});

describePosix('guestPlanOf: what the guest sees', () => {
  const plan = (over: Partial<SandboxSession> = {}) => guestPlanOf(specOf(over), workspace);

  it('mounts the workspace and the client state read-write at their host paths, and no host temp dir', () => {
    const p = plan();
    const targets = p.mounts.map((m) => m.host);
    expect(targets).toContain(workspace);
    expect(targets).toContain(agentDir);
    expect(p.mounts.every((m) => m.guest === m.host && !m.readOnly)).toBe(true);
    // The guest has its own /tmp: the host's temp dirs are not shared.
    expect(targets).not.toContain(tmpDir);
    expect(targets.some((t) => t === '/tmp' || t === '/private/tmp')).toBe(false);
  });

  it('mounts a pi agent dir on its own though it sits in a host temp dir', () => {
    expect(plan({ piAgentDir: stagedDir }).mounts.map((m) => m.host)).toContain(stagedDir);
  });

  it('mounts a write root inside another one once, through the outer one', () => {
    const inner = path.join(workspace, 'sub');
    fs.mkdirSync(inner);
    const p = guestPlanOf({ ...specOf(), filesystem: { ...specOf().filesystem, allowWrite: [...specOf().filesystem.allowWrite, inner] } }, workspace);
    expect(p.mounts.map((m) => m.host)).not.toContain(inner);
  });

  it('never mounts the home dir or its credential stores', () => {
    const targets = plan().mounts.map((m) => m.host);
    expect(targets).not.toContain(home);
    expect(targets.some((t) => t.startsWith(path.join(home, '.ssh')))).toBe(false);
  });

  it('binds read-only what the spec keeps unwritable inside a mount: the project .agenfk, git hooks and config, pi extensions', () => {
    const ro = plan().readOnly;
    expect(ro).toContain(path.join(workspace, '.agenfk'));
    expect(ro).toContain(path.join(workspace, '.git', 'hooks'));
    expect(ro).toContain(path.join(workspace, '.git', 'config'));
    expect(ro).toContain(path.join(agentDir, 'extensions'));
  });

  it('finds the .agenfk directories below the workspace (the spec writes them as a glob), but not inside node_modules', () => {
    const ro = plan().readOnly;
    expect(ro).toContain(path.join(workspace, 'packages', 'a', '.agenfk'));
    expect(ro).not.toContain(path.join(workspace, 'node_modules', 'dep', '.agenfk'));
    expect(ro.some((p) => p.includes('*'))).toBe(false);
  });

  it('does not list protections outside every mount: nothing there is visible to bind', () => {
    const ro = plan().readOnly;
    expect(ro).not.toContain(path.join(home, '.agenfk'));
    expect(ro).not.toContain(path.join(home, '.agenfk-system'));
  });

  it('binds pi\'s launcher and installs read-only, and holds a missing settings.json with a file pi reads as empty (story review 3)', () => {
    for (const d of ['bin', 'install']) fs.mkdirSync(path.join(agentDir, d), { recursive: true });
    const p = plan();
    expect(p.readOnly).toEqual(expect.arrayContaining([path.join(agentDir, 'bin'), path.join(agentDir, 'install')]));
    expect(p.placeholders).toContainEqual({ path: path.join(agentDir, 'settings.json'), kind: 'file', content: '{}\n' });
    expect(p.readOnly).toContain(path.join(agentDir, 'settings.json'));
    expect(p.readOnly).not.toContain(path.join(agentDir, 'sessions'));
    // an existing settings.json is bound as it is
    fs.writeFileSync(path.join(agentDir, 'settings.json'), '{"packages":[]}\n');
    expect(plan().placeholders.map((h) => h.path)).not.toContain(path.join(agentDir, 'settings.json'));
    expect(plan().readOnly).toContain(path.join(agentDir, 'settings.json'));
  });

  it('binds the project\'s client config that is there read-only, leaving .pi itself writable for pi\'s lock (fix review 3)', () => {
    const files = ['opencode.json', 'opencode.jsonc', '.pi/settings.json'].map((f) => path.join(workspace, f));
    const dirs = ['.opencode', '.pi/extensions'].map((d) => path.join(workspace, d));
    // missing: nothing planted (a placeholder would show in git, like a missing .mcp.json)
    const before = plan();
    for (const p of [...files, ...dirs]) expect(before.placeholders.map((h) => h.path)).not.toContain(p);
    for (const d of dirs) fs.mkdirSync(d, { recursive: true });
    for (const f of files) fs.writeFileSync(f, '{}');
    const after = plan();
    expect(after.readOnly).toEqual(expect.arrayContaining([...files, ...dirs]));
    expect(after.readOnly).not.toContain(path.join(workspace, '.pi'));
  });

  it('hides what the spec keeps unreadable inside a mount: pi\'s auth.json', () => {
    expect(plan().hidden).toEqual([{ path: path.join(agentDir, 'auth.json'), kind: 'file' }]);
  });

  it('holds the git paths that do not exist yet with placeholders git accepts, so none can be planted', () => {
    const ph = plan().placeholders;
    const git = path.join(workspace, '.git');
    expect(ph).toContainEqual({ path: path.join(git, 'commondir'), kind: 'file', content: '.\n' });
    expect(ph).toContainEqual({ path: path.join(git, 'config.worktree'), kind: 'file', content: '' });
    expect(ph).toContainEqual({ path: path.join(git, 'modules'), kind: 'dir' });
    expect(ph).toContainEqual({ path: path.join(git, 'worktrees'), kind: 'dir' });
    // Each placeholder is bound read-only too.
    for (const p of ph) expect(plan().readOnly).toContain(p.path);
  });

  it('leaves a git path that exists alone: no placeholder over a real worktrees dir', () => {
    fs.mkdirSync(path.join(workspace, '.git', 'worktrees'));
    expect(plan().placeholders.map((p) => p.path)).not.toContain(path.join(workspace, '.git', 'worktrees'));
    expect(plan().readOnly).toContain(path.join(workspace, '.git', 'worktrees'));
  });
});

describePosix('a session in the machine', () => {
  it('joins a machine holding exactly its own mounts without mounting anything again', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    await runtime({ smolvm }).rt.launch(specOf(), cmd());
    expect(smolvm.calls.filter((c) => c.args[1] === 'mount' && c.args[2] === 'add')).toEqual([]);
  });

  it('attaches the mounts a machine it starts does not hold yet', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    const added = smolvm.calls.filter((c) => c.args[1] === 'mount' && c.args[2] === 'add').map((c) => flag(c.args, '-v', '--volume'));
    expect(added.sort()).toEqual(sameMounts().map((m) => `${m.source}:${m.target}`).sort());
  });

  it('applies the protections as root in the guest before the session starts', async () => {
    const { rt, smolvm, sp } = runtime();
    await rt.launch(specOf(), cmd());
    const setup = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root');
    expect(setup).toBeTruthy();
    const script = setup!.args.join(' ');
    expect(script).toContain(path.join(workspace, '.git', 'hooks'));
    expect(script).toContain(path.join(agentDir, 'auth.json'));
    expect(script).toMatch(/remount,bind,ro/);
    // The setup ran before the session was spawned.
    expect(smolvm.run.mock.invocationCallOrder[smolvm.calls.indexOf(setup!)]).toBeLessThan(sp.spawn.mock.invocationCallOrder[0]);
  });

  it('creates the git placeholders on the host for the session and removes them when it ends', async () => {
    const { rt, sp } = runtime();
    const commondir = path.join(workspace, '.git', 'commondir');
    const launched = await rt.launch(specOf(), cmd());
    expect(fs.readFileSync(commondir, 'utf8')).toBe('.\n');
    expect(fs.statSync(path.join(workspace, '.git', 'worktrees')).isDirectory()).toBe(true);
    sp.children[0].finish(0);
    await launched.exited;
    expect(fs.existsSync(commondir)).toBe(false);
    expect(fs.existsSync(path.join(workspace, '.git', 'worktrees'))).toBe(false);
  });

  it('runs the command as the host user, in its folder, with the spec\'s env and nothing else of the host\'s but the terminal\'s', async () => {
    const { rt, sp } = runtime();
    const spec = specOf();
    await rt.launch(spec, cmd());
    const [file, args] = sp.spawn.mock.calls[0] as unknown as [string, string[]];
    expect(file).toMatch(/smolvm$/);
    expect(args.slice(0, 2)).toEqual(['machine', 'exec']);
    expect(flag(args, '--name')).toBe(machineNameOf(workspace));
    expect(flag(args, '-u', '--user')).toBe('503:20');
    expect(flag(args, '-w', '--workdir')).toBe(workspace);
    expect(args).toContain('-i');
    const env = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
    for (const [k, v] of Object.entries(spec.env)) expect(env).toContain(`${k}=${v}`);
    expect(env).toContain(`HOME=${home}`);
    expect(env).toContain('TMPDIR=/tmp');
    expect(env).toContain('TERM=xterm-256color');
    expect(env).toContain('LANG=en_US.UTF-8');
    expect(env.some((e) => e.startsWith('OPENAI_API_KEY='))).toBe(false);
    expect(env.some((e) => e.startsWith('PATH='))).toBe(false);
    const tail = args.slice(args.indexOf('--') + 1);
    // GH-371: the leader starts in a session of its own, which the host exec waits for.
    expect(tail.slice(0, 3)).toEqual(['sh', '-c', sessionStart(false)]);
    expect(tail.slice(-2)).toEqual(['pi', '--approve']);
  });

  it('gives the session a terminal only when there is one', async () => {
    const noTty = runtime();
    const first = await noTty.rt.launch(specOf(), cmd());
    expect((noTty.sp.spawn.mock.calls[0] as unknown as [string, string[]])[1]).not.toContain('-t');
    noTty.sp.children[0].finish(0);
    await first.exited;
    const tty = runtime({ isTTY: true });
    await tty.rt.launch(specOf(), cmd());
    const args = (tty.sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args).toContain('-t');
    // The session leader keeps (or takes) the terminal, so Ctrl-C reaches the agent (GH-371).
    expect(args.slice(args.indexOf('--') + 1).slice(0, 3)).toEqual(['sh', '-c', sessionStart(true)]);
  });

  it('exits with the command\'s exit code', async () => {
    const { rt, sp } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    sp.children[0].finish(7);
    expect(await launched.exited).toEqual({ code: 7, signal: null });
  });

  it('signals the command\'s process group inside the guest: signalling the host side alone leaves it running', async () => {
    const { rt, smolvm } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    expect(launched.kill('SIGTERM')).toBe(true);
    await settle();
    const kill = smolvm.execs().find((a) => a.join(' ').includes('kill -TERM'));
    expect(kill).toBeTruthy();
    expect(flag(kill!, '-u', '--user')).toBe('503:20');
  });

  it('SIGKILL also ends the session\'s cgroup as root: the session\'s own pid file cannot steer it away (review 01a193dc-38d2)', async () => {
    const { rt, smolvm, sp } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    const before = smolvm.execs().filter((a) => a.join(' ').includes('cgroup.kill')).length;
    expect(launched.kill('SIGKILL')).toBe(true);
    await settle();
    const ends = smolvm.execs().filter((a) => a.join(' ').includes('cgroup.kill'));
    expect(ends.length).toBe(before + 1);
    expect(flag(ends.at(-1)!, '-u')).toBe('root');
    expect(ends.at(-1)!.join(' ')).toContain(`/sys/fs/cgroup/agenfk/${id}`);
  });

  // Story review 2 (LIFE-1): a process can leave its process group (setsid), never its cgroup.
  it('contains the session in a cgroup of its own: root moves its leader in, and the leader waits for that before it runs anything', async () => {
    const { rt, smolvm, sp } = runtime();
    await rt.launch(specOf(), cmd());
    const args = sp.spawn.mock.calls[0][1] as string[];
    const id = path.basename(args.find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    const move = smolvm.execs().find((a) => flag(a, '-u') === 'root' && a.join(' ').includes('cgroup.procs'));
    expect(move?.join(' ')).toContain(`/sys/fs/cgroup/agenfk/${id}`);
    expect(args.join(' ')).toContain('/proc/self/cgroup');
  });

  it('refuses to run a session it cannot contain', async () => {
    let children: ReturnType<typeof fakeSpawn>['children'] = [];
    const smolvm = fakeSmolvm({ execFails: (a) => {
      // The guest's kill ends the session's exec, as smolvm's does.
      if (a.join(' ').includes('kill -KILL')) children[0]?.finish(137);
      return a.join(' ').includes('cgroup.procs') ? 'no cgroup' : null;
    } });
    const { rt, sp } = runtime({ smolvm });
    children = sp.children;
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/cgroup/);
    // What started is ended: it never got past waiting.
    expect(smolvm.execs().some((a) => a.join(' ').includes('kill -KILL'))).toBe(true);
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  // GH-371: a session exec that ended before root moved its leader made that move die with smolvm's
  // "connection closed" (the release had stopped the machine): what happened is said instead.
  it('says the session ended before it was contained when its exec is gone before the move (GH-371)', async () => {
    let children: ReturnType<typeof fakeSpawn>['children'] = [];
    const smolvm = fakeSmolvm({ execFails: (a) => {
      if (!a.join(' ').includes('cgroup.procs')) return null;
      children[0]?.finish(1);
      return 'Error: io operation failed: connection closed';
    } });
    const { rt, sp, watchdog } = runtime({ smolvm });
    children = sp.children;
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/session ended in the machine before it was put in a cgroup of its own \(exit 1\), so it may not have been contained; smolvm said: Error: io operation failed: connection closed/);
    // Released all the same: its cgroup ended, the machine stopped, the watchdog no longer needed.
    expect(smolvm.execs().some((a) => a.join(' ').includes('cgroup.kill'))).toBe(true);
    expect(smolvm.verbs()).toContain('stop');
    expect(watchdog.stopped).toBe(1);
  });

  it('a command the server runs is contained the same way', async () => {
    const { rt, smolvm, sp } = runtime();
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }), session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined }));
    await rt.launch(spec, { file: '/bin/sh', args: ['-c', 'npm test'], cwd: workspace, processGroup: false });
    const args = sp.spawn.mock.calls[0][1] as string[];
    const id = path.basename(args.find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    expect(smolvm.execs().some((a) => flag(a, '-u') === 'root' && a.join(' ').includes(`/sys/fs/cgroup/agenfk/${id}`) && a.join(' ').includes('cgroup.procs'))).toBe(true);
    expect(args.join(' ')).toContain('/proc/self/cgroup');
  });

  it('ends what the command left running, then stops the machine and its interceptor when the last session leaves', async () => {
    const { rt, smolvm, sp, egress } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    sp.children[0].finish(0);
    await launched.exited;
    expect(smolvm.execs().some((a) => a.join(' ').includes('cgroup.kill'))).toBe(true);
    expect(smolvm.verbs()).toContain('stop');
    expect(egress.stop).toHaveBeenCalledWith(machineNameOf(workspace));
  });

  it('says so when the interceptor would not stop, and still finishes the release (story review 3)', async () => {
    const warnings: string[] = [];
    const egress = fakeEgress();
    egress.stop.mockImplementation(async () => { throw new Error('the decider (pid 4242) is still running'); });
    const { rt, sp } = runtime({ egress, warn: (m: string) => warnings.push(m) });
    const launched = await rt.launch(specOf(), cmd());
    sp.children[0].finish(0);
    expect((await launched.exited).code).toBe(0);
    expect(warnings.join('\n')).toMatch(/interceptor[\s\S]*pid 4242\) is still running/);
  });

  it('keeps the machine running while another session is in it', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress });
    const b = runtime({ smolvm, egress, pidAlive: () => true });
    const first = await a.rt.launch(specOf(), cmd());
    const second = await b.rt.launch(specOf(), cmd());
    a.sp.children[0].finish(0);
    await first.exited;
    expect(smolvm.verbs()).not.toContain('stop');
    b.sp.children[0].finish(0);
    await second.exited;
    expect(smolvm.verbs()).toContain('stop');
  });

  it('does not count a session whose process is gone', async () => {
    const sessions = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'stale.json'), JSON.stringify({ pid: 999999 }));
    const { rt, smolvm, sp } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    sp.children[0].finish(0);
    await launched.exited;
    expect(smolvm.verbs()).toContain('stop');
  });

  it('still hands over the decisions the interceptor writes as the machine stops', async () => {
    const egress = fakeEgress();
    egress.stop.mockImplementation(async () => { egress.emit({ host: 'last.example.com', port: null, decision: 'deny', rule: 'not-on-allow-list' }); });
    const { rt, sp } = runtime({ egress });
    const seen: string[] = [];
    const launched = await rt.launch(specOf(), cmd(), { onProxyDecision: (d) => seen.push(d.host) });
    sp.children[0].finish(0);
    await launched.exited;
    expect(seen).toContain('last.example.com');
  });

  it('hands the interceptor\'s decisions to the hook while it runs; a hook that throws changes nothing', async () => {
    const { rt, sp, egress } = runtime();
    const seen: ProxyDecision[] = [];
    const launched = await rt.launch(specOf(), cmd(), {
      onProxyDecision: (d) => { seen.push(d); if (d.host === 'boom') throw new Error('hook failed'); },
    });
    egress.emit({ host: 'db.example.com', port: 5432, decision: 'allow', rule: 'observe' });
    expect(() => egress.emit({ host: 'boom', port: 443, decision: 'deny', rule: 'deny-list' })).not.toThrow();
    sp.children[0].finish(0);
    await launched.exited;
    expect(seen.map((d) => d.host)).toEqual(['db.example.com', 'boom']);
    expect(egress.unwatched).toBe(1);
  });
});

/**
 * CGLAB-696 task 7: a linked git worktree. Its .git is a file naming its git dir in the main
 * checkout (<common>/worktrees/<name>), outside the workspace: the machine mounts the common git
 * dir too, protected as a main checkout's is, the worktree's own git dir writable (index, HEAD),
 * and the other worktrees' metadata hidden.
 */
describe.skipIf(process.platform === 'win32')('guestPlanOf: a linked git worktree (CGLAB-696 task 7)', () => {
  let main: string;
  let common: string;
  let wt: string;
  let wtGit: string;
  const git = (dir: string, ...a: string[]) => {
    const r = spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  };
  beforeEach(() => {
    main = path.join(root, 'work', 'main');
    fs.mkdirSync(main, { recursive: true });
    git(main, 'init', '-q');
    git(main, 'commit', '-q', '--allow-empty', '-m', 'first');
    wt = path.join(root, 'work', 'wt');
    git(main, 'worktree', 'add', '-q', wt);
    git(main, 'worktree', 'add', '-q', path.join(root, 'work', 'other'));
    common = fs.realpathSync(path.join(main, '.git'));
    wtGit = path.join(common, 'worktrees', 'wt');
  });
  const plan = () => guestPlanOf(specOf({ workspace: wt, gitDir: null }), wt);

  // CI fix review pass 6 (Codex): the worktree's own git dir is bound writable under the protected
  // worktrees dir, so a nested pointer's repository there is the session's to make.
  it('refuses a nested git pointer whose repository would be in the worktree\'s own, writable git dir', () => {
    fs.mkdirSync(path.join(wt, 'sub'));
    fs.writeFileSync(path.join(wt, 'sub', '.git'), `gitdir: ${path.join(wtGit, 'later')}\n`);
    expect(() => plan()).toThrow(/later/);
  });

  it('mounts the common git dir beside the worktree, and nothing else of the main checkout', () => {
    const roots = plan().mounts.map((m) => m.host);
    expect(roots).toEqual(expect.arrayContaining([wt, common]));
    expect(roots).not.toContain(main);
  });

  it('protects the common git dir as a main checkout\'s, and what points the worktree at it', () => {
    const p = plan();
    expect(p.readOnly).toEqual(expect.arrayContaining([
      path.join(wt, '.git'), path.join(common, 'config'), path.join(common, 'hooks'),
      path.join(common, 'worktrees'), path.join(wtGit, 'commondir'), path.join(wtGit, 'gitdir'),
    ]));
    expect(p.placeholders).toContainEqual({ path: path.join(wtGit, 'config.worktree'), kind: 'file', content: '' });
    expect(p.pinned).toContain(common);
  });

  it('keeps the worktree\'s own git dir writable: its index and HEAD are the session\'s commits', () => {
    expect(plan().readOnly).not.toContain(wtGit);
    // Bound writable over the read-only worktrees dir: a bind made below a read-only one is read-only (measured).
    expect(plan().writable).toEqual([wtGit]);
  });

  it('hides the other worktrees\' metadata', () => {
    expect(plan().hidden).toContainEqual({ path: path.join(common, 'worktrees', 'other'), kind: 'dir' });
    expect(plan().hidden.map((h) => h.path)).not.toContain(wtGit);
  });

  it('binds the worktree\'s git dir writable over the read-only worktrees dir: the read-only one first', () => {
    const script = guestSetupScript(plan(), 503, 20);
    const ro = script.indexOf(`ro '${path.join(common, 'worktrees')}'`);
    const rw = script.indexOf(`rw '${wtGit}'`);
    expect(ro).toBeGreaterThan(-1);
    expect(rw).toBeGreaterThan(ro);
    expect(script).toMatch(/rw\(\) \{[^}]*remount,bind,rw/);
  });

  it('a main checkout has nothing bound writable', () => {
    expect(guestPlanOf(specOf(), workspace).writable).toEqual([]);
  });

  it('protects what else in the common dir host git reads or runs: commondir, config.worktree, info, modules (review 01a18d52)', () => {
    const p = plan();
    expect(p.readOnly).toEqual(expect.arrayContaining([path.join(common, 'info'), path.join(common, 'commondir'), path.join(common, 'config.worktree'), path.join(common, 'modules')]));
    expect(p.placeholders).toEqual(expect.arrayContaining([
      { path: path.join(common, 'commondir'), kind: 'file', content: '.\n' },
      { path: path.join(common, 'config.worktree'), kind: 'file', content: '' },
      { path: path.join(common, 'modules'), kind: 'dir' },
    ]));
  });

  it('keeps the main checkout\'s own index, HEAD and reflog read-only (review 01a18d52)', () => {
    fs.mkdirSync(path.join(common, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(common, 'logs', 'HEAD'), '');
    expect(plan().readOnly).toEqual(expect.arrayContaining([path.join(common, 'index'), path.join(common, 'HEAD'), path.join(common, 'logs', 'HEAD')].filter((f) => fs.existsSync(f))));
    expect(plan().readOnly).toContain(path.join(common, 'HEAD'));
  });

  it('a protected link into the worktree\'s own git dir keeps its target read-only, bound after the writable one (review 01a18d52)', () => {
    fs.writeFileSync(path.join(wtGit, 'hook-script'), '#!/bin/sh\n');
    fs.symlinkSync(path.join(wtGit, 'hook-script'), path.join(common, 'hooks', 'pre-commit'));
    const p = plan();
    expect(p.readOnly).toContain(path.join(wtGit, 'hook-script'));
    const script = guestSetupScript(p, 503, 20);
    expect(script.indexOf(`ro '${path.join(wtGit, 'hook-script')}'`)).toBeGreaterThan(script.indexOf(`rw '${wtGit}'`));
  });

  it('pins the directories between such a target and the writable git dir: none can be swapped (review 01a18d52, pass 2)', () => {
    fs.mkdirSync(path.join(wtGit, 'scripts'));
    fs.writeFileSync(path.join(wtGit, 'scripts', 'pre-commit'), '#!/bin/sh\n');
    fs.symlinkSync(path.join(wtGit, 'scripts', 'pre-commit'), path.join(common, 'hooks', 'pre-commit'));
    const p = plan();
    expect(p.readOnly).toContain(path.join(wtGit, 'scripts', 'pre-commit'));
    expect([...p.pinned, ...p.readOnly]).toContain(path.join(wtGit, 'scripts'));
  });

  it('refuses a pointer whose path runs through a symbolic link: the link could be repointed (review 01a18d52, pass 2)', () => {
    fs.symlinkSync(common, path.join(wt, 'via'));
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(wt, 'via', 'worktrees', 'wt')}\n`);
    expect(() => plan()).toThrow(/linked git worktree/);
  });

  it('protects what the main checkout\'s own config pulls in (its config.worktree included) (review 01a18d52, pass 2)', () => {
    fs.writeFileSync(path.join(common, 'extra.conf'), '[alias]\n');
    git(main, 'config', 'extensions.worktreeConfig', 'true');
    git(main, 'config', '--worktree', 'include.path', path.join(common, 'extra.conf'));
    expect(plan().readOnly).toContain(path.join(common, 'extra.conf'));
  });

  it('refuses a worktree of a repository whose git dir lives apart (--separate-git-dir): its main checkout\'s config cannot be found (review 01a18d52, pass 3)', () => {
    const sep = path.join(root, 'work', 'sep');
    const meta = path.join(root, 'meta');
    spawnSync('git', ['init', '-q', `--separate-git-dir=${meta}`, sep]);
    git(sep, 'commit', '-q', '--allow-empty', '-m', 'first');
    const sepWt = path.join(root, 'work', 'sep-wt');
    git(sep, 'worktree', 'add', '-q', sepWt);
    expect(() => guestPlanOf(specOf({ workspace: sepWt, gitDir: null }), sepWt)).toThrow(/linked git worktree.*apart/s);
  });

  it('refuses a .git that names another worktree\'s git dir: the git dir must name this worktree back (review 01a18d52)', () => {
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(common, 'worktrees', 'other')}\n`);
    expect(() => plan()).toThrow(/linked git worktree/);
  });

  it('refuses a worktree whose git dir does not lead back to the common dir it sits in', () => {
    fs.writeFileSync(path.join(wtGit, 'commondir'), '/somewhere/else\n');
    expect(() => plan()).toThrow(/linked git worktree/);
  });
});

/**
 * CGLAB-696 task 8: the machine's resolver (guestDns.ts) and the guest firewall that keeps the
 * session on it, set up by root before the session. An image without what they need (iptables,
 * node) cannot have them: enforce refuses, observe warns.
 */
/** Story review: what several sessions of one repository share, and what a crash leaves. */
describePosix('sessions sharing a machine, and crashes (CGLAB-696 story review)', () => {
  it('a second session under the same policy joins, though its relay to the server has another port', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name, 'other', specOf({ serverPort: 4000 }).network);
    const { rt, sp } = runtime({ smolvm });
    await rt.launch(specOf({ serverPort: 5000 }), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('a session under another policy still waits its turn', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name, 'other', buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['example.org'] } }), session()).network);
    await expect(runtime({ smolvm }).rt.launch(specOf(), cmd())).rejects.toThrow(/different network policy/);
  });

  it('hidden files read as {}: a client takes its hidden auth.json for no logins, not a broken file', () => {
    expect(guestSetupScript(guestPlanOf(specOf(), workspace), 503, 20)).toMatch(/printf '\{\}\\n' > \/run\/agenfk\/hide\/empty/);
  });

  it('a machine lock with no owner in it (a launcher killed while taking it) does not block the next launch', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lock, old, old);
    const { rt, sp } = runtime();
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });
});

/**
 * CGLAB-696 task 9: the agenfk adapters run inside the machine. The guest has no ~/.agenfk of its
 * own: root gives the session one it cannot write, holding the host's hook scripts, policy state
 * and workflow token; and marks the machine, which is how the adapters know they are inside one.
 */
describePosix('the agenfk adapters in the machine (CGLAB-696 task 9)', () => {
  const agenfkDir = () => path.join(home, '.agenfk');
  // The running CLI's own hook scripts (its install's bin/), not whatever ~/.agenfk/bin holds: review.
  const hooksDir = () => path.join(root, 'install', 'bin');
  // GH-356: the Claude Code / Codex per-call hook and the run hook their installed settings name, too.
  const HOOKS = ['agenfk-airlock-hook.mjs', 'agenfk-airlock.mjs', 'agenfk-gatekeeper.mjs', 'agenfk-mcp-enforcer.mjs', 'agenfk-pr-hook.mjs', 'agenfk-run-hook.mjs'];
  const withHooks = (over: Record<string, unknown> = {}) => runtime({ hookScriptsDir: hooksDir(), ...over });
  const copies = (smolvm: ReturnType<typeof fakeSmolvm>) => smolvm.calls.filter((c) => c.args[1] === 'cp').map((c) => c.args);
  const target = (a: string[]) => a[a.length - 1];
  const rootScripts = (smolvm: ReturnType<typeof fakeSmolvm>) => smolvm.execs().filter((a) => flag(a, '-u') === 'root').map((a) => a[a.length - 1]);

  beforeEach(() => {
    fs.mkdirSync(path.join(agenfkDir(), 'bin'), { recursive: true });
    fs.mkdirSync(path.join(agenfkDir(), 'airlock'), { recursive: true });
    // An older install's scripts in ~/.agenfk/bin: never what the machine gets.
    fs.writeFileSync(path.join(agenfkDir(), 'bin', 'agenfk-airlock.mjs'), '// old\n');
    fs.mkdirSync(hooksDir(), { recursive: true });
    for (const f of HOOKS) fs.writeFileSync(path.join(hooksDir(), f), 'export {};\n');
    fs.writeFileSync(path.join(hooksDir(), 'not-a-hook.mjs'), 'export {};\n');
    fs.writeFileSync(path.join(agenfkDir(), 'airlock-state.json'), '{"mode":"enforce"}\n');
    fs.writeFileSync(path.join(agenfkDir(), 'verify-token'), 'tok\n');
    // Not for the session: the server's config, the proxy reports' token, a link out of bin.
    fs.writeFileSync(path.join(agenfkDir(), 'config.json'), '{}\n');
    fs.writeFileSync(path.join(agenfkDir(), 'airlock', 'token'), 'secret\n');
  });

  it('marks the machine: root leaves a read-only /run/agenfk/machine', () => {
    const script = guestSetupScript(guestPlanOf(specOf(), workspace), 503, 20);
    expect(script).toContain('/run/agenfk/machine');
    expect(script).toMatch(/chmod 444 \/run\/agenfk\/machine/);
  });

  it('gives a client session the CLI\'s own hook scripts, the host\'s policy state and token, in a ~/.agenfk root owns, before it starts', async () => {
    const { rt, smolvm, sp } = withHooks();
    await rt.launch(specOf(), cmd());
    const name = machineNameOf(workspace);
    const g = agenfkDir();
    const made = rootScripts(smolvm).find((x) => x.includes(`mount -t tmpfs`) && x.includes(g));
    expect(made).toBeDefined();
    // Made before anything is copied in, and all of it before the session starts.
    const order = smolvm.calls.map((c) => (c.args[1] === 'cp' ? 'cp' : c.args[c.args.length - 1] === made ? 'made' : ''));
    expect(order.indexOf('made')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('made')).toBeLessThan(order.indexOf('cp'));
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    const c = copies(smolvm);
    expect(c.map(target).sort()).toEqual([
      `${name}:${g}/airlock-state.json`, ...HOOKS.map((f) => `${name}:${g}/bin/${f}`), `${name}:${g}/verify-token`,
    ]);
    for (const a of c) {
      const file = target(a).slice(name.length + 1);
      const from = path.dirname(file) === path.join(g, 'bin') ? path.join(hooksDir(), path.basename(file)) : file;
      expect(a[a.length - 2], file).toBe(from);
      if (file.endsWith('verify-token')) {
        // The session's group may read it; nobody in the machine may write it.
        expect([flag(a, '--mode'), flag(a, '--uid'), flag(a, '--gid')]).toEqual(['440', '0', '20']);
      } else {
        expect(flag(a, '--mode'), file).toBe('444');
        expect(flag(a, '--uid'), file).toBeUndefined();
      }
    }
  });

  // GH-356: the hooks the host's Claude Code and Codex settings name live at ~/.local/bin/agenfk-*,
  // which the machine does not have; root gives the session its own, running the scripts above.
  const localBin = () => path.join(home, '.local', 'bin');
  const claudeSpec = () => specOf({ client: 'claude', piAgentDir: undefined });

  it.each(['claude', 'codex'] as const)('a %s session gets ~/.local/bin/agenfk-* wrappers root owns, each running its script in the session\'s ~/.agenfk/bin', async (client) => {
    const { rt, smolvm } = withHooks();
    await rt.launch(specOf({ client, piAgentDir: undefined }), { file: client, args: [], cwd: workspace });
    const made = rootScripts(smolvm).find((x) => x.includes('mount -t tmpfs') && x.includes(localBin()));
    expect(made).toBeDefined();
    for (const hook of ['agenfk-gatekeeper', 'agenfk-mcp-enforcer', 'agenfk-pr-hook', 'agenfk-run-hook']) {
      expect(made).toContain(path.join(localBin(), hook));
      expect(made).toContain(`exec node "${path.join(agenfkDir(), 'bin', `${hook}.mjs`)}" "$@"`);
    }
    // Root's, and runnable by the session: never writable by it.
    expect(made).toMatch(/chmod 555/);
  });

  it('a pi session gets no ~/.local/bin of root\'s: its adapters run in-process', async () => {
    const { rt, smolvm } = withHooks();
    await rt.launch(specOf(), cmd());
    expect(rootScripts(smolvm).some((x) => x.includes(localBin()))).toBe(false);
  });

  it('a claude session launches with the hook scripts present, and is refused when the per-call hook is missing', async () => {
    fs.rmSync(path.join(hooksDir(), 'agenfk-airlock-hook.mjs'));
    const { rt, sp } = withHooks();
    await expect(rt.launch(claudeSpec(), { file: 'claude', args: [], cwd: workspace })).rejects.toThrow(/agenfk-airlock-hook\.mjs/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('copies only what the host has: no token or policy state yet still launches', async () => {
    fs.rmSync(path.join(agenfkDir(), 'verify-token'));
    fs.rmSync(path.join(agenfkDir(), 'airlock-state.json'));
    const { rt, smolvm, sp } = withHooks();
    await rt.launch(specOf(), cmd());
    expect(copies(smolvm).map((a) => path.basename(target(a))).sort()).toEqual([...HOOKS].sort());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  // Review (task 9): the adapters trust the state file over a cached answer when it is newer; in the
  // machine it is a copy, so it must follow the host's while the session runs.
  /** A smolvm whose state copies record what the host's file held when each was made (null: a refused one). */
  function stateRecorder(fails: () => boolean = () => false) {
    const smolvm = fakeSmolvm();
    const sent: Array<string | null> = [];
    const run = vi.fn(async (args: string[], o?: { env?: NodeJS.ProcessEnv }) => {
      if (args[1] === 'cp' && args[args.length - 1].endsWith('/airlock-state.json')) {
        if (fails()) { sent.push(null); return { code: 1, stdout: '', stderr: 'machine gone' }; }
        sent.push(fs.readFileSync(args[args.length - 2], 'utf8'));
      }
      return smolvm.run(args, o);
    });
    return { smolvm: { ...smolvm, run }, sent };
  }
  const REV3 = '{"mode":"enforce","revision":3}\n';

  it('keeps the session\'s policy state current while it runs, and stops when it ends', async () => {
    const { smolvm, sent } = stateRecorder();
    const { rt, sp } = withHooks({ policyFollowMs: 10, smolvm });
    const launched = await rt.launch(specOf(), cmd());
    fs.writeFileSync(path.join(agenfkDir(), 'airlock-state.json'), REV3);
    await vi.waitFor(() => expect(sent).toContain(REV3), { timeout: 2000 });
    sp.children[0].finish(0);
    await launched.exited;
    const after = sent.length;
    fs.writeFileSync(path.join(agenfkDir(), 'airlock-state.json'), '{"mode":"off","revision":4}\n');
    await new Promise((r) => setTimeout(r, 100));
    expect(sent.length).toBe(after);
  });

  it('catches up with a change made while the session was still starting', async () => {
    const { smolvm, sent } = stateRecorder();
    // Changed right after the first copy, before the session's follower runs.
    const run = smolvm.run;
    let changed = false;
    const racing = vi.fn(async (args: string[], o?: { env?: NodeJS.ProcessEnv }) => {
      const r = await run(args, o);
      if (!changed && args[1] === 'cp' && args[args.length - 1].endsWith('/airlock-state.json')) {
        changed = true;
        fs.writeFileSync(path.join(agenfkDir(), 'airlock-state.json'), REV3);
      }
      return r;
    });
    const { rt, sp } = withHooks({ policyFollowMs: 10, smolvm: { ...smolvm, run: racing } });
    const launched = await rt.launch(specOf(), cmd());
    await vi.waitFor(() => expect(sent).toContain(REV3), { timeout: 2000 });
    sp.children[0].finish(0);
    await launched.exited;
  });

  it('says so once when the policy state could not be brought up to date, and tries again until it is', async () => {
    const warnings: string[] = [];
    let refusals = 0;
    const { smolvm, sent } = stateRecorder(() => refusals-- > 0);
    const { rt, sp } = withHooks({ policyFollowMs: 10, smolvm, warn: (m: string) => warnings.push(m) });
    const launched = await rt.launch(specOf(), cmd());
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(1), { timeout: 2000 });
    refusals = 5;
    fs.writeFileSync(path.join(agenfkDir(), 'airlock-state.json'), REV3);
    // No other change on the host: the copy is tried again until it lands.
    await vi.waitFor(() => expect(sent.at(-1)).toBe(REV3), { timeout: 2000 });
    expect(sent.filter((x) => x === null).length).toBe(5);
    expect(warnings.filter((w) => /policy state/.test(w))).toHaveLength(1);
    sp.children[0].finish(0);
    await launched.exited;
  });

  it('refuses to launch without the CLI\'s hook scripts: the session\'s gate could not work', async () => {
    fs.rmSync(path.join(hooksDir(), 'agenfk-gatekeeper.mjs'));
    const { rt, sp } = withHooks();
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/agenfk-gatekeeper\.mjs/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('gives a command the server runs none of it: it is no agent, and needs no token', async () => {
    const { rt, smolvm } = withHooks();
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }),
      session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined }));
    await rt.launch(spec, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace, processGroup: false });
    expect(copies(smolvm)).toEqual([]);
  });
});

/**
 * Story review 2 (DEL-1): OpenCode's config runs AgEnFK's MCP from the host's install, which the
 * machine does not have: the bundled MCP is put where that config says.
 */
describePosix('AgEnFK\'s MCP for an OpenCode session in the machine (story review 2)', () => {
  const installServer = () => path.join(root, 'install', 'packages', 'server', 'dist', 'index.js');
  const bundle = () => path.join(root, 'bundle', 'mcp-bundle.js');
  const writeConfig = (command: unknown) => {
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ mcp: { agenfk: { type: 'local', enabled: true, command } } }));
  };
  const opencodeSpec = () => buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'] } }), session({ client: 'opencode', piAgentDir: undefined }));
  const copiesTo = (smolvm: ReturnType<typeof fakeSmolvm>, to: string) => smolvm.calls.filter((c) => c.args[1] === 'cp' && c.args[c.args.length - 1].endsWith(`:${to}`)).map((c) => c.args);
  beforeEach(() => {
    fs.mkdirSync(path.dirname(bundle()), { recursive: true });
    fs.writeFileSync(bundle(), '// mcp\n');
  });

  it('puts the bundled MCP where OpenCode\'s config runs it from, on a directory root owns', async () => {
    writeConfig(['node', installServer()]);
    const { rt, smolvm } = runtime({ mcpBundle: bundle() });
    await rt.launch(opencodeSpec(), cmd());
    const cp = copiesTo(smolvm, installServer());
    expect(cp).toHaveLength(1);
    expect(cp[0][cp[0].length - 2]).toBe(bundle());
    expect(flag(cp[0], '--mode')).toBe('444');
    expect(smolvm.execs().some((a) => flag(a, '-u') === 'root' && a.join(' ').includes('mount -t tmpfs') && a.join(' ').includes(path.dirname(installServer())))).toBe(true);
  });

  it('does not block on a config that is not a regular file (a FIFO); refuses one that is a link, which it cannot protect (story review 3)', async () => {
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const cfg = path.join(home, '.config', 'opencode', 'opencode.json');
    expect(spawnSync('mkfifo', [cfg]).status).toBe(0);
    const { rt, smolvm } = runtime({ mcpBundle: bundle() });
    await rt.launch(opencodeSpec(), cmd());
    expect(copiesTo(smolvm, installServer())).toEqual([]);
    fs.rmSync(cfg);
    const real = path.join(root, 'dotfiles-opencode.json');
    fs.writeFileSync(real, JSON.stringify({ mcp: { agenfk: { type: 'local', enabled: true, command: ['node', installServer()] } } }));
    fs.symlinkSync(real, cfg);
    const b = runtime({ mcpBundle: bundle() });
    // The session could swap the link for a file of its own, which host OpenCode would then run from.
    await expect(b.rt.launch(opencodeSpec(), cmd())).rejects.toThrow(/opencode\.json: it is a symbolic link/);
  }, 20_000);

  it('does nothing for pi, for a config that runs no AgEnFK MCP, or one that runs it from the mounts', async () => {
    writeConfig(['node', installServer()]);
    const a = runtime({ mcpBundle: bundle() });
    const la = await a.rt.launch(specOf(), cmd());
    expect(copiesTo(a.smolvm, installServer())).toEqual([]);
    a.sp.children[0].finish(0);
    await la.exited;
    // Another runtime at the very path: the bundle is Node's.
    for (const command of [['npx', 'some-other-mcp'], ['bun', installServer()], ['node', path.join(workspace, 'packages', 'server', 'dist', 'index.js')], 'node x']) {
      writeConfig(command);
      const b = runtime({ mcpBundle: bundle() });
      const lb = await b.rt.launch(opencodeSpec(), cmd());
      expect(b.smolvm.calls.filter((c) => c.args[1] === 'cp' && c.args[c.args.length - 2] === bundle()), JSON.stringify(command)).toEqual([]);
      b.sp.children[0].finish(0);
      await lb.exited;
    }
  });

  it('says so, and launches all the same, when this install has no bundled MCP', async () => {
    writeConfig(['node', installServer()]);
    const warnings: string[] = [];
    const { rt, sp } = runtime({ mcpBundle: path.join(root, 'nowhere.js'), warn: (m: string) => warnings.push(m) });
    await rt.launch(opencodeSpec(), cmd());
    expect(warnings.join('\n')).toMatch(/MCP/);
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });
});

/** GH-455: omp keeps its logins in agent.db, so its folder is never mounted: what it needs is copied in. */
describePosix('omp\'s folder in the machine', () => {
  const agent = () => path.join(home, '.omp', 'agent');
  const put = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(agent(), rel)), { recursive: true });
    fs.writeFileSync(path.join(agent(), rel), content);
  };
  const ompSpec = () => buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'] } }),
    session({ client: 'omp', piAgentDir: undefined, ompDirs: { root: path.join(home, '.omp'), agentDir: agent() } }));
  beforeEach(() => {
    fs.mkdirSync(path.join(agent(), 'sessions'), { recursive: true });
    put('config.yml', 'CONFIG-MARK'); put('models.yml', 'MODELS-MARK'); put('extensions/agenfk.ts', 'EXTENSION-MARK'); put('skills/x/SKILL.md', 'SKILL-MARK');
    put('agent.db', 'LOGIN-MARK'); put('agent.db-wal', 'LOGIN-MARK'); put('auth.json', 'LOGIN-MARK'); put('history.db', 'HISTORY-MARK');
  });

  it('shares only the sessions with the host', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(ompSpec(), cmd());
    const mounted = [...smolvm.mounts.values()].flat().map((m) => m.source).filter((s) => s.includes('.omp'));
    expect(mounted).toEqual([path.join(agent(), 'sessions')]);
  });

  it('copies in its settings, models, extensions and skills, and never its logins or history', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(ompSpec(), cmd());
    const sent = smolvm.copied.map((c) => c.content ?? '').join('');
    for (const mark of ['CONFIG-MARK', 'MODELS-MARK', 'EXTENSION-MARK', 'SKILL-MARK']) expect(sent).toContain(mark);
    expect(sent).not.toMatch(/LOGIN-MARK|HISTORY-MARK/);
    expect(smolvm.execs().some((a) => flag(a, '-u') === 'root' && a.join(' ').includes('tar -x') && a.join(' ').includes(agent()))).toBe(true);
  });

  it('follows a link to a skill kept elsewhere, but none the session could have repointed at a host file', async () => {
    const outside = path.join(root, 'dotfiles');
    const secret = path.join(root, 'secret');
    fs.mkdirSync(path.join(outside, 'mine'), { recursive: true });
    fs.mkdirSync(secret, { recursive: true });
    fs.writeFileSync(path.join(outside, 'mine', 'SKILL.md'), 'LINKED-MARK');
    fs.writeFileSync(path.join(secret, 'key'), 'SECRET-MARK');
    fs.symlinkSync(path.join(outside, 'mine'), path.join(agent(), 'skills', 'mine'));
    // The person links a skill they develop in the project; a session there leaves a link beside it.
    fs.mkdirSync(path.join(workspace, 'dev-skill'));
    fs.symlinkSync(path.join(secret, 'key'), path.join(workspace, 'dev-skill', 'notes.md'));
    fs.symlinkSync(secret, path.join(workspace, 'dev-skill', 'more'));
    fs.symlinkSync(path.join(workspace, 'dev-skill'), path.join(agent(), 'skills', 'dev'));
    // ...or repoints one the person's link runs through.
    fs.symlinkSync(secret, path.join(workspace, 'hop'));
    fs.symlinkSync(path.join(workspace, 'hop'), path.join(outside, 'mine', 'via'));
    const warnings: string[] = [];
    const { rt, smolvm } = runtime({ warn: (m: string) => warnings.push(m) });
    await rt.launch(ompSpec(), cmd());
    const sent = smolvm.copied.map((c) => c.content ?? '').join('');
    expect(sent).toContain('LINKED-MARK');
    expect(sent).not.toContain('SECRET-MARK');
    expect(warnings.join('\n')).toMatch(/skills\/dev/);
  });

  // macOS and Windows disks take a name in any case: the same folder, spelled otherwise.
  it.skipIf(!fs.existsSync(__filename.toUpperCase()))('knows a folder the session writes by any spelling of its name', async () => {
    const secret = path.join(root, 'secret');
    fs.mkdirSync(path.join(workspace, 'dev'));
    fs.writeFileSync(secret, 'SECRET-MARK');
    fs.symlinkSync(secret, path.join(workspace, 'dev', 'SKILL.md'));
    fs.symlinkSync(path.join(path.dirname(workspace), path.basename(workspace).toUpperCase(), 'dev'), path.join(agent(), 'skills', 'dev'));
    const { rt, smolvm } = runtime();
    await rt.launch(ompSpec(), cmd());
    expect(smolvm.copied.map((c) => c.content ?? '').join('')).not.toContain('SECRET-MARK');
  });

  it('launches omp with nothing configured, and copies nothing for pi', async () => {
    fs.rmSync(agent(), { recursive: true }); fs.mkdirSync(path.join(agent(), 'sessions'), { recursive: true });
    const { rt, sp } = runtime();
    const session = await rt.launch(ompSpec(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    put('config.yml', 'CONFIG-MARK');
    sp.children[0].finish(0);
    await session.exited;
    const pi = runtime();
    await pi.rt.launch(specOf(), cmd());
    expect(pi.smolvm.copied.map((c) => c.content ?? '').join('')).not.toContain('CONFIG-MARK');
  });

  it('refuses to launch when they cannot be put in the machine: without its extension nothing gates omp', async () => {
    const { rt } = runtime({ smolvm: fakeSmolvm({ execFails: (a) => (a.join(' ').includes('tar -x') ? 'no tar' : null) }) });
    await expect(rt.launch(ompSpec(), cmd())).rejects.toThrow(/omp.*no tar/s);
  });

  it('holds the project\'s .omp, whose extensions the host\'s omp would run', () => {
    expect(guestPlanOf(ompSpec(), workspace).readOnly).toContain(path.join(workspace, '.omp'));
  });
});

/** Story review 2 (LIFE-2): a policy changed while a session runs reaches its machine. */
describePosix('a network policy changed while the session runs (story review 2)', () => {
  const policySpec = (hosts: { allow?: string[]; deny?: string[] }, mode: 'enforce' | 'observe' = 'enforce') =>
    buildSandboxSpec(normalizeAirlockPolicy({ mode, hosts: { allow: hosts.allow ?? ['api.github.com'], deny: hosts.deny ?? [] } }), session());
  const rootScripts = (smolvm: ReturnType<typeof fakeSmolvm>) => smolvm.execs().filter((a) => flag(a, '-u') === 'root').map((a) => a[a.length - 1]);

  it('the machine\'s resolver holds the allow list in enforce: names only, no port, no address, no loopback', () => {
    const net = { allow: ['api.github.com', 'registry.npmjs.org:443', '1.2.3.4', '10.0.0.0/8', '127.0.0.1:3000', 'localhost:3000', '*.example.org'], deny: [], denyResolved: [], mode: 'enforce' as const };
    expect(resolverAllowOf(net)).toEqual(['api.github.com', 'registry.npmjs.org', '*.example.org']);
    expect(resolverAllowOf({ ...net, mode: 'observe' })).toBeUndefined();
    expect(guestDnsScript(net, 'x', 503, resolverAllowOf(net))).toContain('"allow":["api.github.com","registry.npmjs.org","*.example.org"]');
    expect(guestDnsScript(net, 'x', 503)).not.toContain('"allow"');
    // Written whole: the running resolver re-reads it.
    expect(guestDnsScript(net, 'x', 503)).toMatch(/config\.json\.tmp[\s\S]*mv -f [^\n]*config\.json\.tmp [^\n]*config\.json/);
  });

  it('applies a changed policy to the running machine: its decider, its resolver and the policy joiners compare with', async () => {
    const { rt, smolvm, egress } = runtime();
    await rt.launch(policySpec({}), cmd());
    const name = machineNameOf(workspace);
    const before = rootScripts(smolvm).length;
    const changed = policySpec({ deny: ['evil.example'] });
    expect(await rt.updateNetwork(workspace, async () => changed)).toBe('applied');
    expect(egress.updateNetwork).toHaveBeenCalledWith(name, changed.network);
    expect(fs.readFileSync(path.join(stateDir, 'machines', name, 'network.json'), 'utf8')).toBe(networkKey(changed.network));
    expect(rootScripts(smolvm).slice(before).some((x) => x.includes('evil.example') && x.includes('resolver.js'))).toBe(true);
  });

  it('holds the resolver to the allow list only where smolvm\'s own (set at the start) is behind the policy', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(policySpec({}), cmd());
    const resolverScripts = () => rootScripts(smolvm).filter((x) => x.includes('resolver.js'));
    // At the start smolvm's list is the policy's: it refuses, and reports, names off it.
    expect(resolverScripts().at(-1)).not.toContain('"allow"');
    // api.github.com taken off the allow list (the session's inference host stays on it).
    await rt.updateNetwork(workspace, async () => policySpec({ allow: [] }));
    const allow = /"allow":(\[[^\]]*\])/.exec(resolverScripts().at(-1) ?? '')?.[1];
    expect(allow && JSON.parse(allow)).toEqual(['api.openai.com']);
  });

  it('says a host newly allowed resolves in the machine only from its next start', async () => {
    const warnings: string[] = [];
    const { rt } = runtime({ warn: (m: string) => warnings.push(m) });
    await rt.launch(policySpec({}), cmd());
    await rt.updateNetwork(workspace, async () => policySpec({ allow: ['api.github.com', 'new.example.com'] }));
    expect(warnings.join('\n')).toMatch(/new\.example\.com[\s\S]*next/);
  });

  it('says every host (*) newly allowed reaches the machine only from its next start (review, 2026-11-02)', async () => {
    const warnings: string[] = [];
    const { rt } = runtime({ warn: (m: string) => warnings.push(m) });
    await rt.launch(policySpec({}), cmd());
    await rt.updateNetwork(workspace, async () => policySpec({ allow: ['api.github.com', '*'] }));
    expect(warnings.join('\n')).toMatch(/every host \(\*\)[\s\S]*next start/);
  });

  // Fourth pass: no clock or revision can order the server's answers; fetched and applied under the
  // machine's lock, they are applied in the order they were fetched, the last fetched last.
  it('fetches and applies under the machine\'s lock: two launchers\' updates never interleave', async () => {
    const { rt } = runtime({ pidAlive: () => true });
    await rt.launch(policySpec({}), cmd());
    const events: string[] = [];
    const slow = rt.updateNetwork(workspace, async () => { events.push('a fetch'); await new Promise((r) => setTimeout(r, 50)); events.push('a fetched'); return policySpec({ deny: ['a.example'] }); });
    await new Promise((r) => setTimeout(r, 5));
    const fast = rt.updateNetwork(workspace, async () => { events.push('b fetch'); return policySpec({ deny: ['b.example'] }); });
    expect(await slow).toBe('applied');
    expect(await fast).toBe('applied');
    expect(events).toEqual(['a fetch', 'a fetched', 'b fetch']);
    expect(fs.readFileSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'network.json'), 'utf8')).toContain('b.example');
  });

  // GH-432: the adapters read this copy while the server cannot answer. The host's file is the org's.
  describe('the machine\'s copy of the policy state says the mode the machine is held to', () => {
    const file = () => path.join(home, '.agenfk', 'airlock-state.json');
    const write = (mode: string, revision = 3) => { fs.mkdirSync(path.dirname(file()), { recursive: true }); fs.writeFileSync(file(), JSON.stringify({ mode, revision })); };
    const start = async (network: 'enforce' | 'observe') => {
      const r = runtime({ policyFollowMs: 5 });
      const launched = await r.rt.launch(policySpec({}, network), cmd());
      const given = () => r.smolvm.copied.filter((c) => c.dest.endsWith('airlock-state.json')).map((c) => JSON.parse(c.content!));
      const end = async () => { r.sp.children[0].finish(0); await launched.exited; };
      return { ...r, given, end };
    };

    it('a project that enforces while the org observes; an org that is off, or observes, is given as it is', async () => {
      for (const [org, network, mode] of [['observe', 'enforce', 'enforce'], ['off', 'enforce', 'off'], ['observe', 'observe', 'observe']] as const) {
        write(org);
        const m = await start(network);
        expect(m.given()[0], `${org}/${network}`).toEqual({ mode, revision: 3 });
        await m.end();
      }
    });

    it('a copy being read stays whole while another launcher sharing the machine writes its own', async () => {
      write('observe');
      const m = await start('enforce');
      const own = path.dirname(m.smolvm.calls.filter((c) => c.args[1] === 'cp' && c.args.at(-1)!.endsWith('airlock-state.json'))[0].args.at(-2)!);
      const fd = fs.openSync(path.join(own, 'airlock-state.json'), 'r');
      write('observe', 4);
      await vi.waitFor(() => expect(m.given().at(-1)).toEqual({ mode: 'enforce', revision: 4 }));
      expect(JSON.parse(fs.readFileSync(fd, 'utf8'))).toEqual({ mode: 'enforce', revision: 3 });
      fs.closeSync(fd);
      await m.end();
    });

    it('the org turns to observe while the session runs: enforce until the session\'s own policy does too', async () => {
      write('enforce');
      const m = await start('enforce');
      write('observe', 4);
      await vi.waitFor(() => expect(m.given().at(-1)).toEqual({ mode: 'enforce', revision: 4 }));
      await m.rt.updateNetwork(workspace, async () => policySpec({}, 'observe'));
      await vi.waitFor(() => expect(m.given().at(-1)).toEqual({ mode: 'observe', revision: 4 }));
      await m.end();
    });
  });

  // GH-432: a launch may require enforce while the org observes; the machine is shared.
  describe('a session in the machine requires enforce', () => {
    const strict = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({ ...policySpec({}), requireEnforce: true, ...over });

    it('shares its machine with no session that does not, whichever came first, an older launcher\'s included', async () => {
      for (const [first, second] of [[strict(), policySpec({})], [policySpec({}), strict()]]) {
        const { rt, sp } = runtime();
        const one = await rt.launch(first, cmd());
        await expect(rt.launch(second, cmd())).rejects.toThrow(/Another session is in the Airlock machine/);
        sp.children[0].finish(0);
        await one.exited;
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
      const { rt } = runtime();
      await rt.launch(strict(), cmd());
      // What a launcher from before the flag compares, to join.
      expect(fs.readFileSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'network.json'), 'utf8')).not.toBe(networkKey(strict().network));
      await expect(rt.launch(strict(), cmd())).resolves.toBeTruthy();
    });

    it('an unflagged command beside it does not loosen the network; its own updates apply, and it still shares with its like', async () => {
      const { rt, egress } = runtime();
      await rt.launch(strict(), cmd());
      expect(await rt.updateNetwork(workspace, async () => policySpec({}, 'observe'))).toBe('unchanged');
      expect(egress.updateNetwork).not.toHaveBeenCalled();
      const tighter = strict({ network: policySpec({ deny: ['evil.example'] }).network });
      expect(await rt.updateNetwork(workspace, async () => tighter)).toBe('applied');
      expect(await rt.updateNetwork(workspace, async () => tighter)).toBe('unchanged');
      await expect(rt.launch(policySpec({ deny: ['evil.example'] }), cmd())).rejects.toThrow(/Another session/);
      await expect(rt.launch(tighter, cmd())).resolves.toBeTruthy();
    });

    it('a command of its beside an unflagged session: that session\'s updates still apply, enforced until the command ends', async () => {
      const { rt, egress, sp } = runtime();
      await rt.launch(policySpec({}), cmd());
      const command = { ...buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: [] } }), session({ purpose: 'command', inferenceHosts: [] })), requireEnforce: true };
      const run = await rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace });
      const observe = policySpec({ deny: ['evil.example'] }, 'observe');
      expect(await rt.updateNetwork(workspace, async () => observe)).toBe('applied');
      expect(egress.updateNetwork.mock.calls.at(-1)![1]).toMatchObject({ mode: 'enforce', deny: expect.arrayContaining(['evil.example']) });
      sp.children[1].finish(0);
      await run.exited;
      expect(await rt.updateNetwork(workspace, async () => observe)).toBe('applied');
      expect(egress.updateNetwork.mock.calls.at(-1)![1]).toMatchObject({ mode: 'observe' });
    });

    it('a command of its does not join a session of an older AgEnFK, which could loosen the machine under it', async () => {
      const { rt } = runtime();
      await rt.launch(policySpec({}), cmd());
      const dir = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
      for (const f of fs.readdirSync(dir)) {
        const { requireEnforce: _new, ...old } = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        fs.writeFileSync(path.join(dir, f), JSON.stringify(old));
      }
      const command = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: [] } }), session({ purpose: 'command', inferenceHosts: [] }));
      await expect(rt.launch({ ...command, requireEnforce: true }, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace })).rejects.toThrow(/older AgEnFK/);
      await expect(rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace })).resolves.toBeTruthy();
    });

    it('a client the image does not have refuses the launch, before it is started', async () => {
      const smolvm = fakeSmolvm({ execFails: (args) => (args.some((x) => x.includes('command -v "$1"')) ? 'not found' : null) });
      const { rt, sp } = runtime({ smolvm });
      await expect(rt.launch(strict(), cmd())).rejects.toThrow(/has no /);
      expect(sp.spawn).not.toHaveBeenCalled();
    });

    it('its machine tells the adapters to refuse while the server cannot answer', async () => {
      const marker = (smolvm: ReturnType<typeof fakeSmolvm>) => rootScripts(smolvm).filter((x) => x.includes('airlock-require-enforce'));
      const plain = runtime();
      await plain.rt.launch(policySpec({}), cmd());
      expect(marker(plain.smolvm)).toEqual([]);
      fs.rmSync(stateDir, { recursive: true, force: true });
      const held = runtime();
      await held.rt.launch(strict(), cmd());
      expect(marker(held.smolvm)).toHaveLength(1);
    });

    it('a command that requires enforce never joins a machine that only observes', async () => {
      const { rt } = runtime();
      await rt.launch(policySpec({}, 'observe'), cmd());
      const command = { ...buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: [] } }), session({ purpose: 'command', inferenceHosts: [] })) };
      await expect(rt.launch({ ...command, requireEnforce: true }, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace })).rejects.toThrow(/only observes/);
      await expect(rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace })).resolves.toBeTruthy();
    });
  });

  it('applies nothing when there is nothing to apply (the server not answering, the policy off)', async () => {
    const { rt, egress } = runtime();
    await rt.launch(policySpec({}), cmd());
    expect(await rt.updateNetwork(workspace, async () => null)).toBe('unchanged');
    expect(egress.updateNetwork).not.toHaveBeenCalled();
  });

  it('leaves the machine\'s network to the client session in it: a command beside one does not follow (second pass)', async () => {
    const { rt, egress } = runtime({ pidAlive: () => true });
    await rt.launch(policySpec({}), cmd());
    const command = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'], deny: ['evil.example'] } }),
      session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined }));
    expect(await rt.updateNetwork(workspace, async () => command)).toBe('unchanged');
    expect(egress.updateNetwork).not.toHaveBeenCalled();
  });

  it('holds the resolver to the allow list when it cannot tell what smolvm\'s own list was set to (a machine an older AgEnFK started)', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(policySpec({}), cmd());
    fs.rmSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'smolvm-network.json'));
    await rt.updateNetwork(workspace, async () => policySpec({ deny: ['evil.example'] }));
    expect(rootScripts(smolvm).filter((x) => x.includes('resolver.js')).at(-1)).toContain('"allow"');
  });

  it('replaces a running resolver that cannot follow its config (an older AgEnFK\'s)', () => {
    const net = { allow: ['api.github.com'], deny: [], denyResolved: [], mode: 'enforce' as const };
    // One that follows and reports leaves this mark (85d37bd5: one that follows but does not report is replaced too).
    expect(guestDnsScript(net, 'x', 503)).toContain('/run/agenfk/dns/reports');
  });

  it('does nothing for a policy the machine already has', async () => {
    const { rt, egress } = runtime();
    await rt.launch(policySpec({}), cmd());
    await rt.updateNetwork(workspace, async () => policySpec({}));
    expect(egress.updateNetwork).not.toHaveBeenCalled();
  });
});

// 6386d4ac: a session is its launcher, not just its pid: after a crash or a reboot the pid is reused.
describePosix('which sessions are in the machine', () => {
  const record = (rec: Record<string, unknown>) => {
    const dir = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a1b2c3d4e5f60718.json'), JSON.stringify({ workspace, purpose: 'client', ...rec }));
    return path.join(dir, 'a1b2c3d4e5f60718.json');
  };

  it('a record whose pid is another process now is no session: reset goes ahead, and the record goes', async () => {
    const file = record({ pid: process.pid, identity: 'boot-0/before' });
    const { rt } = runtime();
    expect(await rt.reset(workspace)).toBe('absent');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('a record of the very launcher is a session: reset is refused', async () => {
    record({ pid: process.pid, identity: 'boot-1/this' });
    const { rt } = runtime();
    await expect(rt.reset(workspace)).rejects.toThrow(/session is running/);
  });

  it('an older record, with no identity, is judged by its pid', async () => {
    record({ pid: process.pid });
    const { rt } = runtime();
    await expect(rt.reset(workspace)).rejects.toThrow(/session is running/);
  });

  it('records the launcher with its identity', async () => {
    const { rt } = runtime();
    await rt.launch(specOf(), cmd());
    const dir = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
    const recs = fs.readdirSync(dir).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    expect(recs).toEqual([expect.objectContaining({ pid: process.pid, identity: 'boot-1/this' })]);
  });
});

describePosix('the machine\'s resolver (CGLAB-696 task 8)', () => {
  const rootScripts = (smolvm: ReturnType<typeof fakeSmolvm>) => smolvm.execs().filter((a) => flag(a, '-u') === 'root').map((a) => a[a.length - 1]);

  it('is set up by root, with the policy\'s denied names, before the session starts', async () => {
    const { rt, smolvm, sp } = runtime();
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'observe', hosts: { allow: [], deny: ['evil.example'] } }), session());
    await rt.launch(spec, cmd());
    const setup = rootScripts(smolvm).join('\n');
    expect(setup).toContain(DNS_RESOLVER_ADDRESS);
    expect(setup).toContain('evil.example');
    const at = smolvm.run.mock.invocationCallOrder[smolvm.calls.findIndex((c) => c.args[1] === 'exec' && c.args.join(' ').includes(DNS_RESOLVER_ADDRESS))];
    expect(at).toBeLessThan(sp.spawn.mock.invocationCallOrder[0]);
  });

  it('enforce: an image that cannot run it refuses the launch, saying why; nothing runs', async () => {
    const smolvm = fakeSmolvm({ execStdout: (a) => (a.join(' ').includes(DNS_RESOLVER_ADDRESS) ? `${DNS_UNPROTECTED_MARK} iptables\n` : '') });
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/DNS.*iptables/s);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('observe: it warns, and the session runs', async () => {
    const warnings: string[] = [];
    const smolvm = fakeSmolvm({ execStdout: (a) => (a.join(' ').includes(DNS_RESOLVER_ADDRESS) ? `${DNS_UNPROTECTED_MARK} node\n` : '') });
    const { rt, sp } = runtime({ smolvm, warn: (m: string) => warnings.push(m) });
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'observe' }), session());
    await rt.launch(spec, cmd());
    expect(sp.spawn).toHaveBeenCalled();
    expect(warnings.join('\n')).toMatch(/DNS.*node/s);
  });

  // 85d37bd5: its refusals reach the decider, under a token only it can read.
  it('is given the machine\'s resolver token from smolvm\'s environment, never on a command line, and the gateway to report to', async () => {
    const egress = Object.assign(fakeEgress(), { resolverToken: vi.fn(() => 'r'.repeat(64)) });
    const { rt, smolvm } = runtime({ egress });
    await rt.launch(specOf(), cmd());
    const call = smolvm.calls.filter((c) => c.args[1] === 'exec' && String(c.args.at(-1)).includes('resolver.js')).at(-1)!;
    expect(call.args).toContain('--secret-env');
    expect(call.args[call.args.indexOf('--secret-env') + 1]).toBe('AGENFK_DNS_REPORT_TOKEN=AGENFK_DNS_REPORT_TOKEN');
    expect(call.env?.AGENFK_DNS_REPORT_TOKEN).toBe('r'.repeat(64));
    expect(call.args.join(' ')).not.toContain('r'.repeat(64));
    expect(String(call.args.at(-1))).toContain(`"report":{"host":"${GATEWAY}","port":9}`);
    expect(egress.resolverToken).toHaveBeenCalledWith(machineNameOf(workspace));
  });

  it('reports nothing where the machine\'s decider gives no token', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    const call = smolvm.calls.filter((c) => c.args[1] === 'exec' && String(c.args.at(-1)).includes('resolver.js')).at(-1)!;
    expect(call.args).not.toContain('--secret-env');
    expect(String(call.args.at(-1))).not.toContain('"report"');
  });

  it('runs as a user the session is not: another uid when the host user\'s is the usual one (review 01a18ddc)', () => {
    const net = { allow: [], deny: [], denyResolved: [], mode: 'enforce' as const };
    expect(guestDnsScript(net, '', 503)).toContain('"uid":997');
    expect(guestDnsScript(net, '', 997)).not.toContain('"uid":997');
    expect(guestDnsScript(net, '', 997)).toContain('"uid":996');
  });

  it('only names go to it: addresses and ranges are the decider\'s', () => {
    expect(resolverDenyOf({ allow: [], deny: ['evil.example', '*.ioc.test', '10.0.0.1', '*'], denyResolved: ['10.0.0.0/8'], mode: 'enforce' })).toEqual(['evil.example', '*.ioc.test', '*']);
  });
});

describePosix('guestPlanOf: what the session cannot move aside or plant', () => {
  it('pins the workspace .git, so it cannot be renamed and replaced around its read-only hooks and config', () => {
    const p = guestPlanOf(specOf(), workspace);
    expect(p.pinned).toContain(path.join(workspace, '.git'));
    expect(p.readOnly).not.toContain(path.join(workspace, '.git'));
  });

  it('pins every directory between a protected path and its mount root, so none can carry a bind away', () => {
    fs.mkdirSync(path.join(workspace, '.claude', 'commands'), { recursive: true });
    const p = guestPlanOf(specOf(), workspace);
    // packages/a/.agenfk: renaming packages/a would leave packages/a/.agenfk free to plant.
    expect(p.pinned).toContain(path.join(workspace, 'packages'));
    expect(p.pinned).toContain(path.join(workspace, 'packages', 'a'));
    expect(p.pinned).toContain(path.join(workspace, '.claude'));
    // Never a mount root.
    expect(p.pinned).not.toContain(workspace);
    expect(p.pinned).not.toContain(agentDir);
  });

  // GH-356: what the host's Claude Code and Codex run or load next from the workspace (project
  // hooks, settings, skills) is held read-only for every client's session, as .claude/commands is.
  // GH-429: Antigravity CLI's workspace dirs (.gemini, .agents, .agent) likewise.
  it.each([
    ['.claude/settings.json', 'file'], ['.claude/settings.local.json', 'file'], ['.claude/hooks', 'dir'],
    ['.claude/skills', 'dir'], ['.codex', 'dir'],
    ['.gemini', 'dir'], ['.agents', 'dir'], ['.agent', 'dir'],
  ] as const)('holds the workspace\'s %s read-only', (rel, kind) => {
    const p0 = path.join(workspace, rel);
    if (kind === 'dir') fs.mkdirSync(p0, { recursive: true });
    else { fs.mkdirSync(path.dirname(p0), { recursive: true }); fs.writeFileSync(p0, '{}\n'); }
    expect(guestPlanOf(specOf(), workspace).readOnly).toContain(p0);
  });

  // GH-356: a Claude Code / Codex login file is the machine's own, bound over the host's path from the
  // machine's disk, so nothing the guest writes there (a refresh, a /login) reaches the host's.
  it('binds a machine-own login file from a store on the machine\'s disk, held by a placeholder when the host has none', () => {
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const auth = path.join(codexDir, 'auth.json');
    const p = guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' }), workspace);
    expect(p.own).toEqual([{ path: auth, store: expect.stringMatching(/^\/var\/lib\/agenfk\/own\/[0-9a-f]{16}-mount$/), seed: true }]);
    expect(p.placeholders).toContainEqual({ path: auth, kind: 'file', content: '{}\n' });
    const script = guestSetupScript(p, 503, 20);
    expect(script).toContain(`mount --bind '${p.own[0].store}' '${auth}'`);
    expect(script).toMatch(/chown 503:20/);
  });

  // Review (GH-356): host-held and mounted logins never share a store, and host-held starts empty every time.
  it('keeps a store per login mode: a host-held session never binds what a mounted login left', () => {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const held = guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined }), workspace).own[0];
    const mounted = guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' }), workspace).own[0];
    expect(held.store).not.toBe(mounted.store);
    const script = guestSetupScript({ ...guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined }), workspace) }, 503, 20);
    expect(script).toContain(`rm -f '${held.store}'; if [ ! -f '${held.store}' ]`);
    expect(guestSetupScript(guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' }), workspace), 503, 20)).not.toContain(`rm -f '${mounted.store}';`);
  });

  it('keeps the stores in a directory only root may enter: a store is reached through its bind alone (review)', () => {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const script = guestSetupScript(guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' }), workspace), 503, 20);
    expect(script).toContain('chmod 700 /var/lib/agenfk/own');
    expect(script).not.toMatch(/chmod 7[1-7][1-7] \/var\/lib\/agenfk\/own/);
  });

  it('holds the project config of the folder the client starts in, below the workspace (review)', () => {
    const app = path.join(workspace, 'packages', 'app');
    fs.mkdirSync(path.join(app, '.claude'), { recursive: true });
    const p = guestPlanOf({ ...specOf(), launchDir: app }, workspace);
    expect(p.readOnly).toContain(path.join(app, '.claude', 'settings.local.json'));
    expect(p.readOnly).toContain(path.join(workspace, '.claude'));
  });

  it('a login file with another name (a hard link) is refused: that name would stay the host\'s', () => {
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'auth.json'), '{}');
    fs.linkSync(path.join(codexDir, 'auth.json'), path.join(codexDir, 'alias.json'));
    expect(() => guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' }), workspace)).toThrow(/hard link/);
  });

  // Review (GH-356): what the host's Claude Code / Codex would run is held even when missing.
  it('holds a missing .claude/settings.local.json (a placeholder) and a missing .codex (an empty directory) read-only', () => {
    fs.mkdirSync(path.join(workspace, '.claude'), { recursive: true });
    const p = guestPlanOf(specOf(), workspace);
    const local = path.join(workspace, '.claude', 'settings.local.json');
    expect(p.placeholders).toContainEqual({ path: local, kind: 'file', content: '{}\n' });
    expect(p.readOnly).toContain(local);
    expect(p.placeholders).toContainEqual({ path: path.join(workspace, '.codex'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(workspace, '.codex'));
  });

  // GH-429: untrusted repos cannot plant agy hooks/settings in .gemini, .agents, or .agent;
  // and missing agy config files in ~/.gemini/antigravity-cli are held as file placeholders.
  it('holds missing .gemini, .agents, .agent as read-only dir placeholders and missing agy settings/statusline as file placeholders', () => {
    const agyDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    const p = guestPlanOf(specOf({ client: 'agy', piAgentDir: undefined }), workspace);
    for (const dir of ['.gemini', '.agents', '.agent']) {
      expect(p.placeholders).toContainEqual({ path: path.join(workspace, dir), kind: 'dir' });
      expect(p.readOnly).toContain(path.join(workspace, dir));
    }
    expect(p.placeholders).toContainEqual({ path: path.join(agyDir, 'settings.json'), kind: 'file', content: '{}\n' });
    expect(p.placeholders).toContainEqual({ path: path.join(agyDir, 'statusline.js'), kind: 'file', content: '' });
    expect(p.readOnly).toContain(path.join(agyDir, 'settings.json'));
    expect(p.readOnly).toContain(path.join(agyDir, 'statusline.js'));
  });

  it('a login file that is a symbolic link is refused: the bind would land where it points', () => {
    const codexDir = path.join(home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.symlinkSync(path.join(home, 'elsewhere.json'), path.join(codexDir, 'auth.json'));
    expect(() => guestPlanOf(specOf({ client: 'codex', piAgentDir: undefined }), workspace)).toThrow(/auth\.json[\s\S]*symbolic link/);
  });

  it('lists pins and read-only binds outer first: a bind over a directory hides the binds inside it', () => {
    const p = guestPlanOf(specOf(), workspace);
    const depth = (x: string) => x.split(path.sep).length;
    for (const list of [p.pinned, p.readOnly]) {
      expect(list.map(depth)).toEqual([...list.map(depth)].sort((a, b) => a - b));
    }
  });

  it('never pins a read-only path: an overlapping protection keeps .claude/commands read-only', () => {
    fs.mkdirSync(path.join(workspace, '.claude', 'commands', 'tool', '.agenfk'), { recursive: true });
    const p = guestPlanOf(specOf(), workspace);
    const commands = path.join(workspace, '.claude', 'commands');
    expect(p.readOnly).toContain(commands);
    expect(p.readOnly).toContain(path.join(commands, 'tool', '.agenfk'));
    expect(p.pinned).not.toContain(commands);
    expect(p.pinned).not.toContain(path.join(commands, 'tool'));
    expect(p.pinned).toContain(path.join(workspace, '.claude'));
  });

  it('refuses to mount the home folder, or anything above it', () => {
    expect(() => guestPlanOf(specOf({ workspace: home }), home)).toThrow(/whole home folder/);
  });

  it('refuses a write root that is, or is inside, a protected path: a bind on a mount root protects nothing', () => {
    const state = path.join(home, '.agenfk', 'proj');
    fs.mkdirSync(state, { recursive: true });
    expect(() => guestPlanOf(specOf({ workspace: state }), state)).toThrow(/\.agenfk/);
  });

  it('refuses a write root in the directory of a protected pattern: ~/.ssh by ~/.ssh/id_*', () => {
    const ssh = path.join(home, '.ssh');
    expect(() => guestPlanOf(specOf({ workspace: ssh }), ssh)).toThrow(/\.ssh/);
  });

  it('hides what a last-segment pattern matches inside the mounts', () => {
    const keys = path.join(workspace, 'keys');
    fs.mkdirSync(keys);
    for (const f of ['secret-a', 'secret-b', 'public']) fs.writeFileSync(path.join(keys, f), 'fake');
    const spec = specOf();
    const p = guestPlanOf({ ...spec, filesystem: { ...spec.filesystem, denyRead: [...spec.filesystem.denyRead, path.join(keys, 'secret-*')] } }, workspace);
    const hidden = p.hidden.map((h) => h.path);
    expect(hidden).toEqual(expect.arrayContaining([path.join(keys, 'secret-a'), path.join(keys, 'secret-b')]));
    expect(hidden).not.toContain(path.join(keys, 'public'));
  });

  it('refuses a protection pattern it cannot match, rather than dropping it', () => {
    const spec = specOf();
    const bad = { ...spec, filesystem: { ...spec.filesystem, denyWrite: [...spec.filesystem.denyWrite, path.join(workspace, '*', 'x', 'y')] } };
    expect(() => guestPlanOf(bad, workspace)).toThrow(/cannot apply the protection/);
  });

  it('protects what a protected tree links to: a hook linking to a workspace script makes the script read-only', () => {
    fs.mkdirSync(path.join(workspace, 'scripts'));
    fs.writeFileSync(path.join(workspace, 'scripts', 'pre-commit.sh'), '#!/bin/sh\n');
    fs.symlinkSync('../../scripts/pre-commit.sh', path.join(workspace, '.git', 'hooks', 'pre-commit'));
    const p = guestPlanOf(specOf(), workspace);
    expect(p.readOnly).toContain(path.join(workspace, 'scripts', 'pre-commit.sh'));
    expect(p.pinned).toContain(path.join(workspace, 'scripts'));
  });

  it('follows links on from what a protected tree links to: a plugin dir and the file it links to', () => {
    const plugin = path.join(workspace, 'plugin');
    fs.mkdirSync(plugin);
    fs.writeFileSync(path.join(workspace, 'payload.ts'), 'export {}\n');
    fs.symlinkSync('../payload.ts', path.join(plugin, 'main.ts'));
    fs.symlinkSync(plugin, path.join(agentDir, 'extensions', 'pkg'));
    const p = guestPlanOf(specOf(), workspace);
    expect(p.readOnly).toContain(plugin);
    expect(p.readOnly).toContain(path.join(workspace, 'payload.ts'));
  });

  it('refuses a protected tree linking to a whole write root, which cannot be made read-only', () => {
    fs.symlinkSync(workspace, path.join(agentDir, 'extensions', 'everything'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/whole write root/);
  });

  it('refuses a hidden file that has another name: it could be read by that one', () => {
    fs.linkSync(path.join(agentDir, 'auth.json'), path.join(agentDir, 'backup.json'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/hard link/);
  });

  it('refuses a hidden directory holding a file with another name', () => {
    const store = path.join(agentDir, 'store');
    fs.mkdirSync(store);
    fs.writeFileSync(path.join(store, 'key'), 'fake');
    fs.linkSync(path.join(store, 'key'), path.join(agentDir, 'key-copy'));
    const spec = specOf();
    const p = { ...spec, filesystem: { ...spec.filesystem, denyRead: [...spec.filesystem.denyRead, store] } };
    expect(() => guestPlanOf(p, workspace)).toThrow(/hard link/);
  });

  it('walks a directory named objects inside a protected tree that is no git dir', () => {
    const objects = path.join(workspace, '.git', 'hooks', 'objects');
    fs.mkdirSync(objects);
    fs.writeFileSync(path.join(workspace, 'helper.sh'), '#!/bin/sh\n');
    fs.linkSync(path.join(workspace, 'helper.sh'), path.join(objects, 'helper'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/hard link/);
  });

  it('walks a protected tree to any depth', () => {
    let deep = path.join(agentDir, 'extensions');
    for (let i = 0; i < 12; i++) deep = path.join(deep, `d${i}`);
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'payload.ts'), 'export {}\n');
    fs.linkSync(path.join(workspace, 'payload.ts'), path.join(deep, 'main.ts'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/hard link/);
  });

  it('walks a hidden directory to any depth for files with another name', () => {
    const store = path.join(agentDir, 'store');
    let deep = store;
    for (let i = 0; i < 12; i++) deep = path.join(deep, `d${i}`);
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, 'key'), 'fake');
    fs.linkSync(path.join(deep, 'key'), path.join(agentDir, 'key-copy'));
    const spec = specOf();
    const p = { ...spec, filesystem: { ...spec.filesystem, denyRead: [...spec.filesystem.denyRead, store] } };
    expect(() => guestPlanOf(p, workspace)).toThrow(/hard link/);
  });

  it('refuses a hidden path that is a symbolic link', () => {
    fs.renameSync(path.join(agentDir, 'auth.json'), path.join(agentDir, 'saved.json'));
    fs.symlinkSync('saved.json', path.join(agentDir, 'auth.json'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/cannot hide .*symbolic link/);
  });

  it('protects the hooks dir git\'s core.hooksPath names, and the config files git reads', () => {
    fs.mkdirSync(path.join(workspace, '.githooks'));
    fs.writeFileSync(path.join(workspace, 'shared.gitconfig'), '[alias]\n');
    const included = [
      `file:${path.join(workspace, '.git', 'config')}`, 'core.hookspath\n.githooks',
      `file:${path.join(workspace, 'shared.gitconfig')}`, 'alias.st\nstatus',
      'file:/etc/gitconfig', 'core.autocrlf\ninput',
    ].join('\0') + '\0';
    const hooks = `file:${path.join(workspace, '.git', 'config')}\0core.hookspath\n.githooks\0`;
    const p = guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks, top: workspace }));
    expect(p.readOnly).toContain(path.join(workspace, '.githooks'));
    expect(p.readOnly).toContain(path.join(workspace, 'shared.gitconfig'));
    expect(p.readOnly).not.toContain('/etc/gitconfig');
  });

  it('refuses a core.hooksPath inside the mounts that does not exist: the session could create it', () => {
    const hooks = `file:${path.join(workspace, '.git', 'config')}\0core.hookspath\n.husky/_\0`;
    expect(() => guestPlanOf(specOf(), workspace, () => ({ list: '', included: hooks, hooks, top: workspace }))).toThrow(/core\.hooksPath/);
  });

  // Story review fix (task 10): host git runs these programs from the host (the server's git status
  // and diff, the user's own git); the session must not be able to rewrite one the config names.
  it('protects the programs git\'s config names inside the mounts: fsmonitor, textconv, helpers, aliases', () => {
    for (const f of ['tools/fsmon.sh', 'scripts/tc.sh', 'bin/cred', 'tools/a.sh', 'tools/space dir/x.sh']) {
      fs.mkdirSync(path.dirname(path.join(workspace, f)), { recursive: true });
      fs.writeFileSync(path.join(workspace, f), '#!/bin/sh\n');
    }
    const cfg = `file:${path.join(workspace, '.git', 'config')}`;
    const included = [
      cfg, 'core.fsmonitor\ntools/fsmon.sh',
      cfg, 'diff.mine.textconv\nscripts/tc.sh --flag',
      cfg, 'credential.https://example.com.helper\n!./bin/cred get',
      cfg, 'alias.go\n!tools/a.sh "$@"',
      cfg, 'filter.lfs.smudge\n"tools/space dir/x.sh" %f',
      // Not programs in the mounts: a boolean, a name git finds on PATH, a path outside.
      cfg, 'core.fsmonitor\ntrue',
      cfg, 'credential.helper\nosxkeychain',
      cfg, 'core.pager\n/usr/bin/less -R',
    ].join('\0') + '\0';
    const p = guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }));
    for (const f of ['tools/fsmon.sh', 'scripts/tc.sh', 'bin/cred', 'tools/a.sh', 'tools/space dir/x.sh']) {
      expect(p.readOnly, f).toContain(path.join(workspace, f));
    }
    expect(p.readOnly).not.toContain(path.join(workspace, 'true'));
    expect(p.readOnly).not.toContain('/usr/bin/less');
  });

  it('refuses a program git\'s config names inside the mounts that does not exist: the session could create it', () => {
    const included = `file:${path.join(workspace, '.git', 'config')}\0core.fsmonitor\ntools/fsmon.sh\0`;
    expect(() => guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }))).toThrow(/core\.fsmonitor/);
  });

  // Second review pass: a command line is more than its first word.
  it('protects every path a configured command line names: env assignments, interpreters, sh -c bodies, proxies', () => {
    const files = ['tools/cred.sh', 'tools/env.sh', 'tools/body.sh', 'tools/proxy.sh', 'bare.sh', 'tools/via-var.sh'];
    for (const f of files) {
      fs.mkdirSync(path.dirname(path.join(workspace, f)), { recursive: true });
      fs.writeFileSync(path.join(workspace, f), '#!/bin/sh\n');
    }
    const cfg = `file:${path.join(workspace, '.git', 'config')}`;
    const included = [
      cfg, 'credential.helper\n!sh tools/cred.sh',
      cfg, 'credential.https://a.example.helper\n!FOO=1 tools/env.sh get',
      cfg, 'alias.x\n!sh -c \'cd . && tools/body.sh "$1"\' -',
      cfg, 'core.gitproxy\ntools/proxy.sh for example.com',
      cfg, 'trailer.sign.cmd\nbare.sh',
      cfg, 'diff.external\nHOOK=tools/via-var.sh /usr/bin/env',
    ].join('\0') + '\0';
    const p = guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }));
    for (const f of files) expect(p.readOnly, f).toContain(path.join(workspace, f));
  });

  it('refuses a missing path any word of a configured command line names inside the mounts', () => {
    const included = `file:${path.join(workspace, '.git', 'config')}\0credential.helper\n!sh tools/missing.sh\0`;
    expect(() => guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }))).toThrow(/credential\.helper/);
  });

  it('protects the programs an include names that is not in effect now (includeIf onbranch), from the real git config', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const git = (...a: string[]) => spawnSync('git', ['-C', workspace, ...a], { encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    fs.mkdirSync(path.join(workspace, 'tools'));
    fs.writeFileSync(path.join(workspace, 'tools', 'cred.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(workspace, 'tools', 'nested.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(workspace, 'release.gitconfig'), '[credential]\n\thelper = !./tools/cred.sh\n[include]\n\tpath = nested.gitconfig\n');
    fs.mkdirSync(path.join(workspace, '.release-hooks'));
    fs.writeFileSync(path.join(workspace, 'nested.gitconfig'), '[core]\n\tfsmonitor = tools/nested.sh\n\thooksPath = .release-hooks\n');
    expect(git('config', 'includeIf.onbranch:release.path', path.join(workspace, 'release.gitconfig')).status).toBe(0);
    const p = guestPlanOf(specOf(), workspace);
    expect(p.readOnly).toContain(path.join(workspace, 'tools', 'cred.sh'));
    expect(p.readOnly).toContain(path.join(workspace, 'nested.gitconfig'));
    expect(p.readOnly).toContain(path.join(workspace, 'tools', 'nested.sh'));
    expect(p.readOnly).toContain(path.join(workspace, '.release-hooks'));
  });

  // Third review pass: what is not a program is left alone, and an unreadable config refuses.
  it('takes no word of a plain alias, a refspec or an expansion for a program, and no bare directory name', () => {
    fs.mkdirSync(path.join(workspace, 'src'));
    fs.mkdirSync(path.join(workspace, 'auth'));
    const cfg = `file:${path.join(workspace, '.git', 'config')}`;
    const included = [
      cfg, 'alias.publish\npush origin HEAD:refs/heads/main',
      cfg, 'alias.history\nlog -- src/',
      cfg, 'credential.helper\n!"${PWD}/tools/cred.sh" get',
      cfg, 'credential.https://b.example.helper\n!gh auth git-credential',
    ].join('\0') + '\0';
    const p = guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }));
    expect(p.readOnly).not.toContain(path.join(workspace, 'src'));
    expect(p.readOnly).not.toContain(path.join(workspace, 'auth'));
  });

  it('refuses the launch when an include git\'s config names cannot be read, rather than protecting less', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const git = (...a: string[]) => spawnSync('git', ['-C', workspace, ...a], { encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    fs.writeFileSync(path.join(workspace, 'broken.gitconfig'), '[core\n\tthis is not config\n');
    expect(git('config', 'includeIf.onbranch:release.path', path.join(workspace, 'broken.gitconfig')).status).toBe(0);
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/could not read git's config/);
  });

  it('refuses the launch when the config in effect cannot be read (a broken active include), rather than finding no repository', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const git = (...a: string[]) => spawnSync('git', ['-C', workspace, ...a], { encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    fs.writeFileSync(path.join(workspace, 'broken.gitconfig'), '[core\n\tthis is not config\n');
    expect(git('config', 'include.path', path.join(workspace, 'broken.gitconfig')).status).toBe(0);
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/could not read git's config/);
  });

  it('protects a program a plain alias sets with -c', () => {
    fs.mkdirSync(path.join(workspace, 'tools'));
    fs.writeFileSync(path.join(workspace, 'tools', 'monitor.sh'), '#!/bin/sh\n');
    const included = `file:${path.join(workspace, '.git', 'config')}\0alias.scan\n-c core.fsmonitor=./tools/monitor.sh status -- src/\0`;
    const p = guestPlanOf(specOf(), workspace, () => ({ list: '', included, hooks: '', top: workspace }));
    expect(p.readOnly).toContain(path.join(workspace, 'tools', 'monitor.sh'));
  });

  it('reads the programs git\'s config names from the real git config', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const git = (...a: string[]) => spawnSync('git', ['-C', workspace, ...a], { encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    fs.mkdirSync(path.join(workspace, 'tools'));
    fs.writeFileSync(path.join(workspace, 'tools', 'fsmon.sh'), '#!/bin/sh\n');
    expect(git('config', 'core.fsmonitor', 'tools/fsmon.sh').status).toBe(0);
    expect(guestPlanOf(specOf(), workspace).readOnly).toContain(path.join(workspace, 'tools', 'fsmon.sh'));
  });

  it('reads core.hooksPath from the real git config', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const git = (...a: string[]) => spawnSync('git', ['-C', workspace, ...a], { encoding: 'utf8' });
    expect(git('init', '-q').status).toBe(0);
    fs.mkdirSync(path.join(workspace, '.husky'));
    expect(git('config', 'core.hooksPath', '.husky').status).toBe(0);
    expect(guestPlanOf(specOf(), workspace).readOnly).toContain(path.join(workspace, '.husky'));
  });

  it('refuses a link chain through a link the session could swap: hook -> scripts/current -> safe.sh', () => {
    fs.mkdirSync(path.join(workspace, 'scripts'));
    fs.writeFileSync(path.join(workspace, 'scripts', 'safe.sh'), '#!/bin/sh\n');
    fs.symlinkSync('safe.sh', path.join(workspace, 'scripts', 'current'));
    fs.symlinkSync('../../scripts/current', path.join(workspace, '.git', 'hooks', 'pre-commit'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/resolves through .*scripts\/current/);
  });

  it('refuses a link whose path runs through a linked directory the session could swap', () => {
    fs.mkdirSync(path.join(workspace, 'scripts'));
    fs.writeFileSync(path.join(workspace, 'scripts', 'safe.sh'), '#!/bin/sh\n');
    fs.symlinkSync('scripts', path.join(workspace, 'via'));
    fs.symlinkSync('../../via/safe.sh', path.join(workspace, '.git', 'hooks', 'pre-commit'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/resolves through .*via/);
  });

  describe('against real git', () => {
    const git = (dir: string, ...a: string[]) => {
      const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
    };
    beforeEach(() => {
      fs.rmSync(path.join(workspace, '.git'), { recursive: true });
      git(workspace, 'init', '-q');
    });

    it('protects a file an include names even when it sets nothing, active or not', () => {
      fs.writeFileSync(path.join(workspace, 'shared.gitconfig'), '');
      fs.writeFileSync(path.join(workspace, 'cond.gitconfig'), '');
      git(workspace, 'config', 'include.path', '../shared.gitconfig');
      git(workspace, 'config', 'includeIf.gitdir:/nowhere/.path', '../cond.gitconfig');
      const p = guestPlanOf(specOf(), workspace);
      expect(p.readOnly).toContain(path.join(workspace, 'shared.gitconfig'));
      expect(p.readOnly).toContain(path.join(workspace, 'cond.gitconfig'));
    });

    it('reads an include written ~user/ as git does: the user\'s home, not a path in the repository', () => {
      git(workspace, 'config', 'include.path', `~${os.userInfo().username}/agenfk-no-such.gitconfig`);
      expect(() => guestPlanOf(specOf(), workspace)).not.toThrow();
    });

    it('refuses an include naming a file inside the mounts that does not exist', () => {
      git(workspace, 'config', 'include.path', '../later.gitconfig');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later\.gitconfig/);
    });

    it('protects nested repositories as the top one: pinned git dir, read-only hooks and config, read-only pointer files', () => {
      const lib = path.join(workspace, 'vendor', 'lib');
      fs.mkdirSync(lib, { recursive: true });
      git(lib, 'init', '-q');
      fs.mkdirSync(path.join(workspace, 'sub'));
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
      const p = guestPlanOf(specOf(), workspace);
      expect(p.pinned).toContain(path.join(lib, '.git'));
      expect(p.readOnly).toContain(path.join(lib, '.git', 'hooks'));
      expect(p.readOnly).toContain(path.join(lib, '.git', 'config'));
      expect(p.readOnly).toContain(path.join(workspace, 'sub', '.git'));
    });

    // CI fix review (Codex): a pointer naming no repository yet is one the session could create, hooks and all.
    it('refuses a nested .git pointer to a repository the session could create', () => {
      fs.mkdirSync(path.join(workspace, 'sub'));
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../later\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later/);
      // An empty directory there is no repository to git either; nor is one reached through a link.
      fs.mkdirSync(path.join(workspace, 'later'));
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later/);
      fs.rmdirSync(path.join(workspace, 'later'));
      fs.symlinkSync(path.join(workspace, 'nowhere'), path.join(workspace, 'later'));
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later|nowhere/);
      // Nor one reached through a link the session could repoint, though it leads somewhere protected now.
      fs.rmSync(path.join(workspace, 'later'));
      fs.mkdirSync(path.join(workspace, '.git', 'modules', 'sub'), { recursive: true });
      fs.symlinkSync(path.join(workspace, '.git', 'modules', 'sub'), path.join(workspace, 'later'));
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later.*link/);
    });

    // CI fix review pass 4 (Codex): read and walked as git and the filesystem do, not as normalised text.
    it('walks a git pointer as the filesystem does: `..` after a link the session could repoint is refused', () => {
      fs.mkdirSync(path.join(workspace, '.git', 'modules', 'sub'), { recursive: true });
      fs.mkdirSync(path.join(workspace, 'escape', 'deep'), { recursive: true });
      fs.symlinkSync(path.join(workspace, 'escape', 'deep'), path.join(workspace, 'alias'));
      fs.mkdirSync(path.join(workspace, 'sub'));
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../alias/../.git/modules/sub\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/alias.*link/);
      // Nor `..` after what is not there yet: the session could make it a link later (review pass 5).
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../missing/../.git/modules/sub\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/missing.*goes back up/);
      // Nor on through a file, which the session could make a link later (review pass 6).
      fs.writeFileSync(path.join(workspace, 'blocker'), '');
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../blocker/../.git/modules/sub\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/blocker.*not a directory/);
    });

    it('reads a git pointer as git does: a leading space is part of the path, and one too large refuses', () => {
      fs.mkdirSync(path.join(workspace, 'sub'));
      // Git reads " /outside" relative to sub: inside the workspace, where the session could make it.
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir:  /outside\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/outside/);
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), `gitdir: ../.git/modules/sub${' '.repeat(2 << 20)}\n`);
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/too large/);
      // Git reads a C string: the path ends at a NUL, where Node's would not.
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../later\0/../.git/modules/sub\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/as git does/);
      // Nor bytes that are not UTF-8: git keeps them, a decoder would not (review pass 7).
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), Buffer.concat([Buffer.from('gitdir: ../alias'), Buffer.from([0xff]), Buffer.from('/../.git/modules/sub\n')]));
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/as git does/);
    });

    it('takes no deny pattern for a protection a pointer\'s repository is under: `**` is a name too', () => {
      fs.mkdirSync(path.join(workspace, 'sub'));
      fs.writeFileSync(path.join(workspace, 'sub', '.git'), 'gitdir: ../**/.agenfk/later\n');
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/later/);
    });

    // A linked worktree checked out inside the workspace (Claude Code's .claude/worktrees): its
    // pointer leads into the git dir's worktrees, which is protected as modules is (BUG 9bdd4d45).
    it('accepts a linked worktree checked out inside the workspace', () => {
      spawnSync('git', ['-C', workspace, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'first']);
      git(workspace, 'worktree', 'add', '-q', path.join(workspace, '.claude', 'worktrees', 'agent-x'));
      const p = guestPlanOf(specOf(), workspace);
      expect(p.readOnly).toContain(path.join(workspace, '.claude', 'worktrees', 'agent-x', '.git'));
    });

    it('refuses a nested .git that is a symbolic link', () => {
      fs.mkdirSync(path.join(workspace, 'elsewhere'));
      fs.mkdirSync(path.join(workspace, 'sub'));
      fs.symlinkSync(path.join(workspace, 'elsewhere'), path.join(workspace, 'sub', '.git'));
      expect(() => guestPlanOf(specOf(), workspace)).toThrow(/symbolic link/);
    });
  });

  it('reads the config of the repository above a workspace that has none of its own', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const top = path.dirname(workspace);
    expect(spawnSync('git', ['-C', top, 'init', '-q']).status).toBe(0);
    // Relative to the top of the working tree, as git reads it.
    expect(spawnSync('git', ['-C', top, 'config', 'core.hooksPath', `${path.basename(workspace)}/.githooks`]).status).toBe(0);
    fs.mkdirSync(path.join(workspace, '.githooks'));
    expect(guestPlanOf(specOf({ gitDir: null }), workspace).readOnly).toContain(path.join(workspace, '.githooks'));
  });

  it('refuses a .agenfk below the workspace that is a symbolic link', () => {
    fs.mkdirSync(path.join(workspace, 'elsewhere'));
    fs.mkdirSync(path.join(workspace, 'packages', 'b'));
    fs.symlinkSync(path.join(workspace, 'elsewhere'), path.join(workspace, 'packages', 'b', '.agenfk'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/symbolic link/);
  });

  it('refuses a pattern with a wildcard in its directory part, ? included', () => {
    const spec = specOf();
    const bad = { ...spec, filesystem: { ...spec.filesystem, denyWrite: [...spec.filesystem.denyWrite, path.join(workspace, 'pkg?', 'secret*')] } };
    expect(() => guestPlanOf(bad, workspace)).toThrow(/cannot apply the protection/);
  });

  it('hides first and counts only a tmpfs as hidden: a read-only bind already there does not hide', () => {
    const script = guestSetupScript(guestPlanOf(specOf(), workspace), 503, 20);
    const auth = path.join(agentDir, 'auth.json');
    expect(script.indexOf(`hide_file '${auth}'`)).toBeLessThan(script.indexOf('\nro '));
    expect(script).toMatch(/hide_file\(\) \{ hidden "\$2"/);
  });

  it('refuses a protected tree linking into the mounts at nothing yet: the session could create the target', () => {
    fs.symlinkSync('../../scripts/missing.sh', path.join(workspace, '.git', 'hooks', 'pre-push'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/does not exist/);
  });

  it('refuses a file in a protected tree that has another name', () => {
    fs.writeFileSync(path.join(workspace, 'notes.json'), '{}');
    fs.linkSync(path.join(workspace, 'notes.json'), path.join(workspace, '.agenfk', 'local.json'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/hard link/);
  });

  it('leaves a link out of the mounts alone: the guest cannot reach its target', () => {
    fs.symlinkSync('/usr/share/git-core/templates/hooks/pre-commit.sample', path.join(workspace, '.git', 'hooks', 'pre-commit'));
    expect(() => guestPlanOf(specOf(), workspace)).not.toThrow();
  });

  it('refuses a protected path that is a symbolic link: a bind would protect its target and leave the link replaceable', () => {
    fs.renameSync(path.join(workspace, '.git', 'config'), path.join(root, 'real-config'));
    fs.symlinkSync(path.join(root, 'real-config'), path.join(workspace, '.git', 'config'));
    expect(() => guestPlanOf(specOf(), workspace)).toThrow(/symbolic link/);
  });

  it('holds a missing .git with an empty read-only one, which git passes over, so none can be planted', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const p = guestPlanOf(specOf({ gitDir: null }), workspace);
    expect(p.placeholders).toContainEqual({ path: path.join(workspace, '.git'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(workspace, '.git'));
  });

  it('refuses a linked git worktree whose git dir it cannot follow back to its repository, saying why', () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    expect(() => guestPlanOf(specOf({ gitDir: null }), workspace)).toThrow(/linked git worktree/);
  });

  it('holds a missing protected directory with an empty one: pi extensions a session could plant for host pi', () => {
    fs.rmSync(path.join(agentDir, 'extensions'), { recursive: true });
    const p = guestPlanOf(specOf(), workspace);
    expect(p.placeholders).toContainEqual({ path: path.join(agentDir, 'extensions'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(agentDir, 'extensions'));
  });

  it('holds a missing workspace .agenfk and git hooks dir', () => {
    fs.rmSync(path.join(workspace, '.agenfk'), { recursive: true });
    fs.rmSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
    const held = guestPlanOf(specOf(), workspace).placeholders.map((p) => p.path);
    expect(held).toContain(path.join(workspace, '.agenfk'));
    expect(held).toContain(path.join(workspace, '.git', 'hooks'));
  });

  it('does not hold the IDE dirs ASRT protected when they are missing: an empty .idea would be noticed', () => {
    const held = guestPlanOf(specOf(), workspace).placeholders.map((p) => p.path);
    for (const n of ['.vscode', '.idea', '.gitmodules']) expect(held).not.toContain(path.join(workspace, n));
  });

  // 02334f6f: the session could create a .mcp.json whose MCP command the host's Claude Code runs next.
  // Held as an empty directory: git does not show one (nothing for the agent to commit), and no
  // client reads servers from it.
  it('holds a missing workspace .mcp.json read-only, as an empty directory git does not show', () => {
    const p = guestPlanOf(specOf(), workspace);
    expect(p.placeholders).toContainEqual({ path: path.join(workspace, '.mcp.json'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(workspace, '.mcp.json'));
  });

  it('holds a missing .mcp.json in the folder the client starts in too', () => {
    const app = path.join(workspace, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    const p = guestPlanOf({ ...specOf(), launchDir: app }, workspace);
    expect(p.placeholders).toContainEqual({ path: path.join(app, '.mcp.json'), kind: 'dir' });
  });

  // Review 01a193dc-38d2: a protected path the session could make behind a link was skipped
  // silently, and so left plantable; now the launch is refused.
  it('holds nothing outside the mounts, and refuses one the session could make behind a linked parent', () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.rmSync(path.join(agentDir, 'extensions'), { recursive: true });
    fs.symlinkSync(outside, path.join(workspace, 'linked'));
    const spec = specOf();
    const outsideOnly = guestPlanOf({ ...spec, filesystem: { ...spec.filesystem, denyWrite: [...spec.filesystem.denyWrite, path.join(home, '.config', 'x')] } }, workspace);
    expect(outsideOnly.placeholders.map((x) => x.path)).not.toContain(path.join(home, '.config', 'x'));
    expect(() => guestPlanOf({ ...spec, filesystem: { ...spec.filesystem, denyWrite: [...spec.filesystem.denyWrite, path.join(workspace, 'linked', 'x')] } }, workspace))
      .toThrow(/linked on its way is a symbolic link/);
  });

  it('binds the pinned .git before what is inside it: a bind over a directory hides binds already in it', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    const script = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root')!.args.at(-1) as string;
    const pin = script.indexOf(`pin '${path.join(workspace, '.git')}'`);
    const hooks = script.indexOf(`ro '${path.join(workspace, '.git', 'hooks')}'`);
    expect(pin).toBeGreaterThan(0);
    expect(hooks).toBeGreaterThan(pin);
  });
});

describePosix('placeholders are taken back only as they were made', () => {
  it('holds a missing .git/config with an empty file, which git reads as no settings', () => {
    fs.rmSync(path.join(workspace, '.git', 'config'));
    expect(guestPlanOf(specOf(), workspace).placeholders).toContainEqual({ path: path.join(workspace, '.git', 'config'), kind: 'file', content: '' });
  });

  // Review 01a193dc-38d2: a missing protected path deeper in a write root was left plantable; it is
  // held by its highest missing directory now, the directories above it pinned so it cannot be moved.
  it('holds a missing protected path deeper in a write root by its highest missing directory, its parents pinned', () => {
    fs.mkdirSync(path.join(workspace, 'sub'));
    const spec = specOf();
    const deeper = path.join(workspace, 'sub', 'cfg', 'held');
    const p = guestPlanOf({ ...spec, filesystem: { ...spec.filesystem, denyWrite: [...spec.filesystem.denyWrite, deeper] } }, workspace);
    expect(p.placeholders).toContainEqual({ path: path.join(workspace, 'sub', 'cfg'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(workspace, 'sub', 'cfg'));
    expect(p.pinned).toContain(path.join(workspace, 'sub'));
  });

  it('recovers from a launcher that crashed: its placeholders are taken back and held again, and the session starts', async () => {
    const smolvm = fakeSmolvm();
    const crashed = runtime({ smolvm });
    await crashed.rt.launch(specOf(), cmd());
    const commondir = path.join(workspace, '.git', 'commondir');
    expect(fs.existsSync(commondir)).toBe(true);
    // It died without releasing: its record is of a process that is gone, the machine still runs.
    const sessions = path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions');
    for (const f of fs.readdirSync(sessions)) fs.writeFileSync(path.join(sessions, f), JSON.stringify({ pid: 999999 }));
    const next = runtime({ smolvm });
    const launched = await next.rt.launch(specOf(), cmd());
    // The protections' setup: the root script that defines the binds (not the resolver's, task 8,
    // nor the one making the session's ~/.agenfk, task 9).
    const setup = smolvm.calls.filter((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root' && String(c.args.at(-1)).includes('pin() {')).at(-1)!.args.at(-1) as string;
    expect(setup).toContain(`ro '${commondir}'`);
    expect(fs.readFileSync(commondir, 'utf8')).toBe('.\n');
    next.sp.children[0].finish(0);
    await launched.exited;
    expect(fs.existsSync(commondir)).toBe(false);
  });

  it('keeps the protections and says so when smolvm does not confirm the stop: exited rejects, never hangs', async () => {
    const smolvm = fakeSmolvm({ stopFails: 'Error: vm busy' });
    const { rt, sp, egress } = runtime({ smolvm });
    const commondir = path.join(workspace, '.git', 'commondir');
    const launched = await rt.launch(specOf(), cmd());
    sp.children[0].finish(0);
    await expect(launched.exited).rejects.toThrow(/vm busy/);
    expect(fs.existsSync(commondir)).toBe(true);
    expect(egress.stop).not.toHaveBeenCalled();
  });

  it('leaves a placeholder dir the session replaced with another one', async () => {
    const { rt, sp } = runtime();
    const worktrees = path.join(workspace, '.git', 'worktrees');
    const launched = await rt.launch(specOf(), cmd());
    fs.rmdirSync(worktrees);
    fs.mkdirSync(worktrees);
    sp.children[0].finish(0);
    await launched.exited;
    expect(fs.existsSync(worktrees)).toBe(true);
  });

  // CI (ext4): a directory removed and made again got the very inode number back, and was taken for the placeholder.
  it('leaves a placeholder dir made again under the same inode number', async () => {
    const { rt, sp } = runtime();
    const worktrees = path.join(workspace, '.git', 'worktrees');
    const launched = await rt.launch(specOf(), cmd());
    await new Promise((r) => setTimeout(r, 5));
    fs.rmdirSync(worktrees);
    fs.mkdirSync(worktrees);
    // As ext4 does: the record names the new directory's inode number.
    const record = path.join(stateDir, 'machines', machineNameOf(workspace), 'placeholders.json');
    const held = JSON.parse(fs.readFileSync(record, 'utf8')).map((h: { path: string; ino: number }) => (h.path === worktrees ? { ...h, ino: fs.lstatSync(worktrees).ino } : h));
    fs.writeFileSync(record, JSON.stringify(held));
    sp.children[0].finish(0);
    await launched.exited;
    expect(fs.existsSync(worktrees)).toBe(true);
  });

  it('leaves a placeholder file that was changed', async () => {
    const { rt, sp } = runtime();
    const conf = path.join(workspace, '.git', 'config.worktree');
    const launched = await rt.launch(specOf(), cmd());
    fs.writeFileSync(conf, '[core]\n');
    sp.children[0].finish(0);
    await launched.exited;
    expect(fs.readFileSync(conf, 'utf8')).toBe('[core]\n');
  });
});

describePosix('sessions starting and leaving at once', () => {
  it('two launches at once make one machine and start it once', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true });
    const b = runtime({ smolvm, egress, pidAlive: () => true });
    await Promise.all([a.rt.launch(specOf(), cmd()), b.rt.launch(specOf(), cmd())]);
    expect(smolvm.verbs().filter((v) => v === 'create')).toHaveLength(1);
    expect(smolvm.verbs().filter((v) => v === 'start')).toHaveLength(1);
    expect(egress.ensure).toHaveBeenCalledTimes(1);
  });

  it('a session joining while the last one leaves is never left in a stopped machine', async () => {
    const smolvm = fakeSmolvm({ stopTakesMs: 30 });
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true });
    const b = runtime({ smolvm, egress, pidAlive: () => true });
    const first = await a.rt.launch(specOf(), cmd());
    a.sp.children[0].finish(0);
    // B arrives while A's stop is in flight.
    while (!smolvm.verbs().includes('stop')) await new Promise((r) => setTimeout(r, 1));
    const [, second] = await Promise.all([first.exited, b.rt.launch(specOf(), cmd())]);
    expect(smolvm.machines.get(machineNameOf(workspace))?.state).toBe('running');
    expect(second.pid).toBeDefined();
  });

  it('refuses to join a machine holding a mount this session may not see', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, [{ source: '/home/other/secrets', target: '/home/other/secrets', readOnly: false }]);
    liveSession(name);
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/\/home\/other\/secrets/);
    expect(sp.spawn).not.toHaveBeenCalled();
    // The other session's machine keeps running.
    expect(smolvm.machines.get(name)?.state).toBe('running');
  });

  it('refuses a session that would mount more than the one already in the machine may see', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    // The session in it has the workspace alone (a command's sandbox: no client state).
    smolvm.mounts.set(name, [{ source: workspace, target: workspace, readOnly: false }]);
    liveSession(name);
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(new RegExp(agentDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    expect(smolvm.calls.filter((c) => c.args[1] === 'mount' && c.args[2] === 'add')).toEqual([]);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('refuses to join a machine started under another network policy: one interceptor decides for it', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name, 'other', { ...specOf().network, allow: ['*.example.com'] });
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/different network policy/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('refuses to join when the machine\'s network policy was never recorded', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    fs.rmSync(path.join(stateDir, 'machines', name, 'network.json'));
    await expect(runtime({ smolvm }).rt.launch(specOf(), cmd())).rejects.toThrow(/different network policy/);
  });

  it('refuses to join a machine whose file protections differ: what is already open would stay writable', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    fs.writeFileSync(path.join(stateDir, 'machines', name, 'protections.json'), JSON.stringify({ pinned: [], readOnly: [], hidden: [] }));
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/different file protections/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('lets a second session join a workspace with no repository: the .git placeholder is planned as missing again', async () => {
    fs.rmSync(path.join(workspace, '.git'), { recursive: true });
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true });
    const b = runtime({ smolvm, egress, pidAlive: () => true });
    await a.rt.launch(specOf({ gitDir: null }), cmd());
    expect(fs.statSync(path.join(workspace, '.git')).isDirectory()).toBe(true);
    await b.rt.launch(specOf({ gitDir: null }), cmd());
    expect(b.sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('restarts a machine left running with no session in it: its interceptor is gone, and so are its mounts', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, [{ source: '/gone/session', target: '/gone/session', readOnly: false }]);
    const egress = fakeEgress();
    const { rt, sp } = runtime({ smolvm, egress });
    await rt.launch(specOf(), cmd());
    const v = smolvm.verbs();
    expect(v.indexOf('stop')).toBeLessThan(v.indexOf('start'));
    expect(egress.ensure).toHaveBeenCalledTimes(1);
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('waits for a lock a live process holds, and goes on once it is released', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${process.pid} other`);
    const { rt, sp } = runtime();
    const launching = rt.launch(specOf(), cmd());
    await new Promise((r) => setTimeout(r, 100));
    expect(sp.spawn).not.toHaveBeenCalled();
    fs.rmSync(lock);
    await launching;
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('waits while another launcher is breaking a stale lock', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '999999 gone');
    fs.writeFileSync(`${lock}.break`, String(process.pid));
    const { rt, sp } = runtime();
    const launching = rt.launch(specOf(), cmd());
    await new Promise((r) => setTimeout(r, 100));
    expect(sp.spawn).not.toHaveBeenCalled();
    expect(fs.existsSync(lock)).toBe(true);
    fs.rmSync(`${lock}.break`);
    await launching;
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });

  it('passes over a breaking turn whose launcher is gone, and goes on', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '999999 gone');
    fs.writeFileSync(`${lock}.break`, '999998 crashed');
    const { rt, sp } = runtime();
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    // Passed over, never removed (story review: removing it could remove a fresh one).
    expect(fs.readFileSync(`${lock}.break`, 'utf8')).toBe('999998 crashed');
  });

  it('passes over a breaking turn with no owner in it (a launcher killed while taking it) once it is old, and goes on', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '999999 gone');
    fs.writeFileSync(`${lock}.break`, '');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(`${lock}.break`, old, old);
    const { rt, sp } = runtime();
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(`${lock}.break`)).toBe(true);
  });

  it('never breaks a lock a live owner took after the stale one was seen', () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, '999999 gone');
    const staleIno = fs.statSync(lock).ino;
    // Before this launcher gets its turn, the stale lock is cleared and a live owner takes a new one.
    fs.rmSync(lock);
    fs.writeFileSync(lock, `${process.pid} live`);
    const { rt } = runtime();
    // Nothing removed, and it says so: a true here sent the caller round again at once, which spun
    // on a lock it could never take (story review: an ownerless lock pinned the CPU).
    expect((rt as unknown as { breakStaleLock(l: string, ino: number): boolean }).breakStaleLock(lock, staleIno)).toBe(false);
    expect(fs.readFileSync(lock, 'utf8')).toBe(`${process.pid} live`);
  });

  // 6386d4ac: after a crash or a reboot the pid a lock names can be another process's.
  it('takes over a lock whose pid is alive but is another process now (its identity differs)', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${process.pid} other boot-0/before`);
    const { rt, sp } = runtime();
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('names itself in the lock it holds, identity and all', async () => {
    const name = machineNameOf(workspace);
    const lock = path.join(stateDir, 'machines', name, 'lock');
    let held = '';
    const smolvm = fakeSmolvm({ execStdout: () => { if (!held) { try { held = fs.readFileSync(lock, 'utf8'); } catch { /* not held */ } } return ''; } });
    const { rt } = runtime({ smolvm });
    await rt.launch(specOf(), cmd());
    expect(held).toMatch(new RegExp(`^${process.pid} [0-9a-f]{16} boot-1/this$`));
  });

  it('takes over the lock of a process that is gone', async () => {
    const name = machineNameOf(workspace);
    fs.mkdirSync(path.join(stateDir, 'machines', name), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'machines', name, 'lock'), '999999');
    const { rt, sp } = runtime();
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
  });
});

describePosix('signalling through a pid file the session owns', () => {
  it('bounds the signalling exec and accepts nothing but a pid from the file', async () => {
    const { rt, smolvm } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    launched.kill('SIGINT');
    await settle();
    const kill = smolvm.execs().find((a) => a.join(' ').includes('kill -INT'))!;
    expect(flag(kill, '--timeout')).toBe('10s');
    const script = kill[kill.indexOf('-c') + 1];
    // Run the reader on the host's sh against crafted files: only a plain pid gets through.
    for (const [content, ok] of [['4242\n', true], ['1', false], ['0', false], ['12 13', false], ['$(touch /tmp/x)', false], ['', false]] as const) {
      const f = path.join(root, `pid-${Math.random()}`);
      fs.writeFileSync(f, content);
      const r = spawnSync('sh', ['-c', script.replace(/kill -INT -\$pid$/, 'echo "$pid"'), f], { encoding: 'utf8', timeout: 5000 });
      expect(r.status === 0 && r.stdout.trim() === '4242').toBe(ok);
    }
  });

  it('refuses a signal name that is not one', async () => {
    const { rt } = runtime();
    const launched = await rt.launch(specOf(), cmd());
    expect(launched.kill('TERM; reboot' as NodeJS.Signals)).toBe(false);
  });
});

describePosix('the AgEnFK server and the model key, from inside the machine', () => {
  const keySession = (over: Partial<SandboxSession> = {}) => specOf({ serverUrl: 'http://127.0.0.1:3123', maskedEnv: ['OPENAI_API_KEY'], ...over });

  type Started = { routes: unknown; secrets: Array<{ placeholder: string; value: string }>; ca: { certPem: string }; socketPath?: string };
  function injectorDeps() {
    const started: Started[] = [];
    const closed: number[] = [];
    const startInjector = vi.fn(async (o: Started) => {
      started.push(o);
      const n = started.length;
      return { port: 0, socket: o.socketPath, close: async () => { closed.push(n); } };
    });
    return { started, closed, startInjector };
  }

  // Story review 3: a key for a plain-http endpoint cannot be masked; it reaches the session as the
  // launcher warns, from smolvm's own environment (--secret-env), never on a command line.
  it('passes a plain key from the host environment, never on the command line', async () => {
    const { rt, sp } = runtime({ hostEnv: { PATH: '/host/bin', LOCAL_KEY: 'plain-key-not-real' } });
    await rt.launch({ ...specOf(), plainEnv: ['LOCAL_KEY', 'NOT_SET', 'bad name'] }, cmd());
    const [, args, opts] = sp.spawn.mock.calls[0] as unknown as [string, string[], { env?: NodeJS.ProcessEnv }];
    const secrets = args.flatMap((a, i) => (a === '--secret-env' ? [args[i + 1]] : []));
    expect(secrets).toEqual(['LOCAL_KEY=LOCAL_KEY']);
    expect(args.join(' ')).not.toContain('plain-key-not-real');
    expect(opts.env?.LOCAL_KEY).toBe('plain-key-not-real');
  });

  it('relays the session\'s AgEnFK server through the gateway: a route to a socket that reaches its relay, AGENFK_API_URL pointing there', async () => {
    let got = '';
    const relay = net.createServer((c) => c.on('data', (d) => { got += d; }));
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', () => r()));
    const relayPort = (relay.address() as net.AddressInfo).port;
    try {
      const egress = fakeEgress();
      const { rt, sp } = runtime({ egress, ...injectorDeps() });
      const launched = await rt.launch(keySession({ serverPort: relayPort, serverUrl: `http://127.0.0.1:${relayPort}` }), cmd());
      const route = egress.routes.find((r) => r.kind === 'relay') as Extract<Route, { kind: 'relay' }>;
      expect(route).toMatchObject({ kind: 'relay', port: relayPort });
      // What the decider sends to the route's socket arrives at the relay.
      await new Promise<void>((r) => { const c = net.connect(route.socket, () => { c.end('GET /health'); r(); }); });
      await vi.waitFor(() => expect(got).toBe('GET /health'));
      const args = (sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
      expect(args).toContain(`AGENFK_API_URL=http://${GATEWAY}:${relayPort}`);
      sp.children[0].finish(0);
      await launched.exited;
      expect(egress.routes).toEqual([]);
      // Its socket is gone with it.
      await expect(new Promise((res, rej) => { const c = net.connect(route.socket, () => { c.end(); res(true); }); c.on('error', rej); })).rejects.toThrow();
    } finally {
      await new Promise<void>((r) => relay.close(() => r()));
    }
  });

  // A client that sends and closes at once, before the forward reached the endpoint (a slow connect,
  // as under WSL2's mirrored networking): what it sent is still delivered, not dropped with the socket.
  it('a client that sends and closes before the forward connects: what it sent still reaches the endpoint', async () => {
    let got = '';
    const model = net.createServer((c) => c.on('data', (d) => { got += d; }));
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
    const port = (model.address() as net.AddressInfo).port;
    const connect = net.connect;
    // The forward's connect to the endpoint takes 200 ms (a lookup held back): the client is gone by then.
    const slow = vi.spyOn(net, 'connect').mockImplementation(((o: any, ...rest: any[]) => (o && typeof o === 'object' && o.port === port
      ? connect({ ...o, host: 'localhost', lookup: (_h: string, lo: any, cb: any) => setTimeout(() => (lo?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)), 200) }, ...rest)
      : (connect as any)(o, ...rest))) as any);
    try {
      const egress = fakeEgress();
      const { rt, sp } = runtime({ egress, ...injectorDeps() });
      const launched = await rt.launch(specOf({ inferenceHosts: [`127.0.0.1:${port}`] }), cmd());
      const route = egress.routes.find((r) => r.kind === 'forward') as Extract<Route, { kind: 'forward' }>;
      const client = net.connect(route.socket, () => { client.end('GET /v1/models'); });
      await new Promise((r) => client.once('close', r));
      await vi.waitFor(() => expect(got).toBe('GET /v1/models'), { timeout: 3000 });
      sp.children[0].finish(0);
      await launched.exited;
    } finally {
      slow.mockRestore();
      await new Promise<void>((r) => model.close(() => r()));
    }
  });

  // Review: the client gone, an answer it can no longer read must not hold the forward open for the
  // rest of the session (a paused socket with unread data never ends), whether its request was still
  // on its way (a slow connect) or long delivered (a client that cancels mid-answer).
  it('a client gone before the answer: the forward to the endpoint is closed, not kept for the session', async () => {
    for (const slowConnect of [true, false]) {
      let asked = false;
      // Answers once asked, though the client closed its side (as a streaming server does), then closes
      // its own: an answer nobody reads stays in the forward's buffer.
      const model = net.createServer({ allowHalfOpen: true }, (c) => {
        c.on('error', () => undefined);
        c.once('data', () => { asked = true; setTimeout(() => c.end('HTTP/1.1 200 OK\r\n\r\nan answer nobody reads'), 50); });
      });
      await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
      const port = (model.address() as net.AddressInfo).port;
      const connect = net.connect;
      const forwards: net.Socket[] = [];
      const spy = vi.spyOn(net, 'connect').mockImplementation(((o: any, ...rest: any[]) => {
        if (!(o && typeof o === 'object' && o.port === port)) return (connect as any)(o, ...rest);
        const t = slowConnect
          ? connect({ ...o, host: 'localhost', lookup: (_h: string, lo: any, cb: any) => setTimeout(() => (lo?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)), 200) }, ...rest)
          : (connect as any)(o, ...rest);
        forwards.push(t);
        return t;
      }) as any);
      try {
        const egress = fakeEgress();
        const { rt, sp } = runtime({ egress, ...injectorDeps() });
        const launched = await rt.launch(specOf({ inferenceHosts: [`127.0.0.1:${port}`] }), cmd());
        const route = egress.routes.find((r) => r.kind === 'forward') as Extract<Route, { kind: 'forward' }>;
        // Slow: it closes at once, its request still on its way. Otherwise: it goes once the request arrived.
        const client = net.connect(route.socket, () => { if (slowConnect) client.end('GET /v1/models'); else client.write('GET /v1/models'); });
        client.on('error', () => undefined);
        if (!slowConnect) { await vi.waitFor(() => expect(asked).toBe(true)); client.end(); }
        await vi.waitFor(() => expect(forwards).toHaveLength(1));
        const t = forwards[0];
        // Ended while the session runs on: not left to the session's own end.
        await vi.waitFor(() => expect(t.destroyed, `slow connect: ${slowConnect}`).toBe(true), { timeout: 4000 });
        expect(asked).toBe(true);
        sp.children[0].finish(0);
        await launched.exited;
      } finally {
        spy.mockRestore();
        await new Promise<void>((r) => model.close(() => r()));
      }
    }
  }, 20_000);

  // a9bc650c: a model server on the host's own loopback (an ssh tunnel, ollama) is reached through the gateway.
  it('routes a loopback inference endpoint to the host loopback: a forward route whose socket reaches it, gone with the session', async () => {
    let got = '';
    const model = net.createServer((c) => c.on('data', (d) => { got += d; }));
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
    const port = (model.address() as net.AddressInfo).port;
    try {
      const egress = fakeEgress();
      const { rt, sp } = runtime({ egress, ...injectorDeps() });
      const launched = await rt.launch(specOf({ inferenceHosts: [`127.0.0.1:${port}`] }), cmd());
      const route = egress.routes.find((r) => r.kind === 'forward') as Extract<Route, { kind: 'forward' }>;
      expect(route).toMatchObject({ kind: 'forward', host: '127.0.0.1', port });
      await new Promise<void>((r) => { const c = net.connect(route.socket, () => { c.end('GET /v1/models'); r(); }); });
      await vi.waitFor(() => expect(got).toBe('GET /v1/models'));
      sp.children[0].finish(0);
      await launched.exited;
      expect(egress.routes.filter((r) => r.kind === 'forward')).toEqual([]);
    } finally {
      await new Promise<void>((r) => model.close(() => r()));
    }
  });

  it('redirects the guest\'s loopback port to the gateway, as root, before the session starts', async () => {
    const { rt, smolvm } = runtime(injectorDeps());
    await rt.launch(specOf({ inferenceHosts: ['localhost:18888'] }), cmd());
    const script = loopbackRouteScript([{ host: 'localhost', port: 18888 }]);
    const ran = smolvm.calls.filter((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root' && c.args.at(-1) === script);
    expect(ran).toHaveLength(1);
  });

  it('changes no guest routing for a session without a loopback endpoint', async () => {
    const { rt, smolvm } = runtime(injectorDeps());
    await rt.launch(specOf(), cmd());
    expect(smolvm.calls.some((c) => c.args[1] === 'exec' && String(c.args.at(-1)).includes('route_localnet'))).toBe(false);
  });

  it('hands a keyed loopback endpoint to the key injector, not a plain forward', async () => {
    const egress = fakeEgress();
    const { rt } = runtime({ egress, ...injectorDeps() });
    await rt.launch(keySession({ inferenceHosts: ['localhost:18888'] }), cmd());
    expect(egress.routes.filter((r) => r.kind !== 'relay').map((r) => [r.kind, (r as { host: string }).host, (r as { port: number }).port]))
      .toEqual([['inject', 'localhost', 18888]]);
  });

  it('gives the guest a placeholder for the key, and the injector the real one: the key is on no command line', async () => {
    const egress = fakeEgress();
    const inj = injectorDeps();
    const { rt, sp, smolvm } = runtime({ egress, ...inj });
    const launched = await rt.launch(keySession(), cmd());
    const args = (sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    const env = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
    const placeholder = env.find((e) => e.startsWith('OPENAI_API_KEY='))!.slice('OPENAI_API_KEY='.length);
    expect(placeholder).not.toBe('sk-fake-not-real');
    expect(inj.started[0].secrets).toEqual([{ placeholder, value: 'sk-fake-not-real' }]);
    expect(inj.started[0].routes).toEqual([{ host: 'api.openai.com', port: 443 }]);
    expect(egress.routes).toContainEqual({ kind: 'inject', host: 'api.openai.com', port: 443, socket: inj.started[0].socketPath });
    const everyArg = [...smolvm.calls.map((c) => c.args), args].flat().join(' ');
    expect(everyArg).not.toContain('sk-fake-not-real');
    sp.children[0].finish(0);
    await launched.exited;
    expect(inj.closed).toEqual([1]);
    expect(egress.routes).toEqual([]);
  });

  it('has the guest trust the machine\'s CA beside the host\'s, for every client that reads a bundle', async () => {
    const inj = injectorDeps();
    const { rt, sp, smolvm } = runtime({ ...inj });
    await rt.launch(keySession(), cmd());
    const args = (sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    for (const v of ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']) expect(args).toContain(`${v}=/run/agenfk/ca-bundle.pem`);
    const setup = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root')!.args.at(-1) as string;
    expect(setup).toContain('/etc/smolvm-host-trust/ca-bundle.pem');
    expect(setup).toContain(inj.started[0].ca.certPem.trim().split('\n')[1]);
    expect(setup).not.toContain('PRIVATE KEY');
  });

  it('ends its session though a connection through its relay is still open', async () => {
    const relay = net.createServer(() => undefined);
    await new Promise<void>((r) => relay.listen(0, '127.0.0.1', () => r()));
    const relayPort = (relay.address() as net.AddressInfo).port;
    try {
      const egress = fakeEgress();
      const { rt, sp } = runtime({ egress, ...injectorDeps() });
      const launched = await rt.launch(keySession({ serverPort: relayPort, serverUrl: `http://127.0.0.1:${relayPort}` }), cmd());
      const route = egress.routes.find((r) => r.kind === 'relay') as Extract<Route, { kind: 'relay' }>;
      // Another session in the machine holds a connection to it open.
      const held = net.connect(route.socket);
      held.on('error', () => undefined);
      await new Promise((r) => held.once('connect', r));
      sp.children[0].finish(0);
      const ended = await Promise.race([launched.exited.then(() => 'ended'), new Promise((r) => setTimeout(() => r('hung'), 3000))]);
      expect(ended).toBe('ended');
      held.destroy();
    } finally {
      relay.closeAllConnections?.();
      await new Promise<void>((r) => relay.close(() => r()));
    }
  });

  it('gives every session in a machine the same placeholder for a key, so either injector can swap it', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    const b = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    await a.rt.launch(keySession(), cmd());
    await b.rt.launch(keySession(), cmd());
    const keyOf = (r: { sp: ReturnType<typeof fakeSpawn> }) => ((r.sp.spawn.mock.calls[0] as unknown as [string, string[]])[1]).find((x) => x.startsWith('OPENAI_API_KEY='));
    expect(keyOf(b)).toBe(keyOf(a));
  });

  it('refuses to join a machine whose sessions inject other keys or hosts', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    const b = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    await a.rt.launch(keySession(), cmd());
    await expect(b.rt.launch(keySession({ maskedEnv: ['OTHER_KEY'] }), cmd())).rejects.toThrow(/other model keys/);
  });

  // Story review 2 (LIFE-5): the same key name with another value is another account.
  it('refuses to join a machine whose sessions inject another value for the same key, and records no key in clear', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    const b = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps(), hostEnv: { OPENAI_API_KEY: 'sk-another-account-not-real', PATH: '/host/bin' } });
    await a.rt.launch(keySession(), cmd());
    await expect(b.rt.launch(keySession(), cmd())).rejects.toThrow(/other model keys/);
    const dir = path.join(stateDir, 'machines', machineNameOf(workspace));
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      expect(fs.readFileSync(path.join(dir, f), 'utf8'), f).not.toContain('sk-fake-not-real');
    }
  });

  it('refuses a command that would inject another value for a key the session in the machine injects', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const a = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    const inj = injectorDeps();
    const b = runtime({ smolvm, egress, pidAlive: () => true, ...inj, hostEnv: { OPENAI_API_KEY: 'sk-another-account-not-real', PATH: '/host/bin' } });
    await a.rt.launch(keySession(), cmd());
    const command = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }),
      session({ purpose: 'command', inferenceHosts: ['api.openai.com'], serverPort: 0, piAgentDir: undefined, maskedEnv: ['OPENAI_API_KEY'] }));
    await expect(b.rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace, processGroup: false })).rejects.toThrow(/other model keys/);
    expect(inj.started).toEqual([]);
    // With the session's own key it joins, and a command with no key at all always does.
    const c = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps() });
    await c.rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace, processGroup: false });
    const d = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps(), hostEnv: { PATH: '/host/bin' } });
    await d.rt.launch(buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }), session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined })), { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace, processGroup: false });
  });

  it('refuses a command injecting only some of the keys the session injects for a host', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    const env = { OPENAI_API_KEY: 'sk-fake-not-real', OTHER_KEY: 'sk-other-not-real', PATH: '/host/bin' };
    const a = runtime({ smolvm, egress, pidAlive: () => true, ...injectorDeps(), hostEnv: env });
    await a.rt.launch(keySession({ maskedEnv: ['OPENAI_API_KEY', 'OTHER_KEY'] }), cmd());
    const inj = injectorDeps();
    const b = runtime({ smolvm, egress, pidAlive: () => true, ...inj, hostEnv: env });
    const command = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }),
      session({ purpose: 'command', inferenceHosts: ['api.openai.com'], serverPort: 0, piAgentDir: undefined, maskedEnv: ['OPENAI_API_KEY'] }));
    await expect(b.rt.launch(command, { file: '/bin/sh', args: ['-c', 'true'], cwd: workspace, processGroup: false })).rejects.toThrow(/other model keys/);
    expect(inj.started).toEqual([]);
  });

  it('injects nothing for a key the host does not have set', async () => {
    const inj = injectorDeps();
    const egress = fakeEgress();
    const { rt, sp } = runtime({ egress, ...inj, hostEnv: {} });
    await rt.launch(keySession(), cmd());
    expect(inj.startInjector).not.toHaveBeenCalled();
    expect(egress.routes.filter((r) => r.kind === 'inject')).toEqual([]);
    const args = (sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args.some((a) => a.startsWith('OPENAI_API_KEY='))).toBe(false);
  });

  it('keeps the inference endpoint\'s own port', async () => {
    const inj = injectorDeps();
    const { rt } = runtime({ ...inj });
    await rt.launch(keySession({ inferenceHosts: ['llm.example.com:8443'] }), cmd());
    expect(inj.started[0].routes).toEqual([{ host: 'llm.example.com', port: 8443 }]);
  });
});

describePosix('a ChatGPT login held on the host, in the machine (b3a0992f)', () => {
  const loginSpec = (over: Partial<SandboxSession> = {}) => specOf({
    client: 'codex', piAgentDir: undefined, inferenceHosts: ['chatgpt.com'], clientHosts: ['auth.openai.com'],
    tokenLogin: { provider: 'openai', subject: 'dana', accountId: 'acct-1', answerHosts: ['auth.openai.com'] }, ...over,
  });
  const held = () => ({
    get: vi.fn(async () => 'live-1'),
    invalidate: vi.fn(async () => undefined),
    token: vi.fn(async () => ({ accessToken: 'live-1', expiresAt: Date.now() + 3_600_000, accountId: 'acct-1' })),
  });
  type Started = { routes: Array<{ host: string; port: number; answer?: (r: { method: string; path: string; body: Buffer }) => Promise<{ status: number; body: string }> }>; secrets: Array<{ placeholder: string; token?: unknown; value?: string }> };
  function injector() {
    const started: Started[] = [];
    const startInjector = vi.fn(async (o: Started & { socketPath?: string }) => { started.push(o); return { port: 0, socket: o.socketPath, close: async () => undefined }; });
    return { started, startInjector };
  }
  beforeEach(() => {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"tokens":{"access_token":"host-real-token","refresh_token":"host-real-refresh"}}\n');
  });
  const standInOf = (smolvm: ReturnType<typeof fakeSmolvm>) => {
    const cp = smolvm.copied.find((c) => /\/var\/lib\/agenfk\/own\/[0-9a-f]{16}-held\.seed$/.test(c.dest));
    expect(cp, 'a stand-in copied into the held store').toBeDefined();
    return { cp: cp!, auth: JSON.parse(cp!.content ?? 'null') };
  };

  it('copies a stand-in login into the machine\'s held store, root\'s alone: the account and placeholders, never the token or the host\'s file', async () => {
    const inj = injector();
    const { rt, smolvm } = runtime({ ...inj });
    await rt.launch(loginSpec(), cmd(), { tokenFor: () => held() });
    const { cp, auth } = standInOf(smolvm);
    expect(auth).toMatchObject({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-1', access_token: expect.stringMatching(/^airlock_/), refresh_token: expect.stringMatching(/^airlock_/) } });
    expect(auth.tokens.access_token).not.toBe(auth.tokens.refresh_token);
    expect(cp.content).not.toMatch(/live-1|host-real/);
    expect(cp.src).not.toBe(path.join(home, '.codex', 'auth.json'));
    expect(flag(cp.args, '--mode')).toBe('600');
    expect(flag(cp.args, '--uid')).toBe('0');
    // The launcher's copy of the stand-in is gone once copied.
    expect(fs.existsSync(cp.src)).toBe(false);
  });

  it('injects the token on chatgpt.com where the stand-in access token is, and answers auth.openai.com on the host, both routed through the injector', async () => {
    const inj = injector();
    const egress = fakeEgress();
    const { rt, smolvm } = runtime({ ...inj, egress });
    const token = held();
    await rt.launch(loginSpec(), cmd(), { tokenFor: (p) => { expect(p).toBe('openai'); return token; } });
    const { auth } = standInOf(smolvm);
    const [o] = inj.started;
    expect(o.routes.map((r) => ({ host: r.host, port: r.port, answered: !!r.answer }))).toEqual([
      { host: 'chatgpt.com', port: 443, answered: false },
      { host: 'auth.openai.com', port: 443, answered: true },
    ]);
    expect(o.secrets).toEqual([{ placeholder: auth.tokens.access_token, token }]);
    expect(egress.routes.filter((r) => r.kind === 'inject').map((r) => (r as Extract<Route, { kind: 'inject' }>).host).sort()).toEqual(['auth.openai.com', 'chatgpt.com']);
    // The host's answer to a refresh hands back the same stand-ins, so the injector keeps swapping them.
    const answer = o.routes[1].answer!;
    const r = await answer({ method: 'POST', path: '/oauth/token', body: Buffer.from(JSON.stringify({ grant_type: 'refresh_token', refresh_token: auth.tokens.refresh_token })) });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ access_token: auth.tokens.access_token, refresh_token: auth.tokens.refresh_token });
    expect(token.invalidate).toHaveBeenCalledWith('live-1');
  });

  it('gives the guest no env var for the login: codex reads it from its auth.json', async () => {
    const { rt, sp } = runtime({ ...injector() });
    await rt.launch(loginSpec(), cmd(), { tokenFor: () => held() });
    const args = (sp.spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(args.join(' ')).not.toMatch(/live-1|AGENFK_CODEX/);
  });

  it('a launch without a token source is refused before the machine starts its session', async () => {
    const { rt, sp } = runtime({ ...injector() });
    await expect(rt.launch(loginSpec(), cmd())).rejects.toThrow(/login[\s\S]*token source/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  // Review: each half of the fingerprint on its own, and the same login let in.
  for (const [what, other, refused] of [
    ['another person, the same account', { subject: 'eve', accountId: 'acct-1' }, true],
    ['the same person, another account', { subject: 'dana', accountId: 'acct-2' }, true],
    ['the same person and account', { subject: 'dana', accountId: 'acct-1' }, false],
  ] as const) {
    it(`a second session beside it with ${what} is ${refused ? 'refused: the stand-ins are the machine\'s' : 'let in'}`, async () => {
      const smolvm = fakeSmolvm();
      const a = runtime({ smolvm, ...injector() });
      await a.rt.launch(loginSpec(), cmd(), { tokenFor: () => held() });
      const b = runtime({ smolvm, ...injector() });
      const second = b.rt.launch(loginSpec({ tokenLogin: { provider: 'openai', ...other, answerHosts: ['auth.openai.com'] } }), cmd(), { tokenFor: () => held() });
      if (refused) await expect(second).rejects.toThrow(/other model keys/);
      else await expect(second).resolves.toBeDefined();
    });
  }
});

describePosix('the image of the machine (CGLAB-696 task 4)', () => {
  const OTHER = 'ghcr.io/acme/app-airlock:3';

  it('is the spec\'s machineImage when it names one: created from it and labelled with it', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch({ ...specOf(), machineImage: OTHER }, cmd());
    const create = smolvm.calls.find((c) => c.args[1] === 'create')!.args;
    expect(flag(create, '-I', '--image')).toBe(OTHER);
    expect(create).toContain(`agenfk.image=${OTHER}`);
  });

  it('is the runtime\'s own when the spec names none', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    expect(flag(smolvm.calls.find((c) => c.args[1] === 'create')!.args, '-I', '--image')).toBe(IMAGE);
  });

  it('makes the machine again when the spec names another image than the one it was made from', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'stopped', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } } } });
    await runtime({ smolvm }).rt.launch({ ...specOf(), machineImage: OTHER }, cmd());
    const v = smolvm.verbs();
    expect(v.indexOf('delete')).toBeGreaterThanOrEqual(0);
    expect(v.indexOf('delete')).toBeLessThan(v.indexOf('create'));
    expect(smolvm.machines.get(name)?.labels['agenfk.image']).toBe(OTHER);
  });
});

describePosix('guestPlanOf: the guest\'s own platform dirs (CGLAB-696 task 4)', () => {
  const plan = () => guestPlanOf(specOf(), workspace);
  const write = (rel: string, content = '{}') => {
    fs.mkdirSync(path.dirname(path.join(workspace, rel)), { recursive: true });
    fs.writeFileSync(path.join(workspace, rel), content);
  };

  it('binds no platform dir in a workspace with no package or Python project', () => {
    expect(plan().platform).toEqual([]);
  });

  it('gives the workspace\'s node_modules a store on the machine\'s disk: the host\'s is never what the guest sees', () => {
    write('package.json');
    const p = plan().platform;
    expect(p.map((x) => x.path)).toEqual([path.join(workspace, 'node_modules')]);
    expect(p[0].store.startsWith(`${GUEST_PLATFORM_ROOT}/`)).toBe(true);
    // Outside every mount: what the guest installs never lands on the host.
    expect(plan().mounts.some((m) => p[0].store.startsWith(m.guest))).toBe(false);
  });

  it('gives every package below the workspace its own node_modules store, but looks inside no node_modules', () => {
    write('package.json');
    write('packages/a/package.json');
    write('packages/b/package.json');
    write('node_modules/dep/package.json');
    const paths = plan().platform.map((x) => x.path).sort();
    expect(paths).toEqual([
      path.join(workspace, 'node_modules'),
      path.join(workspace, 'packages', 'a', 'node_modules'),
      path.join(workspace, 'packages', 'b', 'node_modules'),
    ]);
  });

  it('takes npm\'s install destinations from package-lock.json too: a workspace in a dot-directory or deeper than the walk (review 2)', () => {
    write('package.json');
    write('.tools/lint/package.json');
    const deep = 'a/b/c/d/e/f/g/h/i/j';
    write(`${deep}/package.json`);
    write('package-lock.json', JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': {}, 'node_modules/x': {}, 'node_modules/x/node_modules/y': {},
        '.tools/lint/node_modules/z': {}, [`${deep}/node_modules/w`]: {},
        // A workspace the lockfile names but the checkout does not have: nothing to bind onto.
        'gone/pkg/node_modules/q': {},
      },
    }));
    expect(plan().platform.map((x) => x.path).sort()).toEqual([
      path.join(workspace, '.tools', 'lint', 'node_modules'),
      path.join(workspace, deep, 'node_modules'),
      path.join(workspace, 'node_modules'),
    ].sort());
  });

  it('takes no install destination through a linked directory: root\'s bind would follow the link (second review 1)', () => {
    write('package.json');
    fs.mkdirSync(path.join(root, 'elsewhere', 'sub'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(workspace, 'lnk'));
    write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'lnk/sub/node_modules/x': {} } }));
    expect(plan().platform.map((x) => x.path)).toEqual([path.join(workspace, 'node_modules')]);
  });

  it('takes yarn\'s (and npm\'s) workspaces from package.json: a workspace in a dot-directory (second review 5)', () => {
    write('package.json', JSON.stringify({ workspaces: ['.tools/*', 'libs/core'] }));
    write('.tools/lint/package.json');
    write('libs/core/package.json');
    write('yarn.lock', '# yarn\n');
    expect(plan().platform.map((x) => x.path).sort()).toEqual([
      path.join(workspace, '.tools', 'lint', 'node_modules'),
      path.join(workspace, 'libs', 'core', 'node_modules'),
      path.join(workspace, 'node_modules'),
    ].sort());
  });

  it('takes no destination inside another platform dir: its path would run through that dir\'s store, which the session fills (third review 1)', () => {
    write('pyproject.toml', '[project]\nname = "x"\n');
    write('package.json');
    write('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { '': {}, '.venv/node_modules/x': {} } }));
    // The host's .venv exists: the destination inside it passes every host-side check.
    fs.mkdirSync(path.join(workspace, '.venv'));
    expect(plan().platform.map((x) => x.path).sort()).toEqual([path.join(workspace, '.venv'), path.join(workspace, 'node_modules')].sort());
  });

  it('says it cannot place every install destination when a workspace pattern is beyond it: ** or a brace (third review 3)', () => {
    write('package.json', JSON.stringify({ workspaces: ['.tools/**'] }));
    expect(plan().platformIncomplete).toMatch(/\.tools\/\*\*/);
    write('package.json', JSON.stringify({ workspaces: ['.tools/pkg-*'] }));
    expect(plan().platformIncomplete).toMatch(/pkg-\*/);
    write('package.json', JSON.stringify({ workspaces: ['libs/*'] }));
    expect(plan().platformIncomplete).toBeUndefined();
  });

  it('reads workspaces in the {packages: [...]} form too', () => {
    write('package.json', JSON.stringify({ workspaces: { packages: ['.tools/*'] } }));
    write('.tools/lint/package.json');
    expect(plan().platform.map((x) => x.path)).toContain(path.join(workspace, '.tools', 'lint', 'node_modules'));
  });

  it('takes pnpm\'s install destinations from its importers', () => {
    write('package.json');
    write('.config/tool/package.json');
    write('pnpm-lock.yaml', "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n\n  .config/tool:\n    dependencies: {}\n\npackages: {}\n");
    expect(plan().platform.map((x) => x.path).sort()).toEqual([
      path.join(workspace, '.config', 'tool', 'node_modules'),
      path.join(workspace, 'node_modules'),
    ].sort());
  });

  it('gives a Python project its own .venv', () => {
    write('pyproject.toml', '[project]\nname = "x"\n');
    expect(plan().platform.map((x) => x.path)).toEqual([path.join(workspace, '.venv')]);
  });

  it('keeps one store per directory, the same on every launch, none shared', () => {
    write('package.json');
    write('packages/a/package.json');
    const first = plan().platform;
    expect(plan().platform).toEqual(first);
    expect(new Set(first.map((x) => x.store)).size).toBe(first.length);
  });

  it('holds a platform dir the host does not have yet with an empty directory, so the guest\'s store has somewhere to go', () => {
    write('package.json');
    write('packages/a/package.json');
    fs.rmSync(path.join(workspace, 'node_modules'), { recursive: true, force: true });
    const p = plan();
    expect(p.placeholders).toEqual(expect.arrayContaining([
      { path: path.join(workspace, 'node_modules'), kind: 'dir' },
      { path: path.join(workspace, 'packages', 'a', 'node_modules'), kind: 'dir' },
    ]));
  });

  it('does not hold a platform dir the host already has', () => {
    write('package.json');
    expect(plan().placeholders.map((x) => x.path)).not.toContain(path.join(workspace, 'node_modules'));
  });

  it('refuses a platform dir that is a symbolic link: the bind would land where it points', () => {
    write('package.json');
    fs.rmSync(path.join(workspace, 'node_modules'), { recursive: true, force: true });
    fs.symlinkSync(home, path.join(workspace, 'node_modules'));
    expect(() => plan()).toThrow(/node_modules.*symbolic link/);
  });
});

describePosix('guestSetupScript: the platform dirs', () => {
  it('binds a platform dir only where the guest resolves it to itself: root never binds through a link (third review 1)', () => {
    // Run by sh, with mount and its helpers stubbed: one real dir, and one the session made a link to /usr/bin.
    const real = path.join(workspace, 'node_modules');
    const linked = path.join(workspace, 'pkg', 'node_modules');
    fs.mkdirSync(path.dirname(linked));
    fs.symlinkSync('/usr/bin', linked);
    const log = path.join(root, 'mounts.log');
    const lines = platformBindLines([{ path: real, store: '/var/lib/agenfk/platform/a' }, { path: linked, store: '/var/lib/agenfk/platform/b' }], 503, 20);
    const stubs = `mkdir() { :; }; chown() { :; }; mounted() { return 1; }; mount() { echo "$@" >> '${log}'; }`;
    const r = spawnSync('sh', ['-c', `set -e; ${stubs}; ${lines.join('; ')}`], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(fs.readFileSync(log, 'utf8').trim().split('\n')).toEqual([`--bind /var/lib/agenfk/platform/a ${real}`]);
  });

  it('binds each platform dir from its store, made and owned by the session user, once', () => {
    fs.writeFileSync(path.join(workspace, 'package.json'), '{}');
    const plan = guestPlanOf(specOf(), workspace);
    const store = plan.platform[0].store;
    const script = guestSetupScript(plan, 503, 20);
    expect(script).toContain(`mkdir -p '${store}'`);
    expect(script).toContain(`chown 503:20 '${store}'`);
    expect(script).toMatch(new RegExp(`mounted '${path.join(workspace, 'node_modules')}' \\|\\| mount --bind '${store}' '${path.join(workspace, 'node_modules')}'`));
  });
});

describePosix('guestSetupScript: the session user', () => {
  it('gives the session\'s uid and gid a passwd and group entry when the image has none: ssh refuses a user it cannot look up', () => {
    const script = guestSetupScript(guestPlanOf(specOf(), workspace), 503, 20, undefined, '/home/u');
    expect(script).toContain("getent group 20 >/dev/null || echo 'agenfk:x:20:' >> /etc/group");
    expect(script).toContain("getent passwd 503 >/dev/null || echo 'agenfk:x:503:20:AgEnFK session:/home/u:/bin/sh' >> /etc/passwd");
  });

  it('gives the session its HOME in that entry: the runtime passes the spec\'s', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch({ ...specOf(), home: '/home/someone' }, cmd());
    const setup = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root')!;
    expect(setup.args.join(' ')).toContain(':AgEnFK session:/home/someone:/bin/sh');
  });
});

describe('platformInstallOf: what installs the guest\'s dependencies', () => {
  const write = (rel: string, content: string) => fs.writeFileSync(path.join(workspace, rel), content);
  const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

  it('is nothing without a lockfile: no install that would rewrite one', () => {
    write('package.json', '{}');
    expect(platformInstallOf(workspace)).toBeNull();
  });

  it('is npm ci for package-lock.json, keyed by the lockfile\'s hash', () => {
    write('package.json', '{}');
    write('package-lock.json', '{"lockfileVersion":3}');
    expect(platformInstallOf(workspace)).toEqual({ lockfile: path.join(workspace, 'package-lock.json'), hash: sha('{"lockfileVersion":3}'), command: ['npm', 'ci'] });
  });

  it('is a frozen pnpm install for pnpm-lock.yaml, and a frozen yarn install for yarn.lock', () => {
    write('package.json', '{}');
    write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
    expect(platformInstallOf(workspace)?.command).toEqual(['pnpm', 'install', '--frozen-lockfile']);
    fs.rmSync(path.join(workspace, 'pnpm-lock.yaml'));
    write('yarn.lock', '# yarn\n');
    expect(platformInstallOf(workspace)?.command).toEqual(['yarn', 'install', '--frozen-lockfile']);
  });
});

describePosix('CONTAINED_INSTALL, run by sh with a stand-in cgroup (story review 3)', () => {
  // Lifecycle scripts the install runs are the repository's: one that daemonizes must not outlive
  // it. Root makes the cgroup, a child moves itself in before it becomes the session user, and
  // everything still in it is killed once the install ends - root's shell is not in it.
  let dir: string;
  let bin: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-contained-'));
    bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    // setpriv as a stand-in: records the user it was asked for, then runs what follows --
    // setpriv as a stand-in: records every argument it was given, then runs what follows --
    fs.writeFileSync(path.join(bin, 'setpriv'), '#!/bin/sh\nprintf "%s|" "$@" > "$SETPRIV_LOG"; while [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  // cgroup.procs as a FIFO with a collector, so every pid ever written to it is in procs.log (a
  // plain file would keep only the last one).
  const run = (inner: string) => {
    const g = path.join(dir, 'cg');
    fs.mkdirSync(g);
    fs.writeFileSync(path.join(g, 'cgroup.events'), 'populated 0\n');
    expect(spawnSync('mkfifo', [path.join(g, 'cgroup.procs')]).status).toBe(0);
    const collector = spawn('sh', ['-c', 'while :; do cat "$0" >> "$1"; done', path.join(g, 'cgroup.procs'), path.join(g, 'procs.log')], { stdio: 'ignore' });
    try {
      const r = spawnSync('sh', ['-c', CONTAINED_INSTALL, g, '503', '20', inner, 'stamp', 'h1'], {
        encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, SETPRIV_LOG: path.join(dir, 'setpriv.log'), MARK: path.join(dir, 'ran'), CG: g },
      });
      return { r, g, procs: () => fs.readFileSync(path.join(g, 'procs.log'), 'utf8').trim().split('\n') };
    } finally {
      collector.kill('SIGKILL');
    }
  };

  it('moves the install into the cgroup before it runs as the session user, and kills the cgroup after it ends', () => {
    // The repository's code (this script) checks it is already in the cgroup, as the very process
    // that was moved there (setpriv and sh exec in place, so the pid is the same).
    const { r, g, procs } = run('i=0; until grep -qx "$$" "$CG/procs.log" 2>/dev/null || [ $i -ge 40 ]; do sleep 0.05; i=$((i+1)); done; '
      + 'grep -qx "$$" "$CG/procs.log" && w=in || w=out; echo "$0 $1 $w $$" > "$MARK"; exit 0');
    expect(r.status, r.stderr).toBe(0);
    const [stamp, hash, where, pid] = fs.readFileSync(path.join(dir, 'ran'), 'utf8').trim().split(' ');
    expect([stamp, hash, where]).toEqual(['stamp', 'h1', 'in']);
    // the whole privilege drop: the session's uid and gid, and no supplementary groups
    expect(fs.readFileSync(path.join(dir, 'setpriv.log'), 'utf8').split('|').slice(0, 5)).toEqual(['--reuid=503', '--regid=20', '--clear-groups', '--', 'sh']);
    expect(fs.readFileSync(path.join(g, 'cgroup.kill'), 'utf8').trim()).toBe('1');
    // only the install's process was ever put in the cgroup: never the root shell that kills it
    expect(procs()).toEqual([pid]);
  });

  it('keeps the install\'s exit status, and kills the cgroup when it fails too', () => {
    const { r, g } = run('exit 7');
    expect(r.status).toBe(7);
    expect(fs.readFileSync(path.join(g, 'cgroup.kill'), 'utf8').trim()).toBe('1');
  });

  it('runs nothing when the cgroup cannot be made', () => {
    fs.writeFileSync(path.join(dir, 'cg'), 'not a dir');
    const r = spawnSync('sh', ['-c', CONTAINED_INSTALL, path.join(dir, 'cg'), '503', '20', 'echo ran > "$MARK"', 's', 'h'], {
      encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, SETPRIV_LOG: path.join(dir, 'setpriv.log'), MARK: path.join(dir, 'ran') },
    });
    expect(r.status).toBe(125);
    expect(fs.existsSync(path.join(dir, 'ran'))).toBe(false);
  });
});

describePosix('PLATFORM_INSTALL_SCRIPT, run by sh', () => {
  // The script as the guest runs it: sh -c SCRIPT <stamp> <hash> <command...>, in the workspace.
  let bin: string;
  let log: string;
  let stamp: string;
  beforeEach(() => {
    bin = path.join(root, 'bin');
    log = path.join(root, 'install.log');
    stamp = path.join(root, 'stamps', 'install.hash');
    fs.mkdirSync(bin);
    fs.mkdirSync(path.dirname(stamp));
    fs.writeFileSync(path.join(bin, 'fake-npm'), `#!/bin/sh\necho "$@" >> '${log}'\n[ -z "$FAIL" ]\n`, { mode: 0o755 });
  });
  const run = (hash: string, env: Record<string, string> = {}) => spawnSync('sh', ['-c', PLATFORM_INSTALL_SCRIPT, stamp, hash, 'fake-npm', 'ci'], {
    cwd: workspace, env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8',
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);

  it('installs on the first launch and records the lockfile\'s hash', () => {
    expect(run('h1').status).toBe(0);
    expect(calls()).toEqual(['ci']);
    expect(fs.readFileSync(stamp, 'utf8').trim()).toBe('h1');
  });

  it('does not install again while the lockfile is unchanged', () => {
    run('h1');
    expect(run('h1').status).toBe(0);
    expect(calls()).toEqual(['ci']);
  });

  it('installs again when the lockfile changed', () => {
    run('h1');
    expect(run('h2').status).toBe(0);
    expect(calls()).toEqual(['ci', 'ci']);
    expect(fs.readFileSync(stamp, 'utf8').trim()).toBe('h2');
  });

  it('forgets the last install when a reinstall fails: going back to that lockfile installs again (review 4)', () => {
    run('h1');
    expect(run('h2', { FAIL: '1' }).status).not.toBe(0);
    expect(run('h1').status).toBe(0);
    expect(calls()).toEqual(['ci', 'ci', 'ci']);
  });

  it('is not held up by a FIFO the session planted as the stamp: it installs and replaces it (review 7)', () => {
    spawnSync('mkfifo', [stamp]);
    const r = spawnSync('sh', ['-c', PLATFORM_INSTALL_SCRIPT, stamp, 'h1', 'fake-npm', 'ci'], {
      cwd: workspace, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 5000,
    });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(0);
    expect(fs.lstatSync(stamp).isFile()).toBe(true);
    expect(fs.readFileSync(stamp, 'utf8').trim()).toBe('h1');
  });

  it('fails, and records nothing, when the install fails: the next launch tries again', () => {
    expect(run('h1', { FAIL: '1' }).status).not.toBe(0);
    expect(fs.existsSync(stamp)).toBe(false);
    run('h1');
    expect(calls()).toEqual(['ci', 'ci']);
  });
});

describePosix('a session in a machine with dependencies to install', () => {
  const lock = '{"lockfileVersion":3}';
  beforeEach(() => {
    fs.writeFileSync(path.join(workspace, 'package.json'), '{}');
    fs.writeFileSync(path.join(workspace, 'package-lock.json'), lock);
  });
  const installExec = (smolvm: ReturnType<typeof fakeSmolvm>) => smolvm.calls.find((c) => c.args[1] === 'exec' && c.args.includes(PLATFORM_INSTALL_SCRIPT));

  it('installs them in the guest as the session user, in the workspace, after the protections and before the session', async () => {
    const { rt, smolvm, sp } = runtime();
    await rt.launch(specOf(), cmd());
    const install = installExec(smolvm);
    expect(install).toBeTruthy();
    // Root puts it in a cgroup of its own, then it runs as the session user (story review 3).
    expect(flag(install!.args, '-u', '--user')).toBe('root');
    const contained = install!.args.slice(install!.args.indexOf(CONTAINED_INSTALL) + 1, install!.args.indexOf(PLATFORM_INSTALL_SCRIPT));
    expect(contained).toEqual([expect.stringMatching(/^\/sys\/fs\/cgroup\/agenfk\/install-[0-9a-f]+$/), '503', '20']);
    expect(flag(install!.args, '-w', '--workdir')).toBe(workspace);
    const tail = install!.args.slice(install!.args.indexOf(PLATFORM_INSTALL_SCRIPT) + 2);
    expect(tail).toEqual([crypto.createHash('sha256').update(lock).digest('hex'), 'npm', 'ci']);
    const setup = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root')!;
    const order = (c: { args: string[] }) => smolvm.run.mock.invocationCallOrder[smolvm.calls.indexOf(c as any)];
    expect(order(setup)).toBeLessThan(order(install!));
    expect(order(install!)).toBeLessThan(sp.spawn.mock.invocationCallOrder[0]);
  });

  // Story review 3 (fix review): the install may be killed by its timeout before its own cleanup
  // runs; the launcher ends the cgroup itself once the install exec settles, and refuses to start
  // the session when it cannot.
  const cleanupOf = (smolvm: ReturnType<typeof fakeSmolvm>, cgroup: string) => smolvm.calls.find((c) => c.args[1] === 'exec' && c.args.includes(KILL_INSTALL_CGROUP) && c.args.includes(cgroup));
  it('ends the install\'s cgroup itself after the install, even when the install timed out', async () => {
    for (const execFails of [undefined, (a: string[]) => (a.includes(PLATFORM_INSTALL_SCRIPT) ? 'Error: exec timed out after 600s' : null)]) {
      const smolvm = fakeSmolvm({ execFails });
      const { rt, sp } = runtime({ smolvm, warn: () => undefined });
      const launched = await rt.launch(specOf(), cmd());
      const install = installExec(smolvm)!;
      const cgroup = install.args[install.args.indexOf(CONTAINED_INSTALL) + 1];
      const cleanup = cleanupOf(smolvm, cgroup);
      expect(cleanup).toBeTruthy();
      expect(flag(cleanup!.args, '-u', '--user')).toBe('root');
      const order = (c: { args: string[] }) => smolvm.run.mock.invocationCallOrder[smolvm.calls.indexOf(c as any)];
      expect(order(cleanup!)).toBeGreaterThan(order(install));
      expect(order(cleanup!)).toBeLessThan(sp.spawn.mock.invocationCallOrder[0]);
      sp.children[0].finish(0);
      await launched.exited;
    }
  });

  it('starts no session when what the install started cannot be ended', async () => {
    const smolvm = fakeSmolvm({ execFails: (a) => (a.includes(KILL_INSTALL_CGROUP) ? 'still populated' : null) });
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow(/could not end what the dependency install started[\s\S]*still populated/);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('gives each install a cgroup of its own (story review 3)', async () => {
    const a = runtime();
    const first = await a.rt.launch(specOf(), cmd());
    const g1 = installExec(a.smolvm)!.args[installExec(a.smolvm)!.args.indexOf(CONTAINED_INSTALL) + 1];
    a.sp.children[0].finish(0);
    await first.exited;
    const b = runtime();
    await b.rt.launch(specOf(), cmd());
    expect(installExec(b.smolvm)!.args[installExec(b.smolvm)!.args.indexOf(CONTAINED_INSTALL) + 1]).not.toBe(g1);
  });

  it('bounds the install: a hung lifecycle script cannot hold the machine\'s lock forever (review 7)', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    expect(flag(installExec(smolvm)!.args, '--timeout')).toMatch(/^\d+s$/);
  });

  it('keeps the host\'s model keys out of the install', async () => {
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    expect(installExec(smolvm)!.args.join(' ')).not.toContain('sk-fake-not-real');
  });

  it('starts the session anyway when the install fails, and says so with what the installer said', async () => {
    const warnings: string[] = [];
    const smolvm = fakeSmolvm({ execFails: (args) => (args.includes(PLATFORM_INSTALL_SCRIPT) ? 'npm ERR! 404 left-pad' : null) });
    const { rt, sp } = runtime({ smolvm, warn: (m: string) => warnings.push(m) });
    await rt.launch(specOf(), cmd());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    expect(warnings.join('\n')).toMatch(/npm ci.*failed[\s\S]*npm ERR! 404 left-pad/);
  });

  it('installs nothing, and says why, when it cannot place every install destination (third review 3)', async () => {
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ workspaces: ['.tools/{lint,build}'] }));
    const warnings: string[] = [];
    const { rt, smolvm } = runtime({ warn: (m: string) => warnings.push(m) });
    await rt.launch(specOf(), cmd());
    expect(installExec(smolvm)).toBeUndefined();
    expect(warnings.join('\n')).toMatch(/\.tools\/\{lint,build\}[\s\S]*not installed/);
  });

  it('installs nothing when the workspace has no lockfile', async () => {
    fs.rmSync(path.join(workspace, 'package-lock.json'));
    const { rt, smolvm } = runtime();
    await rt.launch(specOf(), cmd());
    expect(installExec(smolvm)).toBeUndefined();
  });

  it('joining a running machine, makes no platform bind and holds no platform dir: root would follow a link the session in it swapped in (review 3, second review 1)', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    fs.mkdirSync(path.join(workspace, 'packages', 'b'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'packages', 'b', 'package.json'), '{}');
    fs.rmSync(path.join(workspace, 'node_modules'), { recursive: true, force: true });
    await runtime({ smolvm }).rt.launch(specOf(), cmd());
    expect(fs.existsSync(path.join(workspace, 'packages', 'b', 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'node_modules'))).toBe(false);
    const setup = smolvm.calls.find((c) => c.args[1] === 'exec' && flag(c.args, '-u', '--user') === 'root')!;
    expect(setup.args.join(' ')).not.toContain('mount --bind \'/var/lib/agenfk/platform');
  });

  it('refuses to join a running machine made from another image than this launch needs: the policy\'s image would not run (second review 2)', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch({ ...specOf(), machineImage: 'ghcr.io/acme/hardened:1' }, cmd())).rejects.toThrow(/another session[\s\S]*ghcr\.io\/acme\/hardened:1/i);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('waits for another launcher\'s start longer than an install may take (second review 6)', () => {
    expect(LOCK_TIMEOUT_MS / 1000).toBeGreaterThan(Number.parseInt(INSTALL_TIMEOUT, 10) + 60);
  });

  it('does not install under a session already in the machine: its dependencies would change beneath it', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    await runtime({ smolvm }).rt.launch(specOf(), cmd());
    expect(installExec(smolvm)).toBeUndefined();
  });
});

describePosix('airlock reset', () => {
  it('deletes the workspace\'s machine', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'running', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } } } });
    const { rt } = runtime({ smolvm });
    expect(await rt.reset(workspace)).toBe('deleted');
    expect(smolvm.machines.has(name)).toBe(false);
  });

  it('refuses to delete a machine of that name that belongs to another workspace', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'stopped', image: IMAGE, labels: { 'agenfk.workspace': '/somewhere/else', 'agenfk.image': IMAGE } } } });
    await expect(runtime({ smolvm }).rt.reset(workspace)).rejects.toThrow(/\/somewhere\/else/);
    expect(smolvm.machines.has(name)).toBe(true);
    expect(smolvm.verbs()).not.toContain('stop');
  });

  it('says so when the workspace has no machine', async () => {
    expect(await runtime().rt.reset(workspace)).toBe('absent');
  });

  it('refuses while a session is in the machine', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: { state: 'running', image: IMAGE, labels: { 'agenfk.workspace': workspace, 'agenfk.image': IMAGE } } } });
    const sessions = path.join(stateDir, 'machines', name, 'sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.writeFileSync(path.join(sessions, 'live.json'), JSON.stringify({ pid: process.pid }));
    await expect(runtime({ smolvm }).rt.reset(workspace)).rejects.toThrow(/session/);
    expect(smolvm.machines.has(name)).toBe(true);
  });

  it('runAirlockReset prints what happened and exits 0, or the refusal and 1', async () => {
    const out: string[] = [];
    expect(await runAirlockReset(workspace, { reset: async () => 'deleted', log: (m) => out.push(m) })).toBe(0);
    expect(out.join('\n')).toContain(workspace);
    expect(await runAirlockReset(workspace, { reset: async () => 'absent', log: (m) => out.push(m) })).toBe(0);
    expect(await runAirlockReset(workspace, { reset: async () => { throw new Error('a session is running'); }, log: (m) => out.push(m) })).toBe(1);
    expect(out.join('\n')).toContain('a session is running');
  });
});

describe('buildSandboxSpec, for a runtime that mounts', () => {
  it('names the workspace, the home and the temp dirs a machine keeps its own', () => {
    const spec = specOf();
    expect(spec.workspace).toBe(workspace);
    expect(spec.home).toBe(home);
    expect(spec.filesystem.privateTemp).toEqual([tmpDir]);
  });

  it('names the relay port for a client session, and none for a command', () => {
    expect(specOf({ serverPort: 3123 }).relayPort).toBe(3123);
    expect(specOf({ purpose: 'command' }).relayPort).toBeUndefined();
  });
});

/**
 * CGLAB-696 task 5: a command the AgEnFK server runs (verify, the suite) runs in the workspace's
 * machine - its image, its dependencies. Most often a pi session is in it: pi calls agenfk verify.
 * The command joins it, in a mount namespace of its own made as root, which applies the command's
 * protections and hides the session's other mounts (pi's state) at their paths, then becomes the
 * host user. The machine's network is the one decider's: it stays what it is. ACCEPTED LIMIT (user
 * decision 2026-10-30): not a boundary - through the session's /proc view the command reaches what
 * the session does, its relay to the AgEnFK server included.
 */
describePosix('a command the server runs, in the workspace machine (CGLAB-696 task 5)', () => {
  const commandSpec = (): SandboxSpec => buildSandboxSpec(
    normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['registry.npmjs.org'] } }),
    session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined }),
  );
  const npmTest = () => ({ file: '/bin/sh', args: ['-c', 'npm test'], cwd: workspace, processGroup: false });
  const spawnArgs = (sp: ReturnType<typeof fakeSpawn>) => sp.spawn.mock.calls[0][1] as string[];
  /** The script root runs in the command's namespace before it becomes the user. */
  const nsSetup = (args: string[]) => args[args.indexOf(COMMAND_IN_NAMESPACE) + 1];
  const inSession = () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name);
    return { name, smolvm };
  };

  it('joins the machine a pi session is in, though its network, keys, mounts and protections differ', async () => {
    const { smolvm } = inSession();
    const { rt, sp, egress } = runtime({ smolvm });
    await rt.launch(commandSpec(), npmTest());
    expect(sp.spawn).toHaveBeenCalledTimes(1);
    expect(smolvm.verbs()).not.toContain('start');
    expect(smolvm.verbs()).not.toContain('update');
    expect(smolvm.calls.filter((c) => c.args[1] === 'mount' && c.args[2] === 'add')).toEqual([]);
    // No route of its own to the server or an injector. The session's stay, and the command can
    // use them (accepted limit, user decision 2026-10-30): this checks only that it adds none.
    expect(egress.addRoute).not.toHaveBeenCalled();
  });

  it('leaves what the session in the machine holds as it is: no setup across the whole machine', async () => {
    const { name, smolvm } = inSession();
    const protections = fs.readFileSync(path.join(stateDir, 'machines', name, 'protections.json'), 'utf8');
    await runtime({ smolvm }).rt.launch(commandSpec(), npmTest());
    // Root's only for the command's own cgroup (story review 2), never the machine's protections.
    expect(smolvm.execs().filter((a) => flag(a, '-u') === 'root' && !/cgroup\.(procs|kill)/.test(a.join(' ')))).toEqual([]);
    expect(fs.readFileSync(path.join(stateDir, 'machines', name, 'protections.json'), 'utf8')).toBe(protections);
  });

  it('runs as root in a namespace of its own that hides the session\'s other mounts and applies the command\'s protections, then becomes the host user', async () => {
    const { smolvm } = inSession();
    const { rt, sp } = runtime({ smolvm });
    await rt.launch(commandSpec(), npmTest());
    const args = spawnArgs(sp);
    expect(flag(args, '-u')).toBe('root');
    expect(flag(args, '-w')).toBe(workspace);
    expect(args).toContain(COMMAND_IN_NAMESPACE);
    const setup = nsSetup(args);
    // pi's state is the session's: hidden at its path in the command's namespace (not a
    // boundary: /proc/<pid>/root shows the session's view - accepted limit).
    expect(setup).toContain(`hide_dir '${agentDir}'`);
    // The command's own protections, inside the workspace.
    expect(setup).toContain(`ro '${path.join(workspace, '.agenfk')}'`);
    expect(setup).toContain(`ro '${path.join(workspace, '.git', 'hooks')}'`);
    // Then the user, the session's pid file, and the command - as given.
    const after = args.slice(args.indexOf(COMMAND_IN_NAMESPACE) + 2);
    expect(after.slice(0, 2)).toEqual(['503', '20']);
    expect(after[2]).toMatch(/^\/run\/agenfk\/sessions\/[0-9a-f]{16}\.pid$/);
    expect(after.slice(3)).toEqual(['/bin/sh', '-c', 'npm test']);
  });

  it('a signal reaches the command through the same pid file, as the host user', async () => {
    const { smolvm } = inSession();
    const { rt, sp } = runtime({ smolvm });
    const launched = await rt.launch(commandSpec(), npmTest());
    const pidFile = spawnArgs(sp)[spawnArgs(sp).indexOf(COMMAND_IN_NAMESPACE) + 4];
    expect(launched.kill('SIGTERM')).toBe(true);
    await settle();
    const kill = smolvm.execs().find((a) => a.join(' ').includes('kill -TERM'));
    expect(flag(kill!, '-u')).toBe('503:20');
    expect(kill).toContain(pidFile);
  });

  it('is refused when it needs a mount the machine does not hold: the session may not see it', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    // A session elsewhere holds only pi's state: the workspace would have to be mounted under it.
    smolvm.mounts.set(name, [{ source: agentDir, target: agentDir, readOnly: false }]);
    liveSession(name);
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(commandSpec(), npmTest())).rejects.toThrow(/Another session is in the Airlock machine.*mount/s);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('is refused when the session holds a mount above the workspace: hiding it would hide the workspace', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, [...sameMounts(), { source: path.dirname(workspace), target: path.dirname(workspace), readOnly: false }]);
    liveSession(name);
    const { rt, sp } = runtime({ smolvm });
    await expect(rt.launch(commandSpec(), npmTest())).rejects.toThrow(/nothing was launched/i);
    expect(sp.spawn).not.toHaveBeenCalled();
  });

  it('keeps the machine running for the session when it ends, and the session\'s for it', async () => {
    const { name, smolvm } = inSession();
    const { rt, sp } = runtime({ smolvm });
    const launched = await rt.launch(commandSpec(), npmTest());
    sp.children[0].finish(0);
    expect(await launched.exited).toEqual({ code: 0, signal: null });
    expect(smolvm.verbs()).not.toContain('stop');
    expect(smolvm.machines.get(name)!.state).toBe('running');
  });

  it('a client session still may not join a machine on other terms: only a command does', async () => {
    const name = machineNameOf(workspace);
    const smolvm = fakeSmolvm({ machines: { [name]: running(name) } });
    smolvm.mounts.set(name, sameMounts());
    liveSession(name, 'other', commandSpec().network);
    await expect(runtime({ smolvm }).rt.launch(specOf(), cmd())).rejects.toThrow(/different network policy/);
  });

  it('alone, it starts the machine under the command\'s network, with no relay, and still runs in its own namespace', async () => {
    const { rt, smolvm, sp, egress } = runtime();
    const spec = commandSpec();
    await rt.launch(spec, npmTest());
    const update = smolvm.calls.find((c) => c.args[1] === 'update')!;
    expect(update.args.slice(4)).toEqual(allowListArgs(spec.network));
    expect(smolvm.verbs()).toContain('start');
    expect(egress.addRoute).not.toHaveBeenCalled();
    expect(spawnArgs(sp)).toContain(COMMAND_IN_NAMESPACE);
    // Nothing of the session's to hide: nothing is mounted but the workspace.
    expect(nsSetup(spawnArgs(sp))).not.toContain(agentDir);
  });

  it('gets the spec\'s env and HOME, never the host\'s PATH', async () => {
    const { smolvm } = inSession();
    const { rt, sp } = runtime({ smolvm });
    const spec = commandSpec();
    spec.env.CI = '1';
    await rt.launch(spec, npmTest());
    const env = spawnArgs(sp).flatMap((a, i, all) => (all[i - 1] === '-e' ? [a] : []));
    expect(env).toEqual(expect.arrayContaining(['CI=1', `HOME=${home}`, 'TMPDIR=/tmp', 'AGENFK_AIRLOCK_SANDBOX=command']));
    expect(env.some((e) => e.startsWith('PATH='))).toBe(false);
  });
});

/**
 * COMMAND_IN_NAMESPACE, run by a real sh with stand-ins for util-linux's unshare, setpriv and
 * setsid that record how they were called and run what they are given.
 */
describe.skipIf(process.platform === 'win32')('COMMAND_IN_NAMESPACE, run by sh', () => {
  let bin: string;
  let log: string;
  beforeEach(() => {
    bin = path.join(root, 'bin');
    log = path.join(root, 'calls.log');
    fs.mkdirSync(bin);
    // Each logs its arguments, drops its own options up to --, and runs the rest.
    for (const tool of ['unshare', 'setpriv']) {
      fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> ${JSON.stringify(log)}\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
    }
    // GH-371: as util-linux's does for a process-group leader, it forks, and returns at once unless -w.
    fs.writeFileSync(path.join(bin, 'setsid'), FORKING_SETSID(log), { mode: 0o755 });
    // The leader waits to be in its cgroup, which only the machine's kernel says (story review 2).
    fs.writeFileSync(path.join(bin, 'grep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  });
  const run = (setup: string, command: string[], pathDirs = [bin, '/usr/bin', '/bin']) => spawnSync('/bin/sh', [
    '-c', COMMAND_IN_NAMESPACE, setup, '503', '20', path.join(root, 'cmd.pid'), ...command,
  ], { encoding: 'utf8', cwd: root, env: { PATH: pathDirs.join(':') } });

  it('applies the setup in a private mount namespace, becomes the user, and runs the command as a session leader with its exit code', () => {
    const r = run('echo setup-ran > setup.out', ['sh', '-c', 'echo "$1" > ran.out; exit 4', 'sh', 'an arg']);
    expect(r.status).toBe(4);
    expect(fs.readFileSync(path.join(root, 'setup.out'), 'utf8')).toBe('setup-ran\n');
    expect(fs.readFileSync(path.join(root, 'ran.out'), 'utf8')).toBe('an arg\n');
    const calls = fs.readFileSync(log, 'utf8');
    expect(calls).toMatch(/^unshare .*--mount.*--propagation private/m);
    expect(calls).toMatch(/^setpriv .*--reuid=503 --regid=20 --clear-groups/m);
    expect(calls).toMatch(/^setsid -w /m);
    // The pid file holds the command's pid, for a signal to find.
    expect(fs.readFileSync(path.join(root, 'cmd.pid'), 'utf8')).toMatch(/^\d+\n$/);
  });

  it('a setup that fails: the command never runs, 125 with the reason', () => {
    const r = run('exit 3', ['sh', '-c', 'echo ran > ran.out']);
    expect(r.status).toBe(125);
    expect(r.stderr).toMatch(/could not apply the command's protections/);
    expect(fs.existsSync(path.join(root, 'ran.out'))).toBe(false);
    expect(fs.readFileSync(log, 'utf8')).not.toMatch(/^setpriv/m);
  });

  it('an image without util-linux\'s unshare, setpriv or setsid: the command never runs, 125 with the reason', () => {
    for (const missing of ['unshare', 'setpriv', 'setsid']) {
      fs.rmSync(log, { force: true });
      const partial = path.join(root, `bin-no-${missing}`);
      fs.mkdirSync(partial);
      for (const t of ['unshare', 'setpriv', 'setsid'].filter((x) => x !== missing)) fs.copyFileSync(path.join(bin, t), path.join(partial, t));
      for (const t of fs.readdirSync(partial)) fs.chmodSync(path.join(partial, t), 0o755);
      // Only sh beside the stand-ins: a real util-linux in /bin or /usr/bin (Linux) must not stand in for the missing one.
      fs.symlinkSync('/bin/sh', path.join(partial, 'sh'));
      const r = run('echo setup-ran > setup.out', ['sh', '-c', 'echo ran > ran.out'], [partial]);
      expect(r.status, missing).toBe(125);
      expect(r.stderr, missing).toMatch(new RegExp(`${missing}.*util-linux|util-linux.*${missing}`));
      expect(fs.existsSync(path.join(root, 'ran.out')), missing).toBe(false);
      expect(fs.existsSync(path.join(root, 'setup.out')), missing).toBe(false);
    }
  });
});

/**
 * Review 01a18ca1: the server kills a command's host process group with SIGKILL on a timeout, and
 * a host-side `smolvm machine exec` that dies leaves its command running in the guest (measured).
 * A watchdog of its own, outside that group, ends the guest command when the launcher is gone.
 */
describePosix('a launcher killed outright (review 01a18ca1)', () => {
  it('starts a watchdog that, once this process is gone, has the session reaped (story review 2)', async () => {
    const { rt, sp, watchdog } = runtime();
    await rt.launch(specOf(), cmd());
    expect(watchdog.start).toHaveBeenCalledTimes(1);
    const args = watchdog.start.mock.calls[0][0];
    const pidFile = (sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!;
    const id = path.basename(pidFile, '.pid');
    expect(args).toEqual(['/usr/bin/node', '/opt/agenfk/cli.js', 'airlock', 'reap', '--machine', machineNameOf(workspace), '--session', id, '--workspace', workspace]);
  });

  it('stops the watchdog only once the leftovers in the guest are killed: the launcher may die meanwhile', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp, watchdog } = runtime({ smolvm });
    const launched = await rt.launch(specOf(), cmd());
    let stoppedAtLeftovers: number | null = null;
    smolvm.run.mockImplementation(((orig) => async (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args.join(' ').includes('cgroup.kill')) stoppedAtLeftovers = watchdog.stopped;
      return orig(args, opts);
    })(smolvm.run.getMockImplementation()!) as any);
    sp.children[0].finish(0);
    await launched.exited;
    expect(stoppedAtLeftovers).toBe(0);
    expect(watchdog.stopped).toBe(1);
  });

  // Story review 2 (LIFE-4): the reaper does what the dead launcher's finish would have.
  it('reaps a dead launcher\'s session: kills its cgroup, drops its record, and stops the machine nobody else is in', async () => {
    const smolvm = fakeSmolvm();
    const egress = fakeEgress();
    let alive = true;
    const { rt, sp } = runtime({ smolvm, egress, pidAlive: (pid: number) => alive && pid === process.pid });
    await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    alive = false;
    const name = machineNameOf(workspace);
    const reaper = runtime({ smolvm, egress, pidAlive: () => false });
    await reaper.rt.reap({ machine: name, session: id, workspace });
    const kill = smolvm.execs().find((a) => flag(a, '-u') === 'root' && a.join(' ').includes(`/sys/fs/cgroup/agenfk/${id}`) && a.join(' ').includes('cgroup.kill'));
    // Marked reaped first, where only root writes: a leader that comes late runs nothing, nor is it moved.
    expect(kill?.join(' ')).toContain('/run/agenfk/reaped');
    expect(fs.existsSync(path.join(stateDir, 'machines', name, 'sessions', `${id}.json`))).toBe(false);
    expect(smolvm.verbs()).toContain('stop');
    expect(egress.stop).toHaveBeenCalledWith(name);
  });

  it('reaps a session but leaves the machine running for another live session', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp } = runtime({ smolvm, pidAlive: () => true });
    await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    liveSession(machineNameOf(workspace));
    const reaper = runtime({ smolvm, pidAlive: (pid: number) => pid === process.pid });
    await reaper.rt.reap({ machine: machineNameOf(workspace), session: id, workspace });
    expect(smolvm.verbs()).not.toContain('stop');
  });

  it('reaps nothing when the machine is not the workspace\'s', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp } = runtime({ smolvm, pidAlive: () => true });
    await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    const before = smolvm.calls.length;
    await expect(runtime({ smolvm }).rt.reap({ machine: machineNameOf(workspace), session: id, workspace: path.join(root, 'elsewhere') })).rejects.toThrow(/machine/);
    expect(smolvm.calls.length).toBe(before);
    expect(fs.existsSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions', `${id}.json`))).toBe(true);
  });

  it('keeps the session\'s record when what it left could not be killed: a later reap tries again', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp } = runtime({ smolvm, pidAlive: () => true });
    await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    const failing = fakeSmolvm({ execFails: (a) => (a.join(' ').includes('cgroup.kill') ? 'still populated' : null) });
    failing.machines.set(machineNameOf(workspace), smolvm.machines.get(machineNameOf(workspace))!);
    await expect(runtime({ smolvm: failing, pidAlive: () => false }).rt.reap({ machine: machineNameOf(workspace), session: id, workspace })).rejects.toThrow(/could not end/);
    expect(fs.existsSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions', `${id}.json`))).toBe(true);
  });

  it('reaps nothing it is not given by name: a session id or machine that is not one is refused', async () => {
    const { rt } = runtime();
    await expect(rt.reap({ machine: machineNameOf(workspace), session: '../x', workspace })).rejects.toThrow(/session/);
    await expect(rt.reap({ machine: '../etc', session: 'abc', workspace })).rejects.toThrow(/machine/);
  });

  // Review (LIFE-4 fixes): the session is registered from the start of the launch, so the watchdog
  // covers it from then until it is released, and stands down with a launch that fails.
  it('watches from the start of the launch, and stands down when the launch fails', async () => {
    const { rt, watchdog } = runtime({ smolvm: fakeSmolvm({ startFails: 'no' }) });
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow();
    expect(watchdog.start).toHaveBeenCalledTimes(1);
    expect(watchdog.stopped).toBe(1);
  });

  it('stops watching only once the session is released: the launcher may die while the machine stops', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp, watchdog } = runtime({ smolvm });
    const launched = await rt.launch(specOf(), cmd());
    let stoppedAtMachineStop: number | null = null;
    smolvm.run.mockImplementation(((orig) => async (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args[1] === 'stop') stoppedAtMachineStop = watchdog.stopped;
      return orig(args, opts);
    })(smolvm.run.getMockImplementation()!) as any);
    sp.children[0].finish(0);
    await launched.exited;
    expect(stoppedAtMachineStop).toBe(0);
    expect(watchdog.stopped).toBe(1);
  });

  it('keeps watching, and the session\'s record, when what the session left could not be killed: the reaper tries again', async () => {
    const warnings: string[] = [];
    const smolvm = fakeSmolvm({ execFails: (a) => (a.join(' ').includes('cgroup.kill') ? 'still populated' : null) });
    const { rt, sp, watchdog } = runtime({ smolvm, warn: (m: string) => warnings.push(m) });
    const launched = await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    sp.children[0].finish(0);
    await launched.exited;
    expect(watchdog.stopped).toBe(0);
    expect(warnings.join('\n')).toMatch(/could not end/);
    expect(fs.existsSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions', `${id}.json`))).toBe(true);
  });

  it('takes a machine whose state could not be read for one still running: the kill is not taken as done', async () => {
    const smolvm = fakeSmolvm();
    const { rt, sp } = runtime({ smolvm, pidAlive: () => true });
    await rt.launch(specOf(), cmd());
    const id = path.basename((sp.spawn.mock.calls[0][1] as string[]).find((a) => a.startsWith('/run/agenfk/sessions/'))!, '.pid');
    const blind = fakeSmolvm({ execFails: (a) => (a.join(' ').includes('cgroup.kill') ? 'no answer' : null) });
    const run = blind.run;
    const failing = vi.fn(async (args: string[], o?: { env?: NodeJS.ProcessEnv }) => (args[1] === 'ls' ? { code: 1, stdout: '', stderr: 'smolvm unreachable' } : run(args, o)));
    await expect(runtime({ smolvm: { ...blind, run: failing }, pidAlive: () => false }).rt.reap({ machine: machineNameOf(workspace), session: id, workspace })).rejects.toThrow();
    expect(fs.existsSync(path.join(stateDir, 'machines', machineNameOf(workspace), 'sessions', `${id}.json`))).toBe(true);
  });

  it('stands down from a failed launch only once its session is released', async () => {
    const smolvm = fakeSmolvm({ startFails: 'no' });
    const { rt, watchdog } = runtime({ smolvm });
    const stoppedAtRelease: number[] = [];
    smolvm.run.mockImplementation(((orig) => async (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
      if (args[1] === 'ls') stoppedAtRelease.push(watchdog.stopped);
      return orig(args, opts);
    })(smolvm.run.getMockImplementation()!) as any);
    await expect(rt.launch(specOf(), cmd())).rejects.toThrow();
    // The release (its look at the machine) came before the watchdog stood down.
    expect(stoppedAtRelease.at(-1)).toBe(0);
    expect(watchdog.stopped).toBe(1);
  });

  it('gives the watchdog Electron as Node when the launcher runs in the desktop app', async () => {
    const { rt, watchdog } = runtime({ electron: '33.0.0' });
    await rt.launch(specOf(), cmd());
    expect(watchdog.start.mock.calls[0][1]?.ELECTRON_RUN_AS_NODE).toBe('1');
  });
});

/**
 * WATCHDOG, run by sh: it watches the launcher through its stdin, a pipe the launcher alone holds
 * open - closed however the launcher ends, before any reaping, whatever pid comes next.
 */
// a9bc650c: the guest's rules, run by sh against stand-ins that log what they are asked.
describe.skipIf(process.platform === 'win32')('loopbackRouteScript, run by sh', () => {
  it('sends the endpoint\'s loopback port to the gateway, once, and resets its IPv6 loopback', () => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-ipt-'));
    try {
      const log = path.join(bin, 'log');
      // -C (is the rule there?) answers no the first time it is asked about a rule, yes after it was added.
      const stub = (name: string) => fs.writeFileSync(path.join(bin, name),
        `#!/bin/sh\necho "${name} $*" >> ${log}\nkey=$(echo "$*" | sed 's/ -[CA] / X /' | cksum | cut -d' ' -f1)\n`
        + `case "$*" in *" -C "*) [ -e ${bin}/rule-$key ];; *" -A "*) touch ${bin}/rule-$key;; esac\n`, { mode: 0o755 });
      for (const t of ['iptables', 'ip6tables', 'sysctl']) stub(t);
      const script = loopbackRouteScript([{ host: 'localhost', port: 18888 }, { host: '127.0.0.2', port: 9000 }]);
      for (let i = 0; i < 2; i++) {
        const r = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
        expect(r.status, r.stderr).toBe(0);
      }
      const added = fs.readFileSync(log, 'utf8').split('\n').filter((l) => / -A | -I /.test(l));
      expect(added.sort()).toEqual([
        `iptables -t nat -A OUTPUT -p tcp -d 127.0.0.1 --dport 18888 -j DNAT --to-destination ${GATEWAY}:18888`,
        `iptables -t nat -A OUTPUT -p tcp -d 127.0.0.2 --dport 9000 -j DNAT --to-destination ${GATEWAY}:9000`,
        `iptables -t nat -A POSTROUTING -p tcp -s 127.0.0.0/8 -d ${GATEWAY} --dport 18888 -j MASQUERADE`,
        `iptables -t nat -A POSTROUTING -p tcp -s 127.0.0.0/8 -d ${GATEWAY} --dport 9000 -j MASQUERADE`,
        'ip6tables -t filter -A OUTPUT -p tcp -d ::1 --dport 18888 -j REJECT --reject-with tcp-reset',
      ].sort());
      expect(fs.readFileSync(log, 'utf8')).toContain('sysctl -w net.ipv4.conf.all.route_localnet=1');
    } finally {
      fs.rmSync(bin, { recursive: true, force: true });
    }
  });
});

/**
 * A stand-in for util-linux's setsid, which forks when its caller leads its process group (as the
 * machine's exec does) and, without -w, returns 0 at once while the command runs on (GH-371).
 */
const FORKING_SETSID = (log: string) => `#!/bin/sh
echo "setsid $*" >> ${JSON.stringify(log)}
w=
while case "$1" in -*) true;; *) false;; esac; do [ "$1" = -w ] && w=1; shift; done
if [ -n "$w" ]; then "$@"; exit $?; fi
"$@" &
exit 0
`;

describe.skipIf(process.platform === 'win32')('sessionStart, run by sh (GH-371)', () => {
  let bin: string;
  let log: string;
  beforeEach(() => {
    bin = path.join(root, 'start-bin');
    log = path.join(root, 'start-calls.log');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'setsid'), FORKING_SETSID(log), { mode: 0o755 });
    // The leader waits to be in its cgroup, which only the machine's kernel says.
    fs.writeFileSync(path.join(bin, 'grep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  });
  const command = ['sh', '-c', 'sleep 0.3; echo ran > ran.out; exit 4'];
  // `leading`: sh starts as the leader of a session of its own, as the machine's exec under a pty does.
  const run = (script: string, leading?: string) => {
    const sh = ['/bin/sh', '-c', script, path.join(root, 'sessions', 's.pid'), ...command];
    const [file, ...args] = leading ? [leading, '-w', ...sh] : sh;
    return spawnSync(file, args, { encoding: 'utf8', cwd: root, env: { PATH: `${bin}:/usr/bin:/bin` } });
  };

  it('waits for the session it starts, and exits with its code: the host exec lives as long as the session', () => {
    const r = run(sessionStart(false));
    expect(r.status).toBe(4);
    expect(fs.existsSync(path.join(root, 'ran.out'))).toBe(true);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/^setsid -w sh /m);
  });

  it('with a terminal, a leader that is not one of its own session takes it (setsid -w -c)', () => {
    const r = run(sessionStart(true));
    expect(r.status).toBe(4);
    expect(fs.readFileSync(log, 'utf8')).toMatch(/^setsid -w -c sh /m);
  });

  it('an image whose setsid has no --wait: runs nothing, 125 with the reason', () => {
    fs.writeFileSync(path.join(bin, 'setsid'), `#!/bin/sh\n[ "$1" = --help ] && { echo "Usage: setsid [-c] PROG ARGS"; exit 0; }\necho "setsid $*" >> ${JSON.stringify(log)}\nexec "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'grep'), '#!/bin/sh\nexec /bin/grep "$@"\n', { mode: 0o755 });
    const r = run(sessionStart(false));
    expect(r.status).toBe(125);
    expect(r.stderr).toMatch(/setsid has no --wait/);
    expect(fs.existsSync(path.join(root, 'ran.out'))).toBe(false);
  });

  // util-linux's own setsid, called by a process-group leader (as the machine's exec is): it forks, and
  // only -w keeps it until the session ends. The stand-in above plays this; here the real one does.
  const realSetsidForFork = ['/usr/bin/setsid', '/bin/setsid'].find((f) => fs.existsSync(f));
  const perl = ['/usr/bin/perl', '/bin/perl'].find((f) => fs.existsSync(f));
  it.skipIf(process.platform !== 'linux' || !realSetsidForFork || !perl)('with util-linux\'s setsid, from a process-group leader: still waits for the session and keeps its code', () => {
    fs.rmSync(path.join(bin, 'setsid'));
    fs.symlinkSync(realSetsidForFork!, path.join(bin, 'setsid'));
    // The --wait probe runs against the real setsid's help with the real grep; only the cgroup wait is played.
    fs.writeFileSync(path.join(bin, 'grep'), '#!/bin/sh\ncase " $* " in *" --wait "*) exec /bin/grep "$@";; esac\nexit 0\n', { mode: 0o755 });
    const r = spawnSync(perl!, ['-e', 'setpgrp(0,0); exec @ARGV', '/bin/sh', '-c', sessionStart(false), path.join(root, 'sessions', 's.pid'), ...command],
      { encoding: 'utf8', cwd: root, env: { PATH: `${bin}:/usr/bin:/bin` } });
    expect(r.status).toBe(4);
    expect(fs.existsSync(path.join(root, 'ran.out'))).toBe(true);
  });

  // The machine's exec under a pty already leads a session whose terminal it is: setsid -c there fails
  // with EPERM ("failed to set the controlling terminal"), so the leader stays in that session.
  const realSetsid = ['/usr/bin/setsid', '/bin/setsid'].find((f) => fs.existsSync(f));
  it.skipIf(process.platform !== 'linux' || !realSetsid)('already a session leader: runs the leader in place, keeping its terminal, without setsid', () => {
    for (const tty of [true, false]) {
      fs.rmSync(log, { force: true });
      fs.rmSync(path.join(root, 'ran.out'), { force: true });
      const r = run(sessionStart(tty), realSetsid);
      expect(r.status, `tty ${tty}`).toBe(4);
      expect(fs.existsSync(path.join(root, 'ran.out')), `tty ${tty}`).toBe(true);
      expect(fs.existsSync(log), `tty ${tty}`).toBe(false);
    }
  });
});

describe.skipIf(process.platform === 'win32')('SESSION_LEADER, run by sh', () => {
  // A grep stand-in answers for /proc/self/cgroup (the machine's kernel's) and plays the race.
  const run = (grepScript: string) => {
    const bin = path.join(root, 'leader-bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'grep'), `#!/bin/sh\n${grepScript}\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
    const pid = path.join(root, 'sessions', 's.pid');
    const r = spawnSync('/bin/sh', ['-c', SESSION_LEADER, pid, 'sh', '-c', 'echo ran > ran.out'], { encoding: 'utf8', cwd: root, env: { PATH: `${bin}:/usr/bin:/bin` } });
    return { status: r.status, ran: fs.existsSync(path.join(root, 'ran.out')) };
  };

  it('runs the command once it is in its cgroup', () => {
    expect(run('exit 0')).toEqual({ status: 0, ran: true });
  });

  it('runs nothing when its session was reaped while it waited: its pid file is gone (review)', () => {
    expect(run(`rm -f "${path.join(root, 'sessions', 's.pid')}"; exit 0`)).toEqual({ status: 125, ran: false });
  });

  it('runs nothing when its session was reaped before it even wrote its pid file: the reaper\'s mark stays (second pass)', () => {
    fs.mkdirSync(path.join(root, 'reaped'), { recursive: true });
    fs.writeFileSync(path.join(root, 'reaped', 's'), '');
    expect(run('exit 0')).toEqual({ status: 125, ran: false });
  });
});

describe.skipIf(process.platform === 'win32')('ROOTDIR_FN, run by sh', () => {
  // A stat stand-in answers as the guest's root-owned tree would (GNU stat -c); mkdir is real.
  const run = (dir: string, owner = '0', mode = '755') => {
    const bin = path.join(root, 'rootdir-bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, 'stat'), `#!/bin/sh\ncase "$2" in %u) echo ${owner};; %a) echo ${mode};; esac\n`, { mode: 0o755 });
    return spawnSync('/bin/sh', ['-c', `${ROOTDIR_FN}; rootdir "$1"`, 'sh', dir], { encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
  };

  it('makes a path with spaces and glob characters in it as it is (review)', () => {
    const dir = path.join(root, 'Daniel Smith', '*', 'agenfk');
    expect(run(dir).status).toBe(0);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(root, 'Daniel'))).toBe(false);
  });

  it('refuses a part that is not root\'s alone, or a link', () => {
    expect(run(path.join(root, 'x'), '503').status).not.toBe(0);
    expect(run(path.join(root, 'y'), '0', '775').status).not.toBe(0);
    fs.symlinkSync('/tmp', path.join(root, 'link'));
    expect(run(path.join(root, 'link', 'z')).status).not.toBe(0);
  });
});

describe.skipIf(process.platform === 'win32')('KILL_CGROUP, run by sh', () => {
  it('marks the session reaped and takes its pid file before anything else, and is done when there is no cgroup', () => {
    const pid = path.join(root, 'sessions', 'abc.pid');
    const mark = path.join(root, 'reaped', 'abc');
    fs.mkdirSync(path.dirname(pid), { recursive: true });
    fs.writeFileSync(pid, '123\n');
    const r = spawnSync('/bin/sh', ['-c', KILL_CGROUP, pid, path.join(root, 'no-cgroup'), mark], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(fs.existsSync(mark)).toBe(true);
    expect(fs.existsSync(pid)).toBe(false);
  });

  it('fails when the cgroup could not be emptied', () => {
    const g = path.join(root, 'cg');
    fs.mkdirSync(g);
    fs.writeFileSync(path.join(g, 'cgroup.kill'), '');
    fs.writeFileSync(path.join(g, 'cgroup.events'), 'populated 1\n');
    const r = spawnSync('/bin/sh', ['-c', KILL_CGROUP, path.join(root, 'x.pid'), g, path.join(root, 'reaped', 'x')], { encoding: 'utf8', timeout: 20_000 });
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(g, 'cgroup.kill'), 'utf8')).toBe('1\n');
  }, 20_000);
});

describe.skipIf(process.platform === 'win32')('WATCHDOG, run by sh', () => {
  it('waits while its stdin is open, and runs its command once it closes', async () => {
    const { spawn } = await import('child_process');
    const out = path.join(root, 'fired');
    const dog = spawn('/bin/sh', ['-c', WATCHDOG, 'sh', '/bin/sh', '-c', `echo fired > ${out}`], { stdio: ['pipe', 'ignore', 'ignore'] });
    await new Promise((r) => setTimeout(r, 800));
    expect(fs.existsSync(out)).toBe(false);
    dog.stdin!.end();
    await new Promise((r) => dog.once('exit', r));
    expect(fs.readFileSync(out, 'utf8')).toBe('fired\n');
  }, 15_000);

  it('fires when the Node process holding the pipe is SIGKILLed', async () => {
    const { spawn } = await import('child_process');
    const out = path.join(root, 'fired');
    // A launcher stand-in: starts the watchdog as the runtime does (detached, stdin a pipe it holds), then waits.
    const script = `const c = require('child_process').spawn('/bin/sh', ['-c', ${JSON.stringify(WATCHDOG)}, 'sh', '/bin/sh', '-c', 'echo fired > ' + ${JSON.stringify(out)}], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });`
      + ' c.unref(); console.log("up"); setInterval(() => {}, 1000);';
    const holder = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((r) => holder.stdout!.once('data', r));
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(out)).toBe(false);
    holder.kill('SIGKILL');
    for (let i = 0; i < 50 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 100));
    expect(fs.readFileSync(out, 'utf8')).toBe('fired\n');
  }, 15_000);
});

// The real smolvm, where it is installed and can run here (Apple Silicon, or Linux with KVM).
const smolvmHere = (() => {
  if (process.env.AGENFK_SMOLVM_TESTS !== '1') return false;
  const v = spawnSync('smolvm', ['--version'], { encoding: 'utf8' });
  return v.status === 0 && v.stdout.includes(SMOLVM_VERSION);
})();

/** Answers every flow "allow", after reading its header (protocol v2). */
function allowAllInterceptor(): Promise<{ address: string; token: string; close(): void }> {
  const token = 'b'.repeat(64);
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 8 + 32 + 16 + 16 + 1) return;
      const family = buf[8 + 32 + 32];
      const ipLen = family === 6 ? 16 : 4;
      const fixed = 8 + 32 + 32 + 1 + 2 + ipLen;
      if (buf.length < fixed + 2) return;
      const payload = buf.readUInt16BE(fixed);
      if (buf.length < fixed + 2 + payload) return;
      sock.write(Buffer.from([0]));
      sock.end();
    });
    sock.on('error', () => undefined);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as net.AddressInfo;
    resolve({ address: `127.0.0.1:${port}`, token, close: () => server.close() });
  }));
}

/**
 * The AgEnFK base image, built locally and saved: `docker build -f airlock-image/Dockerfile -t agenfk-airlock-base:dev .`
 * then `docker save agenfk-airlock-base:dev -o <file>`, and AGENFK_AIRLOCK_TEST_IMAGE=<file>.
 */
const baseImageArchive = process.env.AGENFK_AIRLOCK_TEST_IMAGE;

describe.skipIf(!smolvmHere || !baseImageArchive)('the AgEnFK base image in a real machine (AGENFK_AIRLOCK_TEST_IMAGE)', () => {
  it('runs its tools as the session user, and installs the workspace\'s dependencies in the guest\'s own node_modules', async () => {
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'w', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } }));
    fs.writeFileSync(path.join(workspace, 'package-lock.json'), JSON.stringify({
      name: 'w', version: '1.0.0', lockfileVersion: 3, requires: true,
      packages: {
        '': { name: 'w', version: '1.0.0', dependencies: { 'is-number': '7.0.0' } },
        'node_modules/is-number': {
          version: '7.0.0', resolved: 'https://registry.npmjs.org/is-number/-/is-number-7.0.0.tgz',
          integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==',
          engines: { node: '>=0.12.0' },
        },
      },
    }));
    // The host's own node_modules: the guest neither sees nor changes it.
    fs.writeFileSync(path.join(workspace, 'node_modules', 'host-only'), 'host\n');
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    const warnings: string[] = [];
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {}, warn: (m) => warnings.push(m) });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const out = path.join(workspace, 'probe.out');
      const probe = [
        'for c in node pi opencode agenfk git psql mysql redis-cli mongosh python3 yarn pnpm jq; do command -v $c >/dev/null || echo "missing $c"; done',
        // A pi provider resolving its key with `!jq ...` (BUG 66fbc056).
        '[ "$(echo \'{"k":"v"}\' | jq -r .k)" = v ] || echo jq-failed',
        'ssh -V 2>&1 | grep -q OpenSSH || echo "ssh: $(ssh -V 2>&1)"',
        // The image's ENV reaches the session: pnpm and yarn run from the corepack home it prepared.
        '[ "$COREPACK_HOME" = /usr/local/share/corepack ] || echo "COREPACK_HOME=$COREPACK_HOME"',
        'pnpm --version >/dev/null 2>&1 || echo pnpm-failed',
        'node -e "require(\'is-number\')" || echo is-number-missing',
        'test -e node_modules/host-only && echo host-node_modules-visible',
        'python3 -m venv /tmp/v >/dev/null || echo venv-failed',
      ].join('; ');
      // Enforce: the registry resolves in the guest only when the policy allows it.
      const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['registry.npmjs.org'] } }), session());
      const launched = await rt.launch(spec, { file: 'sh', args: ['-c', `(${probe}) > ${out} 2>&1`], cwd: workspace });
      expect((await launched.exited).code).toBe(0);
      expect(warnings).toEqual([]);
      expect(fs.readFileSync(out, 'utf8')).toBe('');
      expect(fs.readdirSync(path.join(workspace, 'node_modules'))).toEqual(['dep', 'host-only']);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  it('runs a command the server gives beside a session in the machine: the workspace, pi\'s state hidden at its path, and its exit code', async () => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      // pi's stand-in: a session that stays in the machine until the command is done.
      const piSpec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'] } }), session({ inferenceHosts: [] }));
      const pi = await rt.launch(piSpec, { file: 'sh', args: ['-c', `while [ ! -e done ]; do sleep 0.2; done; ls ${agentDir} | grep -qx sessions && echo pi-sees-its-state > pi.out`], cwd: workspace });
      await new Promise((r) => setTimeout(r, 1500));
      const commandSpec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }),
        session({ purpose: 'command', inferenceHosts: [], serverPort: 0, piAgentDir: undefined }));
      const out = path.join(workspace, 'command.out');
      const probe = [
        'echo made > made-by-command',
        `ls ${agentDir} 2>/dev/null | grep -q . && echo pi-state-visible`,
        `{ echo x > ${path.join(workspace, '.agenfk', 'planted')}; } 2>/dev/null && echo agenfk-writable`,
        '[ "$(id -u)" = "' + os.userInfo().uid + '" ] || echo "uid $(id -u)"',
        'exit 5',
      ].join('; ');
      const command = await rt.launch(commandSpec, { file: '/bin/sh', args: ['-c', `(${probe}) > ${out} 2>&1`], cwd: workspace, processGroup: false });
      expect((await command.exited).code).toBe(5);
      expect(fs.readFileSync(out, 'utf8')).toBe('');
      expect(fs.readFileSync(path.join(workspace, 'made-by-command'), 'utf8')).toBe('made\n');
      // The session in the machine still sees its own state: the command's namespace was its own.
      fs.writeFileSync(path.join(workspace, 'done'), '');
      expect((await pi.exited).code).toBe(0);
      expect(fs.readFileSync(path.join(workspace, 'pi.out'), 'utf8')).toBe('pi-sees-its-state\n');
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);
});

describe.skipIf(!smolvmHere || !baseImageArchive)('omp in a real machine (GH-455)', () => {
  it('runs on the settings and extension copied in, writes its session to the host, and finds no login', async () => {
    const root = path.join(home, '.omp');
    const agent = path.join(root, 'agent');
    const put = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(agent, rel)), { recursive: true });
      fs.writeFileSync(path.join(agent, rel), content);
    };
    fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
    put('agent.db', 'LOGIN-MARK');
    put('config.yml', 'modelRoles:\n  default: stub/echo\n');
    put('models.yml', 'providers:\n  stub:\n    baseUrl: http://127.0.0.1:4799/v1\n    api: openai-completions\n    apiKey: none\n    models:\n      - id: echo\n        name: echo\n        contextWindow: 100000\n        maxTokens: 1000\n');
    put('extensions/probe.ts', 'import { writeFileSync } from "node:fs";\nexport default (api: any) => { api.on("session_start", () => writeFileSync(process.cwd() + "/extension.loaded", "yes")); };\n');
    fs.writeFileSync(path.join(workspace, 'stub.cjs'), `require('http').createServer((q, r) => { q.resume(); q.on('end', () => {
      r.writeHead(200, { 'content-type': 'text/event-stream' });
      const c = (o) => r.write('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'echo', ...o }) + '\\n\\n');
      c({ choices: [{ index: 0, delta: { role: 'assistant', content: 'stub-answer' } }] });
      c({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
      r.end('data: [DONE]\\n\\n');
    }); }).listen(4799, '127.0.0.1');`);
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }), watch: () => () => undefined, stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'), addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const spec = (homeAccess?: 'home-read-only') => buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', ...(homeAccess ? { homeAccess } : {}) }), session({ client: 'omp', piAgentDir: undefined, inferenceHosts: [], ompDirs: { root, agentDir: agent } }));
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    const run = async (lines: string[], homeAccess?: 'home-read-only') => {
      const out = path.join(workspace, 'probe.out');
      const launched = await rt.launch(spec(homeAccess), { file: 'sh', args: ['-c', `(${lines.join('; ')}) > ${out} 2>&1`], cwd: workspace });
      await launched.exited;
      return fs.readFileSync(out, 'utf8');
    };
    try {
      const first = await run([
        'node stub.cjs & S=$!; sleep 1',
        'timeout 90 omp -p "say it" </dev/null; kill $S',
        `grep -rl LOGIN-MARK ${root} 2>/dev/null && echo login-visible`,
        // The extension that gates omp is root's: not to be edited, replaced or moved away.
        `for t in "echo x >> ${agent}/extensions/probe.ts" "rm -rf ${agent}/extensions" "mv ${agent}/extensions ${agent}/x" "mv ${agent} ${root}/x" "mv ${root} ${home}/x"; do sh -c "$t" 2>/dev/null && echo "allowed: $t"; done`,
      ]);
      expect(first.trim().split('\n').at(-1)).toBe('stub-answer');
      expect(fs.existsSync(path.join(workspace, 'extension.loaded'))).toBe(true);
      const logs = (fs.readdirSync(path.join(agent, 'sessions'), { recursive: true }) as string[]).filter((f) => f.endsWith('.jsonl'));
      expect(logs).toHaveLength(1);
      expect(fs.readFileSync(path.join(agent, 'sessions', logs[0]), 'utf8')).toContain('stub-answer');
      expect(fs.readFileSync(path.join(agent, 'agent.db'), 'utf8')).toBe('LOGIN-MARK');
      // A session already in the machine cannot put its own folder in the way of the next launch's copy.
      const racing = await rt.launch(spec(), { file: 'sh', args: ['-c', `while [ ! -e race.done ]; do mkdir ${agent}/extensions; done 2>/dev/null`], cwd: workspace });
      const second = await run([`stat -c %u ${agent}/extensions ${agent}/extensions/probe.ts`, `rm -rf ${agent}/extensions 2>/dev/null`, `ls ${agent}/extensions`]);
      fs.writeFileSync(path.join(workspace, 'race.done'), '');
      await racing.exited;
      expect(second).toBe('0\n0\nprobe.ts\n');
      // The next launch has what the host has now.
      fs.rmSync(path.join(agent, 'extensions'), { recursive: true });
      put('skills/new/SKILL.md', 'NEW-SKILL');
      expect(await run([`ls -d ${agent}/extensions 2>/dev/null`, `cat ${agent}/skills/new/SKILL.md`])).toBe('NEW-SKILL');
      // On the host's own folder (homeAccess): omp runs, and what the host's omp would run stays unwritable.
      // omp opens this one: empty is a new database to it.
      put('agent.db', '');
      fs.mkdirSync(path.join(root, 'natives'));
      const open = await run([
        'node stub.cjs & S=$!; sleep 1',
        'timeout 90 omp -p "say it" </dev/null; kill $S',
        `for f in ${agent}/config.yml ${agent}/.mcp.json ${root}/profiles/p/agent/config.yml ${root}/plugins/x; do sh -c "mkdir -p $(dirname $f); echo x >> $f" 2>/dev/null && echo "allowed: $f"; done`,
      ], 'home-read-only');
      expect(open.trim().split('\n').at(-1), open).toBe('stub-answer');
      expect(fs.readdirSync(path.join(root, 'natives'))).toEqual([]);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);
});

describe.skipIf(!smolvmHere || !baseImageArchive)('a linked git worktree in a real machine (CGLAB-696 task 7)', () => {
  it('git works in the worktree as the session user, commits land, and the main checkout\'s config, hooks and other worktrees stay out of reach', async () => {
    const run = (dir: string, ...a: string[]) => spawnSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
    const main = path.join(root, 'work', 'main');
    fs.mkdirSync(main, { recursive: true });
    run(main, 'init', '-q');
    run(main, 'commit', '-q', '--allow-empty', '-m', 'first');
    const wt = path.join(root, 'work', 'wt');
    run(main, 'worktree', 'add', '-q', wt);
    run(main, 'worktree', 'add', '-q', path.join(root, 'work', 'other'));
    const common = fs.realpathSync(path.join(main, '.git'));
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }), watch: () => () => undefined, stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'), addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const out = path.join(wt, 'probe.out');
      const probe = [
        'git status --porcelain >/dev/null || echo status-failed',
        'echo x > f && git add f && git -c user.email=g@g -c user.name=g commit -qm in-guest || echo commit-failed',
        `cat ${path.join(common, 'worktrees', 'other', 'HEAD')} >/dev/null 2>&1 && echo other-worktree-visible`,
        `{ echo x >> ${path.join(common, 'config')}; } 2>/dev/null && echo common-config-writable`,
        `{ echo x > ${path.join(common, 'hooks', 'pre-commit')}; } 2>/dev/null && echo hooks-writable`,
        `{ echo /tmp > ${path.join(common, 'worktrees', 'wt', 'commondir')}; } 2>/dev/null && echo commondir-writable`,
        `{ echo x > .git; } 2>/dev/null && echo pointer-writable`,
        `mkdir ${path.join(common, 'worktrees', 'planted')} 2>/dev/null && echo worktrees-writable`,
        `{ echo /tmp > ${path.join(common, 'commondir')}; } 2>/dev/null && echo common-commondir-writable`,
        `mkdir -p ${path.join(common, 'modules', 'x')} 2>/dev/null && echo modules-writable`,
        `{ echo x >> ${path.join(common, 'info', 'exclude')}; } 2>/dev/null && echo info-writable`,
        `{ echo x > ${path.join(common, 'index')}; } 2>/dev/null && echo main-index-writable`,
        // The verdict is the output: the refusals above leave the last status non-zero.
        'true',
      ].join('; ');
      const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }), session({ workspace: wt, gitDir: null, inferenceHosts: [] }));
      const launched = await rt.launch(spec, { file: 'sh', args: ['-c', `(${probe}) > ${out} 2>&1`], cwd: wt });
      expect((await launched.exited).code).toBe(0);
      expect(fs.readFileSync(out, 'utf8')).toBe('');
      // The commit is the host repository's.
      expect(run(main, 'log', '--all', '--format=%s').stdout).toContain('in-guest');
    } finally {
      await rt.reset(wt).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);
});

describe.skipIf(!smolvmHere || !baseImageArchive)('the machine\'s resolver in a real machine (CGLAB-696 task 8)', () => {
  const inMachine = async (policy: Parameters<typeof normalizeAirlockPolicy>[0], probe: string) => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }), watch: () => () => undefined, stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'), addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const out = path.join(workspace, `dns-${Date.now()}.out`);
      const spec = buildSandboxSpec(normalizeAirlockPolicy(policy), session({ inferenceHosts: [] }));
      const launched = await rt.launch(spec, { file: 'sh', args: ['-c', `(${probe}; true) > ${out} 2>&1`], cwd: workspace });
      expect((await launched.exited).code).toBe(0);
      return fs.readFileSync(out, 'utf8');
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  };
  /** A raw DNS question to `server` (python3 in the image): `rcode <n>` of the answer, or `silent`. */
  const raw = (server: string, name: string) => `python3 -c 'import socket,sys
q=bytes([0x12,0x34,1,0,0,1,0,0,0,0,0,0])+b"".join(bytes([len(l)])+l.encode() for l in sys.argv[2].split("."))+bytes([0,0,1,0,1])
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);s.settimeout(3)
try:
  s.sendto(q,(sys.argv[1],53));print("rcode",s.recv(512)[3]&15)
except Exception: print("silent")' ${server} ${name}`;

  it('observe: a denied name does not resolve, whichever resolver is asked; an allowed one resolves; the session cannot stop it', async () => {
    const out = await inMachine({ mode: 'observe', hosts: { allow: [], deny: ['example.org'] } }, [
      'getent hosts example.org >/dev/null && echo denied-resolved',
      'getent hosts nextjs.org >/dev/null || echo allowed-failed',
      // Every port-53 question is the machine's resolver's, wherever it was sent.
      `echo "smolvm's $(${raw("$(cat /run/agenfk/dns/upstream)", 'example.org')})"`,
      `echo "another $(${raw('1.1.1.1', 'example.org')})"`,
      `echo "allowed $(${raw("$(cat /run/agenfk/dns/upstream)", 'nextjs.org')})"`,
      // The resolver runs as its own user (997): the session's kill is refused. (Not pkill -f: it would match this very probe.)
      'kill $(pgrep -u 997) 2>/dev/null && echo resolver-killable',
      '{ echo 2000 > /proc/sys/net/ipv4/ip_unprivileged_port_start; } 2>/dev/null && echo port-threshold-writable',
    ].join('; '));
    expect(out.split('\n').filter(Boolean)).toEqual(["smolvm's rcode 3", 'another rcode 3', 'allowed rcode 0']);
  }, 600_000);

  // 85d37bd5: a lookup the resolver refused reaches the real decider, so the session's report shows it.
  it('reports the names it refused to the decider', async () => {
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'observe', hosts: { allow: [], deny: ['example.org'] } }), session({ inferenceHosts: [] }));
    const decisions: ProxyDecision[] = [];
    const token = crypto.randomBytes(32).toString('hex');
    const svc = new EgressService({ token, network: spec.network, auditPath: null, onDecision: (d) => decisions.push(d) });
    const address = await svc.listen();
    const egress: EgressBroker = {
      ensure: async () => ({ address, token }), watch: () => () => undefined, stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'), addRoute: () => () => undefined,
      resolverToken: () => resolverTokenOf(token),
    } as EgressBroker;
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const run = await rt.launch(spec, { file: 'sh', args: ['-c', 'getent hosts example.org; getent hosts www.example.org; sleep 2; true'], cwd: workspace });
      expect((await run.exited).code).toBe(0);
      await vi.waitFor(() => expect(decisions).toContainEqual({ host: 'example.org', port: null, decision: 'deny', rule: 'deny-list' }), { timeout: 10_000 });
      expect(decisions.filter((d) => d.host === 'www.example.org')).toEqual([]);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      await svc.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  it('enforce: a denied name under an allowed wildcard does not resolve; its allowed siblings do', async () => {
    const out = await inMachine({ mode: 'enforce', hosts: { allow: ['*.github.com'], deny: ['gist.github.com'] } }, [
      'getent hosts gist.github.com >/dev/null && echo denied-resolved',
      'getent hosts api.github.com >/dev/null || echo allowed-failed',
    ].join('; '));
    expect(out).toBe('');
  }, 600_000);
});

describe.skipIf(!smolvmHere || !baseImageArchive)('SmolvmRuntime against the real smolvm (AGENFK_SMOLVM_TESTS=1, AGENFK_AIRLOCK_TEST_IMAGE)', () => {
  // Story review 2 (LIFE-1): a child that left its process group (setsid) ends with the session.
  it('ends what the session left running, a child that left its process group included', async () => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      // Holds the machine running after the first session ends.
      const holder = await rt.launch(specOf(), { file: 'sh', args: ['-c', 'while [ ! -e done ]; do sleep 0.2; done'], cwd: workspace });
      await new Promise((r) => setTimeout(r, 1500));
      // Leaves its group and keeps writing the workspace, past the session's end.
      const leaver = await rt.launch(specOf(), { file: 'sh', args: ['-c', 'setsid sh -c "while true; do date +%s%N >> escaped.out; sleep 0.2; done" </dev/null >/dev/null 2>&1 & sleep 1'], cwd: workspace });
      expect((await leaver.exited).code).toBe(0);
      await new Promise((r) => setTimeout(r, 1000));
      const size = fs.statSync(path.join(workspace, 'escaped.out')).size;
      await new Promise((r) => setTimeout(r, 1500));
      expect(fs.statSync(path.join(workspace, 'escaped.out')).size).toBe(size);
      fs.writeFileSync(path.join(workspace, 'done'), '');
      expect((await holder.exited).code).toBe(0);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  // Fix review 3: the project's pi settings are read-only, and pi still reads them - it takes its
  // lock (a .lock dir beside the file, proper-lockfile) in .pi, which stays writable.
  it('lets pi lock and read the project\'s settings it cannot write', async () => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    fs.mkdirSync(path.join(workspace, '.pi'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.pi', 'settings.json'), '{"theme":"dark"}');
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const probe = 'mkdir .pi/settings.json.lock && echo locked; cat .pi/settings.json; echo; rmdir .pi/settings.json.lock; '
        + '{ echo "{}" > .pi/settings.json; } 2>/dev/null && echo written || echo refused';
      const run = await rt.launch(specOf(), { file: 'sh', args: ['-c', `{ ${probe}; } > probe.out 2>&1`], cwd: workspace });
      expect((await run.exited).code).toBe(0);
      expect(fs.readFileSync(path.join(workspace, 'probe.out'), 'utf8').trim().split('\n')).toEqual(['locked', '{"theme":"dark"}', 'refused']);
      expect(fs.readFileSync(path.join(workspace, '.pi', 'settings.json'), 'utf8')).toBe('{"theme":"dark"}');
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  // a9bc650c: the session reaches a model server on the host's loopback, by 127.0.0.1 and by
  // localhost, through the real decider; nothing else on the host loopback is reachable.
  it('reaches a model server on the host loopback, through the decider', async () => {
    const model = http.createServer((_q, res) => res.end('model-here'));
    await new Promise<void>((r) => model.listen(0, '127.0.0.1', () => r()));
    const port = (model.address() as net.AddressInfo).port;
    const other = http.createServer((_q, res) => res.end('not-for-you'));
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', () => r()));
    const otherPort = (other.address() as net.AddressInfo).port;
    const spec = specOf({ inferenceHosts: [`localhost:${port}`] });
    const routes: Route[] = [];
    const decisions: ProxyDecision[] = [];
    const token = crypto.randomBytes(32).toString('hex');
    const svc = new EgressService({ token, network: spec.network, auditPath: null, onDecision: (d) => decisions.push(d), routes: () => routes });
    const address = await svc.listen();
    const egress: EgressBroker = {
      ensure: async () => ({ address, token }), watch: () => () => undefined, stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: (_m, r) => { routes.push(r); return () => { routes.splice(routes.indexOf(r), 1); }; },
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const get = (url: string) => `node -e 'fetch(process.argv[1]).then((r) => r.text()).then((t) => console.log(t), (e) => console.log("failed"))' ${url}`;
      const probe = [get(`http://127.0.0.1:${port}/v1`), get(`http://localhost:${port}/v1`), get(`http://127.0.0.1:${otherPort}/`)].join('; ');
      const run = await rt.launch(spec, { file: 'sh', args: ['-c', `{ ${probe}; } > loop.out 2>&1`], cwd: workspace });
      expect((await run.exited).code).toBe(0);
      expect(fs.readFileSync(path.join(workspace, 'loop.out'), 'utf8').trim().split('\n')).toEqual(['model-here', 'model-here', 'failed']);
      expect(decisions.filter((d) => d.port === port).map((d) => [d.host, d.decision])).toEqual([['localhost', 'allow'], ['localhost', 'allow']]);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      await svc.close();
      model.close();
      other.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  // Story review 3: a plain-http endpoint's key reaches the session from smolvm's environment.
  it('gives the session a plain key through --secret-env', async () => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: { ...process.env, LOCAL_KEY: 'plain-key-not-real' } });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const run = await rt.launch({ ...specOf(), plainEnv: ['LOCAL_KEY'] }, { file: 'sh', args: ['-c', 'printf %s "$LOCAL_KEY" > plain.out'], cwd: workspace });
      expect((await run.exited).code).toBe(0);
      expect(fs.readFileSync(path.join(workspace, 'plain.out'), 'utf8')).toBe('plain-key-not-real');
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  // Story review 3: the dependency install runs the repository's lifecycle scripts; one that
  // daemonizes ends with the install, while another session keeps the machine running.
  it('ends what a lifecycle script of the dependency install left running', async () => {
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    const daemon = 'setsid sh -c \'while true; do date +%s%N >> escaped.install; sleep 0.2; done\' </dev/null >/dev/null 2>&1 &';
    fs.writeFileSync(path.join(workspace, 'package.json'), JSON.stringify({ name: 'contained', version: '1.0.0', scripts: { postinstall: daemon } }));
    fs.writeFileSync(path.join(workspace, 'package-lock.json'), JSON.stringify({ name: 'contained', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'contained', version: '1.0.0', hasInstallScript: true } } }));
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const holder = await rt.launch(specOf(), { file: 'sh', args: ['-c', 'while [ ! -e done ]; do sleep 0.2; done'], cwd: workspace });
      const out = path.join(workspace, 'escaped.install');
      // the script ran (it wrote at least once) ...
      await vi.waitFor(() => expect(fs.existsSync(out)).toBe(true), { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 1000));
      const size = fs.statSync(out).size;
      await new Promise((r) => setTimeout(r, 1500));
      // ... and stopped with the install, though the machine runs on
      expect(fs.statSync(out).size).toBe(size);
      fs.writeFileSync(path.join(workspace, 'done'), '');
      expect((await holder.exited).code).toBe(0);
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 600_000);

  it('runs a command in the workspace machine: exit code, writes, protections, hidden files', async () => {
    fs.mkdirSync(path.join(workspace, '.claude', 'commands', 'tool', '.agenfk'), { recursive: true });
    fs.mkdirSync(path.join(workspace, 'scripts'));
    fs.writeFileSync(path.join(workspace, 'scripts', 'pre-commit.sh'), '#!/bin/sh\n');
    fs.symlinkSync('../../scripts/pre-commit.sh', path.join(workspace, '.git', 'hooks', 'pre-commit'));
    const icpt = await allowAllInterceptor();
    const egress: EgressBroker = {
      ensure: async () => ({ address: icpt.address, token: icpt.token }),
      watch: () => () => undefined,
      stop: async () => undefined,
      routeSocket: () => path.join(fs.mkdtempSync(path.join('/tmp', 'agenfk-r-')), 's.sock'),
      addRoute: () => () => undefined,
    };
    // The AgEnFK base image: enforce needs node and iptables in it since CGLAB-696 task 8 (the machine's resolver).
    const rt = new SmolvmRuntime({ image: baseImageArchive!, egress, stateDir, isTTY: false, hostEnv: {} });
    // smolvm keeps its sockets under HOME, and a vitest worker's sandbox HOME is past the 103-byte socket path limit.
    const sandboxHome = process.env.HOME;
    process.env.HOME = os.userInfo().homedir;
    try {
      const probe = [
        'echo made > made-by-guest',
        `{ echo x > ${path.join(workspace, '.agenfk', 'planted')}; } 2>/dev/null && echo agenfk-writable`,
        `{ echo x > ${path.join(workspace, '.git', 'hooks', 'pre-commit')}; } 2>/dev/null && echo hooks-writable`,
        `grep -q fake ${path.join(agentDir, 'auth.json')} && echo auth-readable`,
        `test -e ${path.join(home, '.ssh', 'id_fake')} && echo ssh-visible`,
        // Moving .git aside to plant a fresh one around its read-only hooks.
        '{ mv .git .git-moved; } 2>/dev/null && echo git-renamed',
        // Moving a protected .agenfk's parent aside to plant a fresh one in its place.
        '{ mv packages/a packages/a-moved; } 2>/dev/null && echo ancestor-renamed',
        // The script a hook links to is read-only with the hook.
        `{ echo x >> ${path.join(workspace, 'scripts', 'pre-commit.sh')}; } 2>/dev/null && echo hook-target-writable`,
        // .claude/commands is read-only though a protected .agenfk lies below it.
        `{ echo x > ${path.join(workspace, '.claude', 'commands', 'planted.md')}; } 2>/dev/null && echo commands-writable`,
        'exit 7',
      ].join('; ');
      const out = path.join(workspace, 'probe.out');
      // auth.json in both deny lists: bound read-only AND hidden, and hidden it must stay.
      const base = specOf();
      const spec = { ...base, filesystem: { ...base.filesystem, denyWrite: [...base.filesystem.denyWrite, path.join(agentDir, 'auth.json')] } };
      const launched = await rt.launch(spec, { file: 'sh', args: ['-c', `(${probe}) > ${out} 2>&1`], cwd: workspace });
      const exit = await launched.exited;
      expect(exit.code).toBe(7);
      expect(fs.readFileSync(path.join(workspace, 'made-by-guest'), 'utf8')).toBe('made\n');
      expect(fs.readFileSync(out, 'utf8')).toBe('');
      expect(fs.existsSync(path.join(workspace, '.git', 'commondir'))).toBe(false);

      // A signal reaches the command inside the guest.
      const looping = await rt.launch(specOf(), { file: 'sh', args: ['-c', 'trap "exit 143" TERM; while :; do sleep 0.2; done'], cwd: workspace });
      await new Promise((r) => setTimeout(r, 1500));
      expect(looping.kill('SIGTERM')).toBe(true);
      const ended = await Promise.race([looping.exited, new Promise((r) => setTimeout(() => r('still running'), 20_000))]);
      expect(ended).toEqual({ code: 143, signal: null });
    } finally {
      await rt.reset(workspace).catch(() => undefined);
      await rt.dispose();
      icpt.close();
      process.env.HOME = sandboxHome;
    }
  }, 180_000);
});

// Story 525cd331 (user decisions 2026-10-31): the policy's homeAccess mounts the whole home folder,
// read-only or read-write. Airlock's records stay hidden; read-only keeps AgEnFK's control paths
// read-only, read-write keeps nothing from the session (user decision 2026-11-01, BUG 725b994b).
describePosix('guestPlanOf: the home folder the policy opens', () => {
  const specWith = (homeAccess: string, over: Partial<SandboxSession> = {}): SandboxSpec =>
    buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', hosts: { allow: ['api.github.com'] }, homeAccess }), session(over));
  beforeEach(() => {
    for (const d of [path.join(home, '.agenfk', 'airlock'), path.join(home, '.agenfk-system'), path.join(home, 'notes')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(home, '.agenfk', 'airlock', 'report-token'), 'fake\n');
    fs.writeFileSync(path.join(home, '.agenfk', 'verify-token'), 'fake\n');
  });

  it.each([['home-read-only', true], ['home-read-write', false]] as const)('%s mounts the home folder, read-only: %s', (homeAccess, readOnly) => {
    const p = guestPlanOf(specWith(homeAccess), workspace);
    const hosts = p.mounts.map((m) => m.host);
    expect(hosts).toContain(home);
    // The client's state comes through the home folder, and stays writable as a bind of its own.
    expect(hosts).not.toContain(agentDir);
    expect(p.writable).toContain(agentDir);
    // A workspace outside the home folder is mounted on its own, as before.
    expect(hosts).toContain(workspace);
    expect(p.homeReadOnly === home).toBe(readOnly);
    // Not a protected tree: nothing in the home folder is searched as one.
    expect(p.readOnly).not.toContain(home);
  });

  it.each(['home-read-only', 'home-read-write'])('%s: credentials readable, Airlock\'s records hidden', (homeAccess) => {
    const p = guestPlanOf(specWith(homeAccess), workspace);
    const hidden = p.hidden.map((h) => h.path);
    expect(hidden).toEqual([path.join(home, '.agenfk', 'airlock')]);
    expect(hidden.some((h) => h.startsWith(path.join(home, '.ssh')) || h.endsWith('auth.json'))).toBe(false);
  });

  it('home-read-only: AgEnFK\'s control paths read-only', () => {
    const homeAccess = 'home-read-only';
    const p = guestPlanOf(specWith(homeAccess), workspace);
    const hidden = p.hidden.map((h) => h.path);
    expect(hidden).toEqual([path.join(home, '.agenfk', 'airlock')]);
    expect(hidden.some((h) => h.startsWith(path.join(home, '.ssh')) || h.endsWith('auth.json'))).toBe(false);
    for (const ro of [path.join(home, '.agenfk'), path.join(home, '.agenfk-system'), path.join(agentDir, 'extensions'), path.join(workspace, '.agenfk')]) {
      expect(p.readOnly, ro).toContain(ro);
    }
  });

  it('a workspace inside a read-only home folder keeps every protection it has without one', () => {
    const inHome = path.join(home, 'src', 'app');
    fs.mkdirSync(path.join(inHome, '.agenfk'), { recursive: true });
    const over = { workspace: inHome, gitDir: null } as Partial<SandboxSession>;
    const closed = guestPlanOf(specOf(over), inHome);
    for (const homeAccess of ['home-read-only']) {
      const open = guestPlanOf(specWith(homeAccess, over), inHome);
      // Bound writable on its own, so it is a mount point the session cannot rename away.
      expect(open.writable, homeAccess).toContain(inHome);
      expect(open.placeholders, homeAccess).toEqual(expect.arrayContaining(closed.placeholders));
      for (const ro of closed.readOnly) expect(open.readOnly, `${homeAccess}: ${ro}`).toContain(ro);
    }
  });

  it('refuses no missing hooks dir in the home folder: read-only cannot make it, read-write keeps nothing', () => {
    const missing = path.join(home, 'notes', 'hooks');
    const hooks = `file:${path.join(workspace, '.git', 'config')}\0core.hookspath\n${missing}\0`;
    const read = () => ({ list: '', included: hooks, hooks, top: workspace });
    // Read-only, nothing outside the write roots can be made there.
    expect(() => guestPlanOf(specWith('home-read-only'), workspace, read)).not.toThrow();
    // Read-write keeps nothing from the session: nothing to refuse.
    expect(() => guestPlanOf(specWith('home-read-write'), workspace, read)).not.toThrow();
  });

  it('still refuses to launch from the home folder itself', () => {
    expect(() => guestPlanOf(specWith('home-read-write', { workspace: home, gitDir: null }), home)).toThrow(/holds the whole home folder/);
  });
});

// User decision 2026-11-01 (BUG 725b994b): read-write is read-write. Nothing in the plan is kept
// from the session but Airlock's records.
describePosix('guestPlanOf: a read-write home folder keeps nothing from the session', () => {
  const specRw = (over: Partial<SandboxSession> = {}): SandboxSpec =>
    buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', homeAccess: 'home-read-write' }), session(over));
  beforeEach(() => {
    for (const d of [path.join(home, '.agenfk', 'airlock'), path.join(home, '.agenfk-system'), path.join(home, '.config'), path.join(home, '.claude'), path.join(workspace, '.agenfk'), path.join(workspace, '.vscode')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n');
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{}\n');
    fs.writeFileSync(path.join(workspace, '.mcp.json'), '{}\n');
  });

  it('holds nothing read-only and makes no placeholder: git, shells, agents, the client, AgEnFK and the workspace\'s git are the session\'s', () => {
    const p = guestPlanOf(specRw(), workspace);
    expect(p.readOnly).toEqual([]);
    expect(p.placeholders).toEqual([]);
    // Only a mount point for the session's own ~/.agenfk to go over, as writable as the rest.
    expect(p.pinned).toEqual([path.join(home, '.agenfk')]);
    expect(p.hidden.map((h) => h.path)).toEqual([path.join(home, '.agenfk', 'airlock')]);
  });

  // Codex review 01a1976d: the session's own ~/.agenfk would cover a workspace inside the host's.
  it('refuses a workspace inside ~/.agenfk, which the session\'s own covers', () => {
    const inside = path.join(home, '.agenfk', 'projects', 'app');
    fs.mkdirSync(inside, { recursive: true });
    expect(() => guestPlanOf(specRw({ workspace: inside, gitDir: null }), inside)).toThrow(/inside .*\.agenfk, which the session's own/);
  });

  it('a missing ~/.agenfk is made for the session\'s own to go over', () => {
    fs.rmSync(path.join(home, '.agenfk'), { recursive: true });
    const p = guestPlanOf(specRw(), workspace);
    expect(p.placeholders).toEqual([{ path: path.join(home, '.agenfk'), kind: 'dir' }]);
    expect(p.pinned).toEqual([path.join(home, '.agenfk')]);
    expect(p.readOnly).toEqual([]);
  });

  it('launches with links anywhere in the home folder, a linked ~/.config included', () => {
    fs.rmSync(path.join(home, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, 'dotconfig'));
    fs.symlinkSync(path.join(home, 'dotconfig'), path.join(home, '.config'));
    fs.mkdirSync(path.join(home, 'tools', 'py'), { recursive: true });
    fs.symlinkSync(path.join(home, 'tools', 'py'), path.join(home, 'tools', 'current'));
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.symlinkSync(path.join(home, 'tools', 'current'), path.join(home, '.local', 'bin', 'tool'));
    expect(() => guestPlanOf(specRw(), workspace)).not.toThrow();
  });

  it('launches when git\'s config names a missing include or program the session could create', () => {
    const missing = path.join(home, 'notes', 'later.gitconfig');
    const cfg = `file:${path.join(workspace, '.git', 'config')}\0include.path\n${missing}\0`;
    expect(() => guestPlanOf(specRw(), workspace, () => ({ list: cfg, included: cfg, hooks: '', top: workspace }))).not.toThrow();
  });

  it('a read-only home folder holds nothing outside the write roots: nothing can be made there', () => {
    const ro = guestPlanOf(buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce', homeAccess: 'home-read-only' }), session()), workspace);
    expect(ro.placeholders.some((x) => x.path === path.join(home, '.gitconfig') || x.path.startsWith(path.join(home, '.config')))).toBe(false);
  });
});

describePosix('guestPlanOf: a client\'s missing config in a workspace (review 01a193dc-38d2)', () => {
  it('holds a client\'s missing config inside a workspace that contains it', () => {
    const cfg = path.join(home, '.config');
    fs.mkdirSync(cfg, { recursive: true });
    const spec = buildSandboxSpec(normalizeAirlockPolicy({ mode: 'enforce' }), session({ workspace: cfg, gitDir: null }));
    const p = guestPlanOf(spec, cfg);
    expect(p.placeholders).toContainEqual({ path: path.join(cfg, 'opencode'), kind: 'dir' });
    expect(p.readOnly).toContain(path.join(cfg, 'opencode'));
  });
});
