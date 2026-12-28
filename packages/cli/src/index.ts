import { Command, Option } from 'commander';
import chalk from 'chalk';
import { harnessActor, resolveFromOptions } from './harnessModel.js';
import axios from 'axios';
import { readProjectFile, unreadableFileCommand, readLocalProjectFile, resolveProjectIdentity, linkedWorktreeOf, writePrivateFileSync, flowContractWarnings, newestFrameworkStable, newerFrameworkStables, strongestTier, decompositionContract, decompositionRules, ItemType, Status, buildBranchName, decideGatekeeperAuthorization, detectCrossProjectItem, findDuplicateProjectRoots, compareSemver, isHubRelease, isUpgrade, parseSemver, prunableWorktrees, dispatchDriftNotice, driftTargets, VERIFY_COMMAND_FLAG, SETUP_COMMAND_FLAG, TOKEN_CLIENTS, ompSessionRoots } from '@agenfk/core';
import { findUpdateNotice } from './updateNotice.js';
import { recordActiveWork, gatekeeperSessionId, reportSessionCard } from './activeWork.js';
import { resolveItemIdPrefix, isItemIdPrefix } from './resolveItemId.js';
import { TelemetryClient, getApiUrl, readServerPort, DEFAULT_API_PORT, setTelemetryEnabled } from '@agenfk/telemetry';
import { checkClaudeCodeEnforcement, checkOmpEnforcement, checkPiEnforcement } from './enforcement.js';
import { execSync, execFileSync, spawn, spawnSync } from 'child_process';
import { runTool } from './runTool.js';
import { claudeMcpServerCommand, installedAgenfkBin } from './mcpCommand.js';
import { chooseOpenTarget } from './openTarget.js';
import { onlyApprovalBlocks, waitAllowed, waitForApproval, alreadySatisfied, commandWaitedOn, approvedAt, approvalNeededBlock, type BlockingCheck, type GatesSnapshot } from './approvalWait.js';
import { parseCheckFlags } from './agentChecksFlag.js';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { stageJsonMigration } from './db-migration.js';
import { followValidateRun } from './verifyRun.js';
import { ompSubagentTranscripts, subagentTranscripts } from './reviewTranscripts.js';
import { buildPrBody, prRegisterComment, readDisabledChecks, type GateEvent, type CustomCheckRow, type TreeWarningRow } from './humanGates.js';
import { registryFlowToLocal } from './registryFlowFile.js';
import { ghPrCreateArgs } from './prArgs.js';
import { buildUiOpenUrl, resolveDashboardUrl } from './uiUrl.js';
import { registerHubCommands } from './commands/hub.js';
import { HUB_ADMIN_SKILL } from './hubAdmin/skill.js';
import { registerAirlockCommands } from './commands/airlock.js';
import { registerCiCommands } from './commands/ci.js';
import { runHeadlessVerify, formatHeadlessVerifyText, writeAndExit, HEADLESS_STEP_ROLES } from './commands/verifyHeadless.js';
import { toonEncode } from './toon.js';
import { releaseHint } from './releaseHint.js';
import { ensureLocalIgnored, stripLegacyProjectId, readLegacyProjectId, projectFileTracked, writeLocalProjectId, LOCAL_FILE_REL } from './localProject.js';
import { upgradeExtractCommand, tarVersionText } from './tarFlags.js';
import { hubBannerMessages } from './hubBanner.js';

const program = new Command();
const API_URL = getApiUrl();

// Global --toon switch: emit token-optimized TOON instead of JSON on read
// commands. Falls back to JSON when the flag is absent.
program.option('--toon', 'Emit token-optimized TOON instead of JSON on read commands (and for the card `create` prints)');

/** Serialize structured data honoring the global --toon flag (else pretty JSON). */
function structuredOutput(data: unknown): string {
  return program.opts().toon ? toonEncode(data) : JSON.stringify(data, null, 2);
}

/**
 * Resolve an <id> argument the way `get` does (resolveItemIdPrefix): a full id
 * is taken as-is, a unique prefix becomes the full id. An unknown or ambiguous
 * prefix prints why - the ambiguous one with its candidates - and exits 1, so
 * the command sends nothing that names an item. Returns null in that case.
 * A value that cannot be a UUID prefix goes straight through without the list
 * lookup (isItemIdPrefix): the per-item routes match it exactly.
 */
async function resolveItemIdOrExit(id: string): Promise<string | null> {
  if (!isItemIdPrefix(id)) return id;
  // Archived cards too: their full ids work, and one can make a prefix ambiguous.
  const { data: allItems } = await axios.get(`${API_URL}/items`, { params: { includeArchived: 'true' } });
  const resolved = resolveItemIdPrefix(allItems, id);
  if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); return null; }
  return resolved.id;
}
const INTEGRATION_ALIASES: Record<string, string> = {
  claude: 'claude',
  'claude-code': 'claude',
  opencode: 'opencode',
  cursor: 'cursor',
  codex: 'codex',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  pi: 'pi',
  omp: 'omp',
  'oh-my-pi': 'omp',
  agy: 'agy',
  antigravity: 'agy',
};
const INTEGRATION_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  opencode: 'Opencode',
  cursor: 'Cursor',
  codex: 'Codex',
  gemini: 'Gemini CLI',
  /*
   * pi was missing, and it is the client with the DEEPEST integration here: a
   * native extension carrying the pre-edit gatekeeper, the mcp-enforcer and the
   * PR-sizing reminder. The installer has always known how to install it -
   * `shouldRun('pi')` - so `integration install all` reached it while
   * `integration install pi` said it was unsupported.
   *
   * Not a cosmetic omission. This map is read as the answer to "which clients
   * does AgEnFK support", and during CGLAB-169 it was taken as the source of
   * truth for the terminal's agent picker: pi was left out and opencode put in.
   * integration-list-covers-what-ships.test.ts now derives the expected set
   * from the installer so the next divergence fails instead of misleading.
   */
  pi: 'Pi',
  omp: 'Oh My Pi',
  agy: 'Antigravity CLI',
};

const telemetry = new TelemetryClient();

function isMinGW() {
  return !!(process.env.MSYSTEM || process.env.MINGW_PREFIX);
}

/**
 * What a kill helper did. `down` and `kill` report it (e04dac92): `down` used to
 * say "stopped" whatever happened, because the helpers reported nothing.
 */
interface KillResult { killed: number; failed: string[] }

/** SIGKILL one pid, recording the outcome. A pid already gone (ESRCH) is neither. */
function killPid(pid: number, result: KillResult): void {
  if (pid === process.pid) return;
  try {
    process.kill(pid, 'SIGKILL');
    result.killed++;
  } catch (e: any) {
    if (e?.code !== 'ESRCH') result.failed.push(`PID ${pid}: ${e?.code ?? e?.message ?? e}`);
  }
}

/** taskkill one pid. Exit 128 is "process not found" - gone already, like ESRCH. */
function taskkillPid(pid: string, result: KillResult): void {
  if (pid === String(process.pid)) return;
  try {
    execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', windowsHide: true });
    result.killed++;
  } catch (e: any) {
    if (e?.status !== 128) result.failed.push(`PID ${pid}: ${e?.message ?? e}`);
  }
}

interface WindowsProcess { pid: number; name: string; commandLine: string | null }

/**
 * Every process on Windows, through CIM. Not wmic: current Windows 11 builds no
 * longer ship it. And on win32 even under Git Bash: node is a native process
 * there, which its `ps` and `lsof` cannot see (#199). UTF-8 out, or a non-ASCII
 * path arrives in the console's code page.
 */
function listWindowsProcesses(): WindowsProcess[] {
  const json = String(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress',
  ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true })).trim();
  if (!json) return [];
  const parsed = JSON.parse(json);
  // ConvertTo-Json prints a lone process as an object, not an array of one.
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((p: any) => Number.isInteger(p?.ProcessId))
    .map((p: any) => ({
      pid: p.ProcessId,
      name: typeof p.Name === 'string' ? p.Name : '',
      commandLine: typeof p.CommandLine === 'string' ? p.CommandLine : null,
    }));
}

/**
 * Kill whatever LISTENS on a port (cross-platform). Only the listener: a board
 * open in a browser or the desktop app holds a socket on the same port, and
 * those are not ours to kill (e04dac92 review).
 */
function killPort(port: number): KillResult {
  const result: KillResult = { killed: 0, failed: [] };
  if (process.platform === 'win32') {
    let output = '';
    try {
      output = execSync(`netstat -ano | findstr LISTENING`, { encoding: 'utf8', windowsHide: true });
    } catch {
      return result; // findstr exits 1 when nothing listens
    }
    const pids = new Set<string>();
    for (const line of output.split('\n')) {
      // Proto  Local-Address  Foreign-Address  State  PID - one line per stack (IPv4, IPv6)
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 5 && parts[1].endsWith(`:${port}`) && /^\d+$/.test(parts[parts.length - 1])) {
        pids.add(parts[parts.length - 1]);
      }
    }
    for (const pid of pids) taskkillPid(pid, result);
    return result;
  }
  let pids: string[] = [];
  try {
    pids = execSync(`lsof -t -iTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
      .split('\n').map(p => p.trim()).filter(p => /^\d+$/.test(p));
  } catch {
    // lsof exits 1 when nothing listens - the normal case. Without lsof there is
    // no listener to find: the server's command line carries no port (it comes
    // in AGENFK_PORT), so scanning argv could only hit someone else's process.
    // killPatterns stops the server by its path either way.
  }
  for (const pid of new Set(pids)) killPid(parseInt(pid, 10), result);
  return result;
}

/**
 * Kill processes by pattern (cross-platform), one result per pattern, reporting
 * what it killed and what it could not - including not being able to list
 * processes at all.
 */
function killPatterns(patterns: string[]): KillResult[] {
  if (process.platform !== 'win32') return patterns.map(killPattern);
  const results = patterns.map((): KillResult => ({ killed: 0, failed: [] }));
  let processes: WindowsProcess[];
  try {
    processes = listWindowsProcesses(); // once: each listing starts PowerShell
  } catch (e: any) {
    results[0].failed.push(`could not list processes: ${e?.message ?? e}`);
    return results;
  }
  // Only node or bun running a path, never an editor or a shell naming it
  // (`cd packages/ui && agenfk up`). Ancestors are NOT spared: a hub upgrade's
  // `down` runs below the very server it has to stop (server -> agenfk upgrade -> down).
  const candidates = processes.filter(p => p.commandLine !== null && /^(node|bun)\.exe$/i.test(p.name));
  patterns.forEach((pattern, i) => {
    // Windows paths take either slash and any case; `packages/ui` is not `packages/ui-kit`
    // (nor `mypackages/ui`).
    const escaped = pattern.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wanted = new RegExp(`(?:^|[\\s"'/])${escaped}(?![\\w.-])`, 'i');
    for (const p of candidates) {
      if (wanted.test(p.commandLine!.replace(/\\/g, '/'))) taskkillPid(String(p.pid), results[i]);
    }
  });
  return results;
}

/** POSIX: kill the processes whose `ps -ef` line holds the pattern. */
function killPattern(pattern: string): KillResult {
  const result: KillResult = { killed: 0, failed: [] };
  let pids: number[] = [];
  try {
    const output = execSync('ps -ef', { encoding: 'utf8', windowsHide: true });
    for (const line of output.split('\n')) {
      if (line.includes(pattern) && !line.includes('ps -ef') && !line.includes('grep')) {
        const pid = line.trim().split(/\s+/)[1];
        if (pid && /^\d+$/.test(pid)) pids.push(parseInt(pid, 10));
      }
    }
  } catch {
    // Fallback to pgrep if ps fails; pgrep exits 1 when nothing matches
    try {
      pids = execSync(`pgrep -f "${pattern}"`, { encoding: 'utf8', windowsHide: true }).split('\n').filter(Boolean).map(p => parseInt(p, 10));
    } catch (e: any) {
      if (e?.status !== 1) result.failed.push(`could not list processes: ${e?.message ?? e}`);
    }
  }
  for (const pid of new Set(pids)) killPid(pid, result);
  return result;
}

// Strict semver allowlist — prevents shell injection via `--version` flowing into execSync calls.
// Accepts: 1.2.3, v1.2.3, 0.3.0-beta.22, 1.0.0-rc.1+build.5, etc.
const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

async function fetchReleaseTagByVersion(repo: string, version: string): Promise<string> {
  if (!SEMVER_TAG_RE.test(version)) {
    throw new Error(`Invalid version "${version}" — must match semver (e.g. 0.3.0 or 0.3.0-beta.22)`);
  }
  const tag = version.startsWith('v') ? version : `v${version}`;
  try {
    const resp = await axios.get(`https://api.github.com/repos/${repo}/releases/tags/${tag}`, {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'agenfk-cli' },
      timeout: 10000,
      validateStatus: (s) => s < 500,
    });
    if (resp.status === 200 && resp.data?.tag_name) return resp.data.tag_name as string;
    if (resp.status === 404) throw new Error(`Release ${tag} not found in ${repo}`);
  } catch (e: any) {
    if (e?.message?.startsWith('Release ')) throw e;
    // Network/etc — fall through to gh CLI
  }
  try {
    return execSync(`gh release view ${tag} --repo ${repo} --json tagName --template '{{.tagName}}'`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    throw new Error(`Release ${tag} not found in ${repo}`);
  }
}

/**
 * A developer's working tree, not an installed copy (658ef023): it holds .git.
 * Except ~/.agenfk-system, which IS a clone in real installs (packages/create's
 * rebuild and download-failure fallbacks) - the same carve-out install.mjs
 * step 1a and the hub's defaultSelfExtract make.
 */
function isDevCheckout(root: string): boolean {
  if (!fs.existsSync(path.join(root, '.git'))) return false;
  // Same directory by (dev, inode), not by spelling: a symlinked ~/.agenfk-system, or a path cased
  // differently on APFS, is still that install (Codex review of 658ef023).
  // BigInt, so distinct 64-bit inodes cannot round to one value; an inode of 0 is no identity, and
  // never proves the two the same - in doubt, it is a checkout (Codex review of 658ef023).
  try {
    const here = fs.statSync(root, { bigint: true });
    const install = fs.statSync(path.join(os.homedir(), '.agenfk-system'), { bigint: true });
    if (!here.ino || !install.ino) return true;
    return !(here.dev === install.dev && here.ino === install.ino);
  } catch {
    return true;
  }
}

async function resolveReleaseTag(repo: string, opts: { version?: string; beta?: boolean }): Promise<string> {
  if (opts.version) return fetchReleaseTagByVersion(repo, opts.version);
  if (!opts.beta) return fetchLatestReleaseTag(repo, false);
  // --beta INCLUDES pre-releases, it does not exclude stable: on 2.0.0-beta.23
  // once 2.0.0 ships, the newest beta is older than the stable that graduates
  // it, and the update notice already points there (3a261573 review).
  let beta: string | null = null;
  let stable: string | null = null;
  let betaError: unknown = null;
  try { beta = await fetchLatestReleaseTag(repo, true); } catch (e) { betaError = e; }
  try { stable = await fetchLatestReleaseTag(repo, false); } catch { /* the beta alone decides */ }
  if (beta && stable) return compareSemver(stable, beta) > 0 ? stable : beta;
  if (beta ?? stable) return (beta ?? stable)!;
  throw betaError;
}

/**
 * Hub-only releases (`hub-v*`) are excluded from framework version resolution;
 * `isHubRelease` comes from @agenfk/core, alongside the comparison it protects.
 */

/** A release as either source describes it — REST says tag_name/published_at,
 *  `gh` says tagName/createdAt. */
interface ReleaseRef {
  tag: string;
  publishedAt: number;
  prerelease: boolean;
}

/**
 * The channel rule and the hub exclusion, in exactly one place.
 *
 * They were previously re-typed in four paths (REST beta, REST stable, gh beta,
 * gh stable) — which is how a hub tag slipped through: one path guarded, the
 * next one not. Normalising both field-naming schemes first means a future
 * source cannot forget the guard by omission.
 */
function newestChannelRelease(refs: ReleaseRef[], beta: boolean): string | null {
  // Newest by VERSION, publish date only breaking ties (b60bc8bf): betas are cut
  // from per-version branches, so a 1.1.21-beta.1 hotfix published after
  // 2.0.0-beta.13 would otherwise be "the latest beta" - and `upgrade --beta`
  // would downgrade to it. An unparseable tag sorts below any parseable one.
  const match = refs
    // A beta published without --prerelease still names itself one: stable
    // never takes a tag with a prerelease part (3a261573 review).
    .filter((r) => r.tag && !isHubRelease(r.tag) && r.prerelease === beta
      && (beta || !(parseSemver(r.tag)?.pre.length)))
    .sort((a, b) => {
      const pa = parseSemver(a.tag), pb = parseSemver(b.tag);
      if (pa && pb) {
        const byVersion = compareSemver(b.tag, a.tag);
        if (byVersion !== 0) return byVersion;
      } else if (pa || pb) {
        return pa ? -1 : 1;
      }
      return b.publishedAt - a.publishedAt;
    })[0];
  return match?.tag ?? null;
}

/**
 * Rows from either source → ReleaseRef[]. An undated release sorts last rather
 * than being dropped: on the `gh` fallback, dropping rows would turn "no newer
 * release" into a thrown error.
 */
function toReleaseRefs(rows: unknown, keys: { tag: string; date: string; pre: string }): ReleaseRef[] {
  return (Array.isArray(rows) ? rows : [])
    .map((row: any) => ({
      tag: typeof row?.[keys.tag] === 'string' ? (row[keys.tag] as string) : '',
      publishedAt: row?.[keys.date] ? new Date(row[keys.date]).getTime() || 0 : 0,
      prerelease: !!row?.[keys.pre],
    }))
    .filter((r) => r.tag !== '');
}

const REST_KEYS = { tag: 'tag_name', date: 'published_at', pre: 'prerelease' };
const GH_KEYS = { tag: 'tagName', date: 'createdAt', pre: 'isPrerelease' };
const GH_API_HEADERS = { 'Accept': 'application/vnd.github+json', 'User-Agent': 'agenfk-cli' };

export async function fetchLatestReleaseTag(repo: string, beta: boolean): Promise<string> {
  // 100, GitHub's page maximum: a long beta run (23 betas since the last
  // stable, at 2.0.0-beta.23) would push every stable out of a page of 20.
  const listUrl = `https://api.github.com/repos/${repo}/releases?per_page=100`;
  // Try GitHub REST API first — no auth required for public repos
  try {
    if (beta) {
      const resp = await axios.get(listUrl, { headers: GH_API_HEADERS, timeout: 10000 });
      const tag = newestChannelRelease(toReleaseRefs(resp.data, REST_KEYS), true);
      if (tag) return tag;
    } else {
      const resp = await axios.get(`https://api.github.com/repos/${repo}/releases/latest`, {
        headers: GH_API_HEADERS,
        timeout: 10000,
      });
      // The single-object endpoint cannot be trusted on its own. A hub release
      // published without --prerelease IS "the latest stable" as far as it is
      // concerned (observed in production), and it picks by DATE: a 1.1.21
      // hotfix published after 2.0.0 is "latest" (BUG 3a261573). So it is one
      // candidate among the list's stables, and the newest by version wins.
      const latest = typeof resp.data?.tag_name === 'string'
        ? [{ tag: resp.data.tag_name as string, publishedAt: 0, prerelease: false }] : [];
      // A failed list (rate limit, timeout) must not throw away a good latest.
      let listed: ReleaseRef[] = [];
      try {
        listed = toReleaseRefs((await axios.get(listUrl, { headers: GH_API_HEADERS, timeout: 10000 })).data, REST_KEYS);
      } catch { /* latest alone decides */ }
      const stable = newestChannelRelease([...latest, ...listed], false);
      if (stable) return stable;
    }
  } catch {
    // Fall through to gh CLI
  }
  // Fallback: gh CLI (requires gh auth login)
  const ghReleases = (): ReleaseRef[] => {
    // Must mirror the REST path: only consider pre-releases, newest first.
    // `gh release list` alone returns the most recent release of ANY kind, so a
    // later stable (or an asset-less) release could be mis-resolved as the
    // latest beta and 404 on download.
    //
    // execFileSync with an argv array, not a shell string: `repo` reaches here
    // from configuration, and interpolating it into a command line hands that
    // config file a shell.
    const out = execFileSync(
      'gh',
      ['release', 'list', '--repo', repo, '--limit', '100', '--json', 'tagName,isPrerelease,createdAt'],
      // A bounded wait: this also runs from bare `agenfk`, which must not hang on a stalled gh.
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, windowsHide: true },
    ).trim();
    return toReleaseRefs(JSON.parse(out || '[]'), GH_KEYS);
  };

  if (beta) {
    const tag = newestChannelRelease(ghReleases(), true);
    if (tag) return tag;
    throw new Error(`No pre-release found for ${repo} (checked the 100 most recent releases).`);
  }

  const viewTag = execFileSync(
    'gh',
    ['release', 'view', '--repo', repo, '--json', 'tagName', '--template', '{{.tagName}}'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000, windowsHide: true },
  ).trim();
  // Same rule as the REST path: `gh release view` reports the newest release by
  // date, hub or not, so it is one candidate and the newest stable by version
  // wins (BUG 3a261573).
  const viewed = viewTag ? [{ tag: viewTag, publishedAt: 0, prerelease: false }] : [];
  let listed: ReleaseRef[] = [];
  try { listed = ghReleases(); } catch { /* the viewed tag alone decides */ }
  const stable = newestChannelRelease([...viewed, ...listed], false);
  // Deliberately NOT `return viewTag` as a last resort: handing back the hub tag
  // would reintroduce exactly the bug this function exists to prevent, and the
  // caller would try to install a Docker image as the framework.
  if (!stable) {
    throw new Error(`No framework release found for ${repo} (hub-only releases are ignored).`);
  }
  return stable;
}

function downloadReleaseAsset(repo: string, tag: string, pattern: string, outputPath: string): void {
  const directUrl = `https://github.com/${repo}/releases/download/${tag}/${pattern}`;
  // Try curl first — no auth required for public repos
  try {
    execSync(`curl -fsSL "${directUrl}" -o "${outputPath}"`, { stdio: 'inherit', windowsHide: true });
    return;
  } catch {
    // Fall through to gh CLI
  }
  // Fallback: gh release download (requires gh auth login)
  execSync(`gh release download ${tag} --repo ${repo} --pattern '${pattern}' --output "${outputPath}"`, { stdio: 'inherit', windowsHide: true });
}

function resolveIntegrationPlatform(platform: string): string {
  const normalized = platform.trim().toLowerCase();
  const resolved = INTEGRATION_ALIASES[normalized];

  if (!resolved) {
    console.error(chalk.red(`Unknown integration: ${platform}`));
    console.error(chalk.gray(`Supported integrations: ${Object.keys(INTEGRATION_LABELS).join(', ')}`));
    process.exit(1);
  }

  return resolved;
}

function runIntegrationScript(scriptName: string, args: string[]) {
  const rootDir = path.resolve(__dirname, '../../..');
  const scriptPath = path.join(rootDir, 'scripts', scriptName);
  const result = spawnSync('node', [scriptPath, ...args], { cwd: rootDir, stdio: 'inherit', windowsHide: true });

  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

function agenfkConfigPath(): string { return path.join(os.homedir(), '.agenfk', 'config.json'); }

function getPausedIntegrations(): string[] {
  if (!fs.existsSync(agenfkConfigPath())) return [];
  try {
    const cfg = JSON.parse(fs.readFileSync(agenfkConfigPath(), 'utf8'));
    return Array.isArray(cfg.pausedIntegrations) ? cfg.pausedIntegrations : [];
  } catch {
    return [];
  }
}

function setPausedIntegrations(list: string[]): void {
  let cfg: Record<string, any> = {};
  if (fs.existsSync(agenfkConfigPath())) {
    try { cfg = JSON.parse(fs.readFileSync(agenfkConfigPath(), 'utf8')); } catch {}
  }
  cfg.pausedIntegrations = list;
  writePrivateFileSync(agenfkConfigPath(), JSON.stringify(cfg, null, 2));
}

export { program };

let CURRENT_VERSION = '0.0.0'; // Fallback
try {
  const pkgPath = path.resolve(__dirname, '../package.json');
  if (fs.existsSync(pkgPath)) {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    CURRENT_VERSION = pkg.version;
  }
} catch (e) {
  // In some environments this might fail
}

// ── Upgrade tier startup check ────────────────────────────────────────────────

const UPGRADE_TIER_CACHE_TTL = 60 * 60 * 1000; // 1 hour

/**
 * Reduce a release payload to the (version, tier) the CLI may act on.
 *
 * Every source of "what is the latest release" — the local server's
 * /releases/latest, GitHub's /releases/latest directly, and the one-hour cache
 * file — goes through here, so the hub-v* rule has one home. It previously lived
 * only in `fetchLatestReleaseTag`, which this path never calls: that is why the
 * banner still printed `vhub-v1.1.19-beta.1` after the resolver was fixed.
 *
 * A hub tag means "no information": empty version disables the nag, `optional`
 * disables enforcement. Enforcement is the part that matters — the tier arrives
 * alongside the tag and a `mandatory` one calls process.exit(1) on every CLI
 * invocation.
 */
export function frameworkUpgradeInfo(payload: any): { version: string; tier: 'mandatory' | 'recommended' | 'optional' } {
  const tagName: string = payload?.tagName ?? payload?.tag_name ?? '';
  const rawVersion: string = payload?.version ?? String(tagName || '').replace(/^v/, '');
  const tier = payload?.upgradeTier === 'mandatory' || payload?.upgradeTier === 'recommended'
    ? payload.upgradeTier
    : 'optional';
  // Cache entries carry a version and no tag name, so both fields are checked.
  if (isHubRelease(tagName) || isHubRelease(rawVersion)) return { version: '', tier: 'optional' };
  return { version: rawVersion, tier };
}

export async function checkUpgradeTier(): Promise<void> {
  const cacheFile = path.join(os.homedir(), '.agenfk', 'upgrade-tier-cache.json');

  // Try the local cache first
  try {
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (cached.fetchedAt && (Date.now() - cached.fetchedAt) < UPGRADE_TIER_CACHE_TTL) {
        // Guarded like the live paths. A hub tag cached before this fix would
        // otherwise keep nagging for the rest of the TTL — such caches are
        // sitting on real machines right now.
        const info = frameworkUpgradeInfo({ version: cached.version, upgradeTier: cached.tier });
        applyUpgradeTierAction(info.tier, info.version);
        return;
      }
    }
  } catch {
    // Cache read failed — proceed to live fetch
  }

  let tier: 'mandatory' | 'recommended' | 'optional' = 'optional';
  let latestVersion = '';

  try {
    // Try the local server first (it already caches the result)
    const resp = await axios.get(`${API_URL}/releases/latest`, { timeout: 3000 });
    ({ tier, version: latestVersion } = frameworkUpgradeInfo(resp.data));
  } catch {
    // Server unavailable — fall back to GitHub API directly, with the server's
    // rule (core releaseChannel, BUG 022b229a): newest framework stable by
    // version, tier = the strongest among stables newer than this install.
    try {
      const repo = 'cglab-public/agenfk';
      const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'agenfk-cli' };
      const [latestRes, listRes] = await Promise.allSettled([
        axios.get(`https://api.github.com/repos/${repo}/releases/latest`, { headers, timeout: 5000 }),
        axios.get(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers, timeout: 5000 }),
      ]);
      if (latestRes.status === 'rejected' && listRes.status === 'rejected') return;
      const candidates: any[] = [
        ...(latestRes.status === 'fulfilled' ? [latestRes.value?.data] : []),
        ...(listRes.status === 'fulfilled' && Array.isArray(listRes.value?.data) ? listRes.value.data : []),
      ];
      const winner: any = newestFrameworkStable(candidates);
      const tagName: string = winner?.tag_name ?? '';
      let rawTier: unknown;
      // Never fetch package.json for a hub tag (newestFrameworkStable already
      // excludes them): it would honour whatever tier a Docker-image tag declares.
      if (tagName) {
        const newer = newerFrameworkStables(candidates, CURRENT_VERSION);
        const tags = newer.length ? newer.map((r: any) => r.tag_name as string) : [tagName];
        rawTier = strongestTier(await Promise.all(tags.map(async (tag) => {
          try {
            return (await axios.get(`https://raw.githubusercontent.com/${repo}/${tag}/packages/cli/package.json`, { timeout: 2000 })).data?.agenfkUpgradeTier;
          } catch { return undefined; }
        })));
      }
      ({ tier, version: latestVersion } = frameworkUpgradeInfo({ tag_name: tagName, upgradeTier: rawTier }));
    } catch {
      // Failed to reach GitHub — proceed silently, no tier enforcement
      return;
    }
  }

  // Persist to local upgradeCache
  try {
    const cacheDir = path.join(os.homedir(), '.agenfk');
    if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ tier, version: latestVersion, fetchedAt: Date.now() }));
  } catch {
    // Cache write failed — non-fatal
  }

  applyUpgradeTierAction(tier, latestVersion);
}

function applyUpgradeTierAction(tier: string, latestVersion: string): void {
  // Suppress all warnings when the advertised version is not strictly newer than
  // what's installed — never nag to "upgrade" to an equal or OLDER version (e.g.
  // recommending stable 1.0.4 while on 1.1.0-beta.8). Uses proper semver ordering.
  if (latestVersion && CURRENT_VERSION && !isUpgrade(latestVersion, CURRENT_VERSION)) return;
  if (tier === 'mandatory') {
    console.error(chalk.red.bold('\n⛔ MANDATORY UPGRADE REQUIRED'));
    console.error(chalk.red(`AgEnFK v${latestVersion || 'latest'} is a mandatory upgrade and must be applied before continuing.`));
    console.error(chalk.red('Run: ') + chalk.yellow.bold('agenfk upgrade'));
    console.error('');
    process.exit(1);
  } else if (tier === 'recommended') {
    // Emit on stderr, not stdout: this banner runs in the pre-parse startup path
    // and would otherwise prepend to a command's stdout, corrupting machine-readable
    // output (e.g. `agenfk list --json | jq` → JSONDecodeError). Diagnostics → stderr.
    console.error(chalk.yellow.bold('\n⚠️  Recommended upgrade available'));
    console.error(chalk.yellow(`AgEnFK v${latestVersion || 'latest'} is available with recommended improvements.`));
    console.error(chalk.yellow('Run ') + chalk.bold('agenfk upgrade') + chalk.yellow(' when convenient.\n'));
  }
  // optional: silent — no output
}

program
  // BUG 7f85715b: do NOT register a global `--version` flag here. commander's
  // global version option would intercept `agenfk upgrade --version <ver>`
  // (the form the hub reconciler always uses) and print the CLI version + exit
  // instead of pinning the upgrade target — so pinned/hub upgrades never
  // installed. We bind only `-V` to commander and handle bare `--version`
  // manually at the top level (see below), leaving the long `--version` free
  // for the `upgrade` subcommand's `--version <ver>` option.
  .version(CURRENT_VERSION, '-V', 'output the CLI version number')
  .description('AgEnFK Engineering CLI')
;

registerHubCommands(program);
registerAirlockCommands(program);
registerCiCommands(program);

// Fire-and-forget telemetry for every command invocation (command name only — no args).
program.hook('preAction', (thisCommand, actionCommand) => {
  telemetry.capture('cli_command', {
    command: actionCommand.name(),
    version: CURRENT_VERSION,
  });
  // Surface hub trouble in a line each: a flusher that has given up or is
  // stuck, and events the hub refused that are still in the deadletter (#223).
  // Synchronous, best-effort: no top-level await, swallow every error.
  void warnAboutHub();
});

async function warnAboutHub(): Promise<void> {
  try {
    const hubConfigPath = path.join(os.homedir(), '.agenfk', 'hub.json');
    // Refusals outlive a logout (#223): a deadletter alone is reason to ask.
    const deadletterPath = path.join(os.homedir(), '.agenfk', 'hub-deadletter.jsonl');
    if (!fs.existsSync(hubConfigPath) && !fs.existsSync(deadletterPath)) return;
    const verifyTokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
    if (!fs.existsSync(verifyTokenPath)) return;
    const verifyToken = fs.readFileSync(verifyTokenPath, 'utf8').trim();
    if (!verifyToken) return;
    const { default: axiosLib } = await import('axios');
    const { data } = await axiosLib.get(`${getApiUrl()}/internal/hub/status`, {
      headers: { 'x-agenfk-internal': verifyToken }, timeout: 1500,
    });
    for (const message of hubBannerMessages(data)) console.error(message);
  } catch {
    // Local server not running, banner not relevant.
  }
}

