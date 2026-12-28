import fs from 'fs/promises';
import { existsSync, chmodSync, writeFileSync, readdirSync, copyFileSync, readFileSync, renameSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync, execSync } from 'child_process';
import crypto from 'crypto';
import { fileURLToPath, pathToFileURL } from 'url';
import readline from 'readline';
import { writePrivateFileSync } from './private-file.mjs';
import { forceLocalFlag, tarPath } from '../bin/tar-flags.mjs';
import { runTool } from './client-cli.mjs';
import { resolveRulesScope, shellSourceHint, buildCodexHooksConfig, buildAgyHooksConfig, buildAgyPluginHooks, buildAgyRules, AGY_PLUGIN_NAME, AGY_RULES_MAX_BYTES, shouldRegisterCodexMcp, isInstallableMarkdown, withSkillName, isRepoPrivateCommand, isMacMetadata, isAgenfkOwnedEntry, buildPosixWrapper, applyClaudeHooks, isDevCheckout, claudeMcpServerCommand, serverProcessAlive, probeServerPort, installAirlockRuntime, offerHubSignIn } from './install-helpers.mjs';

const GREEN = '\x1b[32m';
const BLUE = '\x1b[34m';
const YELLOW = '\x1b[33m';
const RED = '\x1b[31m';
const NC = '\x1b[0m';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const agenfkHome = path.join(os.homedir(), '.agenfk');

const isMinGW = !!(process.env.MSYSTEM || process.env.MINGW_PREFIX || (os.platform() === 'win32' && process.env.SHELL?.includes('bash')));

// Returns the platform-appropriate path for Cursor's global mcp.json.
function getCursorMcpPath() {
    if (os.platform() === 'win32') {
        const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
        return path.join(appData, 'Cursor', 'mcp.json');
    } else if (os.platform() === 'darwin') {
        return path.join(os.homedir(), '.cursor', 'mcp.json');
    } else {
        return path.join(os.homedir(), '.config', 'cursor', 'mcp.json');
    }
}

