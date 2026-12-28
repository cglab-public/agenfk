export enum Status {
  IDEAS = "IDEAS",
  TODO = "TODO",
  IN_PROGRESS = "IN_PROGRESS",
  TEST = "TEST",
  REVIEW = "REVIEW",
  DONE = "DONE",
  BLOCKED = "BLOCKED",
  PAUSED = "PAUSED",
  ARCHIVED = "ARCHIVED",
  TRASHED = "TRASHED"
}

export enum ItemType {
  EPIC = "EPIC",
  STORY = "STORY",
  TASK = "TASK",
  BUG = "BUG"
}

// ── Observability: per-turn token telemetry from session-log ingestion ───────
// Populated by packages/server/src/token-ingestion. Replaces agent-self-reported
// per-item token logging entirely.

export const TOKEN_CLIENTS = [
  'claude-code',
  'codex',
  'gemini',
  'cursor',
  'opencode',
  'pi',
  'omp',
  'agy',
] as const;

export type TokenClient = typeof TOKEN_CLIENTS[number];

/**
 * The agents a terminal can be opened with.
 *
 * Distinct from TokenClient above, and deliberately so: that one lists
 * harnesses that report token usage (it includes cursor and opencode, which
 * this app does not launch), while this one lists what the desktop can
 * actually spawn (it includes `shell`, which is not a harness at all).
 * Collapsing them would put a command we cannot run into a menu, or leave one
 * we do run out of validation.
 *
 * It lives in core because the SERVER has to validate it — a recorded session
 * naming something outside this set either fails at restore or becomes a way
 * to influence what gets spawned — while the COMMANDS stay in the desktop
 * package, which is the security boundary that owns them.
 *
 * packages/desktop/src/test/agents.test.ts asserts the two cannot drift.
 */
/**
 * A terminal the user had open, remembered so it can come back.
 *
 * The row outlives the process on purpose. Quitting is the case this exists
 * for, and a killed app runs no shutdown code — so "still recorded" is simply
 * what a session that was open looks like after the fact.
 */
export interface TerminalSession {
  id: string;
  itemId: string;
  projectId?: string;
  agentId: string;
  /**
   * The AGENT's own conversation id, which we generate and hand it at spawn.
   *
   * Not to be confused with the desktop's PTY handle, which is also called a
   * session id and is an entirely different thing: that one identifies a live
   * process and dies with it, this one identifies a conversation and is the
   * only reason a restored terminal is worth anything.
   *
   * Absent for agents that cannot be told their own id — codex has no flag for
   * it — and absent must read as "this one cannot be resumed", never as a
   * missing row.
   */
  agentSessionId?: string;
  /**
   * Whether the terminal was created INSIDE tmux.
   *
   * Identity, not a preference (BUG 63fcf702). A restore that does not know
   * this puts every tab back outside tmux, so the session that survived is
   * orphaned and a second agent starts beside it in the same worktree — and
   * since the replacement tab does not persist either, nothing survives the
   * next close. Each launch could leave another abandoned daemon.
   */
  persist?: boolean;
  /**
   * What the session was created WITH.
   *
   * Also identity, because it is baked into the tmux session NAME. Recording
   * `persist` alone is not enough: a restore assuming prompts-on resolves to
   * the "ask" variant and misses the "auto" session that is actually running.
   */
  autoApprove?: boolean;
  openedAt: string;
}

export const TERMINAL_AGENT_IDS = ['claude-code', 'codex', 'gemini', 'pi', 'omp', 'shell'] as const;
export type TerminalAgentId = typeof TERMINAL_AGENT_IDS[number];

export interface TokenEvent {
  id: string;
  ts: string;                 // ISO timestamp of the model turn
  client: TokenClient;
  sessionId: string;
  turnId?: string;
  model: string;
  input: number;
  cachedInput: number;        // cacheRead + cacheWrite, kept for older readers
  cacheRead?: number;         // input served from the prompt cache
  cacheWrite?: number;        // input written to the prompt cache
  output: number;
  reasoning: number;
  total: number;
  /** Cost the harness itself reported for the turn (pi does), in USD. */
  costUsd?: number;
  /**
   * GH-397: what AgEnFK priced a turn its harness did not price at, in USD,
   * from the public price table when the turn was ingested. Absent when the
   * harness priced the turn, when the table had no price for the model or was
   * unavailable, and on turns ingested before GH-397.
   */
  estimatedCostUsd?: number;
  /**
   * Identity of the turn across files, unique per client (Claude Code's
   * message.id: the same message can be in a session log and its subagent log).
   */
  dedupKey?: string;
  itemId?: string;            // attribution (most-recent active item at ts)
  projectId?: string;
  cwd?: string;                // ingestion-only metadata used before attribution
  sourcePath: string;         // absolute path of the session log file
  /** Which file was at sourcePath (device:inode): a replaced file's offsets are a new file's. */
  sourceFile?: string;
  sourceOffset: number;       // byte/line offset within the file (dedup key)
  /** GH-398: the Claude Code subagent whose transcript holds the turn; absent for the session's own. */
  agentId?: string;
}

