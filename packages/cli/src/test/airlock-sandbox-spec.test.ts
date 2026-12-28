/**
 * Airlock layer 2 (GH-294, L2-1): the sandbox spec built from the EFFECTIVE
 * policy the server serves. Pure: no file system, no network, no runtime.
 */
import { describe, it, expect } from 'vitest';
import { normalizeAirlockPolicy, BUILTIN_DENY_HOSTS, HOME_CREDENTIAL_STORES } from '@agenfk/core';
import {
  buildSandboxSpec,
  writeRootHolding,
  AIRLOCK_SANDBOX_MARKER,
  type SandboxSession,
} from '../airlock/spec';

// The launcher refuses Windows (SmolvmRuntime.check, tested in airlock-smolvm-runtime.test.ts), so these POSIX
// sandbox specs never run on it; their literal POSIX paths would not hold either.
const describePosix = process.platform === 'win32' ? describe.skip : describe;

const HOME = '/home/u';
const session = (over: Partial<SandboxSession> = {}): SandboxSession => ({
  client: 'pi',
  home: HOME,
  workspace: '/work/repo',
  tempDirs: ['/tmp/x'],
  inferenceHosts: ['api.openai.com'],
  serverPort: 3123,
  installDirs: ['/home/u/.agenfk-system'],
  ...over,
});
const policy = (over: Record<string, unknown> = {}) =>
  normalizeAirlockPolicy({ mode: 'enforce', ...over });

describe('buildSandboxSpec: network, with directions (2026-11-02)', () => {
  it('reaches a host allowed for downloads only or uploads only: the network cannot see direction', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: [], deny: [], allowDownload: ['docs.vendor.io'], allowUpload: ['uploads.corp.io'] } }), session());
    expect(spec.network.allow).toEqual(expect.arrayContaining(['docs.vendor.io', 'uploads.corp.io']));
  });

  it('a one-way block does not refuse the connection; a both-way block does', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: ['pastebin.com', 'evil.io'], deny: ['evil.io'], denyUpload: ['pastebin.com'] } }), session());
    expect(spec.network.allow).toContain('pastebin.com');
    expect(spec.network.deny).not.toContain('pastebin.com');
    expect(spec.network.allow).not.toContain('evil.io');
    expect(spec.network.deny).toContain('evil.io');
  });
});

