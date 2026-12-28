import { Command } from 'commander';
import chalk from 'chalk';
import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { getApiUrl } from '@agenfk/telemetry';
import { type AirlockPolicy, effectivePolicyFor,
  resolveProjectIdentity,
  linkedWorktreeOf,
  AIRLOCK_CLIENTS,
  ompSessionRoots,
  readReadonlySyncCache,
  readonlyCacheToPolicyView,
  type AirlockClient,
} from '@agenfk/core';
import { resolveDashboardUrl } from '../uiUrl.js';
import { runAirlockLaunch, AirlockLaunchError, MAX_POLICY_AGE_HOURS, workspaceOf, type LaunchDeps, type LaunchOptions } from '../airlock/launch.js';
import { runAirlockExec, scopedCommandEnv, EXEC_CANNOT_SANDBOX, type ExecDeps } from '../airlock/exec.js';
import { SmolvmRuntime, runAirlockReset } from '../airlock/smolvm.js';
import { readJsonFile, readRegularFile } from '../airlock/safeRead.js';
import { localTokenSource } from '../airlock/tokenSource.js';
import { smolvmBinary, installSmolvm, runAirlockInstall } from '../airlock/smolvmInstall.js';
import { defaultEgressBroker } from '../airlock/egress.js';
import { baseImageFor, AIRLOCK_BASE_IMAGE } from '../airlock/image.js';
import { PROXY_REPORT_TIMEOUT_MS } from '../airlock/proxyReport.js';
import { runLearnImport, learnImportSummary, defaultPiSessionsDir } from '../airlock/learnImport.js';
import { parseHintProvider, type HintProvider } from '../airlock/learnHints.js';
import { runDatasetImport, defaultOpenCodeDb, DatasetImportError } from '../airlock/datasetImport.js';

/**
 * `agenfk airlock` (GH-294): read the Airlock policy and ask what it would
 * decide. The CLI is the agent's route to the server, so nothing here writes the
 * policy: `edit` only points a person at the board, where it is changed (or, on
 * a hub-joined installation, at nothing local - the hub owns it).
 */

/** Where the board's Airlock settings open (the panel itself arrives with T5). */
export function airlockBoardUrl(base: string = resolveDashboardUrl('')): string {
  return `${base}${base.includes('?') ? '&' : '?'}settings=airlock`;
}

/**
 * A 404 the server did not explain (no JSON error of its own: Express's page for an unknown
 * route) is a server older than this CLI - one without the route (BUG 3a5ec1ff).
 */
const PREDATES = 'The AgEnFK server running is older than this agenfk and predates Airlock (it does not know this request). Restart it on this version (agenfk restart), or upgrade it, and retry.';
const fail = (e: any): void => {
  const data = e?.response?.data;
  const explained = data && typeof data === 'object' && (data.message || data.error);
  const message = e?.response?.status === 404 && !explained
    ? PREDATES
    : (explained || e?.message || String(e));
  console.error(chalk.red(`❌ ${message}`));
  process.exit(1);
};

function openInBrowser(url: string): void {
  try {
    if (process.platform === 'darwin') execFileSync('open', [url], { stdio: 'ignore', windowsHide: true });
    else if (process.platform === 'win32') execFileSync('cmd', ['/c', 'start', '', url], { stdio: 'ignore', windowsHide: true });
    else execFileSync('xdg-open', [url], { stdio: 'ignore', windowsHide: true });
  } catch {
    console.log(chalk.yellow('Could not open a browser; open the URL above yourself.'));
  }
}

/**
 * `dir` as a real 0700 directory: created, or set to exactly 0700 (looser, or
 * owner-restrictive like 0600 that the owner could not use). Throws when it
 * cannot be; the launch is then refused. POSIX modes only: Windows has none to
 * set (and the sandbox refuses Windows before this is reached).
 */
