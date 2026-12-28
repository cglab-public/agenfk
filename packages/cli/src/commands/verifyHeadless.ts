import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { execFileSync, spawn } from 'child_process';
import { v4 as uuidv4 } from 'uuid';
import {
  CHECK_CATALOGUE,
  ROLE_BUILTINS,
  checkDef,
  computeSizingFromItems,
  createOutputCapture,
  evaluateChecks,
  formatCheckResults,
  needsCapture,
  parseFindings,
  parseJunitXml,
  parseVitestJson,
  prSizeBucket,
  prSizePoints,
  readTranscriptIdentity,
  resolveStepChecks,
  surfaceOf,
  transcriptRoot,
  type CaptureRecord,
  type CheckMeta,
  type CheckResult,
  type CheckSeverity,
  type EngineContext,
  type Finding,
  type ParsedReport,
  type RecordName,
  type ResolvedCheck,
  type SizeBucket,
  type SizeInput,
  type SizingCounts,
  type StepCheckRef,
  type TreeWarning,
} from '@agenfk/core';
import { EXEC_CANNOT_SANDBOX } from '../airlock/exec';

export const HEADLESS_STEP_ROLES = ['test-authoring', 'coding', 'refactoring', 'review'] as const;
export type HeadlessStepRole = typeof HEADLESS_STEP_ROLES[number];

export interface HeadlessReviewActor {
  client?: string;
  sessionId?: string;
  agentId?: string | null;
  model?: string;
  edits?: string[];
  advancedCards?: boolean;
}

export interface HeadlessReviewRecordInput {
  id?: string;
  at?: string;
  reviewer?: HeadlessReviewActor;
  transcript?: string;
  range?: { from: string; to: string };
  findings?: unknown;
  lenses?: string[];
  tree?: string | null;
  unreviewed?: { lines: number; files: string[] };
  unreviewedNotJudged?: string;
}

export interface HeadlessTestSurface {
  files: Record<string, string>;
  scope: string | null;
  complete: boolean;
  declared: string[];
  head: string | null;
}

export interface HeadlessContext {
  stepEntryTests?: CaptureRecord | null;
  redSet?: string[] | null;
  testSurface?: Partial<HeadlessTestSurface> | null;
  authoredTests?: string[] | null;
  baseRef?: string | null;
  entryHead?: string | null;
  testPaths?: string[];
  ignoredPaths?: string[];
  testReportPath?: string;
  testReportFormat?: 'vitest-json' | 'junit-xml';
  capture?: CaptureRecord | null;
  checks?: StepCheckRef[];
  stepName?: string;
  authorModel?: string;
  reviewerModel?: string;
  author?: HeadlessReviewActor;
  authors?: HeadlessReviewActor[];
  reviewRecord?: HeadlessReviewRecordInput;
  reviewRecords?: HeadlessReviewRecordInput[];
  descendantCommits?: string[];
  treeWarnings?: TreeWarning[];
  items?: Array<{ id: string; type: string; parentId?: string | null }>;
  sizing?: SizeInput & { epic?: number; story?: number };
  card?: {
    id?: string;
    title?: string;
    type?: string;
    owner?: string | null;
    link?: string | null;
    projectId?: string;
  };
  repo?: string;
  commandRevision?: number | null;
  commandTimeoutMs?: number;
  receiptsMode?: 'shadow' | 'enforce' | null;
}

export interface HeadlessSnapshot {
  stepEntryTests: CaptureRecord | null;
  redSet: string[] | null;
  testSurface: HeadlessTestSurface | null;
  authoredTests: string[] | null;
  baseRef: string | null;
}

export interface HeadlessPrSizing {
  bucket: SizeBucket;
  points: number;
  counts: SizingCounts;
}

export interface HeadlessCiReceipt {
  id: string;
  kind: 'verification' | 'review';
  version: 1;
  repo: string | null;
  receiptsMode: 'shadow' | 'enforce' | null;
  card: {
    id: string | null;
    title: string | null;
    type: string | null;
    closedAt?: string;
    owner: string | null;
    closedBy?: { name: string | null; email: string | null };
    recordedBy?: { name: string | null; email: string | null };
    link: string | null;
  };
  execution?: {
    id: string;
    command: string;
    commandRevision: number | null;
    exitCode: number;
    startedAt: string;
    finishedAt: string;
    logPath: null;
  };
  review?: {
    recordId: string;
    recordedAt: string;
    reviewer: { client: string; sessionId: string; agentId: string | null; model?: string };
    authors: Array<{ client: string; sessionId: string; agentId: string | null }>;
    independence: { outcome: string; detail: string };
    range: { from: string; to: string };
    lenses: string[];
    findings: Finding[];
    fixesAfterReview: { lines: number; files: string[] } | null;
    transcriptSha256: string | null;
  };
  humanGates?: Array<{ kind: 'approval' | 'override'; step: string | null; at: string | null }>;
  content: {
    commit: string | null;
    gitTree: string | null;
    treeState?: null;
    treeStateVersion?: number;
  };
  reusable: boolean;
  notReusableReason?: string | null;
}

export interface HeadlessReviewBrief {
  baseRef: string | null;
  head: string | null;
  changedFiles: string[];
  authorModel?: string;
  reviewerModel?: string;
}

export interface HeadlessVerifyResult {
  passed: boolean;
  stepRole: HeadlessStepRole;
  exitCode: number;
  workdir: string;
  results: CheckResult[];
  snapshot: HeadlessSnapshot;
  ciReceipt?: HeadlessCiReceipt;
  prSizing: HeadlessPrSizing;
  reviewBrief?: HeadlessReviewBrief;
  error?: string;
}

export interface HeadlessCommandRequest {
  command: string;
  cwd: string;
  sandbox: boolean;
  projectId?: string;
}

