/**
 * Airlock layer 2 (GH-294, L2-2): `agenfk airlock pi …`, `… omp …` and
 * `agenfk airlock opencode …` start the client inside the sandbox.
 *
 *   1. The runtime says whether this machine can sandbox at all (Windows is
 *      not supported in this release; Linux needs bwrap, socat and rg).
 *   2. The EFFECTIVE policy comes from the AgEnFK server (GET /airlock/policy):
 *      on a hub-joined installation that is the hub's, and nothing local is read
 *      that could widen it. Off: refused, there is nothing to hold the session to.
 *   3. The session model gives the inference host (allowed) and the key
 *      variable (masked inside; the proxy injects the real value on the way to
 *      that host over TLS).
 *   4. The spec is built (spec.ts) and the client launched through the runtime;
 *      its exit code comes back, and SIGINT/SIGTERM/SIGHUP are passed on.
 *   5. What the sandbox proxy denies is reported to the server (proxyReport.ts,
 *      TEL-1), with a report token the sandbox cannot read:
 *      fire-and-forget, so a server that is slow or down changes nothing
 *      about the session.
 */
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { enforcedAirlockPolicy, normalizeAirlockPolicy, mintAirlockSessionMarker, airlockLaunchNonce, airlockMarkerProject, type AirlockClient } from '@agenfk/core';
import { buildSandboxSpec, writeRootHolding, sharedTempDir, ENV_NAME, type SandboxSpec } from './spec';
import type { AirlockRuntime } from './runtime';
import { startServerRelay, type ServerRelay, type ServerRelayOptions } from './serverRelay';
import { ProxyDecisionReporter, type ProxyReportBody } from './proxyReport';
import { machineImageFor, type MachineImageSource } from './image';
import { followPolicy } from './followPolicy';
import { readTomlTables, overrideValue, type TomlTables } from './codexConfig';
import { cachedToken, tokenErrorMessage, type CachedToken, type TokenProvider, type TokenSource } from './tokenSource';

/** Why a launch that requires enforce did not start, for a script to read (GH-432). Stable: add, never rename. */
export type AirlockRefusal =
  | 'no-server' | 'server-too-old' | 'no-policy' | 'policy-off' | 'policy-too-old' | 'sandbox-unavailable'
  /** Anything else: its message says what. */
  | 'launch-refused';

/** How old the rules of a read-only hub sync may be for a launch that requires enforce. */
export const MAX_POLICY_AGE_HOURS = 24;

export class AirlockLaunchError extends Error {
  constructor(message: string, readonly reason: AirlockRefusal = 'launch-refused') {
    super(message);
    this.name = 'AirlockLaunchError';
  }
}

export interface PolicyView {
  effective: unknown;
  source?: string;
  revision?: number;
  hubManaged?: boolean;
  [k: string]: unknown;
}

export interface LaunchDeps {
  /** GET /airlock/policy: for a project (its overrides applied, PO-1), or the org's when null. */
  fetchPolicy(projectId?: string | null): Promise<PolicyView>;
  /** How often the policy is asked for again while a session runs (ms). */
  policyPollMs?: number;
  /** How long a session the policy no longer admits has after SIGTERM before SIGKILL (ms). */
  killGraceMs?: number;
  /** The AgEnFK project the workspace belongs to, or null outside one. */
  projectId?(): string | null;
  /** The directory holding that project's .agenfk, or null outside one. */
  projectRoot?(): string | null;
  /**
   * Record `root` as the project's root when the server has none, before the
   * sandbox starts: the server reads (and pins) its repository from it, which
   * picks the project's Airlock overrides. `agenfk init` sets no root.
   */
  ensureProjectRoot?(projectId: string, root: string): Promise<void>;
  runtime: AirlockRuntime;
  /** Installs what the runtime runs on when it is missing (the pinned smolvm); rejects with why it could not. */
  ensureRuntime?(): Promise<void>;
  env: NodeJS.ProcessEnv;
  home: string;
  cwd: string;
  tmpDir: string;
  /** The local AgEnFK server, e.g. http://localhost:3000. */
  apiUrl: string;
  /** Parsed JSON, or null when missing or unreadable. */
  readJson(file: string): unknown;
  /** A text file (Codex's config.toml, GH-356), or null when missing or unreadable. */
  readText?(file: string): string | null;
  /**
   * Where a host-held login's token comes from (GH-356): the person's own login here, the factory's
   * broker there. Absent: a session that needs one is refused.
   */
  tokenSource?: TokenSource;
  exists(file: string): boolean;
  /** Absolute path of an executable on PATH, or null. */
  runtimePackageDir: string;
  installDirs: string[];
  /**
   * This agenfk's version: the AgEnFK base image the machine runs is the one built with it.
   * Read only when a launch resolves its image (exec's bundled helper has no package.json).
   */
  agenfkVersion(): string;
  log(message: string): void;
  warn(message: string): void;
  /** Subscribe to a signal; returns the unsubscribe. */
  onSignal(signal: NodeJS.Signals, handler: () => void): () => void;
  /** A directory's entries (a symlink is isLink, not isDir), or null when it cannot be read. */
  listDir(dir: string): DirEntry[] | null;
  /** The canonical path (symlinks resolved), or null when it cannot be resolved. */
  realpath(p: string): string | null;
  /** Is `p` (followed through symlinks) a directory? */
  isDirectory(p: string): boolean;
  platform: NodeJS.Platform;
  /**
   * POST /airlock/proxy-decisions, sending `token` as x-agenfk-airlock-report.
   * Absent: the proxy's decisions are not reported.
   */
  postProxyDecisions?: (body: ProxyReportBody, signal: AbortSignal, token: string) => Promise<unknown>;
  /**
   * ~/.agenfk/airlock/report-token (the server makes it), read here, outside
   * the sandbox, which cannot read it, again before every batch (the server
   * may replace it mid-session). It goes only into the report's header, never
   * into the sandbox's env or argv. Null when it is missing.
   */
  reportToken?: () => string | null;
  /** Start the relay the sandbox reaches the server through (SX-1); startServerRelay unless a test hands one in. */
  startRelay?: (opts: ServerRelayOptions) => Promise<ServerRelay>;
  /**
   * Make `dir` a real 0700 directory (create it, or tighten a looser one);
   * throws when it cannot. The launcher does it for ~/.agenfk/airlock before
   * the spec is built: on Linux the sandbox masks only a denied path that
   * exists at launch, and the server may create the directory later.
   */
  ensurePrivateDir: (dir: string) => void;
}