describe('buildSandboxSpec: network', () => {
  it('allows the policy hosts, the inference host and the local AgEnFK server on loopback only', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: ['api.github.com', '*.npmjs.org'], deny: [] } }), session());
    expect(spec.network.allow).toEqual(expect.arrayContaining([
      'api.github.com', '*.npmjs.org', 'api.openai.com', '127.0.0.1:3123', 'localhost:3123',
    ]));
    // The server is allowed on its own port, never loopback as a whole.
    expect(spec.network.allow).not.toContain('localhost');
    expect(spec.network.allow).not.toContain('127.0.0.1');
  });

  it('denies the built-in metadata hosts, the policy deny list and the IOC hosts', () => {
    const spec = buildSandboxSpec(policy({
      hosts: { allow: [], deny: ['evil.example', '*.bad.example'] },
      iocHosts: { revision: 'r1', hosts: ['ioc.example'], updatedAt: null },
    }), session());
    for (const h of ['169.254.169.254', 'metadata.google.internal', '100.100.100.200', '[fd00:ec2::254]',
      'evil.example', '*.bad.example', 'ioc.example']) {
      expect(spec.network.deny).toContain(h);
    }
    expect(BUILTIN_DENY_HOSTS.length).toBe(4);
  });

  it('turns denied CIDR ranges into resolved-address denies, and brackets IPv6 literals', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: ['2001:db8::1'], deny: ['10.0.0.0/8', 'fd00::/8'] } }), session());
    expect(spec.network.denyResolved).toEqual(expect.arrayContaining(['10.0.0.0/8', 'fd00::/8']));
    expect(spec.network.deny).not.toContain('10.0.0.0/8');
    expect(spec.network.allow).toContain('[2001:db8::1]');
  });

  it('never widens: allow entries the sandbox cannot express are left out and reported, not turned into allow-all', () => {
    // `*` is not among them: it means every host but the denied ones (2026-11-02, airlock-every-host.test.ts).
    const raw = { ...policy(), hosts: { allow: ['10.0.0.0/8', 'intranet', 'ok.example.com'], deny: [] } };
    const spec = buildSandboxSpec(raw, session());
    expect(spec.network.allow).toContain('ok.example.com');
    for (const bad of ['10.0.0.0/8', 'intranet']) {
      expect(spec.network.allow).not.toContain(bad);
      expect(spec.skipped.map((s) => s.entry)).toContain(bad);
    }
  });

  it('a session inference host that is not a host is skipped, not allowed', () => {
    const spec = buildSandboxSpec(policy(), session({ inferenceHosts: ['https://api.x.com/v1', 'api.ok.com'] }));
    expect(spec.network.allow).toContain('api.ok.com');
    expect(spec.network.allow.some((h) => h.includes('/'))).toBe(false);
    expect(spec.skipped.map((s) => s.entry)).toContain('https://api.x.com/v1');
  });

  it('allows an inference host on its own port (a local model server), and only that port', () => {
    const spec = buildSandboxSpec(policy(), session({ inferenceHosts: ['127.0.0.1:8081', '[::1]:9000', 'llm.example.com:8443'] }));
    expect(spec.network.allow).toEqual(expect.arrayContaining(['127.0.0.1:8081', '[::1]:9000', 'llm.example.com:8443']));
    expect(spec.network.allow).not.toContain('127.0.0.1');
  });

  // a9bc650c: a model server on the host's own loopback is reached through the machine's gateway.
  it('names the inference endpoints on the host loopback, which the machine routes to the host', () => {
    const spec = buildSandboxSpec(policy(), session({ inferenceHosts: ['127.0.0.1:18888', 'localhost:11434', 'llm.example.com:8443'] }));
    expect(spec.loopbackInference).toEqual([{ host: '127.0.0.1', port: 18888 }, { host: 'localhost', port: 11434 }]);
    expect(buildSandboxSpec(policy(), session()).loopbackInference).toEqual([]);
  });

  it('says an endpoint on the IPv6 loopback cannot be reached from the machine', () => {
    const spec = buildSandboxSpec(policy(), session({ inferenceHosts: ['[::1]:9000'] }));
    expect(spec.loopbackInference).toEqual([]);
    expect(spec.skipped).toContainEqual({ entry: '[::1]:9000', reason: expect.stringMatching(/IPv4.*127\.0\.0\.1 or localhost/) });
  });

  it('does not depend on anything but its inputs (same input, same spec)', () => {
    expect(buildSandboxSpec(policy(), session())).toEqual(buildSandboxSpec(policy(), session()));
  });
});

describePosix('buildSandboxSpec: filesystem', () => {
  it('denies reads of the credential stores', () => {
    const { denyRead } = buildSandboxSpec(policy(), session()).filesystem;
    for (const p of ['/home/u/.aws/credentials', '/home/u/.ssh/id_*', '/home/u/.netrc', '/home/u/.docker/config.json',
      '/home/u/.npmrc', '/home/u/.pi/agent/auth.json']) {
      expect(denyRead).toContain(p);
    }
  });

  it('allows writes to the workspace and temp, and denies writes to every AgEnFK control path', () => {
    const { allowWrite, denyWrite } = buildSandboxSpec(policy(), session({ projectAgenfkDirs: ['/work/.agenfk'] })).filesystem;
    expect(allowWrite).toEqual(expect.arrayContaining(['/work/repo', '/tmp/x']));
    for (const p of ['/home/u/.agenfk', '/home/u/.agenfk-system', '/home/u/.pi/agent/extensions',
      '/home/u/.config/opencode/plugins', '/work/repo/.agenfk', '/work/.agenfk', '/work/repo/**/.agenfk']) {
      expect(denyWrite).toContain(p);
    }
  });

  it('lets pi write its own state, and opencode its own, but not the other client', () => {
    const pi = buildSandboxSpec(policy(), session({ client: 'pi' })).filesystem.allowWrite;
    const oc = buildSandboxSpec(policy(), session({ client: 'opencode' })).filesystem.allowWrite;
    expect(pi).toContain('/home/u/.pi/agent');
    expect(pi).not.toContain('/home/u/.local/share/opencode');
    expect(oc).toContain('/home/u/.local/share/opencode');
    expect(oc).not.toContain('/home/u/.pi/agent');
  });

  // Story review 3: what the host runs next from the client's state - pi's launcher, its installed
  // releases and packages, the settings that name packages to load; OpenCode's config (MCP
  // commands, plugins), the LSP binaries and plugin packages it installs - stays unwritable.
  it('keeps what the host runs from the client\'s state unwritable, and the rest of it writable', () => {
    for (const agentDir of ['/home/u/.pi/agent', '/custom/pi']) {
      const fsys = buildSandboxSpec(policy(), session({ client: 'pi', ...(agentDir === '/custom/pi' ? { piAgentDir: agentDir } : {}) })).filesystem;
      for (const p of ['bin', 'install', 'npm', 'git', 'settings.json']) expect(fsys.denyWrite, `${agentDir} ${p}`).toContain(`${agentDir}/${p}`);
      expect(fsys.allowWrite).toContain(agentDir);
      expect(fsys.denyWrite).not.toContain(`${agentDir}/sessions`);
      expect(fsys.denyWrite).not.toContain(`${agentDir}/models.json`);
    }
    const oc = buildSandboxSpec(policy(), session({ client: 'opencode' })).filesystem;
    for (const p of ['/home/u/.config/opencode/opencode.json', '/home/u/.config/opencode/opencode.jsonc', '/home/u/.config/opencode/config.json',
      '/home/u/.config/opencode/node_modules', '/home/u/.config/opencode/package.json',
      '/home/u/.local/share/opencode/bin', '/home/u/.cache/opencode/node_modules', '/home/u/.cache/opencode/package.json']) {
      expect(oc.denyWrite).toContain(p);
    }
  });

  it('protects the sandbox runtime package from writes', () => {
    const spec = buildSandboxSpec(policy(), session({ runtimePackageDir: '/opt/agenfk/smolvm' }));
    expect(spec.filesystem.denyWrite).toContain('/opt/agenfk/smolvm');
  });
});