export interface TokenEventQuery {
  /** A card's turns; `null` for the turns on no card (GH-394); left out, any. */
  itemId?: string | null;
  projectId?: string;
  sessionId?: string;
  since?: string;
  until?: string;
  client?: TokenClient;
  limit?: number;
}

/**
 * Settings that belong to the INSTALLATION, not to a project.
 *
 * Every field is optional in the wire payload and total here: a key nobody has
 * written reads as its documented default rather than as undefined, because a
 * missing setting is not a false setting and callers should never have to know
 * which of the two they got.
 *
 * Deliberately small. This is not a junk drawer — a value earns a place here
 * only when it is genuinely installation-wide. Per-project preferences stay on
 * the project, and per-run decisions (notably disabling an agent's permission
 * prompts) stay decisions, not stored state.
 */
export interface AppSettings {
  /**
   * Run agent sessions and terminals inside tmux, so they outlive the app.
   *
   * Off by default, and that default is a promise: every session that predates
   * the feature worked without it, so an upgrade must not change how anyone's
   * terminal behaves. Storing it says nothing about whether tmux exists — the
   * preference is the user's decision, availability is a fact about one
   * machine, and the two are combined at the point of use so a choice made on
   * a Mac is not erased by opening the app on Windows.
   */
  tmuxByDefault: boolean;

  /**
   * Say something when an agent stops and waits for a person.
   *
   * The master switch, and the one a user reaches for when the app is being
   * annoying — so it silences every channel below rather than most of them.
   *
   * On by default, which is the one default here that changes an existing
   * install's behaviour, and it is the exception on purpose: this fires only
   * when an agent has published that it is blocked, which is precisely the
   * moment the user wants to be interrupted. The sound stays quiet while the
   * window has focus (see `soundTiming`), so the behaviour an upgrade
   * introduces is a banner on a window the user is not looking at.
   */
  attentionAlerts: boolean;

  /**
   * Make a sound as well as showing a banner.
   *
   * Separate from `osNotifications` because the two cost different things. A
   * sound is intrusive in a shared office; a banner is intrusive in a screen
   * share. Collapsing them into one switch means the only way to stop the one
   * you mind is to stop being told at all.
   */
  attentionSound: boolean;

  /**
   * When that sound is allowed to play.
   *
   * Applies to the SOUND only. The banner's own "when the app is unfocused"
   * rule is decided in the desktop's main process, which is the only side that
   * can see whether the window is actually in front — see
   * packages/desktop/src/main/attentionNotice.ts. Two answers to one question
   * is how a banner ends up suppressed by whichever side was wrong.
   */
  soundTiming: SoundTiming;

  /**
   * Hand the alert to the operating system's own notification centre.
   *
   * Only meaningful in the desktop app, and only when the window is not in
   * front. A browser tab has no such thing, and a preference that silently does
   * nothing there is the shape this repo keeps correcting elsewhere — so the UI
   * says so rather than the setting disappearing.
   */
  osNotifications: boolean;

  /**
   * Projects pinned to the top of the sidebar, in pin order.
   *
   * SERVER-SIDE, and that is a bug fix rather than a preference. The UI is
   * served on `http://127.0.0.1:<port>`, and the port moves when it is taken —
   * localStorage is origin-scoped, so a pinned project silently vanished the
   * moment the port changed. The store is SQLite, so the pin survives the
   * port, the window and the machine.
   *
   * Order is the array's, not a timestamp: pinning is a small reordering of a
   * short list, and "when" is not a fact anyone reads back.
   */
  pinnedProjects: string[];

