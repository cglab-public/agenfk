import fs from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { fileURLToPath } from 'url';
import {
    HOOK_VARIANTS,
    OPENCODE_PLUGIN_VARIANTS,
    hookBinFilenames,
    stripAgenfkHookEntries,
    resolveConfirmation,
    summarizeResults,
  isAgenfkOwnedEntry,
  isAgenfkOwnedFile,
  isAgenfkOwnedArtifact,
  isAgenfkHomeRuntimeEntry,
  topLevelEntryWithin,
  isAgenfkCliWrapper,
  SYSTEM_DIR_DATA_ENTRY,
} from './uninstall-helpers.mjs';
import { runTool } from './client-cli.mjs';

const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const BLUE = '\x1b[34m';
const YELLOW = '\x1b[33m';
const NC = '\x1b[0m';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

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

function promptYesNo(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(question, (answer) => {
            rl.close();
            resolve(/^y(es)?$/i.test(answer.trim()));
        });
    });
}

// Remove a file or directory if present; returns true if something was removed.
async function rmIfExists(target) {
    if (!existsSync(target)) return false;
    await fs.rm(target, { recursive: true, force: true });
    return true;
}

// Strip AgenFK hook entries from a JSON config file. `paths` is a list of dotted
// key paths into the parsed object that each hold a hook array (e.g.
// 'hooks.PreToolUse', 'PostToolUse', 'afterShellExecution'). Returns true if the
// file changed. Non-AgenFK entries are preserved.
async function stripHooksFromJsonFile(filePath, hookArrayPaths) {
    if (!existsSync(filePath)) return false;
    let config;
    try {
        config = JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
        return false; // unreadable / not JSON — leave it alone
    }
    let changed = false;
    for (const dotted of hookArrayPaths) {
        const keys = dotted.split('.');
        let parent = config;
        for (let i = 0; i < keys.length - 1; i++) {
            parent = parent?.[keys[i]];
        }
        const leaf = keys[keys.length - 1];
        const arr = parent?.[leaf];
        if (Array.isArray(arr)) {
            const filtered = stripAgenfkHookEntries(arr);
            if (filtered.length !== arr.length) {
                parent[leaf] = filtered;
                changed = true;
            }
        }
    }
    if (changed) {
        await fs.writeFile(filePath, JSON.stringify(config, null, 2), 'utf8');
    }
    return changed;
}