// Report an unrecognized command/subcommand and exit non-zero.
// The program registers a default `.action` (banner + help) which runs for the
// no-command case. Because that action handler exists, Commander never reaches
// its own unknown-command path, so a typo like `agenfk flows show` would
// otherwise silently print the full root help and exit 0, masking the mistake.
// We detect leftover operands in the default action and route them here instead.
function reportUnknownCommand(operands: string[]): never {
  const unknown = operands[0];
  console.error(chalk.red(`error: unknown command '${unknown}'`));
  const available = program.commands.map((c) => c.name());
  const suggestion = available.find(
    (n) => n.startsWith(unknown) || unknown.startsWith(n) || `${unknown}s` === n || `${n}s` === unknown,
  );
  if (suggestion) {
    console.error(chalk.yellow(`(did you mean '${suggestion}'?)`));
  }
  console.error(`\nRun "agenfk --help" to see available commands.`);
  process.exit(1);
}

program
  .action(async () => {
    // If the user passed an unrecognized command/subcommand, the leftover
    // tokens land in program.args. Treat that as a typo, not a help request.
    if (program.args.length > 0) {
      reportUnknownCommand(program.args);
    }

    console.log(chalk.blue(`AgEnFK CLI v${CURRENT_VERSION}`));

    // Check for updates silently. On a prerelease the beta channel counts too, and
    // only a strictly newer release is offered (b60bc8bf: a beta was offered an
    // older stable). One channel failing does not hide the other.
    try {
      const REPO = 'cglab-public/agenfk';
      const notice = await findUpdateNotice(CURRENT_VERSION, (beta) => fetchLatestReleaseTag(REPO, beta));
      if (notice) {
        console.log(chalk.yellow(`\nUpdate available: ${notice.version} (current: ${CURRENT_VERSION})`));
        console.log(chalk.gray(`Run '${notice.command}' to update.`));
      }
    } catch (e) {
      // Silence errors for version check
    }

    program.help();
  });

program
  .command('mcp')
  .description('Start the AgEnFK MCP server (Client stdio mode)')
  .action(() => {
    // Determine server path relative to this CLI file
    // CLI is in packages/cli/dist/index.js
    // Server is in packages/server/dist/index.js
    const serverPath = path.resolve(__dirname, '../../server/dist/index.js');
    
    if (!fs.existsSync(serverPath)) {
      console.error(chalk.red(`Error: MCP server not found at ${serverPath}.`));
      console.error(chalk.yellow('Please ensure the project is built: npm run build'));
      process.exit(1);
    }

    // Pass environment variables to the spawned server
    const env = { ...process.env };
    
    // Spawn the server process and pipe stdio for MCP communication
    const serverProcess = spawn('node', [serverPath], {
      stdio: 'inherit',
      env,
      windowsHide: true
    });

    serverProcess.on('exit', (code) => {
      process.exit(code || 0);
    });
  });

