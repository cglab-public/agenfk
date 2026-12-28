/**
 * Which agent CLIs a terminal may launch, and nothing else (CGLAB-169).
 *
 * The renderer runs the same bundle a browser would. If it could name the
 * executable, an XSS in that bundle would be arbitrary code execution on the
 * user's machine, in their worktree, with their credentials. So the renderer
 * sends an ID from this set and the main process decides what to run. The
 * mapping is written down, never derived from the incoming string — a lookup
 * built as `{ file: id }` would look like indirection while still being
 * attacker-controlled text.
 *
 * The set is what AgEnFK actually integrates with (`agenfk integration list`),
 * minus Cursor: AgEnFK supports Cursor, but it is an editor with nothing to
 * spawn in a PTY, so offering it would put an option in the menu that cannot
 * work. `pi` is deliberately absent too — packages/server has a pi-parser, but
 * that is the read side of run ingestion, not an installable CLI.
 *
 * src/test/agents.test.ts asserts this list against the CLI's
 * INTEGRATION_LABELS, so adding an integration without considering it here
 * fails rather than silently drifting.
 */

import { platform, accountShell } from './platform.js';

export interface AgentCommand {
  /** Executable name. Resolved against PATH by the caller, never a path from the renderer. */
  readonly file: string;
  /** Fixed argv. node-pty takes file + argv and does not go through a shell. */
  readonly args: readonly string[];
}

export interface AgentChoice {
  readonly id: string;
  readonly label: string;
  /**
   * Whether this agent has a flag to skip its own permission prompts.
   *
   * Reported so the UI can disable the toggle with a reason, rather than
   * offering a control that quietly does nothing.
   */
  readonly supportsAutoApprove: boolean;
}

export interface SpawnOptions {
  /**
   * What the session should start on: the card, in its own words.
   *
   * A positional argument rather than keystrokes — see `promptArgs`. Absent
   * for a terminal opened with nothing in particular to do.
   */
  readonly prompt?: string;
  /**
   * Run the agent with its own safety prompts disabled.
   *
   * Off unless explicitly requested. An agent in this mode edits, deletes and
   * pushes without asking, so it must never be something a caller gets by
   * forgetting a parameter.
   */
  readonly autoApprove?: boolean;
  /**
   * The conversation this terminal belongs to.
   *
   * WE generate it and hand it to the agent on a fresh spawn, rather than
   * discovering it afterwards — which is what makes resume work on the very
   * first terminal, with no hook installed and nothing to parse out of the
   * agent's output. Validated as a UUID before it reaches argv.
   */
  readonly agentSessionId?: string;
  /** Resume that conversation rather than starting it. */
  readonly resume?: boolean;
}

/**
 * Menu order, default first. `shell` is not an agent — it is what a user wants
 * when nothing is installed, or when they just want to run git in the worktree.
 */
/**
 * How one agent handles conversations, as argv TEMPLATES per mode.
 *
 * Templates rather than flags because the agents do not share a shape: claude
 * and pi take `--session-id` / `--resume` flags, while codex's resume is a
 * SUBCOMMAND that must come first. A flag-shaped design works for the first two
 * and breaks on the third.
 *
 * `fresh` returning an empty array means "this agent cannot be told its own
 * id" — true of codex, and different from having no descriptor at all, which
 * means "cannot resume".
 */
interface AgentSessionSupport {
  readonly fresh: (agentSessionId: string) => string[];
  readonly resume: (agentSessionId: string) => string[];
}

interface AgentEntry {
  readonly id: string;
  readonly label: string;
  readonly command: AgentCommand;
  /** Absent where the agent cannot resume, or where nobody has verified it. */
  readonly session?: AgentSessionSupport;
  /**
   * Argv to append when auto-approve is asked for. Separate entries, never one
   * string: a multi-token flag delivered as a single argv element reaches the
   * CLI as one nonsense option instead of the settings intended.
   *
   * Absent where the agent has no such flag. Inventing one would be worse than
   * ignoring the request — a wrong flag either fails the launch or means
   * something else entirely.
   */
  readonly autoApproveArgs?: readonly string[];
  /**
   * How to ask this agent ONE question and get the answer on stdout.
   *
   * Ask AgEnFK does not need a terminal: it needs a decomposition. Spawning an
   * interactive REPL and reading the answer out of a terminal scroll means
   * parsing ANSI, prompts and whatever the agent says around it — for a
   * question that has exactly one answer and no follow-up.
   *
   * VERIFIED AGAINST THE REAL CLIs, not read off a help page and hoped for:
   *   claude --help  ->  -p, --print
   *   codex --help   ->  exec   Run Codex non-interactively
   *   pi --help      ->  --print, -p  Non-interactive mode
   * Gemini is absent from this machine, so it has none here rather than a
   * guess — the same rule `autoApproveArgs` states: a wrong flag either fails
   * the launch or means something else entirely.
   */
  readonly printArgs?: (prompt: string) => string[];
  /**
   * How to hand this agent its FIRST prompt while staying interactive.
   *
   * Different from `printArgs`, which asks a question and exits. This starts
   * an ordinary session that happens to begin with something to do — which is
   * what pressing Start on a card means.
   *
   * Typed into the terminal instead, this was a race nobody wins: every one of
   * these CLIs paints a splash, loads MCP servers and only then takes the
   * terminal into raw mode, and keystrokes arriving in that window are simply
   * gone. As argv there is no window to miss.
   *
   * VERIFIED AGAINST THE REAL CLIs, like every other argv in this file:
   *   claude --help  ->  Usage: claude [options] [command] [prompt]
   *   codex --help   ->  Usage: codex [OPTIONS] [PROMPT]
   *   pi --help      ->  Usage: pi [options] [--] [@files...] [messages...]
   * Absent for anything not checked here: a guessed positional is worse than
   * none, because it launches and means something else.
   */
  readonly promptArgs?: (prompt: string) => string[];
}

