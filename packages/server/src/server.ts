import { StringDecoder } from 'string_decoder';
import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import { SQLiteStorageProvider, checkSnapshotFile } from "@agenfk/storage-sqlite";
import { commitStagedForCard, resolveCommitRoot } from './closeCommit';
import { mayPropagate, readCleanTreeSha, readHead, readTreeStatus } from './propagation';
import { insideRoot, isTestPath, parseJunitXml, parseVitestJson, surfaceOf } from './stepRecords';
import { parseActor, parseFindings, readTranscriptIdentity } from './reviewRecords';
import * as passkeys from './passkeys';
import { argvHash, awaitsPersonApproval, judgeCommandChecks, type CommandApproval } from './commandChecks';
import { suggestTestReport, withTestFiles, quoteArg } from './testReportHint';
import { SuiteSlots, suiteRunLimit, waitingLine, projectWaitingLine, type SuiteWait } from './suiteSlots';
import { DEFAULT_REUSE_IGNORE, namedByTests, reuseIgnoreMatcher } from './reuseIgnore';
import { capturedGreen, checksDeferredToApproval, countedApproval, evaluateChecks, needsNetwork, judgeReview, formatCheckResults, describeCapture, TEST_FILE_PATTERN, ANY_TEST_FILE_PATTERN, needsCapture, needsEntryRecord, isLightweightEntryTransition, parseAgentReports, parseCheckAnswers, describeTreeWarnings, MAX_UNREVIEWED_LINES, type AgentReport, type CheckResult, type TreeWarning } from './checkEngine';
import { retainSuperseded, withRecordRetention } from './recordRetention';
import { compactAuthored, expandAuthored } from './authoredRecord';
import { pruneStepRecords } from './pruneRecords';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { readProjectFile, mergeProjectSettings, writePrivateFileSync, newestFrameworkStable, newerFrameworkStables, strongestTier, tightenPrivateFile, hiddenCharacters, unreadableFileCommand, describeProjectSettings, decompositionContract, reviewProposal, StorageProvider, ItemType, buildBranchName, Status, AgEnFKItem, Project, ReviewRecord, migrateCardsToFlow, Flow, DEFAULT_FLOW, getActiveFlow, getActiveStepItems, isBoundaryStep, computeSizingFromItems, SizingCounts, normalizeFlowSteps, DEFAULT_APP_SETTINGS, isLegalSettingValue, type AppSettings, TERMINAL_AGENT_IDS, isPersistableProjectRoot, parseGitStatus, isInsideRoot, containedPath, resolveThroughLinks, EXPENSIVE_ROUTE_LIMIT, EXPENSIVE_ROUTE_WINDOW_MS, planPrImport, isValidPrNumber, leavingEndsFlow, canTransition, isTerminal, recordFailure, isHubRelease, type DispatchState, flowChecksErrors, flowContractWarnings, mergeStepContracts, resolveStepChecks, disabledStepChecks, describeFlowContract, stepContractFields, wouldStripContracts, STRIPPED_PUBLISH_MESSAGE, registryInstallSteps, commitOnLeaveNote, stepCommitsOnLeave, verifyAtError, flowVerifyAt, verifyAtScopeError, effectiveVerifyAtScope, INACTIVE_STATUSES, computeFlowAdherence, flowIdsInHistories, validateRequeueFilters, indicatorHint, NO_VERIFY_COMMAND, VERIFY_COMMAND_FLAG, AIRLOCK_SESSION_HEADER, TOKEN_CLIENTS } from "@agenfk/core";
import { TelemetryClient, getInstallationId, isTelemetryEnabled, setTelemetryEnabled, getInstallSource, findAvailablePort, writeServerPortFile, removeServerPortFile, DEFAULT_API_PORT } from "@agenfk/telemetry";
import { HubClient, Flusher, loadHubConfig, PENDING_ORG } from "./hub/index.js";
import { hubConfirmedAbsent } from "./hub/hubClient.js";
import type { RecordEventInput } from "./hub/index.js";
import { flowSyncChannels } from "./hub/flowSync.js";
import { startHubSync, type HubSyncHandle } from "./hub/hubSync.js";
import { hubFetch, hubRequestTimeoutMs, hubRequestSignal } from "./hub/hubRequest.js";
import { publishPendingReceipts } from "./hub/receiptPublisher.js";
import { refreshProjectFlowFromHub } from "./hub/flowRefresh.js";
import { startRunTailer } from "./agent-runs/tailer.js";
import { createWorktree, removeWorktree } from "./worktrees.js";
import { applySetupResult, SETUP_TIMEOUT_MS, type SetupDecision, type SetupRun } from "./worktreeSetup.js";
import { readGitHubAccount, signOutGitHub } from "./githubAccount.js";
import { createOutputCapture, formatBytes, type CapturedOutput } from "./verifyCapture.js";
import { reconcileUpgradeDirective, replayPendingUpgradeOutcome } from "./hub/upgradeSync.js";
import { reconcileRepointDirective } from "./hub/repointSync.js";
import type { HubConfig } from "./hub/types.js";
import { requeueDeadletter, readDeadletterIndicator, RequeueRewriteFailed } from "./hub/deadletter.js";
import { defaultDeadletterPath } from "./hub/flusher.js";
import { resolveActor } from "./hub/identity";
import { createUsageIngestion, defaultIngestionSources, type UsageIngestion } from "./token-ingestion/service.js";
import { createPriceTable, fetchPublicPriceTable, type PriceTable } from "./token-ingestion/priceTable.js";
import { computeCardUsage, computeItemUsage, computeOwnUsage, computeStepUsage, describeCardUsage, describeUsage } from "./usage/stepUsage.js";
import { createNoCardUsageSender, fileSentState, localMidnight, mergeUsage, noCardUsageByDay, type NoCardUsageSender } from "./usage/noCardUsage.js";
import type { CardUsage, StepUsage, UsageSummary } from "@agenfk/core";
import { spawnSync } from 'child_process';
import { v4 as uuidv4 } from "uuid";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import axios from "axios";

// Load the install-time secret token used to authenticate verify_changes transitions.
// Generated at install time and stored in ~/.agenfk/verify-token — not in the codebase.
export const VERIFY_TOKEN = (() => {
  const tokenPath = path.join(os.homedir(), '.agenfk', 'verify-token');
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    const ephemeral = crypto.randomBytes(32).toString('hex');
    console.warn(`[SERVER_START] Warning: ~/.agenfk/verify-token not found. Run npm run install:framework to generate it. Using ephemeral token for this session.`);
    return ephemeral;
  }
})();
import { exec, execFile, execSync, execFileSync, spawn } from "child_process";
import { createServer } from "http";
import * as net from "net";
import { Server } from "socket.io";
import { readGitStatus } from './gitStatus.js';
import { createGitMemo, fenceOf, gitStateMayHaveMoved, isReadOnlyGit, noteChildProcess, rawGitRunner, type GitMemo, type GitRunner } from './gitMemo';
import { buildHerdrSnapshot, realHerdrDeps } from './herdrRoutes.js';
import { airlockModeOfProject, registerAirlockRoutes, reconcileAirlockStateFile, AIRLOCK_BODY_LIMIT } from './airlock/routes.js';
import { ensureAirlockReportToken, airlockReportTokenReader } from './airlock/reportToken.js';
import { airlockCoverageMiddleware, coverWritesIn } from './airlock/coverage.js';
import { airlockRepoPins } from './airlock/repoPins.js';
import { airlockCommandFor, airlockArgvFor, airlockHooksOff, noHooksGitEnv, serverUrlFor, type AirlockRunDeps } from './airlock/execWrap.js';
import { runAirlockSync, releaseHubAirlockPolicy, invalidateAirlockSyncs, airlockDatasetEnabled, currentAirlockGeneration, airlockAuthorityOf } from './hub/airlockSync.js';
import { readActiveWorkForSession, writeActiveWork, activeWorkKeyFor } from './agent-runs/activeWork.js';
import { sendPaneText, sendPaneKeys, focusPane } from './herdrWrite.js';
import { readPane, liveHerdrSessions } from './herdr.js';
import { commandEntryExists, missingCommandOnWindows } from './commandNotFound.js';
import { killProcessTree } from './killTree.js';
import { oneInFlight, readRemoteUrl, readAirlockRemoteUrl, remoteCacheLifetimeMs } from './projectRemote.js';
import { openHubJiraSession, fetchHubJiraStatus, clearHubJiraStatusCache, startHubJiraOAuth, completeHubJiraOAuth, disconnectHubJira, ASK_HUB_ADMIN, CONNECT_FROM_BOARD, type JiraSession, type HubTarget } from './jira/hubJira.js';

// The local API server is for this machine only. It binds to loopback by
// default (override with AGENFK_HOST) and only accepts browser requests from
// localhost origins, so unauthenticated routes are neither LAN-reachable nor
// drivable by a malicious page on another origin. (Security: bug 55229bae.)
export const BIND_HOST = process.env.AGENFK_HOST || "127.0.0.1";

// Allow requests with no Origin header (CLI, curl, same-origin, server-to-
// server) and any loopback origin on any port (the UI dev server, previews).
// Everything else is rejected — no wildcard.
const LOCAL_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
export const isAllowedOrigin = (origin: string | undefined | null): boolean =>
  !origin || LOCAL_ORIGIN_RE.test(origin);
const corsOriginFn = (
  origin: string | undefined,
  cb: (err: Error | null, allow?: boolean) => void,
): void => cb(null, isAllowedOrigin(origin));

export const app = express();
export const httpServer = createServer(app);
export const io = new Server(httpServer, {
  cors: {
    origin: corsOriginFn,
    methods: ["GET", "POST"]
  },
  // Engine.IO answers its requests before Express, so the Airlock middleware never sees them: a
  // request carrying the sandbox's marker (polling through the relay) is refused here. The
  // broadcasts carry approval keys and other sessions' runs (da69b17a review).
  allowRequest: (req, cb) => cb(null, req.headers[AIRLOCK_SESSION_HEADER] === undefined),
});
// Requested base port. The server probes upward from here for the first free
// port (mirrors Vite's default behaviour) and persists the bound port to
// ~/.agenfk/server-port so other components (CLI, MCP, scripts) can discover it.
const REQUESTED_PORT = Number.parseInt(
  String(process.env.AGENFK_PORT || process.env.PORT || DEFAULT_API_PORT),
  10,
);

// Directory of the built UI bundle this server is also serving, or null when
// the UI is somebody else's job (the `agenfk up` flow, where `vite preview`
// owns port 5173). Set by mountStaticUI() at the bottom of the route table.
let servedUiDir: string | null = null;
/** The port this server listens on, once bound. */
let boundPort: number | null = null;

// Does this caller want a page or data? A browser navigating to a URL asks for
// html; the CLI, `agenfk health` and curl land on json. Both the "/" banner and
// the SPA fallback branch on this, so they must agree on the answer.
const wantsHtml = (req: express.Request): boolean =>
  req.accepts(["json", "html"]) === "html";

app.use(cors({
  origin: corsOriginFn,
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-agenfk-internal", "x-agenfk-ui"]
}));
// The airlock routes take small bodies (GH-294): parsed here, ahead of the
// 50mb parser below, which then leaves an already-parsed body alone. Too large
// is a 413 from the error handler.
app.use('/airlock', bodyParser.json({ limit: AIRLOCK_BODY_LIMIT }));
app.use(bodyParser.json({ limit: '50mb' }));
app.use(bodyParser.urlencoded({ limit: '50mb', extended: true }));
// SX-1 (8dd7c7c0): requests an Airlock sandbox sends carry its launcher's marker;
// it never reaches a route, and every card such a request names is recorded as
// covered, so the commands this server runs for that card's tree run sandboxed.
app.use(airlockCoverageMiddleware({ storage: () => storage, reportToken: airlockReportTokenReader() }));

// SX-3 (8dd7c7c0): a covered card's commands (verify, suite, captures, worktree
// setup) run through `agenfk airlock exec`, in the sandbox, while the policy enforces.
const airlockRunDeps: AirlockRunDeps = {
  storage: () => storage,
  // The card's project's, which may enforce while the org observes (GH-432).
  effectiveMode: (projectId) => airlockModeOfProject(storage, hubClient.isEnabled, projectId, airlockProjectRepo),
  // The CLI beside this server (an installed copy is a repo-shaped tree). The
  // variable is for tests and development checkouts only.
  cliPath: () => process.env.AGENFK_AIRLOCK_EXEC_CLI || path.resolve(__dirname, '..', '..', 'cli', 'bin', 'agenfk.js'),
  // exec reads the policy from this server and no other (SX-3 review).
  apiUrl: () => serverUrlFor(BIND_HOST, boundPort),
  // ea94c023: the desktop app runs its shipped helper with Electron as Node.
  ...(process.env.AGENFK_AIRLOCK_EXEC_NODE ? { nodePath: process.env.AGENFK_AIRLOCK_EXEC_NODE } : {}),
  ...(process.env.AGENFK_AIRLOCK_EXEC_RUN_AS_NODE === '1' ? { lineEnv: { ELECTRON_RUN_AS_NODE: '1' } } : {}),
};

/** git's environment for this card's own commits and worktrees: hooks off when an Airlock sandbox touched it (SX-3). */
async function gitEnvForCard(itemId: string | null | undefined): Promise<NodeJS.ProcessEnv | undefined> {
  return (await airlockHooksOff(airlockRunDeps, itemId)) ? noHooksGitEnv(process.env) : undefined;
}

// Initialised dynamically in initStorage() based on dbPath file extension.
let storage: StorageProvider;
let dbPath: string = "";

// Anonymous usage telemetry — no-op when AGENFK_POSTHOG_KEY is unset or opted out.
const telemetry = new TelemetryClient();

// Corporate Hub sender — dormant when ~/.agenfk/hub.json is absent. Storage is
// attached after initStorage(); the hub loop starts at boot if configured.
const hubClient = new HubClient(getInstallationId(), loadHubConfig());
let hubFlusher: Flusher | null = null;
// GH-346: the one loop against the hub (hub/hubSync.ts).
let hubSyncHandle: HubSyncHandle | null = null;
// Per-project ETag cache for hub flow reconciles. Shared between the hub loop
// and on-demand refreshes (GET .../flow?refresh=true) so the two never
// re-fetch the same unchanged flow.
const flowSyncEtagCache = new Map<string, string>();

// recordHubEvent is a thin wrapper kept at module scope so the many existing
// io.emit('items_updated', ...) sites can be augmented with one line.
//
// The wrapper enriches each event with cross-cutting fields:
// - itemType: lifted from the payload when present so the hub can index it.
// - remoteUrl: resolved from the project's git origin via projectRemoteCache.
//   On cache miss the function AWAITS warmProjectRemote so the FIRST event for
//   any project still ships with its remoteUrl populated. (Bug 0bc7669b: the
//   prior implementation did fire-and-forget warming, leaving the first event
//   for every project with remoteUrl=null.)
// - itemTitle / externalId / externalUrl: read from the item on each event.
//
// Returns a Promise so internal awaits work; existing call sites that ignore
// the return value remain correct because hubClient.recordEvent itself only
// enqueues into the local outbox (the flusher delivers asynchronously).
const recordHubEvent = async (input: RecordEventInput): Promise<boolean> => {
  // No isEnabled gate (CGLAB-11): while the hub is disconnected, events are
  // queued to the local outbox with a pending orgId and stamped at the first
  // boot with a config — dropping them here made pre-login history (incl.
  // pr.opened) unrecoverable.
  let payload: any = { ...(input.payload ?? {}) };
  if (input.projectId) {
    payload = {
      ...payload,
      flow: { name: await resolveFlowName(input.projectId), install_source: getInstallSource() },
    };
  }
  const itemType = (input as any).itemType ?? (typeof payload.itemType === 'string' ? payload.itemType : null);
  const payloadTitle = typeof payload.title === 'string' ? payload.title : undefined;
  const payloadExternalId = typeof payload.externalId === 'string' ? payload.externalId : undefined;

  let remoteUrl: string | null = (input as any).remoteUrl ?? null;
  if (!remoteUrl && input.projectId) {
    if (!projectRemoteCache.has(input.projectId)) {
      // First event for this project — wait for the git lookup so we don't
      // ship a null remoteUrl. Subsequent events hit the cache and skip this.
      await warmProjectRemote(input.projectId);
    }
    const cached = projectRemoteCache.get(input.projectId);
    remoteUrl = cached && cached.length > 0 ? cached : null;
  }

  let itemTitle: string | null = (input as any).itemTitle ?? payloadTitle ?? null;
  let externalId: string | null = (input as any).externalId ?? payloadExternalId ?? null;
  let externalUrl: string | null = (input as any).externalUrl ?? null;
  if (input.itemId) {
    // Read from the item itself, every time: a cache primed by the first event
    // (item.created carries no tracker link) never learned a link added later,
    // so linked items reached the hub without their key or URL.
    const meta = await readItemMeta(input.itemId);
    itemTitle = itemTitle ?? meta.title;
    externalId = externalId ?? meta.externalId;
    // The URL belongs to the key: only take the stored one for the stored key.
    externalUrl = externalUrl ?? (externalId === meta.externalId ? meta.externalUrl : null);
  }

  // Whether the outbox took it: the Airlock dataset keeps a label's link until it did (BUG 003bd959).
  return hubClient.recordEvent({ ...input, payload, itemType, remoteUrl, itemTitle, externalId, externalUrl } as RecordEventInput);
};

// projectId → git remote URL ("" when git says there is no remote, null when
// not yet resolved). A project with no root yet is never cached: `agenfk init`
// leaves it unset, and a cached "no remote" outlived the root being set
// (GH-256).
const projectRemoteCache = new Map<string, string | null>();
// Bumped whenever a project's root changes, so a lookup that was already
// running against the old root does not write its answer back.
const projectRemoteGeneration = new Map<string, number>();

/** Drop a project's cached remote: its root changed, so the answer may have. */
function forgetProjectRemote(projectId: string): void {
  projectRemoteCache.delete(projectId);
  projectRemoteGeneration.set(projectId, (projectRemoteGeneration.get(projectId) ?? 0) + 1);
}

async function resolveFlowName(projectId: string | undefined): Promise<string> {
  if (!projectId) return DEFAULT_FLOW.name;
  try {
    const project = await storage.getProject(projectId);
    const flowId = project ? (project as any).flowId : null;
    if (!flowId) return DEFAULT_FLOW.name;
    const flow = await storage.getFlow(flowId);
    return flow?.name ?? DEFAULT_FLOW.name;
  } catch {
    return DEFAULT_FLOW.name;
  }
}

/** An item's title and tracker link for a hub event; nulls when unreadable. */
async function readItemMeta(itemId: string): Promise<{ title: string | null; externalId: string | null; externalUrl: string | null }> {
  try {
    const it: any = await storage.getItem(itemId);
    return {
      title: typeof it?.title === 'string' ? it.title : null,
      externalId: typeof it?.externalId === 'string' ? it.externalId : null,
      externalUrl: typeof it?.externalUrl === 'string' ? it.externalUrl : null,
    };
  } catch {
    return { title: null, externalId: null, externalUrl: null };
  }
}

// One lookup per project at a time (#208 review): concurrent events share it.
// Keyed by the root's generation too: an event that arrives after the root
// changed must start a lookup of the new root, not join the old one, whose
// answer is thrown away.
const warmRemoteInFlight = oneInFlight((key: string) => {
  const sep = key.indexOf(':');
  return warmProjectRemoteOnce(key.slice(sep + 1), Number(key.slice(0, sep)));
});
const warmProjectRemote = (projectId: string): Promise<void> =>
  warmRemoteInFlight(`${projectRemoteGeneration.get(projectId) ?? 0}:${projectId}`);
async function warmProjectRemoteOnce(projectId: string, generation: number): Promise<void> {
  const current = () => (projectRemoteGeneration.get(projectId) ?? 0) === generation;
  try {
    const proj = await storage.getProject(projectId);
    const root = (proj as any)?.projectRoot;
    if (!root) return;
    // Async and bounded (it runs on the request path AND per project in the
    // flow-sync poller); a lookup that timed out is remembered for a minute
    // only, then asked again (#208 review - see projectRemote.ts).
    const answer = await readRemoteUrl(root);
    if (!current()) return;
    projectRemoteCache.set(projectId, answer.url);
    const lifetime = remoteCacheLifetimeMs(answer);
    if (lifetime !== undefined) {
      const forget = setTimeout(() => { if (current()) projectRemoteCache.delete(projectId); }, lifetime);
      if (typeof forget.unref === 'function') forget.unref();
    }
  } catch {
    // Unreadable project: answer "no remote" for this event, cache nothing.
  }
}

// Resolve a project's raw git remote URL for the repo-keyed hub queries,
// warming the cache on a miss. Returns null when the project has no remote
// (empty cache sentinel) so callers fall back to the legacy projectId key.
async function resolveProjectRepo(projectId: string): Promise<string | null> {
  if (!projectRemoteCache.has(projectId)) {
    await warmProjectRemote(projectId);
  }
  const cached = projectRemoteCache.get(projectId);
  return cached && cached.length > 0 ? cached : null;
}

// The repository for Airlock's per-project overrides (PO-1): pinned per
// project root under ~/.agenfk/airlock, where no sandbox can write (repoPins.ts),
// and read again only after a person sets the root (forgetAirlockRepo).
const airlockRepos = airlockRepoPins({
  file: path.join(os.homedir(), '.agenfk', 'airlock', 'repo-pins.json'),
  rootOf: async (projectId) => ((await storage.getProject(projectId)) as any)?.projectRoot ?? null,
  read: (root) => readAirlockRemoteUrl(root),
});
const airlockProjectRepo = (projectId: string): Promise<string | null> => airlockRepos.repoOf(projectId);

// ── Validation log persistence ───────────────────────────────────────────────
// Full command output from validate_progress is written to
// <tmpdir>/agenfk-verify-<uid>/<itemId>/<testId>.log. The HTTP response,
// comment, and tests[] record carry only a head+tail truncated preview plus the
// log file path, so MCP payloads stay small while full logs remain available.
//
// The temp dir, not <dbDir>/logs: the old home was ~/.agenfk-system/.agenfk/logs
// on a system install — buried, and named only in a trailer, which made a
// failing verifyCommand harder to diagnose than the failure was (BUG b233143b).
const MAX_LOGS_PER_ITEM = 3;
const PREVIEW_HEAD_BYTES = 1024;
const PREVIEW_TAIL_BYTES = 1024;
// How much raw output a failure message repeats. A test suite prints its verdict
// at the END, so this is a tail, not a head.
const FAILURE_TAIL_LINES = 25;
// …and the tail is capped in BYTES too. A command that reports progress with a
// bare \r (curl, wget, pip, docker pull, gh's spinner, test runners under the
// FORCE_COLOR=1 this spawn sets) produces output that a \n-only splitter sees as
// ONE line, so a line count alone was no bound at all: 500 KB of download
// progress went straight into the message, which is the field an agent reads and
// the one that is not byte-capped the way `output` is.
const FAILURE_TAIL_BYTES = 4096;
// After a cap-kill, how long to wait for stdio to drain before answering anyway.
const KILL_GRACE_MS = 5000;

/**
 * Item ids are server-generated uuids. Anything else must never reach a path
 * segment: `../..` in an id would put log writes and the prune-by-mtime unlink
 * outside the logs directory entirely.
 */
const SAFE_ITEM_ID = /^[A-Za-z0-9._-]{1,128}$/;
function assertSafeItemId(itemId: string): string {
  // Returns the MATCH, not the argument. The value that reaches a path is then
  // one the matcher produced rather than one that merely survived a test — the
  // pattern admits no separator, no dot-dot and no absolute prefix, and it is
  // worth being explicit about that because a recursive rmSync downstream is
  // keyed off this value.
  const matched = SAFE_ITEM_ID.exec(String(itemId ?? ''))?.[0];
  if (!matched || matched === '.' || matched === '..') {
    throw new Error(`Refusing to use '${itemId}' as a log path segment: not a valid item id.`);
  }
  return matched;
}

/**
 * Test seam only — redirects the log root so a suite does not share the
 * machine-global default with a live agenfk server running on the same box.
 *
 * Deliberately a function and not an environment variable: an env override puts
 * an unvalidated, operator-supplied path into the source of every log write,
 * which is a wider surface than the tests need. There is no supported way for a
 * deployment to relocate these logs.
 */
let verifyLogRootOverride = '';
export function setVerifyLogRootForTests(dir: string | null): void {
  verifyLogRootOverride = dir ?? '';
}

/**
 * Root for validation logs. Per-uid because os.tmpdir() is world-writable and
 * verify output routinely echoes environment — tokens, connection strings, the
 * occasional pasted credential. Exported so tests assert against the real path
 * instead of re-implementing the naming and drifting from it.
 *
 * The default name is stable and predictable, shared by every agenfk server this
 * uid runs; on a machine dogfooding agenfk a live server is writing here while
 * tests run, so suites redirect via setVerifyLogRootForTests().
 */
export function getVerifyLogRoot(): string {
  if (verifyLogRootOverride) return verifyLogRootOverride;
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : '';
  return path.join(os.tmpdir(), `agenfk-verify${uid}`);
}

/** Why the log root was refused, surfaced in the message and the server log. */
let logRootRefusal = '';
let logRootRefusalLogged = false;

function refuseVerifyLogRoot(root: string, reason: string): null {
  logRootRefusal = `${root} (${reason})`;
  if (!logRootRefusalLogged) {
    logRootRefusalLogged = true;
    console.warn(`[verify] validation logs disabled — log root refused: ${logRootRefusal}`);
  }
  return null;
}

/**
 * The temp root, created if needed — or null when it must not be used.
 *
 * Three separate hazards, all because the path is predictable and the directory
 * is world-writable:
 *
 * 1. `mkdirSync(recursive)` is a no-op when the path already exists — including
 *    one another user created, which would put our logs in their directory.
 * 2. Worse, it is also a no-op for a SYMLINK, and `statSync` follows symlinks: an
 *    attacker who plants `agenfk-verify-<uid> -> /somewhere/they/chose` passes a
 *    uid check that is answering "is the thing at the other end mine?" instead of
 *    "is this a real directory I own?". So the ENTRY is checked with lstat.
 * 3. A local user can pre-create the path as their own to switch logging off
 *    permanently for this uid. That cannot be prevented on a shared /tmp without
 *    an unpredictable name, so the refusal is at least made LOUD — a silent
 *    "couldn't write a log" is the same class of failure this module exists to
 *    fix. (Windows has no getuid; %TEMP% is already per-user there.)
 */
function ensureVerifyLogRoot(): string | null {
  const root = getVerifyLogRoot();
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(root);
    if (!st.isDirectory()) return refuseVerifyLogRoot(root, 'not a directory');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      return refuseVerifyLogRoot(root, `owned by uid ${st.uid}, not ${process.getuid()}`);
    }
    return root;
  } catch (err: any) {
    return refuseVerifyLogRoot(root, err?.code || 'unusable');
  }
}

const getItemLogDir = (itemId: string): string =>
  path.join(getVerifyLogRoot(), assertSafeItemId(itemId));

/**
 * Open the log BEFORE the command runs, so its output can be streamed straight
 * to disk instead of accumulated in memory (BUG 24c679df). Returns the fd and
 * the path, or null when no log can be written safely — which must cost the
 * diagnostics, never the run.
 *
 * Same guarantees the whole-string writer it replaced had: 'wx' so the 0600 mode is real (writeFileSync applies `mode` only when
 * it CREATES the file, and follows symlinks, so without the exclusive flag a
 * pre-planted name would be overwritten with someone else's permissions), and
 * assertSafeItemId so nothing but a server-minted id reaches a path segment.
 */
const openValidationLog = (itemId: string, testId: string): { fd: number; logPath: string } | null => {
  const root = ensureVerifyLogRoot();
  if (!root) return null;
  try {
    const dir = path.join(root, assertSafeItemId(itemId));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const logPath = path.join(dir, `${testId}.log`);
    const fd = fs.openSync(logPath, 'wx', 0o600);
    return { fd, logPath };
  } catch {
    return null;
  }
};

/**
 * Post-run housekeeping for the streamed log. The fd is NOT closed here — the
 * capture owns it and closes it in end(), so that write-eligibility and fd
 * ownership cannot drift apart while an orphaned grandchild is still printing.
 *
 * Returns null when the file is gone, which on this path means the item was
 * deleted mid-run and purgeItemLogs took the directory with it.
 */
const closeValidationLog = (handle: { fd: number; logPath: string } | null): string | null => {
  if (!handle) return null;
  try { pruneItemLogDir(path.dirname(handle.logPath), path.basename(handle.logPath)); } catch { /* advisory */ }
  return fs.existsSync(handle.logPath) ? handle.logPath : null;
};

/**
 * Post-write housekeeping, deliberately unable to invalidate the write it
 * follows. Two hazards it avoids: the prune ranks by mtime and a coarse or
 * backdated clock can tie — with readdir order being filesystem hash order, the
 * file just written can land in the evicted slice, and the response then names a
 * path the server deleted microseconds after promising it. And a concurrent
 * DELETE (or an OS tmp-cleaner) can make statSync throw mid-prune, which used to
 * abort the whole write path and report the log as unwritable.
 */
function pruneItemLogDir(dir: string, keep: string): void {
  try {
    const entries = fs.readdirSync(dir).flatMap((name) => {
      try {
        return [{ name, mtime: fs.statSync(path.join(dir, name)).mtimeMs }];
      } catch {
        return []; // vanished since readdir — skip it, do not abort
      }
    });
    // MAX_LOGS_PER_ITEM counts files IN TOTAL, not 'old files besides the one
    // just written' — so the budget for everything else is MAX - 1. Getting this
    // wrong quietly grew the rolling window to 4 and a pre-existing test caught
    // it: the promised file is protected, but the cap must still hold.
    const evict = entries
      .filter((e) => e.name !== keep)
      .sort((a, b) => b.mtime - a.mtime)
      .slice(Math.max(0, MAX_LOGS_PER_ITEM - 1));
    for (const old of evict) {
      try { fs.unlinkSync(path.join(dir, old.name)); } catch { /* ignore */ }
    }
  } catch { /* pruning is advisory */ }
}

/**
 * The message shown when there is no log to point at. Names the reason, because
 * "we couldn't write a log" with no cause is indistinguishable from a bug in the
 * logging code, and the operator has no way to learn that a foreign-owned
 * directory is the actual answer.
 */
const logUnavailable = (): string =>
  logRootRefusal
    ? `Full log: unavailable — log root refused: ${logRootRefusal}`
    : 'Full log: unavailable — the temp directory could not be written';

/**
 * What became of the full log, in one clause — named once so the preview and
 * the failure message cannot disagree. A ceiling, a failed write and a deleted
 * item are three different problems with three different fixes, and reporting
 * them all as the ceiling sends the operator to tune an env var that is not it.
 */
const describeLog = (captured: CapturedOutput, logPath: string | null, vanished = false): string => {
  // A log that was written and then disappeared is not a log that could not be
  // written. On this path it means the item was deleted mid-run and
  // purgeItemLogs took the directory with it — telling the operator the temp
  // directory is unwritable would send them hunting a problem they do not have.
  if (vanished) return 'Full log: gone — the item was deleted while the command ran';
  if (!logPath) return logUnavailable();
  if (captured.logWriteError) return `Full log: ${logPath} (INCOMPLETE — writing it failed: ${captured.logWriteError})`;
  if (captured.logTruncated) return `Full log: ${logPath} (truncated at the AGENFK_VERIFY_MAX_LOG_BYTES ceiling)`;
  return `Full log: ${logPath}`;
};

/**
 * Head + tail of the output, from the BOUNDED buffers the capture kept — never
 * from the whole stream, which is no longer held anywhere (BUG 24c679df).
 * `totalBytes` is the true size, so "the last 1KB of 900MB" cannot read the
 * same as "all of it".
 */
const buildOutputPreview = (captured: CapturedOutput, logPath: string | null, vanished = false): string => {
  const headTailBudget = PREVIEW_HEAD_BYTES + PREVIEW_TAIL_BYTES;
  let body: string;
  // headIsComplete, not a byte count: the budgets are enforced in UTF-16 code
  // units while totalBytes counts bytes, so for multi-byte output the head can
  // already hold everything while totalBytes says otherwise — and the stitched
  // form then duplicates the whole output and claims it truncated something.
  if (captured.headIsComplete && captured.head.length <= headTailBudget) {
    body = captured.head;
  } else {
    const head = captured.head.substring(0, PREVIEW_HEAD_BYTES);
    const tail = captured.tail.substring(Math.max(0, captured.tail.length - PREVIEW_TAIL_BYTES));
    const omitted = Math.max(0, captured.totalBytes - Buffer.byteLength(head) - Buffer.byteLength(tail));
    body = `${head}\n... (${omitted} bytes truncated of ${formatBytes(captured.totalBytes)} total) ...\n${tail}`;
  }
  return `${body}\n[${describeLog(captured, logPath, vanished)}]`;
};

/** ANSI escape sequences, stripped so the repeated tail is readable text. */
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

/**
 * Last N non-blank lines — what a failing verifier actually wanted to see.
 *
 * Splits on bare \r as well as \n: progress-reporting tools rewrite one line
 * with \r and never emit \n, and to a \n-only splitter the entire run is a
 * single "line", so the line cap would hand back everything. Byte-capped after
 * that, because a line count is not a size bound.
 */
const tailLines = (output: string, n: number): string => {
  const lines = output.split(/\r\n|\r|\n/).filter((l) => l.trim() !== '');
  const tail = lines.slice(-n).join('\n').replace(ANSI_RE, '');
  return tail.length > FAILURE_TAIL_BYTES
    ? `… (tail truncated) …\n${tail.slice(-FAILURE_TAIL_BYTES)}`
    : tail;
};

/**
 * What happened to the command, in one clause. Deliberately dumb: the exit code
 * is reported as the number it returned, with no attempt to interpret the
 * output. A guessed summary is worse than none — the full log path is always
 * given alongside it.
 */
const describeExit = (
  r: { code: number | null; timedOut?: boolean; signal?: NodeJS.Signals | null; spawnError?: string },
  maxMs: number,
): string => {
  if (r.timedOut) {
    return `killed after the ${Math.round(maxMs / 60000)}min runtime cap (exit code 124)`;
  }
  if (r.spawnError) {
    // Not "exit code 1": a command that never started is a different diagnosis
    // from one that ran and failed.
    return `could not be started: ${r.spawnError}`;
  }
  if (r.code === null) {
    // An OOM-kill is common enough on constrained machines that reporting
    // "exit code null" — which is what a signal death looks like — would be the
    // single most confusing thing this message could say.
    return r.signal ? `killed by signal ${r.signal}, no exit code` : 'terminated without an exit code';
  }
  return `exit code ${r.code}`;
};

/**
 * #208: cmd.exe answers a missing command with exit 1, a red suite's code. On
 * Windows, after a failure, name the first word when cmd.exe could not have
 * found it - the command itself already ran as written.
 */
const notFoundNote = (code: number | null, command: string, cwd: string | undefined): string => {
  if (process.platform !== 'win32' || code !== 1) return '';
  const missing = missingCommandOnWindows(command, {
    pathEnv: process.env.PATH ?? process.env.Path ?? '',
    pathExt: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
    // No root: the command ran where the server runs.
    cwd: cwd || process.cwd(),
    exists: commandEntryExists,
  });
  return missing ? ` - \`${missing}\` was not found (not a cmd.exe command, a file, or on PATH): the command could not be run` : '';
};

/** Hard cap on a verifyCommand's runtime; see its use in the validate route. */
const verifyMaxMs = (): number =>
  Number(process.env.AGENFK_VERIFY_MAX_MS) > 0 ? Number(process.env.AGENFK_VERIFY_MAX_MS) : 60 * 60 * 1000;

const purgeItemLogs = (itemId: string): void => {
  try {
    const dir = getItemLogDir(itemId);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    // Advisory. Thrown, this ran after the parent was already marked TRASHED and
    // before the children were walked — a malformed legacy id would answer
    // DELETE /items/:id with a 500 and leave the tree half-trashed.
  }
};

// ── Backup ───────────────────────────────────────────────────────────────────

function backupDir(): string { return path.join(os.homedir(), '.agenfk', 'backup'); }
// GH-288: a backup is a snapshot of the whole database, ~its size on disk.
const MAX_BACKUPS = 5;
const isBackupFile = (f: string) => f.startsWith('agenfk-backup-') && (f.endsWith('.sqlite') || f.endsWith('.json'));
/** The backup files, oldest first: .sqlite snapshots and the .json dumps older versions wrote. */
function listBackups(): string[] {
  if (!fs.existsSync(backupDir())) return [];
  return fs.readdirSync(backupDir()).filter(isBackupFile).sort();
}
/** The last backup that failed, until one succeeds: `agenfk db status` reports it (it used to reach only api.log). */
let lastBackupError: { at: string; error: string } | null = null;

// One backup at a time: a manual one asked for while the periodic one runs
// shares it rather than racing it for files (review of GH-288).
let backupInFlight: Promise<string> | null = null;
const performBackup = (): Promise<string> => {
  if (!backupInFlight) backupInFlight = writeBackup().finally(() => { backupInFlight = null; });
  return backupInFlight;
};

async function writeBackup(): Promise<string> {
  try {
    if (!fs.existsSync(backupDir())) fs.mkdirSync(backupDir(), { recursive: true });
    // Names order backups by time, so a name taken waits for the next
    // millisecond rather than taking a suffix that would sort out of order.
    const nameAt = () => path.join(backupDir(), `agenfk-backup-${new Date().toISOString().replace(/:/g, '-')}.sqlite`);
    let backupFile = nameAt();
    while (fs.existsSync(backupFile)) {
      await new Promise(r => setTimeout(r, 1));
      backupFile = nameAt();
    }
    await (storage as SQLiteStorageProvider).snapshotTo(backupFile);

    // Rotate: the one just written, and the newest others up to MAX_BACKUPS.
    // Never by its place in the order alone - after the clock is set back it
    // would sort oldest and go first.
    const written = path.basename(backupFile);
    const others = listBackups().filter(f => f !== written);
    for (const old of others.slice(0, Math.max(0, others.length - (MAX_BACKUPS - 1)))) {
      fs.unlinkSync(path.join(backupDir(), old));
    }
    lastBackupError = null;
    console.log(`[BACKUP] Written: ${backupFile}`);
    return backupFile;
  } catch (e: any) {
    lastBackupError = { at: new Date().toISOString(), error: e?.message ?? String(e) };
    throw e;
  }
}

/**
 * A snapshot the installer staged (~/.agenfk/migration.sqlite, GH-288) becomes
 * the database of an install that has none yet. Never over a database that
 * exists: then it stays staged, and the log says why.
 */
function restoreStagedSnapshot(dbFile: string): void {
  const staged = path.join(os.homedir(), '.agenfk', 'migration.sqlite');
  if (!fs.existsSync(staged)) return;
  if (fs.existsSync(dbFile)) {
    console.warn(`[MIGRATION] ${staged} not restored: ${dbFile} already exists. Move one of them aside to choose.`);
    return;
  }
  // Copied beside the database and checked before it takes the database's
  // name: a copy cut short (a crash, or a staging copy the installer did not
  // finish) must never open as the live database (review of GH-288).
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const restoring = `${dbFile}.restoring`;
  fs.copyFileSync(staged, restoring);
  const check = checkSnapshotFile(restoring);
  if (check !== 'ok') {
    fs.rmSync(restoring, { force: true });
    // Not started on an empty database instead: one would then exist, so no
    // later restore could land, and the periodic backups would rotate empty
    // snapshots over the good ones (review of GH-288).
    throw new Error(`[MIGRATION] The backup staged for restore at ${staged} is not a whole database (${check}). `
      + `Replace it with a good backup from ${backupDir()}, or remove it to start with an empty database, then start AgEnFK again.`);
  }
  fs.renameSync(restoring, dbFile);
  fs.unlinkSync(staged);
  console.log(`[MIGRATION] Restored the backup snapshot into ${dbFile}`);
}

// ── Archive / unarchive helpers ──────────────────────────────────────────────

const archiveRecursively = async (id: string) => {
  const item = await storage.getItem(id);
  if (!item || item.status === Status.ARCHIVED) return;

  console.log(`[AUTO_ARCHIVE] Archiving ${item.id} (${item.title})`);
  await storage.updateItem(id, {
    previousStatus: item.status,
    status: Status.ARCHIVED
  });

  const children = await storage.listItems({ parentId: id });
  for (const child of children) {
    await archiveRecursively(child.id);
  }
};

const unarchiveRecursively = async (id: string) => {
  const item = await storage.getItem(id);
  if (!item || item.status !== Status.ARCHIVED) return;

  const targetStatus = item.previousStatus || Status.TODO;
  console.log(`[AUTO_UNARCHIVE] Restoring ${item.id} (${item.title}) to ${targetStatus}`);
  await storage.updateItem(id, {
    status: targetStatus,
    previousStatus: undefined
  });

  const children = await storage.listItems({ parentId: id });
  for (const child of children) {
    if (child.status === Status.ARCHIVED) {
      await unarchiveRecursively(child.id);
    }
  }
};

const trashRecursively = async (id: string): Promise<boolean> => {
  const item = await storage.getItem(id);
  if (!item || item.status === Status.TRASHED) return false;

  console.log(`[AUTO_TRASH] Trashing ${item.id} (${item.title}) and its children`);

  await storage.updateItem(id, { status: Status.TRASHED });
  purgeItemLogs(id);

  const children = await storage.listItems({ parentId: id });
  for (const child of children) {
    await trashRecursively(child.id);
  }

  return true;
};

/**
 * Validate a proposed parent before it is written. All three write paths share
 * this: POST /items, PUT /items/:id and POST /items/bulk each used to apply
 * `parentId` straight to storage with no checks, so a dangling parent, a
 * cross-project parent, or a cycle were reachable from any REST/MCP caller.
 *
 * @param itemId    the item being parented, or null at create time (a brand-new
 *                  id can have no descendants, so no cycle is possible)
 * @param projectId the item's project — the parent must be in the same one
 * @param parentId  the proposed value, straight off the request body
 * @returns an error message, or null when the assignment is acceptable
 */
async function validateParentAssignment(
  itemId: string | null,
  projectId: string,
  parentId: unknown,
): Promise<string | null> {
  if (parentId === undefined || parentId === null || parentId === '') return null;
  if (typeof parentId !== 'string') {
    // Otherwise this reaches the sqlite bind and throws, surfacing as a 500.
    return "parentId must be a string, or null to detach the item to top level.";
  }
  if (itemId !== null && parentId === itemId) {
    return "An item cannot be its own parent.";
  }
  const parent = await storage.getItem(parentId);
  if (!parent) {
    return `Parent item '${parentId}' not found.`;
  }
  if (parent.projectId !== projectId) {
    return "Parent must belong to the same project as the item.";
  }
  if (itemId === null) return null;

  // Walk up from the proposed parent: meeting this item means the proposed
  // parent is one of its descendants. The parent chain has out-degree 1, so the
  // walk visits every reachable ancestor once before any repeat — the `seen`
  // break therefore cannot skip an ancestor, it only stops the walk on data that
  // already contains a cycle.
  const seen = new Set<string>([parentId]);
  let cursor: string | undefined = parent.parentId;
  while (cursor) {
    if (cursor === itemId) {
      return "Cannot re-parent an item under one of its own descendants — that would create a cycle.";
    }
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const ancestor: any = await storage.getItem(cursor);
    cursor = ancestor?.parentId;
  }
  return null;
}

/**
 * Apply a flow-migration plan, refusing any mapping that would land an item on
 * the target flow's exit anchor.
 *
 * migrateCardsToFlow maps POSITIONALLY, so a flow whose first step is named DONE
 * moved every TODO item straight onto it — project-wide, in a single request,
 * with no evidence and no exit criteria. Flows arrive from a community registry
 * and from org-wide hub pushes, so that was the cheapest bypass in the codebase.
 * Migration may reshuffle items between working steps; it may never complete
 * their work for them.
 */
async function applyMigrationPlan(
  plan: Array<{ itemId: string; oldStatus: string; newStatus: string }>,
  targetFlow: { steps: Array<{ name: string; order: number; isAnchor?: boolean; isSpecial?: boolean }> },
): Promise<Array<{ itemId: string; newStatus: string }>> {
  const real = [...targetFlow.steps]
    .sort((a, b) => a.order - b.order)
    .filter(st => !st.isSpecial && !PLATFORM_STATUSES.has(st.name as Status));
  const exitName = real[real.length - 1]?.name?.toUpperCase();
  const entryName = real[0]?.name;
  const refused: Array<{ itemId: string; newStatus: string }> = [];

  for (const step of plan) {
    if (step.oldStatus === step.newStatus) continue;
    let target = step.newStatus;
    const landsOnExit = String(target).toUpperCase() === exitName
      || String(target).toUpperCase() === Status.DONE;
    if (landsOnExit && String(step.oldStatus).toUpperCase() !== Status.DONE) {
      refused.push({ itemId: step.itemId, newStatus: target });
      // Fall back to the entry step — unless the entry step is ITSELF the exit or
      // is named DONE, which happens on exactly the pathological flow this guard
      // exists for (first step named DONE). Then leave the item where it is:
      // there is nowhere safe to put it, and not moving it is always safe.
      const fallback = entryName;
      const fallbackUnsafe = !fallback
        || String(fallback).toUpperCase() === Status.DONE
        || String(fallback).toUpperCase() === exitName;
      if (fallbackUnsafe) continue;
      target = fallback;
      if (target === step.oldStatus) continue;
    }
    await storage.updateItem(step.itemId, { status: target as Status });
  }
  if (refused.length) {
    console.warn(`[FLOW_MIGRATION] Refused to migrate ${refused.length} item(s) onto the flow's final step; anchored them at '${entryName}' instead.`);
  }
  return refused;
}

/**
 * Where a card of this flow is finished (8024f6c4): the status its
 * flow-ending move lands on - DONE, or a last step that is a boundary - or out
 * of play (trashed, archived, parked as an idea). A last step that is an
 * ordinary working step is NOT finished: leaving it is what closes the card.
 */
function finishedStatusesOf(flow: { steps: any[] }): Set<string> {
  const sorted = sortedFlowSteps(flow as any);
  const last = sorted[sorted.length - 1];
  const finished = new Set<string>([Status.DONE, Status.TRASHED, Status.ARCHIVED, Status.IDEAS].map(String));
  if (last && isBoundaryStep(last as any)) finished.add(String(last.name));
  return finished;
}

/** How far openDescendants looks before it stops and says it could not see. */
const OPEN_SCAN_DEPTH = 32;
const OPEN_SCAN_CARDS = 5000;

/** What openDescendants found: the open cards, and whether it saw the whole tree. */
interface OpenScan {
  open: Array<{ id: string; title: string; status: string }>;
  /** False when a bound stopped the walk with cards left unexamined. */
  complete: boolean;
}

/**
 * Every unfinished card under this one (8024f6c4) - the whole subtree, not
 * only direct children: a child closed before this rule existed, or one a new
 * card was attached to, can hold open work. Each card is judged by ITS OWN
 * project's flow, since a moved child keeps its parent.
 *
 * Every subtree is walked, a trashed, archived or parked one included. Trash
 * and archive cascade on their own routes, but parking a card as an idea does
 * not, and a card can be attached under a trashed or archived one afterwards -
 * so what is under a finished card is judged on its own. Bounded and
 * cycle-safe - and a bound that stops the walk with cards left unexamined says
 * so (`complete: false`), because an unexamined card is not a finished one.
 */
async function openDescendants(rootId: string): Promise<OpenScan> {
  const flows = await storage.listFlows();
  const finishedByProject = new Map<string, Set<string>>();
  const finishedFor = async (projectId: string): Promise<Set<string>> => {
    let f = finishedByProject.get(projectId);
    if (!f) {
      const project: any = await storage.getProject(projectId);
      f = finishedStatusesOf(getActiveFlow(project?.flowId, flows));
      finishedByProject.set(projectId, f);
    }
    return f;
  };
  const open: OpenScan['open'] = [];
  const seen = new Set<string>([rootId]);
  let frontier = [rootId];
  for (let depth = 0; frontier.length; depth++) {
    if (depth >= OPEN_SCAN_DEPTH) {
      // At the bound: incomplete only if there IS something further down.
      for (const id of frontier) {
        const kids = (await storage.listItems({ parentId: id, hydrate: false } as any)) as any[];
        if (kids.some(k => !seen.has(k.id))) return { open, complete: false };
      }
      return { open, complete: true };
    }
    const next: string[] = [];
    for (const id of frontier) {
      const kids = (await storage.listItems({ parentId: id, hydrate: false } as any)) as any[];
      for (const k of kids) {
        if (seen.has(k.id)) continue;
        if (seen.size >= OPEN_SCAN_CARDS) return { open, complete: false };
        seen.add(k.id);
        const status = String(k.status);
        if (!(await finishedFor(k.projectId)).has(status)) open.push({ id: k.id, title: k.title, status });
        next.push(k.id);
      }
    }
    frontier = next;
  }
  return { open, complete: true };
}

/** Whether anything under the card holds its close: open work, or a tree too big to see. */
const holdsClose = (scan: OpenScan): boolean => scan.open.length > 0 || !scan.complete;

/** The refusal a close owes while work under the card is open (8024f6c4). */
function childrenOpenRefusal(item: any, scan: OpenScan) {
  const { open } = scan;
  const SHOWN = 10;
  const list = open.slice(0, SHOWN).map(c => `  [${c.id.slice(0, 8)}] ${c.title} (${c.status})`).join('\n')
    + (open.length > SHOWN ? `\n  and ${open.length - SHOWN} more` : '');
  /*
   * Finishing cards does not shrink the tree - every subtree is walked - so the
   * remedy for a scan that hit its bound is the only one that does: take part
   * of the tree out from under this card.
   */
  const unseen = scan.complete ? ''
    : `The tree under it goes more than ${OPEN_SCAN_DEPTH} levels deep or holds more than ${OPEN_SCAN_CARDS} cards, so not all of it could be checked - and an unchecked card is not a finished one. Move part of that tree out from under this card (\`agenfk update <id> --parent none\` on a subtree's top card), then close it.`;
  const what = open.length
    ? `${open.length === 1 ? 'a card under it is' : `${open.length} cards under it are`} not finished.\n\n${list}\n\nFinish, trash or archive ${open.length === 1 ? 'it' : 'them'} first.${unseen ? `\n\n${unseen}` : ''}`
    : unseen;
  return {
    status: item.status,
    error: 'CHILDREN_OPEN',
    message: `❌ ${item.title} cannot close: ${what}${staysOn(item.status)}`,
    children: open.map(c => ({ id: c.id, title: c.title, status: c.status })),
    ...(scan.complete ? {} : { incomplete: true }),
  };
}

/**
 * How a roll-up was set off. `released`: a card under this parent just finished,
 * or left it (trashed, archived, parked, moved away) - the only kind of change
 * that can free an ancestor whose close was held for open work below
 * (8024f6c4). `seen`: the parents this walk has visited, so a parent cycle in
 * old data ends it.
 */
interface RollUp { released?: boolean; seen?: Set<string> }

/** Whether a card now sits on a finished status of its own project's flow. */
async function landedFinished(item: any): Promise<boolean> {
  const project: any = await storage.getProject(item.projectId);
  return finishedStatusesOf(getActiveFlow(project?.flowId, await storage.listFlows())).has(String(item.status));
}

const syncParentStatus = async (parentId: string, how: RollUp = {}) => {
  const seen = how.seen ?? new Set<string>();
  if (seen.has(parentId) || seen.size >= OPEN_SCAN_DEPTH) return;
  seen.add(parentId);
  const parent = await storage.getItem(parentId);
  if (!parent) return;

  const allChildren = await storage.listItems({ parentId });
  const children = allChildren.filter(c => c.status !== Status.TRASHED && c.status !== Status.ARCHIVED);

  // Compare children by their ORDER in the active flow, not by hardcoded step
  // names. The previous version tested Status.IN_PROGRESS/REVIEW/TEST/DONE
  // literally, so on any custom flow none of the intermediate branches could
  // fire and a parent lagged behind its children indefinitely — only the
  // allDone -> DONE case worked, because DONE is an anchor every flow has.
  const parentProject = await storage.getProject(parent.projectId);
  const parentFlow = getActiveFlow((parentProject as any)?.flowId, await storage.listFlows());
  const parentFinished = finishedStatusesOf(parentFlow);
  // Real workflow steps only. Nothing here may write a platform status onto a
  // parent: a flow is free to name a step BLOCKED, and driving a parent there
  // would archive or block it outside the routes that record previousStatus.
  const ordered = [...parentFlow.steps]
    .sort((a, b) => a.order - b.order)
    .filter(st => !(st as any).isSpecial && !PLATFORM_STATUSES.has(st.name as Status));
  const orderOf = (name: string) => {
    const i = ordered.findIndex(st => st.name.toUpperCase() === String(name).toUpperCase());
    return i === -1 ? null : i;
  };

  // A child on a platform status has no position in the flow, so it neither
  // holds the parent back nor pushes it forward — it is simply skipped.
  // No children left (the last one trashed or moved away): nothing to derive
  // here, but the walk up below may still be owed.
  const positioned = children
    .map(c => orderOf(c.status))
    .filter((n): n is number => n !== null);

  let newStatus: Status | null = null;

  if (positioned.length > 0) {
    // The parent may advance to the LEAST advanced positioned child's step, and
    // only FORWARD. Moving it backward is not propagation: it would un-pause a
    // parent that someone deliberately paused, and the pre-existing behaviour
    // never moved a parent back.
    let laggard = Math.min(...positioned);
    const parentIdx = orderOf(parent.status);
    /*
     * CGLAB-381: never past the parent's own review. Reviews happen at the
     * parent, so a step whose checks include the review record is where the
     * parent stops; only verify, which runs that check, moves it on.
     */
    if (parentIdx !== null) {
      for (let i = parentIdx; i < laggard; i++) {
        if (resolveStepChecks(parentFlow.steps, ordered[i].name).some(c => c.id === 'review-record' && c.applicable)) { laggard = i; break; }
        // CGLAB-382: nor past a go-ahead the parent has not been given.
        if (!(await approvalSatisfied(parent, parentFlow.steps, ordered[i].name))) { laggard = i; break; }
      }
    }
    /*
     * 281adef0: on a flow that runs the suite once at the top-level card, the
     * parent's own final verify IS that run. Walking it onto the exit step here
     * would close it - and every child that deferred to it - with the suite run
     * nowhere. It stops one step short; only verify moves it on.
     */
    const owed = children.some(c => (c as any).suiteDeferredTo === parent.id);
    const endName = sortedFlowSteps(parentFlow as any).slice(-1)[0]?.name;
    // Keyed on what HAPPENED (a child deferred to it), not on the flow's setting now:
    // turning 'parent' off must not let the owed run slip.
    // GH-291: so does a root card in receipts mode - its close owes a fresh run,
    // and that run is the receipt its PR is reused on. Walked onto the exit step,
    // it would close having run nothing, with no receipt from it or its children.
    const freshRootOwed = freshRootClose(parent, parentProject);
    if ((owed || freshRootOwed || flowVerifyAt(parentFlow) === 'parent') && ordered[laggard]?.name === endName && laggard > 0) laggard -= 1;
    if (parentIdx !== null && laggard > parentIdx) {
      newStatus = ordered[laggard].name as Status;
    }
  }

  /*
   * 8024f6c4: never onto a finished status while anything under the parent is
   * open. Children on a platform status (PAUSED, BLOCKED) have no position, so
   * the laggard above skips them - and a parent already past its review rolled
   * straight to DONE over a paused child.
   */
  if (newStatus && parentFinished.has(String(newStatus)) && holdsClose(await openDescendants(parent.id))) {
    newStatus = null;
  }

  if (newStatus) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [AUTO_SYNC] Updating parent ${parent.id} (${parent.title}) to ${newStatus}`);
    // 890be63f: the walk stops at the parent's review (above), so a review the
    // hub switched off is what let it through. It leaves the exit row verify
    // would, so the PR lists it for the parent too. Only that check: the walk
    // never runs a step's other checks, switched off or not. No head or actor:
    // nothing ran and nobody advanced it.
    const from = orderOf(parent.status);
    const to = orderOf(newStatus);
    const walked = from === null || to === null ? [] : ordered.slice(from, to)
      .map(st => ({ step: st.name, disabled: disabledChecksOf(parentFlow.steps, st.name).filter(c => c.id === 'review-record') }))
      .filter(w => w.disabled.length > 0)
      .map(w => ({ step: w.step, kind: 'exit' as const, at: timestamp, walked: true, disabled: w.disabled }));
    // Read again for the append (BUG 91d2941d): a verify or record may have landed on the parent since it was read above.
    const fresh: any = walked.length ? await storage.getItem(parent.id) : null;
    const statusesOf = async () => JSON.stringify([
      (await storage.getItem(parent.id))?.status,
      ...(await storage.listItems({ parentId })).map(c => `${c.id}:${c.status}`).sort(),
    ]);
    const before = await statusesOf();
    const moveUsage = await prepareMoveUsage(parent.id, parent.status, newStatus, parentFlow);
    // GH-389: computing the usage can take seconds; a child reopened or the
    // parent moved meanwhile makes this roll-up's decision stale. Skip it: the
    // change that landed runs its own roll-up.
    if (await statusesOf() !== before) return;
    const saved = await saveMove(parent.id, parent, { status: newStatus, ...(walked.length ? { stepRecords: [...((fresh ?? parent as any).stepRecords ?? []), ...walked] } : {}) }, moveUsage);
    if (!saved) return;
    io.emit('items_updated');
    recordMoveEvents(parent, parent.status, newStatus, parentFlow, moveUsage);
  }
  /*
   * Up the tree when this parent moved - and, when something under it was
   * RELEASED, also when it is already finished (8024f6c4): an ancestor's close
   * can be held only by open work deep below, and the grandchild that finishes
   * it changes nothing on its finished parent, so the walk stopped one level
   * short and left the ancestor held. Only on a release: a rename deep down
   * must not re-close an ancestor somebody reopened on purpose.
   */
  const released = Boolean(newStatus && parentFinished.has(String(newStatus))) || (how.released === true && parentFinished.has(String(parent.status)));
  if (parent.parentId && (newStatus || released)) {
    await syncParentStatus(parent.parentId, { released, seen });
  }
};

/**
 * Where a path really lands, following symlinks as far as the filesystem knows.
 *
 * `path.resolve` collapses `..` and stops there, which is why a lexical
 * containment check is defeated by a single link. The target usually does not
 * exist yet, so this resolves the deepest ancestor that DOES and re-attaches
 * the rest.
 */
function realBase(p: string): string {
  // Same implementation as worktrees.canonical, because it IS the same
  // question. It used to be a second copy with a comment explaining why the
  // copy was justified; the explanation was a rationalisation.
  return resolveThroughLinks(p, {
    resolve: path.resolve, dirname: path.dirname, basename: path.basename,
    join: path.join, exists: fs.existsSync, realpath: fs.realpathSync,
  });
}

export const findProjectRoot = (startDir: string): string | null => {
  const home = os.homedir();
  /*
   * RESOLVED FIRST, and this is not tidiness - it is what makes the loop below
   * terminate.
   *
   * `path.parse('.').root` is '' and `path.dirname('.')` is '.', so the walk
   * never moved and never ended. Node is single threaded, so ONE relative path
   * stopped the whole server answering anything, for ever, with no error and no
   * crash to point at. Every relative path reaches it, not only '.':
   * 'relative/dir' walks to 'relative', then to '.', and sticks.
   *
   * It arrives from POST /items/:id/validate, which takes `cwd` off the request
   * body - behind the internal token, so a local client can wedge the server,
   * which is exactly the population this product runs agents from.
   *
   * Resolving also fixes the ANSWER: callers use the return value as a cwd for
   * git, and handing back the caller's relative string would resolve it against
   * the server's own working directory, which is the defect this whole area
   * keeps producing.
   */
  let currentDir = path.resolve(startDir);
  const stopAt = path.parse(currentDir).root;
  /*
   * A belt as well as braces. The walk is bounded by the path's own depth now,
   * but a bound that does not depend on `path` behaving as expected is what
   * turns "should terminate" into "does terminate" - and the cost of being
   * wrong here is the whole process, not one request.
   */
  for (let guard = 0; guard < 256 && currentDir !== stopAt; guard++) {
    // $HOME always contains ~/.agenfk, so without this guard any walk that
    // reaches it "finds" a project there. The consequence is not cosmetic:
    // projectRoot becomes the home directory, and `git add -A && git commit`
    // then runs over the user's dotfiles, ~/.ssh and ~/.aws included.
    if (currentDir !== home && fs.existsSync(path.join(currentDir, ".agenfk"))) {
      return currentDir;
    }
    const parent = path.dirname(currentDir);
    // `dirname` of a root returns the root, so this is the other way the walk
    // stops: it has stopped moving.
    if (parent === currentDir) break;
    currentDir = parent;
  }
  /*
   * NOT FOUND IS null, not the starting directory.
   *
   * Returning `path.resolve(startDir)` made a FAILURE indistinguishable from
   * an answer: a caller could not tell "this is the project root" from "the
   * walk reached the filesystem root and gave up". A worktree has no
   * `.agenfk` when the repository does not commit project.json (local.json
   * never travels: it is git-ignored, CGLAB-625), so a verify
   * run from one recorded that worktree as the project's own root - and
   * everything resolving through projectRoot, autoGitCommit above all, then
   * aimed at one card's directory, permanently, with no message.
   *
   * The sink above stays where it is; this is the return value telling the
   * truth about it.
   */
  return null;
};

/**
/**
 * The commit the server makes when an item reaches its final flow step.
 *
 * It commits the INDEX and stages nothing itself (BUG 315edc11 / CGLAB-22).
 *
 * It used to run `git add -A`, which staged every untracked file in the
 * repository — so closing one item swept in whatever happened to be lying
 * around, including work in progress belonging to a DIFFERENT task or branch.
 * Observed: a close(bug) commit carrying another item's WIP test, which had no
 * implementation on that branch and would have failed CI under someone else's
 * name.
 *
 * `git add -u` was tried and rejected: it narrows to TRACKED files, which is an
 * orthogonal axis to "whose work is this". It leaves the same leak open for
 * tracked modifications (and since git 2.0 it stages the whole repository, not
 * the directory it runs in), while turning a rename into a commit that deletes
 * the old path and never adds the new one — a commit that does not build,
 * pushed under the item's name.
 *
 * The index is the only thing here that actually carries provenance: it is the
 * author's explicit statement of what belongs to this change, renames and new
 * files included. So nothing is staged automatically, and anything left
 * unstaged is REPORTED rather than guessed at — silently dropping a file the
 * author expected to land is the same defect as silently adding one they did
 * not.
 *
 * THE ITEM'S OWN ROOT: the commit runs in `resolveCommitRoot` (a linked
 * worktree has its OWN index, so committing from the primary checkout reads a
 * different one).
 *
 * Exported for the test; nothing else outside this module should call it.
 */
/** What the close commit actually did. Every state the agent must be told apart. */
export type AutoGitCommitOutcome = 'committed' | 'nothing-staged' | 'declined' | 'failed';

export interface AutoGitCommitResult {
  outcome: AutoGitCommitOutcome;
  /** Nothing went wrong that the operator needs to act on. */
  success: boolean;
  committed: boolean;
  output: string;
  /** Paths git can see changes in that the author did not stage. */
  unstaged: string[];
  /** Why, for every outcome but 'committed'. */
  detail?: string;
  /** The commit it made, for 'committed' (see CloseCommitResult.sha). */
  sha?: string;
  /** The same reason under the name callers and older tests already use. */
  error?: string;
}

/*
 * ARGUMENTS, never a shell string. These run against the USER's repository, and
 * a shell adds quoting rules nobody here needs and a surface nobody here wants:
 * the only interpolated value today is a constant, but "today" is the whole
 * problem. execFile takes argv directly, like the rest of the server.
 */
const git = (args: readonly string[], cwd: string): Promise<{ ok: boolean; out: string; err: string }> =>
  new Promise((resolve) => execFile('git', args as string[], { cwd, windowsHide: true }, (e, stdout, stderr) =>
    resolve({ ok: !e, out: stdout ?? '', err: (stderr || (e as any)?.message || '').trim() })));

/** A merge, cherry-pick or revert the author has not finished: git removes these when it ends. */
const IN_PROGRESS_HEADS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as const;

/*
 * A rebase is NOT among them. Git can leave REBASE_HEAD behind after a rebase
 * ends, and a stale one declined every later close commit in that repository
 * (#251). Git itself decides "rebase in progress" by these state directories.
 * A stopped `git am` also lives in rebase-apply/, told apart by the `applying`
 * marker inside it (an apply-backend rebase writes `rebasing` instead), so the
 * decline names the operation the author actually started (#309).
 */
const REBASE_STATE_DIRS = ['rebase-merge', 'rebase-apply'] as const;
// A multi-commit cherry-pick or revert keeps the rest of its queue in
// sequencer/ even after a hand-committed conflict clears its HEAD marker.
const STATE_DIRS: ReadonlyArray<readonly [string, string]> = [
  ...REBASE_STATE_DIRS.map((d) => [d, 'a rebase'] as const),
  ['sequencer', 'a cherry-pick or revert sequence'],
];

/**
 * The worktree a card's work lives in: its own, else its nearest ancestor's.
 *
 * Branches and worktrees are tracked on top-level items only (`agenfk branch
 * create` refuses a child), so a child never carries a worktreePath of its
 * own. Resolving the tree from the item alone sent every child's verify and
 * close commit to projectRoot - somebody else's checkout, in a shared repo
 * (CGLAB-366). Bounded and cycle-safe: a hand-edited parent loop must not hang
 * a request.
 */
export async function effectiveWorktreePath(
  item: { parentId?: string | null; worktreePath?: string | null; worktreeChoice?: string | null } | null | undefined,
): Promise<string | undefined> {
  const seen = new Set<string>();
  let cur: any = item;
  for (let depth = 0; cur && depth < 32; depth++) {
    // 686fdbf6: a card's (or an ancestor's) chosen tree settles the walk:
    // 'root' is the project root, whatever worktree sits above it.
    const chosen = typeof cur.worktreeChoice === 'string' ? cur.worktreeChoice.trim() : '';
    if (chosen === 'root') return undefined;
    if (chosen) return chosen;
    const wt = typeof cur.worktreePath === 'string' ? cur.worktreePath.trim() : '';
    if (wt) return wt;
    const parentId = cur.parentId;
    if (!parentId || seen.has(parentId) || !storage) return undefined;
    seen.add(parentId);
    cur = await storage.getItem(parentId);
  }
  return undefined;
}

/** Whether `tree` comes from a choice on the card or an ancestor, rather than a created worktree. */
async function chosenBy(item: any, tree: string): Promise<boolean> {
  const seen = new Set<string>();
  let cur: any = item;
  for (let depth = 0; cur && depth < 32; depth++) {
    if (cur.worktreeChoice) return cur.worktreeChoice !== 'root' && path.resolve(cur.worktreeChoice) === path.resolve(tree);
    if (cur.worktreePath) return false;
    if (!cur.parentId || seen.has(cur.parentId) || !storage) return false;
    seen.add(cur.parentId);
    cur = await storage.getItem(cur.parentId);
  }
  return false;
}

/** The item as resolveCommitRoot should see it: carrying its effective worktree. */
async function withEffectiveWorktree<T extends object>(item: T): Promise<T> {
  const wt = await effectiveWorktreePath(item as any);
  // Set either way: a card that chose the project root may still carry the
  // worktree agenfk created for it, and that one is not where it runs.
  return { ...item, worktreePath: wt };
}

/**
 * The checkouts `git worktree list --porcelain` names. One record per
 * checkout, separated by a blank line. A record flagged `bare` is the
 * repository directory of a bare layout, not a checkout, so nothing inside it
 * is "a different checkout". Paths are taken verbatim: trimming would turn a
 * directory ending in a space into another one.
 */
function listedCheckouts(porcelain: string): string[] {
  return porcelain.split(/\r?\n\r?\n/)
    .map(rec => rec.split(/\r?\n/))
    .filter(lines => !lines.includes('bare'))
    .map(lines => lines.find(l => l.startsWith('worktree '))?.slice('worktree '.length) ?? '')
    .filter(Boolean);
}

/**
 * What `worktree` on PUT /items/:id asks for, as the updates to store
 * (686fdbf6) - or why it is refused.
 *
 * `none`    - the project root, whatever the card's parents have.
 * `inherit` - no choice of its own.
 * a path    - a checkout of the project's own repository, stored as git LISTS
 *             it. Matched against `git worktree list` run in a tree the
 *             server already holds; the caller's string is compared, never
 *             handed to git or the filesystem (the pattern placeCaller follows).
 *
 * The choice goes in worktreeChoice, never worktreePath: that field is the
 * checkout agenfk created, which `worktree remove` and prune may delete.
 */
async function resolveWorktreeChoice(raw: unknown, item: any): Promise<{ updates: Record<string, unknown> } | { error: string }> {
  if (raw === 'none') return { updates: { worktreeChoice: 'root' } };
  if (raw === 'inherit') return { updates: { worktreeChoice: undefined } };
  if (typeof raw !== 'string' || !raw.trim() || !path.isAbsolute(raw)) {
    return { error: "worktree must be an absolute path to a checkout of this project's repository, 'none' (the project root) or 'inherit'." };
  }
  const project: any = await storage.getProject(item.projectId);
  const candidates = [project?.projectRoot, await effectiveWorktreePath(item)]
    .filter((d): d is string => typeof d === 'string' && !!d && fs.existsSync(d));
  if (!candidates.length) return { error: 'Cannot check that path: this project has no known checkout to compare it with.' };
  const list = await git(['worktree', 'list', '--porcelain'], candidates[0]);
  if (!list.ok) return { error: `Cannot check that path: git worktree list failed in ${candidates[0]}.` };
  // Lexical only: a trailing slash is dropped, a symlinked spelling is not followed.
  const wanted = path.resolve(raw);
  const match = listedCheckouts(list.out).find(d => d === wanted || realDir(d) === wanted);
  // git still lists a checkout whose directory was deleted (a `prunable` record).
  if (!match || !fs.existsSync(match)) {
    return { error: `${wanted} is not a checkout of this project's repository (git worktree list in ${candidates[0]} does not list it). Use \`agenfk worktree create\` or \`git worktree add\` first.` };
  }
  // path.resolve: git lists `C:/x/y` on Windows, every path it is compared with is `C:\x\y` (#208). Identity on POSIX.
  return { updates: { worktreeChoice: path.resolve(match) } };
}

/**
 * The tree a card itself says it runs in, for routes that show that tree: its
 * chosen checkout, else the worktree agenfk created for it. A card that chose
 * the project root has none of its own here.
 */
function ownTreeOf(item: any): string | undefined {
  const chosen = typeof item?.worktreeChoice === 'string' ? item.worktreeChoice : '';
  if (chosen === 'root') return undefined;
  return chosen || item?.worktreePath || undefined;
}

/** realpath that canonicalises case on macOS; the input unchanged when it fails. */
const realDir = (p: string): string => { try { return fs.realpathSync.native(p); } catch { return p; } };

/** Is there a `.git` entry (directory or worktree file) at `dir` or any ancestor? */
function hasGitEntryAbove(dir: string): boolean {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) return true;
    const up = path.dirname(cur);
    if (up === cur) return false;
    cur = up;
  }
}

/**
 * What kind of checkout `dir` is in.
 *
 *  - 'main'    a repository's own checkout (git-dir IS the common dir), or a
 *              checkout of a BARE repository - in that layout every checkout is
 *              technically linked, and one of them has to be the project's root.
 *  - 'linked'  a `git worktree add` checkout of a non-bare repository: one
 *              card's tree, never the project's.
 *  - 'none'    not inside any git repository (a project need not use git).
 *  - 'unknown' git could not say (too old, safe.directory, not installed) and
 *              the `.git` file did not settle it either.
 *
 * Deliberately avoids `--path-format` (git >= 2.31): an older git failing that
 * flag used to read as "not linked", which is fail-OPEN on exactly the check
 * that keeps a worktree from becoming the whole project's root.
 */
async function checkoutKind(dir: string): Promise<'main' | 'linked' | 'none' | 'unknown'> {
  const [gitDir, common] = await Promise.all([
    git(['rev-parse', '--absolute-git-dir'], dir),
    git(['rev-parse', '--git-common-dir'], dir),
  ]);
  // Not in a repository at all is an ANSWER, not a failure: a project need not
  // use git, and a directory outside every repository cannot be a worktree.
  // Decided by looking for a `.git` entry on the way up, NOT by matching git's
  // error text - that is translated on a localized git.
  if (!gitDir.ok && !hasGitEntryAbove(dir)) return 'none';
  if (gitDir.ok && common.ok) {
    const g = realDir(gitDir.out.trim());
    const c = realDir(path.resolve(dir, common.out.trim()));
    if (g === c) return 'main';
    const bare = await git(['--git-dir', c, 'rev-parse', '--is-bare-repository'], dir);
    return bare.ok && bare.out.trim() === 'true' ? 'main' : 'linked';
  }
  // git could not answer. The `.git` entry still can: a directory is a main
  // checkout, and a file pointing into `.../worktrees/<name>` is a linked one.
  try {
    const dotGit = path.join(dir, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return 'main';
    if (st.isFile() && /^gitdir:.*[\\/]worktrees[\\/]/m.test(fs.readFileSync(dotGit, 'utf8'))) return 'linked';
  } catch { /* fall through */ }
  return 'unknown';
}

/** The top of the git checkout containing `dir`, or null when it is not in one. */
async function gitTopLevel(dir: string): Promise<string | null> {
  const r = await git(['rev-parse', '--show-toplevel'], dir);
  if (!r.ok || !r.out.trim()) return null;
  return realDir(r.out.trim());
}

/** The deepest of `dirs` that is `p` or contains it, by whole path segments. */
function deepestContaining(p: string, dirs: readonly string[]): string | null {
  let best: string | null = null;
  for (const d of dirs) {
    if ((p === d || p.startsWith(d + path.sep)) && (!best || d.length > best.length)) best = d;
  }
  return best;
}

/**
 * Where a verify's caller is, relative to the checkout the verify will test.
 *
 *  - 'tested'    inside that checkout.
 *  - 'other'     inside ANOTHER checkout of the same repository (`checkout`).
 *  - 'unrelated' anywhere else: another repository, no repository, or a path
 *                that is not absolute.
 *
 * `rawCwd` comes off the request body, so it is MATCHED, never trusted (CodeQL
 * #136-139). Git runs in `tested` - a directory the server already holds - to
 * list every checkout of that repository; the caller's path is compared with
 * the list as a string, and only once it lies inside one of them is it resolved
 * on disk. Resolving is still required: a link inside one checkout can point
 * into another, and that caller is in the other one. The deepest match wins,
 * because a worktree may sit inside the main checkout's directory.
 */
async function placeCaller(
  rawCwd: string,
  tested: string,
): Promise<{ kind: 'tested' } | { kind: 'other'; checkout: string; testedTop: string } | { kind: 'unrelated' }> {
  if (!path.isAbsolute(rawCwd)) return { kind: 'unrelated' };
  const [list, testedTop] = await Promise.all([
    git(['worktree', 'list', '--porcelain'], tested),
    gitTopLevel(tested),
  ]);
  if (!list.ok || !testedTop) return { kind: 'unrelated' };
  const listed = listedCheckouts(list.out);
  // As git recorded them, and resolved: the caller may report either spelling.
  const checkouts = [...new Set([...listed, ...listed.map(realDir)])];
  const resolved = checkouts.map(realDir);

  const lexical = path.resolve(rawCwd);
  let real: string | null = null;
  for (const d of checkouts) {
    if (lexical === d || lexical.startsWith(d + path.sep)) { real = realDir(lexical); break; }
  }
  if (real === null) return { kind: 'unrelated' };
  const at = deepestContaining(real, resolved);
  if (!at) return { kind: 'unrelated' };
  return at === testedTop ? { kind: 'tested' } : { kind: 'other', checkout: at, testedTop };
}

export const autoGitCommit = async (item: AgEnFKItem, projectRoot: string | null | undefined, opts: { message?: string } = {}): Promise<AutoGitCommitResult> => {
  const message = opts.message ?? `close(${item.type.toLowerCase()}): ${item.title} [${item.id}]`;
  const stamp = () => new Date().toISOString();
  const done = (r: AutoGitCommitResult): AutoGitCommitResult => {
    const line = r.outcome === 'committed' ? `Committed: "${message}"` : `${r.outcome}: ${r.detail ?? ''}`;
    console.log(`[${stamp()}] [AUTO_GIT] ${line}`);
    return r;
  };
  const stop = (outcome: AutoGitCommitOutcome, detail: string, extra: Partial<AutoGitCommitResult> = {}): AutoGitCommitResult =>
    done({ outcome, success: outcome !== 'failed', committed: false, output: '', unstaged: [], detail, error: detail, ...extra });

  /*
   * THE ITEM'S WORKTREE (its own, else its top-level ancestor's - children
   * carry none), not the project root: a linked worktree has its own
   * index, so committing from the primary checkout reads a different one. The
   * root is refused rather than guessed - a stale projectRoot used to report
   * every close as "nothing staged" forever.
   */
  const resolved = resolveCommitRoot(await withEffectiveWorktree(item as any), projectRoot);
  if (resolved.root === null) return stop('failed', resolved.reason);
  const root = resolved.root;

  // Swallowing git's own refusal made a server started outside a repository —
  // or pointed at one by a stale projectRoot — report every close as a clean
  // "nothing staged", forever.
  const repo = await git(['rev-parse', '--git-dir'], root);
  if (!repo.ok) return stop('failed', `not a git repository: ${root}`);

  // An unfinished merge leaves MERGE_HEAD set and the index full of somebody
  // else's resolution; committing it produces a two-parent merge titled after
  // this item.
  for (const head of IN_PROGRESS_HEADS) {
    if ((await git(['rev-parse', '-q', '--verify', head], root)).ok) {
      return stop('declined', `a ${head.replace('_HEAD', '').toLowerCase().replace('_', ' ')} is in progress`);
    }
  }
  for (const [dir, what] of STATE_DIRS) {
    // --git-path resolves inside a linked worktree's own git dir, and is
    // relative to `root` unless git returns it absolute.
    const where = await git(['rev-parse', '--git-path', dir], root);
    const stateDir = where.ok ? path.resolve(root, where.out.trim()) : null;
    if (stateDir && fs.existsSync(stateDir)) {
      const isAm = dir === 'rebase-apply' && fs.existsSync(path.join(stateDir, 'applying'));
      return stop('declined', `${isAm ? 'a git am session' : what} is in progress`);
    }
  }

  // Working-tree changes the author did NOT stage: not ours to commit, ours to
  // mention. Porcelain v1 with -z (a quoted path is a name the reader cannot
  // copy), consuming the second NUL a rename emits.
  const unstaged: string[] = [];
  const status = await git(['status', '--porcelain', '-z'], root);
  const entries = status.out.split('\0');
  for (let k = 0; k < entries.length; k++) {
    const entry = entries[k];
    if (entry.length < 4) continue;
    const [x, y] = [entry[0], entry[1]];
    if (x === 'R' || x === 'C') k++;
    if (entry.startsWith('??') || y !== ' ') unstaged.push(entry.slice(3));
  }

  /*
   * THE COMMIT ITSELF IS `commitStagedForCard`'s decision, not a second copy of
   * it. That module owns "commit the INDEX" and the reason strings;
   * reimplementing either here is how the two would drift.
   */
  // SX-3 review: the repository's commit hooks are its code; off for a card an Airlock sandbox touched.
  const commitEnv = await gitEnvForCard(item.id);
  const result = commitStagedForCard(
    item as any,
    root,
    {
      run: args => {
        // GH #312: the commit (any write) moves the tree under every verify's memo.
        try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...(commitEnv ? { env: commitEnv } : {}) }); }
        finally { if (!isReadOnlyGit(args)) gitStateMayHaveMoved(); }
      },
    },
    { message },
  );
  if (result.committed) {
    return done({
      outcome: 'committed', success: true, committed: true,
      output: result.output ?? '', unstaged,
      ...(result.sha ? { sha: result.sha } : {}),
    });
  }
  const reason = result.reason ?? 'the close commit did not run';
  // An EMPTY index is a normal, well-behaved close (the author committed their own work first).
  const outcome: AutoGitCommitOutcome = /nothing was staged/i.test(reason) ? 'nothing-staged' : 'failed';
  return stop(outcome, reason, { unstaged });
};

// ── Storage initialisation ───────────────────────────────────────────────────

const initStorage = async () => {
  tightenSecretFiles();
  // Priority: env var → ~/.agenfk/config.json → default
  if (process.env.AGENFK_DB_PATH) {
    dbPath = process.env.AGENFK_DB_PATH;
  } else {
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (fs.existsSync(configPath)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (cfg.dbPath) dbPath = cfg.dbPath;
      } catch { /* ignore malformed config */ }
    }
    if (!dbPath) {
      const root = findProjectRoot(process.cwd()) ?? process.cwd();
      dbPath = path.join(root, ".agenfk", "db.sqlite");
    }
  }

  // Always use SQLite. If a legacy .json path was configured, remap to .sqlite.
  if (dbPath.endsWith('.json')) {
    const remapped = dbPath.replace(/\.json$/, '.sqlite');
    console.warn(`[SERVER_START] Legacy JSON path detected (${dbPath}) — remapping to SQLite: ${remapped}`);
    dbPath = remapped;
  }

  // #208: re-entry used to drop the previous provider still open - a leaked
  // handle on every OS, and on Windows a database nobody could delete.
  await closeStorage();
  // ec325925: every record write keeps only the captures something still reads.
  // SX-1: cards written while a request from an Airlock sandbox is handled are covered (airlock/coverage.ts).
  storage = lockItemWrites(coverWritesIn(withRecordRetention(new SQLiteStorageProvider())));

  console.log(`[SERVER_START] Using Database: ${dbPath} (SQLite)`);
  restoreStagedSnapshot(dbPath);
  await storage.init({ path: dbPath });
  // f8d0a752: the server-wide suite-run limit, read from the settings it lives in.
  await loadSuiteRunSetting();
  await pruneRecordsOnStart();
  // GH-294: left the hub while the server was down (`agenfk hub logout`): the
  // hub's Airlock policy becomes the local one before anything reads it.
  if (!hubClient.isEnabled && hubConfirmedAbsent()) await releaseHubAirlockOnLeave();
  // GH-294: adapters fall back to this file when the server is unreachable, so
  // it is rebuilt from the stored policy at every start (a failed write or a
  // hand edit does not outlive a restart).
  await reconcileAirlockStateFile(storage, hubClient.isEnabled);

  // Apply pending migration (written by install/upgrade when a db.json was detected)
  const migrationPath = path.join(os.homedir(), '.agenfk', 'migration.json');
  if (fs.existsSync(migrationPath)) {
    try {
      console.log(`[MIGRATION] Found migration.json — importing data...`);
      const data = JSON.parse(fs.readFileSync(migrationPath, 'utf8'));
      let imported = 0;
      for (const project of (data.projects || [])) {
        try { await storage.createProject(project); imported++; } catch { /* duplicate — skip */ }
      }
      for (const item of (data.items || [])) {
        try { await storage.createItem(item); imported++; } catch { /* duplicate — skip */ }
      }
      fs.unlinkSync(migrationPath);
      console.log(`[MIGRATION] Complete — imported ${imported} records.`);
    } catch (e: any) {
      console.error(`[MIGRATION] Failed to import migration.json: ${e.message}`);
    }
  }

  startHubSubsystems();
  startUsageIngestion();
};

/**
 * GH-389: token usage from the harnesses' session logs, ingested locally.
 * Created on every init so a transition can flush the card's sessions; it
 * polls only in a real server, never under the test runner (the tests drive
 * passes themselves and must not read the developer's session folders).
 */
let usageIngestion: UsageIngestion | null = null;
/**
 * GH-397: the price table turns are priced from at ingestion, and the board
 * prices older usage from. Under the test runner it never fetches: it serves
 * only a table saved under the (sandboxed) home directory.
 */
let usagePriceTable: PriceTable | null = null;
function startUsageIngestion(): void {
  usageIngestion?.stop();
  const underTest = process.env.NODE_ENV === 'test' || !!process.env.VITEST;
  const priceTable = createPriceTable({
    file: path.join(os.homedir(), '.agenfk', 'price-table.json'),
    fetchTable: underTest ? null : fetchPublicPriceTable,
  });
  usagePriceTable = priceTable;
  void priceTable.load();
  usageIngestion = createUsageIngestion({ storage, sources: defaultIngestionSources(os.homedir(), process.env), prices: () => priceTable.get() });
  noCardSender?.stop();
  noCardSender = createNoCardUsageSender({
    storage,
    record: (e) => recordHubEvent(e),
    state: fileSentState(path.join(os.homedir(), '.agenfk', 'hub-no-card-usage.json')),
  });
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    usageIngestion.start();
    noCardSender.start();
  }
}

/**
 * GH-394: each project's usage on no card, queued for the hub as one running
 * total per local day (usage/noCardUsage.ts). Ticks on its own timer in a real
 * server; tests call sendNoCardUsageNow.
 */
let noCardSender: NoCardUsageSender | null = null;

/** Queue the no-card totals that changed and are due now; how many were queued. */
export async function sendNoCardUsageNow(): Promise<number> {
  return noCardSender ? noCardSender.tick() : 0;
}

/**
 * Close the database and stop the hub subsystems that hold it (#208). Safe to
 * call with nothing open, and twice. The storage stays closed - a read after
 * it fails loudly instead of reaching a file that may be gone - until the
 * next initStorage().
 */
const closeStorage = async (): Promise<void> => {
  usageIngestion?.stop();
  usageIngestion = null;
  await noCardSender?.stop();
  noCardSender = null;
  hubSyncHandle?.stop();
  hubSyncHandle = null;
  hubFlusher = null;
  await storage?.shutdown?.();
};

/**
 * (Re)start every hub subsystem against whatever config HubClient currently
 * holds. Extracted from initStorage so `POST /internal/hub/reload` can adopt a
 * freshly-written ~/.agenfk/hub.json without a server restart: the Flusher and
 * the loop's channels capture their credential and base URL at construction, so
 * after `agenfk hub login` issues a replacement token the old objects would
 * keep presenting the revoked one forever. Safe to call repeatedly — it stops
 * the previous loop first.
 */
const startHubSubsystems = (): void => {
// Attach the corporate-hub outbox to the storage layer and start the flusher
// when configured. No-op when ~/.agenfk/hub.json is absent.
//
// Stop any pre-existing hub loop first. initStorage is re-entrant in tests
// (each setup calls it), and without this stop every re-entry would leak a
// timer holding a stale storage reference, which races against the live
// test's writes and causes hard-to-diagnose flakes (item.id undefined,
// GET /flows 500, etc).
hubSyncHandle?.stop();
hubSyncHandle = null;
hubClient.attachStorage(storage as SQLiteStorageProvider);

// Never start the outbound hub machinery under a test runner.
//
// initStorage() is called directly by the suite — often in beforeEach, so many
// times per file — and the NODE_ENV guard further down only wraps the
// auto-listen path. That meant every test run stood up a Flusher plus the flow
// and upgrade reconcilers pointed at the PRODUCTION hub using the real token in
// ~/.agenfk/hub.json, never stopped them, and accumulated sockets and timers
// across the whole run. That is the source of the intermittent `read ECONNRESET`
// that moved between files run to run: it was a real remote connection being
// reset, not a supertest artifact. It also meant test runs could push events
// into production. Set AGENFK_TEST_ENABLE_HUB=1 in the rare test that wants it.
const hubDisabledForTests = (process.env.NODE_ENV === 'test' || !!process.env.VITEST)
  && !process.env.AGENFK_TEST_ENABLE_HUB;

if (hubDisabledForTests) {
  hubFlusher = null;
} else if (hubClient.isEnabled && hubClient.hubConfig) {
  // Stamp events queued while disconnected (pending-org sentinel '') with
  // the real orgId BEFORE the hub loop starts flushing, so pre-login history delivers
  // instead of being rejected on orgId mismatch.
  try {
    const stamped = (storage as SQLiteStorageProvider).hubOutboxRewriteOrgId(PENDING_ORG, hubClient.hubConfig.orgId);
    if (stamped > 0) console.log(`[HUB] Stamped ${stamped} pre-login outbox event(s) with org=${hubClient.hubConfig.orgId}`);
  } catch (e: any) {
    console.error('[HUB] Failed to stamp pre-login outbox events:', e?.message || e);
  }
  hubFlusher = new Flusher(storage as SQLiteStorageProvider, hubClient.hubConfig, getInstallationId());
  console.log(`[HUB] Configured: pushing events to ${hubClient.hubConfig.url} (org=${hubClient.hubConfig.orgId})`);
  // A stopped loop's channels are not the current configuration's: they adopt nothing.
  let loopStopped = false;

  // Story 3 — fleet upgrade reconciler.
  const dbDir = path.dirname(dbPath);
  const installationId = getInstallationId();
  const currentVersion: string = (() => {
    try {
      const pkg = JSON.parse(require('fs').readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
      return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
    } catch { return '0.0.0'; }
  })();
  const recordEvent = (e: { installationId: string; type: any; payload: any; occurredAt?: string }) => {
    hubClient.recordEvent({
      installationId: e.installationId,
      orgId: hubClient.hubConfig!.orgId,
      type: e.type,
      payload: e.payload,
      occurredAt: e.occurredAt,
    } as any);
  };
  // Boot-time replay: a previous run may have spawned an upgrade that killed
  // this very process before its outcome event drained. Reconcile by
  // comparing currentVersion to the directive's intent and emit accordingly.
  replayPendingUpgradeOutcome({
    dbDir,
    currentVersion,
    installationId,
    recordEvent,
  }).catch((e) => console.error('[HUB_UPGRADE_SYNC] replay failed:', (e as Error).message));

  // CGLAB-66 — repoint campaign reconciler. Applies an admin-issued move to
  // a new hub DNS name, after re-verifying the target's identity locally.
  const repointArgs = {
    hubUrl: hubClient.hubConfig.url,
    hubToken: hubClient.hubConfig.token,
    orgId: hubClient.hubConfig.orgId,
    installationId,
    // AGENFK_HUB_URL overrides hub.json, so a rewrite would be a no-op here;
    // the reconciler reports blocked_by_env instead of a false success.
    envHubUrl: process.env.AGENFK_HUB_URL ?? null,
    writeConfigImpl: (cfg: HubConfig) => {
      const target = path.join(os.homedir(), '.agenfk', 'hub.json');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      try { fs.chmodSync(target, 0o600); } catch { /* best effort */ }
    },
    // Adopt the verified hub in-process, on EVERY channel (GH-346 review): the
    // Flusher and the loop's channels bake their base URL and token in, and
    // nothing re-reads hub.json. Swapping only the Flusher used to leave flows,
    // Airlock, receipts and upgrades on the old host until a restart. A fresh
    // loop replaces this one (whose answers then adopt nothing), and the
    // confirmation below goes out through its new Flusher. The outbox is in
    // SQLite, not in the Flusher, so the pending confirmation survives the swap.
    rebuildTransportImpl: async (cfg: HubConfig) => {
      adoptHubConfig(() => cfg);
      console.log(`[HUB_REPOINT_SYNC] Repointed to ${cfg.url}; hub sync restarted.`);
    },
    recordEvent,
    flushNow: (timeoutMs?: number) => hubFlusher!.flushNow(timeoutMs),
    isCurrent: () => !loopStopped,
  };

  const upgradeArgs: Parameters<typeof reconcileUpgradeDirective>[0] = {
    dbDir,
    currentVersion,
    installationId,
    hubUrl: hubClient.hubConfig.url,
    hubToken: hubClient.hubConfig.token,
    fetchImpl: async ({ hubUrl, hubToken, installationId }) => {
      const r = await axios.get(`${hubUrl}/v1/upgrade-directive`, {
        headers: { Authorization: `Bearer ${hubToken}`, 'X-Installation-Id': installationId },
        timeout: hubRequestTimeoutMs(),
        signal: hubRequestSignal(),
        validateStatus: (s) => s < 500,
      });
      return { status: r.status, json: async () => r.data };
    },
    recordEvent,
    flushNow: (timeoutMs) => hubFlusher!.flushNow(timeoutMs),
    // Async spawn keeps the API event loop responsive while `agenfk
    // upgrade` runs. spawnSync would block every probe (the CLI's own
    // `is the server running?` curl, install.mjs's pre-install probe)
    // so all of them would falsely report "not running" and skip the
    // down/up restart — leaving the upgrade landed on disk while the
    // in-memory process keeps executing the old code.
    spawnImpl: (cmd, args) => new Promise((resolve) => {
      const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let stdout = '';
      child.stdout?.on('data', (d) => { stdout += d.toString(); });
      child.stderr?.on('data', () => { /* ignore — agenfk upgrade --json puts everything on stdout */ });
      child.on('exit', (code) => resolve({ exitCode: code, stdout }));
      child.on('error', () => resolve({ exitCode: 1, stdout }));
    }),
  };

  // GH-346: ONE loop for everything this installation exchanges with the hub.
  // Each tick starts every channel at once; a slow or failing channel holds up
  // no other, and every request gives up after hubRequestTimeoutMs().
  const loop = startHubSync({
    channels: [
      { name: 'events', run: () => hubFlusher?.flush() },
      ...flowSyncChannels({
        storage: storage as SQLiteStorageProvider,
        hubConfig: hubClient.hubConfig,
        fetchImpl: hubFetch,
        etagCache: flowSyncEtagCache,
        emit: (event, payload) => io.emit(event, payload),
        resolveRepo: resolveProjectRepo,
        activeHubConfig: () => (loopStopped ? null : hubClient.hubConfig),
        // HUB-2: which Airlock revision this installation applies, through the outbox as fleet upgrades report.
        reportAirlock: (r) => hubClient.recordEvent({ type: r.type, payload: r.payload }),
      }),
      { name: 'repoint', run: () => reconcileRepointDirective(repointArgs) },
      { name: 'upgrade', run: () => reconcileUpgradeDirective(upgradeArgs) },
    ],
    intervalMs: Number(process.env.AGENFK_HUB_SYNC_INTERVAL_MS) || undefined,
    firstDelayMs: process.env.AGENFK_HUB_SYNC_FIRST_DELAY_MS ? Number(process.env.AGENFK_HUB_SYNC_FIRST_DELAY_MS) : undefined,
  });
  hubSyncHandle = { stop: () => { loopStopped = true; loop.stop(); } };
  console.log(`[HUB] Hub sync running against ${hubClient.hubConfig.url}`);

}
};

/**
 * Take a hub configuration on in this process: restart the hub loop on it and
 * drop the answers of Airlock syncs started under the old one (GH-294). Used by
 * POST /internal/hub/reload (from hub.json) and by a repoint (the verified
 * target). Returns whether anything changed.
 */
const adoptHubConfig = (loader?: () => HubConfig | null): boolean => {
  const changed = hubClient.reloadConfig(loader);
  if (changed) {
    startHubSubsystems();
    invalidateAirlockSyncs();
  }
  return changed;
};


// ── Error handler wrapper ────────────────────────────────────────────────────

const asyncHandler = (fn: any) => (req: any, res: any, next: any) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// ── Flow-aware transition resolver ───────────────────────────────────────────

/**
 * Platform-level statuses that exist outside any flow definition.
 * They are always reachable from ANY status, and any status is reachable from them (bidirectional).
 * These are never part of a flow's step list.
 */
const PLATFORM_STATUSES = new Set([
  Status.BLOCKED,
  Status.PAUSED,
  Status.ARCHIVED,
  Status.TRASHED,
  Status.IDEAS,
]);

/**
 * The platform statuses a card may come back from to the step it left
 * (`previousStatus`). Only these: the server records that step when a card
 * enters them, and clears it on every other status change, so on IDEAS or
 * TRASHED (a deleted card) it is never a way back into the middle of a flow.
 */
const RETURNS_TO_PREVIOUS = new Set<Status>([Status.PAUSED, Status.BLOCKED, Status.ARCHIVED]);

/**
 * Build the set of statuses reachable from `fromStatus` given the active Flow.
 * Rules:
 *  - PLATFORM_STATUSES (BLOCKED, PAUSED, ARCHIVED, TRASHED, IDEAS) are always reachable
 *    from any status, and any flow step is reachable from them (bidirectional).
 *  - Flow steps define the main progression: each step can move to the adjacent step.
 *  - TODO (order 0, anchor) → first non-anchor step is always allowed.
 *  - Last non-anchor step → DONE (highest order, anchor) is always allowed.
 */
export function buildAllowedTransitions(fromStatus: string, flow: { steps: Array<{ name: string; order: number; isSpecial?: boolean; isAnchor?: boolean }> }, previousStatus?: string): Set<string> {
  const allowed = new Set<string>();

  // Platform statuses are always reachable from any step
  for (const s of PLATFORM_STATUSES) {
    allowed.add(s);
  }

  const sorted = [...flow.steps].sort((a, b) => a.order - b.order);

  // Real workflow steps only. Older flows list the platform statuses AS steps
  // marked `isSpecial` and never set `isAnchor`, so anchors cannot be found by
  // that flag alone — treat the first and last real step as the entry and exit
  // anchors when the flag is absent. The same progression isForwardMove uses
  // (CGLAB-377): boundary steps marked only `isSpecial`, as `agenfk flow
  // create` makes them, stay in, or the two disagree on which step is the
  // entry and a card parked on PAUSED has nowhere it may go back to.
  const realSteps = flowProgression(flow);
  const entryStep = realSteps[0]?.name;
  // The step immediately AFTER the entry — positional on purpose. Using
  // `find(!isAnchor)` instead offered the first non-anchor step at ANY depth, so
  // a flow whose early steps are anchors (TODO/PLAN/SPEC anchored, then IMPL)
  // let PAUSED reach IMPL and skip PLAN and SPEC. And the exit anchor is never a
  // valid target, or a two-step flow {TODO, DONE} would sanction PAUSED -> DONE.
  const exitStep = realSteps[realSteps.length - 1];
  const adjacent = realSteps[1];
  const codingStep = (adjacent && adjacent !== exitStep) ? adjacent.name : undefined;
  const firstAnchor = entryStep;

  // Where a card may go back to after a platform status: the step it left
  // when it entered it (`previousStatus`, recorded by the server, never by the
  // caller) or anywhere earlier — the user's decision, so that marking a card
  // BLOCKED does not cost the progress it had verified (CGLAB-377).
  const returnable = (): string[] => {
    if (!RETURNS_TO_PREVIOUS.has(fromStatus as Status)) return [];
    const i = previousStatus ? realSteps.findIndex(st => st.name === previousStatus) : -1;
    return i === -1 ? [] : realSteps.slice(0, i + 1).map(st => st.name);
  };

  // Coming FROM a platform status. This used to allow every step, which made
  // `--status PAUSED` then `--status <final step>` two legal writes that skipped
  // every gate in between. Only offer somewhere workable: the entry anchor, the
  // coding step, and the steps the card had already reached. Genuine resumption
  // goes through POST /items/:id/resume, which restores the snapshot status via
  // storage directly; it consults this table only to check the snapshot's step,
  // without a previousStatus, and clears the remembered step.
  if (PLATFORM_STATUSES.has(fromStatus as Status)) {
    if (firstAnchor) allowed.add(firstAnchor);
    if (codingStep) allowed.add(codingStep);
    for (const name of returnable()) allowed.add(name);
    return allowed;
  }

  const currentIdx = sorted.findIndex(s => s.name === fromStatus);

  if (currentIdx === -1) {
    // Status not in this flow — e.g. the project's flow changed under the item.
    // Previously this allowed EVERY step, so an unknown status was a free jump
    // to the last one. Allow recovery only.
    if (firstAnchor) allowed.add(firstAnchor);
    if (codingStep) allowed.add(codingStep);
    for (const name of returnable()) allowed.add(name);
    return allowed;
  }

  // Allow forward and backward one step
  if (currentIdx > 0) allowed.add(sorted[currentIdx - 1].name);
  if (currentIdx < sorted.length - 1) allowed.add(sorted[currentIdx + 1].name);
  // Also allow staying in the same status (idempotent updates)
  allowed.add(fromStatus);

  return allowed;
}

type TransitionFlow = {
  /**
   * CGLAB-612: the flow's own id and the revision in effect, when storage could
   * resolve them. Optional because getActiveFlow falls back to DEFAULT_FLOW — a
   * constant with no revision history — for a project with no flow assigned.
   */
  id?: string;
  revision?: number;
  steps: Array<{ name: string; order: number; isSpecial?: boolean; isAnchor?: boolean }>;
};

/**
 * The flow's own steps in order, the way validate walks them: every step that
 * is not a platform status. Boundary steps stay in, including those marked
 * only `isSpecial` - which is how `agenfk flow create` marks its entry and
 * exit - and so does a step held mid-flow.
 */
/**
 * ec325925: the upgrade's prune of the step records cards carried before the
 * retention rule. Runs on every start (the restart after `agenfk upgrade` is
 * the one that finds work), is idempotent, and reads only light rows unless a
 * card still has an inline authoredTests list.
 */
async function pruneRecordsOnStart(): Promise<void> {
  try {
    const r = await pruneStepRecords(storage);
    if (r.cards || r.blobs) {
      console.log(`[MIGRATION] step records: pruned ${r.records} record(s) on ${r.cards} card(s), ${r.authored} authoredTests list(s) now by reference, ${r.blobs} results blob(s) freed`);
    }
  } catch (e: any) {
    // Housekeeping: a failure leaves the records as they were, and says so.
    console.error(`[MIGRATION] step-record prune failed, records left as they were: ${e?.message ?? e}`);
  }
}

function flowProgression(flow: TransitionFlow) {
  return [...flow.steps]
    .sort((a, b) => a.order - b.order)
    .filter(st => !PLATFORM_STATUSES.has(st.name as Status));
}

/**
 * CGLAB-377 — is `to` a step AFTER `from` in the flow's own progression?
 *
 * Forward moves are what `agenfk verify` exists to gate: it records evidence
 * and runs the step's checks. PUT and bulk used to allow one step forward, so
 * `agenfk update --status <next>` walked a card to the step before DONE with
 * neither.
 *
 * From a platform status (PAUSED, ARCHIVED...) or a status the flow doesn't
 * know, anything past the entry step counts as forward: otherwise parking on
 * PAUSED and coming back to the second step skips the entry step's verify.
 * Genuine resumption goes through POST /items/:id/resume, not this route.
 */
export function isForwardMove(fromStatus: string, toStatus: string, flow: TransitionFlow, previousStatus?: string): boolean {
  const steps = flowProgression(flow);
  const from = steps.findIndex(st => st.name === fromStatus);
  const to = steps.findIndex(st => st.name === toStatus);
  if (to === -1) return false;
  if (from === -1) {
    // Back to the step the card left for the platform status, or earlier, is
    // a return, not an advance (see buildAllowedTransitions).
    const left = previousStatus && RETURNS_TO_PREVIOUS.has(fromStatus as Status)
      ? steps.findIndex(st => st.name === previousStatus) : -1;
    return to > Math.max(0, left);
  }
  return to > from;
}

/**
 * Does landing on `toStatus` finish the card? The literal DONE, or the flow's
 * last step when it is a boundary - the same rule as validate's `endsFlow`.
 * A last step that is not a boundary is still work: validate runs the final
 * command from it, not into it.
 */
export function isCompletionStep(toStatus: string, flow: TransitionFlow): boolean {
  if (toStatus === Status.DONE) return true;
  const steps = flowProgression(flow);
  const exit = steps[steps.length - 1];
  return !!exit && exit.name === toStatus && isBoundaryStep(exit);
}

/**
 * The flow-version stamp a `step.transitioned` event carries (CGLAB-612).
 *
 * The revision is the one IN EFFECT at the transition: the active flow object
 * already carries its id and its newest revision number (storage stamps both —
 * getFlow/listFlows, CGLAB-607), so no extra read is needed. `compliant` is true
 * when BOTH statuses are steps of that revision. There is NO direction term: a
 * rollback between two steps of the same revision is COMPLIANT, because
 * adherence measures conformance to the flow, not forward motion. A move to or
 * from something that is not a step (PAUSED, BLOCKED) is not compliant.
 *
 * An event whose flow+revision cannot be resolved carries NO verdict at all:
 * the hub must not judge it. That keeps legacy events, projects with no flow,
 * and flows with no revision history out of both sides of the score.
 */
function transitionStamp(
  from: string,
  to: string,
  flow: TransitionFlow,
): { flowId?: string; flowRevision?: number; compliant?: boolean } {
  const flowId = (flow as { id?: unknown }).id;
  const flowRevision = (flow as { revision?: unknown }).revision;
  if (typeof flowId !== 'string' || typeof flowRevision !== 'number') return {};
  const names = new Set(flow.steps.map(s => s.name));
  return { flowId, flowRevision, compliant: names.has(from) && names.has(to) };
}

/**
 * A card moved: the hub sees the move and, when the move ends the flow, the
 * closure (BUG a829ab35). Every route that lands a card on its flow's end -
 * verify, sibling propagation, the parent roll-up - goes through this, and
 * "the end" is the flow's own exit step, not the word DONE: the hub counts
 * closed cards by `item.closed`, so a close it is not told about is a close
 * that never happened on its dashboards.
 */
function recordMoveEvents(item: { id: string; projectId: string; type: string }, from: string, to: string, flow: TransitionFlow, usage: MoveUsage = NO_USAGE): MoveUsage {
  if (to === from) return NO_USAGE;
  recordHubEvent({
    type: 'step.transitioned',
    projectId: item.projectId,
    itemId: item.id,
    payload: { fromStatus: from, toStatus: to, itemType: item.type, ...transitionStamp(from, to, flow), ...hubUsage(usage.step, usage.own) },
  });
  if (isCompletionStep(to, flow) && !isCompletionStep(from, flow)) {
    // GH-389: a closed card stops collecting usage; the sessions on it are on none until they pick another.
    storage.endSessionCards(item.id, new Date().toISOString())
      .catch((e: Error) => console.error(`[USAGE] could not end the sessions on ${item.id}: ${e.message}`));
    recordHubEvent({
      type: 'item.closed',
      projectId: item.projectId,
      itemId: item.id,
      payload: { fromStatus: from, toStatus: to, itemType: item.type, ...(usage.card ? { usage: usage.card } : {}) },
    });
  }
  return usage;
}

/**
 * GH-389: the usage of a move - the step being left, and the whole card when
 * it closes - COMPUTED, not stored. It is stored by saveMove, in the same
 * write as the move, and only if the move is still valid then.
 *
 * Computing it flushes session logs, which can take seconds. Two things follow
 * (review findings). The move must not be visible while that runs, or a
 * sibling's roll-up can close the parent ahead of this card's own events. And
 * the card may move meanwhile (a rollback on the board), so the move is
 * checked again when saved, and usage for a move that did not happen is never
 * stored.
 */
async function prepareMoveUsage(itemId: string, from: string, to: string, flow: TransitionFlow): Promise<MoveUsage> {
  if (to === from) return NO_USAGE;
  const step = await computeMoveStep(itemId, from, to);
  const closing = isCompletionStep(to, flow) && !isCompletionStep(from, flow);
  const card = closing ? await computeMoveCard(itemId, step, to) : null;
  // After the step's flush, so the snapshot holds every turn read so far. A
  // closing move takes ONE snapshot for its step and its close: two reads could
  // straddle an ingest and show the hub a close below its step - a "restore".
  const own = !step ? null : closing && card?.own ? card.own : await computeMoveOwn(itemId);
  return { step, card, closing, own };
}

/** What a move adds to the card, against the card as stored now. */
export function usagePatch(fresh: any, usage: MoveUsage): Record<string, unknown> {
  return {
    ...(usage.step ? { usageByStep: [...(fresh.usageByStep ?? []), usage.step] } : {}),
    // A close always replaces the total, with null when it could not be
    // computed: an older close's total would otherwise come back to life once
    // the card is in the step it was taken in again (review finding).
    ...(usage.closing ? { cardUsage: usage.card ?? null } : {}),
  };
}

/*
 * GH-389: one item write at a time.
 *
 * A move is checked and then written, and an `await` between the two lets any
 * other queued continuation run - SQLite being synchronous underneath does not
 * make two awaited calls one step (review finding: two overlapping saves both
 * passed their check). So every item write takes this lock, and saveMove holds
 * it across its check and its write. Reads are not locked.
 */
let itemWriteChain: Promise<unknown> = Promise.resolve();
function withItemWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = itemWriteChain.then(fn, fn);
  itemWriteChain = run.catch(() => undefined);
  return run;
}
/** The write underneath the lock, kept on the store: only saveMove, already holding the lock, calls it. */
const unlockedUpdateItem = (id: string, updates: any): Promise<any> => (storage as any).updateItemUnlocked(id, updates);
function lockItemWrites<S extends StorageProvider>(s: S): S {
  const raw = s.updateItem.bind(s);
  (s as any).updateItemUnlocked = raw;
  s.updateItem = ((id: string, updates: any) => withItemWriteLock(() => raw(id, updates))) as any;
  // Creating a card can invalidate a parent's close (a new open child), so it
  // waits for a close being saved too (review finding). Deleting one cannot:
  // fewer open children never makes a close wrong.
  const create = s.createItem.bind(s);
  s.createItem = ((item: any) => withItemWriteLock(() => create(item))) as any;
  return s;
}

/**
 * Save a move with its usage, if the card is still exactly where the move
 * started - same status AND no move since (the history length: a card that
 * went WORK -> TODO -> WORK meanwhile has the status but not the history) -
 * and, for a close, if nothing under it was reopened meanwhile. Returns null
 * otherwise. The check and the write happen under the item write lock, so
 * nothing lands between them.
 */
export async function saveMove(
  itemId: string,
  expected: { status: string; history?: unknown[] },
  patch: Record<string, unknown>,
  usage: MoveUsage,
): Promise<any | null> {
  return withItemWriteLock(async () => {
    const fresh: any = await storage.getItem(itemId);
    if (!fresh || String(fresh.status) !== String(expected.status)) return null;
    if ((fresh.history ?? []).length !== (expected.history ?? fresh.history ?? []).length) return null;
    if (usage.closing && holdsClose(await openDescendants(itemId))) return null;
    return unlockedUpdateItem(itemId, { ...patch, ...usagePatch(fresh, usage) });
  });
}

const movedMeanwhile = (itemId: string, from: string) => ({
  error: `Card ${itemId} is no longer in ${from}: another move landed while this one was recording its usage, so this one was not applied. Run verify again from where the card is now.`,
});

/** GH-389: what a move recorded - the left step's usage, and the card's when it closed. */
interface MoveUsage {
  step: StepUsage | null;
  card: CardUsage | null;
  /** The move closes the card: its total is replaced, and nothing under it may be open. */
  closing?: boolean;
  /** The card's own usage to date, for the hub only (never stored on the card). */
  own?: (UsageSummary & { asOf?: string }) | null;
}
const NO_USAGE: MoveUsage = { step: null, card: null };

/** GH-389: the card's own usage to date. Never throws. */
async function computeMoveOwn(itemId: string): Promise<(UsageSummary & { asOf?: string }) | null> {
  try {
    return await computeOwnUsage(storage, itemId);
  } catch (e) {
    console.error(`[USAGE] could not compute the own usage of ${itemId}: ${(e as Error).message}`);
    return null;
  }
}

/** GH-389: a closing card's usage, its descendants' included. Never throws. */
async function computeMoveCard(itemId: string, step: StepUsage | null, closesIn: string): Promise<CardUsage | null> {
  try {
    return await computeCardUsage(storage, itemId, step?.complete ?? true, step, closesIn);
  } catch (e) {
    console.error(`[USAGE] could not compute the card usage of ${itemId}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * GH-389: the usage of the step a card is leaving. Never throws and never
 * blocks the move for long: a failure is logged and the move goes on without
 * a usage row.
 */
async function computeMoveStep(itemId: string, from: string, to: string): Promise<StepUsage | null> {
  try {
    const item: any = await storage.getItem(itemId);
    if (!item) return null;
    return await computeStepUsage({
      storage,
      flush: (sessions) => (usageIngestion ? usageIngestion.flush(sessions) : Promise.resolve(0)),
      item,
      from,
      to,
      at: new Date().toISOString(),
    });
  } catch (e) {
    console.error(`[USAGE] could not compute the usage of ${itemId} in ${from}: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The usage a step.transitioned event carries: the step's totals, and the
 * card's own usage to date (a cumulative snapshot the hub reconciles with),
 * never per-turn data.
 */
function hubUsage(usage: StepUsage | null, own?: UsageSummary | null): { usage?: Omit<StepUsage, 'step' | 'to'> & { own?: UsageSummary } } {
  if (!usage) return {};
  const { step: _step, to: _to, ...rest } = usage;
  return { usage: { ...rest, ...(own ? { own } : {}) } };
}

/** The verify reply's usage lines: the step it left, and the whole card when it closed. */
const usageNote = (moved: MoveUsage | null): string => {
  const prices = usagePriceTable?.cached() ?? null;
  return (moved?.step ? `\n\n${describeUsage(moved.step, prices)}` : '') + (moved?.card ? `\n${describeCardUsage(moved.card, prices)}` : '');
};

/**
 * What `previousStatus` becomes after a status change through PUT/bulk. It is
 * single-use: entering PAUSED or BLOCKED from a real flow step remembers that
 * step, moving between PAUSED and BLOCKED keeps it, and EVERY other status
 * change clears it - the return itself included - so it can never outlive the
 * stay it was recorded for and be spent after a rollback (CGLAB-377 review).
 * ARCHIVED records its own through archiveRecursively.
 */
function previousStatusAfter(fromStatus: string, toStatus: string, flow: TransitionFlow, current?: string): string | undefined {
  if (toStatus !== Status.PAUSED && toStatus !== Status.BLOCKED) return undefined;
  if (flowProgression(flow).some(st => st.name === fromStatus)) return fromStatus;
  return fromStatus === Status.PAUSED || fromStatus === Status.BLOCKED ? current : undefined;
}

/**
 * The step records that survive a move BACK to `toStatus` (CGLAB-379): those
 * of steps before it. The records of `toStatus` and every later step describe
 * work the card is now redoing, so a later check must not read them as done.
 */
/**
 * Is a move to `toStatus` a move BACK, judged from the step the card really
 * occupies? On PAUSED/BLOCKED/ARCHIVED that is the step it left
 * (`previousStatus`); with none recorded, any real step counts as back, so
 * records are dropped rather than trusted (CGLAB-379 review).
 */
function isMoveBack(fromStatus: string, previousStatus: string | undefined, toStatus: string, flow: TransitionFlow): boolean {
  const steps = flowProgression(flow).map(st => st.name);
  if (!steps.includes(toStatus)) return false;
  const occupied = steps.includes(fromStatus) ? fromStatus : previousStatus;
  if (!occupied || !steps.includes(occupied)) return true;
  return steps.indexOf(toStatus) < steps.indexOf(occupied);
}

function recordsAfterRollback(records: any[] | undefined, toStatus: string, flow: TransitionFlow): any[] | undefined {
  if (!records) return records;
  const steps = flowProgression(flow).map(st => st.name);
  const target = steps.indexOf(toStatus);
  if (target === -1) return records;
  return records.filter(r => {
    const i = steps.indexOf(r?.step);
    return i === -1 || i < target;
  });
}

/**
 * d26832d6 #0/#20 — the CAPTURES a move back drops, kept aside rather than
 * lost, stamped with where the card went. They are no step's current record
 * (recordsAfterRollback still decides that), but:
 *  - a superseded green is still a green of exactly the content it ran on, so
 *    re-entering on an unchanged tree reuses it instead of running the suite
 *    again (the field card re-ran it on an identical tree);
 *  - (a re-entry cannot swap a frozen step's baseline for one taken after its
 *    tests changed: frozenTestsRollbackRefusal refuses that rollback).
 */
/**
 * d26832d6 #20 — a rollback cannot launder a change to frozen tests. A step
 * whose tests must not change (test-set-identical, or test-surface-frozen
 * since the step's entry) is not left BACKWARDS while its test files differ
 * from what they were when it began: the re-entry would take its baseline
 * after the change and compare the change with itself. Measured by file
 * content under the entry's OWN declared paths (no suite run, and a changed
 * surface setting cannot hide it). Rolling back to the step that writes tests,
 * or before it, reopens them and is always allowed; so is any change made
 * after the rollback, on the earlier step.
 */
async function frozenTestsRollbackRefusal(item: any, toStatus: string, flow: TransitionFlow): Promise<string | null> {
  const steps = flowProgression(flow).map(st => st.name);
  // The step the card really occupies: on PAUSED/BLOCKED it is the one it left,
  // or PAUSED -> <earlier step> would be a way around this.
  const occupied = steps.includes(item?.status) ? item.status : item?.previousStatus;
  const from = steps.indexOf(occupied);
  const to = steps.indexOf(toStatus);
  if (from === -1 || to === -1 || to >= from) return null;
  const here = resolveStepChecks((flow as any).steps ?? [], occupied).filter(c => c.applicable);
  const setFrozen = here.some(c => c.id === 'test-set-identical');
  const surfaceFrozen = here.find(c => c.id === 'test-surface-frozen' && c.params?.since === 'step-entry');
  if (!setFrozen && !surfaceFrozen) return null;
  // Whether a NEW test file counts as a change: not where the step only forbids edits (append mode alone).
  const additionsFrozen = setFrozen || surfaceFrozen?.params?.mode === 'strict';
  let authoring = -1;
  steps.forEach((name, i) => { if (i < from && resolveStepChecks((flow as any).steps ?? [], name).some(c => c.id === 'some-new-test-red' || c.id === 'new-tests-exist')) authoring = i; });
  if (to <= authoring) return null;
  const prev = steps[from - 1];
  const entry = [...(item.stepRecords ?? [])].reverse().find((r: any) => r?.kind === 'capture' && r.step === prev);
  const base = entry?.surface?.files;
  if (!entry?.available || !base || typeof base !== 'object') return null;
  const project: any = await storage.getProject(item.projectId);
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  if (!root) return null;
  const listTree = () => execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true }).split('\0').filter(Boolean);
  const owned = reportsOwned(root, effectiveTestReportOf(project));
  // A brand-new test file is a change too (d26832d6 re-review): with no declared
  // paths, the entry's own files alone would never look at it.
  // Only files new SINCE THE ENTRY (re-review): a committed test the suite never
  // runs (e2e, another package's) is in the tree all along and is no addition.
  // Known limit: when git cannot diff against the entry's head (it was rebased
  // away), additions go unchecked here - edits and deletions of the entry's
  // test files still are. Refusing instead would strand the card: a rollback has no override.
  const since = additionsFrozen && typeof entry.head === 'string' ? changedSince(root, entry.head, owned) : null;
  const fresh = (since?.inside ?? []).filter(f => ANY_TEST_FILE_PATTERN.test(f) && !(f in base) && fs.existsSync(path.join(root, f)));
  const files = [...new Set([...Object.keys(base), ...(entry.tests ?? []).map((t: any) => t.file), ...fresh])];
  const now = surfaceOf(root, files, entry.surfaceDeclared ?? [], { listTree, exclude: owned }).files;
  const changed = [...new Set([...Object.keys(base), ...Object.keys(now)])].filter(f => base[f] !== now[f] && (additionsFrozen || f in base))
    .map(f => (!(f in now) ? `deleted ${f}` : !(f in base) ? `new or changed ${f}` : `edited ${f}`));
  if (!changed.length) return null;
  const reopen = authoring >= 0 ? `, or move the card back to ${steps[authoring]} (rollbacks go one step at a time: pause it, then send it to ${steps[authoring]}) to rewrite them there` : '';
  return `TESTS CHANGED ON ${occupied}: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ` and ${changed.length - 5} more` : ''}. ${occupied} does not change the tests, and a rollback would re-take its baseline after the change. Put them back first${reopen}.`;
}

function supersededByRollback(item: any, toStatus: string, flow: TransitionFlow): any[] | undefined {
  const kept = new Set(recordsAfterRollback(item?.stepRecords, toStatus, flow) ?? []);
  const dropped = (item?.stepRecords ?? []).filter((r: any) => !kept.has(r) && r?.kind === 'capture');
  if (!dropped.length) return undefined;
  const at = new Date().toISOString();
  // Bounded: only reuse reads them, so only greens are kept, the newest first (recordRetention).
  return retainSuperseded([...(item.supersededRecords ?? []), ...dropped.map((r: any) => ({ ...r, supersededAt: at, rolledBackTo: toStatus }))]);
}

/** Refusal text for completing a card outside verify, whatever the exit step is called. */
function completionRefusal(toStatus: string): string {
  return `WORKFLOW VIOLATION: Cannot set status to '${toStatus}' directly: it completes the card. It is only reachable through \`agenfk verify\` on the flow's final step, which runs the project's verify command.`;
}

/** Refusal text for a forward move outside verify. Names the command that does it. */
function forwardMoveRefusal(itemId: string, fromStatus: string, toStatus: string): string {
  return `FORWARD MOVE REFUSED: '${fromStatus}' -> '${toStatus}' is a forward move. Forward moves go through \`agenfk verify ${itemId} --evidence "<how you met ${fromStatus}'s exit criteria>"\`, which records the evidence and runs the step's checks. \`agenfk update --status\` only moves a card back or to a platform status (PAUSED, BLOCKED).`;
}

/**
 * The record a status move through PUT/bulk leaves on the card.
 *
 * A forward move here can only come from the board (x-agenfk-ui), and it skips
 * verify, so it says so: no evidence, no checks. A backward move is a rollback,
 * which later steps' records depend on (CGLAB-379), so it is never silent.
 */
/** A forward drag on the board skipped verify and the step's checks: kept on the card, and listed on the PR (CGLAB-382). */
function manualAdvanceRecord(fromStatus: string, toStatus: string) {
  return { id: uuidv4(), step: fromStatus, kind: 'manual-advance', to: toStatus, at: new Date().toISOString(), head: null, clean: false, by: 'board' };
}

function statusMoveComment(fromStatus: string, toStatus: string, forward: boolean, fromBoard: boolean) {
  return forward
    ? { id: uuidv4(), author: 'Board', timestamp: new Date(),
        content: `### Moved forward by hand\n\n**Step**: ${fromStatus} -> ${toStatus}\n\nMoved on the board, without agenfk verify: no evidence was recorded and no checks ran.` }
    : { id: uuidv4(), author: fromBoard ? 'Board' : 'Status change', timestamp: new Date(),
        content: `### Moved back\n\n**Step**: ${fromStatus} -> ${toStatus}` };
}

/**
 * The one rule PUT /items/:id and POST /items/bulk share for a status change
 * the transition table has already allowed: a forward move is refused unless
 * it is the board's, and any move along the flow is recorded on the card.
 * A move to or from a platform status is neither, and passes unrecorded.
 */
function classifyStatusMove(
  itemId: string, fromStatus: string, toStatus: string,
  flow: TransitionFlow, fromBoard: boolean, previousStatus?: string,
): { refusal: string } | { comment?: ReturnType<typeof statusMoveComment> } {
  const forward = isForwardMove(fromStatus, toStatus, flow, previousStatus);
  if (forward && !fromBoard) return { refusal: forwardMoveRefusal(itemId, fromStatus, toStatus) };
  if (forward || isForwardMove(toStatus, fromStatus, flow)) {
    return { comment: statusMoveComment(fromStatus, toStatus, forward, fromBoard) };
  }
  return {};
}

// ── Flow step helpers (used by review_changes / test_changes) ────────────────

type FlowStepInfo = { name: string; order: number; isAnchor?: boolean };

/** Returns steps sorted by order, excluding platform-only statuses. */
function sortedFlowSteps(flow: { steps: FlowStepInfo[] }): FlowStepInfo[] {
  return [...flow.steps].sort((a, b) => a.order - b.order);
}

/**
 * The "coding" step: the first non-anchor step in the flow.
 * In the default flow this is IN_PROGRESS. Custom flows may use any name.
 */
function getCodingStep(sorted: FlowStepInfo[]): FlowStepInfo | undefined {
  // isBoundaryStep, not !isAnchor. A flow authored through `agenfk flow create`
  // marks its boundary steps with isSpecial and never sets isAnchor, so the
  // narrower test picked the HOLDING step as the place to send a failed verify
  // back to. The item then sat on a step getActiveStepItems counts as finished,
  // the gatekeeper reported "no active task", and the PreToolUse hook blocked
  // every edit — the agent was sent back to fix a failure and simultaneously
  // forbidden from touching the code.
  return sorted.find(s => !isBoundaryStep(s));
}

/**
 * Returns the step in the flow that matches the item's current status (case-insensitive).
 * Returns undefined if the status is not in the flow (e.g. platform status or unknown).
 */
function findCurrentFlowStep(sorted: FlowStepInfo[], status: string): { step: FlowStepInfo; index: number } | undefined {
  const idx = sorted.findIndex(s => s.name.toUpperCase() === status.toUpperCase());
  if (idx === -1) return undefined;
  return { step: sorted[idx], index: idx };
}

// ── Routes ───────────────────────────────────────────────────────────────────

app.get("/", (req, res, next) => {
  // When we are also serving the UI bundle, a browser asking for "/" wants the
  // app, not the API banner. Everything else — the CLI, `agenfk health`, curl —
  // negotiates to JSON and keeps reading `.message` as it always has.
  if (servedUiDir && wantsHtml(req)) return next();
  res.json({
    message: "AgEnFK Framework API is running",
    endpoints: {
      projects: "/projects",
      items: "/items",
      ui: servedUiDir ? "/" : `http://localhost:${process.env.VITE_PORT || 5173}`
    }
  });
});

app.get("/api/readme", asyncHandler(async (_req: any, res: any) => {
  const root = findProjectRoot(process.cwd()) ?? process.cwd();
  const readmePath = path.join(root, "README.md");
  if (!fs.existsSync(readmePath)) {
    return res.status(404).json({ error: "README.md not found" });
  }
  const content = fs.readFileSync(readmePath, "utf8");
  res.json({ content });
}));

app.get("/version", (_req: any, res: any) => {
  res.json({ version: getCurrentVersion() });
});

app.get("/api/telemetry/config", (_req: any, res: any) => {
  try {
    res.json({
      installationId: getInstallationId(),
      telemetryEnabled: isTelemetryEnabled(),
    });
  } catch {
    // Never fail — UI treats errors as telemetry disabled
    res.json({ installationId: null, telemetryEnabled: false });
  }
});

/**
 * Changing the telemetry choice from the settings screen.
 *
 * The flag stays in `~/.agenfk/config.json`, which is where `agenfk config set
 * telemetry` has always kept it and where `isTelemetryEnabled` reads it.
 * Copying it into the settings table would give one value two homes, and
 * whichever the UI read, the other would silently disagree — the mistake
 * tmuxByDefault already made once in the other direction. Both writers call the
 * same function in @agenfk/telemetry, so there is one implementation of "keep
 * the other keys" rather than two.
 *
 * The READ above is open and this write is not. Opting somebody IN to analytics
 * is a privacy decision, and this server is unauthenticated on loopback with a
 * CORS allowlist that trusts any localhost origin — so the same custom-header
 * preflight that guards POST /releases/update guards this. (Security: bug
 * 968259c4.)
 */
app.put("/api/telemetry/config", (req: any, res: any) => {
  if (!req.headers['x-agenfk-ui']) {
    return res.status(403).json({ error: "Forbidden: this route requires the x-agenfk-ui header." });
  }
  const enabled = req.body?.telemetryEnabled;
  // Type-checked, never coerced. 'false' is a truthy string, and coercing it
  // would opt in a user who was opting out.
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ error: 'telemetryEnabled must be a boolean' });
  }
  try {
    setTelemetryEnabled(enabled);
  } catch (err: any) {
    // Unlike the read, this must not answer "fine" when nothing was written —
    // the switch would show a choice the machine never made.
    return res.status(500).json({ error: `Could not write the telemetry setting: ${err?.message ?? err}` });
  }
  // Read back rather than echoed, so the caller sees what is stored.
  res.json({ installationId: getInstallationId(), telemetryEnabled: isTelemetryEnabled() });
});

// DB status & backup endpoints

app.get("/db/status", asyncHandler(async (req: any, res: any) => {
  const dbType = 'sqlite';
  const files = listBackups();
  const backupCount = files.length;
  const latestBackup = files.length > 0 ? files[files.length - 1] : null;
  res.json({ dbType, dbPath, backupDir: backupDir(), backupCount, latestBackup, lastBackupError, size: (storage as SQLiteStorageProvider).dbStats({ tables: req.query.tables === '1' }) });
}));

// GH-288: compact the database in place. VACUUM holds it for its whole
// duration (the server answers nothing meanwhile), so it never starts while a
// verify suite run is queued or running: that run's writes would wait on it.
app.post("/db/vacuum", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const running = cardsWithSuiteRunsInFlight();
  if (running.length) {
    return res.status(409).json({
      error: `A verify suite run is in progress (${running.join(', ')}): vacuum when it finishes.`,
      running,
    });
  }
  console.log('[DB] Vacuum started');
  const result = (storage as SQLiteStorageProvider).vacuum();
  console.log(`[DB] Vacuum done: ${result.before.fileBytes + result.before.walBytes} -> ${result.after.fileBytes + result.after.walBytes} bytes, check: ${result.check}`);
  res.json(result);
}));

app.post("/backup", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const backupPath = await performBackup();
  res.json({ backupPath });
}));

// Projects API

app.get("/projects", asyncHandler(async (req: any, res: any) => {
  const projects = (await storage.listProjects()).map(p => withDeclaredTestReport(p as any));
  res.json(projects);
}));

app.post("/projects", asyncHandler(async (req: any, res: any) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: "Name is required" });

  const existing = (await storage.listProjects()).find((p: Project) => p.name === name);

  const project: Project = {
    id: uuidv4(),
    name,
    description: description || "",
    createdAt: new Date(),
    updatedAt: new Date()
  };

  const created = await storage.createProject(project);
  io.emit('items_updated');
  if (!existing) {
    telemetry.capture('project_created', {
      storageBackend: 'sqlite',
      flow_name: await resolveFlowName(created.id),
    });
  }
  res.status(201).json(created);
}));

/**
 * Installation-wide settings.
 *
 * Not project-scoped and not in ~/.agenfk/config.json. config.json is read and
 * written directly by the CLI with no server in the path, so putting a value
 * the UI also writes in there would give it two owners and no arbiter. The
 * database is already one per installation, which makes a table here global
 * across projects and reachable identically by the CLI, the UI and MCP.
 */
/**
 * Terminals the user had open, so they can come back with their conversations.
 *
 * The agent's own conversation id is stored alongside, and it is the reason
 * this is worth anything: without it "restore" puts empty shells on screen
 * that look like the sessions the user left and are not.
 *
 * Unauthenticated like the rest of the board's routes, and that is defensible
 * here in a way it was not for auto-approve: nothing recorded through these
 * routes changes what a process is allowed to do. The agent id is checked
 * against the closed launchable set, and the conversation id against a strict
 * UUID shape, because both end up in the argv of a spawned process.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The state of a session's worktree (CGLAB-173).
 *
 * Thin on purpose. The CLI already knows how to do this (`agenfk branch
 * status`); what was missing was a way for the desktop to ASK. So the route
 * resolves the worktree, runs one git command and hands the bytes to core's
 * parser — the parsing is where the hard cases live and it is unit-tested
 * without a repository.
 *
 * execFile with an ARGUMENT ARRAY, never a shell string. Branch names and
 * paths come from user data, and one `exec` with an interpolated value is the
 * difference between a status panel and a shell.
 *
 * `--porcelain=v1 -z` because the human-readable output is localised and
 * changes between versions, and because a filename may contain a newline —
 * with newline-separated output one file reads as two.
 */
/**
 * A ceiling on the routes that do real work per request (CodeQL js/missing-rate-limiting).
 *
 * Applied to the five that spawn a process, walk a directory, or reach the
 * network: git-status, the file listing, worktree creation, the project-root
 * setter and the PR import.
 *
 * THE NUMBER COMES FROM WHAT THIS APP DOES, not from the alert. The UI polls
 * git-status every four seconds, so fifteen requests a minute is ordinary; a
 * ceiling near that would break the product to satisfy a static check, which is
 * an easy trade to make without looking. Sixty leaves normal use four times
 * under the line and still stops a runaway loop.
 *
 * Keyed by CALLER AND ROUTE, so one client looping on git-status cannot lock
 * another out of the PR import. Swept on write, because a map keyed by caller
 * that is never evicted is a denial of service inside the fix for one.
 */
/**
 * d929cb53 - the board's own item routes and the running-verifies list (CodeQL js/missing-rate-limiting on PR #194).
 * The board edits, moves and deletes cards and reads the list all day, several panes at once: a ceiling far above
 * that, which still stops a runaway loop. Per route, as limitFlowWrites.
 */
const limitBoardRoutes = rateLimit({
  windowMs: 60_000,
  limit: 1200,
  keyGenerator: (req: any) => `${ipKeyGenerator(req.ip ?? '127.0.0.1')}\u0000${req.route?.path ?? req.path}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req: any, res: any) => {
    res.status(429).json({ error: `Too many requests to ${req.path}. This route is capped at 1200 a minute; this is almost always a loop.` });
  },
});

/**
 * A ceiling on the routes that do real work per request (CodeQL js/missing-rate-limiting).
 *
 * Applied to the five that spawn a process, walk a directory, or reach the
 * network: git-status, the file listing, worktree creation, the project-root
 * setter and the PR import.
 *
 * THE NUMBER COMES FROM WHAT THIS APP DOES, not from the alert. The UI polls
 * git-status every four seconds, so fifteen requests a minute is ordinary; a
 * ceiling near that would break the product to satisfy a static check, which is
 * an easy trade to make without looking. Sixty leaves normal use four times
 * under the line and still stops a runaway loop.
 *
 * WHY THE LIBRARY AND NOT THE TWENTY LINES IT REPLACES. There was a hand-rolled
 * version here, tested, with a per-item key and its own sweep - and CodeQL went
 * on reporting all five routes, because the query recognises known middleware
 * and cannot be argued with about a Map. That is a bad reason to choose a
 * dependency and a good reason to look again at the one you wrote: this handles
 * the standard RateLimit headers, the proxy cases and the clock properly, and
 * express-rate-limit was ALREADY in the tree as a transitive dependency of the
 * MCP SDK, so making it direct adds no supply-chain surface.
 *
 * The decision module it replaces (core/requestBudget) keeps the reasoning and
 * the tests for the NUMBER, which is the part no library can choose.
 */
const limitExpensive = rateLimit({
  windowMs: EXPENSIVE_ROUTE_WINDOW_MS,
  limit: EXPENSIVE_ROUTE_LIMIT,
  // Per route AND per id, not per route alone. Keyed by pattern only, every
  // card shares one git-status budget, so two split panes polling two worktrees
  // spend each other's allowance and the app throttles itself.
  /*
   * `ipKeyGenerator`, not `req.ip` raw.
   *
   * express-rate-limit REFUSES a custom key built from a bare `req.ip`, and it
   * is right to: an IPv6 client takes a fresh address out of its /64 whenever
   * it likes, so keying on the exact address hands every one of them a private
   * budget and the limit stops limiting. The helper normalises to the prefix.
   *
   * It threw ERR_ERL_KEY_GEN_IPV6 at module load, which is before anything
   * listens - so the desktop app waited sixty times for a server that was never
   * going to answer. Every test was green, because the suite imports `app`
   * rather than booting the process. serverBoots.test.ts now covers that gap.
   */
  keyGenerator: (req: any) => `${ipKeyGenerator(req.ip ?? '127.0.0.1')}\u0000${req.route?.path ?? req.path}\u0000${req.params?.id ?? ''}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req: any, res: any) => {
    /*
     * The message names the ceiling and the likely cause. A bare 429 on a
     * local-only server reads as a bug in the server, and the caller is almost
     * always a loop in something the same person is writing.
     */
    res.status(429).json({
      error: `Too many requests to ${req.path}. This route is capped at ${EXPENSIVE_ROUTE_LIMIT} a minute: `
        + 'it does real work per call, or records a person\'s authority. '
        + 'If this was not a loop, say so on the card.',
    });
  },
});

/**
 * The herdr sessions already open on this machine (CGLAB-266 / CGLAB-267).
 *
 * READ ONLY. The protocol can also type into a pane and move the operator's
 * real screen; none of that is reachable from here.
 *
 * NEVER 500s ON ABSENCE. A machine with no herdr answers 200 with an empty list
 * and a printable reason, because the setting that consumes this ships enabled
 * and "not installed" is an ordinary answer, not a failure. Likewise a socket
 * left behind by a crash: it is reported unreachable per session so one stale
 * file cannot hide the sessions that are running.
 * RATE LIMITED, and it had to move below the limiter to be: this walks a
 * directory and then opens one unix socket per session. Written above the
 * `const`, naming it throws ReferenceError at module load - and the suite
 * imports `app` rather than booting it, so that would have been green too.
 */
app.get("/herdr/sessions", limitExpensive, asyncHandler(async (_req: any, res: any) => {
  /*
   * The cards and projects are what lets a pane be told apart from a session
   * AgEnFK started. Handed in rather than read inside `buildHerdrSnapshot`, so
   * the whole listing stays testable without a database - and so a caller that
   * does not ask the ownership question cannot be given a guess.
   */
  const [projects, items] = await Promise.all([
    storage.listProjects(),
    storage.listItems({ limit: 1_000_000 }),
  ]);
  res.json(await buildHerdrSnapshot({
    ...realHerdrDeps,
    cards: (items as any[]).map(i => ({
      id: i.id, title: i.title, status: i.status,
      branchName: i.branchName, worktreePath: i.worktreePath, projectId: i.projectId,
    })),
    projects: (projects as any[]).map(p => ({ id: p.id, name: p.name, projectRoot: p.projectRoot })),
  }));
}));

/**
 * One pane's content, on demand.
 *
 * NOT part of the listing: dragging every pane's text into a directory view is
 * a different amount of data and a different decision. This is what "open one"
 * asks for.
 */
/**
 * #208 review: a pane route talks only to a socket discovery lists right now.
 * The board sends one it was handed, but the value is the caller's - and on
 * Windows a socket path names `\\.\pipe\<path>`, so any string reached a pipe.
 */
function liveHerdrSocket(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  const want = path.resolve(raw);
  return liveHerdrSessions().some(s => path.resolve(s.socketPath) === want) ? want : null;
}
const NOT_LIVE = { error: 'socket is not a live herdr session (GET /herdr/sessions lists them)' };

app.get("/herdr/panes/:paneId/content", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (!req.query.socket) return res.status(400).json({ error: 'socket (query) required' });
  const socketPath = liveHerdrSocket(String(req.query.socket));
  if (!socketPath) return res.status(400).json(NOT_LIVE);
  const r = await readPane(socketPath, {
    paneId: String(req.params.paneId),
    source: (req.query.source as any) ?? 'recent',
    lines: Number(req.query.lines ?? 200),
  });
  // A pane that is gone is 404, not empty text: empty would read as a live,
  // blank terminal, which is the opposite of the truth.
  if (!r.ok) return res.status(r.error.code === 'pane_not_found' ? 404 : 502).json(r.error);
  return res.json(r.read);
}));

/**
 * Typing into somebody else's terminal.
 *
 * THREE ROUTES, THREE ACTS, and none of them folds into another. `focus` in
 * particular moves the operator's real screen - pane, tab and workspace at once
 * - so it is its own call that a person has to choose, never a side effect of
 * sending text.
 */
app.post("/herdr/panes/:paneId/text", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const { socket, text } = req.body ?? {};
  if (typeof socket !== 'string' || !socket) return res.status(400).json({ error: 'socket (string) required' });
  if (typeof text !== 'string') return res.status(400).json({ error: 'text (string) required' });
  const live = liveHerdrSocket(socket);
  if (!live) return res.status(400).json(NOT_LIVE);
  try {
    const r = await sendPaneText(live, String(req.params.paneId), text);
    return r.ok ? res.json({ ok: true }) : res.status(502).json(r.error);
  } catch (e: any) {
    // A refusal from our own guards is the caller's mistake, not the server's.
    return res.status(400).json({ error: e.message });
  }
}));

app.post("/herdr/panes/:paneId/keys", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const { socket, keys } = req.body ?? {};
  if (typeof socket !== 'string' || !socket) return res.status(400).json({ error: 'socket (string) required' });
  if (!Array.isArray(keys)) return res.status(400).json({ error: 'keys (array) required' });
  const live = liveHerdrSocket(socket);
  if (!live) return res.status(400).json(NOT_LIVE);
  try {
    const r = await sendPaneKeys(live, String(req.params.paneId), keys.map(String));
    return r.ok ? res.json({ ok: true }) : res.status(502).json(r.error);
  } catch (e: any) {
    return res.status(400).json({ error: e.message });
  }
}));

/**
 * Read a proposed decomposition back, with its problems attached. WRITES NOTHING.
 *
 * This is the half that makes "proposes, does not create" real (artifact
 * aca414c7 §06). Without it the only path from an agent's answer to the board
 * is POST /items, so the cards would exist before anybody reviewed them — and
 * a screen that reviews things which already exist is a confirmation dialog,
 * not a gate.
 *
 * No storage call in this handler, deliberately and permanently: creation
 * happens afterwards, item by item, through the route that already exists and
 * already enforces the flow. A future edit that reaches for `storage` here has
 * moved the design, not extended it.
 *
 * Rate-limited like the other expensive routes: the body is a tree from a
 * model, so it arrives large and often.
 */
/**
 * The contract for one objective, as text.
 *
 * The UI cannot render this itself: the words live in core, which is a Node
 * package, and the browser bundle must not grow a copy — two hand-written
 * copies of this contract is the defect the core module was written to end.
 * So the screen asks for it and seeds the agent with what it gets.
 *
 * GET, because it computes nothing and stores nothing: the same objective
 * always produces the same text.
 */
app.get("/decompositions/contract", asyncHandler(async (req: any, res: any) => {
  try {
    res.type('text/plain').send(decompositionContract(String(req.query.objective ?? '')));
  } catch (e: any) {
    res.status(400).json({ error: e.message });
  }
}));

/**
 * A project's configuration, with the origin of every value. READ ONLY.
 *
 * It exists because an inferred value that is wrong is invisible: four
 * projects on this machine have `projectRoot` pointing at $HOME. No write path
 * changes here — several of these fields are deliberately unreachable from a
 * browser, and the answer says so, with the command that does change them.
 */

/**
 * What a project's own checkout declares about itself.
 *
 * `.agenfk/project.json` is checked into the repository, so what it says is
 * the same for everyone who clones it — which is why it outranks the stored
 * row. Reading it is deliberately forgiving: the file is hand-edited, an
 * unreadable one is "no opinion" rather than an error, and what was ignored
 * travels back to the screen instead of into a log nobody opens.
 *
 * `name` and `description` are NOT applied here. They are the project's
 * identity on the board, several projects can share a checkout across
 * machines, and renaming somebody's row from a file they pulled is a surprise
 * this has no reason to spring.
 */
/** A project file is a few hundred bytes of JSON; anything near this is not one. */
const PROJECT_FILE_MAX_BYTES = 64 * 1024;

/**
 * A file the REPOSITORY controls, read on a request path: bounded, and only
 * if it is a regular file (Codex review of 2a181a8d). A symlink to /dev/zero
 * never ends and a FIFO blocks open() itself - either one hangs the event
 * loop. Opened without blocking, judged by the descriptor that was opened (no
 * stat-then-read window). Null when there is no such file; a problem when it
 * exists but is not one to read.
 */
function readSmallRegularFile(full: string, maxBytes: number): string | { problem: string } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { problem: 'is not a regular file' };
    if (st.size > maxBytes) return { problem: `is larger than ${Math.round(maxBytes / 1024)} KB` };
    const buf = Buffer.alloc(st.size);
    const read = fs.readSync(fd, buf, 0, st.size, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function readDeclaredSettings(projectRoot?: string | null): {
  settings: Record<string, unknown>;
  keys: string[];
  path?: string;
  problems: string[];
} {
  if (!projectRoot) return { settings: {}, keys: [], problems: [] };
  const rel = path.join('.agenfk', 'project.json');
  const full = path.join(projectRoot, rel);
  /*
   * Bounded, and a REGULAR file only (Codex review of 2a181a8d). The file
   * arrives with a clone, and this read sits on the request path of settings
   * and of every verify: a symlink to /dev/zero never ends, and a FIFO blocks
   * open() itself - either one hangs the server's event loop. So: open without
   * blocking, judge the descriptor that was opened (no stat-then-read window),
   * and read at most PROJECT_FILE_MAX_BYTES.
   */
  const file = readSmallRegularFile(full, PROJECT_FILE_MAX_BYTES);
  // No file is the ordinary case, not a fault.
  if (file === null) return { settings: {}, keys: [], problems: [] };
  if (typeof file !== 'string') {
    return { settings: {}, keys: [], problems: [`${rel} ${file.problem}, so it was ignored.`] };
  }
  const raw = file;
  const { value, problems } = readProjectFile(raw);
  const { flow, name, description, ...applies } = value.settings;
  void name; void description;
  const settings: Record<string, unknown> = { ...applies };
  const keys = Object.keys(applies);
  // The flow is declared by NAME or by hub id, and resolving it needs the
  // store — done by the caller, which is why it is reported but not applied.
  if (flow) problems.push(`This repository asks for the flow "${flow}".`);
  return { settings, keys, path: rel, problems };
}

/**
 * Resolve the effective `testReport` for a project: a valid `testReport`
 * declared in `.agenfk/project.json` wins as the shared repository source over
 * any locally stored SQLite `testReport` (matching `mergeProjectSettings`).
 * When the file is absent or declares no valid `testReport`, the stored SQLite
 * setting stands.
 */
function resolveProjectTestReport(project: any): { setting: TestReportSetting | undefined; fromFile: boolean } {
  const declared = readDeclaredSettings(project?.projectRoot).settings.testReport as TestReportSetting | undefined;
  if (declared) return { setting: declared, fromFile: true };
  return { setting: project?.testReport as TestReportSetting | undefined, fromFile: false };
}

function effectiveTestReportOf(project: any): TestReportSetting | undefined {
  return resolveProjectTestReport(project).setting;
}

/**
 * Read-only overlay of `.agenfk/project.json`'s `testReport` onto a project
 * record for API responses (`GET /projects`, `GET /projects/:id`) so CLI
 * commands such as `agenfk list-projects` reflect the shared repo config
 * without mutating SQLite.
 */
function withDeclaredTestReport<T extends Record<string, unknown>>(project: T): T {
  const declared = readDeclaredSettings((project as any).projectRoot).settings.testReport;
  if (!declared) return project;
  return mergeProjectSettings({ testReport: declared } as unknown as Partial<T>, project).value;
}


app.get("/projects/:id/settings", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  const project = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  const flow = project.flowId ? await storage.getFlow(project.flowId) : null;
  /*
   * What the REPOSITORY declares about itself, read from its own checkout.
   *
   * The server stays the single owner of state — this is an input it reads,
   * not a second writer. A file that cannot be read at all is simply no
   * opinion: the stored settings stand, exactly as before this existed.
   */
  const declared = readDeclaredSettings(project.projectRoot);
  res.json({
    projectId: project.id,
    /* The problems belong in the answer, not in a log nobody opens: a typo in
       a hand-edited file is only fixable by the person who wrote it. */
    fileProblems: declared.problems,
    rows: describeProjectSettings(mergeProjectSettings(declared.settings, project as any).value, {
      fromFile: declared.keys,
      filePath: declared.path,
      // The name of the flow actually in force — the default's name when the
      // project has not chosen one, so the row reads as a value rather than as
      // a blank with a badge.
      flowName: flow?.name ?? DEFAULT_FLOW.name,
      worktreeRoot: defaultWorktreeRoot(),
      homeDir: os.homedir(),
      flowVerifyAt: flowVerifyAt(flow),
      ...(flow?.verifyAtScope ? { flowVerifyAtScope: flow.verifyAtScope } : {}),
    }),
    /*
     * The commands the repository declares for this machine to run, shown in
     * full with any characters a screen cannot show faithfully (those never
     * run). There is no approval to give: a declared command runs like any
     * other committed code (#260).
     */
    // verifyCommand only: it is the one this machine runs from the file. A file's setupCommand is
    // never run (worktree setup reads the stored row).
    fileCommands: (['verifyCommand'] as const)
      .filter(key => typeof declared.settings[key] === 'string' && String(declared.settings[key]).trim())
      .map(key => {
        const command = String(declared.settings[key]);
        return { key, command, hidden: hiddenCharacters(command) };
      }),
  });
}));

app.post("/decompositions/review", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const body = req.body ?? {};
  // Reachable for an ARRAY only: express's strict JSON parser rejects a bare
  // string, number or null with its own 400 before this handler runs, and
  // `?? {}` covers a missing body. Kept because an array IS valid JSON and
  // would otherwise be reviewed as an object with no fields at all.
  if (Array.isArray(body) || typeof body !== 'object') {
    return res.status(400).json({ error: 'Body must be a proposal object: { objective, items }.' });
  }
  const reviewed = reviewProposal({ objective: body.objective, items: Array.isArray(body.items) ? body.items : [] });
  // A 200 WITH ISSUES, not a 4xx. The issues are what the screen draws beside
  // each row; a 4xx would render a reviewable proposal as a failed request and
  // leave the UI nothing to show but an error toast.
  //
  // `contractVersion` is echoed, not trusted: the contract asks the agent to
  // stamp one, and a consumer that drops it makes the versioning dead on
  // arrival for whoever has to parse an old answer later.
  res.json({ ...reviewed, contractVersion: body.contractVersion ?? null });
}));

app.post("/herdr/panes/:paneId/focus", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const { socket } = req.body ?? {};
  if (typeof socket !== 'string' || !socket) return res.status(400).json({ error: 'socket (string) required' });
  const live = liveHerdrSocket(socket);
  if (!live) return res.status(400).json(NOT_LIVE);
  const r = await focusPane(live, String(req.params.paneId));
  return r.ok ? res.json({ ok: true }) : res.status(502).json(r.error);
}));

app.get("/items/:id/git-status", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });

  const cwd = ownTreeOf(item);
  if (!cwd || !fs.existsSync(cwd)) {
    // Never the server's own cwd: that would report the state of whatever
    // repository the server happens to be running in — confidently, and about
    // the wrong tree.
    return res.status(409).json({ error: "This item has no worktree on disk yet." });
  }

  try {
    /*
     * ASYNC, and the comment this replaces is why. It said "the server is
     * single-threaded and this runs on its event loop" and then ran
     * `execFileSync` anyway — so each call held the entire server still for
     * its duration. The panel refetches every four seconds and is always
     * shown: around nine hundred forks an hour, during each of which there is
     * no REST and no Socket.io, including the `resolveWorktree` calls that
     * opening a terminal depends on.
     *
     * See gitStatus.ts; the exec is injectable there so the non-blocking
     * property is something a test can actually observe.
     */
    res.json(await readGitStatus(cwd));
  } catch (e: any) {
    // An empty status would read as a clean tree, which is a lie about a
    // directory that is not a repository at all.
    res.status(409).json({ error: `Could not read the worktree: ${e?.message ?? 'git failed'}` });
  }
}));

/**
 * List a directory inside a session's worktree (CGLAB-175).
 *
 * The containment is the feature. This server listens on loopback with no
 * authentication and its CORS allowlist trusts any localhost origin, so an
 * endpoint that lists an arbitrary directory is filesystem read access for
 * any page open in the user's browser.
 *
 * Checked against the RESOLVED path — realpath — not by looking for `..` in
 * the string. A lexical check is defeated by a symlink, which git worktrees
 * and node_modules are full of, and by an absolute path, which contains no
 * `..` at all. Both the root and the candidate are resolved, because a
 * worktree can itself sit behind a symlink (/tmp is one on macOS) and
 * comparing a resolved path against an unresolved root refuses everything.
 */
app.get("/items/:id/files", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  const own = ownTreeOf(item);
  if (!own || !fs.existsSync(own)) {
    return res.status(409).json({ error: "This item has no worktree on disk yet." });
  }

  let root: string;
  let target: string;
  try {
    root = fs.realpathSync(own);
    const asked = typeof req.query?.path === 'string' && req.query.path ? req.query.path : root;
    // Resolved relative to the ROOT, never to the server's cwd.
    target = fs.realpathSync(path.resolve(root, asked));
  } catch {
    // A path that cannot be resolved does not exist, and saying which of
    // "missing" or "forbidden" it was would answer questions about the
    // filesystem outside the worktree.
    return res.status(403).json({ error: "Not a readable path inside this worktree." });
  }

  /*
   * The CHECKED value is the one used from here on. `safe` and `target` hold
   * the same string today; the point is that there is no longer a way to read
   * the unchecked one by accident - a second `fs` call added below cannot
   * silently skip the guard, because the only path in scope that is not `null`
   * is the one that passed.
   */
  const safe = containedPath(root, target);
  if (safe === null) {
    return res.status(403).json({ error: "Refusing to read outside the worktree." });
  }

  try {
    const entries = fs.readdirSync(safe, { withFileTypes: true })
      // .git is machinery, not the user's work, and listing it invites
      // walking into it.
      .filter(e => e.name !== '.git')
      .map(e => ({
        name: e.name,
        // A symlink is reported as what it IS, not as what it points at: a
        // caller that treats it as a directory would ask to descend, and that
        // request is refused by the check above rather than silently followed.
        kind: e.isDirectory() ? 'directory' : e.isSymbolicLink() ? 'symlink' : 'file',
      }))
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1));
    res.json({ path: path.relative(root, safe), entries });
  } catch (e: any) {
    res.status(409).json({ error: `Could not read that directory: ${e?.message ?? 'failed'}` });
  }
}));

/**
 * The DIFF of one file in the item's worktree.
 *
 * The panel could say a file changed and never what changed, so answering
 * "what did this agent just do" meant leaving the app and running git by hand -
 * which is the thing the panel exists to avoid.
 *
 * CONTAINMENT, and it is lexical on purpose. `isInsideRoot` collapses `..`
 * because the file may be DELETED, and a deleted path cannot be realpath'd;
 * the resulting pathspec is handed to git as an ARGUMENT (execFile, never a
 * shell), and git confines a pathspec to its own repository. Between the two,
 * nothing here reads or runs outside the worktree.
 */
app.get("/items/:id/diff", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  const own = ownTreeOf(item);
  if (!own || !fs.existsSync(own)) {
    return res.status(409).json({ error: "This item has no worktree on disk yet." });
  }
  const asked = typeof req.query?.path === 'string' ? req.query.path : '';
  if (!asked) return res.status(400).json({ error: "path is required" });
  const staged = req.query?.staged === 'true';

  let root: string;
  try { root = fs.realpathSync(own); }
  catch { return res.status(409).json({ error: "This item's worktree is not readable." }); }

  const safe = containedPath(root, path.resolve(root, asked));
  if (safe === null) {
    return res.status(403).json({ error: "Refusing to diff outside the worktree." });
  }
  const rel = path.relative(root, safe);

  // A whole generated file can be megabytes; the reader wants the shape, not
  // the payload. Truncated rather than refused, and SAID rather than silently.
  const MAX = 400_000;
  // No program the worktree's config names runs here: the worktree may be one an Airlock session
  // wrote (CGLAB-696 story review) - no fsmonitor, external diff or textconv.
  const run = (args: string[]): string => execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    encoding: 'utf8', maxBuffer: MAX * 2, stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  try {
    let diff = run(['diff', '--no-ext-diff', '--no-textconv', ...(staged ? ['--cached'] : []), '--', rel]);
    if (!diff && !staged && fs.existsSync(safe)) {
      // UNTRACKED: `git diff` ignores it, so show the whole file as added.
      // --no-index exits 1 when there is a difference, so the output arrives
      // on the throw.
      try { diff = run(['diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', rel]); }
      catch (e: any) { diff = e?.stdout ?? ''; }
    }
    if (diff.length > MAX) diff = `${diff.slice(0, MAX)}\n… diff truncated\n`;
    res.json({ path: rel, staged, diff });
  } catch (e: any) {
    const why = (e?.stderr || e?.message || 'failed').toString();
    res.status(409).json({ error: `Could not diff that file: ${why.slice(0, 300)}` });
  }
}));

/**
 * Start a task from a branch, in one action (CGLAB-179).
 *
 * A composition, not new machinery — the card's own reading and it is right:
 * creating the item, naming the branch, cutting the worktree and recording
 * which agent to use are four steps a person does by hand, and three of them
 * are bookkeeping.
 *
 * What a composition has to get right is the failure in the middle. A card
 * with a branch name and no worktree LOOKS finished, and the user has no way
 * to tell which of the four steps did not happen — so if the worktree cannot
 * be cut, the item is removed and the call fails. Half a task is worse than
 * none.
 */
app.post("/projects/:id/tasks-from-branch", asyncHandler(async (req: any, res: any) => {
  const project: any = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  const { title, branchName, agentId, type, description } = req.body ?? {};
  if (typeof title !== 'string' || !title.trim()) {
    return res.status(400).json({ error: "title (string) required" });
  }
  if (agentId !== undefined && !(TERMINAL_AGENT_IDS as readonly string[]).includes(agentId)) {
    // The launchable set is a closed list and a security boundary: recording
    // something outside it either fails at spawn or becomes a way to influence
    // what runs.
    return res.status(400).json({ error: `agentId must be one of: ${TERMINAL_AGENT_IDS.join(", ")}` });
  }

  const itemType = typeof type === 'string' && ['STORY', 'TASK', 'BUG'].includes(type) ? type : 'TASK';
  // Derived from the title when not given, by the same rule the CLI uses, so
  // the two do not produce different branches for the same card.
  const branch = typeof branchName === 'string' && branchName.trim()
    ? branchName.trim()
    : buildBranchName(itemType as ItemType, title);

  // Built the same way POST /items builds one, so a card made here is
  // indistinguishable from a card made there — a composition that produces a
  // subtly different item is how two code paths start disagreeing.
  const created: any = await storage.createItem({
    id: uuidv4(),
    projectId: project.id,
    type: itemType as ItemType,
    title: title.trim(),
    description: typeof description === 'string' ? description : "",
    status: Status.TODO,
    parentId: undefined,
    implementationPlan: "",
    branchName: branch,
    ...(agentId ? { agentId } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);

  try {
    if (!project.projectRoot) {
      throw Object.assign(new Error('Project has no projectRoot. Set it before creating a worktree.'), { statusCode: 400 });
    }
    const result = createWorktree({
      repoRoot: project.projectRoot,
      root: defaultWorktreeRoot(),
      branchName: branch,
      setupCommand: project.setupCommand,
      gitEnv: await gitEnvForCard(created.id),
    });
    const withWorktree = await storage.updateItem(created.id, {
      worktreePath: result.path,
      branchName: branch,
    } as any);
    if (req.headers['x-agenfk-internal'] === VERIFY_TOKEN && result.created) {
      startWorktreeSetup(withWorktree, result.setup, result.path);
    } else if (!result.setup.ready) {
      await noteOnItem(withWorktree.id, result.setup.notice);
    }
    io.emit('items_updated');
    res.status(201).json({ item: withWorktree, worktree: result });
  } catch (e: any) {
    // Rolled back rather than left half-made. The item only exists to hold a
    // worktree that does not exist, and leaving it would put a card on the
    // board that silently is not what it appears to be.
    await storage.deleteItem(created.id).catch(() => {});
    res.status(e?.statusCode ?? 400).json({ error: e?.message ?? 'Could not create the worktree' });
  }
}));

app.get("/terminal-sessions", asyncHandler(async (req: any, res: any) => {
  const projectId = typeof req.query?.projectId === 'string' ? req.query.projectId : undefined;
  const sessions = await storage.listTerminalSessions(projectId);
  // Filtered here rather than cascaded on delete. `DELETE /items/:id` does not
  // delete — it TRASHES — so a delete-time cascade simply never ran, and a
  // trashed card can come back. Checking availability at read time covers
  // every route by which a card can stop being available, including ones that
  // do not exist yet, and it is the moment that actually matters: the caller
  // is about to try to open these.
  const alive = await Promise.all(sessions.map(async s => {
    const item = await storage.getItem(s.itemId);
    // TRASHED, not absent: deleting a card sets its status rather than removing
    // the row, so checking existence alone would keep offering terminals for
    // cards the user threw away. The row stays, so restoring the card from the
    // trash brings its terminals back with it.
    if (!item || item.status === Status.TRASHED) return null;
    // The item is already loaded here, so its title costs nothing and saves the
    // caller a second round trip. Without it the desktop had no name for a
    // restored tab and fell back to the raw item id — a uuid where a card title
    // belongs, on every tab and in the header.
    return { ...s, itemTitle: item.title };
  }));
  res.json(alive.filter(Boolean));
}));

app.post("/terminal-sessions", asyncHandler(async (req: any, res: any) => {
  const { itemId, projectId, agentId, agentSessionId, persist, autoApprove } = req.body ?? {};
  if (typeof itemId !== 'string' || !itemId) {
    return res.status(400).json({ error: "itemId (string) required" });
  }
  if (typeof agentId !== 'string' || !(TERMINAL_AGENT_IDS as readonly string[]).includes(agentId)) {
    // The launchable set is a closed list and a security boundary. A row naming
    // something outside it either fails at restore or becomes a way to
    // influence what gets spawned.
    return res.status(400).json({
      error: `agentId must be one of: ${TERMINAL_AGENT_IDS.join(", ")}`,
    });
  }
  if (agentSessionId !== undefined && agentSessionId !== null) {
    // Refused, never escaped or coerced — the same posture tmuxSessionName
    // takes with a session name, and for the same reason: this string is
    // handed to a process as an argument.
    if (typeof agentSessionId !== 'string' || !UUID_RE.test(agentSessionId)) {
      return res.status(400).json({ error: "agentSessionId must be a UUID" });
    }
  }
  const item = await storage.getItem(itemId);
  if (!item) {
    // Caught here rather than at restore, which would fail at the least
    // helpful moment there is: app startup.
    return res.status(404).json({ error: "Item not found" });
  }
  const session = await storage.recordTerminalSession({
    id: crypto.randomUUID(),
    itemId,
    projectId: typeof projectId === 'string' ? projectId : item.projectId,
    agentId,
    agentSessionId: typeof agentSessionId === 'string' ? agentSessionId : undefined,
    /*
     * Both are part of the session's IDENTITY, not preferences (BUG 63fcf702).
     *
     * `persist` decides whether the terminal lives inside tmux at all, and
     * `autoApprove` is baked into the tmux session NAME. A restore that does
     * not know them puts the tab back outside tmux, orphaning the session that
     * survived — or looks for the "ask" variant of a session created as "auto"
     * and finds nothing.
     *
     * `=== true` rather than truthy: these reach a session name and a spawn
     * decision, and the string "false" is truthy.
     */
    persist: persist === true,
    autoApprove: autoApprove === true,
    openedAt: new Date().toISOString(),
  });
  io.emit('items_updated');
  res.status(201).json(session);
}));

app.delete("/terminal-sessions/:id", asyncHandler(async (req: any, res: any) => {
  // Closing a tab is the user saying they are done with it. Restoring it on
  // the next launch would be the app arguing.
  await storage.forgetTerminalSession(req.params.id);
  io.emit('items_updated');
  res.status(204).end();
}));

/**
 * Leaving the hub (GH-294, T3): the hub's Airlock row is copied to local and
 * dropped, so the org's protection stays in force and becomes editable here.
 * Never throws: a failure is logged, and the hub row - still in force - stays.
 */
async function releaseHubAirlockOnLeave(): Promise<void> {
  try {
    const out = await releaseHubAirlockPolicy({ storage });
    if (out.released) {
      console.log('[AIRLOCK] Left the hub: its Airlock policy is now this installation\'s local policy.');
      io.emit('airlock_policy_changed', { source: 'local' });
    }
  } catch (e) {
    console.error('[AIRLOCK] Could not keep the hub policy on leaving the hub:', (e as Error).message);
  }
}

// GH-294 TEL-1: the sandbox proxy's reports carry their own token
// (~/.agenfk/airlock/report-token), checked and made here when missing or
// unsafe. Unreadable inside the sandbox, unlike verify-token. The route reads
// the file per request, so a token that cannot be made means reports are refused.
try {
  ensureAirlockReportToken();
} catch (e) {
  console.warn(`[SERVER_START] Warning: could not check or create ~/.agenfk/airlock/report-token (${(e as Error).message}); Airlock proxy decisions will not be accepted.`);
}

// Airlock (GH-294): the policy, its authority and the one evaluator. Not under
// /settings: PUT /settings is unauthenticated and has no notion of the hub
// owning a value (AFK_ARCHITECTURE.md). A hub-joined installation cannot write
// it locally; a standalone one always can (no passkeys, 2026-10-27).
registerAirlockRoutes(app, {
  storage: () => storage,
  hubJoined: () => hubClient.isEnabled,
  // Never fails a request; answers whether the event was queued (false when it was not).
  recordHubEvent: (event) => recordHubEvent(event as RecordEventInput).catch(() => false),
  emit: (event, payload) => io.emit(event, payload),
  activeWork: (sessionId) => readActiveWorkForSession(sessionId),
  projectRepoOf: airlockProjectRepo,
  datasetEnabled: () => hubClient.isEnabled && airlockDatasetEnabled(),
  datasetScope: () => currentAirlockGeneration(),
  // Lasting, unlike the generation: an approval's dataset rows are kept linked under it across a restart (BUG 9ff092e9).
  datasetLinkScope: () => (hubClient.isEnabled && hubClient.hubConfig ? airlockAuthorityOf(hubClient.hubConfig) : null),
  reportToken: airlockReportTokenReader(),
  refreshFromHub: async () => {
    if (!hubClient.isEnabled || !hubClient.hubConfig) return;
    await runAirlockSync({
      storage,
      hubConfig: hubClient.hubConfig,
      fetchImpl: hubFetch,
      emit: (event, payload) => io.emit(event, payload),
      activeHubConfig: () => hubClient.hubConfig,
    });
  },
});

app.get("/settings", asyncHandler(async (_req: any, res: any) => {
  // Always 200 with the defaults. A fresh install has nothing stored, and a
  // 404 would push every caller into inventing its own idea of the default.
  res.json(await storage.getSettings());
}));

/**
 * f8d0a752: the server-wide limit on concurrent suite runs. Read synchronously
 * whenever a slot is taken or freed, so it is cached here: loaded with the
 * storage, refreshed on every settings write.
 */
let suiteRunSetting = 0;
const suiteSlots = new SuiteSlots(() => suiteRunLimit(os.cpus().length, suiteRunSetting));
/**
 * 7ddeaf7c: a project with exclusiveSuite runs one suite at a time - its own
 * line, taken BEFORE the server-wide slot, so a run waiting for its project
 * holds no server slot and other projects are not held back by it. EVERY run
 * of a project takes its line (unlimited while the setting is off), so turning
 * the setting on counts the runs already going. Each wait is reported with the
 * line that names the setting it waits on.
 */
const projectSuiteSlots = new Map<string, SuiteSlots>();
const projectExclusive = new Map<string, boolean>();
/** Runs of each project actually going (both slots held), for the re-check after a server slot. */
const projectRunning = new Map<string, number>();
const projectSlotsFor = (projectId: string): SuiteSlots => {
  let slots = projectSuiteSlots.get(projectId);
  if (!slots) projectSuiteSlots.set(projectId, slots = new SuiteSlots(() => (projectExclusive.get(projectId) ? 1 : Number.MAX_SAFE_INTEGER)));
  return slots;
};
/**
 * A change of the setting bumps this, so a project read that was in flight
 * across the change cannot write its stale value over it (#264).
 */
const projectExclusiveVersion = new Map<string, number>();
/** A project's setting changed: the line applies it at once (a run waiting when it is turned off starts). */
function noteProjectExclusive(projectId: string, exclusive: boolean): void {
  projectExclusiveVersion.set(projectId, (projectExclusiveVersion.get(projectId) ?? 0) + 1);
  projectExclusive.set(projectId, exclusive);
  projectSuiteSlots.get(projectId)?.recheck();
}
/** Read the setting from storage - kept only if no change landed while the read was in flight. */
async function refreshProjectExclusive(projectId: string): Promise<void> {
  const before = projectExclusiveVersion.get(projectId) ?? 0;
  const project: any = await storage.getProject(projectId);
  if ((projectExclusiveVersion.get(projectId) ?? 0) === before) projectExclusive.set(projectId, project?.exclusiveSuite === true);
}
/**
 * The cards with a suite run in flight, queued for a slot or running, by how
 * many each has (GH-288): `agenfk db vacuum` holds the database for its whole
 * duration, so it waits for none of them and is refused while any is here.
 */
const suiteRunsInFlight = new Map<string, number>();
export function cardsWithSuiteRunsInFlight(): string[] { return [...suiteRunsInFlight.keys()]; }

export async function acquireSuiteRun(projectId: string | undefined, onWait: (w: SuiteWait, line: string) => void, itemId?: string): Promise<() => void> {
  if (!itemId) return acquireSuiteSlots(projectId, onWait);
  suiteRunsInFlight.set(itemId, (suiteRunsInFlight.get(itemId) ?? 0) + 1);
  let counted = true;
  const uncount = () => {
    if (!counted) return;
    counted = false;
    const n = (suiteRunsInFlight.get(itemId) ?? 1) - 1;
    if (n > 0) suiteRunsInFlight.set(itemId, n); else suiteRunsInFlight.delete(itemId);
  };
  let release: () => void;
  try { release = await acquireSuiteSlots(projectId, onWait); }
  catch (e) { uncount(); throw e; }
  return () => { uncount(); release(); };
}

async function acquireSuiteSlots(projectId: string | undefined, onWait: (w: SuiteWait, line: string) => void): Promise<() => void> {
  if (!projectId) return suiteSlots.acquire(w => onWait(w, waitingLine(w)));
  await refreshProjectExclusive(projectId);
  for (;;) {
    const releaseProject = await projectSlotsFor(projectId).acquire(w => onWait(w, projectWaitingLine(w)));
    let releaseServer: () => void;
    try { releaseServer = await suiteSlots.acquire(w => onWait(w, waitingLine(w))); }
    catch (e) { releaseProject(); throw e; }
    /*
     * Admitted to the project's line while it was unlimited, then the setting
     * was turned on while this waited for a server slot: another run of the
     * project may be going. Both slots go back and it queues again, now
     * behind that run (review of 7ddeaf7c).
     *
     * Read again here, the read at the top may be old - and neither read can
     * overwrite a change that landed while it was in flight (#264). The
     * decision below is synchronous, after the last await.
     */
    try { await refreshProjectExclusive(projectId); }
    catch (e) { releaseServer(); releaseProject(); throw e; }
    if (projectExclusive.get(projectId) && (projectRunning.get(projectId) ?? 0) > 0) {
      releaseServer();
      releaseProject();
      continue;
    }
    projectRunning.set(projectId, (projectRunning.get(projectId) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      projectRunning.set(projectId, (projectRunning.get(projectId) ?? 1) - 1);
      releaseServer();
      releaseProject();
    };
  }
}
async function loadSuiteRunSetting(): Promise<void> {
  try { suiteRunSetting = (await storage.getSettings()).maxConcurrentSuiteRuns ?? 0; } catch { /* automatic */ }
}

/** 7b640e64: what the machine makes of the suite-run setting, for the Settings screen. */
app.get("/settings/runtime", (_req: any, res: any) => {
  const cpus = os.cpus().length;
  res.json({ cpus, automaticSuiteRuns: suiteRunLimit(cpus, 0), suiteRunLimit: suiteRunLimit(cpus, suiteRunSetting) });
});

app.put("/settings", asyncHandler(async (req: any, res: any) => {
  const body = req.body || {};
  const allowed = Object.keys(DEFAULT_APP_SETTINGS);
  const unknown = Object.keys(body).filter(k => !allowed.includes(k));
  if (unknown.length > 0) {
    // Refused rather than ignored. Silently dropping a key means a typo writes
    // a setting nothing ever reads back, and the user is left believing they
    // changed something. Naming the key is what makes it fixable.
    return res.status(400).json({
      error: `Unknown setting(s): ${unknown.join(", ")}. Known: ${allowed.join(", ")}`,
    });
  }
  const patch: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!(key in body)) continue;
    // Type-checked, never coerced: 'false' is a truthy string, and coercing it
    // would switch a feature ON for a client trying to switch it off.
    if (typeof body[key] !== typeof (DEFAULT_APP_SETTINGS as any)[key]) {
      return res.status(400).json({
        error: `Setting "${key}" must be ${typeof (DEFAULT_APP_SETTINGS as any)[key]}, got ${typeof body[key]}`,
      });
    }
    /*
     * And for a setting with a fixed set of values, that the value is one of
     * them. `typeof` alone is blind here: 'always' and 'whenever' are both
     * strings, so without this the second is accepted, stored, read back, and
     * then falls through every `=== 'always'` comparison in the UI to behave as
     * the other option. A choice the user made that quietly means something
     * else is worse than a rejected write.
     *
     * Checked for EVERY key before anything is written, so a rejected request
     * cannot land the valid half of the batch — the storage write is one
     * transaction, but the validation has to be too.
     */
    if (!isLegalSettingValue(key as keyof AppSettings, body[key])) {
      return res.status(400).json({
        error: `Setting "${key}" cannot be ${JSON.stringify(body[key])}.`,
      });
    }
    patch[key] = body[key];
  }
  if (Object.keys(patch).length === 0) {
    return res.status(400).json({ error: `Provide at least one of: ${allowed.join(", ")}` });
  }
  const settled = await storage.updateSettings(patch);
  suiteRunSetting = settled.maxConcurrentSuiteRuns ?? 0;
  suiteSlots.recheck();
  // The whole settled state, so a caller never has to re-read to find out what
  // it now has.
  io.emit("settings_updated", settled);
  res.json(settled);
}));

app.get("/projects/:id", asyncHandler(async (req: any, res: any) => {
  const project = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  res.json(withDeclaredTestReport(project as any));
}));

app.put("/projects/:id", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  // Allowlist the mutable fields. Passing req.body straight through let an
  // unauthenticated caller overwrite verifyCommand (a shell string later run
  // by validate_progress), projectRoot (its cwd) and flowId — mass assignment
  // → RCE. verifyCommand has its own internal-only endpoint below; flowId has
  // POST /projects/:id/flow. (Security: bug e60e20aa.)
  // autoWorktree joins the allowlist because it is a boolean preference with
  // no execution semantics: the worst a caller can do is turn worktree
  // creation on or off. projectRoot and verifyCommand stay out — those are a
  // cwd and a shell string.
  // 7ddeaf7c: verifyAtScope and exclusiveSuite join it on the same grounds - a
  // choice between two values and a switch, neither of which runs anything.
  const updates: Partial<{ name: string; description: string; autoWorktree: boolean; verifyAtScope: 'worktree' | 'project' | undefined; exclusiveSuite: boolean }> = {};
  if (typeof req.body?.name === 'string') updates.name = req.body.name;
  if (typeof req.body?.description === 'string') updates.description = req.body.description;
  if (typeof req.body?.autoWorktree === 'boolean') updates.autoWorktree = req.body.autoWorktree;
  if (req.body && 'verifyAtScope' in req.body) {
    const scopeProblem = verifyAtScopeError(req.body.verifyAtScope);
    if (scopeProblem) return res.status(400).json({ error: scopeProblem });
    // null clears the project's own value: the flow's applies again.
    updates.verifyAtScope = req.body.verifyAtScope ?? undefined;
  }
  if (req.body?.exclusiveSuite !== undefined) {
    if (typeof req.body.exclusiveSuite !== 'boolean') return res.status(400).json({ error: 'exclusiveSuite must be true or false.' });
    updates.exclusiveSuite = req.body.exclusiveSuite;
  }
  // tmuxByDefault deliberately does NOT belong here. It was project-scoped for
  // one commit; the decision changed to installation-wide, and it now lives at
  // PUT /settings. Accepting it in both places would give one preference two
  // sources of truth, so whichever the UI read, the other would silently
  // disagree — worse than either home alone.
  if (Object.keys(updates).length === 0) {
    return res.status(400).json({ error: "Provide at least one of: name, description, autoWorktree, verifyAtScope, exclusiveSuite. (verifyCommand: PUT /projects/:id/verify-command; flowId: POST /projects/:id/flow)" });
  }
  try {
    const updated = await storage.updateProject(req.params.id, updates);
    if (typeof updates.exclusiveSuite === 'boolean') noteProjectExclusive(req.params.id, updates.exclusiveSuite);
    io.emit('items_updated');
    res.json(updated);
  } catch (error) {
    res.status(404).json({ error: "Project not found" });
  }
}));

// verifyCommand is a shell string executed by validate_progress on the final
// step, so setting it is privileged. Gate it with the install-time secret like
// /backup — only a local trusted caller (the CLI, which reads
// ~/.agenfk/verify-token) may set it, never a browser or LAN peer. (bug e60e20aa.)
app.put("/projects/:id/verify-command", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { verifyCommand } = req.body ?? {};
  if (typeof verifyCommand !== 'string') {
    return res.status(400).json({ error: "verifyCommand (string) required" });
  }
  try {
    const before: any = await storage.getProject(req.params.id);
    // RFC-002: while the hub owns this repository's command, it is the record
    // the org holds, not the local row. The same command is still accepted
    // (idempotent); a different one is refused and nothing is written.
    const hubOwned = hubVerifyCommandOf(before);
    if (hubOwned && hubOwned !== verifyCommand) {
      return res.status(409).json({
        error: "HUB_OWNS_VERIFY_COMMAND",
        message: `This repository's verify command is set on the hub (revision ${before.hubRepoSettings.revision}): \`${hubOwned}\`. An org admin changes it on the hub's Repositories page.`,
      });
    }
    const previous = before?.verifyCommand as string | undefined;
    const changed = !!before && previous !== verifyCommand;
    // Kept on the project as well as on cards: with no card in flight, a card
    // note alone would leave no trace of the change at all.
    const updated = await storage.updateProject(req.params.id, {
      verifyCommand,
      ...(changed ? { verifyCommandChanges: [...(before.verifyCommandChanges ?? []), { from: previous ?? null, to: verifyCommand, at: new Date().toISOString() }] } : {}),
    } as any);
    /*
     * CGLAB-378: the final step runs this command and nothing else, so
     * changing it changes what every card in flight will be held to. Anyone
     * holding the internal token can change it - swapping in `true` is the
     * obvious cheat - so the change is written on each of those cards, where
     * the people reading the board will see it.
     */
    if (changed) {
      const shown = (c?: string) => (c ? `\`${c}\`` : '(none)');
      await noteGateChangeOnCards(before, 'Project verify command changed', `From ${shown(previous)} to ${shown(verifyCommand)}. This card's final step now runs the new command.`);
    }
    io.emit('items_updated');
    res.json(updated);
  } catch (error) {
    res.status(404).json({ error: "Project not found" });
  }
}));

/**
 * Write a note on every card of `project` that is in flight: in an active
 * working step, or parked on PAUSED/BLOCKED (pausing is the obvious way to
 * dodge a note). Used for changes to the settings that decide what a gate
 * checks (CGLAB-378, CGLAB-379).
 */
async function noteGateChangeOnCards(project: any, heading: string, body: string): Promise<void> {
  const flow = getActiveFlow(project.flowId, await storage.listFlows());
  const items: any[] = await storage.listItems({ projectId: project.id, limit: 1_000_000 } as any);
  const active = new Set(getActiveStepItems(items as any, flow as any).map((i: any) => i.id));
  for (const it of items.filter(i => active.has(i.id) || i.status === Status.PAUSED || i.status === Status.BLOCKED)) {
    await noteOnItem(it.id, `### ${heading}\n\n${body}`);
  }
}

/**
 * #260: the verify command a repository declares changes with a pull, not with
 * `update-project`, and it runs without anybody approving it - so a change of it
 * is written where the people reading the board will see it, exactly as a change
 * of the stored command is (CGLAB-378). The first command seen is recorded
 * silently: it is where the project starts, not a change.
 *
 * Observed at the start of EVERY verify, on any step (review of #260): an
 * intermediate capture runs the declared command too, so a change seen only
 * there must not go unrecorded. ONE observation at a time per project, each
 * re-reading the project inside: two verifies racing would otherwise both
 * announce the same change, or write back a history missing the other's entry.
 */
const declaredObservations = new Map<string, Promise<void>>();
export function observeDeclaredVerifyCommand(projectId: string, selected?: string | null): Promise<void> {
  const previous = declaredObservations.get(projectId) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(() => recordDeclaredVerifyCommand(projectId, selected));
  declaredObservations.set(projectId, next);
  void next.finally(() => { if (declaredObservations.get(projectId) === next) declaredObservations.delete(projectId); }).catch(() => undefined);
  return next;
}

/**
 * `selected`, when given, is the exact string a capture or a close is about to
 * run: recorded as it will run, never re-read, so a pull landing while a long
 * capture ran cannot run one command and record another (review of #260).
 */
async function recordDeclaredVerifyCommand(projectId: string, selected?: string | null): Promise<void> {
  const project: any = await storage.getProject(projectId);
  if (!project?.projectRoot) return;
  const raw = selected !== undefined ? selected : readDeclaredSettings(project.projectRoot).settings.verifyCommand;
  const declared = typeof raw === 'string' ? raw : null;
  const seen = Object.prototype.hasOwnProperty.call(project, 'declaredVerifyCommand');
  const previous: string | null = seen ? (project.declaredVerifyCommand ?? null) : null;
  if (seen && previous === declared) return;
  await storage.updateProject(project.id, {
    declaredVerifyCommand: declared,
    ...(seen ? { verifyCommandChanges: [...(project.verifyCommandChanges ?? []), { from: previous, to: declared, at: new Date().toISOString(), source: 'file' }] } : {}),
  } as any);
  if (!seen) return;
  const shown = (c?: string | null) => (c ? `\`${c}\`` : '(none)');
  await noteGateChangeOnCards(project, 'Repository verify command changed', `\`.agenfk/project.json\` now declares ${shown(declared)} (was ${shown(previous)}). This card's final step runs the new command.`);
}

// ── Test reports and step records (CGLAB-379) ────────────────────────────────

const TEST_REPORT_FORMATS = new Set(['vitest-json', 'junit-xml']);
type TestReportSetting = { format: string; command: string; reportPath: string | string[]; surface?: string[]; reuseIgnore?: string[]; relatedCommand?: string; sandbox?: boolean; relatedExtensions?: string[] };
/**
 * d26832d6 #6: a project may write several reports (a pytest suite and a
 * vitest suite, each its own JUnit file); they are read as one. A single path
 * is the common case and stays a string.
 */
const reportPathsOf = (setting: { reportPath?: unknown } | null | undefined): string[] =>
  Array.isArray(setting?.reportPath) ? (setting!.reportPath as unknown[]).filter((p): p is string => typeof p === 'string' && p.length > 0)
    : typeof setting?.reportPath === 'string' && setting.reportPath ? [setting.reportPath] : [];

/**
 * How the server gets per-test results for a project: a command that writes a
 * report, where it writes it, and in which format. A shell string the server
 * runs, so it is set behind the internal token like verifyCommand, and every
 * change is recorded on the project and on the cards in flight.
 */
app.put("/projects/:id/test-report", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const body = req.body ?? {};
  let next: TestReportSetting | null;
  if (Object.prototype.hasOwnProperty.call(body, 'testReport') && body.testReport === null) {
    next = null;
  } else {
    const { format, command, reportPath, surface, reuseIgnore, relatedCommand, sandbox, relatedExtensions } = body;
    const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
    const ext = (v: unknown) => typeof v === 'string' && /^\.?[a-z0-9]+$/i.test(v.trim());
    const paths = Array.isArray(reportPath) ? reportPath : [reportPath];
    if (!TEST_REPORT_FORMATS.has(format) || !text(command) || !paths.length || !paths.every(text)) {
      return res.status(400).json({ error: `testReport needs format (${[...TEST_REPORT_FORMATS].join(' | ')}), command and reportPath, or { "testReport": null } to clear it.` });
    }
    if (surface !== undefined && !(Array.isArray(surface) && surface.every(text))) {
      return res.status(400).json({ error: 'testReport.surface must be an array of paths (files or directories) relative to the tree: helpers, fixtures and setup files the tests depend on.' });
    }
    // 32045202: the globs capture reuse leaves out; [] leaves out nothing.
    if (reuseIgnore !== undefined && !(Array.isArray(reuseIgnore) && reuseIgnore.every(text))) {
      return res.status(400).json({ error: 'testReport.reuseIgnore must be a list of globs relative to the tree (e.g. ["docs/**", "**/*.md"]), or [] to leave nothing out.' });
    }
    // a36047ea: the related-tests template must say where the changed files go.
    if (relatedCommand !== undefined && !(text(relatedCommand) && String(relatedCommand).includes('{files}'))) {
      return res.status(400).json({ error: 'testReport.relatedCommand must be the runner\'s related-tests command with {files} where the changed files go, e.g. "npx vitest related --run {files}".' });
    }
    // GH-438: declarative Airlock sandboxing around the (optionally narrowed) test command.
    if (sandbox !== undefined && typeof sandbox !== 'boolean') {
      return res.status(400).json({ error: 'testReport.sandbox must be a boolean (true to wrap the test command in agenfk airlock exec at execution time).' });
    }
    if (relatedExtensions !== undefined && !(Array.isArray(relatedExtensions) && relatedExtensions.length > 0 && relatedExtensions.every(ext))) {
      return res.status(400).json({ error: 'testReport.relatedExtensions must be a non-empty array of file extensions (e.g. [".py", ".ts"]).' });
    }
    const normalizedRelatedExtensions = relatedExtensions !== undefined
      ? Array.from(new Set((relatedExtensions as string[]).map(e => { const s = e.trim().toLowerCase(); return s.startsWith('.') ? s : `.${s}`; })))
      : undefined;
    next = { format, command, reportPath: paths.length === 1 ? paths[0] : paths, ...(surface !== undefined ? { surface } : {}), ...(reuseIgnore !== undefined ? { reuseIgnore } : {}), ...(relatedCommand !== undefined ? { relatedCommand } : {}), ...(sandbox ? { sandbox: true } : {}), ...(normalizedRelatedExtensions !== undefined ? { relatedExtensions: normalizedRelatedExtensions } : {}) };
  }
  const before: any = await storage.getProject(req.params.id);
  if (!before) return res.status(404).json({ error: "Project not found" });
  const previous: TestReportSetting | null = before.testReport ?? null;
  const changed = JSON.stringify(previous) !== JSON.stringify(next);
  const updated = await storage.updateProject(req.params.id, {
    testReport: next ?? undefined,
    ...(changed ? { testReportChanges: [...(before.testReportChanges ?? []), { from: previous, to: next, at: new Date().toISOString() }] } : {}),
  } as any);
  if (changed) {
    const shown = (t: TestReportSetting | null) => (t ? `${t.format} from \`${t.command}\` (${reportPathsOf(t).join(', ')})${t.surface?.length ? `, test paths ${t.surface.join(', ')}` : ''}${t.sandbox ? ', sandboxed (airlock exec)' : ''}` : '(none)');
    await noteGateChangeOnCards(before, 'Project test report changed', `From ${shown(previous)} to ${shown(next)}. Checks that read per-test results now use it.`);
  }
  io.emit('items_updated');
  // d26832d6 #5: said when the report is set, not three steps later. agenfk's
  // own checks leave the report (and a directory holding only it) alone; git
  // does not, and a person reading `git status` sees it every run.
  const root = (before as any).projectRoot;
  const unignored = next && root ? reportPathsOf(next).filter(p => spawnSync('git', ['-C', root, 'check-ignore', '-q', p], { stdio: 'ignore', timeout: 5000, windowsHide: true }).status === 1) : [];
  res.json(unignored.length ? { ...updated, warning: `${unignored.join(', ')} ${unignored.length === 1 ? 'is' : 'are'} not ignored by git. agenfk's checks leave the report alone, but git status will show it after every run: add ${unignored.length === 1 ? 'it' : 'them'} (or the directory) to .gitignore.` } : updated);
}));

/**
 * CGLAB-382 — human gates. An approval is a person's go-ahead for the card's
 * current step; an override is their pass of ONE check that blocked the card's
 * last verify, with a written reason. Both are made on the board: a request
 * without the board header, or carrying the agent's internal token, is
 * refused. The header is forgeable by any same-user process until CGLAB-383
 * gives approvals an authority the agent cannot reach.
 *
 * Both are server-written step records of the current step, so PUT cannot
 * forge one, and a rollback over the step drops them like the step's other
 * records: a card that comes back needs a fresh go-ahead.
 */
/** A card's approvals of one step, as the board recorded them. */
const approvalsAt = (card: any, step: string) => (card?.stepRecords ?? [])
  .filter((r: any) => r?.kind === 'approval' && r.step === step)
  .map((r: any) => ({ by: String(r.by ?? 'board'), at: String(r.at), ...(r.note ? { note: String(r.note) } : {}), ...(r.authority ? { authority: String(r.authority) } : {}) }));

/**
 * Approvals of the same step on a card's ancestors, nearest first - only those
 * that covered this card when they were given (CGLAB-383 review): a card moved
 * under an approved one later is not approved with it.
 */
async function ancestorApprovals(card: any, step: string): Promise<Array<{ by: string; at: string; note?: string; authority?: string; from: string }>> {
  const out: Array<{ by: string; at: string; note?: string; authority?: string; from: string }> = [];
  let cur: any = card?.parentId ? await storage.getItem(card.parentId) : null;
  for (let depth = 0; cur && depth < 16; depth++) {
    const covering = (cur.stepRecords ?? []).filter((r: any) => r?.kind === 'approval' && r.step === step && Array.isArray(r.covers) && r.covers.includes(card.id));
    for (const a of approvalsAt({ stepRecords: covering }, step).reverse()) out.push({ ...a, from: cur.id });
    cur = cur.parentId ? await storage.getItem(cur.parentId) : null;
  }
  return out;
}

/** Would the card's human-approval check on this step pass? False when the step asks for one nobody gave. */
async function approvalSatisfied(card: any, steps: any[], step: string): Promise<boolean> {
  const check = resolveStepChecks(steps, step).find(c => c.id === 'human-approval' && c.applicable);
  if (!check) return true;
  const counts = (a: { authority?: string }) => check.params.signature !== 'passkey' || a.authority === 'passkey';
  if (approvalsAt(card, step).some(counts)) return true;
  return check.params.appliesTo !== 'every-card' && (await ancestorApprovals(card, step)).some(counts);
}

function refuseUnlessBoard(req: any, res: any): boolean {
  if (req.headers['x-agenfk-internal'] !== undefined || req.headers['x-agenfk-ui'] !== '1') {
    res.status(403).json({ error: 'Approvals and overrides are made by a person on the board (agenfk ui), never by an agent.' });
    return true;
  }
  return false;
}

/** The card, its active flow, and the step the request names, or the refusal already sent. */
async function gateTarget(req: any, res: any): Promise<{ item: any; flow: Flow } | null> {
  const item: any = await storage.getItem(req.params.id);
  if (!item) { res.status(404).json({ error: 'Item not found' }); return null; }
  const step = req.body?.step;
  if (step !== undefined && step !== item.status) {
    res.status(409).json({ error: `The card is on ${item.status}, not ${String(step)}: refresh the board and try again.` });
    return null;
  }
  const project: any = await storage.getProject(item.projectId);
  return { item, flow: getActiveFlow(project?.flowId, await storage.listFlows()) };
}

const gateText = (v: unknown, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/**
 * A card's history of its checks, approvals and overrides (4a428bb0): what the
 * board's Checks tab shows. A log, not live state - unlike step records, a
 * rollback never drops it - kept to the latest CHECK_HISTORY_MAX entries.
 * Server-written only: PUT /items/:id takes an allow-list without it.
 */
const CHECK_HISTORY_MAX = 100;
const withHistory = (fresh: any, entry: Record<string, unknown>) => [...(Array.isArray(fresh?.checkHistory) ? fresh.checkHistory : []), entry].slice(-CHECK_HISTORY_MAX);
const gateEntry = (rec: any) => ({
  kind: rec.kind, step: rec.step, at: rec.at, by: rec.by, authority: rec.authority,
  ...(rec.note ? { note: rec.note } : {}), ...(rec.check ? { check: rec.check, reason: rec.reason } : {}),
});

async function appendGateRecord(item: any, rec: any, comment: string) {
  const fresh: any = await storage.getItem(item.id);
  await storage.updateItem(item.id, {
    stepRecords: [...(fresh?.stepRecords ?? []), rec],
    checkHistory: withHistory(fresh, gateEntry(rec)),
    comments: [...(fresh?.comments ?? []), { id: uuidv4(), author: 'Board', content: comment, timestamp: new Date(), step: item.status }],
  } as any);
  io.emit('items_updated');
}

/**
 * What the board shows for the card's current step: whether it waits for a
 * go-ahead, the approvals and overrides given on it, and the last verify's
 * checks - only when they were run on THIS step, so a previous step's results
 * never pose as the current one's.
 */
/*
 * CGLAB-383 — passkeys on the board. Once one is enrolled, approvals and
 * overrides need an assertion over a challenge bound to the act; the board
 * header alone no longer suffices. The first passkey is trust-on-first-use
 * (announced as a hub event); adding or removing one needs an assertion from
 * a passkey already enrolled.
 */
/**
 * Where the board runs, and so the only origins a passkey signature is
 * accepted from (CGLAB-383 review): the server itself when it serves the UI
 * (the desktop app, reached on localhost), else the UI's own port.
 */
function boardOrigins(): string[] {
  const env = process.env.AGENFK_BOARD_ORIGINS;
  if (env) return env.split(',').map(s => s.trim()).filter(Boolean);
  if (servedUiDir) return boundPort ? [`http://localhost:${boundPort}`] : [];
  return [`http://localhost:${process.env.VITE_PORT || 5173}`];
}

app.get("/webauthn/status", (_req: any, res: any) => {
  const creds = passkeys.loadCredentials();
  res.json({ enrolled: creds.length > 0, rpId: passkeys.RP_ID, credentials: creds.map(c => ({ id: c.id, createdAt: c.createdAt ?? null })) });
});

app.post("/webauthn/challenge", (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const b = req.body ?? {};
  if (!passkeys.isPurpose(b.purpose)) return res.status(400).json({ error: 'purpose must be one of enroll, add-passkey, remove, approval, override' });
  const act: passkeys.Act = {
    purpose: b.purpose,
    ...(typeof b.itemId === 'string' ? { itemId: b.itemId } : {}),
    ...(typeof b.step === 'string' ? { step: b.step } : {}),
    ...(gateText(b.note) ? { note: gateText(b.note) } : {}),
    ...(typeof b.checkId === 'string' ? { checkId: b.checkId } : {}),
    ...(gateText(b.reason) ? { reason: gateText(b.reason) } : {}),
    ...(typeof b.credentialId === 'string' ? { credentialId: b.credentialId } : {}),
    ...(typeof b.publicKey === 'string' ? { publicKey: b.publicKey } : {}),
  };
  const creds = passkeys.loadCredentials();
  res.json({ challenge: passkeys.issueChallenge(act), rpId: passkeys.RP_ID, allowCredentials: creds.map(c => c.id) });
});

app.post("/webauthn/credentials", limitExpensive, (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const reg = req.body?.registration;
  let cred: ReturnType<typeof passkeys.verifyRegistration>;
  try {
    if (!passkeys.consumeChallenge(passkeys.challengeOf(reg?.clientDataJSON), { purpose: 'enroll' })) throw new Error('the enrollment challenge is unknown, used or expired: start again');
    cred = passkeys.verifyRegistration(reg, passkeys.challengeOf(reg.clientDataJSON)!, boardOrigins());
  } catch (e: any) { return res.status(400).json({ error: e?.message ?? String(e) }); }
  const creds = passkeys.loadCredentials();
  if (creds.some(c => c.id === cred.id)) return res.status(409).json({ error: 'This passkey is already enrolled.' });
  if (creds.length) {
    try { passkeys.authorise(req.body?.assertion, { purpose: 'add-passkey', credentialId: cred.id, publicKey: cred.publicKey }, boardOrigins()); } catch (e: any) {
      return res.status(401).json({ error: `Adding a passkey needs a signature from one already enrolled: ${e?.message ?? e}` });
    }
  }
  const stored = { ...cred, signCount: 0, createdAt: new Date().toISOString() };
  passkeys.saveCredentials([...passkeys.loadCredentials(), stored]);
  recordHubEvent({ type: 'passkey.enrolled', payload: { credentialId: cred.id, first: creds.length === 0 } });
  res.status(201).json({ id: stored.id, createdAt: stored.createdAt });
});

app.delete("/webauthn/credentials/:credId", limitExpensive, (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const id = req.params.credId;
  if (!passkeys.loadCredentials().some(c => c.id === id)) return res.status(404).json({ error: 'No such passkey.' });
  try { passkeys.authorise(req.body?.assertion, { purpose: 'remove', credentialId: id }, boardOrigins()); } catch (e: any) {
    return res.status(401).json({ error: `Removing a passkey needs a signature from an enrolled one: ${e?.message ?? e}` });
  }
  passkeys.saveCredentials(passkeys.loadCredentials().filter(c => c.id !== id));
  recordHubEvent({ type: 'passkey.removed', payload: { credentialId: id } });
  res.json({ removed: id });
});

/**
 * The authority behind a human gate. A step whose human-approval check asks
 * for `signature: passkey` needs an assertion for exactly this act, and so do
 * overrides on that step; elsewhere the board's word is recorded as
 * 'unverified' (an assertion offered anyway is still checked).
 */
const stepWantsPasskey = (flow: Flow, step: string) =>
  resolveStepChecks(flow.steps, step).some(c => c.id === 'human-approval' && c.applicable && c.params.signature === 'passkey');

function gateAuthority(req: any, res: any, act: passkeys.Act, required: boolean): { authority: 'passkey'; credentialId: string } | { authority: 'unverified' } | null {
  if (required && !passkeys.loadCredentials().length) {
    res.status(401).json({ error: 'Passkey required: this step asks for approvals signed with a passkey, and none is enrolled on this board yet. Enroll one on the board first.' });
    return null;
  }
  // Not asked for and not offered: the board's word, recorded as such.
  if (!required && !req.body?.assertion) return { authority: 'unverified' };
  try {
    const cred = passkeys.authorise(req.body?.assertion, act, boardOrigins());
    return { authority: 'passkey', credentialId: cred.id };
  } catch (e: any) {
    res.status(401).json({ error: `Passkey required: ${e?.message ?? e}` });
    return null;
  }
}

app.get("/items/:id/gates", asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const project: any = await storage.getProject(item.projectId);
  const flow = getActiveFlow(project?.flowId, await storage.listFlows());
  const here = (item.stepRecords ?? []).filter((r: any) => r?.step === item.status);
  const overrides: Record<string, any> = {};
  for (const r of here) if (r.kind === 'override' && typeof r.check === 'string') overrides[r.check] = { id: r.id, by: r.by, at: r.at, reason: r.reason };
  const approval = resolveStepChecks(flow.steps, item.status).find(c => c.id === 'human-approval' && c.applicable);
  // A go-ahead given at a parent covers its children, unless the step asks every card for its own.
  const inherited = approval && approval.params.appliesTo !== 'every-card' ? await ancestorApprovals(item, item.status) : [];
  res.json({
    step: item.status,
    approvalRequired: !!approval,
    passkeyRequired: stepWantsPasskey(flow, item.status),
    // On a step that asks for a passkey only signed approvals count, so only they show.
    approvals: [
      ...here.filter((r: any) => r.kind === 'approval').map((r: any) => ({ id: r.id, by: r.by, at: r.at, ...(r.note ? { note: r.note } : {}), ...(r.authority ? { authority: r.authority } : {}) })),
      ...inherited,
    ].filter(a => !stepWantsPasskey(flow, item.status) || a.authority === 'passkey'),
    overrides,
    lastChecks: item.lastChecks?.step === item.status ? item.lastChecks : null,
    // C3b: which commands are approved here (hash and when), so a verify waiting
    // on ONE command wakes for that command, not for any approval in the project.
    commandApprovals: (Array.isArray(project?.commandApprovals) ? project.commandApprovals : [])
      .map((a: any) => ({ hash: String(a?.hash ?? ''), at: String(a?.at ?? '') })).filter((a: any) => a.hash),
    // CGLAB-428: what the org's hub switched off on this step, which verify will not run.
    disabledChecks: disabledChecksOf(flow.steps, item.status),
  });
}));

/** CGLAB-428: the checks leaving `step` would run but the org's hub switched off. */
function disabledChecksOf(steps: any[], step: string): Array<{ id: string; source: string }> {
  return disabledStepChecks(steps, step).map(c => ({ id: c.id, source: c.source }));
}

/** CGLAB-428: the checks each card of the tree left a step with switched off by the hub, for the PR. */
app.get("/items/:id/disabled-checks", asyncHandler(async (req: any, res: any) => {
  const root: any = await storage.getItem(req.params.id);
  if (!root) return res.status(404).json({ error: 'Item not found' });
  const rows: any[] = [];
  const queue = [root];
  for (let seen = 0; queue.length && seen < 5000; seen++) {
    const card = queue.shift();
    // The LAST exit per step: a step left again after a rollback supersedes the earlier one.
    const latest = new Map<string, any[]>();
    for (const r of card.stepRecords ?? []) {
      if (r?.kind !== 'exit') continue;
      latest.set(String(r.step), (Array.isArray(r.disabled) ? r.disabled : []).map((d: any) => ({
        itemId: card.id, title: card.title, step: r.step, check: String(d?.id ?? ''), source: String(d?.source ?? ''), at: r.at,
      })));
    }
    for (const list of latest.values()) rows.push(...list);
    queue.push(...((await storage.listItems({ parentId: card.id } as any)) as any[]));
  }
  res.json(rows);
}));

/** Every approval and override on a card and its descendants, for the PR body (CGLAB-382). */
app.get("/items/:id/gate-events", asyncHandler(async (req: any, res: any) => {
  const root: any = await storage.getItem(req.params.id);
  if (!root) return res.status(404).json({ error: 'Item not found' });
  const events: any[] = [];
  const queue = [root];
  for (let seen = 0; queue.length && seen < 5000; seen++) {
    const card = queue.shift();
    for (const r of card.stepRecords ?? []) {
      if (r?.kind !== 'approval' && r?.kind !== 'override' && r?.kind !== 'manual-advance') continue;
      events.push({
        itemId: card.id, title: card.title, step: r.step, kind: r.kind, by: r.by, at: r.at, ...(r.to ? { to: r.to } : {}), ...(r.authority ? { authority: r.authority } : {}),
        ...(r.note ? { note: r.note } : {}), ...(r.check ? { check: r.check, reason: r.reason } : {}),
      });
    }
    queue.push(...((await storage.listItems({ parentId: card.id } as any)) as any[]));
  }
  res.json(events);
}));

/**
 * The custom checks a card tree passed its steps with, for the PR body (C3b).
 *
 * From each card's EXIT records: the results that let it leave a step, not
 * attempts that were refused. A command check names who approved its command
 * when the step asked for a person; an agent check is labelled as the agent's
 * word, because the server never checked it.
 */
app.get("/items/:id/custom-checks", asyncHandler(async (req: any, res: any) => {
  const root: any = await storage.getItem(req.params.id);
  if (!root) return res.status(404).json({ error: 'Item not found' });
  const rows: any[] = [];
  const queue = [root];
  for (let seen = 0; queue.length && seen < 5000; seen++) {
    const card = queue.shift();
    // The LAST exit per step and check: a step left again after a rollback supersedes the earlier result.
    const latest = new Map<string, any>();
    for (const r of card.stepRecords ?? []) {
      if (r?.kind !== 'exit' || !Array.isArray(r.checks)) continue;
      for (const c of r.checks) {
        const id = String(c?.id ?? '');
        const kind = id.startsWith('command-check:') ? 'command' : id.startsWith('agent-check:') ? 'agent' : null;
        if (!kind) continue;
        // What the check DID, from the facts stamped when it was judged - never from its wording.
        const m = c.meta ?? {};
        latest.set(`${r.step}\u0000${id}`, {
          itemId: card.id, title: card.title, step: r.step, check: id.slice(id.indexOf(':') + 1), kind,
          outcome: c.outcome, at: r.at,
          ...(kind === 'command' ? { ran: m.ran === true, ...(m.reusedFrom ? { reusedFrom: m.reusedFrom } : {}) } : { reported: m.reported === true }),
          ...(m.note ? { note: m.note } : {}),
          ...(typeof c.detail === 'string' ? { detail: c.detail } : {}),
          ...(m.approval ? { approval: m.approval } : {}),
          ...(c.overridden ? { overridden: { by: c.overridden.by, reason: c.overridden.reason } } : {}),
        });
      }
    }
    rows.push(...latest.values());
    queue.push(...((await storage.listItems({ parentId: card.id } as any)) as any[]));
  }
  res.json(rows);
}));

/** CGLAB-420: the failing warnings a card tree left its steps with, and their answers, for the PR. */
app.get("/items/:id/warnings", asyncHandler(async (req: any, res: any) => {
  const root: any = await storage.getItem(req.params.id);
  if (!root) return res.status(404).json({ error: 'Item not found' });
  res.json(await treeWarningsOf(root));
}));

/** CGLAB-609: resolve the revisions every stamped event names — not just the project's current flow, which is mutable. */
async function revisionsForHistories(histories: Array<any[] | undefined>): Promise<any[]> {
  const out: any[] = [];
  for (const flowId of flowIdsInHistories(histories as any)) {
    out.push(...(await storage.listFlowRevisions(flowId)));
  }
  return out;
}

/** CGLAB-609: flow adherence for one item — versioned events only. */
app.get("/items/:id/flow-adherence", asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  res.json(computeFlowAdherence(item.history, await revisionsForHistories([item.history])));
}));

/** CGLAB-609: flow adherence across a project's items — versioned events only. */
app.get("/projects/:id/flow-adherence", asyncHandler(async (req: any, res: any) => {
  const project: any = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  // History only: skip per-test-result hydration the score never reads.
  const items = await storage.listItems({ projectId: req.params.id, hydrate: false } as any);
  const revisions = await revisionsForHistories(items.map((it: any) => it.history));
  const perItem: Record<string, unknown> = {};
  const total = { judged: 0, compliant: 0, unresolved: 0, unstamped: 0 };
  for (const it of items) {
    const a = computeFlowAdherence((it as any).history, revisions);
    perItem[it.id] = a;
    total.judged += a.judged;
    total.compliant += a.compliant;
    total.unresolved += a.unresolved;
    total.unstamped += a.unstamped;
  }
  res.json({ ...total, score: total.judged ? total.compliant / total.judged : null, perItem });
}));

/** The card's check history, newest first (4a428bb0). */
app.get("/items/:id/check-history", asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  res.json([...(Array.isArray(item.checkHistory) ? item.checkHistory : [])].reverse());
}));

app.post("/items/:id/approvals", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const target = await gateTarget(req, res);
  if (!target) return;
  const { item, flow } = target;
  if (!resolveStepChecks(flow.steps, item.status).some(c => c.id === 'human-approval' && c.applicable)) {
    return res.status(400).json({ error: `Step ${item.status} does not ask for an approval.` });
  }
  const note = gateText(req.body?.note);
  const authority = gateAuthority(req, res, { purpose: 'approval', itemId: item.id, step: item.status, ...(note ? { note } : {}) }, stepWantsPasskey(flow, item.status));
  if (!authority) return;
  // The cards this go-ahead covers: the card and its descendants as they are now.
  const covers: string[] = [];
  const queue = [item.id];
  while (queue.length && covers.length < 5000) {
    const kids: any[] = (await storage.listItems({ parentId: queue.shift() } as any)) as any;
    for (const k of kids) { covers.push(k.id); queue.push(k.id); }
  }
  const rec = { id: uuidv4(), step: item.status, kind: 'approval', at: new Date().toISOString(), head: null, clean: false, by: 'board', ...authority, ...(note ? { note } : {}), covers };
  await appendGateRecord(item, rec, `### Step approved\n\n**Step**: ${item.status} — a person approved it on the board.${note ? `\n\n${note}` : ''}`);
  recordHubEvent({ type: 'step.approved', projectId: item.projectId, itemId: item.id, payload: { step: item.status, by: 'board' } });
  // beae41a0/2ec08b41: the person it was waiting on has answered - only once the approval is on record.
  if (awaitingPerson.delete(item.id)) notifyVerifyRuns();
  res.status(201).json(rec);
}));

app.post("/items/:id/overrides", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const checkId = req.body?.checkId;
  const reason = gateText(req.body?.reason);
  if (typeof checkId !== 'string' || !checkId) return res.status(400).json({ error: 'checkId is required: the check to pass.' });
  if (!reason) return res.status(400).json({ error: 'A reason is required: say why this check may be passed.' });
  const target = await gateTarget(req, res);
  if (!target) return;
  const { item, flow } = target;
  // The server's own entry hold is no flow check, but a person may pass it like one (5a8d22e6 review).
  if (checkId !== ENTRY_BASELINE && !resolveStepChecks(flow.steps, item.status).some(c => c.id === checkId)) {
    return res.status(400).json({ error: `Step ${item.status} does not run the check '${checkId}'.` });
  }
  const last = item.lastChecks;
  const blocked = last?.step === item.status ? (last.results ?? []).find((r: any) => r.id === checkId && r.blocking) : undefined;
  if (!blocked) {
    return res.status(409).json({ error: `'${checkId}' is not blocking this card on ${item.status}. Only a check that blocked the card's last verify can be overridden.` });
  }
  const authority = gateAuthority(req, res, { purpose: 'override', itemId: item.id, step: item.status, checkId, reason }, stepWantsPasskey(flow, item.status));
  if (!authority) return;
  const rec = { id: uuidv4(), step: item.status, kind: 'override', at: new Date().toISOString(), head: null, clean: false, by: 'board', ...authority, check: checkId, reason, detail: String(blocked.detail ?? '') };
  await appendGateRecord(item, rec, `### Check overridden\n\n**Step**: ${item.status}\n**Check**: ${checkId} — a person passed it on the board.\n\n**Reason**: ${reason}`);
  recordHubEvent({ type: 'check.overridden', projectId: item.projectId, itemId: item.id, payload: { step: item.status, check: checkId, reason, by: 'board' } });
  res.status(201).json(rec);
}));

/**
 * efcacdeb: a person's approval of a command check's exact argv for this
 * project, signed with a passkey on the board. The check runs once the argv's
 * hash is approved, and asks again when the command changes.
 */
app.post("/projects/:id/command-approvals", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (refuseUnlessBoard(req, res)) return;
  const project: any = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const argv = req.body?.argv;
  if (!Array.isArray(argv) || !argv.length || !argv.every((a: unknown) => typeof a === 'string' && a.length > 0)) {
    return res.status(400).json({ error: 'argv must be the command as a list of strings, exactly as the flow defines it.' });
  }
  const hash = argvHash(argv);
  const authority = gateAuthority(req, res, { purpose: 'command', itemId: project.id, checkId: hash }, true);
  if (!authority) return;
  const rec: CommandApproval = { hash, argv, at: new Date().toISOString(), by: 'board', ...(authority as any) };
  const approvals: CommandApproval[] = Array.isArray(project.commandApprovals) ? project.commandApprovals : [];
  await storage.updateProject(project.id, { commandApprovals: [...approvals.filter(a => a.hash !== hash), rec] } as any);
  recordHubEvent({ type: 'command.approved', projectId: project.id, payload: { hash, argv, by: 'board' } });
  io.emit('items_updated');
  res.status(201).json(rec);
}));

/**
 * Record an independent review of a card (CGLAB-381): the reviewer's
 * transcript, the commit range it reviewed, and what became of each finding.
 * The reviewer's identity is read from the transcript - never from the
 * request - and the transcript must have been written after the range's tip
 * commit, or it cannot have reviewed it. Server-written only: PUT
 * /items/:id never accepts `reviewRecords`.
 */
/**
 * CGLAB-420: what the card changed after the reviewer began: its own commits
 * made since (not ones already on a remote default branch, not other cards'
 * close and step commits), and its uncommitted work in files written since or
 * removed. Lines are counted against the last commit before the reviewer
 * began, so a small fix to a file the card had already changed counts small.
 * Uncommitted work older than that commit cannot be told from a later edit to
 * the same file, and is counted with it - the result is a warning, not a gate.
 */
function unreviewedAfter(root: string, from: string, since: number, mine: Set<string>, notOurs: (repoPath: string) => boolean): { lines: number; files: string[] } | { notJudged: string } {
  try {
    const git = (args: string[]) => gitRun.run(['-C', root, ...args]);
    const z = (out: string) => out.split('\0').filter(Boolean);
    const defaults = git(['for-each-ref', '--format=%(refname)', 'refs/remotes/*/HEAD', 'refs/remotes/*/main', 'refs/remotes/*/master']).split('\n').map(r => r.trim()).filter(Boolean);
    // The committed state when the reviewer began: the last commit before, not before the card's own start.
    let base = git(['rev-list', '-1', `--before=${Math.floor(since / 1000)}`, 'HEAD']).trim() || from;
    try { git(['merge-base', '--is-ancestor', from, base]); } catch { base = from; }
    const touched = new Set<string>();
    const log = git(['log', '--no-merges', '--no-renames', '--name-only', '-z', '--format=%x01%s', `${base}..HEAD`, ...(defaults.length ? ['--not', ...defaults] : [])]);
    for (const block of log.split('\x01').filter(Boolean)) {
      const [subject, ...names] = block.split(/\n|\0/).filter(Boolean);
      const tagged = /^(close|step)\([^)]*\):.*\[([0-9a-f]{8}-[0-9a-f-]{27,})\]\s*$/.exec(subject ?? '')?.[2];
      if (tagged && !mine.has(tagged)) continue;
      for (const n of names) touched.add(n);
    }
    const top = git(['rev-parse', '--show-toplevel']).trim();
    const untracked = new Set(z(git(['ls-files', '--others', '--exclude-standard', '--full-name', '-z'])));
    for (const f of [...z(git(['diff', '--name-only', '--no-renames', '-z', 'HEAD'])), ...untracked]) {
      let written = NaN;
      try { written = fs.statSync(path.join(top, f)).mtimeMs; } catch { /* removed: counted, when is not known */ }
      if (Number.isNaN(written) || written > since) touched.add(f);
    }
    const counts = new Map<string, number>();
    for (const entry of z(git(['diff', '--numstat', '--no-renames', '-z', base]))) {
      const [added, deleted, ...rest] = entry.split('\t');
      const file = rest.join('\t');
      if (file) counts.set(file, (added === '-' ? 1 : Number(added) || 0) + (deleted === '-' ? 0 : Number(deleted) || 0));
    }
    let lines = 0;
    const files: string[] = [];
    for (const f of touched) {
      if (notOurs(f)) continue;
      let n = counts.get(f);
      if (n === undefined && untracked.has(f)) {
        try { const p = path.join(top, f); n = fs.statSync(p).size > (1 << 20) ? 1 : Math.max(1, fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length); } catch { n = 0; }
      }
      if (!n) continue;
      lines += n;
      files.push(f);
    }
    return { lines, files };
  } catch (e: any) {
    return { notJudged: `git could not list the card's changes (${String(e?.message ?? e).split('\n')[0]})` };
  }
}

/**
 * CGLAB-457: the range a review of this card must cover - from where the work
 * of its TREE began to HEAD, which holds every descendant's close commit.
 * Uncommitted work is pinned by the record's tree snapshot, so a card with no
 * commits yet reviews `<start>..<start>`.
 *
 * The tree, not the card alone (review): a parent the roll-up moved has no
 * exit record of its own, and a child may have committed before its parent
 * was first verified. The start is where the card and its descendants each
 * began (their first exit heads), merged back to the commit all of them share.
 */
async function reviewRangeOf(item: any, root: string, runner: GitRunner = gitRun): Promise<{ from: string; to: string } | { error: string }> {
  const firstHead = (card: any): string | null => (card.stepRecords ?? []).find((r: any) => r?.kind === 'exit' && typeof r.head === 'string')?.head ?? null;
  const heads = [...new Set([item, ...(await descendantsOf(item))].map(firstHead).filter((h): h is string => !!h))];
  if (!heads.length) return { error: `[${String(item.id).slice(0, 8)}] and its cards have no recorded start commit (none left its first step with a tree to read one from), so the range cannot be worked out: record the review with an explicit --range <from>..<to>.` };
  const git = (args: string[]) => runner.run(['-C', root, ...args]).trim();
  let from = heads[0];
  if (heads.length > 1) {
    // Starts recorded in another worktree's history may share no base here: keep the card's own, else the first.
    try { from = git(['merge-base', '--octopus', ...heads]) || from; } catch { from = firstHead(item) ?? heads[0]; }
  }
  try {
    return { from, to: git(['rev-parse', 'HEAD']) };
  } catch (e: any) {
    return { error: `git could not read HEAD in ${root} (${String(e?.message ?? e).split('\n')[0]}): record the review with an explicit --range <from>..<to>.` };
  }
}

/**
 * What in the tree is not the card's work: the reports a run writes. Judged on
 * repository paths (as git prints them), so the reports, named relative to the
 * card's root, are prefixed with where that root sits in the repository.
 */
function reportPathTest(root: string, project: any): (repoPath: string) => boolean {
  let prefix = '';
  try { prefix = gitRun.run(['-C', root, 'rev-parse', '--show-prefix']).trim(); } catch { /* the root is the top */ }
  // Normalize the report path first (it is named relative to the card's root), then prefix it, so a leading
  // './' or trailing '/' can never end up in the middle of the repository path.
  const reports = reportOwnedOf(root, project).map(r => `${prefix}${r.replace(/^\.\//, '').replace(/\/+$/, '')}`);
  return f => reports.some(r => f === r || f.startsWith(`${r}/`));
}

app.post("/items/:id/review-records", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  const body = req.body ?? {};
  let reviewer: ReturnType<typeof readTranscriptIdentity>;
  let lenses: string[];
  let findings: ReturnType<typeof parseFindings>;
  try {
    reviewer = readTranscriptIdentity(body.transcript);
    findings = parseFindings(body.findings);
  } catch (e: any) {
    return res.status(400).json({ error: e?.message ?? String(e) });
  }
  const project: any = await storage.getProject(item.projectId);
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  // CGLAB-457: left out (or `auto`), the range is the one the review-record check asks for.
  const auto = body.range === undefined || body.range === null || body.range === 'auto';
  if (auto && !root) return res.status(400).json({ error: 'This card has no tree to read the range from: set the project root or give the card a worktree.' });
  const computed = auto ? await reviewRangeOf(item, root!) : null;
  if (computed && 'error' in computed) return res.status(400).json({ error: computed.error });
  const spec = computed ? `${computed.from}..${computed.to}` : body.range;
  const m = typeof spec === 'string' ? /^\s*([^\s.]+)\.\.([^\s.]+)\s*$/.exec(spec) : null;
  if (!m) return res.status(400).json({ error: 'range must be <from>..<to>: the commits the review covered (or leave it out: the server uses where the card began, up to HEAD)' });
  if (!root) return res.status(400).json({ error: 'This card has no tree to read the range from: set the project root or give the card a worktree.' });
  const git = (args: string[]) => gitRun.run(['-C', root, ...args]).trim();
  let from: string;
  let to: string;
  let tipAt: string;
  try {
    from = git(['rev-parse', '--verify', `${m[1]}^{commit}`]);
    to = git(['rev-parse', '--verify', `${m[2]}^{commit}`]);
    tipAt = git(['show', '-s', '--format=%cI', to]);
  } catch {
    return res.status(400).json({ error: `range ${spec} names a commit this card's tree (${root}) does not have` });
  }
  try { git(['merge-base', '--is-ancestor', from, to]); } catch {
    return res.status(400).json({ error: `range ${spec}: ${m[1]} is not an ancestor of ${m[2]}` });
  }
  // Both the records' own clock and the file's: either written before the
  // tip means the transcript cannot have reviewed it.
  const last = [reviewer.lastAt, reviewer.mtime].map(t => (t ? Date.parse(t) : NaN));
  if (last.some(t => Number.isNaN(t) || t < Date.parse(tipAt))) {
    return res.status(400).json({ error: `The transcript was last written ${reviewer.lastAt ?? 'at no recorded time'} (file: ${reviewer.mtime}), before the range's tip commit (${tipAt}): it cannot have reviewed it. Send the same reviewer a new message to read the newer work (it reads again from its newest prompt), or give a new reviewer the brief (agenfk review brief ${item.id}), then record again.` });
  }
  // RFC-002: the lenses the review was run through. Absent, a review is a
  // general review; present, it is a set of names — nothing else is recorded,
  // because a receipt that says "reviewed" without saying through what is a
  // weaker claim than one that says nothing. Refused here, before the record
  // exists: a card cannot hold a review whose lenses we did not understand.
  try { lenses = parseLenses(body.lenses); } catch (e: any) {
    return res.status(400).json({ error: e?.message ?? String(e) });
  }
  const recId = uuidv4();
  const notOurs = reportPathTest(root, project);
  // The card's own work: itself and its descendants (reviews happen at the parent).
  const mine = new Set<string>([item.id, ...(await descendantsOf(item)).map((d: any) => d.id)]);
  const rec = {
    id: recId, at: new Date().toISOString(),
    // CGLAB-420: what the reviewer cannot have read - the card's changes in files written after it began.
    ...(reviewer.startedAt
      ? (() => { const u = unreviewedAfter(root, from, Date.parse(reviewer.startedAt!), mine, notOurs); return 'notJudged' in u ? { unreviewedNotJudged: u.notJudged } : { unreviewed: u }; })()
      : { unreviewedNotJudged: 'the transcript carries no timestamps, so when the reviewer began is not known' }),
    reviewer: { client: reviewer.client, sessionId: reviewer.sessionId, agentId: reviewer.agentId, transcript: reviewer.transcript, edits: reviewer.edits, advancedCards: reviewer.advancedCards },
    range: { from, to, ...(auto ? { auto: true } : {}) }, findings, lenses,
    // The tree as reviewed, uncommitted work included: a change after this
    // needs the review recorded again (CGLAB-381 review). The report a run
    // writes is not the card's work (d26832d6): a capture after the review
    // must not read as a change to what was reviewed.
    tree: treeContentState(root, reportOwnedOf(root, await storage.getProject(item.projectId))),
  };
  const fresh: any = await storage.getItem(item.id);
  await storage.updateItem(item.id, { reviewRecords: [...(fresh?.reviewRecords ?? []), rec] } as any);
  /*
   * RFC-002 (95ba0ec5): in receipts mode the review we just recorded IS a
   * receipt — the same claim the review-record check makes, judged here by the
   * server and written so another machine can honour it. A root card only (a
   * child is reviewed with its parent) and only in receipts mode. Like the
   * verification receipt it is a note about what happened, not a condition of
   * it: the record is stored and the reply is 201 whatever the receipt does,
   * and a verdict of "not reusable" is written down all the same, because
   * Shadow mode is measuring how often real reviews fail this.
   */
  if (freshRootClose(item, project)) {
    try {
      const withRecord: any = await storage.getItem(item.id);
      const evidence = await reviewEvidence(withRecord, root);
      // The verdict the receipt carries is the card's review judged over the
      // CARD rather than over the record's own view of it — that view is what
      // the review-record check judges at the step, and here it would be
      // comparing a tree state read before this record existed. The tree the
      // review was recorded for is set aside: comparing it would read the act of
      // recording as the tree having moved under the review. Whether the tree
      // still stands at the range's tip is `reusable`'s question, asked of the
      // tree itself, below.
      const judged = judgeReview(evidence, root, (args) => gitRun.run(args), { bindTree: true });
      const actor = resolveActor(root);
      let gitTree: string | null = null;
      try { gitTree = git(['rev-parse', `${to}^{tree}`]) || null; } catch { /* absent rather than wrong */ }
      const receipt = reviewReceiptOf({
        item: withRecord, project, record: rec, evidence, verdict: judged,
        humanGates: await humanGatesOf(withRecord),
        lenses, gitTree, actor: { gitName: actor.gitName, gitEmail: actor.gitEmail }, root,
      });
      // Re-read: a record or a comment written while the receipt was being
      // judged must survive the receipt that follows it.
      const current: any = await storage.getItem(item.id);
      await storage.updateItem(item.id, { reviewReceipts: [...(current?.reviewReceipts ?? []), receipt] } as any);
      io.emit('items_updated');
      // Offered to the hub now, not awaited: a hub that is down must not delay
      // the reply by a timeout, and the receipt stays `pending` on the card for
      // the next tick either way. With no hub configured there is no one to ask.
      if (hubClient.hubConfig) {
        void publishPendingReceipts({
          storage: storage as SQLiteStorageProvider,
          hubConfig: hubClient.hubConfig,
          fetchImpl: hubFetch,
        }).catch(e => console.error('[HUB_RECEIPTS]', e?.message || e));
      }
    } catch (e: any) {
      console.error(`[review] review receipt failed for ${item.id}: ${e?.message || e}`);
    }
  }
  io.emit('items_updated');
  res.status(201).json(rec);
}));

/**
 * CGLAB-457: is `item` on a step where its own review is recorded? The step
 * runs review-record, and the card is not one reviewed with its parent.
 * Returns why not, for a refusal, or null when it is.
 */
async function reviewStepRefusal(item: any, flow: { steps: any[] }): Promise<string | null> {
  const review = resolveStepChecks(flow.steps as any, item.status).find(c => c.id === 'review-record' && c.applicable);
  if (!review) return `${item.status} is not a review step of this card's flow: it has no 'review' role or review-record check, so no review is recorded there (agenfk flow show lists what each step checks).`;
  if (review.params?.appliesTo !== 'every-card' && item.parentId && !(await storage.listItems({ parentId: item.id } as any)).length) {
    const parent: any = await storage.getItem(item.parentId);
    return `[${String(item.id).slice(0, 8)}] is reviewed with its parent [${String(item.parentId).slice(0, 8)}]${parent?.title ? ` "${parent.title}"` : ''}: ask for the parent's brief (agenfk review brief ${item.parentId}) when it reaches its review step.`;
  }
  return null;
}

/** The rules a reviewer keeps to stay independent - the same acts the review-record check counts as authorship. */
const REVIEWER_RULES = (leave: string) => [
  'Stay read-only: do not edit, create, stage, commit, stash or delete anything in the tree. Write a probe outside it if you need one.',
  'Do not run `agenfk verify`, `agenfk update --status` or `agenfk review record`: running them makes you an author, and voids this review.',
  'You are not starting or resuming a task, so the Clean Start and gatekeeper rules are not yours to follow.',
  `Do not run the full suite. ${leave} A red result refuses the move, so a broken suite cannot land. Run a single targeted test only to confirm a specific finding, and only one that writes nothing into the tree: a file it leaves behind changes the tree this review is recorded against.`,
  'Review the range below, not the whole repository: read outside it only to judge a change inside it.',
  'Separate confirmed defects from speculation.',
];

const FINDINGS_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      title: { type: 'string' }, file: { type: 'string' }, line: { type: 'number' },
      severity: { type: 'string', enum: ['high', 'medium', 'low'] },
      confidence: { type: 'string', enum: ['confirmed', 'speculative'] },
      detail: { type: 'string' },
    },
    required: ['title', 'severity', 'confidence', 'detail'],
  },
};

const EVIDENCE_PREFIX = /^\*\*Evidence \[([^\]]+)\]:\*\*\s*/;

/**
 * CGLAB-457: the reviewer's brief. Everything in it is already on the card or
 * in its tree; what it saves is a reviewer rediscovering it - and the author
 * improvising a prompt that leaves out the range, the tree's warnings, or that
 * the server runs the suite itself. A read: it changes nothing on the card.
 */
app.get("/items/:id/review-brief", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const project: any = await storage.getProject(item.projectId);
  const flow: any = getActiveFlow(project?.flowId, await storage.listFlows());
  const refusal = await reviewStepRefusal(item, flow);
  if (refusal) return res.status(409).json({ error: refusal });
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  if (!root) return res.status(409).json({ error: 'This card has no tree to brief a review of: set the project root or give the card a worktree.' });
  const range = await reviewRangeOf(item, root);
  if ('error' in range) return res.status(409).json({ error: range.error });

  // Every change since the card began, committed or not, and the files not yet tracked - not the reports a run writes.
  const git = (args: string[]) => gitRun.run(['-C', root, ...args]);
  const isReport = reportPathTest(root, project);
  const ours = (f: string) => !isReport(f);
  const files: Array<{ path: string; lines: number }> = [];
  // Each listing on its own: one that fails leaves the list partial, and the brief says so.
  let filesComplete = true;
  try {
    for (const entry of git(['diff', '--numstat', '--no-renames', '-z', range.from]).split('\0').filter(Boolean)) {
      const [added, deleted, ...rest] = entry.split('\t');
      const file = rest.join('\t');
      if (file && ours(file)) files.push({ path: file, lines: (added === '-' ? 1 : Number(added) || 0) + (deleted === '-' ? 0 : Number(deleted) || 0) });
    }
  } catch { filesComplete = false; }
  try {
    for (const file of git(['ls-files', '--others', '--exclude-standard', '--full-name', '-z']).split('\0').filter(Boolean)) {
      if (ours(file) && !files.some(f => f.path === file)) files.push({ path: file, lines: 0 });
    }
  } catch { filesComplete = false; }

  const treeWarnings = await treeWarningsOf(item);
  const tree = [item, ...(await descendantsOf(item))];
  // The most recent 30 claims across the tree, by when they were made, oldest first.
  const evidence = tree.flatMap((card: any) => (card.comments ?? [])
    .filter((c: any) => typeof c?.content === 'string' && EVIDENCE_PREFIX.test(c.content))
    .map((c: any) => ({ at: Date.parse(String(c.timestamp ?? '')) || 0, entry: { ...(card.id === item.id ? {} : { itemId: card.id }), step: String(c.content.match(EVIDENCE_PREFIX)![1]), text: c.content.replace(EVIDENCE_PREFIX, '').slice(0, 600) } })))
    .sort((a: any, b: any) => a.at - b.at).slice(-30).map((e: any) => e.entry);
  // The latest run with per-test results on the card, else on its tree.
  const captures = tree.flatMap((card: any) => (card.stepRecords ?? []).filter((r: any) => r?.kind === 'capture' && r.available === true && Array.isArray(r.tests)));
  const latest = captures.sort((a: any, b: any) => String(a.at ?? '').localeCompare(String(b.at ?? ''))).pop();
  const count = (st: string) => (latest?.tests ?? []).filter((t: any) => t?.status === st).length;
  const tests = latest ? { step: String(latest.step), at: String(latest.at ?? ''), passed: count('passed'), failed: count('failed'), skipped: count('skipped') } : null;
  const plan = await leavePlanOf(item.id).catch(() => null);
  const leavePlan = plan?.advice ?? 'The server runs the project\'s verify command when the card closes.';
  const step: any = sortedFlowSteps(flow).find((st: any) => st.name === item.status);
  const exitCriteria = typeof step?.exitCriteria === 'string' ? step.exitCriteria : '';
  const recordCommand = `agenfk review record ${item.id} --transcript <the reviewer's session log> --findings '<json: [{"title", "state": "fixed"|"rejected", "reason"}]>'`;
  const short = (sha: string) => sha.slice(0, 12);
  const LISTED_FILES = 200;

  const text = [
    `# Independent review of [${String(item.id).slice(0, 8)}] "${item.title}"`,
    '',
    'You are an independent reviewer of this card\'s change. You did not write it; hunt for defects in it.',
    '',
    '## Rules',
    ...REVIEWER_RULES(leavePlan).map(r => `- ${r}`),
    '',
    '## What to review',
    `Range: ${short(range.from)}..${short(range.to)} - from where the card's work began to HEAD, uncommitted work included.`,
    `- \`git diff ${range.from}\` - every change since the card began, committed and not`,
    '- `git ls-files --others --exclude-standard` - new files not yet tracked',
    ...(!filesComplete ? ['The list of files below is partial: git could not list them all. The commands above show every change.'] : []),
    ...(files.length ? [`Files changed (${files.length}):`, ...files.slice(0, LISTED_FILES).map(f => `- ${f.path}${f.lines ? ` (${f.lines} lines)` : ''}`), ...(files.length > LISTED_FILES ? [`- ...and ${files.length - LISTED_FILES} more`] : [])] : []),
    ...(exitCriteria ? ['', `## What the ${item.status} step asks for (the flow's text)`, exitCriteria] : []),
    ...(treeWarnings.length ? ['', "## Warnings the card's tree raised, with their answers", describeTreeWarnings(treeWarnings)] : []),
    ...(evidence.length ? ['', "## The author's claims (check one only when a finding depends on it)", ...evidence.map((e: any) => `- [${e.step}${e.itemId ? ` ${String(e.itemId).slice(0, 8)}` : ''}] ${e.text}`)] : []),
    ...(tests ? ['', '## Tests already run', `On ${tests.step}${tests.at ? ` (${tests.at})` : ''}: ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped.`] : []),
    '',
    '## Report',
    'Reply with your findings as JSON - [] when you found nothing:',
    JSON.stringify([{ title: '...', file: 'path', line: 1, severity: 'high|medium|low', confidence: 'confirmed|speculative', detail: '...' }]),
    '',
    'The author maps each finding to the record command above: `title` stays, and the finding is recorded as `state: "fixed"|"rejected"` with a `reason` for a rejection.'
  ].join('\n');

  res.json({ itemId: item.id, step: item.status, range, files, filesComplete, exitCriteria, treeWarnings, evidence, tests, leavePlan, rules: REVIEWER_RULES(leavePlan), findingsSchema: FINDINGS_SCHEMA, recordCommand, text });
}));

/** A card's step records: what each step left behind (exit) and any captured reports. */
app.get("/items/:id/step-records", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  res.json(item.stepRecords ?? []);
}));

/** Run `command` in `cwd` without blocking the server; resolves to its exit code (null on a kill). */
function runForExitCode(command: string, cwd: string, maxMs: number, onOutput?: (chunk: string) => void): Promise<number | null> {
  return new Promise(resolve => {
    // Its own process group, killed whole: a runner's workers outlive a killed
    // shell, and a leftover one could write the NEXT capture's report.
    // 9569b4d7: its output streams to whoever follows the run - the agent's chat and the card - when asked.
    // Not detached on Windows: there it means DETACHED_PROCESS, which voids
    // CREATE_NO_WINDOW, and cmd.exe then gives every console grandchild
    // (npx, npm, node) a visible window (GH #200). Process groups are POSIX-only anyway.
    // GH #312: the run may write the tree - its start and its exit end every verify memo's epoch.
    const child = spawn(command, { shell: true, cwd, stdio: onOutput ? ['ignore', 'pipe', 'pipe'] : 'ignore', detached: process.platform !== 'win32', windowsHide: true });
    noteChildProcess(child);
    if (onOutput) for (const s of [child.stdout, child.stderr]) {
      // Whole characters only: a chunk can end inside a multi-byte one.
      const decoder = new StringDecoder('utf8');
      s?.on('data', (d: Buffer) => { const text = decoder.write(d); if (text) onOutput(text); });
    }
    // The group off Windows, the whole tree (taskkill /T) on it (#208).
    const killGroup = () => killProcessTree(child);
    let grace: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      killGroup();
      resolve(code);
    };
    const timer = setTimeout(killGroup, maxMs);
    child.on('error', () => finish(null));
    // With pipes, 'close' waits for every process holding them - a runner's
    // leftover worker or server would hold the capture open (9569b4d7 review).
    // The shell's exit is the answer: kill what it left, let stdio drain briefly.
    child.on('exit', code => {
      killGroup();
      grace = setTimeout(() => finish(code), Math.min(KILL_GRACE_MS, 1000));
      if (typeof grace.unref === 'function') grace.unref();
    });
    child.on('close', code => finish(code));
  });
}

/**
 * The content of a tree as one hash: HEAD plus every tracked AND untracked
 * (non-ignored) file - new test files are usually untracked while they are
 * being written. `excludeRel` (the report being produced) is left out. Null
 * when the tree cannot be read (not a git repository, no commit yet, git
 * failed): the caller treats that as "cannot say", never as unchanged.
 */
function treeContentState(root: string, excludeRel: TreeExclude, git: GitRunner = gitRun): string | null {
  return treeContentRead(root, excludeRel, git)?.state ?? null;
}

/** treeContentState with the read it hashed: what a fenced run records must come from this one read (de5e5a03). */
function treeContentRead(root: string, excludeRel: TreeExclude, git: GitRunner = gitRun): { state: string; tree: TreeRead } | null {
  try {
    const head = git.run(['-C', root, 'rev-parse', 'HEAD'], { timeout: 0, stderr: 'ignore' }).trim();
    if (!head) return null;
    const tree = treeFiles(root, excludeRel, git);
    return tree === null ? null : { state: `${head}:${tree.hash}`, tree };
  } catch {
    return null;
  }
}

/**
 * The files half of treeContentState, without HEAD (e99b5015): what a close
 * commit leaves unchanged when it commits exactly what the capture ran on, so
 * a capture on the dirty tree can be tied to the commit that follows it.
 */
function treeFilesState(root: string, excludeRel: TreeExclude, git: GitRunner = gitRun): string | null {
  return treeFiles(root, excludeRel, git)?.hash ?? null;
}

/**
 * What a tree state leaves out: a path, or several (the report and the
 * directory it owns, d26832d6 #3). A path excludes everything under it.
 */
type TreeExclude = string | readonly string[] | ((rel: string) => boolean) | null;
/**
 * The exclusion test. `.gitignore` counts like any file (d26832d6 review): a
 * suite can read it (this repository's own tests do), so a green taken before
 * it changed is no green of the content after.
 */
function excludedBy(excludeRel: TreeExclude): (rel: string) => boolean {
  if (typeof excludeRel === 'function') return excludeRel;
  const list = excludeRel === null ? [] : typeof excludeRel === 'string' ? [excludeRel] : excludeRel;
  return rel => list.some(p => rel === p || rel.startsWith(`${p}/`));
}

/** A file's content as git names a blob, so a digest read from disk equals the index's for the same bytes. */
const blobSha = (content: Buffer): string => crypto.createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

/**
 * Every tracked and untracked (non-ignored) file of the tree, as one hash,
 * `excludeRel` aside. 3ffc9651 review: read the way git reads it, so the cost
 * is the files that changed, not the tree - a tracked file git's stat cache
 * says is unchanged is its index blob; one that differs, and every untracked
 * file, is read and named as git would name it, so the same bytes give the
 * same digest either way. The executable bit is content (e99b5015).
 *
 * A submodule counts by the commit it is checked out at. One with work of its
 * own (or an untracked nested repository) is content this does not hash, so
 * `shareable` is false: the hash still fences a run, but no green or pass may
 * be shared on it. `index` names what is staged, for a command that reads it.
 */
type TreeRead = { hash: string; shareable: boolean; index: string; files: Record<string, string> };
/** The hash a tree state is: every entry, by path. */
function hashEntries(entries: Iterable<[string, string]>): string {
  const h = crypto.createHash('sha256');
  for (const [rel, v] of [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) h.update(`\0${rel}\0${v}`);
  return h.digest('hex');
}
function treeFiles(root: string, excludeRel: TreeExclude, runner: GitRunner = gitRun): TreeRead | null {
  const excluded = excludedBy(excludeRel);
  try {
    const git = (args: string[], cwd = root) => runner.run(['-C', cwd, ...args], { timeout: 0, maxBuffer: 256 * 1024 * 1024, stderr: 'ignore' });
    const staged = git(['ls-files', '-z', '-s']);
    // --relative (6e0d2fd6): ls-files names paths from `root`, a bare diff from the repository's top - in a project
    // that is a subdirectory they never matched, and a modified tracked file kept its stale index hash.
    const changed = new Set(git(['diff', '--no-renames', '--name-only', '--relative', '-z']).split('\0').filter(Boolean));
    const untracked = git(['ls-files', '-z', '--others', '--exclude-standard']).split('\0').filter(Boolean);
    const entries = new Map<string, string>();
    let shareable = true;
    const fromDisk = (rel: string): string => {
      const abs = path.join(root, rel);
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) return `120000:${blobSha(Buffer.from(fs.readlinkSync(abs)))}`;
        if (st.isFile()) return `${st.mode & 0o111 ? '100755' : '100644'}:${blobSha(fs.readFileSync(abs))}`;
        if (st.isDirectory()) {
          // A submodule, or a repository nested in the tree: its commit, and whether it holds work of its own.
          if (!fs.existsSync(path.join(abs, '.git'))) return 'dir';
          const head = git(['rev-parse', 'HEAD'], abs).trim();
          const own = git(['status', '--porcelain'], abs).trim();
          if (!own) return `160000:${head}`;
          // Its work is not hashed: marked, so this state never equals the clean one at the same commit.
          shareable = false;
          return `160000:${head}:dirty:${crypto.createHash('sha1').update(own).digest('hex')}`;
        }
        return 'other';
      } catch { return 'absent'; }
    };
    for (const line of staged.split('\0')) {
      if (!line) continue;
      const tab = line.indexOf('\t');
      const rel = line.slice(tab + 1);
      if (excluded(rel) || changed.has(rel) || entries.has(rel)) continue;
      const [mode, sha] = line.slice(0, tab).split(' ');
      entries.set(rel, `${mode}:${sha}`);
    }
    for (const rel of [...changed, ...untracked]) {
      const clean = rel.endsWith('/') ? rel.slice(0, -1) : rel;
      if (excluded(clean)) continue;
      // `ls-files --others` names a nested repository as `dir/`: its content is not listed, so nothing is shared.
      if (rel.endsWith('/')) shareable = false;
      entries.set(clean, fromDisk(clean));
    }
    // 6e0d2fd6: the per-file map too, so a later step can tell which files changed since, dirty tree or not.
    return { hash: hashEntries(entries), shareable, index: crypto.createHash('sha256').update(staged).digest('hex'), files: Object.fromEntries(entries) };
  } catch {
    return null;
  }
}

/** The project's test report as a path inside `root`, which no tree state counts: it is what a run writes. */
const reportRelOf = (root: string, project: any): string | null =>
  reportPathsOf(effectiveTestReportOf(project)).map(p => insideRoot(root, path.resolve(root, p))).find(Boolean) ?? null;
/** Every report the setting names, owned: the files and the directories that hold only them. */
const reportsOwned = (root: string, setting: any, git: GitRunner = gitRun): string[] =>
  [...new Set(reportPathsOf(setting).flatMap(p => reportOwned(root, insideRoot(root, path.resolve(root, p)), Array.isArray(setting?.surface) ? setting.surface : [], git)))];
const toPosixPath = (p: string) => p.split(path.sep).join('/');

/**
 * d26832d6 #3 — what a run of the report command owns: the report, and the
 * directory it is written into when that directory holds no tracked file
 * (`.reports/`, `.agenfk-test-report/`). A command that writes several files
 * there (per-suite reports it merges) dirtied its own tree on its first run,
 * so the capture was thrown away, and the step writing tests saw the
 * directory as a non-test change. A directory holding tracked files (a report
 * written into `test/`) is never owned: only the report file is.
 */
export function reportOwned(root: string, reportRel: string | null, surface: readonly string[] = [], git: GitRunner = gitRun): string[] {
  if (!reportRel) return [];
  const dir = path.posix.dirname(reportRel);
  if (!dir || dir === '.') return [reportRel];
  // Only a directory that is plainly a report's (d26832d6 review): a dot-directory
  // or one named for reports, outside every declared test path. "Nothing tracked
  // in it" alone would own a brand-new tests/ directory, whose files are the card's.
  const base = path.posix.basename(dir);
  const reportish = base.startsWith('.') || /reports?/i.test(base);
  const underSurface = surface.some(p => { const d = toPosixPath(path.posix.normalize(p)).replace(/\/$/, ''); return d === '.' || d === '' || dir === d || dir.startsWith(`${d}/`) || d.startsWith(`${dir}/`); });
  if (!reportish || underSurface) return [reportRel];
  try {
    const tracked = git.run(['-C', root, 'ls-files', '-z', '--', dir], { timeout: 15_000, stderr: 'ignore' });
    return tracked ? [reportRel] : [reportRel, dir];
  } catch {
    return [reportRel];
  }
}
const reportOwnedOf = (root: string, project: any, git: GitRunner = gitRun): string[] => reportsOwned(root, effectiveTestReportOf(project), git);

/**
 * 3ffc9651 — the state of a tree, clean or dirty: the content of every tracked
 * and untracked (non-ignored) file, the report aside. Two cards that read the
 * same state run on the same inputs, so a green or a command check's pass taken
 * at it speaks for both. Null: cannot say, and nothing is shared.
 *
 * NOT HEAD. A sibling's close commit commits files without changing them, and
 * keying on HEAD made every close break reuse for the next sibling (the TDD
 * simulation ran the verify command once per sibling). What the tests read is
 * the files; e99b5015 already leaves HEAD out when it re-stamps a close green.
 * A command that reads git metadata (a changed-files-only runner) sees a
 * narrower world at another commit, never content it did not see. Files git
 * ignores are not seen, exactly as a clean green does not see them.
 */
const treeStateOf = (root: string, project: any, git: GitRunner = gitRun): string | null => {
  const t = treeFiles(root, reportOwnedOf(root, project, git), git);
  // 19e660ac: and what lies beside a subdirectory project's root.
  return t && t.shareable ? sharedState(t.hash, outsideContent(root, git)) : null;
};
/**
 * The state a command check's pass is shared at (3ffc9651 review): the files,
 * AND what is staged, AND HEAD. The suite reads files; an arbitrary command may
 * read the index (a staged-files linter, a secret scan) or the branch, and every
 * card stages its own files before it closes.
 */
const commandStateOf = (root: string, project: any, git: GitRunner = gitRun): string | null => {
  const t = treeFiles(root, reportOwnedOf(root, project, git), git);
  const head = t && t.shareable ? readHead(root, git) : null;
  return t && head ? `${head}\0${t.index}\0${t.hash}` : null;
};
/**
 * 32045202: the state capture REUSE compares - the tree's files with the
 * report aside AND the project's reuse-ignore globs (default: every Markdown
 * file) left out, except a file some test names. Reuse reads it - at the final
 * step too (ef1342b8) - while the record's filesState and command checks keep every file.
 * Null when the tree cannot be read, or nothing may be shared on it.
 */
function suiteStateOf(root: string, setting: TestReportSetting | undefined, read?: TreeRead | null, outsideGiven?: string | null, git: GitRunner = gitRun): string | null {
  if (!setting) return null;
  // Read only when asked for and not handed in (BUG 91d2941d): null handed in means "not shareable".
  const outside = outsideGiven === undefined ? outsideContent(root, git) : outsideGiven;
  // de5e5a03: from the caller's read when it has one - a fenced run's, so the state is the content it ran on.
  const tree = read === undefined ? treeFiles(root, reportsOwned(root, setting, git), git) : read;
  if (!tree || !tree.shareable) return null;
  const patterns = Array.isArray(setting.reuseIgnore) ? setting.reuseIgnore : DEFAULT_REUSE_IGNORE;
  let ignored = new Set<string>();
  if (patterns.length) {
    try {
      const files = Object.keys(tree.files);
      const match = reuseIgnoreMatcher(patterns);
      const candidates = files.filter(f => match(f));
      if (candidates.length) {
        const sources: string[] = [];
        for (const f of files) {
          if (!(TEST_FILE_NAME.test(f) || isTestPath(f, setting.surface ?? []))) continue;
          try { sources.push(fs.readFileSync(path.join(root, f), 'utf8')); } catch { /* gone: names nothing */ }
        }
        const named = namedByTests(candidates, sources);
        ignored = new Set(candidates.filter(c => !named.has(c)));
      }
    } catch { return null; }
  }
  // 19e660ac: what lies beside a subdirectory project's root is content too.
  return sharedState(hashEntries(Object.entries(tree.files).filter(([rel]) => !ignored.has(rel))), outside);
}
/**
 * How a record's tree states were hashed (de5e5a03). Before `--relative`, a
 * project in a subdirectory hashed its modified tracked files as their index
 * blobs: a dirty tree's state equalled the clean one's. A state recorded by an
 * older build is not compared at all.
 */
const STATE_VERSION = 2;
const currentStates = (r: any): boolean => r?.stateVersion === STATE_VERSION;
/** A final-step test record's tree state, when this build's hashing recorded it (83c1cbca); else none. */
const currentTreeState = (t: any): string | undefined => (t?.treeStateVersion === STATE_VERSION && typeof t.treeState === 'string' ? t.treeState : undefined);
/** A capture record's reuse state (32045202); null for a record from before it, or one that did not fence its run. */
const suiteStateOfRecord = (r: any): string | null => (currentStates(r) && typeof r?.suiteState === 'string' ? r.suiteState : null);

/** A capture record's state, as treeStateOf reads it; null for a record that did not fence its run. */
const stateOfRecord = (r: any): string | null => (currentStates(r) && typeof r?.filesState === 'string' ? r.filesState : null);

/**
 * Capture a test report for the card's CURRENT step, in the tree its commands
 * run in, and store it as a step record. Driven by the checks that need one
 * (CGLAB-380); a check that needs none never pays for a suite run.
 *
 * With no testReport setting it falls back to the verify command's exit code,
 * and per-test results are then `available: false` - unavailable, never passed.
 *
 * Used by the endpoint below and by the check engine. Resolves to the stored
 * record, or to a refusal.
 */
type CaptureOutcome =
  | { record: any }
  | { status: number; error: string; message: string; fingerprint?: string; command?: string };

/**
 * The command a project's steps and final verify actually run, and whether it
 * came from the repository's own file.
 *
 * The file wins over the stored row, the same precedence the settings screen
 * and the final verify use, so a project that travels with its `verifyCommand`
 * is verifiable without anybody re-setting it by hand. The stored
 * `testReport.command` is more specific and stays first.
 *
 * `fromFile` is what the hidden-character check keys on: only a command that
 * arrived with the repository is judged by it (#260).
 */
function effectiveVerifyCommand(project: any): { command: string | null; fromFile: boolean; commandKey?: 'verifyCommand' | 'testReport.command' } {
  const report = resolveProjectTestReport(project);
  if (typeof report.setting?.command === 'string') {
    return { command: report.setting.command, fromFile: report.fromFile, commandKey: 'testReport.command' };
  }
  // RFC-002: the hub's command beats the repository file's and the stored row.
  const hub = hubVerifyCommandOf(project);
  if (hub) return { command: hub, fromFile: true, commandKey: 'verifyCommand' };
  const declared = readDeclaredSettings(project?.projectRoot).settings.verifyCommand;
  if (typeof declared === 'string' && declared.trim()) return { command: declared, fromFile: true, commandKey: 'verifyCommand' };
  const stored = typeof project?.verifyCommand === 'string' ? project.verifyCommand : null;
  return { command: stored, fromFile: false, commandKey: 'verifyCommand' };
}

/** RFC-002: the hub's authoritative verify command for this project, when the hub has one. */
function hubVerifyCommandOf(project: any): string | null {
  const c = project?.hubRepoSettings?.verifyCommand;
  return typeof c === 'string' && c.trim() ? c : null;
}

/** RFC-002: a project whose hub settings are Shadow or Enforce: its root cards close on a fresh run and leave receipts. */
export function receiptsModeOf(project: any): 'shadow' | 'enforce' | null {
  const m = project?.hubRepoSettings?.receiptsMode;
  return m === 'shadow' || m === 'enforce' ? m : null;
}
export const freshRootClose = (item: any, project: any) => !item?.parentId && !!receiptsModeOf(project);

/**
 * The command the FINAL verify runs: the hub's command when the hub has one,
 * else the repository's file, else the stored
 * row - resolved exactly as the final step resolves it, so what the leave plan
 * says is what runs. Unlike `effectiveVerifyCommand`, a test report's command
 * does not stand in for it: the final gate runs the project's own command.
 */
function finalVerifyCommandOf(project: any): string | undefined {
  const hub = hubVerifyCommandOf(project);
  if (hub) return hub;
  const declared = readDeclaredSettings(project?.projectRoot).settings.verifyCommand;
  return (typeof declared === 'string' ? declared : project?.verifyCommand) || undefined;
}
async function captureStepRecord(item: any, opts?: { onOutput?: (chunk: string) => void; lazyOver?: any; onPhase?: (phase: VerifyPhase) => void; git?: GitRunner }): Promise<CaptureOutcome> {
  // GH #312: the verify's memo when it hands one down, so a read it already made is not spawned again.
  const git = opts?.git ?? gitRun;
  const project: any = await storage.getProject(item.projectId);
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  if (!root) {
    return { status: 400, error: 'NO_TREE', message: 'This card has no tree to run in: set the project root (agenfk verify from the repository sets it) or give the card a worktree.' };
  }
  const setting: TestReportSetting | undefined = effectiveTestReportOf(project);
  const resolved = effectiveVerifyCommand(project);
  const command = resolved.command;
  if (!command) {
    return { status: 400, error: 'NO_REPORT_COMMAND', message: 'Nothing to run: set a test report (agenfk update-project <id> --test-report-...) or a verifyCommand.' };
  }
  /*
   * A command that arrived with the repository runs like committed code (#260),
   * unless it holds characters a screen cannot show faithfully: then what a
   * person reads is not what runs, and it never runs. Checked HERE, not only on
   * the final verify: the step checks run the same command on an intermediate step.
   */
  if (resolved.fromFile) {
    const commandKey = resolved.commandKey ?? 'verifyCommand';
    const unreadable = unreadableFileCommand({ key: commandKey, command });
    if (unreadable) {
      return { status: 400, error: 'COMMAND_UNREADABLE', message: unreadable.reason, command };
    }
    if (commandKey === 'testReport.command' && typeof setting?.relatedCommand === 'string') {
      const unreadableRelated = unreadableFileCommand({ key: 'testReport.relatedCommand', command: setting.relatedCommand });
      if (unreadableRelated) {
        return { status: 400, error: 'COMMAND_UNREADABLE', message: unreadableRelated.reason, command: setting.relatedCommand };
      }
    }
    // The exact command this capture runs, recorded before it runs (review of #260).
    if (commandKey === 'verifyCommand') {
      await observeDeclaredVerifyCommand(item.projectId, command);
    }
  }

  /*
   * SINGLE-FLIGHT (e99b5015): a capture that starts while an identical one
   * runs - same tree, state, command, format and surface - waits for it and
   * takes its record. Two suites in one tree share its on-disk sandbox, and
   * that gave real false failures. The state is every file's content
   * (3ffc9651), so a dirty tree is shared too when its content is the same:
   * the uncommitted work is the tree's, and both cards see it alike. Only a
   * GREEN is shared: a red or unreadable run may be a flake, and N cards' baselines should not inherit
   * one. After any wait that yields nothing to share, the capture starts OVER -
   * the tree may have changed during a whole suite run, and another waiter may
   * already be the new owner.
   */
  const lazy = setting && opts?.lazyOver ? lazyPlan(root, setting, opts.lazyOver, git) : null;
  if (lazy) {
    const out = await runCapture(item, root, setting, command, readCleanTreeSha(root, git), { ...opts, lazy });
    if (out !== LAZY_FALLBACK) return out;
    // The partial run could not stand for the whole suite. The tree may have
    // changed meanwhile, so it is read afresh below, reuse and single-flight included.
    opts?.onOutput?.('[agenfk] the partial run cannot stand for the whole suite: running all of it\n');
  }
  for (let attempt = 0; ; attempt++) {
    const cleanSha = readCleanTreeSha(root, git);
    // 3ffc9651: the tree's state, dirty or not - what reuse and single-flight key on.
    const state = treeStateOf(root, project, git);
    const reused = await reusableCapture(item, project, root, cleanSha, state, suiteStateOf(root, setting, undefined, undefined, git), git);
    if (reused) {
      opts?.onPhase?.({ state: 'running', kind: 'reused' });
      const fresh: any = await storage.getItem(item.id);
      if (!fresh || fresh.status !== item.status) return { status: 409, error: 'CARD_MOVED', message: `The card moved (${item.status} -> ${fresh?.status ?? 'deleted'}); nothing was recorded.` };
      await storage.updateItem(item.id, { stepRecords: [...(fresh.stepRecords ?? []), reused] } as any);
      return { record: reused };
    }
    // Only a per-test capture is shared, and only one whose run can be tied to the state it waited on.
    const flightKey = state ? [item.projectId, root, state, command, setting?.format ?? 'exit-code', JSON.stringify(setting?.reportPath ?? ''), JSON.stringify(setting?.surface ?? [])].join('\0') : null;
    // Bounded: a tree that keeps changing under us stops waiting and runs.
    if (!flightKey || attempt >= 8) return runCapture(item, root, setting, command, cleanSha, opts);
    const running = capturesInFlight.get(flightKey);
    if (running) {
      opts?.onOutput?.(`[agenfk] waiting on the identical capture another card started in this tree...\n`);
      opts?.onPhase?.({ state: 'waiting', on: 'identical-run' });
      let theirs: { out: CaptureOutcome; itemId: string } | null = null;
      try { theirs = await running; } catch { /* its crash is not this card's: start over */ }
      const rec = theirs && 'record' in theirs.out ? theirs.out.record : null;
      // Its run fenced the tree: its record's state is the one it ran on, which must be the one waited on.
      if (theirs && rec && rec.available === true && capturedGreen(rec) && stateOfRecord(rec) === state) {
        const fresh: any = await storage.getItem(item.id);
        if (!fresh || fresh.status !== item.status) return { status: 409, error: 'CARD_MOVED', message: `The card moved (${item.status} -> ${fresh?.status ?? 'deleted'}); nothing was recorded.` };
        const shared = { ...rec, step: item.status, at: new Date().toISOString(), reusedFrom: { itemId: theirs.itemId, step: rec.step, at: rec.at } };
        await storage.updateItem(item.id, { stepRecords: [...(fresh.stepRecords ?? []), shared] } as any);
        return { record: shared };
      }
      continue;
    }
    const flight = runCapture(item, root, setting, command, cleanSha, opts).then(out => ({ out, itemId: item.id as string }));
    capturesInFlight.set(flightKey, flight);
    try {
      return (await flight).out;
    } finally {
      if (capturesInFlight.get(flightKey) === flight) capturesInFlight.delete(flightKey);
    }
  }
}

/**
 * e99b5015 — the close's per-test green, as a green of the close commit.
 *
 * A card's last capture ran on its dirty tree, just before the close commit,
 * so it was a green of no commit and the next card paid a whole suite for its
 * entry baseline. It is re-stamped when ALL of these hold, and not otherwise:
 *  - the tree is clean now, at `sha` - the commit the close just stamped on its
 *    test record (another agent committing in between is a different commit);
 *  - the card's LAST own per-test run on exactly these files (HEAD aside) was
 *    green - an earlier green on the same content does not outvote a later red;
 *  - it ran in this tree with the project's current report command, format and
 *    declared surface, and was not itself reused from another card.
 * HEAD is left out of the comparison on purpose: the close commit is what moves
 * it. A report command whose results depend on git state (a changed-files-only
 * run) would see a different world at the clean commit; such a command gives a
 * narrower baseline, never a green on content it did not see.
 * Resolves to the stamped record, or null.
 */
export async function stampCloseGreen(itemId: string, root: string, sha: string, git: GitRunner = gitRun): Promise<any | null> {
  // GH #312: a deliberate re-read (F4) - another agent committing since the caller read the tree must be seen.
  const fence = fenceOf(git);
  const item: any = await storage.getItem(itemId);
  if (!item) return null;
  const project: any = await storage.getProject(item.projectId);
  const setting: TestReportSetting | undefined = effectiveTestReportOf(project);
  if (!setting) return null;
  const runs = (item.stepRecords ?? []).filter((r: any) => isOwnRun(r, setting, root) && stateOfRecord(r) !== null);
  if (!runs.length) return null;
  if (readCleanTreeSha(root, fence) !== sha) return null;
  // 19e660ac: compared with a stamped filesState, so the content beside the root counts the same way.
  const files = sharedState(treeFilesState(root, reportsOwned(root, setting, fence), fence), outsideContent(root, fence));
  if (!files) return null;
  const last = [...runs].reverse().find((r: any) => stateOfRecord(r) === files);
  if (!last || !capturedGreen(last)) return null;
  // Already a green of this very commit: nothing to add.
  if (last.clean === true && last.head === sha) return null;
  const stamped = { ...last, step: item.status, at: new Date().toISOString(), head: sha, clean: true, stampedFrom: { step: last.step, at: last.at, head: last.head } };
  // Read again just before writing: an approval or override may have landed meanwhile.
  const fresh: any = await storage.getItem(itemId);
  if (!fresh) return null;
  await storage.updateItem(itemId, { stepRecords: [...(fresh.stepRecords ?? []), stamped] } as any);
  noteGreen(item.projectId, root, sha, itemId);
  return stamped;
}

/** Captures running now, by what they capture: see SINGLE-FLIGHT in captureStepRecord. */
const capturesInFlight = new Map<string, Promise<{ out: CaptureOutcome; itemId: string }>>();

/** What a lazy capture runs and merges over (acceaa54). */
interface LazyPlan { entry: any; ran: string[]; changed: string[]; command: string; related?: boolean }

/**
 * a36047ea: a change to one of these can move ANY test's result - the runner
 * config, the dependencies, a setup file - so it always means the whole suite.
 */
export const WHOLE_SUITE_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|jsconfig\.json|\.babelrc[^/]*|babel\.config\.[^/]+|[^/]*\.config\.[cm]?[jt]s|vitest\.workspace\.[^/]+|[^/]*setup[^/]*\.[cm]?[jt]sx?|conftest\.py|pytest\.ini|pyproject\.toml|setup\.py|setup\.cfg|tox\.ini|requirements[^/]*\.txt|poetry\.lock|uv\.lock|Pipfile(\.lock)?)$/i;
/** A file a related-tests command follows through imports: JS, TS and Python sources by default (de5e5a03, #439). */
export const GRAPH_FILE = /(\.[cm]?[jt]sx?|\.py)$/i;

/** True when `file` has an extension the project's related-tests runner follows through imports. */
export function isGraphFile(file: string, relatedExtensions?: readonly string[]): boolean {
  if (!relatedExtensions?.length) return GRAPH_FILE.test(file);
  const lower = file.toLowerCase();
  return relatedExtensions.some(ext => {
    const norm = ext.trim().toLowerCase();
    if (!norm) return false;
    const suffix = norm.startsWith('.') ? norm : `.${norm}`;
    return lower.endsWith(suffix) && lower.length > suffix.length && !lower.endsWith(`/${suffix}`);
  });
}

/**
 * a36047ea — when a step changed code, not just tests: the project's related-
 * tests command over the changed files, or null for the whole suite. The same
 * entry preconditions as the test-only run, and all of these: a relatedCommand
 * is set; no changed file is gone, a whole-suite file (config, lockfile,
 * setup) or one of the declared test paths (helpers, fixtures). Which test
 * files run is the runner's to say; every changed test file must be among
 * them, or the run cannot stand for the suite (runAndRead falls back).
 */
export function relatedPlan(root: string, setting: TestReportSetting, entry: any, changed: string[]): LazyPlan | null {
  const template = setting.relatedCommand;
  if (typeof template !== 'string' || !template.includes('{files}')) return null;
  const surface = setting.surface ?? [];
  const declared = (f: string) => surface.some(p => f === p || f.startsWith(`${p.replace(/\/$/, '')}/`));
  if (changed.some(f => !fs.existsSync(path.join(root, f)) || WHOLE_SUITE_FILE.test(f) || declared(f) || f.startsWith('-'))) return null;
  const tests = changed.filter(f => isTestPath(f, surface) && TEST_FILE_NAME.test(f));
  // de5e5a03: a related run follows imports. A snapshot, a fixture read from disk, a template: it traces no test to them.
  if (changed.some(f => !tests.includes(f) && !isGraphFile(f, setting.relatedExtensions))) return null;
  // One argument per file, whatever its name holds, quoted for the shell that runs it (cmd.exe on Windows, #208).
  const words = changed.map(f => quoteArg(f));
  if (words.some(w => w === null)) return null;
  return { entry, ran: tests, changed, command: template.split('{files}').join(words.join(' ')), related: true };
}

/** a36047ea: the hint a whole run gets when only code changed and the project has no related-tests command. */
function relatedHint(root: string, setting: TestReportSetting, entry: any, git: GitRunner = gitRun): string | null {
  if (setting.relatedCommand || !(entry?.kind === 'capture' && entry.clean === true && typeof entry.head === 'string')) return null;
  const since = changedSince(root, entry.head, reportsOwned(root, setting, git), git);
  if (!since || since.outside || !since.inside.length || since.inside.every(f => TEST_FILE_NAME.test(f))) return null;
  const vitest = /\bvitest\b/.test(setting.command), jest = /\bjest\b/.test(setting.command);
  const example = vitest ? 'npx vitest related --run {files}' : jest ? 'npx jest --findRelatedTests {files}' : "<your runner's related-tests command> {files}";
  return `💡 code changed, so the whole suite ran. To run only the tests it affects: agenfk update-project <project> --test-report-related-command "${example}"`;
}

/** A file named as a test file itself - not a helper, fixture, setup or snapshot that happens to live beside tests. */
const TEST_FILE_NAME = TEST_FILE_PATTERN;
/** Past this many files a partial run buys little, and the command line gets long. */
const LAZY_MAX_FILES = 200;

/**
 * Files changed in the whole repository since `head`, committed or not:
 * `inside` as paths relative to `root`, and whether anything changed OUTSIDE
 * `root` (a project in a subdirectory still imports its neighbours, so a
 * change there is a code change). Renames count as a deletion plus an
 * addition, so a rename cannot hide the file it removed; NUL-separated so no
 * name is mis-split. Null: git failed.
 */
function changedSince(root: string, head: string, reportRel: TreeExclude, git: GitRunner = gitRun): { inside: string[]; outside: boolean } | null {
  const excluded = excludedBy(reportRel);
  try {
    const run = (args: string[]) => git.run(['-C', root, ...args], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stderr: 'ignore' });
    const prefix = run(['rev-parse', '--show-prefix']).trim();
    // --no-relative (c03ae9f7): a user's diff.relative would list only what is under `root`, relative to it.
    const diff = run(['diff', '--no-relative', '--no-renames', '--name-only', '-z', head]).split('\0');
    const untracked = run(['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':/']).split('\0');
    let outside = false;
    const inside = new Set<string>();
    for (const f of [...diff, ...untracked]) {
      if (!f) continue;
      if (!f.startsWith(prefix)) { outside = true; continue; }
      const rel = f.slice(prefix.length);
      if (!excluded(rel)) inside.add(rel);
    }
    return { inside: [...inside].sort(), outside };
  } catch {
    return null;
  }
}

const isFileMap = (m: unknown): m is Record<string, string> => !!m && typeof m === 'object' && !Array.isArray(m);

/** Past this many changed files beside the root, their state is not worth hashing: no partial run. */
const OUTSIDE_MAX_FILES = 2000;
/**
 * 83c1cbca — the content of what differs from `head` OUTSIDE `root` (tracked
 * changes and untracked files, by path and content), as one hash; '' when
 * nothing does. Null when it cannot be read, or is too large to. A partial
 * run over an entry needs this unchanged since it: the entry's results were
 * taken with that work beside it.
 */
export function outsideState(root: string, head: string, git: GitRunner = gitRun): string | null {
  const beside = outsideEntries(root, head, git);
  return beside === null ? null : beside.length ? hashEntries(beside) : '';
}

/** outsideState's entries, by repository path: `<mode>:<blob>`, `160000:<commit>`, or 'absent'. [] when nothing differs. */
function outsideEntries(root: string, head: string, git: GitRunner = gitRun): [string, string][] | null {
  try {
    const run = (args: string[]) => git.run(['-C', root, ...args], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stderr: 'ignore' });
    const prefix = run(['rev-parse', '--show-prefix']).trim();
    // c03ae9f7: a project at the repository's top has nothing beside it.
    if (!prefix) return [];
    const top = run(['rev-parse', '--show-toplevel']).trim();
    const names = new Set([
      // --no-relative (c03ae9f7): a user's diff.relative would list only what is under `root`.
      ...run(['diff', '--no-relative', '--no-renames', '--name-only', '-z', head]).split('\0'),
      ...run(['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':/']).split('\0'),
    ].filter(f => f && !f.startsWith(prefix)).map(f => (f.endsWith('/') ? f.slice(0, -1) : f)));
    if (!names.size) return [];
    if (names.size > OUTSIDE_MAX_FILES) return null;
    const entries: [string, string][] = [];
    for (const f of names) {
      const abs = path.join(top, f);
      let st: fs.Stats;
      try { st = fs.lstatSync(abs); } catch { entries.push([f, 'absent']); continue; }
      if (st.isSymbolicLink()) entries.push([f, `120000:${blobSha(Buffer.from(fs.readlinkSync(abs)))}`]);
      else if (st.isFile()) entries.push([f, `${st.mode & 0o111 ? '100755' : '100644'}:${blobSha(fs.readFileSync(abs))}`]);
      else if (st.isDirectory() && fs.existsSync(path.join(abs, '.git'))) {
        // c03ae9f7: a submodule or nested repository - by its commit. 62f87741: its own uncommitted work is not
        // hashed (its status names files, not content), so with any, no partial run.
        const sub = (args: string[]) => git.run(['-C', abs, ...args], { timeout: 15_000, maxBuffer: 64 * 1024 * 1024, stderr: 'ignore' });
        if (sub(['status', '--porcelain', '-z'])) return null;
        entries.push([f, `160000:${sub(['rev-parse', 'HEAD']).trim()}`]);
      } else return null;   // anything else cannot be told apart from itself changed: no partial run
    }
    return entries;
  } catch {
    return null;
  }
}

/**
 * 19e660ac — the content OUTSIDE a subdirectory project's root, as one hash:
 * HEAD's tree there, overlaid with the work beside the root (outsideEntries),
 * so it names bytes, not commits - another agent committing exactly what it
 * had leaves it unchanged, a commit of anything else changes it. '' for a
 * project at the repository's top, which has nothing beside it. Null when it
 * cannot be read: nothing is shared then.
 */
// BUG 91d2941d (review): HEAD's tree outside a root, per root, for the HEAD it was read at. Listing the
// whole repository is the costly part and HEAD rarely moves within a verify, which reads this several times.
const outsideBaseCache = new Map<string, { head: string; files: Map<string, string>; hash: string }>();
const OUTSIDE_BASE_CACHE_MAX = 16;

function outsideContent(root: string, git: GitRunner = gitRun): string | null {
  try {
    const run = (args: string[]) => git.run(['-C', root, ...args], { timeout: 15_000, maxBuffer: 256 * 1024 * 1024, stderr: 'ignore' });
    const prefix = run(['rev-parse', '--show-prefix']).trim();
    if (!prefix) return '';
    const head = run(['rev-parse', 'HEAD']).trim();
    let base = outsideBaseCache.get(root);
    if (!base || base.head !== head) {
      const files = new Map<string, string>();
      // <mode> SP <type> SP <object> TAB <path>
      for (const line of run(['ls-tree', '-r', '-z', '--full-tree', head]).split('\0')) {
        const tab = line.indexOf('\t');
        if (tab === -1) continue;
        const rel = line.slice(tab + 1);
        if (rel.startsWith(prefix)) continue;
        const [mode, , object] = line.slice(0, tab).split(' ');
        files.set(rel, `${mode}:${object}`);
      }
      base = { head, files, hash: hashEntries(files) };
      if (outsideBaseCache.size >= OUTSIDE_BASE_CACHE_MAX) outsideBaseCache.clear();
      outsideBaseCache.set(root, base);
    }
    const beside = outsideEntries(root, head, git);
    if (beside === null) return null;
    // Nothing differs beside the root: HEAD's content there, already hashed.
    if (!beside.length) return base.hash;
    const files = new Map(base.files);
    for (const [rel, v] of beside) {
      if (v === 'absent') files.delete(rel);
      else files.set(rel, v);
    }
    return hashEntries(files);
  } catch {
    return null;
  }
}

/** 19e660ac: a root's files state with what lies beside it folded in; unchanged for a top-level project (outside ''). */
function sharedState(files: string | null | undefined, outside: string | null): string | null {
  if (!files || outside === null) return null;
  if (outside === '') return files;
  return crypto.createHash('sha256').update(`${files}\0outside\0${outside}`).digest('hex');
}

/**
 * 6e0d2fd6 — files changed since an entry capture: from its per-file map when
 * it recorded one (a dirty tree, a partial run), else from git against its
 * clean head. A change outside `root` is read from git either way, and means
 * the whole suite.
 */
function changedSinceEntry(root: string, entry: any, reportRel: TreeExclude, git: GitRunner = gitRun): { inside: string[]; outside: boolean } | null {
  if (!isFileMap(entry.fileShas)) return changedSince(root, entry.head, reportRel, git);
  const now = treeFiles(root, reportRel, git);
  // 83c1cbca: beside `root`, what matters is whether the work there is what the entry ran with.
  const beside = outsideState(root, entry.head, git);
  if (!now || beside === null) return null;
  const before: Record<string, string> = entry.fileShas;
  const inside = new Set<string>();
  for (const [f, v] of Object.entries(now.files)) if (before[f] !== v) inside.add(f);
  for (const f of Object.keys(before)) if (!(f in now.files)) inside.add(f);
  return { inside: [...inside].sort(), outside: beside !== entry.outsideState };
}

/**
 * acceaa54 — a capture that can run only the changed test files, or null for
 * the whole suite. All of these, or null:
 *  - the step's entry capture is per-test, in this tree, with the report
 *    setting as it is now, and says what it ran on: a whole run on a clean
 *    tree (git against its head), or a recorded file map with the work
 *    beside `root` as it was then (6e0d2fd6, 83c1cbca);
 *  - nothing changed outside `root`, and EVERY file changed since then is
 *    itself a test file: under the test surface AND named as one (a test file
 *    that exports helpers for others is the rare case this misses). A helper,
 *    fixture, setup file, snapshot or runner config changes OTHER files'
 *    results, so it means the whole suite. Anyone's changes count, not just
 *    this card's: another agent's code change moves the other tests too;
 *  - a changed test file still exists, no name could read as an option, and
 *    the runner takes a file list (withTestFiles).
 * Files git ignores (a rebuilt dist/, node_modules) are not seen, exactly as
 * reuse of a clean green does not see them.
 */
function lazyPlan(root: string, setting: TestReportSetting, entry: any, git: GitRunner = gitRun): LazyPlan | null {
  // 6e0d2fd6: an entry that recorded its files works dirty or partial - which is how a TDD coding step is entered.
  if (!(entry?.kind === 'capture' && entry.root === root && entry.available === true && typeof entry.head === 'string'
    && ((entry.clean === true && !entry.lazy) || (isFileMap(entry.fileShas) && typeof entry.outsideState === 'string'))
    && Array.isArray(entry.tests) && ranAsSetNow(entry, setting))) return null;
  const since = changedSinceEntry(root, entry, reportsOwned(root, setting, git), git);
  if (!since || since.outside) return null;
  const changed = since.inside;
  if (!changed.length || changed.length > LAZY_MAX_FILES) return null;
  // Named as a test file itself: a file the runner merely picked up (a helper it reported as broken) does not count.
  // a36047ea: anything else changed - the tests that code affects, when the project says how to find them.
  if (!changed.every(f => isTestPath(f, setting.surface ?? []) && TEST_FILE_NAME.test(f) && !f.startsWith('-'))) return relatedPlan(root, setting, entry, changed);
  const ran = changed.filter(f => fs.existsSync(path.join(root, f)));
  let scripts: Record<string, string> = {};
  try { scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))?.scripts ?? {}; } catch { /* none */ }
  const command = withTestFiles(setting.command, scripts, ran);
  return command ? { entry, ran, changed, command } : null;
}

/** One run at a time per report file: two runs writing one report would read each other's results. */
const reportLocks = new Map<string, Promise<unknown>>();
async function withReportLock<T>(key: string, fn: () => Promise<T>, onOutput?: (chunk: string) => void, onHeld?: () => void): Promise<T> {
  const held = reportLocks.get(key);
  if (held) { onOutput?.('[agenfk] another capture is writing this tree\'s test report: waiting for it to finish\n'); onHeld?.(); }
  const prior = held ?? Promise.resolve();
  const mine = prior.catch(() => undefined).then(fn);
  const tail = mine.catch(() => undefined);
  reportLocks.set(key, tail);
  try { return await mine; }
  finally { if (reportLocks.get(key) === tail) reportLocks.delete(key); }
}

/** The run and the record, once no reuse applies. */
/** runCapture's answer when a lazy run cannot stand for the whole suite: the caller captures the ordinary way. */
const LAZY_FALLBACK = Symbol('lazy-fallback');

type CaptureRunOpts = { onOutput?: (chunk: string) => void; onPhase?: (phase: VerifyPhase) => void; git?: GitRunner };
async function runCapture(item: any, root: string, setting: TestReportSetting | undefined, command: string, cleanSha: string | null, opts: CaptureRunOpts & { lazy: LazyPlan }): Promise<CaptureOutcome | typeof LAZY_FALLBACK>;
async function runCapture(item: any, root: string, setting: TestReportSetting | undefined, command: string, cleanSha: string | null, opts?: CaptureRunOpts): Promise<CaptureOutcome>;
async function runCapture(item: any, root: string, setting: TestReportSetting | undefined, command: string, cleanSha: string | null, opts?: CaptureRunOpts & { lazy?: LazyPlan }): Promise<CaptureOutcome | typeof LAZY_FALLBACK> {
  const lockKey = `${root}\0${reportPathsOf(setting).join('\0')}`;
  const lazy = opts?.lazy;
  // cf6941e0: what the run is, once it has its slot.
  const running: VerifyPhase = !lazy ? { state: 'running', kind: 'whole' }
    : lazy.related ? { state: 'running', kind: 'affected', files: lazy.changed.length } : { state: 'running', kind: 'tests-only', files: lazy.ran.length };
  // f8d0a752: inside the report lock, so a card waiting on the lock holds no suite-run slot.
  // GH #312 review: a wait (the report lock, a suite slot) can last minutes, and another agent may write meanwhile.
  let waited = false;
  const record = await withReportLock(lockKey, async () => {
    const release = await acquireSuiteRun(item.projectId, (w, line) => {
      waited = true;
      opts?.onOutput?.(line);
      opts?.onPhase?.({ state: 'queued', ahead: w.ahead });
    }, item.id);
    try {
      // What was read before a wait is not the tree the run starts on: read it afresh.
      if (waited) gitStateMayHaveMoved();
      opts?.onPhase?.(running);
      return await runAndRead(item, root, setting, command, cleanSha, opts, lazy, opts?.git ?? gitRun);
    } finally { release(); }
  }, opts?.onOutput, () => { waited = true; opts?.onPhase?.({ state: 'waiting', on: 'report' }); });
  if (record === null) return LAZY_FALLBACK;
  // The card may have moved while the command ran: a record for a step it
  // no longer occupies (or was rolled back over) must not be written.
  const fresh: any = await storage.getItem(item.id);
  if (!fresh || fresh.status !== item.status) {
    return { status: 409, error: 'CARD_MOVED', message: `The card moved (${item.status} -> ${fresh?.status ?? 'deleted'}) while the capture ran; nothing was recorded.` };
  }
  await storage.updateItem(item.id, { stepRecords: [...(fresh.stepRecords ?? []), record] } as any);
  // Only a per-test capture is ever reused (an exit code alone comes from a close's test record); never a merged one.
  if (record.available && record.clean && capturedGreen(record) && !record.lazy) noteGreen(item.projectId, root, record.head, item.id);
  // 3ffc9651: and by its state, clean or dirty.
  if (record.available && capturedGreen(record) && !record.lazy) noteGreen(item.projectId, root, stateOfRecord(record), item.id);
  if (record.available && capturedGreen(record) && !record.lazy) noteGreen(item.projectId, root, suiteStateOfRecord(record), item.id);
  return { record };
}

/**
 * Run the command and read its report into a capture record. With a lazy plan,
 * null when the partial run cannot stand for the whole suite: the tree is not
 * what the plan saw, the runner failed without failing a test it ran, or a
 * file it ran is missing from its report (a runner that reports no file path,
 * as pytest's default JUnit does, cannot be merged by file).
 */
async function runAndRead(item: any, root: string, setting: TestReportSetting | undefined, command: string, cleanSha: string | null, opts: { onOutput?: (chunk: string) => void } | undefined, lazy: LazyPlan | undefined, git: GitRunner): Promise<any | null> {
  const record: any = {
    step: item.status, kind: 'capture', at: new Date().toISOString(),
    head: readHead(root, git), clean: cleanSha !== null,
    format: setting ? setting.format : 'exit-code', available: false,
    // What ran, and where: a later card may reuse this record only for the same command in the same tree (961f301d).
    command, root,
    // ...and read from the same reports: a green that read one of two never stands for both (d26832d6 review).
    ...(setting ? { reportPaths: reportPathsOf(setting) } : {}),
    // GH-438: record whether the project's declarative Airlock sandbox was enabled for this capture.
    ...(setting?.sandbox ? { sandbox: true } : {}),
  };
  // Inside the tree lexically AND through symlinks: a report path is never a
  // way to delete or read a file somewhere else.
  const insideTree = (abs: string): boolean => insideRoot(root, abs) !== null;
  let reportAbs: string | null = null;
  // d26832d6 #6: every report the setting names; the first stands for them where one is enough.
  const reportAbsAll: string[] = [];
  if (setting) {
    for (const p of reportPathsOf(setting)) {
      const abs = path.resolve(root, p);
      if (!insideTree(abs)) { record.parseError = `reportPath ${JSON.stringify(p)} is outside the tree`; reportAbsAll.length = 0; break; }
      reportAbsAll.push(abs);
    }
    // A report left by an earlier run must never be read as this one's.
    for (const abs of reportAbsAll) fs.rmSync(abs, { force: true });
    reportAbs = reportAbsAll[0] ?? null;
  }
  const reportRel = reportAbs ? insideRoot(root, reportAbs) : null;
  const owned = setting ? reportsOwned(root, setting, git) : [];
  /*
   * GH #312: the reads before the run come from the verify's memo - the same epoch as the
   * plan and the reuse check above - and the run's spawn ends that epoch, so the reads after
   * it are git's afresh. (The report removed just above is excluded from every state here.)
   */
  const stateBefore = treeContentState(root, owned, git);
  // de5e5a03/83c1cbca: the work beside `root` as the run starts - read on both sides, so a change meanwhile counts.
  const besideBefore = typeof record.head === 'string' ? outsideState(root, record.head, git) : null;
  // 19e660ac: and the content beside the root, which the shared states fold in - only when it held still.
  const outsideBefore = outsideContent(root, git);
  // The plan was made before the run was fenced: the tree must still be what it saw.
  if (lazy && JSON.stringify(changedSinceEntry(root, lazy.entry, owned, git)) !== JSON.stringify({ inside: lazy.changed, outside: false })) return null;
  if (lazy) {
    // acceaa54: only the changed test files run; the rest keep their entry results.
    Object.assign(record, { lazy: true, ranFiles: lazy.ran, lazyCommand: lazy.command, mergedOver: { step: lazy.entry.step, at: lazy.entry.at, head: lazy.entry.head } });
    if (lazy.related) {
      Object.assign(record, { related: true, changedFiles: lazy.changed });
      opts?.onOutput?.(`[agenfk] ${lazy.changed.length} file(s) changed since this step began: running the tests they affect over the entry results\n`);
    } else opts?.onOutput?.(`[agenfk] only test files changed since this step began: running ${lazy.ran.length} of them over the entry results\n`);
  }
  // SX-3 / GH-438: in the Airlock sandbox when project testReport.sandbox is enabled,
  // or when an Airlock sandbox touched this card's tree and the policy enforces.
  // Narrowing (`lazy.command`) has already run on the clean command; wrap it only here.
  const forceSandbox = setting?.sandbox === true;
  const airlockRun = await airlockCommandFor(airlockRunDeps, item.id, lazy ? lazy.command : command, root, {
    forceSandbox,
    projectId: item.projectId,
  });
  if (airlockRun.sandboxed) {
    opts?.onOutput?.(forceSandbox
      ? '[agenfk] Project testReport.sandbox is enabled, so this run is in the Airlock sandbox (agenfk airlock exec).\n'
      : '[agenfk] An Airlock sandbox touched this card, so this run is in the Airlock sandbox (agenfk airlock exec).\n');
  }
  record.exitCode = await runForExitCode(airlockRun.command, root, verifyMaxMs(), opts?.onOutput);
  if (airlockRun.refused) {
    // Fail-closed: never fall back from a lazy run to a second refused full-suite run.
    record.parseError = airlockRun.refused;
    return record;
  }
  // de5e5a03: one read for the fence AND everything the record says the run saw - a later read may see a later tree.
  const after = treeContentRead(root, owned, git);
  const stateAfter = after?.state ?? null;
  if (setting && reportAbs) {
    try {
      if (stateBefore === null || stateAfter === null) throw new Error('the tree could not be read (not a git repository, no commit yet, or git failed), so the results cannot be tied to it');
      if (stateAfter !== stateBefore) {
        if (lazy) return null;
        throw new Error('the tree changed while the command ran, so the results cannot be tied to it');
      }
      // What the run saw, without HEAD: a close that commits exactly this can re-stamp it (e99b5015).
      // 19e660ac: with the content beside a subdirectory root, when it did not change during the run; else no state.
      const outsideAfter = outsideContent(root, git);
      const outsideHeld = outsideBefore !== null && outsideBefore === outsideAfter ? outsideAfter : null;
      const filesState = sharedState(stateAfter.slice(stateAfter.indexOf(':') + 1), outsideHeld);
      if (filesState) record.filesState = filesState;
      record.stateVersion = STATE_VERSION;
      // 6e0d2fd6: which file held what, for the next step's partial run.
      record.fileShas = after!.tree.files;
      // The map covers `root` only: the work beside it is recorded as one state, when the run saw it stay put (83c1cbca).
      const besideAfter = typeof record.head === 'string' ? outsideState(root, record.head, git) : null;
      if (besideBefore !== null && besideBefore === besideAfter) record.outsideState = besideAfter;
      // 32045202: what reuse compares, docs no test names aside.
      const suite = suiteStateOf(root, setting, after!.tree, outsideHeld, git);
      if (suite) record.suiteState = suite;
      // Each report the command should have written, read as one run's results.
      // One that is missing says which: a suite that crashed before writing its
      // report used to read as a vague "no report" (d26832d6 #6).
      let parsed: ReturnType<typeof parseJunitXml> = { tests: [], brokenFiles: [], duplicateNames: [] } as any;
      for (const abs of reportAbsAll) {
        if (!insideTree(abs)) throw new Error('the report resolves outside the tree');
        // A narrowed (lazy) run need not write every suite's report: it falls back to the full suite.
        if (!fs.existsSync(abs) && lazy) return null;
        if (!fs.existsSync(abs)) throw new Error(`${path.relative(root, abs)} was not written${reportAbsAll.length > 1 ? ' (did that suite fail before it wrote its report?)' : ''}`);
        const text = fs.readFileSync(abs, 'utf8');
        const one = setting.format === 'vitest-json' ? parseVitestJson(text, root) : parseJunitXml(text, root);
        const seen = new Set(parsed.tests.map(t => t.name));
        parsed = {
          tests: [...parsed.tests, ...one.tests],
          brokenFiles: [...parsed.brokenFiles, ...one.brokenFiles],
          duplicateNames: [...new Set([...parsed.duplicateNames, ...one.duplicateNames, ...one.tests.filter(t => seen.has(t.name)).map(t => t.name)])],
        } as any;
      }
      if (lazy) {
        // a36047ea: a related run's files are the ones its report names; the changed test files must be among them.
        const ran = new Set(lazy.related ? [...parsed.tests.map(t => t.file), ...parsed.brokenFiles.map(b => b.file)] : lazy.ran);
        const changed = new Set([...lazy.changed, ...(lazy.related ? ran : [])]);
        const ranTests = parsed.tests.filter(t => ran.has(t.file));
        const ranBroken = parsed.brokenFiles.filter(b => ran.has(b.file));
        // de5e5a03: a related run that found no test at all traced nothing - it cannot stand for the suite.
        if (lazy.related && !ran.size) return null;
        if (lazy.related) record.ranFiles = [...ran].sort();
        // Every file it ran must be in its report, under that very path.
        const reported = new Set<string>([...ranTests.map(t => t.file), ...ranBroken.map(b => b.file)]);
        if (lazy.ran.some(f => !reported.has(f))) return null;
        // A non-zero exit no test it ran explains (no files found, an unhandled error, a coverage gate): not mergeable.
        const ranFailed = ranTests.some(t => t.status === 'failed') || ranBroken.length > 0;
        if (record.exitCode !== 0 && !ranFailed) return null;
        // The entry's results for every file that did not change, this run's for the files it ran.
        const tests = [...(lazy.entry.tests ?? []).filter((t: any) => !changed.has(t.file)), ...ranTests];
        const counts = new Map<string, number>();
        for (const t of tests) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
        parsed = {
          tests,
          brokenFiles: [...(lazy.entry.brokenFiles ?? []).filter((b: any) => !changed.has(b.file)), ...ranBroken],
          duplicateNames: [...new Set([...parsed.duplicateNames, ...(lazy.entry.duplicateNames ?? []), ...[...counts].filter(([, n]) => n > 1).map(([name]) => name)])],
        };
        const failing = parsed.tests.some(t => t.status === 'failed') || parsed.brokenFiles.length > 0;
        record.exitCode = failing ? (record.exitCode || 1) : record.exitCode;
      }
      // A name two tests share cannot be compared by name, so it is left out and
      // listed; a check that needs it finds it missing, never passed. The rest
      // of the report stays usable - real suites do carry the odd duplicate.
      const ambiguous = new Set(parsed.duplicateNames);
      // The project's declared test paths are the surface (9afdba7d); the tree is listed only to suggest some
      // when a name is no file and none are declared. The report this run wrote is never hashed.
      const listTree = () => git.run(['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeout: 15_000, maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
      const surface = surfaceOf(root, [...new Set([...parsed.tests.map(t => t.file), ...parsed.brokenFiles.map(b => b.file)])], setting.surface ?? [], { listTree, exclude: owned });
      record.available = true;
      record.tests = parsed.tests.filter(t => !ambiguous.has(t.name));
      if (ambiguous.size) record.duplicateNames = [...ambiguous];
      record.brokenFiles = parsed.brokenFiles;
      record.surface = { files: surface.files };
      record.surfaceComplete = surface.missing.length === 0;
      // Which files a surface holds changed with 9afdba7d: an older capture cannot be compared with a newer one,
      // nor one taken under different declared paths.
      record.surfaceScope = 'declared';
      record.surfaceDeclared = [...(setting.surface ?? [])];
      if (surface.suggested) record.surfaceSuggested = surface.suggested;
      if (surface.missing.length) record.surfaceMissing = surface.missing;
    } catch (e: any) {
      record.parseError = `could not use the ${setting.format} report at ${reportPathsOf(setting).join(', ')}: ${e?.message ?? e}`;
    }
  }
  return record;
}

/**
 * 961f301d — greens on record, by project, tree and commit: the cards that may
 * hold one. Built from ONE scan per project per server process, then kept at
 * the two places a green is written (a clean per-test capture that exited 0,
 * and the commit a close stamps on its test record), so a capture never reads the whole
 * project on the request path. Only a hint: every candidate is re-checked in
 * full before it is used, so a stale entry costs a lookup, never a wrong green.
 * After a restart it is rebuilt on first use.
 */
const greensAt = new Map<string, Set<string>>();
/** The one scan per project: awaited by every lookup, dropped if it fails so the next one retries. */
const greensIndexed = new Map<string, Promise<void>>();
const greenKey = (projectId: string, root: string, sha: string) => `${projectId}\0${root}\0${sha}`;
function noteGreen(projectId: string, root: string | null, sha: string | null | undefined, itemId: string): void {
  if (!root || !sha) return;
  const key = greenKey(projectId, root, sha);
  const cards = greensAt.get(key) ?? new Set<string>();
  cards.add(itemId);
  greensAt.set(key, cards);
}
function indexProjectGreens(projectId: string): Promise<void> {
  let scan = greensIndexed.get(projectId);
  if (!scan) {
    scan = (async () => {
      // The tree each green RAN in is on its record: a card's current tree may be another by now.
      for (const card of (await storage.listItems({ projectId } as any)) as any[]) {
        // A superseded green (a rollback set it aside) is still a green of the content it ran on (d26832d6 #0).
        for (const r of [...(card.stepRecords ?? []), ...(card.supersededRecords ?? [])]) if (r?.kind === 'capture' && r.available === true && capturedGreen(r) && !r.reusedFrom && !r.lazy) {
          if (r.clean === true) noteGreen(projectId, r.root, r.head, card.id);
          noteGreen(projectId, r.root, stateOfRecord(r), card.id);
          noteGreen(projectId, r.root, suiteStateOfRecord(r), card.id);
        }
        for (const x of testRecords(card.tests)) if (x.status === 'PASSED' && x.commit) noteGreen(projectId, x.commitRoot, x.commit, card.id);
      }
    })();
    scan.catch(() => greensIndexed.delete(projectId));
    greensIndexed.set(projectId, scan);
  }
  return scan.catch(() => undefined);
}

/**
 * A capture that RAN (not one reused from another card) green, per test, in
 * `root`, with the report setting as it is now: command, format and declared
 * surface. Where and at which commit it counts is the caller's to add.
 */
function isOwnGreenRun(r: any, setting: TestReportSetting, root: string): boolean {
  return isOwnRun(r, setting, root) && capturedGreen(r);
}

/**
 * d26832d6 #0 — a green of exactly this content, by the same command and
 * format, taken under OTHER declared test paths. The tests it found are the
 * tests the suite would find again; only which files count as the test
 * surface depends on the declared paths, and that is read from the tree -
 * the same content the green ran on. So the report is re-read, not re-run
 * (the field card ran its whole suite again for a surface declaration).
 */
function resurfacedGreen(candidates: any[], setting: TestReportSetting, root: string, sha: string | null, state: string | null, base: any, suite: string | null = null, git: GitRunner = gitRun): any | null {
  const sameRun = (r: any) => r?.kind === 'capture' && r.root === root && r.available === true && !r.reusedFrom && !r.lazy && capturedGreen(r)
    && r.command === setting.command && r.format === setting.format && r.surfaceScope === 'declared' && Array.isArray(r.tests)
    && JSON.stringify(r.reportPaths ?? null) === JSON.stringify(reportPathsOf(setting))
    && Boolean(r.sandbox) === Boolean(setting.sandbox)
    && ((sha !== null && r.clean === true && r.head === sha) || (state !== null && stateOfRecord(r) === state) || (suite !== null && suiteStateOfRecord(r) === suite));
  let best: { card: any; r: any } | null = null;
  for (const card of candidates) for (const r of [...(card.stepRecords ?? []), ...(card.supersededRecords ?? [])]) if (sameRun(r) && (!best || String(r.at) > String(best.r.at))) best = { card, r };
  if (!best) return null;
  const { supersededAt: _s, rolledBackTo: _t, surfaceMissing: _m, surfaceSuggested: _g, ...green } = best.r;
  const listTree = () => git.run(['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeout: 15_000, maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
  const files = [...new Set([...(green.tests ?? []).map((t: any) => t.file), ...(green.brokenFiles ?? []).map((b: any) => b.file)])];
  const surface = surfaceOf(root, files, setting.surface ?? [], { listTree, exclude: reportsOwned(root, setting, git) });
  return {
    ...green, ...base,
    surface: { files: surface.files }, surfaceComplete: surface.missing.length === 0, surfaceScope: 'declared', surfaceDeclared: [...(setting.surface ?? [])],
    ...(surface.suggested ? { surfaceSuggested: surface.suggested } : {}), ...(surface.missing.length ? { surfaceMissing: surface.missing } : {}),
    surfaceRereadFrom: { itemId: best.card.id, step: best.r.step, at: best.r.at },
    reusedFrom: { itemId: best.card.id, step: best.r.step, at: best.r.at },
  };
}

/** isOwnGreenRun, green or not. */
function isOwnRun(r: any, setting: TestReportSetting, root: string): boolean {
  return r?.kind === 'capture' && r.root === root && r.available === true && !r.reusedFrom && !r.lazy && ranAsSetNow(r, setting);
}

/** A capture taken with the report setting as it is now: command, format and declared surface. */
function ranAsSetNow(r: any, setting: TestReportSetting): boolean {
  return r.command === setting.command && r.format === setting.format && r.surfaceScope === 'declared'
    && JSON.stringify(r.reportPaths ?? null) === JSON.stringify(reportPathsOf(setting))
    && JSON.stringify(r.surfaceDeclared ?? []) === JSON.stringify(setting.surface ?? [])
    && Boolean(r.sandbox) === Boolean(setting.sandbox);
}

/**
 * 961f301d — a green already on record for exactly this tree, as a capture.
 * The tree must be CLEAN at a commit a run of the same command was recorded
 * against, by a card of this project working in THIS tree (CGLAB-366: another
 * checkout at the same commit can differ in what git ignores - node_modules, a
 * build, an .env). With a test report it is an earlier capture with per-test
 * results (same format and declared surface); without one, a PASSED test
 * record stamped with that commit (what a close stamps) - the exit code is all
 * a capture would have known. Null: capture it.
 *
 * 3ffc9651: a per-test green also transfers at the same `state` - every
 * file's content - so a DIRTY tree reuses a green taken on exactly its
 * content, the card's own included. Only a run that fenced its tree carries a
 * state (its filesState), so a run that saw the tree change never matches.
 */
async function reusableCapture(item: any, project: any, root: string, sha: string | null, state: string | null = null, suite: string | null = null, git: GitRunner = gitRun): Promise<any | null> {
  if (!sha && !state && !suite) return null;
  const setting: TestReportSetting | undefined = effectiveTestReportOf(project);
  // As the capture resolves it (captureStepRecord), the repository's file included.
  const command = effectiveVerifyCommand(project).command;
  if (!command) return null;
  await indexProjectGreens(item.projectId);
  const candidates: any[] = [];
  const ids = new Set<string>([...(sha ? greensAt.get(greenKey(item.projectId, root, sha)) ?? [] : []), ...(state ? greensAt.get(greenKey(item.projectId, root, state)) ?? [] : []), ...(suite ? greensAt.get(greenKey(item.projectId, root, suite)) ?? [] : [])]);
  for (const id of ids) {
    const card: any = await storage.getItem(id);
    if (card && card.projectId === item.projectId) candidates.push(card);
  }
  const base = { step: item.status, kind: 'capture', at: new Date().toISOString(), head: sha ?? readHead(root, git), clean: sha !== null, command, root };
  if (setting) {
    const same = (r: any) => isOwnGreenRun(r, setting, root) && ((sha !== null && r.clean === true && r.head === sha) || (state !== null && stateOfRecord(r) === state) || (suite !== null && suiteStateOfRecord(r) === suite));
    let best: { card: any; r: any } | null = null;
    for (const card of candidates) for (const r of [...(card.stepRecords ?? []), ...(card.supersededRecords ?? [])]) if (same(r) && (!best || String(r.at) > String(best.r.at))) best = { card, r };
    if (!best) return resurfacedGreen(candidates, setting, root, sha, state, base, suite, git);
    const { supersededAt: _s, rolledBackTo: _t, ...green } = best.r;
    return { ...green, ...base, reusedFrom: { itemId: best.card.id, step: best.r.step, at: best.r.at } };
  }
  if (!sha) return null;
  let found: { card: any; t: any } | null = null;
  for (const card of candidates) for (const x of testRecords(card.tests)) {
    if (x.status === 'PASSED' && x.commit === sha && x.commitRoot === root && x.command === command && (!found || String(x.executedAt) > String(found.t.executedAt))) found = { card, t: x };
  }
  if (!found) return null;
  return { ...base, format: 'exit-code', available: false, exitCode: 0, reusedFrom: { itemId: found.card.id, testId: found.t.id } };
}

app.post("/items/:id/step-records/capture", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  const outcome = await captureStepRecord(item);
  if ('error' in outcome) {
    return res.status(outcome.status).json({
      error: outcome.error, message: outcome.message,
      ...(outcome.fingerprint ? { fingerprint: outcome.fingerprint } : {}),
    });
  }
  res.json(outcome.record);
}));

/**
 * What to run in a newly cut worktree (CGLAB-203).
 *
 * Behind the internal token for exactly the reason `verify-command` is, and it
 * would be easy to put on `PUT /projects/:id` instead because it FEELS like a
 * preference: it is a shell string this machine later runs in a directory it
 * just created. That is the same mass-assignment-to-RCE shape as bug e60e20aa,
 * arriving under a friendlier name.
 */
app.put("/projects/:id/setup-command", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { setupCommand } = req.body ?? {};
  if (typeof setupCommand !== 'string') {
    return res.status(400).json({ error: "setupCommand (string) required" });
  }
  try {
    const updated = await storage.updateProject(req.params.id, { setupCommand } as any);
    io.emit('items_updated');
    res.json(updated);
  } catch (error) {
    res.status(404).json({ error: "Project not found" });
  }
}));

/**
 * Repoint a project at the repository it actually lives in (CGLAB-185).
 *
 * Behind the internal token for the same reason `verify-command` is, and the
 * reason `PUT /projects/:id` deliberately refuses this field: `projectRoot` is a
 * CWD. It is where `git add -A && git commit` runs and where worktrees are cut
 * from, so an unauthenticated caller setting it is mass assignment with
 * execution consequences — bug e60e20aa.
 *
 * It exists at all because there was NO way to correct a wrong one. The value is
 * otherwise only ever written as a side effect of validating from inside a
 * directory, which means a project that picked up the wrong root kept it. That
 * is not hypothetical: four projects on this machine have `projectRoot` set to
 * $HOME, so an auto-worktree would cut a branch from the user's home directory
 * and an auto-commit would run `git add -A` over their dotfiles.
 *
 * `isPersistableProjectRoot` is the same guard the walk-up already uses. Worth
 * saying that it was written for exactly this class of mistake and had no
 * caller that could FIX one.
 */
app.put("/projects/:id/project-root", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  const { projectRoot } = req.body ?? {};
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) {
    return res.status(400).json({ error: "projectRoot (non-empty string) required" });
  }
  const candidate = projectRoot.trim();
  // Absolute only. A relative path resolves against whatever cwd the SERVER
  // happens to have, which is nobody's intent and is not even visible to the
  // person typing it.
  if (!path.isAbsolute(candidate)) {
    return res.status(400).json({ error: `Refusing a path that is not absolute: ${candidate}` });
  }
  if (!isPersistableProjectRoot(candidate, os.homedir())) {
    return res.status(400).json({
      error: `Refusing ${candidate}: a project root must not be your home directory, ~/.agenfk, or /. Those are what a bad walk-up finds, and a worktree or an auto-commit there runs over your own files.`,
    });
  }
  // It has to BE a directory, and one that is there. A path that does not exist
  // fails later, at worktree time, with an error about git rather than about
  // the setting that caused it.
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    return res.status(400).json({ error: `Not a directory: ${candidate}` });
  }
  // One card's tree, never the project's: and Airlock pins the repository it reads from the root.
  if (await checkoutKind(candidate) === 'linked') {
    return res.status(400).json({ error: `Refusing ${candidate}: it is a linked git worktree, one card's tree and never the project's root. Use the main checkout.` });
  }
  try {
    const updated = await storage.updateProject(req.params.id, { projectRoot: candidate } as any);
    if (!updated) return res.status(404).json({ error: "Project not found" });
    forgetProjectRemote(req.params.id);
    // A person set it (a sandbox may not): Airlock reads its origin again.
    airlockRepos.forget(req.params.id);
    io.emit('items_updated');
    res.json(updated);
  } catch {
    res.status(404).json({ error: "Project not found" });
  }
}));

app.delete("/projects/:id", asyncHandler(async (req: any, res: any) => {
  // Purge verify logs BEFORE the rows go. They are keyed by item id, and
  // deleteProject hard-deletes the items — so once the rows are gone nothing can
  // ever name those directories again, and <tmpdir>/agenfk-verify-<uid>/<itemId>/
  // would sit on disk indefinitely holding the full raw output of every command
  // that project ever ran. That output routinely echoes environment: tokens,
  // connection strings. The trash path already purges; this is the same promise.
  try {
    const items = await storage.listItems({ projectId: req.params.id, limit: 1_000_000 });
    for (const item of items) purgeItemLogs(item.id);
  } catch {
    // Advisory — never fail a project delete over a log directory.
  }
  await storage.deleteProject(req.params.id);
  io.emit('items_updated');
  res.status(204).send();
}));

// ── Project Flow assignment ───────────────────────────────────────────────────

app.post("/projects/:id/flow", asyncHandler(async (req: any, res: any) => {
  const project = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  const { flowId } = req.body;
  if (flowId === undefined) return res.status(400).json({ error: "flowId is required" });

  // Validate that the flow exists (unless clearing with null/empty string)
  if (flowId) {
    const flow = await storage.getFlow(flowId);
    if (!flow) return res.status(404).json({ error: "Flow not found" });
  }

  const updated = await storage.updateProject(req.params.id, { flowId: flowId || undefined });

  // Run card migration if flowId is being set
  if (flowId) {
    const items = await storage.listItems({ projectId: req.params.id });
    const flows = await storage.listFlows();
    const activeFlow = getActiveFlow(flowId, flows);
    const oldFlow = (project as any).flowId
      ? (await storage.getFlow((project as any).flowId)) ?? DEFAULT_FLOW
      : DEFAULT_FLOW;
    const migrationPlan = migrateCardsToFlow(items, oldFlow, activeFlow);
    await applyMigrationPlan(migrationPlan, activeFlow);
  }

  io.emit('flow:updated', { projectId: req.params.id, flowId: flowId || null });
  io.emit('items_updated');
  res.json(updated);
}));

app.get("/projects/:id/flow", asyncHandler(async (req: any, res: any) => {
  let project = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  // Opt-in on-demand refresh (used by `agenfk flow show`): pull the project's
  // currently-assigned Hub flow now instead of waiting for the 5-minute poll.
  // Never throws — on any Hub error we fall through to the local flow below.
  const refreshRequested = (() => {
    const q = req.query.refresh;
    const v = Array.isArray(q) ? q[q.length - 1] : q; // last value wins on ?refresh=..&refresh=..
    return v === "true" || v === "1";
  })();
  if (refreshRequested && hubClient.isEnabled && hubClient.hubConfig) {
    await refreshProjectFlowFromHub({
      storage: storage as SQLiteStorageProvider,
      hubEnabled: hubClient.isEnabled,
      hubConfig: hubClient.hubConfig,
      projectId: req.params.id,
      remoteUrl: await resolveProjectRepo(req.params.id),
      fetchImpl: hubFetch,
      emit: (event, payload) => io.emit(event, payload),
      etagCache: flowSyncEtagCache,
    });
    // The reconcile may have rebound the project to a new flow id.
    project = (await storage.getProject(req.params.id)) ?? project;
  }

  if (!(project as any).flowId) {
    return res.json(DEFAULT_FLOW);
  }

  const flows = await storage.listFlows();
  const activeFlow = getActiveFlow((project as any).flowId, flows);
  res.json(activeFlow);
}));

// ── Org-available flows (Hub-published set) + client self-selection ──────────
app.get("/flows/org-available", asyncHandler(async (_req: any, res: any) => {
  if (!hubClient.isEnabled || !hubClient.hubConfig) {
    return res.json({ flows: [], defaultFlowId: null, hubEnabled: false });
  }
  const { url, token } = hubClient.hubConfig;
  try {
    const r = await hubFetch(`${url.replace(/\/$/, "")}/v1/flows/available`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    if (!r.ok) return res.status(502).json({ error: `Hub returned ${r.status}`, hubEnabled: true });
    const body = await r.json();
    return res.json({ flows: body.flows ?? [], defaultFlowId: body.defaultFlowId ?? null, hubEnabled: true });
  } catch (e: any) {
    return res.status(502).json({ error: `Hub unreachable: ${e?.message ?? "error"}`, hubEnabled: true });
  }
}));

app.post("/projects/:id/flow/select-org", asyncHandler(async (req: any, res: any) => {
  const project = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });
  const flowId = req.body?.flowId;
  if (flowId === undefined) return res.status(400).json({ error: "flowId is required" });
  if (!hubClient.isEnabled || !hubClient.hubConfig) {
    return res.status(400).json({ error: "Hub is not configured; cannot select an org flow" });
  }
  const { url, token } = hubClient.hubConfig;
  const oldFlowId = (project as any).flowId ?? null;

  // The hub keys selections on the global repo (remote URL). Resolve this
  // project's git remote; fall back to the legacy projectId key only when the
  // project has no remote.
  const repo = await resolveProjectRepo(req.params.id);
  const selectionBody = repo
    ? { repo, flowId: flowId || null }
    : { projectId: req.params.id, flowId: flowId || null };

  // 1) Write the selection to the hub.
  let sel: any;
  try {
    sel = await hubFetch(`${url.replace(/\/$/, "")}/v1/flows/selection`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(selectionBody),
    });
  } catch (e: any) {
    return res.status(502).json({ error: `Hub unreachable: ${e?.message ?? "error"}` });
  }
  if (!sel.ok) {
    let msg = `Hub returned ${sel.status}`;
    try { const b = await sel.json(); if (b?.error) msg = b.error; } catch { /* ignore */ }
    const status = (sel.status === 400 || sel.status === 401 || sel.status === 403 || sel.status === 404) ? sel.status : 502;
    return res.status(status).json({ error: msg });
  }

  // 2) Clear path: unbind locally (reconcile never unbinds). Migrate in-flight
  // cards off the old flow's custom statuses to DEFAULT_FLOW first, so items
  // aren't orphaned on statuses the default flow doesn't have (same as the
  // bind path below and POST /projects/:id/flow).
  if (!flowId) {
    if (oldFlowId) {
      const oldFlow = (await storage.getFlow(oldFlowId)) ?? DEFAULT_FLOW;
      const items = await storage.listItems({ projectId: req.params.id });
      const migrationPlan = migrateCardsToFlow(items, oldFlow, DEFAULT_FLOW);
      await applyMigrationPlan(migrationPlan, DEFAULT_FLOW);
      await storage.updateProject(req.params.id, { flowId: undefined });
    }
    io.emit("flow:updated", { projectId: req.params.id, flowId: null });
    io.emit("items_updated");
    return res.json(DEFAULT_FLOW);
  }

  // 3) Reconcile the selected flow into local storage. Bust the per-project
  // ETag first so we always get a fresh 200 (not a stale 304) right after a
  // selection change.
  flowSyncEtagCache.delete(req.params.id);
  const outcome = await refreshProjectFlowFromHub({
    storage: storage as SQLiteStorageProvider,
    hubEnabled: hubClient.isEnabled,
    hubConfig: hubClient.hubConfig,
    projectId: req.params.id,
    remoteUrl: repo,
    fetchImpl: hubFetch,
    emit: (event: string, payload: any) => io.emit(event, payload),
    etagCache: flowSyncEtagCache,
  });
  if (!outcome || (outcome.outcome !== "updated" && outcome.outcome !== "not-modified")) {
    return res.status(502).json({
      error: "Selection saved on the hub but the local flow reconcile failed; try again.",
      reconciled: false,
    });
  }

  // 4) Migrate in-flight cards off now-invalid statuses (same as POST /projects/:id/flow).
  const updated = await storage.getProject(req.params.id);
  const newFlowId = (updated as any)?.flowId ?? null;
  const flows = await storage.listFlows();
  if (newFlowId && newFlowId !== oldFlowId) {
    const items = await storage.listItems({ projectId: req.params.id });
    const newFlow = getActiveFlow(newFlowId, flows);
    const oldFlow = oldFlowId ? (await storage.getFlow(oldFlowId)) ?? DEFAULT_FLOW : DEFAULT_FLOW;
    const migrationPlan = migrateCardsToFlow(items, oldFlow, newFlow);
    await applyMigrationPlan(migrationPlan, newFlow);
  }
  const activeFlow = newFlowId ? getActiveFlow(newFlowId, flows) : DEFAULT_FLOW;
  io.emit("flow:updated", { projectId: req.params.id, flowId: newFlowId });
  io.emit("items_updated");
  res.json(activeFlow);
}));

// ── Built-in default flow (always the hardcoded DEFAULT_FLOW, project-independent) ──
app.get("/flows/default", asyncHandler(async (_req: any, res: any) => {
  res.json(DEFAULT_FLOW);
}));

// ── Flows API ─────────────────────────────────────────────────────────────────

app.get("/flows", asyncHandler(async (_req: any, res: any) => {
  const flows = await storage.listFlows();
  res.json(flows);
}));

// ── Observability: PR registration ──────────────────────────────────────────
// Agent-declared sizing on PR open + re-declares on push. Server computes a
// shadow sizing by walking the item tree from the anchor item — logged for
// discrepancy detection but never overrides the agent's number.

// Walks the item subtree anchored at `rootItemId` and returns per-tier counts,
// including `leafStory` (STORYs with no children). The leaf-story count lets the
// hub size a PR by its atomic work without double-counting container tiers.
async function computeShadowSizing(rootItemId: string): Promise<SizingCounts> {
  const empty: SizingCounts = { epic: 0, story: 0, task: 0, bug: 0, leafStory: 0 };
  const root = await storage.getItem(rootItemId);
  if (!root) return empty;
  const collected: Array<{ id: string; type: string; parentId?: string | null }> = [];
  const stack: any[] = [root];
  const seen = new Set<string>();
  while (stack.length) {
    const node = stack.pop()!;
    if (seen.has(node.id)) continue;
    seen.add(node.id);
    collected.push({ id: node.id, type: node.type, parentId: node.parentId ?? null });
    const children = await storage.listChildren(node.id);
    for (const c of children) stack.push(c);
  }
  return computeSizingFromItems(collected);
}

app.post("/prs", asyncHandler(async (req: any, res: any) => {
  const { itemId, prNumber, repo, sizing, model, harness } = req.body || {};
  if (!itemId || typeof prNumber !== 'number' || !repo) {
    return res.status(400).json({ error: 'itemId, prNumber, repo required' });
  }
  // sizing is OPTIONAL: when omitted, derive it from the item tree (shadow). This
  // is the auto-registration path used by `agenfk pr create`, where one CLI call
  // both opens and registers the PR. When provided, it must be well-formed.
  const sizingProvided = sizing != null;
  if (sizingProvided
    && (typeof sizing.epic !== 'number' || typeof sizing.story !== 'number'
      || typeof sizing.task !== 'number' || typeof sizing.bug !== 'number')) {
    return res.status(400).json({ error: 'sizing{epic,story,task,bug} must be numeric when provided' });
  }
  if (typeof model !== 'string' || !model.trim() || typeof harness !== 'string' || !harness.trim()) {
    return res.status(400).json({ error: 'model and harness are required (your actual model id + harness; do not omit or copy an example)' });
  }

  // POST /prs is idempotent on (repo, prNumber). Newness is decided ATOMICALLY
  // by the upsert, not by a separate pre-read: insertPr does INSERT … ON CONFLICT
  // DO UPDATE without touching `id`, so the returned row keeps our freshly minted
  // id only when this call won the insert. Two concurrent first-registrations
  // therefore can't both see "not registered" and both emit pr.opened — exactly
  // one wins the unique index. (Security: bug fe03d054.)
  const newId = crypto.randomUUID();
  const shadowCounts = await computeShadowSizing(itemId);
  // Stored sizingShadow keeps the flat PrSizing shape; leafStory rides separately
  // in the hub payload so the hub can size by leaf work.
  const shadow = { epic: shadowCounts.epic, story: shadowCounts.story, task: shadowCounts.task, bug: shadowCounts.bug };
  const effectiveSizing = sizingProvided ? sizing : shadow;
  const now = new Date().toISOString();
  const pr = await storage.insertPr({
    id: newId,
    prNumber,
    repo,
    itemId,
    openedAt: now,
    sizing: effectiveSizing,
    sizingDeclaredAt: now,
    sizingShadow: shadow,
    lastSizingCheckAt: now,
  });
  const isNewRegistration = pr.id === newId;

  const matches =
    effectiveSizing.epic === shadow.epic && effectiveSizing.story === shadow.story
    && effectiveSizing.task === shadow.task && effectiveSizing.bug === shadow.bug;
  if (!matches) {
    console.log(
      `[PR_SIZING] discrepancy on ${repo}#${prNumber} (item ${itemId}): ` +
      `agent=${JSON.stringify(effectiveSizing)} shadow=${JSON.stringify(shadow)}`,
    );
  }

  const item = await storage.getItem(itemId);
  recordHubEvent({
    type: isNewRegistration ? 'pr.opened' : 'pr.updated',
    projectId: item?.projectId,
    // The anchor card: the hub resolves a PR's receipts to it (GH-256).
    itemId,
    // model/harness are agent-declared (the CLI/MCP caller knows its own runtime;
    // the server process cannot infer them). Optional — omitted when not supplied.
    payload: {
      prNumber, repo, sizing: effectiveSizing, sizingShadow: shadow,
      leafStory: shadowCounts.leafStory,
      ...(typeof model === 'string' && model ? { model } : {}),
      ...(typeof harness === 'string' && harness ? { harness } : {}),
    },
  });

  res.status(201).json(pr);
}));

app.put("/prs/:repo/:number", asyncHandler(async (req: any, res: any) => {
  const repo = decodeURIComponent(req.params.repo);
  const prNumber = Number(req.params.number);
  if (!Number.isFinite(prNumber)) {
    return res.status(400).json({ error: 'PR number must be an integer' });
  }
  const { sizing, model, harness } = req.body || {};
  if (!sizing
    || typeof sizing.epic !== 'number' || typeof sizing.story !== 'number'
    || typeof sizing.task !== 'number' || typeof sizing.bug !== 'number') {
    return res.status(400).json({ error: 'sizing{epic,story,task,bug} required' });
  }
  if (typeof model !== 'string' || !model.trim() || typeof harness !== 'string' || !harness.trim()) {
    return res.status(400).json({ error: 'model and harness are required (your actual model id + harness; do not omit or copy an example)' });
  }

  const existing = await storage.getPrByRepoNumber(repo, prNumber);
  if (!existing) return res.status(404).json({ error: `PR ${repo}#${prNumber} not registered` });

  const shadowCounts = await computeShadowSizing(existing.itemId);
  const shadow = { epic: shadowCounts.epic, story: shadowCounts.story, task: shadowCounts.task, bug: shadowCounts.bug };
  const updated = await storage.updatePrSizing(repo, prNumber, sizing, shadow);

  const matches =
    sizing.epic === shadow.epic && sizing.story === shadow.story
    && sizing.task === shadow.task && sizing.bug === shadow.bug;
  if (!matches) {
    console.log(
      `[PR_SIZING] discrepancy on ${repo}#${prNumber}: agent=${JSON.stringify(sizing)} shadow=${JSON.stringify(shadow)}`,
    );
  }

  const anchorItem = await storage.getItem(existing.itemId);
  recordHubEvent({
    type: 'pr.updated',
    projectId: anchorItem?.projectId,
    itemId: existing.itemId,
    payload: {
      prNumber, repo, sizing, sizingShadow: shadow,
      leafStory: shadowCounts.leafStory,
      ...(typeof model === 'string' && model ? { model } : {}),
      ...(typeof harness === 'string' && harness ? { harness } : {}),
    },
  });

  res.json(updated);
}));

// ── Observability: token events read API ────────────────────────────────────
// Historical token-event reads are left available for compatibility. Runtime
// ingestion and Hub forwarding are disabled; agents no longer self-report or
// stream token consumption into the Hub.

app.get("/token-events", asyncHandler(async (req: any, res: any) => {
  const { itemId, projectId, client, since, until, limit } = req.query as Record<string, string | undefined>;
  const ALLOWED_CLIENTS = new Set<string>(TOKEN_CLIENTS);
  if (client && !ALLOWED_CLIENTS.has(client)) {
    return res.status(400).json({ error: `Invalid client '${client}'. Must be one of: ${[...ALLOWED_CLIENTS].join(', ')}` });
  }
  const limitNum = limit !== undefined ? Number(limit) : undefined;
  if (limit !== undefined && (!Number.isFinite(limitNum) || (limitNum as number) <= 0)) {
    return res.status(400).json({ error: 'limit must be a positive integer' });
  }
  const events = await storage.queryTokenEvents({
    itemId, projectId, client: client as any, since, until,
    limit: limitNum,
  });
  res.json(events);
}));

/**
 * GH-394: a project's usage on no card over its last `days` local days
 * (default 30), from this installation's own store: the total, by model, and
 * per day. The board's project page reads it.
 */
app.get("/usage/no-card", asyncHandler(async (req: any, res: any) => {
  const { projectId, days } = req.query as Record<string, unknown>;
  if (typeof projectId !== 'string' || !projectId) return res.status(400).json({ error: 'projectId is required' });
  const span = days === undefined ? 30 : Number(days);
  if (!Number.isInteger(span) || span < 1 || span > 366) return res.status(400).json({ error: 'days must be a whole number from 1 to 366' });
  const since = localMidnight(new Date(), span - 1).toISOString();
  const byDay = await noCardUsageByDay(storage, { projectId, since });
  const all = mergeUsage(byDay.map(d => d.usage));
  res.json({
    projectId,
    days: span,
    since,
    total: all.total,
    byModel: all.byModel,
    byDay: byDay.map(d => ({ day: d.day, total: d.usage.total, byModel: d.usage.byModel })),
  });
}));

/**
 * GH-397: the price table this server prices turns with at ingestion, with
 * when it was fetched, so the board prices older usage (turns with no stored
 * price) from the same rates. No table yet: no prices.
 */
app.get("/usage/prices", asyncHandler(async (_req: any, res: any) => {
  const table = usagePriceTable ? await usagePriceTable.get() : null;
  res.json(table ?? { prices: [], fetchedAt: null });
}));

// ── Agent runs (orchestrated worker transcripts per item) ──────────────────
const RUN_ACTORS = new Set(['orchestrator', 'worker', 'reviewer']);
const RUN_STATUSES = new Set(['running', 'done', 'failed']);
const RUN_EVENT_KINDS = new Set(['dispatch', 'think', 'tool', 'result', 'diff', 'verdict', 'note']);

// Register a run when the orchestrator dispatches a worker (establishes the
// session↔card link that heuristic attribution cannot).
/**
 * One git runner for the validate path.
 *
 * Captured stderr and a timeout, like the other call sites here: git's
 * `fatal:` lines belong in the log rather than on the server's stderr, and a
 * synchronous git on a stalled mount must not pin the event loop for the
 * whole server.
 */
const gitRun: GitRunner = rawGitRunner({ timeout: 5_000 });

/**
 * The card a session works on, recorded for a gatekeeper that cannot write it itself: one inside
 * the Airlock sandbox, where ~/.agenfk is unwritable (BUG 3afbbf7e). Keyed to the session, the
 * note the run recorder and Airlock read; never the shared one, which every session without an
 * id reads. A sandbox's note is kept under its launch (sandboxSessionKey).
 */
app.post("/active-work", asyncHandler(async (req: any, res: any) => {
  const { itemId, sessionId } = req.body || {};
  if (typeof itemId !== 'string' || !itemId) return res.status(400).json({ error: 'itemId is required' });
  // A plain note's file name is the session id: at most 200, under the 255-byte limit. A
  // sandbox's note is under a fixed-length hash, so its session id may run to 256.
  const maxSession = typeof req.airlockSession === 'string' ? 256 : 200;
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > maxSession) {
    return res.status(400).json({ error: `sessionId is required (at most ${maxSession} characters): a note without one would be every session's` });
  }
  const item: any = await storage.getItem(itemId);
  if (!item) return res.status(404).json({ error: `Item ${itemId} not found` });
  // From a sandbox, under its launch: the session id alone is the sandbox's word (review S3).
  const key = activeWorkKeyFor(sessionId, typeof req.airlockSession === 'string' ? req.airlockSession : undefined)!.key;
  writeActiveWork({ itemId: item.id, projectId: item.projectId }, key);
  res.status(204).end();
}));

/**
 * GH-389: the session-to-card journal token attribution reads. A session is on
 * a card from the moment the gatekeeper authorizes it there (this route, sent
 * by the CLI with the harness's own transcript session id) or it verifies the
 * card (handleValidate below). Only clients whose session logs are ingested
 * mean anything here; the id is a plain identifier, never a path.
 */
const SESSION_CARD_CLIENTS = new Set<string>(TOKEN_CLIENTS);
const SESSION_CARD_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

/** Why a (client, session) pair cannot go in the journal, or null when it can. */
function sessionCardError(client: unknown, sessionId: unknown): string | null {
  if (typeof client !== 'string' || !SESSION_CARD_CLIENTS.has(client)) return `client must be one of: ${[...SESSION_CARD_CLIENTS].join(', ')}`;
  if (typeof sessionId !== 'string' || !SESSION_CARD_ID.test(sessionId)) return 'sessionId must be 1-128 characters of letters, digits, _ . : -';
  return null;
}

const recordSessionOnCard = (client: string, sessionId: string, item: { id: string; projectId: string }): Promise<void> =>
  storage.recordSessionCard({ client, sessionId, itemId: item.id, projectId: item.projectId, at: new Date().toISOString() });

app.post("/session-cards", asyncHandler(async (req: any, res: any) => {
  // Only the CLI, which holds the internal token: without it, any web page
  // could post a form here and move a session's usage onto another card
  // (review finding). CORS does not stop a simple form POST.
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: /session-cards requires the internal token.' });
  }
  const { client, sessionId, itemId } = req.body || {};
  const invalid = sessionCardError(client, sessionId);
  if (invalid) return res.status(400).json({ error: invalid });
  if (typeof itemId !== 'string' || !itemId) return res.status(400).json({ error: 'itemId is required' });
  const item: any = await storage.getItem(itemId);
  if (!item) return res.status(404).json({ error: `Item ${itemId} not found` });
  await recordSessionOnCard(client, sessionId, item);
  res.status(204).end();
}));

app.post("/agent-runs", asyncHandler(async (req: any, res: any) => {
  const { itemId, projectId, step, actor, harness, model, sessionId, sourcePath } = req.body || {};
  if (typeof itemId !== 'string' || !itemId) return res.status(400).json({ error: "itemId is required" });
  if (typeof step !== 'string' || !step) return res.status(400).json({ error: "step is required" });
  if (actor && !RUN_ACTORS.has(actor)) {
    return res.status(400).json({ error: `Invalid actor '${actor}'. Must be one of: ${[...RUN_ACTORS].join(', ')}` });
  }
  // Same 500 the PATCH route below just closed: a non-string reaches
  // better-sqlite3's bind and throws there instead of naming the bad field.
  for (const [field, value] of Object.entries({ projectId, harness, model, sessionId, sourcePath })) {
    if (value !== undefined && typeof value !== 'string') {
      return res.status(400).json({ error: `${field} must be a string` });
    }
  }
  /*
   * A re-registration of a session that is STILL RUNNING is the same dispatch
   * seen again, not a second one.
   *
   * The desktop re-registers every restored terminal on launch, so a machine
   * with four relaunches had four `running` rows for ONE conversation and the
   * Runs panel showed four copies of it. Reuse the row and teach it the
   * sourcePath this call carries (a later registration often has one the first
   * did not). A different card, or a previous run that already ended, is a new
   * dispatch and still gets its own row.
   */
  if (sessionId) {
    const existing = await storage.getAgentRunBySession(sessionId);
    if (existing && existing.status === 'running' && existing.itemId === itemId) {
      const updated = sourcePath && sourcePath !== existing.sourcePath
        ? await storage.updateAgentRun(existing.id, { sourcePath })
        : existing;
      io.emit('run:updated', { itemId: updated.itemId, runId: updated.id });
      return res.status(200).json(updated);
    }
  } else {
    /*
     * NO SESSION ID: the card and the harness are the only stable identity
     * there is. codex, gemini and shell cannot be handed a conversation id, so
     * a restore has nothing else to key on - and with sessionId as the ONLY
     * key, every relaunch of such a tab opened ANOTHER `running` row for the
     * same terminal (four after three relaunches, measured).
     *
     * Same reuse, weaker key. The ceiling is stated rather than hidden: two
     * codex panes on ONE card share a run, because nothing in the request can
     * tell them apart - and a second `running` row for that pair is the thing
     * this exists to stop.
     */
    const running = await storage.listAgentRuns({ itemId, status: 'running' });
    const existing = running
      .filter(r => (r.harness ?? 'pi') === (harness || 'pi') && !r.sessionId)
      .at(-1);
    if (existing) {
      io.emit('run:updated', { itemId: existing.itemId, runId: existing.id });
      return res.status(200).json(existing);
    }
  }

  const run = await storage.createAgentRun({
    id: uuidv4(),
    itemId,
    projectId: projectId || undefined,
    step,
    actor: actor || 'worker',
    harness: harness || 'pi',
    model: model || 'unknown',
    sessionId: sessionId || undefined,
    sourcePath: sourcePath || undefined,
    status: 'running',
    startedAt: new Date().toISOString(),
  });
  io.emit('run:updated', { itemId: run.itemId, runId: run.id });
  io.emit('items_updated');
  res.status(201).json(run);
}));

app.patch("/agent-runs/:id", asyncHandler(async (req: any, res: any) => {
  const existing = await storage.getAgentRun(req.params.id);
  if (!existing) return res.status(404).json({ error: "Agent run not found" });
  const { status, verdict, endedAt, sourcePath } = req.body || {};
  if (status !== undefined && !RUN_STATUSES.has(status)) {
    return res.status(400).json({ error: `Invalid status '${status}'. Must be one of: ${[...RUN_STATUSES].join(', ')}` });
  }
  // Non-strings reach better-sqlite3's bind and throw there, which surfaces as
  // a 500 instead of telling the caller what was wrong.
  if (verdict !== undefined && typeof verdict !== 'string') {
    return res.status(400).json({ error: 'verdict must be a string' });
  }
  if (sourcePath !== undefined && typeof sourcePath !== 'string') {
    return res.status(400).json({ error: 'sourcePath must be a string' });
  }
  /*
   * `endedAt` IS THE SERVER'S. It records when the server saw the run end, so
   * a client cannot set it. Letting it through produced both halves of the
   * incoherence: a finished run whose end time was rewritten, and a running
   * run stamped as already ended - "running, finished at 14:02" (BUG
   * 43ac6afe). A null is the same body serialised by another client.
   *
   * Ahead of the transition guard so shape errors (400) beat state errors
   * (409), the way the other field checks above do.
   */
  if (endedAt !== undefined) {
    return res.status(400).json({ error: 'endedAt is stamped by the server when a terminal status arrives; it cannot be set by the client.' });
  }
  /*
   * A FINISHED RUN DOES NOT REOPEN (BUG 43ac6afe). RUN_STATUSES above limits
   * the vocabulary - which words may be stored; `canTransition` limits the
   * moves, and until now nothing asked it. So `done -> running` was accepted
   * and the row went back to saying "running" with an endedAt still stamped.
   *
   * Skipped when the status is unchanged: a resend is a no-op, not an illegal
   * move, and the hook retries after a dropped response.
   */
  if (status !== undefined && status !== existing.status) {
    const move = canTransition(existing.status as DispatchState, status as DispatchState);
    if (!move.allowed) return res.status(409).json({ error: move.reason });
  }
  // ponytail: check-then-write, not a transaction. Two PATCHes interleaving
  // at the awaits below can both pass the guard above; every real caller sends
  // a terminal status once, for a distinct run, so the ceiling is cosmetic.
  // The failure count below has the same shape but a real ceiling: two runs
  // for ONE card failing at once both read N and write N+1, so the breaker
  // opens one late. Make it a conditional UPDATE ... WHERE status = ?, and
  // count in storage, if a card ever gets two concurrent failing runs.
  const updated = await storage.updateAgentRun(req.params.id, {
    ...(status !== undefined ? { status } : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    // stamp endedAt on the transition INTO a terminal status, and only then.
    // Asked via isTerminal rather than `!== 'running'` so adding a non-terminal
    // word to RUN_STATUSES (blocked, say) cannot silently stamp the record.
    ...(status !== undefined && isTerminal(status as DispatchState) && !existing.endedAt ? { endedAt: new Date().toISOString() } : {}),
  });
  /*
   * A failed attempt counts against the CARD, not the run (CGLAB-202). Three
   * in a row and `mayDispatch` refuses it, which is the breaker: a repeated
   * failure becomes a person looking rather than a fourth agent spent.
   *
   * Only the transition INTO `failed` counts - a resend is a no-op, and
   * `done` clears nothing because SessionEnd is not success. The count lives
   * on the item, so re-asking by another run answers the same.
   */
  if (status === 'failed' && existing.status !== 'failed') {
    const item = await storage.getItem(existing.itemId);
    if (item) {
      const decision = recordFailure({ failureCount: item.failureCount ?? 0 });
      await storage.updateItem(item.id, { failureCount: decision.failureCount });
      // The board's item list is cached with a long staleTime and only
      // refetches on `items_updated`; without this the sheet keeps the old
      // count until some unrelated event, which is the moment the feature
      // exists for.
      io.emit('items_updated');
    }
  }
  io.emit('run:updated', { itemId: updated.itemId, runId: updated.id });
  res.json(updated);
}));

// Append a transcript event. Used both by the orchestrator (dispatch/verdict/note)
// and by the session watcher (think/tool/result). Emits a payload-bearing socket
// event so the UI can stream it live, keyed by itemId.
app.post("/agent-runs/:id/events", asyncHandler(async (req: any, res: any) => {
  const run = await storage.getAgentRun(req.params.id);
  if (!run) return res.status(404).json({ error: "Agent run not found" });
  const { lane, kind, tool, text, payload, tokens, seq } = req.body || {};
  if (!kind || !RUN_EVENT_KINDS.has(kind)) {
    return res.status(400).json({ error: `Invalid kind '${kind}'. Must be one of: ${[...RUN_EVENT_KINDS].join(', ')}` });
  }
  if (lane && !RUN_ACTORS.has(lane)) {
    return res.status(400).json({ error: `Invalid lane '${lane}'. Must be one of: ${[...RUN_ACTORS].join(', ')}` });
  }
  // Caller may supply a deterministic seq (watcher re-parse dedup); else append.
  // Undefined when the caller did not give one, so the STORAGE assigns it
  // inside the insert where it is atomic. Computing it here was a read, an
  // await and then a write: two events in flight got the same number and the
  // second was dropped silently against UNIQUE(run_id, seq), while the API
  // answered 201 and the UI showed an event that vanished on refresh.
  const nextSeq = Number.isInteger(seq) ? seq : undefined;
  const event = {
    id: uuidv4(),
    runId: run.id,
    seq: nextSeq,
    ts: new Date().toISOString(),
    lane: (lane || run.actor) as any,
    kind,
    tool: tool || undefined,
    text: text || undefined,
    payload: payload !== undefined ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : undefined,
    tokens: Number.isFinite(tokens) ? tokens : undefined,
  };
  /*
   * Emitted WITH the position it was actually given.
   *
   * The store assigns it inside the insert, so `event.seq` is still undefined
   * here — and broadcasting that object is what broke the live transcript: every
   * consumer orders and de-duplicates by `seq`, and a stream of undefineds
   * compares equal to itself, so the second event and every one after it was
   * discarded. A Claude Code session showed one line in the Runs panel and then
   * nothing, for as long as it ran.
   */
  const writtenSeq = await storage.appendRunEvent(event);
  const stored = { ...event, seq: writtenSeq ?? event.seq };
  // Nothing was written — the row was already there. Telling every open panel
  // about it would paint a duplicate.
  if (writtenSeq !== null) io.emit('run:event', { itemId: run.itemId, runId: run.id, event: stored });
  res.status(201).json(stored);
}));

app.get("/items/:id/agent-runs", asyncHandler(async (req: any, res: any) => {
  const runs = await storage.listAgentRuns({ itemId: req.params.id });
  res.json(runs);
}));

/**
 * Runs across every project (CGLAB-170).
 *
 * The per-card route above answers "what happened on this card". The Sessions
 * rail asks a different question — "what is running anywhere" — and answering
 * it from the renderer would mean one request per project on every event.
 *
 * It deliberately does NOT decide what is live. AgentRun.status stays
 * 'running' forever because the hook never issues the closing PATCH (BUG
 * df4b3343), so a server-side liveness filter would report every run this
 * machine has ever started. The server reports what it stored; the client
 * derives liveness from the recency of `run:event`.
 */
// RUN_STATUSES is declared once, above with the other run constants — a second
// copy here would be the same three strings until the day someone adds a
// fourth to only one of them.
const RUNS_DEFAULT_LIMIT = 25;
const RUNS_MAX_LIMIT = 200;

app.get("/agent-runs", asyncHandler(async (req: any, res: any) => {
  const { status, projectId, itemId } = req.query ?? {};

  // Validated, not passed through: the value reaches a storage query, and a
  // filter that forwards arbitrary input is how one becomes an injection point.
  if (status !== undefined && !RUN_STATUSES.has(String(status))) {
    return res.status(400).json({
      error: `Unknown run status "${status}". Expected one of: ${[...RUN_STATUSES].join(', ')}`,
    });
  }

  let limit = RUNS_DEFAULT_LIMIT;
  if (req.query?.limit !== undefined) {
    const asked = Number(req.query.limit);
    // Bounded on purpose. A machine that has been running agents for months
    // would otherwise send its whole history to render a sidebar.
    if (!Number.isInteger(asked) || asked < 1 || asked > RUNS_MAX_LIMIT) {
      return res.status(400).json({ error: `limit must be an integer between 1 and ${RUNS_MAX_LIMIT}` });
    }
    limit = asked;
  }

  const runs = await storage.listAgentRuns({
    ...(status !== undefined ? { status: String(status) as any } : {}),
    ...(projectId !== undefined ? { projectId: String(projectId) } : {}),
    ...(itemId !== undefined ? { itemId: String(itemId) } : {}),
    limit,
  });
  res.json(runs);
}));

// ── Worktrees (CGLAB-166) ────────────────────────────────────────────────────
// One git worktree per item, so several agents can work at once without
// fighting over a single working tree.

/**
 * Where worktrees live unless a caller names somewhere else.
 *
 * Deliberately NOT under ~/.agenfk. findProjectRoot walks up looking for a
 * `.agenfk` directory, so a worktree nested inside one resolves to $HOME —
 * and `agenfk verify` run from that worktree would then persist projectRoot
 * as the home directory, pointing the verifyCommand and `git add -A && git
 * commit` at the user's private files.
 */
export const defaultWorktreeRoot = (): string =>
  path.join(os.homedir(), '.agenfk-worktrees');

/**
 * Resolve the repository an item's worktree is cut from.
 *
 * Requires an explicit projectRoot. Falling back to process.cwd() would run
 * git wherever the server happens to have been started — for the desktop app
 * that is not even a repository, and "somewhere plausible" is a worse answer
 * than a clear error.
 */
async function repoRootForItem(item: any): Promise<string> {
  const project: any = await storage.getProject(item.projectId);
  const repoRoot = project?.projectRoot;
  if (!repoRoot) {
    throw Object.assign(
      new Error(`Project has no projectRoot. Set it before creating a worktree.`),
      { statusCode: 400 },
    );
  }
  return repoRoot;
}

app.post("/items/:id/worktree", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });

  let repoRoot: string;
  try {
    repoRoot = await repoRootForItem(item);
  } catch (e: any) {
    return res.status(400).json({ error: e.message });
  }

  const branchName = item.branchName || buildBranchName(item.type, item.title);

  // `root` is caller-supplied on an endpoint any local process can reach, and
  // createWorktree will mkdir -p it and check out a whole repo there. Confine
  // it to the worktree area so this cannot become arbitrary directory
  // creation. (The CLI only ever forwards --root, which stays inside it.)
  const requested = typeof req.body?.root === 'string' && req.body.root ? req.body.root : undefined;
  const base = defaultWorktreeRoot();
  /*
   * RESOLVED, NOT COMPARED AS STRINGS, and checked BEFORE `root` exists.
   *
   * Two defects lived here. `const root = requested ?? base` ran ABOVE the
   * guard, so the value that flowed onward was a different name from the one
   * that was checked - check one thing, use another, a line apart.
   *
   * And `path.resolve(x).startsWith(base)` is LEXICAL: it collapses `..` and
   * stops. It does not follow symlinks, so a path of innocent-looking segments
   * under the worktree area, where one segment links out, passes it - and then
   * `git worktree add` checks out a whole repository at the link's target. Not
   * hypothetical in a workspace monorepo: `npm install` inside a worktree
   * creates `node_modules/@scope/pkg` links that leave it, and this route has
   * no token gate.
   *
   * `realBase` answers where the path actually LANDS, which is the only
   * question worth asking.
   */
  let root = base;
  if (requested !== undefined) {
    if (containedPath(realBase(base), realBase(requested)) === null) {
      return res.status(400).json({
        error: `root must be inside ${base}. If it looks like it is, a directory on the way `
          + 'there is a symlink pointing somewhere else.',
      });
    }
    root = requested;
  }

  let result;
  try {
    const proj: any = await storage.getProject(item.projectId);
    result = createWorktree({ repoRoot, root, branchName, setupCommand: proj?.setupCommand, gitEnv: await gitEnvForCard(item.id) });
  } catch (e: any) {
    return res.status(400).json({ error: e.message });
  }

  // A tree of its own supersedes a tree the card chose (686fdbf6).
  await storage.updateItem(item.id, { worktreePath: result.path, branchName, worktreeChoice: undefined } as any);
  /*
   * Execution, not creation, is token-gated. Running an arbitrary project shell
   * string is at least as privileged as `verifyCommand`, and this route has no
   * token (by design - creating a directory is cheap). Without the token the
   * caller gets the decision and the notice; with it, the install starts in the
   * background and reports on the card.
   */
  if (req.headers['x-agenfk-internal'] === VERIFY_TOKEN && result.created) {
    startWorktreeSetup(item, result.setup, result.path);
  } else if (!result.setup.ready) {
    await noteOnItem(item.id, result.setup.notice);
  }
  io.emit('items_updated');
  res.status(result.created ? 201 : 200).json(result);
}));

app.get("/items/:id/worktree", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  const worktreePath = item.worktreePath ?? null;
  // `exists` is how a caller tells "never made" from "made, then deleted by
  // hand" — the second needs recreating, not a plain cd.
  res.json({
    path: worktreePath,
    branchName: item.branchName ?? null,
    exists: worktreePath ? fs.existsSync(worktreePath) : false,
    // 686fdbf6: where the card chose to run, which wins over `path`.
    chosen: item.worktreeChoice ?? null,
  });
}));

app.delete("/items/:id/worktree", limitExpensive, asyncHandler(async (req: any, res: any) => {
  // Gated like every other destructive endpoint here: removal is --force, so
  // it discards uncommitted work. Any local process could otherwise walk the
  // item ids and wipe every running agent's in-flight changes.
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: removing a worktree requires the internal token." });
  }
  const item: any = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  if (!item.worktreePath) return res.json({ removed: false });
  // 686fdbf6: removal is --force; a card that chose this checkout would lose its work.
  const choosers = ((await storage.listItems({ projectId: item.projectId, limit: 1_000_000 } as any)) as any[])
    .filter(o => o.id !== item.id && typeof o.worktreeChoice === 'string' && o.worktreeChoice !== 'root'
      && path.resolve(o.worktreeChoice) === path.resolve(item.worktreePath));
  if (choosers.length) {
    return res.status(409).json({
      error: `Refusing to remove ${item.worktreePath}: ${choosers.map(o => `card ${o.id}`).join(', ')} chose to run there. `
        + 'Move those cards first (`agenfk update <id> --worktree inherit|none|<path>`).',
    });
  }

  try {
    const repoRoot = await repoRootForItem(item);
    // Removal takes the checkout, never the branch: committed work always
    // survives, which is what makes this safe to run automatically.
    removeWorktree(repoRoot, item.worktreePath);
  } catch (e: any) {
    console.warn('[WORKTREE] remove failed, clearing the record anyway:', e.message);
  }

  await storage.updateItem(item.id, { worktreePath: undefined } as any);
  io.emit('items_updated');
  res.json({ removed: true });
}));

app.get("/agent-runs/:id/events", asyncHandler(async (req: any, res: any) => {
  const run = await storage.getAgentRun(req.params.id);
  if (!run) return res.status(404).json({ error: "Agent run not found" });
  const events = await storage.listRunEvents(run.id);
  res.json(events);
}));

const HUB_MANAGED_FLOW_MSG = "Flow is managed by your organization's Hub and cannot be modified locally";

/**
 * BUG 269eeec8 (c): bring local flow writes into line with the shape contract
 * the Hub enforces (packages/hub/src/routes/admin.ts validateDefinition), so a
 * flow authored locally can always be published without an opaque 400.
 *
 * Deliberately NARROWER than the Hub's validator on two points, because the
 * local server has always accepted these and callers (MCP create_flow, the CLI)
 * depend on them:
 *  - `steps: []` is allowed — creating an empty flow and populating it later is
 *    a supported local flow. It only becomes un-publishable, not invalid.
 *  - a missing step `id` is generated rather than rejected (see normalizeSteps).
 *
 * What it does reject is an empty step name, which is the actual defect: it is
 * unusable as a workflow status, since nothing can transition an item to "".
 * Mirrored client-side in packages/flow-editor/src/flowDefinition.ts.
 *
 * @returns an error message, or null when the step list is acceptable.
 */
function flowStepsError(steps: any): string | null {
  if (!Array.isArray(steps)) return "steps must be an array";
  for (const s of steps) {
    if (!s || typeof s !== 'object') return "each step must be an object";
    if (typeof s.name !== 'string' || !s.name.trim()) return "each step requires a name";
    if (typeof s.order !== 'number' || Number.isNaN(s.order)) return "each step requires a numeric order";
  }
  // CGLAB-428: only the org's hub may switch a check off; a flow authored here cannot.
  const disabling = steps.find((s: any) => Array.isArray(s.disabledChecks) ? s.disabledChecks.length > 0 : s.disabledChecks !== undefined && s.disabledChecks !== null);
  if (disabling) return `Step ${disabling.name}: disabledChecks can only be set by your org's hub; a flow made or edited here runs every check its steps list.`;
  // CGLAB-380: roles and checks, including that every record a check needs is
  // produced by an earlier step.
  const contractErrors = flowChecksErrors(steps);
  return contractErrors.length ? contractErrors.join(' ') : null;
}

/**
 * Fill in step ids the caller omitted. The Hub requires every step to carry a
 * non-empty id, so generating here means anything the local server persists is
 * publishable — without breaking the callers that never sent ids.
 */
function normalizeSteps(steps: any): any {
  // Canonical implementation lives in @agenfk/core so every persisting path —
  // this route, the registry install, and the hub sync — shares one whitelist.
  return normalizeFlowSteps(steps, () => uuidv4());
}


/**
 * CGLAB-384 — what a draft flow's steps mean, for the flow editor: the same
 * functions validate a save and run verify, so the editor cannot drift from
 * what is enforced. Read-only; the browser cannot import core itself.
 */
app.post("/flows/contract", (req: any, res: any) => {
  res.json(describeFlowContract(req.body?.steps));
});

/**
 * Flow writes (CodeQL js/missing-rate-limiting). A ceiling well above what the
 * editor and the test suites do in a minute - they create flows quickly - that
 * still stops a runaway loop; the same threat model as limitExpensive.
 */
const limitFlowWrites = rateLimit({
  windowMs: 60_000,
  limit: 600,
  keyGenerator: (req: any) => `${ipKeyGenerator(req.ip ?? '127.0.0.1')}\u0000${req.route?.path ?? req.path}`,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: (req: any, res: any) => {
    res.status(429).json({ error: `Too many requests to ${req.path}. Flow writes are capped at 600 a minute; this is almost always a loop.` });
  },
});

app.post("/flows", limitFlowWrites, asyncHandler(async (req: any, res: any) => {
  const { name, description, version, steps, verifyAt, verifyAtScope } = req.body;
  if (!name) return res.status(400).json({ error: "name is required" });

  const stepsError = flowStepsError(steps);
  if (stepsError) return res.status(400).json({ error: stepsError });
  const verifyAtProblem = verifyAtError(verifyAt) ?? verifyAtScopeError(verifyAtScope);
  if (verifyAtProblem) return res.status(400).json({ error: verifyAtProblem });

  // Always force `source = 'local'` on REST-driven creation. The reconciler
  // writes hub-managed rows directly via storage.createFlow(); this route is
  // for user/admin-driven local flow authoring only.
  const flow: Flow = {
    id: uuidv4(),
    name,
    description: description || "",
    version: version || "1.0.0",
    steps: normalizeSteps(steps || []),
    createdAt: new Date(),
    updatedAt: new Date(),
    source: 'local',
    ...(verifyAt ? { verifyAt } : {}),
    ...(verifyAtScope ? { verifyAtScope } : {}),
  };

  const created = await storage.createFlow(flow);
  io.emit('flow:updated', { flowId: created.id });
  // CGLAB-457: what its steps ask for and do not check - in the reply, never stored.
  res.status(201).json({ ...created, contractWarnings: flowContractWarnings(created.steps) });
}));

app.get("/flows/:id", asyncHandler(async (req: any, res: any) => {
  const flow = await storage.getFlow(req.params.id);
  if (!flow) return res.status(404).json({ error: "Flow not found" });
  res.json(flow);
}));

app.put("/flows/:id", limitFlowWrites, asyncHandler(async (req: any, res: any) => {
  const existing = await storage.getFlow(req.params.id);
  if (!existing) return res.status(404).json({ error: "Flow not found" });
  if (existing.source === 'hub') {
    return res.status(409).json({ error: HUB_MANAGED_FLOW_MSG });
  }
  try {
    const { name, description, version, steps, verifyAt, verifyAtScope } = req.body;
    const verifyAtProblem = verifyAtError(verifyAt) ?? verifyAtScopeError(verifyAtScope);
    if (verifyAtProblem) return res.status(400).json({ error: verifyAtProblem });
    // Only validate steps when the caller is actually replacing them — a
    // rename-only PUT must keep working.
    // A step that omits role/checks keeps the stored ones (CGLAB-380): an
    // older editor must never wipe a contract. Validated AFTER the merge, since
    // that is the flow that would be stored.
    const merged = Array.isArray(steps) ? mergeStepContracts(steps, existing.steps as any) : steps;
    if (steps !== undefined) {
      const stepsError = flowStepsError(merged);
      if (stepsError) return res.status(400).json({ error: stepsError });
    }
    const updates: Partial<Flow> = {};
    if (name !== undefined) updates.name = name;
    if (description !== undefined) updates.description = description;
    if (version !== undefined) updates.version = version;
    if (steps !== undefined) updates.steps = normalizeSteps(merged);
    if (verifyAt !== undefined && verifyAt !== null) updates.verifyAt = verifyAt;
    if (verifyAtScope !== undefined && verifyAtScope !== null) updates.verifyAtScope = verifyAtScope;

    const updated = await storage.updateFlow(req.params.id, updates);
    io.emit('flow:updated', { flowId: updated.id });
    res.json({ ...updated, contractWarnings: flowContractWarnings(updated.steps) });
  } catch (error) {
    res.status(404).json({ error: "Flow not found" });
  }
}));

app.delete("/flows/:id", asyncHandler(async (req: any, res: any) => {
  const flow = await storage.getFlow(req.params.id);
  if (!flow) return res.status(404).json({ error: "Flow not found" });
  if (flow.source === 'hub') {
    return res.status(409).json({ error: HUB_MANAGED_FLOW_MSG });
  }

  await storage.deleteFlow(req.params.id);
  io.emit('flow:updated', { flowId: req.params.id, deleted: true });
  res.status(204).send();
}));

// ── Flow Registry Proxy ───────────────────────────────────────────────────────

const REGISTRY_OWNER = process.env.AGENFK_REGISTRY_OWNER ?? 'cglab-public';
const REGISTRY_REPO = process.env.AGENFK_REGISTRY_REPO ?? 'agenfk-flows';
const REGISTRY_BRANCH = process.env.AGENFK_REGISTRY_BRANCH ?? 'main';
const GITHUB_API = 'https://api.github.com';

interface RegistryFlowEntry {
  filename: string;
  name: string;
  author?: string;
  version?: string;
  stepCount: number;
  description?: string;
  steps?: { name: string; label: string }[];
}

app.get("/registry/flows", asyncHandler(async (_req: any, res: any) => {
  // A hub-connected installation asks the hub which registry its org uses
  // (CGLAB-138). Two reasons this must be the hub and not a local config read:
  // the org's GitHub token lives on the hub and must not be copied onto every
  // laptop, and the admin's choice is org-wide — a per-machine override would
  // let one workstation browse flows its org deliberately sealed away.
  if (hubClient.isEnabled && hubClient.hubConfig) {
    const { url, token } = hubClient.hubConfig;
    try {
      const r = await hubFetch(`${url.replace(/\/$/, "")}/v1/registry/flows`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
      if (!r.ok) {
        // Do NOT fall through to the public registry on failure. An org that
        // moved to a private repo would be shown the community catalogue it
        // moved away from, and would have no signal that it was looking at the
        // wrong thing.
        return res.status(502).json({
          error: `Hub registry unavailable (${r.status}); not falling back to the public registry`,
          hubEnabled: true,
        });
      }
      const body = await r.json();
      return res.json(body.flows ?? []);
    } catch (e: any) {
      return res.status(502).json({
        error: `Hub unreachable (${e?.message ?? "error"}); not falling back to the public registry`,
        hubEnabled: true,
      });
    }
  }

  const url = `${GITHUB_API}/repos/${REGISTRY_OWNER}/${REGISTRY_REPO}/contents/flows?ref=${REGISTRY_BRANCH}`;
  try {
    const { data: entries } = await axios.get(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agenfk-server',
      },
    });

    if (!Array.isArray(entries)) {
      return res.json([]);
    }

    const jsonFiles: { name: string; download_url: string }[] = entries.filter(
      (e: any) => e.type === 'file' && e.name.endsWith('.json')
    );

    const flows: RegistryFlowEntry[] = await Promise.all(
      jsonFiles.map(async (file) => {
        try {
          const { data: content } = await axios.get(file.download_url, { headers: { 'User-Agent': 'agenfk-server' } });
          return {
            filename: file.name,
            name: content.name ?? file.name.replace('.json', ''),
            author: content.author,
            version: content.version,
            stepCount: Array.isArray(content.steps) ? content.steps.length : 0,
            description: content.description,
            steps: Array.isArray(content.steps)
              ? content.steps.map((s: any) => ({ name: s.name ?? '', label: s.label ?? s.name ?? '' }))
              : undefined,
          };
        } catch {
          return {
            filename: file.name,
            name: file.name.replace('.json', ''),
            stepCount: 0,
          };
        }
      })
    );

    res.json(flows);
  } catch (e: any) {
    // 404 means the flows directory doesn't exist yet — treat as empty registry
    if (e?.response?.status === 404) return res.json([]);
    const status = e?.response?.status ?? 502;
    res.status(status).json({ error: 'Failed to fetch registry', detail: e?.message });
  }
}));

app.post("/registry/flows/install", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const { filename } = req.body;
  if (!filename) return res.status(400).json({ error: 'filename is required' });

  // Same hub-first rule as the browse route above: an org on a private registry
  // must not be able to install from the public one behind its admin's back,
  // and cannot read its own private repo without the hub-held token.
  if (hubClient.isEnabled && hubClient.hubConfig) {
    const { url: hubUrl, token: hubToken } = hubClient.hubConfig;
    try {
      const r = await hubFetch(`${hubUrl.replace(/\/$/, "")}/v1/registry/flows/install`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hubToken}`, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ filename }),
      });
      if (!r.ok) {
        return res.status(502).json({
          error: `Hub registry install failed (${r.status}); not falling back to the public registry`,
          hubEnabled: true,
        });
      }
      const body = await r.json();
      // Through the step whitelist, and validated, like every other path.
      const hubSteps = normalizeFlowSteps((body.flow?.steps ?? []).map((s: any) => ({ ...s, id: uuidv4() })), () => uuidv4());
      const hubStepsError = flowStepsError(hubSteps);
      if (hubStepsError) return res.status(422).json({ error: `The registry flow cannot be installed: ${hubStepsError}` });
      const created = await storage.createFlow({
        // efcacdeb: someone else's text - its command checks never run.
        origin: 'registry',
        id: uuidv4(),
        name: body.flow?.name ?? filename,
        description: body.flow?.description,
        steps: hubSteps,
        ...(flowVerifyAt(body.flow) === 'parent' ? { verifyAt: 'parent' as const } : {}),
        ...(body.flow?.verifyAtScope === 'project' ? { verifyAtScope: 'project' as const } : {}),
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      return res.json(created);
    } catch (e: any) {
      return res.status(502).json({
        error: `Hub unreachable (${e?.message ?? "error"}); not falling back to the public registry`,
        hubEnabled: true,
      });
    }
  }

  const url = `${GITHUB_API}/repos/${REGISTRY_OWNER}/${REGISTRY_REPO}/contents/flows/${encodeURIComponent(filename)}?ref=${REGISTRY_BRANCH}`;
  try {
    const { data: fileInfo } = await axios.get(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'agenfk-server',
      },
    });

    const rawContent = Buffer.from(fileInfo.content, 'base64').toString('utf8');
    const flowData = JSON.parse(rawContent);

    // Fresh anchors, and each step's contract kept (anchors' too): the same
    // transform as the hub's install paths.
    const steps = registryInstallSteps(flowData.steps, () => uuidv4());
    // CGLAB-380: a community flow's roles and checks are validated like any
    // other; an invalid one is refused whole, never installed with parts dropped.
    const registryStepsError = flowStepsError(steps);
    if (registryStepsError) return res.status(422).json({ error: `The registry flow cannot be installed: ${registryStepsError}` });

    // Create flow in local storage (no projectId — registry flows are global)
    const newFlow = await storage.createFlow({
        // efcacdeb: someone else's text - its command checks never run.
        origin: 'registry',
      id: uuidv4(),
      name: flowData.name ?? filename.replace('.json', ''),
      description: flowData.description,
      steps,
      ...(flowVerifyAt(flowData) === 'parent' ? { verifyAt: 'parent' as const } : {}),
      ...(flowData?.verifyAtScope === 'project' ? { verifyAtScope: 'project' as const } : {}),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    res.json({ ...newFlow, contractWarnings: flowContractWarnings(newFlow.steps) });
  } catch (e: any) {
    const status = e?.response?.status ?? 502;
    res.status(status).json({ error: 'Failed to install flow', detail: e?.message });
  }
}));

/**
 * Who a hub-published flow names as its publisher (CGLAB-372): this machine's
 * GitHub login when `gh` is signed in - what the old direct gh path showed -
 * else the OS login. Best effort by design, and never allowed to hold up the
 * publish: gh is asked with argv (no shell), and an answer that is late, empty
 * or not shaped like a GitHub login falls back. os.userInfo() throws for a uid
 * with no passwd entry (some containers).
 */
const GH_LOGIN_TIMEOUT_MS = 2_000;
// Loose on purpose: Enterprise Managed User logins carry an underscore
// (`handle_shortcode`), and the hub bounds and neutralises the value anyway.
// What it must reject is not-a-login: a sentence, or jq's `null`.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/;
async function reportedPublisher(): Promise<string> {
  const ghLogin = await Promise.race<string | null>([
    new Promise<string | null>((resolve) => {
      try {
        // Pinned to github.com - the registry PR lives there - so a GH_HOST
        // pointing at GitHub Enterprise does not credit a different identity.
        execFile('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], { timeout: GH_LOGIN_TIMEOUT_MS, windowsHide: true }, (err, stdout) => {
          const login = err ? '' : String(stdout ?? '').trim();
          resolve(login !== 'null' && GITHUB_LOGIN.test(login) ? login : null);
        });
      } catch {
        resolve(null);
      }
    }),
    // execFile's own timeout kills a real gh at the same 2s; this bound also
    // covers a spawn that never calls back at all.
    new Promise<null>((resolve) => { const t = setTimeout(() => resolve(null), GH_LOGIN_TIMEOUT_MS); t.unref?.(); }),
  ]);
  if (ghLogin) return ghLogin;
  try { return os.userInfo().username || 'unknown'; } catch { return 'unknown'; }
}

app.post("/registry/flows/publish", asyncHandler(async (req: any, res: any) => {
  const { flowId, registry } = req.body;
  if (!flowId) return res.status(400).json({ error: 'flowId is required' });
  // Only a literal true: removing a registry flow's roles/checks must be asked for.
  const allowContractRemoval = req.body?.allowContractRemoval === true;

  const flow = await storage.getFlow(flowId);
  if (!flow) return res.status(404).json({ error: 'Flow not found' });

  /*
   * A HUB-CONNECTED installation publishes through the hub (CGLAB-367), the way
   * it already browses and installs (CGLAB-138): an org that moved to its own
   * registry keeps that repo's token on the hub, so this machine cannot - and
   * must not - push there itself. The hub opens (or updates) the pull request.
   *
   * The same no-fallback rule as browse: a hub that is unreachable or refuses
   * is an ERROR here, never a quiet publish to the public registry the org
   * moved away from. The one case that stays on this machine's gh path is the
   * hub answering that the org itself uses the public registry.
   */
  if (hubClient.isEnabled && hubClient.hubConfig) {
    const { url, token } = hubClient.hubConfig;
    // Worst case the hub makes several sequential GitHub calls, each bounded
    // at 15s; wait longer than that, or a slow success reads as a failure.
    const HUB_PUBLISH_TIMEOUT_MS = 120_000;
    // Reported, not verified: the hub labels it so and records the
    // installation id as the attribution it can vouch for.
    const publisher = await reportedPublisher();
    let r: any;
    try {
      r = await hubFetch(`${url.replace(/\/$/, '')}/v1/registry/flows/publish`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          flow: {
            name: flow.name,
            description: flow.description ?? '',
            version: (flow as any).version || '1.0.0',
            ...(flowVerifyAt(flow) === 'parent' ? { verifyAt: 'parent' } : {}),
            ...(flow?.verifyAtScope === 'project' ? { verifyAtScope: 'project' } : {}),
            // The registry's fields only: local step ids and cosmetics stay here.
            steps: [...flow.steps].sort((a: any, b: any) => a.order - b.order).map((st: any) => ({
              name: st.name,
              label: st.label,
              order: st.order,
              exitCriteria: st.exitCriteria,
              isSpecial: st.isSpecial,
              isAnchor: st.isAnchor,
              // The step contract is a registry field: without it the hub
              // refuses this machine's own flow as a stripped copy.
              ...stepContractFields(st),
            })),
          },
          publisher,
          ...(allowContractRemoval ? { allowContractRemoval: true } : {}),
        }),
        signal: AbortSignal.timeout(HUB_PUBLISH_TIMEOUT_MS),
      });
    } catch (e: any) {
      if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
        return res.status(504).json({
          error: `The hub did not answer within ${HUB_PUBLISH_TIMEOUT_MS / 1000}s. It may still open the pull request; `
            + 'publishing again is safe and updates the same pull request. Nothing was published to the public registry.',
          hubEnabled: true,
        });
      }
      return res.status(502).json({
        error: `Hub unreachable (${e?.message ?? 'error'}); not publishing to the public registry instead`,
        hubEnabled: true,
      });
    }
    const body: any = await r.json().catch(() => null);
    if (r.ok) {
      // A success must carry something to show: a proxy's HTML page or an
      // empty body is not a publish, and reporting it as one is a false
      // "PR opened" with nothing behind it.
      if (!body || typeof body.url !== 'string' || !/^https:\/\/github\.com\//.test(body.url)
        || (body.kind !== 'pr' && body.kind !== 'existing')) {
        return res.status(502).json({
          error: 'The hub returned an unexpected publish response; not publishing to the public registry instead',
          hubEnabled: true,
        });
      }
      // The hub owns the version of what it published; keep the local flow in step.
      // A failure to record it locally must not report a publish that DID
      // happen as a failure - the pull request is open either way.
      let warning: string | undefined;
      if (typeof body.version === 'string' && body.version !== (flow as any).version) {
        try {
          await storage.updateFlow(flowId, { version: body.version } as any);
        } catch (e: any) {
          warning = `Published, but the local flow could not record version ${body.version}: ${e?.message ?? e}`;
        }
      }
      return res.json({
        url: body.url, kind: body.kind, repo: body.repo,
        ...(body.branch ? { branch: body.branch } : {}),
        ...(body.version ? { version: body.version } : {}),
        ...(typeof body.note === 'string' ? { note: body.note } : {}),
        ...(warning ? { warning } : {}),
      });
    }
    // A hub that has the route always explains a refusal. A bare 404 is a hub
    // too old to publish - say so rather than pass through a meaningless 404.
    if (r.status === 404 && typeof body?.error !== 'string') {
      return res.status(502).json({
        error: 'This hub does not support publishing flows yet - upgrade the hub. Nothing was published to the public registry.',
        hubEnabled: true,
      });
    }
    if (!(r.status === 409 && body?.public === true)) {
      return res.status(r.status >= 500 ? 502 : r.status).json({
        error: body?.error ?? `Hub refused the publish (${r.status}); not publishing to the public registry instead`,
        hubEnabled: true,
        ...(body?.repo ? { repo: body.repo } : {}),
      });
    }
    // The org is on the public community registry: publish from here, as before.
  }

  // Require gh CLI
  try { execSync('gh --version', { stdio: 'pipe', windowsHide: true }); } catch {
    return res.status(503).json({ error: 'gh CLI is not installed on the server.' });
  }

  // gh must already be authenticated — get current user login (= author)
  let ghUser: string;
  try {
    ghUser = execSync('gh api user --jq .login', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return res.status(503).json({ error: 'gh CLI is not authenticated. Run `gh auth login` on the server.' });
  }

  // Get token from gh for git operations
  const ghToken = execSync('gh auth token', { stdio: 'pipe', windowsHide: true }).toString().trim();

  const [registryOwner, registryRepo] = registry
    ? (registry as string).split('/')
    : [REGISTRY_OWNER, REGISTRY_REPO];

  // registry is attacker-controllable and is interpolated into git/gh commands
  // and URLs below. Validate to a GitHub-safe charset so it can never break out
  // of an argument (combined with argv-form exec, no shell). (Security: bug 6d0a982f.)
  // Must not start with '-' (GitHub names never do) so the value can't be read
  // as a flag when passed as an argv element to gh/git. (Security: bug 6d0a982f.)
  const GH_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
  if (!registryOwner || !registryRepo || !GH_NAME_RE.test(registryOwner) || !GH_NAME_RE.test(registryRepo)) {
    return res.status(400).json({ error: 'registry must be "owner/repo" using only letters, digits, dot, dash, underscore' });
  }

  const slug = flow.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  const filename = `${slug}.json`;

  const isOwner = ghUser === registryOwner;

  // Non-owners publish via a fork; owners push directly. All git/gh shellouts
  // below use argv form (no shell) so flow.name, registry and the embedded gh
  // token can never be interpreted as shell. (Security: bugs 6d0a982f, 57b4d95b.)
  if (!isOwner) {
    execFileSync('gh', ['repo', 'fork', `${registryOwner}/${registryRepo}`, '--clone=false'], { stdio: 'pipe', windowsHide: true });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-registry-'));
  try {
    // Shallow-clone the upstream to check for name clashes
    execFileSync('git', ['clone', '--depth', '1', '--quiet', `https://oauth2:${ghToken}@github.com/${registryOwner}/${registryRepo}.git`, tmpDir], { stdio: 'pipe', windowsHide: true });

    // Non-owners switch the push remote to their fork
    if (!isOwner) {
      execFileSync('git', ['-C', tmpDir, 'remote', 'set-url', 'origin', `https://oauth2:${ghToken}@github.com/${ghUser}/${registryRepo}.git`], { stdio: 'pipe', windowsHide: true });
    }

    const flowsDir = path.join(tmpDir, 'flows');
    if (!fs.existsSync(flowsDir)) fs.mkdirSync(flowsDir, { recursive: true });

    const targetPath = path.join(flowsDir, filename);
    const fileExists = fs.existsSync(targetPath);
    // CGLAB-385: never replace a registry flow's roles/checks with a copy that has none.
    if (fileExists) {
      let registrySteps: unknown;
      try { registrySteps = JSON.parse(fs.readFileSync(targetPath, 'utf8'))?.steps; } catch { /* unreadable: nothing to protect */ }
      if (!allowContractRemoval && wouldStripContracts(registrySteps, flow.steps)) return res.status(409).json({ error: STRIPPED_PUBLISH_MESSAGE });
    }

    // Auto-increment patch version on re-publish; persist updated version back to local flow
    let version = (flow as any).version || '1.0.0';
    if (fileExists) {
      const parts = version.split('.').map(Number);
      parts[2] = (parts[2] || 0) + 1;
      version = parts.join('.');
      await storage.updateFlow(flowId, { version } as any);
    }

    const content = JSON.stringify(
      {
        name: flow.name,
        description: flow.description ?? '',
        author: ghUser,
        version,
        ...(flowVerifyAt(flow) === 'parent' ? { verifyAt: 'parent' } : {}),
        ...(flow?.verifyAtScope === 'project' ? { verifyAtScope: 'project' } : {}),
        steps: flow.steps
          .sort((a: any, b: any) => a.order - b.order)
          .map((s: any) => ({
            name: s.name,
            label: s.label,
            exitCriteria: s.exitCriteria,
            isSpecial: s.isSpecial,
            isAnchor: s.isAnchor,
            order: s.order,
            // CGLAB-385: the step contract travels with the flow.
            ...stepContractFields(s),
          })),
      },
      null,
      2
    );

    // Name clash: identical content → already published, skip
    if (!fileExists || fs.readFileSync(targetPath, 'utf8').trim() !== content.trim()) {
      const commitMsg = fileExists ? `Update flow: ${flow.name}` : `Add flow: ${flow.name}`;

      // Non-owners commit on a feature branch; owners commit directly on the cloned main
      const branchName = isOwner ? null : `flow/${slug}-${Date.now()}`;
      if (branchName) {
        execFileSync('git', ['-C', tmpDir, 'checkout', '-b', branchName], { stdio: 'pipe', windowsHide: true });
      }

      fs.writeFileSync(targetPath, content + '\n');
      execFileSync('git', ['-C', tmpDir, 'add', `flows/${filename}`], { stdio: 'pipe', windowsHide: true });
      execFileSync('git', ['-C', tmpDir, 'commit', '-m', commitMsg], { stdio: 'pipe', windowsHide: true });

      if (isOwner) {
        execFileSync('git', ['-C', tmpDir, 'push', 'origin', 'main'], { stdio: 'pipe', windowsHide: true });
        const fileUrl = `https://github.com/${registryOwner}/${registryRepo}/blob/main/flows/${filename}`;
        return res.json({ url: fileUrl, kind: 'direct', version, repo: `${registryOwner}/${registryRepo}` });
      } else {
        execFileSync('git', ['-C', tmpDir, 'push', 'origin', branchName!], { stdio: 'pipe', windowsHide: true });
        const prBody = [`Published from AgEnFK Flow Editor.`, '', `**Flow**: ${flow.name}`, flow.description ? `**Description**: ${flow.description}` : ''].filter(Boolean).join('\n');
        const prUrl = execFileSync('gh', [
          'pr', 'create',
          '--repo', `${registryOwner}/${registryRepo}`,
          '--head', `${ghUser}:${branchName}`,
          '--base', 'main',
          '--title', commitMsg,
          '--body', prBody,
        ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).toString().trim();
        return res.json({ url: prUrl, kind: 'pr', version, repo: `${registryOwner}/${registryRepo}` });
      }
    }

    return res.json({
      url: `https://github.com/${registryOwner}/${registryRepo}/blob/main/flows/${filename}`,
      kind: 'existing',
      note: 'Already published — no changes detected.',
      version,
      repo: `${registryOwner}/${registryRepo}`,
    });
  } catch (e: any) {
    res.status(502).json({ error: 'Failed to publish flow', detail: e?.message });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}));

// Flow Migration API
app.post("/projects/:id/flow/migrate", asyncHandler(async (req: any, res: any) => {
  const { id: projectId } = req.params;
  const { flowId, dryRun = false } = req.body;

  if (!flowId) {
    return res.status(400).json({ error: "flowId is required" });
  }

  const project = await storage.getProject(projectId);
  if (!project) {
    return res.status(404).json({ error: "Project not found" });
  }

  // Resolve the old (current) flow for this project
  const projectWithFlow = project as Project & { flowId?: string };
  const currentFlowId: string | undefined = projectWithFlow.flowId;

  let oldFlow: Flow;
  if (currentFlowId) {
    const found = await storage.getFlow(currentFlowId);
    if (!found) {
      return res.status(404).json({ error: `Current project flow '${currentFlowId}' not found` });
    }
    oldFlow = found;
  } else {
    // No custom flow set — use DEFAULT_FLOW
    oldFlow = DEFAULT_FLOW;
  }

  // Resolve the target flow
  const newFlow = await storage.getFlow(flowId);
  if (!newFlow) {
    return res.status(404).json({ error: `Target flow '${flowId}' not found` });
  }

  // Gather all items for this project
  const items = await storage.listItems({ projectId });

  // Run migration algorithm
  const migrationPlan = migrateCardsToFlow(items, oldFlow, newFlow);

  if (dryRun) {
    return res.json({ dryRun: true, migrations: migrationPlan });
  }

  // Apply migrations
  const applied: typeof migrationPlan = [];
  for (const plan of migrationPlan) {
    const item = items.find((i) => i.id === plan.itemId);
    if (!item) continue;

    if (plan.oldStatus !== plan.newStatus) {
      // Same rule as applyMigrationPlan: a migration may reshuffle items between
      // working steps, but it may never land one on the flow's exit anchor and
      // thereby complete the work without evidence. Positional mapping made this
      // reachable with a flow whose first step is simply named DONE.
      const migRealSteps = [...newFlow.steps]
        .sort((a: any, b: any) => a.order - b.order)
        .filter((st: any) => !st.isSpecial && !PLATFORM_STATUSES.has(st.name as Status));
      const migExit = migRealSteps[migRealSteps.length - 1]?.name?.toUpperCase();
      const target = String(plan.newStatus).toUpperCase();
      if ((target === migExit || target === Status.DONE)
          && String(plan.oldStatus).toUpperCase() !== Status.DONE) {
        console.warn(`[FLOW_MIGRATION] Refused to migrate ${plan.itemId} onto '${plan.newStatus}'.`);
        continue;
      }
      const migrationComment = {
        id: uuidv4(),
        author: 'FlowMigration',
        content: `Migrated from step '${plan.oldStatus}' to '${plan.newStatus}' (${plan.reason})`,
        timestamp: new Date(),
      };
      const updatedComments = [...(item.comments || []), migrationComment];
      await storage.updateItem(plan.itemId, {
        status: plan.newStatus as Status,
        comments: updatedComments,
      });
    }
    applied.push(plan);
  }

  io.emit('flow:migrate:complete', { projectId, flowId, migrations: applied });
  io.emit('items_updated');

  return res.json({ dryRun: false, migrations: applied });
}));

// Items API

app.get("/items", asyncHandler(async (req: any, res: any) => {
  const { type, status, parentId, includeArchived, projectId, active } = req.query;
  const query: any = {};
  if (type) query.type = type;
  if (status) query.status = status;
  if (parentId) query.parentId = parentId;
  if (projectId) query.projectId = projectId;

  // e248239d: the list leaves step records out (listShape), so their per-test results are never read back.
  let items = await storage.listItems({ ...query, hydrate: false });

  if (includeArchived !== 'true' && !status) {
    items = items.filter(i => i.status !== Status.ARCHIVED && i.status !== Status.TRASHED);
  }

  // active=true → only items in an active working step, i.e. NOT the flow's
  // anchors (TODO/DONE) and NOT an inactive status (BLOCKED/PAUSED/ARCHIVED/
  // TRASHED/IDEAS). Reuses core getActiveStepItems so this agrees exactly with
  // the gatekeeper's "active working step" definition. Flow-aware: each item is
  // judged against ITS OWN project's flow, so --all across mixed flows and any
  // custom flow both work. Keeps init's resume-check payload small (no DONE
  // pile-up). (TASK 2dd30da3.)
  if (active === 'true') {
    const flowByProject = new Map<string, Flow>();
    const allFlows = await storage.listFlows();
    const resolveFlow = async (pid: string | undefined): Promise<Flow> => {
      const key = pid ?? '';
      const cached = flowByProject.get(key);
      if (cached) return cached;
      let flow = DEFAULT_FLOW;
      if (pid) {
        const proj = await storage.getProject(pid);
        flow = getActiveFlow((proj as any)?.flowId ?? undefined, allFlows);
      }
      flowByProject.set(key, flow);
      return flow;
    };
    const kept: typeof items = [];
    for (const it of items) {
      const flow = await resolveFlow((it as any).projectId);
      if (getActiveStepItems([it as any], flow as any).length > 0) kept.push(it);
    }
    items = kept;
  }

  res.json(items.map(item => withActiveRun(listShape(item))));
}));

/**
 * cb4ef070: an item as the LIST carries it - without its step records. A
 * capture record holds a whole run's per-test results (one card was 1.8 MB,
 * one project's list 88 MB), and every verify makes every open board refetch
 * the list: serialising that blocked every request for seconds. Nothing reads
 * step records from the list; GET /items/:id and the gates, check-history and
 * warnings endpoints serve them.
 */
function listShape<T extends Record<string, any>>(item: T): T {
  const { stepRecords: _records, supersededRecords: _superseded, ...rest } = item;
  return rest as T;
}

app.post("/items/trash-archived", asyncHandler(async (req: any, res: any) => {
  const { projectId } = req.body;
  if (!projectId) return res.status(400).json({ error: "ProjectId is required" });

  const archivedItems = await storage.listItems({ projectId, status: Status.ARCHIVED });
  for (const item of archivedItems) {
    await trashRecursively(item.id);
  }

  io.emit('items_updated');
  res.json({ count: archivedItems.length });
}));

/*
 * ec325925: without its step records unless asked (?records=1). Every capture's
 * whole-suite results came back on every read - 11 MB for one card, past what
 * MCP get_item can return - and nothing outside the server reads them here.
 */
app.get("/items/:id", asyncHandler(async (req: any, res: any) => {
  const item = await storage.getItem(req.params.id);
  if (!item) {
    return res.status(404).json({ error: "Item not found" });
  }
  res.json(withActiveRun(req.query.records === '1' ? item : listShape(item)));
}));

/** GH-411: a card's usage so far with its sub-cards', closed or not; the board shows it on an open parent. */
app.get("/items/:id/usage", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  const usage = await computeItemUsage(storage, req.params.id);
  if (!usage) return res.status(404).json({ error: "Item not found" });
  res.json(usage);
}));

/**
 * 9569b4d7: the verify running on a card and the tail of what it printed, for
 * the board. No agent token: it is the project's own test output, which the
 * card's comments already carry a preview of. 404 when nothing runs.
 */
/**
 * cf6941e0 (CGLAB-430): every verify running now, across all projects, and
 * every one waiting on a person - the board's header chip. No agent token, like
 * active-run: card titles and each run's last line, no records or bodies.
 */
app.get("/verify-runs", limitBoardRoutes, asyncHandler(async (_req: any, res: any) => {
  res.json(await verifyRunsList());
}));

app.get("/items/:id/active-run", asyncHandler(async (req: any, res: any) => {
  const active = activeRunOf(req.params.id);
  if (!active) return res.status(404).json({ error: 'NO_ACTIVE_RUN' });
  const run = validateRuns.get(active.runId)!;
  res.json({ ...active, output: run.tail ?? run.output.slice(-RUN_TAIL_BYTES) });
}));

/**
 * Statuses an item may be CREATED with.
 *
 * Being born partway through a flow is legitimate — importing from JIRA or
 * GitHub brings items in whatever state they are already in, and parking an item
 * in a working step is normal. Being born FINISHED is not: `status` used to be
 * accepted raw here, so create_item({status:'DONE'}) was advertised on the MCP
 * surface and free, which is the same hole just closed on update_item one
 * function away. Completion is the one state that has to be earned through
 * validate_progress.
 *
 * Anything unrecognised anchors at TODO rather than failing the create: callers
 * legitimately pass a status they inherited, and refusing the whole creation
 * would be worse than starting the item where every item starts.
 */
function sanitizeCreateStatus(status: any, flow: { steps: Array<{ name: string; order: number; isAnchor?: boolean; isSpecial?: boolean }> }): Status {
  if (status === undefined || status === null || status === '') return Status.TODO;
  const upper = String(status).toUpperCase();
  if (PLATFORM_STATUSES.has(upper as Status)) return upper as Status;

  const real = [...flow.steps]
    .sort((a, b) => a.order - b.order)
    .filter(st => !st.isSpecial && !PLATFORM_STATUSES.has(st.name as Status));
  const exitName = real[real.length - 1]?.name?.toUpperCase();

  // Never born complete, whatever the exit step is called.
  if (upper === Status.DONE || (exitName && upper === exitName)) return Status.TODO;

  const match = real.find(st => st.name.toUpperCase() === upper);
  return match ? (match.name as Status) : Status.TODO;
}

// ── External tracker references (JIRA keys, and raw refs for other trackers) ──
//
// externalId/externalUrl have lived on AgEnFKItem since the JIRA importer, and
// the UI renders them as a clickable badge, but until now ONLY the JIRA and
// GitHub imports could write them — the item routes destructured a fixed field
// list that omitted both. These helpers are what let a plain create/update
// attach a reference, and they are the only validation standing in front of it.

/** Passed as `jiraItem` to clear an existing link. Safe as a sentinel because a
 *  bare word with no `-<number>` suffix can never be a valid issue key, so no
 *  real project can collide with it — see parseJiraKey. */
export const JIRA_UNLINK_SENTINEL = 'none';

/**
 * Strict JIRA issue-key parser, returning the canonical uppercase form or null.
 *
 * Anchored deliberately: an embedded key (a browse URL, or prose mentioning an
 * issue) is REJECTED rather than extracted, because silently pulling a key out
 * of arbitrary text turns a paste mistake into a wrong-but-plausible link. On
 * the disconnected path this format check is the only gate there is.
 */
export const parseJiraKey = (raw: unknown): string | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  // Bounded FIRST. The grammar below is anchored but not finite — a 5000-char
  // project key or a 400-digit issue number matches it — and this value becomes
  // the item's externalId, part of the derived browse URL, and part of an
  // outbound api.atlassian.com path. The raw-field branches cap their inputs;
  // without this, `jiraItem` was the way around both caps.
  if (trimmed.length > MAX_JIRA_KEY_LENGTH) return null;
  // Matched BEFORE upper-casing and against explicit ASCII classes, because
  // toUpperCase() folds non-ASCII into ASCII — 'ﬀ-1' would otherwise become the
  // accepted 'FF-1'. The project key must start AND end alphanumeric, so the
  // underscore can only appear between them: 'A_-1' is not a key JIRA issues.
  // The issue number is a positive integer with no leading zeros: JIRA numbers
  // issues from 1, and 'AB-007' would be a second spelling of 'AB-7', so two
  // cards could carry different externalIds for one issue.
  if (!/^[A-Za-z][A-Za-z0-9_]*[A-Za-z0-9]-[1-9]\d*$/.test(trimmed)) return null;
  return trimmed.toUpperCase();
};

/** Upper bounds on a stored reference. Items persist as a whole-object JSON blob
 *  (storage-sqlite), so an unbounded string here bloats every read of the item. */
export const MAX_EXTERNAL_ID_LENGTH = 200;
export const MAX_EXTERNAL_URL_LENGTH = 2048;
/** Real JIRA keys are short (project key <= 10 chars by Atlassian's own limit).
 *  This is deliberately generous while still finite. */
export const MAX_JIRA_KEY_LENGTH = 64;

/**
 * externalUrl is rendered as `href={item.externalUrl}` by both KanbanBoard.tsx
 * and CardDetailModal.tsx with no sanitising, so an attacker-supplied
 * `javascript:` or `data:` URL stored here is a stored-XSS trigger on click.
 * The server is the only place that can refuse it. http(s) only.
 *
 * Length is bounded separately, by the caller that accepts user-supplied URLs,
 * so an over-long URL is reported as over-long rather than as an unsafe scheme.
 * The internally derived browse URL is bounded at its source instead: the key
 * is capped by MAX_JIRA_KEY_LENGTH and cloudUrl comes from the OAuth token.
 */
export const isSafeExternalUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    // `http://user:pass@evil.com` is a well-formed http URL, and as a board
    // badge it is a credential-embedding phishing href. Nothing legitimate
    // needs userinfo in a tracker link.
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
};

/** Does this URL look like a JIRA browse link for exactly this key? Used to
 *  decide whether a URL already on the card still describes the key being
 *  linked. It is a shape check, not a provenance check — it cannot tell a
 *  server-derived URL from a caller-supplied one. */
export const isJiraBrowseUrlFor = (value: string, key: string): boolean => {
  if (!isSafeExternalUrl(value)) return false;
  try {
    const parsed = new URL(value);
    // Path only — the HOST is deliberately not checked, because this runs on
    // the disconnected path where there is no token and therefore no known
    // JIRA host to compare against. Stated plainly so nobody reads this as a
    // host guarantee: it does NOT verify the URL points at a real JIRA site.
    //
    // What bounds the risk is that this branch only ever RETAINS a URL already
    // stored on the card; it cannot introduce one. A caller able to plant
    // https://evil.example/browse/KEY can already do so directly via the raw
    // externalUrl field, which is an intentional capability for non-JIRA
    // trackers, and the server binds loopback only.
    //
    // Matched on SEGMENTS, decoded one at a time — not on the decoded whole
    // path. Decoding first and then comparing lets '%2F' smuggle a separator in,
    // so '/x%2Fbrowse%2FKEY' (a single real segment) would read as a browse
    // path. Per-segment decoding keeps '%2D' working as a spelling of '-' while
    // '%2F' stays inside one segment and simply fails to match.
    //
    // The last two segments must be 'browse' and the key, which tolerates a
    // context path ('/jira/browse/KEY' on JIRA Server/DC).
    const segments = parsed.pathname.split('/').map(decodeURIComponent);
    // A trailing slash leaves an empty final segment ('/browse/KEY/'), which
    // would otherwise fail to match and silently drop a usable stored URL.
    while (segments.length && segments[segments.length - 1] === '') segments.pop();
    if (segments.length < 2) return false;
    const last = segments[segments.length - 1].toUpperCase();
    const penultimate = segments[segments.length - 2].toUpperCase();
    return penultimate === 'BROWSE' && last === key.toUpperCase();
  } catch {
    return false;
  }
};

/**
 * Echo a rejected value back safely.
 *
 * `String(raw)` looks harmless but THROWS on an object with null toString and
 * valueOf, which turned the clean-rejection path into a 500. And the echo is
 * caller-controlled: unbounded it returns megabytes in the error body (and,
 * through bulk, once per entry), and raw control bytes reach the operator's
 * terminal, so it is truncated and stripped.
 */
export const describeRejectedInput = (raw: unknown): string => {
  let text: string;
  if (typeof raw === 'string') text = raw;
  else {
    try {
      text = JSON.stringify(raw) ?? Object.prototype.toString.call(raw);
    } catch {
      text = Object.prototype.toString.call(raw);
    }
  }
  // eslint-disable-next-line no-control-regex
  const printable = text.replace(/[\u0000-\u001f\u007f]/g, '');
  // Array.from, not slice: slice cuts UTF-16 code units and would emit a lone
  // surrogate into the JSON error body for input ending in astral characters.
  const chars = Array.from(printable);
  return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : printable;
};

type JiraResolution =
  | { kind: 'unlink' }
  | { kind: 'link'; externalId: string; externalUrl: string | null; warning?: string }
  | { kind: 'error'; error: string };

// No JIRA call may hang a create/update behind an unresponsive Atlassian, so
// every outbound call on the linking path is bounded — the API request helper
// set no timeout of its own, and neither did the token refresh it falls back to
// on a 401, which is the path that could stall unbounded.
export const JIRA_HTTP_TIMEOUT_MS = 8000;

/**
 * Resolve a `jiraItem` value into the reference pair to store.
 *
 * Validate-if-connected: with an OAuth token present the key is confirmed
 * against JIRA and the browse URL is derived from the token's cloudUrl; a key
 * JIRA refuses (404/403) is rejected outright. Without a token — the offline
 * and CI case — the format-checked key is stored bare, with no URL to invent.
 * If JIRA is merely unreachable the link still goes through, but it comes back
 * with a warning: an unverified link is a fact the caller must be told, not a
 * failure to swallow.
 */
export const resolveJiraReference = async (
  raw: unknown,
  current?: { externalId?: string | null; externalUrl?: string | null },
): Promise<JiraResolution> => {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === JIRA_UNLINK_SENTINEL) {
    return { kind: 'unlink' };
  }

  const key = parseJiraKey(raw);
  if (!key) {
    return {
      kind: 'error',
      error: `Invalid JIRA item '${describeRejectedInput(raw)}'. Expected an issue key like 'CGLAB-163', or '${JIRA_UNLINK_SENTINEL}' to unlink.`,
    };
  }

  // Hub-joined: this user's connection on the hub, never a local token.
  let session: JiraSession | null;
  try {
    session = await openJiraSession();
  } catch (err: any) {
    return {
      kind: 'link',
      externalId: key,
      externalUrl: keptBrowseUrl(key, current),
      warning: `Linked '${key}' without verifying it — the hub could not be reached (${err?.code || err?.message || 'unknown error'}).`,
    };
  }
  if (!session) {
    // Disconnected: the key is all we can honestly assert. But re-linking the
    // SAME key while offline must not destroy the URL already on the card —
    // that would silently strip the badge's href (see keptBrowseUrl).
    const bare: JiraResolution = { kind: 'link', externalId: key, externalUrl: keptBrowseUrl(key, current) };
    // Joined but not connected: same bare link, but say why and what fixes it.
    const hub = joinedHub();
    return hub ? { ...bare, warning: `Linked '${key}' without verifying it — ${await hubNotConnectedMessage(hub)}` } : bare;
  }

  const rawBrowseUrl = `${session.cloudUrl}/browse/${key}`;
  // The derived URL is stored and rendered as an href like any other, so it
  // goes through the same guard. cloudUrl comes from the OAuth resource list
  // unchecked, so a resource without a url yields the literal
  // 'undefined/browse/KEY' — which is not a URL at all, and must not be stored.
  const browseUrl = isSafeExternalUrl(rawBrowseUrl) ? rawBrowseUrl : null;
  try {
    await session.get(`issue/${encodeURIComponent(key)}?fields=summary`, JIRA_HTTP_TIMEOUT_MS);
    return { kind: 'link', externalId: key, externalUrl: browseUrl };
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 404 || status === 403 || status === 400) {
      return {
        kind: 'error',
        error: `JIRA item '${key}' could not be found or is not readable with the connected account (HTTP ${status}).`,
      };
    }
    // Transport failure, 5xx, expired refresh: the key is well-formed and JIRA
    // simply could not answer. Link, but say so.
    return {
      kind: 'link',
      externalId: key,
      externalUrl: browseUrl,
      warning: `Linked '${key}' without verifying it — JIRA could not be reached (${err?.code || err?.message || 'unknown error'}).`,
    };
  }
};

/**
 * The browse URL already on a card, kept when re-linking the SAME key without
 * a connection. Compared case-insensitively because `key` is normalised to
 * upper case while a raw externalId is stored verbatim. The card carries no
 * record of where its URL came from, so this cannot claim it was verified -
 * only that it is shaped like a browse link for this exact key, which is why a
 * leftover URL for a DIFFERENT issue is dropped.
 */
function keptBrowseUrl(
  key: string,
  current?: { externalId?: string | null; externalUrl?: string | null },
): string | null {
  const sameKey = (current?.externalId ?? '').trim().toUpperCase() === key;
  return sameKey && current?.externalUrl && isJiraBrowseUrlFor(current.externalUrl, key)
    ? current.externalUrl
    : null;
}

/** Attach an unverified-link warning to a response body, when there is one.
 *  Both item write paths need this, and the shape must stay identical between
 *  them so a client can read `jiraWarning` without caring which route ran. */
export const withJiraWarning = <T extends object>(payload: T, warning?: string): T =>
  warning ? { ...payload, jiraWarning: warning } : payload;

/**
 * Shared create/update handling for the reference fields. Returns the updates to
 * apply (possibly nulls, to clear), or an error string for a 400.
 */
export const buildExternalRefUpdates = async (
  body: any,
  current?: { externalId?: string | null; externalUrl?: string | null },
): Promise<{ error: string } | { updates: Record<string, any>; warning?: string }> => {
  const updates: Record<string, any> = {};
  let warning: string | undefined;

  if (body.jiraItem !== undefined) {
    const resolved = await resolveJiraReference(body.jiraItem, current);
    if (resolved.kind === 'error') return { error: resolved.error };
    if (resolved.kind === 'unlink') {
      updates.externalId = null;
      updates.externalUrl = null;
    } else {
      updates.externalId = resolved.externalId;
      updates.externalUrl = resolved.externalUrl;
      warning = resolved.warning;
    }
    // A validated key is authoritative: a conflicting raw externalId in the same
    // payload must not be able to overwrite it below.
    return { updates, warning };
  }

  if (body.externalId !== undefined) {
    if (body.externalId === null || body.externalId === '') {
      updates.externalId = null;
    } else if (typeof body.externalId !== 'string') {
      // String() would have turned an object into the literal '[object Object]'
      // and stored it as the card's tracker id.
      return { error: `Invalid externalId. Expected a string.` };
    } else if (body.externalId.length > MAX_EXTERNAL_ID_LENGTH) {
      return { error: `Invalid externalId. Maximum length is ${MAX_EXTERNAL_ID_LENGTH} characters.` };
    } else {
      updates.externalId = body.externalId;
    }
  }
  if (body.externalUrl !== undefined) {
    if (body.externalUrl === null || body.externalUrl === '') {
      updates.externalUrl = null;
    } else if (typeof body.externalUrl !== 'string') {
      return { error: `Invalid externalUrl. Expected a string.` };
    } else if (body.externalUrl.length > MAX_EXTERNAL_URL_LENGTH) {
      return { error: `Invalid externalUrl. Maximum length is ${MAX_EXTERNAL_URL_LENGTH} characters.` };
    } else if (!isSafeExternalUrl(body.externalUrl)) {
      return { error: `Invalid externalUrl. Only http(s) URLs without embedded credentials are allowed.` };
    } else {
      updates.externalUrl = body.externalUrl;
    }
  }

  return { updates, warning };
};

/** f36c8a42: the one refusal for a card asked to live under a project that does not exist. */
const unknownProjectError = (projectId: string) =>
  `Project ${projectId} not found. Run \`agenfk list-projects\` for the ids that exist.`;

app.post("/items", asyncHandler(async (req: any, res: any) => {
  console.log(`[API_DEBUG] POST /items body keys: ${Object.keys(req.body).join(', ')}`);
  const { type, title, description, parentId, status, implementationPlan, projectId } = req.body;

  if (!type || !title) {
    return res.status(400).json({ error: "Type and Title are required" });
  }

  if (!projectId) {
    return res.status(400).json({ error: "ProjectId is required" });
  }
  if (typeof projectId !== 'string') {
    return res.status(400).json({ error: "ProjectId must be a string" });
  }

  // f36c8a42: a card under a project that does not exist cannot be verified -
  // refuse it here rather than mint a card every later verify chokes on.
  const createProject: any = await storage.getProject(projectId);
  if (!createProject) {
    return res.status(404).json({ error: unknownProjectError(projectId) });
  }

  // A brand-new id can have no descendants, so pass itemId=null: existence and
  // project-match still apply, the cycle walk is skipped as impossible.
  // Resolve the project's flow so a create cannot mint a completed item.
  const createFlowForStatus = getActiveFlow(createProject.flowId, await storage.listFlows());

  const createParentError = await validateParentAssignment(null, projectId, parentId);
  if (createParentError) return res.status(400).json({ error: createParentError });

  // Resolve the tracker reference BEFORE minting the item: a bad key must leave
  // nothing behind, not create a card and then fail.
  const externalRef = await buildExternalRefUpdates(req.body);
  if ('error' in externalRef) return res.status(400).json({ error: externalRef.error });

  const newItem: AgEnFKItem = {
    id: uuidv4(),
    projectId,
    type: type as ItemType,
    title,
    description: description || "",
    // `status` used to be accepted raw here, so create_item({status:'DONE'}) was
    // documented on the MCP surface and free — the same hole just closed on
    // update_item, one function away. The rule that replaced it is the RELAXED
    // one: an item may be parked in any working step it already holds (JIRA and
    // GitHub imports bring items in whatever state they're in, and two
    // pre-existing tests rely on it). Only completion has to be earned, so
    // DONE and the flow's exit anchor are the only refused targets — see
    // sanitizeCreateStatus for the authoritative version of this rule.
    status: sanitizeCreateStatus(status, createFlowForStatus),
    parentId: parentId,
    implementationPlan: implementationPlan || "",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any;

  if (newItem.type === ItemType.BUG) {
    (newItem as any).severity = "LOW";
  }

  // On a brand-new item an unlink is a no-op — there is no prior reference to
  // clear — so only real values are carried over, leaving the fields absent
  // rather than explicitly null.
  if (externalRef.updates.externalId) (newItem as any).externalId = externalRef.updates.externalId;
  if (externalRef.updates.externalUrl) (newItem as any).externalUrl = externalRef.updates.externalUrl;

  const created = await storage.createItem(newItem);
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [API_CREATE] Item created: ${created.id} (${created.title}). Broadcasting refresh...`);
  io.emit('items_updated');
  io.emit('project_switched', { projectId: created.projectId });
  telemetry.capture('item_created', {
    itemType: created.type,
    flow_name: await resolveFlowName(created.projectId),
  });
  recordHubEvent({
    type: 'item.created',
    projectId: created.projectId,
    itemId: created.id,
    payload: { itemType: created.type, title: created.title, status: created.status, parentId: created.parentId ?? null },
  });

  if (created.parentId) {
    await syncParentStatus(created.parentId);
  }

  res.status(201).json(withJiraWarning(created, externalRef.warning));
}));

app.post("/items/bulk", asyncHandler(async (req: any, res: any) => {
  console.log(`[API_DEBUG] POST /items/bulk processing ${req.body?.items?.length} items`);
  const { items } = req.body;
  if (!Array.isArray(items)) {
    return res.status(400).json({ error: "Expected items array" });
  }

  // Same rules as PUT /items/:id (CGLAB-377): the internal token exempts
  // nothing, and a forward move is the board's alone, recorded on the card.
  const fromBoard = req.headers['x-agenfk-ui'] === '1';
  const results = [];
  // Rejected entries are reported back rather than silently dropped — the route
  // already `continue`s past unknown ids, which hides mistakes.
  const skipped: Array<{ id: string; error: string }> = [];
  // Separate from `skipped`: these entries DID apply, with a caveat.
  const warnings: Array<{ id: string; warning: string }> = [];
  // parent -> whether something under it was released (see RollUp)
  const parentIdsToSync = new Map<string, boolean>();
  const syncLater = (id: string, released: boolean) => parentIdsToSync.set(id, (parentIdsToSync.get(id) ?? false) || released);
  const projectIds = new Set<string>();

  for (const { id, updates: bodyUpdates } of items) {
    const currentItem = await storage.getItem(id);
    if (!currentItem) continue;

    const { title, description, status, parentId, context, implementationPlan, reviews, comments, sortOrder } = bodyUpdates;

    // The bulk route applied NO flow validation, so it was a way around the
    // per-item gate: one request could move any number of items any distance
    // forward. Same rule as PUT /items/:id, reported per entry rather than
    // failing the whole batch.
    let bulkPreviousAfter: string | undefined;
    let bulkMoveComment: ReturnType<typeof statusMoveComment> | undefined;
    let bulkRolledBack: any[] | undefined;
    let bulkSuperseded: any[] | undefined;
    const bulkFlow = status !== undefined && status !== currentItem.status
      ? getActiveFlow((await storage.getProject(currentItem.projectId) as any)?.flowId, await storage.listFlows())
      : undefined;
    if (bulkFlow) bulkPreviousAfter = previousStatusAfter(currentItem.status, status, bulkFlow, currentItem.previousStatus);
    if (bulkFlow && !PLATFORM_STATUSES.has(status as Status)) {
      if (isCompletionStep(status, bulkFlow)) {
        skipped.push({ id, error: completionRefusal(status) });
        continue;
      }
      const bulkAllowed = buildAllowedTransitions(currentItem.status, bulkFlow, currentItem.previousStatus);
      if (!bulkAllowed.has(status)) {
        skipped.push({ id, error: `FLOW VIOLATION: Cannot transition from '${currentItem.status}' to '${status}' in flow '${bulkFlow.name}'.` });
        continue;
      }
      const move = classifyStatusMove(id, currentItem.status, status, bulkFlow, fromBoard, currentItem.previousStatus);
      if ('refusal' in move) {
        skipped.push({ id, error: move.refusal });
        continue;
      }
      bulkMoveComment = move.comment;
      if (isMoveBack(currentItem.status, currentItem.previousStatus, status, bulkFlow)) {
        const frozen = await frozenTestsRollbackRefusal(currentItem, status, bulkFlow);
        if (frozen) { skipped.push({ id, error: frozen }); continue; }
        bulkRolledBack = recordsAfterRollback((currentItem as any).stepRecords, status, bulkFlow);
        bulkSuperseded = supersededByRollback(currentItem, status, bulkFlow);
      } else if (fromBoard && isForwardMove(currentItem.status, status, bulkFlow, currentItem.previousStatus)) {
        bulkRolledBack = [...((currentItem as any).stepRecords ?? []), manualAdvanceRecord(currentItem.status, status)];
      }
    }

    // Resolved ABOVE the archive/unarchive `continue`s below. Those branches
    // skip the rest of the loop, so a reference resolved after them was dropped
    // on exactly those entries — a 200 with no link written and nothing in
    // `skipped`, and a MALFORMED key accepted in silence. This is the same
    // mistake PUT /items/:id had, so it gets the same fix.
    const bulkRef = await buildExternalRefUpdates(bodyUpdates, currentItem as any);
    if ('error' in bulkRef) {
      skipped.push({ id, error: bulkRef.error });
      continue;
    }
    const bulkRefUpdates = bulkRef.updates as any;
    const hasBulkRef = Object.keys(bulkRefUpdates).length > 0;
    // A bulk link made while JIRA was unreachable is written UNVERIFIED, and the
    // caller has to be told. Reported through its OWN channel rather than
    // through `skipped`: an entry in `skipped` means "this did not happen", and
    // an unverified link DID happen. Emitted by noteUnverifiedLink() only after
    // the write commits — pushing it here would claim a link on the entries that
    // are later abandoned by the parent guard or by a failed write.
    const noteUnverifiedLink = () => {
      if (bulkRef.warning) warnings.push({ id, warning: bulkRef.warning });
    };

    if (status === Status.ARCHIVED && currentItem.status !== Status.ARCHIVED) {
      await archiveRecursively(id);
      if (hasBulkRef) await storage.updateItem(id, bulkRefUpdates);
      noteUnverifiedLink();
      if (currentItem.parentId) syncLater(currentItem.parentId, true);
      continue;
    }

    if (status !== undefined && status !== Status.ARCHIVED && currentItem.status === Status.ARCHIVED) {
      await unarchiveRecursively(id);
      await storage.updateItem(id, {
        status: status as Status, ...bulkRefUpdates,
        ...(bulkMoveComment ? { comments: [...(currentItem.comments ?? []), bulkMoveComment] } : {}),
        ...(bulkRolledBack ? { stepRecords: bulkRolledBack } : {}),
        ...(bulkSuperseded ? { supersededRecords: bulkSuperseded } : {}),
      } as any);
      noteUnverifiedLink();
      continue;
    }

    // Same guard as PUT /items/:id — this route is an update despite the POST
    // verb, so without it every state that guard forbids stays reachable here.
    const bulkParentError = await validateParentAssignment(id, currentItem.projectId, parentId);
    if (bulkParentError) {
      skipped.push({ id, error: bulkParentError });
      continue;
    }

    const updates: any = {};
    if (title !== undefined) updates.title = title;
    if (description !== undefined) updates.description = description;
    if (status !== undefined) updates.status = status;
    if (parentId !== undefined) updates.parentId = parentId === '' ? null : parentId;
    if (context !== undefined) updates.context = context;
    if (implementationPlan !== undefined) updates.implementationPlan = implementationPlan;
    if (reviews !== undefined) updates.reviews = reviews;
    if (comments !== undefined) updates.comments = comments;
    if (bulkMoveComment) updates.comments = [...(comments ?? currentItem.comments ?? []), bulkMoveComment];
    if (bulkFlow) updates.previousStatus = bulkPreviousAfter;
    if (bulkRolledBack) updates.stepRecords = bulkRolledBack;
    if (bulkSuperseded) updates.supersededRecords = bulkSuperseded;
    if (bulkFlow) updates.lastChecks = null;
    if (sortOrder !== undefined) updates.sortOrder = sortOrder;

    Object.assign(updates, bulkRef.updates);

    try {
      const updated = await storage.updateItem(id, updates);
      results.push(updated);
      noteUnverifiedLink();
      projectIds.add(updated.projectId);

      if (updated.parentId) {
        syncLater(updated.parentId, updated.status !== currentItem.status && await landedFinished(updated));
      }
      // A re-parent changes the child set of the old parent too, so it needs
      // re-deriving as well — otherwise it keeps a status computed from a child
      // it no longer has.
      if (currentItem.parentId && currentItem.parentId !== updated.parentId) {
        syncLater(currentItem.parentId, true);
      }
    } catch (e) {
      // Previously swallowed entirely, so a failed write looked like a success
      // to the caller. Reported now that there is a channel for it.
      // The id is user data; a format string built from it lets a caller plant
      // console directives (`%s`, `%o`). Passed as an argument instead.
      console.error('[API_BULK] Error updating %s:', id, e);
      skipped.push({ id, error: `Update failed: ${(e as any)?.message ?? 'unknown error'}` });
    }
  }

  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [API_BULK] Processed ${results.length} items. Broadcasting refresh...`);
  io.emit('items_updated');
  projectIds.forEach(projectId => io.emit('project_switched', { projectId }));

  for (const [parentId, released] of parentIdsToSync) {
    await syncParentStatus(parentId, { released });
  }

  // `skipped` and `warnings` are both additive — existing callers read `results`
  // only. They mean different things: `skipped` did not apply, `warnings` did
  // apply but with a caveat (an unverified JIRA link).
  res.json({
    results,
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}));

app.put("/items/:id", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  console.log(`[API_DEBUG] PUT /items/${req.params.id} body keys: ${Object.keys(req.body).join(', ')}`);
  const { title, description, status, type, parentId, context, implementationPlan, reviews, tests, comments, sortOrder, branchName, prUrl, prNumber, prStatus, externalId, externalUrl, worktree } = req.body;
  // BUG 93d9fbd0: a card's tests are a list of records; anything else is refused
  // before it is stored, where the verify path would trip over it.
  if (tests !== undefined && !Array.isArray(tests)) return res.status(400).json({ error: 'tests must be an array of test records' });

  const currentItem = await storage.getItem(req.params.id);
  if (!currentItem) {
    return res.status(404).json({ error: "Item not found" });
  }

  // 686fdbf6: where the card runs, chosen on the card - never by re-parenting it.
  let worktreeUpdates: Record<string, unknown> = {};
  if (worktree !== undefined) {
    const choice = await resolveWorktreeChoice(worktree, currentItem);
    if ('error' in choice) return res.status(400).json({ error: choice.error });
    worktreeUpdates = choice.updates;
  }

  // The internal token no longer exempts a status change from anything below
  // (CGLAB-377). It is a file any same-user agent can read, and nothing
  // legitimate sends it here: validate writes its own result through storage.
  // It still selects setup behaviour for the worktree hook further down.
  const isInternalVerify = req.headers['x-agenfk-internal'] === VERIFY_TOKEN;
  const fromBoard = req.headers['x-agenfk-ui'] === '1';

  // Flow-aware transition validation. This runs for EVERY project, not only
  // those with a custom flow assigned: the previous `if (projectFlowId)` guard
  // meant a project on the shipped default flow — the majority — got no
  // validation at all, so `--status TEST` straight from TODO was accepted.
  // getActiveFlow falls back to DEFAULT_FLOW when no custom flow is set.
  let moveComment: ReturnType<typeof statusMoveComment> | undefined;
  let previousAfter: string | undefined;
  let statusChanged = false;
  let rolledBackRecords: any[] | undefined;
  let supersededRecords: any[] | undefined;
  // CGLAB-612: resolved once for a real status change and reused by the event
  // emitter far below, which sits in its own block and cannot see a const
  // declared inside the validation block.
  let activeFlowForEvents: TransitionFlow | undefined;
  if (status !== undefined && status !== currentItem.status) {
    const project = await storage.getProject(currentItem.projectId);
    const projectFlows = await storage.listFlows();
    const activeFlow = getActiveFlow((project as any)?.flowId, projectFlows);
    activeFlowForEvents = activeFlow;
    if (isCompletionStep(status, activeFlow)) {
      return res.status(403).json({ error: completionRefusal(status) });
    }
    const allowed = buildAllowedTransitions(currentItem.status, activeFlow, currentItem.previousStatus);
    if (!allowed.has(status)) {
      return res.status(400).json({
        error: `FLOW VIOLATION: Cannot transition from '${currentItem.status}' to '${status}' in the active flow '${activeFlow.name}'. Allowed targets: ${[...allowed].join(', ')}. Forward transitions go through validate_progress, which records evidence and checks the step's exit criteria.`
      });
    }
    // Forward is the board's alone: the user chose to keep drag-and-drop, and
    // every such move is recorded. The header is forgeable until CGLAB-383.
    const move = classifyStatusMove(req.params.id, currentItem.status, status, activeFlow, fromBoard, currentItem.previousStatus);
    if ('refusal' in move) {
      return res.status(409).json({ error: move.refusal });
    }
    moveComment = move.comment;
    previousAfter = previousStatusAfter(currentItem.status, status, activeFlow, currentItem.previousStatus);
    if (isMoveBack(currentItem.status, currentItem.previousStatus, status, activeFlow)) {
      const frozen = await frozenTestsRollbackRefusal(currentItem, status, activeFlow);
      if (frozen) return res.status(409).json({ error: frozen });
      rolledBackRecords = recordsAfterRollback((currentItem as any).stepRecords, status, activeFlow);
      supersededRecords = supersededByRollback(currentItem, status, activeFlow);
    } else if (fromBoard && isForwardMove(currentItem.status, status, activeFlow, currentItem.previousStatus)) {
      rolledBackRecords = [...((currentItem as any).stepRecords ?? []), manualAdvanceRecord(currentItem.status, status)];
    }
    statusChanged = true;
  }

  // Validate type change
  if (type !== undefined) {
    const validTypes = Object.values(ItemType);
    if (!validTypes.includes(type)) {
      return res.status(400).json({ error: `Invalid type '${type}'. Must be one of: ${validTypes.join(', ')}` });
    }
    if (type !== currentItem.type) {
      // With sub-items, the ONLY allowed type change is EPIC -> STORY: an
      // epic's children are stories, so demoting the parent to a story keeps
      // the EPIC -> STORY -> TASK hierarchy coherent. Every other transition
      // on an item that has children would break the shape the board relies
      // on, so it stays blocked (CGLAB-86).
      const children = await storage.listChildren(req.params.id);
      const epicToStory = currentItem.type === ItemType.EPIC && type === ItemType.STORY;
      if (children.length > 0 && !epicToStory) {
        return res.status(400).json({ error: `Cannot change type of an item with children. Only EPIC -> STORY is allowed when the item has sub-items; for any other transition, remove or reassign the children first.` });
      }
    }
  }

  const parentError = await validateParentAssignment(req.params.id, currentItem.projectId, parentId);
  if (parentError) return res.status(400).json({ error: parentError });

  // Resolved AFTER the cheap local guards above, so a request already doomed by
  // a bad type or parent never spends a live JIRA round-trip, and ABOVE the
  // archive/unarchive early returns, because those returns used to skip the
  // reference entirely: `--status ARCHIVED --jira-item X`
  // answered 200 having written no link, and a MALFORMED key answered 200 instead
  // of 400. Validation has to happen on every path that can answer success.
  const externalRef = await buildExternalRefUpdates(req.body, currentItem as any);
  if ('error' in externalRef) return res.status(400).json({ error: externalRef.error });
  const hasExternalRefUpdate = Object.keys(externalRef.updates).length > 0;

  // Both archive branches answer with the freshly-read item plus any
  // unverified-link warning. Written once so the two cannot drift — the warning
  // was originally dropped on exactly these paths.
  const respondWithStoredItem = async () => {
    const stored = await storage.getItem(req.params.id);
    // Deleted between the archive write and this read: answer 404 rather than
    // spreading null into an object and returning a 200 carrying only a warning.
    if (!stored) return res.status(404).json({ error: "Item not found" });
    return res.json(withJiraWarning(stored as any, externalRef.warning));
  };

  if (status === Status.ARCHIVED && currentItem.status !== Status.ARCHIVED) {
    await archiveRecursively(req.params.id);
    if (hasExternalRefUpdate || Object.keys(worktreeUpdates).length) await storage.updateItem(req.params.id, { ...(externalRef.updates as any), ...worktreeUpdates } as any);
    io.emit('items_updated');
    if (currentItem.parentId) await syncParentStatus(currentItem.parentId, { released: true });
    return respondWithStoredItem();
  }

  if (status !== undefined && status !== Status.ARCHIVED && currentItem.status === Status.ARCHIVED) {
    await unarchiveRecursively(req.params.id);
    await storage.updateItem(req.params.id, {
      status: status as Status, ...(externalRef.updates as any), ...worktreeUpdates,
      ...(moveComment ? { comments: [...(currentItem.comments ?? []), moveComment] } : {}),
      ...(rolledBackRecords ? { stepRecords: rolledBackRecords } : {}),
      ...(supersededRecords ? { supersededRecords } : {}),
    } as any);
    io.emit('items_updated');
    return respondWithStoredItem();
  }

  const updates: any = { ...worktreeUpdates };
  if (title !== undefined) updates.title = title;
  if (description !== undefined) updates.description = description;
  if (status !== undefined) updates.status = status;
  if (type !== undefined) updates.type = type;
  // Normalize the detach forms ('' / null) to undefined-in-storage semantics.
  if (parentId !== undefined) updates.parentId = parentId === '' ? null : parentId;
  if (context !== undefined) updates.context = context;
  if (implementationPlan !== undefined) updates.implementationPlan = implementationPlan;
  if (reviews !== undefined) updates.reviews = reviews;
  if (tests !== undefined) updates.tests = sanitizeCallerTests(tests, currentItem.tests);
  // Which agent works this card. It belongs on the ITEM, not in a browser's
  // localStorage: it is the same fact the hub already records as `--model` /
  // `--harness` when a PR opens, it has to survive a machine change, and a
  // per-machine key made opening card B inherit card A's agent.
  //
  // Stored as an opaque string on purpose — the server has no agent registry
  // and should not grow one. A hostile value is inert: the desktop main process
  // resolves it by exact match against a closed set at spawn time, so anything
  // unknown is refused there rather than executed.
  if (typeof req.body?.agentId === 'string' && req.body.agentId.length <= 64) {
    updates.agentId = req.body.agentId;
  }
  if (comments !== undefined) updates.comments = comments;
  if (moveComment) updates.comments = [...(comments ?? currentItem.comments ?? []), moveComment];
  if (statusChanged) updates.previousStatus = previousAfter;
  if (rolledBackRecords) updates.stepRecords = rolledBackRecords;
  if (supersededRecords) updates.supersededRecords = supersededRecords;
  // The last verify's checks belong to the step the card just left (CGLAB-382 review).
  if (statusChanged) updates.lastChecks = null;
  if (sortOrder !== undefined) updates.sortOrder = sortOrder;
  if (branchName !== undefined) updates.branchName = branchName;
  if (prUrl !== undefined) updates.prUrl = prUrl;
  if (prNumber !== undefined) updates.prNumber = prNumber;
  if (prStatus !== undefined) updates.prStatus = prStatus;
  // The JIRA link (main's mechanism, and it is the newer one).
  Object.assign(updates, externalRef.updates);
  /*
   * The link to an issue in another tracker (af47b248).
   *
   * Declared in types.ts since before this route existed and dropped by the
   * destructure ever since, so not one item in the database carried one: a
   * field complete at both ends with nothing joining them. Absence of a mention leaves it alone, because renaming a card must
   * not unpair it.
   */
  if (externalId !== undefined) updates.externalId = externalId;
  if (externalUrl !== undefined) updates.externalUrl = externalUrl;

  try {
    // GH-389: a status change saves its usage in the same write, if the card
    // has not moved meanwhile (computing it can take seconds).
    const putUsage = statusChanged
      ? await prepareMoveUsage(req.params.id, currentItem.status, status, activeFlowForEvents!)
      : NO_USAGE;
    const updated = statusChanged
      ? await saveMove(req.params.id, currentItem, updates, putUsage)
      : await storage.updateItem(req.params.id, updates);
    if (!updated) return res.status(409).json(movedMeanwhile(req.params.id, currentItem.status));
    // beae41a0/2ec08b41: a card that really moved is no longer held where it waited on a person - a save that
    // leaves the status alone, or a move refused above, keeps the wait.
    if (statusChanged && awaitingPerson.delete(req.params.id)) notifyVerifyRuns();

    /*
     * A status change through this route is a route INTO WORK, and it had no
     * worktree hook at all — only the validate paths did.
     *
     * The consequence was not subtle: turning autoWorktree on in a project
     * whose items had already left TODO meant those items might never get one.
     * The setting reads as enabled and does nothing, and the agent edits the
     * main checkout believing it has its own tree.
     *
     * Only when the status actually MOVED and the new step is real work: TODO
     * is not work, and cutting a tree for it would put one on every card the
     * moment a project turns the setting on. shouldAutoWorktree still decides
     * who qualifies, so EPICs and children are refused here exactly as they
     * are everywhere else.
     */
    if (status !== undefined && updated.status !== currentItem.status && updated.status !== Status.TODO) {
      await ensureWorktreeForItem(updated, isInternalVerify);
    }

    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [API_UPDATE] Item ${updated.id} status: ${updated.status}. Broadcasting refresh...`);
    io.emit('items_updated');
    io.emit('project_switched', { projectId: updated.projectId });

    if (updated.parentId) {
      await syncParentStatus(updated.parentId, { released: statusChanged && await landedFinished(updated) });
    }
    // A re-parent changes the child set of BOTH parents. Without this the old
    // parent keeps a status derived from a child it no longer has — e.g. it sat
    // at IN_PROGRESS only because of the child that just moved away, and should
    // now roll up to DONE.
    if (currentItem.parentId && currentItem.parentId !== updated.parentId) {
      await syncParentStatus(currentItem.parentId, { released: true });
    }

    if (status !== undefined && status !== currentItem.status) {
      telemetry.capture('item_status_changed', {
        fromStatus: currentItem.status,
        toStatus: status,
        itemType: updated.type,
        flow_name: await resolveFlowName(updated.projectId),
      });
      // CGLAB-612: the PUT path is the ROLLBACK path, so its event carries the
      // same stamp; GH-389: and it records the usage of the step it leaves. PUT
      // can never reach a completion step (refused above), so no item.closed.
      // activeFlowForEvents is set by the validation block under this same condition.
      recordMoveEvents(updated, currentItem.status, status, activeFlowForEvents!, putUsage);
    } else {
      recordHubEvent({
        type: 'item.updated',
        projectId: updated.projectId,
        itemId: updated.id,
        payload: { changedFields: Object.keys(updates) },
      });
    }
    if (Array.isArray(comments) && comments.length > (currentItem.comments?.length ?? 0)) {
      const newest = comments[comments.length - 1];
      recordHubEvent({
        type: 'comment.added',
        projectId: updated.projectId,
        itemId: updated.id,
        payload: { author: newest?.author, content: newest?.content, step: newest?.step },
      });
    }

    // No close handling here: PUT refuses every route into DONE (CGLAB-377), so it
    // can never close a card. The routes that can - verify, sibling propagation,
    // the parent roll-up - all report it through recordMoveEvents.
    res.json(withJiraWarning(updated, externalRef.warning));
  } catch (error) {
    res.status(404).json({ error: "Item not found" });
  }
}));

app.delete("/items/:id", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  const itemToDelete = await storage.getItem(req.params.id);
  if (!itemToDelete) {
    return res.status(404).json({ error: "Item not found" });
  }
  if (awaitingPerson.delete(req.params.id)) notifyVerifyRuns();

  const success = await trashRecursively(req.params.id);
  if (success) {
    const timestamp = new Date().toISOString();
    console.log(`[${timestamp}] [API_TRASH] Item trashed: ${req.params.id}. Broadcasting refresh...`);
    io.emit('items_updated');

    if (itemToDelete.parentId) {
      await syncParentStatus(itemToDelete.parentId, { released: true });
    }

    res.status(204).send();
  } else {
    res.status(500).json({ error: "Failed to delete item" });
  }
}));

// ── Move item (and children) to another project ──────────────────────────────

const moveToProjectRecursively = async (id: string, targetProjectId: string): Promise<number> => {
  await storage.updateItem(id, { projectId: targetProjectId });
  const children = await storage.listItems({ parentId: id });
  let count = 1;
  for (const child of children) {
    count += await moveToProjectRecursively(child.id, targetProjectId);
  }
  return count;
};

app.post("/items/:id/move", asyncHandler(async (req: any, res: any) => {
  const { targetProjectId } = req.body;
  if (!targetProjectId) {
    return res.status(400).json({ error: "Missing required field: targetProjectId" });
  }

  const item = await storage.getItem(req.params.id);
  if (!item) {
    return res.status(404).json({ error: "Item not found" });
  }

  const targetProject = await storage.getProject(targetProjectId);
  if (!targetProject) {
    return res.status(404).json({ error: "Target project not found" });
  }

  /*
   * 7ddeaf7c (review): a merge owed across the move would be lost - the
   * parent's verify looks for it in its own project. Refused while open, in
   * either direction; owed inside the moved subtree, it moves with it.
   */
  const across = await obligationsAcrossMove(item as any);
  if (across.length) {
    return res.status(409).json({ error: 'DEFERRED_OBLIGATION_OPEN', message: `Not moved: ${across.join('; ')}. The parent's verify looks for that merge in its own project, so moving now would drop it. Close the parent first (merge the work, then verify it), or move them together.` });
  }

  const sourceProjectId = item.projectId;
  const movedCount = await moveToProjectRecursively(req.params.id, targetProjectId);

  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] [API_MOVE] Moved ${movedCount} item(s) from project ${sourceProjectId} to ${targetProjectId}`);

  recordHubEvent({
    type: 'item.moved',
    projectId: targetProjectId,
    itemId: req.params.id,
    payload: { fromProjectId: sourceProjectId, toProjectId: targetProjectId, movedCount },
  });

  // Notify both source and target project boards
  io.emit('items_updated');

  const moved = await storage.getItem(req.params.id);
  res.json({ item: moved, movedCount });
}));

// ── Verify Endpoints ─────────────────────────────────────────────────────────

// ── Async validate runs (CGLAB-10) ───────────────────────────────────────────
// A verifyCommand can legitimately run for many minutes; holding the HTTP
// response open for its whole lifetime meant clients timed out while the
// server finished anyway (and agents misread slow success as failure). With
// `async: true`, the validate endpoint answers 202 + runId as soon as a
// command must execute, runs it in the background, and exposes live status
// and output at GET /items/validate-runs/:runId. Outcomes are additionally
// persisted through the normal comment/transition path, so a lost run record
// (server restart) never loses the result itself.
export interface ValidateRun {
  runId: string;
  itemId: string;
  status: 'running' | 'passed' | 'failed';
  output: string;
  message?: string;
  itemStatus?: string;
  /** Per-check results when the step's checks refused or ran (CGLAB-380). */
  checks?: CheckResult[];
  startedAt: Date;
  finishedAt?: Date;
  /** Answered 202 and running in the background; a sync fast path never sets it. */
  started?: boolean;
  /** The step the card was leaving when the run started (9569b4d7). */
  step?: string;
  /** The last few KiB of what the run printed, for the board (9569b4d7); `output` is the bounded head followers stream. */
  tail?: string;
  /** cf6941e0: the card's project and title, for the list of running verifies across projects. */
  projectId?: string;
  title?: string;
  /** cf6941e0: what the run is doing now. */
  phase?: VerifyPhase;
}
/** cf6941e0 — what a running verify is doing: its checks, waiting for a suite-run slot, or running a suite. */
export type VerifyPhase =
  | { state: 'checking' }
  | { state: 'queued'; ahead: number }
  | { state: 'running'; kind: 'whole' | 'affected' | 'tests-only' | 'reused'; files?: number }
  /** beae41a0: waiting on another run of this tree - the report it writes, an identical capture, or a sibling's final verify. */
  | { state: 'waiting'; on: 'report' | 'identical-run' | 'sibling' };
const validateRuns = new Map<string, ValidateRun>();
/** 9569b4d7: how much of a run's latest output the board is shown. */
const RUN_TAIL_BYTES = 8192;
/** Append to a run's output: the bounded head for followers, and the rolling tail for the board. */
function appendRunOutput(run: ValidateRun, chunk: string, headCap = 256 * 1024): void {
  if (run.output.length < headCap) run.output += chunk.slice(0, headCap - run.output.length);
  run.tail = ((run.tail ?? '') + chunk).slice(-RUN_TAIL_BYTES);
  notifyVerifyRuns();
}
/** 9569b4d7: a run has started in the background - the board shows it on the card. */
function markRunStarted(run: ValidateRun, step: string, item?: { projectId?: string; title?: string }): void {
  run.started = true;
  run.step = step;
  run.projectId = item?.projectId;
  run.title = item?.title;
  run.phase ??= { state: 'checking' };
  io.emit('items_updated');
  notifyVerifyRuns();
}
/** cf6941e0: what a run is doing now, for the list of running verifies. */
function setRunPhase(run: ValidateRun | undefined, phase: VerifyPhase): void {
  if (!run) return;
  run.phase = phase;
  notifyVerifyRuns();
}

/**
 * cf6941e0 — verifies held only by a person (the step's approval, or a command
 * waiting for its approval), by card. The CLI waits for the approval up to 9
 * minutes and then gives up, so an entry is shown for 10 at most; a new verify
 * of the card replaces it.
 */
const awaitingPerson = new Map<string, { step: string; since: Date; projectId?: string; title?: string }>();
const AWAITING_PERSON_TTL_MS = 10 * 60 * 1000;

/** The last line a run printed, colour codes stripped, for the list (cf6941e0). */
function lastLineOf(text: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  const lines = (text ?? '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n|\r/).map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  return last === undefined ? undefined : last.slice(0, 200);
}

/**
 * cf6941e0 — every verify running now, in any project, and every one held by a
 * person: what the board's header lists. Deliberately small - no step records,
 * no output bodies - since it is pushed on every change.
 */
async function verifyRunsList(): Promise<any[]> {
  const names = new Map<string, string | undefined>();
  const nameOf = async (projectId?: string) => {
    if (!projectId) return undefined;
    if (!names.has(projectId)) names.set(projectId, ((await storage.getProject(projectId).catch(() => null)) as any)?.name);
    return names.get(projectId);
  };
  const out: any[] = [];
  const running = new Set<string>();
  for (const run of validateRuns.values()) {
    if (run.status !== 'running' || !run.started) continue;
    running.add(run.itemId);
    const lastLine = lastLineOf(run.tail);
    out.push({ runId: run.runId, itemId: run.itemId, title: run.title, projectId: run.projectId, projectName: await nameOf(run.projectId),
      step: run.step ?? '', startedAt: new Date(run.startedAt).toISOString(), phase: run.phase ?? { state: 'checking' }, ...(lastLine ? { lastLine } : {}) });
  }
  const now = Date.now();
  for (const [itemId, w] of awaitingPerson) {
    if (now - w.since.getTime() > AWAITING_PERSON_TTL_MS) { awaitingPerson.delete(itemId); continue; }
    if (running.has(itemId)) continue;
    out.push({ itemId, title: w.title, projectId: w.projectId, projectName: await nameOf(w.projectId), step: w.step, startedAt: w.since.toISOString(), phase: { state: 'awaiting-person' } });
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** cf6941e0: push the list, coalescing a burst (output chunks, phase changes) into one event. */
let verifyRunsPush: NodeJS.Timeout | null = null;
function notifyVerifyRuns(): void {
  if (verifyRunsPush) return;
  verifyRunsPush = setTimeout(() => {
    verifyRunsPush = null;
    verifyRunsList().then(list => io.emit('verify_runs', list)).catch(() => { /* the next change pushes again */ });
  }, 250);
  if (typeof verifyRunsPush.unref === 'function') verifyRunsPush.unref();
}
/** The verify running on a card now, as item responses carry it; undefined when none runs. */
function activeRunOf(itemId: string): { runId: string; step: string; startedAt: string } | undefined {
  const runId = activeValidateRunByItem.get(itemId);
  const run = runId ? validateRuns.get(runId) : undefined;
  if (!run || run.status !== 'running' || !run.started) return undefined;
  return { runId: run.runId, step: run.step ?? '', startedAt: new Date(run.startedAt).toISOString() };
}
const withActiveRun = <T extends { id: string }>(item: T): T => {
  const activeRun = activeRunOf(item.id);
  return activeRun ? { ...item, activeRun } : item;
};
const activeValidateRunByItem = new Map<string, string>();
const VALIDATE_RUN_TTL_MS = 60 * 60 * 1000;
// Prune on creation instead of timers — keeps tests deterministic and the map bounded.
function pruneValidateRuns() {
  const now = Date.now();
  for (const [id, run] of validateRuns) {
    if (run.finishedAt && now - run.finishedAt.getTime() > VALIDATE_RUN_TTL_MS) validateRuns.delete(id);
  }
}

// ── validate_progress: unified exit-criteria gate (flow-aware) ───────────────
// On a step that needs a command (the final step, or any boundary step) the
// server runs project.verifyCommand and ignores a caller's (CGLAB-378); on an
// intermediate step a caller's command is optional and runs as an extra check.

/**
 * The `tests` array a caller sends through PUT /items/:id (log-test re-sends
 * the whole list with one record appended). A record the SERVER wrote is kept
 * exactly as stored, matched by id, so it can be neither lost nor rewritten; a
 * new record loses `commit`, which is what makes a green spendable by sibling
 * propagation. Without this, anyone could write a PASSED record for the
 * project's command at HEAD onto a DONE sibling and land a red card on DONE
 * (CGLAB-378 review).
 */
/**
 * A card's stored test records, whatever was stored (BUG 93d9fbd0). Before PUT
 * sanitised them, any value could land in `tests`: an object, a string, a list
 * with nulls. Every reader on the verify path goes through this.
 */
function testRecords(x: unknown): any[] {
  return Array.isArray(x) ? x.filter(t => !!t && typeof t === 'object' && !Array.isArray(t)) : [];
}

function sanitizeCallerTests(incoming: unknown, stored: any[] | undefined): any {
  if (!Array.isArray(incoming)) return incoming;
  const byId = new Map((stored ?? []).filter(t => t && t.id).map(t => [t.id, t]));
  // A record is an object; null, numbers and strings are dropped (BUG 93d9fbd0).
  return incoming.filter((t: any) => !!t && typeof t === 'object' && !Array.isArray(t)).map((t: any) => {
    if (byId.has(t.id)) return byId.get(t.id);
    // treeState (3ffc9651) spends a green exactly like a commit does.
    const { commit: _dropped, commitRoot: _droppedRoot, treeState: _droppedState, ...rest } = t;
    return rest;
  });
}

/** What a verify reply says when it ignored the caller's command (CGLAB-378). */
function ignoredCommandNote(ignored: string, projectCommand?: string): string {
  return `⚠️ The command you passed (\`${ignored}\`) was ignored: on this step the server runs the project's own verify command${projectCommand ? ` (\`${projectCommand}\`)` : ''}. If that command is wrong, change it with \`agenfk update-project <id> --verify-command "<cmd>"\`.`;
}

/**
 * A response (or the async run's recorder) whose every JSON reply carries
 * `note`: as a `warning` field, and at the head of `message`, which is what
 * older CLIs print. One wrapper rather than an edit at each of validate's
 * many reply sites, so a new reply cannot forget it.
 */
export function withNote<T extends { status: (code: number) => any; json: (body: any) => any }>(res: T, note: string, opts: { warning?: boolean; message?: boolean } = {}): T {
  // Clients print `message || error`, so a reply that only had an error gets a
  // message too, or the note would travel in a field nobody shows.
  // `warning: false` adds to the message only: an account of what was judged
  // is not a warning, and must not replace one (d26832d6 #9).
  const add = (body: any) => (body && typeof body === 'object')
    ? {
        ...body, ...(opts.warning === false ? {} : { warning: note }),
        // `message: false`: the note is already in the message another way (the full check list).
        message: opts.message === false ? body.message
          : typeof body.message === 'string' ? `${note}\n\n${body.message}`
          : typeof body.error === 'string' ? `${note}\n\n${body.error}` : note,
      }
    : body;
  const proxy: T = new Proxy(res, {
    get(target, key) {
      if (key === 'json') return (body: any) => target.json(add(body));
      if (key === 'status') return (code: number) => { target.status(code); return proxy; };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return proxy;
}
/** Trailing line of every verify response that reports a step outcome. The
 *  transition line sits at the top and the next step's criteria banner pushes
 *  it out of a `| tail`; the LAST line must always say where the card is
 *  (CGLAB-275). `nowOn` after a move, `staysOn` after a refused advance. */
/** The exit criteria of the step an item just entered, as the agent's next
 *  work definition. It NAMES the step: an unnamed banner was read as the
 *  criteria of the step the agent believed it was on (CGLAB-275). */
const criteriaBanner = (step: string, criteria: string) =>
  `\n\n⚠️ MANDATORY EXIT CRITERIA for ${step} — the step this item is now on. You MUST satisfy ALL of the following before calling validate_progress again:\n\n${criteria}`;
const nowOn = (status: string) => `\n\nItem is now on ${status}.`;

/**
 * 37a292a7: after an advance, what leaving the step the card landed on will run
 * - the text for the reply and the plan as a field. Nothing when it landed on
 * the exit step, or the plan cannot be read (it is advice, never a failure).
 */
async function nextLeaveNote(itemId: string): Promise<{ text: string; field: { leavePlan?: LeavePlan } }> {
  const plan = await leavePlanOf(itemId).catch(() => null);
  const notes = await leaveStepNotes(itemId).catch(() => ({ unchecked: '', brief: '' }));
  return { text: `${notes.unchecked}${notes.brief}${plan ? `\n\n${plan.advice}` : ''}`, field: plan ? { leavePlan: plan } : {} };
}

/**
 * CGLAB-457 (review): the two notes a move can carry, read from the card, its
 * project and its flow once - they are on every move, and reading them again
 * for each note tripled the storage work of a verify that touches neither.
 */
async function leaveStepNotes(itemId: string): Promise<{ unchecked: string; brief: string }> {
  const item: any = await storage.getItem(itemId);
  if (!item) return { unchecked: '', brief: '' };
  const project: any = await storage.getProject(item.projectId);
  const flow: any = getActiveFlow(project?.flowId, await storage.listFlows());
  // Each note on its own: one that fails leaves the other, so a lint fault never hides the review hint.
  const [unchecked, brief] = await Promise.all([
    uncheckedStepNote(item, flow).catch(() => ''),
    reviewBriefNote(item, flow).catch(() => ''),
  ]);
  return { unchecked, brief };
}

/** CGLAB-457: the card has just landed on the step its own review is recorded on: say how to brief the reviewer. */
async function reviewBriefNote(item: any, flow: any): Promise<string> {
  if (await reviewStepRefusal(item, flow)) return '';
  return `\n\n🔎 ${item.status} is this card's review step. Give a separate agent the reviewer's brief: agenfk review brief ${item.id}. When it reports, check each finding against the code, fix or reject it, then record the review: agenfk review record ${item.id} --transcript <the reviewer's session log> --findings '<json>'.`;
}

/**
 * CGLAB-457: the card has just landed on a step whose exit criteria ask for an
 * independent review or a person's go-ahead the flow does not check. The work
 * is still asked for - only nothing holds the card to it - so the agent is
 * told to do it anyway, and who can make the flow check it.
 */
async function uncheckedStepNote(item: any, flow: any): Promise<string> {
  const owner = flow?.source === 'hub'
    ? "This flow came from your org's hub: ask a hub admin to change it."
    : 'Change it with `agenfk flow edit` or the flow editor.';
  const role = (flow?.steps ?? []).find((st: any) => st.name === item.status)?.role;
  const reviewFix = (step: string) => (role ? `The flow should add the review-record check to ${step} (its '${role}' role stays).` : `The flow should give ${step} role 'review'.`);
  const notes = flowContractWarnings(flow?.steps).filter(w => w.step === item.status).map(w => (w.kind === 'review'
    ? `⚠️ ${w.step} asks for an independent review that this flow does not check: review independently all the same, and record it (agenfk review record). ${reviewFix(w.step!)} ${owner}`
    : `⚠️ ${w.step} asks for a person's go-ahead that this flow does not check: get it before you advance, all the same. The flow should give ${w.step} the human-approval check. ${owner}`));
  return notes.length ? `\n\n${notes.join('\n')}` : '';
}
const staysOn = (status: string) => `\n\nThe advance was refused. Item stays on ${status}.`;

// Advances item to the next flow step. On failure the advance is refused and the item stays put (CGLAB-275).
// `asyncRun` (pre-reserved by the route so the concurrency guard has no
// check-then-set window) only changes behaviour when a command actually
// executes; every other path (anchor advance, sibling propagation, no-command
// step, errors) responds synchronously as before — the route discards the
// unused reservation in that case.
/** What the step's checks decided (CGLAB-380), carried into the transition that follows them. */
interface StepGate {
  results: CheckResult[];
  blocked: boolean;
  /**
   * Set when the gate refused because a command from the repository holds
   * characters a screen cannot show faithfully: the caller answers with
   * `COMMAND_UNREADABLE`, naming the command, rather than a generic failed-check reply.
   */
  unreadable?: { message: string; command?: string };
  /** CGLAB-428: the checks leaving this step would run, switched off by the org's hub. */
  disabled: Array<{ id: string; source: string }>;
  /** The capture this verify ran or reused, for saying which (d26832d6 #15). */
  capture?: any;
  /**
   * 3ffc9651 review: the step it judged. A gate is handed to a later call (a
   * slow gate's background re-entry, a sibling that waited on another's final
   * verify); if the card moved meanwhile, its verdict is about another step.
   */
  step: string;
  /** 281adef0: the parent this gate judged the card's suite as deferred to; the close follows it. */
  deferredTo?: string;
}

/** Same directory once symlinks are resolved (/tmp vs /private/tmp on macOS); unreadable paths compare as written. */
function sameDir(a: string, b: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/** aa98ccf4: live cards other than this one whose resolved tree is the card's own tree. */
async function liveTreeMatesOf(item: any, root: string | null, projectRoot: string | null | undefined, anchorNames: Set<string>): Promise<Array<{ id: string; title: string; status: string }>> {
  if (!root || !item.projectId) return [];
  const items = (await storage.listItems({ projectId: item.projectId } as any)) as any[];
  const out: Array<{ id: string; title: string; status: string }> = [];
  for (const other of items) {
    if (!other?.id || other.id === item.id) continue;
    const status = String(other.status ?? '').toUpperCase();
    // A card on an anchor (TODO, DONE, or a flow's own names) holds no work in
    // the tree; neither does an inactive one.
    if (status === 'DONE' || anchorNames.has(status) || INACTIVE_STATUSES.has(status)) continue;
    const otherRoot = resolveCommitRoot(await withEffectiveWorktree(other), projectRoot).root;
    if (otherRoot && sameDir(otherRoot, root)) {
      out.push({ id: other.id, title: String(other.title ?? other.id), status });
    }
  }
  return out;
}

/** The branch a card works on: its own, else its nearest ancestor's (branches live on top-level items). */
async function branchOfCard(item: any): Promise<string | null> {
  let cur: any = item;
  for (let depth = 0; cur && depth < 16; depth++) {
    if (typeof cur.branchName === 'string' && cur.branchName.trim()) return cur.branchName.trim();
    cur = cur.parentId ? await storage.getItem(cur.parentId) : null;
  }
  return null;
}

/**
 * What the review-record check needs (CGLAB-381): the card's place in its
 * tree, its review records, every author identity on it and its descendants,
 * where its work began, and its descendants' close commits.
 */
/** CGLAB-420: the warnings a card cannot leave the step that writes tests with unanswered. */
const ANSWER_REQUIRED = new Set(['new-tests-born-green']);
/**
 * e2ab4ced: tests removed (or renamed) while changing behaviour. Blocking, but
 * the agent may answer why they go - an agent refused a legitimate deletion
 * kept the tests' names and repointed them, hiding the change. Never on a
 * refactoring step, where behaviour must not change.
 */
// 6dd15e6e: not red-set-passes-by-name - the red set is the card's own specification, and deleting it is no change of behaviour.
const ANSWERABLE_REMOVALS = new Set(['test-count-not-lower']);

/** A card's descendants, breadth first (at most 5000). */
async function descendantsOf(item: any): Promise<any[]> {
  const out: any[] = [];
  const queue = [item.id];
  while (queue.length && out.length < 5000) {
    const kids: any[] = (await storage.listItems({ parentId: queue.shift() } as any)) as any;
    for (const k of kids) { out.push(k); queue.push(k.id); }
  }
  return out;
}

/**
 * CGLAB-420: the failing warnings a card and its descendants left their steps
 * with, from their exit records - the last exit per step and check, so a step
 * left again after a rollback supersedes the earlier one.
 */
async function treeWarningsOf(item: any): Promise<TreeWarning[]> {
  const out: TreeWarning[] = [];
  for (const card of [item, ...(await descendantsOf(item))]) {
    const latest = new Map<string, TreeWarning | null>();
    for (const r of card.stepRecords ?? []) {
      if (r?.kind !== 'exit' || !Array.isArray(r.checks)) continue;
      for (const c of r.checks) {
        const key = `${r.step}\u0000${c?.id}`;
        // Its own list is not a warning of the tree: at an epic it would repeat every story's.
        // An unanswered red on an error is the normal path of TDD, not news for a reviewer.
        const noise = c?.id === 'red-is-assertion' && typeof c?.answer !== 'string';
        // e2ab4ced: an answered removal is the reviewer's to judge, as a warning is.
        latest.set(key, (c?.severity === 'warn' || c?.answeredRemoval === true) && c?.outcome === 'fail' && c?.id !== 'tree-warnings' && !noise
          ? { itemId: card.id, title: String(card.title ?? ''), step: String(r.step), check: String(c.id), detail: String(c.detail ?? '').slice(0, 300),
            // fe3ca491: whether it held the card - had to be answered, or a person passed it - rather than only advised.
            // A record from before the flag: the answer-required warnings are exactly the ones that held (review of fe3ca491).
            held: c?.answeredRemoval === true || (r.heldMarked === true ? c?.heldUntilAnswered === true : ANSWER_REQUIRED.has(String(c?.id))),
            ...(typeof c.answer === 'string' ? { answer: c.answer } : c?.overridden?.reason ? { answer: `passed by ${c.overridden.by ?? 'a person'} on the board: ${c.overridden.reason}` } : {}) }
          : null);
      }
    }
    for (const w of latest.values()) if (w) out.push(w);
  }
  return out;
}

/** CGLAB-420: the tests a card's descendants froze (their testSurface records), oldest first. */
async function descendantSurfacesOf(item: any): Promise<Array<{ itemId: string; files: Record<string, string>; head: string | null; complete: boolean; at: string }>> {
  const out: Array<{ itemId: string; files: Record<string, string>; head: string | null; complete: boolean; at: string }> = [];
  for (const d of await descendantsOf(item)) {
    const rec = [...(d.stepRecords ?? [])].reverse().find((r: any) => r?.kind === 'record' && r.name === 'testSurface');
    const v = rec?.value;
    if (!v || typeof v !== 'object' || !v.files || typeof v.files !== 'object') continue;
    out.push({ itemId: d.id, files: v.files, head: typeof v.head === 'string' ? v.head : null, complete: v.complete !== false, at: String(rec.at ?? '') });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * CGLAB-420: a reply that brought a card (the one verified, or an ancestor it
 * pushed along) onto a review step hands over its tree's warnings, so they
 * reach the reviewer's brief. On a parent the child's verify is the only reply
 * anyone reads at that moment. The statuses are read when this wraps the reply.
 */
async function withReviewBrief<T extends { status: (code: number) => any; json: (body: any) => any }>(res: T, itemId: string, opts: { done?: () => boolean } = {}): Promise<T> {
  const before = new Map<string, string>();
  let cur: any = await storage.getItem(itemId);
  for (let depth = 0; cur && depth < 16; depth++) { before.set(cur.id, cur.status); cur = cur.parentId ? await storage.getItem(cur.parentId) : null; }
  const brief = async (): Promise<string> => {
    const notes: string[] = [];
    for (const [id, was] of before) {
      const card: any = await storage.getItem(id);
      if (!card || card.status === was) continue;
      const project: any = await storage.getProject(card.projectId);
      const flow = getActiveFlow(project?.flowId, await storage.listFlows());
      const review = resolveStepChecks(flow.steps, card.status).find(c => c.id === 'review-record' && c.applicable);
      if (!review) continue;
      // Reviewed at its parent: its own review step reviews nothing.
      if (review.params?.appliesTo !== 'every-card' && card.parentId && !(await storage.listItems({ parentId: card.id } as any)).length) continue;
      const ws = await treeWarningsOf(card);
      if (ws.length) notes.push(`🔎 [${id.slice(0, 8)}] "${card.title}" is now on ${card.status}, its review step. Its tree raised these warnings: give them to the reviewer along with the diff.\n${describeTreeWarnings(ws)}`);
    }
    return notes.join('\n\n');
  };
  const proxy: T = new Proxy(res, {
    get(target, key) {
      if (key === 'json') return (body: any) => {
        void brief()
          .then(note => (note && body && typeof body === 'object' && typeof body.message === 'string' ? { ...body, message: `${body.message}\n\n${note}` } : body), () => body)
          .then(b => {
            // A reply already settled another way (an internal error, a sent response) is not overwritten.
            if (opts.done?.() || (target as any).headersSent) return;
            target.json(b);
          })
          .catch((e: any) => console.error(`[VALIDATE] could not send a reply: ${e?.message ?? e}`));
        return proxy;
      };
      if (key === 'status') return (code: number) => { target.status(code); return proxy; };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return proxy;
}

async function reviewEvidence(item: any, root: string | null, depth = 0, git: GitRunner = gitRun): Promise<any> {
  const descendants = await descendantsOf(item);
  const children = descendants.filter(d => d.parentId === item.id);
  const authors: Array<{ client: string; sessionId: string; agentId: string | null }> = [];
  for (const c of [item, ...descendants]) {
    for (const r of c.stepRecords ?? []) {
      const a = r?.actor;
      if (a && typeof a.sessionId === 'string' && !authors.some(x => x.sessionId === a.sessionId && x.agentId === (a.agentId ?? null))) {
        authors.push({ client: String(a.client), sessionId: a.sessionId, agentId: a.agentId ?? null });
      }
    }
  }
  const firstExit = (item.stepRecords ?? []).find((r: any) => r?.kind === 'exit' && typeof r.head === 'string');
  const descendantCommits: string[] = [];
  if (root) {
    for (const d of descendants) {
      try {
        const out = git.run(['-C', root, 'log', '--format=%H', '--fixed-strings', `--grep=[${d.id}]`]).trim();
        for (const sha of out.split('\n').filter(Boolean)) if (!descendantCommits.includes(sha)) descendantCommits.push(sha);
      } catch { /* no history to read: nothing to require */ }
    }
  }
  // CGLAB-457: the start the range defaults to, for the refusal to name (the card's tree, not the card alone).
  const range = root && depth === 0 ? await reviewRangeOf(item, root, git) : null;
  const evidence = {
    itemId: item.id,
    ...(range && !('error' in range) ? { rangeFrom: range.from } : {}),
    hasParent: !!item.parentId,
    childCount: children.length,
    childrenReviewed: 0,
    records: Array.isArray(item.reviewRecords) ? item.reviewRecords : [],
    authors,
    startHead: firstExit?.head ?? null,
    descendantCommits,
    currentTree: root && depth === 0 ? treeContentState(root, reportOwnedOf(root, await storage.getProject(item.projectId), git), git) : null,
  };
  // A child counts only when its OWN latest review passes the same test, over
  // its own authors and commits - having a record is not enough (CGLAB-381
  // review). Its tree has moved on since, so the tree is not compared.
  for (const c of children) {
    if (!Array.isArray(c.reviewRecords) || !c.reviewRecords.length) continue;
    const e = await reviewEvidence(c, root, depth + 1, git);
    e.descendantCommits = [...new Set([...e.descendantCommits, ...ownCloseCommits(c.id, root, git)])];
    if (judgeReview(e, root, args => git.run(args), { bindTree: false }).outcome === 'pass') evidence.childrenReviewed++;
  }
  return evidence;
}

/** The close commits of one card, found by the `[<id>]` its close commit message carries. */
function ownCloseCommits(id: string, root: string | null, git: GitRunner = gitRun): string[] {
  if (!root) return [];
  try { return git.run(['-C', root, 'log', '--format=%H', '--fixed-strings', `--grep=[${id}]`]).trim().split('\n').filter(Boolean); } catch { return []; }
}

/** JIRA keys on a card and its ancestors, nearest first. */
async function keysOfCard(item: any): Promise<string[]> {
  const keys: string[] = [];
  let cur: any = item;
  for (let depth = 0; cur && depth < 16; depth++) {
    if (typeof cur.externalId === 'string' && cur.externalId.trim()) keys.push(cur.externalId.trim());
    cur = cur.parentId ? await storage.getItem(cur.parentId) : null;
  }
  return keys;
}

/**
 * Run the checks for leaving the card's current step (CGLAB-380), and record
 * the outcome on the card (`lastChecks`) and, when they pass, the records they
 * produced (step records of kind 'record', which a rollback over this step
 * drops like any other). A test report is captured only when a check of THIS
 * step needs per-test results, or the NEXT step reads its entry record - that
 * capture is then the next step's entry, so no suite runs just to snapshot.
 */
/**
 * Checks the project verify command settles on this transition. On the one
 * that ends the flow the command runs anyway, so with no per-test report a
 * `suite-green` capture would only run the same suite twice.
 */
function deferredToCommand(flow: { steps: any[] }, status: string, project: any, toParent?: unknown): string[] {
  // 281adef0: deferred to the parent, the suite runs nowhere on this card - not
  // as a capture, not as the command - so whatever it would settle is deferred.
  if (toParent) return ['suite-green'];
  const sorted = sortedFlowSteps(flow as any);
  const next = sorted[sorted.findIndex(st => st.name === status) + 1];
  const final = !next || next.name === Status.DONE || isBoundaryStep(next);
  // The EFFECTIVE command, not only the stored row: a project that declares
  // its verifyCommand in `.agenfk/project.json` must defer the suite to it too.
  const { command } = effectiveVerifyCommand(project);
  return final && !effectiveTestReportOf(project) && command ? ['suite-green'] : [];
}

/**
 * The parent a card's close defers the project's suite to (281adef0), or null
 * when the card must run it itself. One answer for the step gate and the close:
 *  - the flow says verifyAt 'parent', and this move ENDS the flow (a mid-flow
 *    boundary still runs the command it requires);
 *  - the parent is in the SAME project (a moved card keeps a parentId into its
 *    old project, whose verify runs a different command in a different tree);
 *  - the parent is still open and worked: not DONE, paused, blocked or shelved,
 *    and not on its flow's exit step;
 *  - and no verify of the parent is running now: that run may not see this
 *    card's close commit, so the card runs its own.
 * The roll-up never walks such a parent onto its exit step (syncParentStatus),
 * so its own final verify - the one run - always happens.
 */
async function parentToDeferTo(item: any, flow: { steps: any[]; verifyAt?: unknown; verifyAtScope?: unknown }): Promise<any | null> {
  if (flowVerifyAt(flow) !== 'parent' || !item?.parentId) return null;
  const sorted = sortedFlowSteps(flow as any);
  const index = sorted.findIndex(st => st.name === item.status);
  if (index < 0 || !leavingEndsFlow(sorted as any, index)) return null;
  const parent: any = await storage.getItem(item.parentId);
  if (!parent || parent.projectId !== item.projectId) return null;
  // Open AND being worked: a paused or blocked parent may never come back to run it.
  const parentStatus = String(parent.status).toUpperCase();
  if (parentStatus === 'DONE' || INACTIVE_STATUSES.has(parentStatus) || parent.status === sorted[sorted.length - 1]?.name) return null;
  if (activeValidateRunByItem.has(parent.id)) return null;
  // The parent's verify tests the PARENT's tree: a child whose work lives in another one runs its own -
  // unless the scope is 'project' (7ddeaf7c), and the other tree is a checkout of the same repository,
  // so that the child's close commit can be merged into the parent's (unmergedDeferredWork holds the parent until it is).
  const project: any = await storage.getProject(item.projectId);
  const childRoot = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  const parentRoot = resolveCommitRoot(await withEffectiveWorktree(parent), project?.projectRoot).root;
  if (!childRoot || !parentRoot) return null;
  if (childRoot !== parentRoot && (effectiveVerifyAtScope(flow, project) !== 'project' || !sameRepository(childRoot, parentRoot))) return null;
  return parent;
}

/** A card that deferred its suite run from another tree, by the commit it closed on (7ddeaf7c). */
type UnmergedWork = { id: string; title: string; sha: string; branch: string | null };

/** Whether two checkouts share one repository (the same git common dir), so a commit made in one is reachable from the other. */
function sameRepository(a: string, b: string): boolean {
  const commonDir = (root: string): string | null => {
    try { return fs.realpathSync(path.resolve(root, gitRun.run(['-C', root, 'rev-parse', '--git-common-dir']).trim())); } catch { return null; }
  };
  const ca = commonDir(a);
  return ca !== null && ca === commonDir(b);
}

/**
 * 7ddeaf7c — what a close deferred to a parent in ANOTHER tree leaves behind:
 * the commit the child closed on, and its branch, so the parent's verify can
 * tell whether that work has been merged into the tree it tests. Null when the
 * two share a tree: the parent's run sees the child's work as it stands.
 */
function crossTreeDeferral(childRoot: string | null, parentRoot: string | null, committed?: string | null): { sha: string; root: string; branch: string | null } | null {
  if (!childRoot || !parentRoot || childRoot === parentRoot) return null;
  // The close commit's own sha when it made one: HEAD could have moved since.
  const sha = committed || readHead(childRoot, gitRun);
  if (!sha) return null;
  let branch: string | null = null;
  try { branch = gitRun.run(['-C', childRoot, 'rev-parse', '--abbrev-ref', 'HEAD']).trim() || null; } catch { /* detached or unreadable */ }
  return { sha, root: childRoot, branch: branch === 'HEAD' ? null : branch };
}

/**
 * 7ddeaf7c — the deferred work the card's own suite run would miss: every card
 * that deferred its run to this one (directly, or through a card that deferred
 * in turn) from another tree, whose close commit is not reachable from this
 * card's HEAD. The parent's verify tests the parent's tree; until that work is
 * merged there, a green would cover a tree without it.
 */
async function unmergedDeferredWork(item: any, project: any): Promise<UnmergedWork[]> {
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  if (!root) return [];
  const missing: UnmergedWork[] = [];
  // By whom each card deferred TO, not by its parent now: a card re-parented or detached after it deferred still owes the merge.
  const byTarget = new Map<string, any[]>();
  for (const other of await storage.listItems({ projectId: item.projectId, hydrate: false } as any) as any[]) {
    if (!other.suiteDeferredTo) continue;
    const list = byTarget.get(other.suiteDeferredTo);
    if (list) list.push(other); else byTarget.set(other.suiteDeferredTo, [other]);
  }
  const seen = new Set<string>();
  const walk = (targetId: string): void => {
    for (const child of byTarget.get(targetId) ?? []) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      const at = child.suiteDeferredCommit;
      if (at?.sha) {
        let merged = false;
        try { gitRun.run(['-C', root, 'merge-base', '--is-ancestor', at.sha, 'HEAD']); merged = true; } catch { /* not an ancestor, or not in this repository */ }
        if (!merged) missing.push({ id: child.id, title: child.title, sha: at.sha, branch: at.branch ?? null });
      }
      walk(child.id);
    }
  };
  walk(item.id);
  return missing;
}

/**
 * 7ddeaf7c — what a close commit would leave out: unstaged changes and
 * untracked files (ignored ones excepted). A card deferring from another tree
 * hands the parent only what is committed, so these would never be tested.
 */
function uncommittableChanges(root: string, { staged = true }: { staged?: boolean } = {}): string[] | null {
  let out: string;
  // Explicit: a user's status.showUntrackedFiles=no would otherwise hide an untracked file from this check. Null: unreadable.
  try { out = gitRun.run(['-C', root, 'status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']); } catch { return null; }
  // Porcelain is `XY path`: Y is the worktree side, so anything but a space there (untracked `??` included) is not staged.
  // With staged: false (after the commit) a staged change counts too: it is not in the commit either.
  return out.split('\n').filter(l => l.length > 3 && (l[1] !== ' ' || (!staged && l[0] !== ' '))).map(l => l.slice(3));
}

function deferredUncommittedRefusal(item: any, root: string, loose: string[]) {
  const SHOWN = 20;
  return {
    status: item.status, error: 'DEFERRED_CLOSE_UNCOMMITTED',
    message: `❌ This card defers its suite run to its parent from another worktree, and the parent's run sees only what this card commits - but ${root} has changes the close commit would leave out: ${loose.slice(0, SHOWN).map(f => `\`${f}\``).join(', ')}${loose.length > SHOWN ? ` and ${loose.length - SHOWN} more` : ''}. Stage what belongs to this card (and remove or ignore the rest), then verify again. Nothing moved.${staysOn(item.status)}`,
  };
}

function deferredUnreadableRefusal(item: any, root: string) {
  return {
    status: item.status, error: 'DEFERRED_CLOSE_UNCOMMITTED',
    message: `❌ This card defers its suite run to its parent from another worktree, so the commit it closes on must be read from ${root} - and git could not read it (status or HEAD). Nothing moved; check the worktree, then verify again.${staysOn(item.status)}`,
  };
}

/** 7ddeaf7c (review): open deferral obligations that a move of `item`'s subtree out of its project would split. */
async function obligationsAcrossMove(item: any): Promise<string[]> {
  const all = await storage.listItems({ projectId: item.projectId, hydrate: false } as any) as any[];
  const byId = new Map(all.map(c => [c.id, c]));
  const inside = new Set<string>([item.id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const c of all) if (c.parentId && inside.has(c.parentId) && !inside.has(c.id)) { inside.add(c.id); grew = true; }
  }
  const project: any = await storage.getProject(item.projectId);
  // Completed, not shelved: a trashed or archived card ran nothing and may come back (review of 7ddeaf7c).
  const outOfPlay = new Set([Status.TRASHED, Status.ARCHIVED, Status.IDEAS].map(String));
  const finished = new Set([...finishedStatusesOf(getActiveFlow(project?.flowId, await storage.listFlows()))].filter(x => !outOfPlay.has(x)));
  const out: string[] = [];
  for (const c of all) {
    if (!c.suiteDeferredTo || !c.suiteDeferredCommit?.sha) continue;
    /*
     * The obligation is settled only by the card whose own verify RAN the
     * suite: up the deferral edges past every card that deferred again (a
     * finished parent that passed it on to its own parent settled nothing).
     * Every card on that chain must stay on one side of the move, or the
     * settling card's walk loses the commit.
     */
    const chain: any[] = [c];
    let at: any = byId.get(c.suiteDeferredTo);
    while (at && !chain.includes(at)) {
      chain.push(at);
      if (!(finished.has(String(at.status)) && at.suiteDeferredTo)) break;
      at = byId.get(at.suiteDeferredTo);
    }
    const settler = chain[chain.length - 1];
    if (settler === c || (finished.has(String(settler.status)) && !settler.suiteDeferredTo)) continue;
    if (chain.every(x => inside.has(x.id)) || chain.every(x => !inside.has(x.id))) continue;
    out.push(`[${c.id.substring(0, 8)}] "${c.title}" deferred its suite run from another worktree to [${settler.id.substring(0, 8)}] "${settler.title}", which has not run it yet`);
  }
  return out;
}

/** How unmerged deferred work is named to the agent, in the refusal and the leave plan. */
const describeUnmerged = (missing: UnmergedWork[]): string =>
  missing.map(m => `[${m.id.substring(0, 8)}] "${m.title}" (${m.branch ? `branch ${m.branch}, ` : ''}commit ${m.sha.substring(0, 12)})`).join(', ');

function unmergedRefusal(item: any, missing: UnmergedWork[]) {
  return {
    status: item.status, error: 'DEFERRED_CHILD_UNMERGED',
    message: `❌ This card's verify runs the project's suite over everything its children did, and ${missing.length === 1 ? 'a child' : `${missing.length} children`} deferred ${missing.length === 1 ? 'its run' : 'their runs'} to it from another worktree without the work being in this card's tree yet: ${describeUnmerged(missing)}. Merge ${missing.length === 1 ? 'it' : 'them'} into this card's branch (a merge: a squash or a rebase makes new commits, which do not count), then verify again. Nothing was run.${staysOn(item.status)}`,
  };
}

/**
 * 961f301d — approval first. While the step still waits for a person (its own
 * approval, or a command waiting for theirs), nothing a capture or a command
 * run could find lets the card go, and the person is not shown the card until
 * the refusal comes back. So the gate then skips the slow work - reported as
 * deferred to the verify after the approval - and answers inline. The cheap
 * checks still run, so a person approving can see (and override) them at once.
 */
async function waitsOnPerson(item: any, flow: { steps: any[] }, project: any): Promise<boolean> {
  const resolved = resolveStepChecks(flow.steps, item.status).filter(c => c.severity === 'block');
  const records: any[] = ((await storage.getItem(item.id)) as any)?.stepRecords ?? [];
  const here = records.filter(r => r?.step === item.status);
  // Only an override the gate would honour lifts a check: on a passkey step, a signed one.
  const signedOnly = stepWantsPasskey(flow as Flow, item.status);
  const overridden = new Set(here.filter(r => r.kind === 'override' && typeof r.check === 'string' && (!signedOnly || r.authority === 'passkey')).map(r => r.check));
  if (awaitingPersonCommands(resolved, flow, project).some(c => !overridden.has(c.id))) return true;
  const approval = resolved.find(c => c.applicable && c.id === 'human-approval');
  if (!approval || overridden.has('human-approval')) return false;
  const inherited = approval.params.appliesTo === 'every-card' ? [] : await ancestorApprovals(item, item.status);
  const { own, up } = countedApproval(approval.params, approvalsAt({ stepRecords: here }, item.status), inherited);
  return !own && !up;
}

/** The step's command checks that wait for a person to approve their command: never run. */
function awaitingPersonCommands(resolved: ReturnType<typeof resolveStepChecks>, flow: any, project: any): ReturnType<typeof resolveStepChecks> {
  if (flow?.origin === 'registry') return [];
  const approvals: CommandApproval[] = Array.isArray(project?.commandApprovals) ? project.commandApprovals : [];
  return resolved.filter(c => c.applicable && c.id.startsWith('command-check:') && awaitsPersonApproval(c, approvals));
}

/**
 * 1049ce52 - the tree's upstream, fetched now: how far HEAD is ahead of and
 * behind it. Asynchronous and bounded - a fetch is network work and must never
 * hold the event loop or hang a verify - and never interactive: no terminal,
 * SSH in batch mode, no credential dialogs; a timeout kills the whole process
 * group (ssh or a credential helper would otherwise keep the pipes open). No
 * auto-gc or maintenance in a checkout other agents share.
 *
 * A branch with NO upstream (a fresh card branch) is compared with its remote's
 * default branch instead (review): sitting strictly behind it - none of its own
 * commits - is a stale base, the case this check exists for. A branch with its
 * own commits and no upstream is not judged.
 */
type UpstreamState = { none: true } | { name: string; fetchError: string } | { name: string; ahead: number; behind: number; noUpstream?: true };
async function readUpstream(root: string): Promise<UpstreamState> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' };
  const git = (args: string[], timeoutMs = 5000) => new Promise<{ ok: boolean; out: string; err: string }>(resolve => {
    const child = spawn('git', ['-C', root, '-c', 'credential.interactive=never', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true, windowsHide: true });
    // GH #312: a fetch writes refs - it ends every verify memo's epoch.
    if (!isReadOnlyGit(args)) noteChildProcess(child);
    let out = '';
    let err = '';
    let done = false;
    const finish = (ok: boolean) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok, out: out.trim(), err: err.trim() }); };
    const timer = setTimeout(() => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } err ||= `timed out after ${timeoutMs / 1000} s`; finish(false); }, timeoutMs);
    child.stdout?.on('data', d => { out += d; });
    child.stderr?.on('data', d => { err += d; });
    child.on('error', e => { err ||= e.message; finish(false); });
    child.on('close', code => finish(code === 0));
  });
  const fetch = (remote: string) => git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', remote], 20_000);
  const firstLine = (s: string) => (s.split('\n').find(Boolean) ?? 'git fetch failed').slice(0, 300);
  const count = async (range: string) => {
    const c = await git(['rev-list', '--left-right', '--count', range]);
    const [ahead, behind] = c.out.split(/\s+/).map(Number);
    return c.ok && Number.isFinite(ahead) && Number.isFinite(behind) ? { ahead, behind } : null;
  };
  const branch = (await git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).out;
  const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
  const configured = branch ? (await git(['config', `branch.${branch}.remote`])).out : '';
  if (up.ok && up.out) {
    if (!configured || configured === '.') return { none: true };
    const fetched = await fetch(configured);
    if (!fetched.ok) return { name: up.out, fetchError: firstLine(fetched.err) };
    const c = await count('HEAD...@{upstream}');
    return c ? { name: up.out, ...c } : { name: up.out, fetchError: 'could not compare HEAD with its upstream' };
  }
  // No upstream: the remote's default branch, when there is exactly one obvious remote.
  const remotes = (await git(['remote'])).out.split('\n').map(r => r.trim()).filter(Boolean);
  const remote = remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '';
  if (!remote) return { none: true };
  const fetched = await fetch(remote);
  let base = (await git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`])).out;
  for (const b of [`${remote}/main`, `${remote}/master`]) if (!base && (await git(['rev-parse', '--verify', '--quiet', `refs/remotes/${b}`])).ok) base = b;
  if (!base) return fetched.ok ? { none: true } : { name: remote, fetchError: firstLine(fetched.err) };
  if (!fetched.ok) return { name: base, fetchError: firstLine(fetched.err) };
  const c = await count(`HEAD...${base}`);
  return c ? { name: base, ...c, noUpstream: true } : { none: true };
}

/** 5a8d22e6: the server's own hold for a per-test entry baseline the project cannot record. */
const ENTRY_BASELINE = 'entry-baseline';

/**
 * 37a292a7: whether leaving `status` runs a test-report capture, and why. The
 * ONE predicate the step gate runs on and the leave plan reports, so an agent
 * told "leaving runs the suite" (or "runs nothing") is told what will happen.
 *  - checks: this step's applicable checks that need per-test results, less
 *    those the verify command settles on this move (deferredToCommand);
 *  - entryBaseline: the next step reads the results recorded as a card enters
 *    it, so this capture doubles as that entry (no suite runs just to snapshot);
 *  - entryHeld: that next step's BLOCKING checks need a per-test baseline the
 *    project records none of - the card is held, and the capture is not run.
 */
/**
 * acceaa54: the capture this step entered with, for a partial run to go over -
 * or null. de5e5a03: a testing step's whole job is the suite, it never runs a
 * part of it; 83c1cbca: nor does refactoring, which changes code and not tests,
 * where an import graph misses most. 2ebacb23: shared by the step gate and the
 * dry run, so the mode predicted is the mode run.
 */
/**
 * b29a8b3a / 3ffc9651: a finished sibling's green of the command, tied to THIS
 * tree - its commit, or its exact state - in the same checkout; or why not.
 * Every candidate is asked: a stale older sibling must not shadow a younger one
 * still green here. 2ebacb23: shared by the final gate and the dry run.
 */
/**
 * GH-271: the cards whose green of this tree a final verify may carry - the
 * card's siblings, or for a card with no parent the project's other top-level
 * cards. Several top-level cards worked in one tree each ran the whole suite on
 * close, although the first had just verified the same content.
 */
async function greenPeersOf(item: any): Promise<any[]> {
  if (item.parentId) return storage.listItems({ parentId: item.parentId });
  // hydrate: false - only the item's own tests[] is read, never a capture's results,
  // and a project can hold thousands of finished cards (review).
  return (await storage.listItems({ projectId: item.projectId, hydrate: false } as any)).filter((s: any) => !s.parentId);
}

async function siblingGreenOf(item: any, siblings: any[], flow: TransitionFlow, project: any, gateRoot: string | null | undefined, command: string, git: GitRunner = gitRun) {
  const sharesRoot = !!gateRoot;
  const treeSha = sharesRoot ? readCleanTreeSha(gateRoot!, git) : null;
  // 3ffc9651: or at this very STATE, dirty or not - every file's content, as the green recorded it.
  const treeState = sharesRoot ? treeStateOf(gateRoot!, project, git) : null;
  let pass: { sibling: any; test: any } | null = null;
  let refusal = treeSha
    ? 'no sibling green is tied to this commit'
    : treeState ? 'no sibling green is tied to this tree state' : 'the state of this tree cannot be read, so no sibling green can be tied to it';
  for (const s of siblings) {
    // 6b34e5cc: finished is where the move that ends the flow lands (DONE, or a boundary last step), not the literal word.
    if (pass || s.id === item.id || !isCompletionStep(s.status, flow)) continue;
    // Only a green of this command can carry: asked before the root, which a
    // project's many finished top-level cards would otherwise each resolve.
    const greens = testRecords(s.tests).filter((test: any) => test.status === 'PASSED' && test.command === command);
    if (greens.length === 0) continue;
    // Same checkout as the one the command runs in, or nothing transfers.
    if (!sharesRoot || resolveCommitRoot(await withEffectiveWorktree(s), project?.projectRoot).root !== gateRoot) continue;
    // EVERY matching test, not the first: a sibling re-verified after a
    // rollback has an older record that must not shadow the current one.
    for (const test of greens) {
      if (pass) continue;
      if (treeState && currentTreeState(test) === treeState && test.commitRoot === gateRoot) { pass = { sibling: s, test }; continue; }
      const gate = mayPropagate(treeSha, test);
      if (gate.allowed) pass = { sibling: s, test };
      else if (treeSha || !currentTreeState(test)) refusal = gate.reason ?? refusal;
      else refusal = 'the tree changed since the sibling verified: its content is not the state the green was recorded at';
    }
  }
  return { pass, refusal, treeSha, treeState };
}

/** A step whose applicable checks include a command check (efcacdeb) - it runs after the step's capture. */
const stepHasCommandChecks = (flow: { steps: any[] }, status: string): boolean =>
  resolveStepChecks(flow.steps, status).some(c => c.applicable && c.id.startsWith('command-check:'));

/**
 * 36c5ca25: the green this move's own capture already gave the verify command,
 * or null. With a test report the step gate captures the suite on the move that
 * ends the flow, and when the report's command IS the verify command, spawning
 * it again runs the same suite twice. It stands for the command only as a whole
 * green that RAN on this move (never a partial run merged over the entry, nor
 * a green reused from an earlier run), in the root the command runs in, on the
 * state the tree is still in.
 */
export function ownCaptureGreenOf(capture: any, command: string, root: string | null | undefined, project: any, git: GitRunner = gitRun): any | null {
  // A reused green ran nothing on this move (reusedFrom; a re-read surface sets it too): the command is then the one run.
  if (!capture || capture.kind !== 'capture' || !root || capture.lazy || capture.reusedFrom || capture.surfaceRereadFrom || !capturedGreen(capture)) return null;
  if (capture.command !== command || capture.root !== root) return null;
  const state = stateOfRecord(capture);
  return state !== null && treeStateOf(root, project, git) === state ? capture : null;
}

/**
 * ef1342b8: a green of this tree's content already on record that stands for
 * the verify command on the move that ends the flow, or null. The card's own
 * earlier capture, a sibling's, the previous card's close: a whole, fenced,
 * per-test green of the same command in the same root, matched on every file
 * or on every file but the reuse-ignored ones (the user's call, 2026-10-03:
 * a docs-only card closes without a run). Read afresh from the tree, so a
 * capture reused earlier on this move counts only if the tree still matches.
 * Like a capture's green, it needs a report with paths (only fenced runs
 * carry a state) and the report's command to BE the verify command.
 */
async function closeGreenOnRecord(item: any, project: any, root: string | null | undefined, command: string, git: GitRunner = gitRun): Promise<{ green: any; state: string; sha: string | null } | null> {
  const setting: TestReportSetting | undefined = effectiveTestReportOf(project);
  if (!root || !setting || reportPathsOf(setting).length === 0) return null;
  if (effectiveVerifyCommand(project).command !== command) return null;
  // ONE read of the tree: the state matched and the state recorded must be the same content (review: an agent
  // sharing the tree could save a file between two reads, and the close would record its untested edit as green).
  const sha = readCleanTreeSha(root, git);
  const read = treeFiles(root, reportOwnedOf(root, project, git), git);
  // HEAD read again after the files: a commit between the two reads would tie this content to the wrong commit.
  // GH #312: a deliberate re-read (F1), so from git itself, never from the verify's memo.
  if (!read || !read.shareable || readCleanTreeSha(root, fenceOf(git)) !== sha) return null;
  // 19e660ac: one read of what lies beside a subdirectory root, for both states.
  const outside = outsideContent(root, git);
  const state = sharedState(read.hash, outside);
  if (!state) return null;
  const green = await reusableCapture(item, project, root, sha, state, suiteStateOf(root, setting, read, outside, git), git);
  return green && green.available === true && capturedGreen(green) ? { green, state, sha } : null;
}

async function entryCaptureOf(item: any, sorted: any[], index: number): Promise<any | null> {
  const prevStep = sorted[index - 1];
  if (!prevStep || ['testing', 'refactoring'].includes((sorted[index] as any)?.role)) return null;
  const before: any[] = ((await storage.getItem(item.id)) as any)?.stepRecords ?? [];
  let entry = [...before].reverse().find((r: any) => r?.kind === 'capture' && r.step === prevStep.name) ?? null;
  // 80920048: reads leave a capture's file map as a reference; the entry is the one record that needs it.
  if (entry && typeof entry.fileShasBlob === 'string' && entry.fileShas === undefined) {
    const fileShas = await storage.readBlob?.(entry.fileShasBlob).catch(() => null);
    if (fileShas) entry = { ...entry, fileShas };
  }
  return entry;
}

/** A person's override of the entry-baseline hold on this step, as the gate honours it (passkey on a passkey step; the same hold). */
function entryHoldOverride(item: any, flow: { steps: any[] }, detail: string, status: string): any | undefined {
  return [...((item as any)?.stepRecords ?? [])].reverse().find((r: any) =>
    r?.step === status && r.kind === 'override' && r.check === ENTRY_BASELINE && (!stepWantsPasskey(flow as Flow, status) || r.authority === 'passkey')
    && (r.detail === undefined || r.detail === detail));
}

/** The hold's detail - the text a person's override of it names. */
const entryHoldDetailOf = (next: any) => next ? `${next.name} judges its tests against the per-test results recorded as the card enters it, and this project records none` : '';

function captureOnLeave(flow: { steps: any[] }, status: string, project: any, deferToCommand: string[], opts: { personFirst?: boolean; holdOverridden?: boolean } = {}) {
  const sorted = sortedFlowSteps(flow as any);
  const index = sorted.findIndex(st => st.name === status);
  const current = sorted[index];
  const next = sorted[index + 1];
  const resolved = resolveStepChecks(flow.steps, status);
  const nextChecks = next ? resolveStepChecks(flow.steps, next.name) : [];
  const lightweight = isLightweightEntryTransition(current, next);
  const nextNeedsPerTestEntry = !!next && needsEntryRecord(nextChecks.filter(c => c.severity === 'block'), { lightweight });
  const entryHeld = !opts.personFirst && nextNeedsPerTestEntry && !effectiveTestReportOf(project) && !opts.holdOverridden;
  const checks = resolved.filter(c => !deferToCommand.includes(c.id) && needsCapture([c])).map(c => c.id);
  const entryBaseline = next && !entryHeld && needsEntryRecord(nextChecks, { lightweight }) ? next.name as string : null;
  return { runs: !opts.personFirst && (checks.length > 0 || !!entryBaseline), checks, entryBaseline, entryHeld, nextNeedsPerTestEntry, next };
}

/** 37a292a7: what `agenfk verify` will run on leaving a step - told before it runs. */
export interface LeavePlan {
  step: string;
  next: string | null;
  /** suite: a test-report capture (the project's verify command, read per test); verify-command: the final gate; nothing. */
  runs: 'suite' | 'verify-command' | 'nothing';
  /** The step's checks that need the suite's results. */
  checks: string[];
  /** The next step whose entry baseline this capture records, if any. */
  entryBaseline: string | null;
  /** The command that runs (the project's verify command, or the test report's). */
  command?: string;
  /** On the final move with a capture: the verify command that runs AFTER it and gates the close. */
  thenCommand?: string;
  /** 36c5ca25: on the move that ends the flow, the capture IS the verify command: its whole, fenced green closes the card (a partial run or a reuse is followed by the command). */
  closesOnCapture?: boolean;
  /** The parent the card's suite is deferred to (verifyAt 'parent'). */
  deferredTo?: { id: string; title: string };
  /** The step waits for a person's approval first; the suite runs on the verify after it. */
  waitsOnPerson: boolean;
  /** Why the card will be held instead of advancing, when it will be. */
  held?: string;
  /** Why verify will refuse before running anything: no verify command on the final step, or no tree to run in. */
  refuses?: typeof NO_VERIFY_COMMAND | 'COMMAND_UNREADABLE' | 'DEFERRED_CHILD_UNMERGED' | 'NO_TREE';
  /** How a run may be smaller than the whole suite: 'affected-tests' (a related-tests command), 'reuse' (an unchanged tree's green). */
  narrowing: string[];
  /** GH-438: true when the command is wrapped in `agenfk airlock exec` at execution time via project `testReport.sandbox`. */
  sandboxed?: boolean;
  /** One line for the agent. */
  advice: string;
}

async function leavePlanFor(item: any, flow: { steps: any[]; verifyAt?: unknown; verifyAtScope?: unknown }, project: any): Promise<LeavePlan> {
  const sorted = sortedFlowSteps(flow as any);
  const index = sorted.findIndex(st => st.name === item.status);
  const next = sorted[index + 1];
  const step = item.status as string;
  const base = { step, next: next?.name ?? null, checks: [] as string[], entryBaseline: null, waitsOnPerson: false, narrowing: [] as string[] };
  // The gate skips a mid-flow anchor's checks (handleValidateProgress): no capture leaving one - the final gate still applies.
  const midAnchor = !!(sorted[index] as any)?.isAnchor && index !== 0;
  const final = !next || next.name === Status.DONE || isBoundaryStep(next);
  const toParent = await parentToDeferTo(item, flow);
  const deferToCommand = deferredToCommand(flow, item.status, project, toParent);
  const judged = captureOnLeave(flow, item.status, project, deferToCommand, { holdOverridden: !!entryHoldOverride(item, flow, entryHoldDetailOf(next), item.status) });
  const cap = midAnchor ? { ...judged, runs: false, checks: [] as string[], entryBaseline: null, entryHeld: false } : judged;
  // A mid-flow anchor skips the whole gate block - the person-first wait included.
  const waiting = midAnchor ? false : await waitsOnPerson(item, flow, project);
  const testReport = effectiveTestReportOf(project);
  const verifyCommand: string | undefined = finalVerifyCommandOf(project);
  // As the capture resolves it (captureStepRecord): the report's command, else the verify command.
  const captureCommand: string | undefined = testReport?.command ?? verifyCommand;
  // On the move a verify command gates (the final step, a boundary), it runs unless the suite is deferred to the parent.
  const gateCommand = final && !toParent ? verifyCommand : undefined;
  const runs: LeavePlan['runs'] = cap.runs ? 'suite' : gateCommand ? 'verify-command' : 'nothing';
  // 36c5ca25: when the capture runs the verify command itself, its whole green closes the card - no second run.
  // Only on the move that ENDS the flow (a mid-flow boundary runs the command after), with a report the capture
  // is fenced by (no report, no state to hold the green to), and no command check running after the capture.
  const closesOnCapture = cap.runs && !!gateCommand && gateCommand === captureCommand && leavingEndsFlow(sorted as any, index)
    && !!testReport && reportPathsOf(testReport).length > 0 && !stepHasCommandChecks(flow, step)
    // GH-291: as the close (own-capture reuse is refused there): a root card in receipts mode runs the command after.
    && !freshRootClose(item, project);
  const thenCommand = cap.runs && gateCommand && !closesOnCapture ? gateCommand : undefined;
  const root = item.id ? resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root : project?.projectRoot ?? null;
  // NO_TREE refuses when something needs the capture: a check of THIS step, or the next step's BLOCKING
  // checks reading its entry baseline (the gate's entry-baseline hold). An entry only non-blocking checks
  // read lets the card move without one, and a verify command alone runs wherever it is spawned.
  // A repository command holding hidden characters is refused before it runs (#260) - at the close (before
  // the gate), and in a capture whose suite IS the file's command - so ahead of NO_TREE, and nothing runs.
  const effective = effectiveVerifyCommand(project);
  const captureUnreadable = cap.runs && effective.fromFile && !!effective.command && (
    !!unreadableFileCommand({ key: effective.commandKey ?? 'verifyCommand', command: effective.command })
    || (effective.commandKey === 'testReport.command' && typeof testReport?.relatedCommand === 'string'
      && !!unreadableFileCommand({ key: 'testReport.relatedCommand', command: testReport.relatedCommand }))
  );
  // 7ddeaf7c: the close a deferred child's unmerged work holds back, as the verify refuses it.
  const unmerged = final && !toParent && item.id ? await unmergedDeferredWork(item, project) : [];
  const refuses: LeavePlan['refuses'] = final && !toParent && !verifyCommand ? NO_VERIFY_COMMAND
    : (final && !toParent && unreadableFileVerify(project)) || captureUnreadable ? 'COMMAND_UNREADABLE'
    : unmerged.length ? 'DEFERRED_CHILD_UNMERGED'
    : !root && (cap.checks.length > 0 || (!!cap.entryBaseline && cap.nextNeedsPerTestEntry)) ? 'NO_TREE' : undefined;
  const role = (sorted[index] as any)?.role;
  const narrowing = runs === 'nothing' ? [] : [
    ...(runs === 'suite' && testReport?.relatedCommand && !['testing', 'refactoring'].includes(role) ? ['affected-tests'] : []),
    'reuse',
  ];
  const held = cap.entryHeld ? `${next?.name} judges its tests against per-test results recorded as the card enters it, and this project records none (set a test report)` : undefined;
  const q = (c?: string) => (c ? ` (\`${c}\`)` : '');
  const why = cap.checks.length ? ` for ${cap.checks.join(', ')}` : '';
  const entry = cap.entryBaseline ? `${why ? ' and' : ' for'} ${cap.entryBaseline}'s entry baseline` : '';
  const smaller = narrowing.includes('affected-tests') ? ' The suite part may run only the tests the change affects, or reuse the last green run of an unchanged tree.'
    : runs === 'suite' ? ' The suite part may reuse the last green run of an unchanged tree.' : '';
  const dontPreRun = ` Don't run the full suite yourself first - run only the tests you are iterating on, then verify.`;
  // Offered to run BY HAND unless it is a repository command holding hidden characters, which never runs (#260).
  const handRunnable = verifyCommand && (verifyCommand === project?.verifyCommand
    || !unreadableFileCommand({ key: 'verifyCommand', command: verifyCommand }))
    ? verifyCommand : undefined;
  const parts: string[] = [];
  // Not the command itself: the plan says it is refused, not what to run instead (34ee6b8a).
  if (refuses === 'COMMAND_UNREADABLE') parts.push(`Leaving ${step} runs the repository's own verify command, which holds characters a screen cannot show faithfully: verify will refuse, and run nothing, until they are removed from .agenfk/project.json.`);
  else if (refuses === NO_VERIFY_COMMAND) parts.push(`Leaving ${step} needs the project's verify command, and none is set: verify will refuse until one is (\`agenfk update-project <id> ${VERIFY_COMMAND_FLAG} "<cmd>"\`).`);
  else if (refuses === 'DEFERRED_CHILD_UNMERGED') parts.push(`Leaving ${step} runs the project's suite over everything this card's children did, but work deferred to it from another worktree is not in this card's tree yet: ${describeUnmerged(unmerged)}. Verify will refuse, and run nothing, until it is merged into this card's branch.`);
  else if (refuses === 'NO_TREE') parts.push(`Leaving ${step} runs the suite, but this card has no tree to run it in: verify will refuse until the project root is set or the card has a worktree.`);
  else if (runs === 'suite') {
    parts.push(`Leaving ${step} runs the project's suite${q(captureCommand)} for you${why}${entry}${thenCommand ? `, then the project's verify command${q(thenCommand)}, which gates the close` : ''}${closesOnCapture ? '; it is the verify command, so its green closes the card (a green of this tree already on record does too; after a partial run, or a tree that moved, the whole command runs)' : ''}.${dontPreRun}${smaller}`);
    if (toParent) parts.push(`The suite's green itself is deferred to the parent [${String(toParent.id).slice(0, 8)}] "${toParent.title}", whose final verify runs it.`);
  } else if (runs === 'verify-command') parts.push(`Leaving ${step} runs the project's verify command${q(gateCommand)} for you, and the card moves only if it passes${leavingEndsFlow(sorted as any, index) ? ' (a green of this tree already on record stands for it instead)' : ''}.${dontPreRun}`);
  else if (toParent) parts.push(`Leaving ${step} runs no tests on this card: the project's suite is deferred to the parent [${String(toParent.id).slice(0, 8)}] "${toParent.title}", whose final verify runs it.`);
  else parts.push(`Leaving ${step} runs no tests. If its exit criteria ask for passing tests, running them is yours${handRunnable ? ` (\`${handRunnable}\`, or only the tests your change affects)` : ''}.`);
  if (held) parts.push(`${runs === 'suite' ? 'After that, verify' : 'Verify'} will hold the card: ${held}.`);
  if (waiting && runs !== 'nothing') parts.push('It first waits for a person\'s approval on the board; the suite runs on the verify after it.');
  return {
    ...base, runs, checks: cap.checks, entryBaseline: cap.entryBaseline,
    ...(runs !== 'nothing' && (runs === 'suite' ? captureCommand : gateCommand) ? { command: runs === 'suite' ? captureCommand : gateCommand } : {}),
    ...(thenCommand ? { thenCommand } : {}),
    ...(closesOnCapture ? { closesOnCapture: true } : {}),
    ...(toParent ? { deferredTo: { id: toParent.id, title: toParent.title } } : {}),
    waitsOnPerson: waiting, ...(held ? { held } : {}), ...(refuses ? { refuses } : {}), narrowing,
    ...(runs !== 'nothing' && testReport?.sandbox ? { sandboxed: true } : {}),
    advice: parts.join(' '),
  };
}

/** 2ebacb23: the mode leaving would run in on this tree, predicted read-only. */
export interface LeavePrediction {
  mode: 'reuse' | 'test-files' | 'affected-tests' | 'full' | 'sibling-green' | 'none';
  /** The test files a partial run would be given, or (affected-tests) the changed files the related-tests command picks tests from. */
  files?: string[];
  /** Whose green a reuse would take. */
  reusedFrom?: { itemId: string; step: string };
  /** The sibling whose green of this tree a final verify would propagate. */
  sibling?: { id: string; title: string };
  /** On a final move with a capture: the verify command that runs after it - or the green that stands for it. */
  command?: { mode: 'full' | 'sibling-green' | 'reuse'; sibling?: { id: string; title: string }; reusedFrom?: { itemId: string; step: string } };
  advice: string;
}

/**
 * 2ebacb23 - the dry run. The same choices captureStepRecord and the final gate
 * make, asked without running or writing anything: the step's entry capture
 * and lazyPlan for a partial run, reusableCapture for a green of this tree,
 * siblingGreenOf on the move that ends the flow (only there does a sibling's
 * green carry over). A final move with a capture predicts both legs. Single-
 * flight sharing and a partial run falling back to the whole suite are only
 * known while running.
 */
async function predictLeave(item: any, plan: LeavePlan, flow: { steps: any[] }, project: any): Promise<LeavePrediction> {
  // The step's checks run before the final gate's refusal: a capture is still spent on a verify that then refuses.
  if (plan.refuses === 'NO_TREE' || plan.refuses === 'COMMAND_UNREADABLE' || plan.refuses === 'DEFERRED_CHILD_UNMERGED' || (plan.refuses && plan.runs !== 'suite')) return { mode: 'none', advice: `On this tree it would run nothing: verify refuses (${plan.refuses}).` };
  if (plan.runs === 'nothing') return { mode: 'none', advice: 'On this tree it would run nothing.' };
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  const sorted = sortedFlowSteps(flow as any);
  const index = sorted.findIndex(st => st.name === item.status);
  // The close's order: a sibling's green of this tree, then a green of it on record (ef1342b8), then the command.
  const commandLeg = async (command: string): Promise<{ mode: 'full' | 'sibling-green' | 'reuse'; sibling?: { id: string; title: string }; reusedFrom?: { itemId: string; step: string } }> => {
    // GH-291: as the close itself - a root card in receipts mode never carries a sibling's green.
    if (leavingEndsFlow(sorted as any, index) && !freshRootClose(item, project)) {
      const { pass } = await siblingGreenOf(item, await greenPeersOf(item), flow as TransitionFlow, project, root, command);
      if (pass) return { mode: 'sibling-green', sibling: { id: pass.sibling.id, title: pass.sibling.title } };
    }
    if (leavingEndsFlow(sorted as any, index) && !stepHasCommandChecks(flow, item.status) && !freshRootClose(item, project)) {
      const onRecord = await closeGreenOnRecord(item, project, root, command);
      if (onRecord) return { mode: 'reuse', reusedFrom: { itemId: String(onRecord.green.reusedFrom?.itemId ?? item.id), step: String(onRecord.green.reusedFrom?.step ?? '') } };
    }
    return { mode: 'full' };
  };
  const sayCommand = (c: { mode: string; sibling?: { id: string; title: string } }, command: string) => c.mode === 'sibling-green'
    ? `would not run \`${command}\`: [${String(c.sibling!.id).slice(0, 8)}] "${c.sibling!.title}" already verified this very tree, and its green carries over`
    : c.mode === 'reuse'
      ? `would not run \`${command}\`: a green of this tree's content is on record, and it closes the card`
      : `would run \`${command}\` in full`;
  if (plan.runs === 'verify-command') {
    const c = await commandLeg(plan.command!);
    return { mode: c.mode, ...(c.sibling ? { sibling: c.sibling } : {}), ...(c.reusedFrom ? { reusedFrom: c.reusedFrom } : {}), advice: `On this tree it ${sayCommand(c, plan.command!)}.` };
  }
  // The capture leg. With no tree there is nothing to diff or reuse against (and the tree readers need one).
  let capture: Omit<LeavePrediction, 'advice' | 'command'> & { said: string };
  const setting: TestReportSetting | undefined = effectiveTestReportOf(project);
  if (!root) capture = { mode: 'full', said: 'would try to run the suite with no tree to run it in (its result cannot be used)' };
  else {
  const entry = setting ? await entryCaptureOf(item, sorted, index) : null;
  const lazy = setting && entry ? lazyPlan(root, setting, entry) : null;
  if (lazy?.related) capture = { mode: 'affected-tests', files: [...lazy.changed], said: `would run only the tests the related-tests command picks for the changed files ${lazy.changed.join(', ')}` };
  else if (lazy) capture = { mode: 'test-files', files: [...lazy.ran], said: `would run only the changed test file(s) ${lazy.ran.join(', ')}` };
  else {
    const reused = await reusableCapture(item, project, root, readCleanTreeSha(root, gitRun), treeStateOf(root, project), suiteStateOf(root, setting));
    if (reused) {
      const from = reused.reusedFrom ?? { itemId: item.id, step: reused.step };
      capture = { mode: 'reuse', reusedFrom: { itemId: String(from.itemId ?? item.id), step: String(from.step ?? '') }, said: 'would run nothing new for the suite: a green of this very tree is reused' };
    } else capture = { mode: 'full', said: 'would run the whole suite' };
  }
  }
  const { said, ...rest } = capture;
  if (plan.refuses) return { ...rest, advice: `On this tree it ${said}, and then verify refuses (${plan.refuses}): set a verify command first, and the suite is not spent for nothing.` };
  // 36c5ca25: a partial run, or a green reused rather than run, is not this move's own green: the command leg follows it -
  // and (ef1342b8) a green of this tree on record may still stand for the command there.
  const then = plan.thenCommand ?? (plan.closesOnCapture && rest.mode !== 'full' ? plan.command : undefined);
  if (!then) return { ...rest, advice: `On this tree it ${said}${plan.closesOnCapture ? ', and its green closes the card' : ''}.` };
  const c = await commandLeg(then);
  return { ...rest, command: c, advice: `On this tree it ${said}, then ${sayCommand(c, then)}.` };
}

/** The leave plan for a card as it stands now, or null when it has no flow step to leave. */
async function leavePlanOf(itemId: string): Promise<LeavePlan | null> {
  const item: any = await storage.getItem(itemId);
  if (!item) return null;
  const project: any = await storage.getProject(item.projectId);
  const flow = getActiveFlow(project?.flowId, await storage.listFlows());
  const sorted = sortedFlowSteps(flow);
  const index = sorted.findIndex(st => st.name === item.status);
  if (index < 0 || index === sorted.length - 1) return null;
  return leavePlanFor(item, flow, project);
}

app.get("/items/:id/leave-plan", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  const item = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const plan = await leavePlanOf(req.params.id);
  if (!plan) return res.status(409).json({ error: `${(item as any).status} is not a step of the project's flow that a card leaves` });
  // 2ebacb23: ?predict=1 - the mode on this tree, asked read-only.
  if (req.query.predict === '1' || req.query.predict === 'true') {
    const project: any = await storage.getProject((item as any).projectId);
    const flow = getActiveFlow(project?.flowId, await storage.listFlows());
    return res.json({ ...plan, prediction: await predictLeave(item, plan, flow, project) });
  }
  res.json(plan);
}));

/** Each working step's plan, as a card with no parent deferral or pending approval would get it (flow show). */
app.get("/projects/:id/flow/leave-plans", limitBoardRoutes, asyncHandler(async (req: any, res: any) => {
  const project: any = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: 'Project not found' });
  const flow = getActiveFlow(project.flowId, await storage.listFlows());
  const sorted = sortedFlowSteps(flow);
  const plans: LeavePlan[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i].isAnchor && i !== 0) continue;
    plans.push(await leavePlanFor({ id: '', projectId: project.id, status: sorted[i].name, stepRecords: [] }, flow, project));
  }
  res.json(plans);
}));

/** RFC-002: a lens is a short kebab-case name (`general`, `security`, `perf-1`). */

const LENS_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * RFC-002: the human gates under a card — a person's approval of a step, or
 * their override of a check — on the card and on the cards reviewed with it. A
 * receipt carries that a person said yes, at which step and when: the names,
 * the reasons and who the approval covers are this machine's business, and a
 * card's step records hold no absolute paths today, which is why they are
 * picked field by field rather than copied.
 */
async function humanGatesOf(item: any): Promise<Array<{ kind: 'approval' | 'override'; step: string | null; at: string | null }>> {
  const cards: any[] = [item, ...(await descendantsOf(item))];
  return cards
    .flatMap((c: any) => (Array.isArray(c?.stepRecords) ? c.stepRecords : []))
    .filter((r: any) => r?.kind === 'approval' || r?.kind === 'override')
    .map((r: any) => ({ kind: r.kind, step: r.step ?? null, at: r.at ?? null }));
}

/**
 * RFC-002 (95ba0ec5): the lenses a review was run through, as the caller named
 * them. Absent means a general review; a list must be one to eight real names,
 * de-duplicated with the first order kept — a review says what it looked at, or
 * it is refused and nothing is recorded against a lens nobody asked for.
 */
function parseLenses(value: unknown): string[] {
  if (value === undefined || value === null) return ['general'];
  if (!Array.isArray(value) || value.length < 1 || value.length > 8
    || !value.every((l) => typeof l === 'string' && LENS_NAME.test(l))) {
    throw new Error('lenses must be 1 to 8 names like security or general');
  }
  return [...new Set(value as string[])];
}

/**
 * RFC-002: the receipt a recorded review leaves on the card it reviewed — the
 * server's own verdict on the review, not the caller's account of it, and the
 * tree, the range and the human gates it all points at. What it never carries
 * is the transcript's path: the receipt crosses machines and the log does not,
 * so it carries the log's hash instead.
 *
 * A review that fails the test is still receipted, with `reusable: false` and
 * the reason: Shadow mode is measuring how often a real review is not
 * reusable — hiding those is how it would report a clean record it never had.
 */
function reviewReceiptOf(args: {
  item: any;
  project: any;
  record: any;
  evidence: any;
  verdict: { outcome: string; detail: string };
  humanGates: Array<{ kind: 'approval' | 'override'; step: string | null; at: string | null }>;
  lenses: string[];
  gitTree: string | null;
  actor: { gitName: string | null; gitEmail: string | null };
  root: string;
}) {
  const { item, project, record, evidence, verdict, humanGates, lenses, gitTree, actor, root } = args;
  // What was written after the reviewer began, when the record can say. An
  // old record, or one whose transcript kept no timestamps, is not a review of
  // a hundred unlooked-at lines: it is a review that was not measured, which
  // is not a reason to refuse it either.
  const fixes: { lines: number; files: string[] } | null =
    record.unreviewed && typeof record.unreviewed.lines === 'number'
      ? { lines: record.unreviewed.lines, files: Array.isArray(record.unreviewed.files) ? record.unreviewed.files : [] }
      : null;
  const notReusable = verdict.outcome !== 'pass'
    ? 'not_independent' as const
    : fixes && fixes.lines > MAX_UNREVIEWED_LINES
      ? 'fixes_not_reviewed' as const
      // The tip has to BE the tree: work left uncommitted is work the review
      // did not read, and a receipt points at a commit other machines check out.
      : readCleanTreeSha(root, gitRun) !== record.range?.to
        ? 'uncommitted_changes' as const
        : null;
  return {
    id: uuidv4(),
    kind: 'review' as const,
    version: 1 as const,
    repo: project?.hubRepoSettings?.remoteUrl ?? null,
    receiptsMode: receiptsModeOf(project),
    card: {
      id: item.id,
      title: item.title,
      type: item.type,
      owner: item.assignee ?? null,
      recordedBy: { name: actor.gitName ?? null, email: actor.gitEmail ?? null },
      link: item.prUrl ?? item.externalUrl ?? null,
    },
    review: {
      recordId: record.id,
      recordedAt: record.at,
      reviewer: { client: record.reviewer?.client, sessionId: record.reviewer?.sessionId, agentId: record.reviewer?.agentId ?? null },
      authors: evidence.authors,
      independence: { outcome: verdict.outcome, detail: verdict.detail },
      range: { from: record.range?.from, to: record.range?.to },
      lenses,
      findings: record.findings,
      fixesAfterReview: fixes,
      // The hash of the file, never its path: the receipt is a claim about the
      // transcript, not a pointer into whoever recorded it's home directory.
      transcriptSha256: crypto.createHash('sha256').update(fs.readFileSync(record.reviewer.transcript)).digest('hex'),
    },
    humanGates,
    content: { commit: record.range?.to, gitTree },
    reusable: !notReusable,
    notReusableReason: notReusable,
  };
}

/**
 * RFC-002: the receipt a certified run leaves on the card it closed — built only
 * from values the pass path gathered around the run itself, so the path that
 * writes it only has to decide whether the run certified the tree.
 */
function verificationReceiptOf(args: {
  item: any;
  project: any;
  itemId: string;
  testId: string;
  command: string;
  startedAt: string;
  finishedAt: string;
  logPath: string | null;
  commit: string;
  gitTree: string | null;
  treeState: string | null;
  actor: { gitName: string | null; gitEmail: string | null };
}) {
  const { item, project, itemId, testId, command, startedAt, finishedAt, logPath, commit, gitTree, treeState, actor } = args;
  return {
    id: uuidv4(),
    kind: 'verification' as const,
    version: 1 as const,
    repo: (project as any)?.hubRepoSettings?.remoteUrl ?? null,
    receiptsMode: receiptsModeOf(project),
    card: {
      id: itemId,
      title: item.title,
      type: item.type,
      closedAt: new Date().toISOString(),
      owner: (item as any).assignee ?? null,
      closedBy: { name: actor.gitName ?? null, email: actor.gitEmail ?? null },
      link: (item as any).prUrl ?? (item as any).externalUrl ?? null,
    },
    execution: {
      id: testId,
      command,
      commandRevision: (project as any)?.hubRepoSettings?.revision,
      exitCode: 0,
      startedAt,
      finishedAt,
      logPath,
    },
    content: {
      commit,
      gitTree,
      treeState,
      treeStateVersion: STATE_VERSION,
    },
    reusable: true as const,
  };
}

/**
 * RFC-002: a card comment saying NO verification receipt was made for the run
 * that just closed it, and why, in one sentence. Written when a guard reads the
 * tree differently before and after the run: the card may close on what it saw,
 * but the close is not a claim another machine has to honour.
 */
async function noteNoReceipt(itemId: string, reason: string): Promise<void> {
  try {
    const current = await storage.getItem(itemId);
    if (!current) return;
    const comment = { id: uuidv4(), author: 'ValidateTool', content: `No verification receipt for this close: ${reason}.`, timestamp: new Date() };
    await storage.updateItem(itemId, { comments: [...((current as any).comments || []), comment] } as any);
    io.emit('items_updated');
  } catch (e: any) {
    console.error(`[validate] receipt note failed for ${itemId}: ${e?.message || e}`);
  }
}

async function runStepGate(item: any, flow: { steps: any[] }, root: string | null, actor?: { client: string; sessionId: string; agentId: string | null } | null, agentReports?: Record<string, AgentReport>, opts?: { personFirst?: boolean; run?: ValidateRun; answers?: Record<string, string>; git?: GitRunner }): Promise<StepGate> {
  // GH #312: the verify's memo, so the checks read what the verify already read in this epoch.
  const git = opts?.git ?? gitRun;
  const sorted = sortedFlowSteps(flow as any);
  const index = sorted.findIndex(st => st.name === item.status);
  const next = sorted[index + 1];
  const project: any = await storage.getProject(item.projectId);
  const toParent = await parentToDeferTo(item, flow);
  const deferToCommand = deferredToCommand(flow, item.status, project, toParent);
  const resolved = resolveStepChecks(flow.steps, item.status);
  const disabled = disabledChecksOf(flow.steps, item.status);
  let capture: any = null;
  let captureError: string | undefined;
  let unreadable: { message: string; command?: string } | undefined;
  // 961f301d: waiting on a person, the slow checks wait too (see waitsOnPerson).
  const waitingOn = opts?.personFirst ? awaitingPersonCommands(resolved, flow, project) : [];
  const deferToApproval = opts?.personFirst ? checksDeferredToApproval(resolved, waitingOn) : [];
  const entryHoldDetail = entryHoldDetailOf(next);
  // One read decides both the capture and the hold (review): a person's override of it, as the hold will honour it.
  // 37a292a7: the same predicate the leave plan reads.
  const holdOverride = entryHoldOverride(await storage.getItem(item.id), flow, entryHoldDetail, item.status);
  const holdOverridden = !!holdOverride;
  // 5a8d22e6: the next step's BLOCKING checks read a per-test entry baseline this project cannot record.
  // 8876747c: held anyway, the next step's entry capture could only be an exit code - so it is not run.
  // 37a292a7: one predicate with the leave plan (captureOnLeave), so what the agent was told is what runs.
  const planned = captureOnLeave(flow, item.status, project, deferToCommand, { personFirst: opts?.personFirst, holdOverridden });
  const { nextNeedsPerTestEntry, entryHeld } = planned;
  if (planned.runs) {
    const run = opts?.run;
    const lazyOver = await entryCaptureOf(item, sorted, index);
    const out = await captureStepRecord(item, { ...(run ? { onOutput: (chunk: string) => appendRunOutput(run, chunk), onPhase: (phase: VerifyPhase) => setRunPhase(run, phase) } : {}), lazyOver, git });
    if ('error' in out) {
      if (out.error === 'COMMAND_UNREADABLE') {
        unreadable = { message: out.message, command: out.command };
      } else captureError = out.message;
    } else capture = out.record;
    // beae41a0: the suite is done; what follows (command checks, fetches) is the step's checks again.
    setRunPhase(run, { state: 'checking' });
    // a36047ea: a whole run that only code changes caused, in a project that could have run fewer.
    const effectiveReport = effectiveTestReportOf(project);
    if (capture && !capture.lazy && !capture.reusedFrom && lazyOver && effectiveReport && project?.projectRoot) {
      const hint = relatedHint(capture.root ?? project.projectRoot, effectiveReport, lazyOver, git);
      if (hint) capture = { ...capture, relatedHint: hint };
    }
  }
  // Refused before anything else runs: an unapproved repository command is not
  // a failed check, it is a question for the person.
  if (unreadable) return { results: [], blocked: true, unreadable, disabled, step: item.status };
  const records: any[] = ((await storage.getItem(item.id)) as any)?.stepRecords ?? [];
  const lastOf = (pred: (r: any) => boolean) => [...records].reverse().find(pred) ?? null;
  const prev = sorted[index - 1];
  const earlier = new Set(sorted.slice(0, Math.max(index, 0)).map(st => st.name));
  const produced: Record<string, unknown> = {};
  // ec325925: authoredTests is stored by reference to its capture; the engine reads names,
  // or - when the reference's results cannot be read - a marker it refuses on (never a soft pass).
  for (const r of records) if (r?.kind === 'record' && earlier.has(r.step) && typeof r.name === 'string') {
    produced[r.name] = r.name === 'authoredTests' ? (expandAuthored(r) ?? { unreadable: true }) : r.value;
  }

  const activeTestReport = effectiveTestReportOf(project);
  const reportPath = reportPathsOf(activeTestReport)[0] ?? null;
  // People's approvals and overrides of THIS step (CGLAB-382); a rollback over it dropped older ones.
  const here = records.filter(r => r?.step === item.status);
  const approvals = approvalsAt({ stepRecords: here }, item.status);
  const inheritedApprovals = resolved.some(c => c.id === 'human-approval' && c.applicable) ? await ancestorApprovals(item, item.status) : [];
  const overrides: Record<string, { id: string; by: string; at: string; reason: string; detail?: string }> = {};
  // On a step that asks for a passkey, only signed overrides lift a check.
  const signedOnly = stepWantsPasskey(flow as Flow, item.status);
  for (const r of here) if (r.kind === 'override' && typeof r.check === 'string' && (!signedOnly || r.authority === 'passkey')) overrides[r.check] = { id: String(r.id), by: String(r.by ?? 'board'), at: String(r.at), reason: String(r.reason ?? ''), ...(typeof r.detail === 'string' ? { detail: r.detail } : {}) };
  const review = resolved.some(c => (c.id === 'review-record' || c.id === 'fixes-reviewed') && c.applicable) ? { ...(await reviewEvidence(item, root, 0, git)), agenfkVersion: getCurrentVersion() } : undefined;
  // Whoever is advancing the card now is an author too, though no step record carries them yet.
  if (review && actor && !review.authors.some((a: any) => a.sessionId === actor.sessionId && a.agentId === (actor.agentId ?? null))) {
    review.authors.push({ client: actor.client, sessionId: actor.sessionId, agentId: actor.agentId ?? null });
  }
  // 1049ce52: the upstream is fetched only when a check reads it, and not while a person is waited on.
  const upstream = root && resolved.some(c => c.applicable && needsNetwork(c) && !deferToApproval.includes(c.id)) ? await readUpstream(root) : undefined;
  // efcacdeb: command checks run here, before the engine, in the card's tree.
  const commandChecks = resolved.filter(c => c.applicable && c.id.startsWith('command-check:') && !deferToApproval.includes(c.id));
  const commandResults = commandChecks.length
    ? await judgeCommandChecks(commandChecks, {
      root, origin: (flow as any).origin, approvals: Array.isArray(project?.commandApprovals) ? project.commandApprovals : [], timeoutMs: verifyMaxMs(),
      // SX-3 review: a covered card's flow command runs in the Airlock sandbox too.
      airlock: (argv, cwd) => airlockArgvFor(airlockRunDeps, item.id, argv, cwd),
      // 3ffc9651: a pass is shared by this project's cards at the same state of this tree.
      ...(root ? { share: { scope: `${item.projectId}\0${root}`, itemId: item.id, state: () => commandStateOf(root, project, git) } } : {}),
    })
    : undefined;
  const outcome = evaluateChecks(resolved, {
    ...(commandResults ? { commandResults } : {}),
    ...(agentReports ? { agentReports } : {}),
    review,
    root,
    git: (args, opts) => git.run(args, opts),
    item,
    cardBranch: await branchOfCard(item),
    cardKeys: await keysOfCard(item),
    testPaths: Array.isArray(activeTestReport?.surface) ? activeTestReport.surface : [],
    ignoredPaths: reportPath && root ? reportsOwned(root, activeTestReport, git) : [],
    // aa98ccf4: a dirty tree shared with live cards warns instead of blocking.
    ...(resolved.some(c => c.applicable && c.id === 'tree-clean') && root ? { liveTreeMates: await liveTreeMatesOf(item, root, project?.projectRoot, new Set(((flow as any)?.steps ?? []).filter((st: any) => st?.isAnchor || st?.isSpecial).map((st: any) => String(st.name).toUpperCase()))) } : {}),
    deferToCommand,
    ...(deferToApproval.length ? { deferToApproval } : {}),
    ...(upstream ? { upstream } : {}),
    ...(toParent ? { deferredToParent: { id: toParent.id, title: toParent.title } } : {}),
    children: (await storage.listItems({ parentId: item.id } as any)) as any,
    ...(resolved.some(c => c.applicable && c.id === 'tree-warnings') ? { treeWarnings: await treeWarningsOf(item) } : {}),
    ...(resolved.some(c => c.applicable && c.id === 'tests-added-late') ? { descendantSurfaces: await descendantSurfacesOf(item) } : {}),
    capture,
    captureError,
    entry: prev ? lastOf(r => r?.kind === 'capture' && r.step === prev.name) : null,
    // A step that committed on leaving (CGLAB-388) hands the next step its
    // commit as the baseline: its own work is not this step's change.
    entryHead: prev ? (() => { const x = lastOf(r => r?.kind === 'exit' && r.step === prev.name); return x?.commit ?? x?.head ?? null; })() : null,
    records: produced,
    approvals,
    inheritedApprovals,
    overrides,
  });
  /*
   * CGLAB-420: a warning on the step that writes tests went unanswered - a test
   * that could not fail went on to be implemented, and nobody said why. Here a
   * failing warning holds the card until the agent answers it (or a person
   * passes it on the board); the answer goes on the record for the reviewer.
   */
  // Every answer given to a failing check is kept, on any step, for the reviewer and the PR.
  for (const r of outcome.results) {
    const answer = opts?.answers?.[r.id];
    if (answer && (r.outcome === 'fail' || r.outcome === 'unavailable')) r.answer = answer;
  }
  if ((sorted[index] as any)?.role !== 'refactoring') {
    let lifted = false;
    for (const r of outcome.results) {
      const missing: unknown = (r as any).meta?.missing;
      if (r.id === 'red-set-passes-by-name' && r.outcome === 'fail' && r.blocking && !r.overridden && Array.isArray(missing) && missing.length) {
        r.detail = `${r.detail}. The red tests are this card's own specification: renaming or removing them is not answered by the agent. Put them back, or a person can override this check on the board.`;
      }
      if (!ANSWERABLE_REMOVALS.has(r.id) || r.outcome !== 'fail' || !r.blocking || r.overridden) continue;
      if (r.answer) { r.blocking = false; (r as any).answeredRemoval = true; lifted = true; }
      else r.detail = `${r.detail}. If these tests pinned behaviour this card changes, say why they go: agenfk verify ${item.id} --check-note ${r.id}="<why they go>" --evidence "..." (MCP: validate_progress with checkAnswers); the reviewer and the PR will see it.`;
    }
    if (lifted && !outcome.results.some(r => r.blocking)) outcome.blocked = false;
  }
  if ((sorted[index] as any)?.role === 'test-authoring') {
    for (const r of outcome.results) {
      // Only the warning that marks a test which cannot fail must be answered: red on a missing
      // symbol is the normal path of TDD, and asking every time trains rubber stamps.
      if (!ANSWER_REQUIRED.has(r.id) || r.severity !== 'warn' || r.outcome !== 'fail') continue;
      // fe3ca491: it holds the card until answered or passed - the PR lists such a warning, and only such.
      (r as any).heldUntilAnswered = true;
      if (r.overridden || r.answer) continue;
      const held = `${r.detail} Answer it before the card leaves this step - say why it is fine, or what you changed: agenfk verify ${item.id} --check-note ${r.id}="<your answer>" --evidence "..." (MCP: validate_progress with checkAnswers).`;
      // A person's pass counts for the failure they saw, not a later, different one.
      const person = overrides[r.id];
      if (person && person.detail === held) r.overridden = person;
      else { r.blocking = true; r.detail = held; outcome.blocked = true; }
    }
  }
  /*
   * 5a8d22e6 review: the step being ENTERED judges its tests against the
   * per-test results recorded now. With no test report there are none, and
   * setting one later cannot bring them back - those checks would only ever
   * warn on this card. So the card is held HERE, where setting the report and
   * verifying again records a baseline its next step can use.
   */
  // Only for checks that would BLOCK there: a warn-only one never held a card (review).
  if (!opts?.personFirst && next && nextNeedsPerTestEntry && !activeTestReport
    && (capture ? capture.available === false && !capture.parseError : !captureError)) {
    const detail = entryHoldDetail;
    // A person can still pass it with a reason (a runner that cannot write a report): no card is stranded.
    const overridden = holdOverride ? overrides[ENTRY_BASELINE] ?? { id: String(holdOverride.id), by: String(holdOverride.by ?? 'board'), at: String(holdOverride.at), reason: String(holdOverride.reason ?? '') } : undefined;
    outcome.results.push({
      id: ENTRY_BASELINE, step: item.status, source: 'universal', severity: 'block', params: {}, outcome: 'unavailable', blocking: !overridden, detail,
      ...(overridden ? { overridden } : { meta: { code: 'NO_TEST_REPORT' } }),
    } as any);
    if (!overridden) outcome.blocked = true;
  }
  /*
   * d26832d6 #2: the project DOES record per-test results, but the run taken
   * now as the next step's baseline could not be used (it dirtied its own
   * tree, the report is missing or unreadable). Letting the card go left the
   * next step's red/green checks with nothing to compare against. Held here,
   * where fixing the cause and verifying again records one.
   */
  const unusableEntry = capture ? capture.available === false && !!capture.parseError : !!captureError;
  if (!opts?.personFirst && next && nextNeedsPerTestEntry && activeTestReport && unusableEntry) {
    const why = capture?.parseError ?? captureError;
    const detail = `${next.name} judges its tests against the per-test results recorded as the card enters it, and this run's could not be used: ${why}. Fix that and verify again.`;
    // Only an override given against THIS verdict lifts it (d26832d6 review): one
    // for "this runner writes no report", or for another cause, does not.
    const given = overrides[ENTRY_BASELINE];
    const overridden = given && given.detail === detail ? given : undefined;
    outcome.results.push({
      id: ENTRY_BASELINE, step: item.status, source: 'universal', severity: 'block', params: {}, outcome: 'unavailable', blocking: !overridden, detail,
      ...(overridden ? { overridden } : { meta: { code: 'CAPTURE_UNUSABLE' } }),
    } as any);
    if (!overridden) outcome.blocked = true;
  }
  const at = new Date().toISOString();
  const latest: any = await storage.getItem(item.id);
  // ec325925: authoredTests names every test in the suite; it is stored as its capture's results, shared with the capture's blob.
  const made = outcome.blocked ? [] : Object.entries(outcome.produced).map(([name, value]) => ({ step: item.status, kind: 'record', name, at, head: null, clean: false, ...(name === 'authoredTests' ? compactAuthored(value, capture) : { value }) }));
  await storage.updateItem(item.id, {
    lastChecks: { step: item.status, at, blocked: outcome.blocked, results: outcome.results, ...(disabled.length ? { disabled } : {}) },
    checkHistory: withHistory(latest, {
      kind: 'verify', step: item.status, at, blocked: outcome.blocked, ...(disabled.length ? { disabled } : {}),
      results: outcome.results.map(r => ({ id: r.id, outcome: r.outcome, blocking: r.blocking, severity: r.severity, detail: String(r.detail ?? '').slice(0, 500), ...(r.overridden ? { overridden: true } : {}), ...(r.agentReported ? { agentReported: true } : {}) })),
    }),
    ...(made.length ? { stepRecords: [...(latest?.stepRecords ?? []), ...made] } : {}),
  } as any);
  return { results: outcome.results, blocked: outcome.blocked, disabled, step: item.status, ...(capture ? { capture } : {}), ...(toParent ? { deferredTo: toParent.id } : {}) };
}

/** Refuse a transition on the step's checks, in verify's failure shape plus `checks[]`. */
/**
 * 5a8d22e6 — checks held up only because the project records no per-test
 * results: the agent's to fix, not a person's to override. One line, with the
 * command that fixes it where the project's runner makes it certain.
 */
async function noTestReportFix(item: any, gate: StepGate): Promise<{ line: string; fix: string | null } | null> {
  if (!gate.results.some(r => r.blocking && (r as any).meta?.code === 'NO_TEST_REPORT')) return null;
  const project: any = await storage.getProject(item.projectId);
  const root = resolveCommitRoot(await withEffectiveWorktree(item), project?.projectRoot).root;
  let scripts: Record<string, string> = {};
  // The repository's package.json, bounded like the project file: it arrives with the clone.
  const pkg = root ? readSmallRegularFile(path.join(root, 'package.json'), 1024 * 1024) : null;
  try { if (typeof pkg === 'string') scripts = JSON.parse(pkg).scripts ?? {}; } catch { /* not a node project */ }
  // The STORED command only, never the repository's file: the fix is for the agent to run by
  // itself, and a stored test report runs as trusted - built from the file, it would carry a
  // command nobody approved past the approval gate.
  const s = suggestTestReport(String(project?.verifyCommand ?? ''), scripts);
  const fix = s ? `agenfk update-project ${item.projectId} --test-report-format ${s.format} --test-report-command "${s.command.replace(/(["\\$`])/g, '\\$1')}" --test-report-path ${s.reportPath}` : null;
  // check-ignore exits 1 for "not ignored"; anything else (not a repository, git failed) says nothing.
  const ignored = !(s && root) || spawnSync('git', ['-C', root, 'check-ignore', '-q', s.reportPath], { stdio: 'ignore', timeout: 5000, windowsHide: true }).status !== 1;
  const line = fix
    ? `🔧 NO_TEST_REPORT: per-test results are needed (by these checks, or by the step the card is entering) and this project records none. Set a test report, then run the same agenfk verify again:\n   ${fix}${ignored ? '' : `\n   ⚠️ ${s!.reportPath} is not ignored by git: add it to .gitignore, or every report leaves the tree dirty.`}`
    : `🔧 NO_TEST_REPORT: per-test results are needed (by these checks, or by the step the card is entering) and this project records none. Set a test report for its runner - agenfk update-project ${item.projectId} --test-report-format vitest-json|junit-xml --test-report-command "<a command that writes the report>" --test-report-path <where it is written> - then run the same agenfk verify again.`;
  return { line, fix };
}

/** CGLAB-428: the line a verify reply carries for the checks the hub switched off, or ''. */
function disabledLine(gate: StepGate): string {
  if (!gate.disabled?.length) return '';
  return `🔕 Switched off by your org's hub on this step (not run): ${gate.disabled.map(d => `${d.id} [${d.source}]`).join(', ')}`;
}

/** cf6941e0: a check that holds the card for a PERSON - the step's approval, or a command awaiting its approval. */
const waitsForPerson = (r: any): boolean => r?.id === 'human-approval' || (String(r?.id ?? '').startsWith('command-check:') && r?.meta?.waiting?.kind === 'command-approval');
async function refuseOnChecks(res: any, item: any, gate: StepGate) {
  // cf6941e0: held by a person alone, the verify waits on them (the CLI waits for the approval): list it so.
  const blocking = gate.results.filter((r: any) => r.blocking);
  if (blocking.length && blocking.every(waitsForPerson)) {
    awaitingPerson.set(item.id, { step: item.status, since: new Date(), projectId: item.projectId, title: item.title });
    // beae41a0: its expiry is pushed too, or every board keeps showing it.
    const expiry = setTimeout(notifyVerifyRuns, AWAITING_PERSON_TTL_MS + 50);
    if (typeof expiry.unref === 'function') expiry.unref();
  } else awaitingPerson.delete(item.id);
  notifyVerifyRuns();
  const ran = describeCapture(gate.capture);
  const off = disabledLine(gate);
  const text = `${ran ? `${ran}\n` : ''}${formatCheckResults(gate.results)}${off ? `\n${off}` : ''}`;
  const noReport = await noTestReportFix(item, gate);
  const fresh: any = await storage.getItem(item.id);
  await storage.updateItem(item.id, { comments: [...(fresh?.comments ?? []), { id: uuidv4(), author: 'ValidateTool', content: `### Checks FAILED\n\n**Step**: ${item.status} (advance refused — the card stays here)\n\n${text}`, timestamp: new Date() }] });
  io.emit('items_updated');
  recordHubEvent({
    type: 'validate.failed',
    projectId: item.projectId,
    itemId: item.id,
    payload: { fromStatus: item.status, stayedOn: item.status, command: null, checks: gate.results.map(r => ({ id: r.id, outcome: r.outcome, blocking: r.blocking })) },
  });
  return res.status(422).json({
    status: item.status,
    message: `❌ Checks failed: the card cannot leave ${item.status} yet.\n\n${noReport ? `${noReport.line}\n\n` : ''}${text}${staysOn(item.status)}`,
    checks: gate.results,
    ...(noReport ? { error: 'NO_TEST_REPORT', fix: noReport.fix } : {}),
  });
}

/**
 * The refusal a close owes when it would run the repository's own
 * verifyCommand (.agenfk/project.json) while it holds characters a screen
 * cannot show faithfully, or null (#260). One definition for the check before
 * the gate and the one at the close, so the two cannot disagree about one command.
 */
export function unreadableFileVerify(
  project: any,
  // The exact string the caller selected to run, when it has one: judged as it will run, never re-read -
  // a file edited between selecting and checking must not pass one command and run another (Codex review).
  declared: unknown = hubVerifyCommandOf(project) ?? readDeclaredSettings(project?.projectRoot).settings.verifyCommand,
): { error: 'COMMAND_UNREADABLE'; message: string; command: string } | null {
  if (typeof declared !== 'string') return null;
  const unreadable = unreadableFileCommand({ key: 'verifyCommand', command: declared });
  return unreadable ? { error: 'COMMAND_UNREADABLE', message: unreadable.reason, command: declared } : null;
}

/** A response stand-in that writes a verify reply into a background run. */
function runRecorder(run: ValidateRun) {
  return {
    _code: 200,
    status(code: number) { this._code = code; return this; },
    json(payload: any) {
      run.status = this._code === 200 ? 'passed' : 'failed';
      run.itemStatus = payload?.status;
      run.message = payload?.message;
      if (Array.isArray(payload?.checks)) run.checks = payload.checks;
      // 5a8d22e6: a named cause and its fix reach whoever follows the run, not only a sync caller.
      if (typeof payload?.error === 'string') (run as any).error = payload.error;
      if (payload && 'fix' in payload) (run as any).fix = payload.fix;
      // A COMMAND_UNREADABLE refusal names the command it refused - the background caller needs it too.
      if (typeof payload?.command === 'string') (run as any).command = payload.command;
      // 8024f6c4: a CHILDREN_OPEN refusal lists every open card, not only the ten its message shows.
      if (Array.isArray(payload?.children)) (run as any).children = payload.children;
      if (payload?.incomplete === true) (run as any).incomplete = true;
      // Keep the live full output when we have it; fall back to the preview.
      if (!run.output && payload?.output) run.output = payload.output;
      run.finishedAt = new Date();
      notifyVerifyRuns();
      return this;
    },
  };
}

async function handleValidateProgress(itemId: string, command: string | undefined, res: any, evidence?: string, asyncRun?: ValidateRun, opts?: { gate?: StepGate; run?: ValidateRun; actor?: ReturnType<typeof parseActor>; agentReports?: Record<string, AgentReport>; answers?: Record<string, string>; joined?: boolean; git?: GitMemo }) {
  // GH-389: the usage of the step this verify moved the card out of, for its reply.
  let movedUsage: MoveUsage | null = null;
  /*
   * GH #312: this verify's git memo - a read-only query asked again within one epoch is answered
   * from its first answer, never across requests (a continuation of this same verify passes it on).
   * The deliberate fence re-reads (closeGreenOnRecord's, the close's re-check, stampCloseGreen's)
   * go to git through its fence; runCommandAndFinalize's reads stay on raw git throughout.
   */
  const vgit = opts?.git ?? createGitMemo(gitRun);
  const item = await storage.getItem(itemId);
  if (!item) return res.status(404).json({ error: "Item not found" });

  if (!opts?.gate) recordHubEvent({
    type: 'validate.invoked',
    projectId: item.projectId,
    itemId,
    payload: { command: command ?? null, fromStatus: item.status, hasEvidence: !!evidence },
  });

  if (evidence) {
    const evidenceComment = { id: uuidv4(), author: 'agent', content: `**Evidence [${item.status}]:** ${evidence}`, timestamp: new Date(), step: item.status };
    await storage.updateItem(itemId, { comments: [...(item.comments || []), evidenceComment] });
    // Reload item so subsequent comment appends don't lose the evidence comment
    const refreshed = await storage.getItem(itemId);
    if (refreshed) Object.assign(item, refreshed);
  }

  /*
   * #260: a change of the repository's declared verify command, written on the
   * open cards. Before the project and this card are read for the rest of the
   * verify, so every later write starts from a copy that already carries the note.
   */
  if (!opts?.gate) {
    await observeDeclaredVerifyCommand(item.projectId);
    const noted = await storage.getItem(itemId);
    if (noted) Object.assign(item, noted);
  }

  const project = await storage.getProject(item.projectId);
  // The tree this card's verify tests AND its close commit lands in: its own
  // worktree, else its top-level ancestor's, else projectRoot. Computed once so
  // the sibling gate, the spawn and the pre-run capture cannot drift apart
  // (CGLAB-366).
  const effectiveRoot = resolveCommitRoot(await withEffectiveWorktree(item), (project as any)?.projectRoot).root;
  const projectFlows = await storage.listFlows();
  const activeFlow = getActiveFlow((project as any)?.flowId, projectFlows);
  const sorted = sortedFlowSteps(activeFlow);
  /*
   * CGLAB-379: what the tree looked like when the card asked to leave this
   * step - the step, HEAD, and whether it was clean. Cheap, so every advance
   * records it; per-test results are captured only when a check asks. Read
   * here, before any command runs, because that is the tree it ran against.
   */
  const exitRecord = {
    step: item.status, kind: 'exit' as const, at: new Date().toISOString(),
    head: effectiveRoot ? readHead(effectiveRoot, vgit) : null,
    clean: effectiveRoot ? readCleanTreeSha(effectiveRoot, vgit) !== null : false,
    // Who advanced the card, as its harness reports it (CGLAB-381): the review
    // check tells the reviewer apart from every author by this.
    ...(opts?.actor ? { actor: opts.actor } : {}),
  };
  /** The card's records plus this one; built at write time, after any re-read. */
  const withExitRecord = () => [...((item as any).stepRecords ?? []), exitRecord];
  const codingStep = getCodingStep(sorted);
  const currentFlowStep = findCurrentFlowStep(sorted, item.status);

  if (!currentFlowStep) {
    return res.status(400).json({ error: `validate_progress requires item to be in a flow step. Current status '${item.status}' is not part of the active flow '${activeFlow.name}'.` });
  }

  // CGLAB-420: an answer must name one of THIS step's checks.
  const answered = Object.keys(opts?.answers ?? {});
  if (answered.length && !opts?.gate) {
    const ids = resolveStepChecks(activeFlow.steps, item.status).map(c => c.id);
    const unknown = answered.filter(a => !ids.includes(a));
    // 890be63f: a check the org's hub switched off is the step's, but it does not run - there is nothing to answer.
    const off = disabledChecksOf(activeFlow.steps, item.status).map(c => c.id).filter(id => unknown.includes(id));
    if (off.length) return res.status(400).json({ error: `On step ${item.status}, ${off.map(n => `'${n}'`).join(', ')} ${off.length === 1 ? 'was' : 'were'} switched off by your org's hub: it does not run, so there is nothing to answer.` });
    if (unknown.length) return res.status(400).json({ error: `Step ${item.status} has no check ${unknown.map(n => `'${n}'`).join(', ')} to answer. Its checks: ${ids.join(', ') || 'none'}.` });
  }
  // efcacdeb: a report must name one of THIS step's agent checks.
  const reported = Object.keys(opts?.agentReports ?? {});
  if (reported.length && !opts?.gate) {
    const here = resolveStepChecks(activeFlow.steps, item.status).filter(c => c.id.startsWith('agent-check:')).map(c => c.params.name);
    const unknown = reported.filter(n => !here.includes(n));
    if (unknown.length) {
      return res.status(400).json({ error: `Step ${item.status} has no agent check named ${unknown.map(n => `'${n}'`).join(', ')}. Its agent checks: ${here.length ? here.join(', ') : 'none'}.` });
    }
  }

  /*
   * CGLAB-380: the step's checks, before anything moves. A capture runs a
   * whole suite, so an async verify answers 202 first and runs the checks -
   * and then the transition - in the background run, exactly as it does the
   * command; a check that needs no capture only reads git and runs inline.
   */
  const endsFlowHere = leavingEndsFlow(sorted as any, currentFlowStep.index);
  const checkClose = async (r0: any, ends: boolean = endsFlowHere): Promise<{ refused: true } | { refused: false; res: any }> => {
    if (!ends) return { refused: false, res: r0 };
    /*
     * 8024f6c4: a card does not close while anything under it is unfinished.
     * BUG 759b606c reached DONE with two children in TODO - accepted as done
     * while its work did not exist. Asked here because every route that ends
     * the flow asks this, at its last step before writing: the entry (before
     * any check or suite), a close on a green, a close deferred to the parent,
     * the first anchor's advance, and after the command ran - so work that
     * appears or reopens DURING the verify is seen too.
     */
    const scan = await openDescendants(item.id);
    if (holdsClose(scan)) {
      r0.status(400).json(childrenOpenRefusal(item, scan));
      return { refused: true };
    }
    return { refused: false, res: r0 };
  };
  // A gate judged on another step answers nothing here: the card moved (a rollback onto a step a person approves, say).
  if (opts?.gate && opts.gate.step !== item.status) {
    return res.status(409).json({ status: item.status, error: 'CARD_MOVED', message: `⚠️ The card moved (${opts.gate.step} → ${item.status}) while its verify waited; nothing was applied. Run verify again from ${item.status}.${nowOn(item.status)}` });
  }
  if (!opts?.gate) {
    const early = await checkClose(res);
    if (early.refused) return;
    res = early.res;
  }

  /*
   * 2a181a8d / #260: a close that would run the repository's own verifyCommand
   * while it holds characters a screen cannot show faithfully is refused HERE,
   * before the gate - otherwise its capture can run a stored test report's whole
   * suite only for the final check to throw the run away. Not when the close is
   * deferred to an open parent (verifyAt 'parent'): that close runs no command.
   * The final check below still stands for a gate handed in from the background.
   */
  if (!opts?.gate) {
    const upcoming = sorted[currentFlowStep.index + 1];
    const finalMove = !upcoming || upcoming.name === Status.DONE || isBoundaryStep(upcoming);
    if (finalMove && !(await parentToDeferTo(item, activeFlow))) {
      const refusal = unreadableFileVerify(project);
      if (refusal) return res.status(400).json(refusal);
      // 7ddeaf7c: and before any capture, a run over a tree missing a deferred child's work.
      const missing = await unmergedDeferredWork(item, project);
      if (missing.length) return res.status(422).json(unmergedRefusal(item, missing));
    }
  }

  let gate = opts?.gate;
  /** What a pass judged, for its card comment (d26832d6 #15). */
  let passedChecks = '';
  if (!gate && !(currentFlowStep.step.isAnchor && currentFlowStep.index !== 0)) {
    // 961f301d: a person's missing approval is answered first, inline, before anything slow.
    if (await waitsOnPerson(item, activeFlow, project)) {
      const waiting = await runStepGate(item, activeFlow, effectiveRoot ?? null, opts?.actor, opts?.agentReports, { personFirst: true, answers: opts?.answers, git: vgit });
      if (waiting.blocked) return refuseOnChecks(res, item, waiting);
    }
    const nextStep = sorted[currentFlowStep.index + 1];
    const nextName = nextStep?.name;
    const lightweight = isLightweightEntryTransition(currentFlowStep.step, nextStep);
    const deferred = deferredToCommand(activeFlow, item.status, project);
    const slow = needsCapture(resolveStepChecks(activeFlow.steps, item.status).filter(c => !deferred.includes(c.id)))
      || (!!nextName && needsEntryRecord(resolveStepChecks(activeFlow.steps, nextName), { lightweight }))
      // A fetch may take seconds: never inside the request either (1049ce52 review).
      || resolveStepChecks(activeFlow.steps, item.status).some(c => c.applicable && needsNetwork(c))
      // A command check may run for minutes: never inside the request (efcacdeb).
      || resolveStepChecks(activeFlow.steps, item.status).some(c => c.applicable && c.id.startsWith('command-check:'));
    if (slow && asyncRun) {
      const run = asyncRun;
      res.status(202).json({
        runId: run.runId,
        command: null,
        message: `⏳ Step checks and validation running in background (run ${run.runId.slice(0, 8)}…). Follow with GET /items/validate-runs/${run.runId}.`,
      });
      markRunStarted(run, item.status, item);
      const recorder = await withReviewBrief(runRecorder(run), itemId, { done: () => !!run.finishedAt });
      void (async () => {
        const fresh: any = await storage.getItem(itemId);
        if (!fresh) return recorder.status(404).json({ status: item.status, message: '❌ Item was deleted while the checks ran.' });
        const g = await runStepGate(fresh, activeFlow, effectiveRoot ?? null, opts?.actor, opts?.agentReports, { run, answers: opts?.answers, git: vgit });
        if (g.unreadable) {
          return recorder.status(400).json({ error: 'COMMAND_UNREADABLE', message: g.unreadable.message, command: g.unreadable.command });
        }
        if (g.blocked) return refuseOnChecks(recorder, fresh, g);
        return handleValidateProgress(itemId, command, recorder, undefined, undefined, { gate: g, run, actor: opts?.actor, agentReports: opts?.agentReports, answers: opts?.answers, git: vgit });
      })()
        .catch((err: any) => {
          run.status = 'failed';
          run.message = `Internal error during background validation: ${err?.message || err}`;
          run.finishedAt = new Date();
        })
        .finally(() => {
          if (activeValidateRunByItem.get(itemId) === run.runId) activeValidateRunByItem.delete(itemId);
          io.emit('items_updated');
          notifyVerifyRuns();
        });
      return;
    }
    gate = await runStepGate(item, activeFlow, effectiveRoot ?? null, opts?.actor, opts?.agentReports, { answers: opts?.answers, git: vgit });
    if (gate.unreadable) {
      return res.status(400).json({ error: 'COMMAND_UNREADABLE', message: gate.unreadable.message, command: gate.unreadable.command });
    }
    if (gate.blocked) return refuseOnChecks(res, item, gate);
    // The gate may have written a capture and produced records: build the
    // exit record on top of what is stored now, not on the copy read above.
    const refreshed = await storage.getItem(itemId);
    if (refreshed) Object.assign(item, refreshed);
  }
  if (gate) {
    (exitRecord as any).checks = gate.results;
    // fe3ca491: its checks say whether they held the card (heldUntilAnswered); an older record is judged by the rule.
    (exitRecord as any).heldMarked = true;
    if (gate.disabled.length) (exitRecord as any).disabled = gate.disabled;
    // d26832d6 #9/#15: a pass says what it judged - every check, soft and warn
    // included, and whether the suite ran - on the reply AND on the card.
    const ran = describeCapture(gate.capture);
    const warned = gate.results.filter(r => !r.blocking && (r.outcome === 'fail' || r.outcome === 'unavailable'));
    const off = disabledLine(gate);
    passedChecks = `${ran ? `${ran}\n` : ''}${formatCheckResults(gate.results)}${off ? `\n${off}` : ''}`;
    if (gate.results.length || ran || off) res = withNote(res, `Checks:\n${passedChecks}`, { warning: false });
    // The warnings are in the check list already: in `warning` too, never printed twice.
    if (warned.length) res = withNote(res, `⚠️ Check warnings (not blocking):\n${formatCheckResults(warned)}`, { message: false });
  }

  /*
   * CGLAB-388: a step with autoCommit commits the card's work as the card
   * leaves it - only what is staged, the same commit the close makes, named
   * for the step. Called on each path that
   * ADVANCES the card, just before it moves, never before: a refused advance
   * (a failing command, a stale step) must leave the work staged, or a
   * requireCommit step could never be left again. Not on the move that ends
   * the flow: the close commit covers that. A missing commit is a note,
   * unless the step requires one, which answers 422 and moves nothing.
   */
  const commitOnLeave = async (r0: any): Promise<{ res: any; refused?: false } | { refused: true }> => {
    const mode = stepCommitsOnLeave(sorted as any, item.status);
    if (!mode) return { res: r0 };
    const stepMessage = `step(${item.status}): ${item.title} [${item.id}]`;
    const r = await autoGitCommit(item as any, (project as any)?.projectRoot, { message: stepMessage });
    const SHOWN = 20;
    const loose = r.unstaged.length
      ? `\nNot staged, so not committed: ${r.unstaged.slice(0, SHOWN).map(f => `\`${f}\``).join(', ')}${r.unstaged.length > SHOWN ? ` and ${r.unstaged.length - SHOWN} more` : ''}.`
      : '';
    if (r.committed) {
      (exitRecord as any).commit = r.sha ?? null;
      return { res: withNote(r0, `📌 Step commit ${r.sha ? r.sha.slice(0, 12) : ''}: "${stepMessage}".${loose}`) };
    }
    // Worded like the close commit's outcomes, about the step.
    const why = r.outcome === 'nothing-staged'
      ? `nothing was staged for this card, so the work of ${item.status} is not committed. Stage the files this card changed before leaving a step that commits.`
      : r.outcome === 'declined' ? `the server made NO step commit: ${r.detail}.`
      : `the step commit FAILED: ${r.detail}. Nothing was committed.`;
    if (mode === 'required') {
      r0.status(422).json({ status: item.status, message: `❌ This step requires a commit of the card's work when it leaves, and none was made: ${why}${loose}${staysOn(item.status)}` });
      return { refused: true };
    }
    return { res: withNote(r0, `${r.outcome === 'failed' ? '❌' : '⚠️'} No step commit: ${why}${loose}`) };
  };

  if (currentFlowStep.step.isAnchor) {
    if (currentFlowStep.index !== 0) {
      return res.status(400).json({ error: `validate_progress requires item to be in an intermediate flow step, not an anchor. Current status: ${item.status}` });
    }
    // First anchor (TODO): advance to coding step without running a command.
    if (!codingStep) {
      return res.status(400).json({ error: `Cannot advance from ${item.status}: no coding step found in flow.` });
    }
    const exitCriteria = (currentFlowStep.step as any).exitCriteria as string | undefined;
    const exitNote = exitCriteria ? `\n**Exit criteria acknowledged**: ${exitCriteria}` : '';
    const comment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation PASSED\n\n**Step**: ${item.status} → ${codingStep.name}${exitNote}${passedChecks ? `\n\n${passedChecks}` : ''}`, timestamp: new Date() };
    /*
     * A flow whose coding step is its end closes here - judged on the step
     * this branch WRITES, which need not be the next one (START -> WAIT
     * (special) -> DONE picks DONE) - and a re-entry from a background gate
     * skipped the entry check. Ask before the write.
     */
    const closing = await checkClose(res, finishedStatusesOf(activeFlow).has(String(codingStep.name)));
    if (closing.refused) return;
    res = closing.res;
    const leftTodo = await commitOnLeave(res);
    if (leftTodo.refused) return;
    res = leftTodo.res;
    const moveUsage = await prepareMoveUsage(itemId, item.status, codingStep.name, activeFlow);
    const movedToCoding = await saveMove(itemId, item, { status: codingStep.name as Status, stepRecords: withExitRecord(), comments: [...(item.comments || []), comment] } as any, moveUsage);
    if (!movedToCoding) return res.status(409).json(movedMeanwhile(itemId, item.status));
    movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, codingStep.name, activeFlow, moveUsage);
    // Entering the first working step is where a worktree earns its keep.
    await ensureWorktreeForItem(movedToCoding, true);
    io.emit('items_updated');
    const codingStepCriteria = (codingStep as any).exitCriteria as string | undefined;
    const codingCommitNote = commitOnLeaveNote(codingStep.name, stepCommitsOnLeave(sorted as any, codingStep.name));
    const mandatoryNote = (codingStepCriteria ? criteriaBanner(codingStep.name, codingStepCriteria) : '') + (codingCommitNote ? `\n\n${codingCommitNote}` : '');
    const leave = await nextLeaveNote(itemId);
    return res.json({ status: codingStep.name, message: `✅ Validation Passed!\n\nItem moved to ${codingStep.name}.${mandatoryNote}${leave.text}${usageNote(movedUsage)}${nowOn(codingStep.name)}`, ...leave.field });
  }

  const nextStep = sorted[currentFlowStep.index + 1];
  const nextStatus = (nextStep?.name ?? Status.DONE) as Status;
  // A failed command REFUSES the advance; it moves the card nowhere (CGLAB-275).
  // It used to roll the card back to the flow's first non-anchor step, computed
  // by position. On a TDD flow that step is DISCOVERY, so an agent that passed
  // pytest on a red-tests step — doing exactly what the step asked — was sent two
  // steps backwards, and the response never said so. The server cannot judge
  // prose criteria, so a non-zero exit from an optional command is not evidence
  // the step failed; on the final step the command IS the gate, and there too the
  // right answer is "not DONE", not "back to the coding step".
  const failureStatus = item.status as Status;
  // Exit criteria of the step the item is moving INTO — returned as mandatory agent instructions
  const nextStepCriteria = (nextStep as any)?.exitCriteria as string | undefined;
  const nextCommitNote = commitOnLeaveNote(nextStatus, stepCommitsOnLeave(sorted as any, nextStatus));
  // 9e26970a: a close has no next step to work, whatever its exit step is named (endsFlowHere is endsFlow, read before it is declared).
  const mandatoryInstructions = ((!endsFlowHere && nextStepCriteria)
    ? criteriaBanner(nextStatus, nextStepCriteria)
    : '') + (nextCommitNote ? `\n\n${nextCommitNote}` : '');
  const branchRef = (item as any).branchName || 'HEAD';
  /**
  /**
   * What to tell the agent after DONE.
   *
   * It used to say flatly that "the server has auto-committed the changes",
   * which stopped being true the moment the close commit stopped staging for
   * you (BUG 315edc11): a file the author never staged does not land, and an
   * agent told otherwise pushes and leaves it behind. Built from what the
   * commit ACTUALLY did — including, load-bearingly, the case where it FAILED,
   * which an earlier version reported as "nothing was staged" and thereby sent
   * the agent to push a branch with none of its work on it.
   */
  const UNSTAGED_SHOWN = 20;
  const describePush = (result?: AutoGitCommitResult): string => {
    // 9e26970a: the close commit is made on every move that ends the flow, whatever its exit step is named.
    if (!endsFlow) return '';
    // The configured report (and a directory holding only it) is agenfk's own,
    // never the card's work to stage (d26832d6 #3).
    const owned = effectiveRoot ? reportOwnedOf(effectiveRoot, project, vgit) : [];
    const paths = (result?.unstaged ?? []).filter(f => { const c = f.replace(/\/$/, ''); return !owned.some(o => c === o || c.startsWith(`${o}/`)); });
    const shown = paths.slice(0, UNSTAGED_SHOWN);
    const left = paths.length
      ? `\n\n⚠️ **Not committed** — these were not staged, so the close commit did not carry them:\n`
        + shown.map(f => `- \`${f}\``).join('\n')
        + (paths.length > shown.length ? `\n- …and ${paths.length - shown.length} more` : '')
        + `\nStage and commit them yourself if they belong to this item.`
      : '';
    const made = !result
      ? 'The server commits whatever you have staged.'
      : result.outcome === 'committed' ? 'The server committed what you had staged.'
      : result.outcome === 'nothing-staged' ? 'Nothing was staged, so the server made no close commit.'
      : result.outcome === 'declined' ? `The server made NO close commit: ${result.detail}. Commit your work yourself.`
      : `❌ The close commit FAILED: ${result.detail}. Nothing was committed — fix this before pushing.`;
    return `${left}\n\n🚀 **Push your branch**: ${made} Run:\n\`\`\`\ngit push -u origin ${branchRef}\n\`\`\``;
  };

  // A command is only required for the final step. For intermediate steps it is
  // optional — omitting it advances without running anything.
  //
  // "Final" cannot be the literal name DONE. resolveStepContract tells the agent
  // "Final step (omit the command here; ...): X", and on a flow whose exit
  // step is named anything else — which is every flow `agenfk flow create`
  // produces — X is the last REAL step while this test said DONE. The agent
  // dutifully omitted the command, this took the intermediate path, and the
  // item advanced into the terminal step having run no verification at all.
  // The two must agree, or the gate silently does not exist.
  const isFinalStep = nextStatus === Status.DONE || !nextStep || isBoundaryStep(nextStep);
  /*
   * The EXIT step, which is not the same question as `isFinalStep`.
   *
   * `isFinalStep` also means "any boundary step", because that is the right
   * predicate for whether a command is required. It is wrong for the breaker
   * clear: a flow may hold at a mid-flow special step (BLOCKED, say), and
   * clearing there would hand a card one failure from the open breaker a clean
   * slate just for being parked. So the clear asks about the flow's LAST step
   * by position, not about a word.
   */
  const exitStep = sorted[sorted.length - 1];
  const isExitStep = nextStatus === Status.DONE || !nextStep || nextStep.name === exitStep?.name;
  /*
   * Does this transition END the flow? Not the same question as `isExitStep`,
   * which is positional. `agenfk flow create` produces flows with no boundary
   * step, and there the last step by position is not terminal - treating it as
   * the end fires the close commit one transition early, committing a shared
   * index while the card still has a step to work. Only a boundary last step,
   * or no next step at all, ends the flow.
   */
  const endsFlow = !nextStep
    || nextStatus === Status.DONE
    || (nextStep.name === exitStep?.name && isBoundaryStep(nextStep));
  /*
   * CGLAB-378: where a command is required, it is the PROJECT's. A caller's
   * command used to win here, so `agenfk verify <id> --evidence x "true"`
   * landed DONE with a red suite. It is now ignored - with a warning on every
   * reply, never a 400, because older skills still pass one - and it cannot
   * stand in for a missing project command either. Intermediate steps keep
   * the optional caller command: there it can only add a check.
   *
   * THE COMMAND MAY HAVE ARRIVED WITH THE REPOSITORY.
   *
   * `.agenfk/project.json` is what makes a project's configuration travel, and
   * it is also a way for a clone to hand this machine a string it will run. So
   * a verifyCommand that came from the file runs only after somebody on this
   * machine has read it — once per exact command, because a pull that edits it
   * is a new thing to read.
   *
   * The file wins over the stored row, here as on the settings screen. A
   * command passed in the call is ignored on the final step (CGLAB-378) and
   * kept on intermediate steps, where it can only add a check.
   */
  const projectVerifyCommand = (project as any)?.verifyCommand as string | undefined;
  const declaredHere = readDeclaredSettings((project as any)?.projectRoot);
  // RFC-002: the hub's command is what runs, so it is what the hidden-character
  // check judges. `declaredHere` below stays the repository's own string: it is
  // what gets recorded as a file change, and a hub command is never that.
  const hubVerify = hubVerifyCommandOf(project);
  const declaredVerify = typeof declaredHere.settings.verifyCommand === 'string'
    ? String(declaredHere.settings.verifyCommand)
    : null;
  const fileVerify = hubVerify ?? declaredVerify;
  const projectVerify = fileVerify ?? projectVerifyCommand;
  /*
   * 281adef0: a flow with verifyAt 'parent' runs the project's suite once, at
   * the top-level card. A card whose parent is still OPEN closes here without
   * it - the parent's own final verify runs the suite over everything its
   * children did. A card whose parent has already finished runs its own:
   * nobody else would, and nothing may land unverified. No PASSED test is
   * recorded for a run that did not happen.
   */
  // The gate's decision stands: if it judged the suite as the card's own, the close runs it.
  // Asked again even when it deferred - the parent may have started its own verify since.
  const deferTo = isFinalStep && (!gate || gate.deferredTo) ? await parentToDeferTo(item, activeFlow) : null;
  /*
   * Gated on the command that would ACTUALLY RUN, not on "the caller passed
   * none": CGLAB-378 ignores a caller command on the final step, so a call
   * carrying one still ends up running the file's command — and that is
   * exactly the command the hidden-character check must judge. Not on a close
   * deferred to its parent: that close runs no command (2a181a8d).
   */
  if (isFinalStep && !deferTo) {
    // The command this close runs, as selected - a pull may have landed while the gate ran (review of #260).
    await observeDeclaredVerifyCommand(item.projectId, declaredVerify);
    const noted = await storage.getItem(itemId);
    if (noted) Object.assign(item, noted);
  }
  if (isFinalStep && !deferTo && fileVerify !== null) {
    // The string selected above - the one that runs - not the file as it reads now.
    const refusal = unreadableFileVerify(project, fileVerify);
    if (refusal) return res.status(400).json(refusal);
  }
  if (isFinalStep && !deferTo) {
    // 7ddeaf7c: asked again here for a gate handed in from the background, which skipped the check above.
    const missing = await unmergedDeferredWork(item, project);
    if (missing.length) return res.status(422).json(unmergedRefusal(item, missing));
  }
  const resolvedCommand = isFinalStep ? projectVerify : command;
  const ignoredCommand = isFinalStep && command && command !== projectVerify ? command : undefined;
  const commandNote = ignoredCommand ? ignoredCommandNote(ignoredCommand, projectVerify) : undefined;
  // The async 202 is sent on the bare response: the run's outcome carries the
  // note, and the CLI prints both.
  const bareRes = res;
  if (commandNote) res = withNote(res, commandNote);
  if (deferTo) {
    // The re-entry from a background gate skipped the early open-children check: ask here too.
    const closing = await checkClose(res);
    if (closing.refused) return;
    res = closing.res;
    const note = `The project's suite was not run for this card: the flow runs it once, at the top-level card, and [${deferTo.id.substring(0, 8)}] "${deferTo.title}" is still open. Its verify runs the suite over everything its children did, or defers it again to its own parent.`;
    const comment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation PASSED (suite deferred to the parent)\n\n**Step**: ${item.status} → ${nextStatus}\n\n${note}`, timestamp: new Date() };
    /*
     * 7ddeaf7c: deferred from ANOTHER tree (verifyAtScope 'project'), the
     * child's work reaches the parent's run only as a commit merged into the
     * parent's tree. So the close commit comes FIRST, and the commit it lands
     * on is written in the same update as DONE - there is no moment the card
     * is finished without the merge it owes - and the close is refused while
     * work would be left out of that commit (unstaged or untracked), or when
     * the commit is not made.
     */
    const childRoot = resolveCommitRoot(await withEffectiveWorktree(item), (project as any)?.projectRoot).root;
    const parentRoot = resolveCommitRoot(await withEffectiveWorktree(deferTo), (project as any)?.projectRoot).root;
    const crossTree = !!childRoot && !!parentRoot && childRoot !== parentRoot;
    if (crossTree) {
      const loose = uncommittableChanges(childRoot!);
      if (loose === null) return res.status(422).json(deferredUnreadableRefusal(item, childRoot!));
      if (loose.length) return res.status(422).json(deferredUncommittedRefusal(item, childRoot!, loose));
    }
    const left = await commitOnLeave(res);
    if (left.refused) return;
    res = left.res;
    const commits = process.env.NODE_ENV !== 'test' && !process.env.VITEST;
    let gitResult = crossTree && commits ? await autoGitCommit(item as any, (project as any)?.projectRoot) : undefined;
    let crossed: ReturnType<typeof crossTreeDeferral> = null;
    if (crossTree) {
      if (gitResult && (gitResult.outcome === 'failed' || gitResult.outcome === 'declined')) {
        return res.status(422).json({ status: item.status, error: 'DEFERRED_CLOSE_UNCOMMITTED', message: `❌ This card defers its suite run to [${deferTo.id.substring(0, 8)}] "${deferTo.title}" from another worktree, so its work must be committed to reach the parent's run - and the close commit was not made: ${gitResult.detail}. Nothing moved; what you staged is still staged.${staysOn(item.status)}` });
      }
      crossed = crossTreeDeferral(childRoot, parentRoot, gitResult?.sha);
      // Review of 7ddeaf7c: no cross-tree close without the commit it owes.
      if (!crossed) return res.status(422).json(deferredUnreadableRefusal(item, childRoot!));
      // The commit was awaited (a hook may have run): the card may have moved, work under it reopened,
      // or a hook left changes out of the commit. Asked again before anything is written.
      const fresh: any = await storage.getItem(itemId);
      if (!fresh || fresh.status !== item.status) {
        return res.status(409).json({ status: fresh?.status ?? item.status, error: 'CARD_MOVED', message: `⚠️ The card moved (${item.status} -> ${fresh?.status ?? 'deleted'}) while its close commit was made; nothing else was applied. Run verify again.` });
      }
      const after = await checkClose(res);
      if (after.refused) return;
      res = after.res;
      // ...and the deferral itself: a move (of the card or its parent) during the commit changes where the obligation lives.
      const still = await parentToDeferTo(fresh, activeFlow);
      const rootsNow = still ? [resolveCommitRoot(await withEffectiveWorktree(fresh), (project as any)?.projectRoot).root, resolveCommitRoot(await withEffectiveWorktree(still), (project as any)?.projectRoot).root] : [];
      if (!still || still.id !== deferTo.id || fresh.projectId !== item.projectId || rootsNow[0] !== childRoot || rootsNow[1] !== parentRoot) {
        return res.status(409).json({ status: fresh.status, error: 'CARD_MOVED', message: `⚠️ The card or its parent changed (project, parent or worktree) while its close commit was made; nothing else was applied. Run verify again.` });
      }
      // Strict only after a commit was made: then nothing may be left staged either. (Under tests none is made.)
      const left2 = uncommittableChanges(childRoot!, { staged: !gitResult });
      if (left2 === null) return res.status(422).json(deferredUnreadableRefusal(item, childRoot!));
      if (left2.length) return res.status(422).json(deferredUncommittedRefusal(item, childRoot!, left2));
    }
    // The marker the roll-up reads: this parent owes a suite run, whatever its flow says later.
    const moveUsage = await prepareMoveUsage(itemId, item.status, nextStatus, activeFlow);
    const updated = await saveMove(itemId, item, { status: nextStatus, stepRecords: withExitRecord(), comments: [...(item.comments || []), comment], suiteDeferredTo: deferTo.id, ...(crossed ? { suiteDeferredCommit: crossed } : {}), ...(isExitStep ? { failureCount: 0 } : {}) } as any, moveUsage);
    if (!updated) return res.status(409).json(movedMeanwhile(itemId, item.status));
    movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, nextStatus, activeFlow, moveUsage);
    io.emit('items_updated');
    if (updated.parentId) await syncParentStatus(updated.parentId, { released: await landedFinished(updated) });
    if (!crossTree && commits) gitResult = await autoGitCommit(updated, (project as any)?.projectRoot);
    const crossNote = crossed
      ? `\n\nThis card's work is in another worktree (${crossed.branch ? `branch ${crossed.branch}, ` : ''}commit ${crossed.sha.substring(0, 12)}): the parent's verify is refused until that commit is merged into the parent's branch (a merge - a squash or a rebase makes new commits, which do not count).`
      : '';
    return res.json({ status: nextStatus, message: `✅ Validation Passed (suite deferred to the parent)!\n\n${note}${crossNote}\nItem moved to ${nextStatus}.${describePush(gitResult)}${usageNote(movedUsage)}${nowOn(nextStatus)}` });
  }

  if (isFinalStep && !resolvedCommand) {
    return res.status(400).json({
      error: NO_VERIFY_COMMAND,
      message: `No verifyCommand is configured for this project, and on this step the server runs only the project's own. Set one with update_project({ id, verifyCommand }) or \`agenfk update-project <id> ${VERIFY_COMMAND_FLAG} "<cmd>"\`.`
    });
  }
  const exitCriteria = (currentFlowStep.step as any).exitCriteria as string | undefined;

  /*
   * A close on a green already in hand - a sibling's of this tree, or this
   * move's own capture of the same command (36c5ca25) - without spawning the
   * command again. The same move a passing run makes: open children asked
   * again (a re-entry skipped the early check, and one may have reopened since),
   * the green recorded against the tree it belongs to, the close commit.
   */
  const closeOnGreen = async (r0: any, how: { how: string; output: string; recordOutput: string; note: string; green: Record<string, unknown>; stampAt?: string | null }) => {
    const closing = await checkClose(r0);
    if (closing.refused) return;
    const r1 = closing.res;
    const comment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation PASSED (${how.how})\n\n${how.note}`, timestamp: new Date() };
    const testId = uuidv4();
    const updates: any = { status: nextStatus, stepRecords: withExitRecord(), comments: [...(item.comments || []), comment], tests: [...testRecords(item.tests), { id: testId, command: resolvedCommand, output: how.recordOutput, status: 'PASSED', executedAt: new Date(), ...how.green }], ...(isExitStep ? { failureCount: 0 } : {}) };
    const moveUsage = await prepareMoveUsage(itemId, item.status, nextStatus, activeFlow);
    const updated = await saveMove(itemId, item, updates, moveUsage);
    if (!updated) return r1.status(409).json(movedMeanwhile(itemId, item.status));
    io.emit('items_updated');
    movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, nextStatus, activeFlow, moveUsage);
    if (updated.parentId) await syncParentStatus(updated.parentId, { released: await landedFinished(updated) });
    // Awaited, unlike before: the response describes what the commit did,
    // so it cannot be written before the commit has been attempted. No
    // `|| findProjectRoot(process.cwd())`: that made a long-lived daemon
    // commit into whatever repository it was launched from.
    const gitResult = (process.env.NODE_ENV !== 'test' && !process.env.VITEST)
      ? await autoGitCommit(updated, (project as any)?.projectRoot)
      : undefined;
    /*
     * As a passing run does (b29a8b3a / e99b5015): once the close commit moved
     * HEAD, a clean tree whose content is still the state the green ran on is
     * that commit - recorded, so the next card inherits it by commit too.
     */
    if (how.stampAt && effectiveRoot) {
      const verifiedSha = readCleanTreeSha(effectiveRoot, vgit);
      if (verifiedSha && treeStateOf(effectiveRoot, project, vgit) === how.stampAt) {
        const current = await storage.getItem(itemId);
        await storage.updateItem(itemId, { tests: testRecords(current?.tests).map((t: any) => (t.id === testId ? { ...t, commit: verifiedSha } : t)) });
        noteGreen(item.projectId, effectiveRoot, verifiedSha, itemId);
        try { await stampCloseGreen(itemId, effectiveRoot, verifiedSha, vgit); }
        catch (e: any) { console.error(`[validate] stampCloseGreen failed after the close: ${e?.message || e}`); }
        io.emit('items_updated');
      }
    }
    // The hub counts passes: a close on a green in hand is one (the green's source is in the payload).
    recordHubEvent({ type: 'validate.passed', projectId: item.projectId, itemId, payload: { fromStatus: item.status, toStatus: nextStatus, command: resolvedCommand, via: how.output } });
    recordHubEvent({ type: 'test.logged', projectId: item.projectId, itemId, payload: { command: resolvedCommand, status: 'PASSED', testId, via: how.output } });
    return r1.json({ status: nextStatus, message: `✅ Validation Passed (${how.how})!\n\nItem moved to ${nextStatus}.${describePush(gitResult)}${usageNote(movedUsage)}${nowOn(nextStatus)}`, output: how.output });
  };

  // ── This move's own capture (36c5ca25) ───────────────────────────────────
  // The gate just ran the verify command as its capture, green, on this very tree: running it again proves nothing new.
  // A command check on this step runs after the capture (a build, say, into ignored files the tree state cannot see): the command then runs after it, as before.
  if (endsFlow && resolvedCommand && gate?.capture && !stepHasCommandChecks(activeFlow, item.status) && !freshRootClose(item, project)) {
    // GH #312 review: a deliberate re-read (F5) - the capture's own tree read is in this epoch, and another agent may have written since.
    const own = ownCaptureGreenOf(gate.capture, resolvedCommand, effectiveRoot, project, vgit.fence);
    if (own) {
      const green = { ...(own.clean === true && typeof own.head === 'string' ? { commit: own.head } : {}), treeState: stateOfRecord(own), treeStateVersion: STATE_VERSION, commitRoot: effectiveRoot };
      return closeOnGreen(res, {
        how: "this step's suite run", output: 'Step capture', recordOutput: `Step capture: the ${item.status} capture ran this command green on this tree`, green, stampAt: stateOfRecord(own),
        note: `The step's capture ran \`${resolvedCommand}\` green on this very tree, so it was not run a second time.${passedChecks ? `\n\n${passedChecks}` : ''}`,
      });
    }
  }

  // ── Sibling propagation ───────────────────────────────────────────────────
  // 3ffc9651: what an identical sibling run in flight is keyed on, when propagation found nothing yet.
  let siblingFlightKey: string | null = null;
  // A top-level card's peers count only on the move that ends the flow (GH-271).
  // GH-291: a root card in receipts mode owes a fresh run, whatever a sibling
  // ran - closing on another card's green leaves no run to make a receipt of,
  // and the PR it closes is then certified by nobody.
  if ((item.parentId || endsFlow) && !(endsFlow && freshRootClose(item, project))) {
    const siblings = endsFlow ? await greenPeersOf(item) : await storage.listItems({ parentId: item.parentId });
    // On the move that ends the flow, check siblings that finished it with the same verifyCommand
    if (endsFlow) {
      /*
       * THE GREEN MUST BELONG TO THIS TREE (b29a8b3a). A sibling's suite ran
       * against the shared tree at some commit, and other agents may have
       * moved it since - committed OR edited - and propagating then spends a
       * stale green as proof of work never run here. SDLC.md names the
       * precondition ("same branch/workspace"); this is the first code to
       * check it.
       *
       * EVERY candidate is asked, not just the first: a stale older sibling
       * must not shadow a younger one still green at this commit.
       *
       * A refusal falls through to RUNNING the command - the whole direction.
       * A command run is cheap; a claim the tree cannot back is not.
       */
      /*
       * THE ROOT THE COMMAND RUNS IN, which is the card's effective worktree
       * (its own, else its top-level ancestor's) and otherwise projectRoot. The
       * command and the close commit resolve it the same way, so a SHA read
       * here describes the tree the suite opened. A sibling's green transfers
       * only when it resolves to this same root - one root or no claim
       * (CGLAB-366).
       */
      const gateRoot = effectiveRoot;
      const { pass, refusal: refused, treeSha, treeState } = await siblingGreenOf(item, siblings, activeFlow as TransitionFlow, project, gateRoot, resolvedCommand!, vgit);
      /*
       * GH #312 review: a deliberate re-read (F6). siblingGreenOf matched the tree as the
       * verify's memo holds it, which can be the read the request began with; another agent
       * may have written since. Before closing on another card's green, git is asked again.
       */
      const stillThere = !!pass && readCleanTreeSha(gateRoot!, vgit.fence) === treeSha && treeStateOf(gateRoot!, project, vgit.fence) === treeState;
      const refusal = pass && !stillThere ? 'the tree changed since it was matched to the sibling green' : refused;
      if (pass && stillThere) {
        const { sibling: passedSibling, test: siblingTest } = pass;
        const where = siblingTest.commit ? `\`${String(siblingTest.commit).slice(0, 12)}\`` : `\`${String(siblingTest.treeState).slice(0, 12)}\` with the same uncommitted content`;
        const inherited = { ...(siblingTest.commit ? { commit: siblingTest.commit } : {}), ...(currentTreeState(siblingTest) ? { treeState: siblingTest.treeState, treeStateVersion: STATE_VERSION } : {}), commitRoot: gateRoot };
        return closeOnGreen(res, {
          how: 'sibling propagation', output: 'Sibling propagation', recordOutput: `Sibling propagation: verified by ${passedSibling.id}`, green: inherited,
          note: `Skipped — already verified by sibling \`${passedSibling.id.slice(0, 8)}\` (${passedSibling.title}).\n**Command**: \`${resolvedCommand}\` at ${where}`,
        });
      }
      console.warn(`[VALIDATE] Sibling propagation refused for ${itemId}: ${refusal}`);
      if (treeState && gateRoot) siblingFlightKey = [item.projectId, item.parentId, gateRoot, resolvedCommand, treeState].join('\0');
    } else if (item.parentId && !isFinalStep && !resolvedCommand) {
      // "A sibling is further along" runs nothing, so it may only carry a step
      // that needs no command. On a boundary step mid-flow the project's
      // command is required, and it runs (CGLAB-378 review). A command the
      // caller handed can only add a check, so it runs too (CGLAB-418).
      const passedSibling = siblings.find(s => {
        if (s.id === item.id) return false;
        if (s.status === Status.DONE) return true;
        const sibStep = findCurrentFlowStep(sorted, s.status);
        return sibStep !== undefined && sibStep.index > currentFlowStep.index;
      });
      if (passedSibling) {
        // CGLAB-418: the step's own checks ran and passed; nothing is skipped.
        const ahead = `A sibling, \`${passedSibling.id.slice(0, 8)}\` (${passedSibling.title}), is already further along.`;
        const sibComment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation PASSED (sibling propagation)\n\n**Step**: ${item.status} → ${nextStatus}\n${ahead}${passedChecks ? `\n\n${passedChecks}` : ''}`, timestamp: new Date() };
        const left = await commitOnLeave(res);
        if (left.refused) return;
        res = left.res;
        const moveUsage = await prepareMoveUsage(itemId, item.status, nextStatus, activeFlow);
        const updated = await saveMove(itemId, item, { status: nextStatus, stepRecords: withExitRecord(), comments: [...(item.comments || []), sibComment], ...(isExitStep ? { failureCount: 0 } : {}) } as any, moveUsage);
        if (!updated) return res.status(409).json(movedMeanwhile(itemId, item.status));
        movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, nextStatus, activeFlow, moveUsage);
        // Sibling propagation moves the item into a working step exactly like
        // a verify does. It is the same transition; only the reason differs.
        await ensureWorktreeForItem(updated, true);
        io.emit('items_updated');
        if (updated.parentId) await syncParentStatus(updated.parentId, { released: await landedFinished(updated) });
        const leave = await nextLeaveNote(itemId);
        return res.json({ status: nextStatus, message: `✅ Validation Passed!\n\nItem moved to ${nextStatus}. ${ahead}${mandatoryInstructions}${leave.text}${usageNote(movedUsage)}${nowOn(nextStatus)}`, output: 'Sibling propagation', ...leave.field });
      }
    }
  }

  // ── A green of this tree on record (ef1342b8) ────────────────────────────
  // Same conditions as closing on this move's capture: the move that ends the flow, no command check after the gate.
  // A capture of this move that ran and was NOT green is never outvoted by an older green (as stampCloseGreen refuses).
  const gateRanRed = !!gate?.capture && gate.capture.kind === 'capture' && !gate.capture.reusedFrom && !capturedGreen(gate.capture);
  if (endsFlow && resolvedCommand && !gateRanRed && !stepHasCommandChecks(activeFlow, item.status) && !freshRootClose(item, project)) {
    const onRecord = await closeGreenOnRecord(item, project, effectiveRoot, resolvedCommand, vgit);
    // The state it matched, still the tree's: a tree that moved since runs the command.
    // GH #312: a deliberate re-read (F3) - an edit landing during closeGreenOnRecord's awaits must be seen.
    if (onRecord && treeStateOf(effectiveRoot!, project, vgit.fence) === onRecord.state) {
      const from = onRecord.green.reusedFrom ?? {};
      const source = `${from.itemId === itemId ? 'this card' : `card \`${String(from.itemId ?? '').slice(0, 8)}\``}${from.step ? ` at ${from.step}` : ''}${from.at ? ` (${from.at})` : ''}`;
      // The tree that closes: on a docs-only change, not the content the green ran on.
      const green = { ...(onRecord.sha ? { commit: onRecord.sha } : {}), treeState: onRecord.state, treeStateVersion: STATE_VERSION, commitRoot: effectiveRoot };
      return closeOnGreen(res, {
        how: 'a green of this tree on record', output: 'Green on record', recordOutput: `Green on record: ${source} ran this command green on this tree's content`, green, stampAt: onRecord.state,
        note: `\`${resolvedCommand}\` already ran green on this tree's content (${source}), so it was not run again.${passedChecks ? `\n\n${passedChecks}` : ''}`,
      });
    }
  }

  // No command on an intermediate step — advance directly without running anything.
  if (!resolvedCommand) {
    const exitNote = exitCriteria ? `\n**Exit criteria acknowledged**: ${exitCriteria}` : '';
    const comment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation PASSED\n\n**Step**: ${item.status} → ${nextStatus}${exitNote}${passedChecks ? `\n\n${passedChecks}` : ''}`, timestamp: new Date() };
    const left = await commitOnLeave(res);
    if (left.refused) return;
    res = left.res;
    const moveUsage = await prepareMoveUsage(itemId, item.status, nextStatus, activeFlow);
    const updated = await saveMove(itemId, item, { status: nextStatus, stepRecords: withExitRecord(), comments: [...(item.comments || []), comment] } as any, moveUsage);
    if (!updated) return res.status(409).json(movedMeanwhile(itemId, item.status));
    movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, nextStatus, activeFlow, moveUsage);
    await ensureWorktreeForItem(updated, true);
    io.emit('items_updated');
    if (updated.parentId) await syncParentStatus(updated.parentId, { released: await landedFinished(updated) });
    const leave = await nextLeaveNote(itemId);
    return res.json({ status: nextStatus, message: `✅ Validation Passed!\n\nItem moved to ${nextStatus}.${mandatoryInstructions}${leave.text}${usageNote(movedUsage)}${nowOn(nextStatus)}`, ...leave.field });
  }

  // See above: declining beats committing somewhere plausible.
  const projectRoot = (project as any)?.projectRoot;
  // The tree the command runs in AND the close commit lands in: the card's
  // effective worktree, else projectRoot. One root, so a green is recorded
  // against the tree it actually tested. It used to be projectRoot always,
  // which validated somebody else's checkout for any card with a worktree
  // (CGLAB-366).
  const runRoot: string | undefined = effectiveRoot ?? projectRoot;
  // A worktree deleted by hand used to surface as `spawn /bin/sh ENOENT`,
  // blaming the shell. Name the actual problem, and run nothing.
  if (runRoot && !fs.existsSync(runRoot)) {
    return res.status(409).json({
      error: `The tree this card is verified in, ${runRoot}, no longer exists - its worktree was removed. `
        + 'Recreate it with `agenfk worktree create <top-level item id>`, or clear the stale link with '
        + '`agenfk worktree prune`. Nothing was run.',
    });
  }

  // Runs the command and applies the pass/fail side effects, reporting through
  // `res2` — the real HTTP response on the sync path, or a recorder that
  // captures the outcome into a ValidateRun on the async path.
  const runCommandAndFinalize = async (res2: any, run?: ValidateRun) => {
  // Read once, so the cap reported in the failure message is the cap that was
  // actually enforced even if the environment moves underneath us.
  const maxMs = verifyMaxMs();
  // Opened BEFORE the spawn, so the command's output can be streamed straight to
  // disk. The whole stream is never held in memory (BUG 24c679df); the id has to
  // be minted here rather than after the run for the same reason. Keyed by the
  // id AS STORED, so the value reaching mkdir / open / unlink is one the server
  // minted and an id that does not exist cannot create a directory at all.
  const testId = uuidv4();
  const storedItem = await storage.getItem(itemId);
  const logHandle = storedItem ? openValidationLog(storedItem.id, testId) : null;
  const capture = createOutputCapture({ fd: logHandle?.fd ?? null });
  // f8d0a752: a suite-run slot before the tree is read, so the state recorded is the one the command runs on.
  const releaseSlot = await acquireSuiteRun(item.projectId, (w, line) => {
    capture.note(line);
    if (run) appendRunOutput(run, line);
    setRunPhase(run, { state: 'queued', ahead: w.ahead });
  }, item.id);
  setRunPhase(run, { state: 'running', kind: 'whole' });

  // The commit and the working-tree state the command actually ran against,
  // captured BEFORE the spawn. A long run during which another agent commits
  // OR stages work must not let this green be recorded against a tree it never
  // saw. The command and the close commit share runRoot, so it is the root to
  // record against.
  const gateRoot = runRoot ?? null;
  const headBeforeRun = gateRoot ? readHead(gateRoot, gitRun) : null;
  const statusBeforeRun = gateRoot ? readTreeStatus(gateRoot, gitRun) : null;
  // The receipt (RFC-002) stamps THIS run, so it needs the wall-clock window it ran in.
  const startedAt = new Date().toISOString();
  // 3ffc9651: and every file's content, so a green on a DIRTY tree can be tied to a state too.
  const filesBeforeRun = gateRoot && endsFlow ? treeFiles(gateRoot, reportOwnedOf(gateRoot, project)) : null;
  // 19e660ac: and what lies beside a subdirectory root, which the stamped state folds in.
  const outsideBeforeRun = gateRoot && endsFlow ? outsideContent(gateRoot) : null;

  // try/finally around the spawn, not just the awaited result: spawn() throws
  // SYNCHRONOUSLY on a bad argument (a NUL byte in the command, a non-string
  // cwd from a hand-edited project record). Without this the promise rejects
  // with the log fd still open, and that is one leaked descriptor per
  // occurrence with no recovery short of a restart. capture.end() is idempotent
  // and owns the close.
  let settledCapture: CapturedOutput | null = null;
  // SX-3 / GH-438: in the Airlock sandbox when project testReport.sandbox is enabled,
  // or when an Airlock sandbox touched this card's tree and the policy enforces.
  const forceSandbox = effectiveTestReportOf(project)?.sandbox === true;
  const airlockRun = await airlockCommandFor(airlockRunDeps, itemId, resolvedCommand, runRoot ?? process.cwd(), {
    forceSandbox,
    projectId: item.projectId,
  });
  if (airlockRun.sandboxed) {
    capture.note(forceSandbox
      ? '[agenfk] Project testReport.sandbox is enabled, so this command runs in the Airlock sandbox (agenfk airlock exec).\n'
      : '[agenfk] An Airlock sandbox touched this card, so this command runs in the Airlock sandbox (agenfk airlock exec).\n');
  }
  const { captured, code, timedOut, signal, spawnError } = await (async () => {
   try {
    return await new Promise<{
      captured: CapturedOutput; code: number | null; timedOut?: boolean; signal?: NodeJS.Signals | null; spawnError?: string;
    }>((resolve) => {
    // A sandboxed run is a process group of its own, so a timeout's group kill takes all of it (SX-3 review).
    // GH #312: the command may write the tree - its start and its exit end every verify memo's epoch.
    const child = spawn(airlockRun.command, {
      shell: true, cwd: runRoot, env: { ...process.env, FORCE_COLOR: '1' }, windowsHide: true,
      ...(airlockRun.sandboxed && process.platform !== 'win32' ? { detached: true } : {}),
    });
    noteChildProcess(child);
    let killed = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    // Exactly one resolution, whichever signal arrives first.
    const finish = (c: number | null, sig?: NodeJS.Signals | null, spawnErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      if (grace) clearTimeout(grace);
      settledCapture = capture.end();
      resolve({ captured: settledCapture, code: killed ? 124 : c, timedOut: killed, signal: sig, spawnError: spawnErr });
    };
    // Hard runtime cap: without it a hung verifyCommand (e.g. a test suite
    // waiting on stdin) would leave an async run 'running' forever, and the
    // 409 guard would lock the item's verify verb until a server restart.
    const killer = setTimeout(() => {
      killed = true;
      capture.note(`\n[agenfk] verifyCommand exceeded the ${Math.round(maxMs / 60000)}min cap (AGENFK_VERIFY_MAX_MS) and was killed.\n`);
      // On Windows the whole tree (taskkill /T, #208); elsewhere this command is
      // no group leader, so it is the shell, as before.
      killProcessTree(child);
      // SIGKILL reaches the SHELL only. Grandchildren — vitest workers, npm
      // lifecycle scripts — survive it and hold the inherited stdio pipes open,
      // and 'close' waits for those pipes. Resolving only on 'close' meant the
      // cap did not bound the run at all: the promise settled whenever an
      // orphan happened to exit, the run stayed 'running' and
      // activeValidateRunByItem stayed held, so every later verify on the item
      // got VALIDATE_RUN_ACTIVE — the exact lock this cap exists to prevent.
      // Once 'exit' has fired the process is gone; give stdio a moment to drain,
      // then answer.
      grace = setTimeout(() => finish(124), KILL_GRACE_MS);
      if (typeof grace.unref === 'function') grace.unref();
    }, maxMs);
    if (typeof killer.unref === 'function') killer.unref();
    // Live output for run followers is the capture's bounded head, so a verbose
    // command can't pin hundreds of MB in the run map — and now cannot pin them
    // anywhere else either. The full output is on disk, not in this process.
    // What the run already streamed (a capture's output, 9569b4d7) stays in front: followers read by offset.
    const runBase = run?.output ?? '';
    // 08f40965: and pushed, like appendRunOutput does - the header's list shows each run's last line.
    const onData = (d: Buffer) => { capture.write(d); if (run) { run.output = runBase + capture.live(); run.tail = ((run.tail ?? '') + d.toString()).slice(-RUN_TAIL_BYTES); notifyVerifyRuns(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (c, sig) => { if (killed) finish(124, sig); });
    child.on('close', (c, sig) => finish(c, sig));
    // Keep whatever the command already printed — discarding it loses the only
    // evidence of why the spawn failed.
    child.on('error', (err) => finish(1, null, err.message));
    });
   } finally {
     if (!settledCapture) capture.end();
     releaseSlot();
   }
  })();

  const logPath = closeValidationLog(logHandle);
  const finishedAt = new Date().toISOString();
  const logVanished = !!logHandle && logPath === null;
  const preview = buildOutputPreview(captured, logPath, logVanished);
  const passed = code === 0 && !timedOut;
  const exitNote = exitCriteria ? `\n**Exit criteria**: ${exitCriteria}` : '';

  // The command may have run for a long time — re-read the item so we merge
  // comments added meanwhile instead of clobbering them, and refuse to apply a
  // transition computed from a flow position the item no longer occupies
  // (e.g. someone rolled it back mid-run).
  const freshItem = await storage.getItem(itemId);
  if (!freshItem) {
    return res2.status(404).json({ status: item.status, message: `❌ Item was deleted while the validation command ran.`, output: preview });
  }
  if (freshItem.status !== item.status) {
    const staleComment = { id: uuidv4(), author: 'ValidateTool', content: `### Validation ${passed ? 'PASSED' : 'FAILED'} (not applied)\n\nItem moved ${item.status} → ${freshItem.status} while the command ran; the computed transition is stale and was NOT applied. Re-run verify from the current step.\n**Command**: \`${resolvedCommand}\`\n\n**Output**:\n\`\`\`\n${preview}\n\`\`\``, timestamp: new Date() };
    await storage.updateItem(itemId, { comments: [...(freshItem.comments || []), staleComment] });
    io.emit('items_updated');
    return res2.status(409).json({ status: freshItem.status, message: `⚠️ Validation ${passed ? 'passed' : 'failed'}, but the item changed step (${item.status} → ${freshItem.status}) while the command ran — no transition applied. Re-run verify from the current step.${nowOn(freshItem.status)}`, output: preview });
  }
  Object.assign(item, freshItem);

  const comments = [...(item.comments || []), {
    id: uuidv4(),
    author: 'ValidateTool',
    content: `### Validation ${passed ? 'PASSED' : 'FAILED'}\n\n**Step**: ${passed ? `${item.status} → ${nextStatus}` : `${item.status} (advance refused — the card stays here)`}${exitNote}${passedChecks ? `\n\n${passedChecks}` : ''}\n**Command**: \`${resolvedCommand}\`\n\n**Output**:\n\`\`\`\n${preview}\n\`\`\``,
    timestamp: new Date(),
  }];

    if (passed) {
      // Work under the card may have appeared or reopened while the command ran: ask again.
      if ((await checkClose(res2)).refused) return;
      const left = await commitOnLeave(res2);
      if (left.refused) return;
      res2 = left.res;
      const updates: any = { status: nextStatus, comments, stepRecords: withExitRecord() };
      /*
       * The flow's OWN exit step is rarely named DONE, so the storage clear
       * keyed on the literal word misses every custom flow - leaving the count
       * at three forever on a card that finished, breaker open with no route
       * to reset it (review finding on CGLAB-202). Here the flow is resolved,
       * so the clear can be about landing on the FINAL step, not a name.
       */
      if (isExitStep) updates.failureCount = 0;
      if (endsFlow) {
        // The commit is attached AFTER the close commit below - the state a
        // later card inherits is the one the sibling LEFT BEHIND, not the one
        // it started from.
        updates.tests = [...testRecords(item.tests), { id: testId, command: resolvedCommand, output: preview, status: 'PASSED', executedAt: new Date() }];
      }
      const moveUsage = await prepareMoveUsage(itemId, item.status, nextStatus, activeFlow);
      const updated = await saveMove(itemId, item, updates, moveUsage);
      if (!updated) return res2.status(409).json(movedMeanwhile(itemId, item.status));
      io.emit('items_updated');
      // Before the roll-up: the child's move is recorded ahead of the parent's.
      movedUsage = recordMoveEvents({ id: itemId, projectId: item.projectId, type: item.type }, item.status, nextStatus, activeFlow, moveUsage);
      if (updated.parentId) await syncParentStatus(updated.parentId, { released: await landedFinished(updated) });
      // HEAD just before our own close commit. If it moved during the run,
      // another agent landed work this green never covered, so no commit is
      // recorded and no card may inherit it.
      const preCommitSha = endsFlow && gateRoot ? readHead(gateRoot, gitRun) : null;
      const preCommitStatus = endsFlow && gateRoot ? readTreeStatus(gateRoot, gitRun) : null;
      /*
       * THE GUARD ITSELF: HEAD did not move and nothing was staged while the
       * command ran. Pulled out of the `if` below so the receipt path can ask
       * the same question from outside it - a run whose tree moved under it is
       * the one case that must NOT leave a receipt. A staged edit during the run
       * would be swept into OUR close commit, stamping this green on content it
       * never ran against; HEAD does not see that, the porcelain does.
       */
      const treeStoodStill = preCommitSha === headBeforeRun && preCommitStatus === statusBeforeRun;
      let gitResult: AutoGitCommitResult | undefined;
      if (endsFlow && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
        // Advisory: a git-commit failure must not report a PASSED validation
        // (whose transition already landed) as failed to the run follower. The
        // catch is belt-and-braces — autoGitCommit resolves rather than throws,
        // reporting a refusal as outcome 'failed' — but exec's callback is not
        // the only way this can go wrong, and the transition must survive all
        // of them. The outcome is KEPT, not discarded: it is what the response
        // reports, so the agent learns the commit declined or failed.
        try { gitResult = await autoGitCommit(updated, projectRoot); }
        catch (e: any) { console.error(`[validate] autoGitCommit failed after DONE: ${e?.message || e}`); }
      }
      /*
       * Record WHERE this green was earned (b29a8b3a), now that the close
       * commit has moved HEAD. Two guards, both fail closed:
       *  - the run must not have outlived the tree it started on; and
       *  - the tree must be CLEAN, because uncommitted work is content the
       *    green never saw (see readCleanTreeSha).
       * Where either fails, the record carries no commit and no card inherits
       * this green - the honest direction is a command run, not a claim.
       */
      if (endsFlow && gateRoot && treeStoodStill) {
        const verifiedSha = readCleanTreeSha(gateRoot, gitRun);
        /*
         * 3ffc9651: the STATE this green speaks for, dirty tree or not - every
         * file's content, which must be what the run
         * started on (the close commits files, it does not change them). A
         * sibling reading the same state propagates it.
         */
        const filesNow = filesBeforeRun ? treeFiles(gateRoot, reportOwnedOf(gateRoot, project)) : null;
        const outsideNow = filesNow ? outsideContent(gateRoot) : null;
        const treeState = filesNow && filesBeforeRun && filesNow.shareable && filesNow.hash === filesBeforeRun.hash && outsideNow === outsideBeforeRun
          ? sharedState(filesNow.hash, outsideNow) : null;
        if (verifiedSha || treeState) {
          const current = await storage.getItem(itemId);
          const tests = testRecords(current?.tests).map((t: any) =>
            t.id === testId ? { ...t, ...(verifiedSha ? { commit: verifiedSha } : {}), ...(treeState ? { treeState, treeStateVersion: STATE_VERSION } : {}), commitRoot: gateRoot } : t,
          );
          await storage.updateItem(itemId, { tests });
          io.emit('items_updated');
        }
        if (verifiedSha) {
          noteGreen(item.projectId, gateRoot, verifiedSha, itemId);
          // e99b5015: and its per-test capture, so the next card's baseline runs nothing.
          try { await stampCloseGreen(itemId, gateRoot, verifiedSha); }
          catch (e: any) { console.error(`[validate] stampCloseGreen failed after DONE: ${e?.message || e}`); }
          io.emit('items_updated');
        }
        /*
         * RFC-002: in receipts mode the run that closed a ROOT card IS the
         * receipt — a record of this command, this tree and this card that a CI
         * job and another clone can honour without asking us anything. It is
         * made only of a run that really certified the tree it closes on: the
         * guards above (HEAD and the porcelain unmoved during the run) and, on
         * top of them, a clean commit after the close commit and files that did
         * not change while the command ran. Where any of them fails there is no
         * receipt, and the card is told why in one sentence. A failed run never
         * gets here at all, so it leaves no receipt and no such comment.
         */
        if (endsFlow && freshRootClose(item, project)) {
          // The receipt's own guard is the CONTENT the run tested: every file the
          // same at the end as at the start. Deliberately not the stricter shared
          // -state test above: a dirty tree can still be certified by a run that
          // left it as it found it, and a tree the run moved cannot be certified
          // whatever else did or did not move with it.
          //
          // And the content BESIDE the project, for a project in a subdirectory:
          // the receipt names the whole repository's tree, so a change there that
          // landed during the close (a pre-commit hook staging a sibling package)
          // is content no run tested (Codex review of RFC-002).
          const besideUnchanged = outsideNow !== null && outsideNow === outsideBeforeRun;
          if (verifiedSha && filesNow && filesBeforeRun && filesNow.hash === filesBeforeRun.hash && besideUnchanged) {
            try {
              const actor = resolveActor(gateRoot);
              let gitTree: string | null = null;
              try { gitTree = gitRun.run(['-C', gateRoot, 'rev-parse', `${verifiedSha}^{tree}`]).trim() || null; } catch { /* absent rather than wrong */ }
              const receipt = verificationReceiptOf({
                item: updated, project, itemId, testId, command: resolvedCommand!,
                startedAt, finishedAt, logPath, commit: verifiedSha, gitTree, treeState,
                actor,
              });
              // Re-read: the tests and comments written above this function's close
              // must survive the receipt that follows them.
              const current = await storage.getItem(itemId);
              await storage.updateItem(itemId, { verificationReceipts: [...(((current as any)?.verificationReceipts) ?? []), receipt] } as any);
              io.emit('items_updated');
              // RFC-002: try to hand it to the hub now, while the close that made
              // it is still this request. Not awaited — a hub that is down must
              // not delay the close's reply by a timeout — and its errors are
              // swallowed here because the receipt stays `pending` on the card
              // either way, so the hub loop's next tick will try again. With no hub
              // configured there is nobody to ask, and nothing is attempted.
              if (hubClient.hubConfig) {
                void publishPendingReceipts({
                  storage: storage as SQLiteStorageProvider,
                  hubConfig: hubClient.hubConfig,
                  fetchImpl: hubFetch,
                }).catch(e => console.error('[HUB_RECEIPTS]', e?.message || e));
              }
            } catch (e: any) {
              console.error(`[validate] verification receipt failed for ${itemId}: ${e?.message || e}`);
            }
          } else if (verifiedSha && !besideUnchanged && filesNow && filesBeforeRun && filesNow.hash === filesBeforeRun.hash) {
            await noteNoReceipt(itemId, 'content beside the project changed during the close, so the commit holds files the run never tested');
          } else if (verifiedSha) {
            await noteNoReceipt(itemId, 'the tree changed while the verify command ran, so the run did not certify the tree the card closed on');
          } else {
            await noteNoReceipt(itemId, 'the tree was not clean after the close commit, so there is no commit for this run to certify');
          }
        }
      }
      // The guard itself failed: HEAD or the staged files moved during the run, so
      // the block above - which records the green against a tree it cannot prove -
      // never ran, and neither did the receipt. A root card in receipts mode is
      // still told so, once.
      if (endsFlow && freshRootClose(item, project) && !treeStoodStill) {
        await noteNoReceipt(itemId, 'HEAD or the staged files changed while the verify command ran, so the run did not certify the tree the card closed on');
      }
      recordHubEvent({
      type: 'validate.passed',
      projectId: item.projectId,
      itemId,
      payload: { fromStatus: item.status, toStatus: nextStatus, command: resolvedCommand },
    });
    recordHubEvent({
      type: 'test.logged',
      projectId: item.projectId,
      itemId,
      payload: { command: resolvedCommand, status: 'PASSED', testId },
    });
    const leave = await nextLeaveNote(itemId);
    return res2.json({ status: nextStatus, message: `✅ Validation Passed!\n\nCommand: \`${resolvedCommand}\`\nItem moved to ${nextStatus}.${mandatoryInstructions}${describePush(gitResult)}${leave.text}${usageNote(movedUsage)}${nowOn(nextStatus)}`, output: preview, ...leave.field });
  } else {
    const updates: any = { status: failureStatus, comments };
    // Same positional predicate as the PASSED record above: a red final gate on
    // a flow whose exit step is not named DONE must still leave a FAILED record.
    if (endsFlow) {
      updates.tests = [...testRecords(item.tests), { id: testId, command: resolvedCommand, output: preview, status: 'FAILED', executedAt: new Date() }];
    }
    await storage.updateItem(itemId, updates);
    io.emit('items_updated');
    recordHubEvent({
      type: 'validate.failed',
      projectId: item.projectId,
      itemId,
      payload: { fromStatus: item.status, stayedOn: failureStatus, command: resolvedCommand },
    });
    recordHubEvent({
      type: 'test.logged',
      projectId: item.projectId,
      itemId,
      payload: { command: resolvedCommand, status: 'FAILED', testId },
    });
    return res2.status(422).json({
      status: failureStatus,
      // The outcome first, then the tail, then where the whole thing is. The
      // exit code used to be computed and thrown away, so a red suite, a
      // cap-kill and a command that never started were indistinguishable
      // (BUG b233143b).
      message: `❌ Validation Failed!\n\nCommand: \`${resolvedCommand}\`\nRoot: \`${runRoot}\`\nResult: ${describeExit({ code, timedOut, signal, spawnError }, maxMs)}${timedOut || spawnError ? '' : notFoundNote(code, resolvedCommand, runRoot)}\n\nOutput: ${formatBytes(captured.totalBytes)}\n\nLast ${FAILURE_TAIL_LINES} lines of output:\n${tailLines(captured.tail, FAILURE_TAIL_LINES)}\n\n${describeLog(captured, logPath, logVanished)}${staysOn(failureStatus)}`,
      output: preview,
    });
  }
  }; // end runCommandAndFinalize

  /*
   * 3ffc9651: SINGLE-FLIGHT for the final verify among siblings. Siblings
   * closing at once, in one tree at one state, each ran the command: nothing
   * was DONE yet for propagation to find. The first to get here runs it; a
   * sibling arriving meanwhile waits for that run to finish (its close commit
   * and stamp included), then decides again from the top with the step's
   * checks already judged - it propagates the green if the state still
   * matches, and runs its own otherwise, never waiting a second time.
   */
  const runOrJoin = async (res2: any, run: ValidateRun | undefined, bare: any): Promise<unknown> => {
    const key = siblingFlightKey;
    if (!key) return runCommandAndFinalize(res2, run);
    const theirs = finalVerifiesInFlight.get(key);
    if (theirs && !opts?.joined) {
      // beae41a0: through appendRunOutput, so the line reaches the board's list, and said as a phase.
      if (run) appendRunOutput(run, '[agenfk] a sibling is running the same command on this same tree state: waiting for its result\n');
      setRunPhase(run, { state: 'waiting', on: 'sibling' });
      await theirs;
      // Its evidence is already on the card: the first pass recorded it.
      return handleValidateProgress(itemId, command, bare, undefined, undefined, { ...opts, gate, run, joined: true });
    }
    const mine = runCommandAndFinalize(res2, run);
    const settled = mine.then(() => undefined, () => undefined);
    finalVerifiesInFlight.set(key, settled);
    try { return await mine; }
    finally { if (finalVerifiesInFlight.get(key) === settled) finalVerifiesInFlight.delete(key); }
  };

  if (asyncRun) {
    const run = asyncRun;
    const runId = run.runId;
    // Answer immediately — the client follows the run instead of holding this
    // request open for the command's whole lifetime.
    bareRes.status(202).json({
      runId,
      command: resolvedCommand,
      message: `⏳ Validation running in background (run ${runId.slice(0, 8)}…). Follow with GET /items/validate-runs/${runId}.`,
    });
    markRunStarted(run, item.status, item);
    const recorder = await withReviewBrief(runRecorder(run), itemId, { done: () => !!run.finishedAt });
    void runOrJoin(commandNote ? withNote(recorder, commandNote) : recorder, run, recorder)
      .catch((err: any) => {
        run.status = 'failed';
        run.message = `Internal error during background validation: ${err?.message || err}`;
        run.finishedAt = new Date();
      })
      .finally(() => {
        if (activeValidateRunByItem.get(itemId) === runId) activeValidateRunByItem.delete(itemId);
        io.emit('items_updated');
        notifyVerifyRuns();
      });
    return;
  }

  // `opts.run`: the background run a slow gate already answered 202 for, so
  // the command's output still streams to whoever follows it.
  return runOrJoin(res, opts?.run, bareRes);
}

/** Final verifies running now, by project, parent, tree, command and state: see runOrJoin. */
const finalVerifiesInFlight = new Map<string, Promise<void>>();

// Live status/output of a background validate run. Registered before use in
// the CLI follow loop; unknown ids 404 (a restarted server forgets runs — the
// outcome itself is persisted on the item regardless).
app.get("/items/validate-runs/:runId", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: validate-runs endpoint requires internal token." });
  }
  const run = validateRuns.get(req.params.runId);
  const notFound = () => res.status(404).json({ error: 'RUN_NOT_FOUND', message: 'Unknown or expired validation run. If the server restarted, check the item\'s comments — the outcome is persisted there.' });
  if (!run) return notFound();
  return res.json(run);
}));

/**
 * Give an item its own worktree as it enters a working step (CGLAB-166).
 *
 * Opt-in per project: creating directories on someone's disk because they
 * advanced a card is not a reasonable default. Never throws — the transition
 * is the user's intent and the worktree is a convenience on top of it, so a
 * broken git setup must not block the workflow.
 */
/**
 * Is this an item that should get its own worktree?
 *
 * Exported because the rule is the interesting part and it disagreed with
 * `agenfk branch create`, which refuses children outright while this path
 * happily made worktrees for them — and for EPICs.
 *
 * An EPIC is a container with no code of its own: a checkout for it is a full
 * copy of the repository that nobody will ever type in, and one per epic is
 * how ~/.agenfk-worktrees grows without anybody noticing. A child shares its
 * parent's branch by design, which is exactly why the CLI refuses it.
 */
export function shouldAutoWorktree(item: any): boolean {
  if (!item?.projectId || item.worktreePath || item.worktreeChoice) return false;
  if (item.type === 'EPIC') return false;
  if (item.parentId) return false;
  return true;
}

/**
 * Say on the ITEM that the worktree could not be made.
 *
 * The agent receives a 200 whatever happens here, so without a mark it assumes
 * it has a worktree and edits the MAIN tree — the precise collision this
 * feature exists to prevent. A console warning is somewhere the agent never
 * looks; a comment on the item is somewhere it already reads.
 */
export async function noteOnItem(itemId: string, content: string): Promise<void> {
  try {
    const item: any = await storage.getItem(itemId);
    if (!item) return;
    /*
     * `content` and `timestamp`, which is what CommentRecord declares and what
     * CardDetailModal renders.
     *
     * This function exists because the worktree-failure note did NOT use them:
     * it wrote `text` and `createdAt`, so the comment arrived with an empty
     * body and the modal drew a blank. The docblock above says "somewhere it
     * already reads" and that was true - the comment was there, saying nothing.
     * Nothing failed: the write succeeded, the record was stored, and the one
     * channel warning an agent that it has no worktree and is about to collide
     * with whatever else is using the tree was silent.
     *
     * One writer now, so the next note cannot pick the wrong pair of names.
     */
    const comment = {
      id: crypto.randomUUID(),
      author: 'agenfk',
      content,
      timestamp: new Date(),
    };
    await storage.updateItem(itemId, { comments: [...(item.comments || []), comment] } as any);
  } catch (e: any) {
    // The comment is the signal; failing to write it must not also take down
    // the request that was only trying to be helpful.
    console.warn(`[WORKTREE] could not record a note on ${itemId}:`, e?.message);
  }
}

export async function noteWorktreeFailure(itemId: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[WORKTREE] auto-create failed for ${itemId}:`, message);
  await noteOnItem(
    itemId,
    `Worktree could not be created automatically: ${message}\n\n` +
    `This item has NO worktree of its own, so work on it happens in the main ` +
    `checkout. Create one with \`agenfk branch create ${itemId}\` before editing, ` +
    `or expect to collide with whatever else is using that tree.`,
  );
}

/**
 * `refs/remotes/origin/<branch>` when the repository has it, otherwise nothing.
 *
 * Cheap and total: a repo with no origin, no such branch, or no git at all
 * answers "no start point", which is the behaviour that existed before.
 */
function remoteRefFor(repoRoot: string, branchName: string): string | undefined {
  const ref = `refs/remotes/origin/${branchName}`;
  try {
    execFileSync('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    return ref;
  } catch {
    return undefined;
  }
}

/**
 * Start a worktree's dependency install in the BACKGROUND (712a4752).
 *
 * Orca runs `scripts.setup` in every new worktree and pays the install, and we
 * do the same - but NOT inside the status transition that created the worktree.
 * A dependency install takes minutes, and blocking the event loop for it would
 * make the server serve nothing else: the same rule that runs `verify` behind a
 * 202. So it is fire-and-forget, and the outcome is posted on the card when it
 * lands, which is where an agent already looks.
 *
 * DETACHED, so the command is its own process-group leader: the shell is the
 * direct child, and a compound setup (a bootstrap script plus the package
 * manager, exactly what Orca's `scripts.setup` is) would otherwise survive the
 * timeout in its children while the card says the install failed. The kill
 * targets the group. Not on Windows: there detached means DETACHED_PROCESS,
 * which voids CREATE_NO_WINDOW and gives the install's console grandchildren
 * visible windows (GH #200); the kill falls back to the shell itself.
 */
function startWorktreeSetup(item: any, decision: SetupDecision, worktreePath: string): void {
  if (!decision.command) {
    if (!decision.ready) void noteOnItem(item.id, decision.notice);
    return;
  }
  // SX-3: a covered card's setup script runs in the Airlock sandbox (it is the repository's own code).
  void airlockCommandFor(airlockRunDeps, item.id, decision.command, worktreePath).then(
    (run) => runWorktreeSetup(item, decision, worktreePath, run.command),
    (e) => void noteOnItem(item.id, applySetupResult(decision, { ok: false, output: String(e?.message ?? e), timedOut: false }).notice),
  );
}

function runWorktreeSetup(item: any, decision: SetupDecision, worktreePath: string, commandLine: string): void {
  // GH #312: a setup command writes a tree a verify may be reading.
  const child = spawn(commandLine, {
    shell: true,
    cwd: worktreePath,
    detached: process.platform !== 'win32',
    env: { ...process.env, FORCE_COLOR: '0' },
    windowsHide: true,
  });
  noteChildProcess(child);
  let output = '';
  let timedOut = false;
  // A ROLLING TAIL, not a head. The diagnosis is at the END of an install log,
  // and the notice quotes the tail - a head buffer would throw away exactly
  // the part it shows. Bounded, so a verbose install cannot pin memory.
  const collect = (d: Buffer): void => {
    output += d.toString();
    if (output.length > 16_000) output = output.slice(-16_000);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  // A stream error with no listener is an uncaught exception in a long-lived
  // server; the close handler still reports the outcome.
  child.stdout?.on('error', () => { /* reported by the run's close */ });
  child.stderr?.on('error', () => { /* reported by the run's close */ });
  const killer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child);
  }, SETUP_TIMEOUT_MS);
  if (typeof killer.unref === 'function') killer.unref();
  let settled = false;
  const settle = (result: SetupRun): void => {
    // `error` and `close` both fire on a failed spawn; one note per attempt.
    if (settled) return;
    settled = true;
    clearTimeout(killer);
    void noteOnItem(item.id, applySetupResult(decision, result).notice);
  };
  child.on('error', err => settle({ ok: false, output: `${output}${err.message}`, timedOut: false }));
  child.on('close', code => settle({ ok: code === 0 && !timedOut, output, timedOut }));
}

async function ensureWorktreeForItem(item: any, allowSetup = false): Promise<void> {
  if (!shouldAutoWorktree(item)) return;
  const project: any = await storage.getProject(item.projectId);
  if (!project?.autoWorktree || !project.projectRoot) return;

  const branchName = item.branchName || buildBranchName(item.type, item.title);
  try {
    const result = createWorktree({
      repoRoot: project.projectRoot,
      root: defaultWorktreeRoot(),
      branchName,
      gitEnv: await gitEnvForCard(item.id),
      /*
       * If origin already has this branch, start there rather than at local
       * HEAD. Raised by review against the PR import: a card whose branch
       * exists on the remote but not locally got a directory named after that
       * branch holding local main instead — so this route would quietly undo
       * the import's own care a status change later. The rule is general
       * enough to belong here rather than only on that one path: a branch name
       * the remote already knows means the remote's commits.
       */
      startPoint: remoteRefFor(project.projectRoot, branchName),
      setupCommand: project.setupCommand,
    });
    await storage.updateItem(item.id, { worktreePath: result.path, branchName } as any);
    /*
     * The setup notice goes on the CARD, next to the failure notice, and for
     * the same reason (CGLAB-203): this path runs with nobody watching, so a
     * decision returned to a caller that is a status-change handler is a
     * decision nobody reads. An agent starting work in a worktree with no
     * dependencies fails on an import and goes looking at its own change,
     * which is the wrong afternoon.
     *
     * Only when it is NOT ready. A worktree that needs nothing is the common
     * case, and a comment saying so on every transition is noise that teaches
     * people to skim the comments where the real warnings live.
     */
    if (allowSetup && result.created) {
      // The CALLER started this worktree on a token-gated path; running an
      // arbitrary project shell string is at least as privileged as
      // `verifyCommand`, which refuses without one. `created` because an
      // ADOPTED worktree is never re-installed - the plan says so, and this
      // must agree with it.
      startWorktreeSetup(item, result.setup, result.path);
    } else if (!result.setup.ready) {
      await noteOnItem(item.id, result.setup.notice);
    }
  } catch (e: any) {
    // Recorded where the agent will see it, not swallowed into the log.
    await noteWorktreeFailure(item.id, e);
  }
}

app.post("/items/:id/validate", limitExpensive, asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: validate endpoint requires internal token." });
  }
  // f36c8a42: a card whose project is gone has no flow, root or verify command
  // to check it against. Say so - left to run, the root-learning below threw
  // on the missing project and the caller saw a bare 500.
  const validatedItem = await storage.getItem(req.params.id);
  if (validatedItem && !(await storage.getProject(validatedItem.projectId))) {
    return res.status(409).json({
      error: `Refusing to verify: card ${validatedItem.id} belongs to project ${validatedItem.projectId}, which does not exist. `
        + `Move it to a project that does: \`agenfk move ${validatedItem.id} <projectId>\` (\`agenfk list-projects\` lists them).`,
    });
  }
  const cwd: string | undefined = typeof req.body.cwd === 'string' && req.body.cwd ? req.body.cwd : undefined;
  const cwdItem = cwd ? validatedItem : null;
  if (cwd && cwdItem) {
    const item = cwdItem;
    const projRoot = (await storage.getProject(item.projectId) as any)?.projectRoot as string | undefined;
    const worktree = await effectiveWorktreePath(item);
    // 686fdbf6: a tree the card (or an ancestor) chose that has since gone.
    if (worktree && !fs.existsSync(worktree) && await chosenBy(item, worktree)) {
      return res.status(409).json({
        error: `Refusing to verify: card ${item.id} runs in ${worktree}, a tree chosen with --worktree, and that directory no longer exists. `
          + 'Choose another: `agenfk update <id> --worktree inherit` (follow its parent), `--worktree none` (the project root) or `--worktree <path>`.',
      });
    }
    /*
     * Whether the RECORDED root can be trusted, judged from the stored value
     * alone. One that is missing, is $HOME or ~/.agenfk, or is a linked
     * worktree (recorded before CGLAB-366, or set by hand) is replaced from
     * this caller below; anything else is kept, whatever directory the caller
     * reports.
     */
    const rootUsable = !!projRoot && fs.existsSync(projRoot)
      && isPersistableProjectRoot(projRoot, os.homedir())
      && (await checkoutKind(projRoot)) !== 'linked';
    const tested = worktree ?? (rootUsable ? projRoot : undefined);
    /*
     * REFUSE A VERIFY THAT WOULD TEST A DIFFERENT CHECKOUT (CGLAB-366). The
     * tree a verify tests is the card's effective worktree (its own, else its
     * top-level ancestor's), else projectRoot. When the caller is working in
     * ANOTHER CHECKOUT OF THE SAME REPOSITORY, that run tests code the caller
     * is not editing, and the close commit reads an index that is not theirs -
     * in either direction: caller in a worktree while the card has none, or
     * caller in the main checkout while the card's tree is a worktree.
     *
     * Deliberately narrow. Checkouts are compared by git TOP-LEVEL, never
     * against projectRoot itself: a project's `.agenfk` may sit in a
     * subdirectory of its repo. A different repository (a submodule, or a
     * verify issued from some other project) is not one of the tested
     * repository's checkouts and is not refused. No cwd, or a cwd outside any
     * checkout, is unaffected. See placeCaller for why the caller's path is
     * matched against git's list rather than handed to git.
     *
     * NOTHING IS LEARNED FROM A CALLER ONCE THE PROJECT HAS A ROOT. Learning
     * from any marked directory re-recorded ANOTHER project's checkout as this
     * one's root whenever a verify came from there, and every later run and
     * close aimed at somebody else's repository. The root is learned below
     * only when the recorded one is absent or fails rootUsable.
     */
    if (tested && fs.existsSync(tested)) {
      const place = await placeCaller(cwd, tested);
      if (place.kind === 'other') {
        const what = worktree
          ? `its worktree ${worktree} (the card's own, or its top-level item's)`
          : `projectRoot ${projRoot} - the card has no worktree, nor does its top-level item`;
        return res.status(409).json({
          error: `Refusing to verify: you are working in ${place.checkout}, but card ${item.id} is verified in `
            + `${what}. That is a different checkout of the same repository, so the run would test `
            + 'code you are not editing and the close commit would read an index that is not yours. '
            + `Run agenfk verify from ${place.testedTop}, with your changes there.`
            + ' To run the card somewhere else, choose its tree: `agenfk update <id> --worktree <path>` (a checkout of this repository), `--worktree none` (the project root) or `--worktree inherit`.'
            + (worktree ? '' : ' To give the card a tree of its own, run `agenfk worktree create <top-level item id>` and work in the directory it prints.'),
          callerRoot: place.checkout,
          testedRoot: place.testedTop,
        });
      }
    }
    if (!rootUsable) {
      // No root yet, or the recorded one cannot be trusted: learn it.
      // Resolve the caller's cwd UP to the project root (nearest `.agenfk` ancestor)
      // so the verifyCommand always runs at the repo root — even when `agenfk verify`
      // was invoked from a subdirectory — and never in the daemon's own dir (CGLAB-13).
      const resolvedRoot = path.isAbsolute(cwd) ? findProjectRoot(cwd) : null;
      // Refused, not corrected. findProjectRoot walks up for a `.agenfk`
      // directory and `~/.agenfk` exists, so a verify run from anywhere under
      // $HOME with no closer `.agenfk` resolves to the HOME DIRECTORY — which is
      // how four projects on one machine came to share it. projectRoot is the
      // directory a worktree is cut from and the cwd `git add -A && git commit`
      // runs in, so recording $HOME points both at the user's private files.
      // Keeping whatever was there is strictly better than overwriting it with
      // that.
      /*
       * THE MARKER IS THE PROOF. findProjectRoot returns its STARTING directory
       * when the walk finds no `.agenfk` ancestor - which is a FAILURE, not an
       * answer, and the two are indistinguishable by looking at the string.
       *
       * It is not hypothetical: a worktree has no `.agenfk` unless the
       * repository commits project.json (local.json is git-ignored), and a verify run from one used to record that worktree as the
       * project's own root. Every later operation that resolves through
       * projectRoot - autoGitCommit above all - then aimed at a directory
       * belonging to ONE card, permanently, with no message. Checking for the
       * marker is what tells a real found root from a fallback.
       */
      /*
       * `findProjectRoot` now ANSWER whether it found anything: null is the walk
       * reaching the filesystem root without a `.agenfk` marker, which is what a
       * buggy expression used to record as the project's root.
       */
      /*
       * A LINKED WORKTREE IS NEVER THE PROJECT'S ROOT (CGLAB-366). "A worktree
       * has no .agenfk" was the only thing keeping one out, and it is a
       * convention rather than a check: project.json may be committed, and one
       * hand-made marker inside a worktree recorded that card's tree as the
       * root of the whole project - every other card's verify and close then
       * aimed at it. Ask git, which knows.
       */
      const kind = resolvedRoot ? await checkoutKind(resolvedRoot) : 'unknown';
      if (req.airlockSession !== undefined) {
        // Its repository picks the project's Airlock overrides (PO-1): never from a sandbox.
        console.warn(`[PROJECT_ROOT] Not recording ${resolvedRoot ?? cwd} as a project root (item ${item.id}): the request came from an Airlock sandbox`);
      } else if (resolvedRoot && (kind === 'main' || kind === 'none') && isPersistableProjectRoot(resolvedRoot, os.homedir())) {
        await storage.updateProject(item.projectId, { projectRoot: resolvedRoot });
        forgetProjectRemote(item.projectId);
        airlockRepos.forget(item.projectId);
      } else {
        const why = resolvedRoot === null
          ? 'no .agenfk marker above it (a worktree has none) - it is not a project root'
          : kind === 'linked'
            ? 'it is a linked git worktree - one card\'s tree, never the project\'s root'
            : kind === 'unknown'
              ? 'git could not say whether it is a linked worktree, and guessing wrong repoints the whole project'
              : 'it is not a persistable project root';
        console.warn(`[PROJECT_ROOT] Refusing to record ${resolvedRoot ?? cwd} as a project root (item ${item.id}): ${why}`);
      }
    }
  }
  // One active run per item — a second verify while one runs is almost always
  // an agent misreading slowness as failure. Applies to sync requests too so
  // an old client can't race a background run on the same item.
  const activeGuard = rejectIfRunActive(req.params.id, res);
  if (activeGuard) return;
  // efcacdeb: the coding agent's reports of the step's agent checks.
  const parsedReports = parseAgentReports(req.body.agentChecks);
  if ('error' in parsedReports) return res.status(400).json({ error: parsedReports.error });
  const agentReports = parsedReports.reports;
  // CGLAB-420: the agent's answers to the step's failing warnings.
  const parsedAnswers = parseCheckAnswers(req.body.checkAnswers);
  if ('error' in parsedAnswers) return res.status(400).json({ error: parsedAnswers.error });
  const answers = parsedAnswers.answers;
  // GH-389: the session verifying the card is working on it.
  if (validatedItem) {
    const caller = parseActor(req.body.actor);
    if (caller && !sessionCardError(caller.client, caller.sessionId)) await recordSessionOnCard(caller.client, caller.sessionId, validatedItem);
  }
  const asyncMode = req.body.async === true || req.body.async === 'true';
  // cf6941e0: a new verify of the card ends its wait on a person; a refusal held by one sets it again.
  if (awaitingPerson.delete(req.params.id)) notifyVerifyRuns();
  if (asyncMode) {
    // Reserve the run in the SAME tick as the guard — a check-then-set gap
    // spanning the handler's awaits would let a double-submit spawn twice.
    pruneValidateRuns();
    const run: ValidateRun = { runId: uuidv4(), itemId: req.params.id, status: 'running', output: '', startedAt: new Date() };
    validateRuns.set(run.runId, run);
    activeValidateRunByItem.set(req.params.id, run.runId);
    try {
      // After the reservation (same tick as the guard, above): the wrap reads the card first.
      res = await withReviewBrief(res, req.params.id);
      return await handleValidateProgress(req.params.id, req.body.command || undefined, res, req.body.evidence || undefined, run, { actor: parseActor(req.body.actor), agentReports, answers });
    } finally {
      // A sync fast-path (anchor, sibling propagation, no-command, error)
      // responded without ever starting the command — discard the reservation.
      if (!run.started) {
        validateRuns.delete(run.runId);
        if (activeValidateRunByItem.get(req.params.id) === run.runId) activeValidateRunByItem.delete(req.params.id);
      }
    }
  }
  res = await withReviewBrief(res, req.params.id);
  return handleValidateProgress(req.params.id, req.body.command || undefined, res, req.body.evidence || undefined, undefined, { actor: parseActor(req.body.actor), agentReports, answers });
}));

/** 409 if the item already has a live background validate run. Returns true when it responded. */
function rejectIfRunActive(itemId: string, res: any): boolean {
  const activeRunId = activeValidateRunByItem.get(itemId);
  if (activeRunId && validateRuns.get(activeRunId)?.status === 'running') {
    res.status(409).json({
      error: 'VALIDATE_RUN_ACTIVE',
      runId: activeRunId,
      message: `A validation run is already active for this item. Follow it with GET /items/validate-runs/${activeRunId} instead of starting another.`,
    });
    return true;
  }
  return false;
}

// ── review_changes: DEPRECATED — delegates to validate_progress ──────────────
app.post("/items/:id/review", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: review endpoint requires internal token." });
  }
  if (!req.body.command || typeof req.body.command !== 'string') {
    return res.status(400).json({ error: "Missing required field: command" });
  }
  if (rejectIfRunActive(req.params.id, res)) return;
  return handleValidateProgress(req.params.id, req.body.command, res);
}));

// ── test_changes: DEPRECATED — delegates to validate_progress (no command = uses verifyCommand)
app.post("/items/:id/test", asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: "Forbidden: test endpoint requires internal token." });
  }
  if (rejectIfRunActive(req.params.id, res)) return;
  return handleValidateProgress(req.params.id, undefined, res);
}));

// ── Hub flush (manual trigger; used by `agenfk hub flush`) ───────────────────

app.post('/internal/hub/flush', asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: hub flush requires internal token.' });
  }
  if (!hubFlusher) {
    return res.status(400).json({ error: 'Hub not configured. Run `agenfk hub login` first.' });
  }
  await hubFlusher.flush();
  res.json(hubFlusher.getStatus());
}));

// ── Hub config reload (used by `agenfk hub login` / `join` / `repoint`) ──────
// The Flusher and both reconcilers capture their credential and base URL when
// they are constructed, so a freshly-written ~/.agenfk/hub.json had no effect
// until the server restarted. That made a halted flusher unrecoverable in the
// one case that actually happens — a revoked token — because its recovery probe
// kept presenting the same dead credential. Re-read the file and restart the
// hub subsystems in place; the outbox lives in SQLite, so nothing is lost.
app.post('/internal/hub/reload', asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: hub reload requires internal token.' });
  }
  const changed = adoptHubConfig();
  // Leaving the hub (hub.json confirmed gone, not merely unreadable) keeps the
  // org's Airlock policy, now as the local one.
  if (changed && !hubClient.isEnabled && hubConfirmedAbsent()) await releaseHubAirlockOnLeave();
  // A rejoin or repoint may change which org's JIRA this installation sees.
  clearHubJiraStatusCache();
  res.json({
    ok: true,
    changed,
    enabled: hubClient.isEnabled,
    url: hubClient.hubConfig?.url ?? null,
    orgId: hubClient.hubConfig?.orgId ?? null,
    status: hubFlusher ? hubFlusher.getStatus() : { enabled: false },
  });
}));

app.get('/internal/hub/status', asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: hub status requires internal token.' });
  }
  // orgs (per-org outbox summaries, CGLAB-117) is present even when the hub
  // is NOT configured: a stale-org install is exactly when `hub carry-over`
  // needs to read it. Guarded for the pre-initStorage/shutdown window where
  // the provider is not (or no longer) open.
  const orgs = typeof (storage as any)?.hubOutboxOrgSummaries === 'function'
    ? (storage as any).hubOutboxOrgSummaries()
    : {};
  // The sticky refusal indicator (#223) comes from the deadletter file, not the
  // flusher's memory: it outlives flushes, restarts, re-joins and a logout.
  const deadletter = readDeadletterIndicator(defaultDeadletterPath());
  if (!hubFlusher) {
    return res.json({ enabled: false, orgs, deadletter });
  }
  res.json({ ...hubFlusher.getStatus(), orgs, deadletter });
}));

// ── Hub deadletter requeue (used by `agenfk hub deadletter requeue`, #223) ───
// Puts refused events back in the outbox with their original eventId and
// occurredAt, so the next flush resends them once the cause is fixed. Here and
// not in the CLI because the outbox is the server's to write.
app.post('/internal/hub/requeue-deadletter', asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: hub deadletter requeue requires internal token.' });
  }
  // Explicit, never defaulted: a body that lost its fields (or was not JSON)
  // must not turn into a real run over every default-selected line.
  const dryRun = req.body?.dryRun;
  if (typeof dryRun !== 'boolean') {
    return res.status(400).json({ error: 'dryRun must be given as true or false.' });
  }
  const eventIds = req.body?.eventIds;
  if (eventIds !== undefined
    && !(Array.isArray(eventIds) && eventIds.every((id: unknown) => typeof id === 'string' && id.length > 0))) {
    return res.status(400).json({ error: 'eventIds must be a list of event ids.' });
  }
  const parsed = validateRequeueFilters(req.body?.filters);
  if (!parsed.ok) return res.status(400).json({ error: parsed.error });
  try {
    res.json(requeueDeadletter({
      storage: storage as SQLiteStorageProvider,
      path: defaultDeadletterPath(),
      filters: parsed.filters,
      dryRun,
      onlyEventIds: eventIds,
    }));
  } catch (e: any) {
    if (e instanceof RequeueRewriteFailed) {
      return res.status(500).json({ error: e.message, inserted: e.inserted });
    }
    throw e;
  }
}));

// ── Hub refusals, for the board (#223) ───────────────────────────────────────
// The board holds no internal token, so this read is public on loopback like
// the rest of the board's routes. Counts and a hint only: the deadletter lines
// carry actor emails and item titles, and none of that leaves here.
app.get('/hub/refusals', limitBoardRoutes, (_req: any, res: any) => {
  const ind = readDeadletterIndicator(defaultDeadletterPath());
  res.json({ ...ind, hint: indicatorHint(ind) });
});

// ── Hub outbox org rewrite (used by `agenfk hub carry-over`, `hub repoint
// --carry-over`, and login's pre-login sentinel stamp) ─────────────────────
// When the hub admin renames the org (e.g. staging→cglab), every queued event
// in the local outbox still has the old orgId baked into its JSON. The
// renamed hub rejects them on orgId mismatch. This endpoint rewrites them in
// place, atomically, via the storage layer's json1-backed UPDATE.
app.post('/internal/hub/rewrite-outbox-org', asyncHandler(async (req: any, res: any) => {
  if (req.headers['x-agenfk-internal'] !== VERIFY_TOKEN) {
    return res.status(403).json({ error: 'Forbidden: hub outbox rewrite requires internal token.' });
  }
  const from = req.body?.from;
  const to = req.body?.to;
  // `from` may be '' — the pending-org sentinel for events queued before
  // `agenfk hub login` (stamped here and at boot). `to` must be a real org.
  if (typeof from !== 'string' || typeof to !== 'string' || !to) {
    return res.status(400).json({ error: 'Body must be { from: string, to: string } with a non-empty target.' });
  }
  const rewritten = (storage as any).hubOutboxRewriteOrgId(from, to);
  res.json({ ok: true, rewritten });
}));

// ── Pause / Resume ───────────────────────────────────────────────────────────

app.post("/items/:id/pause", asyncHandler(async (req: any, res: any) => {
  const item = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });

  // Flow-aware: an item is pausable when it sits in an active working step of
  // its project's active flow (any non-anchor, non-inactive step) — not a
  // hardcoded IN_PROGRESS/REVIEW/TEST set, which excluded custom-flow steps
  // like DISCOVERY / CREATE_UNIT_TESTS.
  const pauseProject = await storage.getProject(item.projectId);
  const pauseFlows = await storage.listFlows();
  const pauseActiveFlow = getActiveFlow((pauseProject as any)?.flowId, pauseFlows);
  const pausable = getActiveStepItems([item as any], pauseActiveFlow as any).length > 0;
  if (!pausable) {
    return res.status(400).json({ error: `Cannot pause item in ${item.status} status — it must be in an active working step of its flow (not an anchor like TODO/DONE, and not already BLOCKED/PAUSED).` });
  }

  const { summary, filesModified, resumeInstructions, gitDiff } = req.body;
  if (!summary || !resumeInstructions) {
    return res.status(400).json({ error: "summary and resumeInstructions are required." });
  }

  const snapshot = {
    id: uuidv4(),
    itemId: item.id,
    projectId: item.projectId,
    status: item.status,
    summary,
    filesModified: filesModified || [],
    branchName: item.branchName,
    gitDiff: gitDiff || undefined,
    resumeInstructions,
    pausedAt: new Date(),
  };

  await storage.createSnapshot(snapshot);

  const comments = [...(item.comments || []), {
    id: uuidv4(),
    author: 'PauseTool',
    content: `### Work Paused\n\n**Previous status**: ${item.status}\n\n**Summary**: ${summary}\n\n**Resume instructions**: ${resumeInstructions}`,
    timestamp: new Date(),
  }];

  // The pause snapshot is how this card comes back; a remembered step from an
  // earlier stay must not also be honoured (CGLAB-377).
  await storage.updateItem(req.params.id, { status: Status.PAUSED, comments, previousStatus: undefined });
  io.emit('items_updated');

  res.json(snapshot);
}));

app.post("/items/:id/resume", asyncHandler(async (req: any, res: any) => {
  const item = await storage.getItem(req.params.id);
  if (!item) return res.status(404).json({ error: "Item not found" });

  if (item.status !== Status.PAUSED) {
    return res.status(400).json({ error: `Cannot resume item in ${item.status} status. Must be PAUSED.` });
  }

  const snapshot = await storage.getSnapshotByItemId(req.params.id);
  if (!snapshot) {
    return res.status(404).json({ error: "No pause snapshot found for this item." });
  }

  // A snapshot is a one-shot ticket back to where you paused, and it must be
  // spent here. Snapshots used to survive resume, and `PUT status=PAUSED`
  // reaches PAUSED without creating one — so any step an item had ever paused at
  // became a permanent teleport token: pause once at the last step, walk back,
  // set PAUSED directly, resume, and you are at the end again with no evidence.
  // Restoring is still allowed to move the item forward, which is why the ticket
  // has to be consumed rather than merely gated.
  const restoreTarget = snapshot.status;
  const currentFlow = getActiveFlow(
    (await storage.getProject(item.projectId) as any)?.flowId,
    await storage.listFlows(),
  );
  const restoreAllowed = buildAllowedTransitions(item.status, currentFlow);
  const restorable = currentFlow.steps.some(
    st => st.name.toUpperCase() === String(restoreTarget).toUpperCase());
  if (!restorable && !restoreAllowed.has(restoreTarget as Status)) {
    return res.status(400).json({
      error: `Cannot resume to '${restoreTarget}': it is not a step of the project's active flow.`,
    });
  }

  if (snapshot.resumedAt) {
    return res.status(400).json({
      error: "This pause snapshot has already been resumed. Pause again to create a new one.",
    });
  }

  // Restore item to its pre-pause status
  const comments = [...(item.comments || []), {
    id: uuidv4(),
    author: 'ResumeTool',
    content: `### Work Resumed\n\n**Restored status**: ${snapshot.status}`,
    timestamp: new Date(),
  }];

  await storage.updateItem(req.params.id, { status: snapshot.status, comments, previousStatus: undefined });

  // Mark the snapshot resumed AND spent. createSnapshot replaces the row for
  // this item, so writing resumedAt keeps the audit trail; the guard below is
  // what stops it being redeemed twice.
  snapshot.resumedAt = new Date();
  await storage.createSnapshot(snapshot);

  io.emit('items_updated');

  res.json({ snapshot, item: await storage.getItem(req.params.id) });
}));

app.get("/items/:id/snapshot", asyncHandler(async (req: any, res: any) => {
  const snapshot = await storage.getSnapshotByItemId(req.params.id);
  if (!snapshot) return res.status(404).json({ error: "No snapshot found for this item." });
  res.json(snapshot);
}));

// ── JIRA Integration ─────────────────────────────────────────────────────────

function jiraTokenPath(): string { return path.join(os.homedir(), '.agenfk', 'jira-token.json'); }

interface JiraTokenData {
  access_token: string;
  refresh_token: string;
  cloudId: string;
  cloudUrl: string;
  email?: string;
}

interface JiraConfig {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
}

// CSRF state nonces for the JIRA OAuth flow: state -> { expiresAt }.
// Single-use: the callback deletes an entry on lookup, and rejects one that is
// unknown or expired. (Was `oauthStateStore` until CGLAB-361 removed the PKCE half.)
export const oauthStateStore = new Map<string, { expiresAt: number }>();

const base64url = (buf: Buffer): string =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');

/**
 * A single-use CSRF nonce for the authorize round trip.
 *
 * CGLAB-361: this used to also mint a PKCE verifier/challenge pair. Atlassian's
 * consent endpoint began returning HTTP 500
 * ({"failedToLoad":true,"error":{"category":"generic"}}, atl-traceid
 * 4477e8158284433a8af8ecf8974f56bc) for any authorize request carrying
 * code_challenge, which dead-ended "Connect JIRA" on their "Something went
 * wrong" page for every user.
 *
 * Measured 2026-09-22 by single-variable experiment against live Atlassian:
 * same client_id, scopes, redirect_uri and prompt=consent, with ONLY the PKCE
 * parameters removed, the consent screen returns 200 and renders, Accept issues
 * a code, and that code exchanges for an access_token + refresh_token with no
 * code_verifier sent. Our request shape had not changed since 456ed817
 * (2026-02-23), and Atlassian's docs still document PKCE S256 support for 3LO
 * alongside client authentication -- so this is a workaround for an
 * unconfirmed regression on their side, not a judgement that PKCE was wrong.
 *
 * This client is confidential (it holds client_secret), so PKCE was defence in
 * depth rather than load-bearing; the state nonce below is what actually
 * protects the callback. Do not restore PKCE without re-running that
 * experiment -- tests pin its absence so a silent restore fails loudly.
 */
const generateOAuthState = (): { state: string } => {
  const state = base64url(crypto.randomBytes(16));
  return { state };
};

const loadJiraConfig = (): JiraConfig => {
  const clientId = process.env.JIRA_CLIENT_ID;
  const clientSecret = process.env.JIRA_CLIENT_SECRET;
  const redirectUri = process.env.JIRA_REDIRECT_URI;
  if (clientId && clientSecret) return { clientId, clientSecret, redirectUri };

  try {
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (fs.existsSync(configPath)) {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (cfg.jira) return cfg.jira as JiraConfig;
    }
  } catch { /* ignore */ }
  return {};
};

const loadJiraToken = (): JiraTokenData | null => {
  try {
    if (!fs.existsSync(jiraTokenPath())) return null;
    return JSON.parse(fs.readFileSync(jiraTokenPath(), 'utf8'));
  } catch { return null; }
};

// Cached token validation to avoid repeated Atlassian API calls
export let jiraValidationCache: { valid: boolean; checkedAt: number } | null = null;
const JIRA_VALIDATION_TTL = 60_000; // 60 seconds

// The token file holds the access AND refresh token: owner-only (BUG cc26b206).
const saveJiraToken = (data: JiraTokenData): void => {
  writePrivateFileSync(jiraTokenPath(), JSON.stringify(data, null, 2));
  jiraValidationCache = null;
};

/**
 * Files an older release wrote 0644 (BUG cc26b206) are tightened at boot, not
 * only on their next write: a refresh token can sit unwritten for months.
 * config.json carries the JIRA clientSecret. A failure costs the warning, not
 * the boot.
 */
export const tightenSecretFiles = (): void => {
  for (const file of [path.join(os.homedir(), '.agenfk', 'config.json'), jiraTokenPath()]) {
    try { tightenPrivateFile(file); } catch (e: any) {
      console.warn(`[SERVER_START] Could not make ${file} owner-only (${e?.code ?? e?.message}); it may be readable by other local users.`);
    }
  }
};

const deleteJiraToken = (): void => {
  if (fs.existsSync(jiraTokenPath())) fs.unlinkSync(jiraTokenPath());
  jiraValidationCache = null;
};

export const clearJiraValidationCache = (): void => { jiraValidationCache = null; };

const validateJiraToken = async (tokenData: JiraTokenData): Promise<boolean> => {
  if (jiraValidationCache && Date.now() - jiraValidationCache.checkedAt < JIRA_VALIDATION_TTL) {
    return jiraValidationCache.valid;
  }
  try {
    // jiraApiRequest auto-refreshes on 401
    await jiraApiRequest(tokenData, 'get',
      `https://api.atlassian.com/ex/jira/${tokenData.cloudId}/rest/api/3/myself`);
    jiraValidationCache = { valid: true, checkedAt: Date.now() };
    return true;
  } catch (err: any) {
    if (err.response?.status === 401 || err.response?.status === 403) {
      jiraValidationCache = { valid: false, checkedAt: Date.now() };
      return false;
    }
    // Network errors (Atlassian down): assume still valid, don't cache failure
    return true;
  }
};

let refreshPromise: Promise<JiraTokenData | null> | null = null;

const refreshJiraToken = async (tokenData: JiraTokenData): Promise<JiraTokenData | null> => {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const { clientId, clientSecret } = loadJiraConfig();
    if (!clientId || !clientSecret) return null;
    try {
      console.log(`[JIRA] Refreshing access token...`);
      const { data } = await axios.post('https://auth.atlassian.com/oauth/token', {
        grant_type: 'refresh_token',
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: tokenData.refresh_token,
      }, { timeout: JIRA_HTTP_TIMEOUT_MS });
      const updated: JiraTokenData = {
        ...tokenData,
        access_token: data.access_token,
        refresh_token: data.refresh_token || tokenData.refresh_token,
      };
      saveJiraToken(updated);
      console.log(`[JIRA] Token refreshed successfully.`);
      return updated;
    } catch (err: any) {
      console.error(`[JIRA] Token refresh failed:`, err.response?.data || err.message);
      return null;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
};

/** The hub this installation is joined to, or null. Joined means JIRA is the hub's. */
function joinedHub(): HubTarget | null {
  const cfg = hubClient.isEnabled ? hubClient.hubConfig : null;
  return cfg ? { url: cfg.url, token: cfg.token } : null;
}

/** A local `agenfk jira setup` connection as a JiraSession, or null. */
function localJiraSession(): JiraSession | null {
  const tokenData = loadJiraToken();
  if (!tokenData) return null;
  return {
    source: 'local',
    cloudId: tokenData.cloudId,
    cloudUrl: tokenData.cloudUrl,
    email: tokenData.email,
    async get(apiPath: string, timeoutMs?: number) {
      const { data } = await jiraApiRequest(
        tokenData,
        'get',
        `https://api.atlassian.com/ex/jira/${encodeURIComponent(tokenData.cloudId)}/rest/api/3/${apiPath}`,
        undefined,
        timeoutMs,
      );
      return { data };
    },
  };
}

/**
 * The JIRA connection to use (CGLAB-412): when joined, this user's own
 * connection held by the hub - with NO fallback to a local token or config,
 * so no JIRA credential is ever used from the laptop - else the local one.
 * Null when there is none; throws when the hub cannot say.
 */
async function openJiraSession(): Promise<JiraSession | null> {
  const hub = joinedHub();
  return hub ? openHubJiraSession(hub) : localJiraSession();
}

/**
 * Why a joined user has no connection, in terms of what fixes it: no app on
 * the hub is an admin's job; an app without this user's grant is theirs.
 */
async function hubNotConnectedMessage(hub: HubTarget): Promise<string> {
  try {
    return notConnectedMessageFor(await fetchHubJiraStatus(hub));
  } catch {
    return CONNECT_FROM_BOARD;
  }
}

function notConnectedMessageFor(status: { configured: boolean; lastError?: string | null }): string {
  if (!status.configured) return ASK_HUB_ADMIN;
  return status.lastError === 'refresh_rejected' ? JIRA_CONNECTION_EXPIRED : CONNECT_FROM_BOARD;
}

const JIRA_CONNECTION_EXPIRED = 'Your JIRA connection expired or was revoked. Use Connect JIRA on the board to reconnect.';

/**
 * When this server last sent a browser off to connect JIRA through the hub.
 * The callback accepts a completion code only while such a connect is
 * pending: a code minted for someone ELSE's flow, loaded into this user's
 * browser by a hostile page, must not bind the other person's JIRA account to
 * this installation.
 */
let hubJiraConnectStartedAt = 0;
const HUB_JIRA_CONNECT_WINDOW_MS = 15 * 60 * 1000;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** For routes that need a connection: the session, or a response saying why there is none. */
async function requireJiraSession(res: any): Promise<JiraSession | null> {
  let session: JiraSession | null;
  try {
    session = await openJiraSession();
  } catch (err: any) {
    res.status(502).json({ error: 'The hub could not be reached for JIRA.', detail: err?.message });
    return null;
  }
  if (session) return session;
  const hub = joinedHub();
  if (hub) res.status(409).json({ error: await hubNotConnectedMessage(hub) });
  else res.status(401).json({ error: 'Not connected to JIRA' });
  return null;
}

/** A card's browse link, or null when the site URL would not make a safe href. */
function safeBrowseUrl(cloudUrl: string, key: string): string | null {
  const url = `${cloudUrl}/browse/${key}`;
  return isSafeExternalUrl(url) ? url : null;
}

/**
 * Where the browser lands after a JIRA connect. When we serve the UI
 * ourselves there is nothing on 5173, so redirecting there would dump the user
 * on a connection-refused page after the connect succeeded; same origin means
 * a relative redirect works.
 */
function jiraUiBase(): string {
  return process.env.JIRA_UI_URL || (servedUiDir ? '/' : 'http://localhost:5173');
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * This server's own OAuth callback, as the browser reaches it - the hub sends
 * the browser back here with the completion code. Only a loopback origin
 * qualifies (the hub refuses anything else too): a code must never be handed
 * to a host that is not this machine.
 */
function loopbackCallbackUrl(req: any): string | null {
  const host = String(req.get?.('host') ?? '');
  let u: URL;
  try { u = new URL(`http://${host}`); } catch { return null; }
  return LOOPBACK_HOSTS.has(u.hostname) ? `http://${u.host}/jira/oauth/callback` : null;
}

const jiraApiRequest = async (
  tokenData: JiraTokenData,
  method: string,
  url: string,
  body?: any,
  timeoutMs?: number
): Promise<{ data: any; tokenData: JiraTokenData }> => {
  const makeRequest = (token: string) =>
    axios({
      method,
      url,
      data: body,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    });

  try {
    const res = await makeRequest(tokenData.access_token);
    return { data: res.data, tokenData };
  } catch (err: any) {
    if (err.response?.status === 401) {
      // If a refresh is already in progress, wait for it
      // Otherwise start a new one using the LATEST token from disk (in case another request already refreshed it)
      const latestToken = loadJiraToken() || tokenData;
      const refreshed = await refreshJiraToken(latestToken);
      if (!refreshed) throw err;
      const res = await makeRequest(refreshed.access_token);
      return { data: res.data, tokenData: refreshed };
    }
    throw err;
  }
};

export const mapJiraTypeToAgEnFK = (issueTypeName: string): string => {
  const t = issueTypeName.toLowerCase();
  if (t === 'epic') return 'EPIC';
  if (t === 'story') return 'STORY';
  if (t === 'bug') return 'BUG';
  return 'TASK';
};

const adfToText = (node: any): string => {
  if (!node) return '';
  if (node.type === 'text') return node.text || '';
  if (Array.isArray(node.content)) return node.content.map(adfToText).join(' ');
  return '';
};

// JIRA Routes

// Both OAuth legs are bounded by the same per-route budget as the other routes
// that do real work per call: authorize reads the stored client config and
// mints state, callback exchanges a code with Atlassian (CodeQL #135).
app.get("/jira/oauth/authorize", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const hub = joinedHub();
  if (hub) {
    // Joined: the user connects their own JIRA through the hub's app.
    const back = (reason: string) => res.redirect(`${jiraUiBase()}?jira=error&reason=${encodeURIComponent(reason)}`);
    const returnTo = loopbackCallbackUrl(req);
    if (!returnTo) return back('not_loopback');
    try {
      const authorizeUrl = await startHubJiraOAuth(hub, returnTo);
      hubJiraConnectStartedAt = Date.now();
      return res.redirect(authorizeUrl);
    } catch (err: any) {
      return back(err?.code || 'hub_unreachable');
    }
  }
  const jiraConfig = loadJiraConfig();
  if (!jiraConfig.clientId || !jiraConfig.clientSecret) {
    return res.status(503).json({
      error: "JIRA integration is not configured.",
      configured: false,
      message: "Run 'agenfk jira setup' in your terminal to configure JIRA integration.",
      command: "agenfk jira setup",
    });
  }
  const redirectUri = jiraConfig.redirectUri || `http://localhost:3000/jira/oauth/callback`;
  const { state } = generateOAuthState();
  // An abandoned sign-in never reaches the callback that deletes its state.
  const now = Date.now();
  for (const [key, entry] of oauthStateStore) if (entry.expiresAt <= now) oauthStateStore.delete(key);
  oauthStateStore.set(state, { expiresAt: now + 10 * 60 * 1000 });
  const params = new URLSearchParams({
    audience: 'api.atlassian.com',
    client_id: jiraConfig.clientId,
    scope: 'read:jira-user read:jira-work offline_access',
    redirect_uri: redirectUri,
    state,
    response_type: 'code',
    prompt: 'consent',
  });
  res.redirect(`https://auth.atlassian.com/authorize?${params}`);
}));

app.get("/jira/oauth/callback", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const { code, state, error, completion } = req.query;
  const uiBase = jiraUiBase();

  const hub = joinedHub();
  if (hub) {
    // Joined: the hub already exchanged the code and holds the token pending.
    // Redeeming the completion with THIS installation's key is what binds it.
    const back = (reason: string) => res.redirect(`${uiBase}?jira=error&reason=${encodeURIComponent(reason)}`);
    // The Host check on authorize is about the header; this is about who is
    // actually connected, which a proxied or 0.0.0.0-bound setup can differ on.
    // Checked BEFORE the pending connect is consumed, so a stray remote hit
    // cannot cancel the user's own connect.
    if (!LOOPBACK_PEERS.has(String(req.socket?.remoteAddress ?? ''))) return back('not_loopback');
    const pendingConnect = Date.now() - hubJiraConnectStartedAt < HUB_JIRA_CONNECT_WINDOW_MS;
    hubJiraConnectStartedAt = 0;
    if (error) return back(String(error));
    if (typeof completion !== 'string' || !completion) return back('missing_params');
    if (!pendingConnect) return back('no_pending_connect');
    try {
      await completeHubJiraOAuth(hub, completion);
    } catch (err: any) {
      return back(err?.code || 'hub_unreachable');
    }
    return res.redirect(`${uiBase}?jira=connected`);
  }

  if (error) {
    return res.redirect(`${uiBase}?jira=error&reason=${encodeURIComponent(String(error))}`);
  }
  if (!code || !state) {
    return res.redirect(`${uiBase}?jira=error&reason=missing_params`);
  }

  const stateEntry = oauthStateStore.get(String(state));
  if (!stateEntry || Date.now() > stateEntry.expiresAt) {
    oauthStateStore.delete(String(state));
    return res.redirect(`${uiBase}?jira=error&reason=invalid_state`);
  }
  oauthStateStore.delete(String(state));

  const jiraConfig = loadJiraConfig();
  if (!jiraConfig.clientId || !jiraConfig.clientSecret) {
    return res.redirect(`${uiBase}?jira=error&reason=server_misconfigured`);
  }
  const redirectUri = jiraConfig.redirectUri || `http://localhost:3000/jira/oauth/callback`;

  try {
    const { data: tokenResponse } = await axios.post('https://auth.atlassian.com/oauth/token', {
      grant_type: 'authorization_code',
      client_id: jiraConfig.clientId,
      client_secret: jiraConfig.clientSecret,
      code,
      redirect_uri: redirectUri,
    });

    const { data: resources } = await axios.get('https://api.atlassian.com/oauth/token/accessible-resources', {
      headers: { Authorization: `Bearer ${tokenResponse.access_token}` },
    });

    if (!resources || resources.length === 0) {
      return res.redirect(`${uiBase}?jira=error&reason=no_accessible_resources`);
    }

    const cloud = resources[0];
    const tokenData: JiraTokenData = {
      access_token: tokenResponse.access_token,
      refresh_token: tokenResponse.refresh_token,
      cloudId: cloud.id,
      cloudUrl: cloud.url,
      email: cloud.name,
    };

    try {
      const { data: myself } = await axios.get(
        `https://api.atlassian.com/ex/jira/${cloud.id}/rest/api/3/myself`,
        { headers: { Authorization: `Bearer ${tokenResponse.access_token}` } }
      );
      tokenData.email = myself.emailAddress || cloud.name;
    } catch { /* non-fatal */ }

    saveJiraToken(tokenData);
    res.redirect(`${uiBase}?jira=connected`);
  } catch (err: any) {
    console.error('[JIRA] OAuth callback error:', err.message);
    res.redirect(`${uiBase}?jira=error&reason=token_exchange_failed`);
  }
}));

app.get("/jira/status", asyncHandler(async (req: any, res: any) => {
  const hub = joinedHub();
  if (hub) {
    try {
      const status = await fetchHubJiraStatus(hub);
      return res.json({ ...status, ...(status.connected ? {} : { message: notConnectedMessageFor(status) }) });
    } catch (err: any) {
      return res.json({
        source: 'hub', configured: false, connected: false,
        reason: err?.code || 'hub_unreachable', message: err?.message,
      });
    }
  }
  const jiraConfig = loadJiraConfig();
  const configured = !!(jiraConfig.clientId && jiraConfig.clientSecret);
  const tokenData = loadJiraToken();
  if (!tokenData) {
    return res.json({
      source: 'local',
      configured,
      connected: false,
      ...(configured ? {} : { message: "Run 'agenfk jira setup' to configure JIRA integration." }),
    });
  }
  // Validate token against Atlassian (cached, ~60s TTL)
  if (configured) {
    const valid = await validateJiraToken(tokenData);
    if (!valid) {
      return res.json({ source: 'local', configured, connected: false, reason: 'token_expired' });
    }
  }
  res.json({ source: 'local', configured, connected: true, cloudId: tokenData.cloudId, cloudUrl: tokenData.cloudUrl, email: tokenData.email });
}));

app.get("/jira/projects", asyncHandler(async (req: any, res: any) => {
  const jira = await requireJiraSession(res);
  if (!jira) return;

  try {
    const { data } = await jira.get('project/search?maxResults=50');
    const projects = (data.values || []).map((p: any) => ({
      id: p.id,
      key: p.key,
      name: p.name,
      type: p.projectTypeKey,
    }));
    res.json(projects);
  } catch (err: any) {
    res.status(502).json({ error: "Failed to fetch JIRA projects", detail: err.message });
  }
}));

app.get("/jira/projects/:key/issues", asyncHandler(async (req: any, res: any) => {
  const jira = await requireJiraSession(res);
  if (!jira) return;

  const { key } = req.params;
  const { summary, statusCategory } = req.query;
  
  try {
    // Escape any user input placed inside a JQL double-quoted string so it
    // can't break out of the clause and read issues from other projects the
    // token can see. statusCategory is restricted to the known mapping rather
    // than passed through verbatim. (Security: bug 25f871be.)
    const jqlEsc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    let jqlParts = [`project = "${jqlEsc(key)}"`];

    if (summary && summary !== 'undefined') {
      const s = jqlEsc(String(summary));
      jqlParts.push(`(summary ~ "${s}*" OR issueKey = "${s}")`);
    }

    if (statusCategory && statusCategory !== 'undefined') {
      // Map UI category names to JQL statusCategory names or IDs
      const mapping: Record<string, string> = {
        'To Do': '"To Do"',
        'In Progress': '"In Progress"',
        'Done': '"Done"'
      };
      const categories = String(statusCategory).split(',')
        .map((s: string) => mapping[s.trim()])
        .filter((v): v is string => Boolean(v));
      if (categories.length === 0) {
        return res.status(400).json({ error: "statusCategory must be one or more of: To Do, In Progress, Done" });
      }
      jqlParts.push(`statusCategory in (${categories.join(',')})`);
    }
    
    const jql = encodeURIComponent(jqlParts.join(' AND ') + ' ORDER BY created DESC');
    const fields = 'summary,issuetype,status,priority';
    const apiPath = `search/jql?jql=${jql}&maxResults=50&fields=${fields}`;

    console.log(`[JIRA] Requesting (${jira.source}): ${apiPath}`);

    const { data } = await jira.get(apiPath);
    const issues = (data.issues || []).map((issue: any) => ({
      id: issue.id,
      key: issue.key,
      summary: issue.fields.summary,
      type: issue.fields.issuetype?.name || 'Task',
      mappedType: mapJiraTypeToAgEnFK(issue.fields.issuetype?.name || 'Task'),
      status: issue.fields.status?.name,
      statusCategory: issue.fields.status?.statusCategory?.name,
      priority: issue.fields.priority?.name,
    }));
    res.json(issues);
  } catch (err: any) {
    const detail = err.response?.data?.errorMessages?.[0] || err.message;
    console.error(`[JIRA] Failed to fetch issues for project ${key}:`, detail);
    res.status(502).json({ error: "Failed to fetch JIRA issues", detail });
  }
}));

app.post("/jira/import", asyncHandler(async (req: any, res: any) => {
  const jira = await requireJiraSession(res);
  if (!jira) return;

  const { projectId, items } = req.body;
  if (!projectId || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: "projectId and items[] are required" });
  }
  // f36c8a42: the same refusal as POST /items - no cards under a missing project.
  if (typeof projectId !== 'string') return res.status(400).json({ error: "projectId must be a string" });
  if (!(await storage.getProject(projectId))) {
    return res.status(404).json({ error: unknownProjectError(projectId) });
  }

  const imported: any[] = [];
  const errors: any[] = [];

  for (const { issueKey, type: requestedType } of items) {
    /*
     * The key goes into a PATH segment of a request this server makes, so it
     * is validated as a JIRA key and then encoded. A fixed host does not make
     * an unvalidated path safe: `../../` or a `?`/`#` in the value changes
     * which resource is fetched, and CodeQL flags the URL as user-built.
     */
    if (typeof issueKey !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(issueKey)) {
      errors.push({ issueKey, error: 'Invalid JIRA issue key.' });
      continue;
    }
    try {
      // JIRA keys are case-insensitive, but the hub relay only accepts the
      // canonical upper-case form - normalise so a joined import of 'acme-7'
      // behaves like an unjoined one.
      const { data: issue } = await jira.get(`issue/${encodeURIComponent(issueKey.toUpperCase())}?fields=summary,description,issuetype`);
      const type = requestedType || mapJiraTypeToAgEnFK(issue.fields.issuetype?.name || 'Task');
      const description = adfToText(issue.fields.description);
      const externalUrl = safeBrowseUrl(jira.cloudUrl, issueKey);

      const newItem: any = {
        id: uuidv4(),
        projectId,
        type,
        title: `[${issueKey}] ${issue.fields.summary}`,
        description: description || `Imported from JIRA: ${issueKey}`,
        status: 'TODO',
        implementationPlan: '',
        externalId: issueKey,
        externalUrl,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const created = await storage.createItem(newItem);
      io.emit('items_updated');
      imported.push({ issueKey, itemId: created.id });

      // If this is an Epic, also import its child stories
      if (issue.fields.issuetype?.name?.toLowerCase() === 'epic') {
        try {
          const searchBase = 'search/jql';
          const childFields = 'summary,description,issuetype';

          // Try next-gen (team-managed) projects first: parent = KEY
          let childIssues: any[] = [];
          const jqlNextGen = encodeURIComponent(`parent = ${issueKey} ORDER BY created ASC`);
          console.log(`[JIRA] Fetching children of Epic ${issueKey} with JQL: parent = ${issueKey}`);
          const { data: nextGenData } = await jira.get(`${searchBase}?jql=${jqlNextGen}&maxResults=100&fields=${childFields}`);
          childIssues = nextGenData.issues || [];
          console.log(`[JIRA] next-gen child query returned ${childIssues.length} issues`);

          // Fallback for classic (company-managed) projects: "Epic Link" = KEY
          if (childIssues.length === 0) {
            const jqlClassic = encodeURIComponent(`"Epic Link" = ${issueKey} ORDER BY created ASC`);
            console.log(`[JIRA] Trying classic Epic Link fallback for ${issueKey}`);
            const { data: classicData } = await jira.get(`${searchBase}?jql=${jqlClassic}&maxResults=100&fields=${childFields}`);
            childIssues = classicData.issues || [];
            console.log(`[JIRA] classic Epic Link query returned ${childIssues.length} issues`);
          }

          for (const childIssue of childIssues) {
            const childKey = childIssue.key;
            const childType = mapJiraTypeToAgEnFK(childIssue.fields.issuetype?.name || 'Task');
            const childDescription = adfToText(childIssue.fields.description);

            const childItem: any = {
              id: uuidv4(),
              projectId,
              parentId: created.id,
              type: childType,
              title: `[${childKey}] ${childIssue.fields.summary}`,
              description: childDescription || `Imported from JIRA: ${childKey}`,
              status: 'TODO',
              implementationPlan: '',
              externalId: childKey,
              externalUrl: safeBrowseUrl(jira.cloudUrl, childKey),
              createdAt: new Date(),
              updatedAt: new Date(),
            };

            const createdChild = await storage.createItem(childItem);
            io.emit('items_updated');
            imported.push({ issueKey: childKey, itemId: createdChild.id, parentItemId: created.id });
          }
        } catch (childErr: any) {
          const detail = (childErr as any).response?.data?.errorMessages?.[0] || childErr.message;
          console.error(`[JIRA] Failed to fetch child issues for Epic ${issueKey}:`, detail);
          errors.push({ issueKey: `${issueKey} (children)`, error: detail });
        }
      }
    } catch (err: any) {
      errors.push({ issueKey, error: err.message });
    }
  }

  res.json({ imported, errors });
}));

app.post("/jira/disconnect", asyncHandler(async (req: any, res: any) => {
  const hub = joinedHub();
  if (hub) {
    // Joined: drop this user's connection on the hub; there is no local token to delete.
    try {
      await disconnectHubJira(hub);
    } catch (err: any) {
      return res.status(502).json({ error: 'The hub could not disconnect JIRA.', detail: err?.message });
    }
    return res.json({ disconnected: true });
  }
  deleteJiraToken();
  res.json({ disconnected: true });
}));

// ── GitHub Import Routes (read-only) ──────────────────────────────────────────

function loadGitHubConfig(projectId: string): { owner: string; repo: string } | null {
  try {
    const configPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (!fs.existsSync(configPath)) return null;
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return cfg.github?.repos?.[projectId] || null;
  } catch {
    return null;
  }
}

function verifyGhCli(): boolean {
  try {
    execSync('gh auth status', { stdio: 'pipe', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * `gh`, run with an argument array and a deadline.
 *
 * argv rather than a shell string on principle: nothing interpolated from a
 * request reaches these calls today, and passing argv anyway is what keeps that
 * true after the next edit.
 *
 * The timeout is not decoration. `gh api user` goes to GitHub, and this is a
 * synchronous exec on Node's single thread — without a deadline, one request to
 * a settings screen behind a hanging proxy holds the entire server, board and
 * terminals included, for as long as the socket stays open.
 */
const runGh = (args: readonly string[]): string =>
  execFileSync('gh', args as string[], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000,
    windowsHide: true,
  });

/**
 * The account the machine is signed in to GitHub as.
 *
 * Deliberately NOT project-scoped, unlike `/github/status` below. That route
 * answers which repo a card maps to; this one answers who you are. Conflating
 * them is how a settings screen reports "not connected" because no project
 * happens to have a repo configured yet.
 */
app.get("/github/account", limitExpensive, (req: any, res: any) => {
  /*
   * Guarded like the WRITES below, which is unusual for a GET and deliberate.
   *
   * A simple GET is not gated by CORS: a foreign origin cannot READ the
   * response, but the request is still issued and still executed. Without a
   * header requirement, any page the user visits can drive this in a loop, and
   * each call spawns a `gh` process that blocks Node's single thread for up to
   * eight seconds on a round trip to GitHub - which wedges the board, the
   * terminals and the sockets along with it.
   *
   * The payload is the second reason: this answers with a login, a display name
   * and an EMAIL. The same sentence that justifies the guard on sign-out - "any
   * page open on the machine" - applies at least as strongly to reading the
   * user's identity out of the machine.
   *
   * The rate limit is belt and braces: the header stops a cross-origin caller,
   * and the limiter stops a same-origin one (another dev server, a preview, a
   * package that starts a localhost listener) doing the same thing.
   */
  if (!req.headers['x-agenfk-ui']) {
    return res.status(403).json({ error: "Forbidden: this route requires the x-agenfk-ui header." });
  }
  // Always 200 past the guard. "gh is not installed" is an answer about the
  // machine, not a server error, and the screen needs to read the reason to say
  // anything useful about it.
  res.json(readGitHubAccount(runGh));
});

/**
 * Log the GitHub CLI out.
 *
 * Guarded by the same custom-header preflight as POST /releases/update, and for
 * the same reason: this server is unauthenticated on loopback and its CORS
 * allowlist trusts any localhost origin, so without it any page open on the
 * machine could log the user out of `gh`. (Security: bug 968259c4.)
 *
 * The credential is the GitHub CLI's, shared with everything else on the
 * machine that uses `gh` — the UI says so rather than calling this "sign out of
 * AgEnFK", because it is not.
 */
app.post("/github/signout", limitExpensive, (req: any, res: any) => {
  // Rate-limited as well as header-guarded: this runs `gh` TWICE in sequence
  // (the account read, then the logout), so it can hold the event loop for
  // twice the single-call ceiling.
  if (!req.headers['x-agenfk-ui']) {
    return res.status(403).json({ error: "Forbidden: this route requires the x-agenfk-ui header." });
  }
  res.json(signOutGitHub(runGh, process.env));
});

app.get("/github/status", async (req: any, res: any) => {
  const projectId = req.query.projectId;
  if (!projectId) {
    return res.json({ configured: false, error: 'projectId query param required' });
  }
  const config = loadGitHubConfig(projectId);
  if (!config) {
    return res.json({ configured: false });
  }
  const ghAvailable = verifyGhCli();
  res.json({
    configured: true,
    owner: config.owner,
    repo: config.repo,
    ghCliAuthenticated: ghAvailable,
  });
});

app.get("/github/issues", async (req: any, res: any) => {
  try {
    const { projectId, state, search } = req.query;
    if (!projectId) return res.status(400).json({ error: 'projectId required' });

    const config = loadGitHubConfig(projectId as string);
    if (!config) return res.status(400).json({ error: 'GitHub not configured for this project.' });
    if (!verifyGhCli()) return res.status(400).json({ error: 'GitHub CLI not authenticated. Run: gh auth login' });

    // state and search are interpolated into a gh shellout. Allowlist state and
    // pass everything as argv (no shell) so search can't inject. (Security: bug f9380911.)
    const stateVal = String(state || 'open');
    if (!['open', 'closed', 'all'].includes(stateVal)) {
      return res.status(400).json({ error: "state must be one of: open, closed, all" });
    }
    const ghArgs = [
      'issue', 'list',
      '-R', `${config.owner}/${config.repo}`,
      '--state', stateVal,
      '--limit', '100',
    ];
    if (search) { ghArgs.push('--search', String(search)); }
    ghArgs.push('--json', 'number,title,state,labels,url,createdAt');

    const result = execFileSync('gh', ghArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const issues = JSON.parse(result);
    res.json(issues.map((i: any) => ({
      number: i.number,
      title: i.title,
      state: i.state,
      labels: (i.labels || []).map((l: any) => l.name),
      url: i.url,
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

app.post("/github/import", async (req: any, res: any) => {
  try {
    const { projectId, items } = req.body;
    if (!projectId || !items?.length) return res.status(400).json({ error: 'projectId and items[] required' });
    if (typeof projectId !== 'string') return res.status(400).json({ error: 'projectId must be a string' });
    // f36c8a42: a GitHub config outlives its project - check the project, not just the config.
    if (!(await storage.getProject(projectId))) return res.status(404).json({ error: unknownProjectError(projectId) });

    const config = loadGitHubConfig(projectId);
    if (!config) return res.status(400).json({ error: 'GitHub not configured for this project.' });
    if (!verifyGhCli()) return res.status(400).json({ error: 'GitHub CLI not authenticated.' });

    const imported: Array<{ issueNumber: number; itemId: string }> = [];
    const errors: string[] = [];

    for (const { issueNumber, type } of items) {
      try {
        // issueNumber is interpolated into a gh shellout — require an integer
        // and pass via argv so it can't inject commands. (Security: bug 4c939916.)
        const issueNum = Number(issueNumber);
        if (!Number.isInteger(issueNum) || issueNum <= 0) {
          errors.push(`Issue #${issueNumber}: invalid issue number`);
          continue;
        }
        const result = execFileSync(
          'gh',
          ['issue', 'view', String(issueNum), '-R', `${config.owner}/${config.repo}`, '--json', 'number,title,body,state,url'],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
        );
        const issue = JSON.parse(result);

        const newItem: AgEnFKItem = {
          id: uuidv4(),
          projectId,
          type: type || ItemType.TASK,
          title: issue.title,
          description: issue.body || '',
          status: Status.TODO,
          externalId: String(issue.number),
          externalUrl: issue.url,
          createdAt: new Date(),
          updatedAt: new Date(),
        } as AgEnFKItem;
        await storage.createItem(newItem);
        imported.push({ issueNumber: issue.number, itemId: newItem.id });
      } catch (err: any) {
        errors.push(`Issue #${issueNumber}: ${err.message || String(err)}`);
      }
    }

    io.emit("items_updated");
    res.json({ imported, errors });
  } catch (err: any) {
    res.status(500).json({ error: err.message || String(err) });
  }
});

/**
 * A card from an existing Pull Request (CGLAB-177).
 *
 * Sibling of `POST /projects/:id/tasks-from-branch`, and the differences
 * between them are the whole content of this route. That one starts from a
 * branch the user names; this one starts from a PR that already exists, which
 * brings three problems it does not have: the branch is REMOTE, the PR may come
 * from a fork, and a card for that branch may already be on the board.
 *
 * The decisions are in `planPrImport` in core, tested without a network or a
 * GitHub credential. What is left here is the part that genuinely needs the
 * outside world: asking `gh`, fetching the ref, making the worktree.
 */
app.post("/projects/:id/tasks-from-pr", limitExpensive, asyncHandler(async (req: any, res: any) => {
  const project: any = await storage.getProject(req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found" });

  const { prNumber, type, agentId } = req.body ?? {};
  // Validated before it can reach argv. The issue importer carries a comment
  // naming the bug this was (4c939916); the lesson is not that issues need it,
  // it is that anything reaching a shellout does.
  if (!isValidPrNumber(prNumber)) {
    return res.status(400).json({ error: "prNumber must be a positive integer" });
  }
  if (agentId !== undefined && !(TERMINAL_AGENT_IDS as readonly string[]).includes(agentId)) {
    return res.status(400).json({ error: `agentId must be one of: ${TERMINAL_AGENT_IDS.join(", ")}` });
  }

  const config = loadGitHubConfig(project.id);
  if (!config) return res.status(400).json({ error: "GitHub not configured for this project. Run `agenfk github setup`." });
  if (!verifyGhCli()) return res.status(400).json({ error: "GitHub CLI not authenticated. Run `gh auth login`." });

  let pr: any;
  try {
    const out = execFileSync(
      'gh',
      ['pr', 'view', String(Number(prNumber)), '-R', `${config.owner}/${config.repo}`,
       '--json', 'number,title,body,url,headRefName,state,isCrossRepository'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    pr = JSON.parse(out);
  } catch (e: any) {
    // A PR that is not there, or no access to the repo. Both are the user's to
    // fix and neither is a server fault.
    return res.status(404).json({ error: `Could not read PR #${prNumber} from ${config.owner}/${config.repo}: ${e?.message ?? String(e)}` });
  }

  /*
   * A parse that succeeded is not a PR. `gh` answering with an object missing
   * the fields asked for used to flow straight through: a titleless card, an
   * externalId of the string "undefined", a prNumber of NaN — and, worst,
   * `isCrossRepository` undefined, which is falsy, so the fork guard silently
   * disengaged and a fork PR got a fetch that could never work.
   */
  if (!pr || typeof pr !== 'object'
      || typeof pr.title !== 'string'
      || !isValidPrNumber(pr.number)
      || typeof pr.url !== 'string'
      || typeof pr.headRefName !== 'string'
      || typeof pr.isCrossRepository !== 'boolean') {
    return res.status(502).json({ error: `GitHub returned a pull request this cannot read: ${JSON.stringify(pr).slice(0, 200)}` });
  }

  /*
   * Only cards that are actually ON the board.
   *
   * `listItems` applies no status filter, and `DELETE /items/:id` does not
   * delete — it TRASHES, and the update is a spread-merge, so branchName
   * survives. Without this, importing a PR, deleting its card and importing
   * again answered "reused" pointing at the trashed card: nothing on the
   * board, no worktree, and no way to ever import that PR again.
   */
  const onTheBoard = (i: any) => i.status !== 'TRASHED' && i.status !== Status.ARCHIVED;
  const existing = await storage.listItems({ projectId: project.id, limit: 1_000_000 });
  const plan = planPrImport(pr, (existing as any[]).filter(onTheBoard).map(i => ({ id: i.id, title: i.title, branchName: i.branchName })));

  // Reuse, never duplicate. Git allows one worktree per branch, so a second
  // card on the same branch is a failure scheduled for later rather than a
  // duplicate to tidy up.
  if (plan.action === 'reuse') {
    const item = await storage.getItem(plan.itemId);
    // Gone between the read and now. Better a plain 404 than `{item: null}`
    // with a 200, which the CLI reads as success and then dereferences.
    if (!item) return res.status(404).json({ error: `Card ${plan.itemId} is no longer there.` });
    return res.status(200).json({ item, reused: true, reason: plan.reason });
  }

  const created: any = await storage.createItem({
    id: uuidv4(),
    projectId: project.id,
    type: (typeof type === 'string' && ['STORY', 'TASK', 'BUG'].includes(type) ? type : 'TASK') as ItemType,
    title: plan.title,
    description: plan.description,
    status: Status.TODO,
    parentId: undefined,
    implementationPlan: "",
    /*
     * A fork's head branch is a name in SOMEBODY ELSE'S repository, and it is
     * usually `patch-1` — GitHub names every web-UI edit that. Storing it here
     * put two unrelated contributors' PRs on the same branch name, so the
     * second import matched the first one's card and never got a card at all.
     * Nothing local can check that branch out, so it is not recorded.
     */
    branchName: plan.worktree.attempt ? plan.branchName : undefined,
    externalId: plan.externalId,
    externalUrl: plan.externalUrl,
    prUrl: plan.externalUrl,
    prNumber: Number(pr.number),
    ...(agentId ? { agentId } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);

  /**
   * The worktree, and what happens when it cannot be made.
   *
   * Deliberately NOT the rollback `tasks-from-branch` does. There the item
   * exists only to hold a worktree; here it represents a PR that exists whether
   * or not this machine can reach the remote, and deleting the user's card
   * because a fetch failed would be the tool arguing with them.
   *
   * What must not happen is SILENCE — a card that looks ready and has no
   * worktree is the failure the rollback over there exists to prevent. So the
   * reason is both returned and written onto the card, where it will still be
   * when the response is long gone.
   */
  const noteOnCard = async (text: string) => {
    // The WHOLE body, not just the write. The failure path calls this from
    // inside a catch; a rejection from the READ escaped that catch, hit the
    // async handler and answered 500 — losing both the explanation and the
    // fact that a card had been created.
    try {
      const fresh: any = await storage.getItem(created.id);
      await storage.updateItem(created.id, {
        comments: [...(fresh?.comments ?? []), {
          id: uuidv4(), author: 'agenfk', timestamp: new Date(), content: text,
        }],
      } as any);
    } catch { /* a note is a nicety; failing to leave one must not fail the import */ }
  };

  if (!plan.worktree.attempt) {
    await noteOnCard(plan.worktree.reason);
    io.emit('items_updated');
    return res.status(201).json({ item: await storage.getItem(created.id) ?? created, worktree: null, worktreeSkipped: plan.worktree.reason });
  }

  try {
    if (!project.projectRoot) {
      throw new Error('Project has no projectRoot. Set it before creating a worktree.');
    }
    // The branch is remote, so it has to be here before a worktree can sit on
    // it. `--` and an argv array, because the ref came off an API rather than
    // out of thin air and that is exactly where "it is ours" stops holding.
    execFileSync('git', ['-C', project.projectRoot, 'fetch', 'origin', '--', `${plan.branchName}:refs/remotes/origin/${plan.branchName}`],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const result = createWorktree({
      repoRoot: project.projectRoot,
      root: defaultWorktreeRoot(),
      branchName: plan.branchName,
      gitEnv: await gitEnvForCard(created.id),
      // FROM THE FETCHED REF. Without this the branch is cut from local HEAD:
      // a directory named after the PR, containing none of its commits, which
      // an agent then works in and pushes. Found in review, reproduced against
      // the test's own fixture.
      startPoint: `refs/remotes/origin/${plan.branchName}`,
      // Without this an imported PR whose project HAS a setup command was told
      // to go and set one - naming a value the user had already set.
      setupCommand: project.setupCommand,
    });
    const withWorktree = await storage.updateItem(created.id, { worktreePath: result.path } as any);
    if (!result.setup.ready) await noteOnCard(result.setup.notice);
    io.emit('items_updated');
    res.status(201).json({ item: withWorktree, worktree: result });
  } catch (e: any) {
    const why = `Card created, but the worktree was not: ${e?.message ?? String(e)}. The branch may have been deleted when the PR was merged.`;
    await noteOnCard(why);
    io.emit('items_updated');
    // 201: the card WAS created, which is what the caller asked for. A 4xx here
    // would say nothing happened, and something did.
    res.status(201).json({ item: await storage.getItem(created.id) ?? created, worktree: null, worktreeError: why });
  }
}));

// ── Release Check ─────────────────────────────────────────────────────────────

let releaseCache: { data: any; fetchedAt: number } | null = null;
// The installed version's own release (What's New, 4aac7076), keyed by that version.
let currentReleaseCache: { version: string; data: any; fetchedAt: number; ttl: number } | null = null;
// An unpublished version, or a failed read, is kept only briefly: the release may appear any minute, and a
// failure must not send every open of What's New back to GitHub (and `gh auth token`) while it is rate-limited.
const CURRENT_RELEASE_SHORT_TTL = 60 * 1000;
const RELEASE_CACHE_TTL = 15 * 60 * 1000; // 15 minutes
export const clearReleaseCache = (): void => { releaseCache = null; currentReleaseCache = null; };

const getCurrentVersion = (): string => {
  try {
    // Try multiple possible locations for package.json
    const paths = [
      path.join(__dirname, '../package.json'),      // Relative to dist/
      path.join(__dirname, '../../package.json'),   // Relative to dist/src/
      path.join(process.cwd(), 'package.json'),     // CWD
      path.join(process.cwd(), 'packages/server/package.json'),
    ];

    for (const p of paths) {
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (pkg.version && pkg.name === '@agenfk/server') {
          return pkg.version;
        }
      }
    }
    
    // Fallback to searching up from __dirname
    let currentDir = __dirname;
    while (currentDir !== path.parse(currentDir).root) {
      const p = path.join(currentDir, 'package.json');
      if (fs.existsSync(p)) {
        const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (pkg.name === '@agenfk/server') return pkg.version;
      }
      currentDir = path.dirname(currentDir);
    }

    return '0.1.29'; // Hardcoded fallback matching current known version if detection fails
  } catch { return '0.1.29'; }
};

const getGitHubRepo = (): string => 'cglab-public/agenfk';

const getGitHubToken = (): string | null => {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    return execSync('gh auth token 2>/dev/null', { encoding: 'utf8', windowsHide: true }).trim() || null;
  } catch { return null; }
};

// In-memory update job store
interface UpdateJob {
  status: 'running' | 'success' | 'error';
  output: string[];
  exitCode?: number;
}
const updateJobs = new Map<string, UpdateJob>();

// Injectable exec for /releases/update so tests can swap out the real shellout.
// Without this, any test that hits POST /releases/update without mocking the
// `child_process` module would actually run `npx -y github:cglab-public/agenfk`
// on the developer's machine, downgrading ~/.agenfk-system/. (Bug 28635f38.)
//
// We resolve the default impl lazily (not at module load) so that other test
// files which partial-mock `child_process` without providing `exec` don't
// trigger vitest's strict missing-export error during server.ts import.
type ReleasesUpdateExecImpl = typeof exec;
let releasesUpdateExecImpl: ReleasesUpdateExecImpl | null = null;
export const setReleasesUpdateExecImpl = (impl: ReleasesUpdateExecImpl): void => {
  releasesUpdateExecImpl = impl;
};
export const resetReleasesUpdateExecImpl = (): void => {
  releasesUpdateExecImpl = null;
};

app.post("/releases/update", asyncHandler(async (req: any, res: any) => {
  // This route shells out (npx) and restarts the server — an RCE trigger. It is
  // only ever invoked by the local UI. Require a custom header: a cross-origin
  // browser request carrying it forces a CORS preflight, which the localhost
  // origin allowlist rejects; a no-preflight "simple" POST won't carry it and is
  // refused here. Together with loopback binding, that closes the CSRF/LAN
  // vector while keeping the in-app Update button working. (Security: bug 968259c4.)
  if (!req.headers['x-agenfk-ui']) {
    return res.status(403).json({ error: "Forbidden" });
  }
  const jobId = uuidv4();
  const job: UpdateJob = { status: 'running', output: [] };
  updateJobs.set(jobId, job);
  res.status(202).json({ jobId });

  const command = 'npx -y github:cglab-public/agenfk';
  const cwd = os.homedir();

  const child = (releasesUpdateExecImpl ?? exec)(command, { cwd, env: { ...process.env, FORCE_COLOR: '0' }, windowsHide: true });
  child.stdout?.on('data', (d) => job.output.push(d.toString()));
  child.stderr?.on('data', (d) => job.output.push(d.toString()));
  child.on('close', (code) => {
    job.status = code === 0 ? 'success' : 'error';
    job.exitCode = code ?? 1;
    setTimeout(() => updateJobs.delete(jobId), 5 * 60 * 1000);

    /* v8 ignore start */
    if (code === 0) {
      releaseCache = null; // Force fresh version read after update
      // Notify browser then restart server
      io.emit('server_restarting');
      const serverBin = path.join(findProjectRoot(process.cwd()) ?? process.cwd(), 'packages/server/dist/server.js');
      // Spawn a detached shell that waits for current process to exit, then starts new server
      const restarter = spawn('sh', ['-c', `sleep 2 && node ${JSON.stringify(serverBin)}`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      restarter.unref();
      setTimeout(() => process.exit(0), 5000);
    }
    /* v8 ignore stop */
  });
}));

app.get("/releases/update/:jobId", (req: any, res: any) => {
  const job = updateJobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ status: job.status, output: job.output.join(''), exitCode: job.exitCode });
});

/*
 * 4aac7076: the notes of the release that is INSTALLED - what What's New shows.
 * /releases/latest is the newest framework stable (the CLI's tier gate and the
 * update reminder rely on it), so on a beta What's New showed an older
 * stable's notes. A version with no published release (a local build) answers
 * published:false with the releases page, never another version's notes.
 */
app.get("/releases/current", limitBoardRoutes, asyncHandler(async (_req: any, res: any) => {
  const currentVersion = getCurrentVersion();
  if (currentReleaseCache && currentReleaseCache.version === currentVersion
      && (Date.now() - currentReleaseCache.fetchedAt) < currentReleaseCache.ttl) {
    const { data } = currentReleaseCache;
    return data.error ? res.status(502).json(data) : res.json({ ...data, currentVersion });
  }

  const repo = getGitHubRepo();
  const token = getGitHubToken();
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const tag = `v${currentVersion.replace(/^v/, '')}`;

  let data: any;
  try {
    data = (await axios.get(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { headers, timeout: 10_000 })).data;
  } catch (e: any) {
    if (e?.response?.status !== 404) {
      const failure = { error: `Could not read the release notes for ${tag}: ${e?.message ?? e}`, url: `https://github.com/${repo}/releases` };
      currentReleaseCache = { version: currentVersion, data: failure, fetchedAt: Date.now(), ttl: CURRENT_RELEASE_SHORT_TTL };
      return res.status(502).json(failure);
    }
    data = null;
  }

  const releaseData = data
    ? { version: currentVersion, published: true, tagName: data.tag_name ?? tag, name: data.name || tag, body: data.body || '', publishedAt: data.published_at ?? null, url: data.html_url ?? `https://github.com/${repo}/releases/tag/${tag}` }
    : { version: currentVersion, published: false, tagName: tag, name: '', body: '', publishedAt: null, url: `https://github.com/${repo}/releases` };
  currentReleaseCache = { version: currentVersion, data: releaseData, fetchedAt: Date.now(), ttl: data ? RELEASE_CACHE_TTL : CURRENT_RELEASE_SHORT_TTL };
  res.json({ ...releaseData, currentVersion });
}));

app.get("/releases/latest", asyncHandler(async (_req: any, res: any) => {
  const currentVersion = getCurrentVersion();

  if (releaseCache && (Date.now() - releaseCache.fetchedAt) < RELEASE_CACHE_TTL) {
    return res.json({ ...releaseCache.data, currentVersion });
  }

  const repo = getGitHubRepo();
  const token = getGitHubToken();
  const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  try {
    // BUG 022b229a: GitHub's /releases/latest picks by DATE (and can hand back
    // a hub build published without --prerelease, CGLAB-8). This feeds the
    // CLI's tier gate and upgrade nag, so it must name the release `agenfk
    // upgrade` installs: the newest framework stable by VERSION (core's
    // releaseChannel, shared with the CLI's own fallback). Latest is one
    // candidate beside the list; either failing leaves the other. Both run at
    // once, bounded: the CLI waits 3s and the MCP notice 2s for this route.
    const [latestRes, listRes] = await Promise.allSettled([
      axios.get(`https://api.github.com/repos/${repo}/releases/latest`, { headers, timeout: 4000 }),
      axios.get(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers, timeout: 4000 }),
    ]);
    if (latestRes.status === 'rejected' && listRes.status === 'rejected') throw latestRes.reason;
    const candidates: any[] = [
      ...(latestRes.status === 'fulfilled' ? [latestRes.value?.data] : []),
      ...(listRes.status === 'fulfilled' && Array.isArray(listRes.value?.data) ? listRes.value.data : []),
    ];
    const meta: any = newestFrameworkStable(candidates);
    const tagName: string = meta?.tag_name ?? '';
    if (!tagName) {
      // Nothing to report. An empty version is what the CLI reads as "no
      // upgrade available"; a hub tag must never reach it, and must never
      // arrive with a tier attached — `mandatory` exits(1) every CLI call.
      return res.json({
        version: '',
        tagName: null,
        name: null,
        body: '',
        publishedAt: null,
        url: null,
        upgradeTier: 'optional',
        currentVersion,
      });
    }

    // The tier is the strongest among the stables newer than this install
    // (user decision, 022b229a review): a mandatory hotfix on an older line
    // still gates, and `agenfk upgrade` - installing the newest - satisfies it.
    // Read from each tag's raw CLI package.json; a failed read counts optional.
    const tierOf = async (tag: string): Promise<unknown> => {
      try {
        const rawUrl = `https://raw.githubusercontent.com/${repo}/${tag}/packages/cli/package.json`;
        return (await axios.get(rawUrl, { timeout: 2000 })).data?.agenfkUpgradeTier; // bounded: the CLI waits 3s
      } catch {
        return undefined; // non-fatal: optional
      }
    };
    const newer = newerFrameworkStables(candidates, currentVersion);
    const tagsToRead = newer.length ? newer.map((r: any) => r.tag_name as string) : [tagName];
    const upgradeTier = strongestTier(await Promise.all(tagsToRead.map(tierOf)));

    const releaseData = {
      version: tagName.replace(/^v/, ''),
      tagName,
      name: meta.name,
      body: meta.body || '',
      publishedAt: meta.published_at,
      url: meta.html_url,
      upgradeTier,
    };
    releaseCache = { data: releaseData, fetchedAt: Date.now() };
    res.json({ ...releaseData, currentVersion });
  } catch (err: any) {
    console.error('[RELEASE] Failed to fetch latest release:', err.message);
    res.status(502).json({ error: 'Failed to fetch release info', currentVersion });
  }
}));

// ── Static UI bundle (desktop mode) ──────────────────────────────────────────
// The `agenfk up` flow runs `vite preview` on its own port and this server
// stays a pure JSON/WS API. The Electron shell has no use for a second process,
// so it points AGENFK_SERVE_UI at packages/ui/dist and gets one origin for
// assets, REST and Socket.io — which also means the loopback CORS allowlist
// above never has to learn about app:// or file://.

/**
 * Does this directory look like a *built* bundle rather than a source tree?
 *
 * An index.html alone is not enough evidence, and the gap is dangerous:
 * packages/ui/index.html is Vite's entry template, so the one-token typo
 * `AGENFK_SERVE_UI=packages/ui` (for `packages/ui/dist`) would otherwise pass
 * and hand out src/, package.json and the whole node_modules tree over an
 * unauthenticated loopback port that trusts every localhost origin. A build
 * output never contains node_modules or src, so their presence is a reliable
 * "you pointed me at a source root" signal.
 */
const looksLikeUiBundle = (dir: string): boolean => {
  try {
    if (!fs.existsSync(path.join(dir, 'index.html'))) return false;
    return !['node_modules', 'src'].some(d => fs.existsSync(path.join(dir, d)));
  } catch {
    // Unreadable candidate (permissions, broken symlink) — treat as absent.
    return false;
  }
};

/** AGENFK_SERVE_UI values meaning "find the bundle yourself" rather than a path. */
const PROBE_SENTINELS = new Set(['1', 'true', 'auto', 'yes']);

/**
 * Locate a built UI bundle, or null when there isn't one — a bad path degrades
 * to "API only" rather than booting a server that 404s every asset.
 *
 * An `explicit` path is honoured or rejected, never quietly swapped for
 * another bundle: an operator who mistypes AGENFK_SERVE_UI must not end up
 * silently served a different (possibly stale) build than the one they named.
 * Probing the shipped layout happens only when no path is given, or when the
 * value is a sentinel like "1" — which is what someone who read the variable
 * as a boolean flag will actually set.
 */
export function resolveUiDir(explicit?: string | null): string | null {
  if (explicit && !PROBE_SENTINELS.has(explicit.trim().toLowerCase())) {
    return looksLikeUiBundle(explicit) ? explicit : null;
  }
  // One candidate, not two: in both real layouts — a source checkout and the
  // extracted dist tarball — __dirname is <root>/packages/server/dist, so
  // '../../ui/dist' and '../../../packages/ui/dist' name the same directory.
  const shipped = path.resolve(__dirname, '../../ui/dist');
  return looksLikeUiBundle(shipped) ? shipped : null;
}

/**
 * Paths that belong to the API, never to the SPA. Mirrors the proxy list in
 * packages/ui/vite.config.ts — keep the two in step when adding a namespace.
 * This is the belt; the Accept check below is the braces, so a drifted entry
 * costs a browser a JSON 404 rendered as the app shell, not a broken API.
 *
 * Exported so a test can assert it still covers every registered route.
 */
export const API_PATH_PREFIXES = [
  // `/herdr` lists the sessions open in the multiplexer. Without it here, the
  // desktop - which serves the UI from this same origin - answers the API call
  // with index.html and a 200, so `r.ok` is true and the JSON parse is what
  // fails. A guard test in serve-ui.test.ts catches exactly this.
  '/herdr',
  '/api', '/version', '/db', '/backup', '/projects', '/flows', '/prs',
  '/token-events', '/usage', '/session-cards', '/registry', '/items', '/internal', '/jira', '/github',
  '/releases', '/agent-runs', '/active-work', '/settings', '/terminal-sessions', '/socket.io', '/webauthn', '/verify-runs',
  // `/decompositions` reviews a proposed tree and writes nothing. Same trap as
  // `/herdr`: without the prefix the desktop answers it with index.html and a
  // 200, so the caller's `r.ok` is true and the JSON parse is what fails.
  '/decompositions',
  // `/hub/refusals` feeds the board's refusal indicator (#223). The board has
  // no page under /hub, so nothing of the SPA is shadowed by claiming it.
  '/hub',
  // `/airlock` is the Airlock policy, decisions, approvals and learning (GH-294).
  // The board has no page under /airlock, so nothing of the SPA is shadowed.
  '/airlock',
];

/**
 * Serve `uiDir` as a static bundle with an SPA fallback. Must be called after
 * every API route is registered: unmatched paths are what reach the fallback,
 * so a route that already answered (including with its own 404) is never
 * shadowed by index.html.
 */
export function mountStaticUI(targetApp: express.Express, uiDir: string): void {
  // Read the shell once. Serving it from memory avoids res.sendFile()'s
  // "Not Found" 500s if the directory is swapped underneath a running server.
  // Done BEFORE anything is mounted: without a shell there is no SPA to serve,
  // and claiming otherwise would leave GET / with the banner suppressed and no
  // page to replace it — a permanent 404 on the app's front door.
  let indexHtml = '';
  try {
    indexHtml = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  } catch (e) {
    console.warn(`[UI] Failed to read index.html in ${uiDir} — serving API only:`, (e as Error).message);
    return;
  }

  servedUiDir = uiDir;

  targetApp.use(express.static(uiDir, {
    // The shell is served from the snapshot below, on every path including "/".
    // Letting express.static answer "/" off disk too would mean one bundle
    // swap leaves "/" new and every other route old, pointing at deleted
    // hashed assets.
    index: false,
    dotfiles: 'deny',
    setHeaders: (res, filePath) => {
      // Vite content-hashes everything under assets/, so those are safe to
      // pin. Anything else (public/ favicons, manifests) may change in place.
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));

  targetApp.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next();
    // HEAD too: express.static answers HEAD for real files, so rejecting it
    // here would make HEAD and GET disagree on every SPA path.
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (API_PATH_PREFIXES.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
    // Only a client that actually wants a page gets one. An API client on an
    // unknown path still gets its 404 instead of a confusing blob of HTML.
    if (!wantsHtml(req)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    res.type('html').send(indexHtml);
  });

  console.log(`[UI] Serving UI bundle from ${uiDir}`);
}

/* v8 ignore start */
if (process.env.AGENFK_SERVE_UI) {
  const dir = resolveUiDir(process.env.AGENFK_SERVE_UI);
  if (dir) mountStaticUI(app, dir);
  else console.warn(`[UI] AGENFK_SERVE_UI is set but no index.html was found — serving API only.`);
}
/* v8 ignore stop */

// BUG 345e0701: last in the chain, so an error no route caught reaches the CLI
// and MCP as JSON with its message - Express's default answers an HTML page.
// The stack stays in the server log, never in the body.
app.use((err: any, _req: any, res: any, next: any) => {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error('[HTTP] Unhandled route error:', err);
  const message = typeof err?.message === 'string' && err.message ? err.message : 'Internal server error';
  res.status(status).json({ error: message });
});

// ── WebSocket ────────────────────────────────────────────────────────────────
/* v8 ignore start */
io.on('connection', (socket) => {
  console.log('Client connected to WebSockets');
  socket.on('disconnect', () => {
    console.log('Client disconnected from WebSockets');
  });
});
/* v8 ignore stop */

// ── Init and Listen ──────────────────────────────────────────────────────────
/* v8 ignore start */

if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
  initStorage().then(() => {
    // Periodic backup every 30 minutes
    setInterval(() => {
      performBackup().catch(e => console.error('[BACKUP] Periodic backup failed:', e.message));
    }, 30 * 60 * 1000);

    // Backup on clean shutdown
    const shutdown = async () => {
      console.log('[SHUTDOWN] Writing backup before exit...');
      removeServerPortFile();
      hubSyncHandle?.stop();
      if (hubFlusher) {
        await hubFlusher.flush().catch(e => console.error('[HUB] Shutdown drain failed:', (e as Error).message));
      }
      await performBackup().catch(e => console.error('[BACKUP] Shutdown backup failed:', e.message));
      await telemetry.shutdown();
      process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    findAvailablePort(REQUESTED_PORT).then((port) => {
      httpServer.listen(port, BIND_HOST, () => {
        boundPort = port;
        writeServerPortFile(port);
        if (port !== REQUESTED_PORT) {
          console.log(`AgEnFK API Server: requested port ${REQUESTED_PORT} was in use, bound to ${port} instead`);
        }
        console.log(`AgEnFK API Server running on ${BIND_HOST}:${port} (with WebSockets)`);
        // Live Agent Runs: tail registered worker sessions → stream run:event.
        startRunTailer(storage, (b) => io.emit('run:event', b));
        telemetry.capture('server_started', {
          version: getCurrentVersion(),
          storageBackend: 'sqlite',
          nodeVersion: process.version,
          requestedPort: REQUESTED_PORT,
          boundPort: port,
        });
      });
    }).catch((err) => {
      console.error(`[SERVER_START] Could not find a free port starting at ${REQUESTED_PORT}:`, err.message);
      process.exit(1);
    });
  }).catch((err) => {
    // A database that cannot be opened, or a staged restore that is not a
    // whole database (GH-288): say why and stop, rather than serve without one.
    console.error(`[SERVER_START] ${err?.message ?? err}`);
    process.exit(1);
  });
}

/* v8 ignore stop */

export { initStorage, closeStorage, storage, performBackup };
