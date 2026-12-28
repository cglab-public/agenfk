/**
 * Airlock layer 2 (GH-294, L2-1): what the sandbox around a pi or OpenCode
 * session allows, built from the EFFECTIVE policy the AgEnFK server serves
 * (GET /airlock/policy: the hub's on a hub-joined installation) and the
 * session's own facts. Pure: no file system, no network, no runtime.
 *
 * Nothing here can widen the policy. Network: the policy's allow list, plus the
 * session's inference host and the local AgEnFK server on its one port; an
 * allow entry the sandbox cannot express (`*`, a CIDR range, a single-label
 * name) is left out and reported, never turned into something wider. The deny
 * side (built-in metadata hosts, policy deny, IOC hosts) always wins in the
 * runtime.
 */
import path from 'path';
import { isIPv4, isIPv6 } from 'net';
import { BUILTIN_DENY_HOSTS, HOME_CREDENTIAL_STORES, matchHost, networkAllow, networkDeny, type AirlockClient, type AirlockPolicy } from '@agenfk/core';

/** Set inside the sandbox to the client's name; the launch gate (L2-3) looks for it. */
export const AIRLOCK_SANDBOX_MARKER = 'AGENFK_AIRLOCK_SANDBOX';

/**
 * What the machine gets of omp's agent dir (GH-455): its settings and what it loads, by name. A list
 * of what to give, never of what to hold back: a file omp starts keeping a login in is not on it.
 */
export const OMP_GIVEN = ['config.yml', 'config.yaml', 'models.yml', 'models.yaml', 'models.json', 'settings.json', 'mcp.json', '.mcp.json', 'keybindings.yml', 'AGENTS.md', 'SYSTEM.md', 'APPEND_SYSTEM.md',
  'extensions', 'hooks', 'tools', 'skills', 'commands', 'rules', 'prompts', 'instructions', 'agents', 'themes'] as const;

/** Where omp keeps its logins. By name: a pattern would guard the whole agent dir, its sessions included. */
export const OMP_LOGINS = ['agent.db', 'agent.db-wal', 'agent.db-shm', 'agent.db-journal', 'auth.json'] as const;

