/**
 * What a repository declares about its own project.
 *
 * `.agenfk/project.json` used to carry one thing — the project id — which
 * answers "which project is this folder". Everything else a project is
 * configured with lived in the database, so it never travelled: two people on
 * the same repository could be running different flows without either of them
 * noticing.
 *
 * The id has since moved OUT (CGLAB-625): it is a row in one machine's
 * database, so it lives in the git-ignored `.agenfk/local.json` (see
 * projectIdentity.ts). This file is now the repository's shared settings, and
 * a projectId still in it is read for old repositories and reported as a
 * problem, with the way to move it.
 *
 * THE FILE IS CHECKED IN, which is the point and also the whole risk. Three
 * refusals below came from reading the real database rather than from theory,
 * and each one is a value that would be wrong the moment somebody else cloned:
 *
 *   - `projectRoot` is `/Users/<someone>/GitHub/horizon-lab`. Writing it inside
 *     that very checkout is circular — the file is found BECAUSE you are in the
 *     folder — and it names a path nobody else has.
 *   - a flow given by ID points at a row in one machine's database. Three flows
 *     there are called "TDD Flow" with different ids; the name is the only
 *     thing that means the same thing on both sides.
 *   - a command with an absolute home path in it — the real one begins
 *     `cd /Users/<someone>/... && PATH=/Users/<someone>/.nvm/...` — breaks for
 *     everyone else the moment it is committed.
 *
 * Reading this file NEVER throws and never returns half an answer: it returns
 * what it could use and a list of problems in plain words, because the file is
 * hand-edited and a parse error must not take an app down.
 */

import type { TestReportSetting } from './types';

/** The settings a repository may declare about itself. */
export interface ProjectFileSettings {
  name?: string;
  description?: string;
  /**
   * Which flow this project runs, in one of two spellings:
   *
   *   "TDD Flow"                 — by NAME, for a flow authored on a machine
   *   "hub:47719f30-62d2-…"      — by HUB id, for one installed from the hub
   *
   * A bare local id is refused. Flows carry `source: 'hub'` and a `hubFlowId`
   * when they came from the hub, and THAT id means the same thing everywhere;
   * the local `id` column does not — three flows on one machine here are all
   * called "TDD Flow" with three different local ids.
   */
  flow?: string;
  autoWorktree?: boolean;
  /** Ask before the close commit instead of making it (CGLAB-373). */
  askBeforeCommit?: boolean;
  verifyCommand?: string;
  setupCommand?: string;
  /** Shared per-test report configuration (format, command, reportPath, relatedCommand, etc.). */
  testReport?: TestReportSetting;
}

export interface ProjectFile {
  /** Null when the file could not be read at all. */
  projectId: string | null;
  settings: ProjectFileSettings;
}

export interface ProjectFileRead {
  readonly value: ProjectFile;
  /** What was ignored, and why. Never thrown: this file is hand-edited. */
  readonly problems: string[];
}

const BOOLEANS = ['autoWorktree', 'askBeforeCommit'] as const;
const STRINGS = ['name', 'description', 'flow', 'verifyCommand', 'setupCommand'] as const;
const KNOWN = new Set<string>(['projectId', 'testReport', ...BOOLEANS, ...STRINGS]);
const TEST_REPORT_FORMATS = new Set<'vitest-json' | 'junit-xml'>(['vitest-json', 'junit-xml']);
const TEST_REPORT_KEYS = new Set<string>([
  'format',
  'command',
  'reportPath',
  'relatedCommand',
  'relatedExtensions',
  'reuseIgnore',
  'surface',
  'sandbox',
]);
const FILE_EXTENSION = /^\.?[a-z0-9]+$/i;

/**
 * Values that belong to a MACHINE, and the sentence explaining each.
 *
 * Listed rather than silently dropped: somebody who wrote one is trying to
 * configure something real, and "ignored" without a reason is how a person
 * spends an afternoon on a key that never did anything.
 */
