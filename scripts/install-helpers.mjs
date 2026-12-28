import readline from 'readline';
import { spawnSync } from 'child_process';
import { pathToFileURL } from 'url';
import { existsSync, statSync } from 'fs';
import os from 'os';
import path from 'path';
import { HOOK_VARIANTS } from './uninstall-helpers.mjs';

// Pure, side-effect-free helpers extracted from install.mjs / bin/agenfk.js so the
// install-flow decision logic can be unit-tested as real behavior (issue #86).

export const RULES_SCOPES = ['global', 'project'];

// Normalize a raw scope value to 'global' | 'project', or null if absent/invalid.
export function normalizeScope(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return RULES_SCOPES.includes(v) ? v : null;
}

// Decide the rules scope without ever blocking on a prompt when stdin is non-interactive.
// Precedence: explicit flag → env var → existing config → (TTY ? prompt-with-default : default).
// Returns { scope: 'global'|'project', shouldPrompt: boolean }.
//
// The bug (issue #86): the installer unconditionally created a readline prompt. Under npx /
// piped stdin (no TTY) the prompt got an immediate EOF, the promise never resolved, Node
// exited 0, and the rest of the install (incl. the CLI symlink) was silently skipped.
export function resolveRulesScope({ rulesScopeArg, envScope, existingScope, isTTY } = {}) {
  const fromArg = normalizeScope(rulesScopeArg);
  if (fromArg) return { scope: fromArg, shouldPrompt: false };

  const fromEnv = normalizeScope(envScope);
  if (fromEnv) return { scope: fromEnv, shouldPrompt: false };

  const fromConfig = normalizeScope(existingScope);
  if (fromConfig) return { scope: fromConfig, shouldPrompt: false };

  // Nothing preset: prompt only when we can actually read a reply.
  // The default in both cases is 'global' (used directly when non-interactive,
  // and as the default answer when interactive).
  return { scope: 'global', shouldPrompt: Boolean(isTTY) };
}

// --- Windows hook commands under Git Bash (issue #192) ---------------------
//
// Claude Code hands a hook `command` to `bash -c` (Git Bash on Windows). An
// unquoted `C:\Users\x\.local\bin\agenfk-*.cmd` loses every backslash to bash's
// escape handling and fails "command not found" -- non-blocking, so the guard is
// silently skipped. The command must be a quoted, forward-slash path to the
// extensionless `#!/bin/sh` wrapper (a `.cmd` cannot be run by bash anyway).

// Forward-slash form of a path; safe inside bash and accepted by Windows APIs.
export function toBashPath(p) {
  return String(p).replace(/\\/g, '/');
}

// The hook `command` string to register for Claude Code. `destBase` is the
// extensionless path (e.g. ~/.local/bin/agenfk-mcp-enforcer); `args` is appended
// outside the quotes. Off Windows a plain path is kept as-is (quoted when it needs it).
export function buildClaudeHookCommand(destBase, { platform = process.platform, args = '' } = {}) {
  const suffix = args ? ` ${args}` : '';
  if (platform === 'win32') return `"${toBashPath(destBase)}"${suffix}`;
  // af174cdd: a home holding a space or a shell character split the bare path
  // into words - "No such file or directory", which Claude Code treats as
  // non-blocking, so every guard silently stopped. Single-quoted then; a plain
  // path stays as it was.
  if (/^[A-Za-z0-9_@%+=:,.\/-]+$/.test(destBase)) return `${destBase}${suffix}`;
  return `'${destBase.replace(/'/g, `'\\''`)}'${suffix}`;
}

// The command + args `claude mcp add ... -- agenfk <these>` registers for the
// agenfk MCP server (BUG 3a939855). Claude Code starts an MCP server without a
// shell, and Node refuses a .cmd/.bat without one (CVE-2024-27980), so on
// Windows the installer's agenfk.cmd goes through `cmd /c` - the wrapper Claude
// Code's docs ask for on native Windows. `platform` is required: the caller's
// choice is the thing that goes wrong. Mirrored in packages/cli/src/mcpCommand.ts.
export function claudeMcpServerCommand(platform, bin) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) return ['cmd', '/c', bin, 'mcp'];
  return [bin, 'mcp'];
}

// Body of the extensionless POSIX wrapper that forwards to a hook's .mjs. The
// .mjs path uses forward slashes so no backslash survives anywhere in the chain.
export function buildPosixWrapper(mjsPath) {
  return `#!/bin/sh\nexec node "${toBashPath(mjsPath)}" "$@"\n`;
}