describe('buildSandboxSpec: environment and keys', () => {
  it('sets the marker, NODE_USE_ENV_PROXY and routes loopback through the proxy', () => {
    const { env } = buildSandboxSpec(policy(), session());
    expect(env[AIRLOCK_SANDBOX_MARKER]).toBe('pi');
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
    // srt's NO_PROXY sends loopback direct, which the sandbox refuses; the
    // server is reached through the proxy, on its one allowed port.
    expect(env.NO_PROXY).toBe('');
    expect(env.no_proxy).toBe('');
  });

  it('masks the model key env vars, injected only to the inference hosts', () => {
    const spec = buildSandboxSpec(policy(), session({ maskedEnv: ['OPENAI_API_KEY'] }));
    expect(spec.maskedEnv).toEqual([{ name: 'OPENAI_API_KEY', injectHosts: ['api.openai.com'] }]);
  });

  it('refuses an env var name that is not one', () => {
    expect(() => buildSandboxSpec(policy(), session({ maskedEnv: ['A B=1'] }))).toThrow(/env/i);
  });

  it('asks for a pseudo-terminal (pi and opencode are TUIs; measured: raw mode is EPERM without it)', () => {
    expect(buildSandboxSpec(policy(), session()).allowPty).toBe(true);
  });
});

describe('writeRootHolding', () => {
  const spec = buildSandboxSpec(policy(), session());
  it('names the write root a path sits in', () => {
    expect(writeRootHolding('/work/repo/.tools/smolvm', spec)).toBe('/work/repo');
    expect(writeRootHolding('/work/repo', spec)).toBe('/work/repo');
  });
  it('is null outside every write root (a sibling with a common prefix is outside)', () => {
    expect(writeRootHolding('/home/u/.agenfk-system/node_modules/x', spec)).toBeNull();
    expect(writeRootHolding('/work/repo-other/x', spec)).toBeNull();
  });
});

describe('buildSandboxSpec: deny wins (review fixes 1 and 2)', () => {
  it('drops a literal IP allow that falls inside a denied CIDR (the runtime would dial it)', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: ['10.1.2.3', 'api.github.com'], deny: ['10.0.0.0/8'] } }), session());
    expect(spec.network.allow).not.toContain('10.1.2.3');
    expect(spec.network.allow).toContain('api.github.com');
    expect(spec.skipped.find((s) => s.entry === '10.1.2.3')?.reason).toMatch(/denied/);
  });

  it('drops allows a wildcard deny matches, even one the runtime cannot express', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: ['svc.internal', 'a.corp.internal', 'api.github.com', 'ok.example.org'], deny: ['*.internal', '*.com'] } }), session({ inferenceHosts: ['api.ok.org'] }));
    for (const gone of ['svc.internal', 'a.corp.internal', 'api.github.com']) expect(spec.network.allow).not.toContain(gone);
    expect(spec.network.allow).toContain('ok.example.org');
    // The inexpressible denies are reported, not silently dropped.
    expect(spec.skipped.map((s) => s.entry)).toEqual(expect.arrayContaining(['*.internal', '*.com']));
  });

  it('a denied wildcard allow goes too', () => {
    const raw = { ...policy(), hosts: { allow: ['*.corp.internal'], deny: ['*.internal'] } };
    expect(buildSandboxSpec(raw, session()).network.allow).not.toContain('*.corp.internal');
  });

  it('refuses when the inference host is denied (by name, wildcard or range)', () => {
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['*.openai.com'] } }), session())).toThrow(/inference host.*api\.openai\.com.*denied/s);
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['10.0.0.0/8'] } }), session({ inferenceHosts: ['10.0.0.5:8080'] }))).toThrow(/inference host/);
    expect(() => buildSandboxSpec(policy({ iocHosts: { revision: 'r', hosts: ['api.openai.com'], updatedAt: null } }), session())).toThrow(/inference host/);
  });

  it('the AgEnFK server allow goes too when loopback is denied (reported)', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: [], deny: ['127.0.0.0/8'] } }), session());
    expect(spec.network.allow).not.toContain('127.0.0.1:3123');
    expect(spec.skipped.map((s) => s.entry)).toContain('127.0.0.1:3123');
  });
});