const MACHINE_ONLY: Record<string, string> = {
  projectRoot: 'projectRoot is where this checkout lives on THIS machine, so it cannot travel with the repository.',
  worktreeRoot: 'worktreeRoot points outside the repository and differs per machine.',
  flowId: 'flowId names a row in one machine\'s database — declare the flow by name instead.',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `hub:<id>` — the one id that means the same thing on every machine. */
const HUB_REF = /^hub:[0-9a-f-]{36}$/i;

/** How a flow reference should be resolved, once the file has been read. */
export function flowReference(flow: string | undefined):
  { kind: 'hub'; hubFlowId: string } | { kind: 'name'; name: string } | null {
  if (!flow) return null;
  return HUB_REF.test(flow)
    ? { kind: 'hub', hubFlowId: flow.slice('hub:'.length) }
    : { kind: 'name', name: flow };
}
/** `/Users/...`, `/home/...`, `~/...` — a path that only exists for one person. */
const HOME_PATH = /(^|\s|=|["'])(~\/|\/Users\/|\/home\/)/;

function homePathMessage(key: string): string {
  return (
    `"${key}" contains an absolute path under a home directory, which only works on the machine that wrote it. `
    + 'Write it relative to the repository instead.'
  );
}

function readTestReport(raw: unknown, problems: string[]): TestReportSetting | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push('"testReport" must be an object, so it was ignored.');
    return undefined;
  }

  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!TEST_REPORT_KEYS.has(key)) {
      problems.push(`"testReport.${key}" is not a setting this version knows, so it was ignored.`);
    }
  }

  let validRequired = true;

  let format: 'vitest-json' | 'junit-xml' | undefined;
  if (typeof input.format === 'string' && TEST_REPORT_FORMATS.has(input.format as 'vitest-json' | 'junit-xml')) {
    format = input.format as 'vitest-json' | 'junit-xml';
  } else {
    problems.push('"testReport.format" must be "vitest-json" or "junit-xml", so testReport was ignored.');
    validRequired = false;
  }

  let command: string | undefined;
  if (typeof input.command !== 'string' || !input.command.trim()) {
    problems.push('"testReport.command" must be a non-empty string, so testReport was ignored.');
    validRequired = false;
  } else {
    const text = input.command.trim();
    if (HOME_PATH.test(text)) {
      problems.push(homePathMessage('testReport.command'));
      validRequired = false;
    } else {
      command = text;
    }
  }

  let reportPath: string | string[] | undefined;
  const rawPaths = Array.isArray(input.reportPath) ? input.reportPath : [input.reportPath];
  if (!rawPaths.length || !rawPaths.every(p => typeof p === 'string' && p.trim().length > 0)) {
    problems.push('"testReport.reportPath" must be a non-empty string or array of non-empty strings, so testReport was ignored.');
    validRequired = false;
  } else {
    const trimmed = (rawPaths as string[]).map(p => p.trim());
    if (trimmed.some(p => HOME_PATH.test(p))) {
      problems.push(homePathMessage('testReport.reportPath'));
      validRequired = false;
    } else {
      reportPath = trimmed.length === 1 ? trimmed[0] : trimmed;
    }
  }

  let relatedCommand: string | undefined;
  if ('relatedCommand' in input && input.relatedCommand !== undefined) {
    if (typeof input.relatedCommand !== 'string' || !input.relatedCommand.trim()) {
      problems.push('"testReport.relatedCommand" must be a non-empty string containing {files}, so it was ignored.');
    } else {
      const text = input.relatedCommand.trim();
      if (HOME_PATH.test(text)) {
        problems.push(homePathMessage('testReport.relatedCommand'));
      } else if (!text.includes('{files}')) {
        problems.push('"testReport.relatedCommand" must include {files} where changed files go, so it was ignored.');
      } else {
        relatedCommand = text;
      }
    }
  }

  let relatedExtensions: string[] | undefined;
  if ('relatedExtensions' in input && input.relatedExtensions !== undefined) {
    if (
      !Array.isArray(input.relatedExtensions)
      || input.relatedExtensions.length === 0
      || !input.relatedExtensions.every(e => typeof e === 'string' && FILE_EXTENSION.test(e.trim()))
    ) {
      problems.push('"testReport.relatedExtensions" must be a non-empty array of file extensions (e.g. [".py", ".ts"]), so it was ignored.');
    } else {
      relatedExtensions = Array.from(
        new Set(
          (input.relatedExtensions as string[]).map(e => {
            const s = e.trim().toLowerCase();
            return s.startsWith('.') ? s : `.${s}`;
          }),
        ),
      );
    }
  }

  let reuseIgnore: string[] | undefined;
  if ('reuseIgnore' in input && input.reuseIgnore !== undefined) {
    if (
      !Array.isArray(input.reuseIgnore)
      || !input.reuseIgnore.every(g => typeof g === 'string' && g.trim().length > 0)
    ) {
      problems.push('"testReport.reuseIgnore" must be an array of non-empty glob strings (or []), so it was ignored.');
    } else {
      reuseIgnore = (input.reuseIgnore as string[]).map(g => g.trim());
    }
  }

  let surface: string[] | undefined;
  if ('surface' in input && input.surface !== undefined) {
    if (
      !Array.isArray(input.surface)
      || !input.surface.every(p => typeof p === 'string' && p.trim().length > 0)
    ) {
      problems.push('"testReport.surface" must be an array of non-empty relative paths, so it was ignored.');
    } else {
      const trimmed = (input.surface as string[]).map(p => p.trim());
      if (trimmed.some(p => HOME_PATH.test(p))) {
        problems.push(homePathMessage('testReport.surface'));
      } else {
        surface = trimmed;
      }
    }
  }

  let sandbox: boolean | undefined;
  if ('sandbox' in input && input.sandbox !== undefined) {
    if (typeof input.sandbox === 'boolean') {
      sandbox = input.sandbox;
    } else {
      problems.push('"testReport.sandbox" must be true or false, so it was ignored.');
    }
  }

  if (!validRequired || !format || !command || !reportPath) {
    return undefined;
  }

  return {
    format,
    command,
    reportPath,
    ...(relatedCommand !== undefined ? { relatedCommand } : {}),
    ...(relatedExtensions !== undefined ? { relatedExtensions } : {}),
    ...(reuseIgnore !== undefined ? { reuseIgnore } : {}),
    ...(surface !== undefined ? { surface } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
  };
}