program
  .command('upgrade')
  .description('Check for updates and upgrade to the latest version if available')
  .option('-f, --force', 'Reinstall even if already on the target version (never downgrades: use --version)')
  .option('-b, --beta', 'Include beta/pre-release versions')
  .option('--version <ver>', 'Pin to a specific release version instead of latest (e.g. 0.3.0-beta.22)')
  .option('--json', 'Emit a single JSON line {status, fromVersion, toVersion, error?} on stdout (status: noop|upgraded|failed)')
  .option('--debuglog', 'Enable verbose diagnostic logging in the install script')
  .action(async (options) => {
    const REPO = 'cglab-public/agenfk';
    const isJson: boolean = !!options.json;
    const log = (...a: any[]) => { if (!isJson) console.log(...a); };
    const errLog = (...a: any[]) => { if (!isJson) console.error(...a); };
    const emitResult = (result: { status: 'noop' | 'upgraded' | 'failed'; fromVersion: string; toVersion: string; error?: string }) => {
      if (isJson) process.stdout.write(JSON.stringify(result) + '\n');
      if (result.status === 'failed') process.exit(1);
    };

    /*
     * Never over a development checkout (658ef023). The published build is
     * extracted into the directory this CLI runs from, and when `agenfk` is a
     * symlink into a checkout that directory IS the checkout: an upgrade to
     * 2.0.0-beta.10 once rewrote 28 tracked files and every dist, and the
     * server came back as a different version from the branch being worked
     * on. Refused before any network, `down` or extract; --json says
     * 'failed', which the fleet reconciler records and never self-extracts
     * over.
     */
    const installRoot = path.resolve(__dirname, '../../..');
    if (isDevCheckout(installRoot)) {
      const msg = `This agenfk runs from a development checkout (${installRoot}): it is a git repository, and upgrading would write the published build over its tracked files and dist. `
        + 'Update it as a checkout instead - git pull, npm run build, agenfk restart - or install a separate copy (npx agenfk@latest installs one under ~/.agenfk-system).';
      errLog(chalk.red(msg));
      emitResult({ status: 'failed', fromVersion: CURRENT_VERSION, toVersion: options.version ?? '', error: msg });
      return;
    }

    let resolvedTag = '';
    let targetVersion = '';
    try {
      // Check if services are currently running
      let servicesRunning = false;
      try {
        await axios.get(`${API_URL}/`, { timeout: 2000 });
        servicesRunning = true;
      } catch (e) {
        // Services not running
      }

      try {
        resolvedTag = await resolveReleaseTag(REPO, { version: options.version, beta: options.beta });
      } catch (e: any) {
        const msg = options.version
          ? `Failed to resolve release ${options.version} in ${REPO}: ${e?.message ?? e}`
          : `Failed to fetch latest ${options.beta ? 'beta ' : ''}release from GitHub. Check your network connection or install the "gh" CLI and run "gh auth login".`;
        emitResult({ status: 'failed', fromVersion: CURRENT_VERSION, toVersion: options.version ?? '', error: msg });
        errLog(chalk.red(msg));
        return;
      }

      targetVersion = resolvedTag.replace(/^v/, '');

      // Idempotent skip: target === current and not forced.
      if (targetVersion === CURRENT_VERSION && !options.force) {
        emitResult({ status: 'noop', fromVersion: CURRENT_VERSION, toVersion: targetVersion });
        log(chalk.green(`AgEnFK is already on ${CURRENT_VERSION} (use --force to reinstall)`));
        return;
      }

      // Never a silent downgrade (BUG 3a261573): on a beta, the stable channel's
      // answer is older, and plain `upgrade` used to install it. Only --version,
      // which names the release on purpose, goes backwards.
      // --force stays "reinstall the same version": the shipped /agenfk-upgrade
      // command passed it on every run, so letting it also mean "downgrade"
      // brought the bug straight back (3a261573 review).
      if (!options.version && targetVersion !== CURRENT_VERSION && !isUpgrade(targetVersion, CURRENT_VERSION)) {
        emitResult({ status: 'noop', fromVersion: CURRENT_VERSION, toVersion: targetVersion });
        log(chalk.yellow(`AgEnFK ${CURRENT_VERSION} is newer than the latest ${options.beta ? '' : 'stable '}release (${targetVersion}); not downgrading.`));
        const onBeta = (parseSemver(CURRENT_VERSION)?.pre.length ?? 0) > 0;
        if (!options.beta && onBeta) log(chalk.gray('  This install is on the beta line: agenfk upgrade --beta'));
        log(chalk.gray(`  To install ${targetVersion} anyway: agenfk upgrade --version ${targetVersion}`));
        return;
      }

      // e04dac92: one line now and one when done; the steps are --debuglog's.
      log(targetVersion === CURRENT_VERSION
        ? `Reinstalling AgEnFK ${targetVersion}...`
        : `Upgrading AgEnFK ${CURRENT_VERSION} → ${targetVersion}...`);

      const rootDir = path.resolve(__dirname, '../../..');

      if (servicesRunning) {
        try {
          execSync('node packages/cli/bin/agenfk.js down', { cwd: rootDir, stdio: 'ignore', windowsHide: true });
        } catch (e) { /* ignore */ }
      }

      const tempDir = path.join(os.tmpdir(), `agenfk-upgrade-${Date.now()}`);
      fs.mkdirSync(tempDir, { recursive: true });
      let distTarball: string | null = null;
      try {
        downloadReleaseAsset(REPO, resolvedTag, 'agenfk-dist.tar.gz', path.join(tempDir, 'agenfk-dist.tar.gz'));
        // --exclude: published releases up to v1.1.16-beta.4 were ~half macOS
        // AppleDouble (`._*`) entries; never let them into the install dir
        // (CGLAB-94 / issue #163). The flags and paths follow the tar on PATH
        // (GitHub #208, see tarFlags.ts).
        execSync(upgradeExtractCommand(process.platform, tarVersionText(), path.join(tempDir, 'agenfk-dist.tar.gz'), rootDir), { stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
        // `tar -xzf` deletes nothing, so the install dir keeps files this
        // version dropped — and its own commands/ cannot be asked what is
        // current, because it IS the stale thing. Hand install.mjs the archive
        // so it can prune against the authoritative listing. The temp dir is
        // therefore cleaned up AFTER install.mjs runs, not here.
        distTarball = path.join(tempDir, 'agenfk-dist.tar.gz');
      } catch (e: any) {
        const why = String(e?.stderr || e?.message || e).trim().split('\n').slice(-3).join(' ');
        log(chalk.yellow(`⚠ Could not install the pre-built binary (${why}), falling back to a source build...`));
        fs.rmSync(tempDir, { recursive: true, force: true });
      }

      const installScript = path.join(rootDir, 'scripts', 'install.mjs');
      if (!fs.existsSync(installScript)) {
        // The archive is now kept until install.mjs has run, so this early
        // return is the one path that would otherwise strand it in tmp.
        fs.rmSync(tempDir, { recursive: true, force: true });
        const msg = 'Install script not found. Please upgrade manually from GitHub.';
        emitResult({ status: 'failed', fromVersion: CURRENT_VERSION, toVersion: targetVersion, error: msg });
        errLog(chalk.red(msg));
        return;
      }

      const localAgenfkDir = path.join(rootDir, '.agenfk');
      // tempDir is deliberately kept alive until install.mjs has run, so any
      // throw between here and there must clean it up itself — the outer catch
      // calls emitResult, which process.exit()s past every pending finally.
      try {
      if (stageJsonMigration(localAgenfkDir)) {
        log(chalk.yellow('⚠ Legacy db.json detected — data will be migrated to SQLite on next server start.'));
      }
      } catch (e) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        throw e;
      }

      // --quiet: this command prints the summary, so the installer prints only warnings.
      const debuglogFlag = options.debuglog ? ' --debuglog' : ' --quiet';
      try {
        // BUG 2f491181: `down` ran above, so install.mjs's own reachability
        // probe will read the server as gone and skip the post-upgrade
        // restart. Hand it the pre-`down` truth explicitly so it restarts the
        // server onto the new code. install.mjs is the single owner of the
        // restart now (it spawns `agenfk restart --quiet`); we no longer fire
        // a second `up` here, which would race it for the port.
        // An upgrade never offers the corporate Hub sign-in (INFRA-463).
        execSync(`node scripts/install.mjs${debuglogFlag} --no-hub`, {
          cwd: rootDir,
          stdio: isJson ? 'ignore' : 'inherit',
          env: {
            ...process.env,
            AGENFK_SERVER_WAS_RUNNING: servicesRunning ? '1' : '0',
            // Path via env, never interpolated into the command string: a
            // filesystem path is not shell-safe (see scripts/install.mjs).
            ...(distTarball ? { AGENFK_DIST_TARBALL: distTarball } : {}),
          },
          windowsHide: true,
        });
      } catch (e: any) {
        // Before emitResult: it calls process.exit, which does NOT run pending
        // finally blocks, so the multi-MB tarball would be left in os.tmpdir()
        // on exactly the failure path.
        fs.rmSync(tempDir, { recursive: true, force: true });
        const msg = `Upgrade failed during installation: ${e?.message ?? e}`;
        emitResult({ status: 'failed', fromVersion: CURRENT_VERSION, toVersion: targetVersion, error: msg });
        errLog(chalk.red(msg));
        return;
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }

      log(chalk.green(`✓ ${targetVersion === CURRENT_VERSION ? 'Reinstalled' : 'Upgraded to'} ${targetVersion}${servicesRunning ? ' (server restarting in the background)' : ''}`));

      emitResult({ status: 'upgraded', fromVersion: CURRENT_VERSION, toVersion: targetVersion });
    } catch (error: any) {
      const msg = `Error during upgrade: ${error?.message ?? error}`;
      emitResult({ status: 'failed', fromVersion: CURRENT_VERSION, toVersion: targetVersion || (options.version ?? ''), error: msg });
      errLog(chalk.red(msg));
      errLog(chalk.gray(`Repo: ${REPO}`));
    }
  });

program
  .command('up')
  .description('Bootstrap and start AgEnFK Engineering Framework')
  .option('--debuglog', 'Enable verbose diagnostic logging in the install script')
  .option('--easter-eggs', 'Enable easter egg animations')
  .option('-q, --quiet', 'Do not auto-open the dashboard in a browser window')
  .action(async (options) => {
    const rootDir = path.resolve(__dirname, '../../..');
    // e04dac92: `up` says nothing of its own - start-services.mjs prints the one line.
    // 0. Cleanup zombies — kill the previously persisted API port (if any)
    // plus the default, in case the server crashed without unlinking the file.
    const persistedApiPort = readServerPort();
    if (persistedApiPort && persistedApiPort !== DEFAULT_API_PORT) killPort(persistedApiPort);
    killPort(DEFAULT_API_PORT); // API default
    killPatterns(['packages/server/dist/server.js', 'packages/ui']);

    // 1. Full bootstrap only if dist files are missing
    const startScript = path.join(rootDir, 'scripts', 'start-services.mjs');
    const requiredDists = [
        path.join(rootDir, 'packages/server/dist/server.js'),
        path.join(rootDir, 'packages/storage-sqlite/dist/index.js'),
        path.join(rootDir, 'packages/core/dist/index.js'),
    ];
    const missingDist = requiredDists.some(d => !fs.existsSync(d));

    if (!fs.existsSync(startScript) || missingDist) {
        try {
            const installFlags = options.debuglog ? ' --debuglog' : '';
            execSync(`node scripts/install.mjs${installFlags}`, { cwd: rootDir, stdio: 'inherit', windowsHide: true });
        } catch (e) {
            console.error(chalk.red('Bootstrap failed.'));
            process.exitCode = 1;
            return;
        }
    }
    
    try {
        const startEnv = { ...process.env };
        if (options.easterEggs) startEnv.VITE_EASTER_EGGS = 'true';
        // --quiet suppresses the post-start browser auto-open; the
        // start-services.mjs script reads this env var as the gate.
        if (options.quiet) startEnv.AGENFK_NO_OPEN_BROWSER = '1';
        const start = spawn('node', ['scripts/start-services.mjs'], { cwd: rootDir, stdio: 'inherit', env: startEnv, windowsHide: true });
        start.on('close', (code) => {
            process.exit(code || 0);
        });
    } catch (e) {
        console.error(chalk.red('Failed to start services.'));
    }
  });

program
  .command('down')
  .description('Stop all AgEnFK services (the server, which also serves the board)')
  .action(() => {
    // 24a7b899: the server serves the board, so stopping it stopped the board. A separate
    // vite UI an older version ran is cleared quietly - it is not a service of this one.
    const [server, legacyUi] = killPatterns(['packages/server/dist/server.js', 'packages/ui']);
    for (const f of [...server.failed, ...legacyUi.failed]) console.log(chalk.yellow(`⚠ Could not stop ${f}`));
    if (server.killed > 0) console.log(chalk.green('✓ AgEnFK stopped'));
    else if (server.failed.length === 0) console.log(chalk.gray('AgEnFK was not running'));
    else process.exitCode = 1;
  });

program
  .command('kill')
  .description('Force kill all AgEnFK related processes and ports (aggressive cleanup)')
  .action(() => {
    // Kill by port
    const killApiPort = readServerPort() ?? DEFAULT_API_PORT;
    const results: KillResult[] = [killPort(killApiPort)];
    if (killApiPort !== DEFAULT_API_PORT) results.push(killPort(DEFAULT_API_PORT));

    // Kill by pattern: the API server, UI processes an older version left, MCP servers.
    // (Not by port 5173: that is vite's default, and a user's own dev server is not ours.)
    results.push(...killPatterns(['packages/server/dist/server.js', 'packages/ui', 'packages/server/dist/index.js']));

    const killed = results.reduce((n, r) => n + r.killed, 0);
    const failed = results.flatMap(r => r.failed);
    for (const f of failed) console.log(chalk.yellow(`⚠ Could not kill ${f}`));
    if (killed > 0) console.log(chalk.green(`✓ Killed ${killed} AgEnFK process${killed === 1 ? '' : 'es'}`));
    else if (failed.length === 0) console.log(chalk.gray('No AgEnFK processes were running'));
    if (failed.length > 0) process.exitCode = 1;
  });

program
  .command('restart')
  .description('Restart all AgEnFK services')
  .option('-q, --quiet', 'Do not auto-open the dashboard in a browser window (used by fleet-upgrade auto-restart)')
  .action(async (options) => {
    const rootDir = path.resolve(__dirname, '../../..');
    // Call 'down'. Its "stopped" line would only repeat what `up` says next;
    // a warning it raises (a server it could not stop) is passed on.
    let downOut = '';
    try {
      downOut = String(execSync('node packages/cli/bin/agenfk.js down', { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }) ?? '');
    } catch (e: any) {
      downOut = String(e?.stdout ?? '');
    }
    for (const line of downOut.split('\n')) if (line.includes('⚠')) console.log(line);

    // Call 'up' in the foreground - start-services detaches the server itself and
    // exits once it reports its port, so waiting costs nothing and its one line
    // (and any warning: a moved port, a server that never reported) reaches the
    // terminal. --quiet passes through so a fleet-driven restart doesn't pop a
    // new browser tab on the user's machine.
    const upArgs = ['packages/cli/bin/agenfk.js', 'up'];
    if (options.quiet) upArgs.push('--quiet');
    const up = spawnSync('node', upArgs, { cwd: rootDir, stdio: 'inherit', windowsHide: true });
    if (up.error || up.status !== 0) {
      console.error(chalk.red(`Failed to restart: ${up.error?.message ?? `agenfk up exited ${up.status}`}`));
      process.exitCode = 1;
    }
  });

/**
 * `agenfk ui --terminal [tab|pane]` (GH-458): the read-only board in the terminal.
 * No mode runs it here; `tab` and `pane` open it inside herdr, in a new tab of the
 * current workspace or a side pane of the current tab, relaunching it plain there.
 */
async function terminalBoard(options: { project?: string; filter?: string; mode?: string }): Promise<void> {
    if (options.mode !== undefined && options.mode !== 'tab' && options.mode !== 'pane') {
      console.error(chalk.red(`--terminal takes tab or pane, not "${options.mode}".`));
      process.exitCode = 1;
      return;
    }
    const projectId = options.project || findProjectId(process.cwd());
    if (!projectId) {
      console.error(chalk.red('No project here: run inside an agenfk project, or pass --project <id> (see agenfk list-projects).'));
      process.exitCode = 1;
      return;
    }
    if (options.mode) {
      const { inHerdr, launchInHerdr } = await import('./board/herdr.js');
      if (inHerdr(process.env)) {
        // This very CLI, not whatever `agenfk` the pane's PATH finds first.
        const argv = [process.execPath, process.argv[1], 'ui', '--terminal', '--project', projectId];
        if (options.filter) argv.push('--open', options.filter);
        try {
          launchInHerdr(options.mode as 'tab' | 'pane', process.env, argv, { cwd: process.cwd() });
          return;
        } catch (e: any) {
          console.error(chalk.red(`Could not open the board in herdr: ${e?.message ?? e}`));
          process.exitCode = 1;
          return;
        }
      }
      // Never fall back to running here: whoever asked for a tab or a pane (an
      // agent, often) is not looking at this terminal, and the board would run
      // unseen and never exit.
      console.error(chalk.red(`--terminal ${options.mode} opens the board in herdr, and this is not inside herdr. Run agenfk ui --terminal to show it here.`));
      process.exitCode = 1;
      return;
    }
    const { runBoard } = await import('./board/run.js');
    try {
      await runBoard({ apiUrl: API_URL, projectId, filter: options.filter, selfArgv: [process.execPath, process.argv[1]] });
    } catch (e: any) {
      console.error(chalk.red(`Could not load the board from ${API_URL}: ${e?.message ?? e}. Is the server up? (agenfk up)`));
      process.exitCode = 1;
    }
}

program
  .command('ui')
  .description('Open the dashboard: the desktop app when there is one, otherwise the browser')
  .option('--open <itemId>', 'Open the dashboard with that item highlighted (deep-links the Search Box to the item id)')
  .option('--details', 'With --open: open the card itself, on its Overview tab (where a step is approved), instead of only highlighting it')
  .option('--web', 'Force the browser, even when the desktop app is installed or running')
  .option('--terminal [mode]', 'Show the board in the terminal instead (read-only, live): here, or inside herdr in a new tab (tab) or a side pane (pane). Piped, it prints once')
  .option('--project <id>', 'With --terminal: the project to show (default: the current directory\'s project)')
  .action(async (options: { open?: string; web?: boolean; details?: boolean; terminal?: string | boolean; project?: string }) => {
    if (options.terminal !== undefined) {
      await terminalBoard({
        project: options.project,
        filter: options.open?.trim() || undefined,
        mode: options.terminal === true ? undefined : String(options.terminal),
      });
      return;
    }
    console.log(chalk.cyan('🌐 Opening UI...'));

    const rootDir = path.resolve(__dirname, '../../..');
    const base = resolveDashboardUrl(rootDir);

    let uiUrl = base;
    if (options.open !== undefined) {
      const itemId = options.open.trim();
      if (!itemId) {
        console.error(chalk.red('Error: --open requires a non-empty item id.'));
        process.exitCode = 1;
        return;
      }
      // Deep-link: ?item=<id> makes the board pre-fill the Search Box with the
      // id and run the search (drill-down + highlight + scroll). ?project opens
      // the board on the project the ITEM belongs to — resolved from the server
      // (the item id uniquely identifies it); the cwd's project is only a
      // fallback for when the server is unreachable, since opening the board on
      // the wrong project would silently switch the user's board and show
      // NOT FOUND for a perfectly valid item.
      let projectId = await resolveItemProjectId(itemId);
      if (!projectId) projectId = findProjectId(process.cwd());
      uiUrl = buildUiOpenUrl(base, itemId, projectId, options.details ? { view: 'overview' } : {});
    }

    console.log(chalk.white(`Dashboard: ${uiUrl}`));

    /*
     * THE DESKTOP APP FIRST, when there is one (cb05216e).
     *
     * This opened a browser unconditionally, and the browser surface does not
     * have the projects tree, the terminals or the preload bridge - the app
     * serves the same bundle, so the two look alike and only one of them can do
     * the things people come here for. The case that made it obvious: the app
     * is open on screen and this puts a tab next to it.
     */
    const appCandidates = process.platform === 'darwin'
      ? [
          '/Applications/AgEnFK.app',
          path.join(os.homedir(), 'Applications', 'AgEnFK.app'),
          // The build from source, which is where development happens.
          path.resolve(rootDir, 'packages/desktop/release/mac-arm64/AgEnFK.app'),
          path.resolve(rootDir, 'packages/desktop/release/mac/AgEnFK.app'),
        ].filter(p => fs.existsSync(p))
      : [];

    /*
     * Matched on the BUNDLE ID, not on "is some Electron running". Every
     * Electron app on the machine would answer yes to the looser question, and
     * the command would then try to focus somebody else's editor.
     */
    let appIsRunning = false;
    if (process.platform === 'darwin') {
      try {
        execSync('pgrep -f "AgEnFK.app/Contents/MacOS/AgEnFK"', { stdio: 'ignore', windowsHide: true });
        appIsRunning = true;
      } catch { /* not running, which is not an error */ }
    }

    const target = chooseOpenTarget({
      forceWeb: options.web === true,
      appIsRunning,
      installedApps: appCandidates,
    });

    if (target.kind === 'desktop') {
      // `open -a` FOCUSES a running app rather than starting a second one, and
      // the main process holds a single-instance lock anyway - so a second
      // launch would exit silently and look like this did nothing.
      console.log(chalk.cyan(`Opening the desktop app (${target.why}). Use --web for the browser.`));
      try {
        execFileSync('open', ['-a', target.appPath], { stdio: 'ignore', windowsHide: true });
        return;
      } catch {
        // Falls through to the browser rather than failing: a dashboard in the
        // wrong surface beats no dashboard.
        console.log(chalk.yellow('Could not open the desktop app; falling back to the browser.'));
      }
    } else {
      console.log(chalk.white(`Opening the browser (${target.why}).`));
    }

    try {
      if (isMinGW()) {
        try {
          execSync(`cygstart "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
        } catch {
          // `start`'s first quoted argument is the window TITLE: without the empty one it opened nothing.
          execSync(`start "" "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
        }
      } else if (process.platform === 'win32') {
        // PowerShell, cmd, the desktop app: native Windows had no branch, so the
        // browser never opened outside Git Bash (#208 - CI under a native PATH).
        execSync(`start "" "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
      } else if (fs.existsSync('/proc/version') && fs.readFileSync('/proc/version', 'utf8').match(/(Microsoft|WSL)/i)) {
        execSync(`cmd.exe /c start "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
      } else if (process.platform === 'linux') {
        execSync(`xdg-open "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
      } else if (process.platform === 'darwin') {
        execSync(`open "${uiUrl}"`, { stdio: 'ignore', windowsHide: true });
      }
    } catch (e) {
      // Ignore errors if browser launch fails
    }
  });

program
  .command('list-projects')
  .description('List all projects')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    try {
      const { data: projects } = await axios.get(`${API_URL}/projects`);
      if (program.opts().toon || options.json) {
        console.log(structuredOutput(projects));
        return;
      }
      console.table(projects.map((p: any) => ({
        ID: p.id,
        Name: p.name,
        Created: new Date(p.createdAt).toLocaleDateString()
      })));
    } catch (error: any) {
      console.error(chalk.red('Error listing projects:'), error.message);
    }
  });

program
  .command('current-project')
  .description('Print the current project id (resolved from the nearest .agenfk/local.json, else a legacy projectId in .agenfk/project.json)')
  .option('--json', 'Output as JSON (includes server-side project details when reachable)')
  .action(async (options) => {
    const here = requireCwdProject();
    if (!here) return;
    const { projectId, root } = here;
    if (program.opts().toon || options.json) {
      let details: any = { projectId };
      try {
        const { data } = await axios.get(`${API_URL}/projects/${projectId}`);
        details = { projectId, name: data.name, description: data.description };
      } catch (error: any) {
        if (error.response?.status === 404) {
          console.error(chalk.yellow(`Warning: project ${projectId} is not known to the server — ${path.join(root, '.agenfk')} may point at a deleted project.`));
        }
        // Otherwise the server is unreachable — the id alone is still useful offline.
      }
      console.log(structuredOutput(details));
      return;
    }
    console.log(projectId);
  });

program
  .command('create-project <name>')
  .description('Create a new project')
  .option('-d, --description <desc>', 'Project description', '')
  .action(async (name, options) => {
    try {
      const { data } = await axios.post(`${API_URL}/projects`, { name, description: options.description });
      console.log(chalk.green(`Created project: ${data.name} (ID: ${data.id})`));
    } catch (error: any) {
      console.error(chalk.red('Error creating project:'), error.message);
    }
  });

/** Whether the install opted into MCP (`withMcp` in ~/.agenfk/config.json, written by install.mjs). CLI-only is the default. */
function installChoseMcp(): boolean {
    try {
        const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.agenfk', 'config.json'), 'utf8'));
        return cfg?.withMcp === true;
    } catch {
        return false;
    }
}

/**
 * Configure Claude Code IDE integration for an AgEnFK project directory.
 * Registers the agenfk MCP server via `claude mcp add --scope user` (the official
 * Claude Code CLI approach) and updates permissions in settings.local.json.
 * Safe to re-run — removes any existing registration before adding.
 *
 * Returns true on success, false if claude CLI is unavailable or dbPath cannot
 * be determined.
 *
 * `whenMissing` is required, because the right answer depends on the caller
 * (BUG 5cc7de1e): after `agenfk init` the step is optional - CLI-only is the
 * default and a Codex, Cursor or pi machine has no `claude` - so it is skipped
 * with one grey line; `agenfk configure-ide` asked for exactly this, so a
 * missing `claude` stays an error there. A db path that cannot be found is
 * treated the same way: a warning after init, an error for configure-ide.
 * init calls this only on a --with-mcp install (BUG 98aab7b6).
 */
function configureClaudeCodeIde(rootDir: string, whenMissing: 'skip' | 'error'): boolean {
    // Require the claude CLI. Every launch of claude goes through runTool: on
    // Windows it is a .cmd shim or a native .exe, found on PATH only (BUG ad57c267).
    if (runTool('claude', ['--version'], { stdio: 'ignore' }).status !== 0) {
        if (whenMissing === 'skip') {
            console.log(chalk.gray('Claude Code (the claude CLI) was not found, so its IDE setup was skipped; the agenfk CLI works without it. To add its MCP integration later, run: agenfk configure-ide'));
            return false;
        }
        console.error(chalk.red('Error: claude CLI not found in PATH.'));
        console.error(chalk.gray('Install Claude Code from https://claude.ai/download and try again.'));
        return false;
    }

    // Resolve dbPath: ~/.agenfk/config.json → legacy mcpServers in settings.json
    let dbPath = '';
    const agenfkConfigPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (fs.existsSync(agenfkConfigPath)) {
        try {
            const cfg = JSON.parse(fs.readFileSync(agenfkConfigPath, 'utf8'));
            dbPath = cfg.dbPath || '';
        } catch {}
    }
    if (!dbPath) {
        // Fall back to legacy mcpServers entry
        const globalSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
        if (fs.existsSync(globalSettingsPath)) {
            try {
                const s = JSON.parse(fs.readFileSync(globalSettingsPath, 'utf8'));
                dbPath = s.mcpServers?.agenfk?.env?.AGENFK_DB_PATH || '';
            } catch {}
        }
    }
    if (!dbPath) {
        if (whenMissing === 'skip') {
            console.log(chalk.yellow('Claude Code\'s MCP setup was skipped: could not determine AGENFK_DB_PATH. Run "agenfk up", then: agenfk configure-ide'));
            return false;
        }
        console.error(chalk.red('Could not determine AGENFK_DB_PATH.'));
        console.error(chalk.gray('Run "agenfk up" first to complete the installation.'));
        return false;
    }

    // The agenfk launcher the installer wrote into ~/.local/bin, in a form
    // Claude Code can start on this platform (BUG 3a939855).
    const serverCommand = claudeMcpServerCommand(process.platform, installedAgenfkBin(process.platform, os.homedir()));

    // Remove any existing registration (idempotent; non-zero when there is none)
    runTool('claude', ['mcp', 'remove', 'agenfk'], { stdio: 'ignore' });

    // Register via the official claude mcp add CLI (user scope = available in all projects)
    const result = runTool('claude', [
        'mcp', 'add',
        '--transport', 'stdio',
        '--scope', 'user',
        '-e', `AGENFK_DB_PATH=${dbPath}`,
        '--',
        'agenfk',
        ...serverCommand
    ], { stdio: 'inherit' });

    if (result.status !== 0) {
        console.error(chalk.red('claude mcp add failed. Run "claude mcp get agenfk" to check the current state.'));
        return false;
    }
    console.log(chalk.green('✓ Registered agenfk MCP server (user scope) via claude mcp add'));

    // Clean up legacy mcpServers key from ~/.claude/settings.json if present
    const globalSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    if (fs.existsSync(globalSettingsPath)) {
        try {
            const s = JSON.parse(fs.readFileSync(globalSettingsPath, 'utf8'));
            if (s.mcpServers) {
                delete s.mcpServers;
                fs.writeFileSync(globalSettingsPath, JSON.stringify(s, null, 2), 'utf8');
                console.log(chalk.gray('  Removed legacy mcpServers from ~/.claude/settings.json'));
            }
        } catch {}
    }

    // Clean up legacy .mcp.json and enabledMcpjsonServers from .claude/settings.json
    const mcpJsonPath = path.join(rootDir, '.mcp.json');
    if (fs.existsSync(mcpJsonPath)) {
        try {
            const mcpJson = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'));
            if (mcpJson.mcpServers?.agenfk) {
                delete mcpJson.mcpServers.agenfk;
                if (Object.keys(mcpJson.mcpServers).length === 0) {
                    fs.unlinkSync(mcpJsonPath);
                    console.log(chalk.gray('  Removed legacy .mcp.json'));
                } else {
                    fs.writeFileSync(mcpJsonPath, JSON.stringify(mcpJson, null, 2), 'utf8');
                }
            }
        } catch {}
    }
    const claudeDir = path.join(rootDir, '.claude');
    const projectSettingsPath = path.join(claudeDir, 'settings.json');
    if (fs.existsSync(projectSettingsPath)) {
        try {
            const ps = JSON.parse(fs.readFileSync(projectSettingsPath, 'utf8'));
            if (ps.enabledMcpjsonServers || ps.mcpServers) {
                delete ps.enabledMcpjsonServers;
                delete ps.mcpServers;
                if (Object.keys(ps).length === 0) {
                    fs.unlinkSync(projectSettingsPath);
                    console.log(chalk.gray('  Removed empty .claude/settings.json'));
                } else {
                    fs.writeFileSync(projectSettingsPath, JSON.stringify(ps, null, 2), 'utf8');
                    console.log(chalk.gray('  Cleaned up .claude/settings.json'));
                }
            }
        } catch {}
    }

    // Write MCP tool permissions to settings.local.json (machine-specific, not committed)
    if (!fs.existsSync(claudeDir)) {
        fs.mkdirSync(claudeDir, { recursive: true });
    }
    const localSettingsPath = path.join(claudeDir, 'settings.local.json');
    let localSettings: any = {};
    if (fs.existsSync(localSettingsPath)) {
        try {
            localSettings = JSON.parse(fs.readFileSync(localSettingsPath, 'utf8'));
        } catch {}
    }
    delete localSettings.mcpServers;
    if (!localSettings.permissions) localSettings.permissions = {};
    if (!localSettings.permissions.allow) localSettings.permissions.allow = [];
    const mcpPermissions = [
        'mcp__agenfk__list_projects', 'mcp__agenfk__list_items',
        'mcp__agenfk__get_item', 'mcp__agenfk__create_item',
        'mcp__agenfk__update_item', 'mcp__agenfk__add_comment',
        'mcp__agenfk__workflow_gatekeeper', 'mcp__agenfk__review_changes',
        'mcp__agenfk__test_changes',
        'mcp__agenfk__analyze_request', 'mcp__agenfk__get_server_info',
        'mcp__agenfk__add_context', 'mcp__agenfk__delete_item',
        'mcp__agenfk__log_test_result', 'mcp__agenfk__update_project',
    ];
    for (const perm of mcpPermissions) {
        if (!localSettings.permissions.allow.includes(perm)) {
            localSettings.permissions.allow.push(perm);
        }
    }
    fs.writeFileSync(localSettingsPath, JSON.stringify(localSettings, null, 2), 'utf8');
    console.log(chalk.green(`✓ Updated MCP tool permissions in ${localSettingsPath}`));

    return true;
}

program
  .command('init [name]')
  .description('Link this directory to an AgEnFK project: create one (<name>) or link an existing one (--project <id>). Note: Ensure API server is running')
  .option('-d, --description <desc>', 'Project description', '')
  .option('--project <id>', 'Link this directory (a fresh clone, say) to an existing project instead of creating one')
  .addHelpText('after', `
Project files (CGLAB-625):
  .agenfk/project.json  the repository's shared settings (verifyCommand, flow, ...): committed
  .agenfk/local.json    this machine's projectId: git-ignored (init adds .agenfk/local.json to .gitignore if git does not ignore it already)

projectId is a row id in this machine's database, so it never goes in project.json.
Re-running init in a repository whose project.json still carries a projectId moves it into local.json,
if this machine's server has that project; --project <id> links to the project you name instead.`)
  .action(async (name, options) => {
    try {
        const { data: serverInfo } = await axios.get(`${API_URL}/`);
        console.log(chalk.green('Connected to AgEnFK API Server.'));

        const rootDir = process.cwd();
        const localFile = path.join(rootDir, '.agenfk', 'local.json');

        // A worktree is one card's tree and takes its project from the main checkout:
        // local.json, a stripped project.json or a .gitignore line written here would land in the card.
        const worktree = linkedWorktreeOf(rootDir);
        if (worktree) {
            console.error(chalk.red(`Refusing to run agenfk init in a git worktree: ${rootDir} is a worktree of ${worktree.main}, and takes its project from there. Run it in the main checkout: cd ${inMainCheckout(worktree, rootDir)} && agenfk init${options.project ? ` --project ${options.project}` : name ? ` ${name}` : ''}`));
            process.exit(1);
            return;
        }

        /** The ignore rule, said out loud when init had to add it. */
        const ignoreLocal = () => {
            if (ensureLocalIgnored(rootDir) === 'added') {
                console.log(chalk.green(`Added ${LOCAL_FILE_REL} to .gitignore: the project id is this machine's. Commit .gitignore.`));
            }
        };
        /** Says what became of an id the shared file carried, and what - if anything - there is to commit. */
        const reportStripped = (id: string | null, linkedTo?: string) => {
            if (!id) return;
            // The same id going into local.json is ONE event, a move; a different one was dropped.
            console.log(chalk.green(id === linkedTo
                ? `Moved projectId ${id} from .agenfk/project.json into ${LOCAL_FILE_REL}: the id is this machine's.`
                : `Removed projectId ${id} from .agenfk/project.json: the id is this machine's and lives in ${LOCAL_FILE_REL}.`));
            if (projectFileTracked(rootDir)) {
                console.log(chalk.gray('Commit .agenfk/project.json so the id leaves version control. Other machines link with agenfk init <name>, or agenfk init --project <id> with an id from their own server.'));
            }
        };
        /** Link this directory: local.json FIRST, so a failed write never loses the id; then out of the shared file. */
        const link = (projectId: string): string => {
            const written = writeLocalProjectId(rootDir, projectId);
            reportStripped(stripLegacyProjectId(rootDir), projectId);
            ignoreLocal();
            return written;
        };

        // A project inside a project is legal (a monorepo's subproject) and easy to make by accident.
        const enclosing = resolveProjectIdentity(rootDir);
        if ((name || options.project) && enclosing && enclosing.root !== path.resolve(rootDir)) {
            console.log(chalk.yellow(`Note: this directory is inside ${enclosing.root}, which is already an AgEnFK project. This makes a separate project nested inside it.`));
        }

        let projectId: string;
        let projectName: string;

        if (options.project) {
            // Named explicitly, it wins over whatever local.json or a legacy project.json says.
            let existing: any;
            try {
                ({ data: existing } = await axios.get(`${API_URL}/projects/${encodeURIComponent(options.project)}`));
            } catch (e: any) {
                const why = e?.response?.status === 404 ? 'the server has no such project' : (e?.response?.data?.error || e?.message);
                console.error(chalk.red(`Cannot link to project ${options.project}: ${why}. agenfk list-projects lists the projects this server has.`));
                process.exit(1);
                return;
            }
            projectId = existing.id;
            projectName = existing.name;
            // Two copies of one repository as one project share one root: each verify moves it.
            const other = typeof existing.projectRoot === 'string' ? existing.projectRoot : '';
            if (other && fs.existsSync(other) && realDirOf(other) !== realDirOf(rootDir)) {
                console.log(chalk.yellow(`Warning: project ${projectName} already lives in ${other} on this machine. Linking this copy too makes both one project with one root, and a verify from either moves it. To work on it in parallel, use a git worktree (agenfk worktree create <itemId>) instead of a second copy.`));
            }
            console.log(chalk.green(`Linked to project: ${projectName} (ID: ${projectId})`));
        } else {
            // Already linked here: say so, and drop any stale id the shared file still carries.
            const linked = existsLocalId(localFile);
            if (linked) {
                reportStripped(stripLegacyProjectId(rootDir));
                ignoreLocal();
                console.log(chalk.yellow(`Current directory is already initialized with Project ID: ${linked}`));
                return;
            }

            // From before the split: the shared file names an id. Move it - if it is this server's.
            const legacy = readLegacyProjectId(rootDir);
            if (legacy) {
                let status: 'known' | 'foreign' | 'error' = 'known';
                let why = '';
                try { await axios.get(`${API_URL}/projects/${encodeURIComponent(legacy)}`); }
                catch (e: any) {
                    status = e?.response?.status === 404 ? 'foreign' : 'error';
                    why = e?.response?.data?.error || e?.message || String(e);
                }
                if (status === 'error') {
                    console.error(chalk.red(`Could not check project ${legacy}, which .agenfk/project.json names: ${why}. Nothing was changed.`));
                    process.exit(1);
                    return;
                }
                if (status === 'known') {
                    // This directory IS that project: a name must not make a second, empty one.
                    link(legacy);
                    if (name) console.log(chalk.yellow(`"${name}" was not created: this directory is already project ${legacy}.`));
                    return;
                }
                if (!name) {
                    console.log(chalk.yellow(`.agenfk/project.json names project ${legacy}, which this server does not have: it is another machine's id, committed. Nothing was changed.`));
                    console.log(chalk.white('  agenfk init --project <id>       link this directory to one of your projects (agenfk list-projects lists them)'));
                    console.log(chalk.white('  agenfk init <project-name>       create a new project'));
                    return;
                }
                // A foreign id and a name: create below; link() drops the foreign id.
            }

            if (name) {
                console.log(chalk.blue(`Creating new project: ${name}...`));
                const { data: newProj } = await axios.post(`${API_URL}/projects`, {
                    name,
                    description: options.description
                });
                projectId = newProj.id;
                projectName = newProj.name;
                console.log(chalk.green(`Created project: ${projectName} (ID: ${projectId})`));
            } else {
                console.log(chalk.blue('\nListing existing projects:'));
                const { data: projects } = await axios.get(`${API_URL}/projects`);
                console.table(projects.map((p: any) => ({
                  ID: p.id.substring(0, 8),
                  Name: p.name,
                  Created: new Date(p.createdAt).toLocaleDateString()
                })));

                console.log(chalk.yellow('\nTo initialize this directory, use:'));
                console.log(chalk.white('  agenfk init <project-name>       create a new project'));
                console.log(chalk.white('  agenfk init --project <id>       link an existing one (a fresh clone, say)'));
                return;
            }
        }

        const written = link(projectId);
        console.log(chalk.green(`\n✨ Initialized project in ${written}`));
        console.log(chalk.gray('You can now start creating items with "agenfk create <type> [title]"'));

        /*
         * BUG 98aab7b6: only a --with-mcp install gets the MCP server at init.
         * CLI-only is the default, and install.mjs removes the registration
         * for it ("Ensuring CLI-only mode"); registering here, at user scope,
         * undid that for every project. configure-ide still does it on demand.
         */
        if (!installChoseMcp()) {
            console.log(chalk.gray('CLI-only install: Claude Code\'s agenfk MCP server was not registered. To add it to this project: agenfk configure-ide; to opt the whole install into MCP (every project and client): agenfk integration install claude --with-mcp'));
            return;
        }
        // Past this point the project exists: a failure is the IDE step's,
        // never the API server's, which the catch below would claim.
        try {
            configureClaudeCodeIde(rootDir, 'skip');
        } catch (ideErr: any) {
            console.log(chalk.yellow(`The project was initialized, but Claude Code's MCP setup failed: ${ideErr?.message ?? ideErr}. To retry: agenfk configure-ide`));
        }

    } catch (e: any) {
        console.error(chalk.red(`Could not connect to API server at ${API_URL}. Is it running?`));
        if (e.response) {
            console.error(chalk.red(`Server Error: ${e.response.data.error || e.message}`));
        }
    }
  });

/** Where `dir` (inside worktree `wt`) sits in the main checkout - a monorepo subproject keeps its subpath. `dir` itself outside a worktree. */
function inMainCheckout(wt: { top: string; main: string } | null, dir: string): string {
  return wt ? path.join(wt.main, path.relative(wt.top, path.resolve(dir))) : dir;
}

/** realpath, or the path itself when it cannot be resolved. */
function realDirOf(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

/** The id `<file>` (a local.json) names, or null. */
function existsLocalId(file: string): string | null {
  try { return readLocalProjectFile(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

program
  .command('configure-ide')
  .description('Set up the Claude Code MCP integration for an already-initialized project: registers the agenfk MCP server with `claude mcp add` and its permissions in .claude/settings.local.json. Safe to re-run.')
  .action(() => {
    const rootDir = process.cwd();
    // A card's worktree is not where the IDE integration belongs: it would write into the card's tree.
    const worktree = linkedWorktreeOf(rootDir);
    if (worktree) {
        console.error(chalk.red(`Error: ${rootDir} is a git worktree of ${worktree.main}. Run agenfk configure-ide in the main checkout.`));
        process.exit(1);
        return;
    }
    // Initialized HERE: this directory's own .agenfk names a project (CGLAB-625: local.json, or a legacy id).
    const here = resolveProjectIdentity(rootDir);

    if (!here?.projectId || here.root !== path.resolve(rootDir)) {
        console.error(chalk.red('Error: No AgEnFK project found in the current directory.'));
        console.error(chalk.gray('Run "agenfk init" first to initialize a project here.'));
        process.exit(1);
    }

    console.log(chalk.blue('Configuring Claude Code IDE integration...'));
    const ok = configureClaudeCodeIde(rootDir, 'error');

    // Each failure inside configureClaudeCodeIde already printed its own cause
    // (no claude CLI, no db path, `claude mcp add` failed); a generic line here
    // named a legacy settings.json mechanism that is not the cause (5cc7de1e review).
    if (!ok) process.exit(1);

    console.log(chalk.green('\n✓ IDE configuration complete.'));
    console.log(chalk.gray('Restart Claude Code for the changes to take effect.'));
  });

const integrationCommand = program
  .command('integration')
  .description('Manage individual AI editor and agent integrations');

integrationCommand
  .command('list')
  .description('List supported integrations')
  .action(() => {
    console.table(
      Object.entries(INTEGRATION_LABELS).map(([id, label]) => ({
        ID: id,
        Name: label,
      }))
    );
  });

integrationCommand
  .command('install <platform>')
  .description('Install one or all integrations. Use "all" to install everything.')
  .option('-y, --yes', 'Skip confirmation prompt')
  .option('--with-mcp', 'Also register the agenfk MCP server (MCP is opt-in; CLI-only by default)')
  .option('--no-mcp', 'Force CLI-only: do not register the agenfk MCP server')
  .action((platform, options) => {
    const installAll = platform.trim().toLowerCase() === 'all';
    const allPlatforms = Object.keys(INTEGRATION_LABELS);
    const targets: string[] = installAll
      ? allPlatforms
      : [resolveIntegrationPlatform(platform)];

    const labels = targets.map(p => INTEGRATION_LABELS[p]).join(', ');
    if (!options.yes) {
      console.log(chalk.cyan(`This will install: ${labels}`));
      console.log(chalk.gray('Use -y/--yes to skip this prompt in scripts.'));
    }

    let rulesScope = '';
    try {
      if (fs.existsSync(agenfkConfigPath())) {
        const cfg = JSON.parse(fs.readFileSync(agenfkConfigPath(), 'utf8'));
        if (cfg.rulesScope) rulesScope = cfg.rulesScope;
      }
    } catch {}

    for (const p of targets) {
      console.log(chalk.blue(`Installing ${INTEGRATION_LABELS[p]}...`));
      const args = [`--only=${p}`];
      if (rulesScope) args.push(`--rules-scope=${rulesScope}`);
      // --no-mcp takes precedence over --with-mcp, matching install.mjs.
      if (options.mcp === false) args.push('--no-mcp');
      else if (options.withMcp) args.push('--with-mcp');
      runIntegrationScript('install.mjs', args);
    }

    const paused = getPausedIntegrations();
    const remaining = paused.filter(p => !targets.includes(p));
    setPausedIntegrations(remaining);

    console.log(chalk.green(`✔ Installed: ${labels}`));
  });

integrationCommand
  .command('uninstall <platform>')
  .description('Uninstall one or all integrations. Use "all" to uninstall everything.')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action((platform, options) => {
    const uninstallAll = platform.trim().toLowerCase() === 'all';
    const allPlatforms = Object.keys(INTEGRATION_LABELS);
    const targets: string[] = uninstallAll
      ? allPlatforms
      : [resolveIntegrationPlatform(platform)];

    const labels = targets.map(p => INTEGRATION_LABELS[p]).join(', ');
    if (!options.yes) {
      console.log(chalk.yellow(`This will uninstall: ${labels}`));
      console.log(chalk.gray('Use -y/--yes to skip this prompt in scripts.'));
    }

    for (const p of targets) {
      console.log(chalk.blue(`Uninstalling ${INTEGRATION_LABELS[p]}...`));
      runIntegrationScript('uninstall.mjs', [`--only=${p}`, '--yes']);
    }

    const existing = getPausedIntegrations();
    const updated = Array.from(new Set([...existing, ...targets]));
    setPausedIntegrations(updated);

    console.log(chalk.green(`✔ Uninstalled: ${labels}`));
  });


// ---------------------------------------------------------------------------
// agenfk pause <platform|all> — temporarily disable integration(s)
// ---------------------------------------------------------------------------
program
  .command('pause <platform>')
  .description('Pause one or all integrations (removes MCP config and skills). Use "all" to pause everything.')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action((platform, options) => {
    const allPlatforms = Object.keys(INTEGRATION_LABELS);
    const pauseAll = platform.trim().toLowerCase() === 'all';

    const targets: string[] = pauseAll
      ? allPlatforms
      : [resolveIntegrationPlatform(platform)];

    const labels = targets.map(p => INTEGRATION_LABELS[p]).join(', ');
    if (!options.yes) {
      console.log(chalk.yellow(`This will pause: ${labels}`));
      console.log(chalk.gray('Use -y/--yes to skip this prompt in scripts.'));
    }

    for (const p of targets) {
      console.log(chalk.blue(`Pausing ${INTEGRATION_LABELS[p]}...`));
      runIntegrationScript('uninstall.mjs', [`--only=${p}`, '--yes']);
    }

    const existing = getPausedIntegrations();
    const updated = Array.from(new Set([...existing, ...targets]));
    setPausedIntegrations(updated);

    console.log(chalk.green(`✔ Paused: ${labels}`));
    console.log(chalk.gray('Run `agenfk resume` to restore.'));
  });

// ---------------------------------------------------------------------------
// agenfk resume <platform|all> — restore paused integration(s)
// ---------------------------------------------------------------------------
program
  .command('resume <platform>')
  .description('Resume one or all paused integrations. Use "all" to resume everything.')
  .option('-y, --yes', 'Skip confirmation prompt')
  .action((platform, options) => {
    const resumeAll = platform.trim().toLowerCase() === 'all';
    const paused = getPausedIntegrations();

    const targets: string[] = resumeAll
      ? paused
      : (() => {
          const p = resolveIntegrationPlatform(platform);
          if (!paused.includes(p)) {
            console.log(chalk.yellow(`${INTEGRATION_LABELS[p]} is not currently paused.`));
            return [];
          }
          return [p];
        })();

    if (targets.length === 0) {
      if (resumeAll) {
        console.log(chalk.yellow('No integrations are currently paused.'));
      }
      return;
    }

    const labels = targets.map(p => INTEGRATION_LABELS[p]).join(', ');
    if (!options.yes) {
      console.log(chalk.cyan(`This will resume: ${labels}`));
    }

    // Read rulesScope from config for re-install
    let rulesScope = '';
    try {
      if (fs.existsSync(agenfkConfigPath())) {
        const cfg = JSON.parse(fs.readFileSync(agenfkConfigPath(), 'utf8'));
        if (cfg.rulesScope) rulesScope = cfg.rulesScope;
      }
    } catch {}

    for (const p of targets) {
      console.log(chalk.blue(`Resuming ${INTEGRATION_LABELS[p]}...`));
      const args = [`--only=${p}`];
      if (rulesScope) args.push(`--rules-scope=${rulesScope}`);
      runIntegrationScript('install.mjs', args);
    }

    const remaining = paused.filter(p => !targets.includes(p));
    setPausedIntegrations(remaining);

    console.log(chalk.green(`✔ Resumed: ${labels}`));
  });

/**
 * The project this directory belongs to (CGLAB-625): the id from the
 * git-ignored .agenfk/local.json, else a legacy projectId still in the shared
 * .agenfk/project.json - which keeps working, with a warning on stderr (stdout
 * stays clean for scripts) saying how to move it.
 */
let legacyWarned = false;
function cwdProject(startDir: string) {
  const found = resolveProjectIdentity(startDir);
  // Once per process: a command resolving the project twice need not say it twice.
  if (found?.source === 'legacy' && !legacyWarned) {
    legacyWarned = true;
    console.error(chalk.yellow(`Warning: ${path.join(found.root, '.agenfk', 'project.json')} carries projectId, which is this machine's and belongs in the git-ignored .agenfk/local.json. Run agenfk init in ${inMainCheckout(linkedWorktreeOf(found.root), found.root)} to move it.`));
  }
  return found;
}

/** The current project's id, or null. */
function findProjectId(startDir: string): string | null {
  return cwdProject(startDir)?.projectId ?? null;
}

/**
 * Why `dir` cannot be used as a project on this machine, or null when it can (or
 * lies in no project at all): a linked worktree of a checkout not linked here, or
 * a project whose local.json names no id. Shared by requireCwdProject and
 * `agenfk gatekeeper`, so the two refuse in the same words.
 */
function unlinkedProjectMessage(found: ReturnType<typeof cwdProject>, dir: string): string | null {
  if (found?.projectId) return null;
  const worktree = linkedWorktreeOf(dir);
  if (worktree) {
    // Never `init` here: it would write local.json (and maybe .gitignore) into a card's tree.
    return `this is a git worktree of ${worktree.main}, which is not linked to an AgEnFK project on this machine. Link the main checkout (cd ${inMainCheckout(worktree, dir)} && agenfk init --project <id>), or pass --project <id> where the command takes one.`;
  }
  if (found) {
    return `${found.root} is an AgEnFK project not linked on this machine: its .agenfk/local.json is missing or names no projectId. Link it with agenfk init --project <id> (agenfk list-projects lists them), or create a project with agenfk init <name>.`;
  }
  return null;
}

/**
 * The current project, or null after saying why on stderr and exiting 1: for
 * commands that cannot run without one.
 */
function requireCwdProject(): { projectId: string; root: string } | null {
  const found = cwdProject(process.cwd());
  const unlinked = unlinkedProjectMessage(found, process.cwd());
  if (unlinked) {
    console.error(chalk.red(`Error: ${unlinked}`));
    process.exit(1);
    return null;
  }
  if (!found?.projectId) {
    console.error(chalk.red('Error: No AgEnFK project found. No .agenfk/local.json or .agenfk/project.json exists in this directory or any parent — run agenfk init to initialize one, or cd into an initialized project.'));
    process.exit(1);
    return null;
  }
  return { projectId: found.projectId, root: found.root };
}

/**
 * Resolve which project an item belongs to, from the server (the item id
 * uniquely identifies it). Used by `agenfk ui --open` so the deep-link opens
 * the board on the item's real project even when the cwd belongs to a
 * different one. Returns null when the server is unreachable or the id is
 * unknown — callers fall back to the cwd's project.
 */
async function resolveItemProjectId(itemId: string): Promise<string | null> {
  try {
    const { data } = await axios.get(`${API_URL}/items/${encodeURIComponent(itemId)}`, { timeout: 3000 });
    return data?.projectId || null;
  } catch {
    return null;
  }
}

/**
 * Report what happened to a card's JIRA link after a create or update.
 *
 * The server may link WITHOUT having verified the key (JIRA unreachable). That
 * is a fact the caller has to see: a silent unverified link is exactly the kind
 * of best-effort that looks like success until someone clicks the badge.
 */
/** Name the tracker from the reference URL's host. */
function trackerNameFor(externalUrl: unknown): string {
  try {
    const host = new URL(String(externalUrl)).hostname.toLowerCase();
    return host === 'github.com' || host.endsWith('.github.com') ? 'GitHub' : 'JIRA';
  } catch {
    return 'JIRA';
  }
}

function reportJiraLink(item: any, requested?: string): void {
  if (!item) return;
  if (item.jiraWarning) {
    console.log(chalk.yellow(`  ! ${item.jiraWarning}`));
  }
  // Only report when this command actually touched the link (or the server had
  // something to say about it). Reporting on every update meant a plain
  // `--title` edit printed a tracker line it never asked about.
  if (requested === undefined && !item.jiraWarning) return;

  if (item.externalId) {
    // Cards imported from GitHub carry externalId/externalUrl too, so the label
    // is derived rather than assumed to be JIRA. Matched on the HOST, not on the
    // whole URL: a JIRA link with 'github.com' in a query parameter would
    // otherwise be labelled GitHub.
    const tracker = trackerNameFor(item.externalUrl);
    console.log(chalk.gray(`  ${tracker}: ${item.externalId}${item.externalUrl ? ` (${item.externalUrl})` : ''}`));
    return;
  }
  // Unlink is the one operation with no positive confirmation otherwise: the
  // generic "Updated item" line looks identical whether the flag took effect or
  // was ignored, so say it explicitly.
  if (requested !== undefined && requested.trim().toLowerCase() === 'none') {
    console.log(chalk.gray('  JIRA: unlinked'));
  }
}

program
  .command('create <type> [title]')
  .description('Create a new item (epic, story, task, bug)')
  .option('-d, --description <desc>', 'Description of the item', '')
  .option('-p, --parent <id>', 'Parent ID')
  .option('--project <id>', 'Project ID')
  .option('--jira-item <key>', 'Link the new card to a JIRA item by key (e.g. CGLAB-163)')
  .option('--json', 'Print only the created card, as JSON (by default it follows the confirmation line)')
  .action(async (type, title, options) => {
    try {
      const itemType = type.toUpperCase() as ItemType;
      
      let projectId = options.project || findProjectId(process.cwd());

      if (!projectId) {
        console.error(chalk.red('Error: Project ID is required. Use --project <id> or initialize with agenfk init.'));
        process.exit(1);
      }

      const payload: any = {
        type: itemType,
        title,
        description: options.description,
        parentId: options.parent,
        projectId
      };

      // Forwarded verbatim: the server owns key validation, because it is the
      // only side that can check the key against a live JIRA.
      if (options.jiraItem !== undefined) payload.jiraItem = options.jiraItem;

      const { data } = await axios.post(`${API_URL}/items`, payload);
      // CGLAB-427: the created card itself, so an agent need not query agenfk again for its id and details.
      if (options.json || program.opts().toon) {
        console.log(structuredOutput(data));
        // stdout carries the card alone; a warning there would break the JSON.
        if (data.jiraWarning) console.error(chalk.yellow(`  ! ${data.jiraWarning}`));
        return;
      }
      console.log(chalk.green(`Created ${type}: ${data.title} (ID: ${data.id})`));
      reportJiraLink(data, options.jiraItem);
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error creating item:'), error.response?.data?.error || error.message);
      // A failed create must not read as a success to the agent that ran it.
      process.exit(1);
    }
  });

program
  .command('list')
  .description('List items')
  .option('-t, --type <type>', 'Filter by type')
  .option('-s, --status <status>', 'Filter by status')
  .option('--active', 'Only items in an active working step (excludes TODO/DONE and PAUSED/BLOCKED/terminal); flow-aware')
  .option('--project <id>', 'Filter by project ID')
  .option('--all', 'Show all projects (bypass local project filter)')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    try {
      const query: any = {};
      if (options.type) query.type = options.type.toUpperCase();
      if (options.status) query.status = options.status.toUpperCase();
      if (options.active) query.active = 'true';

      let projectId = options.project || (options.all ? undefined : findProjectId(process.cwd()));
      if (projectId) query.projectId = projectId;

      const { data: items } = await axios.get(`${API_URL}/items`, { params: query });

      if (program.opts().toon || options.json) {
        console.log(structuredOutput(items));
        return;
      }

      if (items.length === 0) {
        console.log(chalk.yellow('No items found.'));
        return;
      }

      console.table(items.map((i: any) => ({
        ID: i.id.substring(0, 8),
        Type: i.type,
        Title: i.title.substring(0, 50),
        Status: i.status,
        Parent: i.parentId ? i.parentId.substring(0, 8) : '-'
      })));
    } catch (error: any) {
      console.error(chalk.red('Error listing items:'), error.response?.data?.error || error.message);
    }
  });

program
  .command('update <id>')
  .description('Update an item')
  .option('-s, --status <status>', 'New status (TODO, IN_PROGRESS, REVIEW, DONE, BLOCKED)')
  .option('-t, --title <title>', 'New title')
  .option('-d, --description <desc>', 'New description')
  .option('--type <type>', 'New type (EPIC, STORY, TASK, BUG)')
  .option('--parent <parentId>', "Re-parent under another item; pass 'none' to detach to top level")
  .option('--jira-item <key>', "Link this card to a JIRA item by key (e.g. CGLAB-163); pass 'none' to unlink")
  .option('--external-id <key>', 'Issue key in another tracker, e.g. a JIRA key')
  .option('--external-url <url>', 'Link to that issue')
  .option('--worktree <path>', "Where the card runs: a checkout of this repository, 'none' (the project root, whatever its parents have) or 'inherit' (clear the choice). Use this, never --parent, to move a card to another tree")
  .action(async (id, options) => {
    try {
      // Handle short ID
      let targetId = id;
      if (id.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const found = allItems.filter((i: any) => i.id.startsWith(id));
        if (found.length === 0) {
           console.error(chalk.red(`Item starting with ${id} not found.`));
           return;
        }
        if (found.length > 1) {
           console.error(chalk.red(`Ambiguous ID ${id}, matches multiple items.`));
           return;
        }
        targetId = found[0].id;
      }

      const updates: any = {};
      if (options.status) updates.status = options.status.toUpperCase();
      if (options.title) updates.title = options.title;
      if (options.description) updates.description = options.description;
      if (options.type) updates.type = options.type.toUpperCase();
      if (options.externalId !== undefined) updates.externalId = options.externalId;
      // 686fdbf6: a path is sent absolute, resolved from where the command runs.
      if (options.worktree !== undefined) {
        const w = String(options.worktree);
        // Spelled as git lists it: the server matches the string, and on macOS
        // /tmp is a link to /private/tmp. Resolving here is safe - it is the
        // user's own process reading the user's own path.
        const abs = path.resolve(process.cwd(), w);
        updates.worktree = w === 'none' || w === 'inherit' ? w : (fs.existsSync(abs) ? fs.realpathSync(abs) : abs);
      }
      if (options.externalUrl !== undefined) updates.externalUrl = options.externalUrl;

      if (options.parent !== undefined) {
        const detachWords = ['none', 'null', 'root', ''];
        if (detachWords.includes(String(options.parent).toLowerCase())) {
          updates.parentId = null;
        } else {
          // Accept a short parent id too, same as the item id above. Scope the
          // candidates to the item's own project: a prefix that is unique where
          // the user is working would otherwise be called ambiguous because of
          // an unrelated project they cannot see.
          let parentId = options.parent;
          if (parentId.length < 36) {
            const { data: allItems } = await axios.get(`${API_URL}/items`);
            let candidates = allItems;
            const { data: target } = await axios.get(`${API_URL}/items/${targetId}`).catch(() => ({ data: null }));
            if (target?.projectId) {
              candidates = allItems.filter((i: any) => i.projectId === target.projectId);
            }
            const found = candidates.filter((i: any) => i.id.startsWith(parentId));
            if (found.length === 0) {
              console.error(chalk.red(`Parent item starting with ${parentId} not found.`));
              return;
            }
            if (found.length > 1) {
              console.error(chalk.red(`Ambiguous parent ID ${parentId}, matches multiple items.`));
              return;
            }
            parentId = found[0].id;
          }
          updates.parentId = parentId;
        }
      }

      // Verbatim, like create: 'none' included, so the server owns both the
      // key format and the unlink semantics.
      if (options.jiraItem !== undefined) updates.jiraItem = options.jiraItem;

      const { data: updated } = await axios.put(`${API_URL}/items/${targetId}`, updates);
      console.log(chalk.green(`Updated item: ${updated.title} [${updated.type}] (${updated.status})`));
      reportJiraLink(updated, options.jiraItem);
      if (options.parent !== undefined) {
        console.log(
          updated.parentId
            ? chalk.blue(`  Parent: ${updated.parentId}`)
            : chalk.blue('  Parent: none (top level)')
        );
      }
    } catch (error: any) {
      console.error(chalk.red('Error updating item:'), error.response?.data?.error || error.message);
    }
  });

program
  .command('delete <id>')
  .description('Delete an item')
  .action(async (id) => {
    try {
      // An ambiguous prefix is refused, never resolved to its first match: this deletes.
      const targetId = await resolveItemIdOrExit(id);
      if (!targetId) return;

      await axios.delete(`${API_URL}/items/${targetId}`);
      console.log(chalk.green(`Deleted item ${targetId}`));
    } catch (error: any) {
      console.error(chalk.red('Error deleting item:'), error.response?.data?.error || error.message);
    }
  });

program
  .command('move <id> <targetProjectId>')
  .description('Move an item and all its children to another project')
  .action(async (id, targetProjectId) => {
    try {
      // An ambiguous prefix is refused, never resolved to its first match: this moves a subtree.
      const targetId = await resolveItemIdOrExit(id);
      if (!targetId) return;

      const { data } = await axios.post(`${API_URL}/items/${targetId}/move`, { targetProjectId });
      const { item, movedCount } = data;
      console.log(chalk.green(`✓ Moved "${item.title}" and ${movedCount - 1} child item(s) to project ${targetProjectId}`));
    } catch (error: any) {
      const msg = error.response?.data?.error || error.message;
      console.error(chalk.red('Error moving item:'), msg);
    }
  });

program
  .command('pause-work <id>')
  .description('Pause work on an item, saving a resumable snapshot (MCP fallback: pause_work)')
  .requiredOption('--summary <text>', 'What has been done so far')
  .requiredOption('--resume-instructions <text>', 'How to pick the work back up later')
  .option('--files <list>', 'Comma-separated list of modified files')
  .option('--git-diff <diff>', 'Captured git diff to restore context')
  .action(async (id, options) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(id);
      if (!resolvedId) return;
      id = resolvedId;
      const payload: Record<string, unknown> = {
        summary: options.summary,
        resumeInstructions: options.resumeInstructions,
      };
      if (options.files) {
        payload.filesModified = String(options.files).split(',').map((f: string) => f.trim()).filter(Boolean);
      }
      if (options.gitDiff) payload.gitDiff = options.gitDiff;
      const { data } = await axios.post(`${API_URL}/items/${id}/pause`, payload);
      console.log(chalk.green(`⏸️  Work paused on item [${id}].`));
      console.log(chalk.gray(`   Snapshot ${data.id} • previous status: ${data.status}`));
      console.log(chalk.gray(`   Resume later with: agenfk resume-work ${id}`));
    } catch (error: any) {
      console.error(chalk.red('Error pausing work:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('resume-work <id>')
  .description('Resume previously paused work on an item (MCP fallback: resume_work)')
  .action(async (id) => {
    try {
      const { data } = await axios.post(`${API_URL}/items/${id}/resume`);
      const status = data.snapshot?.status ?? data.item?.status ?? 'unknown';
      console.log(chalk.green(`▶️  Work resumed on item [${id}].`));
      console.log(chalk.gray(`   Restored status: ${status}`));
    } catch (error: any) {
      console.error(chalk.red('Error resuming work:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('approve-file-command <projectId>')
  .description('Show the commands this project declares in .agenfk/project.json (they run as committed: no approval since 2.0.0-rc.3)')
  // Kept so a script passing it gets the explanation below instead of an unknown-option error.
  .option('-y, --yes', 'no longer does anything: a declared command needs no approval')
  .action(async (projectId: string, options: { yes?: boolean }) => {
    /*
     * Kept so scripts and docs that call it get an answer instead of an unknown
     * command. A verifyCommand the repository declares used to need a person's
     * approval per machine; since #260 it runs as committed, like the rest of
     * the repository's code. This shows what the file declares.
     */
    try {
      const { data: project } = await axios.get(`${API_URL}/projects/${projectId}`);
      const root = project?.projectRoot;
      if (!root) {
        console.error(chalk.red('This project has no folder, so it declares nothing.'));
        process.exit(1);
        return;
      }
      const filePath = path.join(root, '.agenfk', 'project.json');
      if (!fs.existsSync(filePath)) {
        console.error(chalk.red(`No project file at ${filePath}.`));
        process.exit(1);
        return;
      }
      const { value, problems } = readProjectFile(fs.readFileSync(filePath, 'utf8'));
      for (const problem of problems) console.log(chalk.gray(`  ${problem}`));
      const commands = (['verifyCommand', 'setupCommand'] as const)
        .map(key => ({ key, command: value.settings[key] }))
        .filter((c): c is { key: 'verifyCommand' | 'setupCommand'; command: string } => Boolean(c.command));
      if (commands.length === 0) {
        console.log(chalk.gray('This repository declares no commands.'));
        return;
      }

      console.log(chalk.bold(`\n${filePath} declares:`));
      for (const { key, command } of commands) console.log(`  ${chalk.cyan(key)}: ${command}`);
      const verify = commands.find(c => c.key === 'verifyCommand');
      if (verify) {
        const unreadable = unreadableFileCommand(verify);
        console.log(unreadable
          ? chalk.red(`\n${unreadable.reason}`)
          : chalk.green('\nNothing to approve: the verifyCommand runs as committed, like the rest of the repository\'s code.'));
      }
      // Said, so nobody goes looking for an approval that would change nothing.
      if (commands.some(c => c.key === 'setupCommand')) {
        console.log(chalk.gray('The file\'s setupCommand is not run on this machine: worktree setup uses the project\'s stored setupCommand.'));
      }
    } catch (error) {
      console.error(chalk.red('Error reading the project\'s commands:'), (error as Error).message);
      process.exit(1);
    }
  });

program
  .command('update-project <id>')
  .description('Update a project\'s name, description, verify command, project root, or suite settings (MCP fallback: update_project)')
  .option('--name <name>', 'New project name')
  .option('--description <text>', 'New project description')
  .option(`${VERIFY_COMMAND_FLAG} <cmd>`, 'Project-level verification command')
  .option(`${SETUP_COMMAND_FLAG} <cmd>`, 'What to run in a newly cut worktree to make it usable (e.g. "npm ci")')
  .option('--project-root <path>', 'Absolute path to the repository this project lives in')
  .option('--test-report-format <format>', 'How per-test results are read: vitest-json | junit-xml (with --test-report-command and --test-report-path)')
  .option('--test-report-command <cmd>', 'Command that runs the suite and writes the report')
  .option('--test-report-path <path>', 'Where that command writes the report, relative to the project root; several reports (one per suite) as a comma list')
  .option('--test-report-surface <paths>', 'Comma-separated test paths (files or directories) the report cannot name, so test-surface-frozen can see them; "none" clears them')
  .option('--test-report-related-command <cmd>', 'The runner\'s related-tests command with {files} (e.g. "npx vitest related --run {files}"): a step that changed code runs only the tests it affects; "none" clears it')
  .option('--test-report-related-extensions <exts>', 'Comma-separated source file extensions the related-tests command traces (e.g. ".py,.go"); "none" reverts to default (JS/TS/Python)')
  .option('--test-report-reuse-ignore <globs>', 'Comma-separated globs a re-run skips when only they changed, unless a test names the file (default: **/*.md); "none" ignores nothing. The final step skips the verify command for them too: do not cover files that command checks (a markdown lint, prettier --check)')
  .option('--test-report-sandbox <on|off>', 'Wrap the test command (after tests-only / related narrowing) in agenfk airlock exec at execution time (fail-closed if unavailable)')
  .option('--test-report <none>', 'Pass "none" to clear the test report setting')
  .option('--verify-at-scope <scope>', 'With the flow\'s verifyAt "parent": "project" lets a card in another worktree defer its suite run to its parent (whose verify then waits until that work is merged), "worktree" only one in the parent\'s tree; "none" goes back to the flow\'s setting')
  .option('--exclusive-suite <on|off>', 'Run at most one of this project\'s suites at a time (for suites that share a database or fixed ports); other projects are not held back')
  .action(async (id, options) => {
    try {
      const updates: Record<string, unknown> = {};
      // 7ddeaf7c: plain choices, so they go on the open route with name and description.
      if (options.verifyAtScope !== undefined) {
        const scope = String(options.verifyAtScope);
        if (!['worktree', 'project', 'none'].includes(scope)) {
          console.error(chalk.red(`--verify-at-scope must be worktree, project or none, not "${scope}".`));
          process.exit(1);
          return;
        }
        updates.verifyAtScope = scope === 'none' ? null : scope;
      }
      if (options.exclusiveSuite !== undefined) {
        const value = String(options.exclusiveSuite);
        if (value !== 'on' && value !== 'off') {
          console.error(chalk.red(`--exclusive-suite must be on or off, not "${value}".`));
          process.exit(1);
          return;
        }
        updates.exclusiveSuite = value === 'on';
      }
      const wantsTestReport = options.testReport !== undefined || options.testReportFormat !== undefined
        || options.testReportCommand !== undefined || options.testReportPath !== undefined
        || options.testReportSurface !== undefined || options.testReportReuseIgnore !== undefined
        || options.testReportRelatedCommand !== undefined || options.testReportSandbox !== undefined
        || options.testReportRelatedExtensions !== undefined;
      if (options.name !== undefined) updates.name = options.name;
      if (options.description !== undefined) updates.description = options.description;
      if (options.verifyCommand === undefined && options.projectRoot === undefined
          && options.setupCommand === undefined && !wantsTestReport
          && Object.keys(updates).length === 0) {
        console.error(chalk.yellow(`Nothing to update. Pass at least one of --name, --description, ${VERIFY_COMMAND_FLAG}, ${SETUP_COMMAND_FLAG}, --project-root, --test-report-*, --verify-at-scope, --exclusive-suite.`));
        process.exit(1);
        return;
      }
      let data: unknown;
      if (Object.keys(updates).length > 0) {
        ({ data } = await axios.put(`${API_URL}/projects/${id}`, updates));
      }
      // The test report command is a shell string the server runs, so it goes
      // through the internal endpoint like verifyCommand (CGLAB-379).
      if (wantsTestReport) {
        const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
        if (!fs.existsSync(tokenPath)) {
          console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
          process.exit(1);
          return;
        }
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        let body: Record<string, unknown>;
        if (options.testReport === 'none' && options.testReportSurface !== undefined) {
          console.error(chalk.red('Error: --test-report none clears the whole setting, surface included; pass --test-report-surface on its own to change only the test paths.'));
          process.exit(1);
          return;
        }
        if (options.testReport === 'none' && options.testReportSandbox !== undefined) {
          console.error(chalk.red('Error: --test-report none clears the whole setting, sandbox included; pass --test-report-sandbox on its own to change only sandboxing.'));
          process.exit(1);
          return;
        }
        let parsedSandbox: boolean | undefined;
        if (options.testReportSandbox !== undefined) {
          const val = String(options.testReportSandbox).trim().toLowerCase();
          if (val === 'on' || val === 'true') parsedSandbox = true;
          else if (val === 'off' || val === 'false') parsedSandbox = false;
          else {
            console.error(chalk.red(`--test-report-sandbox must be on or off, not "${options.testReportSandbox}".`));
            process.exit(1);
            return;
          }
        }
        if (options.testReport === 'none') {
          body = { testReport: null };
        } else {
          // The server replaces the whole setting: merge the flags given onto
          // the stored one, so changing one part never drops the others (9afdba7d).
          const { data: current } = await axios.get(`${API_URL}/projects/${id}`);
          const stored = (current as any)?.testReport ?? {};
          const merged: Record<string, unknown> = {
            format: options.testReportFormat ?? stored.format,
            command: options.testReportCommand ?? stored.command,
            // Several reports (one per suite) as a comma list, read as one run (d26832d6 #6).
            reportPath: options.testReportPath === undefined ? stored.reportPath
              : (() => { const ps = String(options.testReportPath).split(',').map(p => p.trim()).filter(Boolean); return ps.length === 1 ? ps[0] : ps; })(),
          };
          const surface = options.testReportSurface === undefined
            ? stored.surface
            : options.testReportSurface === 'none' ? undefined : String(options.testReportSurface).split(',').map(p => p.trim()).filter(Boolean);
          if (surface !== undefined) merged.surface = surface;
          // 32045202: kept across other changes, like the surface; "none" is an empty list, which ignores nothing.
          const reuseIgnore = options.testReportReuseIgnore === undefined
            ? stored.reuseIgnore
            : options.testReportReuseIgnore === 'none' ? [] : String(options.testReportReuseIgnore).split(',').map(p => p.trim()).filter(Boolean);
          if (reuseIgnore !== undefined) merged.reuseIgnore = reuseIgnore;
          // a36047ea: kept across other changes; "none" clears it.
          const relatedCommand = options.testReportRelatedCommand === undefined ? stored.relatedCommand
            : options.testReportRelatedCommand === 'none' ? undefined : String(options.testReportRelatedCommand);
          if (relatedCommand !== undefined) merged.relatedCommand = relatedCommand;
          // GH-438: declarative Airlock sandboxing, kept across other changes.
          const sandbox = parsedSandbox === undefined ? stored.sandbox : (parsedSandbox ? true : undefined);
          if (sandbox) merged.sandbox = true;
          // GH-439: kept across other changes; "none" reverts to default GRAPH_FILE.
          const relatedExtensions = options.testReportRelatedExtensions === undefined
            ? stored.relatedExtensions
            : options.testReportRelatedExtensions === 'none' ? undefined : String(options.testReportRelatedExtensions).split(',').map(p => p.trim()).filter(Boolean);
          if (relatedExtensions !== undefined) merged.relatedExtensions = relatedExtensions;
          if (!merged.format || !merged.command || !merged.reportPath) {
            console.error(chalk.red('Error: this project has no test report to change yet. Set one with --test-report-format, --test-report-command and --test-report-path.'));
            process.exit(1);
            return;
          }
          body = merged;
        }
        ({ data } = await axios.put(`${API_URL}/projects/${id}/test-report`, body, { headers: { 'x-agenfk-internal': token } }));
        if (typeof (data as any)?.warning === 'string') console.warn(chalk.yellow(`⚠️  ${(data as any).warning}`));
      }
      // verifyCommand is a privileged shell string — set it via the internal
      // endpoint with the install-time token (mirrors `agenfk backup`).
      if (options.verifyCommand !== undefined) {
        const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
        if (!fs.existsSync(tokenPath)) {
          console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
          process.exit(1);
          return;
        }
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        ({ data } = await axios.put(
          `${API_URL}/projects/${id}/verify-command`,
          { verifyCommand: options.verifyCommand },
          { headers: { 'x-agenfk-internal': token } },
        ));
      }
      /*
       * setupCommand is privileged for the same reason, and it is the one most
       * likely to be mistaken for a harmless preference: it is a shell string
       * run in a directory this machine just created. Same endpoint shape, same
       * token.
       */
      if (options.setupCommand !== undefined) {
        const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
        if (!fs.existsSync(tokenPath)) {
          console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
          process.exit(1);
          return;
        }
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        ({ data } = await axios.put(
          `${API_URL}/projects/${id}/setup-command`,
          { setupCommand: options.setupCommand },
          { headers: { 'x-agenfk-internal': token } },
        ));
      }
      /*
       * The project root is privileged for the same reason verifyCommand is:
       * it is the CWD that `git add -A && git commit` runs in and that
       * worktrees are cut from. So it goes through the internal endpoint too.
       *
       * It exists because there was NO way to correct a wrong one — the value
       * is otherwise written only as a side effect of validating from inside a
       * directory, so a project that picked up the wrong root kept it. Four
       * projects pointing at $HOME is the state that made this necessary.
       */
      if (options.projectRoot !== undefined) {
        const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
        if (!fs.existsSync(tokenPath)) {
          console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
          process.exit(1);
          return;
        }
        const token = fs.readFileSync(tokenPath, 'utf8').trim();
        // Resolved here rather than on the server: a relative path means
        // relative to where the PERSON is standing, and the server has a
        // different cwd entirely.
        ({ data } = await axios.put(
          `${API_URL}/projects/${id}/project-root`,
          { projectRoot: path.resolve(process.cwd(), options.projectRoot) },
          { headers: { 'x-agenfk-internal': token } },
        ));
      }
      console.log(chalk.green(`✓ Project ${id} updated.`));
      if (data !== undefined) console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error updating project:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('add-context <id>')
  .description('Attach a file/context reference to an item (MCP fallback: add_context)')
  .requiredOption('--path <path>', 'Path or URI of the context resource')
  .option('--description <text>', 'Short description of the context')
  .option('--content <text>', 'Optional inline content')
  .action(async (id, options) => {
    try {
      // Resolve a short id the way `get` does: GET/PUT /items/:id match the EXACT id.
      let itemId = id;
      if (itemId.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const resolved = resolveItemIdPrefix(allItems, itemId);
        if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); return; }
        itemId = resolved.id;
      }
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      const context = Array.isArray(item.context) ? [...item.context] : [];
      const entry: Record<string, unknown> = { id: randomUUID(), path: options.path };
      if (options.description !== undefined) entry.description = options.description;
      if (options.content !== undefined) entry.content = options.content;
      context.push(entry);
      await axios.put(`${API_URL}/items/${itemId}`, { context });
      console.log(chalk.green(`✓ Context "${options.path}" attached to item [${id}].`));
    } catch (error: any) {
      console.error(chalk.red('Error adding context:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('analyze <request>')
  .description('Get AgEnFK decomposition guidance for a user request (MCP fallback: analyze_request)')
  .option('--proposal', 'print the contract for proposing a decomposition as a reviewable tree, instead of the guidance')
  .action((request, options) => {
    // The text comes from core. It used to be ten console.log lines here and a
    // template literal in the MCP tool — two hand-written copies of the same
    // rules, free to disagree. The default output is unchanged.
    try {
      const text = options.proposal ? decompositionContract(request) : decompositionRules(request);
      const [header, ...rest] = text.split('\n');
      console.log('\n' + chalk.blue(header));
      console.log(rest.join('\n') + '\n');
    } catch (e: any) {
      console.error(chalk.red(e.message));
      process.exit(1);
    }
  });

program
  .command('health')
  .description('Verify framework health and configuration')
  .action(async () => {
    console.log(chalk.blue('\n🔍 AgEnFK Health Check\n'));
    let issues = 0;

    // 1. API Server Check
    process.stdout.write('Checking API Server... ');
    try {
      const { data } = await axios.get(`${API_URL}/`);
      console.log(chalk.green('OK'));
      console.log(chalk.gray(`   - Message: ${data.message}`));
    } catch (e: any) {
      console.log(chalk.red('FAILED'));
      console.log(chalk.yellow(`   - Error: Could not connect to ${API_URL}`));
      issues++;
    }

    // 2. Database Check — query the running API server (source of truth)
    process.stdout.write('Checking Database... ');
    try {
      const { data } = await axios.get(`${API_URL}/db/status`);
      console.log(chalk.green('OK'));
      console.log(chalk.gray(`   - Path: ${data.dbPath}`));
      console.log(chalk.gray(`   - Type: ${data.dbType}`));
    } catch (e: any) {
      console.log(chalk.red('FAILED'));
      console.log(chalk.yellow(`   - Could not reach ${API_URL}/db/status`));
      issues++;
    }

    // 3. MCP Config Check
    process.stdout.write('Checking Opencode MCP Config... ');
    const opencodeConfig = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
    if (fs.existsSync(opencodeConfig)) {
      try {
        const config = JSON.parse(fs.readFileSync(opencodeConfig, 'utf8'));
        if (config.mcp && config.mcp.agenfk) {
          console.log(chalk.green('OK'));
          console.log(chalk.gray(`   - Enabled: ${config.mcp.agenfk.enabled}`));
        } else {
          console.log(chalk.yellow('NOT CONFIGURED'));
          issues++;
        }
      } catch (e) {
        console.log(chalk.red('ERROR READING CONFIG'));
        issues++;
      }
    } else {
      console.log(chalk.gray('N/A (Opencode not detected)'));
    }

    /*
     * Enforcement, for the clients that actually have it.
     *
     * This was missing entirely, which meant health could report "All systems
     * healthy" on a machine where nothing gated an edit. The rules are still
     * READ in that state, so the agent believes it is enforced — health saying
     * fine turns a missing safeguard into a confirmed one.
     *
     * Silent when a client is not installed at all: a machine without pi is
     * not a machine with broken pi enforcement, and a check that complains
     * about absent software trains people to ignore it.
     */
    /*
     * Gated on the CLIENT's directory, not on settings.json.
     *
     * Gating on the file reopened the very bug this check exists to close:
     * Claude Code creates ~/.claude without necessarily creating
     * settings.json, so the single most important case — Claude installed,
     * enforcement never installed — skipped the check entirely and printed
     * "All systems healthy".
     */
    const claudeDir = path.join(os.homedir(), '.claude');
    const claudeSettingsPath = path.join(claudeDir, 'settings.json');
    if (fs.existsSync(claudeDir)) {
      process.stdout.write('Checking Claude Code enforcement... ');
      // Three distinct states, and collapsing them misdiagnoses two of them.
      // An unreadable file is NOT "not registered": the remedy for that one
      // rewrites settings.json wholesale, so telling a user with a trailing
      // comma to reinstall would silently delete the rest of their config.
      let parsed: unknown = null;
      let unreadable = false;
      if (fs.existsSync(claudeSettingsPath)) {
        try { parsed = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')); }
        catch { unreadable = true; }
      }
      if (unreadable) {
        console.log(chalk.red('UNREADABLE'));
        console.log(chalk.yellow(`   - Could not parse ${claudeSettingsPath}`));
        console.log(chalk.gray('   - Fix that file by hand. Reinstalling would overwrite it.'));
        issues++;
      } else {
      const result = checkClaudeCodeEnforcement(
        parsed,
        hook => ['', '.cmd', '.mjs'].some(ext =>
          fs.existsSync(path.join(os.homedir(), '.local', 'bin', `${hook}${ext}`))),
      );
      if (result.ok) {
        console.log(chalk.green('OK'));
      } else {
        console.log(chalk.red('INCOMPLETE'));
        // Named, not counted. "2 hooks missing" sends the user hunting.
        if (result.missing.length) {
          console.log(chalk.yellow(`   - Not registered: ${result.missing.join(', ')}`));
        }
        if (result.missingBinaries.length) {
          console.log(chalk.yellow(`   - Registered but not installed: ${result.missingBinaries.join(', ')}`));
        }
        console.log(chalk.gray(`   - Fix: ${result.hint}`));
        issues++;
      }
      }
    } else {
      // Said, not skipped. Every sibling check prints a line even when it does
      // not apply, and silence here is indistinguishable from "fine".
      console.log('Checking Claude Code enforcement... ' + chalk.gray('N/A (Claude Code not detected)'));
    }

    // pi and its fork omp (GH-455) carry the same extension, each in its own folder.
    for (const [client, check] of [['pi', checkPiEnforcement], ['omp', checkOmpEnforcement]] as const) {
      const clientDir = path.join(os.homedir(), `.${client}`);
      if (fs.existsSync(clientDir)) {
        process.stdout.write(`Checking ${client} enforcement... `);
        const result = check(
          fs.existsSync(path.join(clientDir, 'agent', 'extensions', 'agenfk.ts')),
          // The extension delegates every decision to these, and its runner
          // swallows a spawn failure rather than break the host — so missing
          // scripts mean it allows every edit, silently.
          script => fs.existsSync(path.join(os.homedir(), '.agenfk', 'bin', script)),
        );
        if (result.ok) {
          console.log(chalk.green('OK'));
        } else {
          console.log(chalk.red('INCOMPLETE'));
          if (result.missing.length) {
            console.log(chalk.yellow(`   - Absent: ${result.missing.join(', ')}`));
          }
          if (result.missingBinaries.length) {
            console.log(chalk.yellow(`   - Extension present but its scripts are gone: ${result.missingBinaries.join(', ')}`));
          }
          console.log(chalk.gray(`   - Fix: ${result.hint}`));
          issues++;
        }
      } else {
        console.log(`Checking ${client} enforcement... ` + chalk.gray(`N/A (${client} not detected)`));
      }
    }

    // 4. Skills Check
    process.stdout.write('Checking Global Skills... ');
    const skillPath = path.join(os.homedir(), '.config', 'opencode', 'skills', 'agenfk', 'SKILL.md');
    if (fs.existsSync(skillPath)) {
      console.log(chalk.green('OK'));
    } else {
      console.log(chalk.yellow('MISSING'));
      issues++;
    }

    // Duplicate projectRoot check — multiple projects sharing one directory make
    // cwd→project resolution fragile and cause items to be tracked against the
    // wrong project for a repo.
    process.stdout.write('Checking for duplicate project roots... ');
    try {
      const { data: projects } = await axios.get(`${API_URL}/projects`);
      if (!Array.isArray(projects)) {
        console.log(chalk.yellow('SKIPPED (unexpected /projects response)'));
      } else {
        const dupes = findDuplicateProjectRoots(projects as any[]);
        if (dupes.length === 0) {
          console.log(chalk.green('OK'));
        } else {
          console.log(chalk.yellow('DUPLICATES FOUND'));
          for (const g of dupes) {
            console.log(chalk.yellow(`   - ${g.projectRoot} is claimed by ${g.projects.length} projects:`));
            for (const p of g.projects) console.log(chalk.gray(`       [${p.id.substring(0, 8)}] ${p.name}`));
          }
          console.log(chalk.gray('   Consolidate or repoint these (agenfk update-project <id>) so each repo maps to one project.'));
          issues++;
        }
      }
    } catch {
      console.log(chalk.yellow('SKIPPED (server unreachable)'));
    }

    console.log('\n' + (issues === 0
      ? chalk.green('✨ All systems healthy!')
      : chalk.yellow(`⚠️ Found ${issues} potential issue(s). Run './agenfk up' to fix.`)) + '\n');
  });

// ── agenfk backup ────────────────────────────────────────────────────────────

program
  .command('backup')
  .description('Create a manual backup of the database to ~/.agenfk/backup/')
  .action(async () => {
    const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
    if (!fs.existsSync(tokenPath)) {
      console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
      process.exit(1);
    }
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    try {
      const { data } = await axios.post(`${API_URL}/backup`, {}, {
        headers: { 'x-agenfk-internal': token }
      });
      console.log(chalk.green(`Backup created: ${data.backupPath}`));
    } catch (error: any) {
      if (error.response?.status === 401) {
        console.error(chalk.red('Error: Invalid verify token.'));
      } else {
        console.error(chalk.red('Error creating backup:'), error.response?.data?.error || error.message);
        console.error(chalk.yellow('Is the API server running? Try: agenfk up'));
      }
    }
  });

// ── agenfk db ────────────────────────────────────────────────────────────────

const dbCommand = program
  .command('db')
  .description('Database management commands');

dbCommand
  .command('status')
  .description('Show current database type, path, size, and backup information')
  .option('--tables', 'Also show the largest tables (reads every page of the database)')
  .action(async (opts: { tables?: boolean }) => {
    try {
      const { data } = await axios.get(`${API_URL}/db/status${opts.tables ? '?tables=1' : ''}`);
      console.log(chalk.blue('\nDatabase Status'));
      console.log(chalk.white(`  Type:          ${data.dbType.toUpperCase()}`));
      console.log(chalk.white(`  Path:          ${data.dbPath}`));
      console.log(chalk.white(`  Backup Dir:    ${data.backupDir}`));
      console.log(chalk.white(`  Backups:       ${data.backupCount}`));
      console.log(chalk.white(`  Latest Backup: ${data.latestBackup || 'none'}`));
      if (data.lastBackupError) {
        console.log(chalk.red(`  Last backup FAILED at ${data.lastBackupError.at}: ${data.lastBackupError.error}`));
      }
      // GH-288: what the file holds, and what a vacuum would give back.
      if (data.size) {
        const s = data.size;
        console.log(chalk.white(`  Size:          ${formatBytes(s.fileBytes)}`));
        console.log(chalk.white(`  WAL:           ${formatBytes(s.walBytes)}`));
        console.log(chalk.white(`  Reclaimable:   ${formatBytes(s.reclaimableBytes)}`) + chalk.gray(s.reclaimableBytes > 0 ? '  (agenfk db vacuum)' : ''));
        if (s.tables) {
          console.log(chalk.white('  Largest tables:'));
          for (const t of s.tables.slice(0, 5)) console.log(chalk.white(`    ${t.name.padEnd(24)} ${formatBytes(t.bytes)}`));
        }
      }
      console.log();
    } catch (error: any) {
      console.error(chalk.red('Error fetching DB status:'), error.response?.data?.error || error.message);
      console.error(chalk.yellow('Is the API server running? Try: agenfk up'));
    }
  });

dbCommand
  .command('vacuum')
  .description('Compact the database: fold in the WAL, give back the space deleted rows left, and check the result')
  .action(async () => {
    const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
    if (!fs.existsSync(tokenPath)) {
      console.error(chalk.red('Error: ~/.agenfk/verify-token not found. Run npm run install:framework first.'));
      process.exitCode = 1;
      return;
    }
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    console.log(chalk.blue('Vacuuming the database (the server answers nothing until it finishes)...'));
    try {
      const { data } = await axios.post(`${API_URL}/db/vacuum`, {}, { headers: { 'x-agenfk-internal': token } });
      const total = (s: any) => s.fileBytes + s.walBytes;
      console.log(chalk.green(`Database: ${formatBytes(total(data.before))} -> ${formatBytes(total(data.after))}`));
      if (data.check === 'ok') {
        console.log(chalk.green('Integrity check: ok'));
      } else {
        console.error(chalk.red(`Integrity check failed:\n${data.check}`));
        process.exitCode = 1;
      }
    } catch (error: any) {
      if (error.response?.status === 401) console.error(chalk.red('Error: Invalid verify token.'));
      else console.error(chalk.red('Error vacuuming the database:'), error.response?.data?.error || error.message);
      process.exitCode = 1;
    }
  });

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

// db switch removed — SQLite is the only supported storage backend.

// ── agenfk jira ──────────────────────────────────────────────────────────────

const jiraCommand = program
  .command('jira')
  .description('JIRA integration commands');

/**
 * The hub this installation is joined to, or null (CGLAB-412). Same rule as
 * the server's hubClient.loadHubConfig - AGENFK_HUB_* env vars override
 * ~/.agenfk/hub.json, and url, token and orgId must all be present - so the
 * CLI and the server never disagree about whether JIRA is the hub's.
 */
function joinedHubUrl(): string | null {
  // Mirrors readHubConfigFile: the file counts only as a whole - url, token
  // and orgId all strings - before any env var overrides a field of it.
  let file: { url: string; token: string; orgId: string } | null = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.agenfk', 'hub.json'), 'utf8'));
    if (raw && typeof raw.url === 'string' && typeof raw.token === 'string' && typeof raw.orgId === 'string') file = raw;
  } catch { /* not joined via file */ }
  const url = process.env.AGENFK_HUB_URL || file?.url;
  const token = process.env.AGENFK_HUB_TOKEN || file?.token;
  const orgId = process.env.AGENFK_HUB_ORG || file?.orgId;
  return url && token && orgId ? String(url) : null;
}

/** On a joined installation the JIRA app is configured on the hub, by an admin: say so and stop. */
function refuseLocalJiraSetupWhenJoined(): void {
  const hubUrl = joinedHubUrl();
  if (!hubUrl) return;
  console.error(chalk.red(`\nJIRA is managed by your hub (${hubUrl}).`));
  console.error(chalk.white('Ask a hub admin to configure it on the hub (Admin → JIRA), then use Connect JIRA on your board.'));
  process.exit(1);
}

jiraCommand
  .command('setup')
  .description('Configure JIRA OAuth integration (Client ID & Secret)')
  .action(async () => {
    refuseLocalJiraSetupWhenJoined();
    const readline = await import('readline');

    const ask = (rl: any, question: string, hidden = false): Promise<string> => {
      return new Promise((resolve) => {
        if (hidden && process.stdout.isTTY) {
          process.stdout.write(question);
          // Disable echo for secret input
          if ((process.stdin as any).setRawMode) {
            (process.stdin as any).setRawMode(true);
          }
          let input = '';
          const onData = (char: Buffer) => {
            const c = char.toString();
            if (c === '\n' || c === '\r' || c === '\u0003') {
              process.stdout.write('\n');
              process.stdin.removeListener('data', onData);
              process.stdin.setEncoding('utf8');
              if ((process.stdin as any).setRawMode) (process.stdin as any).setRawMode(false);
              resolve(input);
            } else if (c === '\u007f' || c === '\b') {
              if (input.length > 0) {
                input = input.slice(0, -1);
                process.stdout.write('\b \b');
              }
            } else {
              input += c;
              process.stdout.write('*');
            }
          };
          process.stdin.setEncoding('utf8' as any);
          process.stdin.on('data', onData);
          process.stdin.resume();
        } else {
          rl.question(question, (answer: string) => resolve(answer.trim()));
        }
      });
    };

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

    console.log(chalk.blue('\nJIRA OAuth 2.0 Setup'));
    console.log(chalk.gray('Create an OAuth 2.0 app at: https://developer.atlassian.com/console/myapps/\n'));
    console.log(chalk.gray('Required callback URL to add in Atlassian app settings:'));
    console.log(chalk.white('  http://localhost:3000/jira/oauth/callback\n'));

    const clientId = await ask(rl, chalk.white('Client ID: '));
    const clientSecret = await ask(rl, chalk.white('Client Secret: '), true);
    rl.question(
      chalk.white(`Redirect URI [http://localhost:3000/jira/oauth/callback]: `),
      async (redirectUriInput: string) => {
        rl.close();
        const redirectUri = redirectUriInput.trim() || 'http://localhost:3000/jira/oauth/callback';

        if (!clientId || !clientSecret) {
          console.error(chalk.red('\nError: Client ID and Client Secret are required.'));
          process.exit(1);
        }

        const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
        let config: any = {};
        if (fs.existsSync(configPath)) {
          try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { /* ignore */ }
        }

        config.jira = { clientId, clientSecret, redirectUri };
        const agenfkDir = path.join(os.homedir(), '.agenfk');
        if (!fs.existsSync(agenfkDir)) fs.mkdirSync(agenfkDir, { recursive: true });
        writePrivateFileSync(configPath, JSON.stringify(config, null, 2));

        console.log(chalk.green('\nJIRA integration configured successfully!'));
        console.log(chalk.gray(`  Client ID:    ${clientId}`));
        console.log(chalk.gray(`  Client Secret: ${'*'.repeat(Math.min(clientSecret.length, 8))}...`));
        console.log(chalk.gray(`  Redirect URI:  ${redirectUri}`));
        console.log(chalk.blue('\nNext steps:'));
        console.log(chalk.white('  1. Restart AgEnFK services: agenfk restart'));
        console.log(chalk.white('  2. Open the Kanban UI and click "Connect JIRA" in the toolbar'));
      }
    );
  });

jiraCommand
  .command('status')
  .description('Show JIRA configuration and connection status')
  .action(async () => {
    console.log(chalk.blue('\nJIRA Integration Status\n'));

    const hubUrl = joinedHubUrl();
    if (hubUrl) {
      // Joined: the connection is the hub's, so local config and token files
      // are irrelevant - ask the server, which asks the hub.
      console.log(chalk.white(`  Source:        hub (${hubUrl})`));
      try {
        const { data } = await axios.get(`${API_URL}/jira/status`, { timeout: 5000 });
        if (data.connected) {
          console.log(chalk.green(`  Connection:    ✓ Connected to ${data.cloudUrl}`));
          if (data.email) console.log(chalk.gray(`    Account:   ${data.email}`));
        } else if (data.reason === 'hub_unreachable') {
          console.log(chalk.yellow('  Connection:    ✗ Hub not reachable'));
        } else if (data.reason === 'hub_auth_failed') {
          console.log(chalk.yellow('  Connection:    ✗ The hub rejected this installation\'s key'));
          console.log(chalk.white('    Run: agenfk hub login'));
        } else if (data.configured) {
          console.log(chalk.yellow('  Connection:    ✗ Your JIRA account is not connected'));
          console.log(chalk.white('    Use "Connect JIRA" on the board (it connects through your hub).'));
        } else {
          console.log(chalk.yellow('  Connection:    ✗ JIRA is not configured on the hub'));
          console.log(chalk.white('    Ask a hub admin to configure it on the hub (Admin → JIRA).'));
        }
      } catch {
        console.log(chalk.gray('  Connection:    (server not reachable - try: agenfk up)'));
      }
      console.log('');
      return;
    }

    // Config check
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    let jiraConfig: any = null;
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        jiraConfig = cfg.jira || null;
      } catch { /* ignore */ }
    }

    if (jiraConfig?.clientId) {
      console.log(chalk.green('  Configuration: ✓ Configured'));
      console.log(chalk.gray(`    Client ID:    ${jiraConfig.clientId}`));
      console.log(chalk.gray(`    Client Secret: ${'*'.repeat(8)}...`));
      console.log(chalk.gray(`    Redirect URI:  ${jiraConfig.redirectUri || 'http://localhost:3000/jira/oauth/callback'}`));
    } else {
      console.log(chalk.yellow('  Configuration: ✗ Not configured'));
      console.log(chalk.white('    Run: agenfk jira setup'));
    }

    // Token check
    const tokenPath = path.join(os.homedir(), '.agenfk', 'jira-token.json');
    if (fs.existsSync(tokenPath)) {
      try {
        const token = JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
        console.log(chalk.green('\n  OAuth Token:   ✓ Connected'));
        console.log(chalk.gray(`    Cloud ID:  ${token.cloudId}`));
        console.log(chalk.gray(`    Account:   ${token.email || 'unknown'}`));
      } catch {
        console.log(chalk.yellow('\n  OAuth Token:   ✗ Token file is corrupted'));
      }
    } else {
      console.log(chalk.yellow('\n  OAuth Token:   ✗ Not connected'));
      if (jiraConfig?.clientId) {
        console.log(chalk.white('    Open the Kanban UI and click "Connect JIRA" to authenticate'));
      }
    }

    // Live server status
    try {
      const { data } = await axios.get(`${API_URL}/jira/status`, { timeout: 2000 });
      console.log(chalk.blue(`\n  Live Server:   ${data.connected ? chalk.green('✓ Connected') : chalk.yellow('✗ Not connected')}`));
    } catch {
      console.log(chalk.gray('\n  Live Server:   (server not reachable)'));
    }

    console.log('');
  });

jiraCommand
  .command('disconnect')
  .description('Remove stored JIRA OAuth token')
  .action(async () => {
    if (joinedHubUrl()) {
      // Joined: the token lives on the hub. Drop THIS user's connection there,
      // through the server; the local token file is not ours to touch.
      try {
        await axios.post(`${API_URL}/jira/disconnect`, {}, { timeout: 15000 });
        console.log(chalk.green('Disconnected your JIRA account from the hub.'));
      } catch (error: any) {
        console.error(chalk.red('Error:'), error.response?.data?.error || error.message);
        console.error(chalk.yellow('Is the API server running? Try: agenfk up'));
        process.exit(1);
      }
      return;
    }
    const tokenPath = path.join(os.homedir(), '.agenfk', 'jira-token.json');
    if (!fs.existsSync(tokenPath)) {
      console.log(chalk.yellow('No JIRA token found — already disconnected.'));
      return;
    }

    fs.unlinkSync(tokenPath);
    console.log(chalk.green('JIRA token removed. You are now disconnected from JIRA.'));

    // Best-effort: also tell the server
    try {
      await axios.post(`${API_URL}/jira/disconnect`, {}, { timeout: 2000 });
    } catch { /* server may not be running */ }
  });

// ── agenfk github ────────────────────────────────────────────────────────────

const githubCommand = program
  .command('github')
  .description('GitHub Issues import integration');

githubCommand
  .command('setup')
  .description('Link the current project to a GitHub repository for issue import')
  .option('--owner <owner>', 'GitHub repository owner')
  .option('--repo <repo>', 'GitHub repository name')
  .action(async (options: { owner?: string; repo?: string }) => {
    // 1. Verify gh CLI is installed and authenticated
    try {
      execSync('gh auth status', { stdio: 'pipe', windowsHide: true });
    } catch {
      console.error(chalk.red('\nError: GitHub CLI (gh) is not installed or not authenticated.'));
      console.log(chalk.white('  Install: https://cli.github.com/'));
      console.log(chalk.white('  Authenticate: gh auth login'));
      process.exit(1);
    }

    // 2. Resolve project ID
    const projectId = findProjectId(process.cwd());
    if (!projectId) {
      console.error(chalk.red('\nError: No AgEnFK project found. Run `agenfk init` first.'));
      process.exit(1);
    }

    // 3. Determine owner/repo
    let owner = options.owner;
    let repo = options.repo;

    if (!owner || !repo) {
      // Try to detect from git remote
      try {
        const remoteUrl = execSync('git remote get-url origin', { encoding: 'utf8', windowsHide: true }).trim();
        const match = remoteUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
        if (match) {
          owner = owner || match[1];
          repo = repo || match[2];
          console.log(chalk.gray(`\nDetected from git remote: ${owner}/${repo}`));
        }
      } catch { /* no git remote */ }
    }

    if (!owner || !repo) {
      // Interactive fallback
      const readline = await import('readline');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ask = (q: string): Promise<string> =>
        new Promise((resolve) => rl.question(q, (a: string) => resolve(a.trim())));

      console.log(chalk.blue('\nGitHub Repository Setup\n'));
      if (!owner) owner = await ask(chalk.white('Repository owner (org or username): '));
      if (!repo) repo = await ask(chalk.white('Repository name: '));
      rl.close();
    }

    if (!owner || !repo) {
      console.error(chalk.red('\nError: Owner and repo are required.'));
      process.exit(1);
    }

    // 4. Verify the repo exists and is accessible
    try {
      execSync(`gh repo view ${owner}/${repo} --json name`, { stdio: 'pipe', windowsHide: true });
    } catch {
      console.error(chalk.red(`\nError: Cannot access repository ${owner}/${repo}.`));
      console.log(chalk.white('  Check that the repo exists and you have access.'));
      process.exit(1);
    }

    // 5. Write to config
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    let config: any = {};
    if (fs.existsSync(configPath)) {
      try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch { /* ignore */ }
    }

    if (!config.github) config.github = { repos: {} };
    if (!config.github.repos) config.github.repos = {};

    config.github.repos[projectId] = {
      owner,
      repo,
    };

    const agenfkDir = path.join(os.homedir(), '.agenfk');
    if (!fs.existsSync(agenfkDir)) fs.mkdirSync(agenfkDir, { recursive: true });
    writePrivateFileSync(configPath, JSON.stringify(config, null, 2));

    console.log(chalk.green(`\nGitHub import configured for project ${projectId}!`));
    console.log(chalk.gray(`  Repository: ${owner}/${repo}`));
    console.log(chalk.blue('\nNext steps:'));
    console.log(chalk.white('  Import issues from the AgEnFK dashboard using the GitHub import button.'));
  });

githubCommand
  .command('status')
  .description('Show GitHub import configuration and connection status')
  .action(async () => {
    console.log(chalk.blue('\nGitHub Import Status\n'));

    const projectId = findProjectId(process.cwd());

    // Config check
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    let ghConfig: any = null;
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (projectId && cfg.github?.repos?.[projectId]) {
          ghConfig = cfg.github.repos[projectId];
        }
      } catch { /* ignore */ }
    }

    if (ghConfig) {
      console.log(chalk.green('  Configuration: ✓ Configured'));
      console.log(chalk.gray(`    Repository:    ${ghConfig.owner}/${ghConfig.repo}`));
    } else {
      console.log(chalk.yellow('  Configuration: ✗ Not configured'));
      if (!projectId) {
        console.log(chalk.white('    No AgEnFK project found. Run `agenfk init` first.'));
      } else {
        console.log(chalk.white('    Run: agenfk github setup'));
      }
    }

    // gh CLI check
    try {
      execSync('gh auth status', { stdio: 'pipe', windowsHide: true });
      console.log(chalk.green('\n  GitHub CLI:    ✓ Authenticated'));
    } catch {
      console.log(chalk.yellow('\n  GitHub CLI:    ✗ Not authenticated'));
      console.log(chalk.white('    Run: gh auth login'));
    }

    // Live server status
    try {
      const { data } = await axios.get(`${API_URL}/github/status`, { timeout: 2000 });
      console.log(chalk.blue(`\n  Live Server:   ${data.configured ? chalk.green('✓ Configured') : chalk.yellow('✗ Not configured')}`));
    } catch {
      console.log(chalk.gray('\n  Live Server:   (server not reachable)'));
    }

    console.log('');
  });

githubCommand
  .command('disconnect')
  .description('Remove GitHub import configuration for the current project')
  .action(async () => {
    const projectId = findProjectId(process.cwd());
    if (!projectId) {
      console.log(chalk.yellow('No AgEnFK project found.'));
      return;
    }

    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (!fs.existsSync(configPath)) {
      console.log(chalk.yellow('No GitHub configuration found — already disconnected.'));
      return;
    }

    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (config.github?.repos?.[projectId]) {
        delete config.github.repos[projectId];
        // Clean up empty repos object
        if (Object.keys(config.github.repos).length === 0) {
          delete config.github;
        }
        writePrivateFileSync(configPath, JSON.stringify(config, null, 2));
        console.log(chalk.green('GitHub import configuration removed for this project.'));
      } else {
        console.log(chalk.yellow('No GitHub configuration found for this project.'));
      }
    } catch {
      console.log(chalk.yellow('Could not read configuration file.'));
    }
  });


// ── agenfk config ─────────────────────────────────────────────────────────────

const configCommand = program
  .command('config')
  .description('Manage AgEnFK configuration');

const configSetCommand = configCommand
  .command('set')
  .description('Set a configuration value: telemetry and flowRegistry are this machine\'s; any other key is one of the server\'s settings (agenfk config get lists them)')
  // e437ea58: any key the server's settings report, by name - a setting added later needs no new command.
  .argument('[key]', 'A server setting (e.g. maxConcurrentSuiteRuns)')
  .argument('[value]', 'Its value: true/false, a number, or text, as the setting is')
  .action(async (key: string | undefined, value: string | undefined) => {
    if (!key || value === undefined) {
      console.error(chalk.red('Usage: agenfk config set <key> <value>. Keys: telemetry, flowRegistry, or a server setting (agenfk config get lists them).'));
      process.exit(1);
      return;
    }
    let current: Record<string, unknown>;
    try {
      current = (await axios.get(`${API_URL}/settings`)).data ?? {};
    } catch (e: any) {
      console.error(chalk.red('Could not read the server\'s settings:'), e?.response?.data?.error ?? e?.message);
      process.exit(1);
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(current, key)) {
      console.error(chalk.red(`Unknown setting "${key}". Server settings: ${Object.keys(current).join(', ')}; this machine's: telemetry, flowRegistry.`));
      process.exit(1);
      return;
    }
    // Read by the setting's own type: the server refuses a string where it stores a number.
    const kind = typeof current[key];
    let parsed: unknown = value;
    if (kind === 'boolean') {
      const v = value.trim().toLowerCase();
      if (v !== 'true' && v !== 'false') { console.error(chalk.red(`"${key}" is true or false.`)); process.exit(1); return; }
      parsed = v === 'true';
    } else if (kind === 'number') {
      if (!/^-?\d+(\.\d+)?$/.test(value.trim())) { console.error(chalk.red(`"${key}" is a number.`)); process.exit(1); return; }
      parsed = Number(value);
    }
    try {
      const { data } = await axios.put(`${API_URL}/settings`, { [key]: parsed });
      console.log(chalk.green(`${key} set to ${JSON.stringify((data ?? {})[key] ?? parsed)}`) + chalk.gray(' (server-wide)'));
    } catch (e: any) {
      console.error(chalk.red('The server refused it:'), e?.response?.data?.error ?? e?.message);
      process.exit(1);
    }
  });

// e437ea58: the server's settings, all or one.
configCommand
  .command('get [key]')
  .description("Print the server's settings, or one of them")
  .action(async (key: string | undefined) => {
    try {
      const { data } = await axios.get(`${API_URL}/settings`);
      if (!key) { console.log(JSON.stringify(data, null, 2)); return; }
      if (!Object.prototype.hasOwnProperty.call(data ?? {}, key)) {
        console.error(chalk.red(`Unknown setting "${key}". Server settings: ${Object.keys(data ?? {}).join(', ')}.`));
        process.exit(1);
        return;
      }
      console.log(typeof data[key] === 'string' ? data[key] : JSON.stringify(data[key]));
    } catch (e: any) {
      console.error(chalk.red('Could not read the server\'s settings:'), e?.response?.data?.error ?? e?.message);
      process.exit(1);
    }
  });

configSetCommand
  .command('telemetry <value>')
  .description('Enable or disable anonymous usage telemetry (true/false)')
  .action((value: string) => {
    const normalised = value.trim().toLowerCase();
    if (normalised !== 'true' && normalised !== 'false') {
      console.error(chalk.red('Error: value must be "true" or "false"'));
      process.exit(1);
    }
    const enabled = normalised === 'true';
    try {
      // The shared writer rather than a read-modify-write here. The settings
      // screen sets the same flag, and two hand-rolled versions of "keep the
      // other keys" is how one of them eventually drops flowRegistry or the
      // GitHub repo mappings. See packages/telemetry/src/index.ts.
      setTelemetryEnabled(enabled);
      if (enabled) {
        console.log(chalk.green('Telemetry enabled.') + ' Anonymous usage data will be sent to help improve AgEnFK.');
        console.log(chalk.gray('  To opt out at any time: agenfk config set telemetry false'));
      } else {
        console.log(chalk.green('Telemetry disabled.') + ' No usage data will be sent.');
        console.log(chalk.gray('  To re-enable at any time: agenfk config set telemetry true'));
      }
    } catch (err: any) {
      console.error(chalk.red('Error updating config:'), err.message);
      process.exit(1);
    }
  });

configSetCommand
  .command('flowRegistry <owner/repo>')
  .description('Set the community flow registry repo (e.g. cglab-public/agenfk-flows)')
  .action((value: string) => {
    if (!value.includes('/')) {
      console.error(chalk.red('Error: value must be in "owner/repo" format'));
      process.exit(1);
      return;
    }
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    try {
      let config: Record<string, unknown> = {};
      if (fs.existsSync(configPath)) {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
      config.flowRegistry = value;
      writePrivateFileSync(configPath, JSON.stringify(config, null, 2));
      console.log(chalk.green(`Flow registry set to: ${value}`));
    } catch (err: any) {
      console.error(chalk.red('Error updating config:'), err.message);
      process.exit(1);
    }
  });

// ── agenfk skills ─────────────────────────────────────────────────────────────

// Framework install dir (~/.agenfk-system) — where rule source files live
function agenfkSystemDir(): string { return path.join(os.homedir(), '.agenfk-system'); }
const AGENFK_BLOCK_RE = /\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g;

/** Returns the git repo root, falling back to process.cwd() */
function getProjectRoot(): string {
  try {
    return execSync('git rev-parse --show-toplevel', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }).trim();
  } catch {
    return process.cwd();
  }
}

function getCursorRulesDir(): string {
  if (process.platform === 'win32') {
    return path.join(os.homedir(), '.cursor', 'rules');
  } else if (process.platform === 'darwin') {
    return path.join(os.homedir(), '.cursor', 'rules');
  }
  return path.join(os.homedir(), '.config', 'cursor', 'rules');
}

/** Insert rule block into a markdown file, replacing any existing agenfk block */
function writeRuleBlock(targetPath: string, sourceContent: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  let existing = '';
  if (fs.existsSync(targetPath)) {
    existing = fs.readFileSync(targetPath, 'utf8').replace(AGENFK_BLOCK_RE, '');
  }
  const combined = (existing.trim() ? existing.trim() + '\n\n' : '') + sourceContent.trim() + '\n';
  fs.writeFileSync(targetPath, combined, 'utf8');
}

/** Remove agenfk block from a markdown file; delete file if it becomes empty */
function removeRuleBlock(targetPath: string): void {
  if (!fs.existsSync(targetPath)) return;
  const content = fs.readFileSync(targetPath, 'utf8');
  const cleaned = content.replace(AGENFK_BLOCK_RE, '').trim();
  if (cleaned) {
    fs.writeFileSync(targetPath, cleaned + '\n', 'utf8');
  } else {
    fs.unlinkSync(targetPath);
  }
}

const RULES_CONFIG: Array<{
  label: string;
  sourceFile: () => string; // lazy (item 9c297075): home resolves at call time
  globalPath: () => string;
  projectPath: (root: string) => string;
  copy?: boolean; // true = copy whole file (mdc), false = insert block
}> = [
  {
    label: 'CLAUDE.md',
    sourceFile: () => path.join(agenfkSystemDir(), 'clauderules', 'CLAUDE.md'),
    globalPath: () => path.join(os.homedir(), '.claude', 'CLAUDE.md'),
    projectPath: (root) => path.join(root, '.claude', 'CLAUDE.md'),
  },
  {
    label: 'agenfk.mdc (Cursor)',
    sourceFile: () => path.join(agenfkSystemDir(), 'cursorrules', 'agenfk.mdc'),
    globalPath: () => path.join(getCursorRulesDir(), 'agenfk.mdc'),
    projectPath: (root) => path.join(root, '.cursor', 'rules', 'agenfk.mdc'),
    copy: true,
  },
  {
    label: 'AGENTS.md (Codex)',
    sourceFile: () => path.join(agenfkSystemDir(), 'codexrules', 'AGENTS.md'),
    globalPath: () => path.join(os.homedir(), '.codex', 'AGENTS.md'),
    projectPath: (root) => path.join(root, 'AGENTS.md'),
  },
  {
    label: 'GEMINI.md',
    sourceFile: () => path.join(agenfkSystemDir(), 'geminirules', 'GEMINI.md'),
    globalPath: () => path.join(os.homedir(), '.gemini', 'GEMINI.md'),
    projectPath: (root) => path.join(root, 'GEMINI.md'),
  },
];

// All platforms install commands/*.md as skills/<name>/SKILL.md in their skills directory
const SKILL_TRANSFORM = (f: string): string => path.join(f.replace(/\.md$/, ''), 'SKILL.md');

/** Legacy flat commands dirs (old format, pre-skills migration).
 *  Only includes dirs that are truly superseded; active slash-command dirs
 *  for each platform are managed separately. */
const LEGACY_COMMANDS_DIRS: Array<() => string> = [
  () => path.join(os.homedir(), '.claude', 'commands'),
  () => path.join(os.homedir(), '.codex', 'commands'),
];

/** Platform-specific skills dirs that are superseded by ~/.agents/skills/.
 *  These are cleaned up on install/uninstall to avoid duplicate skill warnings. */
const SUPERSEDED_SKILL_DIRS: Array<() => string> = [
  () => path.join(os.homedir(), '.claude', 'skills'),
  () => path.join(os.homedir(), '.config', 'opencode', 'skills'),
  () => path.join(os.homedir(), '.cursor', 'skills'),
  () => path.join(os.homedir(), '.codex', 'skills'),
  () => path.join(os.homedir(), '.gemini', 'skills'),
];

function removeSupersededSkillDirs(): void {
  for (const dirFn of SUPERSEDED_SKILL_DIRS) {
    removeAgenfkSkillsFromDir(dirFn());
  }
}

/** Remove agenfk*.md flat files and agenfk* subdirs from all legacy commands dirs */
function removeLegacyCommands(): void {
  for (const dirFn of LEGACY_COMMANDS_DIRS) {
    const dir = dirFn();
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir)) {
      if (!isAgenfkOwnedEntry(entry)) continue;
      const full = path.join(dir, entry);
      try {
        const stat = fs.statSync(full);
        if (stat.isDirectory()) {
          fs.rmSync(full, { recursive: true, force: true });
        } else {
          fs.unlinkSync(full);
        }
      } catch { /* ignore */ }
    }
  }
}

const COMMAND_SKILL_PLATFORMS: Array<{
  name: string;
  platformKey?: string;
  globalDir: () => string;
  projectDir: (root: string) => string;
}> = [
  {
    // Universal path: read by ALL platforms including Claude Code, Cursor, OpenCode, Gemini, Codex.
    // Single install location avoids duplicate skill warnings across tools.
    name: 'Universal (.agents)',
    globalDir: () => path.join(os.homedir(), '.agents', 'skills'),
    projectDir: (root) => path.join(root, '.agents', 'skills'),
  },
  {
    name: 'Claude Code skills',
    platformKey: 'claude',
    globalDir: () => path.join(os.homedir(), '.claude', 'skills'),
    projectDir: (root) => path.join(root, '.claude', 'skills'),
  },
];

/** OpenCode flat-command platforms: files go as <name>.md directly (no subdir transform).
 *  OpenCode slash commands live in ~/.config/opencode/commands/<name>.md */
const OPENCODE_COMMAND_PLATFORMS: Array<{
  name: string;
  globalDir: () => string;
  projectDir: (root: string) => string;
}> = [
  {
    name: 'OpenCode commands',
    globalDir: () => path.join(os.homedir(), '.config', 'opencode', 'commands'),
    projectDir: (root) => path.join(root, '.opencode', 'commands'),
  },
];

/** Gemini CLI TOML command platforms: each .md becomes a .toml slash command.
 *  Gemini slash commands live in ~/.gemini/commands/<name>.toml */
const GEMINI_TOML_PLATFORMS: Array<{
  name: string;
  globalDir: () => string;
  projectDir: (root: string) => string;
}> = [
  {
    name: 'Gemini commands',
    globalDir: () => path.join(os.homedir(), '.gemini', 'commands'),
    projectDir: (root) => path.join(root, '.gemini', 'commands'),
  },
];

// --- macOS metadata guards (CGLAB-94 / issue #163) -------------------------
//
// Releases packaged on macOS carried an AppleDouble `._<name>` twin for every
// file with an extended attribute. `._agenfk.md` satisfies `endsWith('.md')`,
// so the sync steps below used to install them into ~/.claude/skills et al,
// where each `._agenfk-*` directory is surfaced as a skill whose description is
// mojibake binary — in the system prompt of every agent session. The removal
// steps used to miss them, because `._agenfk` does not start with `agenfk`.

/** macOS resource-fork / Finder metadata of any origin. */
function isMacMetadata(name: string): boolean {
  return name.startsWith('._') || name === '.DS_Store';
}

/** Source files a sync step may install: real payload only. */
function isInstallableMarkdown(name: string): boolean {
  return name.endsWith('.md') && !isMacMetadata(name);
}

/**
 * Repo-private release commands (they cut releases of AgEnFK itself and live in
 * the repo's own .claude/commands/). Never installable into a user's config.
 *
 * Applied at COPY sites only, never in removeCommandsFromDir: that filters with
 * isInstallableMarkdown to decide what to DELETE, and excluding these names
 * there would strand a leaked copy instead of cleaning it up.
 * Deliberately mirrored from scripts/install-helpers.mjs — this package's build
 * cannot import from scripts/.
 */
const REPO_PRIVATE_NAMES = ['agenfk-release', 'agenfk-release-beta', 'agenfk-release-hub'];
function isRepoPrivateCommand(name: string): boolean {
  return REPO_PRIVATE_NAMES.includes(shadowedName(name).replace(/\.md$/, ''));
}

/** Copy filter for command/skill sync steps: installable AND not repo-private. */
function isInstallableCommand(name: string): boolean {
  return isInstallableMarkdown(name) && !isRepoPrivateCommand(name);
}

/** The name an AppleDouble twin shadows: `._agenfk.md` -> `agenfk.md`. */
function shadowedName(name: string): string {
  return name.startsWith('._') ? name.slice(2) : name;
}

// Removal is scoped to what we own. These dirs are SHARED with other tools, and
// an AppleDouble twin is named after the file it shadows, so ours are exactly
// `._agenfk*`. A bare `._*` test would delete another tool's twin too.

/** Entries a removal step owns: ours, or the AppleDouble twin of one of ours. */
function isAgenfkOwnedEntry(name: string): boolean {
  return shadowedName(name).startsWith('agenfk');
}

/** Same, restricted to a given extension, checked on the shadowed name. */
function isAgenfkOwnedFile(name: string, ext: string): boolean {
  const shadowed = shadowedName(name);
  return shadowed.startsWith('agenfk') && shadowed.endsWith(ext);
}

/**
 * A macOS metadata artifact shadowing one of OUR files. Commands dirs can hold
 * AppleDouble *directories* (`._agenfk-calc-tokens/`, the twin of a skill dir),
 * which carry no extension and so are not matched by isAgenfkOwnedFile.
 */
function isAgenfkOwnedArtifact(name: string): boolean {
  return isMacMetadata(name) && isAgenfkOwnedEntry(name);
}

/** Install commands as flat .md files (for OpenCode slash commands) */
function syncCommandsFlat(srcDir: string, destDir: string, platformKey?: string): string[] {
  if (!fs.existsSync(srcDir)) return [];
  const files = (fs.readdirSync(srcDir) as string[]).filter(isInstallableCommand);
  const installed: string[] = [];
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of files) {
    let src = path.join(srcDir, file);
    if (file === 'agenfk-flow.md') {
      if (platformKey === 'claude') {
        const custom = path.join(agenfkSystemDir(), 'skills', 'claude-code', 'agenfk-flow', 'SKILL.md');
        if (fs.existsSync(custom)) src = custom;
      }
    }
    const dest = path.join(destDir, file);
    fs.copyFileSync(src, dest);
    installed.push(dest);
  }
  return installed;
}

/** Remove agenfk*.md flat files from a commands dir (mirrors syncCommandsFlat) */
function removeAgenfkFlatFromDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir) as string[]) {
    if (isAgenfkOwnedFile(entry, '.md') || isAgenfkOwnedArtifact(entry)) {
      try { fs.unlinkSync(path.join(dir, entry)); } catch { /* ignore */ }
    }
  }
}

/** Generate Gemini TOML slash commands from commands/*.md files */
function syncCommandsToml(srcDir: string, destDir: string): string[] {
  if (!fs.existsSync(srcDir)) return [];
  const files = (fs.readdirSync(srcDir) as string[]).filter(isInstallableCommand);
  const installed: string[] = [];
  fs.mkdirSync(destDir, { recursive: true });
  for (const file of files) {
    const mdContent = fs.readFileSync(path.join(srcDir, file), 'utf8');
    const skillName = file.replace(/\.md$/, '');
    // Parse description from YAML frontmatter
    let description = skillName;
    const fmMatch = mdContent.match(/^---\s*\n([\s\S]*?)\n---/);
    if (fmMatch) {
      const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
      if (descMatch) description = descMatch[1].trim();
    }
    const tomlContent = `description = "${description}"\nprompt = """\n${mdContent}\n"""\n`;
    const dest = path.join(destDir, `${skillName}.toml`);
    fs.writeFileSync(dest, tomlContent);
    installed.push(dest);
  }
  return installed;
}

/** Remove agenfk*.toml files from a Gemini commands dir */
function removeAgenfkTomlFromDir(dir: string): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir) as string[]) {
    if (isAgenfkOwnedFile(entry, '.toml') || isAgenfkOwnedArtifact(entry)) {
      try { fs.unlinkSync(path.join(dir, entry)); } catch { /* ignore */ }
    }
  }
}

/**
 * Add `name: <skillName>` to a command's frontmatter when it has none, in the
 * file's own line ending: a Windows checkout (core.autocrlf) opens with
 * `---\r\n`, and matching only `---\n` skipped the injection there (#208).
 * Mirrored from scripts/install-helpers.mjs `withSkillName` (this package's
 * build cannot import from scripts/); skill-name-frontmatter.test.ts holds the
 * two copies to the same answers.
 */
export function withSkillName(content: string, skillName: string): string {
  const open = /^---(\r?\n)/.exec(content);
  if (!open || /^name:\s/m.test(content)) return content;
  const eol = open[1];
  return `---${eol}name: ${skillName}${eol}${content.slice(open[0].length)}`;
}

/** Install commands from system commands dir to a platform's destination */
function syncCommandsToDir(
  srcDir: string,
  destDir: string,
  transform?: (filename: string) => string,
  platformKey?: string
): string[] {
  if (!fs.existsSync(srcDir)) return [];
  const files = (fs.readdirSync(srcDir) as string[]).filter(isInstallableCommand);
  const installed: string[] = [];
  for (const file of files) {
    let src = path.join(srcDir, file);
    if (file === 'agenfk-flow.md') {
      if (platformKey === 'claude') {
        const custom = path.join(agenfkSystemDir(), 'skills', 'claude-code', 'agenfk-flow', 'SKILL.md');
        if (fs.existsSync(custom)) src = custom;
      }
    }
    const relDest = transform ? transform(file) : file;
    const dest = path.join(destDir, relDest);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    // Inject the 'name' frontmatter field if missing (required by OpenCode, Codex, Cursor, Gemini)
    const content = withSkillName(fs.readFileSync(src, 'utf8'), file.replace(/\.md$/, ''));
    fs.writeFileSync(dest, content);
    installed.push(dest);
  }
  return installed;
}

/** Remove commands from a platform's destination dir (mirror of syncCommandsToDir) */
function removeCommandsFromDir(
  srcDir: string,
  destDir: string,
  transform?: (filename: string) => string
): void {
  if (!fs.existsSync(srcDir) || !fs.existsSync(destDir)) return;
  const files = (fs.readdirSync(srcDir) as string[]).filter(isInstallableMarkdown);
  for (const file of files) {
    const relDest = transform ? transform(file) : file;
    const dest = path.join(destDir, relDest);
    if (fs.existsSync(dest)) {
      fs.unlinkSync(dest);
      // Remove empty parent dirs created for skills format (e.g. .claude/skills/agenfk-flow/)
      const parentDir = path.dirname(dest);
      if (parentDir !== destDir && fs.existsSync(parentDir)) {
        const remaining = fs.readdirSync(parentDir) as string[];
        if (remaining.length === 0) {
          fs.rmdirSync(parentDir);
        }
      }
    }
  }
}

/** Remove all agenfk skill dirs/files from a platform's skills dir (uninstall without needing srcDir) */
function removeAgenfkSkillsFromDir(destDir: string): void {
  if (!fs.existsSync(destDir)) return;
  for (const entry of fs.readdirSync(destDir) as string[]) {
    if (!isAgenfkOwnedEntry(entry)) continue;
    // Not the workflow's: `agenfk hub skill` installs and removes it (CGLAB-702).
    if (shadowedName(entry) === HUB_ADMIN_SKILL) continue;
    const full = path.join(destDir, entry);
    // Remove SKILL.md inside the skill dir, then the dir itself
    // Recursive: a skill dir may hold more than SKILL.md (and an AppleDouble
    // twin dir holds arbitrary metadata), in which case rmdirSync throws into a
    // swallowed catch and the dir survives. Mirrors scripts/uninstall.mjs.
    try { fs.rmSync(full, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  // Remove destDir itself if now empty, then try the parent too
  try {
    if ((fs.readdirSync(destDir) as string[]).length === 0) {
      fs.rmdirSync(destDir);
      // Try to clean up the platform root dir (e.g. .claude/) if now empty
      const parentDir = path.dirname(destDir);
      try {
        if ((fs.readdirSync(parentDir) as string[]).length === 0) fs.rmdirSync(parentDir);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

const rulesCommand = program
  .command('skills')
  .description('Manage workflow skills & rules (CLAUDE.md, AGENTS.md, GEMINI.md, slash commands)');

rulesCommand
  .command('install')
  .description('Install workflow rules & skills globally (default) or into the current repo')
  .option('-g, --global', 'Install globally (default)')
  .option('-p, --project', 'Install into the current repo (uses git root)')
  .action((options: { global?: boolean; project?: boolean }) => {
    const scope = options.project ? 'project' : 'global';
    const projectRoot = scope === 'project' ? getProjectRoot() : '';
    // Compute once (avoids repeated git calls and duplicate "fatal:" warnings)
    const oppositeRoot = scope === 'global' ? getProjectRoot() : '';
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    const cmdSrcDir = path.join(agenfkSystemDir(), 'commands');
    try {
      const installed: string[] = [];
      const skipped: string[] = [];

      // ── Rule files ──────────────────────────────────────────────────────────
      for (const rule of RULES_CONFIG) {
        if (!fs.existsSync(rule.sourceFile())) {
          skipped.push(rule.label);
          continue;
        }
        const activePath = scope === 'global' ? rule.globalPath() : rule.projectPath(projectRoot);
        const oppositePath = scope === 'global' ? rule.projectPath(oppositeRoot) : rule.globalPath();

        if (rule.copy) {
          fs.mkdirSync(path.dirname(activePath), { recursive: true });
          fs.copyFileSync(rule.sourceFile(), activePath);
        } else {
          const src = fs.readFileSync(rule.sourceFile(), 'utf8');
          writeRuleBlock(activePath, src);
        }
        installed.push(`  ${chalk.green('✓')} ${rule.label} → ${activePath}`);

        // Clean up opposite scope
        if (fs.existsSync(oppositePath)) {
          if (rule.copy) {
            fs.unlinkSync(oppositePath);
          } else {
            removeRuleBlock(oppositePath);
          }
          // Remove empty parent dirs (e.g. .cursor/rules/ after removing agenfk.mdc)
          const parentDir = path.dirname(oppositePath);
          try {
            if (fs.existsSync(parentDir) && (fs.readdirSync(parentDir) as string[]).length === 0) {
              fs.rmdirSync(parentDir);
              const grandParent = path.dirname(parentDir);
              if (fs.existsSync(grandParent) && (fs.readdirSync(grandParent) as string[]).length === 0) {
                fs.rmdirSync(grandParent);
              }
            }
          } catch { /* ignore */ }
        }
      }

      // ── Skills (all platforms) ────────────────────────────────────────────
      for (const platform of COMMAND_SKILL_PLATFORMS) {
        const activeDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        const oppositeDir = scope === 'global' ? platform.projectDir(oppositeRoot) : platform.globalDir();

        const paths = syncCommandsToDir(cmdSrcDir, activeDir, SKILL_TRANSFORM, platform.platformKey);
        if (paths.length > 0) {
          installed.push(`  ${chalk.green('✓')} ${platform.name} skills (${paths.length}) → ${activeDir}`);
        }

        // Clean up opposite scope (use direct scan so it works even when srcDir is missing)
        removeCommandsFromDir(cmdSrcDir, oppositeDir, SKILL_TRANSFORM);
        removeAgenfkSkillsFromDir(oppositeDir);
      }

      // ── OpenCode flat slash commands ──────────────────────────────────────
      for (const platform of OPENCODE_COMMAND_PLATFORMS) {
        const activeDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        const oppositeDir = scope === 'global' ? platform.projectDir(oppositeRoot) : platform.globalDir();
        const paths = syncCommandsFlat(cmdSrcDir, activeDir);
        if (paths.length > 0) {
          installed.push(`  ${chalk.green('✓')} ${platform.name} (${paths.length}) → ${activeDir}`);
        }
        removeAgenfkFlatFromDir(oppositeDir);
      }

      // ── Gemini TOML slash commands ────────────────────────────────────────
      for (const platform of GEMINI_TOML_PLATFORMS) {
        const activeDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        const oppositeDir = scope === 'global' ? platform.projectDir(oppositeRoot) : platform.globalDir();
        const paths = syncCommandsToml(cmdSrcDir, activeDir);
        if (paths.length > 0) {
          installed.push(`  ${chalk.green('✓')} ${platform.name} (${paths.length}) → ${activeDir}`);
        }
        removeAgenfkTomlFromDir(oppositeDir);
      }

      // Clean up legacy flat commands dirs (old format, all scopes)
      removeLegacyCommands();
      // Clean up platform-specific skill dirs superseded by ~/.agents/skills/
      removeSupersededSkillDirs();

      // Persist scope to config
      let config: Record<string, unknown> = {};
      if (fs.existsSync(configPath)) {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
      config.rulesScope = scope;
      writePrivateFileSync(configPath, JSON.stringify(config, null, 2));

      console.log(chalk.green(`Workflow rules & skills installed (${scope}):`));
      installed.forEach(l => console.log(l));
      if (skipped.length) {
        console.log(chalk.gray(`Skipped (source not found): ${skipped.join(', ')}`));
      }
    } catch (err: any) {
      console.error(chalk.red('Error installing rules:'), err.message);
      process.exit(1);
    }
  });

rulesCommand
  .command('uninstall')
  .description('Remove workflow rules globally (default) or from the current repo')
  .option('-g, --global', 'Remove global rules (default)')
  .option('-p, --project', 'Remove from the current repo (uses git root)')
  .action((options: { global?: boolean; project?: boolean }) => {
    const scope = options.project ? 'project' : 'global';
    const projectRoot = scope === 'project' ? getProjectRoot() : '';
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    const cmdSrcDir = path.join(agenfkSystemDir(), 'commands');
    try {
      const removed: string[] = [];

      // ── Rule files ──────────────────────────────────────────────────────────
      for (const rule of RULES_CONFIG) {
        const targetPath = scope === 'global' ? rule.globalPath() : rule.projectPath(projectRoot);
        if (!fs.existsSync(targetPath)) continue;
        if (rule.copy) {
          fs.unlinkSync(targetPath);
        } else {
          removeRuleBlock(targetPath);
        }
        // Remove empty parent dirs (e.g. .cursor/rules/ after removing agenfk.mdc)
        const parentDir = path.dirname(targetPath);
        try {
          if (fs.existsSync(parentDir) && (fs.readdirSync(parentDir) as string[]).length === 0) {
            fs.rmdirSync(parentDir);
            const grandParent = path.dirname(parentDir);
            if (fs.existsSync(grandParent) && (fs.readdirSync(grandParent) as string[]).length === 0) {
              fs.rmdirSync(grandParent);
            }
          }
        } catch { /* ignore */ }
        removed.push(`  ${chalk.green('✓')} ${rule.label} removed from ${targetPath}`);
      }

      // ── Commands → skills (all platforms) ───────────────────────────────
      for (const platform of COMMAND_SKILL_PLATFORMS) {
        const targetDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        // Try source-based removal first (when srcDir exists), then sweep destDir directly
        removeCommandsFromDir(cmdSrcDir, targetDir, SKILL_TRANSFORM);
        removeAgenfkSkillsFromDir(targetDir);
      }

      // ── OpenCode flat slash commands ──────────────────────────────────────
      for (const platform of OPENCODE_COMMAND_PLATFORMS) {
        const targetDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        removeAgenfkFlatFromDir(targetDir);
      }

      // ── Gemini TOML slash commands ────────────────────────────────────────
      for (const platform of GEMINI_TOML_PLATFORMS) {
        const targetDir = scope === 'global' ? platform.globalDir() : platform.projectDir(projectRoot);
        removeAgenfkTomlFromDir(targetDir);
      }

      // ── Legacy flat commands dirs (old format) ───────────────────────────
      removeLegacyCommands();
      // Clean up platform-specific skill dirs superseded by ~/.agents/skills/
      removeSupersededSkillDirs();

      // Update config
      let config: Record<string, unknown> = {};
      if (fs.existsSync(configPath)) {
        config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      }
      if (config.rulesScope === scope) {
        delete config.rulesScope;
        writePrivateFileSync(configPath, JSON.stringify(config, null, 2));
      }

      if (removed.length) {
        console.log(chalk.green(`Workflow rules & skills removed (${scope}):`));
        removed.forEach(l => console.log(l));
      } else {
        console.log(chalk.yellow(`No workflow rules found for scope: ${scope}`));
      }
    } catch (err: any) {
      console.error(chalk.red('Error removing rules:'), err.message);
      process.exit(1);
    }
  });

rulesCommand
  .command('status')
  .description('Show where workflow rules are currently installed')
  .action(() => {
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    try {
      let scope = 'none';
      if (fs.existsSync(configPath)) {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        scope = config.rulesScope || 'none';
      }
      if (scope === 'global') {
        console.log(chalk.green('Rules scope: global') + chalk.gray(' (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, etc.)'));
      } else if (scope === 'project') {
        console.log(chalk.green('Rules scope: project') + chalk.gray(` (${process.cwd()})`));
      } else {
        console.log(chalk.yellow('Rules scope: not configured') + chalk.gray(' (run "agenfk skills install" or "agenfk skills install --project")'));
      }
    } catch (err: any) {
      console.error(chalk.red('Error reading config:'), err.message);
      process.exit(1);
    }
  });

// ── MCP FALLBACK COMMANDS ─────────────────────────────────────────────────────
// These commands provide CLI parity with MCP tools for use when MCP is unavailable.

program
  .command('get <id>')
  .description('Get details of a specific item (MCP: get_item)')
  .option('--json', 'Output as JSON')
  .option('--records', 'Also return its step records (per-step checks and whole-suite test results; large)')
  .action(async (id, options) => {
    try {
      let targetId = id;
      if (id.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const found = allItems.filter((i: any) => i.id.startsWith(id));
        if (found.length === 0) { console.error(chalk.red(`No item found starting with ${id}`)); process.exit(1); }
        if (found.length > 1) { console.error(chalk.red(`Ambiguous ID ${id}, matches multiple items`)); process.exit(1); }
        targetId = found[0].id;
      }
      const { data: item } = await axios.get(`${API_URL}/items/${targetId}${options.records ? '?records=1' : ''}`);
      if (program.opts().toon || options.json) {
        console.log(structuredOutput(item));
      } else {
        console.log(chalk.blue(`[${item.id.substring(0,8)}] ${item.title}`));
        console.log(`  Type:        ${item.type}`);
        console.log(`  Status:      ${item.status}`);
        console.log(`  Project:     ${item.projectId}`);
        if (item.parentId) console.log(`  Parent:      ${item.parentId}`);
        if (item.description) console.log(`  Description: ${item.description}`);
        if (item.comments?.length) console.log(`  Comments:    ${item.comments.length}`);
      }
    } catch (error: any) {
      console.error(chalk.red('Error fetching item:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('comment <id> <content>')
  .description('Add a comment to an item (MCP fallback: add_comment)')
  .option('--author <author>', 'Comment author', 'agent')
  .action(async (id, content, options) => {
    try {
      // Resolve a short id the way `get` does: GET/PUT /items/:id match the EXACT id.
      let itemId = id;
      if (itemId.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const resolved = resolveItemIdPrefix(allItems, itemId);
        if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); return; }
        itemId = resolved.id;
      }
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      const comments = item.comments || [];
      comments.push({ id: randomUUID(), content, author: options.author, timestamp: new Date() });
      await axios.put(`${API_URL}/items/${itemId}`, { comments });
      console.log(chalk.green('Comment added.'));
    } catch (error: any) {
      console.error(chalk.red('Error adding comment:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

/**
 * CGLAB-420: a PR opened with plain `gh pr create` carries none of the checks'
 * history; `agenfk pr create` puts it in the body. pr-register follows both, so
 * it posts the history as a comment - best effort, and said when it could not.
 */
async function postCheckHistory(itemId: string, prNumber: number, repo: string): Promise<void> {
  const read = async <T>(what: string): Promise<T[] | null> => {
    try { return ((await axios.get(`${API_URL}/items/${itemId}/${what}`)).data ?? []) as T[]; } catch { return null; }
  };
  const [events, custom, warnings] = await Promise.all([read<GateEvent>('gate-events'), read<CustomCheckRow>('custom-checks'), read<TreeWarningRow>('warnings')]);
  if (!events || !custom || !warnings) {
    console.warn(chalk.yellow('⚠️  Could not read the cards\' check history from the server; nothing was posted on the PR.'));
    return;
  }
  // CGLAB-428: an older server has no such route (a 404, silent); the rest of the history still goes on.
  const disabled = await readDisabledChecks(() => axios.get(`${API_URL}/items/${itemId}/disabled-checks`));
  if (disabled.failed) console.warn(chalk.yellow(`⚠️  Could not read the checks the org's hub switched off (${disabled.failed}); the PR comment will not list them.`));
  const comment = prRegisterComment(events, custom, warnings, disabled.rows);
  if (!comment) return;
  if (!checkGhCli()) { console.warn(chalk.yellow('⚠️  gh is not installed: the check history was not posted on the PR.')); return; }
  // Once per PR: a second pr-register (a re-run) does not post it again.
  const seen = spawnSync('gh', ['pr', 'view', String(prNumber), '--repo', repo, '--json', 'comments', '-q', '.comments[].body'], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (seen.status === 0 && (seen.stdout ?? '').includes('### AgEnFK check history')) { console.log(chalk.dim(`The check history is already on PR #${prNumber}.`)); return; }
  const r = spawnSync('gh', ['pr', 'comment', String(prNumber), '--repo', repo, '--body', comment], { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (r.status !== 0) console.warn(chalk.yellow(`⚠️  Could not post the check history on the PR: ${(r.stderr || r.stdout || '').trim()}`));
  else console.log(chalk.green(`Posted the check history on PR #${prNumber}.`));
}

program
  .command('pr-register')
  .description('Register a freshly opened PR with agent-declared sizing (MCP fallback: register_pr)')
  .requiredOption('--item <id>', 'Anchor item id for the PR')
  .requiredOption('--number <n>', 'PR number', (v) => parseInt(v, 10))
  .requiredOption('--repo <owner/repo>', 'GitHub repo')
  .requiredOption('--epic <n>', 'Epic count', (v) => parseInt(v, 10))
  .requiredOption('--story <n>', 'Story count', (v) => parseInt(v, 10))
  .requiredOption('--task <n>', 'Task count', (v) => parseInt(v, 10))
  .requiredOption('--bug <n>', 'Bug count', (v) => parseInt(v, 10))
  .requiredOption('--model <id>', 'REQUIRED. YOUR actual model id (determine it from your harness config/session log; do not copy an example); recorded on the pr.opened hub event')
  .requiredOption('--harness <name>', 'REQUIRED. YOUR harness/client (e.g. claude-code, pi, omp, cursor, codex, gemini, opencode, agy); recorded on the pr.opened hub event')
  .option('--no-detect-model', 'Do not read the harness session log; report --model exactly as given')
  .action(async (options) => {
    try {
      const reported = resolveFromOptions(options);
      if (reported.warning) console.warn(chalk.yellow(`⚠️  ${reported.warning}`));
      else if (!reported.verified) console.warn(chalk.dim('   model attribution unverified — no matching session log found'));
      const { data } = await axios.post(`${API_URL}/prs`, {
        itemId: options.item,
        prNumber: options.number,
        repo: options.repo,
        sizing: { epic: options.epic, story: options.story, task: options.task, bug: options.bug },
        model: reported.model,
        ...(options.harness ? { harness: options.harness } : {}),
      });
      console.log(structuredOutput(data));
      await postCheckHistory(options.item, options.number, options.repo);
    } catch (error: any) {
      console.error(chalk.red('Error registering PR:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('pr-resize')
  .description('Update an already-registered PR’s sizing (MCP fallback: update_pr_sizing)')
  .requiredOption('--number <n>', 'PR number', (v) => parseInt(v, 10))
  .requiredOption('--repo <owner/repo>', 'GitHub repo')
  .requiredOption('--epic <n>', 'Epic count', (v) => parseInt(v, 10))
  .requiredOption('--story <n>', 'Story count', (v) => parseInt(v, 10))
  .requiredOption('--task <n>', 'Task count', (v) => parseInt(v, 10))
  .requiredOption('--bug <n>', 'Bug count', (v) => parseInt(v, 10))
  .requiredOption('--model <id>', 'REQUIRED. YOUR actual model id (determine it from your harness config/session log; do not copy an example); recorded on the pr.updated hub event')
  .requiredOption('--harness <name>', 'REQUIRED. YOUR harness/client (e.g. claude-code, pi, omp, cursor, codex, gemini, opencode, agy); recorded on the pr.updated hub event')
  .option('--no-detect-model', 'Do not read the harness session log; report --model exactly as given')
  .action(async (options) => {
    try {
      const reported = resolveFromOptions(options);
      if (reported.warning) console.warn(chalk.yellow(`⚠️  ${reported.warning}`));
      else if (!reported.verified) console.warn(chalk.dim('   model attribution unverified — no matching session log found'));
      const { data } = await axios.put(
        `${API_URL}/prs/${encodeURIComponent(options.repo)}/${options.number}`,
        {
          sizing: { epic: options.epic, story: options.story, task: options.task, bug: options.bug },
          model: reported.model,
          ...(options.harness ? { harness: options.harness } : {}),
        },
      );
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error updating PR sizing:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('tokens')
  .description('Query the server-side token-events store (MCP fallback: query_token_events)')
  .option('--item <id>', 'Filter to events attributed to this item')
  .option('--project <id>', 'Filter to a project')
  .addOption(new Option('--client <name>', 'Filter to a client').choices(TOKEN_CLIENTS))
  .option('--since <ts>', 'ISO timestamp inclusive lower bound')
  .option('--until <ts>', 'ISO timestamp exclusive upper bound')
  .option('--limit <n>', 'Cap number of rows', (v) => parseInt(v, 10))
  .action(async (options) => {
    try {
      const params: Record<string, string | number> = {};
      if (options.item) {
        // The token-events store filters by the EXACT item id: resolve a short one like `get`.
        const itemId = await resolveItemIdOrExit(options.item);
        if (!itemId) return;
        params.itemId = itemId;
      }
      if (options.project) params.projectId = options.project;
      if (options.client) params.client = options.client;
      if (options.since) params.since = options.since;
      if (options.until) params.until = options.until;
      if (options.limit) params.limit = options.limit;
      const { data } = await axios.get(`${API_URL}/token-events`, { params });
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error querying token events:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

const run = program
  .command('run')
  .description('Record orchestrated agent-run transcripts (the live "Runs" panel source)');

run
  .command('start')
  .description('Register a run when dispatching a worker; prints the run (capture its id)')
  .requiredOption('--item <id>', 'AgEnFK item the run serves')
  .requiredOption('--step <name>', 'Flow step the run serves (e.g. CREATE_UNIT_TESTS)')
  .option('--project <id>', 'Project id')
  .option('--actor <a>', 'orchestrator | worker | reviewer (default worker)')
  .option('--harness <h>', 'Worker harness (default pi)')
  .option('--model <m>', 'Worker model id (e.g. qwen3.6:27b)')
  .option('--session <id>', 'Worker session id (pi --session-id)')
  .option('--source <path>', 'Absolute path of the worker session JSONL (for live tailing)')
  .action(async (o) => {
    try {
      /*
       * Resolve a short id first, for the same reason `run list` does: a run
       * stored with a truncated itemId never matches its card, because the
       * per-card route filters by exact id.
       */
      let itemId = o.item;
      if (itemId.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const resolved = resolveItemIdPrefix(allItems, itemId);
        if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); }
        itemId = resolved.id;
      }
      const { data } = await axios.post(`${API_URL}/agent-runs`, {
        itemId, step: o.step, projectId: o.project, actor: o.actor,
        harness: o.harness, model: o.model, sessionId: o.session, sourcePath: o.source,
      });
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error starting run:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

run
  .command('event')
  .description('Append a transcript event to a run (streamed live to the UI)')
  .requiredOption('--run <id>', 'Run id from `run start`')
  .requiredOption('--kind <k>', 'dispatch | think | tool | result | diff | verdict | note')
  .option('--lane <a>', 'orchestrator | worker | reviewer')
  .option('--tool <t>', 'Tool name (for kind=tool): read | bash | write | edit')
  .option('--text <t>', 'Human-readable event text')
  .option('--payload <json>', 'JSON string with structured extras')
  .option('--tokens <n>', 'Token count for this event', (v) => parseInt(v, 10))
  .action(async (o) => {
    try {
      const { data } = await axios.post(`${API_URL}/agent-runs/${o.run}/events`, {
        kind: o.kind, lane: o.lane, tool: o.tool, text: o.text, payload: o.payload, tokens: o.tokens,
      });
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error appending run event:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

run
  .command('end')
  .description('Mark a run finished with a verdict')
  .requiredOption('--run <id>', 'Run id')
  .option('--status <s>', 'done | failed (default done)', 'done')
  .option('--verdict <v>', 'Orchestrator verdict, e.g. APPROVED')
  .action(async (o) => {
    try {
      const { data } = await axios.patch(`${API_URL}/agent-runs/${o.run}`, {
        status: o.status, verdict: o.verdict,
      });
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error ending run:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

run
  .command('source')
  .description("Attach or correct a run's worker session source path (accepts an absolute path or a ~/glob keyed on the session id)")
  .requiredOption('--run <id>', 'Run id')
  .requiredOption('--source <path>', 'Absolute path or ~/glob pattern of the worker session JSONL')
  .action(async (o) => {
    try {
      const { data } = await axios.patch(`${API_URL}/agent-runs/${o.run}`, {
        sourcePath: o.source,
      });
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error updating run source:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

run
  .command('list')
  .description('List agent runs for an item')
  .requiredOption('--item <id>', 'AgEnFK item id')
  .action(async (o) => {
    try {
      /*
       * Resolve a short id the way `agenfk get` does. This passed the value
       * straight to the route, which filters by EXACT item id - so
       * `run list --item 2cab541e` returned [] for a card that had runs, and
       * made a working registration look broken.
       */
      let itemId = o.item;
      if (itemId.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const resolved = resolveItemIdPrefix(allItems, itemId);
        if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); }
        itemId = resolved.id;
      }
      const { data } = await axios.get(`${API_URL}/items/${itemId}/agent-runs`);
      console.log(structuredOutput(data));
    } catch (error: any) {
      console.error(chalk.red('Error listing runs:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('log-test <id>')
  .description('Log a test result for an item (MCP fallback: log_test_result)')
  .requiredOption('--command <cmd>', 'Test command that was run')
  .requiredOption('--output <text>', 'Test output')
  .requiredOption('--status <status>', 'Result status: PASSED or FAILED')
  .action(async (id, options) => {
    const status = options.status.toUpperCase();
    if (status !== 'PASSED' && status !== 'FAILED') {
      console.error(chalk.red('--status must be PASSED or FAILED'));
      process.exit(1);
    }
    try {
      // Resolve a short id the way `get` does: GET/PUT /items/:id match the EXACT id.
      let itemId = id;
      if (itemId.length < 36) {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const resolved = resolveItemIdPrefix(allItems, itemId);
        if (!resolved.ok) { console.error(chalk.red(resolved.error)); process.exit(1); return; }
        itemId = resolved.id;
      }
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      const tests = item.tests || [];
      tests.push({ id: randomUUID(), command: options.command, output: options.output, status, executedAt: new Date() });
      await axios.put(`${API_URL}/items/${itemId}`, { tests });
      console.log(chalk.green(`Test result logged: ${status}`));
    } catch (error: any) {
      console.error(chalk.red('Error logging test result:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

program
  .command('gatekeeper')
  .description('Check workflow authorization before making changes (MCP fallback: workflow_gatekeeper)')
  .option('--intent <text>', 'Description of what you intend to do')
  .option('--role <role>', 'Role label (planning|coding|review|testing|closing); defaults to the role of the step the card is on')
  .option('--item-id <id>', 'Specific item ID to check against')
  .option('--json', 'Output as JSON')
  .option('--session <id>', 'Harness session id to key the active-work note on (defaults to AGENFK_SESSION_ID, then CLAUDE_CODE_SESSION_ID, then AGENFK_PI_SESSION_ID)')
  .action(async (options) => {
    try {
      const here = cwdProject(process.cwd());
      if (here && !here.projectId) {
        const msg = `❌ WORKFLOW BREACH: ${unlinkedProjectMessage(here, process.cwd())}`;
        if (options.json) {
          console.log(JSON.stringify({ authorized: false, notLinked: true, message: msg, task: null }));
        } else {
          console.log(chalk.red(msg));
        }
        process.exit(1);
        return;
      }

      const { data: items } = await axios.get(`${API_URL}/items`);
      const projectId = here?.projectId ?? null;
      const projectItems = projectId ? items.filter((i: any) => i.projectId === projectId) : items;

      // Cross-project diagnostic: if an explicit --item-id resolves ONLY to an
      // item in a DIFFERENT project than the current directory (no in-project
      // match), say so plainly. The old behaviour reported a misleading "not in
      // an active working step", which sent agents into a card-thrashing spiral
      // over a misfiled item. detectCrossProjectItem prefers an in-project match
      // so a colliding id-prefix never wrongly short-circuits legitimate work.
      if (options.itemId && projectId) {
        const globalMatch: any = detectCrossProjectItem(items as any[], options.itemId, projectId);
        if (globalMatch) {
          let nameOf = (id: string) => id?.substring(0, 8);
          try {
            const { data: projects } = await axios.get(`${API_URL}/projects`);
            const m: Record<string, string> = Object.fromEntries(projects.map((p: any) => [p.id, p.name]));
            nameOf = (id: string) => (m[id] ? `${id.substring(0, 8)} (${m[id]})` : id?.substring(0, 8));
          } catch { /* names are best-effort */ }
          const msg = `❌ WORKFLOW BREACH: Item [${globalMatch.id.substring(0, 8)}] "${globalMatch.title}" belongs to project ${nameOf(globalMatch.projectId)}, but this directory is project ${nameOf(projectId)}.\n→ Move it:  agenfk move ${globalMatch.id} ${projectId}\n  …or run agenfk from the item's own project repo.`;
          if (options.json) {
            console.log(JSON.stringify({ authorized: false, crossProject: true, message: msg, task: null }));
          } else {
            console.log(chalk.red(msg));
          }
          process.exit(1);
          return;
        }
      }

      // Fetch the project's active flow so authorization is flow-aware: any
      // STORY/TASK/BUG in a non-anchor working step is authorizable (an EPIC is
      // never worked directly — CGLAB-110), regardless of whether the step is
      // literally named IN_PROGRESS. Falls back to default TODO/DONE anchors
      // when no flow is resolvable.
      let activeFlow: any = null;
      let flowFetchFailed = false;
      // With --item-id and no project here, the card names its own project: its
      // flow still decides the step and its role (d26832d6 #11).
      const flowProject = projectId
        ?? (options.itemId ? (items as any[]).find((i: any) => i.id === options.itemId || String(i.id).startsWith(options.itemId))?.projectId ?? null : null);
      if (flowProject) {
        try { ({ data: activeFlow } = await axios.get(`${API_URL}/projects/${flowProject}/flow`)); }
        catch {
          // Do NOT swallow this. Without the flow the step's exit criteria are
          // unknown, and reporting "no criteria" for a failed lookup asserts a
          // bar does not exist when it was never read.
          activeFlow = null;
          flowFetchFailed = true;
        }
      }

      const decision = decideGatekeeperAuthorization(projectItems, activeFlow, {
        itemId: options.itemId,
        intent: options.intent,
        role: options.role,
      });

      /*
       * THE BASE MOVED UNDER THE AGENT (44163aa2), and the CLI is where most
       * agents actually are - the MCP tool is opt-in. Same notice the MCP
       * gatekeeper appends, from the same core helper, so the two cannot say
       * different things about the same tree.
       *
       * Advisory only: `shouldWait` (the 20-commit threshold) belongs to the
       * DISPATCHER, not to a gate that runs before every edit.
       */
      let driftNotice = '';
      if (decision.authorized && decision.task) {
        const project = await axios
          .get(`${API_URL}/projects/${(decision.task as any).projectId}`)
          .then(r => r.data)
          .catch(() => null);
        const target = driftTargets(decision.task as any, projectItems, project?.projectRoot);
        if (target) {
          driftNotice = dispatchDriftNotice({
            ...target,
            deps: { run: args => execFileSync('git', args as string[], { encoding: 'utf8', windowsHide: true }) },
          });
        }
      }

      // Record which card this session is working on (CGLAB-177). This is the
      // one place the workflow resolves that unambiguously — the run recorder
      // reads it instead of guessing, because `?active=true` can return dozens
      // of items across projects and attributing work to the wrong card is
      // worse than recording none.
      //
      // CGLAB-570: the note is KEYED to this session when one is known. The
      // explicit flag wins; otherwise the env the harness sets for us —
      // AGENFK_SESSION_ID, then Claude Code's CLAUDE_CODE_SESSION_ID (set in
      // Bash tool subprocesses, matching the session_id hooks receive), then
      // pi's AGENFK_PI_SESSION_ID (gatekeeperSessionId). A
      // keyed note is the common path now: the run recorder STRICTLY refuses
      // the shared note for sessions it can name, so a sessionless gatekeeper
      // run records nothing rather than capturing every other session's runs
      // for the TTL.
      if (decision.authorized && decision.task?.id) {
        const sessionId = gatekeeperSessionId(options.session, process.env);
        await recordActiveWork({ id: decision.task.id, projectId: (decision.task as any).projectId }, sessionId, {
          env: process.env,
          post: (body) => axios.post(`${API_URL}/active-work`, body, { timeout: 5000 }),
        });
        // GH-389: the session-to-card journal the usage counts are attributed by.
        const usageWarning = await reportSessionCard(decision.task.id, harnessActor(), {
          post: (body) => axios.post(`${API_URL}/session-cards`, body, {
            timeout: 5000,
            headers: { 'x-agenfk-internal': fs.readFileSync(path.join(os.homedir(), '.agenfk', 'verify-token'), 'utf8').trim() },
          }),
        });
        if (usageWarning) console.error(usageWarning);
      }

      // 37a292a7: what leaving this step will run, so the agent does not run the
      // suite first when verify will - and knows the tests are its own when it won't.
      // Advice only: a server that cannot answer it never stops the authorization.
      let onLeave: any = null;
      if (decision.authorized && decision.task?.id) {
        onLeave = await axios.get(`${API_URL}/items/${decision.task.id}/leave-plan`, { timeout: 5000 }).then(r => r.data ?? null).catch(() => null);
      }

      if (options.json) {
        console.log(JSON.stringify({
          authorized: decision.authorized,
          message: decision.message,
          task: decision.task ? { id: decision.task.id, title: decision.task.title, status: decision.task.status } : null,
          baseDrift: driftNotice || null,
          exitCriteria: decision.exitCriteria ?? null,
          // criteriaState keeps "absent" and "unknown" distinguishable for JSON
          // consumers; exitCriteria is null for both.
          criteriaState: decision.criteriaState ?? null,
          activeFlow: decision.activeFlow ?? null,
          codingStep: decision.codingStep ?? null,
          finalStep: decision.finalStep ?? null,
          leavePlan: onLeave,
          flowFetchFailed,
        }));
      } else {
        console.log(decision.authorized ? chalk.green(decision.message + driftNotice) : chalk.red(decision.message));
        if (onLeave?.advice) console.log(chalk.cyan(`\n${onLeave.advice}`));
        if (flowFetchFailed) {
          console.error(chalk.yellow(`⚠️  Could not load the project's flow from ${API_URL}. Exit criteria are unknown, not absent — retry or run \`agenfk flow show\` before advancing.`));
        }
      }
      process.exit(decision.authorized ? 0 : 1);
    } catch (error: any) {
      console.error(chalk.red('Error checking workflow:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

const reviewCmd = program
  .command('review')
  .description('Record independent reviews');

reviewCmd
  .command('record <id>')
  .description('Record an independent review of a card. The server reads the reviewer\'s identity from --transcript (a session log under ~/.claude/projects, ~/.pi/agent/sessions, ~/.omp/agent/sessions, ~/.codex/sessions or ~/.gemini/antigravity-cli/brain), so the reviewer must not be the author. MCP: record_review.')
  .requiredOption('--transcript <path>', 'The REVIEWER\'s session log, e.g. a Claude Code sub-agent\'s <session>/subagents/agent-<id>.jsonl')
  .option('--range <from..to>', 'The commits the review covered. Leave it out (or pass auto) and the server uses where the card began, up to HEAD - uncommitted work included')
  .requiredOption('--findings <json>', 'JSON list of { "title", "state": "fixed"|"rejected", "severity"?: "HIGH"|"MEDIUM"|"LOW", "reason"? } ([] when nothing was found)')
  .option('--lens <name>', 'A lens the review covered (repeatable; default general)', (v: string, prev: string[] = []) => [...prev, v])
  .action(async (id, options) => {
    let findings: unknown;
    try { findings = JSON.parse(options.findings); } catch {
      console.error(chalk.red('Error: --findings must be JSON, e.g. [{"title":"null check in x","state":"fixed"}]'));
      process.exit(1);
      return;
    }
    const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
    if (!fs.existsSync(tokenPath)) {
      console.error(chalk.red('Error: ~/.agenfk/verify-token not found.'));
      process.exit(1);
      return;
    }
    const verifyToken = fs.readFileSync(tokenPath, 'utf8').trim();
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(id);
      if (!resolvedId) return;
      id = resolvedId;
      const { data } = await axios.post(`${API_URL}/items/${id}/review-records`,
        { transcript: options.transcript, range: options.range ?? 'auto', findings, ...(options.lens ? { lenses: options.lens } : {}) },
        { headers: { 'x-agenfk-internal': verifyToken } });
      const who = data?.reviewer ? `${data.reviewer.client} session ${data.reviewer.sessionId}${data.reviewer.agentId ? `, agent ${data.reviewer.agentId}` : ''}` : 'the reviewer';
      const over = data?.range?.from && data?.range?.to ? ` over ${String(data.range.from).slice(0, 12)}..${String(data.range.to).slice(0, 12)}` : '';
      console.log(chalk.green(`✅ Review recorded for [${String(id).slice(0, 8)}] by ${who}${over}: ${(data?.findings ?? []).length} finding(s).`));
    } catch (e: any) {
      const error = String(e.response?.data?.error || e.message);
      console.error(chalk.red(`❌ ${error}`));
      // CGLAB-457: refused over the transcript - list this session's sub-agent logs to choose from. Never pick one.
      const session = process.env.CLAUDE_CODE_SESSION_ID;
      // omp first: it sets this in every shell, also when Claude Code started omp.
      const own = process.env.PI_SESSION_FILE;
      const ompFile = own && ompSessionRoots(os.homedir()).some(root => own.startsWith(root + path.sep)) ? own : null;
      if ((ompFile || session) && /transcript|session folder|names no session|layout|not a file/i.test(error)) {
        const candidates = ompFile ? ompSubagentTranscripts(ompFile) : subagentTranscripts(os.homedir(), session!);
        if (candidates.length) {
          console.error(chalk.yellow("This session's sub-agent transcripts, newest first - pass the reviewer's as --transcript:"));
          for (const c of candidates) console.error(`  ${c.path}${c.prompt ? `\n      "${c.prompt}"` : ''}`);
        }
      }
      process.exit(1);
    }
  });

reviewCmd
  .command('brief <id>')
  .description('Print the brief for an independent reviewer of a card on its review step: the range, the files changed, the tree\'s warnings, the author\'s evidence as claims, the tests already run, what leaving the step runs, and the rules that keep the reviewer independent. Give its text to the reviewer as its prompt. Read-only. MCP: review_brief.')
  .option('--json', 'Print the whole brief as JSON')
  .action(async (id, options) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(id);
      if (!resolvedId) return;
      id = resolvedId;
      const { data } = await axios.get(`${API_URL}/items/${id}/review-brief`);
      console.log(options.json ? JSON.stringify(data, null, 2) : data.text);
    } catch (e: any) {
      console.error(chalk.red(`❌ ${e.response?.data?.error || e.message}`));
      process.exit(1);
    }
  });

program
  .command('verify [id] [command]')
  .description('Log evidence and advance item to next flow step (MCP fallback: validate_progress), or run headless step verification with --headless.')
  .option('--evidence <text>', 'REQUIRED (unless --headless or --plan): How you satisfied the current step\'s exit criteria')
  // 961f301d: removed. Kept hidden and IGNORED, so an older script or rule bundle still verifies - and still waits.
  .addOption(new Option('--no-wait').hideHelp())
  .option('--wait-minutes <n>', 'How long to wait for a person\'s approval before giving up (default 9)')
  .option('--check <name=outcome>', 'Report an agent check of this step: <name>=pass or <name>=fail (repeatable)', (v: string, acc: string[] = []) => [...acc, v])
  .option('--check-note <name=text>', 'What you found for a reported agent check, or your answer to one of the step\'s failing warnings: <name>=<text> (repeatable)', (v: string, acc: string[] = []) => [...acc, v])
  .option('--plan', 'Dry run: say what leaving the current step would run on this tree (reuse, only the changed or affected tests, the whole suite, a sibling\'s green, or nothing) - runs nothing, moves nothing')
  .option('--headless', 'Run deterministic step verification locally without a running AgEnFK server or SQLite board')
  .option('--step-role <role>', `With --headless: step role to verify (${HEADLESS_STEP_ROLES.join(' | ')})`)
  .option('--workdir <path>', 'With --headless: git working directory to verify (defaults to current directory)')
  .option('--flow <flow.json>', 'With --headless: optional flow JSON file defining step checks')
  .option('--context <context.json>', 'With --headless: optional context JSON file with step-to-step state')
  .option('--verify-cmd <cmd>', 'With --headless: command to run for test capture / verification')
  .option('--sandbox', 'With --headless: run --verify-cmd and command-check checks inside agenfk airlock exec (fail-closed exit 125)')
  .option('--json', 'With --plan or --headless: print structured JSON output')
  .action(async (id, command, options) => {
    if (options.headless) {
      if (!options.stepRole) {
        const msg = `Error: --step-role is required with --headless (${HEADLESS_STEP_ROLES.join(' | ')}).`;
        if (options.json) console.log(JSON.stringify({ passed: false, exitCode: 1, error: msg }));
        else console.error(chalk.red(msg));
        process.exit(1);
        return;
      }
      try {
        const result = await runHeadlessVerify({
          stepRole: options.stepRole,
          workdir: options.workdir,
          flowPath: options.flow,
          contextPath: options.context,
          verifyCmd: options.verifyCmd ?? command,
          sandbox: Boolean(options.sandbox),
          json: Boolean(options.json),
        });
        if (options.json) {
          await writeAndExit(process.stdout, JSON.stringify(result, null, 2), result.exitCode);
          return;
        }
        const text = formatHeadlessVerifyText(result);
        if (result.passed) {
          await writeAndExit(process.stdout, chalk.green(text), result.exitCode);
        } else {
          await writeAndExit(process.stderr, chalk.red(text), result.exitCode);
        }
        return;
      } catch (e: any) {
        const msg = e?.message || String(e);
        if (options.json) {
          await writeAndExit(process.stdout, JSON.stringify({ passed: false, exitCode: 1, error: msg }), 1);
        } else {
          await writeAndExit(process.stderr, chalk.red(`Error: ${msg}`), 1);
        }
        return;
      }
    }
    if (!id) {
      console.error(chalk.red('Error: <id> is required unless --headless is specified.'));
      process.exit(1);
      return;
    }
    // 2ebacb23: the dry run needs no evidence and never posts a verify.
    if (options.plan) {
      try {
        let targetId = id;
        if (id.length < 36) {
          const { data: allItems } = await axios.get(`${API_URL}/items`);
          const found = allItems.filter((i: any) => i.id.startsWith(id));
          if (found.length !== 1) { console.error(chalk.red(found.length ? `Ambiguous ID ${id}` : `No item found starting with ${id}`)); process.exit(1); return; }
          targetId = found[0].id;
        }
        const { data: plan } = await axios.get(`${API_URL}/items/${targetId}/leave-plan?predict=1`);
        if (options.json) console.log(JSON.stringify(plan));
        else console.log(`${plan.advice}${plan.prediction?.advice ? `\n${plan.prediction.advice}` : ''}\n${chalk.gray('(Dry run: nothing ran and the card did not move.)')}`);
      } catch (e: any) {
        console.error(chalk.red('Error reading the leave plan:'), e.response?.data?.error || e.message);
        process.exit(1);
        return;
      }
      process.exit(0);
      return;
    }
    if (!options.evidence) {
      console.error(chalk.red('Error: --evidence is required. Describe how you satisfied the current step\'s exit criteria.'));
      process.exit(1);
      return;
    }
    // C3b: refused here, before anything is sent - a typo must not cost a verify.
    const reported = parseCheckFlags(options.check ?? [], options.checkNote ?? []);
    if ('error' in reported) {
      console.error(chalk.red(`Error: ${reported.error}`));
      process.exit(1);
      return;
    }

    const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
    if (!fs.existsSync(tokenPath)) {
      console.error(chalk.red('Error: ~/.agenfk/verify-token not found.'));
      process.exit(1);
      return;
    }
    const verifyToken = fs.readFileSync(tokenPath, 'utf8').trim();

    let targetId = id;
    if (id.length < 36) {
      try {
        const { data: allItems } = await axios.get(`${API_URL}/items`);
        const found = allItems.filter((i: any) => i.id.startsWith(id));
        if (found.length === 0) { console.error(chalk.red(`No item found starting with ${id}`)); process.exit(1); return; }
        if (found.length > 1) { console.error(chalk.red(`Ambiguous ID ${id}`)); process.exit(1); return; }
        targetId = found[0].id;
      } catch (e: any) {
        console.error(chalk.red('Error resolving item:'), e.response?.data?.error || e.message);
        process.exit(1);
        return;
      }
    }

    // Follow an async validate run to completion, streaming output. No overall
    // deadline — the verifyCommand may legitimately run for a long time.
    const follow = (runId: string) => followValidateRun({
      poll: async () => {
        try {
          return (await axios.get(`${API_URL}/items/validate-runs/${runId}`, { headers: { 'x-agenfk-internal': verifyToken }, timeout: 10000 })).data;
        } catch (e: any) {
          // 404 is a definitive answer (run expired / server restarted mid-run),
          // not a connection blip — don't retry, surface the server's guidance.
          if (e.response?.status === 404) {
            const fatal: any = new Error(e.response.data?.message || 'The validation run is unknown to the server (it may have restarted). Check the item\'s comments for the persisted outcome before re-running verify.');
            fatal.fatal = true;
            throw fatal;
          }
          throw e;
        }
      },
      onOutput: (chunk: string) => process.stdout.write(chunk),
    });

    // The --check reports are about the step they were given on: once the card is elsewhere, stop sending them.
    let sendReports = true;
    /** One verify: its outcome, never an exit. Throws only when following a run fails. */
    const attempt = async (): Promise<{ ok: boolean; message?: string; output?: string; checks?: BlockingCheck[] }> => {
      try {
        // Report the caller's cwd so the server can run the verifyCommand in this
        // project's directory (resolved up to the repo root), not the daemon's own
        // cwd — matching the MCP validate_progress path (CGLAB-13).
        const body: any = { evidence: options.evidence, async: true, cwd: process.cwd() };
        // Who is advancing the card (CGLAB-381), so a review check can tell an
        // independent reviewer apart from the author.
        const actor = harnessActor();
        if (actor) body.actor = actor;
        if (command) body.command = command;
        if (sendReports && reported.agentChecks.length) body.agentChecks = reported.agentChecks;
        if (sendReports && reported.checkAnswers?.length) body.checkAnswers = reported.checkAnswers;
        // 5-minute POST timeout: a NEW server answers 202 in milliseconds, but an
        // OLD server (upgrade window) ignores async:true and blocks for the whole
        // command — keep the previous ceiling so that path doesn't regress.
        const res = await axios.post(`${API_URL}/items/${targetId}/validate`, body, { headers: { 'x-agenfk-internal': verifyToken }, timeout: 300000 });
        if (res.status === 202 && res.data?.runId) {
          console.log(chalk.blue(res.data.message || `⏳ Validation running in background…`));
          const final = await follow(res.data.runId);
          return { ok: final.status === 'passed', message: final.message, checks: final.checks };
        }
        // Synchronous fast-path (no command executed: anchor advance, sibling
        // propagation, intermediate step without command).
        return { ok: true, message: res.data.message, output: res.data.output };
      } catch (error: any) {
        const errData = error.response?.data;
        // A run is already active for this item — follow it instead of failing.
        if (errData?.error === 'VALIDATE_RUN_ACTIVE' && errData.runId) {
          console.log(chalk.yellow(errData.message || 'A validation run is already active — following it.'));
          const final = await follow(errData.runId);
          return { ok: final.status === 'passed', message: final.message, checks: final.checks };
        }
        if (errData === undefined && (error?.fatal || !error?.response)) throw error;
        return { ok: false, message: errData?.message || errData?.error || error.message, output: errData?.output, checks: errData?.checks };
      }
    };

    /*
     * c857900e: when a person's approval is the only thing holding the card,
     * open the board on it and wait for the go-ahead, then verify again - the
     * agent carries on with no message in its chat. Bounded: an agent's tool
     * call is killed after minutes, so past the deadline it says to run the
     * same verify again, which waits again.
     */
    if (options.wait === false) console.error(chalk.yellow('⚠️  --no-wait was removed and is ignored: when only a person\'s approval blocks the card, verify opens it on the board and waits.'));
    const canWait = waitAllowed(process.env);
    const waitMinutes = options.waitMinutes !== undefined && Number.isFinite(Number(options.waitMinutes)) ? Math.max(0, Number(options.waitMinutes)) : 9;
    const pollMs = Number(process.env.AGENFK_APPROVAL_POLL_MS) || 3000;
    const gatesNow = async () => (await axios.get(`${API_URL}/items/${targetId}/gates`, { timeout: 10000 })).data;
    let opened = false;
    // An approval that lands but does not let the card go is not waited on forever.
    for (let round = 0; round < 5; round++) {
      let r: Awaited<ReturnType<typeof attempt>>;
      try {
        r = await attempt();
      } catch (e: any) {
        console.error(chalk.red(`\n❌ ${e?.message || e}`));
        process.exit(1);
        return;
      }
      if (r.ok) {
        if (r.output) console.log(r.output);
        console.log(chalk.green(r.message || `\n✅ Validation passed.`));
        return;
      }
      if (r.output) console.error(r.output);
      // The server's refusals carry their own icon; one is enough.
      console.error(chalk.red(`\n❌ ${(r.message || 'Validation failed.').replace(/^\s*❌\s*/, '')}`));
      if (!onlyApprovalBlocks(r.checks)) { process.exit(1); return; }
      const commands = (r.checks ?? []).filter(c => c.blocking).map(commandWaitedOn).filter((c): c is NonNullable<typeof c> => c !== null);
      const stepBlocks = (r.checks ?? []).some(c => c.blocking && c.id === 'human-approval');
      const what = [stepBlocks ? 'this step' : '', ...commands.map(c => `the command ${c.command ?? ''}`.trim())].filter(Boolean).join(' and ');
      // 8a62a8c2: the request for the approval, in the chat - the agent relays it to the person.
      const askForApproval = async () => {
        let card: any = null;
        try { card = (await axios.get(`${API_URL}/items/${targetId}`, { timeout: 10000 })).data; } catch { /* the block still names the card */ }
        const url = buildUiOpenUrl(resolveDashboardUrl(path.resolve(__dirname, '../../..')), targetId, card?.projectId ?? findProjectId(process.cwd()), { view: 'overview' });
        console.log(chalk.yellow(approvalNeededBlock({ what, itemId: targetId, title: typeof card?.title === 'string' ? card.title : undefined, url })));
      };
      if (!canWait) {
        await askForApproval();
        process.exit(1);
        return;
      }
      let before: GatesSnapshot | null = null;
      try { before = await gatesNow(); } catch { /* the wait polls again */ }
      // An approval that landed while the refused verify ran is already here: verify again at once.
      if (alreadySatisfied(r.checks, before)) {
        console.log(chalk.green('✅ Approved while the checks ran — verifying again.'));
        continue;
      }
      if (!opened) {
        // --details: the approval is given on the card's Overview, so open it there.
        spawnSync(process.execPath, [process.argv[1], 'ui', '--open', targetId, '--details'], { stdio: 'inherit', windowsHide: true });
        opened = true;
      }
      await askForApproval();
      console.log(chalk.cyan(`⏳ Waiting up to ${waitMinutes} min for a person to approve ${what} on the board…`));
      const outcome = await waitForApproval({
        step: before?.step ?? '',
        approvalsBefore: before?.approvals?.length ?? 0,
        commandsWaitedOn: commands.map(c => ({ hash: c.hash, approvedAt: approvedAt(before, c.hash) })),
        // Without a baseline, never a step move we could not compare.
        poll: async () => { const g = await gatesNow(); return before ? g : { ...g, step: '' }; },
        intervalMs: pollMs,
        deadlineMs: waitMinutes * 60_000,
      });
      if (outcome === 'moved') {
        // A person moved the card on (or back) on the board: this verify's step is behind it.
        sendReports = false;
        console.log(chalk.yellow(`The card left ${before?.step ?? 'the step'} on the board while this waited; nothing more to verify here. Run agenfk verify again for the step it is on now.`));
        return;
      }
      if (outcome === 'timeout') {
        await askForApproval();
        console.error(chalk.yellow(`Still waiting for a person's approval. Once it is given, run the same agenfk verify again: it waits again and carries on.`));
        process.exit(1);
        return;
      }
      console.log(chalk.green('✅ Approved on the board — verifying again.'));
    }
    console.error(chalk.red('\n❌ The card was approved but is still refused: check its step checks on the board.'));
    process.exit(1);
  });

// ── Branch commands ──────────────────────────────────────────────────────────

const branchCmd = program
  .command('branch')
  .description('Manage git branches for AgEnFK items');

branchCmd
  .command('create <itemId>')
  .description('Create a git branch for an item (--name is used verbatim; generated as feature/<slug>, fix/<slug> for BUG when omitted). Stores branch name on the item.')
  .option('--name <name>', 'Branch name to use verbatim (no prefix is added or stripped; surrounding whitespace is trimmed)')
  .action(async (itemId, options) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (item.parentId) {
        console.error(chalk.red(`❌ Branches are tracked on top-level items only. Item [${itemId.substring(0, 8)}] is a child of [${item.parentId.substring(0, 8)}]. Run this command on the parent item instead.`));
        process.exit(1);
      }
      const explicitName = options.name !== undefined ? options.name.trim() : undefined;
      // trimmed above: '' here catches empty and whitespace-only; undefined falls through to generation
      if (explicitName === '') {
        console.error(chalk.red('❌ --name must not be empty or whitespace.'));
        process.exit(1);
      }
      const branchName = explicitName !== undefined
        ? explicitName
        : buildBranchName(item.type, item.title);

      console.log(chalk.blue(`Creating branch: ${branchName}`));
      try {
        // No shell: the name must reach git as exactly one argument (no word-splitting,
        // no shell injection). Git validates the refname itself and rejects invalid names
        // (leading dash, embedded space) with a clean error.
        execFileSync('git', ['checkout', '-b', branchName], { stdio: 'inherit', windowsHide: true });
      } catch {
        console.error(chalk.red(`Failed to create branch. Does it already exist? Try: git checkout ${branchName}`));
        process.exit(1);
      }

      await axios.put(`${API_URL}/items/${itemId}`, { branchName });
      console.log(chalk.green(`✅ Branch '${branchName}' created and linked to item [${itemId.substring(0, 8)}].`));
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

const worktreeCmd = program
  .command('worktree')
  .description('Manage per-item git worktrees, so several agents can work at once');

worktreeCmd
  .command('prune')
  .option('-y, --yes', 'Remove without asking. Only what a dry run would have listed.')
  .description('Show which finished cards still hold a worktree, and remove the ones you confirm')
  .action(async (options: { yes?: boolean }) => {
    /*
     * Deliberately a command rather than a rule.
     *
     * Removing a worktree when its card reaches the final step is the obvious
     * policy and the wrong one: people go back to a directory after closing a
     * card, and deleting a working tree is not something undo recovers. So
     * this lists what it WOULD remove and removes only what the person
     * confirms — which still answers the real complaint, because what has
     * already accumulated can finally be cleared.
     */
    // The same resolution `current-project` uses (CGLAB-625: local.json first).
    const here = requireCwdProject();
    if (!here) return;
    const { projectId } = here;
    const { data: items } = await axios.get(`${API_URL}/items`, {
      params: projectId ? { projectId } : undefined,
    });
    const { data: flow } = await axios
      .get(`${API_URL}/projects/${projectId}/flow`)
      .catch(() => ({ data: null }));

    // "Finished" is whatever this project's flow says it is. Hardcoding DONE
    // would offer nothing on a custom flow.
    const finalSteps: string[] = flow?.steps?.length
      ? [flow.steps[flow.steps.length - 1].name]
      : ['DONE'];

    const candidates = prunableWorktrees(items ?? [], {
      finalSteps,
      isDirty: (dir: string) => {
        // Throws if the directory is gone or is not a repository, and the
        // caller treats a throw as "do not touch" — a failed check read as
        // clean is how a tool deletes work nobody pushed.
        const out = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8', windowsHide: true });
        return out.trim().length > 0;
      },
    });

    if (candidates.length === 0) {
      console.log(chalk.green('Nothing to prune: no finished card is holding a clean worktree.'));
      return;
    }

    console.log(chalk.blue(`\n${candidates.length} worktree(s) could be removed:\n`));
    for (const c of candidates) {
      console.log(`  ${chalk.bold(c.title)}`);
      console.log(chalk.gray(`    ${c.path}`));
      console.log(chalk.gray(`    ${c.reason}`));
    }

    if (!options.yes) {
      // The listing IS the default. Someone running this to see what is there
      // must not have anything deleted by it.
      console.log(chalk.yellow('\nNothing was removed. Re-run with --yes to remove these.'));
      return;
    }

    let removed = 0;
    for (const c of candidates) {
      try {
        // Through git, not rm: it also clears the .git/worktrees registration,
        // and leaving those behind is half the slowdown this is meant to fix.
        execFileSync('git', ['worktree', 'remove', c.path], { stdio: 'ignore', windowsHide: true });
        removed += 1;
      } catch (e: any) {
        console.log(chalk.yellow(`  Kept ${c.path}: ${e?.message ?? 'git refused'}`));
      }
    }
    console.log(chalk.green(`\nRemoved ${removed} of ${candidates.length}.`));
  });

worktreeCmd
  .command('create <itemId>')
  .description("Create (or adopt) the item's git worktree and link it to the item")
  .option('--root <path>', 'Directory that holds all worktrees (default: ~/.agenfk/worktrees)')
  .action(async (itemId, options) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data } = await axios.post(`${API_URL}/items/${itemId}/worktree`, {
        root: options.root,
      });
      const verb = data.created ? 'Created' : 'Reusing';
      console.log(chalk.green(`✅ ${verb} worktree for [${itemId.substring(0, 8)}]`));
      console.log(`   ${chalk.cyan(data.path)}  ${chalk.dim(`(${data.branchName})`)}`);
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

worktreeCmd
  .command('status <itemId>')
  .description("Show the item's worktree and whether its directory is still there")
  .action(async (itemId) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data } = await axios.get(`${API_URL}/items/${itemId}/worktree`);
      // 686fdbf6: a tree the card chose is where it runs, whatever it carries.
      if (data.chosen) {
        console.log(`Runs in:  ${chalk.cyan(data.chosen === 'root' ? 'the project root (chosen with --worktree none)' : `${data.chosen} (chosen with --worktree)`)}`);
      }
      if (!data.path) {
        console.log(chalk.yellow(`No worktree for [${itemId.substring(0, 8)}].`));
        return;
      }
      console.log(`Worktree: ${chalk.cyan(data.path)}`);
      console.log(`Branch:   ${chalk.cyan(data.branchName ?? '(none)')}`);
      // "recorded but missing" is a real state — someone deleted the directory
      // by hand — and it needs recreating, not a plain cd.
      console.log(`On disk:  ${data.exists ? chalk.green('yes') : chalk.yellow('no — run `agenfk worktree create` to recreate')}`);
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

worktreeCmd
  .command('remove <itemId>')
  .description("Remove the item's worktree directory (the branch and its commits are kept)")
  .action(async (itemId) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data } = await axios.delete(`${API_URL}/items/${itemId}/worktree`);
      console.log(data.removed
        ? chalk.green(`✅ Worktree removed for [${itemId.substring(0, 8)}]. The branch and its commits are untouched.`)
        : chalk.yellow(`No worktree to remove for [${itemId.substring(0, 8)}].`));
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

branchCmd
  .command('push <itemId>')
  .description('Push the item\'s tracked branch to remote (no-op if no remote configured)')
  .action(async (itemId) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (!item.branchName) {
        console.error(chalk.yellow(`⚠ No branch linked to item [${itemId.substring(0, 8)}]. Run 'agenfk branch create' first.`));
        process.exit(1);
      }

      let hasRemote = false;
      try {
        const remotes = execSync('git remote', { encoding: 'utf8', windowsHide: true }).trim();
        hasRemote = remotes.length > 0;
      } catch { /* not a git repo */ }

      if (!hasRemote) {
        console.log(chalk.yellow('ℹ No git remote configured — skipping push.'));
        return;
      }

      console.log(chalk.blue(`Pushing branch '${item.branchName}' to remote...`));
      execSync(`git push -u origin ${item.branchName}`, { stdio: 'inherit', windowsHide: true });
      console.log(chalk.green(`✅ Branch '${item.branchName}' pushed to remote.`));
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

branchCmd
  .command('status <itemId>')
  .description('Show the branch linked to an item and whether it has been pushed to remote')
  .action(async (itemId) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (!item.branchName) {
        console.log(chalk.yellow(`No branch linked to item [${itemId.substring(0, 8)}].`));
        return;
      }

      console.log(`Branch: ${chalk.cyan(item.branchName)}`);

      try {
        const remoteBranches = execSync('git branch -r', { encoding: 'utf8', windowsHide: true });
        const pushed = remoteBranches.split('\n').some(b => b.trim().endsWith(item.branchName));
        console.log(`Remote: ${pushed ? chalk.green('pushed') : chalk.yellow('not pushed yet')}`);
      } catch {
        console.log(`Remote: ${chalk.dim('(not in a git repo)')}`);
      }
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

branchCmd
  .command('link <itemId> <branchName>')
  .description('Link an existing local git branch to an item')
  .action(async (itemId, branchName) => {
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (item.parentId) {
        console.error(chalk.red(`❌ Branches are tracked on top-level items only. Item [${itemId.substring(0, 8)}] is a child of [${item.parentId.substring(0, 8)}]. Run this command on the parent item instead.`));
        process.exit(1);
        return;
      }

      // Validate branch name to prevent shell injection
      if (/[^a-zA-Z0-9\-_./]/.test(branchName)) {
        console.error(chalk.red(`❌ Invalid branch name: '${branchName}'. Branch names may only contain letters, digits, hyphens, underscores, dots, and forward slashes.`));
        process.exit(1);
        return;
      }

      // Verify the branch exists locally
      try {
        execSync(`git rev-parse --verify --end-of-options ${branchName}`, { stdio: 'ignore', windowsHide: true });
      } catch {
        console.error(chalk.red(`❌ Branch '${branchName}' does not exist locally.`));
        process.exit(1);
        return;
      }

      await axios.put(`${API_URL}/items/${itemId}`, { branchName });
      console.log(chalk.green(`✅ Branch '${branchName}' linked to item [${itemId.substring(0, 8)}].`));
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

// ── PR commands ───────────────────────────────────────────────────────────────

function checkGhCli(): boolean {
  try {
    execSync('gh --version', { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const prCmd = program
  .command('pr')
  .description('Manage pull requests for AgEnFK items (requires GitHub CLI)');

prCmd
  .command('import <prNumber>')
  .description('Open a card from an existing pull request, bringing its title, body and branch')
  .action(async (prNumber: string) => {
    /*
     * The card CGLAB-177 asked for. The server holds every decision — reuse
     * rather than duplicate, body without the conversation, no fetch for a
     * fork — so this is the thin part: find the project, POST, report.
     *
     * It exists at all because `tasks-from-branch` shipped as a route with no
     * caller in either the CLI or the UI, which means the composition it built
     * cannot be reached by anyone. A second unreachable endpoint would have
     * been the same mistake twice.
     */
    const here = requireCwdProject();
    if (!here) return;
    const { projectId } = here;
    try {
      const { data } = await axios.post(`${API_URL}/projects/${projectId}/tasks-from-pr`, { prNumber });
      if (data.reused) {
        // Not an error, and not silent either: the person asked for a card and
        // is getting one they already had, which they need to be told.
        console.log(chalk.yellow(`Reused ${data.item.id} — ${data.reason}`));
        return;
      }
      console.log(chalk.green(`Created ${data.item.id}  ${data.item.title}`));
      if (data.worktree?.path) console.log(chalk.dim(`  worktree: ${data.worktree.path}`));
      // The card exists either way; what is missing is said plainly rather
      // than left for the person to discover when they go looking for it.
      if (data.worktreeSkipped) console.log(chalk.yellow(`  no worktree: ${data.worktreeSkipped}`));
      if (data.worktreeError) console.log(chalk.yellow(`  no worktree: ${data.worktreeError}`));
    } catch (e: any) {
      console.error(chalk.red(e?.response?.data?.error ?? e?.message ?? String(e)));
      process.exit(1);
    }
  });

prCmd
  .command('create <itemId>')
  .description('Create a pull request for the item\'s branch, store the PR URL/number, and auto-register sizing (emits pr.opened)')
  .option('--title <title>', 'PR title (defaults to item title)')
  .option('--body <body>', 'PR body/description')
  .option('--draft', 'Create as a draft PR')
  .option('--base <branch>', 'Target branch of the PR (passed to gh pr create --base). Defaults to gh\'s own detection. Use this when the item branch was cut from a non-default base, e.g. beta.')
  .requiredOption('--model <id>', 'REQUIRED. YOUR actual model id (e.g. claude-opus-4-8, glm-5.2) — recorded on the pr.opened hub event. Never copy an example; report your own model.')
  .requiredOption('--harness <name>', 'REQUIRED. YOUR harness/client (claude-code, pi, omp, cursor, codex, gemini, opencode, agy) — recorded on the pr.opened hub event.')
  .option('--no-detect-model', 'Do not read the harness session log; report --model exactly as given')
  .action(async (itemId, options) => {
    if (!checkGhCli()) {
      console.error(chalk.red('❌ GitHub CLI (gh) is not installed or not in PATH. Install from https://cli.github.com/'));
      process.exit(1);
    }
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (item.parentId) {
        console.error(chalk.red(`❌ PRs are tracked on top-level items only. Item [${itemId.substring(0, 8)}] is a child of [${item.parentId.substring(0, 8)}]. Run this command on the parent item instead.`));
        process.exit(1);
      }
      const prTitle = options.title || item.title;
      // Arg assembly is a pure helper (prArgs.ts) so the flags that reach gh
      // — --base in particular (CGLAB-571) — are pinned by a test.
      // A person's approvals and overrides go on the PR, so a reviewer sees what was let through (CGLAB-382).
      let gateEvents: GateEvent[] = [];
      try { gateEvents = (await axios.get(`${API_URL}/items/${itemId}/gate-events`)).data ?? []; } catch (e: any) {
        // An older server has no such route: say so rather than drop the section silently.
        console.warn(chalk.yellow(`⚠️  Could not read the card's approvals and overrides (${e?.response?.status ?? e?.message}); the PR body will not list them.`));
      }
      // C3b: the custom checks the tree passed, and whose word each result is.
      let customChecks: CustomCheckRow[] = [];
      try { customChecks = (await axios.get(`${API_URL}/items/${itemId}/custom-checks`)).data ?? []; } catch (e: any) {
        console.warn(chalk.yellow(`⚠️  Could not read the card's custom checks (${e?.response?.status ?? e?.message}); the PR body will not list them.`));
      }
      // CGLAB-420: the warnings the checks raised, and what the agent answered.
      let warnings: TreeWarningRow[] = [];
      try { warnings = (await axios.get(`${API_URL}/items/${itemId}/warnings`)).data ?? []; } catch (e: any) {
        console.warn(chalk.yellow(`⚠️  Could not read the card's warnings (${e?.response?.status ?? e?.message}); the PR body will not list them.`));
      }
      // CGLAB-428: the checks the org's hub switched off, which never ran.
      const disabled = await readDisabledChecks(() => axios.get(`${API_URL}/items/${itemId}/disabled-checks`));
      if (disabled.failed) console.warn(chalk.yellow(`⚠️  Could not read the checks the org's hub switched off (${disabled.failed}); the PR body will not list them.`));
      const disabledChecks = disabled.rows;
      const args = ghPrCreateArgs({
        title: prTitle,
        body: buildPrBody(options.body || item.description || '', gateEvents, customChecks, warnings, disabledChecks),
        draft: options.draft,
        base: options.base,
      });

      console.log(chalk.blue(`Creating PR: "${prTitle}"...`));
      let output: string;
      try {
        const result = spawnSync('gh', args, { encoding: 'utf8', windowsHide: true });
        if (result.status !== 0) {
          console.error(chalk.red(`❌ gh pr create failed:\n${result.stderr || result.stdout}`));
          process.exit(1);
        }
        output = (result.stdout || '').trim();
      } catch (e: any) {
        console.error(chalk.red(`❌ gh pr create failed: ${e.message}`));
        process.exit(1);
      }

      // gh outputs the PR URL as the last line
      const prUrl = output.split('\n').filter(Boolean).pop() || '';
      const prNumberMatch = prUrl.match(/\/pull\/(\d+)$/);
      const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : undefined;

      await axios.put(`${API_URL}/items/${itemId}`, { prUrl, prNumber, prStatus: 'open' });
      console.log(chalk.green(`✅ PR created: ${prUrl}`));
      if (prNumber) console.log(chalk.dim(`   PR #${prNumber} linked to item [${itemId.substring(0, 8)}]`));

      // Auto-register the PR so the pr.opened hub event fires without a separate
      // pr-register call. Sizing is OMITTED — the server derives it from the item
      // tree (shadow). model/harness ride into the event. Parse owner/repo from the
      // PR URL (https://<host>/<owner>/<repo>/pull/<n>) — host-agnostic so GitHub
      // Enterprise hosts auto-register too, not just github.com.
      const repoMatch = prUrl.match(/[/]([^/]+\/[^/]+)\/pull\/\d+/);
      const repo = repoMatch ? repoMatch[1] : undefined;
      if (repo && typeof prNumber === 'number') {
        try {
          const reported = resolveFromOptions(options);
          if (reported.warning) console.warn(chalk.yellow(`   ⚠️  ${reported.warning}`));
          else if (!reported.verified) console.warn(chalk.dim('   model attribution unverified — no matching session log found'));
          await axios.post(`${API_URL}/prs`, {
            itemId, prNumber, repo, model: reported.model, harness: options.harness,
          });
          console.log(chalk.dim(`   Registered sizing (auto-derived from item tree) — pr.opened recorded for ${repo}#${prNumber}.`));
        } catch (e: any) {
          // The PR is already open; a registration hiccup must not fail the command.
          console.log(chalk.yellow(`   ⚠️  Could not auto-register PR sizing: ${e.response?.data?.error || e.message}. Run 'agenfk pr-register' manually.`));
        }
      } else {
        console.log(chalk.yellow(`   ⚠️  Could not parse repo/number from PR URL — skipped auto-registration. Run 'agenfk pr-register' manually.`));
      }

      const hint = releaseHint(getProjectRoot(), 'open');
      if (hint) console.log(chalk.cyan(`\n${hint}`));
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

prCmd
  .command('status <itemId>')
  .description('Check the current status of the PR linked to an item')
  .action(async (itemId) => {
    if (!checkGhCli()) {
      console.error(chalk.red('❌ GitHub CLI (gh) is not installed. Install from https://cli.github.com/'));
      process.exit(1);
    }
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (!item.prNumber && !item.prUrl) {
        console.log(chalk.yellow(`No PR linked to item [${itemId.substring(0, 8)}]. Run 'agenfk pr create' first.`));
        return;
      }
      const ref = item.prNumber || item.prUrl;
      let result: any;
      try {
        const raw = execSync(`gh pr view ${ref} --json state,title,url`, { encoding: 'utf8', windowsHide: true });
        result = JSON.parse(raw);
      } catch (e: any) {
        console.error(chalk.red(`❌ gh pr view failed: ${e.message}`));
        process.exit(1);
      }

      const stateColour: Record<string, any> = { open: chalk.yellow, merged: chalk.green, closed: chalk.red, draft: chalk.dim };
      const colour = stateColour[result.state] || chalk.white;
      console.log(`PR:     ${chalk.cyan(result.title)}`);
      console.log(`Status: ${colour(result.state.toUpperCase())}`);
      console.log(`URL:    ${result.url}`);

      const prStatus = result.state as 'open' | 'merged' | 'closed' | 'draft';
      await axios.put(`${API_URL}/items/${itemId}`, { prStatus });
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

prCmd
  .command('check <itemId>')
  .description('Check whether the PR linked to an item is merged (one-shot, for use before releasing)')
  .action(async (itemId) => {
    if (!checkGhCli()) {
      console.error(chalk.red('❌ GitHub CLI (gh) is not installed. Install from https://cli.github.com/'));
      process.exit(1);
    }
    try {
      // Resolve a short id like `get`: the per-item routes match the EXACT id.
      const resolvedId = await resolveItemIdOrExit(itemId);
      if (!resolvedId) return;
      itemId = resolvedId;
      const { data: item } = await axios.get(`${API_URL}/items/${itemId}`);
      if (!item.prNumber && !item.prUrl) {
        console.log(chalk.yellow(`No PR linked to item [${itemId.substring(0, 8)}]. Run 'agenfk pr create' first.`));
        process.exit(1);
      }
      const ref = item.prNumber || item.prUrl;
      let result: any;
      try {
        const raw = execSync(`gh pr view ${ref} --json state,title,url`, { encoding: 'utf8', windowsHide: true });
        result = JSON.parse(raw);
      } catch (e: any) {
        console.error(chalk.red(`❌ gh pr view failed: ${e.message}`));
        process.exit(1);
      }

      const prStatus = result.state as 'open' | 'merged' | 'closed' | 'draft';
      await axios.put(`${API_URL}/items/${itemId}`, { prStatus });

      if (result.state === 'merged') {
        console.log(chalk.green(`✅ PR #${item.prNumber} is merged: "${result.title}"`));
        const hint = releaseHint(getProjectRoot(), 'merged');
        if (hint) console.log(chalk.cyan(hint));
        process.exit(0);
      } else if (result.state === 'closed') {
        console.log(chalk.red(`⚠ PR #${item.prNumber} was closed without merging.`));
        process.exit(1);
      } else {
        console.log(chalk.yellow(`PR #${item.prNumber} is ${result.state}: "${result.title}"`));
        if (releaseHint(getProjectRoot(), 'open')) console.log(chalk.dim('Run /agenfk-release once the PR is merged.'));
        process.exit(1);
      }
    } catch (e: any) {
      console.error(chalk.red('Error:'), e.response?.data?.error || e.message);
      process.exit(1);
    }
  });

// ── Flow Commands ─────────────────────────────────────────────────────────────

const flowCommand = program
  .command('flow')
  .description('Manage workflow flows (list, show, create, edit, use, reset)');

flowCommand
  .command('list')
  .description('List all flows')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    try {
      const { data: flows } = await axios.get(`${API_URL}/flows`);
      if (program.opts().toon || options.json) {
        console.log(structuredOutput(flows));
        return;
      }
      if (flows.length === 0) {
        console.log(chalk.yellow('No flows found.'));
        return;
      }
      console.table(flows.map((f: any) => ({
        ID: f.id.substring(0, 8),
        Name: f.name,
        Steps: f.steps ? f.steps.length : 0,
      })));
    } catch (error: any) {
      console.error(chalk.red('Error listing flows:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('show [id]')
  .description('Show a flow and its steps in order. Pass a flow <id>, or --project <id> to show that project\'s active flow.')
  .option('--project <projectId>', 'Show the active flow for this project (defaults to current project when no id is given)')
  .option('--json', 'Output as JSON')
  .action(async (id, options) => {
    try {
      let flow: any;
      if (id && !options.project) {
        ({ data: flow } = await axios.get(`${API_URL}/flows/${id}`));
      } else {
        const projectId = options.project || findProjectId(process.cwd());
        if (!projectId) {
          console.error(chalk.red('Error: provide a flow <id>, or --project <id> (or run inside an initialized project).'));
          process.exit(1);
          return;
        }
        // refresh=true → server attempts an on-demand Hub reconcile before
        // reading, so `flow show` reflects a just-changed Hub assignment without
        // waiting for the 5-minute poll (falls back to the local flow on error).
        ({ data: flow } = await axios.get(`${API_URL}/projects/${projectId}/flow?refresh=true`));
        // 37a292a7: what leaving each step runs, under this project's settings - shown, never saved into the flow.
        // `leavePlan`, not `onLeave`: the flow contract already names its resolved checks onLeave.
        let plansFailed = false;
        const plans: any[] = await axios.get(`${API_URL}/projects/${projectId}/flow/leave-plans`, { timeout: 5000 }).then(r => r.data).catch(() => { plansFailed = true; return []; });
        const byStep = new Map((Array.isArray(plans) ? plans : []).map((p: any) => [p.step, p]));
        if (byStep.size) flow = { ...flow, steps: (flow.steps ?? []).map((st: any) => byStep.has(st.name) ? { ...st, leavePlan: byStep.get(st.name) } : st) };
        if (plansFailed && !(program.opts().toon || options.json)) console.error(chalk.yellow('⚠️  Could not read what leaving each step runs; the table shows the flow without it.'));
      }
      // CGLAB-457: what its steps ask for and do not check, worked out here from the steps it was given.
      const contractWarnings = flowContractWarnings(flow?.steps);
      if (program.opts().toon || options.json) {
        console.log(structuredOutput({ ...flow, contractWarnings }));
        return;
      }
      console.log(chalk.blue(`\nFlow: ${flow.name}`));
      if (flow.description) console.log(chalk.gray(`Description: ${flow.description}`));
      console.log();
      if (!flow.steps || flow.steps.length === 0) {
        console.log(chalk.yellow('No steps defined.'));
        return;
      }
      const sorted = [...flow.steps].sort((a: any, b: any) => a.order - b.order);
      console.table(sorted.map((s: any) => ({
        Order: s.order,
        Name: s.name,
        Label: s.label,
        Special: s.isSpecial ? 'yes' : 'no',
        ...(sorted.some((x: any) => x.leavePlan) ? { 'On leave': s.leavePlan ? ({ suite: 'runs the suite', 'verify-command': 'runs the verify command', nothing: 'runs no tests' } as Record<string, string>)[s.leavePlan.runs] ?? '-' : '-' } : {}),
        'Exit Criteria': s.exitCriteria ? s.exitCriteria.substring(0, 50) : '-',
      })));
      if (contractWarnings.length) {
        console.log();
        for (const w of contractWarnings) console.log(chalk.yellow(`⚠️  ${w.message}`));
        console.log(chalk.gray(flow.source === 'hub'
          ? "This flow came from your org's hub: a hub admin can change it."
          : 'Change it with agenfk flow edit, or in the flow editor.'));
      }
    } catch (error: any) {
      console.error(chalk.red('Error showing flow:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('create <name>')
  .description('Interactively create a new flow')
  .action(async (name) => {
    try {
      const inquirer = (await import('inquirer')).default;

      const { description } = await inquirer.prompt([
        { type: 'input', name: 'description', message: 'Flow description (optional):' },
      ]);

      const steps: any[] = [];
      let addMore = true;
      let order = 1;

      console.log(chalk.blue('\nAdd steps to the flow (leave name blank to finish):'));

      while (addMore) {
        const stepAnswers = await inquirer.prompt([
          { type: 'input', name: 'stepName', message: `Step ${order} name (or blank to finish):` },
        ]);

        if (!stepAnswers.stepName.trim()) {
          addMore = false;
          break;
        }

        const stepDetails = await inquirer.prompt([
          { type: 'input', name: 'label', message: 'Display label:', default: stepAnswers.stepName },
          { type: 'input', name: 'exitCriteria', message: 'Exit criteria (optional):' },
          { type: 'confirm', name: 'isSpecial', message: 'Is this a terminal/special step?', default: false },
        ]);

        steps.push({
          id: randomUUID(),
          name: stepAnswers.stepName.trim(),
          label: stepDetails.label.trim() || stepAnswers.stepName.trim(),
          order,
          exitCriteria: stepDetails.exitCriteria.trim() || undefined,
          isSpecial: stepDetails.isSpecial,
        });
        order++;
      }

      const { data } = await axios.post(`${API_URL}/flows`, { name, description, steps });
      console.log(chalk.green(`\nCreated flow: ${data.name} (ID: ${data.id}) with ${data.steps.length} step(s)`));
    } catch (error: any) {
      console.error(chalk.red('Error creating flow:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('edit <id>')
  .description('Interactively edit an existing flow')
  .action(async (id) => {
    try {
      const inquirer = (await import('inquirer')).default;

      const { data: flow } = await axios.get(`${API_URL}/flows/${id}`);
      let steps: any[] = [...(flow.steps || [])].sort((a: any, b: any) => a.order - b.order);

      let done = false;
      while (!done) {
        const stepList = steps.map((s: any, i: number) => `${i + 1}. [${s.order}] ${s.name} (${s.label})`).join('\n') || '  (no steps)';
        console.log(chalk.blue(`\nFlow: ${flow.name}\nSteps:\n${stepList}\n`));

        const { action } = await inquirer.prompt([
          {
            type: 'select',
            name: 'action',
            message: 'What would you like to do?',
            choices: [
              { name: 'Add step', value: 'add' },
              { name: 'Remove step', value: 'remove' },
              { name: 'Reorder step', value: 'reorder' },
              { name: 'Edit step', value: 'edit' },
              { name: 'Save and exit', value: 'save' },
              { name: 'Cancel', value: 'cancel' },
            ],
          },
        ]);

        if (action === 'cancel') {
          console.log(chalk.yellow('Edit cancelled.'));
          return;
        }

        if (action === 'save') {
          done = true;
          break;
        }

        if (action === 'add') {
          const ans = await inquirer.prompt([
            { type: 'input', name: 'name', message: 'Step name:' },
            { type: 'input', name: 'label', message: 'Display label:' },
            { type: 'input', name: 'exitCriteria', message: 'Exit criteria (optional):' },
            { type: 'confirm', name: 'isSpecial', message: 'Is this a terminal/special step?', default: false },
          ]);
          const maxOrder = steps.reduce((m: number, s: any) => Math.max(m, s.order), 0);
          steps.push({
            id: randomUUID(),
            name: ans.name.trim(),
            label: ans.label.trim() || ans.name.trim(),
            order: maxOrder + 1,
            exitCriteria: ans.exitCriteria.trim() || undefined,
            isSpecial: ans.isSpecial,
          });
        } else if (action === 'remove') {
          if (steps.length === 0) { console.log(chalk.yellow('No steps to remove.')); continue; }
          const { stepToRemove } = await inquirer.prompt([
            {
              type: 'select',
              name: 'stepToRemove',
              message: 'Select step to remove:',
              choices: steps.map((s: any) => ({ name: `${s.name} (${s.label})`, value: s.id })),
            },
          ]);
          steps = steps.filter((s: any) => s.id !== stepToRemove);
        } else if (action === 'reorder') {
          if (steps.length < 2) { console.log(chalk.yellow('Need at least 2 steps to reorder.')); continue; }
          const { stepToMove } = await inquirer.prompt([
            {
              type: 'select',
              name: 'stepToMove',
              message: 'Select step to move:',
              choices: steps.map((s: any) => ({ name: `${s.name} (order: ${s.order})`, value: s.id })),
            },
          ]);
          // Enter on an empty number prompt answers undefined, and a step with
          // no order makes the server refuse the whole edit: keep its order.
          const current = steps.find((s: any) => s.id === stepToMove)?.order;
          const { newOrder } = await inquirer.prompt([
            { type: 'number', name: 'newOrder', message: 'New order number:', default: current, required: true },
          ]);
          steps = steps.map((s: any) => s.id === stepToMove ? { ...s, order: newOrder } : s)
            .sort((a: any, b: any) => a.order - b.order);
        } else if (action === 'edit') {
          if (steps.length === 0) { console.log(chalk.yellow('No steps to edit.')); continue; }
          const { stepToEdit } = await inquirer.prompt([
            {
              type: 'select',
              name: 'stepToEdit',
              message: 'Select step to edit:',
              choices: steps.map((s: any) => ({ name: `${s.name} (${s.label})`, value: s.id })),
            },
          ]);
          const step = steps.find((s: any) => s.id === stepToEdit);
          const ans = await inquirer.prompt([
            { type: 'input', name: 'name', message: 'Step name:', default: step.name },
            { type: 'input', name: 'label', message: 'Display label:', default: step.label },
            { type: 'input', name: 'exitCriteria', message: 'Exit criteria:', default: step.exitCriteria || '' },
            { type: 'confirm', name: 'isSpecial', message: 'Terminal/special step?', default: step.isSpecial || false },
          ]);
          steps = steps.map((s: any) => s.id === stepToEdit ? {
            ...s,
            name: ans.name.trim(),
            label: ans.label.trim(),
            exitCriteria: ans.exitCriteria.trim() || undefined,
            isSpecial: ans.isSpecial,
          } : s);
        }
      }

      const { data: updated } = await axios.put(`${API_URL}/flows/${id}`, { ...flow, steps });
      console.log(chalk.green(`\nSaved flow: ${updated.name} (${updated.steps.length} step(s))`));
    } catch (error: any) {
      console.error(chalk.red('Error editing flow:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('use <id>')
  .description('Activate a flow for a project')
  .option('--project <projectId>', 'Project ID (defaults to current project)')
  .action(async (id, options) => {
    try {
      const projectId = options.project || findProjectId(process.cwd());
      if (!projectId) {
        console.error(chalk.red('Error: Project ID is required. Use --project <id> or initialize with agenfk init.'));
        process.exit(1);
        return;
      }
      await axios.post(`${API_URL}/projects/${projectId}/flow`, { flowId: id });
      console.log(chalk.green(`Flow ${id} activated for project ${projectId}.`));
    } catch (error: any) {
      console.error(chalk.red('Error activating flow:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('browse-org')
  .description('List org-available flows published from the hub')
  .option('--json', 'Output as JSON')
  .action(async (options) => {
    try {
      const { data } = await axios.get(`${API_URL}/flows/org-available`);
      if (program.opts().toon || options.json) {
        console.log(structuredOutput(data));
        return;
      }
      if (data.hubEnabled === false) {
        console.log(chalk.yellow('Hub is not configured; no org-available flows.'));
        return;
      }
      const flows = data.flows || [];
      if (flows.length === 0) {
        console.log(chalk.yellow('No org-available flows.'));
        return;
      }
      console.table(flows.map((f: any) => ({
        ID: f.id.substring(0, 8),
        Name: f.name,
        Default: f.id === data.defaultFlowId ? '★' : '',
      })));
    } catch (error: any) {
      console.error(chalk.red('Error browsing org flows:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('use-org <flowId>')
  .description('Select an org-available flow for the current project (writes the selection to the hub)')
  .option('--project <projectId>', 'Project ID (defaults to current project)')
  .action(async (flowId, options) => {
    try {
      const projectId = options.project || findProjectId(process.cwd());
      if (!projectId) {
        console.error(chalk.red('Error: Project ID is required. Use --project <id> or initialize with agenfk init.'));
        process.exit(1);
        return;
      }
      await axios.post(`${API_URL}/projects/${projectId}/flow/select-org`, { flowId });
      console.log(chalk.green(`Org flow ${flowId} selected for project ${projectId}.`));
    } catch (error: any) {
      console.error(chalk.red('Error selecting org flow:'), error.response?.data?.error || error.message);
    }
  });

flowCommand
  .command('delete <id>')
  .description('Delete a flow (MCP fallback: delete_flow)')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async (id, options) => {
    try {
      if (!options.yes) {
        const inquirer = (await import('inquirer')).default;
        const { confirm } = await inquirer.prompt([{
          type: 'confirm',
          name: 'confirm',
          message: `Delete flow ${id}? This cannot be undone.`,
          default: false,
        }]);
        if (!confirm) {
          console.log(chalk.yellow('Aborted.'));
          return;
        }
      }
      await axios.delete(`${API_URL}/flows/${id}`);
      console.log(chalk.green(`✓ Flow ${id} deleted.`));
    } catch (error: any) {
      console.error(chalk.red('Error deleting flow:'), error.response?.data?.error || error.message);
      process.exit(1);
    }
  });

flowCommand
  .command('reset')
  .description('Reset project flow to the default')
  .option('--project <projectId>', 'Project ID (defaults to current project)')
  .action(async (options) => {
    try {
      const projectId = options.project || findProjectId(process.cwd());
      if (!projectId) {
        console.error(chalk.red('Error: Project ID is required. Use --project <id> or initialize with agenfk init.'));
        process.exit(1);
        return;
      }
      await axios.post(`${API_URL}/projects/${projectId}/flow`, { flowId: null });
      console.log(chalk.green(`Project ${projectId} flow reset to default.`));
    } catch (error: any) {
      console.error(chalk.red('Error resetting flow:'), error.response?.data?.error || error.message);
    }
  });

// ── Flow Registry Helpers ──────────────────────────────────────────────────────

function getFlowRegistryRepo(): string {
  const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
  try {
    if (fs.existsSync(configPath)) {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (config.flowRegistry) return config.flowRegistry;
    }
  } catch { /* ignore */ }
  return 'cglab-public/agenfk-flows';
}

// ── Flow Registry Commands ─────────────────────────────────────────────────────

flowCommand
  .command('publish <id>')
  .description('Publish a flow to the community registry (requires gh auth login)')
  .option('--registry <owner/repo>', 'Registry repo (default: from config or cglab-public/agenfk-flows)')
  .option('--allow-removing-checks', 'Publish even though this removes step roles/checks the registry copy has')
  .action(async (id, options) => {
    try {
      const registry = options.registry || getFlowRegistryRepo();
      const body: any = { flowId: id };
      if (registry) body.registry = registry;
      if (options.allowRemovingChecks) body.allowContractRemoval = true;
      const { data } = await axios.post(`${API_URL}/registry/flows/publish`, body);
      console.log(chalk.green(`\nFlow published successfully!`));
      if (data.version) console.log(chalk.gray(`Version: ${data.version}`));
      console.log(chalk.blue(`URL: ${data.url}`));
      if (data.kind === 'pr') console.log(chalk.yellow(`Pull request opened — awaiting review.`));
    } catch (error: any) {
      const errData = error.response?.data;
      console.error(chalk.red('Error publishing flow:'), errData?.error || errData?.message || error.message);
      if (errData?.detail) console.error(chalk.gray(errData.detail));
    }
  });

flowCommand
  .command('browse')
  .description('Browse flows available in the community registry')
  .option('--registry <owner/repo>', 'Registry repo (default: from config or cglab-public/agenfk-flows)')
  .action(async (options) => {
    try {
      const registry = options.registry || getFlowRegistryRepo();
      const [owner, repo] = registry.split('/');

      const { data: files } = await axios.get(
        `https://api.github.com/repos/${owner}/${repo}/contents/flows`,
        { headers: { Accept: 'application/vnd.github+json' } }
      );

      if (!Array.isArray(files) || files.length === 0) {
        console.log(chalk.yellow('No flows found in the registry.'));
        return;
      }

      const rows: any[] = [];
      for (const file of files) {
        if (!file.name.endsWith('.json')) continue;
        try {
          const { data: raw } = await axios.get(
            `https://raw.githubusercontent.com/${owner}/${repo}/main/flows/${file.name}`
          );
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          rows.push({
            File: file.name,
            Name: parsed.name || '-',
            Author: parsed.author || '-',
            Version: parsed.version || '-',
            Steps: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
          });
        } catch {
          rows.push({ File: file.name, Name: '(error)', Author: '-', Version: '-', Steps: 0 });
        }
      }

      if (rows.length === 0) {
        console.log(chalk.yellow('No valid flow files found in the registry.'));
        return;
      }

      console.log(chalk.blue(`\nFlows in ${registry}:\n`));
      console.table(rows);
    } catch (error: any) {
      console.error(chalk.red('Error browsing registry:'), error.response?.data?.message || error.message);
    }
  });

flowCommand
  .command('install <filename>')
  .description('Install a flow from the community registry into the local server')
  .option('--registry <owner/repo>', 'Registry repo (default: from config or cglab-public/agenfk-flows)')
  .action(async (filename, options) => {
    try {
      const registry = options.registry || getFlowRegistryRepo();
      const [owner, repo] = registry.split('/');
      const fname = filename.endsWith('.json') ? filename : `${filename}.json`;

      const { data: raw } = await axios.get(
        `https://raw.githubusercontent.com/${owner}/${repo}/main/flows/${fname}`
      );
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;

      // No schemaVersion requirement (#252): the registry's files carry none and
      // nothing here (flow publish included) writes one, so requiring it refused
      // every published flow.
      if (!parsed.name || !Array.isArray(parsed.steps)) {
        console.error(chalk.red('Error: Invalid flow file — missing required fields (name, steps).'));
        process.exit(1);
        return;
      }

      // The step contract travels with the flow (CGLAB-385).
      const newFlow = registryFlowToLocal(parsed, randomUUID);

      const { data: created } = await axios.post(`${API_URL}/flows`, newFlow);
      console.log(chalk.green(`\nFlow installed: ${created.name} (ID: ${created.id})`));
    } catch (error: any) {
      console.error(chalk.red('Error installing flow:'), error.response?.data?.error || error.message);
    }
  });

// ── Grouped Help Output ──────────────────────────────────────────────────────
// Override the default help to group commands by section

const _originalHelpInfo = program.helpInformation.bind(program);
program.helpInformation = function () {
  const allCommands = program.commands;
  const groups: [string, string[]][] = [
    ['Services',              ['up', 'down', 'restart', 'kill', 'upgrade', 'health', 'ui']],
    ['Project & Items',       ['init', 'create-project', 'list-projects', 'current-project', 'create', 'list', 'get', 'update', 'delete', 'move']],
    ['Workflow',              ['verify', 'gatekeeper', 'comment', 'log-test', 'tokens']],
    ['Integrations & Rules',  ['integration', 'skills', 'configure-ide']],
    ['Git & Release',         ['branch', 'pr', 'pr-register', 'pr-resize']],
    ['Flows',                 ['flow']],
    ['External Sync',         ['github', 'jira']],
    ['Configuration',         ['config', 'backup', 'db']],
  ];

  const grouped = new Set<string>();
  let output = `Usage: agenfk [options] [command]\n\nAgEnFK Engineering CLI\n`;
  output += `\nOptions:\n  -V, --version  output the version number\n  -h, --help     display help for command\n`;

  for (const [section, names] of groups) {
    const cmds = names
      .map(n => allCommands.find(c => c.name() === n))
      .filter(Boolean);
    if (cmds.length === 0) continue;
    cmds.forEach(c => grouped.add(c!.name()));
    output += `\n${section}:\n`;
    for (const c of cmds) {
      output += `  ${c!.name().padEnd(20)} ${c!.description()}\n`;
    }
  }

  // MCP (always show separately)
  const mcp = allCommands.find(c => c.name() === 'mcp');
  if (mcp) {
    grouped.add('mcp');
    output += `\nInternal:\n  mcp${' '.repeat(16)} ${mcp.description()}\n`;
  }

  output += `\nRun "agenfk <command> --help" for details on a specific command.\n`;
  return output;
};

// Strict mode (commander >= 13): every subcommand refuses positional arguments
// it does not declare, so a stray word is an error rather than silently dropped.
// The root is the one exception: its action turns leftover tokens into
// "unknown command 'x'" plus a suggestion (reportUnknownCommand), and strict
// mode would refuse them first with "too many arguments". commander copies this
// setting into each subcommand when `.command()` creates it, so it is set here,
// after every subcommand is registered, to reach the root alone.
program.allowExcessArguments();

if (process.env.NODE_ENV !== 'test') {
  // BUG 7f85715b: handle a bare `agenfk --version` / `agenfk -V` here, since we
  // intentionally did not bind the long `--version` to commander's global flag
  // (it would otherwise swallow `agenfk upgrade --version <ver>`). Only the
  // exact top-level, single-arg form prints the version; anything else (e.g.
  // `agenfk upgrade --version <ver>`) falls through to normal subcommand parse.
  const rootArgs = process.argv.slice(2);
  if (rootArgs.length === 1 && (rootArgs[0] === '--version' || rootArgs[0] === '-V')) {
    console.log(CURRENT_VERSION);
    process.exit(0);
  }
  (async () => {
    if (!rootArgs.includes('--headless')) await checkUpgradeTier();
    program.parse(process.argv);
  })();
}