describePosix('buildSandboxSpec: credential stores and injection (review fixes 4 and 5)', () => {
  it('denies reads of every credential store layer 1 knows, plus the clients\' own key files', () => {
    const { denyRead } = buildSandboxSpec(policy(), session()).filesystem;
    for (const p of HOME_CREDENTIAL_STORES) expect(denyRead).toContain(`/home/u/${p}`);
    for (const p of ['.aws/sso/cache', '.git-credentials', '.pypirc', '.kube/config', '.config/gcloud', '.azure']) {
      expect(denyRead).toContain(`/home/u/${p}`);
    }
  });

  it('injects a masked key by host name: the allow keeps the port, the inject host does not', () => {
    const spec = buildSandboxSpec(policy(), session({ inferenceHosts: ['llm.example.com:8443'], maskedEnv: ['K'] }));
    expect(spec.network.allow).toContain('llm.example.com:8443');
    expect(spec.maskedEnv).toEqual([{ name: 'K', injectHosts: ['llm.example.com'] }]);
    const v6 = buildSandboxSpec(policy(), session({ inferenceHosts: ['[::1]:9000'], maskedEnv: ['K'] }));
    expect(v6.maskedEnv[0].injectHosts).toEqual(['[::1]']);
  });
});

describe('buildSandboxSpec: localhost is loopback (second pass, fix 2)', () => {
  it('a loopback deny drops localhost and *.localhost allows, the server exception included', () => {
    for (const deny of ['127.0.0.0/8', '127.0.0.1']) {
      const raw = { ...policy(), hosts: { allow: ['localhost', 'app.localhost', '*.localhost'], deny: [deny] } };
      const allow = buildSandboxSpec(raw, session()).network.allow;
      for (const gone of ['localhost', 'app.localhost', '*.localhost', 'localhost:3123', '127.0.0.1:3123']) expect(allow, `${deny} ${gone}`).not.toContain(gone);
    }
  });

  it('an IPv6 loopback deny drops localhost too (localhost answers ::1), but not the IPv4 literal', () => {
    const allow = buildSandboxSpec(policy({ hosts: { allow: [], deny: ['::1'] } }), session()).network.allow;
    expect(allow).not.toContain('localhost:3123');
    expect(allow).toContain('127.0.0.1:3123');
    const v6range = buildSandboxSpec(policy({ hosts: { allow: [], deny: ['::1/128'] } }), session()).network.allow;
    expect(v6range).not.toContain('localhost:3123');
  });

  it('refuses an inference endpoint on localhost when loopback is denied', () => {
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['127.0.0.0/8'] } }), session({ inferenceHosts: ['localhost:8081'] }))).toThrow(/inference host/);
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['::1'] } }), session({ inferenceHosts: ['llm.localhost:8081'] }))).toThrow(/inference host/);
  });

  it('without a loopback deny, localhost stays', () => {
    expect(buildSandboxSpec(policy(), session()).network.allow).toContain('localhost:3123');
  });
});