// Converts a MinGW POSIX path (/c/Users/...) to a Win32 path (C:\Users\...)
// so that native Windows apps (like Cursor) can resolve it correctly.
function toWindowsPath(p) {
    if (isMinGW && /^\/[a-zA-Z]\//.test(p)) {
        return p[1].toUpperCase() + ':' + p.slice(2).replace(/\//g, '\\');
    }
    return p;
}

// Returns the platform-appropriate directory for Cursor's global rules (.mdc files).
function getCursorRulesDir() {
    if (os.platform() === 'win32') {
        const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
        return path.join(appData, 'Cursor', 'rules');
    } else if (os.platform() === 'darwin') {
        return path.join(os.homedir(), '.cursor', 'rules');
    } else {
        return path.join(os.homedir(), '.config', 'cursor', 'rules');
    }
}

function ask(rl, question) {
    return new Promise(resolve => rl.question(question, resolve));
}

async function run() {
    const debuglog = process.argv.includes('--debuglog');
    // e04dac92: quiet by default. The step-by-step log is `--debuglog` only;
    // warnings and errors always print; `--quiet` (what `agenfk upgrade` runs,
    // since it prints its own summary) drops the closing summary too.
    const quiet = process.argv.includes('--quiet') && !debuglog;
    const detail = debuglog ? (...args) => console.log(...args) : () => {};
    const say = quiet ? () => {} : (...args) => console.log(...args);
    const warn = (msg) => console.log(`${YELLOW}⚠ ${msg}${NC}`);
    // A child's own output is detail too; on failure, it is the explanation.
    const childStdio = debuglog ? 'inherit' : 'pipe';
    // Piped output is buffered; the 1MB default is not enough for an npm ci or
    // an old macOS-built archive's per-entry tar warnings (ENOBUFS reads as failure).
    const childMaxBuffer = 64 * 1024 * 1024;
    const childOutput = (r) => `${r?.stdout ?? ''}${r?.stderr ?? ''}`.trim();
    // The telemetry notice and next steps are a first install's alone. Keyed on
    // the CLI shim only this installer writes - not ~/.agenfk/config.json, which
    // `agenfk config set`, the desktop's settings and hub setup create too.
    const firstInstall = !existsSync(path.join(os.homedir(), '.local', 'bin', os.platform() === 'win32' ? 'agenfk.cmd' : 'agenfk'));
    let installedVersion = '';
    let scopedClientMissing = false;
    try { installedVersion = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version || ''; } catch { /* unversioned tree */ }
    detail(`${BLUE}=== AgenFK Framework Installation ===${NC}`);
    const onlyPlatform = process.argv.find(arg => arg.startsWith('--only='))?.split('=')[1];
    const skipPlatform = process.argv.find(arg => arg.startsWith('--skip='))?.split('=')[1];
    const rulesScopeArg = process.argv.find(arg => arg.startsWith('--rules-scope='))?.split('=')[1];
    const rulesOnly = process.argv.includes('--rules-only');
    // MCP is opt-in: AgenFK is CLI-only by default. `--with-mcp` registers the
    // agenfk MCP server with each detected client; `--no-mcp` force-disables it.
    // The resolved preference is persisted in ~/.agenfk/config.json so that
    // re-installs (e.g. via `agenfk resume` / `agenfk integration install`)
    // honor a prior opt-in without re-passing the flag.
    const withMcpArg = process.argv.includes('--with-mcp');
    const noMcpArg = process.argv.includes('--no-mcp');
    // When installing project-scoped rules via `agenfk rules install`, the target
    // project is the user's current working directory, not the framework install dir.
    const projectDir = rulesOnly ? process.cwd() : rootDir;

    const debugLog = debuglog ? (...args) => console.log(`${YELLOW}[DEBUG]${NC}`, ...args) : () => {};

    // BUG 174270e6: capture whether an API server was already running before
    // we replace files on disk. If it was, we must restart it at the end so
    // it picks up the new code instead of executing the now-stale process image.
    let wasReachableBeforeInstall = false;
    let preInstallServerPort = process.env.AGENFK_PORT || '3000';

    if (debuglog) {
        debugLog('=== AgenFK Install Debug Log ===');
        debugLog('argv:', process.argv.join(' '));
        debugLog('cwd:', process.cwd());
        debugLog('rootDir:', rootDir);
        debugLog('platform:', os.platform(), '| arch:', os.arch(), '| node:', process.version);
        debugLog('WSL_DISTRO_NAME:', process.env.WSL_DISTRO_NAME || '(not set)');
        debugLog('WSL_INTEROP:', process.env.WSL_INTEROP || '(not set)');
        debugLog('AGENFK_DB_PATH env:', process.env.AGENFK_DB_PATH || '(not set)');
        debugLog('onlyPlatform:', onlyPlatform || '(none)');
        const agenfkConfigPath_ = path.join(agenfkHome, 'config.json');
        debugLog('~/.agenfk/config.json path:', agenfkConfigPath_);
        if (existsSync(agenfkConfigPath_)) {
            try {
                const cfg = readFileSync(agenfkConfigPath_, 'utf8');
                debugLog('~/.agenfk/config.json contents:', cfg.trim());
            } catch (e) {
                debugLog('~/.agenfk/config.json read error:', e.message);
            }
        } else {
            debugLog('~/.agenfk/config.json: NOT FOUND');
        }
        // Check if this install's server is reachable on the port it persisted (BUG d95009ff:
        // never the bare default - in a HOME that has run no server, 3000 is somebody else's).
        const serverPort = probeServerPort({ env: process.env, readPortFile: () => readFileSync(path.join(os.homedir(), '.agenfk', 'server-port'), 'utf8') });
        if (serverPort) {
            const serverCheck = spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '1', `http://localhost:${serverPort}/`], { encoding: 'utf8', windowsHide: true });
            const serverReachable = serverCheck.status === 0 && serverCheck.stdout.trim() !== '000';
            debugLog(`server on localhost:${serverPort}:`, serverReachable ? `REACHABLE (HTTP ${serverCheck.stdout.trim()})` : 'NOT REACHABLE');
            wasReachableBeforeInstall = serverReachable;
            preInstallServerPort = serverPort;
        } else {
            debugLog('server: no persisted port and no AGENFK_PORT - nothing of this install\'s to probe');
        }
    }

    // BUG 174270e6: even when --debuglog is OFF we still need to know if a
    // server was running, so do an unconditional reachability probe here too.
    // Cheap (one localhost curl with 1s timeout). The debug branch above will
    // overwrite this with the same value if --debuglog is on; idempotent.
    if (!wasReachableBeforeInstall) {
        const probePort = probeServerPort({ env: process.env, readPortFile: () => readFileSync(path.join(os.homedir(), '.agenfk', 'server-port'), 'utf8') });
        const probe = probePort
            ? spawnSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '1', `http://localhost:${probePort}/`], { encoding: 'utf8', windowsHide: true })
            : null;
        if (probe && probe.status === 0 && probe.stdout.trim() !== '000') {
            wasReachableBeforeInstall = true;
            preInstallServerPort = probePort;
        }
    }

    // BUG 2f491181: the reachability probe above is NOT sufficient on its own.
    // An upgrade must restart the running server in EVERY scenario, so we union
    // four independent signals — if any says a server was running, we restart:
    //
    //   1. The reachability probe above (cheap, but a 1s localhost curl can
    //      false-negative under install load).
    //   2. A direct process-liveness scan of the process table for the server
    //      bin. Timing-robust where the probe is flaky, and the decisive signal
    //      for direct / `npx` installs that never run `down`, so the server is
    //      still alive when install.mjs runs.
    //   3. AGENFK_SERVER_WAS_RUNNING — set by the `agenfk upgrade` CLI from the
    //      pre-`down` `servicesRunning` capture. Covers the manual path, where
    //      `down` has already killed the server before install.mjs runs (so 1+2
    //      both read false).
    //   4. An in-flight hub upgrade marker: `upgrade-state.json` with
    //      outcome === 'started', which the hub reconciler writes before it
    //      spawns the CLI. Self-heals the hub-driven path on the very upgrade
    //      that ships this code, since install.mjs is the only part of the
    //      upgrade that runs as the NEW (just-extracted) version.
    let upgradeInFlight = false;
    {
        const truthy = (v) => !!v && v !== '0' && v.toLowerCase() !== 'false';
        if (truthy(process.env.AGENFK_SERVER_WAS_RUNNING || '')) {
            wasReachableBeforeInstall = true;
        }
        // Signal 2: is an agenfk server process actually alive right now?
        // Cross-platform, mirrors the CLI's killPattern detection. This does
        // not depend on HTTP timing or hub connectivity — if the process is
        // there, we restart it onto the new code.
        const run = (file, args, opts) => spawnSync(file, args, { ...opts, windowsHide: true });
        if (!wasReachableBeforeInstall && serverProcessAlive(run, { root: rootDir })) {
            wasReachableBeforeInstall = true;
        }
        // Resolve the .agenfk dir the server uses, mirroring the server's own
        // dbPath resolution (server.ts / start-services.mjs): AGENFK_DB_PATH,
        // then ~/.agenfk/config.json's dbPath, then <rootDir>/.agenfk.
        let dbDir = path.join(rootDir, '.agenfk');
        if (process.env.AGENFK_DB_PATH) {
            dbDir = path.dirname(process.env.AGENFK_DB_PATH);
        } else {
            try {
                const cfg = JSON.parse(readFileSync(path.join(agenfkHome, 'config.json'), 'utf8'));
                if (cfg && typeof cfg.dbPath === 'string' && cfg.dbPath) dbDir = path.dirname(cfg.dbPath);
            } catch { /* no/invalid config → keep default */ }
        }
        const upgradeStatePath = path.join(dbDir, 'upgrade-state.json');
        try {
            if (existsSync(upgradeStatePath)) {
                const st = JSON.parse(readFileSync(upgradeStatePath, 'utf8'));
                // Only treat the marker as "a server is mid-upgrade right now"
                // when it is genuinely fresh. An interrupted upgrade (install
                // threw, machine rebooted, Ctrl-C) leaves a 'started' marker
                // that is only cleared on the next server boot's replay; without
                // this age guard a later unrelated install would read that stale
                // landmine and spuriously start a server the user never ran.
                // BUG 2f491181. Markers from older servers have no startedAt —
                // those are only ever written moments before install.mjs runs,
                // so treat a missing timestamp as fresh for back-compat.
                const STALE_MS = 10 * 60 * 1000;
                let fresh = true;
                if (st && typeof st.startedAt === 'string') {
                    const age = Date.now() - Date.parse(st.startedAt);
                    fresh = Number.isFinite(age) && age >= 0 && age < STALE_MS;
                }
                if (st && st.outcome === 'started' && fresh) {
                    upgradeInFlight = true;
                    wasReachableBeforeInstall = true;
                }
            }
        } catch { /* unreadable/malformed marker → ignore */ }
    }

    function shouldRun(platform) {
        if (onlyPlatform) return onlyPlatform.toLowerCase() === platform.toLowerCase();
        if (skipPlatform) return skipPlatform.toLowerCase() !== platform.toLowerCase();
        return true;
    }

    // 1. Verify pre-built dist bundles
    const requiredDists = [
        'packages/core/dist',
        'packages/storage-sqlite/dist',
        'packages/telemetry/dist',
        'packages/cli/dist',
        'packages/server/dist',
    ];

    // Remove stale TypeScript source directories from installed packages.
    // The distributable tarball only ships pre-built dist/ — any src/ present is from
    // a previous source-based install and must be removed to prevent a future upgrade
    // from accidentally rebuilding from old source instead of using the pre-built dist.
    const staleSrcDirs = [
        'packages/core/src',
        'packages/storage-sqlite/src',
        'packages/telemetry/src',
        'packages/cli/src',
        'packages/server/src',
        'packages/ui/src',
        'packages/create/src',
    ];
    function cleanStaleSrc() {
        // Safety guard: NEVER delete source directories when running from a dev
        // checkout. A distributed tarball never contains a `.git` directory, so
        // its presence means this is a working tree whose `src/` is the
        // authoritative source, not a stale leftover from a source-based install.
        // Without this guard, running install.mjs from a clone wipes
        // packages/*/src (the cleanup assumes a dist-only tarball layout).
        if (existsSync(path.join(rootDir, '.git'))) {
            detail('  Skipping stale-source cleanup (dev checkout detected: .git present).');
            return;
        }
        let cleaned = 0;
        for (const d of staleSrcDirs) {
            const fullPath = path.join(rootDir, d);
            if (existsSync(fullPath)) {
                rmSync(fullPath, { recursive: true, force: true });
                cleaned++;
            }
        }
        if (cleaned > 0) detail(`  Removed ${cleaned} stale source director${cleaned === 1 ? 'y' : 'ies'} (pre-built mode).`);
    }

    // If dists are missing, attempt to re-download the release tarball for this version.
    // Set by autoHealRedownload when it extracts an archive, so the prune below
    // can use that listing before the temp file is removed.
    let healedArchive = null;

    async function autoHealRedownload() {
        // Never a release over a developer's working tree (658ef023): it would
        // rewrite tracked files and dist with another version. The caller has
        // already said how to build it; this is the backstop.
        if (isDevCheckout(rootDir)) {
            warn('Pre-built artifacts missing in a development checkout: not downloading a release over it.');
            return false;
        }
        let pkgVersion = '0.0.0';
        try {
            const pkg = JSON.parse(readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
            pkgVersion = pkg.version || pkgVersion;
        } catch { /* ignore */ }

        const REPO = 'cglab-public/agenfk';
        const tag = `v${pkgVersion}`;
        const url = `https://github.com/${REPO}/releases/download/${tag}/agenfk-dist.tar.gz`;
        const tmpFile = path.join(os.tmpdir(), `agenfk-heal-${Date.now()}.tar.gz`);

        warn(`Pre-built artifacts missing — re-downloading ${tag}...`);
        try {
            // Try curl first
            const curlResult = spawnSync('curl', ['-fsSL', '-o', tmpFile, url], { stdio: 'pipe', windowsHide: true });
            if (curlResult.status !== 0) {
                // gh CLI fallback
                const tmpDir = path.dirname(tmpFile);
                const ghResult = spawnSync('gh', ['release', 'download', tag, '--repo', REPO,
                    '--pattern', 'agenfk-dist.tar.gz', '-D', tmpDir, '--clobber'], { stdio: 'pipe', windowsHide: true });
                if (ghResult.status !== 0) return false;
                const ghFile = path.join(tmpDir, 'agenfk-dist.tar.gz');
                if (existsSync(ghFile)) renameSync(ghFile, tmpFile);
                else return false;
            }
            // On Windows, GNU tar (Git Bash's) treats "C:" as a remote hostname — --force-local
            // disables that; the bsdtar Windows ships rejects the flag, so only GNU tar gets
            // it (GitHub #208). GNU tar also unescapes backslashes, so it gets C:/... paths
            // from any shell (tarPath); bsdtar keeps the native path.
            const tarArgs = os.platform() === 'win32'
                ? [...(forceLocalFlag() ? ['--force-local'] : []), '-xzf', tarPath(tmpFile), '-C', tarPath(rootDir)]
                : ['-xzf', tmpFile, '-C', rootDir];
            const tarResult = spawnSync('tar', tarArgs, { stdio: childStdio, encoding: 'utf8', maxBuffer: childMaxBuffer, windowsHide: true });
            if (tarResult.status !== 0) { if (childOutput(tarResult)) console.error(childOutput(tarResult)); return false; }
            // This extraction is an overlay like any other, and it holds the
            // only authoritative listing this run will ever see — the finally
            // below deletes it. Prune here or the auto-healed install keeps
            // files this version dropped and re-installs them, which is the
            // exact leak step 1c exists to close. (1c cannot help: it runs
            // before this, and there is no --dist-tarball on this path.)
            healedArchive = tmpFile;
            detail(`${GREEN}  Re-download complete.${NC}`);
            return true;
        } catch { return false; } finally {
            // Kept alive ONLY when step 1a will still run and needs its listing.
            // Otherwise delete now: the compensating cleanup lives inside step
            // 1a, which is itself inside `if (!onlyPlatform)`, so a scoped run
            // (or an early exit for missing dists) left a multi-MB tarball in
            // os.tmpdir() forever.
            const willPrune = healedArchive === tmpFile && !onlyPlatform;
            if (!willPrune && existsSync(tmpFile)) {
                rmSync(tmpFile, { force: true });
                if (healedArchive === tmpFile) healedArchive = null;
            }
        }
    }

    if (!onlyPlatform) {
        let missingDists = requiredDists.filter(d => !existsSync(path.join(rootDir, d)));

        if (debuglog) {
            debugLog('--- Dist check ---');
            for (const d of requiredDists) {
                const full = path.join(rootDir, d);
                debugLog(`  dist ${d}: ${existsSync(full) ? 'PRESENT' : 'MISSING'}`);
            }
            debugLog('missingDists count:', missingDists.length);
            if (missingDists.length > 0) debugLog('missing:', missingDists.join(', '));
            const presentStaleSrc = staleSrcDirs.filter(d => existsSync(path.join(rootDir, d)));
            debugLog('staleSrcDirs present:', presentStaleSrc.length > 0 ? presentStaleSrc.join(', ') : '(none)');
        }

        if (missingDists.length > 0 && isDevCheckout(rootDir)) {
            // A checkout builds its own dists; downloading a release over it is
            // how one came back as a different version from its branch (658ef023).
            console.error(`${YELLOW}Installation stopped: this is a development checkout (${rootDir}) and its build output is missing.`);
            console.error(`  Missing: ${missingDists.join(', ')}`);
            console.error(`  Build it first: npm run build${NC}`);
            process.exit(1);
        }
        if (missingDists.length > 0) {
            debugLog('trigger: missing dists → attempting auto-heal re-download');
            const healed = await autoHealRedownload();
            debugLog('auto-heal result:', healed ? 'SUCCESS' : 'FAILED');
            if (healed) missingDists = requiredDists.filter(d => !existsSync(path.join(rootDir, d)));
            debugLog('missingDists after heal:', missingDists.length);
        }

        if (missingDists.length > 0) {
            console.error(`${YELLOW}Installation failed: pre-built dist bundles are missing and could not be downloaded.`);
            console.error(`  Missing: ${missingDists.join(', ')}`);
            console.error(`  Download the latest release manually from https://github.com/cglab-public/agenfk/releases${NC}`);
            process.exit(1);
        }

        debugLog('decision: all pre-built dists present');
        detail(`${GREEN}[1/14] Pre-built dist bundles verified.${NC}`);

    // 1a. Prune the INSTALL DIR against the tarball that was just extracted.
    //
    // `tar -xzf` is an overlay that deletes nothing, so on every tar-based
    // upgrade route the install dir keeps files this version dropped — and the
    // steps below enumerate <rootDir>/commands and <rootDir>/skills into every
    // client's config, re-installing them. Reading "what we ship" back out of
    // the install dir is circular (the install dir IS the stale thing), so the
    // archive listing is the only authority. The caller passes
    // --dist-tarball=<path> and keeps the archive until this has run.
    //
    // MUST run before anything installs FROM this tree (steps 8*, 10*): pruning
    // afterwards still lets a stale file reach the client config for a whole
    // upgrade cycle.
    //
    // SCOPE — what this does NOT do. It stops stale files being re-installed;
    // it does not remove a copy already sitting in a client's config. Step 8f
    // deletes the three repo-private release commands by name, which covers the
    // reported symptom, but any OTHER file dropped upstream stays in
    // ~/.claude/commands, ~/.config/opencode/commands, ~/.agents/skills and
    // ~/.gemini/commands/agenfk until the user reinstalls.
    //
    // A destination-side reconcile was built for that and deliberately dropped:
    // deciding ownership by filename prefix deleted users' own agenfk-*.md
    // files, and the manifest that replaced it deleted other clients' commands
    // whenever a run covered less than the manifest (a scoped `--only=`, or a
    // CLI probe that missed). Both were measured, not theorised. Cleaning the
    // destination safely needs a design that survives partial runs; until then
    // this stays a source-side fix.
    const tarballArg = process.argv.find(a => a.startsWith('--dist-tarball='));
    // Prefer an EXPLICIT argv over the env var, then env, then a tarball we just
    // auto-healed. Passing it as an argv string meant shell-quoting a filesystem
    // path, and JSON.stringify is NOT shell quoting: on Windows `C:\Users\...`
    // reached argv as `C:\\Users\\...`, the file read as "not found", the prune
    // was silently skipped and a deleted upstream file stayed installed. The argv
    // form is still honoured for a bootstrap older than this change.
    const candidates = [
        tarballArg ? tarballArg.slice('--dist-tarball='.length) : null,
        process.env.AGENFK_DIST_TARBALL,
        healedArchive,
    ].filter(Boolean);
    // Prefer a candidate that EXISTS. Selecting with a plain `||` would let a
    // stale explicit argv path defeat a valid env var or a just-healed archive
    // and silently degrade to "Skipped: not found" — no fallback, no prune.
    const tarball = candidates.find((c) => existsSync(c)) ?? candidates[0] ?? null;
    // Clear it before any child is spawned: callers delete the archive once this
    // run finishes, so an inherited stale path would make a later install.mjs
    // read "Skipped: not found" and silently degrade to no prune.
    delete process.env.AGENFK_DIST_TARBALL;
    if (tarball) {
        detail(`${GREEN}[1a/14] Pruning install dir against the release archive...${NC}`);
        // A distributed tarball never contains .git, so its presence means a
        // developer's working tree, and pruning that against a RELEASE archive
        // would silently delete their in-flight commands, skills and rules.
        //
        // Deliberately NOT identical to step 11b's sweep, which keys on .git
        // alone: ~/.agenfk-system is itself a clone whenever packages/create
        // took its --rebuild or download-failure fallback, and those installs
        // must still be pruned. The install dir has a known path, which a
        // developer's working tree cannot accidentally match.
        // .git alone is NOT enough: ~/.agenfk-system is itself a clone whenever
        // packages/create took its --rebuild or download-failure fallback
        // (`git clone <repo> <INSTALL_DIR>`). Treating those installs as dev
        // checkouts silently disabled the prune for exactly the users who
        // cannot self-diagnose it. The install dir has a known path, so it is
        // the discriminator a developer's working tree cannot accidentally match.
        if (isDevCheckout(rootDir)) {
            detail('  Skipping (dev checkout detected: .git present).');
        } else if (!existsSync(tarball)) {
            warn(`Not pruning the install dir: ${tarball} not found`);
        } else {
            try {
                const { pruneInstallDirAgainstManifest } = await import(
                    pathToFileURL(path.join(rootDir, 'bin', 'sync-install-dir.mjs')).href);
                // Same Windows handling autoHealRedownload uses below: GNU tar
                // reads a bare `C:` as a remote hostname (bsdtar does not, and
                // rejects --force-local), and GNU tar wants forward slashes
                // (tarPath). Without these the prune silently degrades to a
                // "Skipped:" line on Windows and the leak stays open there.
                const listFlags = process.platform === 'win32' ? `${forceLocalFlag()}-tzf` : '-tzf';
                const listing = execSync(`tar ${listFlags} "${tarPath(tarball)}"`, { encoding: 'utf8', windowsHide: true })
                    .split('\n').filter(Boolean);
                const { removed, failed } = pruneInstallDirAgainstManifest(rootDir, listing);
                for (const rel of removed) detail(`  Pruned (no longer shipped): ${rel}`);
                for (const f of failed) warn(`Could not prune ${f.path}: ${f.reason}`);
                if (removed.length === 0 && failed.length === 0) detail('  Nothing stale found');
            } catch (e) {
                // Never fail an upgrade over the prune, but never hide it either.
                warn(`Not pruning the install dir: ${e.message}`);
            }
        }
        if (healedArchive) {
            try { rmSync(healedArchive, { force: true }); } catch { /* best effort */ }
            healedArchive = null;
        }
    }

        cleanStaleSrc();
    } else {
        const missingDists = requiredDists.filter(d => !existsSync(path.join(rootDir, d)));
        if (missingDists.length > 0) {
            debugLog('trigger (onlyPlatform mode): missing dists → attempting re-download');
            const healed = await autoHealRedownload();
            if (!healed || requiredDists.some(d => !existsSync(path.join(rootDir, d)))) {
                console.error(`${YELLOW}Integration install failed: pre-built dist bundles are missing.`);
                console.error(`  Download the latest release from https://github.com/cglab-public/agenfk/releases${NC}`);
                process.exit(1);
            }
        }
    }

    // 1b. Install production dependencies (node_modules not shipped in tarball)
    let npmCiFailure = null;
    // --rules-only installs rules and nothing else: no dependency refresh to
    // fail it (#232 review).
    if (!onlyPlatform && !rulesOnly) {
        const nodeModulesPath = path.join(rootDir, 'node_modules');
        const npmCiCmd = (os.platform() === 'win32' && !isMinGW) ? 'npm.cmd' : 'npm';
        if (!existsSync(nodeModulesPath)) {
            detail(`${GREEN}[1b/14] Installing production dependencies (npm ci --omit=dev)...${NC}`);
        } else {
            detail(`${GREEN}[1b/14] Refreshing production dependencies (npm ci --omit=dev)...${NC}`);
        }
        const npmCiArgs = ['ci', '--omit=dev', '--ignore-scripts'];
        const npmCiOpts = {
            cwd: rootDir,
            stdio: childStdio,
            encoding: 'utf8',
            maxBuffer: childMaxBuffer,
            windowsHide: true,
        };
        // .cmd scripts need a shell on Windows (MinGW + native). There the line
        // goes as ONE string: args beside shell:true make Node 24 print a
        // DEP0190 deprecation warning on every install and upgrade. The args are
        // fixed literals, so joining them escapes nothing.
        const npmCiResult = os.platform() === 'win32'
            ? spawnSync([npmCiCmd, ...npmCiArgs].join(' '), { ...npmCiOpts, shell: true, windowsHide: true })
            : spawnSync(npmCiCmd, npmCiArgs, { ...npmCiOpts, windowsHide: true });
        if (npmCiResult.status !== 0) {
            if (childOutput(npmCiResult)) console.log(childOutput(npmCiResult));
            // #232: this used to end in a warning and a "✓ installed", and
            // `agenfk upgrade` (which trusts install.mjs's exit status) then
            // printed "✓ Upgraded" while production deps had stopped updating.
            // The remaining steps still run - rules, hooks and the restart do
            // not need new deps - but the install ends as a failure.
            npmCiFailure = `npm ci failed (${npmCiResult.error ? npmCiResult.error.message : `exit ${npmCiResult.status}`})`;
            warn(`${npmCiFailure}. Run 'npm ci --omit=dev --ignore-scripts' in ${rootDir} to repair the install.`);
        }
    }

    // 2. Generate install-time secret verify token
    if (!onlyPlatform) {
        detail(`${GREEN}[2/14] Generating secret verify token...${NC}`);
        if (!existsSync(agenfkHome)) {
            await fs.mkdir(agenfkHome, { recursive: true });
        }
        const tokenPath = path.join(agenfkHome, 'verify-token');
        if (!existsSync(tokenPath)) {
            const token = crypto.randomBytes(32).toString('hex');
            await fs.writeFile(tokenPath, token, 'utf8');
            chmodSync(tokenPath, 0o600);
            detail(`  Generated: ${tokenPath}`);
        } else {
            detail(`  Token already exists: ${tokenPath}`);
        }
    }

    // 3. Database and rules scope configuration
    const agenfkConfigPath = path.join(agenfkHome, 'config.json');
    let dbPath = '';
    let existingConfig = {};

    if (existsSync(agenfkConfigPath)) {
        try {
            existingConfig = JSON.parse(readFileSync(agenfkConfigPath, 'utf8'));
            if (existingConfig.dbPath) {
                dbPath = existingConfig.dbPath;
                if (!onlyPlatform) detail(`  Using existing database configuration: ${dbPath}`);
            }
        } catch (e) {}
    }

    // Resolve the effective MCP preference (CLI-only is the default):
    //   --no-mcp           → false (and persisted)
    //   --with-mcp         → true  (and persisted)
    //   AGENFK_WITH_MCP=1  → true
    //   config.withMcp     → prior opt-in
    //   otherwise          → false (CLI-only)
    const withMcp = noMcpArg
        ? false
        : (withMcpArg || process.env.AGENFK_WITH_MCP === '1' || existingConfig.withMcp === true);
    if (!onlyPlatform) {
        detail(withMcp
            ? `  MCP: enabled (registering agenfk MCP server with detected clients)`
            : `  MCP: disabled — CLI-only mode (pass --with-mcp to register the MCP server)`);
    }

    // Codex is the exception: MCP is on by default (its sandbox blocks the CLI's
    // localhost calls). Resolve it separately so a prior --no-mcp opt-out is sticky
    // across flag-less upgrades instead of silently re-registering.
    const codexMcp = shouldRegisterCodexMcp({ noMcp: noMcpArg, withMcp, persistedCodexMcp: existingConfig.codexMcp });
    if (!onlyPlatform || onlyPlatform === 'codex') {
        detail(`  MCP (Codex): ${codexMcp ? 'enabled by default' : 'disabled (--no-mcp)'}`);
    }

    // Resolve rulesScope: CLI flag → AGENFK_RULES_SCOPE env → config → prompt (TTY only).
    // Under npx / piped stdin there is no TTY: prompting there used to leave the readline
    // promise unresolved, so Node exited 0 and the rest of the install (incl. the CLI
    // symlink) was silently skipped (issue #86). resolveRulesScope guarantees a decision
    // without blocking when stdin is non-interactive.
    let { scope: rulesScope, shouldPrompt } = resolveRulesScope({
        rulesScopeArg,
        envScope: process.env.AGENFK_RULES_SCOPE,
        existingScope: existingConfig.rulesScope,
        isTTY: process.stdin.isTTY,
    });
    if (shouldPrompt && !onlyPlatform) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const answer = await ask(rl, `\n${BLUE}Where should AgEnFK workflow rules be installed?${NC}\n  1) global  — ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, etc.\n  2) project — .claude/CLAUDE.md, AGENTS.md in project root, etc.\n\nChoose [global/project] (default: global): `);
        rl.close();
        rulesScope = answer.trim().toLowerCase() === 'project' ? 'project' : 'global';
    }
    if (!onlyPlatform) detail(`  Rules scope: ${rulesScope}`);

    let configDirty = false;

    if (!dbPath || dbPath.endsWith('.json')) {
        // Always use SQLite. If a legacy .json path was configured, remap it.
        if (dbPath && dbPath.endsWith('.json')) {
            detail(`  Remapping legacy JSON database path to SQLite...`);
        } else if (!onlyPlatform) {
            detail(`${GREEN}[3/14] Configuring database engine (SQLite)...${NC}`);
        }
        dbPath = path.join(rootDir, '.agenfk', 'db.sqlite');
        detail(`  Using: SQLITE (${dbPath})`);
        configDirty = true;
    }

    if (existingConfig.rulesScope !== rulesScope) {
        configDirty = true;
    }

    if (existingConfig.withMcp !== withMcp) {
        configDirty = true;
    }

    if (existingConfig.codexMcp !== codexMcp) {
        configDirty = true;
    }

    if (configDirty) {
        // 3a. Write ~/.agenfk/config.json
        const configData = { ...existingConfig, dbPath, rulesScope, withMcp, codexMcp, telemetry: existingConfig.telemetry ?? true };
        // Owner-only: it carries the JIRA clientSecret (BUG cc26b206).
        writePrivateFileSync(agenfkConfigPath, JSON.stringify(configData, null, 2));
        detail(`  Config written: ${agenfkConfigPath}`);
    }

    debugLog('dbPath resolved:', dbPath || '(empty — not yet set)');
    debugLog('dbPath file exists:', dbPath ? existsSync(dbPath) : false);

    // Hoist path constants needed both inside and outside the rulesOnly block
    const localBinDir = path.join(os.homedir(), '.local', 'bin');
    const gatekeeperDestBase = path.join(localBinDir, 'agenfk-gatekeeper');
    const enforcerDestBase = path.join(localBinDir, 'agenfk-mcp-enforcer');
    const prHookDestBase = path.join(localBinDir, 'agenfk-pr-hook');
    const prHookDest = os.platform() === 'win32' ? `${prHookDestBase}.cmd` : prHookDestBase;
    // CGLAB-177: records Claude Code's tool calls as agent runs, so the Runs
    // panel has content for the harness the team actually uses. The pi worker
    // writes a transcript the server tails; Claude Code writes none, so its
    // runs are pushed in by this hook instead.
    const runHookDestBase = path.join(localBinDir, 'agenfk-run-hook');

    // --rules-only: skip steps 3b–12, jump straight to rules installation (step 13)
    if (rulesOnly) {
        detail(`${BLUE}  --rules-only: skipping non-rules steps, jumping to rules installation...${NC}`);
    }

    if (!rulesOnly) {
    // 3b. Auto-migrate legacy db.json → SQLite migration.json
    if (!onlyPlatform) {
        const localAgenfkDir = path.join(rootDir, '.agenfk');
        const dbJsonPath = path.join(localAgenfkDir, 'db.json');
        const migrationPath = path.join(agenfkHome, 'migration.json');
        if (existsSync(dbJsonPath) && !existsSync(migrationPath)) {
            try {
                const raw = readFileSync(dbJsonPath, 'utf8');
                const data = JSON.parse(raw);
                writeFileSync(migrationPath, JSON.stringify({
                    version: data.version || '1',
                    backupDate: new Date().toISOString(),
                    dbType: 'json',
                    projects: data.projects || [],
                    items: data.items || [],
                }, null, 2));
                detail(`  ${GREEN}Legacy db.json detected — data staged for migration to SQLite on first server start.${NC}`);
            } catch (e) {
                warn(`Could not read db.json for migration: ${e.message}`);
            }
        }
    }

    // 3c. Restore from backup (new install only)
    if (!onlyPlatform) {
        const backupDir = path.join(agenfkHome, 'backup');
        const isNewInstall = !existsSync(dbPath);
        if (isNewInstall && existsSync(backupDir)) {
            const backups = readdirSync(backupDir)
                .filter(f => f.startsWith('agenfk-backup-') && (f.endsWith('.sqlite') || f.endsWith('.json')))
                .sort()
                .reverse();
            if (backups.length > 0) {
                console.log(`${YELLOW}Found ${backups.length} backup(s) in ${backupDir}.${NC}`);
                backups.slice(0, 5).forEach((f, i) => console.log(`  [${i + 1}] ${f}`));
                const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });
                try {
                    const ans = await ask(rl2, `  Restore latest backup? [y/N]: `);
                    if (ans.trim().toLowerCase() === 'y') {
                        // GH-288: a .sqlite snapshot is the whole database, which the
                        // server puts in place on first start; a .json dump (older
                        // versions) is imported into a new one.
                        const migrationPath = path.join(agenfkHome, backups[0].endsWith('.sqlite') ? 'migration.sqlite' : 'migration.json');
                        // Copied aside and renamed, so an install cut short never stages half a backup.
                        copyFileSync(path.join(backupDir, backups[0]), `${migrationPath}.partial`);
                        renameSync(`${migrationPath}.partial`, migrationPath);
                        console.log(`  ${GREEN}Backup staged for restore — will be imported on first server start.${NC}`);
                    }
                } finally {
                    rl2.close();
                }
            }
        }
    }

    // 4. Ensure configuration exists
    if (!onlyPlatform) {
        detail(`${GREEN}[4/14] Initializing configuration...${NC}`);
        const localConfigDir = path.join(rootDir, '.agenfk');
        if (!existsSync(localConfigDir)) {
            spawnSync(process.execPath, [path.join(rootDir, 'packages/cli/bin/agenfk.js'), 'init'], { stdio: childStdio, windowsHide: true });
        }
    }

    // 5. (no-op) The service script is SHIPPED, not generated.
    //
    // This step used to write a template over `rootDir/scripts/start-services.mjs`
    // - and from a source checkout rootDir IS the repo, so an install rewrote a
    // TRACKED file. The template had drifted behind the real script (it predated
    // the one-origin / UI-on-API change), so installing silently reverted local
    // work, and the suite's own "does not dirty tracked repo files" contract went
    // red. `agenfk up` reads the shipped script, so there is nothing to create.

    const serverPath = path.join(rootDir, 'packages', 'server', 'dist', 'index.js');

    // 6. Configure Opencode MCP
    if (withMcp && shouldRun('opencode')) {
        detail(`${GREEN}[6/14] Configuring Opencode MCP...${NC}`);
        const opencodeConfigPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
        const opencodeInstalled = runTool('opencode', ['--version'], { stdio: 'ignore' }).status === 0;
        if (existsSync(opencodeConfigPath) || opencodeInstalled) {
            try {
                let config = {};
                if (existsSync(opencodeConfigPath)) {
                    const rawContent = (await fs.readFile(opencodeConfigPath, 'utf8')).trim();
                    if (rawContent) {
                        config = JSON.parse(rawContent);
                    }
                } else {
                    await fs.mkdir(path.dirname(opencodeConfigPath), { recursive: true });
                    detail(`  Opencode detected but opencode.json missing — creating it.`);
                }
                if (!config.mcp) config.mcp = {};

                config.mcp.agenfk = {
                    type: 'local',
                    enabled: true,
                    command: ['node', serverPath],
                    environment: {
                        NODE_ENV: 'production',
                        AGENFK_DB_PATH: dbPath
                    }
                };

                await fs.writeFile(opencodeConfigPath, JSON.stringify(config, null, 2));
                detail(`  Written: ${opencodeConfigPath}`);
            } catch (e) {
                console.error('Error updating opencode.json:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`Opencode not found. Skipping opencode.json configuration.`);
        }
    }

    // 6b. Configure Cursor MCP
    if (withMcp && shouldRun('cursor')) {
        detail(`${GREEN}[6b/14] Configuring Cursor MCP...${NC}`);
        const cursorMcpPath = getCursorMcpPath();
        const cursorConfigDir = path.dirname(cursorMcpPath);
        const cursorInstalled = existsSync(cursorConfigDir) ||
            runTool('cursor', ['--version'], { stdio: 'ignore' }).status === 0;
        if (cursorInstalled) {
            try {
                let cursorMcp = {};
                if (existsSync(cursorMcpPath)) {
                    const rawContent = (await fs.readFile(cursorMcpPath, 'utf8')).trim();
                    if (rawContent) {
                        cursorMcp = JSON.parse(rawContent);
                    }
                } else {
                    await fs.mkdir(cursorConfigDir, { recursive: true });
                    detail(`  Cursor config dir not found — creating it.`);
                }
                if (!cursorMcp.mcpServers) cursorMcp.mcpServers = {};

                // Normalize paths written into the config file: Cursor is a native Windows
                // Electron app and cannot resolve MinGW POSIX paths (/c/Users/...).
                const cursorServerPath = isMinGW ? toWindowsPath(serverPath) : serverPath;
                const cursorDbPath = isMinGW ? toWindowsPath(dbPath) : dbPath;

                cursorMcp.mcpServers.agenfk = {
                    command: 'node',
                    args: [cursorServerPath],
                    env: {
                        NODE_ENV: 'production',
                        AGENFK_DB_PATH: cursorDbPath
                    }
                };

                await fs.writeFile(cursorMcpPath, JSON.stringify(cursorMcp, null, 2));
                detail(`  Written: ${cursorMcpPath}`);
            } catch (e) {
                console.error('Error updating Cursor mcp.json:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Cursor not found. Skipping Cursor MCP configuration.`);
        }
    }

    // 6c. Configure Codex MCP — on by DEFAULT (unless --no-mcp), unlike other
    // clients. Codex's sandbox often blocks outbound localhost, so the CLI can't
    // reach the local API server; the MCP stdio server is not sandbox-restricted.
    if (codexMcp && shouldRun('codex')) {
        detail(`${GREEN}[6c/14] Configuring Codex MCP (default for Codex)...${NC}`);
        const codexInstalled = runTool('codex', ['--version'], { stdio: 'ignore' }).status === 0;
        if (codexInstalled) {
            try {
                detail("  Registering AgenFK MCP server with Codex...");
                // Remove any existing registration first (ignore errors if not registered)
                runTool('codex', ['mcp', 'remove', 'agenfk'], { stdio: 'ignore' });
                const result = runTool('codex', [
                    'mcp', 'add',
                    '--env', `AGENFK_DB_PATH=${dbPath}`,
                    '--',
                    'agenfk',
                    'node', serverPath
                ], { stdio: childStdio, encoding: 'utf8', maxBuffer: childMaxBuffer });
                if (result.status === 0) {
                    detail(`  ${GREEN}Registered agenfk MCP server with Codex.${NC}`);
                } else {
                    if (childOutput(result)) console.log(childOutput(result));
                    warn(`codex mcp add returned non-zero. Verify manually.`);
                }
            } catch (e) {
                console.error('  Error configuring Codex MCP:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Codex not found. Skipping Codex MCP configuration.`);
        }
    }

    // 6d. Configure Gemini CLI MCP
    if (withMcp && shouldRun('gemini')) {
        detail(`${GREEN}[6d/14] Configuring Gemini CLI MCP...${NC}`);
        const geminiInstalled = runTool('gemini', ['--version'], { stdio: 'ignore' }).status === 0;
        if (geminiInstalled) {
            try {
                detail("  Registering AgenFK MCP server with Gemini CLI...");
                // Remove any existing registration first (ignore errors if not registered)
                runTool('gemini', ['mcp', 'remove', '-s', 'user', 'agenfk'], { stdio: 'ignore' });
                const result = runTool('gemini', [
                    'mcp', 'add',
                    '-s', 'user',
                    '-e', `AGENFK_DB_PATH=${dbPath}`,
                    'agenfk',
                    'node', serverPath
                ], { stdio: childStdio, encoding: 'utf8', maxBuffer: childMaxBuffer });
                if (result.status === 0) {
                    detail(`  ${GREEN}Registered agenfk MCP server with Gemini CLI.${NC}`);
                } else {
                    if (childOutput(result)) console.log(childOutput(result));
                    warn(`gemini mcp add returned non-zero. Verify manually.`);
                }
            } catch (e) {
                console.error('  Error configuring Gemini CLI MCP:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Gemini CLI not found. Skipping Gemini CLI MCP configuration.`);
        }
    }

    // 6e. CLI-only cleanup: when MCP is NOT opted into, ensure no stale agenfk MCP
    // server remains registered with any client. This makes upgrades flip cleanly
    // to CLI-only instead of leaving a half-state where old registrations linger.
    // Idempotent: removing an unregistered server is a no-op.
    if (!withMcp) {
        detail(`${GREEN}[6e/14] Ensuring CLI-only mode (unregistering any existing agenfk MCP server)...${NC}`);

        if (shouldRun('claude')) {
            if (runTool('claude', ['--version'], { stdio: 'ignore' }).status === 0) {
                runTool('claude', ['mcp', 'remove', 'agenfk'], { stdio: 'ignore' });
            }
        }
        // Codex is the exception: MCP is on by default there (§6c registered it),
        // so only unregister it when Codex MCP is actually disabled (--no-mcp, or a
        // persisted opt-out).
        if (!codexMcp && shouldRun('codex')) {
            if (runTool('codex', ['--version'], { stdio: 'ignore' }).status === 0) {
                runTool('codex', ['mcp', 'remove', 'agenfk'], { stdio: 'ignore' });
            }
        }
        if (shouldRun('gemini')) {
            if (runTool('gemini', ['--version'], { stdio: 'ignore' }).status === 0) {
                runTool('gemini', ['mcp', 'remove', '-s', 'user', 'agenfk'], { stdio: 'ignore' });
            }
        }
        if (shouldRun('opencode')) {
            const opencodeConfigPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
            if (existsSync(opencodeConfigPath)) {
                try {
                    const cfg = JSON.parse((await fs.readFile(opencodeConfigPath, 'utf8')).trim() || '{}');
                    if (cfg.mcp && cfg.mcp.agenfk) {
                        delete cfg.mcp.agenfk;
                        await fs.writeFile(opencodeConfigPath, JSON.stringify(cfg, null, 2));
                        detail(`  Removed agenfk MCP from ${opencodeConfigPath}`);
                    }
                } catch (e) {
                    console.error('  Error cleaning opencode.json:', e.message);
                }
            }
        }
        if (shouldRun('cursor')) {
            const cursorMcpPath = getCursorMcpPath();
            if (existsSync(cursorMcpPath)) {
                try {
                    const cursorMcp = JSON.parse((await fs.readFile(cursorMcpPath, 'utf8')).trim() || '{}');
                    if (cursorMcp.mcpServers && cursorMcp.mcpServers.agenfk) {
                        delete cursorMcp.mcpServers.agenfk;
                        await fs.writeFile(cursorMcpPath, JSON.stringify(cursorMcp, null, 2));
                        detail(`  Removed agenfk MCP from ${cursorMcpPath}`);
                    }
                } catch (e) {
                    console.error('  Error cleaning Cursor mcp.json:', e.message);
                }
            }
        }
    }

    // 7. Configure Claude Code MCP (deferred — runs after step 9 once cliDest is known)

    // 8. Install AgenFK Skills
    if (shouldRun('opencode')) {
        detail(`${GREEN}[8/14] Installing agenfk skills (Opencode)...${NC}`);
        const skillsDir = path.join(os.homedir(), '.config', 'opencode', 'skills', 'agenfk');
        await fs.mkdir(skillsDir, { recursive: true });
        const skillSource = path.join(rootDir, 'SKILL.md');
        if (existsSync(skillSource)) {
            await fs.copyFile(skillSource, path.join(skillsDir, 'SKILL.md'));
            detail(`Successfully installed agenfk skills to ${skillsDir}`);
        } else if (!onlyPlatform) {
            detail(`SKILL.md not found in ${rootDir}. Skipping skills installation.`);
        }
    }

    // 8b. Install agenfk-flow skill for all platforms
    detail(`${GREEN}[8b/14] Installing agenfk-flow skill...${NC}`);

    // Claude Code: ~/.claude/skills/<name>/SKILL.md (all 16 skills)
    if (shouldRun('claude')) {
        const claudeSkillsDir = path.join(os.homedir(), '.claude', 'skills');
        const commandsDir = path.join(rootDir, 'commands');
        if (existsSync(commandsDir)) {
            const files = await fs.readdir(commandsDir);
            for (const file of files) {
                if (!isInstallableMarkdown(file)) continue;
                // Repo-private release commands must never reach a global config,
                // even when step 8f's cleanup ran earlier — the copy below would
                // otherwise restore the file it just deleted.
                if (isRepoPrivateCommand(file)) continue;
                const skillName = file.replace(/\.md$/, '');
                const skillDir = path.join(claudeSkillsDir, skillName);
                await fs.mkdir(skillDir, { recursive: true });
                
                let content;
                if (skillName === 'agenfk-flow') {
                    const claudeFlowSkillSource = path.join(rootDir, 'skills', 'claude-code', 'agenfk-flow', 'SKILL.md');
                    if (existsSync(claudeFlowSkillSource)) {
                        content = await fs.readFile(claudeFlowSkillSource, 'utf8');
                    } else {
                        content = await fs.readFile(path.join(commandsDir, file), 'utf8');
                    }
                } else {
                    content = await fs.readFile(path.join(commandsDir, file), 'utf8');
                }

                // Inject 'name' field if missing
                content = withSkillName(content, skillName);
                const dest = path.join(skillDir, 'SKILL.md');
                await fs.writeFile(dest, content, 'utf8');
                detail(`  Installed Claude Skill: ${dest}`);
            }
        }
    }

    // Opencode: ~/.config/opencode/skills/agenfk-flow/SKILL.md
    if (shouldRun('opencode')) {
        const opencodeFlowSkillSource = path.join(rootDir, 'skills', 'opencode', 'agenfk-flow', 'SKILL.md');
        if (existsSync(opencodeFlowSkillSource)) {
            const opencodeFlowSkillDir = path.join(os.homedir(), '.config', 'opencode', 'skills', 'agenfk-flow');
            await fs.mkdir(opencodeFlowSkillDir, { recursive: true });
            await fs.copyFile(opencodeFlowSkillSource, path.join(opencodeFlowSkillDir, 'SKILL.md'));
            detail(`  Installed: ${path.join(opencodeFlowSkillDir, 'SKILL.md')}`);
        } else if (!onlyPlatform) {
            warn(`skills/opencode/agenfk-flow/SKILL.md not found. Skipping.`);
        }
    }

    // Cursor: ~/.cursor/rules/agenfk-flow.mdc (or platform-appropriate path)
    if (shouldRun('cursor')) {
        const cursorFlowSkillSource = path.join(rootDir, 'skills', 'cursor', 'agenfk-flow.mdc');
        if (existsSync(cursorFlowSkillSource)) {
            const cursorRulesDir = getCursorRulesDir();
            await fs.mkdir(cursorRulesDir, { recursive: true });
            await fs.copyFile(cursorFlowSkillSource, path.join(cursorRulesDir, 'agenfk-flow.mdc'));
            detail(`  Installed: ${path.join(cursorRulesDir, 'agenfk-flow.mdc')}`);
        } else if (!onlyPlatform) {
            warn(`skills/cursor/agenfk-flow.mdc not found. Skipping.`);
        }
    }

    // Codex: ~/.codex/agenfk-flow.md
    if (shouldRun('codex')) {
        const codexFlowSkillSource = path.join(rootDir, 'skills', 'codex', 'agenfk-flow.md');
        if (existsSync(codexFlowSkillSource)) {
            const codexDir = path.join(os.homedir(), '.codex');
            await fs.mkdir(codexDir, { recursive: true });
            await fs.copyFile(codexFlowSkillSource, path.join(codexDir, 'agenfk-flow.md'));
            detail(`  Installed: ${path.join(codexDir, 'agenfk-flow.md')}`);
        } else if (!onlyPlatform) {
            warn(`skills/codex/agenfk-flow.md not found. Skipping.`);
        }
    }

    // Gemini CLI: ~/.gemini/agenfk-flow.md
    if (shouldRun('gemini')) {
        const geminiFlowSkillSource = path.join(rootDir, 'skills', 'gemini', 'agenfk-flow.md');
        if (existsSync(geminiFlowSkillSource)) {
            const geminiDir = path.join(os.homedir(), '.gemini');
            await fs.mkdir(geminiDir, { recursive: true });
            await fs.copyFile(geminiFlowSkillSource, path.join(geminiDir, 'agenfk-flow.md'));
            detail(`  Installed: ${path.join(geminiDir, 'agenfk-flow.md')}`);
        } else if (!onlyPlatform) {
            warn(`skills/gemini/agenfk-flow.md not found. Skipping.`);
        }
    }

    // 8e. Universal skills: install all commands/*.md to ~/.agents/skills/<name>/SKILL.md
    // This path is the primary skill discovery location for Codex and is also supported
    // by OpenCode, Gemini CLI, Cursor, and other agents-compatible tools.
    detail(`${GREEN}[8e/14] Installing universal skills (~/.agents/skills/)...${NC}`);
    {
        const agentsSkillsDir = path.join(os.homedir(), '.agents', 'skills');
        const commandsDir = path.join(rootDir, 'commands');
        if (existsSync(commandsDir)) {
            const files = await fs.readdir(commandsDir);
            for (const file of files) {
                if (!isInstallableMarkdown(file)) continue;
                if (isRepoPrivateCommand(file)) continue;
                const skillName = file.replace(/\.md$/, '');
                const skillDir = path.join(agentsSkillsDir, skillName);
                await fs.mkdir(skillDir, { recursive: true });
                let content = readFileSync(path.join(commandsDir, file), 'utf8');
                // Inject 'name' field if missing (required by Codex, OpenCode, Cursor, Gemini)
                content = withSkillName(content, skillName);
                const dest = path.join(skillDir, 'SKILL.md');
                writeFileSync(dest, content, 'utf8');
                detail(`  Installed: ${dest}`);
            }
        }
    }

    // 8f. Remove repo-private release commands stale from previous versions.
    // agenfk-release / agenfk-release-beta / agenfk-release-hub cut releases of
    // the agenfk framework itself and moved to the repo's own .claude/commands/;
    // they used to ship globally, so upgrades must delete the old copies from
    // every client target (uninstall already removes them via the agenfk* glob).
    detail(`${GREEN}[8f/14] Removing stale repo-private release commands...${NC}`);
    {
        const stale = ['agenfk-release', 'agenfk-release-beta', 'agenfk-release-hub'];
        const targets = [];
        for (const name of stale) {
            // Gemini tomls exist in TWO layouts and both must be cleaned:
            //  - nested, written by step 10c:   ~/.gemini/commands/agenfk/release.toml
            //  - flat, written by the CLI's `agenfk skills install`
            //    (syncCommandsToml):            ~/.gemini/commands/agenfk-release.toml
            // Cleaning only the nested form left a leaked flat toml stranded in
            // the user's config forever — the CLI had already written it before
            // this filter existed.
            const geminiName = name.replace(/^agenfk-/, '');
            targets.push(
                path.join(os.homedir(), '.claude', 'commands', `${name}.md`),
                path.join(os.homedir(), '.claude', 'skills', name),
                path.join(os.homedir(), '.config', 'opencode', 'commands', `${name}.md`),
                path.join(os.homedir(), '.config', 'opencode', 'skills', name),
                path.join(os.homedir(), '.gemini', 'commands', 'agenfk', `${geminiName}.toml`),
                path.join(os.homedir(), '.gemini', 'commands', `${name}.toml`),
                path.join(os.homedir(), '.agents', 'skills', name),
            );
        }
        for (const target of targets) {
            if (existsSync(target)) {
                await fs.rm(target, { recursive: true, force: true });
                detail(`  Removed stale: ${target}`);
            }
        }
    }

    // 9. Symlink CLI to ~/.local/bin
    const cliSource = path.join(rootDir, 'packages', 'cli', 'bin', 'agenfk.js');
    const cliDestBase = path.join(localBinDir, 'agenfk');
    const cliDest = os.platform() === 'win32' ? `${cliDestBase}.cmd` : cliDestBase;

    if (!onlyPlatform) {
        detail(`${GREEN}[9/14] Installing agenfk command to ~/.local/bin...${NC}`);
        await fs.mkdir(localBinDir, { recursive: true });
        
        if (os.platform() === 'win32') {
            // Always write .cmd on Windows
            await fs.writeFile(`${cliDestBase}.cmd`, `@echo off\nnode "${cliSource}" %*`, 'utf8');
            // If MinGW, also write extension-less version for bash
            if (isMinGW) {
                await fs.writeFile(cliDestBase, `#!/bin/sh\nnode "${cliSource}" "$@"`, 'utf8');
                chmodSync(cliDestBase, 0o755);
            }
        } else {
            try {
                if (existsSync(cliDestBase)) await fs.unlink(cliDestBase);
                await fs.symlink(cliSource, cliDestBase);
                chmodSync(cliSource, 0o755);
            } catch (e) {
                await fs.copyFile(cliSource, cliDestBase);
                chmodSync(cliDestBase, 0o755);
            }
        }
        detail(`  Installed: ${cliDestBase}${os.platform() === 'win32' ? '.cmd' : ''}`);

        // Ensure ~/.local/bin is on PATH in shell rc files (Linux/macOS only)
        if (os.platform() !== 'win32') {
            const pathDirs = (process.env.PATH || '').split(':');
            const alreadyOnPath = pathDirs.some(d => d === localBinDir || d === `${os.homedir()}/.local/bin`);
            let rcModified = false;
            if (!alreadyOnPath) {
                const exportLine = `\nexport PATH="$HOME/.local/bin:$PATH"`;
                const rcFiles = [
                    path.join(os.homedir(), '.zshrc'),
                    path.join(os.homedir(), '.bashrc'),
                    path.join(os.homedir(), '.profile'),
                ];
                for (const rc of rcFiles) {
                    try {
                        const existing = existsSync(rc) ? readFileSync(rc, 'utf8') : '';
                        if (!existing.includes('.local/bin')) {
                            await fs.appendFile(rc, exportLine, 'utf8');
                            rcModified = true;
                            detail(`  Added ~/.local/bin to PATH in ${path.basename(rc)}`);
                        }
                    } catch { /* skip unwritable files */ }
                }
            }
            // Only suggest sourcing an rc file when we actually modified one (#86 #4).
            // If ~/.local/bin was already on PATH, sourcing rc does nothing for the
            // freshly-created symlink — point at the real fix instead.
            const shell = path.basename(process.env.SHELL || '');
            const sourceHint = shellSourceHint({ rcModified, shell });
            // e04dac92: nothing to say when ~/.local/bin is already on PATH - the
            // upgrade case, where this used to print on every run.
            if (sourceHint) {
                warn(`Open a new terminal (or run: ${sourceHint}) for 'agenfk' to be available in your PATH.`);
            } else if (!alreadyOnPath) {
                warn(`'${cliDestBase}' is ready. If your shell doesn't find 'agenfk' yet, open a new terminal (or run: hash -r).`);
            }
        }
    }

    // 10 & 11. Global Slash Commands
    const integrations = [
        { name: 'Opencode', platform: 'opencode', targetBase: path.join(os.homedir(), '.config', 'opencode', 'commands') },
        { name: 'Claude Code', platform: 'claude', targetBase: path.join(os.homedir(), '.claude', 'commands') }
    ];

    for (const integration of integrations) {
        if (shouldRun(integration.platform)) {
            detail(`${GREEN}[10-11/14] Installing global slash commands (${integration.name})...${NC}`);
            await fs.mkdir(integration.targetBase, { recursive: true });
            const commandsDir = path.join(rootDir, 'commands');
            if (existsSync(commandsDir)) {
                const files = await fs.readdir(commandsDir);
                for (const file of files) {
                    if (isInstallableMarkdown(file) && !isRepoPrivateCommand(file)) {
                        await fs.copyFile(path.join(commandsDir, file), path.join(integration.targetBase, file));
                        detail(`  Installed: ${path.join(integration.targetBase, file)}`);
                    }
                }
            }
        }
    }

    // 10c. Slash Commands — Gemini CLI (.toml wrappers referencing .md files)
    if (shouldRun('gemini')) {
        const geminiInstalled = runTool('gemini', ['--version'], { stdio: 'ignore' }).status === 0;
        if (geminiInstalled) {
            detail(`${GREEN}[10c/14] Installing global slash commands (Gemini CLI)...${NC}`);
            const geminiCommandsBase = path.join(os.homedir(), '.gemini', 'commands');
            const geminiCommandsSubdir = path.join(geminiCommandsBase, 'agenfk');
            await fs.mkdir(geminiCommandsSubdir, { recursive: true });
            const commandsDir = path.join(rootDir, 'commands');
            if (existsSync(commandsDir)) {
                const files = await fs.readdir(commandsDir);
                for (const file of files) {
                    if (!isInstallableMarkdown(file)) continue;
                    if (isRepoPrivateCommand(file)) continue;
                    const mdPath = path.join(commandsDir, file);
                    const mdContent = readFileSync(mdPath, 'utf8');
                    // Parse description from YAML frontmatter
                    let description = file.replace('.md', '');
                    const fmMatch = mdContent.match(/^---\s*\n([\s\S]*?)\n---/);
                    if (fmMatch) {
                        const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
                        if (descMatch) description = descMatch[1].trim();
                    }
                    const tomlContent = `description = "${description}"\nprompt = """\n@${mdPath}\n\nARGUMENTS: $ARGUMENTS\n"""\n`;
                    // agenfk.md → agenfk.toml (top-level), others → agenfk/<name>.toml
                    let tomlDest;
                    if (file === 'agenfk.md') {
                        tomlDest = path.join(geminiCommandsBase, 'agenfk.toml');
                    } else {
                        // agenfk-plan.md → plan.toml
                        const subName = file.replace(/^agenfk-/, '').replace('.md', '');
                        tomlDest = path.join(geminiCommandsSubdir, `${subName}.toml`);
                    }
                    writeFileSync(tomlDest, tomlContent, 'utf8');
                    detail(`  Installed: ${tomlDest}`);
                }
            }
        } else if (!onlyPlatform) {
            detail(`${GREEN}[10c/14] Gemini CLI not found. Skipping Gemini slash commands.${NC}`);
        }
    }

    // 11b. Sweep macOS AppleDouble / .DS_Store artifacts left by earlier releases.
    // Every release up to v1.1.16-beta.4 was packaged with a bare `tar -czf` on
    // macOS, which emits a `._<name>` companion for each file carrying an
    // extended attribute — roughly half of every published tarball. The sync
    // filters no longer propagate them, but a machine that installed a polluted
    // release still has them on disk, where each `._agenfk-*` entry is surfaced
    // by Claude Code (and Cursor/Codex/Gemini/OpenCode) as a skill whose
    // description is mojibake binary, in the system prompt of every session.
    // Upgrading must clean them up rather than leave the user a manual `find`.
    //
    // MUST run after every sync step (8b/8e skills AND 10/11/10c commands), or
    // it heals only the dirs written before it. (CGLAB-94 / issue #163)
    detail(`${GREEN}[11b/14] Sweeping stale macOS metadata artifacts...${NC}`);
    {
        // Shared dirs: only ever remove OUR litter. An AppleDouble twin is named
        // after the file it shadows, so ours are exactly `._agenfk*`; a bare
        // `._*` sweep would delete another tool's twin and its `.DS_Store` too.
        const sweepDirs = [
            path.join(os.homedir(), '.agents', 'skills'),
            path.join(os.homedir(), '.claude', 'skills'),
            path.join(os.homedir(), '.claude', 'commands'),
            path.join(os.homedir(), '.cursor', 'skills'),
            path.join(os.homedir(), '.codex', 'skills'),
            path.join(os.homedir(), '.gemini', 'skills'),
            path.join(os.homedir(), '.gemini', 'commands'),
            path.join(os.homedir(), '.gemini', 'commands', 'agenfk'),
            path.join(os.homedir(), '.config', 'opencode', 'skills'),
            path.join(os.homedir(), '.config', 'opencode', 'commands'),
        ];
        let swept = 0;
        for (const dir of sweepDirs) {
            if (!existsSync(dir)) continue;
            for (const entry of readdirSync(dir)) {
                if (!isMacMetadata(entry) || !isAgenfkOwnedEntry(entry)) continue;
                try {
                    await fs.rm(path.join(dir, entry), { recursive: true, force: true });
                    swept++;
                } catch { /* ignore — best effort, never fail the install */ }
            }
        }
        // The install dir is entirely ours, so any `._*` there is ours to remove.
        // Guarded the same way as cleanStaleSrc(): a distributed tarball never
        // contains .git, so its presence means this is a dev checkout and the
        // tree is the developer's working copy, not ours to prune.
        const isDevCheckout = existsSync(path.join(rootDir, '.git'));
        const sweepTree = (dir) => {
            if (!existsSync(dir)) return;
            for (const entry of readdirSync(dir, { withFileTypes: true })) {
                if (entry.name === 'node_modules' || entry.name === '.git') continue;
                const full = path.join(dir, entry.name);
                if (isMacMetadata(entry.name)) {
                    try { rmSync(full, { recursive: true, force: true }); swept++; } catch { /* ignore */ }
                } else if (entry.isDirectory()) {
                    sweepTree(full);
                }
            }
        };
        if (isDevCheckout) {
            detail('  Skipping install-dir sweep (dev checkout detected: .git present).');
        } else {
            sweepTree(rootDir);
        }
        detail(swept > 0 ? `  Removed ${swept} stale macOS metadata artifact(s)` : '  None found');
    }



    // 12. Mirror the shared hook scripts into ~/.agenfk/bin. This MUST happen
    // regardless of --only target: in-process plugins (OpenCode) and the pi
    // extension spawn these from ~/.agenfk/bin, so a targeted `--only=pi` /
    // `--only=opencode` install must still leave them present.
    const gatekeeperSource = path.join(rootDir, 'bin', 'agenfk-gatekeeper.mjs');
    const internalBinDir = path.join(agenfkHome, 'bin');
    await fs.mkdir(internalBinDir, { recursive: true });
    // agenfk-airlock.mjs (GH-294) is spawned by pi and imported by the OpenCode
    // Airlock plugin; it imports resolveApiUrl from agenfk-gatekeeper.mjs beside it.
    // agenfk-airlock-hook.mjs (GH-356) is Claude Code's and Codex's per-call hook in the Airlock sandbox.
    for (const script of ['agenfk-gatekeeper.mjs', 'agenfk-mcp-enforcer.mjs', 'agenfk-pr-hook.mjs', 'agenfk-airlock.mjs', 'agenfk-airlock-hook.mjs']) {
        const src = path.join(rootDir, 'bin', script);
        if (existsSync(src)) {
            await fs.copyFile(src, path.join(internalBinDir, script));
        }
    }

    // Also on a single-client run (`agenfk integration install|resume <client>`)
    // for every client whose hook config points at these files: step 14 points
    // Claude at all four, 14b-14d point Codex, Gemini and Cursor at agenfk-pr-hook.
    // A hook whose file is missing exits 127 - non-blocking, so the guard just
    // vanishes (#192).
    if (!onlyPlatform || ['claude', 'codex', 'gemini', 'cursor'].some(shouldRun)) {
        // A single-client run skips the CLI step that would otherwise create it.
        await fs.mkdir(localBinDir, { recursive: true });
        detail(`${GREEN}[12/14] Installing agenfk-gatekeeper hook script...${NC}`);
        if (os.platform() === 'win32') {
            // Always write .cmd on Windows
            await fs.writeFile(`${gatekeeperDestBase}.cmd`, `@echo off\nnode "${gatekeeperSource}" %*`, 'utf8');
            // Always write the extension-less sh wrapper too: Claude Code runs hooks
            // through Git Bash, which cannot execute a .cmd (#192).
            await fs.writeFile(gatekeeperDestBase, buildPosixWrapper(gatekeeperSource), 'utf8');
            chmodSync(gatekeeperDestBase, 0o755);
        } else {
            if (existsSync(gatekeeperSource)) {
                await fs.copyFile(gatekeeperSource, gatekeeperDestBase);
                chmodSync(gatekeeperDestBase, 0o755);
            }
        }
        detail(`  Installed: ${gatekeeperDestBase}${os.platform() === 'win32' ? '.cmd' : ''}`);

        // 12b. Install MCP enforcer hook script (blocks direct db/REST/CLI bypass routes)
        const enforcerSource = path.join(rootDir, 'bin', 'agenfk-mcp-enforcer.mjs');

        if (os.platform() === 'win32') {
            await fs.writeFile(`${enforcerDestBase}.cmd`, `@echo off\nnode "${enforcerSource}" %*`, 'utf8');
            await fs.writeFile(enforcerDestBase, buildPosixWrapper(enforcerSource), 'utf8');
            chmodSync(enforcerDestBase, 0o755);
        } else {
            if (existsSync(enforcerSource)) {
                await fs.copyFile(enforcerSource, enforcerDestBase);
                chmodSync(enforcerDestBase, 0o755);
            }
        }
        detail(`  Installed: ${enforcerDestBase}${os.platform() === 'win32' ? '.cmd' : ''}`);

        // 12d. Install agenfk-pr-hook into ~/.local/bin (the ~/.agenfk/bin mirror
        // is handled unconditionally above so --only installs are self-sufficient).
        const prHookSource = path.join(rootDir, 'bin', 'agenfk-pr-hook.mjs');

        if (os.platform() === 'win32') {
            await fs.writeFile(`${prHookDestBase}.cmd`, `@echo off\nnode "${prHookSource}" %*`, 'utf8');
            await fs.writeFile(prHookDestBase, buildPosixWrapper(prHookSource), 'utf8');
            chmodSync(prHookDestBase, 0o755);
        } else {
            if (existsSync(prHookSource)) {
                await fs.copyFile(prHookSource, prHookDestBase);
                chmodSync(prHookDestBase, 0o755);
            }
        }
        detail(`  Installed: ${prHookDestBase}${os.platform() === 'win32' ? '.cmd' : ''}`);

        // 12e. Install agenfk-run-hook (CGLAB-177).
        const runHookSource = path.join(rootDir, 'bin', 'agenfk-run-hook.mjs');
        if (os.platform() === 'win32') {
            await fs.writeFile(`${runHookDestBase}.cmd`, `@echo off\nnode "${runHookSource}" %*`, 'utf8');
            // Claude Code runs hooks through Git Bash, which cannot execute a .cmd (#192).
            await fs.writeFile(runHookDestBase, buildPosixWrapper(runHookSource), 'utf8');
            chmodSync(runHookDestBase, 0o755);
        } else if (existsSync(runHookSource)) {
            // A SHIM, not a copy. This hook imports the event mapper from
            // packages/server/dist, resolved relative to its own file — and a
            // copy in ~/.local/bin has no packages/ sibling, so the import
            // silently fails and the hook becomes a permanent no-op. The other
            // hooks are copied safely because they import node builtins only.
            await fs.writeFile(runHookDestBase, `#!/bin/sh\nexec node "${runHookSource}" "$@"\n`, 'utf8');
            chmodSync(runHookDestBase, 0o755);
        }
        detail(`  Installed: ${runHookDestBase}${os.platform() === 'win32' ? '.cmd' : ''}`);
    }

    // 12c. Install Opencode MCP enforcer plugin
    if (shouldRun('opencode')) {
        const opencodePluginsDir = path.join(os.homedir(), '.config', 'opencode', 'plugins');
        const opencodeInstalled = runTool('opencode', ['--version'], { stdio: 'ignore' }).status === 0;
        if (existsSync(path.join(os.homedir(), '.config', 'opencode')) || opencodeInstalled) {
            await fs.mkdir(opencodePluginsDir, { recursive: true });
            const opencodeEnforcerSource = path.join(rootDir, 'bin', 'agenfk-mcp-enforcer-opencode.mjs');
            if (existsSync(opencodeEnforcerSource)) {
                await fs.copyFile(opencodeEnforcerSource, path.join(opencodePluginsDir, 'agenfk-mcp-enforcer.mjs'));
                detail(`  Installed Opencode plugin: ${path.join(opencodePluginsDir, 'agenfk-mcp-enforcer.mjs')}`);
            }
            const opencodeGatekeeperSource = path.join(rootDir, 'bin', 'agenfk-gatekeeper-opencode.mjs');
            if (existsSync(opencodeGatekeeperSource)) {
                await fs.copyFile(opencodeGatekeeperSource, path.join(opencodePluginsDir, 'agenfk-gatekeeper.mjs'));
                detail(`  Installed Opencode plugin: ${path.join(opencodePluginsDir, 'agenfk-gatekeeper.mjs')}`);
            }
            const opencodePrHookSource = path.join(rootDir, 'bin', 'agenfk-pr-hook-opencode.mjs');
            if (existsSync(opencodePrHookSource)) {
                await fs.copyFile(opencodePrHookSource, path.join(opencodePluginsDir, 'agenfk-pr-hook.mjs'));
                detail(`  Installed Opencode plugin: ${path.join(opencodePluginsDir, 'agenfk-pr-hook.mjs')}`);
            }
            // GH-294: Airlock judges tool calls through ~/.agenfk/bin/agenfk-airlock.mjs.
            const opencodeAirlockSource = path.join(rootDir, 'bin', 'agenfk-airlock-opencode.mjs');
            if (existsSync(opencodeAirlockSource)) {
                await fs.copyFile(opencodeAirlockSource, path.join(opencodePluginsDir, 'agenfk-airlock.mjs'));
                detail(`  Installed Opencode plugin: ${path.join(opencodePluginsDir, 'agenfk-airlock.mjs')}`);
            }
        } else if (!onlyPlatform) {
            detail(`  Opencode not found. Skipping Opencode plugin installation.`);
        }
    }

    // 12e. Install the native extension for pi (https://pi.dev) and for omp (Oh My
    // Pi, a pi fork - GH-455). Both auto-load single .ts files from their own
    // agent/extensions folder - no build, no node_modules - and omp never reads
    // ~/.pi. The extension delegates decisions to ~/.agenfk/bin/*.mjs (installed above).
    const installNativeExtension = async (client) => {
        const clientHome = path.join(os.homedir(), `.${client}`);
        const extDir = path.join(clientHome, 'agent', 'extensions');
        if (!onlyPlatform) detail(`${GREEN}[12e/14] Installing ${client} extension (~/.${client}/agent/extensions)...${NC}`);
        const detected = existsSync(clientHome) || runTool(client, ['--version'], { stdio: 'ignore' }).status === 0;
        if (!detected) {
            // Asked for by name, so say it instead of the closing "installed".
            if (onlyPlatform) {
                warn(`${client} not found on this machine: nothing was installed for it.`);
                scopedClientMissing = true;
            } else {
                detail(`  ${client} not found. Skipping ${client} extension installation.`);
            }
            return;
        }
        await fs.mkdir(extDir, { recursive: true });
        const extSource = path.join(rootDir, 'bin', 'agenfk-pi-extension.ts');
        if (existsSync(extSource)) {
            await fs.copyFile(extSource, path.join(extDir, 'agenfk.ts'));
            detail(`  Installed ${client} extension: ${path.join(extDir, 'agenfk.ts')}`);
            detail(`  ${client} enforcement is native (pre-edit gatekeeper + mcp-enforcer + PR-sizing reminder). Restart ${client} to load it.`);
        }
    };
    if (shouldRun('pi')) await installNativeExtension('pi');
    if (shouldRun('omp')) await installNativeExtension('omp');

    // 7 (deferred). Configure Claude Code MCP via official CLI
    if (withMcp && shouldRun('claude')) {
        detail(`${GREEN}[7/14] Configuring Claude Code MCP...${NC}`);
        try {
            const claudeCheck = runTool('claude', ['--version'], { stdio: 'ignore' });
            if (claudeCheck.status === 0) {
                detail("  Registering AgenFK MCP server with Claude Code...");
                // Remove any existing registration first (ignore errors if not registered)
                runTool('claude', ['mcp', 'remove', 'agenfk'], { stdio: 'ignore' });
                // Register with correct syntax: options, then -- to end variadic -e, then name + command
                const result = runTool('claude', [
                    'mcp', 'add',
                    '--transport', 'stdio',
                    '--scope', 'user',
                    '-e', `AGENFK_DB_PATH=${dbPath}`,
                    '--',
                    'agenfk',
                    // A .cmd needs cmd /c on Windows (BUG 3a939855).
                    ...claudeMcpServerCommand(os.platform(), cliDest)
                ], { stdio: childStdio, encoding: 'utf8', maxBuffer: childMaxBuffer });
                if (result.status === 0) {
                    detail(`  ${GREEN}Registered agenfk MCP server (user scope).${NC}`);
                } else {
                    if (childOutput(result)) console.log(childOutput(result));
                    warn(`claude mcp add returned non-zero. Verify with: claude mcp get agenfk`);
                }
            } else if (!onlyPlatform) {
                detail("  Claude Code CLI not found. Skipping Claude MCP configuration.");
            }
        } catch (e) {
            warn(`Error checking the Claude Code CLI (${e?.message ?? e}). Skipped registering its MCP server.`);
        }
    }

    } // end if (!rulesOnly)

    // Helper: write rules to the active scope and clean up the opposite scope
    async function writeRulesWithScope(globalPath, projectPath, sourceFile, label) {
        const activePath = rulesScope === 'project' ? projectPath : globalPath;
        const oppositePath = rulesScope === 'project' ? globalPath : projectPath;

        if (!existsSync(sourceFile)) {
            if (!onlyPlatform) warn(`${label} source not found. Skipping.`);
            return;
        }

        const rulesContent = await fs.readFile(sourceFile, 'utf8');

        // Write to active scope
        await fs.mkdir(path.dirname(activePath), { recursive: true });
        let existingContent = '';
        if (existsSync(activePath)) {
            existingContent = await fs.readFile(activePath, 'utf8');
            existingContent = existingContent.replace(/\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g, '');
        }
        await fs.writeFile(
            activePath,
            (existingContent.trim() + '\n\n' + rulesContent.trim() + '\n').trim() + '\n',
            'utf8'
        );
        detail(`  Written: ${activePath}`);

        // Clean up opposite scope — remove agenfk blocks
        if (existsSync(oppositePath)) {
            let oppositeContent = await fs.readFile(oppositePath, 'utf8');
            const cleaned = oppositeContent.replace(/\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g, '');
            if (cleaned !== oppositeContent) {
                await fs.writeFile(oppositePath, cleaned.trim() ? cleaned.trim() + '\n' : '', 'utf8');
                detail(`  Cleaned up opposite scope: ${oppositePath}`);
            }
        }
    }

    // Helper: copy rules file to the active scope and clean up the opposite scope
    async function copyRulesWithScope(globalPath, projectPath, sourceFile, label) {
        const activePath = rulesScope === 'project' ? projectPath : globalPath;
        const oppositePath = rulesScope === 'project' ? globalPath : projectPath;

        if (!existsSync(sourceFile)) {
            if (!onlyPlatform) warn(`${label} source not found. Skipping.`);
            return;
        }

        await fs.mkdir(path.dirname(activePath), { recursive: true });
        await fs.copyFile(sourceFile, activePath);
        detail(`  Written: ${activePath}`);

        // Clean up opposite scope
        if (existsSync(oppositePath)) {
            await fs.unlink(oppositePath);
            detail(`  Cleaned up opposite scope: ${oppositePath}`);
        }
    }

    // 13. Write AgenFK workflow rules — CLAUDE.md
    if (shouldRun('claude')) {
        const scopeLabel = rulesScope === 'project' ? '.claude/CLAUDE.md (project)' : '~/.claude/CLAUDE.md (global)';
        detail(`${GREEN}[13/14] Writing AgenFK workflow rules to ${scopeLabel}...${NC}`);
        const globalClaudeMd = path.join(os.homedir(), '.claude', 'CLAUDE.md');
        const projectClaudeMd = path.join(projectDir, '.claude', 'CLAUDE.md');
        const claudeRulesSource = path.join(rootDir, 'clauderules', 'CLAUDE.md');
        await writeRulesWithScope(globalClaudeMd, projectClaudeMd, claudeRulesSource, 'clauderules/CLAUDE.md');
    }

    // 13b. Install Cursor workflow rules (.mdc)
    if (shouldRun('cursor')) {
        detail(`${GREEN}[13b/14] Installing Cursor workflow rules (agenfk.mdc)...${NC}`);
        const cursorMcpPath = getCursorMcpPath();
        const cursorConfigDir = path.dirname(cursorMcpPath);
        const cursorInstalled = existsSync(cursorConfigDir) ||
            runTool('cursor', ['--version'], { stdio: 'ignore' }).status === 0;
        if (cursorInstalled) {
            try {
                const globalCursorMdc = path.join(getCursorRulesDir(), 'agenfk.mdc');
                const projectCursorMdc = path.join(projectDir, '.cursor', 'rules', 'agenfk.mdc');
                const mdcSource = path.join(rootDir, 'cursorrules', 'agenfk.mdc');
                await copyRulesWithScope(globalCursorMdc, projectCursorMdc, mdcSource, 'cursorrules/agenfk.mdc');
            } catch (e) {
                console.error('  Error installing Cursor rules:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Cursor not found. Skipping Cursor rules installation.`);
        }
    }

    // 13c. Install Codex workflow rules (AGENTS.md)
    if (shouldRun('codex')) {
        detail(`${GREEN}[13c/14] Installing Codex workflow rules (AGENTS.md)...${NC}`);
        const codexInstalled = runTool('codex', ['--version'], { stdio: 'ignore' }).status === 0;
        if (codexInstalled) {
            try {
                const globalAgentsMd = path.join(os.homedir(), '.codex', 'AGENTS.md');
                const projectAgentsMd = path.join(projectDir, 'AGENTS.md');
                const codexRulesSource = path.join(rootDir, 'codexrules', 'AGENTS.md');
                await writeRulesWithScope(globalAgentsMd, projectAgentsMd, codexRulesSource, 'codexrules/AGENTS.md');
            } catch (e) {
                console.error('  Error installing Codex rules:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Codex not found. Skipping Codex rules installation.`);
        }
    }

    // 13d. Install Gemini CLI workflow rules (GEMINI.md)
    if (shouldRun('gemini')) {
        detail(`${GREEN}[13d/14] Installing Gemini CLI workflow rules (GEMINI.md)...${NC}`);
        const geminiInstalled = runTool('gemini', ['--version'], { stdio: 'ignore' }).status === 0;
        if (geminiInstalled) {
            try {
                const globalGeminiMd = path.join(os.homedir(), '.gemini', 'GEMINI.md');
                const projectGeminiMd = path.join(projectDir, 'GEMINI.md');
                const geminiRulesSource = path.join(rootDir, 'geminirules', 'GEMINI.md');
                await writeRulesWithScope(globalGeminiMd, projectGeminiMd, geminiRulesSource, 'geminirules/GEMINI.md');
            } catch (e) {
                console.error('  Error installing Gemini CLI rules:', e.message);
            }
        } else if (!onlyPlatform) {
            detail(`  Gemini CLI not found. Skipping Gemini CLI rules installation.`);
        }
    }

    // 14. Register PreToolUse hook and MCP server in ~/.claude/settings.json
    if (shouldRun('claude')) {
        detail(`${GREEN}[14/14] Configuring ~/.claude/settings.json...${NC}`);
        const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
        let settings = {};
        if (existsSync(settingsPath)) {
            try {
                settings = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
            } catch (e) {}
        }
        
        // 12a. The agenfk hooks: Pre/PostToolUse, and SessionEnd for runs.
        settings = applyClaudeHooks(settings, localBinDir);

        // Remove legacy mcpServers key if present (MCP is now registered via `claude mcp add`)
        delete settings.mcpServers;

        await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
        detail(`  Registered Pre/PostToolUse hooks in ${settingsPath}`);
    }

    // 14b. Configure PostToolUse hook for Codex CLI (~/.codex/hooks.json).
    // Codex requires events nested under a top-level `hooks` object and matches the
    // shell tool as `Bash`; buildCodexHooksConfig produces that shape and migrates
    // away any legacy top-level `PostToolUse` key that would crash Codex (CGLAB-12).
    if (shouldRun('codex')) {
        const codexHooksPath = path.join(os.homedir(), '.codex', 'hooks.json');
        if (existsSync(path.dirname(codexHooksPath))) {
            let config = {};
            if (existsSync(codexHooksPath)) {
                try { config = JSON.parse(await fs.readFile(codexHooksPath, 'utf8')); } catch {}
            }
            // GH-356: the Airlock hook by its ~/.agenfk/bin path, the same inside the machine.
            const airlockHook = `node "${path.join(agenfkHome, 'bin', 'agenfk-airlock-hook.mjs')}"`;
            config = buildCodexHooksConfig(config, `${prHookDest} --client codex`, airlockHook);
            await fs.writeFile(codexHooksPath, JSON.stringify(config, null, 2), 'utf8');
            detail(`  Registered PostToolUse and Airlock PreToolUse hooks in ${codexHooksPath}`);
        }
    }

    // 14c. Configure AfterTool hook for Gemini CLI (~/.gemini/settings.json)
    if (shouldRun('gemini')) {
        const geminiSettingsPath = path.join(os.homedir(), '.gemini', 'settings.json');
        if (existsSync(path.dirname(geminiSettingsPath))) {
            let settings = {};
            if (existsSync(geminiSettingsPath)) {
                try { settings = JSON.parse(await fs.readFile(geminiSettingsPath, 'utf8')); } catch {}
            }
            if (!settings.hooks) settings.hooks = {};
            if (!Array.isArray(settings.hooks.AfterTool)) settings.hooks.AfterTool = [];
            settings.hooks.AfterTool = settings.hooks.AfterTool.filter(e => !JSON.stringify(e).includes('agenfk-pr-hook'));
            settings.hooks.AfterTool.push({
                matcher: 'run_shell_command',
                command: `${prHookDest} --client gemini`,
            });
            await fs.writeFile(geminiSettingsPath, JSON.stringify(settings, null, 2), 'utf8');
            detail(`  Registered AfterTool hook in ${geminiSettingsPath}`);
        }
    }

    // 14d. Configure afterShellExecution hook for Cursor (~/.cursor/hooks.json, 1.7+)
    if (shouldRun('cursor')) {
        const cursorHooksPath = path.join(os.homedir(), '.cursor', 'hooks.json');
        if (existsSync(path.dirname(cursorHooksPath))) {
            let config = {};
            if (existsSync(cursorHooksPath)) {
                try { config = JSON.parse(await fs.readFile(cursorHooksPath, 'utf8')); } catch {}
            }
            if (!Array.isArray(config.afterShellExecution)) config.afterShellExecution = [];
            config.afterShellExecution = config.afterShellExecution.filter(e => !JSON.stringify(e).includes('agenfk-pr-hook'));
            config.afterShellExecution.push({
                command: `${prHookDest} --client cursor`,
            });
            await fs.writeFile(cursorHooksPath, JSON.stringify(config, null, 2), 'utf8');
            detail(`  Registered afterShellExecution hook in ${cursorHooksPath}`);
        }
    }

    // 14e. Antigravity CLI (agy): the Airlock PreToolUse hook (~/.gemini/config/hooks.json), and
    // (GH-451) the workflow plugin and opt-in MCP registration.
    // GH-430: agy reads named hook groups from ~/.gemini/config/hooks.json; register under
    // "agenfk-airlock" without clobbering existing keys/hooks.
    if (shouldRun('agy')) {
        const geminiDir = path.join(os.homedir(), '.gemini');
        const agyHooksPath = path.join(geminiDir, 'config', 'hooks.json');
        const agyDetected = existsSync(path.dirname(agyHooksPath)) ||
            existsSync(path.join(geminiDir, 'antigravity-cli')) ||
            runTool('agy', ['--version'], { stdio: 'ignore' }).status === 0;
        if (agyDetected) {
            await fs.mkdir(path.dirname(agyHooksPath), { recursive: true });
            let config = {};
            if (existsSync(agyHooksPath)) {
                try { config = JSON.parse(await fs.readFile(agyHooksPath, 'utf8')); } catch {}
            }
            const airlockHook = `node "${path.join(agenfkHome, 'bin', 'agenfk-airlock-hook.mjs')}" --client agy`;
            config = buildAgyHooksConfig(config, airlockHook);
            await fs.writeFile(agyHooksPath, JSON.stringify(config, null, 2), 'utf8');
            detail(`  Registered Airlock PreToolUse hook in ${agyHooksPath}`);

            // GH-451: the workflow itself, as a plugin agy loads from ~/.gemini/config/plugins:
            // CLI-first rules and the gatekeeper / mcp-enforcer / pr-hook. No skills: agy already
            // reads the ones step 8e writes to ~/.agents/skills, and a second copy lists each twice.
            // Rewritten whole on every install, which also replaces the MCP-first plugin (with its
            // stale skills) the pre-1.0.3 Antigravity integration left at this same path.
            const pluginDir = path.join(path.dirname(agyHooksPath), 'plugins', AGY_PLUGIN_NAME);
            try {
                await fs.rm(pluginDir, { recursive: true, force: true });
                await fs.mkdir(path.join(pluginDir, 'rules'), { recursive: true });
                await fs.writeFile(path.join(pluginDir, 'plugin.json'), JSON.stringify({
                    name: AGY_PLUGIN_NAME,
                    description: 'AgEnFK workflow: CLI-first rules, skills and enforcement hooks',
                }, null, 2), 'utf8');

                const referencePath = path.join(pluginDir, 'reference.md');
                const { rules, reference } = buildAgyRules(readFileSync(path.join(rootDir, 'geminirules', 'GEMINI.md'), 'utf8'), referencePath);
                if (Buffer.byteLength(rules, 'utf8') > AGY_RULES_MAX_BYTES) {
                    warn(`Antigravity rules are over ${AGY_RULES_MAX_BYTES} bytes; agy will truncate them.`);
                }
                await fs.writeFile(path.join(pluginDir, 'rules', 'AGENTS.md'), rules, 'utf8');
                await fs.writeFile(referencePath, reference, 'utf8');

                await fs.writeFile(path.join(pluginDir, 'hooks.json'),
                    JSON.stringify(buildAgyPluginHooks(path.join(agenfkHome, 'bin')), null, 2), 'utf8');
                detail(`  Installed Antigravity plugin (rules, hooks): ${pluginDir}`);
            } catch (e) {
                warn(`Could not install the Antigravity plugin: ${e.message}`);
            }

            // MCP is opt-in, as for every other client: register it with --with-mcp, otherwise
            // drop an entry (the pre-1.0.3 integration registered one unconditionally).
            const agyMcpPath = path.join(path.dirname(agyHooksPath), 'mcp_config.json');
            try {
                let mcp = {};
                if (existsSync(agyMcpPath)) mcp = JSON.parse((await fs.readFile(agyMcpPath, 'utf8')).trim() || '{}');
                if (!mcp.mcpServers || typeof mcp.mcpServers !== 'object') mcp.mcpServers = {};
                let changed = false;
                const agyServerPath = path.join(rootDir, 'packages', 'server', 'dist', 'index.js');
                if (withMcp) {
                    mcp.mcpServers.agenfk = {
                        command: 'node',
                        args: [isMinGW ? toWindowsPath(agyServerPath) : agyServerPath],
                        env: { NODE_ENV: 'production', AGENFK_DB_PATH: isMinGW ? toWindowsPath(dbPath) : dbPath },
                    };
                    changed = true;
                } else if (mcp.mcpServers.agenfk) {
                    delete mcp.mcpServers.agenfk;
                    changed = true;
                }
                if (changed) {
                    await fs.writeFile(agyMcpPath, JSON.stringify(mcp, null, 2), 'utf8');
                    detail(`  ${withMcp ? 'Registered' : 'Removed'} agenfk MCP in ${agyMcpPath}`);
                }
            } catch (e) {
                warn(`Could not update ${agyMcpPath}: ${e.message}`);
            }
        }
    }

    // CGLAB-696: Airlock's pinned smolvm, where Airlock is in use - asked of the server still
    // running (before the restart below), or because an earlier smolvm was installed.
    if (!onlyPlatform && process.platform !== 'win32') {
        installAirlockRuntime({ run: (file, args, opts) => spawnSync(file, args, { ...opts, windowsHide: true }), rootDir, warn, detail });
    }

    // BUG 174270e6: if a server was running before we replaced the files on
    // disk, restart it now so the running process actually executes the new
    // code. Without this, the upgrade silently lands on disk while the
    // pre-existing server keeps running its stale process image — visible to
    // users as "I upgraded but the Hub still shows the old version".
    //
    // We only do this when:
    //   - we detected a reachable server during the pre-install probe
    //   - the install isn't a single-platform integration-only run (--only-platform)
    //
    // Strategy: kill processes matching the server bin path, then spawn a
    // detached `agenfk up` so the user's foreground stays free. `agenfk up`
    // also handles the UI process and port persistence.
    // BUG 2f491181: restart when the probe saw a live server OR an explicit
    // out-of-band signal says one was running before `down` ran (the env flag
    // from the CLI, or the in-flight hub upgrade marker). `upgradeInFlight` is
    // already folded into wasReachableBeforeInstall above, but we keep it in
    // the guard so the intent is legible and the trigger is not a lone probe.
    let restartTriggered = false;
    if ((wasReachableBeforeInstall || upgradeInFlight) && !onlyPlatform) {
        detail(`${BLUE}Restarting API server (was running on port ${preInstallServerPort} before upgrade)...${NC}`);
        // Delegate to `agenfk up`. It internally calls killPattern (which
        // handles Windows via CIM and POSIX via ps/pgrep) and then
        // spawns a fresh server. This keeps the kill logic in one place.
        try {
            // --quiet: a fleet-upgrade auto-restart must not pop a new
            // browser tab on the user's machine. The dashboard is already
            // open in their existing window from before the upgrade.
            const child = spawn(
                'node',
                [path.join(rootDir, 'packages/cli/bin/agenfk.js'), 'restart', '--quiet'],
                { cwd: rootDir, detached: true, stdio: 'ignore', windowsHide: true },
            );
            // BUG 2f491181: install.mjs is now the SOLE owner of the post-
            // upgrade restart (the CLI no longer fires a fallback `up`). A
            // detached, unref'd child with no 'error' listener would let an
            // async spawn failure (ENOENT, EAGAIN) escalate to an unhandled
            // error and crash install.mjs at the finish line. Handle it so we
            // degrade to printed guidance instead.
            child.on('error', (e) => {
                warn(`Could not auto-restart the server: ${e?.message ?? e}. Run \`agenfk restart\` to bring the new version online.`);
            });
            child.unref();
            restartTriggered = true;
            detail(`${GREEN}Server restart triggered (running in background).${NC}`);
        } catch (e) {
            warn(`Could not auto-restart the server: ${e?.message ?? e}. Run \`agenfk restart\` to bring the new version online.`);
        }
    }

    if (npmCiFailure) {
        console.error(`${RED}✗ AgEnFK ${installedVersion ? `${installedVersion} ` : ''}is NOT fully installed: ${npmCiFailure}, so its production dependencies are missing or out of date.${NC}`);
        // The directory and the command on lines of their own: no one quoting
        // makes a path safe to splice into a command for every shell.
        console.error(`  Repair it: in ${rootDir}, run`);
        console.error('  npm ci --omit=dev --ignore-scripts');
        process.exit(1);
    }

    if (rulesOnly) {
        say(`${GREEN}✓ AgEnFK workflow rules installed${NC}`);
    } else if (!onlyPlatform) {
        say(`${GREEN}✓ AgEnFK ${installedVersion ? `${installedVersion} ` : ''}installed${restartTriggered ? ' (server restarting in the background)' : ''}${NC}`);
        if (firstInstall) {
            say(`  Start it: ${BLUE}agenfk up${NC} - then type ${BLUE}/agenfk${NC} in your AI editor, in any repository.`);
            say(`  Restart your AI editor to load the rules and hooks. Check the install any time: ${BLUE}agenfk health${NC}`);
            say(`  Anonymous usage data is collected (no paths or project content). Opt out: ${BLUE}agenfk config set telemetry false${NC}`);
        }
        // Offer the corporate Hub sign-in (INFRA-463); it never fails the install.
        if (!quiet) await offerHubSignIn({ rootDir }).catch(() => { /* fails open: the install already succeeded */ });
    } else if (!scopedClientMissing) {
        say(`${GREEN}✓ ${onlyPlatform} integration installed - restart ${onlyPlatform} to pick it up${NC}`);
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