export interface HeadlessCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface HeadlessArgvRequest {
  argv: string[];
  cwd: string;
  timeoutMs: number;
  sandbox: boolean;
  projectId?: string;
}

export interface HeadlessArgvResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut?: boolean;
  notFound?: boolean;
}

export interface HeadlessVerifyOptions {
  stepRole: string;
  workdir?: string;
  flowPath?: string;
  contextPath?: string;
  verifyCmd?: string;
  sandbox?: boolean;
  json?: boolean;
  commandTimeoutMs?: number;
  execCommand?: (req: HeadlessCommandRequest) => Promise<HeadlessCommandResult>;
  execArgv?: (req: HeadlessArgvRequest) => Promise<HeadlessArgvResult>;
}

const ENGINE_RECORDS: ReadonlySet<RecordName> = new Set(['stepEntryTests']);

export function isHeadlessStepRole(role: string): role is HeadlessStepRole {
  return (HEADLESS_STEP_ROLES as readonly string[]).includes(role);
}

function runGit(args: string[], opts?: { maxBuffer?: number }): string {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: opts?.maxBuffer ?? 64 * 1024 * 1024,
    windowsHide: true,
  });
}

function gitOptional(workdir: string, args: string[]): string | null {
  try {
    return runGit(['-C', workdir, ...args]).trim() || null;
  } catch {
    return null;
  }
}

function listWorkdirFiles(workdir: string): string[] {
  try {
    const tracked = runGit(['-C', workdir, 'ls-files', '-z']).split('\0').filter(Boolean);
    const untracked = runGit(['-C', workdir, 'ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    return [...new Set([...tracked, ...untracked])];
  } catch {
    return [];
  }
}

const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const COMMAND_OUTPUT_TAIL_MAX = 8192;
const COMMAND_DETAIL_MAX = 500;
const COMMAND_BUFFER_CAP = 16 * 1024 * 1024;

function commandEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (!k.startsWith('AGENFK_')) out[k] = v;
  }
  return out;
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function formatCommandLine(argv: readonly string[]): string {
  return argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');
}

function tailOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= COMMAND_OUTPUT_TAIL_MAX) return trimmed;
  return `…${trimmed.slice(-COMMAND_OUTPUT_TAIL_MAX)}`;
}

function withCommandOutput(line: string, output: string): string {
  if (!output) return line;
  const room = COMMAND_DETAIL_MAX - line.length - 2;
  if (room <= 0) return line;
  return `${line}\n${output.length > room ? `…${output.slice(-(room - 1))}` : output}`;
}

function resolveCommandTimeoutMs(optionMs?: number, contextMs?: number): number {
  if (typeof optionMs === 'number' && Number.isFinite(optionMs) && optionMs > 0) return optionMs;
  if (typeof contextMs === 'number' && Number.isFinite(contextMs) && contextMs > 0) return contextMs;
  const envMs = Number(process.env.AGENFK_COMMAND_CHECK_TIMEOUT_MS);
  if (Number.isFinite(envMs) && envMs > 0) return envMs;
  return DEFAULT_COMMAND_TIMEOUT_MS;
}

function defaultExecArgv(req: HeadlessArgvRequest): Promise<HeadlessArgvResult> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let timedOut = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;

    const useGroup = process.platform !== 'win32';
    let child;
    try {
      if (req.sandbox) {
        if (process.platform === 'win32') {
          resolve({
            exitCode: EXEC_CANNOT_SANDBOX,
            stdout: '',
            stderr: '[agenfk airlock] Airlock has no sandbox on Windows to run commands in. The command was not run.',
            durationMs: Date.now() - startedAt,
          });
          return;
        }
        const cliEntry = path.resolve(__dirname, '../../bin/agenfk.js');
        if (!fs.existsSync(cliEntry)) {
          resolve({
            exitCode: EXEC_CANNOT_SANDBOX,
            stdout: '',
            stderr: `[agenfk airlock] agenfk CLI entry not found at ${cliEntry}. The command was not run.`,
            durationMs: Date.now() - startedAt,
          });
          return;
        }
        const args = [cliEntry, 'airlock', 'exec', '--no-process-group', '--cwd', req.cwd];
        if (req.projectId) args.push('--project-id', req.projectId);
        args.push('--', req.argv.map(shellQuote).join(' '));
        child = spawn(process.execPath, args, {
          cwd: req.cwd,
          detached: useGroup,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        child = spawn(req.argv[0], req.argv.slice(1), {
          cwd: req.cwd,
          env: commandEnv(),
          detached: useGroup,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
    } catch (err: any) {
      resolve({
        exitCode: req.sandbox ? EXEC_CANNOT_SANDBOX : null,
        stdout: '',
        stderr: err?.message ?? String(err),
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const appendBounded = (prev: string, text: string): string => {
      const next = prev + text;
      if (next.length > COMMAND_BUFFER_CAP) {
        return next.slice(-COMMAND_OUTPUT_TAIL_MAX * 4);
      }
      return next;
    };

    child.stdout?.on('data', (chunk: Buffer) => { stdout = appendBounded(stdout, stdoutDecoder.write(chunk)); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr = appendBounded(stderr, stderrDecoder.write(chunk)); });

    const killGroup = () => {
      try {
        if (useGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
      }
    };

    const flushAndDone = (result: Omit<HeadlessArgvResult, 'stdout' | 'stderr'>, extraStderr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (grace) clearTimeout(grace);
      const finalStdout = appendBounded(stdout, stdoutDecoder.end());
      let finalStderr = appendBounded(stderr, stderrDecoder.end());
      if (extraStderr) {
        finalStderr = finalStderr ? `${finalStderr}\n${extraStderr}` : extraStderr;
      }
      resolve({ ...result, stdout: finalStdout, stderr: finalStderr });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        flushAndDone({
          exitCode: null,
          durationMs: Date.now() - startedAt,
          timedOut: true,
        });
      }, 500);
    }, req.timeoutMs);

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') {
        flushAndDone({
          exitCode: req.sandbox ? EXEC_CANNOT_SANDBOX : null,
          durationMs: Date.now() - startedAt,
          notFound: true,
        }, stderr ? undefined : err.message);
        return;
      }
      flushAndDone({
        exitCode: req.sandbox ? EXEC_CANNOT_SANDBOX : null,
        durationMs: Date.now() - startedAt,
      }, err.message);
    });

    const finish = (code: number | null) => {
      flushAndDone({
        exitCode: timedOut ? null : (code ?? (req.sandbox ? EXEC_CANNOT_SANDBOX : null)),
        durationMs: Date.now() - startedAt,
        ...(timedOut ? { timedOut: true } : {}),
      });
    };

    child.on('exit', (code) => {
      clearTimeout(timer);
      if (useGroup && !req.sandbox) killGroup();
      if (!grace) {
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(code);
        }, 500);
      }
    });

    child.on('close', (code) => finish(code));
  });
}

