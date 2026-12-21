/**
 * GH-458 — open the terminal board beside the agent in herdr: a split to the
 * right of the current pane (`side`) or a new tab (`tab`).
 *
 * Shapes probed against herdr's socket CLI: `pane split` answers
 * `{result:{pane:{pane_id}}}`, `tab create` answers
 * `{result:{root_pane:{pane_id}, tab:{tab_id}}}`. `tab create` without
 * `--workspace` lands in herdr's default workspace, not the caller's, so the
 * current one is always passed.
 */
import { execFileSync } from 'child_process';

export type HerdrMode = 'side' | 'tab';

type Env = Record<string, string | undefined>;

export function inHerdr(env: Env): boolean {
  return !!(env.HERDR_PANE_ID && env.HERDR_SOCKET_PATH);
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
  /** Share of the width the current pane keeps (side mode). */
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
  if (!inHerdr(env)) throw new Error('Not inside herdr (HERDR_PANE_ID / HERDR_SOCKET_PATH are not set).');
  const run = opts.run ?? defaultRun(env);
  let pane: string;
  if (mode === 'side') {
    // herdr's ratio is the share the ORIGINAL pane keeps: 0.65 leaves the board ~35%.
    const ratio = String(opts.ratio ?? 0.65);
    pane = paneIdFrom(run(['pane', 'split', env.HERDR_PANE_ID!, '--direction', 'right', '--ratio', ratio, '--cwd', opts.cwd, '--focus']), 'pane');
  } else {
    const args = ['tab', 'create'];
    if (env.HERDR_WORKSPACE_ID) args.push('--workspace', env.HERDR_WORKSPACE_ID);
    args.push('--label', 'agenfk board', '--cwd', opts.cwd, '--focus');
    pane = paneIdFrom(run(args), 'root_pane');
  }
  waitForShell(run, pane, opts.attempts ?? 6);
  // `clear` first: the probes above are the only thing left on the shell's screen.
  run(['pane', 'run', pane, `clear; ${command.map(shellQuote).join(' ')}`]);
  return pane;
}