export interface LaunchOptions {
  /** Extra env vars holding the model key, to mask. */
  keyEnv: string[];
  /**
   * How a Claude Code or Codex session logs in (GH-356): 'host-held' (default) - the guest gets a
   * stand-in for a token the host holds - or 'mount' - the machine's own copy of the login file.
   */
  login?: 'host-held' | 'mount';
  /** GH-432: hold this session to enforce though the policy observes, or refuse to start it. */
  requireEnforce?: boolean;
  /** With requireEnforce: how long ago a read-only hub sync may have checked its rules (default MAX_POLICY_AGE_HOURS). */
  maxPolicyAgeHours?: number;
}

/** Built-in providers: where they are served, and the env vars they take a key from. */
const PROVIDERS: Record<string, { host: string; keys: string[] }> = {
  anthropic: { host: 'api.anthropic.com', keys: ['ANTHROPIC_API_KEY'] },
  openai: { host: 'api.openai.com', keys: ['OPENAI_API_KEY'] },
  google: { host: 'generativelanguage.googleapis.com', keys: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'] },
  openrouter: { host: 'openrouter.ai', keys: ['OPENROUTER_API_KEY'] },
  groq: { host: 'api.groq.com', keys: ['GROQ_API_KEY'] },
  mistral: { host: 'api.mistral.ai', keys: ['MISTRAL_API_KEY'] },
  xai: { host: 'api.x.ai', keys: ['XAI_API_KEY'] },
  deepseek: { host: 'api.deepseek.com', keys: ['DEEPSEEK_API_KEY'] },
  cerebras: { host: 'api.cerebras.ai', keys: ['CEREBRAS_API_KEY'] },
  fireworks: { host: 'api.fireworks.ai', keys: ['FIREWORKS_API_KEY'] },
  together: { host: 'api.together.xyz', keys: ['TOGETHER_API_KEY'] },
  zai: { host: 'api.z.ai', keys: ['ZAI_API_KEY'] },
  'cloudflare-workers-ai': { host: 'api.cloudflare.com', keys: ['CLOUDFLARE_API_KEY', 'CLOUDFLARE_API_TOKEN'] },
};

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {});

/** The value of `--name v` / `--name=v` (or a short alias) in a client's argv. */
function argValue(args: string[], names: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (names.includes(a)) return str(args[i + 1]);
    const eq = names.find((n) => n.startsWith('--') && a.startsWith(`${n}=`));
    if (eq) return str(a.slice(eq.length + 1));
  }
  return null;
}

interface SessionModel { provider: string | null; id: string | null }
interface Endpoint { /** Null: only the key is named; the provider's own host is used. */
  url: string | null; keyEnv: string | null }

/** What a client's own configuration says about its session (and, for Claude Code and Codex, its login). */
interface ClientSession {
  model: SessionModel;
  endpoint: (provider: string) => Endpoint | null;
  /** The env vars a key may be in, in place of the provider's or the endpoint's (Claude Code, Codex). */
  keys?: string[];
  /** The inference host in place of the provider's (a ChatGPT login: chatgpt.com). */
  host?: string;
  /** The client's own hosts beside inference: its login, a token refresh. */
  clientHosts?: string[];
  /** Arguments put before the user's. */
  argsBefore?: string[];
  /** Full argument list replacing `[...(argsBefore ?? []), ...clientArgs]` (e.g. merged inline `--settings`). */
  argsOverride?: string[];
  /** A host-held login is needed: no key was given. */
  tokenProvider?: TokenProvider;
  /** The stand-in's env var for that login. */
  tokenEnv?: string;
  /** Or a stand-in login file (Codex's ChatGPT login, b3a0992f), its refresh answered on the client hosts. */
  tokenLogin?: boolean;
  /** Settings of the client's that are no secret, which the guest needs as the host has them. */
  clientEnv?: Record<string, string>;
  claudeConfigDir?: string;
  ompDirs?: { root: string; agentDir: string };
  codexHome?: string;
  warnings?: string[];
}

const split = (joined: string): SessionModel => {
  const slash = joined.indexOf('/');
  return slash > 0 ? { provider: joined.slice(0, slash), id: joined.slice(slash + 1) || null } : { provider: null, id: joined };
};

/** A directory the user names in an env var (`~`, relative), resolved; null when unset. */
function dirFromEnv(d: LaunchDeps, name: string): string | null {
  const set = str(d.env[name]);
  if (!set) return null;
  if (set === '~') return d.home;
  if (set.startsWith('~/')) return path.join(d.home, set.slice(2));
  return path.resolve(d.cwd, set);
}

/**
 * pi's agent dir: PI_CODING_AGENT_DIR when the user set one, spelled as pi accepts it (`~`, a
 * file:// URL - review C5), else ~/.pi/agent.
 */
const piAgentDirOf = (d: LaunchDeps): string => {
  const set = str(d.env.PI_CODING_AGENT_DIR);
  if (set?.startsWith('file://')) {
    try { return fileURLToPath(set); } catch { /* not a file URL: as a path */ }
  }
  return dirFromEnv(d, 'PI_CODING_AGENT_DIR') ?? path.join(d.home, '.pi', 'agent');
};

function piSession(args: string[], d: LaunchDeps): ClientSession {
  const agentDir = piAgentDirOf(d);
  const settings = obj(d.readJson(path.join(agentDir, 'settings.json')));
  const models = obj(obj(d.readJson(path.join(agentDir, 'models.json'))).providers);
  const flagModel = argValue(args, ['--model']);
  const flagProvider = argValue(args, ['--provider']);
  let model: SessionModel;
  if (flagModel && flagProvider) model = { provider: flagProvider, id: flagModel };
  else if (flagModel) model = split(flagModel);
  else model = { provider: flagProvider ?? str(settings.defaultProvider), id: str(settings.defaultModel) };
  return {
    model,
    endpoint: (provider) => {
      const p = obj(models[provider]);
      const url = str(p.baseUrl);
      if (!url) return null;
      const key = str(p.apiKey);
      return { url, keyEnv: key && ENV_NAME.test(key) ? key : null };
    },
  };
}

/** A YAML file as an object ({} when missing); refused, by name, when it is not YAML: the session's model is in it. */
function readYaml(d: LaunchDeps, file: string): Record<string, any> {
  const text = d.readText?.(file) ?? null;
  if (text === null) return {};
  const { load } = require('js-yaml') as { load(text: string): unknown };
  try {
    return obj(load(text));
  } catch (e) {
    throw new AirlockLaunchError(`${file} is not valid YAML (${(e as Error).message.split('\n')[0]}), so the model this session uses is unknown. Nothing was launched.`);
  }
}