// Every Claude Code hook command the installer registers, keyed by hook name.
// Deriving the keys from HOOK_VARIANTS is the point: agenfk-run-hook (CGLAB-177)
// was added after #192 was fixed and registered as a bare `.cmd` path, which Git
// Bash cannot run. A hook added to HOOK_VARIANTS now gets the same command shape
// or fails the test for this table.
const CLAUDE_HOOK_ARGS = {
  'agenfk-pr-hook': '--client claude-code',
  'agenfk-run-hook': '--client claude-code',
};

export function claudeHookCommands(localBinDir, { platform = process.platform } = {}) {
  const join = (name) => (platform === 'win32' ? path.win32 : path.posix).join(localBinDir, name);
  return Object.fromEntries(HOOK_VARIANTS.map((name) => [
    name,
    buildClaudeHookCommand(join(name), { platform, args: CLAUDE_HOOK_ARGS[name] ?? '' }),
  ]));
}

// Merge the agenfk hooks into a Claude Code settings object. Pure, so the win32
// command shape can be tested on any OS: the installer only ever runs on the
// host platform, and on POSIX a hand-built command and the table's are the same
// string. Existing agenfk entries are replaced, never duplicated, so an upgrade
// over the old bare `.cmd` registrations leaves one of each.
export function applyClaudeHooks(settings, localBinDir, { platform = process.platform } = {}) {
  const claudeHookCmd = claudeHookCommands(localBinDir, { platform });
  if (!settings.hooks) settings.hooks = {};
  if (!settings.hooks.PreToolUse) settings.hooks.PreToolUse = [];
  
  settings.hooks.PreToolUse = settings.hooks.PreToolUse.filter(entry =>
      !JSON.stringify(entry).includes('agenfk-gatekeeper') &&
      !JSON.stringify(entry).includes('agenfk-mcp-enforcer')
  );

  settings.hooks.PreToolUse.push({
      matcher: 'Edit|Write|NotebookEdit',
      hooks: [{ type: 'command', command: claudeHookCmd['agenfk-gatekeeper'] }]
  });

  settings.hooks.PreToolUse.push({
      matcher: 'Bash|Read',
      hooks: [{ type: 'command', command: claudeHookCmd['agenfk-mcp-enforcer'] }]
  });

  // PostToolUse hook for PR sizing (fires on Bash so it can react to
  // `gh pr create` and `git push`).
  if (!settings.hooks.PostToolUse) settings.hooks.PostToolUse = [];
  settings.hooks.PostToolUse = settings.hooks.PostToolUse.filter(entry =>
      !JSON.stringify(entry).includes('agenfk-pr-hook') &&
      !JSON.stringify(entry).includes('agenfk-run-hook')
  );
  settings.hooks.PostToolUse.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: claudeHookCmd['agenfk-pr-hook'] }]
  });
  // Records tool calls as agent-run events (CGLAB-177). Matches the tools
  // worth a transcript line; the hook itself filters further and never
  // blocks, so a slow or absent server costs nothing.
  settings.hooks.PostToolUse.push({
      matcher: 'Bash|Edit|Write|NotebookEdit|Task|WebFetch',
      hooks: [{ type: 'command', command: claudeHookCmd['agenfk-run-hook'] }]
  });
  // Closes the run when the session ends. Without this every run the
  // hook opens stays `running` with no endedAt forever — the sessions
  // rail shows work that finished weeks ago as still in flight, and the
  // states that need a run to reach an outcome are unreachable.
  //
  // SessionEnd, NOT Stop. `Stop` is a per-TURN hook — it fires each time
  // the assistant finishes answering, and can block "the turn from
  // ending" — so registering it there closed the run after the first
  // turn of a live session and, because closing drops the cache entry,
  // made the next tool call open a brand new run. One session became
  // dozens. See `closesRun` in bin/agenfk-run-hook.mjs.
  settings.hooks.SessionEnd = (settings.hooks.SessionEnd ?? []).filter(
      entry => !JSON.stringify(entry).includes('agenfk-run-hook'),
  );
  settings.hooks.SessionEnd.push({
      // An explicit timeout, and it is NOT belt-and-braces. SessionEnd
      // hooks are given a far tighter budget than every other event —
      // 1.5 seconds against ten minutes — and the per-hook `timeout`
      // field (in seconds) is the only way to raise it. Without this the
      // close has to finish node startup and a PATCH inside 1.5s, and a
      // slow local server eats the whole budget silently, which is the
      // exact failure closing on SessionEnd was meant to fix.
      hooks: [{ type: 'command', command: claudeHookCmd['agenfk-run-hook'], timeout: 10 }]
  });
  // Remove the old registration from anyone who installed before the fix,
  // or the per-turn close keeps happening beside the correct one.
  if (settings.hooks.Stop) {
      settings.hooks.Stop = settings.hooks.Stop.filter(
          entry => !JSON.stringify(entry).includes('agenfk-run-hook'),
      );
      if (settings.hooks.Stop.length === 0) delete settings.hooks.Stop;
  }
  return settings;
}

