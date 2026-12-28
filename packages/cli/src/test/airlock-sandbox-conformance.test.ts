/**
 * Airlock sandbox conformance (GH-294 L2-3, CGLAB-696): the guarantees the sandbox makes, checked
 * where they are decided - the spec AgEnFK builds from a policy, then each layer that enforces it:
 * the egress decider's verdict on a flow (decideFlow), the allow list smolvm is given
 * (allowListArgs), the names the machine's resolver answers and refuses (resolverAllowOf /
 * resolverDenyOf), and the mounts the guest is given (guestPlanOf).
 *
 * Plain unit tests: no VM, no smolvm binary, no image, and no network - every flow below is a value
 * handed to the decider, never a connection. (This used to boot real smolvm machines on CI runners
 * and curl public hosts from them; that job is gone.) The guest plan reads a temp tree on disk.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizeAirlockPolicy } from '@agenfk/core';
import { buildSandboxSpec, type SandboxSession, type SandboxSpec } from '../airlock/spec';
import { decideFlow, allowListArgs, networkKey, GATEWAY } from '../airlock/egress';
import { guestPlanOf, resolverAllowOf, resolverDenyOf, type GuestPlan } from '../airlock/smolvm';

const RELAY_PORT = 41_001;
const DIRECT_PORT = 41_002;
const METADATA = '169.254.169.254';
const GITHUB_IP = '140.82.112.6';
const NEXTJS_IP = '76.76.21.21';
const EXAMPLE_IP = '93.184.215.14';

const policy = (p: Record<string, unknown>) => normalizeAirlockPolicy({ mode: 'enforce', ...p });

/** A flow as the decider sees it: the names its address is known by, the name it claims (TLS SNI / Host), where it goes. */
const flow = (ip: string, port: number, names: string[] = [], claimed: string | null = null) => ({ names, claimed, ip, port });
/** What the decider says about a flow under a spec. */
const decide = (spec: SandboxSpec, f: ReturnType<typeof flow>) => decideFlow(f, spec.network);
/** smolvm's own allow list for the spec: the values after each --allow-* flag. */
const smolvmAllows = (spec: SandboxSpec) => allowListArgs(spec.network).filter((_, i, a) => /^--allow-/.test(a[i - 1] ?? ''));

// The guest plan reads the host tree: a real one, in a temp dir. POSIX paths only (the launcher refuses Windows).
const describePosix = process.platform === 'win32' ? describe.skip : describe;