export function readProjectFile(raw: string): ProjectFileRead {
  const problems: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      value: { projectId: null, settings: {} },
      problems: ['The project file could not be read: it is not valid JSON.'],
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      value: { projectId: null, settings: {} },
      problems: ['The project file could not be read: it does not describe an object.'],
    };
  }

  const input = parsed as Record<string, unknown>;
  const settings: ProjectFileSettings = {};

  for (const [key, why] of Object.entries(MACHINE_ONLY)) {
    if (key in input) problems.push(why);
  }
  for (const key of Object.keys(input)) {
    if (!KNOWN.has(key) && !(key in MACHINE_ONLY)) {
      problems.push(`"${key}" is not a setting this version knows, so it was ignored.`);
    }
  }

  for (const key of BOOLEANS) {
    if (!(key in input)) continue;
    const given = input[key];
    if (typeof given === 'boolean') settings[key] = given;
    else problems.push(`"${key}" must be true or false, so it was ignored.`);
  }

  for (const key of STRINGS) {
    if (!(key in input)) continue;
    const given = input[key];
    if (typeof given !== 'string' || !given.trim()) {
      problems.push(`"${key}" must be a non-empty string, so it was ignored.`);
      continue;
    }
    const text = given.trim();
    if (key === 'flow' && UUID.test(text)) {
      problems.push(
        '"flow" was given a bare id, which names a row in one machine\'s database. '
        + 'Use the flow\'s name, or "hub:<id>" for a flow installed from the hub.',
      );
      continue;
    }
    if ((key === 'verifyCommand' || key === 'setupCommand') && HOME_PATH.test(text)) {
      problems.push(homePathMessage(key));
      continue;
    }
    settings[key] = text;
  }

  if ('testReport' in input) {
    const testReport = readTestReport(input.testReport, problems);
    if (testReport) settings.testReport = testReport;
  }

  const projectId = typeof input.projectId === 'string' && input.projectId.trim()
    ? input.projectId.trim()
    : null;
  // CGLAB-625: the id is this machine's and lives in the git-ignored local.json.
  // Still read here, so a repository from before the split keeps working.
  if (projectId) {
    problems.push(
      'projectId names a row in one machine\'s database, so it belongs in the git-ignored .agenfk/local.json, not in this shared file. '
      + 'Run agenfk init here to move it.',
    );
  }

  return { value: { projectId, settings }, problems };
}

export interface MergedSettings<T> {
  readonly value: T;
  /** Keys the FILE decided, so a screen can show where they came from. */
  readonly fromFile: string[];
}

/**
 * The file wins for the keys it names; the database keeps the rest.
 *
 * Chosen deliberately over the other way round: what is written in the
 * repository is the project's own declaration — identical for everyone who
 * clones it and reviewable in a pull request — while the database is one
 * machine's memory. A setting the file does not mention is not an empty value;
 * it is no opinion, and the stored one stands.
 *
 * For `testReport`, a valid declaration in `.agenfk/project.json` replaces any
 * locally stored SQLite `testReport` as a whole so stale local fields (such as
 * an old runner's `relatedCommand` or `surface`) cannot leak across runners.
 * Hub-enforced `hubRepoSettings.verifyCommand` is resolved at a higher layer
 * and continues to take precedence over `verifyCommand`.
 */
export function mergeProjectSettings<T extends Record<string, unknown>>(
  fromFile: Partial<T> | null | undefined,
  stored: T,
): MergedSettings<T> {
  if (!fromFile) return { value: stored, fromFile: [] };
  const defined: Partial<T> = {};
  const keys: string[] = [];
  for (const key of Object.keys(fromFile)) {
    const val = fromFile[key as keyof T];
    if (val !== undefined) {
      defined[key as keyof T] = val;
      keys.push(key);
    }
  }
  return {
    value: { ...stored, ...defined } as T,
    fromFile: keys,
  };
}
