#!/usr/bin/env node
import http from 'http';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

/**
 * Resolve the AgEnFK API base URL.
 *
 * The API server binds to whatever port is free (bumping off 3000 when it is
 * busy) and records the ACTUAL port in ~/.agenfk/server-port. This hook is a
 * standalone script installed under ~/.agenfk/bin (no access to @agenfk/telemetry),
 * so it reads that file directly. If it hardcoded :3000 it would reach nothing
 * whenever the server bumped ports, fail open, and silently stop enforcing.
 *
 * Precedence mirrors telemetry's getApiUrl(): explicit AGENFK_API_URL wins, then
 * the server-written port file (the actual bound port), then the AGENFK_PORT/PORT
 * env hints (the requested port), then the default.
 */
export function resolveApiUrl(env = process.env, homeDir = os.homedir()) {
  if (env.AGENFK_API_URL) return env.AGENFK_API_URL;
  try {
    const raw = fs.readFileSync(path.join(homeDir, '.agenfk', 'server-port'), 'utf8').trim();
    const n = Number.parseInt(raw, 10);
    if (Number.isInteger(n) && n > 0 && n < 65536) return `http://127.0.0.1:${n}`;
  } catch { /* file not written yet — fall through */ }
  const envPort = env.AGENFK_PORT || env.PORT;
  if (envPort) {
    const n = Number.parseInt(String(envPort), 10);
    if (Number.isInteger(n) && n > 0 && n < 65536) return `http://127.0.0.1:${n}`;
  }
  return 'http://127.0.0.1:3000';
}

const API_URL = resolveApiUrl();

// Read and parse stdin robustly to understand the tool context
async function getToolIntent() {
    return new Promise((resolve) => {
        let data = '';
        const timeout = setTimeout(() => resolve(null), 500); // Wait up to 500ms
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (chunk) => data += chunk);
        process.stdin.on('end', () => {
            clearTimeout(timeout);
            try {
                if (!data.trim()) {
                    resolve(null);
                    return;
                }
                const json = JSON.parse(data);
                resolve(json && typeof json === 'object' ? json : null);
            } catch {
                resolve(null);
            }
        });
        // If stdin is closed but no data was received
        process.stdin.on('close', () => {
            clearTimeout(timeout);
            resolve(null);
        });
    });
}

function normalizePath(p) {
    if (!p) return p;
    // Handle MinGW/MSYS2 paths: /c/Users -> C:/Users
    if (process.platform === 'win32' && /^\/[a-zA-Z]\//.test(p)) {
        return p[1].toUpperCase() + ':' + p.slice(2);
    }
    return p;
}

// A project's .agenfk holds project.json (shared settings) or local.json (this
// machine's id, CGLAB-625) - either marks it, since project.json is optional.
function marksProject(dir) {
    return fs.existsSync(path.join(dir, '.agenfk', 'project.json')) || fs.existsSync(path.join(dir, '.agenfk', 'local.json'));
}

// Walk up from filePath looking for a project marker
function isInsideAgenFKProject(filePath) {
    if (!filePath) return false;
    const normalized = normalizePath(filePath);
    let dir = path.isAbsolute(normalized) ? path.dirname(normalized) : path.dirname(path.resolve(normalized));
    const root = path.parse(dir).root;
    while (dir !== root) {
        if (marksProject(dir)) return true;
        dir = path.dirname(dir);
    }
    return false;
}

// Statuses that are never considered "active coding" regardless of flow name.
const INACTIVE_STATUSES = new Set(['TODO', 'DONE', 'BLOCKED', 'PAUSED', 'IDEAS', 'ARCHIVED', 'TRASHED']);

async function checkInProgress() {
    return new Promise((resolve) => {
        // Fetch all items without a status filter so custom coding-step names
        // (e.g. 'create_unit_tests' in a TDD flow) are recognised as active.
        const req = http.get(`${API_URL}/items`, { timeout: 2000 }, (res) => {
            if (res.statusCode !== 200) {
                resolve(true); // Graceful skip on API issues
                return;
            }

            let data = '';
            res.on('data', (chunk) => data += chunk);
            res.on('end', () => {
                try {
                    const items = JSON.parse(data);
                    const hasActive = Array.isArray(items) && items.some(
                        i => !INACTIVE_STATUSES.has((i.status ?? '').toUpperCase())
                    );
                    resolve(hasActive);
                } catch (e) {
                    resolve(true); // Graceful skip on parse error
                }
            });
        });

        req.on('error', () => resolve(true)); // Graceful skip on connection error
        req.on('timeout', () => {
            req.destroy();
            resolve(true);
        });
    });
}

