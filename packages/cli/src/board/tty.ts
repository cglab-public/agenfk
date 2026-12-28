/** GH-458 — whether the board may take over the terminal, or should print once. */

export interface TtyState {
  stdinTTY: boolean;
  stdoutTTY: boolean;
  term?: string;
}

/**
 * Interactive only on a real terminal at both ends. TERM=dumb is a pty nobody
 * looks at (an agent's tool shell): the board there would run unseen and never
 * exit, so it prints once instead, as when piped.
 */
export function isInteractive(t: TtyState): boolean {
  return t.stdinTTY && t.stdoutTTY && t.term !== 'dumb';
}