// Build a valid Codex CLI hooks.json config that registers the AgEnFK PR-sizing
// hook (CGLAB-12). Codex rejects a Claude-Code-style top-level `PostToolUse` key
// ("unknown field `PostToolUse`, expected `description` or `hooks`") and refuses
// to start — the installer used to write exactly that. Codex requires hook events
// nested under a top-level `hooks` object, and it matches the shell tool as `Bash`
// (not `shell`), so the old matcher never fired either.
//
// This is a pure merge over whatever is already on disk:
//   - Any legacy top-level `PostToolUse` (only our old, broken installer ever wrote
//     it) is migrated into `hooks.PostToolUse` and the top-level key removed, so an
//     upgrade self-heals the crash. Unrelated legacy entries are preserved, not dropped.
//   - A prior AgEnFK entry is replaced (idempotent — no duplication on re-install).
//   - Unrelated user entries, other events, and `description` are left intact.
//
// GH-356: with `airlockHookCommand`, the Airlock PreToolUse hook too (no matcher: every tool, which
// Codex reports as Bash, apply_patch or mcp__*). It judges calls only inside the Airlock sandbox.
export function buildCodexHooksConfig(existingConfig, prHookCommand, airlockHookCommand) {
  const src = (existingConfig && typeof existingConfig === 'object' && !Array.isArray(existingConfig))
    ? existingConfig
    : {};
  const config = { ...src };

  // Legacy top-level PostToolUse: invalid Codex schema. Salvage its entries, drop the key.
  const legacy = Array.isArray(config.PostToolUse) ? config.PostToolUse : [];
  delete config.PostToolUse;

  const hooks = (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks))
    ? { ...config.hooks }
    : {};
  const nested = Array.isArray(hooks.PostToolUse) ? hooks.PostToolUse : [];

  // Drop any prior AgEnFK entry (from either location) so re-install is idempotent.
  const preserved = [...legacy, ...nested].filter((e) => !JSON.stringify(e).includes('agenfk-pr-hook'));
  preserved.push({ matcher: 'Bash', hooks: [{ type: 'command', command: prHookCommand }] });

  hooks.PostToolUse = preserved;
  if (airlockHookCommand) {
    const pre = (Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []).filter((e) => !JSON.stringify(e).includes('agenfk-airlock-hook'));
    pre.push({ hooks: [{ type: 'command', command: airlockHookCommand }] });
    hooks.PreToolUse = pre;
  }
  config.hooks = hooks;
  return config;
}