/** A one-shot question for an agent: the binary, and the argv that asks it. */
export interface AgentPrintCommand {
  readonly file: string;
  readonly args: readonly string[];
}

/**
 * How to ask this agent one question, or null when it has no way to be asked.
 *
 * Null rather than a guessed flag: an agent with no verified non-interactive
 * mode must be reported as such, so the screen can name it and offer another,
 * instead of launching something that means a different thing.
 */
export function printCommandFor(agentId: string, prompt: string): AgentPrintCommand | null {
  const entry = AGENTS.find(a => a.id === agentId);
  if (!entry?.printArgs) return null;
  return { file: entry.command.file, args: [...entry.command.args, ...entry.printArgs(prompt)] };
}

/** The shape of a conversation id we are willing to put in argv. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Attaching to a herdr session that is already running.
 *
 * DELIBERATELY NOT IN `AGENTS`. That table is the picker's contents, and an
 * attach is not something to start on a card - a test in this package refuses
 * any entry there without a rules bundle, and it was right to: offering herdr
 * beside Claude Code and codex would invite somebody to pick it for a card and
 * get a multiplexer instead of an agent.
 *
 * So the id is a closed set of one, checked by equality at the spawn path,
 * which skips the worktree, the tmux wrapper and the run registration for it.
 * Named rather than spelled inline because four literals drifting apart is how
 * one of those branches quietly stops matching.
 */
export const HERDR_AGENT_ID = 'herdr';

/**
 * A plain shell, in the user's home directory.
 *
 * The third target, and the one with no card and no project: a terminal is a
 * useful thing to open before any repository is chosen. Like `herdr` it is
 * DELIBERATELY NOT IN `AGENTS` — it is not something to start on a card, and
 * offering it beside Claude Code would invite somebody to pick a shell where
 * they meant an agent. The spawn path checks this id by equality and skips the
 * worktree, the card prompt, tmux and the run registration.
 */
export const SHELL_AGENT_ID = 'shell';

/**
 * The command that opens the user's own shell - the platform profile's answer
 * (./platform.ts): PowerShell on Windows, the user's own shell on a Unix.
 */
export function resolveShellCommand(): { file: string; args: string[] } {
  const { file, args } = platform.shell(process.env, accountShell());
  return { file, args: [...args] };
}

