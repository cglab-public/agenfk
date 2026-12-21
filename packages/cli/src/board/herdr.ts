/**
 * GH-458 — open the terminal board beside the agent in herdr: a split to the
 * right of the current pane (`pane`) or a new tab (`tab`).
 *
 * Shapes probed against herdr's socket CLI: `pane split` answers
 * `{result:{pane:{pane_id}}}`, `tab create` answers
 * `{result:{root_pane:{pane_id}, tab:{tab_id}}}`. `tab create` without
 * `--workspace` lands in herdr's default workspace, not the caller's, so the
 * current one is always passed.
 */
import { execFileSync } from 'child_process';

export type HerdrMode = 'pane' | 'tab';

type Env = Record<string, string | undefined>;

/**
 * Inside herdr: its socket, and a pane, tab or workspace to open beside. An
 * agent's tool shell (Antigravity's run_command, for one) gets the socket,
 * workspace and tab from herdr but no pane of its own.
 */
export function inHerdr(env: Env): boolean {
  return !!(env.HERDR_SOCKET_PATH && (env.HERDR_PANE_ID || env.HERDR_TAB_ID || env.HERDR_WORKSPACE_ID));
}

/** The workspace: its own variable, else the part of the tab id before the colon. */
function workspaceOf(env: Env): string | undefined {
  return env.HERDR_WORKSPACE_ID || env.HERDR_TAB_ID?.split(':')[0] || undefined;
}

/** The pane to split: this one, else the focused pane of this tab (or workspace). */
function paneToSplit(run: (args: string[]) => string, env: Env): string {
  if (env.HERDR_PANE_ID) return env.HERDR_PANE_ID;
  const ws = workspaceOf(env);
  const out = run(['pane', 'list', ...(ws ? ['--workspace', ws] : [])]);
  let raw: unknown;
  try {
    raw = JSON.parse(out)?.result?.panes;
  } catch {
    /* fall through to the error below */
  }
  // Only well-formed entries: an unexpected shape is "no pane", never a crash or a wrong split.
  const panes = (Array.isArray(raw) ? raw : []).filter(
    (p): p is { pane_id: string; tab_id?: unknown; focused?: unknown } => !!p && typeof p === 'object' && typeof p.pane_id === 'string' && !!p.pane_id,
  );
  const mine = env.HERDR_TAB_ID ? panes.filter(p => p.tab_id === env.HERDR_TAB_ID) : panes;
  const pick = mine.find(p => p.focused === true) ?? mine[0];
  if (!pick) throw new Error(`herdr listed no pane to split${env.HERDR_TAB_ID ? ` in tab ${env.HERDR_TAB_ID}` : ''}.`);
  return pick.pane_id;
}

/** POSIX single-quote an argument unless it is plainly safe. */
function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_\-./:=@%+,]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface HerdrLaunchOptions {
  cwd: string;
  /** Runs `herdr <args>` and returns its stdout. */
  run?: (args: string[]) => string;
  /** Share of the width the current pane keeps (pane mode). */
  ratio?: number;
  /** Readiness probes before typing the command anyway. */
  attempts?: number;
}

export const READY_MARKER = '__agenfk_board_ready';

/**
 * Wait until the new pane's shell actually EXECUTES input. A painted prompt is
 * not enough: zsh's instant prompt draws it before the line editor reads, and a
 * command typed then is dropped or lands as literal bracketed-paste codes (both
 * seen on a new tab). So: type an `echo` whose OUTPUT differs from its echoed
 * keystrokes (the empty quotes vanish when it runs - bash, zsh and fish alike)
 * and wait for that output on a line of its own. A slow shell may run several
 * probes; they only print the marker.
 */
function waitForShell(run: (args: string[]) => string, pane: string, attempts: number): boolean {
  const probe = `echo ${READY_MARKER.slice(0, 8)}""${READY_MARKER.slice(8)}`;
  for (let i = 0; i < attempts; i++) {
    run(['pane', 'run', pane, probe]);
    try {
      run(['pane', 'wait-output', pane, '--regex', `(?m)^${READY_MARKER}\\s*$`, '--timeout', '1500']);
      return true;
    } catch {
      /* not yet: probe again */
    }
  }
  return false;
}

function defaultRun(env: Env) {
  return (args: string[]) =>
    execFileSync(env.HERDR_BIN_PATH || 'herdr', args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

function paneIdFrom(out: string, path: 'pane' | 'root_pane'): string {
  let id: unknown;
  try {
    id = JSON.parse(out)?.result?.[path]?.pane_id;
  } catch {
    /* fall through to the error below */
  }
  if (typeof id !== 'string' || !id) throw new Error(`herdr did not return a pane id: ${out.trim().slice(0, 200)}`);
  return id;
}

/** Opens the pane or tab, starts `command` in it, and returns the new pane id. */
export function launchInHerdr(mode: HerdrMode, env: Env, command: string[], opts: HerdrLaunchOptions): string {
  if (!inHerdr(env)) throw new Error('Not inside herdr (HERDR_SOCKET_PATH, and a HERDR_PANE_ID, HERDR_TAB_ID or HERDR_WORKSPACE_ID, are not set).');
  const run = opts.run ?? defaultRun(env);
  let pane: string;
  if (mode === 'pane') {
    // herdr's ratio is the share the ORIGINAL pane keeps: 0.65 leaves the board ~35%.
    const ratio = String(opts.ratio ?? 0.65);
    pane = paneIdFrom(run(['pane', 'split', paneToSplit(run, env), '--direction', 'right', '--ratio', ratio, '--cwd', opts.cwd, '--focus']), 'pane');
  } else {
    const args = ['tab', 'create'];
    const ws = workspaceOf(env);
    if (ws) args.push('--workspace', ws);
    args.push('--label', 'agenfk ui', '--cwd', opts.cwd, '--focus');
    pane = paneIdFrom(run(args), 'root_pane');
  }
  waitForShell(run, pane, opts.attempts ?? 6);
  // `clear` first: the probes above are the only thing left on the shell's screen.
  run(['pane', 'run', pane, `clear; ${command.map(shellQuote).join(' ')}`]);
  return pane;
}