function defaultExecCommand(req: HeadlessCommandRequest): Promise<HeadlessCommandResult> {
  return new Promise((resolve) => {
    const stdoutCap = createOutputCapture({ fd: null });
    const stderrCap = createOutputCapture({ fd: null });

    let child;
    if (req.sandbox) {
      const cliEntry = path.resolve(__dirname, '../../bin/agenfk.js');
      const args = [cliEntry, 'airlock', 'exec', '--cwd', req.cwd];
      if (req.projectId) args.push('--project-id', req.projectId);
      args.push('--', req.command);
      child = spawn(process.execPath, args, {
        cwd: req.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } else if (process.platform === 'win32') {
      child = spawn('cmd.exe', ['/d', '/s', '/c', `"${req.command}"`], {
        cwd: req.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else {
      child = spawn('/bin/sh', ['-c', req.command], {
        cwd: req.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    }

    child.stdout?.on('data', (chunk: Buffer) => stdoutCap.write(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderrCap.write(chunk));

    child.on('error', (err) => {
      stderrCap.note(err.message);
      const out = stdoutCap.end();
      const errOut = stderrCap.end();
      resolve({
        exitCode: req.sandbox ? EXEC_CANNOT_SANDBOX : 1,
        stdout: out.head,
        stderr: errOut.head,
      });
    });

    child.on('close', (code) => {
      const out = stdoutCap.end();
      const errOut = stderrCap.end();
      resolve({
        exitCode: code ?? (req.sandbox ? EXEC_CANNOT_SANDBOX : 1),
        stdout: out.head,
        stderr: errOut.head,
      });
    });
  });
}

function readJsonFile<T>(filePath: string, label: string): T {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} file not found: ${resolved}`);
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  try {
    return JSON.parse(raw) as T;
  } catch (e: any) {
    throw new Error(`Invalid JSON in ${label} file ${resolved}: ${e?.message ?? e}`);
  }
}

function extractJsonObject(text: string): string {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text;
}

function extractXmlPayload(text: string): string {
  const start = text.indexOf('<');
  const end = text.lastIndexOf('>');
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  return text;
}

export function tryParseTestReport(
  text: string,
  root: string,
  format?: 'vitest-json' | 'junit-xml',
): { parsed: ParsedReport; format: 'vitest-json' | 'junit-xml' } | { parseError: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  if (format === 'vitest-json') {
    try {
      return { parsed: parseVitestJson(extractJsonObject(trimmed), root), format: 'vitest-json' };
    } catch (e: any) {
      return { parseError: `failed to parse vitest-json report: ${e?.message ?? e}` };
    }
  }
  if (format === 'junit-xml') {
    try {
      return { parsed: parseJunitXml(extractXmlPayload(trimmed), root), format: 'junit-xml' };
    } catch (e: any) {
      return { parseError: `failed to parse junit-xml report: ${e?.message ?? e}` };
    }
  }

  if (trimmed.includes('"testResults"')) {
    try {
      return { parsed: parseVitestJson(extractJsonObject(trimmed), root), format: 'vitest-json' };
    } catch {
      // fall through
    }
  }
  if (trimmed.includes('<testsuite')) {
    try {
      return { parsed: parseJunitXml(extractXmlPayload(trimmed), root), format: 'junit-xml' };
    } catch {
      // fall through
    }
  }
  return null;
}

function withDefaults(id: string, params: Record<string, unknown> | undefined): Record<string, string> {
  const d = CHECK_CATALOGUE[id];
  if (!d) return {};
  const given = params && typeof params === 'object' ? params : {};
  const out: Record<string, string> = {};
  for (const [k, p] of Object.entries(d.params)) {
    const v = given[k];
    out[k] = p.kind === 'argv'
      ? (Array.isArray(v) ? JSON.stringify(v) : p.default)
      : typeof v === 'string' ? v : p.default;
  }
  return out;
}

function buildResolvedRef(
  ref: StepCheckRef,
  stepName: string,
  source: 'role' | 'flow',
  availableRecords: ReadonlySet<RecordName>,
): ResolvedCheck | null {
  const d = CHECK_CATALOGUE[ref.id];
  if (!d) return null;
  const params = withDefaults(ref.id, ref.params);
  const id = d.params.name?.kind === 'name' && params.name ? `${d.id}:${params.name}` : d.id;
  const missing = d.requires(params).filter((rec) => !ENGINE_RECORDS.has(rec) && !availableRecords.has(rec));
  const severity: CheckSeverity = source === 'flow' && (ref.severity === 'warn' || ref.severity === 'block')
    ? ref.severity
    : d.defaultSeverity;
  return {
    id,
    params,
    severity,
    source,
    step: stepName,
    applicable: missing.length === 0,
    ...(missing.length ? { missing } : {}),
  };
}

function resolveHeadlessChecksInternal(
  stepRole: HeadlessStepRole,
  context: HeadlessContext,
  rawFlow: any,
  flowPath?: string,
): ResolvedCheck[] {
  const availableRecords = new Set<RecordName>();
  if (Array.isArray(context.redSet)) availableRecords.add('redSet');
  if (context.testSurface && typeof context.testSurface === 'object') availableRecords.add('testSurface');
  if (Array.isArray(context.authoredTests) || Array.isArray(context.stepEntryTests?.tests)) {
    availableRecords.add('authoredTests');
  }

  let resolved: ResolvedCheck[] = [];
  let stepName = context.stepName ?? stepRole;

  if (flowPath) {
    const steps: any[] = Array.isArray(rawFlow) ? rawFlow : Array.isArray(rawFlow?.steps) ? rawFlow.steps : [];
    if (!steps.length) {
      throw new Error(`Flow file ${flowPath} contains no steps.`);
    }
    const matched = context.stepName
      ? steps.find((s) => s && typeof s === 'object' && s.name === context.stepName)
      : steps.find((s) => s && typeof s === 'object' && s.role === stepRole);
    if (!matched) {
      throw new Error(`Flow file ${flowPath} has no step matching role '${stepRole}'.`);
    }
    stepName = String(matched.name ?? stepRole);
    resolved = resolveStepChecks(steps, stepName)
      .filter((c) => c.source !== 'universal' && c.id !== 'human-approval' && c.id !== 'server-owned-verify')
      .map((c) => {
        if (c.applicable) return c;
        const stillMissing = (c.missing ?? []).filter((rec) => !ENGINE_RECORDS.has(rec) && !availableRecords.has(rec));
        if (stillMissing.length === 0) {
          const { missing: _m, ...rest } = c;
          return { ...rest, applicable: true };
        }
        return { ...c, missing: stillMissing };
      });
  } else {
    for (const ref of ROLE_BUILTINS[stepRole]) {
      const c = buildResolvedRef(ref, stepName, 'role', availableRecords);
      if (c) resolved.push(c);
    }
  }

  for (const extra of context.checks ?? []) {
    const c = buildResolvedRef(extra, stepName, 'flow', availableRecords);
    if (!c) continue;
    const exists = resolved.some(
      (r) => r.id === c.id && (c.id.startsWith('command-check:') || JSON.stringify(r.params) === JSON.stringify(c.params)),
    );
    if (!exists) resolved.push(c);
  }

  return resolved;
}

export function resolveHeadlessChecks(
  stepRole: HeadlessStepRole,
  context: HeadlessContext,
  flowPath?: string,
): ResolvedCheck[] {
  const rawFlow = flowPath ? readJsonFile<any>(flowPath, 'flow') : undefined;
  return resolveHeadlessChecksInternal(stepRole, context, rawFlow, flowPath);
}

async function runHeadlessCommandChecks(
  commandChecks: readonly ResolvedCheck[],
  opts: {
    workdir: string;
    flowOrigin: unknown;
    timeoutMs: number;
    sandbox: boolean;
    projectId?: string;
    execArgv: (req: HeadlessArgvRequest) => Promise<HeadlessArgvResult>;
  },
): Promise<{ commandResults: NonNullable<EngineContext['commandResults']> } | { sandboxError: string }> {
  const commandResults: NonNullable<EngineContext['commandResults']> = {};
  for (const c of commandChecks) {
    let argv: unknown;
    try {
      argv = JSON.parse(c.params.argv);
    } catch {
      argv = null;
    }
    if (
      !Array.isArray(argv)
      || argv.length === 0
      || argv.length > 64
      || !argv.every((a): a is string => typeof a === 'string' && a.length > 0 && a.length <= 4096 && !a.includes('\0'))
    ) {
      commandResults[c.id] = {
        outcome: 'unavailable',
        detail: 'invalid command-check argv: must be a non-empty array of non-empty strings without NUL bytes',
        meta: { ran: false },
      };
      continue;
    }
    const shown = formatCommandLine(argv);
    if (opts.flowOrigin === 'registry') {
      commandResults[c.id] = {
        outcome: 'fail',
        detail: `not run: this flow was installed from the community registry, and only flows from your org's hub or made on this machine may run commands. Publish it through your hub, or copy it into a local flow, to use ${shown}.`,
        meta: { ran: false },
      };
      continue;
    }
    if (c.params.approval === 'person') {
      commandResults[c.id] = {
        outcome: 'fail',
        detail: `not run: command ${shown} requires a person's passkey approval on the board (approval: person), which is unavailable in headless mode.`,
        meta: { ran: false },
      };
      continue;
    }
    const r = await opts.execArgv({
      argv,
      cwd: opts.workdir,
      timeoutMs: opts.timeoutMs,
      sandbox: opts.sandbox,
      projectId: opts.projectId,
    });
    if (opts.sandbox && r.exitCode === EXEC_CANNOT_SANDBOX) {
      const error = r.stderr.trim() || r.stdout.trim() || 'Airlock sandbox could not start (exit 125). The command was not run.';
      return { sandboxError: error };
    }
    const combined = r.stdout && r.stderr && !r.stdout.endsWith('\n')
      ? `${r.stdout}\n${r.stderr}`
      : `${r.stdout}${r.stderr}`;
    const output = tailOutput(combined);
    const meta: CheckMeta = {
      ran: true,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      output,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(r.notFound ? { notFound: true } : {}),
    };
    if (r.exitCode === 0) {
      commandResults[c.id] = {
        outcome: 'pass',
        detail: withCommandOutput(`${shown} exited 0`, output),
        meta,
      };
    } else {
      const summary = r.notFound
        ? `${shown}: program not found (${argv[0]})`
        : withCommandOutput(
            `${shown} ${r.timedOut ? 'timed out' : `exited ${r.exitCode ?? 'without a code (killed)'}`}`,
            output,
          );
      commandResults[c.id] = {
        outcome: 'fail',
        detail: summary,
        meta,
      };
    }
  }
  return { commandResults };
}

function normalizeCapture(
  cap: CaptureRecord | null | undefined,
  testPaths: string[],
): CaptureRecord | null {
  if (!cap) return null;
  const hasTests = Array.isArray(cap.tests);
  return {
    ...cap,
    available: cap.available ?? hasTests,
    ...(cap.surface ? {
      surfaceScope: cap.surfaceScope ?? 'declared',
      surfaceComplete: cap.surfaceComplete ?? true,
      surfaceDeclared: cap.surfaceDeclared ?? testPaths,
    } : {}),
  };
}

function computeHeadlessPrSizing(context: HeadlessContext): HeadlessPrSizing {
  let counts: SizingCounts;
  if (Array.isArray(context.items) && context.items.length > 0) {
    counts = computeSizingFromItems(context.items);
  } else if (context.sizing) {
    counts = {
      epic: context.sizing.epic ?? 0,
      story: context.sizing.story ?? 0,
      task: context.sizing.task ?? 0,
      bug: context.sizing.bug ?? 0,
      leafStory: context.sizing.leafStory ?? 0,
    };
  } else if (context.card?.type) {
    const t = context.card.type.toUpperCase();
    counts = {
      epic: t === 'EPIC' ? 1 : 0,
      story: t === 'STORY' ? 1 : 0,
      task: t === 'TASK' ? 1 : 0,
      bug: t === 'BUG' ? 1 : 0,
      leafStory: t === 'STORY' ? 1 : 0,
    };
  } else {
    counts = { epic: 0, story: 0, task: 0, bug: 0, leafStory: 0 };
  }
  const points = prSizePoints(counts);
  return { bucket: prSizeBucket(points), points, counts };
}

function buildReviewEvidence(
  context: HeadlessContext,
  workdir: string,
  baseRef: string | null,
  headCommit: string | null,
): {
  review: NonNullable<EngineContext['review']>;
  validationErrors: string[];
  parsedFindings: Finding[];
  lenses: string[];
  transcriptSha256: string | null;
  latestRecordId: string;
  latestRecordedAt: string;
  latestReviewerModel?: string;
} {
  const validationErrors: string[] = [];
  const rawAuthors: HeadlessReviewActor[] = context.authors
    ? [...context.authors]
    : context.author
      ? [context.author]
      : [];

  const authors: Array<{ client: string; sessionId: string; agentId: string | null }> = rawAuthors.map((a) => ({
    client: a.client ?? (a.model ? 'model' : 'headless'),
    sessionId: a.sessionId ?? a.model ?? 'author',
    agentId: a.agentId ?? null,
  }));

  if (context.authorModel && authors.length === 0) {
    authors.push({ client: 'model', sessionId: context.authorModel.trim(), agentId: null });
  }

  const rawRecords: HeadlessReviewRecordInput[] = context.reviewRecords
    ? [...context.reviewRecords]
    : context.reviewRecord
      ? [context.reviewRecord]
      : [];

  const records: NonNullable<EngineContext['review']>['records'] = [];
  let parsedFindings: Finding[] = [];
  let lenses: string[] = ['general'];
  let transcriptSha256: string | null = null;
  let latestRecordId = uuidv4();
  let latestRecordedAt = new Date().toISOString();
  let latestReviewerModel: string | undefined = context.reviewerModel;

  for (const rec of rawRecords) {
    try {
      parsedFindings = parseFindings(rec.findings ?? []);
    } catch (e: any) {
      validationErrors.push(e?.message ?? String(e));
    }

    let reviewerClient = rec.reviewer?.client ?? (rec.reviewer?.model || context.reviewerModel ? 'model' : 'headless');
    let reviewerSessionId = rec.reviewer?.sessionId ?? rec.reviewer?.model ?? context.reviewerModel ?? '';
    let reviewerAgentId: string | null = rec.reviewer?.agentId ?? null;
    let edits: string[] = rec.reviewer?.edits ?? [];
    let advancedCards = rec.reviewer?.advancedCards ?? false;
    latestReviewerModel = rec.reviewer?.model ?? context.reviewerModel;

    if (rec.transcript) {
      const harness = transcriptRoot(rec.transcript);
      if (harness) {
        try {
          const id = readTranscriptIdentity(rec.transcript);
          reviewerClient = id.client;
          reviewerSessionId = id.sessionId;
          reviewerAgentId = id.agentId;
          edits = [...new Set([...edits, ...id.edits])];
          advancedCards = advancedCards || id.advancedCards;
          transcriptSha256 = crypto.createHash('sha256').update(fs.readFileSync(id.transcript)).digest('hex');
        } catch (e: any) {
          validationErrors.push(e?.message ?? String(e));
        }
      } else {
        const resolvedTranscript = path.resolve(workdir, rec.transcript);
        if (fs.existsSync(resolvedTranscript) && fs.statSync(resolvedTranscript).isFile()) {
          transcriptSha256 = crypto.createHash('sha256').update(fs.readFileSync(resolvedTranscript)).digest('hex');
        } else if (/^(\/|\.\.?\/|[A-Za-z]:[\\/])/.test(rec.transcript)) {
          validationErrors.push(`review transcript not found: ${rec.transcript}`);
        } else {
          transcriptSha256 = crypto.createHash('sha256').update(rec.transcript).digest('hex');
        }
      }
    }

    if (!reviewerSessionId) {
      validationErrors.push('review record must specify reviewer identity (reviewer.sessionId, reviewerModel, or a valid transcript)');
    }

    const authorModelNorm = context.authorModel?.trim().toLowerCase();
    const reviewerModelNorm = latestReviewerModel?.trim().toLowerCase();
    const hasDistinctSession = Boolean(rec.reviewer?.sessionId) && !authors.some(
      (a) => a.sessionId === reviewerSessionId && (a.agentId ?? null) === reviewerAgentId,
    );
    if (authorModelNorm && reviewerModelNorm && authorModelNorm === reviewerModelNorm && !hasDistinctSession) {
      if (!authors.some((a) => a.sessionId === reviewerSessionId && a.agentId === reviewerAgentId)) {
        authors.push({ client: reviewerClient, sessionId: reviewerSessionId, agentId: reviewerAgentId });
      }
    }

    const rangeFrom = rec.range?.from ?? baseRef ?? headCommit ?? '';
    const rangeTo = rec.range?.to ?? headCommit ?? '';
    lenses = Array.isArray(rec.lenses) && rec.lenses.length > 0 ? rec.lenses.map(String) : ['general'];
    latestRecordId = rec.id ?? uuidv4();
    latestRecordedAt = rec.at ?? new Date().toISOString();

    records.push({
      at: latestRecordedAt,
      reviewer: {
        client: reviewerClient,
        sessionId: reviewerSessionId,
        agentId: reviewerAgentId,
        edits,
        advancedCards,
      },
      range: { from: rangeFrom, to: rangeTo },
      ...(rec.tree !== undefined ? { tree: rec.tree } : {}),
      ...(rec.unreviewed ? { unreviewed: rec.unreviewed } : {}),
      ...(rec.unreviewedNotJudged ? { unreviewedNotJudged: rec.unreviewedNotJudged } : {}),
    });
  }

  return {
    review: {
      hasParent: false,
      childCount: 0,
      childrenReviewed: 0,
      records,
      authors,
      startHead: baseRef,
      descendantCommits: context.descendantCommits ?? [],
    },
    validationErrors,
    parsedFindings,
    lenses,
    transcriptSha256,
    latestRecordId,
    latestRecordedAt,
    latestReviewerModel,
  };
}

export async function runHeadlessVerify(options: HeadlessVerifyOptions): Promise<HeadlessVerifyResult> {
  if (!isHeadlessStepRole(options.stepRole)) {
    throw new Error(
      `Invalid --step-role '${options.stepRole}'. Expected one of: ${HEADLESS_STEP_ROLES.join(', ')}.`,
    );
  }
  const stepRole = options.stepRole;
  const workdir = path.resolve(options.workdir ?? process.cwd());
  if (!fs.existsSync(workdir) || !fs.statSync(workdir).isDirectory()) {
    throw new Error(`Working directory does not exist: ${workdir}`);
  }

  const context: HeadlessContext = options.contextPath
    ? readJsonFile<HeadlessContext>(options.contextPath, 'context')
    : {};

  const testPaths = context.testPaths ?? [];
  const ignoredPaths = context.ignoredPaths ?? [];
  if (context.testReportPath) {
    const rel = path.relative(workdir, path.resolve(workdir, context.testReportPath));
    if (rel && !rel.startsWith('..') && !ignoredPaths.includes(rel)) {
      ignoredPaths.push(rel.split(path.sep).join('/'));
    }
  }

  const headCommit = gitOptional(workdir, ['rev-parse', 'HEAD']);
  const headTree = gitOptional(workdir, ['rev-parse', 'HEAD^{tree}']);
  const baseRef = context.baseRef ?? context.entryHead ?? headCommit;
  const prSizing = computeHeadlessPrSizing(context);
  const rawFlow = options.flowPath ? readJsonFile<any>(options.flowPath, 'flow') : undefined;
  const flowOrigin = rawFlow?.origin;
  const resolved = resolveHeadlessChecksInternal(stepRole, context, rawFlow, options.flowPath);

  const shouldRunCmd = Boolean(options.verifyCmd) && (needsCapture(resolved) || stepRole !== 'review' || Boolean(options.verifyCmd));
  const execCommand = options.execCommand ?? defaultExecCommand;
  const execArgv = options.execArgv ?? defaultExecArgv;

  const buildSandboxFailClosed = (error: string): HeadlessVerifyResult => ({
    passed: false,
    stepRole,
    exitCode: EXEC_CANNOT_SANDBOX,
    workdir,
    results: [],
    snapshot: {
      stepEntryTests: normalizeCapture(context.stepEntryTests, testPaths),
      redSet: context.redSet ?? null,
      testSurface: context.testSurface?.files ? {
        files: context.testSurface.files,
        scope: context.testSurface.scope ?? 'declared',
        complete: context.testSurface.complete ?? true,
        declared: context.testSurface.declared ?? testPaths,
        head: context.testSurface.head ?? baseRef,
      } : null,
      authoredTests: context.authoredTests ?? null,
      baseRef,
    },
    prSizing,
    error,
  });

  let capture: CaptureRecord | null = normalizeCapture(context.capture, testPaths);
  let captureError: string | undefined;
  let verifyStartedAt: string | undefined;
  let verifyFinishedAt: string | undefined;
  let verifyExitCode: number | undefined;

  if (shouldRunCmd && options.verifyCmd) {
    verifyStartedAt = new Date().toISOString();
    const execRes = await execCommand({
      command: options.verifyCmd,
      cwd: workdir,
      sandbox: Boolean(options.sandbox),
      projectId: context.card?.projectId,
    });
    verifyFinishedAt = new Date().toISOString();
    verifyExitCode = execRes.exitCode;

    if (options.sandbox && execRes.exitCode === EXEC_CANNOT_SANDBOX) {
      const error = execRes.stderr.trim() || 'Airlock sandbox could not start (exit 125). The command was not run.';
      return buildSandboxFailClosed(error);
    }

    let reportSource: string | null = null;
    if (context.testReportPath) {
      const absReport = path.resolve(workdir, context.testReportPath);
      if (fs.existsSync(absReport)) {
        reportSource = fs.readFileSync(absReport, 'utf8');
      } else {
        captureError = `test report file not found at ${context.testReportPath}`;
      }
    }
    if (reportSource === null) {
      reportSource = execRes.stdout;
    }

    const parsedOut = reportSource ? tryParseTestReport(reportSource, workdir, context.testReportFormat) : null;
    if (parsedOut && 'parseError' in parsedOut) {
      capture = {
        step: stepRole,
        head: headCommit,
        exitCode: execRes.exitCode,
        available: false,
        parseError: parsedOut.parseError,
      };
    } else if (parsedOut && 'parsed' in parsedOut) {
      const { parsed, format } = parsedOut;
      const reportFiles = [
        ...parsed.tests.map((t) => t.file),
        ...parsed.brokenFiles.map((b) => b.file),
      ].filter(Boolean);
      const surf = surfaceOf(workdir, reportFiles, testPaths, {
        listTree: () => listWorkdirFiles(workdir),
        exclude: ignoredPaths,
      });
      capture = {
        step: stepRole,
        head: headCommit,
        exitCode: execRes.exitCode,
        format,
        available: true,
        tests: parsed.tests,
        brokenFiles: parsed.brokenFiles,
        surface: { files: surf.files },
        surfaceComplete: surf.missing.length === 0,
        surfaceMissing: surf.missing,
        surfaceScope: 'declared',
        surfaceDeclared: [...testPaths],
        ...(surf.suggested ? { surfaceSuggested: surf.suggested } : {}),
      };
    } else {
      capture = {
        step: stepRole,
        head: headCommit,
        exitCode: execRes.exitCode,
        available: false,
      };
    }
  }

  const commandChecks = resolved.filter((c) => c.applicable && c.id.startsWith('command-check:'));
  let commandResults: EngineContext['commandResults'];
  if (commandChecks.length > 0) {
    const cmdOut = await runHeadlessCommandChecks(commandChecks, {
      workdir,
      flowOrigin,
      timeoutMs: resolveCommandTimeoutMs(options.commandTimeoutMs, context.commandTimeoutMs),
      sandbox: Boolean(options.sandbox),
      projectId: context.card?.projectId,
      execArgv,
    });
    if ('sandboxError' in cmdOut) {
      return buildSandboxFailClosed(cmdOut.sandboxError);
    }
    commandResults = cmdOut.commandResults;
  }

  const entryCapture = normalizeCapture(context.stepEntryTests, testPaths);
  const records: Partial<Record<RecordName, unknown>> = {};
  if (Array.isArray(context.redSet)) records.redSet = context.redSet;
  if (context.testSurface && typeof context.testSurface === 'object') {
    records.testSurface = {
      files: context.testSurface.files ?? {},
      scope: context.testSurface.scope ?? 'declared',
      complete: context.testSurface.complete ?? true,
      declared: context.testSurface.declared ?? testPaths,
      head: context.testSurface.head ?? baseRef,
    };
  }
  if (Array.isArray(context.authoredTests)) {
    records.authoredTests = context.authoredTests;
  } else if (Array.isArray(entryCapture?.tests)) {
    records.authoredTests = entryCapture.tests.map((t) => t.name);
  }

  const reviewPack = stepRole === 'review' || context.reviewRecord || context.reviewRecords
    ? buildReviewEvidence(context, workdir, baseRef, headCommit)
    : null;

  const engineCtx: EngineContext = {
    root: workdir,
    git: runGit,
    item: {
      id: context.card?.id ?? 'headless',
      type: context.card?.type ?? 'TASK',
      projectId: context.card?.projectId,
    },
    cardBranch: null,
    cardKeys: [],
    testPaths,
    ignoredPaths,
    deferToCommand: [],
    children: [],
    capture,
    captureError,
    entry: entryCapture,
    entryHead: baseRef,
    records,
    ...(reviewPack ? { review: reviewPack.review } : {}),
    ...(context.treeWarnings ? { treeWarnings: context.treeWarnings } : {}),
    ...(commandResults ? { commandResults } : {}),
  };

  const evaluated = evaluateChecks(resolved, engineCtx);
  const results = evaluated.results.map((r) => {
    if (r.id === 'review-record' && reviewPack && reviewPack.validationErrors.length > 0) {
      return {
        ...r,
        outcome: 'fail' as const,
        blocking: r.severity === 'block',
        detail: reviewPack.validationErrors.join('; '),
      };
    }
    return r;
  });

  const blocked = results.some((r) => r.blocking);
  const passed = !blocked;

  const producedSurface = evaluated.produced.testSurface as HeadlessTestSurface | undefined;
  const fallbackSurface: HeadlessTestSurface | null = capture?.surface
    ? {
        files: capture.surface.files,
        scope: capture.surfaceScope ?? 'declared',
        complete: capture.surfaceComplete !== false,
        declared: capture.surfaceDeclared ?? [...testPaths],
        head: capture.head ?? headCommit,
      }
    : context.testSurface?.files
      ? {
          files: context.testSurface.files,
          scope: context.testSurface.scope ?? 'declared',
          complete: context.testSurface.complete ?? true,
          declared: context.testSurface.declared ?? [...testPaths],
          head: context.testSurface.head ?? baseRef,
        }
      : null;

  const snapshot: HeadlessSnapshot = {
    stepEntryTests: capture ?? entryCapture ?? null,
    redSet: (evaluated.produced.redSet as string[] | undefined) ?? context.redSet ?? null,
    testSurface: producedSurface ?? fallbackSurface,
    authoredTests: (evaluated.produced.authoredTests as string[] | undefined)
      ?? context.authoredTests
      ?? (capture?.tests ? capture.tests.map((t) => t.name) : null),
    baseRef: headCommit ?? baseRef ?? null,
  };

  const porcelain = gitOptional(workdir, ['status', '--porcelain']);
  const isCleanTree = porcelain === null;
  const repoUrl = context.repo ?? gitOptional(workdir, ['remote', 'get-url', 'origin']);
  const gitName = gitOptional(workdir, ['config', 'user.name']);
  const gitEmail = gitOptional(workdir, ['config', 'user.email']);

  let ciReceipt: HeadlessCiReceipt | undefined;
  if (stepRole === 'review' && reviewPack && reviewPack.review.records.length > 0) {
    const reviewCheck = results.find((r) => r.id === 'review-record');
    const latestRec = reviewPack.review.records[reviewPack.review.records.length - 1];
    const notReusable = !passed
      ? 'not_independent'
      : !isCleanTree
        ? 'uncommitted_changes'
        : null;
    ciReceipt = {
      id: uuidv4(),
      kind: 'review',
      version: 1,
      repo: repoUrl,
      receiptsMode: context.receiptsMode ?? null,
      card: {
        id: context.card?.id ?? null,
        title: context.card?.title ?? null,
        type: context.card?.type ?? null,
        owner: context.card?.owner ?? null,
        recordedBy: { name: gitName, email: gitEmail },
        link: context.card?.link ?? null,
      },
      review: {
        recordId: reviewPack.latestRecordId,
        recordedAt: reviewPack.latestRecordedAt,
        reviewer: {
          client: latestRec.reviewer.client,
          sessionId: latestRec.reviewer.sessionId,
          agentId: latestRec.reviewer.agentId ?? null,
          ...(reviewPack.latestReviewerModel ? { model: reviewPack.latestReviewerModel } : {}),
        },
        authors: reviewPack.review.authors,
        independence: {
          outcome: reviewCheck?.outcome ?? (passed ? 'pass' : 'fail'),
          detail: reviewCheck?.detail ?? '',
        },
        range: { from: latestRec.range.from, to: latestRec.range.to },
        lenses: reviewPack.lenses,
        findings: reviewPack.parsedFindings,
        fixesAfterReview: latestRec.unreviewed ?? null,
        transcriptSha256: reviewPack.transcriptSha256,
      },
      humanGates: [],
      content: {
        commit: latestRec.range.to || headCommit,
        gitTree: headTree,
      },
      reusable: notReusable === null,
      notReusableReason: notReusable,
    };
  } else if (options.verifyCmd && verifyStartedAt && verifyFinishedAt) {
    const notReusable = !passed
      ? 'verification_failed'
      : !isCleanTree
        ? 'uncommitted_changes'
        : null;
    ciReceipt = {
      id: uuidv4(),
      kind: 'verification',
      version: 1,
      repo: repoUrl,
      receiptsMode: context.receiptsMode ?? null,
      card: {
        id: context.card?.id ?? null,
        title: context.card?.title ?? null,
        type: context.card?.type ?? null,
        closedAt: verifyFinishedAt,
        owner: context.card?.owner ?? null,
        closedBy: { name: gitName, email: gitEmail },
        link: context.card?.link ?? null,
      },
      execution: {
        id: uuidv4(),
        command: options.verifyCmd,
        commandRevision: context.commandRevision ?? null,
        exitCode: verifyExitCode ?? 0,
        startedAt: verifyStartedAt,
        finishedAt: verifyFinishedAt,
        logPath: null,
      },
      content: {
        commit: headCommit,
        gitTree: headTree,
        treeState: null,
        treeStateVersion: 1,
      },
      reusable: notReusable === null,
      ...(notReusable ? { notReusableReason: notReusable } : {}),
    };
  }

  let reviewBrief: HeadlessReviewBrief | undefined;
  if (stepRole === 'review') {
    const changedDiff = baseRef
      ? (gitOptional(workdir, ['diff', '--name-only', baseRef]) ?? '').split('\n').filter(Boolean)
      : [];
    const untracked = (gitOptional(workdir, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n').filter(Boolean);
    reviewBrief = {
      baseRef,
      head: headCommit,
      changedFiles: [...new Set([...changedDiff, ...untracked])],
      ...(context.authorModel ? { authorModel: context.authorModel } : {}),
      ...(context.reviewerModel ? { reviewerModel: context.reviewerModel } : {}),
    };
  }

  return {
    passed,
    stepRole,
    exitCode: passed ? 0 : 1,
    workdir,
    results,
    snapshot,
    ...(ciReceipt ? { ciReceipt } : {}),
    prSizing,
    ...(reviewBrief ? { reviewBrief } : {}),
  };
}

export function formatHeadlessVerifyText(res: HeadlessVerifyResult): string {
  const lines: string[] = [];
  if (res.error) {
    lines.push(`❌ Headless verify (${res.stepRole}) failed: ${res.error}`);
    return lines.join('\n');
  }
  lines.push(`${res.passed ? '✅' : '❌'} Headless verify [${res.stepRole}] (${res.passed ? 'passed' : 'failed'})`);
  if (res.results.length > 0) {
    lines.push(formatCheckResults(res.results));
  }
  lines.push(`PR sizing: ${res.prSizing.bucket.toUpperCase()} (${res.prSizing.points} pts)`);
  if (res.ciReceipt) {
    lines.push(`CI receipt (${res.ciReceipt.kind}): ${res.ciReceipt.reusable ? 'reusable' : `not reusable (${res.ciReceipt.notReusableReason})`}`);
  }
  return lines.join('\n');
}

/**
 * Write a line to a stream and wait for the write callback to flush before exiting.
 * Prevents Node.js `process.exit()` from truncating >64KB JSON payloads on pipes.
 */
export function writeAndExit(
  stream: { write(chunk: string, cb?: () => void): unknown },
  text: string,
  exitCode: number,
  exitFn: (code: number) => void = (code) => process.exit(code),
): Promise<void> {
  return new Promise((resolve) => {
    stream.write(`${text}\n`, () => {
      resolve();
      exitFn(exitCode);
    });
  });
}