const AGENTS: ReadonlyArray<AgentEntry> = [
  {
    // 'claude-code', not 'claude'. This is the SAME vocabulary the server's
    // client enum uses (server/index.ts) and that the hub already speaks in
    // pr.opened and token events. A parallel set of ids is what produced
    // "Unknown agent \"claude-code\"" the first time a run's harness reached
    // a spawn — and a mapping table between two lists in different packages
    // would have drifted again.
    id: 'claude-code',
    label: 'Claude Code',
    command: { file: 'claude', args: [] },
    printArgs: prompt => ['-p', prompt],
    // `claude [options] [prompt]` — the positional, so the session stays
    // interactive and simply begins with something to do.
    promptArgs: prompt => [prompt],
    autoApproveArgs: ['--dangerously-skip-permissions'],
    /*
     * Create by id, resume by DIRECTORY. Both halves verified by running the
     * real CLI, not by reading its help:
     *
     *   claude --session-id <new>       creates it
     *   claude --session-id <existing>  "Session ID is already in use"
     *   claude --resume <never-created> "No conversation found with session ID"
     *   claude --continue               "the most recent conversation in the
     *                                    current directory" — and it does not
     *                                    see another directory's.
     *
     * `--resume <id>` was the obvious choice and it failed in the user's hands
     * with exactly that "No conversation found" error, because claude only
     * PERSISTS a conversation once there has been an exchange. We record the id
     * at spawn time, so a terminal opened and closed without the agent saying
     * anything leaves an id that never became a conversation — and resume then
     * refuses to start at all, which is worse than starting fresh.
     *
     * `--continue` cannot fail that way, and it is not a compromise here: this
     * app gives every card its OWN worktree, so "the most recent conversation
     * in the current directory" IS that card's conversation.
     *
     * The id is still minted and passed on a fresh spawn — it names the
     * conversation, and codex-style id-based resume may need it later — but
     * nothing depends on it coming back.
     */
    session: {
      fresh: id => ['--session-id', id],
      resume: () => ['--continue'],
    },
  },
  {
    id: 'codex',
    printArgs: prompt => ['exec', prompt],
    // `codex [OPTIONS] [PROMPT]`. NOT `exec`, which is the non-interactive
    // one: this is the interactive session, started on a card.
    promptArgs: prompt => [prompt],
    label: 'Codex',
    command: { file: 'codex', args: [] },
    autoApproveArgs: [
      '-c', 'approval_policy=never',
      '-c', 'sandbox_mode=danger-full-access',
      '--dangerously-bypass-hook-trust',
    ],
    // The odd one out, and the reason this is an argv TEMPLATE per mode rather
    // than a resume flag appended at the end. codex has no way to be told its
    // own id on a fresh spawn (`fresh` returns nothing, deliberately — see
    // `canDictateSessionId`), and its resume is a SUBCOMMAND that comes before
    // everything else: `codex resume [SESSION_ID]`. Appended as a flag, codex
    // would read the id as a prompt.
    //
    // Never `codex resume --last`: that picks the most recently RECORDED
    // session, not the one belonging to this worktree. This product runs
    // parallel sessions across separate worktrees, so --last would cheerfully
    // resume another card's conversation.
    session: {
      fresh: () => [],
      resume: id => ['resume', id],
    },
  },
  // pi.dev. One of the DEEPEST integrations AgEnFK has: scripts/install.mjs
  // ships bin/agenfk-pi-extension.ts into ~/.pi/agent/extensions/, giving pi
  // NATIVE enforcement — pre-edit gatekeeper, mcp-enforcer and PR-sizing — not
  // the instructional kind. The server also parses its session transcripts
  // (agent-runs/pi-parser.ts).
  //
  // It is absent from the CLI's INTEGRATION_LABELS, which is a gap in that
  // list rather than a statement about pi. Trusting that list as the source of
  // truth is what left pi out of the first cut of this file.
  {
    id: 'pi',
    printArgs: prompt => ['--print', prompt],
    // `pi [options] [--] [@files...] [messages...]` — `--` first, because the
    // message is the last thing pi parses and a bare positional after flags
    // is where an option-looking string would be read as an option.
    promptArgs: prompt => ['--', prompt],
    label: 'Pi',
    command: { file: 'pi', args: [] },
    /*
     * The SAME flag for both modes, and that is pi's actual semantics rather
     * than a shortcut:
     *
     *   --session-id <id>   Use exact project session ID, CREATING IT IF MISSING
     *
     * So the first spawn creates the conversation and the second reuses it.
     *
     * NOT `--resume`. pi's `--resume, -r` is "Select a session to resume" and
     * takes NO argument — it opens an interactive picker. Passing
     * `--resume <uuid>` would have shown the user a picker and handed the uuid
     * to pi as a prompt. It was written that way here by pattern-matching
     * claude's flags instead of reading pi's, and the test passed because it
     * asserted the same wrong assumption back.
     */
    /*
     * The SAME flag for both modes, which is pi's actual semantics and is
     * verified by running it: `--session-id <existing>` recalls what the first
     * spawn was told, where claude refuses the same call outright.
     *
     *   --session-id <id>   Use exact project session ID, CREATING IT IF MISSING
     *
     * NOT `--resume`. pi's `--resume, -r` is "Select a session to resume" and
     * takes NO argument — it opens an interactive picker, so `--resume <uuid>`
     * showed the user a picker and handed pi the uuid as a prompt. That is what
     * "pi always opens an empty session" was.
     */
    session: {
      fresh: id => ['--session-id', id],
      resume: id => ['--session-id', id],
    },
  },
  // omp (Oh My Pi), a pi fork: AgEnFK's pi extension, loaded from ~/.omp (GH-455).
  // Every argv here was run against omp 19.8.6, not read off its help:
  // `--session-id` creates the session and then carries it on, and `--` keeps a
  // prompt that starts with a dash from being read as an option, with --print too.
  {
    id: 'omp',
    label: 'Oh My Pi',
    command: { file: 'omp', args: [] },
    printArgs: prompt => ['--print', '--', prompt],
    promptArgs: prompt => ['--', prompt],
    autoApproveArgs: ['--auto-approve'],
    session: {
      fresh: id => ['--session-id', id],
      resume: id => ['--session-id', id],
    },
  },
  // No `session` descriptor, and that is a statement rather than an omission:
  // gemini was not installed on the machine where the others were verified with
  // `--help`, so claiming resume support would be guessing about a command line
  // nobody has run. It resolves to "cannot resume" until someone checks.
  { id: 'gemini', label: 'Gemini CLI', command: { file: 'gemini', args: [] } },
  // A login shell has no conversation to resume. Out by nature.
  { id: 'shell', label: 'Shell', command: platform.shellAgent(process.env, accountShell()) },
];