// GH-430: Build Antigravity CLI (agy) hooks.json config (~/.gemini/config/hooks.json).
// Registers the Airlock PreToolUse hook under the dedicated named key "agenfk-airlock"
// without clobbering existing keys or user-defined hooks. Idempotent on re-install.
export function buildAgyHooksConfig(existingConfig, airlockHookCommand) {
  const src = (existingConfig && typeof existingConfig === 'object' && !Array.isArray(existingConfig))
    ? existingConfig
    : {};
  const config = { ...src };
  if (airlockHookCommand) {
    config['agenfk-airlock'] = {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            { type: 'command', command: airlockHookCommand },
          ],
        },
      ],
    };
  }
  return config;
}

// GH-451: Antigravity CLI (agy) gets the workflow as a plugin at
// ~/.gemini/config/plugins/agenfk-plugin: rules/AGENTS.md and hooks.json, each verified to load
// against agy 1.5.30 (skills come from ~/.agents/skills, which agy also reads). These hooks run
// the same scripts as Claude Code's, with `--client agy` so
// they answer in agy's protocol (`deny`, or silence for no objection; agy ignores Claude's `block`).
//
// Matchers are regexes over agy's tool names. agy's edit tools are edit_file and write_file, and
// older builds' write_to_file / replace_file_content / multi_replace_file_content.
export const AGY_PLUGIN_NAME = 'agenfk-plugin';
export const AGY_EDIT_TOOLS = 'edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content';
export const AGY_READ_TOOLS = 'run_command|read_file|view_file';

export function buildAgyPluginHooks(binDir) {
  const cmd = (script) => `node "${path.join(binDir, script)}" --client agy`;
  const handler = (script) => ({ type: 'command', command: cmd(script) });
  return {
    'agenfk-gatekeeper': {
      PreToolUse: [{ matcher: AGY_EDIT_TOOLS, hooks: [handler('agenfk-gatekeeper.mjs')] }],
    },
    'agenfk-mcp-enforcer': {
      PreToolUse: [{ matcher: AGY_READ_TOOLS, hooks: [handler('agenfk-mcp-enforcer.mjs')] }],
    },
    // agy's PostToolUse cannot add context, so the PR hook saves its reminder there and injects it
    // as a system message before the next model call (PreInvocation: a flat list of handlers).
    'agenfk-pr-hook': {
      PostToolUse: [{ matcher: 'run_command', hooks: [handler('agenfk-pr-hook.mjs')] }],
      PreInvocation: [handler('agenfk-pr-hook.mjs')],
    },
  };
}

// agy loads only rules/AGENTS.md from a plugin's rules/, and truncates a rule file past 24,000
// bytes. The Gemini bundle is the source (same CLI-first text, kept in step by
// rule-bundle-parity): the workflow sections stay inline and the command reference, from
// `### Command Reference` on, moves to a file beside it that the rules point to.
export const AGY_RULES_MAX_BYTES = 24000;
const AGY_REFERENCE_HEADING = '### Command Reference';
const AGY_ENFORCEMENT_NOTE =
  '> **Antigravity enforcement note**: these rules are enforced mechanically. AgEnFK hooks deny a\n' +
  '> file edit when no card is in an active step, and deny reading `.agenfk/db.sqlite` or calling\n' +
  '> the local server with `curl` - `agenfk gatekeeper` returning `✅ AUTHORIZED` is your green light to edit.';