async function run() {
    console.log(`${BLUE}=== AgenFK Uninstaller ===${NC}`);
    console.log("");
    const onlyPlatform = process.argv.find(arg => arg.startsWith('--only='))?.split('=')[1];
    const skipPlatform = process.argv.find(arg => arg.startsWith('--skip='))?.split('=')[1];
    const rulesScopeArg = process.argv.find(arg => arg.startsWith('--rules-scope='))?.split('=')[1];
    const rulesOnly = process.argv.includes('--rules-only');
    // #214: the user's data (database, backups, hub enrolment) is kept unless
    // this is passed.
    const purgeData = process.argv.includes('--purge-data');
    const projectDir = rulesOnly ? process.cwd() : rootDir;

    // Hoisted to function scope so every step can use it. Previously declared
    // inside the `if (!rulesOnly)` block, which made it undefined for the hook
    // removal step further down and crashed the uninstall mid-run (issue #88).
    const localBinDir = path.join(os.homedir(), '.local', 'bin');

    // Per-step results so a partial uninstall is reported instead of dying silently (#88).
    const results = [];
    async function step(label, enabled, fn) {
        if (enabled === false) {
            results.push({ label, status: 'skipped' });
            return;
        }
        try {
            const outcome = await fn();
            results.push({ label, status: outcome === false ? 'skipped' : 'removed' });
        } catch (e) {
            const msg = e?.message ?? String(e);
            results.push({ label, status: 'failed', error: msg });
            console.error(`  ${RED}Failed: ${label} — ${msg}${NC}`);
        }
    }

    function finish(headline) {
        const summary = summarizeResults(results);
        console.log("");
        console.log(`${headline}`);
        console.log(
            `  ${GREEN}removed: ${summary.removed}${NC}  ` +
            `${YELLOW}skipped: ${summary.skipped}${NC}  ` +
            `${summary.failed ? RED : GREEN}failed: ${summary.failed}${NC}`
        );
        if (summary.failed) {
            for (const f of summary.failures) {
                console.log(`  ${RED}- ${f.label}: ${f.error}${NC}`);
            }
        }
        process.exit(summary.exitCode);
    }

    // Read rulesScope from config to know where rules were installed
    // (and dbPath, so the board database is kept wherever it lives — #214)
    let rulesScope = rulesScopeArg || '';
    let configuredDbPath = '';
    const agenfkConfigPath = path.join(os.homedir(), '.agenfk', 'config.json');
    if (existsSync(agenfkConfigPath)) {
        try {
            const cfg = JSON.parse(await fs.readFile(agenfkConfigPath, 'utf8'));
            if (!rulesScope && cfg.rulesScope) rulesScope = cfg.rulesScope;
            if (typeof cfg.dbPath === 'string') configuredDbPath = cfg.dbPath;
        } catch {}
    }
    if (!rulesScope) rulesScope = 'global';

    function shouldRun(platform) {
        if (onlyPlatform) return onlyPlatform.toLowerCase() === platform.toLowerCase();
        if (skipPlatform) return skipPlatform.toLowerCase() !== platform.toLowerCase();
        return true;
    }

    if (!onlyPlatform) {
        console.log(`${YELLOW}This will remove:${NC}`);
        console.log("  - Slash commands from Claude Code, Opencode, and Gemini CLI");
        console.log("  - Opencode skill + plugins (gatekeeper, mcp-enforcer, pr-hook, airlock)");
        console.log("  - MCP server config from Claude Code, Opencode, Cursor, Codex, and Gemini CLI");
        console.log("  - Cursor workflow rules (agenfk.mdc) + afterShellExecution hook");
        console.log("  - Codex workflow rules (~/.codex/AGENTS.md) + PostToolUse hook");
        console.log("  - Gemini CLI workflow rules (~/.gemini/GEMINI.md) + AfterTool hook");
        console.log("  - Antigravity CLI plugin (rules, skills, hooks), Airlock hook and MCP entry (~/.gemini/config)");
        console.log("  - AgenFK workflow rules from ~/.claude/CLAUDE.md");
        console.log("  - AgenFK Pre/PostToolUse hooks from ~/.claude/settings.json");
        console.log("  - Hook scripts (gatekeeper, mcp-enforcer, pr-hook) from ~/.local/bin");
        if (purgeData) {
            console.log(`  - ${RED}--purge-data: ~/.agenfk and ~/.agenfk-system entirely, INCLUDING your data —${NC}`);
            console.log(`    ${RED}the board database, every backup, the hub enrolment (hub.json) and installation-id${NC}`);
        } else {
            console.log("  - ~/.agenfk-system (the framework files) and the runtime files in ~/.agenfk");
            console.log("");
            console.log(`${GREEN}Kept:${NC} your data — the board database, backups, hub enrolment (hub.json),`);
            console.log("  installation-id and config.json — so a reinstall picks up where you left off.");
            console.log(`  To delete it as well, re-run with ${YELLOW}--purge-data${NC}.`);
        }
        console.log("");
    }

    // Confirmation gate (#88 Bug 5): -y/--yes proceeds; an interactive TTY prompts;
    // a non-interactive run without -y aborts rather than assuming consent.
    const skipConfirm = process.argv.includes('-y') || process.argv.includes('--yes');
    const { proceed, shouldPrompt } = resolveConfirmation({ skipConfirm, isTTY: Boolean(process.stdin.isTTY) });
    if (!proceed) {
        if (shouldPrompt) {
            const ok = await promptYesNo(`${YELLOW}Proceed with uninstallation? [y/N] ${NC}`);
            if (!ok) {
                console.log(`${YELLOW}Aborted. Nothing was removed.${NC}`);
                process.exit(1);
            }
        } else {
            console.error(`${RED}Refusing to uninstall without confirmation.${NC}`);
            console.error(`Re-run with ${YELLOW}-y${NC} (or ${YELLOW}--yes${NC}) to proceed non-interactively.`);
            process.exit(1);
        }
    }

    // --rules-only: skip steps 1–6d, jump straight to rules removal
    if (rulesOnly) {
        console.log(`${BLUE}  --rules-only: removing workflow rules (${rulesScope} scope)...${NC}`);
    }

    if (!rulesOnly) {
    // 1. Slash commands — Claude Code
    await step('Claude Code slash commands', shouldRun('claude'), async () => {
        console.log(`${GREEN}[1] Removing Claude Code slash commands...${NC}`);
        const claudeCommandsDir = path.join(os.homedir(), '.claude', 'commands');
        let removed = false;
        if (existsSync(claudeCommandsDir)) {
            const files = await fs.readdir(claudeCommandsDir);
            for (const file of files) {
                if (isAgenfkOwnedFile(file, '.md') || isAgenfkOwnedArtifact(file)) {
                    // rm, not unlink: an AppleDouble artifact may be a *directory*
                    // (`._agenfk-calc-tokens/`), and unlink throws on those — which
                    // used to abort the whole loop before the sibling files were
                    // reached (CGLAB-94 / issue #163).
                    await fs.rm(path.join(claudeCommandsDir, file), { recursive: true, force: true });
                    console.log(`  Removed: ${path.join(claudeCommandsDir, file)}`);
                    removed = true;
                }
            }
        }
        return removed;
    });

    // 2. Slash commands — Opencode
    await step('Opencode slash commands', shouldRun('opencode'), async () => {
        console.log(`${GREEN}[2] Removing Opencode slash commands...${NC}`);
        const opencodeCommandsDir = path.join(os.homedir(), '.config', 'opencode', 'commands');
        let removed = false;
        if (existsSync(opencodeCommandsDir)) {
            const files = await fs.readdir(opencodeCommandsDir);
            for (const file of files) {
                if (isAgenfkOwnedFile(file, '.md') || isAgenfkOwnedArtifact(file)) {
                    // rm, not unlink: an AppleDouble artifact may be a *directory*
                    // (`._agenfk-calc-tokens/`), and unlink throws on those — which
                    // used to abort the whole loop before the sibling files were
                    // reached (CGLAB-94 / issue #163).
                    await fs.rm(path.join(opencodeCommandsDir, file), { recursive: true, force: true });
                    console.log(`  Removed: ${path.join(opencodeCommandsDir, file)}`);
                    removed = true;
                }
            }
        }
        return removed;
    });

    // 2b. Slash commands — Gemini CLI
    await step('Gemini CLI slash commands', shouldRun('gemini'), async () => {
        console.log(`${GREEN}[2b] Removing Gemini CLI slash commands...${NC}`);
        const geminiCommandsBase = path.join(os.homedir(), '.gemini', 'commands');
        let removed = false;
        // Both layouts the installer/CLI may have written:
        //  - flat   ~/.gemini/commands/agenfk-release.toml  (CLI `skills install`)
        //  - nested ~/.gemini/commands/agenfk/...           (install.mjs step 10c)
        // Removing only `agenfk.toml` + the nested dir stranded every agenfk-*.toml
        // the CLI had written, including the repo-private release commands.
        try {
            for (const entry of await fs.readdir(geminiCommandsBase)) {
                // Mirror the CLI's predicate exactly (removeAgenfkTomlFromDir uses
                // `isAgenfkOwnedFile(entry,'.toml') || isAgenfkOwnedArtifact(entry)`):
                //  - our flat TOML, matched on the SHADOWED name so a macOS
                //    AppleDouble twin (._agenfk-release.toml) is removed too;
                //  - ANY AppleDouble artifact of ours (._agenfk, ._agenfk-*.md),
                //    which carries no extension and would be skipped by the
                //    suffix test alone — e.g. the twin of the nested agenfk/ dir.
                const shadowed = entry.startsWith('._') ? entry.slice(2) : entry;
                const isOwnedToml = shadowed.startsWith('agenfk') && shadowed.endsWith('.toml');
                const isOwnedArtifact = entry.startsWith('._') && shadowed.startsWith('agenfk');
                if (isOwnedToml || isOwnedArtifact) {
                    removed = (await rmIfExists(path.join(geminiCommandsBase, entry))) || removed;
                }
            }
        } catch { /* dir absent */ }
        removed = (await rmIfExists(path.join(geminiCommandsBase, 'agenfk.toml'))) || removed;
        removed = (await rmIfExists(path.join(geminiCommandsBase, 'agenfk'))) || removed;
        return removed;
    });

    // 3. Opencode skill (legacy single-dir format)
    await step('Opencode skill', shouldRun('opencode'), async () => {
        console.log(`${GREEN}[3] Removing Opencode skill...${NC}`);
        return rmIfExists(path.join(os.homedir(), '.config', 'opencode', 'skills', 'agenfk'));
    });

    // 3b. Skills (new skills/<name>/SKILL.md format).
    // When --only=<platform> is set, only remove that platform's skills dir.
    // The universal shared skills dir is only wiped on full uninstall (no --only flag).
    await step('agenfk skills', true, async () => {
        console.log(`${GREEN}[3b] Removing agenfk skills...${NC}`);
        const platformSkillsDirs = {
            claude: path.join(os.homedir(), '.claude', 'skills'),
            opencode: path.join(os.homedir(), '.config', 'opencode', 'skills'),
            cursor: path.join(os.homedir(), '.cursor', 'skills'),
            codex: path.join(os.homedir(), '.codex', 'skills'),
            gemini: path.join(os.homedir(), '.gemini', 'skills'),
        };
        const skillsDirs = onlyPlatform
            ? (platformSkillsDirs[onlyPlatform.toLowerCase()] ? [platformSkillsDirs[onlyPlatform.toLowerCase()]] : [])
            : [
                ...Object.values(platformSkillsDirs),
                path.join(os.homedir(), '.agents', 'skills'),
              ];
        let removed = false;
        for (const dir of skillsDirs) {
            if (!existsSync(dir)) continue;
            const entries = await fs.readdir(dir);
            for (const entry of entries) {
                if (isAgenfkOwnedEntry(entry)) {
                    await fs.rm(path.join(dir, entry), { recursive: true, force: true });
                    console.log(`  Removed: ${path.join(dir, entry)}`);
                    removed = true;
                }
            }
        }
        return removed;
    });

    // 4. CLI symlink + all hook scripts in ~/.local/bin (#88 Bug 2: was gatekeeper-only)
    await step('~/.local/bin scripts (agenfk CLI + hooks)', !onlyPlatform, async () => {
        console.log(`${GREEN}[4] Removing agenfk CLI symlink and hook scripts from ~/.local/bin...${NC}`);
        let removed = false;
        // On Windows that is the .cmd shims AND the extensionless sh wrappers (#192).
        for (const name of hookBinFilenames(os.platform())) {
            const dest = path.join(localBinDir, name);
            // #215: on Windows the extensionless `agenfk` goes only if it is our wrapper.
            if (os.platform() === 'win32' && name === 'agenfk' && existsSync(dest)) {
                let content = '';
                try { content = await fs.readFile(dest, 'utf8'); } catch { /* a directory, or unreadable: not ours */ }
                if (!isAgenfkCliWrapper(content)) continue;
            }
            if (await rmIfExists(dest)) {
                console.log(`  Removed: ${dest}`);
                removed = true;
            }
        }
        return removed;
    });

    // 5. MCP config — Claude Code
    await step('Claude Code MCP config', shouldRun('claude'), async () => {
        console.log(`${GREEN}[5] Removing Claude Code MCP config...${NC}`);
        const claudeCheck = runTool('claude', ['--version'], { stdio: 'ignore' });
        if (claudeCheck.status === 0) {
            runTool('claude', ['mcp', 'remove', 'agenfk'], { stdio: 'inherit' });
            console.log("  Removed: agenfk MCP from Claude Code");
            return true;
        }
        console.log("  Claude Code CLI not found (skipping)");
        return false;
    });

    // 6. MCP config — Opencode
    await step('Opencode MCP config', shouldRun('opencode'), async () => {
        console.log(`${GREEN}[6] Removing Opencode MCP config...${NC}`);
        const opencodeConfigPath = path.join(os.homedir(), '.config', 'opencode', 'opencode.json');
        if (existsSync(opencodeConfigPath)) {
            const config = JSON.parse(await fs.readFile(opencodeConfigPath, 'utf8'));
            if (config.mcp && config.mcp.agenfk) {
                delete config.mcp.agenfk;
                await fs.writeFile(opencodeConfigPath, JSON.stringify(config, null, 2));
                console.log('  Removed: agenfk MCP from opencode.json');
                return true;
            }
            console.log('  Not found in opencode.json (skipping)');
        }
        return false;
    });

    // 6a. Opencode plugins (gatekeeper / mcp-enforcer / pr-hook / airlock) — #88 Bug 3
    await step('Opencode plugins', shouldRun('opencode'), async () => {
        console.log(`${GREEN}[6a] Removing Opencode plugins...${NC}`);
        const pluginsDir = path.join(os.homedir(), '.config', 'opencode', 'plugins');
        let removed = false;
        // Every plugin the installer writes (the airlock plugin has no Claude hook),
        // plus the hook names an older installer may have left there.
        for (const variant of new Set([...OPENCODE_PLUGIN_VARIANTS, ...HOOK_VARIANTS])) {
            const dest = path.join(pluginsDir, `${variant}.mjs`);
            if (await rmIfExists(dest)) {
                console.log(`  Removed: ${dest}`);
                removed = true;
            }
        }
        return removed;
    });

    // 6a-pi. The native extension, in pi's folder and in omp's (GH-455)
    const removeNativeExtension = async (client) => {
        console.log(`${GREEN}[6a] Removing ${client} extension...${NC}`);
        const dest = path.join(os.homedir(), `.${client}`, 'agent', 'extensions', 'agenfk.ts');
        if (await rmIfExists(dest)) {
            console.log(`  Removed: ${dest}`);
            return true;
        }
        return false;
    };
    await step('pi extension', shouldRun('pi'), () => removeNativeExtension('pi'));
    await step('omp extension', shouldRun('omp'), () => removeNativeExtension('omp'));

    // 6b. MCP config — Cursor
    await step('Cursor MCP config', shouldRun('cursor'), async () => {
        console.log(`${GREEN}[6b] Removing Cursor MCP config...${NC}`);
        const cursorMcpPath = getCursorMcpPath();
        if (existsSync(cursorMcpPath)) {
            const cursorMcp = JSON.parse(await fs.readFile(cursorMcpPath, 'utf8'));
            if (cursorMcp.mcpServers && cursorMcp.mcpServers.agenfk) {
                delete cursorMcp.mcpServers.agenfk;
                await fs.writeFile(cursorMcpPath, JSON.stringify(cursorMcp, null, 2));
                console.log(`  Removed: agenfk MCP from ${cursorMcpPath}`);
                return true;
            }
            console.log(`  Not found in ${cursorMcpPath} (skipping)`);
        } else {
            console.log(`  ${cursorMcpPath} not found (skipping)`);
        }
        return false;
    });

    // 6c. MCP config — Codex
    await step('Codex MCP config', shouldRun('codex'), async () => {
        console.log(`${GREEN}[6c] Removing Codex MCP config...${NC}`);
        const codexCheck = runTool('codex', ['--version'], { stdio: 'ignore' });
        if (codexCheck.status === 0) {
            runTool('codex', ['mcp', 'remove', 'agenfk'], { stdio: 'inherit' });
            console.log("  Removed: agenfk MCP from Codex");
            return true;
        }
        console.log("  Codex CLI not found (skipping)");
        return false;
    });

    // 6d. MCP config — Gemini CLI
    await step('Gemini CLI MCP config', shouldRun('gemini'), async () => {
        console.log(`${GREEN}[6d] Removing Gemini CLI MCP config...${NC}`);
        const geminiCheck = runTool('gemini', ['--version'], { stdio: 'ignore' });
        if (geminiCheck.status === 0) {
            runTool('gemini', ['mcp', 'remove', '-s', 'user', 'agenfk'], { stdio: 'inherit' });
            console.log("  Removed: agenfk MCP from Gemini CLI");
            return true;
        }
        console.log("  Gemini CLI not found (skipping)");
        return false;
    });

    } // end if (!rulesOnly)

    // 6e. Codex workflow rules (AGENTS.md) — clean up from both scopes
    await step('Codex workflow rules (AGENTS.md)', shouldRun('codex'), async () => {
        console.log(`${GREEN}[6e] Removing Codex workflow rules (${rulesScope} scope)...${NC}`);
        const globalAgentsMd = path.join(os.homedir(), '.codex', 'AGENTS.md');
        const projectAgentsMd = path.join(projectDir, 'AGENTS.md');
        let removed = false;
        for (const agentsMdPath of [globalAgentsMd, projectAgentsMd]) {
            if (existsSync(agentsMdPath)) {
                const content = await fs.readFile(agentsMdPath, 'utf8');
                const cleaned = content.replace(/\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g, '');
                if (cleaned !== content) {
                    if (cleaned.trim()) {
                        await fs.writeFile(agentsMdPath, cleaned, 'utf8');
                        console.log(`  Removed AgenFK block from ${agentsMdPath}`);
                    } else {
                        await fs.unlink(agentsMdPath);
                        console.log(`  Removed: ${agentsMdPath} (was AgenFK-only)`);
                    }
                    removed = true;
                }
            }
        }
        return removed;
    });

    // 6f. Cursor workflow rules (.mdc) — clean up from both scopes
    await step('Cursor workflow rules (.mdc)', shouldRun('cursor'), async () => {
        console.log(`${GREEN}[6f] Removing Cursor workflow rules (${rulesScope} scope)...${NC}`);
        const globalCursorMdc = path.join(getCursorRulesDir(), 'agenfk.mdc');
        const projectCursorMdc = path.join(projectDir, '.cursor', 'rules', 'agenfk.mdc');
        let removed = false;
        for (const mdcPath of [globalCursorMdc, projectCursorMdc]) {
            if (await rmIfExists(mdcPath)) {
                console.log(`  Removed: ${mdcPath}`);
                removed = true;
            }
        }
        return removed;
    });

    // 6g. Gemini CLI workflow rules (GEMINI.md) — clean up from both scopes
    await step('Gemini CLI workflow rules (GEMINI.md)', shouldRun('gemini'), async () => {
        console.log(`${GREEN}[6g] Removing Gemini CLI workflow rules (${rulesScope} scope)...${NC}`);
        const globalGeminiMd = path.join(os.homedir(), '.gemini', 'GEMINI.md');
        const projectGeminiMd = path.join(projectDir, 'GEMINI.md');
        let removed = false;
        for (const geminiMdPath of [globalGeminiMd, projectGeminiMd]) {
            if (existsSync(geminiMdPath)) {
                const content = await fs.readFile(geminiMdPath, 'utf8');
                const cleaned = content.replace(/\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g, '');
                if (cleaned !== content) {
                    if (cleaned.trim()) {
                        await fs.writeFile(geminiMdPath, cleaned, 'utf8');
                        console.log(`  Removed AgenFK block from ${geminiMdPath}`);
                    } else {
                        await fs.unlink(geminiMdPath);
                        console.log(`  Removed: ${geminiMdPath} (was AgenFK-only)`);
                    }
                    removed = true;
                }
            }
        }
        return removed;
    });

    // 8. CLAUDE.md workflow rules (clean up from active scope + opposite)
    await step('AgenFK rules in CLAUDE.md', shouldRun('claude'), async () => {
        console.log(`${GREEN}[8] Removing AgenFK rules from CLAUDE.md (${rulesScope} scope)...${NC}`);
        const globalClaudeMd = path.join(os.homedir(), '.claude', 'CLAUDE.md');
        const projectClaudeMd = path.join(projectDir, '.claude', 'CLAUDE.md');
        let removed = false;
        for (const mdPath of [globalClaudeMd, projectClaudeMd]) {
            if (existsSync(mdPath)) {
                const content = await fs.readFile(mdPath, 'utf8');
                const cleaned = content.replace(/\n?<!-- agenfk:start -->[\s\S]*?<!-- agenfk:end -->\n?/g, '');
                if (cleaned !== content) {
                    await fs.writeFile(mdPath, cleaned, 'utf8');
                    console.log(`  Removed AgenFK block from ${mdPath}`);
                    removed = true;
                }
            }
        }
        return removed;
    });

    if (rulesOnly) {
        finish(`${GREEN}Done. Workflow rules removed (${rulesScope}).${NC}`);
        return;
    }

    // 9. ~/.agenfk — #88 Bug 3 removed the whole directory, which took the
    // user's data with it (#214). By default only the runtime entries go;
    // --purge-data removes the directory as before.
    await step('~/.agenfk data dir', !onlyPlatform, async () => {
        const agenfkHome = path.join(os.homedir(), '.agenfk');
        if (purgeData) {
            console.log(`${GREEN}[9] Removing ~/.agenfk, data included (--purge-data)...${NC}`);
            const removed = await rmIfExists(agenfkHome);
            if (removed) console.log(`  Removed: ${agenfkHome}`);
            return removed;
        }
        console.log(`${GREEN}[9] Removing runtime files from ~/.agenfk (your data is kept)...${NC}`);
        let removed = false;
        const entries = existsSync(agenfkHome) ? await fs.readdir(agenfkHome) : [];
        for (const entry of entries.filter(isAgenfkHomeRuntimeEntry)) {
            removed = (await rmIfExists(path.join(agenfkHome, entry))) || removed;
        }
        if (existsSync(agenfkHome)) console.log(`  Kept: ${agenfkHome}`);
        return removed;
    });

    // 10. Pre/PostToolUse hooks in ~/.claude/settings.json — #88 Bug 2
    // Strip ALL hook variants from BOTH arrays (was: gatekeeper-only, PreToolUse-only).
    await step('Claude settings.json hooks', shouldRun('claude'), async () => {
        console.log(`${GREEN}[10] Removing Pre/PostToolUse hooks from ~/.claude/settings.json...${NC}`);
        const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
        const changed = await stripHooksFromJsonFile(settingsPath, ['hooks.PreToolUse', 'hooks.PostToolUse', 'hooks.SessionEnd', 'hooks.Stop']);
        if (changed) console.log(`  Removed AgenFK hooks from ${settingsPath}`);
        return changed;
    });

    // 10b. Codex PostToolUse hook (~/.codex/hooks.json) — #88 Bug 3
    await step('Codex hooks.json pr-hook', shouldRun('codex'), async () => {
        console.log(`${GREEN}[10b] Removing PostToolUse hook from ~/.codex/hooks.json...${NC}`);
        const codexHooksPath = path.join(os.homedir(), '.codex', 'hooks.json');
        // Strip both the valid nested location (CGLAB-12) and the legacy top-level
        // key that pre-fix installs wrote, so either schema on disk is cleaned.
        // GH-356: and the Airlock PreToolUse hook.
        let changed = await stripHooksFromJsonFile(codexHooksPath, ['hooks.PostToolUse', 'PostToolUse', 'hooks.PreToolUse']);
        // The legacy top-level `PostToolUse` key is itself invalid Codex schema and
        // crashes Codex on startup. If stripping the AgenFK entry emptied it (the
        // common case — our old installer was the only writer), remove the key
        // entirely; otherwise an uninstall would leave Codex still broken (CGLAB-12).
        if (existsSync(codexHooksPath)) {
            try {
                const cfg = JSON.parse(await fs.readFile(codexHooksPath, 'utf8'));
                if (Array.isArray(cfg.PostToolUse) && cfg.PostToolUse.length === 0) {
                    delete cfg.PostToolUse;
                    await fs.writeFile(codexHooksPath, JSON.stringify(cfg, null, 2), 'utf8');
                    changed = true;
                }
            } catch { /* unreadable / not JSON — leave it alone */ }
        }
        if (changed) console.log(`  Removed AgenFK hook from ${codexHooksPath}`);
        return changed;
    });

    // 10c. Gemini AfterTool hook (~/.gemini/settings.json) — #88 Bug 3
    await step('Gemini settings.json AfterTool hook', shouldRun('gemini'), async () => {
        console.log(`${GREEN}[10c] Removing AfterTool hook from ~/.gemini/settings.json...${NC}`);
        const geminiSettingsPath = path.join(os.homedir(), '.gemini', 'settings.json');
        const changed = await stripHooksFromJsonFile(geminiSettingsPath, ['hooks.AfterTool']);
        if (changed) console.log(`  Removed AgenFK hook from ${geminiSettingsPath}`);
        return changed;
    });

    // 10d. Cursor afterShellExecution hook (~/.cursor/hooks.json) — #88 Bug 3
    await step('Cursor hooks.json afterShellExecution', shouldRun('cursor'), async () => {
        console.log(`${GREEN}[10d] Removing afterShellExecution hook from ~/.cursor/hooks.json...${NC}`);
        const cursorHooksPath = path.join(os.homedir(), '.cursor', 'hooks.json');
        const changed = await stripHooksFromJsonFile(cursorHooksPath, ['afterShellExecution']);
        if (changed) console.log(`  Removed AgenFK hook from ${cursorHooksPath}`);
        return changed;
    });

    // 10e. Antigravity CLI (agy, GH-430/GH-451): the agenfk plugin (rules, skills, hooks), the
    // Airlock hook group in ~/.gemini/config/hooks.json, and the agenfk MCP server entry.
    await step('Antigravity CLI plugin, hooks and MCP', shouldRun('agy'), async () => {
        console.log(`${GREEN}[10e] Removing the Antigravity plugin, Airlock hook and MCP entry...${NC}`);
        const configDir = path.join(os.homedir(), '.gemini', 'config');
        let changed = await rmIfExists(path.join(configDir, 'plugins', 'agenfk-plugin'));
        for (const [file, drop] of [
            ['hooks.json', (cfg) => { if (!('agenfk-airlock' in cfg)) return false; delete cfg['agenfk-airlock']; return true; }],
            ['mcp_config.json', (cfg) => { if (!cfg.mcpServers?.agenfk) return false; delete cfg.mcpServers.agenfk; return true; }],
        ]) {
            const filePath = path.join(configDir, file);
            if (!existsSync(filePath)) continue;
            let cfg;
            try { cfg = JSON.parse(await fs.readFile(filePath, 'utf8')); } catch { continue; } // not ours to rewrite
            if (cfg && typeof cfg === 'object' && drop(cfg)) {
                await fs.writeFile(filePath, JSON.stringify(cfg, null, 2), 'utf8');
                console.log(`  Removed AgenFK entry from ${filePath}`);
                changed = true;
            }
        }
        return changed;
    });

    if (!onlyPlatform) {
        await step('~/.agenfk-system framework files', true, async () => {
            console.log("");
            console.log(`${RED}Removing ~/.agenfk-system...${NC}`);
            const systemDir = path.join(os.homedir(), '.agenfk-system');
            // Never enumerate through a link: readdir follows it, and the loop
            // below would delete inside its target (a developer's checkout).
            // Removing the link alone is what a whole-directory rm always did -
            // unless the board database is reached through it: unlinking would
            // leave config.json's dbPath dangling, and the next install would
            // open an empty board in a fresh directory there.
            let systemStat = null;
            try { systemStat = await fs.lstat(systemDir); } catch {}
            if (!systemStat) return false;
            if (systemStat.isSymbolicLink()) {
                const dbThroughLink = !purgeData && (
                    existsSync(path.join(systemDir, SYSTEM_DIR_DATA_ENTRY)) ||
                    (configuredDbPath && topLevelEntryWithin(systemDir, path.resolve(configuredDbPath), path) !== null));
                if (dbThroughLink) {
                    console.log(`  Kept the link ${systemDir}: your board database is reached through it. Its target was not touched.`);
                    return false;
                }
                await fs.unlink(systemDir);
                console.log(`  Removed the link ${systemDir}; its target was not touched`);
                return true;
            }
            // A default npx install keeps the board database in here (#214):
            // in .agenfk/, or wherever config.json's dbPath points. Remove the
            // framework around it; keep it unless --purge-data. Each candidate
            // is checked as written and as resolved, so a symlinked database
            // directory keeps its target too.
            const keep = new Set();
            if (!purgeData) {
                const realSystemDir = await fs.realpath(systemDir);
                for (const candidate of [path.join(systemDir, SYSTEM_DIR_DATA_ENTRY), configuredDbPath].filter(Boolean)) {
                    const literal = topLevelEntryWithin(systemDir, path.resolve(candidate), path);
                    if (literal && existsSync(path.join(systemDir, literal))) keep.add(literal);
                    let real = null;
                    try { real = await fs.realpath(candidate); } catch {}
                    const resolved = real && topLevelEntryWithin(realSystemDir, real, path);
                    if (resolved) keep.add(resolved);
                }
            }
            if (keep.size === 0) {
                const removed = await rmIfExists(systemDir);
                if (removed) console.log(`  Removed: ${systemDir}`);
                return removed;
            }
            // A database file kept at the top level keeps its SQLite sidecars:
            // in WAL mode the -wal file holds committed transactions.
            for (const entry of [...keep]) {
                for (const suffix of ['-wal', '-shm', '-journal']) keep.add(`${entry}${suffix}`);
            }
            for (const entry of await fs.readdir(systemDir)) {
                if (keep.has(entry)) continue;
                await fs.rm(path.join(systemDir, entry), { recursive: true, force: true });
            }
            console.log(`  Removed the framework files; kept your board database in ${[...keep].filter(e => existsSync(path.join(systemDir, e))).map(e => path.join(systemDir, e)).join(', ')}`);
            return true;
        });
        finish(`${GREEN}AgenFK uninstalled. Restart your AI editor to complete the removal.${NC}`);
    } else {
        finish(`${GREEN}Integration '${onlyPlatform}' uninstalled. Restart ${onlyPlatform} to complete the removal.${NC}`);
    }
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