/** omp's folders, as omp finds them: a profile's (which ignores PI_CODING_AGENT_DIR), one the user moved, or ~/.omp/agent. */
function ompDirsOf(args: string[], d: LaunchDeps): { root: string; agentDir: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const config = str(d.env.PI_CONFIG_DIR);
  if (config && !/^[\w-][\w.-]*$|^\.[\w-][\w.-]*$/.test(config)) throw new AirlockLaunchError(`PI_CONFIG_DIR is ${config}: Airlock takes the name of one folder in your home folder. Nothing was launched.`);
  if (config) env.PI_CONFIG_DIR = config;
  const root = path.join(d.home, config ?? '.omp');
  // OMP_PROFILE wins over PI_PROFILE even when it is empty.
  const fromEnv = str(d.env.OMP_PROFILE !== undefined ? d.env.OMP_PROFILE : d.env.PI_PROFILE);
  const profile = argValue(args, ['--profile']) ?? fromEnv;
  if (profile && !/^[\w-][\w.-]*$/.test(profile)) throw new AirlockLaunchError(`"${profile}" is not the name of an omp profile. Nothing was launched.`);
  if (fromEnv) env.OMP_PROFILE = fromEnv;
  if (profile && profile !== 'default') return { root, agentDir: path.join(root, 'profiles', profile, 'agent'), env };
  const moved = dirFromEnv(d, 'PI_CODING_AGENT_DIR');
  if (moved) env.PI_CODING_AGENT_DIR = moved;
  return { root, agentDir: moved ?? path.join(root, 'agent'), env };
}

/** omp's model selector (`provider/id`, a list, a thinking level after it, or `@role`) as the model it starts on. */
function ompModelOf(selector: string | null, roles: Record<string, any>): SessionModel {
  let first = selector?.split(',')[0].trim() ?? '';
  if (first.startsWith('@')) first = str(roles[first.slice(1)])?.split(',')[0].trim() ?? '';
  first = first.replace(/:(off|auto|minimal|low|medium|high|xhigh|max)$/, '');
  return first ? split(first) : { provider: null, id: null };
}

function ompSession(args: string[], d: LaunchDeps): ClientSession {
  const dirs = ompDirsOf(args, d);
  // The first name that is there, as omp takes them; the project's roles win over the person's.
  const own = (name: string, names: string[]) => obj(names.map((ext) => readYaml(d, path.join(dirs.agentDir, name + ext))).find((c) => Object.keys(c).length));
  const roles = { ...obj(own('config', ['.yml', '.yaml']).modelRoles), ...obj(readYaml(d, path.join(d.cwd, '.omp', 'config.yml')).modelRoles) };
  const providers = obj(own('models', ['.yml', '.yaml', '.json']).providers);
  const model = ompModelOf(argValue(args, ['--model']) ?? str(roles.default), roles);
  const flagProvider = argValue(args, ['--provider']);
  return {
    model: flagProvider && !model.provider ? { provider: flagProvider, id: model.id } : model,
    endpoint: (provider) => {
      const p = obj(providers[provider]);
      const declared = Array.isArray(p.models) ? p.models.map(obj).find((m) => m.id === model.id) : undefined;
      const key = str(p.apiKey);
      const keyEnv = key && ENV_NAME.test(key) ? key : null;
      const url = str(declared?.baseUrl) ?? str(p.baseUrl);
      return url || keyEnv ? { url, keyEnv } : null;
    },
    clientEnv: dirs.env,
    ompDirs: { root: dirs.root, agentDir: dirs.agentDir },
  };
}

function opencodeSession(args: string[], d: LaunchDeps): ClientSession {
  const global = obj(d.readJson(path.join(d.home, '.config', 'opencode', 'opencode.json')));
  const project = obj(d.readJson(path.join(d.cwd, 'opencode.json')));
  const providers = { ...obj(global.provider), ...obj(project.provider) };
  const joined = argValue(args, ['--model', '-m']) ?? str(project.model) ?? str(global.model);
  return {
    model: joined ? split(joined) : { provider: null, id: null },
    endpoint: (provider) => {
      const options = obj(obj(providers[provider]).options);
      const url = str(options.baseURL) ?? str(options.baseUrl);
      if (!url) return null;
      const key = str(options.apiKey);
      // opencode spells an env reference {env:NAME}
      const ref = key ? /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(key) : null;
      return { url, keyEnv: ref ? ref[1] : null };
    },
  };
}


/** The per-call hook a sandboxed Claude Code or Codex runs, at the same path in the machine (GH-356). */
const airlockHookCommand = (home: string) => `node "${path.join(home, '.agenfk', 'bin', 'agenfk-airlock-hook.mjs')}"`;

/** Claude Code's login hosts: a /login made inside the machine (--login mount). */
const CLAUDE_LOGIN_HOSTS = ['claude.ai', 'console.anthropic.com', 'platform.claude.com'];

function claudeSession(args: string[], d: LaunchDeps, login: 'host-held' | 'mount'): ClientSession {
  // Their credentials are a cloud's, which the host cannot hold for the session.
  for (const v of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']) {
    if (str(d.env[v]) && d.env[v] !== '0') {
      throw new AirlockLaunchError(`${v} is set: Airlock holds Anthropic keys and logins only, not a cloud's credentials, so nothing was launched. Unset it to run claude in Airlock.`);
    }
  }
  const configDir = dirFromEnv(d, 'CLAUDE_CONFIG_DIR') ?? path.join(d.home, '.claude');
  const settings = obj(d.readJson(path.join(configDir, 'settings.json')));
  const id = argValue(args, ['--model']) ?? str(d.env.ANTHROPIC_MODEL) ?? str(settings.model);
  const base = str(d.env.ANTHROPIC_BASE_URL);
  const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
  const keyed = keys.some((k) => !!d.env[k]);
  const warnings: string[] = [];
  if (login === 'mount' && !d.exists(path.join(configDir, '.credentials.json'))) {
    warnings.push(`Airlock: there is no Claude Code login file in ${configDir} (on a Mac it is in the Keychain), so the machine starts logged out. Log in once inside it with /login; the login stays in the machine.`);
  }
  // The hook judges each tool call in the machine; the user's settings are merged with it, not replaced.
  const settingsArg = JSON.stringify({ hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: airlockHookCommand(d.home) }] }] } });
  return {
    model: { provider: 'anthropic', id },
    endpoint: () => (base ? { url: base, keyEnv: null } : null),
    keys,
    clientHosts: login === 'mount' ? CLAUDE_LOGIN_HOSTS : [],
    argsBefore: ['--settings', settingsArg],
    ...(!keyed && login === 'host-held' ? { tokenProvider: 'anthropic' as const, tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN' } : {}),
    // Review: the guest's claude must reach the endpoint and run the model the policy judged.
    clientEnv: Object.fromEntries((['ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL'] as const).flatMap((k) => (str(d.env[k]) ? [[k, str(d.env[k]) as string]] : []))),
    ...(configDir !== path.join(d.home, '.claude') ? { claudeConfigDir: configDir } : {}),
    warnings,
  };
}

/** Every `-c key=value` / `--config key=value` in a codex argv, the last one of a key winning. */
function codexOverrides(args: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    const raw = a === '-c' || a === '--config' ? args[++i] : a.startsWith('--config=') ? a.slice('--config='.length) : null;
    const eq = raw ? raw.indexOf('=') : -1;
    if (raw && eq > 0) out.set(raw.slice(0, eq).trim(), overrideValue(raw.slice(eq + 1)));
  }
  return out;
}