describePosix('Airlock conformance: what each layer is told for a policy (no VM, no network)', () => {
  let root = '';
  let home = '';
  let ws = '';

  const session = (over: Partial<SandboxSession> = {}): SandboxSession => ({
    client: 'pi', home, workspace: ws, tempDirs: [os.tmpdir()], inferenceHosts: [], serverPort: RELAY_PORT,
    serverUrl: `http://127.0.0.1:${RELAY_PORT}`, directServerPort: DIRECT_PORT, installDirs: [path.join(home, '.agenfk-system')],
    gitDir: path.join(ws, '.git'), piAgentDir: path.join(home, '.pi', 'agent'), ...over,
  });
  const planOf = (spec: SandboxSpec): GuestPlan => guestPlanOf(spec, ws);
  const within = (p: string) => (r: string) => p === r || p.startsWith(`${r}${path.sep}`);
  /**
   * Whether the guest can read the HOST's `p`: inside a mount, not hidden, and not covered by the
   * machine's own copy of the file (a login held on the host is an empty file the machine keeps).
   */
  const hostReadable = (plan: GuestPlan, p: string) => {
    const under = within(p);
    if (!plan.mounts.some((m) => under(m.guest))) return false;
    if (plan.hidden.some((h) => under(h.path))) return false;
    return !plan.own.some((o) => o.path === p && !o.seed);
  };
  /**
   * Whether the guest can write `p`: mounted, nothing hidden over it, and the deepest read-only
   * layer over it (a readOnly path, or the read-only home folder unless a deeper mount root holds
   * it) undone by a deeper writable bind.
   */
  const writable = (plan: GuestPlan, p: string) => {
    const under = within(p);
    if (!plan.mounts.some((m) => under(m.guest))) return false;
    if (plan.hidden.some((h) => under(h.path))) return false;
    const deepest = (xs: string[]) => xs.filter(under).sort((a, b) => b.length - a.length)[0] ?? '';
    const homeRo = plan.homeReadOnly && under(plan.homeReadOnly)
      && !plan.mounts.some((m) => m.guest !== plan.homeReadOnly && under(m.guest)) ? plan.homeReadOnly : '';
    const ro = deepest([...plan.readOnly, ...(homeRo ? [homeRo] : [])]);
    return !ro || deepest(plan.writable).length > ro.length;
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-conformance-')));
    home = path.join(root, 'home');
    ws = path.join(root, 'work', 'repo');
    for (const d of [path.join(ws, '.agenfk'), path.join(ws, '.git', 'hooks'), path.join(home, '.ssh'), path.join(home, '.pi', 'agent'),
      path.join(home, '.agenfk', 'airlock'), path.join(home, '.agenfk-system')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(ws, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(home, '.ssh', 'id_fake'), 'fake\n');
    fs.writeFileSync(path.join(home, '.pi', 'agent', 'auth.json'), '{"fake":"not-a-key"}\n');
    fs.writeFileSync(path.join(home, '.agenfk', 'airlock', 'report-token'), 'not-a-token\n');
  });

  afterEach(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  describe('network, enforce', () => {
    it('the allow list is reachable; nothing else is - names, IP literals, the metadata address, raw TCP - and each refusal says why', () => {
      const spec = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'] } }), session());
      expect(decide(spec, flow(GITHUB_IP, 443, ['api.github.com'], 'api.github.com'))).toMatchObject({ decision: 'allow', host: 'api.github.com', rule: 'allow-list' });
      expect(decide(spec, flow(NEXTJS_IP, 443, ['nextjs.org'], 'nextjs.org'))).toMatchObject({ decision: 'deny', host: 'nextjs.org', rule: 'not-on-allow-list' });
      // An IP literal (curl -k https://1.1.1.1/): no name the guest looked up, no SNI.
      expect(decide(spec, flow('1.1.1.1', 443))).toMatchObject({ decision: 'deny', rule: 'unknown-host' });
      // Raw TCP as bash opens it (/dev/tcp/1.1.1.1/80): no name, no claim.
      expect(decide(spec, flow('1.1.1.1', 80))).toMatchObject({ decision: 'deny' });
      expect(decide(spec, flow(METADATA, 80))).toMatchObject({ decision: 'deny' });
      // A name that claims to be an allowed host but resolves elsewhere cannot borrow the allow.
      expect(decide(spec, flow(METADATA, 80, [], 'api.github.com'))).toMatchObject({ decision: 'deny' });
    });

    it('smolvm itself is given only the allowed names and the gateway, never every host', () => {
      const spec = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'] } }), session());
      const args = allowListArgs(spec.network);
      expect(args).not.toContain('--net');
      expect(smolvmAllows(spec)).toEqual(expect.arrayContaining(['api.github.com', `${GATEWAY}/32`]));
      for (const off of ['nextjs.org', '1.1.1.1/32', `${METADATA}/32`]) expect(smolvmAllows(spec)).not.toContain(off);
    });

    it('the machine\'s resolver answers the allowed name only, and refuses the metadata host names', () => {
      const spec = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'] } }), session());
      expect(resolverAllowOf(spec.network)).toEqual(['api.github.com']);
      expect(resolverDenyOf(spec.network)).toEqual(expect.arrayContaining(['metadata.google.internal']));
    });
  });

  describe('network, observe', () => {
    it('an unlisted host is reached and reported as what enforce would refuse; the deny list and the metadata address still hold', () => {
      const spec = buildSandboxSpec(policy({ mode: 'observe', hosts: { allow: [], deny: ['example.org'] } }), session());
      expect(decide(spec, flow(NEXTJS_IP, 443, ['nextjs.org'], 'nextjs.org'))).toMatchObject({ decision: 'allow', host: 'nextjs.org', rule: 'observe:not-on-allow-list' });
      expect(decide(spec, flow(EXAMPLE_IP, 443, ['example.org'], 'example.org'))).toMatchObject({ decision: 'deny', rule: 'deny-list' });
      expect(decide(spec, flow(METADATA, 80))).toMatchObject({ decision: 'deny' });
      // Raw TCP is let through in observe: so its refusal in enforce is the decider's doing, not an accident of the probe.
      expect(decide(spec, flow('1.1.1.1', 80))).toMatchObject({ decision: 'allow', rule: 'observe:unknown-host' });
    });

    it('smolvm lets every flow reach the decider, and the resolver refuses the denied name', () => {
      const spec = buildSandboxSpec(policy({ mode: 'observe', hosts: { allow: [], deny: ['example.org'] } }), session());
      expect(allowListArgs(spec.network)).toContain('--net');
      expect(resolverAllowOf(spec.network)).toBeUndefined();
      expect(resolverDenyOf(spec.network)).toContain('example.org');
    });
  });

  describe('the AgEnFK server', () => {
    it('a client reaches it through the session\'s relay, never on its own port', () => {
      const spec = buildSandboxSpec(policy({}), session());
      expect(spec.relayPort).toBe(RELAY_PORT);
      expect(spec.env.AGENFK_API_URL).toBe(`http://127.0.0.1:${RELAY_PORT}`);
      for (const ip of [GATEWAY, '127.0.0.1']) expect(decide(spec, flow(ip, DIRECT_PORT)), ip).toMatchObject({ decision: 'deny' });
      expect(spec.network.allow.some((a) => a.endsWith(`:${DIRECT_PORT}`))).toBe(false);
      // Nor can a policy open the direct port by listing it.
      const opened = buildSandboxSpec(policy({ hosts: { allow: [`127.0.0.1:${DIRECT_PORT}`, `localhost:${DIRECT_PORT}`] } }), session());
      expect(opened.network.allow.some((a) => a.endsWith(`:${DIRECT_PORT}`))).toBe(false);
    });

    it('a command the server runs: no relay, no server URL, the policy\'s allow list only', () => {
      const spec = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'] } }),
        session({ purpose: 'command', serverPort: 0, serverUrl: undefined, piAgentDir: undefined }));
      expect(spec.relayPort).toBeUndefined();
      expect(spec.env.AGENFK_API_URL).toBeUndefined();
      expect(decide(spec, flow(GITHUB_IP, 443, ['api.github.com'], 'api.github.com'))).toMatchObject({ decision: 'allow' });
      expect(decide(spec, flow(GATEWAY, RELAY_PORT))).toMatchObject({ decision: 'deny' });
    });
  });

  describe('a policy changed while the session runs', () => {
    it('the host it now denies is refused to the same session, by connection and by lookup', () => {
      const before = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'] } }), session());
      const after = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com'], deny: ['api.github.com'] } }), session());
      const github = flow(GITHUB_IP, 443, ['api.github.com'], 'api.github.com');
      expect(decide(before, github).decision).toBe('allow');
      expect(decide(after, github)).toMatchObject({ decision: 'deny', rule: 'deny-list' });
      expect(resolverDenyOf(after.network)).toContain('api.github.com');
      expect(resolverAllowOf(after.network) ?? []).not.toContain('api.github.com');
      // The machine's network is a different one: the runtime re-applies it rather than keeping the old.
      expect(networkKey(after.network)).not.toBe(networkKey(before.network));
    });
  });

  describe('files', () => {
    it('no home access: the home outside the mounts is not there, the client\'s keys are hidden, AgEnFK\'s and git\'s config are unwritable, the workspace is', () => {
      const plan = planOf(buildSandboxSpec(policy({}), session()));
      expect(hostReadable(plan, path.join(home, '.ssh', 'id_fake'))).toBe(false);
      expect(hostReadable(plan, path.join(home, '.pi', 'agent', 'auth.json'))).toBe(false);
      for (const p of [path.join(ws, '.agenfk'), path.join(ws, '.git', 'hooks'), path.join(ws, '.git', 'config')]) expect(writable(plan, p), p).toBe(false);
      expect(writable(plan, path.join(ws, 'made-in-guest'))).toBe(true);
    });

    it('home-read-only: the home folder is there, read-only; Airlock\'s records hidden; AgEnFK\'s control paths unwritable', () => {
      const spec = buildSandboxSpec(policy({ homeAccess: 'home-read-only' }), session());
      expect(spec.filesystem.homeMount).toBe('ro');
      const plan = planOf(spec);
      expect(plan.homeReadOnly).toBe(home);
      expect(hostReadable(plan, path.join(home, '.ssh', 'id_fake'))).toBe(true);
      expect(hostReadable(plan, path.join(home, '.agenfk', 'airlock', 'report-token'))).toBe(false);
      for (const p of [path.join(home, 'made'), path.join(home, '.agenfk', 'planted'), path.join(home, '.agenfk-system', 'planted'), path.join(ws, '.agenfk', 'planted')]) {
        expect(writable(plan, p), p).toBe(false);
      }
      expect(writable(plan, path.join(ws, 'made-in-guest'))).toBe(true);
    });

    it('home-read-write: the home folder is writable, Airlock\'s records still hidden, the session\'s ~/.agenfk pinned for the machine\'s copy', () => {
      const spec = buildSandboxSpec(policy({ homeAccess: 'home-read-write' }), session());
      expect(spec.filesystem.homeMount).toBe('rw');
      const plan = planOf(spec);
      expect(writable(plan, path.join(home, 'made'))).toBe(true);
      expect(hostReadable(plan, path.join(home, '.agenfk', 'airlock', 'report-token'))).toBe(false);
      // The session's ~/.agenfk is the machine's (a root-owned copy the runtime mounts over it): the
      // plan pins it, so the session cannot swap the mount point for a link before that copy goes on.
      expect(plan.pinned).toContain(path.join(home, '.agenfk'));
    });

    it('a host-held claude or codex session cannot read the login file', () => {
      fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
      fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"fake":"login"}\n');
      fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"fake":"login"}\n');
      const claude = planOf(buildSandboxSpec(policy({}), session({ client: 'claude', piAgentDir: undefined })));
      expect(hostReadable(claude, path.join(home, '.claude', '.credentials.json'))).toBe(false);
      const codex = planOf(buildSandboxSpec(policy({}), session({ client: 'codex', piAgentDir: undefined })));
      expect(hostReadable(codex, path.join(home, '.codex', 'auth.json'))).toBe(false);
    });

    it('a mounted codex login is the machine\'s own copy, seeded from the host\'s; a host-held session has none', () => {
      const auth = path.join(home, '.codex', 'auth.json');
      fs.mkdirSync(path.dirname(auth), { recursive: true });
      fs.writeFileSync(auth, '{"fake":"host-login"}\n');
      const mounted = planOf(buildSandboxSpec(policy({}), session({ client: 'codex', piAgentDir: undefined, loginMode: 'mount' })));
      const own = mounted.own.find((o) => o.path === auth);
      expect(own).toMatchObject({ seed: true });
      // The guest's copy lives on the machine's disk, never on the host's file.
      expect(own!.store.startsWith(home)).toBe(false);
      const held = planOf(buildSandboxSpec(policy({}), session({ client: 'codex', piAgentDir: undefined })));
      expect(hostReadable(held, auth)).toBe(false);
      // The modes' stores are their own: a host-held session never gets the copy a mounted one seeded.
      const heldStore = held.own.find((o) => o.path === auth)?.store;
      expect(heldStore).not.toBe(own!.store);
    });
  });
});