  /**
   * Keep the board on the project you chose, instead of following a
   * `project_switched` event an agent's work emits.
   *
   * Server-side for the same reason as `pinnedProjects`: localStorage is
   * origin-scoped and the UI's port moves. Which project you were looking at
   * must not be forgotten because 3000 was busy.
   */
  boardPinned: boolean;
  /**
   * f8d0a752: how many suite runs (step captures and the final step's verify
   * command) the server runs at once, across every project - one value for
   * the whole server, not per project. 0 is automatic: half the CPUs, at least
   * 1. Any other whole number is used as given, up to the CPU count; the rest
   * wait in line.
   */
  maxConcurrentSuiteRuns: number;
}

/** The legal values for `soundTiming`, in the order the UI offers them. */
export const SOUND_TIMINGS = ['always', 'unfocused'] as const;
export type SoundTiming = typeof SOUND_TIMINGS[number];

/**
 * The settings whose legal values are a fixed set rather than a type.
 *
 * Every store in this repo validates a setting by comparing `typeof value`
 * against `typeof DEFAULT_APP_SETTINGS[key]`. That is exactly right for a
 * boolean and completely blind for an enum: 'always' and 'whenever' are both
 * strings, so the second one is accepted, stored, read back, and then falls
 * through every `=== 'always'` comparison in the UI to behave as the other
 * option. A setting the user chose that quietly means something else.
 *
 * It lives beside the defaults rather than in the server route because the
 * route is not the only reader — storage rebuilds settings from rows on every
 * read, and would otherwise hand back a value the route would have refused.
 */
const APP_SETTING_VALUES: Partial<Record<keyof AppSettings, readonly unknown[]>> = {
  soundTiming: SOUND_TIMINGS,
};

/**
 * Is this a value that key may hold?
 *
 * One predicate for every key, so a caller never has to remember which settings
 * have a fixed set and which only have a type. Answers `false` for a key that
 * is not a setting at all, because callers pass keys read straight off a JSON
 * body — a predicate that said `true` there would be the hole rather than the
 * guard.
 */
export function isLegalSettingValue(key: keyof AppSettings, value: unknown): boolean {
  // hasOwnProperty through Object.prototype: `'constructor' in DEFAULT_APP_SETTINGS`
  // is true, and the keys arrive from parsed JSON.
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_APP_SETTINGS, key)) return false;
  /*
   * An ARRAY setting needs its own rule. `typeof []` is 'object', so the
   * comparison below would accept any object — `{}`, a number keyed by
   * accident — and the sidebar would then iterate a non-array during render.
   */
  if (key === 'pinnedProjects') {
    return Array.isArray(value) && value.every(v => typeof v === 'string');
  }
  if (typeof value !== typeof DEFAULT_APP_SETTINGS[key]) return false;
  const allowed = APP_SETTING_VALUES[key];
  if (allowed) return allowed.includes(value);
  // A count: `typeof` says number, and so are -1, 2.5 and NaN.
  if (key === 'maxConcurrentSuiteRuns') return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1024;
  return true;
}

/*
 * Deliberately NOT here: whether agents start with their permission prompts
 * disabled.
 *
 * It was, for one commit, and an adversarial review caught what that meant.
 * Everything in AppSettings is written through an unauthenticated local HTTP
 * route, which is fine for a preference whose worst outcome is a terminal that
 * does or does not survive quitting. Disabling permission prompts is not that:
 * it changes the argv of every agent the app spawns afterwards, which is the
 * same class as `verifyCommand` — and verifyCommand has sat behind
 * VERIFY_TOKEN in this server for exactly this reason.
 *
 * A token would have matched the existing posture. Moving it is stronger and
 * simpler: the setting only ever affects terminals the DESKTOP spawns (a
 * browser has no terminals at all), so it lives in the desktop's own prefs,
 * reachable only through the preload IPC. No HTTP route can set it, with or
 * without a token. See packages/desktop/src/main/prefs.ts.
 */

/*
 * Deliberately NOT here either: the path to a custom notification sound.
 *
 * Same line, arrived at from a different direction. Every value in this object
 * is written through an unauthenticated local HTTP route; a PATH written that
 * way is a path any page open on the machine can set, and this one reaches the
 * filesystem. It lives in the desktop's prefs, written by exactly one caller —
 * the main-process file dialog — so the renderer never supplies a path at all.
 * See packages/desktop/src/main/customSound.ts.
 */