function codexSession(args: string[], d: LaunchDeps, login: 'host-held' | 'mount'): ClientSession {
  const home = dirFromEnv(d, 'CODEX_HOME') ?? path.join(d.home, '.codex');
  const warnings: string[] = [];
  const configFile = path.join(home, 'config.toml');
  let tables: TomlTables = new Map([['', new Map()]]);
  const text = d.readText?.(configFile) ?? null;
  if (text !== null) {
    try {
      tables = readTomlTables(text);
    } catch (e) {
      warnings.push(`Airlock: could not read ${configFile} (${(e as Error).message}), so this session is launched on Codex's defaults (the openai provider). If it names another model or provider, pass -m <model> or -c model_provider=<id>.`);
    }
  }
  const top = tables.get('') ?? new Map<string, string>();
  const over = codexOverrides(args);
  const profileName = argValue(args, ['-p', '--profile']) ?? over.get('profile') ?? top.get('profile');
  const profile = (profileName && tables.get(`profiles.${profileName}`)) || new Map<string, string>();
  const id = argValue(args, ['-m', '--model']) ?? over.get('model') ?? profile.get('model') ?? top.get('model') ?? null;
  const provider = over.get('model_provider') ?? profile.get('model_provider') ?? top.get('model_provider') ?? 'openai';
  const endpoint = (p: string): Endpoint | null => {
    // A provider's keys as codex reads them: `-c model_providers.<id>.<key>=` over config.toml (review).
    const t = new Map(tables.get(`model_providers.${p}`) ?? []);
    for (const [k, v] of over) if (k.startsWith(`model_providers.${p}.`)) t.set(k.slice(`model_providers.${p}.`.length), v);
    const url = t.get('base_url');
    if (!url) return null;
    const key = t.get('env_key');
    return { url, keyEnv: key && ENV_NAME.test(key) ? key : null };
  };
  const hooks = d.readJson(path.join(home, 'hooks.json'));
  if (!JSON.stringify(hooks ?? '').includes('agenfk-airlock-hook')) {
    warnings.push(`Airlock: ${path.join(home, 'hooks.json')} has no AgEnFK Airlock hook, so this session's tool calls are not judged one by one (the machine's network and file limits still hold). Run agenfk upgrade to register it.`);
  }
  const session: ClientSession = {
    model: { provider, id },
    endpoint,
    // Codex skips a hook nobody trusted, silently (spike 2144721a); in the machine its hooks.json is read-only.
    argsBefore: ['--dangerously-bypass-hook-trust'],
    ...(home !== path.join(d.home, '.codex') ? { codexHome: home } : {}),
    warnings,
  };
  if (provider !== 'openai' || endpoint(provider)) return session;
  const keys = ['OPENAI_API_KEY', 'CODEX_API_KEY'];
  if (keys.some((k) => !!d.env[k])) return { ...session, keys };
  const tokens = obj(obj(d.readJson(path.join(home, 'auth.json'))).tokens);
  const chatgpt = !!(str(tokens.access_token) || str(tokens.refresh_token));
  if (chatgpt && login === 'mount') return { ...session, keys: [], host: 'chatgpt.com', clientHosts: ['auth.openai.com'] };
  if (chatgpt) {
    // b3a0992f: the machine's auth.json is a stand-in, read from the file whatever the host's codex keeps it in.
    return {
      ...session, argsBefore: [...session.argsBefore!, '-c', 'cli_auth_credentials_store="file"'],
      keys: [], host: 'chatgpt.com', clientHosts: ['auth.openai.com'], tokenProvider: 'openai', tokenLogin: true,
    };
  }
  throw new AirlockLaunchError('This codex session has no OpenAI key and no login, so nothing was launched. Set OPENAI_API_KEY (or CODEX_API_KEY), or log in to codex on this machine (codex login).');
}

/**
 * Ensure `modelProvider: "gemini"` is passed via `--settings` when an API key is set so `agy` skips
 * interactive OAuth. If the user already supplied `modelProvider` in inline JSON `--settings`, leave
 * their args untouched; if they supplied inline JSON without `modelProvider`, merge it cleanly.
 */
function agySettingsArgs(args: string[]): { argsBefore?: string[]; argsOverride?: string[] } {
  let idx = -1;
  let isEq = false;
  let raw: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--settings' && i + 1 < args.length) {
      idx = i;
      isEq = false;
      raw = args[i + 1];
    } else if (a.startsWith('--settings=')) {
      idx = i;
      isEq = true;
      raw = a.slice('--settings='.length);
    }
  }
  if (idx < 0) {
    return { argsBefore: ['--settings', JSON.stringify({ modelProvider: 'gemini' })] };
  }
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ('modelProvider' in parsed && parsed.modelProvider !== undefined) return {};
        const merged = JSON.stringify({ ...parsed, modelProvider: 'gemini' });
        const next = [...args];
        if (isEq) next[idx] = `--settings=${merged}`;
        else next[idx + 1] = merged;
        return { argsOverride: next };
      }
    } catch {
      // Not inline JSON (e.g. a file path): prepend our default before the user's args.
    }
  }
  return { argsBefore: ['--settings', JSON.stringify({ modelProvider: 'gemini' })] };
}

function agySession(args: string[], d: LaunchDeps): ClientSession {
  const agyDir = path.join(d.home, '.gemini', 'antigravity-cli');
  const settings = obj(d.readJson(path.join(agyDir, 'settings.json')));
  const id = argValue(args, ['--model']) ?? str(settings.model) ?? str(settings.defaultModel);
  const base = str(d.env.GOOGLE_GEMINI_BASE_URL);
  const keys = ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'];
  const keyed = keys.some((k) => !!d.env[k]);
  const warnings: string[] = [];
  const hooksFile = path.join(d.home, '.gemini', 'config', 'hooks.json');
  const hooks = d.readJson(hooksFile);
  if (!JSON.stringify(hooks ?? '').includes('agenfk-airlock-hook')) {
    warnings.push(`Airlock: ${hooksFile} has no AgEnFK Airlock hook, so this session's tool calls are not judged one by one (the machine's network and file limits still hold). Run agenfk upgrade to register it.`);
  }
  return {
    model: { provider: 'google', id },
    endpoint: () => (base ? { url: base, keyEnv: null } : null),
    keys,
    ...(keyed ? agySettingsArgs(args) : {}),
    clientEnv: base ? { GOOGLE_GEMINI_BASE_URL: base } : {},
    warnings,
  };
}