describe('buildSandboxSpec: any loopback deny takes localhost out (third pass)', () => {
  it('a deny of one loopback address drops every localhost name, the server exception included', () => {
    for (const deny of ['127.0.0.2/32', '127.0.0.2', '127.5.0.0/16', '::1/128']) {
      const raw = { ...policy(), hosts: { allow: ['llm.localhost', 'localhost', '*.localhost'], deny: [deny] } };
      const allow = buildSandboxSpec(raw, session()).network.allow;
      for (const gone of ['llm.localhost', 'localhost', '*.localhost', 'localhost:3123']) expect(allow, `${deny} ${gone}`).not.toContain(gone);
    }
  });

  it('refuses an inference endpoint on a localhost name when any loopback address is denied', () => {
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['127.0.0.2/32'] } }), session({ inferenceHosts: ['llm.localhost:8081'] }))).toThrow(/inference host/);
    expect(() => buildSandboxSpec(policy({ hosts: { allow: [], deny: ['127.0.0.2/32'] } }), session({ inferenceHosts: ['localhost:8081'] }))).toThrow(/inference host/);
  });

  // SX-1 changed this one: `llm.localhost` with no port reaches every loopback port,
  // the AgEnFK server's included, so it is left out now (see the relay tests below);
  // a deny outside loopback still leaves localhost names on a port of their own alone.
  it('a deny outside loopback leaves localhost names on their own port alone', () => {
    const raw = { ...policy(), hosts: { allow: ['llm.localhost'], deny: ['10.0.0.0/8', '128.0.0.1', '::2'] } };
    const allow = buildSandboxSpec(raw, session({ inferenceHosts: ['localhost:8081'] })).network.allow;
    expect(allow).toEqual(expect.arrayContaining(['localhost:3123', 'localhost:8081']));
    expect(allow).not.toContain('llm.localhost');
  });
});

/**
 * SX-1 review (Codex gpt-6.1-sol 01a18235): the sandbox reaches the AgEnFK server
 * only through the launcher's relay. A policy entry that allows loopback on every
 * port, or on the server's own port, would let it reach the server directly and
 * unmarked, so the spec leaves such entries out and says why; an inference host
 * there means the session could not run, so nothing is launched.
 */
describe('buildSandboxSpec: the server is never reachable directly', () => {
  const direct = 3000;
  it('loopback allowed on every port is left out, and reported', () => {
    for (const entry of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '0.0.0.0', 'LOCALHOST', 'localhost.']) {
      const spec = buildSandboxSpec(policy({ hosts: { allow: [entry, 'api.github.com'] } }), session({ directServerPort: direct }));
      expect(spec.network.allow, entry).not.toContain(entry.toLowerCase());
      expect(spec.network.allow.some((a) => !/:\d+$/.test(a) && /^(localhost|127\.|::1|\[::1\]|0\.0\.0\.0)/.test(a)), entry).toBe(false);
      expect(spec.skipped.map((s) => s.reason).join('\n'), entry).toMatch(/AgEnFK server directly/);
    }
  });

  it('an inference host on loopback without a port, or on the server\'s port, is refused', () => {
    expect(() => buildSandboxSpec(policy(), session({ directServerPort: direct, inferenceHosts: ['localhost'] }))).toThrow(/AgEnFK server/);
    expect(() => buildSandboxSpec(policy(), session({ directServerPort: direct, inferenceHosts: [`127.0.0.1:${direct}`] }))).toThrow(/AgEnFK server/);
    expect(buildSandboxSpec(policy(), session({ directServerPort: direct, inferenceHosts: ['127.0.0.1:11434'] })).network.allow).toContain('127.0.0.1:11434');
  });

  it('every spelling of loopback counts: IPv4-mapped and expanded IPv6, short and numeric IPv4 (review pass 2)', () => {
    for (const host of ['[::ffff:7f00:1]', '[::ffff:127.0.0.1]', '[0:0:0:0:0:0:0:1]', '127.1', '[0:0::0]']) {
      expect(() => buildSandboxSpec(policy(), session({ directServerPort: direct, inferenceHosts: [`${host}:${direct}`] })), host).toThrow(/AgEnFK server/);
      const spec = buildSandboxSpec(policy({ hosts: { allow: [host.replace(/^\[|\]$/g, ''), 'api.github.com'] } }), session({ directServerPort: direct }));
      expect(spec.network.allow.filter((a) => a !== '127.0.0.1:3123' && a !== 'localhost:3123' && a !== 'api.github.com' && a !== 'api.openai.com'), host).toEqual([]);
    }
  });

  it('the relay\'s own port stays allowed', () => {
    const spec = buildSandboxSpec(policy(), session({ directServerPort: direct, serverPort: 47003 }));
    expect(spec.network.allow).toEqual(expect.arrayContaining(['127.0.0.1:47003', 'localhost:47003']));
  });
});