export function buildAgyRules(geminiRules, referencePath) {
  const lines = geminiRules.split('\n');
  // Swap the Gemini note ("does not support PreToolUse hooks") for agy's: a blockquote paragraph.
  const noteAt = lines.findIndex((l) => l.startsWith('> **') && l.includes('enforcement note**'));
  if (noteAt >= 0) {
    let end = noteAt;
    while (end + 1 < lines.length && lines[end + 1].startsWith('>')) end++;
    lines.splice(noteAt, end - noteAt + 1, ...AGY_ENFORCEMENT_NOTE.split('\n'));
  }
  // ... and the line under the forbidden-shortcuts table that says the same.
  const text = lines.join('\n').replace(
    /^Gemini CLI does not support PreToolUse hooks, so the above is enforced by instruction — you MUST comply\./m,
    'In Antigravity an AgEnFK hook denies these calls.',
  );
  const cut = text.indexOf(`\n${AGY_REFERENCE_HEADING}`);
  if (cut < 0) throw new Error(`geminirules/GEMINI.md has no "${AGY_REFERENCE_HEADING}" section to split off`);
  const rules = text.slice(0, cut).trimEnd() + '\n\n' +
    '### Where the command reference is\n\n' +
    `The full \`agenfk\` command reference (every command and flag, JIRA linking, \`--json\` output and MCP mode) is in \`${referencePath}\`. ` +
    'Read it with your file reading tool before using a command you are unsure of, and run `agenfk <command> --help` for the authoritative options.\n';
  const reference = '# AgEnFK command reference\n\n' + text.slice(cut + 1);
  return { rules, reference };
}

// Decide whether to register the agenfk MCP server with Codex (CGLAB-15).
//
// Codex runs tools in a sandbox that often blocks outbound localhost, so the
// agenfk CLI cannot reach the local API server there. The MCP stdio server is not
// subject to that restriction, so — unlike every other client, which stays
// CLI-only unless --with-mcp — Codex gets MCP registered BY DEFAULT, overriding
// AgEnFK's global CLI-only default.
//
// Precedence (highest first):
//   --no-mcp            → false (explicit opt-out this run; persisted so it sticks)
//   --with-mcp          → true  (explicit opt-in re-enables a prior opt-out)
//   persistedCodexMcp   → a prior decision (so an opt-out survives flag-less upgrades)
//   otherwise           → true  (default on for Codex)
//
// persistedCodexMcp is `config.codexMcp` from ~/.agenfk/config.json; without it an
// opt-out would silently un-stick on the next flag-less `agenfk upgrade`.
/**
 * @param {{ noMcp?: boolean, withMcp?: boolean, persistedCodexMcp?: boolean }} [opts]
 * @returns {boolean}
 */
export function shouldRegisterCodexMcp({ noMcp = false, withMcp = false, persistedCodexMcp } = {}) {
  if (noMcp) return false;
  if (withMcp) return true;
  if (persistedCodexMcp === false) return false;
  return true;
}

// Return the "source <rc>" hint string, or null when no rc file was modified (#4).
// Showing the hint when nothing was changed is misleading — the export was correctly
// skipped because ~/.local/bin was already on PATH.
export function shellSourceHint({ rcModified, shell } = {}) {
  if (!rcModified) return null;
  switch (shell) {
    case 'zsh': return 'source ~/.zshrc';
    case 'bash': return 'source ~/.bashrc';
    case 'fish': return 'source ~/.config/fish/config.fish';
    default: return 'source your shell rc file';
  }
}

// --- macOS metadata guards (CGLAB-94 / issue #163) -------------------------
//
// Releases cut on macOS shipped an AppleDouble `._<name>` companion for every
// file carrying an extended attribute. Those entries look like ordinary files
// to every consumer: `._agenfk.md` satisfies an `endsWith('.md')` filter, so
// the skills/commands sync copied them into ~/.claude/skills et al, where each
// `._agenfk-*` directory was surfaced as a skill whose description is mojibake
// binary — injected into the system prompt of every agent session.
//
// Packaging is fixed at the source (scripts/package-helpers.mjs), but these
// guards must stay: a user upgrading from a polluted release still has the
// artifacts on disk, and the installer must neither propagate nor preserve them.

// True for macOS resource-fork / Finder metadata: never install it, and sweep it
// when a previous (polluted) release left it in a skills/commands dir.
// Deliberately matches any `._*` entry, not just `._agenfk*` — the AppleDouble
// twin of a real agenfk skill is named after the skill.
export function isMacMetadata(name) {
  return typeof name === 'string' && (name.startsWith('._') || name === '.DS_Store');
}