/** `host` or `host:port` (explicit, non-default ports only), and whether the endpoint is TLS. */
function hostOf(url: string): { host: string; tls: boolean } | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return { host: u.port ? `${u.hostname}:${u.port}` : u.hostname, tls: u.protocol === 'https:' };
  } catch {
    return null;
  }
}

/** Directories never searched for `.agenfk`: dependencies and VCS data, not projects. */
const SCAN_SKIP = new Set(['node_modules', '.git']);
export const AGENFK_SCAN_LIMIT = 20_000;

export interface DirEntry { name: string; isDir: boolean; isLink?: boolean }
export interface ScanView {
  listDir: LaunchDeps['listDir'];
  realpath?: LaunchDeps['realpath'];
  isDirectory?: LaunchDeps['isDirectory'];
}

/**
 * Every `.agenfk` directory below `root` (not descending into one, nor into
 * node_modules or .git), breadth first, reading at most `limit` directories.
 * A `.agenfk` that is a symlink is listed as the link AND as its target, and
 * so is one found through a symlinked directory; directory symlinks are
 * followed once per canonical path, so a cycle ends. `complete` is false when
 * a directory could not be read, a link could not be resolved, or the limit
 * was hit. The runtime drops write globs on Linux, so these become literal denies.
 */
export function findAgenfkDirs(
  root: string,
  view: ScanView,
  limit: number = AGENFK_SCAN_LIMIT,
): { dirs: string[]; complete: boolean } {
  const realpath = view.realpath ?? ((p: string) => p);
  const isDirectory = view.isDirectory ?? (() => false);
  const dirs = new Set<string>();
  const found = (p: string): boolean => {
    dirs.add(p);
    const real = realpath(p);
    if (!real) return false;
    dirs.add(real);
    return true;
  };
  const rootReal = realpath(root);
  if (!rootReal) return { dirs: [], complete: false };
  const visited = new Set<string>([rootReal]);
  const queue = [root];
  let read = 0;
  let complete = true;
  while (queue.length) {
    if (read >= limit) return { dirs: [...dirs], complete: false };
    const dir = queue.shift() as string;
    read++;
    const entries = view.listDir(dir);
    if (!entries) return { dirs: [...dirs], complete: false };
    for (const e of entries) {
      if (SCAN_SKIP.has(e.name)) continue;
      const child = path.join(dir, e.name);
      if (!e.isDir && !e.isLink) continue;
      if (e.name === '.agenfk') {
        if (dir !== root || e.isLink) { if (!found(child)) complete = false; }
        continue;
      }
      if (e.isLink && !isDirectory(child)) {
        if (!realpath(child)) complete = false; // dangling, or unresolvable: cannot tell
        continue;
      }
      const real = realpath(child);
      if (!real) { complete = false; continue; }
      if (visited.has(real)) continue;
      visited.add(real);
      queue.push(child);
    }
  }
  return { dirs: [...dirs], complete };
}

/** `.agenfk` directories in the workspace and above it (not the home one, handled apart). */
/** Project `.agenfk` directories from `cwd` up (the home one aside): never writable from the sandbox. */
/** The workspace's `.git` when it is a directory (not a linked worktree's `.git` file): BUG 4639c6a4. */
/**
 * The workspace of a launch from `cwd` (CGLAB-696 task 7): the repository's top - the nearest
 * folder above with a .git (a directory, or a linked worktree's file) - so a machine is the
 * repository's and git in it sees the whole repository; `cwd` itself outside one. Never the home
 * folder or above: a home kept in git would put all of it in the machine.
 */
export function workspaceOf(cwd: string, d: Pick<LaunchDeps, 'home' | 'exists' | 'isDirectory'>): string {
  const home = path.resolve(d.home);
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (dir === home || path.dirname(dir) === dir) return path.resolve(cwd);
    const dotGit = path.join(dir, '.git');
    if (!d.exists(dotGit)) continue;
    // A repository git would find (review 01a18d52): a .git directory with HEAD, objects and refs, or a .git file
    // (a linked worktree's, which the machine's plan checks strictly). An empty .git widens nothing.
    if (!d.isDirectory(dotGit) || ['HEAD', 'objects', 'refs'].every((n) => d.exists(path.join(dotGit, n)))) return dir;
  }
}

export function workspaceGitDir(workspace: string, d: Pick<LaunchDeps, 'isDirectory'>): string | null {
  const dotGit = path.join(workspace, '.git');
  return d.isDirectory(dotGit) ? dotGit : null;
}

export function projectAgenfkDirs(d: Pick<LaunchDeps, 'cwd' | 'home' | 'exists'>): string[] {
  const out: string[] = [];
  let dir = path.resolve(d.cwd);
  for (;;) {
    const candidate = path.join(dir, '.agenfk');
    if (candidate !== path.join(d.home, '.agenfk') && d.exists(candidate)) out.push(candidate);
    const up = path.dirname(dir);
    if (up === dir) return out;
    dir = up;
  }
}

const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const IMAGE_SOURCE: Record<MachineImageSource, string> = { policy: 'the policy\'s', base: 'AgEnFK base' };

/** Throws, with a reason, when a launch that requires enforce could not be held to it (GH-432). */
function requireEnforceable(view: PolicyView, orgMode: string, maxAgeHours: number): void {
  const refuse = (why: string, reason: AirlockRefusal): never => {
    throw new AirlockLaunchError(`--require-enforce: ${why} Nothing was launched.`, reason);
  };
  const caps = Array.isArray(view?.capabilities) ? (view.capabilities as unknown[]) : null;
  const synced = view?.readonlySync as { checkedAt?: unknown; syncedAt?: unknown } | undefined;
  // The rules read from the sync's cache: no server is there to judge the session's tool calls.
  if (!caps && synced) refuse('no AgEnFK server is running, and it judges the session\'s tool calls. Start it (agenfk up) and retry.', 'no-server');
  if (!caps?.includes('require-enforce')) refuse('the AgEnFK server running is older than this agenfk and cannot hold one session to enforce. Restart it on this version (agenfk restart) and retry.', 'server-too-old');
  if (orgMode === 'off') {
    if (!view.hub && !view.local) refuse('there is no Airlock policy here. Sync the organization\'s (agenfk hub sync --readonly), join its hub, or make one on the board (agenfk airlock edit).', 'no-policy');
    refuse('the Airlock policy is off.', 'policy-off');
  }
  if (synced) {
    const at = Date.parse(String(synced.checkedAt ?? synced.syncedAt ?? ''));
    if (!(Date.now() - at <= maxAgeHours * 3_600_000)) {
      refuse(`the synced policy was last checked ${Number.isNaN(at) ? 'at an unknown time' : `at ${new Date(at).toISOString()}`}, more than ${maxAgeHours} hours ago. Run agenfk hub sync --readonly and retry.`, 'policy-too-old');
    }
  }
}