/** What an unwritten settings store answers. Also the upgrade contract. */
export const DEFAULT_APP_SETTINGS: AppSettings = {
  tmuxByDefault: false,
  attentionAlerts: true,
  attentionSound: true,
  // Silent while you are looking at the window. A sound aimed at somebody
  // already watching the thing that made it carries no information, and noise
  // with no information is what trains a user to switch the feature off.
  soundTiming: 'unfocused',
  osNotifications: true,
  // Nothing pinned until the user pins something; the sidebar's own order
  // stands. Also the upgrade contract: an install that never had this key
  // reads back as empty rather than as a broken value.
  pinnedProjects: [],
  // Off by default: following the work an agent switches to is the behaviour
  // every install had before this existed. The setting is an opt-in override.
  boardPinned: false,
  maxConcurrentSuiteRuns: 0,
};

/**
 * GH-389: token usage summed over a set of turns. `costUsd` is only what the
 * harnesses reported themselves (pi does); `estimatedCostUsd` what AgEnFK
 * priced the rest at when it ingested them (GH-397); `unpricedTurns` counts
 * the turns with neither, which a reader prices from model and tokens at
 * today's prices, saying so.
 */
export interface UsageTotals {
  turns: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  /** What the harnesses reported themselves (pi). */
  costUsd: number;
  /**
   * GH-397: what AgEnFK priced the other turns at when it ingested them. A
   * reader of a total from before GH-397 treats a missing value as 0.
   */
  estimatedCostUsd: number;
  /** Turns with neither a reported nor an estimated cost. */
  unpricedTurns: number;
}

export interface ModelUsage extends UsageTotals {
  client: string;
  model: string;
}

export interface UsageSummary {
  byModel: ModelUsage[];
  total: UsageTotals;
}

/**
 * GH-389: a card's usage when it closed: every turn charged to it and to its
 * descendants, broken down by the card's own steps.
 */
export interface CardUsage extends UsageSummary {
  byStep: Array<{ step: string; total: UsageTotals }>;
  /** The card plus its descendants. */
  cards: number;
  /**
   * The card's own usage, without its descendants'. The hub adds cards up one
   * by one, so it reads this rather than the subtree total. Absent from
   * versions before it was sent.
   */
  own?: UsageSummary & {
    /** When the snapshot was read: the hub orders a card's snapshots by it. */
    asOf?: string;
  };
  /** False when a closing step's session logs (its own or a descendant's) could not be read in time. */
  complete?: boolean;
  /**
   * The step the card closed in. The total describes the card only while it is
   * still there: a card reopened by any route (verify, PUT, bulk, unarchive)
   * no longer matches, and readers fall back to its step rows.
   */
  atStatus?: string;
}

/** GH-389: the usage of one stay in a step, recorded when the card left it. */
export interface StepUsage extends UsageSummary {
  step: string;
  to: string;
  enteredAt: string;
  leftAt: string;
  /** False when the session logs could not be flushed in time: later turns may be missing. */
  complete: boolean;
}

/** GH-389: one entry of the session-to-card journal token attribution reads. */
export interface SessionCardRow {
  client: string;
  sessionId: string;
  itemId: string | null;
  projectId?: string | null;
  at: string;
}

/**
 * GH-398: a transcript named a card through its own agenfk call (gatekeeper or
 * verify). A Claude Code subagent shares its parent's session id, so claims
 * are kept per transcript: agentId is the subagent's, '' for the parent's.
 */
export interface TranscriptClaimRow {
  client: string;
  sessionId: string;
  agentId: string;
  itemId: string;
  projectId?: string | null;
  at: string;
}

export interface IngestionState {
  sourcePath: string;
  lastOffset: number;
  lastRunAt: string;
  /**
   * JSON the parser saved after its last pass (session id, model, running
   * totals...), so the next pass can start at lastOffset instead of re-reading
   * the file. Absent on states written before it existed.
   */
  parserState?: string;
  /** Identity of the file the state was taken from (device:inode): a different file at the path starts over. */
  fileId?: string;
}

// ── Agent Runs: orchestrated worker transcripts per item ────────────────────

export type RunActor = 'orchestrator' | 'worker' | 'reviewer';
export type RunStatus = 'running' | 'done' | 'failed';

