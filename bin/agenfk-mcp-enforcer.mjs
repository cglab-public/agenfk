#!/usr/bin/env node
/**
 * AgenFK MCP Enforcer — PreToolUse hook for Claude Code
 *
 * Blocks the two routes around the AgEnFK server (the single owner of state):
 *   1. Direct database reads  — .agenfk/db.sqlite or .agenfk/db.json via Bash or Read
 *   2. Direct REST API calls  — curl/wget to localhost:3000 or 127.0.0.1:3000
 *
 * The `agenfk` CLI and the MCP tools are interchangeable ways in, so neither is
 * blocked (BUG ec325925: until then a February MCP-first rule refused CLI reads
 * whenever the MCP server was registered).
 *
 * Registered in ~/.claude/settings.json as a PreToolUse hook with matcher: Bash|Read
 */

import fs from 'fs';
import path from 'path';

async function getToolIntent() {
    return new Promise((resolve) => {
        let data = '';
        const timeout = setTimeout(() => resolve(null), 500);
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => data += chunk);
        process.stdin.on('end', () => {
            clearTimeout(timeout);
            try {
                resolve(data.trim() ? JSON.parse(data) : null);
            } catch {
                resolve(null);
            }
        });
        process.stdin.on('close', () => {
            clearTimeout(timeout);
            resolve(null);
        });
    });
}

// project.json (shared settings) or local.json (this machine's id, CGLAB-625) marks a project.
function isInsideAgenFKProjectDir(dirPath) {
    if (!dirPath) return false;
    let dir = dirPath;
    const root = path.parse(dir).root;
    while (dir !== root) {
        if (fs.existsSync(path.join(dir, '.agenfk', 'project.json')) || fs.existsSync(path.join(dir, '.agenfk', 'local.json'))) return true;
        dir = path.dirname(dir);
    }
    return false;
}

/** How to read state instead: the CLI first, MCP as its equivalent. */
const INSTEAD =
    '\n\nRead and change state through the agenfk CLI instead:\n' +
    '  agenfk list --project <id> --json  •  agenfk get <id> --json  •  agenfk create ...  •  agenfk update <id> ...  •  agenfk verify <id> ...\n' +
    '(or the equivalent mcp__agenfk__* tools, when installed with --with-mcp).';

/** agy JSON-quotes some string args a second time (`"\"/a/b\""`); unwrap that layer. */
function unquoteAgyArg(value) {
    if (typeof value !== 'string') return undefined;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        try {
            const parsed = JSON.parse(value);
            if (typeof parsed === 'string') return parsed;
        } catch { /* not JSON: keep it as it is */ }
    }
    return value;
}

/**
 * Antigravity CLI (agy, GH-451): `{ toolCall: { name, args } }` with PascalCase args, mapped here
 * onto the Bash and Read rules below. agy blocks only on `{"decision":"deny"}` (`block` fails open
 * there) and reads `{}` as no objection. The hook runs from the directory holding its hooks.json,
 * so the agent's directory is the payload's `cwd`.
 */
function fromAgy(intent) {
    const name = intent.toolCall?.name ?? '';
    const args = intent.toolCall?.args ?? {};
    if (name === 'run_command') return { tool: 'Bash', input: { command: unquoteAgyArg(args.CommandLine) ?? '' } };
    if (name === 'read_file' || name === 'view_file') {
        return { tool: 'Read', input: { file_path: unquoteAgyArg(args.Path) ?? unquoteAgyArg(args.AbsolutePath) ?? '' } };
    }
    return { tool: name, input: {} };
}

/**
 * Where an agy command runs: run_command's own `Cwd` when it names one (relative to the session's),
 * else the session's `cwd`.
 */
function agyCommandDir(intent) {
    const session = typeof intent.cwd === 'string' && intent.cwd ? intent.cwd : null;
    const own = unquoteAgyArg(intent.toolCall?.args?.Cwd);
    if (!own) return session;
    return path.isAbsolute(own) ? own : path.resolve(session ?? process.cwd(), own);
}

const clientIdx = process.argv.indexOf('--client');
const toolIntent = await getToolIntent();
const agy = (clientIdx >= 0 && process.argv[clientIdx + 1] === 'agy') ||
    !!(toolIntent && typeof toolIntent.toolCall === 'object' && toolIntent.toolCall);

function block(reason) {
    process.stdout.write(JSON.stringify({ decision: agy ? 'deny' : 'block', reason: reason + INSTEAD }));
    process.exit(0);
}

/** No objection: silence for Claude Code, `{}` for agy. */
function pass() {
    if (agy) process.stdout.write('{}');
    process.exit(0);
}

if (!toolIntent) pass();

// Claude Code (and Codex) send the tool as `tool_name`; `tool` is kept for
// clients/tests that use the older shape. Reading only `tool` meant no rule
// ever fired under Claude Code.
const { tool, input } = agy
    ? fromAgy(toolIntent)
    : { tool: toolIntent.tool_name || toolIntent.tool || '', input: toolIntent.tool_input || {} };

// ── Bash tool checks ──────────────────────────────────────────────────────────
if (tool === 'Bash') {
    const command = input.command || '';

    // 1. Block direct database access (.agenfk/db.sqlite or .agenfk/db.json)
    if (/\.agenfk[/\\](db\.sqlite|db\.json)/.test(command)) {
        block(
            'AgenFK MCP ENFORCER: Direct database access is forbidden.\n\n' +
            'Do NOT read .agenfk/db.sqlite or .agenfk/db.json via Bash.'
        );
    }

    // 2. Block direct REST API calls to the AgenFK server
    if (/\b(curl|wget)\b[\s\S]*\b(localhost:3000|127\.0\.0\.1:3000)\b/.test(command)) {
        const cwd = (agy && agyCommandDir(toolIntent)) || process.env.PWD || process.cwd();
        if (isInsideAgenFKProjectDir(cwd)) {
            block(
                'AgenFK MCP ENFORCER: Direct REST API calls to the AgenFK server are forbidden.\n\n' +
                'Do NOT use curl/wget to http://localhost:3000.'
            );
        }
    }
}

// ── Read tool checks ──────────────────────────────────────────────────────────
if (tool === 'Read') {
    const filePath = input.file_path || '';

    if (/\.agenfk[/\\](db\.sqlite|db\.json)/.test(filePath)) {
        block(
            'AgenFK MCP ENFORCER: Direct reads of AgenFK database files are forbidden.\n\n' +
            'Do NOT read .agenfk/db.sqlite or .agenfk/db.json via the Read tool.'
        );
    }
}

pass();