export interface SandboxSession {
  client: AirlockClient;
  home: string;
  /** The directory the agent works in: writable. */
  workspace: string;
  /** Temp directories: writable. */
  tempDirs: string[];
  /** The session's inference endpoint host(s): allowed, and where a masked key is injected. */
  inferenceHosts: string[];
  /** The port the sandbox reaches the AgEnFK server on (the launcher's relay, SX-1), allowed on loopback. */
  serverPort: number;
  /** Where the sandbox's agenfk clients find the server (AGENFK_API_URL): the relay. */
  serverUrl?: string;
  /** The AgEnFK server's own port: never reachable from the sandbox, which goes through the relay. */
  directServerPort?: number;
  /**
   * 'client' (default): pi or OpenCode, with its own state writable and the relay to the server.
   * 'command' (SX-2): a command the server runs for a covered card - no client state, no server
   * entry, and loopback its own (bind and connect directly), so test servers work.
   */
  purpose?: 'client' | 'command';
  /** Where AgEnFK is installed: never writable. */
  installDirs: string[];
  /** Project `.agenfk` directories found above the workspace: never writable. */
  projectAgenfkDirs?: string[];
  /**
   * The workspace's own `.git`, when it is a directory (BUG 4639c6a4). The runtime
   * already keeps its config and hooks unwritable; what else git takes config from -
   * a commondir that points elsewhere, a worktree's config, the git dirs of submodules
   * and of other worktrees - is kept unwritable here, so nothing the server's git runs
   * on the host can be planted. Objects, refs and the index stay writable: commits work.
   */
  gitDir?: string | null;
  /** Env vars holding the model key: masked inside, injected by the proxy to the inference hosts. */
  maskedEnv?: string[];
  /** The sandbox runtime package itself: never writable. */
  runtimePackageDir?: string;
  /**
   * pi: its real agent dir when not ~/.pi/agent (PI_CODING_AGENT_DIR): its state is pi's, its
   * auth.json is denied and its extensions are unwritable, as ~/.pi/agent's are.
   */
  piAgentDir?: string;
  /**
   * omp (GH-455): its config root (~/.omp) and the agent dir in use (a profile's, or one the user
   * moved). Never mounted: its logins are in agent.db there. Only its sessions folder is.
   */
  ompDirs?: { root: string; agentDir: string };
  /** Claude Code's config dir (CLAUDE_CONFIG_DIR) when the user set one; else ~/.claude (GH-356). */
  claudeConfigDir?: string;
  /** Codex's home (CODEX_HOME) when the user set one; else ~/.codex (GH-356). */
  codexHome?: string;
  /**
   * How a Claude Code or Codex session is logged in (GH-356, decision 2026-11-04). Either way the
   * login file is the machine's own, never the host's: 'host-held' (default) starts it empty - the
   * guest gets a stand-in the host swaps for the real token - and 'mount' seeds it from the host's.
   */
  loginMode?: 'host-held' | 'mount';
  /** The client's own hosts beside inference (its login, token refresh): allowed, never given a key. */
  clientHosts?: string[];
  /** Env vars the guest gets a stand-in for, the host swapping in a token from its TokenSource; `subject`: whose. */
  tokenEnv?: Array<{ name: string; provider: 'anthropic' | 'openai'; subject?: string }>;
  /**
   * A Codex ChatGPT login held on the host (b3a0992f): the machine's own auth.json is a stand-in for
   * `accountId`'s login, the host swaps the token in toward the inference hosts and answers codex's
   * refresh on `answerHosts` itself. Host-held mode only.
   */
  tokenLogin?: { provider: 'openai'; subject?: string; accountId: string; answerHosts: string[] };
  /** Settings the client reads from its env that are no secret (Claude Code's ANTHROPIC_BASE_URL), passed as they are. */
  clientEnv?: Record<string, string>;
  /** The session's model as provider/id, for the per-call hook (AGENFK_AIRLOCK_MODEL). */
  sessionModel?: string;
}