export interface AgentRun {
  id: string;
  itemId: string;
  projectId?: string;
  step: string;                 // flow step the run served (e.g. CREATE_UNIT_TESTS)
  actor: RunActor;              // primary lane for the run
  harness: string;              // e.g. "pi", "claude-code"
  model: string;                // e.g. "qwen3.6:27b"
  sessionId?: string;           // worker session id (pi --session-id)
  sourcePath?: string;          // absolute path of the worker session JSONL (for tailing)
  status: RunStatus;
  verdict?: string;             // orchestrator verdict on the hand-off
  startedAt: string;            // ISO
  endedAt?: string;             // ISO
}

export type RunEventKind = 'dispatch' | 'think' | 'tool' | 'result' | 'diff' | 'verdict' | 'note';

export interface RunEvent {
  id: string;
  runId: string;
  /**
   * Monotonic order within the run, ASSIGNED BY THE STORE when absent.
   *
   * Optional because that is the truth: the hook and the CLI both omit it, and
   * the store assigns the position atomically inside the insert. Declaring it
   * required did not make it present - it only stopped the compiler asking,
   * which is how an entire live transcript came to collapse into one event
   * (BUG 510df783). A caller that knows the real order, like the pi tailer,
   * may still supply one and it wins.
   */
  seq?: number;
  ts: string;                   // ISO
  lane: RunActor;
  kind: RunEventKind;
  tool?: string;                // for kind==='tool': read|bash|write|edit…
  text?: string;                // human-readable text
  payload?: string;             // JSON blob for structured extras (args, diff, etc.)
  tokens?: number;              // optional per-event token count
}

export interface AgentRunQuery {
  itemId?: string;
  projectId?: string;
  sessionId?: string;
  status?: RunStatus;
  limit?: number;
}

// ── Observability: PR sizing (agent-declared, server-shadowed) ──────────────

export interface PrSizing {
  epic: number;
  story: number;
  task: number;
  bug: number;
}

export interface Pr {
  id: string;
  prNumber: number;
  repo: string;              // e.g. "owner/repo"
  itemId: string;
  openedAt: string;
  sizing: PrSizing;          // agent-declared
  sizingDeclaredAt: string;
  sizingShadow?: PrSizing;   // server-computed from item tree, sanity check only
  lastSizingCheckAt?: string;
}

export interface ContextItem {
  id: string;
  path: string;
  description?: string;
  content?: string; // Optional full content, mostly for context window management
}

export interface TestRecord {
  id: string;
  command: string;
  output: string;
  status: "PASSED" | "FAILED";
  executedAt: Date;
  /**
   * The commit the tree was at when this run passed (b29a8b3a).
   *
   * Read back by sibling propagation, which may inherit this green only while
   * the shared tree is still here. Absent on every run recorded before this
   * existed, and a sibling green with no commit does not propagate - a claim
   * the tree cannot back is worse than running the command again.
   */
  commit?: string;
}

export interface ReviewRecord {
  id: string;
  command: string;
  output: string;
  status: "PASSED" | "FAILED";
  executedAt: Date;
}

/** An independent review of a card (CGLAB-381); the reviewer is read from its transcript. */
export interface ReviewRecord381 {
  id: string;
  at: string;
  reviewer: { client: string; sessionId: string; agentId: string | null; transcript: string };
  range: { from: string; to: string };
  findings: Array<{ title: string; state: 'fixed' | 'rejected'; severity?: 'HIGH' | 'MEDIUM' | 'LOW'; reason?: string }>;
  tree?: string | null;
  unreviewed?: unknown;
  unreviewedNotJudged?: unknown;
}

export interface HistoryRecord {
  id: string;
  fromStatus: Status;
  toStatus: Status;
  timestamp: Date;
  user?: string; // Optional for future use
  /** CGLAB-608: flow that was active when the transition happened. */
  flowId?: string;
  /** CGLAB-608: flow revision current at transition time — the score counts only stamped events. */
  flowRevision?: number;
}

export interface CommentRecord {
  id: string;
  content: string;
  author: string;
  timestamp: Date;
  step?: string;
}

/** One change to a setting that decides what a gate checks (CGLAB-378, CGLAB-379). */
export interface GateSettingChange<T> {
  from: T | null;
  to: T | null;
  at: string;
}