describePosix('buildSandboxSpec: home access (story 525cd331)', () => {
  it('protects the credential stores and mounts no home folder by default', () => {
    const { denyRead, homeMount } = buildSandboxSpec(policy(), session()).filesystem;
    expect(homeMount).toBeUndefined();
    for (const p of HOME_CREDENTIAL_STORES) expect(denyRead).toContain(`/home/u/${p}`);
    expect(denyRead).toContain('/home/u/.pi/agent/auth.json');
  });

  it.each([['home-read-only', 'ro'], ['home-read-write', 'rw']] as const)('%s mounts the home folder %s and hides only Airlock\'s own records', (homeAccess, mount) => {
    const { denyRead, homeMount } = buildSandboxSpec(policy({ homeAccess }), session({ piAgentDir: '/home/u/pi-agent' })).filesystem;
    expect(homeMount).toBe(mount);
    expect(denyRead).toEqual(['/home/u/.agenfk/airlock']);
  });

  it('keeps a server command away from the verify token whatever the home access', () => {
    const { denyRead } = buildSandboxSpec(policy({ homeAccess: 'home-read-write' }), session({ purpose: 'command' })).filesystem;
    expect(denyRead).toEqual(['/home/u/.agenfk/airlock', '/home/u/.agenfk/verify-token']);
  });

  it('keeps every AgEnFK control path unwritable under home-read-only', () => {
    const open = buildSandboxSpec(policy({ homeAccess: 'home-read-only' }), session({ projectAgenfkDirs: ['/work/.agenfk'] })).filesystem;
    const closed = buildSandboxSpec(policy(), session({ projectAgenfkDirs: ['/work/.agenfk'] })).filesystem;
    expect(open.denyWrite).toEqual(closed.denyWrite);
    expect(open.allowWrite).toEqual(closed.allowWrite);
  });

  // User decision 2026-11-01 (BUG 725b994b): read-write is read-write. Only Airlock's records stay hidden.
  it('home-read-write leaves nothing unwritable', () => {
    const open = buildSandboxSpec(policy({ homeAccess: 'home-read-write' }), session({ projectAgenfkDirs: ['/work/.agenfk'], piAgentDir: '/home/u/pi-agent' })).filesystem;
    const closed = buildSandboxSpec(policy(), session({ projectAgenfkDirs: ['/work/.agenfk'], piAgentDir: '/home/u/pi-agent' })).filesystem;
    expect(open.denyWrite).toEqual([]);
    expect(open.allowWrite).toEqual(closed.allowWrite);
  });
});

/**
 * GH-356: Claude Code and Codex in the sandbox. Their state is writable; what the host's client runs
 * or loads next from it is not. Logins (decision 2026-11-04, RFC-043 PRX-1): host-held by default -
 * the login file never reaches the guest, which gets a stand-in the host swaps for the real token -
 * or, opted into, mounted as the machine's OWN copy, seeded from the host's and never written back.
 */
describePosix('buildSandboxSpec: Claude Code (GH-356)', () => {
  const claude = (over: Partial<SandboxSession> = {}) => session({ client: 'claude', inferenceHosts: ['api.anthropic.com'], ...over });

  it('makes ~/.claude its state, tells Claude to keep its config there, and keeps the image\'s claude from updating itself', () => {
    const spec = buildSandboxSpec(policy(), claude());
    expect(spec.filesystem.allowWrite).toContain('/home/u/.claude');
    expect(spec.env).toMatchObject({ [AIRLOCK_SANDBOX_MARKER]: 'claude', CLAUDE_CONFIG_DIR: '/home/u/.claude', DISABLE_AUTOUPDATER: '1' });
    // pi's and OpenCode's state are not this session's.
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.pi/agent');
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.config/opencode');
  });

  it('host-held (the default): the login file is the machine\'s own, never seeded from the host\'s', () => {
    const spec = buildSandboxSpec(policy(), claude());
    expect(spec.filesystem.machineOwn).toEqual([{ path: '/home/u/.claude/.credentials.json', seed: false }]);
  });

  it('mount: the machine gets its own copy of the login file, and the host\'s is never written', () => {
    const spec = buildSandboxSpec(policy(), claude({ loginMode: 'mount' }));
    expect(spec.filesystem.machineOwn).toEqual([{ path: '/home/u/.claude/.credentials.json', seed: true }]);
  });

  it('keeps what the host\'s claude runs or loads next unwritable', () => {
    const spec = buildSandboxSpec(policy(), claude());
    expect(spec.filesystem.denyWrite).toEqual(expect.arrayContaining(
      ['settings.json', 'CLAUDE.md', 'hooks', 'plugins', 'commands', 'agents', 'skills'].map((f) => `/home/u/.claude/${f}`),
    ));
    expect(spec.filesystem.denyWrite).not.toContain('/home/u/.claude');
  });

  it('a CLAUDE_CONFIG_DIR the user set is the state dir instead', () => {
    const spec = buildSandboxSpec(policy(), claude({ claudeConfigDir: '/home/u/cfg/claude' }));
    expect(spec.filesystem.allowWrite).toContain('/home/u/cfg/claude');
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.claude');
    expect(spec.env.CLAUDE_CONFIG_DIR).toBe('/home/u/cfg/claude');
    expect(spec.filesystem.denyWrite).toContain('/home/u/cfg/claude/settings.json');
  });
});