/**
 * Antigravity CLI (agy, GH-451) sends `{ toolCall: { name, args } }` with PascalCase args, and
 * blocks a call only on `{"decision":"deny"}`: the `block` Claude Code reads is not a decision agy
 * knows, so it would let the edit through. `{}` passes the call on without auto-approving it, which
 * `allow` would do. The hook runs from the directory holding its hooks.json, so the agent's own
 * directory is the payload's `cwd`.
 */
export function isAgyPayload(input, argv = process.argv) {
    const i = argv.indexOf('--client');
    if (i >= 0 && argv[i + 1] === 'agy') return true;
    return !!(input && typeof input === 'object' && input.toolCall && typeof input.toolCall === 'object');
}

/** agy JSON-quotes some string args a second time (`"\"/a/b.ts\""`); unwrap that layer. */
export function unquoteAgyArg(value) {
    if (typeof value !== 'string') return undefined;
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        try {
            const parsed = JSON.parse(value);
            if (typeof parsed === 'string') return parsed;
        } catch { /* not JSON: keep it as it is */ }
    }
    return value;
}

/** The file an agy edit tool targets: `Path` (edit_file, write_file) or `TargetFile` (older tools). */
function agyFilePath(input) {
    const args = input?.toolCall?.args ?? {};
    const raw = unquoteAgyArg(args.Path) ?? unquoteAgyArg(args.TargetFile) ?? unquoteAgyArg(args.AbsolutePath);
    if (!raw) return null;
    const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
    return path.isAbsolute(normalizePath(raw)) ? raw : path.resolve(cwd, raw);
}

async function main() {
    const toolIntent = await getToolIntent();
    const agy = isAgyPayload(toolIntent);
    // agy reads an answer on every call; Claude Code reads silence as no objection.
    const pass = () => {
        if (agy) process.stdout.write('{}');
        process.exit(0);
    };

    // Extract file path from tool input (Edit/Write use file_path, NotebookEdit uses notebook_path)
    const filePath = agy
        ? agyFilePath(toolIntent)
        : (toolIntent?.tool_input?.file_path || toolIntent?.tool_input?.notebook_path || null);

    // Only enforce workflow for files inside an AgenFK-managed project directory
    if (!isInsideAgenFKProject(filePath)) {
        pass();
    }

    // Allow release commands to bypass the gatekeeper via a short-lived flag file
    const skipFlagPath = path.join(process.env.HOME || process.env.USERPROFILE || '', '.agenfk', 'skip-gatekeeper');
    if (fs.existsSync(skipFlagPath)) {
        const ageMs = Date.now() - fs.statSync(skipFlagPath).mtimeMs;
        if (ageMs < 5 * 60 * 1000) {
            pass(); // Flag is fresh — release command in progress, allow
        }
        fs.unlinkSync(skipFlagPath); // Stale flag — clean up and enforce normally
    }

    const hasInProgress = await checkInProgress();

    if (!hasInProgress) {
        const toolName = (agy ? toolIntent?.toolCall?.name : (toolIntent?.tool_name || toolIntent?.tool)) || 'unknown tool';
        const reason = `AgenFK WORKFLOW VIOLATION: No task is actively being worked on while attempting to use ${toolName}.\n\nBefore modifying files you must have a task in an active coding step (e.g. IN_PROGRESS, create_unit_tests, or your flow's first working step).\n\n  1. Create a task:  agenfk create item --type TASK --title "<title>"\n  2. Start it:       agenfk verify <id>  (advances from TODO to the coding step)\n\nThen retry your change.`;

        process.stdout.write(JSON.stringify({
            decision: agy ? 'deny' : 'block',
            reason: reason
        }));
        process.exit(0);
    }

    pass();
}

// ESM entry detection: only run when executed directly, not when imported (unit
// tests import resolveApiUrl without triggering the enforcement logic).
const isMain = (() => {
    try {
        if (!process.argv[1]) return false;
        // Compare real filesystem paths, not `new URL(import.meta.url).pathname`:
        // on Windows the URL pathname is `/C:/...` while argv[1] is `C:\...`, so
        // a string compare never matched and the hook silently never ran.
        const self = fs.realpathSync(fileURLToPath(import.meta.url));
        const entry = fs.realpathSync(path.resolve(process.argv[1]));
        return process.platform === 'win32'
            ? self.toLowerCase() === entry.toLowerCase()
            : self === entry;
    } catch { return false; }
})();
if (isMain) {
    main().catch(() => process.exit(0));
}