export interface SandboxSpec {
  /**
   * Folders of a read-only home the client must write: the machine has its own, empty and in memory.
   * omp's natives (GH-455): it unpacks the library it loads there, which the host's omp also loads from.
   */
  inMemoryDirs?: string[];
  /** omp: where its settings and extensions are, for the runtime to copy into the machine (OMP_GIVEN). */
  ompConfig?: { root: string; agentDir: string };
  network: {
    /** Host patterns (optionally `:port`) the proxy lets through. */
    allow: string[];
    /** Host patterns the proxy refuses; checked before allow. */
    deny: string[];
    /** Address ranges an allowed name may not resolve to. */
    denyResolved: string[];
    /**
     * The policy's mode, for a runtime that decides each connection (smolvm): observe allows and
     * reports what enforce would refuse; the deny side holds in both.
     */
    mode?: 'observe' | 'enforce';
  };
  filesystem: {
    denyRead: string[];
    allowWrite: string[];
    denyWrite: string[];
    /**
     * Files the guest keeps its own copy of (GH-356: a Claude Code / Codex login), on the machine's
     * disk and bound over the path: what the guest writes there never reaches the host's. `seed`:
     * the machine's copy starts as the host's (once, while it has none).
     */
    machineOwn?: Array<{ path: string; seed: boolean }>;
    /** The temp dirs among allowWrite: a runtime with its own file system (a VM) gives the guest its own instead. */
    privateTemp?: string[];
    /**
     * The policy's homeAccess (story 525cd331): the whole home folder mounted read-only or read-write.
     * Absent: no home folder beyond the write roots. denyWrite holds in every mode.
     */
    homeMount?: 'ro' | 'rw';
  };
  /** The folder the session was launched from: a runtime that keeps a machine keeps one per workspace. */
  workspace?: string;
  /** The folder the client starts in, when below the workspace (GH-356 review): its project config is held too. */
  launchDir?: string;
  /** The user's home, at the same path inside a runtime that mounts. */
  home?: string;
  /** The image a runtime that keeps a machine makes it from (CGLAB-696; image.ts): the launcher sets it. */
  machineImage?: string;
  /** A client's relay to the AgEnFK server (SX-1), on the host loopback: a machine reaches it through its decider. */
  relayPort?: number;
  /**
   * Inference endpoints on the host's own loopback (an ssh tunnel, ollama), as allowed: a machine's
   * loopback is its own, so a runtime that keeps one routes these through its decider to the host.
   */
  loopbackInference?: Array<{ host: string; port: number }>;
  maskedEnv: Array<{ name: string; injectHosts: string[] }>;
  /** Stand-ins for a token the host holds (GH-356): the runtime asks its TokenSource for the value. */
  tokenEnv?: Array<{ name: string; provider: 'anthropic' | 'openai'; subject?: string; injectHosts: string[] }>;
  /**
   * A login file held on the host (b3a0992f: Codex's ChatGPT login): the runtime writes a stand-in for
   * `accountId` in the machine's own `path` (one of machineOwn), swaps its access token for the
   * TokenSource's toward `injectHosts`, and answers the client's refresh on `answerHosts` itself.
   */
  tokenLogin?: { path: string; provider: 'openai'; subject?: string; accountId: string; injectHosts: string[]; answerHosts: string[] };
  /**
   * Host env vars the session gets as they are: a key for a plain-http inference endpoint, which no
   * injector can mask (story review 3). Names only; the runtime reads the values from the host.
   */
  plainEnv?: string[];
  /** Set for the sandboxed process, over the runtime's own. */
  env: Record<string, string>;
  allowPty: boolean;
  /** Entries left out because the sandbox cannot express them. */
  skipped: Array<{ entry: string; reason: string }>;
  /** A command's sandbox (SX-2): it may bind loopback ports, so its test servers run. */
  allowLocalBinding?: boolean;
  /** What the sandbox runs (SandboxSession.purpose): a runtime that keeps a machine runs a command beside a client. */
  purpose?: 'client' | 'command';
  /** GH-432: the launch requires enforce. Its machine is shared with no session that does not. */
  requireEnforce?: boolean;
}

type Entry = { kind: 'host' | 'cidr'; value: string; reason?: undefined } | { kind: 'bad'; reason: string; value?: undefined };

/**
 * A host pattern as the runtime spells it, or why it cannot be one. A `:port`
 * suffix (an inference endpoint on its own port) is kept and restricts the
 * entry to that port.
 */
function classify(raw: string): Entry {
  const text = String(raw).trim().toLowerCase();
  const withPort = /^(\[[0-9a-f:.]+\]|[^:[\]]+):(\d{1,5})$/.exec(text);
  if (withPort && Number(withPort[2]) >= 1 && Number(withPort[2]) <= 65535) {
    const e = classifyHost(withPort[1]);
    return e.kind === 'host' ? { kind: 'host', value: `${e.value}:${Number(withPort[2])}` } : { kind: 'bad', reason: e.reason ?? 'not a host' };
  }
  return classifyHost(text);
}

function classifyHost(raw: string): Entry {
  let h = raw;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  if (!h) return { kind: 'bad', reason: 'empty' };
  if (h === '*') return { kind: 'bad', reason: 'the sandbox cannot allow every host' };
  if (h.includes('/')) {
    const [addr, bits] = h.split('/');
    if ((isIPv4(addr) || isIPv6(addr)) && /^\d{1,3}$/.test(bits ?? '')) return { kind: 'cidr', value: h };
    return { kind: 'bad', reason: 'not a host' };
  }
  if (isIPv4(h)) return { kind: 'host', value: h };
  if (isIPv6(h)) return { kind: 'host', value: `[${h}]` };
  const label = /^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?$/;
  const name = h.startsWith('*.') ? h.slice(2) : h;
  const labels = name.split('.');
  if (!labels.every((l) => label.test(l))) return { kind: 'bad', reason: 'not a host' };
  if (h === 'localhost') return { kind: 'host', value: h };
  // The runtime refuses single-label names and `*.tld`.
  if (labels.length < 2) return { kind: 'bad', reason: 'the sandbox cannot match a single-label name' };
  return { kind: 'host', value: h };
}

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/** `host`, `*.host`, `1.2.3.4` or `[v6]` without any `:port`. */
function hostPart(entry: string): string {
  const m = /^(\[[^\]]+\]|[^:]+):\d+$/.exec(entry);
  return m ? m[1] : entry;
}