export function ensurePrivateDir(dir: string, platform: NodeJS.Platform = process.platform): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error('it is not a directory');
  if (platform !== 'win32' && (st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

/**
 * The Airlock report token, read as the server reads it: without following a
 * link or blocking on a FIFO (this process runs the sandbox's proxy), and only
 * from a regular file. Null when missing or not one.
 */
function readReportToken(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 128) return null;
    const buf = Buffer.alloc(128);
    return buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('utf8').trim() || null;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const realpath = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * The smolvm Airlock runs (CGLAB-696): the one bundled beside the desktop app's exec helper
 * (airlock/dist -> airlock/smolvm), else the one AgEnFK installs - never a smolvm on PATH.
 */
export function smolvmPathFor(dir: string, home: string, exists: (p: string) => boolean = fs.existsSync): string {
  const bundled = path.resolve(dir, '..', 'smolvm', 'smolvm');
  return exists(bundled) ? bundled : smolvmBinary(home);
}

/** Saves `url` to `dest`, following redirects; rejects on anything but a whole 200. */
async function downloadTo(url: string, dest: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(600_000) });
  if (!res.ok || !res.body) throw new Error(`downloading ${url} failed: HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(dest, { mode: 0o600 }));
}

const installDeps = (home: string) => ({
  home, platform: process.platform, arch: process.arch, download: downloadTo,
  log: (m: string) => console.error(chalk.gray(m)),
});

/** SmolvmRuntime on `smolvmPath`, its machines' deciders detached, each reading its machine's audit. */
function smolvmRuntime(smolvmPath: string, version: () => string): SmolvmRuntime {
  let image: string;
  // A launch names the image (spec.machineImage); this is only the fallback, so a version that makes no tag must not stop the CLI.
  try { image = baseImageFor(version()); } catch { image = `${AIRLOCK_BASE_IMAGE}:unknown`; }
  return new SmolvmRuntime({
    image,
    smolvmPath,
    egress: defaultEgressBroker(async (machine) => {
      const r = spawnSync(smolvmPath, ['machine', 'data-dir', '--name', machine], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
    }),
  });
}

/**
 * The project root to record for a launch from `root`: in a linked worktree, the
 * same place in the main checkout (a monorepo's subpath kept). A worktree is one
 * card's tree, never the project's root, and the server refuses one.
 */
export function mainCheckoutRoot(root: string, wt: { top: string; main: string } | null): string {
  if (!wt) return root;
  const rel = path.relative(wt.top, root);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return root;
  return path.join(wt.main, rel);
}

/**
 * The launcher's ensureProjectRoot: the project's root, set with the verify token
 * (as agenfk update-project does) only when the server has none. The launcher is
 * outside the sandbox, which cannot read that token.
 */
export function ensureProjectRootVia(
  apiUrl: string,
  token: () => string | null,
  get: (url: string, opts: object) => Promise<{ data: any }> = axios.get,
  put: (url: string, body: unknown, opts: object) => Promise<unknown> = axios.put,
): (projectId: string, root: string) => Promise<void> {
  return async (projectId, root) => {
    const id = encodeURIComponent(projectId);
    const { data } = await get(`${apiUrl}/projects/${id}`, { timeout: 5000 });
    if (typeof data?.projectRoot === 'string' && data.projectRoot) return;
    const t = token();
    if (!t) throw new Error('~/.agenfk/verify-token is missing');
    await put(`${apiUrl}/projects/${id}/project-root`, { projectRoot: root }, { timeout: 5000, headers: { 'x-agenfk-internal': t } });
  };
}

/** GET /airlock/policy, for a project when one is named (PO-1). */
const policyUrl = (apiUrl: string, projectId?: string | null): string =>
  `${apiUrl}/airlock/policy${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`;

/**
 * The cached org policy for a project, where one of its overrides could enforce while the org
 * observes (GH-432). The repository is the one the server pinned (repoPins.ts), which no sandbox can
 * write; the checkout's own remote it could change. Not knowing it, nothing says the project may observe.
 */
function offlinePolicyFor(policy: AirlockPolicy, projectId: string | null, pinsFile: string): AirlockPolicy {
  if (policy.mode !== 'observe' || !projectId || !Object.values(policy.projects ?? {}).some((o) => o.mode)) return policy;
  let url: unknown;
  try { url = JSON.parse(fs.readFileSync(pinsFile, 'utf8'))?.[projectId]?.url; } catch { /* none */ }
  if (typeof url !== 'string') {
    throw new Error(`no AgEnFK server answers, and the repository of project ${projectId} is not known without it, so whether the policy enforces for it cannot be told: start it (agenfk up)`);
  }
  return effectivePolicyFor(policy, { repo: url, projectId });
}

/**
 * Fetch Airlock policy from the local AgEnFK server, falling back to the local
 * read-only Hub sync cache (`agenfk hub sync --readonly`) when the local server
 * is not running (e.g. ephemeral workers without `agenfk hub join`).
 */
export async function fetchAirlockPolicyWithFallback(
  url: string,
  get: (url: string, opts?: any) => Promise<{ data: any }> = axios.get,
  opts?: object,
  cacheDir?: string,
  pinsFile: string = path.join(os.homedir(), '.agenfk', 'airlock', 'repo-pins.json'),
): Promise<any> {
  try {
    const res = opts !== undefined ? await get(url, opts) : await get(url);
    return res.data;
  } catch (e: any) {
    // Only fall back on transport/connection failure (no HTTP response from a running server).
    if (!e?.response) {
      const cached = readReadonlySyncCache(cacheDir);
      if (cached) {
        const view = readonlyCacheToPolicyView(cached);
        return { ...view, effective: offlinePolicyFor(view.effective, new URL(url).searchParams.get('projectId'), pinsFile) };
      }
    }
    throw e;
  }
}

/** The real launcher's dependencies: this machine, this server, smolvm. */
export function defaultLaunchDeps(): LaunchDeps {
  const home = os.homedir();
  const smolvmPath = smolvmPathFor(__dirname, home);
  const agenfkVersion = () => (typeof __AGENFK_VERSION__ === 'string' ? __AGENFK_VERSION__
    : JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')).version);
  return {
    fetchPolicy: async (projectId) => fetchAirlockPolicyWithFallback(policyUrl(getApiUrl(), projectId), axios.get, { timeout: 5000 }),
    projectId: () => { try { return resolveProjectIdentity(process.cwd())?.projectId ?? null; } catch { return null; } },
    projectRoot: () => {
      try {
        const root = resolveProjectIdentity(process.cwd())?.root;
        return root ? mainCheckoutRoot(root, linkedWorktreeOf(process.cwd())) : null;
      } catch {
        return null;
      }
    },
    ensureProjectRoot: ensureProjectRootVia(getApiUrl(), () => {
      try { return fs.readFileSync(path.join(home, '.agenfk', 'verify-token'), 'utf8').trim(); } catch { return null; }
    }),
    runtime: smolvmRuntime(smolvmPath, agenfkVersion),
    // A launch installs the pinned smolvm when it is missing; a bundled one is the app's to ship.
    ensureRuntime: smolvmPath === smolvmBinary(home) ? async () => { await installSmolvm(installDeps(home)); } : undefined,
    env: process.env,
    home,
    cwd: realpath(process.cwd()),
    tmpDir: realpath(os.tmpdir()),
    apiUrl: getApiUrl(),
    // Bounded and never blocking: the project's config is the workspace's, which a session writes.
    readJson: (file) => readJsonFile(file),
    // Codex's config.toml (GH-356): bounded and never blocking, like the JSON configs.
    readText: (file) => readRegularFile(file, 1024 * 1024)?.toString('utf8') ?? null,
    // GH-356: a host-held Claude Code or Codex login is the person's own, read where that client keeps it.
    tokenSource: localTokenSource({
      platform: process.platform,
      home,
      ...(process.env.CLAUDE_CONFIG_DIR ? { claudeConfigDir: path.resolve(process.env.CLAUDE_CONFIG_DIR) } : {}),
      ...(process.env.CODEX_HOME ? { codexHome: path.resolve(process.env.CODEX_HOME) } : {}),
    }),
    exists: (file) => fs.existsSync(file),
    // smolvm and what it runs from: never writable from inside.
    runtimePackageDir: path.dirname(smolvmPathFor(__dirname, realpath(home))),
    // The installed copy, and the package this CLI runs from (dist/commands -> package root).
    installDirs: [...new Set([path.join(home, '.agenfk-system'), realpath(path.resolve(__dirname, '..', '..'))])],
    // The package this CLI runs from (dist/commands -> package root): its version tags the base image.
    // The desktop app's bundled exec helper has none: its bundler sets the version.
    agenfkVersion,
    log: (m) => console.error(chalk.gray(m)),
    warn: (m) => console.error(chalk.yellow(m)),
    listDir: (dir) => {
      try {
        return fs.readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory(), isLink: e.isSymbolicLink() }));
      } catch {
        return null;
      }
    },
    realpath: (p) => { try { return fs.realpathSync(p); } catch { return null; } },
    isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    platform: process.platform,
    // Fire-and-forget: the reporter races this against its own timeout too.
    postProxyDecisions: (body, signal, token) => axios.post(`${getApiUrl()}/airlock/proxy-decisions`, body, {
      timeout: PROXY_REPORT_TIMEOUT_MS, signal, headers: { 'x-agenfk-airlock-report': token },
    }),
    ensurePrivateDir: (dir) => ensurePrivateDir(dir),
    reportToken: () => readReportToken(path.join(home, '.agenfk', 'airlock', 'report-token')),
    onSignal: (signal, handler) => {
      process.on(signal, handler);
      return () => { process.off(signal, handler); };
    },
  };
}

/** Set by the desktop app's bundler (packages/desktop/scripts/bundle-airlock.mjs); undeclared elsewhere. */
declare const __AGENFK_VERSION__: string | undefined;

type Launch = (client: AirlockClient, args: string[], opts: LaunchOptions) => Promise<number>;
type Exec = (command: string, opts: { cwd: string; processGroup: boolean; projectId?: string; requireEnforce?: boolean }) => Promise<number>;

/**
 * The real exec's dependencies (SX-2): the launcher's, as a command needs them,
 * all bound to `apiUrl` - the server exec was pointed at, captured before its
 * environment is scoped (which removes AGENFK_API_URL).
 */
export function defaultExecDeps(apiUrl: string, get: (url: string, opts: object) => Promise<{ data: unknown }> = axios.get): ExecDeps {
  const l = defaultLaunchDeps();
  let directServerPort: number | undefined;
  try {
    const u = new URL(apiUrl);
    directServerPort = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  } catch {
    directServerPort = undefined;
  }
  return {
    fetchPolicy: async (projectId) => fetchAirlockPolicyWithFallback(policyUrl(apiUrl, projectId), get, { timeout: 5000 }),
    runtime: l.runtime, home: l.home, tmpDir: l.tmpDir, installDirs: l.installDirs,
    runtimePackageDir: l.runtimePackageDir, directServerPort, listDir: l.listDir, realpath: l.realpath,
    isDirectory: l.isDirectory, exists: l.exists, platform: l.platform, ensurePrivateDir: l.ensurePrivateDir,
    onSignal: l.onSignal, error: (m) => console.error(m), agenfkVersion: l.agenfkVersion,
    // Scoped by the exec command before the run (registerAirlockCommands).
    env: process.env,
  };
}

/** The launcher's own options that take a value: they come before the client's name. */
const LAUNCHER_OPTIONS = ['--key-env', '--login', '--max-policy-age'];
/** GH-432: its own option without a value. */
const REQUIRE_ENFORCE = '--require-enforce';
const launcherOption = (tok: string) => LAUNCHER_OPTIONS.find((o) => tok === o || tok.startsWith(`${o}=`));

/**
 * Where the client's name is in `argv` (what follows `airlock`), when it is a launch: only the
 * launcher's own options (--key-env NAME, --login MODE, --max-policy-age HOURS, or their =VALUE
 * forms, and --require-enforce) come before it. Else null.
 */
function clientIndexOf(argv: readonly string[]): number | null {
  for (let i = 0; i < argv.length; i++) {
    if ((AIRLOCK_CLIENTS as readonly string[]).includes(argv[i])) return i;
    if (argv[i] === REQUIRE_ENFORCE) continue;
    const o = launcherOption(argv[i]);
    if (!o) return null;
    if (argv[i] === o && i + 1 < argv.length) i++;
  }
  return null;
}

/**
 * `agenfk airlock [--key-env NAME].. <client> <args..>` as typed: the launcher's own options
 * before the client's name, and every argument after it the client's, verbatim (user decision).
 */
export function clientArgsOf(raw: readonly string[], client: string): LaunchOptions & { args: string[] } {
  const keyEnv: string[] = [];
  let login: string | undefined;
  let requireEnforce = false;
  let maxAge: string | undefined;
  for (let i = raw.indexOf('airlock') + 1; i > 0 && i < raw.length; i++) {
    const tok = raw[i];
    if (tok === client) {
      const hours = Number(maxAge);
      if (maxAge !== undefined && !(maxAge.trim() && Number.isFinite(hours) && hours > 0)) {
        throw new AirlockLaunchError(`--max-policy-age ${maxAge}: not a number of hours above 0. Nothing was launched.`);
      }
      return {
        keyEnv,
        ...(login !== undefined ? { login: login as 'host-held' | 'mount' } : {}),
        ...(requireEnforce ? { requireEnforce } : {}),
        ...(maxAge !== undefined ? { maxPolicyAgeHours: hours } : {}),
        args: raw.slice(i + 1),
      };
    }
    if (tok === '--key-env' && i + 1 < raw.length) keyEnv.push(raw[++i]);
    else if (tok.startsWith('--key-env=')) keyEnv.push(tok.slice('--key-env='.length));
    // GH-356: how a claude or codex session logs in; the launcher refuses a value it does not know.
    else if (tok === '--login' && i + 1 < raw.length) login = raw[++i];
    else if (tok.startsWith('--login=')) login = tok.slice('--login='.length);
    else if (tok === REQUIRE_ENFORCE) requireEnforce = true;
    else if (tok === '--max-policy-age' && i + 1 < raw.length) maxAge = raw[++i];
    else if (tok.startsWith('--max-policy-age=')) maxAge = tok.slice('--max-policy-age='.length);
    else throw new AirlockLaunchError(`${tok}: not an option of agenfk airlock ${client}. Its own options (--key-env NAME, --login host-held|mount, --require-enforce, --max-policy-age HOURS) go before "${client}"; ${client}'s go after it.`);
  }
  throw new AirlockLaunchError(`Could not find "${client}" on the command line.`);
}

export function registerAirlockCommands(
  program: Command,
  overrides: { launch?: Launch; exec?: Exec; exit?: (code: number) => void; install?: (opts: { ifEnabled: boolean }) => Promise<number>; reset?: (workspace: string) => Promise<number>; reap?: (o: { machine: string; session: string; workspace: string }) => Promise<number> } = {},
): void {
  const launch: Launch = overrides.launch ?? ((client, args, opts) => runAirlockLaunch(client, args, opts, defaultLaunchDeps()));
  const exec: Exec = overrides.exec ?? ((command, opts) => {
    // Which server to ask, before the scope removes AGENFK_API_URL.
    const apiUrl = getApiUrl();
    const deps = defaultExecDeps(apiUrl);
    // The command's env comes from this process's (guestCommandEnv): secrets out first.
    const scoped = scopedCommandEnv(process.env);
    for (const name of Object.keys(process.env)) if (!(name in scoped)) delete process.env[name];
    return runAirlockExec(command, opts, deps);
  });
  const exit = overrides.exit ?? ((code: number) => process.exit(code));
  const install = overrides.install ?? ((opts: { ifEnabled: boolean }) => runAirlockInstall(opts, {
    ...installDeps(os.homedir()),
    log: (m) => console.log(m),
    fetchPolicy: async () => fetchAirlockPolicyWithFallback(`${getApiUrl()}/airlock/policy`, axios.get, { timeout: 5000 }),
  }));
  const reset = overrides.reset ?? ((workspace: string) => {
    const l = defaultLaunchDeps();
    return runAirlockReset(workspace, { reset: (w) => (l.runtime as SmolvmRuntime).reset(w), log: (m) => console.log(m) });
  });
  const reap = overrides.reap ?? (async (o: { machine: string; session: string; workspace: string }) => {
    await (defaultLaunchDeps().runtime as SmolvmRuntime).reap(o);
    return 0;
  });
  const airlock = program
    .command('airlock')
    .description('Airlock: the per-tool-call policy for pi, omp, OpenCode, Claude Code and Codex sessions (read-only here; change it on the board)');

  airlock
    .command('status')
    .description('Show the Airlock policy in force: mode, coverage, source (hub or local) and revision. MCP: airlock_status.')
    .option('--json', 'Print the server answer as JSON')
    .option('--cache-dir <dir>', 'Read-only Hub sync cache directory (fallback when local server is not running)')
    .action(async (options) => {
      try {
        const data = await fetchAirlockPolicyWithFallback(
          `${getApiUrl()}/airlock/policy`,
          axios.get,
          undefined,
          options.cacheDir,
        );
        if (options.json) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const p = data?.effective ?? {};
        const models = Array.isArray(p.models) && p.models.length
          ? p.models.map((m: any) => [m.client ?? '*', m.provider ?? '*', m.model ?? '*'].join(':')).join(', ')
          : 'every session';
        console.log(`Airlock mode: ${chalk.bold(String(p.mode ?? 'off'))}`);
        console.log(`Source: ${data?.source} (revision ${data?.revision})${data?.hubManaged ? chalk.yellow(' - managed by your organization\'s hub; it cannot be changed here') : ''}`);
        console.log(`Covers: ${models}${p.appliesWhenModelUnknown === false ? ' (not sessions whose model is unknown)' : ''}`);
      } catch (e) { fail(e); }
    });

  airlock
    .command('check')
    .description('Ask what Airlock would decide for a command, path or URL. A dry run: nothing runs and nothing is logged. MCP: airlock_check.')
    .requiredOption('--client <client>', 'pi or opencode')
    .option('--model <provider/model>', 'The session model, e.g. cloudflare-workers-ai/@cf/zai-org/glm-5.2')
    .option('--command <command>', 'A shell command to judge')
    .option('--path <path>', 'A file path to judge')
    .option('--url <url>', 'A URL to judge')
    .option('--json', 'Print the server answer as JSON')
    .action(async (options) => {
      const args: Record<string, string> = {};
      if (options.command) args.command = options.command;
      if (options.path) args.path = options.path;
      if (options.url) args.url = options.url;
      if (!Object.keys(args).length) {
        console.error(chalk.red('Pass at least one of --command, --path or --url.'));
        process.exit(1);
        return;
      }
      try {
        const { data } = await axios.post(`${getApiUrl()}/airlock/evaluate`, {
          client: options.client, model: options.model, toolName: 'agenfk airlock check', args, dryRun: true,
        });
        if (options.json) {
          console.log(JSON.stringify(data, null, 2));
          return;
        }
        const v = data?.verdict ?? {};
        const colour = v.decision === 'deny' ? chalk.red : v.decision === 'needs-human-approval' ? chalk.yellow : chalk.green;
        const detail = v.decision === 'allow'
          ? `(${v.why}${v.observed ? `; enforce would ${v.observed.decision}: ${v.observed.rule}` : ''})`
          : `${v.rule}: ${v.reason}`;
        console.log(`${colour(String(v.decision))} ${detail}`);
        console.log(chalk.gray(`mode ${data?.mode}, revision ${data?.revision}${data?.applies ? '' : ', this session is not covered'}`));
      } catch (e) { fail(e); }
    });

  airlock
    .command('edit')
    .description('Print (or with --open, open) the board page where a person changes the Airlock policy. Writes nothing.')
    .option('--open', 'Also open it in the browser')
    .action((options) => {
      const url = airlockBoardUrl();
      console.log(`Change the Airlock policy on the board: ${url}`);
      console.log(chalk.gray('On a hub-joined installation the hub owns the policy: an org admin changes it there.'));
      if (options.open) openInBrowser(url);
    });

  airlock
    .command('learn')
    .description('Learning mode: add to the proposed allowlist. --import-pi-sessions (or --import-omp-sessions) reads the pi (or omp) session logs on this machine and sends host names, counts, the projects that reached each host and an address\'s reverse DNS name - never a command. With --hints, a model you pick writes one sentence per host from a few of its commands (secrets removed); the commands go to that model only. A person accepts the proposal on the board, or on the hub for a hub-joined installation. Writes no policy.')
    .option('--import-pi-sessions', 'Import the hosts existing pi sessions reached')
    .option('--import-omp-sessions', 'Import the hosts existing omp sessions reached')
    .option('--dir <dir>', 'Where the session logs are (default ~/.pi/agent/sessions, or ~/.omp/agent/sessions for omp)')
    .option('--hints <provider>', 'Who writes a hint per host: claude, codex or pi (your own CLI and login), or the http(s) URL of an OpenAI-compatible server (key in AGENFK_HINTS_API_KEY)')
    .option('--hints-model <id>', 'The model --hints asks (default: the provider\'s own)')
    .option('--json', 'Print the result as JSON')
    .action(async (options) => {
      if (!options.importPiSessions === !options.importOmpSessions) {
        console.error(chalk.red(options.importPiSessions
          ? 'Import one client at a time: --import-pi-sessions or --import-omp-sessions.'
          : 'Nothing to do: pass --import-pi-sessions or --import-omp-sessions.'));
        exit(1);
        return;
      }
      let hints: HintProvider | undefined;
      try {
        hints = options.hints === undefined ? undefined : parseHintProvider(options.hints);
      } catch (e) {
        console.error(chalk.red((e as Error).message));
        exit(1);
        return;
      }
      try {
        const result = await runLearnImport({ client: options.importOmpSessions ? 'omp' : 'pi', dir: options.dir, hints, hintsModel: options.hintsModel }, {
          post: (url, body) => axios.post(url, body, { timeout: 30_000 }),
          apiUrl: getApiUrl(),
          log: (m) => { if (!options.json) console.log(chalk.gray(m)); },
        });
        if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
        for (const line of learnImportSummary(result, airlockBoardUrl())) console.log(line);
      } catch (e) { fail(e); }
    });

  const dataset = airlock
    .command('dataset')
    .description('The Airlock dataset: your organization\'s hub keeps full tool calls, secrets removed, to train Airlock\'s scorer, while an org admin has it switched on.');

  dataset
    .command('status')
    .description('Whether your organization\'s hub has the Airlock dataset switched on, as the hub says now.')
    .option('--json', 'Print the server answer as JSON')
    .action(async (options) => {
      try {
        // refresh=1: the hub's word now, not the last 5-minute sync's.
        const { data } = await axios.get(`${getApiUrl()}/airlock/dataset?refresh=1`, { timeout: 15_000 });
        if (options.json) { console.log(JSON.stringify(data, null, 2)); return; }
        if (!data?.joined) {
          console.log('Airlock dataset: off - this installation is not joined to a hub, so there is no dataset.');
        } else if (data.enabled) {
          console.log(`Airlock dataset: ${chalk.bold('on')} - your organization's hub keeps this installation's Airlock-judged tool calls (pi, omp, OpenCode, and Claude Code and Codex in Airlock), secrets removed.`);
        } else {
          console.log(`Airlock dataset: ${chalk.bold('off')} - an org admin switches it on (Admin -> Airlock -> Dataset).`);
        }
      } catch (e) { fail(e); }
    });

  dataset
    .command('import')
    .description('Send past pi, omp and OpenCode sessions to the hub\'s Airlock dataset: every tool call, judged under the current policy and joined to its card, secrets removed here first. Only while this installation is joined to a hub whose dataset switch is on. Importing again adds nothing.')
    .option('--pi-dir <dir>', 'Where pi\'s session logs are (default ~/.pi/agent/sessions)')
    .option('--omp-dir <dir>', 'Where omp\'s session logs are (default: every omp profile\'s sessions folder)')
    .option('--opencode-db <path>', 'OpenCode\'s database, read-only (default ~/.local/share/opencode/opencode.db)')
    .option('--no-pi', 'Skip pi\'s sessions')
    .option('--no-omp', 'Skip omp\'s sessions')
    .option('--no-opencode', 'Skip OpenCode\'s sessions')
    .option('--json', 'Print the result as JSON')
    .action(async (options) => {
      try {
        const api = getApiUrl();
        const result = await runDatasetImport({
          piDir: options.pi === false ? null : (options.piDir ?? defaultPiSessionsDir()),
          ompDirs: options.omp === false ? [] : (options.ompDir ? [options.ompDir] : ompSessionRoots(os.homedir())),
          openCodeDb: options.opencode === false ? null : (options.opencodeDb ?? defaultOpenCodeDb()),
        }, {
          status: async () => (await axios.get(`${api}/airlock/dataset`, { timeout: 10_000 })).data,
          post: async (body) => (await axios.post(`${api}/airlock/dataset/import`, body, { timeout: 60_000 })).data,
          log: (m) => { if (!options.json) console.log(chalk.gray(m)); },
        });
        if (options.json) { console.log(JSON.stringify(result, null, 2)); return; }
        const notes = [result.skipped && `${result.skipped} skipped`, result.tooLarge && `${result.tooLarge} too large to send`].filter(Boolean).join(', ');
        console.log(`Sent ${result.sent} tool call${result.sent === 1 ? '' : 's'} from ${result.sessions} session${result.sessions === 1 ? '' : 's'} to the hub's Airlock dataset${notes ? ` (${notes})` : ''}.`);
      } catch (e) {
        if (options.json && e instanceof DatasetImportError) console.log(JSON.stringify({ error: e.message, progress: e.progress }, null, 2));
        fail(e);
      }
    });

  airlock
    .command('exec')
    .description('Run one command inside the Airlock sandbox built from the effective policy (the AgEnFK server uses it for verify and suite runs of cards a sandboxed session touched). Exits 125, without running it, when it cannot be sandboxed.')
    .requiredOption('--cwd <dir>', 'the directory to run it in (writable inside the sandbox)')
    .option('--project-id <id>', 'the AgEnFK project the command is for: its per-project Airlock overrides apply (the AgEnFK server passes the card\'s)')
    .option('--no-process-group', 'keep the command in exec\'s own process group (for a caller that kills that group whole, as the AgEnFK server does). A machine this exec starts runs in that group too: kill the group only to end the command, never to reap after it returned, or the machine stops and the next command boots it again')
    .option('--require-enforce', 'hold the command to enforce though the policy observes (the AgEnFK server passes it for a card a launch with --require-enforce touched)')
    .argument('[command...]', 'the command, after --, as ONE argument, run with /bin/sh -c')
    .allowExcessArguments()
    .action(async (words: string[], options: { cwd: string; processGroup: boolean; projectId?: string; requireEnforce?: boolean }) => {
      // One argument, verbatim: joining several would lose their quoting (and could make shell operators of them).
      if ((words ?? []).length !== 1 || !words[0].trim()) {
        console.error(chalk.red('❌ agenfk airlock exec takes the command as one argument after --, e.g. agenfk airlock exec --cwd . -- \'npm test\'.'));
        return exit(EXEC_CANNOT_SANDBOX);
      }
      const command = words[0];
      // airlock declares the option too (for a launch), and commander gives it to the parent wherever it stands.
      const requireEnforce = options.requireEnforce || airlock.opts().requireEnforce;
      try {
        exit(await exec(command, { cwd: options.cwd, processGroup: options.processGroup !== false, projectId: options.projectId, ...(requireEnforce ? { requireEnforce: true } : {}) }));
      } catch (e) {
        console.error(chalk.red(`❌ ${(e as Error)?.message ?? String(e)}`));
        exit(EXEC_CANNOT_SANDBOX);
      }
    });

  airlock
    .command('install')
    .description('Install the smolvm Airlock runs sessions in: exactly the version this agenfk pins, checked against its recorded sha256, into ~/.agenfk/smolvm. A launch installs it too.')
    .option('--if-enabled', 'only where Airlock is in use: its policy observes or enforces, or a smolvm was installed before (what install and upgrade run); exits 3 when the server could not be asked')
    .action(async (options: { ifEnabled?: boolean }) => {
      exit(await install({ ifEnabled: !!options.ifEnabled }));
    });

  airlock
    .command('reset')
    .description('Delete the Airlock machine of a workspace (its installed dependencies with it); the next session starts a fresh one. Refused while a session runs in it.')
    .option('--cwd <dir>', 'the workspace (default: this folder)')
    .action(async (options: { cwd?: string }) => {
      // The machine a launch from here uses: the repository's (story review).
      const from = realpath(path.resolve(options.cwd ?? process.cwd()));
      exit(await reset(workspaceOf(from, { home: realpath(os.homedir()), exists: (p) => fs.existsSync(p), isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } } })));
    });

  // What a launcher's watchdog runs once the launcher is gone (story review 2): not for people.
  airlock
    .command('reap', { hidden: true })
    .description('Reap an Airlock session whose launcher is gone')
    .requiredOption('--machine <name>')
    .requiredOption('--session <id>')
    .requiredOption('--workspace <dir>')
    .action(async (options: { machine: string; session: string; workspace: string }) => {
      try {
        exit(await reap({ machine: options.machine, session: options.session, workspace: options.workspace }));
      } catch (e) {
        console.error(chalk.red(`❌ ${(e as Error)?.message ?? e}`));
        exit(1);
      }
    });

  // The launcher's own options come before the client's name; everything after it is the client's,
  // verbatim (user decision): --help, -- and anything that looks like ours included. Declared for
  // help; clientArgsOf reads them.
  airlock.option('--key-env <name>', 'Before the client\'s name: an env var holding the model key, to mask (repeatable; the provider\'s usual one is masked already)');
  airlock.option('--login <mode>', 'For claude/codex, before the client\'s name: host-held (default; the guest gets a stand-in for a login the host holds) or mount (the machine gets its own copy of the login file)');

  airlock.option(REQUIRE_ENFORCE, 'Before the client\'s name: hold this session to enforce though the organization observes, or do not start it (exit 125, and a last line of JSON on stderr: {"airlock":"refused","reason":...,"message":...}). Needs the AgEnFK server running');
  airlock.option('--max-policy-age <hours>', `With --require-enforce: refuse rules from agenfk hub sync --readonly last checked longer ago than this (default ${MAX_POLICY_AGE_HOURS})`);

  // Commander's ancestors take their options from anywhere on the line (agenfk's -V, --toon, the
  // launcher's --key-env), so a launch is passed through them unparsed; the action reads the line.
  const rootParse = program.parseOptions.bind(program);
  // agenfk's own flags may come first (`agenfk --toon airlock pi ..`): parsed, and nothing after them.
  const rootFlag = (t: string) => program.options.some((o) => (o.long === t || o.short === t) && !o.required && !o.optional);
  program.parseOptions = (argv: string[]) => {
    const at = argv.indexOf('airlock');
    if (at < 0 || !argv.slice(0, at).every(rootFlag) || clientIndexOf(argv.slice(at + 1)) === null) return rootParse(argv);
    rootParse(argv.slice(0, at));
    return { operands: ['airlock'], unknown: argv.slice(at + 1) };
  };
  const airlockParse = airlock.parseOptions.bind(airlock);
  airlock.parseOptions = (argv: string[]) => {
    const at = clientIndexOf(argv);
    return at === null ? airlockParse(argv) : { operands: argv.slice(at), unknown: [] };
  };

  for (const client of AIRLOCK_CLIENTS) {
    const cmd = airlock
      .command(client)
      .description(`Launch ${client} inside the Airlock sandbox: egress only to the policy's hosts and the session's inference host, credential stores unreadable, AgEnFK's own files unwritable. Every argument after "${client}" goes to ${client} verbatim; agenfk's own options (--key-env) come before "${client}".`)
      .argument('[args...]', `arguments for ${client}`)
      .allowUnknownOption()
      .allowExcessArguments()
      .helpOption(false);
    cmd.parseOptions = (argv: string[]) => ({ operands: [...argv], unknown: [] });
    cmd.action(async () => {
      // Read off the command line as typed, which nothing above has parsed.
      let root: Command = cmd;
      while (root.parent) root = root.parent;
      const raw = (root as Command & { rawArgs: string[] }).rawArgs;
      try {
        const { args, ...opts } = clientArgsOf(raw, client);
        exit(await launch(client, args, opts));
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        console.error(chalk.red(`❌ ${message}`));
        const own = raw.slice(raw.indexOf('airlock') + 1);
        if (!own.slice(0, own.indexOf(client)).includes(REQUIRE_ENFORCE)) return exit(1);
        // GH-432: for the script that asked for enforce or nothing.
        console.error(JSON.stringify({ airlock: 'refused', reason: e instanceof AirlockLaunchError ? e.reason : 'launch-refused', message }));
        exit(EXEC_CANNOT_SANDBOX);
      }
    });
  }
}