export async function runAirlockLaunch(client: AirlockClient, clientArgs: string[], opts: LaunchOptions, d: LaunchDeps): Promise<number> {
  // The runtime first (CGLAB-696: the pinned smolvm, installed when missing): a launch is Airlock in use.
  if (d.ensureRuntime) {
    try {
      await d.ensureRuntime();
    } catch (e) {
      throw new AirlockLaunchError(`${(e as Error)?.message ?? e} Nothing was launched.`, 'sandbox-unavailable');
    }
  }
  const ready = await d.runtime.check();
  if (!ready.ok) throw new AirlockLaunchError(ready.reason, 'sandbox-unavailable');
  ready.warnings.forEach((w) => d.warn(w));

  // One project for the policy and the marker (PO-1): the server judges the
  // sandbox's tool calls under the project the launch is signed for.
  const launchNonce = airlockLaunchNonce(d.projectId?.() ?? null, undefined, { requireEnforce: opts.requireEnforce });
  const launchProject = airlockMarkerProject(launchNonce);
  const root = d.projectRoot?.() ?? null;
  if (launchProject && root && d.ensureProjectRoot) {
    try {
      await d.ensureProjectRoot(launchProject, root);
    } catch (e) {
      // The server refuses what needs the repository it cannot tell; the rest goes on.
      d.warn(`Airlock: could not record ${root} as project ${launchProject}'s root (${(e as Error)?.message ?? e}). If your organization has per-repository overrides, set it: agenfk update-project ${launchProject} --project-root ${root}`);
    }
  }
  let view: PolicyView;
  try {
    view = await d.fetchPolicy(launchProject ?? null);
  } catch (e) {
    throw new AirlockLaunchError(
      `The AgEnFK server did not give the Airlock policy (${(e as Error)?.message ?? e}), so nothing was launched. Start it (agenfk up), or upgrade it if it predates Airlock, and retry.`,
      // An answer with a status is a server's.
      (e as { response?: unknown })?.response ? 'no-policy' : 'no-server',
    );
  }
  // The session's policy: at launch, and each time it is read again while the session runs.
  const policyOf = (v: PolicyView) => {
    const p = normalizeAirlockPolicy(v?.effective);
    return opts.requireEnforce ? enforcedAirlockPolicy(p) : p;
  };
  // As the server answers it: the project's override applied.
  const orgMode = normalizeAirlockPolicy(view?.effective).mode;
  const stored = (view?.hub ?? view?.local) as { policy?: { mode?: unknown } } | null | undefined;
  const projectEnforces = orgMode === 'enforce' && stored?.policy?.mode === 'observe';
  if (opts.requireEnforce) requireEnforceable(view, orgMode, opts.maxPolicyAgeHours ?? MAX_POLICY_AGE_HOURS);
  const policy = policyOf(view);
  if (orgMode === 'off') {
    throw new AirlockLaunchError(
      'The Airlock policy is off, so there is nothing to hold this session to and nothing was launched. ' +
      (view?.hubManaged ? 'Your organization\'s hub manages it: ask an org admin.' : 'Turn it on on the board (agenfk airlock edit).'),
    );
  }

  // BUG 1a7dd9d2: a server older than this launcher runs the commands of the cards this
  // session touches (verify, the suite) on the host. Enforcing on top of that would be a
  // sandbox in name only, so it is refused; observing goes on, and says so.
  const caps = Array.isArray(view?.capabilities) ? (view.capabilities as unknown[]) : [];
  if (!caps.includes('sandboxed-commands')) {
    const older = 'The AgEnFK server running is older than this agenfk: it would run the commands of the cards this session works on (verify, the suite) outside the sandbox.';
    if (policy.mode === 'enforce') throw new AirlockLaunchError(`${older} Nothing was launched. Restart it on this version (agenfk restart), or upgrade it, and retry.`);
    d.warn(`Airlock: ${older} Restart it (agenfk restart) to sandbox them.`);
  }

  // An older server's policy drops machineImage: its absence there says nothing, and the
  // repository's image (or the base) would run over the one the policy names.
  if (!caps.includes('machine-image')) {
    const older = 'The AgEnFK server running is older than this agenfk: the policy it gives drops the machine image your policy may name.';
    if (policy.mode === 'enforce') throw new AirlockLaunchError(`${older} Nothing was launched. Restart it on this version (agenfk restart), or upgrade it, and retry.`);
    d.warn(`Airlock: ${older} Restart it (agenfk restart) so the machine runs that image.`);
  }

  let machineImage: { image: string; source: MachineImageSource };
  try {
    machineImage = machineImageFor(policy, d.agenfkVersion());
  } catch (e) {
    throw new AirlockLaunchError(`${(e as Error).message} Nothing was launched.`);
  }

  if (opts.login !== undefined && opts.login !== 'host-held' && opts.login !== 'mount') {
    throw new AirlockLaunchError(`--login ${opts.login}: not a login mode (host-held or mount).`);
  }
  if (opts.login !== undefined && client !== 'claude' && client !== 'codex') {
    throw new AirlockLaunchError(`--login is for claude and codex; ${client} keeps its own logins. Nothing was launched.`);
  }
  const login = opts.login ?? 'host-held';

  // The client the machine's image has, by name (review 01a18d3a): a host path names nothing in the guest.
  const file = client;

  const SESSIONS: Record<AirlockClient, () => ClientSession> = {
    pi: () => piSession(clientArgs, d),
    omp: () => ompSession(clientArgs, d),
    opencode: () => opencodeSession(clientArgs, d),
    claude: () => claudeSession(clientArgs, d, login),
    codex: () => codexSession(clientArgs, d, login),
    agy: () => agySession(clientArgs, d),
  };
  const session = SESSIONS[client]();
  session.warnings?.forEach((w) => d.warn(w));
  const provider = session.model.provider;
  if (!provider) {
    throw new AirlockLaunchError(
      `Could not tell which model this ${client} session uses, so its inference host is unknown. ` +
      `Pass it, e.g. agenfk airlock ${client} ${client === 'pi' || client === 'omp' ? '--model' : '-m'} <provider>/<model>.`,
    );
  }
  const custom = session.endpoint(provider);
  const builtin = PROVIDERS[provider];
  const endpoint = custom?.url ? hostOf(custom.url) : session.host ? { host: session.host, tls: true } : builtin ? { host: builtin.host, tls: true } : null;
  if (!endpoint) {
    throw new AirlockLaunchError(
      `Could not find the inference host for provider "${provider}": it is not a built-in provider and ${client}'s own configuration gives no endpoint for it.`,
    );
  }

  for (const name of opts.keyEnv) {
    if (!ENV_NAME.test(name)) throw new AirlockLaunchError(`--key-env ${name}: not an env var name.`);
    if (!d.env[name]) throw new AirlockLaunchError(`--key-env ${name}: that variable is not set, so there is no key to mask.`);
  }
  const keyNames = [...new Set([
    ...(custom?.keyEnv ? [custom.keyEnv] : []),
    ...(session.keys ?? (!custom?.url && builtin ? builtin.keys : [])),
    ...opts.keyEnv,
  ])].filter((n) => !!d.env[n]);

  // GH-356, a host-held login: asked for before anything starts, so a person not connected is told now.
  let tokenFor: ((p: TokenProvider) => CachedToken) | undefined;
  let accountId: string | undefined;
  const subject = str(d.env.AGENFK_AIRLOCK_SUBJECT) ?? str(d.env.USER) ?? 'local';
  if (session.tokenProvider && !keyNames.length) {
    // The injector puts a token in over TLS only (review): never a login in the clear to a plain-http endpoint.
    if (!endpoint.tls) {
      throw new AirlockLaunchError(`${endpoint.host} is plain http, and a login the host holds is put in over TLS only, so nothing was launched. Use an https endpoint, or give ${client} a key.`);
    }
    if (!d.tokenSource) throw new AirlockLaunchError(tokenErrorMessage({ code: 'not_connected' }, client));
    const tokens = new Map<TokenProvider, CachedToken>();
    tokenFor = (p) => {
      let t = tokens.get(p);
      if (!t) { t = cachedToken(d.tokenSource!, { provider: p, subject }); tokens.set(p, t); }
      return t;
    };
    try {
      accountId = (await tokenFor(session.tokenProvider).token()).accountId;
    } catch (e) {
      throw new AirlockLaunchError(tokenErrorMessage(e, client));
    }
    if (session.tokenLogin && !accountId) {
      throw new AirlockLaunchError(`The ${client} login on this machine names no account, and chatgpt.com routes a session's workspace by it, so nothing was launched. Log in again (codex login), then relaunch.`);
    }
  }
  let maskedEnv = keyNames;
  if (keyNames.length && !endpoint.tls) {
    d.warn(`${keyNames.join(', ')}: not masked, because ${endpoint.host} is plain http and the proxy injects a masked key over TLS only. The sandboxed session can read it.`);
    maskedEnv = [];
  }
  // An open home folder (the policy's homeAccess) leaves auth.json readable.
  if (client === 'pi' && !maskedEnv.length && !policy.homeAccess) {
    d.warn('pi\'s auth.json (its /login logins and saved keys) is not readable inside the Airlock sandbox; keys in models.json are. For a provider you logged into, give pi its key as an env var (it is masked: the agent sees a stand-in, the proxy sends the real one to the inference host), or with --key-env NAME.');
  }
  if (client === 'omp' && !maskedEnv.length && !policy.homeAccess) {
    d.warn('omp\'s logins (its agent.db) stay on this machine and never enter the sandbox; keys written in models.yml do. For a provider you logged into, give omp its key as an env var (it is masked: the agent sees a stand-in, the proxy sends the real one to the inference host), or with --key-env NAME.');
  }

  let serverOrigin: string;
  let directServerPort: number;
  try {
    const u = new URL(d.apiUrl);
    serverOrigin = u.origin;
    directServerPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    throw new AirlockLaunchError(`The AgEnFK server address ${d.apiUrl} is not a URL.`);
  }

  const workspace = workspaceOf(d.cwd, d);
  const nested = findAgenfkDirs(workspace, d);
  if (!nested.complete) {
    const why = `Could not list every .agenfk directory under ${workspace} (a directory or symlink could not be read, or there were more than ${AGENFK_SCAN_LIMIT} to search)`;
    if (d.platform === 'linux') {
      throw new AirlockLaunchError(`${why}. On Linux each one has to be protected by name, so nothing was launched. Launch from a smaller workspace.`);
    }
    d.warn(`${why}; the sandbox's pattern deny still covers them on this platform.`);
  }

  const airlockDir = path.join(d.home, '.agenfk', 'airlock');
  try {
    d.ensurePrivateDir(airlockDir);
  } catch (e) {
    throw new AirlockLaunchError(
      `Could not make ${airlockDir} a private (0700) directory (${(e as Error)?.message ?? e}), so nothing was launched: the sandbox can only hide it from the agent if it exists at launch. Fix its ownership or permissions and retry.`,
    );
  }

  // omp's sessions are shared with the host, so they are read there (usage, the card). A missing folder is not mounted.
  // On a read-only home its natives folder is covered by the machine's own, which needs one to cover.
  if (session.ompDirs) {
    const needed = [path.join(session.ompDirs.agentDir, 'sessions'), ...(policy.homeAccess === 'home-read-only' ? [path.join(session.ompDirs.root, 'natives')] : [])];
    for (const dir of needed.filter((p) => !d.exists(p))) {
      try { d.ensurePrivateDir(dir); } catch (e) {
        throw new AirlockLaunchError(`Could not make omp's folder ${dir} (${(e as Error)?.message ?? e}), so nothing was launched.`);
      }
    }
  }

  // SX-1: the sandbox reaches the AgEnFK server only through a relay in this
  // process, on a loopback port of its own: the server's port is never on the
  // sandbox's allow list. The relay marks every request it forwards (a MAC keyed
  // with the report token, read again for each request, so a token the server
  // replaces keeps marking), however the request travelled; the server reads the
  // mark to know which cards a sandboxed session touched and keeps their commands
  // in the sandbox too.
  const enforce = policy.mode === 'enforce';
  if (!str(d.reportToken?.() ?? null)) {
    if (enforce) {
      throw new AirlockLaunchError(
        '~/.agenfk/airlock/report-token is missing, so the sandbox\'s requests to the AgEnFK server cannot be marked, and the commands the server runs for this session could not be kept in the sandbox. Nothing was launched. The AgEnFK server creates it when it starts: agenfk restart.',
      );
    }
    d.warn('Airlock: ~/.agenfk/airlock/report-token is missing, so the sandbox\'s requests to the AgEnFK server are not marked (observe mode: they still go through). The AgEnFK server creates it when it starts: agenfk restart.');
  }
  const relay = await (d.startRelay ?? startServerRelay)({
    target: serverOrigin,
    marker: () => {
      const key = str(d.reportToken?.() ?? null);
      return key ? mintAirlockSessionMarker(key, launchNonce) : null;
    },
    requireMarker: enforce,
  });
  try {
    // pi runs on its own agent dir in the machine: its auth.json is hidden there (unless the policy opens the home folder) and reads as {}
    // (no logins), so nothing is staged (a per-launch copy would keep sessions from sharing it).
    const agentDir = client === 'pi' ? piAgentDirOf(d) : null;
    const sharedTmp = sharedTempDir(d.platform, d.realpath);
    // The session's sandbox under a policy: at launch, and again whenever the policy changes while it runs.
    const specFor = (p: typeof policy, inferenceHosts = [endpoint.host]): SandboxSpec => {
      const built = buildSandboxSpec(p, {
        client,
        home: d.home,
        workspace,
        tempDirs: sharedTmp && sharedTmp !== d.tmpDir ? [d.tmpDir, sharedTmp] : [d.tmpDir],
        inferenceHosts,
        serverPort: relay.port,
        serverUrl: `http://${relay.host}:${relay.port}`,
        directServerPort,
        installDirs: d.installDirs,
        // A .agenfk made after launch is not a registered project; those that
        // exist now are, whatever the platform does with patterns.
        projectAgenfkDirs: [...projectAgenfkDirs(d), ...nested.dirs],
        gitDir: workspaceGitDir(workspace, d),
        maskedEnv,
        runtimePackageDir: d.runtimePackageDir,
        ...(agentDir && agentDir !== path.join(d.home, '.pi', 'agent') ? { piAgentDir: agentDir } : {}),
        // GH-356: Claude Code / Codex - their dirs, login, own hosts and the model the per-call hook reports.
        ...(session.ompDirs ? { ompDirs: session.ompDirs } : {}),
        ...(session.claudeConfigDir ? { claudeConfigDir: session.claudeConfigDir } : {}),
        ...(session.codexHome ? { codexHome: session.codexHome } : {}),
        ...(client === 'claude' || client === 'codex' ? { loginMode: login } : {}),
        ...(inferenceHosts.length && session.clientHosts?.length ? { clientHosts: session.clientHosts } : {}),
        ...(tokenFor && session.tokenProvider && session.tokenEnv ? { tokenEnv: [{ name: session.tokenEnv, provider: session.tokenProvider, subject }] } : {}),
        ...(tokenFor && session.tokenProvider === 'openai' && session.tokenLogin && accountId
          ? { tokenLogin: { provider: session.tokenProvider, subject, accountId, answerHosts: session.clientHosts ?? [] } } : {}),
        ...(session.clientEnv && Object.keys(session.clientEnv).length ? { clientEnv: session.clientEnv } : {}),
        sessionModel: `${provider}/${session.model.id ?? ''}`,
      });
      // The folder the client starts in: its project config there is the host's to run next, too (review).
      built.launchDir = path.resolve(d.cwd);
      built.machineImage = machineImage.image;
      if (opts.requireEnforce) built.requireEnforce = true;
      // A key that cannot be masked reaches the session as it is, as the warning above says.
      if (keyNames.length && !endpoint.tls) built.plainEnv = keyNames;
      return built;
    };
    let spec: SandboxSpec;
    try {
      spec = specFor(policy);
    } catch (e) {
      // A denied inference host: the session could not reach its model.
      throw new AirlockLaunchError((e as Error).message);
    }
    const exposed = writeRootHolding(d.runtimePackageDir, spec);
    if (exposed) {
      throw new AirlockLaunchError(
        `The sandbox runtime (${d.runtimePackageDir}) is inside ${exposed}, which the sandboxed agent may write: it could rewrite the runtime and run unsandboxed next time. ` +
        'Run agenfk from its installed copy, from a workspace that does not contain it.',
      );
    }
    for (const s of spec.skipped) d.warn(`Airlock: "${s.entry}" left out of the sandbox (${s.reason}).`);
    d.log(`Airlock: launching ${client} in the sandbox (${d.runtime.id}; policy ${policy.mode}${projectEnforces ? `, set for this project (the organization's is observe)` : orgMode === policy.mode ? '' : `, required by this launch (the organization's is ${orgMode})`}, ${view.source ?? 'local'} revision ${view.revision ?? 0}; inference ${endpoint.host}).`);
    d.log(`Airlock: machine image ${machineImage.image} (${IMAGE_SOURCE[machineImage.source]}).`);

    const post = d.postProxyDecisions;
    const token = post ? str(d.reportToken?.() ?? null) : null;
    if (post && !token) d.warn('Airlock: ~/.agenfk/airlock/report-token is missing, so the sandbox proxy\'s denials are not reported to the server (the AgEnFK server creates it when it starts: agenfk restart).');
    const reporter = post && token
      ? new ProxyDecisionReporter({
        // Read again for each batch, so a token the server replaced keeps landing.
        post: async (body, signal) => {
          const current = str(d.reportToken?.() ?? null);
          if (current) await post(body, signal, current);
        },
        client,
        model: [provider, session.model.id].filter(Boolean).join('/') || null,
        sessionId: str(d.env.AGENFK_SESSION_ID),
        launch: launchNonce,
      })
      : null;
    const hooks = {
      ...(reporter ? { onProxyDecision: (decision: Parameters<NonNullable<typeof reporter.report>>[0]) => reporter.report(decision) } : {}),
      ...(tokenFor ? { tokenFor } : {}),
    };
    const launched = await d.runtime.launch(
      spec,
      { file, args: session.argsOverride ?? [...(session.argsBefore ?? []), ...clientArgs], cwd: path.resolve(d.cwd) },
      Object.keys(hooks).length ? hooks : undefined,
    ).catch((e) => { throw new AirlockLaunchError((e as Error)?.message ?? String(e), 'sandbox-unavailable'); });
    const offs = SIGNALS.map((sig) => d.onSignal(sig, () => { launched.kill(sig); }));
    const following = followPolicy(d, {
      project: launchProject ?? null,
      workspace,
      specFor: (v) => specFor(policyOf(v)),
      networkOnlyFor: (v) => specFor(policyOf(v), []),
      session: launched,
      homeMount: spec.filesystem.homeMount,
      requireEnforce: opts.requireEnforce,
    });
    try {
      const exit = await launched.exited;
      if (exit.code !== null) return exit.code;
      return 128 + ((exit.signal && os.constants.signals[exit.signal]) || 1);
    } finally {
      offs.forEach((off) => off());
      await following.stop();
      await d.runtime.dispose();
      // The proxy has stopped: the last batch, bounded by the report timeout.
      await reporter?.close();
    }
  } finally {
    await relay.close();
  }
}