/**
 * Would allowing `entry` let the sandbox reach the AgEnFK server directly, past
 * the relay (SX-1)? Loopback on every port does, and so does loopback on the
 * server's own port.
 */
function reachesServerDirectly(entry: string, directPort: number | undefined): boolean {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry);
  if (!m) return false;
  // As the resolver reads it: the URL parser turns 127.1 and 2130706433 into
  // 127.0.0.1; matchHost reads mapped and expanded IPv6.
  let host = m[1];
  try {
    host = new URL(`http://${host}/`).hostname;
  } catch {
    return false;
  }
  if (!matchHost(host.replace(/^\[|\]$/g, ''), LOOPBACK)) return false;
  return m[2] === undefined || (directPort !== undefined && Number(m[2]) === directPort);
}

/** Every way to name this machine: loopback, the unspecified addresses, localhost names. */
const LOOPBACK = ['127.0.0.0/8', '::1', '0.0.0.0', '::', 'localhost', '*.localhost'];

const DIRECT_SERVER = 'it would let the sandbox reach the AgEnFK server directly, past the Airlock relay';

/** A command's loopback, sent direct rather than to the proxy (SX-2). */
const LOCAL_NO_PROXY = 'localhost,127.0.0.1,::1';

/** A shell env var name. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function buildSandboxSpec(policy: AirlockPolicy, session: SandboxSession): SandboxSpec {
  const skipped: SandboxSpec['skipped'] = [];
  const home = session.home;
  const j = (...p: string[]) => path.join(...p);

  // Deny wins, decided here: the runtime dials a literal address that is
  // allowed even inside a denied range, and drops deny patterns it cannot
  // express (`*.internal`, `*.com`). Egress is allow-only, so leaving out
  // every allow a deny pattern matches is what makes the deny hold.
  // The network cannot see direction: only a both-way block refuses the connection.
  const denyPatterns = [...BUILTIN_DENY_HOSTS, ...networkDeny(policy.hosts), ...policy.iocHosts.hosts].map(String);
  // A localhost name may be answered with ANY loopback address (127.0.0.0/8,
  // ::1), and the runtime takes those answers before its range denies. So a
  // deny that touches loopback at all (a range inside it, or one covering it)
  // takes every localhost name out.
  const loopbackDeny = denyPatterns.find((d) => {
    const t = d.trim();
    if (t === '*') return true;
    const addr = t.includes('/') ? t.slice(0, t.lastIndexOf('/')) : t;
    return matchHost(addr, ['127.0.0.0/8', '::1']) || matchHost('127.0.0.1', [t]) || matchHost('::1', [t]);
  }) ?? null;
  const deniedBy = (entry: string): string | null => {
    const host = hostPart(entry).toLowerCase();
    // The runtime takes localhost's loopback answers before any resolved-address
    // deny, so localhost and *.localhost are judged as the addresses they reach.
    const isLocalhost = host === 'localhost' || host.endsWith('.localhost');
    if (isLocalhost && loopbackDeny) return loopbackDeny;
    return denyPatterns.find((d) => d.trim() === '*' || matchHost(host, [d])) ?? null;
  };

  const allow: string[] = [];
  const addAllow = (raw: string, what = '', relayEntry = false): boolean => {
    const e = classify(raw);
    if (e.kind !== 'host') {
      skipped.push({ entry: raw, reason: `${what}${e.reason ?? 'the sandbox cannot allow an address range'}` });
      return false;
    }
    if (!relayEntry && reachesServerDirectly(e.value, session.directServerPort)) {
      skipped.push({ entry: raw, reason: `${what}${DIRECT_SERVER}` });
      return false;
    }
    const by = deniedBy(e.value);
    if (by) {
      skipped.push({ entry: raw, reason: `${what}denied by the policy (${by})` });
      return false;
    }
    allow.push(e.value);
    return true;
  };
  // A host allowed in either direction is reachable; which way its data goes is judged on tool calls.
  // `*` (every host, user decision 2026-11-02) opens the network: the decider and the guest resolver
  // still refuse the deny list, the IOC hosts and the metadata endpoints.
  const allowed = networkAllow(policy.hosts);
  if (allowed.includes('*')) {
    if (denyPatterns.some((d) => d.trim() === '*')) skipped.push({ entry: '*', reason: 'denied by the policy (*)' });
    else allow.push('*');
  }
  allowed.filter((h) => h !== '*').forEach((h) => addAllow(h));
  const inference: string[] = [];
  for (const raw of session.inferenceHosts) {
    const c = classify(raw);
    if (c.kind === 'host' && reachesServerDirectly(c.value, session.directServerPort)) {
      throw new Error(`The session's inference host ${raw} is not allowed: ${DIRECT_SERVER}. Give the endpoint its own port. Nothing was launched.`);
    }
    const by = classify(raw).kind === 'host' ? deniedBy(classify(raw).value as string) : null;
    if (by) {
      throw new Error(`The session's inference host ${raw} is denied by the Airlock policy (${by}), so the session could not reach its model. Nothing was launched.`);
    }
    if (addAllow(raw, 'inference host: ')) inference.push(classify(raw).value as string);
  }
  // A client's own hosts (its login, a token refresh): reachable when the policy allows them, never given a key.
  if (session.purpose !== 'command') for (const raw of session.clientHosts ?? []) addAllow(raw, 'client host: ');
  // The machine reaches the host loopback over IPv4 alone (its gateway): `localhost` and 127.x are
  // routed, an IPv6 or unspecified address cannot be.
  const loopbackInference: Array<{ host: string; port: number }> = [];
  for (const e of inference) {
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(e);
    if (!m || !matchHost(m[1].replace(/^\[|\]$/g, ''), LOOPBACK)) continue;
    if (m[1].startsWith('[') || m[1] === '0.0.0.0') {
      skipped.push({ entry: e, reason: 'inference host: the machine reaches the host loopback over IPv4 only; name the endpoint 127.0.0.1 or localhost' });
      continue;
    }
    loopbackInference.push({ host: m[1], port: Number(m[2]) });
  }
  // A command the server runs does not talk to the server (SX-2); a client does, through the relay.
  if (session.purpose !== 'command') {
    addAllow(`127.0.0.1:${session.serverPort}`, 'the AgEnFK server: ', true);
    addAllow(`localhost:${session.serverPort}`, 'the AgEnFK server: ', true);
  }

  const deny: string[] = [];
  const denyResolved: string[] = [];
  for (const raw of denyPatterns) {
    if (raw.trim() === '*') { deny.push('*'); continue; }
    const e = classify(raw);
    if (e.kind === 'host') deny.push(e.value);
    else if (e.kind === 'cidr') denyResolved.push(e.value);
    // With every host allowed, leaving allows out enforces nothing: the decider and the guest
    // resolver match the pattern as written (`*.org`, a single label) instead (review 2026-11-02).
    else if (allow.includes('*') && /^[a-z0-9*._-]+$/i.test(raw.trim())) deny.push(raw.trim().toLowerCase());
    // The runtime cannot express this one; every allow it matches was left
    // out above, so nothing it names is reachable. Reported all the same.
    else skipped.push({ entry: raw, reason: `deny: ${e.reason ?? 'not a host'}; enforced by leaving out every allow it matches` });
  }

  // The policy's homeAccess: an open home folder protects no credential store (user decision 2026-10-31).
  const homeMount = policy.homeAccess === 'home-read-only' ? 'ro' as const : policy.homeAccess === 'home-read-write' ? 'rw' as const : undefined;
  const omp = session.ompDirs ?? { root: j(home, '.omp'), agentDir: j(home, '.omp', 'agent') };
  const ompAgents = uniq([j(home, '.omp', 'agent'), omp.agentDir]);
  const denyRead = [
    // The credential stores layer 1 also recognises (core's HOME_CREDENTIAL_STORES).
    ...(homeMount ? [] : [
      ...HOME_CREDENTIAL_STORES.map((p) => j(home, p)),
      j(home, '.pi', 'agent', 'auth.json'),
      ...(session.piAgentDir ? [j(session.piAgentDir, 'auth.json')] : []),
      j(home, '.local', 'share', 'opencode', 'auth.json'),
      ...ompAgents.flatMap((dir) => OMP_LOGINS.map((f) => j(dir, f))),
    ]),
    // Where the token the launcher's proxy reports carry lives (TEL-1), its
    // temp files included: an agent holding it could forge them. verify-token
    // stays readable: the agent's own workflow (agenfk verify, review record)
    // needs it.
    j(home, '.agenfk', 'airlock'),
    // A command the server runs needs no agenfk token (SX-3 review): it could only use it against the server.
    ...(session.purpose === 'command' ? [j(home, '.agenfk', 'verify-token')] : []),
  ];

  const command = session.purpose === 'command';
  const claudeDir = session.claudeConfigDir ?? j(home, '.claude');
  const codexDir = session.codexHome ?? j(home, '.codex');
  const STATE: Record<AirlockClient, () => string[]> = {
    pi: () => [session.piAgentDir ?? j(home, '.pi', 'agent')],
    // An open home folder brings omp's own, logins included (as it does pi's): it runs on it as it is, and
    // writes its state there. Never the whole root: the other profiles, plugins and natives are host code.
    omp: () => (homeMount ? [omp.agentDir, j(omp.root, 'logs'), j(omp.root, 'run')] : [j(omp.agentDir, 'sessions')]),
    opencode: () => [j(home, '.local', 'share', 'opencode'), j(home, '.local', 'state', 'opencode'), j(home, '.cache', 'opencode'), j(home, '.config', 'opencode')],
    claude: () => [claudeDir],
    codex: () => [codexDir],
    agy: () => [j(home, '.gemini', 'antigravity-cli'), j(home, '.gemini', 'config')],
  };
  const clientState = command ? [] : STATE[session.client]();
  // GH-356: the login file is the machine's own in either mode; only 'mount' seeds it from the host's.
  const loginFile = command ? null : session.client === 'claude' ? j(claudeDir, '.credentials.json') : session.client === 'codex' ? j(codexDir, 'auth.json') : null;
  const machineOwn = loginFile ? [{ path: loginFile, seed: session.loginMode === 'mount' }] : [];
  const allowWrite = uniq([session.workspace, ...session.tempDirs, ...clientState]);

  // What the host runs next from a client's own state (story review 3): pi's launcher, its installed
  // releases and packages and the settings that name packages to load; OpenCode's config (MCP
  // commands, plugins), the LSP binaries and the plugin packages it installs. The rest of that
  // state (sessions, models.json) stays writable.
  const piHostCode = (dir: string) => ['extensions', 'bin', 'install', 'npm', 'git', 'settings.json'].map((p) => j(dir, p));
  // GH-455: omp's settings name commands and packages to load, and its extensions, hooks and tools are code.
  const ompHostCode = uniq([...OMP_GIVEN.flatMap((p) => ompAgents.map((dir) => j(dir, p))), j(home, '.omp', 'plugins'), j(omp.root, 'plugins')]);
  // GH-356: Claude Code's hooks, statusline and apiKeyHelper live in settings.json, and its plugins, skills
  // and instructions load from here; Codex's MCP commands, notify and hooks from config.toml and hooks.json.
  const claudeHostCode = (dir: string) => ['settings.json', 'CLAUDE.md', 'hooks', 'plugins', 'commands', 'agents', 'skills'].map((p) => j(dir, p));
  const codexHostCode = (dir: string) => ['config.toml', 'hooks.json', 'AGENTS.md', 'rules', 'skills', 'plugins'].map((p) => j(dir, p));
  // GH-429: Antigravity CLI's hooks, plugins, skills and MCP config live under ~/.gemini/config,
  // and its settings and statusline under ~/.gemini/antigravity-cli.
  const agyHostCode = [
    ...['hooks.json', 'plugins', 'skills', 'mcp_config.json'].map((p) => j(home, '.gemini', 'config', p)),
    ...['settings.json', 'statusline.js'].map((p) => j(home, '.gemini', 'antigravity-cli', p)),
  ];
  // A home folder the policy opens read-write is the session's, all of it (user decision 2026-11-01,
  // BUG 725b994b): nothing is kept unwritable. Airlock's records stay hidden (denyRead above).
  const denyWrite = homeMount === 'rw' ? [] : uniq([
    j(home, '.agenfk'),
    ...session.installDirs,
    ...piHostCode(j(home, '.pi', 'agent')),
    ...(session.piAgentDir ? piHostCode(session.piAgentDir) : []),
    ...ompHostCode,
    j(home, '.config', 'opencode', 'plugins'),
    j(home, '.config', 'opencode', 'plugin'),
    // (OpenCode installs plugin packages into its config dir too.)
    ...['opencode.json', 'opencode.jsonc', 'config.json', 'node_modules', 'package.json'].map((f) => j(home, '.config', 'opencode', f)),
    j(home, '.local', 'share', 'opencode', 'bin'),
    j(home, '.cache', 'opencode', 'node_modules'),
    j(home, '.cache', 'opencode', 'package.json'),
    ...claudeHostCode(j(home, '.claude')),
    ...(session.claudeConfigDir ? claudeHostCode(session.claudeConfigDir) : []),
    ...codexHostCode(j(home, '.codex')),
    ...(session.codexHome ? codexHostCode(session.codexHome) : []),
    ...agyHostCode,
    j(session.workspace, '.agenfk'),
    ...(session.projectAgenfkDirs ?? []),
    ...(session.gitDir ? ['commondir', 'config.worktree', 'modules', 'worktrees'].map((n) => j(session.gitDir!, n)) : []),
    // Every .agenfk below the workspace (macOS globs; Linux applies literal paths only).
    j(session.workspace, '**', '.agenfk'),
    ...(session.runtimePackageDir ? [session.runtimePackageDir] : []),
  ]);

  const maskedEnv = (session.maskedEnv ?? []).map((name) => {
    if (!ENV_NAME.test(name)) throw new Error(`"${name}" is not an env var name`);
    // Injection is by host name: the allow keeps the port, an inject pattern
    // with one would never match (the runtime compares names only).
    return { name, injectHosts: uniq(inference.map(hostPart)) };
  });
  const tokenEnv = (command ? [] : session.tokenEnv ?? []).map(({ name, provider, subject }) => {
    if (!ENV_NAME.test(name)) throw new Error(`"${name}" is not an env var name`);
    return { name, provider, ...(subject !== undefined ? { subject } : {}), injectHosts: uniq(inference.map(hostPart)) };
  });
  // Host-held only, in the machine's own login file; an answered host the policy denies is answered nowhere.
  const held = session.client === 'codex' && session.tokenLogin && loginFile && session.loginMode !== 'mount' ? session.tokenLogin : null;
  const tokenLogin = held ? {
    path: loginFile!, provider: held.provider, ...(held.subject !== undefined ? { subject: held.subject } : {}), accountId: held.accountId,
    injectHosts: uniq(inference.map(hostPart)), answerHosts: uniq(held.answerHosts.filter((h) => allow.includes(h))),
  } : null;

  return {
    network: { allow: uniq(allow), deny: uniq(deny), denyResolved: uniq(denyResolved), mode: policy.mode === 'observe' ? 'observe' : 'enforce' },
    filesystem: { denyRead, allowWrite, denyWrite, ...(machineOwn.length ? { machineOwn } : {}), privateTemp: uniq(session.tempDirs), ...(homeMount ? { homeMount } : {}) },
    workspace: session.workspace,
    home,
    ...(!command && session.client === 'omp' && !homeMount ? { ompConfig: omp } : {}),
    ...(!command && session.client === 'omp' && homeMount === 'ro' ? { inMemoryDirs: [j(omp.root, 'natives')] } : {}),
    ...(command ? {} : { relayPort: session.serverPort }),
    loopbackInference,
    maskedEnv,
    ...(tokenEnv.length ? { tokenEnv } : {}),
    ...(tokenLogin ? { tokenLogin } : {}),
    env: {
      [AIRLOCK_SANDBOX_MARKER]: command ? 'command' : session.client,
      // pi and OpenCode's plugins run on Node, whose fetch() ignores the proxy
      // env without this (measured in the spike: it fails closed, inference too).
      NODE_USE_ENV_PROXY: '1',
      // The runtime sends loopback direct, which the sandbox refuses. Through
      // the proxy, loopback reaches the AgEnFK server on its one allowed port.
      // A command's own loopback (its test servers) goes direct: allowLocalBinding below.
      NO_PROXY: command ? LOCAL_NO_PROXY : '',
      no_proxy: command ? LOCAL_NO_PROXY : '',
      // Every agenfk client inside (CLI, hooks, the pi and OpenCode adapters) reads it first.
      ...(session.serverUrl ? { AGENFK_API_URL: session.serverUrl } : {}),
      // The agent dir the user chose, by its resolved path (the machine does not see the host's env).
      ...(!command && session.client === 'pi' && session.piAgentDir ? { PI_CODING_AGENT_DIR: session.piAgentDir } : {}),
      // GH-356: Claude keeps .claude.json in its config dir (the home folder's file is not mounted), and the
      // image's claude must not replace itself; Codex is told a home the user moved.
      ...(!command && session.client === 'claude' ? { CLAUDE_CONFIG_DIR: claudeDir, DISABLE_AUTOUPDATER: '1' } : {}),
      ...(!command && session.client === 'codex' && session.codexHome ? { CODEX_HOME: session.codexHome } : {}),
      ...(!command && session.sessionModel ? { AGENFK_AIRLOCK_MODEL: session.sessionModel } : {}),
      ...(!command ? session.clientEnv ?? {} : {}),
    },
    // A TUI needs raw mode on its terminal: EPERM without it (measured, macOS).
    allowPty: true,
    skipped,
    ...(command ? { allowLocalBinding: true } : {}),
    purpose: command ? 'command' : 'client',
  };
}

/**
 * The shared /tmp by its real path (/private/tmp on macOS), writable inside the sandbox as the
 * temp dir is (BUG 38d7231e): tools that hardcode /tmp failed with EPERM where only
 * os.tmpdir() was. None on Windows.
 *
 * ACCEPTED RISK (user decision 2026-10-28, after the security review): the sandbox can modify
 * anything of the user's under /tmp - a git checkout's hooks there run unsandboxed on the next
 * host commit, other tools' scratch files are writable. That was ASRT's limit (no private /tmp on
 * macOS); smolvm mounts no host temp dir (privateTemp), so in a machine the guest's /tmp is its own.
 */
export function sharedTempDir(platform: NodeJS.Platform, realpath: (p: string) => string | null): string | null {
  return platform === 'win32' ? null : realpath('/tmp');
}

/** The write root `p` sits in (or is), or null when it is outside all of them. */
export function writeRootHolding(p: string, spec: SandboxSpec): string | null {
  const target = path.resolve(p);
  for (const root of spec.filesystem.allowWrite) {
    const r = path.resolve(root);
    if (target === r || target.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) return root;
  }
  return null;
}