/** How the server gets per-test results for a project (CGLAB-379). */
export interface TestReportSetting {
  format: 'vitest-json' | 'junit-xml';
  command: string;
  /** Relative to the tree the command runs in. A single path is a string; multiple suites may declare an array. */
  reportPath: string | string[];
  /** Extra files or directories the tests depend on (helpers, fixtures, setup), hashed into the surface. */
  surface?: string[];
  /**
   * 32045202: globs capture reuse leaves out of the tree's content, unless a
   * test names the file. Absent: every Markdown file (**\/*.md); [] leaves
   * nothing out.
   */
  reuseIgnore?: string[];
  /**
   * a36047ea: the runner's related-tests command, with {files} where the
   * changed files go (e.g. `npx vitest related --run {files}`). With it, a
   * step that changed code runs only the tests those files affect, merged
   * over its entry results; without it, the whole suite.
   */
  relatedCommand?: string;
  /**
   * GH-438: wrap the test command (after `withTestFiles()` / `relatedPlan()`
   * narrowing) in `agenfk airlock exec --cwd <root> -- <cmd>` at execution
   * time (fail-closed if Airlock is unavailable), keeping `command` a clean
   * runner invocation so narrowing still applies.
   */
  sandbox?: boolean;
  /**
   * Optional list of source file extensions (e.g. `[".py"]` or `[".go"]`) that
   * `relatedCommand` can trace through imports. When omitted, defaults to
   * JS/TS and Python (`GRAPH_FILE`).
   */
  relatedExtensions?: string[];
}

/**
 * What a step left behind (CGLAB-379). `exit` is written on every forward
 * verify; `capture` holds per-test results, taken only when a check needs them.
 */
export interface StepRecord {
  step: string;
  /**
   * `record`: a named record a passing check produced (CGLAB-380), e.g. redSet.
   * `approval` / `override`: a person's go-ahead for the step, or their pass of
   * one blocked check with a reason (CGLAB-382). Made from the board only.
   */
  kind: 'exit' | 'capture' | 'record' | 'approval' | 'override' | 'manual-advance';
  at: string;
  head: string | null;
  clean: boolean;
  format?: 'vitest-json' | 'junit-xml' | 'exit-code';
  exitCode?: number | null;
  /** False when per-test results could not be read: they are unavailable, never passed. */
  available?: boolean;
  tests?: Array<{ name: string; file: string; status: 'passed' | 'failed' | 'skipped'; failure?: 'assertion' | 'error' }>;
  brokenFiles?: Array<{ file: string; message: string }>;
  surface?: { files: Record<string, string> };
  /** False when a file the report named could not be found: the surface cannot vouch for it. */
  surfaceComplete?: boolean;
  surfaceMissing?: string[];
  /** Names two or more tests share: left out of `tests`, since a name cannot tell them apart. */
  duplicateNames?: string[];
  parseError?: string;
  /** On an exit record: the checks that let the card leave (CGLAB-380). */
  checks?: StepCheckResult[];
  /** On an exit record: who advanced the card, as its harness reported it (CGLAB-381). */
  actor?: { client: string; sessionId: string; agentId: string | null };
  /** On a `record`: its name and value. */
  name?: string;
  value?: unknown;
  /** On an `approval` or `override`: its id, who made it, and what they wrote. */
  id?: string;
  by?: string;
  note?: string;
  /** On an `approval` or `override`: 'passkey' when signed with an enrolled passkey (CGLAB-383), else 'unverified'. */
  authority?: 'passkey' | 'unverified';
  credentialId?: string;
  /** On an `override`: the check it passes, and why. */
  check?: string;
  reason?: string;
  /** On an `override`: the verdict it was given against; a different failure is not covered. */
  detail?: string;
  /** On a `manual-advance`: the step the board moved the card to, skipping verify. */
  to?: string;
}

/** One check's verdict on a verify (CGLAB-380). */
export interface StepCheckResult {
  id: string;
  step: string;
  source: 'universal' | 'role' | 'flow';
  severity: 'block' | 'warn';
  params: Record<string, string>;
  outcome: 'pass' | 'fail' | 'unavailable' | 'n/a' | 'deferred';
  detail: string;
  blocking: boolean;
  /** Set when a person passed this blocked check with a reason (CGLAB-382). */
  overridden?: { id: string; by: string; at: string; reason: string };
}