describePosix('buildSandboxSpec: Codex (GH-356)', () => {
  const codex = (over: Partial<SandboxSession> = {}) => session({ client: 'codex', ...over });

  it('makes ~/.codex its state, hides its login (host-held, the default), and keeps what the host\'s codex runs unwritable', () => {
    const spec = buildSandboxSpec(policy(), codex());
    expect(spec.filesystem.allowWrite).toContain('/home/u/.codex');
    expect(spec.filesystem.machineOwn).toEqual([{ path: '/home/u/.codex/auth.json', seed: false }]);
    expect(spec.filesystem.denyWrite).toEqual(expect.arrayContaining(
      ['config.toml', 'hooks.json', 'AGENTS.md', 'rules', 'skills', 'plugins'].map((f) => `/home/u/.codex/${f}`),
    ));
    expect(spec.env[AIRLOCK_SANDBOX_MARKER]).toBe('codex');
    expect(spec.env.CODEX_HOME).toBeUndefined();
  });

  it('mount: the machine gets its own auth.json, so a refresh in the guest never rotates the host\'s login', () => {
    const spec = buildSandboxSpec(policy(), codex({ loginMode: 'mount' }));
    expect(spec.filesystem.machineOwn).toEqual([{ path: '/home/u/.codex/auth.json', seed: true }]);
  });

  it('a pi or opencode session has no login mode: nothing of Claude\'s or Codex\'s is the machine\'s own', () => {
    expect(buildSandboxSpec(policy(), session({ loginMode: 'mount' })).filesystem.machineOwn ?? []).toEqual([]);
  });

  it('a ChatGPT login held on the host: its stand-in goes in the machine\'s own auth.json, its Bearer to the inference hosts, its refresh to the hosts the host answers (b3a0992f)', () => {
    const spec = buildSandboxSpec(policy(), codex({
      inferenceHosts: ['chatgpt.com'], clientHosts: ['auth.openai.com'],
      tokenLogin: { provider: 'openai', subject: 'dana', accountId: 'acct-1', answerHosts: ['auth.openai.com'] },
    }));
    expect(spec.tokenLogin).toEqual({ path: '/home/u/.codex/auth.json', provider: 'openai', subject: 'dana', accountId: 'acct-1', injectHosts: ['chatgpt.com'], answerHosts: ['auth.openai.com'] });
    expect(spec.filesystem.machineOwn).toEqual([{ path: '/home/u/.codex/auth.json', seed: false }]);
  });

  it('a held login\'s answered host the policy denies is left out: nothing the policy refuses is answered', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: [], deny: ['auth.openai.com'] } }), codex({
      inferenceHosts: ['chatgpt.com'], clientHosts: ['auth.openai.com'],
      tokenLogin: { provider: 'openai', accountId: 'acct-1', answerHosts: ['auth.openai.com'] },
    }));
    expect(spec.tokenLogin?.answerHosts).toEqual([]);
  });

  it('a held login goes nowhere in mount mode or for a command the server runs', () => {
    const tokenLogin = { provider: 'openai' as const, accountId: 'acct-1', answerHosts: ['auth.openai.com'] };
    expect(buildSandboxSpec(policy(), codex({ loginMode: 'mount', inferenceHosts: ['chatgpt.com'], tokenLogin })).tokenLogin).toBeUndefined();
    expect(buildSandboxSpec(policy(), codex({ purpose: 'command', inferenceHosts: ['chatgpt.com'], tokenLogin })).tokenLogin).toBeUndefined();
  });

  it('a CODEX_HOME the user set is the state dir, and the guest is told it', () => {
    const spec = buildSandboxSpec(policy(), codex({ codexHome: '/home/u/cx' }));
    expect(spec.filesystem.allowWrite).toContain('/home/u/cx');
    expect(spec.filesystem.denyWrite).toContain('/home/u/cx/config.toml');
    expect(spec.env.CODEX_HOME).toBe('/home/u/cx');
  });
});