// Filter for source files a sync step may install: real payload only.
export function isInstallableMarkdown(name) {
  return typeof name === 'string' && name.endsWith('.md') && !isMacMetadata(name);
}

// A command file installed as a skill needs a `name:` in its frontmatter
// (Claude Code, Codex, OpenCode, Cursor, Gemini). Injected right after the
// opening `---` when missing, in the file's own line ending: a Windows checkout
// (core.autocrlf) has CRLF, and matching only `---\n` skipped the injection there.
export function withSkillName(content, skillName) {
  const open = /^---(\r?\n)/.exec(content);
  if (!open || /^name:\s/m.test(content)) return content;
  const eol = open[1];
  return `---${eol}name: ${skillName}${eol}${content.slice(open[0].length)}`;
}

// Commands that cut releases of the AgEnFK framework itself. They live in the
// repo's own .claude/commands/ and must NEVER reach a user's global config.
const REPO_PRIVATE_NAMES = ['agenfk-release', 'agenfk-release-beta', 'agenfk-release-hub'];

// True for a repo-private release command in either shape a copy step sees it:
// `agenfk-release.md` (a flat command) or `agenfk-release/` (a skill dir).
//
// Applied at COPY sites only, deliberately NOT folded into
// isInstallableMarkdown: removal steps (uninstall, removeCommandsFromDir) filter
// with that predicate to decide what to DELETE, and excluding these names there
// would leave a leaked copy behind forever instead of cleaning it up.
//
// Mirrored in packages/cli/src/index.ts, which cannot import from scripts/.
export function isRepoPrivateCommand(name) {
  if (typeof name !== 'string') return false;
  const base = shadowedName(name).replace(/\.md$/, '');
  return REPO_PRIVATE_NAMES.includes(base);
}

// The name an AppleDouble twin shadows: `._agenfk.md` -> `agenfk.md`.
function shadowedName(name) {
  return name.startsWith('._') ? name.slice(2) : name;
}

// True for an entry we own in a SHARED skills/commands dir: one of ours, or the
// AppleDouble twin of one of ours. Deliberately mirrored in uninstall-helpers.mjs
// rather than imported: the uninstaller must keep working on a partial install
// where this module may be missing, which is exactly when it gets run.
export function isAgenfkOwnedEntry(name) {
  return typeof name === 'string' && shadowedName(name).startsWith('agenfk');
}

/**
 * Are these the same directory on disk? By (dev, inode), not by spelling: a
 * symlinked ~/.agenfk-system, or a path cased differently on APFS, is still
 * that directory (Codex review of 658ef023). False when either is missing.
 */