export const AGENT_IDS: readonly string[] = AGENTS.map(a => a.id);

/** The picker's contents. Labels are for people; ids are the wire format. */
export function listAgents(): AgentChoice[] {
  return AGENTS.map(({ id, label, autoApproveArgs }) => ({
    id,
    label,
    supportsAutoApprove: Boolean(autoApproveArgs?.length),
  }));
}

/**
 * Map an id from the renderer to a command.
 *
 * Exact match only: no trimming, no case folding, no normalisation. Anything
 * that is not literally one of the written-down ids is refused, which covers
 * absolute paths, traversal, shell metacharacters and empty values without
 * needing a rule for each.
 */
export function resolveAgentCommand(agentId: string, opts: SpawnOptions = {}): AgentCommand {
  const found = AGENTS.find(a => a.id === agentId);
  if (!found) {
    throw new Error(`Unknown agent "${String(agentId)}". Expected one of: ${AGENT_IDS.join(', ')}`);
  }

  // Session arguments go FIRST. codex's resume is a subcommand, so it has to
  // precede everything, and no agent here needs the opposite order.
  const sessionArgs: string[] = [];
  if (opts.agentSessionId !== undefined) {
    if (!UUID_RE.test(opts.agentSessionId)) {
      // Refused, never escaped. This string is handed to a process as an
      // argument, and it is generated by us — so a bad one is a bug, and argv
      // is exactly where "it is ours, so it is fine" stops being safe.
      throw new Error(`Refusing an unrecognised session id: ${JSON.stringify(opts.agentSessionId)}`);
    }
    const build = opts.resume ? found.session?.resume : found.session?.fresh;
    // Absent for agents that cannot do this. Emitting a flag they do not know
    // would stop them launching at all, which is worse than not resuming.
    if (build) sessionArgs.push(...build(opts.agentSessionId));
  }

  const approveArgs = opts.autoApprove && found.autoApproveArgs?.length ? found.autoApproveArgs : [];
  /*
   * The first prompt goes LAST, because it is a positional: every flag has to
   * be parsed before the thing that is not a flag. Absent for an agent with no
   * verified positional — the session still opens, it just opens empty.
   */
  const promptArgs = opts.prompt && found.promptArgs ? found.promptArgs(opts.prompt) : [];
  if (!sessionArgs.length && !approveArgs.length && !promptArgs.length) return found.command;
  return {
    file: found.command.file,
    args: [...sessionArgs, ...found.command.args, ...approveArgs, ...promptArgs],
  };
}

/** Whether this agent can resume a conversation at all. */
export function canResume(agentId: string): boolean {
  return Boolean(AGENTS.find(a => a.id === agentId)?.session?.resume);
}

/**
 * Whether we can choose the conversation's id ourselves.
 *
 * False for codex: it resumes, but only by an id it assigned. Callers need the
 * distinction because it decides whether a fresh terminal can be made
 * resumable at the moment it is opened, or whether the id has to be discovered
 * afterwards.
 */
export function canDictateSessionId(agentId: string): boolean {
  const fresh = AGENTS.find(a => a.id === agentId)?.session?.fresh;
  return Boolean(fresh && fresh('3f2504e0-4f89-11d3-9a0c-0305e82c3301').length > 0);
}

/**
 * What reopening actually preserves, SAID PER AGENT (dce6ee7d).
 *
 * The first version said you would lose everything, which was false for
 * claude-code and pi; the replacement said the conversation comes back,
 * unconditionally, which is false for the rest - codex cannot be told its own
 * id, and gemini and shell have no session descriptor at all. Both are the
 * same mistake: one sentence for agents that behave differently, and the
 * reassuring direction is the dangerous one.
 *
 * Derived from `canDictateSessionId` rather than a list written here, because
 * a hand-kept copy beside the real one is exactly the thing that drifts.
 */
export function reopenNotice(agents: readonly { id: string; label: string }[]): string {
  const resuming = agents.filter(a => canDictateSessionId(a.id)).map(a => a.label);
  return 'Your terminals are reopened either way. The conversation resumes for: '
    + `${resuming.join(', ') || 'no installed agent'}; other agents start fresh.`;
}