describePosix('buildSandboxSpec: client hosts and the session model (GH-356)', () => {
  it('allows the client\'s own hosts (logins, token refresh) without injecting the model key there', () => {
    const spec = buildSandboxSpec(policy(), session({
      client: 'codex', inferenceHosts: ['chatgpt.com'], clientHosts: ['auth.openai.com'], maskedEnv: ['OPENAI_API_KEY'],
    }));
    expect(spec.network.allow).toEqual(expect.arrayContaining(['chatgpt.com', 'auth.openai.com']));
    expect(spec.maskedEnv).toEqual([{ name: 'OPENAI_API_KEY', injectHosts: ['chatgpt.com'] }]);
  });

  it('a client host the policy denies is left out and reported, not a refused launch (the model is still reachable)', () => {
    const spec = buildSandboxSpec(policy({ hosts: { allow: [], deny: ['claude.ai'] } }), session({
      client: 'claude', inferenceHosts: ['api.anthropic.com'], clientHosts: ['claude.ai', 'console.anthropic.com'],
    }));
    expect(spec.network.allow).not.toContain('claude.ai');
    expect(spec.network.allow).toContain('console.anthropic.com');
    expect(spec.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ entry: 'claude.ai' })]));
  });

  it('hands the session\'s model to the guest as AGENFK_AIRLOCK_MODEL, for the per-call hook', () => {
    const spec = buildSandboxSpec(policy(), session({ client: 'claude', sessionModel: 'anthropic/claude-opus-5-5' }));
    expect(spec.env.AGENFK_AIRLOCK_MODEL).toBe('anthropic/claude-opus-5-5');
    expect(buildSandboxSpec(policy(), session()).env.AGENFK_AIRLOCK_MODEL).toBeUndefined();
  });

  it('a command the server runs gets no client state, client hosts or model', () => {
    const spec = buildSandboxSpec(policy(), session({ client: 'claude', purpose: 'command', clientHosts: ['claude.ai'], sessionModel: 'anthropic/x' }));
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.claude');
    expect(spec.network.allow).not.toContain('claude.ai');
    expect(spec.env.AGENFK_AIRLOCK_MODEL).toBeUndefined();
    expect(spec.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });
});

describePosix('buildSandboxSpec: Antigravity CLI (GH-429)', () => {
  const agy = (over: Partial<SandboxSession> = {}) => session({
    client: 'agy',
    inferenceHosts: ['generativelanguage.googleapis.com'],
    maskedEnv: ['GEMINI_API_KEY'],
    ...over,
  });

  it('makes ~/.gemini/antigravity-cli its writable state, sets marker to agy, and has no machineOwn login', () => {
    const spec = buildSandboxSpec(policy(), agy());
    expect(spec.filesystem.allowWrite).toContain('/home/u/.gemini/antigravity-cli');
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.pi/agent');
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.claude');
    expect(spec.filesystem.allowWrite).not.toContain('/home/u/.codex');
    expect(spec.filesystem.machineOwn).toBeUndefined();
    expect(spec.env[AIRLOCK_SANDBOX_MARKER]).toBe('agy');
  });

  it('keeps agy host code (hooks, plugins, skills, mcp_config, settings, statusline) unwritable', () => {
    const spec = buildSandboxSpec(policy(), agy());
    expect(spec.filesystem.denyWrite).toEqual(expect.arrayContaining([
      '/home/u/.gemini/config/hooks.json',
      '/home/u/.gemini/config/plugins',
      '/home/u/.gemini/config/skills',
      '/home/u/.gemini/config/mcp_config.json',
      '/home/u/.gemini/antigravity-cli/settings.json',
      '/home/u/.gemini/antigravity-cli/statusline.js',
    ]));
    expect(spec.filesystem.denyWrite).not.toContain('/home/u/.gemini/antigravity-cli');
  });

  it('masks GEMINI_API_KEY and GOOGLE_GENERATIVE_AI_API_KEY on generativelanguage.googleapis.com (or custom host)', () => {
    const def = buildSandboxSpec(policy(), agy({ maskedEnv: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'] }));
    expect(def.maskedEnv).toEqual([
      { name: 'GEMINI_API_KEY', injectHosts: ['generativelanguage.googleapis.com'] },
      { name: 'GOOGLE_GENERATIVE_AI_API_KEY', injectHosts: ['generativelanguage.googleapis.com'] },
    ]);

    const custom = buildSandboxSpec(policy(), agy({ inferenceHosts: ['gw.example.com:8443'] }));
    expect(custom.network.allow).toContain('gw.example.com:8443');
    expect(custom.maskedEnv).toEqual([{ name: 'GEMINI_API_KEY', injectHosts: ['gw.example.com'] }]);
  });
});