export interface Project {
  id: string;
  name: string;
  description?: string;
  verifyCommand?: string; // Project-level verification command (e.g. "npm run build && npm test")
  /** Every change to verifyCommand, oldest first (CGLAB-378). */
  verifyCommandChanges?: GateSettingChange<string>[];
  testReport?: TestReportSetting;
  /** Every change to testReport, oldest first (CGLAB-379). */
  testReportChanges?: GateSettingChange<TestReportSetting>[];
  /**
   * What makes a freshly cut worktree usable (CGLAB-203).
   *
   * A new worktree has no `node_modules`, and nothing is ever INFERRED to fill
   * it: `npm ci` is the obvious guess from a lockfile, runs for minutes, and is
   * wrong for any repo needing a build step or another package manager first.
   * Absent means the worktree is handed over with its dependencies missing and
   * SAYS so, which is the honest outcome.
   *
   * Privileged exactly like `verifyCommand`, and for the same reason: it is a
   * shell string this machine later runs, so it is refused by `PUT /projects/:id`
   * and set only through the internal-token endpoint.
   */
  setupCommand?: string;
  flowId?: string;        // ID of the active Flow for this project (falls back to DEFAULT_FLOW)
  projectRoot?: string;   // Absolute path to the project's root directory (set automatically by MCP on validate)
  /** Give each item its own git worktree when it enters a working step (CGLAB-166). */
  autoWorktree?: boolean;
  /** Overrides the flow's verifyAtScope for this project (7ddeaf7c). Unset: the flow's. */
  verifyAtScope?: 'worktree' | 'project';
  /** At most one suite run at a time in this project, on top of the server-wide limit (7ddeaf7c): for suites that share a database or fixed ports. */
  exclusiveSuite?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface BaseItem {
  id: string;
  projectId: string; // Every item belongs to a project
  type: ItemType;
  title: string;
  description: string;
  status: Status;
  assignee?: string;
  context?: ContextItem[];
  reviews?: ReviewRecord[];
  /** Independent reviews of this card (CGLAB-381); the reviewer is read from its transcript. Server-written only. */
  reviewRecords?: ReviewRecord381[];
  tests?: TestRecord[];
  /** Server-written only; PUT /items/:id never accepts it (CGLAB-379). */
  stepRecords?: StepRecord[];
  /**
   * GH-389: the usage of each step this card left, one row per state change
   * (a re-entered step gets a new row). Server-written only.
   */
  usageByStep?: StepUsage[];
  /** GH-389: the card's usage (with its descendants') when it closed. Server-written only. */
  cardUsage?: CardUsage;
  /** The last verify's check results (CGLAB-380). Server-written only. */
  lastChecks?: { step: string; at: string; blocked: boolean; results: StepCheckResult[] };
  history?: HistoryRecord[];
  comments?: CommentRecord[];
  createdAt: Date;
  updatedAt: Date;
  parentId?: string; // For hierarchy (Story -> Epic, Task -> Story)
  previousStatus?: Status; // To restore status after unarchiving
  implementationPlan?: string; // Markdown implementation plan
  sortOrder?: number; // Position within column for prioritization
  externalId?: string | null; // Reference to external systems (e.g. JIRA key); null clears it
  externalUrl?: string | null; // Link to external system; null clears it
  branchName?: string; // Git branch associated with this item
  /**
   * Directory of this item's git worktree (CGLAB-166), when it has one.
   * Recorded rather than derived so a caller can tell "never created" from
   * "created, then deleted by hand".
   */
  worktreePath?: string;
  /**
   * Where the card chose to run (686fdbf6), set by `agenfk update --worktree`:
   * 'root' (the project root, whatever worktree its parents have) or the path
   * of a checkout of the project's repository, as git lists it. Unset: its own
   * worktree, else its nearest ancestor's. Kept apart from worktreePath on
   * purpose: that one is a checkout agenfk CREATED and may remove or prune; a
   * chosen tree may be a person's checkout or another card's worktree, and
   * nothing that manages worktrees may touch it.
   */
  worktreeChoice?: string;
  /**
   * Consecutive failed attempts on this card (CGLAB-202).
   *
   * The count belongs to the CARD, not to the attempt that discovered it - a
   * fresh dispatch by another route answers the same, which is what makes the
   * breaker a breaker rather than a decoration. At three, `mayDispatch`
   * refuses the card and the fan-out sheet shows it `circuit-broken`: the
   * point is to turn a repeated failure into A PERSON LOOKING.
   *
   * Written by the SERVER only (a run ending `failed` increments it; reaching
   * DONE clears it), for the same reason `endedAt` is: a limit the party it
   * limits can lift is not a limit. Absent on every card that predates the
   * field, and an unknown history is not a history of failure.
   */
  failureCount?: number;
  prUrl?: string; // Pull request URL
  prNumber?: number; // Pull request number
  prStatus?: 'open' | 'merged' | 'closed' | 'draft'; // Pull request status
}

export interface Epic extends BaseItem {
  type: ItemType.EPIC;
  children?: string[]; // IDs of Stories
}

export interface Story extends BaseItem {
  type: ItemType.STORY;
  children?: string[]; // IDs of Tasks/Bugs
  epicId?: string; // Parent Epic
}

export interface Task extends BaseItem {
  type: ItemType.TASK;
  storyId?: string; // Parent Story
}

export interface Bug extends BaseItem {
  type: ItemType.BUG;
  storyId?: string; // Parent Story
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
}

export type AgEnFKItem = Epic | Story | Task | Bug;

// ── GitHub Integration ──────────────────────────────────────────────

export interface GitHubRepoMapping {
  owner: string;
  repo: string;
}

/** Stored in ~/.agenfk/config.json under the "github" key */
export interface GitHubConfig {
  repos: Record<string, GitHubRepoMapping>; // keyed by projectId
}

// ── Flow Model ───────────────────────────────────────────────────────────────

export interface FlowStep {
  id: string;
  name: string;           // Internal name / key (e.g. "in_progress")
  label: string;          // Display label (e.g. "In Progress")
  order: number;          // Sort position in the flow
  exitCriteria?: string;  // Human-readable criteria to leave this step
  color?: string;         // Optional hex color for the step (e.g. "#3b82f6")
  icon?: string;          // Optional icon key (e.g. "zap", "check") for display in the Kanban column header
  isAnchor?: boolean;     // True for TODO (first) and DONE (last) — cannot be deleted or reordered
  /** @deprecated Use isAnchor instead. Kept for backwards compatibility. */
  isSpecial?: boolean;    // True for terminal steps like DONE, BLOCKED, ARCHIVED
  /** What the step is (CGLAB-380): brings built-in checks. See flowChecks.ts. */
  role?: import('./flowChecks').StepRole | null;
  /** Checks the flow adds to this step (CGLAB-380). A flow can add, never remove; only the hub switches off (disabledChecks). */
  checks?: import('./flowChecks').StepCheckRef[] | null;
  /** Resolved check ids this step switches off (CGLAB-428). Only a flow the org's hub delivered may carry any. */
  disabledChecks?: string[] | null;
  /** Commit the card's work when it leaves this step (CGLAB-388). */
  autoCommit?: boolean | null;
  /** With autoCommit: refuse to leave the step when that commit does not happen. */
  requireCommit?: boolean | null;
}

export interface Flow {
  id: string;
  name: string;
  description?: string;
  version?: string;
  steps: FlowStep[];
  createdAt: Date;
  updatedAt: Date;
  /** Origin of the flow row. 'local' (default) is editable on the client; 'hub' is read-only and reconciled from a corp Hub. */
  source?: 'local' | 'hub';
  /** Hub's flow id when source='hub'. Used by the reconciler to map remote → local. */
  hubFlowId?: string;
  /** Monotonic version number on the Hub side; bumps on every Hub-side update. */
  hubVersion?: number;
  /** 'registry' when installed from the community registry: its command checks never run (efcacdeb). */
  origin?: 'registry';
  /** Where the project's suite runs: every card's final step ('leaf', default) or once at the top-level card ('parent'). See verifyAt.ts. */
  verifyAt?: 'leaf' | 'parent';
  /** How far 'parent' reaches: a parent in the same tree ('worktree', default) or any open parent in the project ('project'). See verifyAt.ts. */
  verifyAtScope?: 'worktree' | 'project';
  /** CGLAB-607: which immutable revision this read came from (max revision when served current). */
  revision?: number;
}

/** CGLAB-607: one immutable historical revision of a flow. */
export interface FlowRevision {
  revision: number;
  flow: Flow;
  createdAt: Date;
}

export interface PauseSnapshot {
  id: string;
  itemId: string;
  projectId: string;
  status: Status;                // Item's status at time of pause
  summary: string;               // Agent-written summary of work done and what's left
  filesModified: string[];       // List of files changed
  branchName?: string;           // Git branch at pause time
  gitDiff?: string;              // Condensed diff of uncommitted changes
  resumeInstructions: string;    // Agent-written instructions for the next agent
  pausedAt: Date;
  resumedAt?: Date;              // Set when resumed
}