export function sameDirectory(a, b) {
  try {
    // BigInt: as plain numbers, distinct 64-bit inodes can round to one value
    // (2^53 and 2^53+1 do). And an inode of 0 is no identity at all - some
    // filesystems report it - so it never proves two paths the same: when in
    // doubt, the tree is treated as a checkout and left alone.
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    if (!x.ino || !y.ino) return false;
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}

/**
 * A developer's working tree, not an installed copy (658ef023): it holds .git
 * (a directory, or the file a worktree or submodule has). Except
 * ~/.agenfk-system, which IS a clone in real installs - packages/create's
 * --rebuild and download-failure fallbacks clone into it.
 *
 * Mirrored in packages/cli/src/index.ts and packages/server/src/hub/upgradeSync.ts,
 * which cannot import from scripts/.
 */
export function isDevCheckout(root, home = os.homedir()) {
  if (!existsSync(path.join(root, '.git'))) return false;
  return !sameDirectory(root, path.join(home, '.agenfk-system'));
}


const SERVER_PATTERN = 'packages/server/dist/server.js';

/**
 * The port the installer may probe for a server of its own (BUG d95009ff), or null: the port
 * this install's server persisted (~/.agenfk/server-port), else an AGENFK_PORT the caller set.
 * Never the bare default - in a HOME that has run no server, port 3000 is somebody else's.
 */
export function probeServerPort({ env = process.env, readPortFile }) {
  const valid = (v) => (typeof v === 'string' && /^\d{1,5}$/.test(v.trim()) ? v.trim() : null);
  let persisted = null;
  try { persisted = valid(readPortFile()); } catch { persisted = null; }
  return persisted ?? valid(env.AGENFK_PORT ?? '');
}

/**
 * Is an agenfk server process alive right now? `run` is spawnSync's shape,
 * passed in so this stays side-effect-free. Only an actual node/bun invocation
 * of the server bin counts - not any process whose argv happens to embed the
 * path (an editor with the file open, a `grep`/`tail`, the install's own tooling).
 *
 * On win32 the list comes from CIM, even under Git Bash: wmic is gone from
 * current Windows 11, and Git Bash's `ps` cannot see a native node.exe (#199).
 * The CLI's killPatterns (packages/cli/src/index.ts) lists the same way; it
 * cannot import from scripts/.
 */
export function serverProcessAlive(run, { platform = process.platform, root } = {}) {
  // BUG d95009ff: only THIS install's server. Matching the bare relative path saw every
  // install's server on the machine, so an install into another HOME restarted - killed -
  // the developer's live one. Required: a caller that forgets it must not match them all.
  if (typeof root !== 'string' || !root) throw new TypeError('serverProcessAlive: root (this install\'s directory) is required');
  // Windows paths take either slash and any case; POSIX paths are what they say.
  const asPath = (line) => (platform === 'win32' ? line.replace(/\\/g, '/').toLowerCase() : line);
  const target = asPath(`${root.replace(/[\\/]+$/, '')}/${SERVER_PATTERN}`);
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The whole path, as an argument: not the tail of a longer one (/x/opt/agenfk/... for /opt/agenfk).
  const ownServer = new RegExp(`(?:^|[\\s"'])${escaped}(?=$|[\\s"'])`);
  const looksLikeServerCmd = (line) =>
    ownServer.test(asPath(line)) && /(^|[\/\\\s"])(node|node\.exe|bun|bun\.exe)([\s."]|$)/i.test(line);
  try {
    if (platform === 'win32') {
      const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, windowsHide: true });
      const json = (out.stdout || '').trim();
      if (!json) return false;
      const parsed = JSON.parse(json);
      // ConvertTo-Json prints a lone process as an object, not an array of one.
      return (Array.isArray(parsed) ? parsed : [parsed])
        .some(p => typeof p?.CommandLine === 'string' && looksLikeServerCmd(p.CommandLine));
    }
    const out = run('ps', ['-ax', '-o', 'command'], { encoding: 'utf8', windowsHide: true });
    if (out.status === 0 && typeof out.stdout === 'string') {
      return out.stdout.split('\n').some(looksLikeServerCmd);
    }
    // Fallback: pgrep against a node-anchored regex if ps is unavailable.
    // Escape every regex metacharacter, not just the dot - a partial escape is
    // the kind that quietly stops matching when the pattern changes.
    const pgPattern = escaped;
    const pg = run('pgrep', ['-f', `(node|bun).*${pgPattern}`], { encoding: 'utf8', windowsHide: true });
    return pg.status === 0 && (pg.stdout || '').trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * CGLAB-696: installs the pinned smolvm Airlock runs on, where Airlock is in use, with the CLI
 * just installed (`agenfk airlock install --if-enabled`). A failure is warned about with how to
 * retry, never thrown: the rest of AgEnFK works without it.
 */
export function installAirlockRuntime({ run, rootDir, node = process.execPath, warn, detail }) {
  const cli = path.join(rootDir, 'packages/cli/bin/agenfk.js');
  const r = run(node, [cli, 'airlock', 'install', '--if-enabled'], { encoding: 'utf8', windowsHide: true, timeout: 900_000 });
  const said = `${r?.stdout ?? ''}${r?.stderr ?? ''}`.trim();
  if (r?.status === 0) {
    if (said) detail(`  ${said}`);
    return;
  }
  const why = said || r?.error?.message || `exit ${r?.status}`;
  warn(`Could not install smolvm for Airlock: ${why}. Install it with: agenfk airlock install`);
}

// Offer to sign in to a discovered corporate Hub after install (INFRA-463).
// Every collaborator is injected so the decision is testable without a TTY,
// DNS or a real login. Fails open: nothing here may fail the install.
// Returns { action: 'login' | 'skipped' | 'printed', reason? }.
export async function hubSignInStep({ argv = [], env = {}, isTTY = false, hubConfigExists = false, discover, ask, runLogin, print = console.log } = {}) {
  if (argv.includes('--no-hub')) return { action: 'skipped', reason: '--no-hub' };
  if (env.AGENFK_NO_HUB === '1') return { action: 'skipped', reason: 'AGENFK_NO_HUB=1' };
  // An existing hub.json means the machine is already signed in: never re-prompt.
  if (hubConfigExists) return { action: 'skipped', reason: 'hub.json exists' };
  let found;
  try {
    found = await discover();
  } catch (e) {
    return { action: 'skipped', reason: `discovery failed: ${e?.message ?? e}` };
  }
  if (!found?.url) return { action: 'skipped', reason: 'no hub discovered' };
  const where = `${found.url} (found via ${found.source ?? 'discovery'})`;
  // CI can have a terminal with nobody at it.
  if (!isTTY || env.CI) {
    print(`  A corporate Hub was found at ${where}. Sign in with: agenfk hub login`);
    return { action: 'printed' };
  }
  try {
    const answer = String(await ask(`  Sign in to the corporate Hub at ${where}? [Y/n] `) ?? '').trim().toLowerCase();
    if (answer === 'n' || answer === 'no') {
      print('  Skipped. Sign in later with: agenfk hub login');
      return { action: 'skipped', reason: 'declined' };
    }
    const code = await runLogin(found.url);
    if (code === 0) return { action: 'login' };
    print(`  Hub sign-in did not complete (exit ${code}). Retry with: agenfk hub login`);
    return { action: 'skipped', reason: `login exited ${code}` };
  } catch (e) {
    print(`  Hub sign-in did not complete (${e?.message ?? e}). Retry with: agenfk hub login`);
    return { action: 'skipped', reason: 'login failed' };
  }
}

/**
 * The real dependencies install.mjs hands hubSignInStep, kept here so they
 * can be tested: discovery comes from the CLI build under rootDir (a CommonJS
 * module, so its export may sit on `default`), sign-in runs that build's
 * `hub login`. Every dependency can be swapped by a test.
 */
export async function offerHubSignIn({
  rootDir,
  argv = process.argv,
  env = process.env,
  isTTY = Boolean(process.stdin.isTTY),
  homedir = () => os.homedir(),
  exists = (p) => existsSync(p),
  importModule = (p) => import(pathToFileURL(p).href),
  spawn = (cmd, args, opts) => spawnSync(cmd, args, { ...opts, windowsHide: true }),
  ask,
  print = console.log,
} = {}) {
  const cliDist = path.join(rootDir, 'packages', 'cli', 'dist');
  return hubSignInStep({
    argv,
    env,
    isTTY,
    hubConfigExists: exists(path.join(homedir(), '.agenfk', 'hub.json')),
    discover: async () => {
      const mod = await importModule(path.join(cliDist, 'hub', 'discovery.js'));
      const discoverHub = mod.discoverHub ?? mod.default?.discoverHub;
      if (typeof discoverHub !== 'function') throw new Error('discovery module has no discoverHub');
      return discoverHub();
    },
    ask: ask ?? (async (question) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try { return await new Promise((resolve) => rl.question(question, resolve)); } finally { rl.close(); }
    }),
    runLogin: async (url) => spawn(process.execPath, [path.join(cliDist, 'index.js'), 'hub', 'login', '--url', url], { stdio: 'inherit' }).status ?? 1,
    print,
  });
}
