/**
 * GH-451: Antigravity CLI (agy) gets the same workflow integration as the other clients, CLI-first.
 *
 * agy loads global customizations from ~/.gemini/config/. A plugin there
 * (plugins/<name>/{plugin.json, rules/AGENTS.md, hooks.json}) brings its rules into context and
 * runs its hooks - each verified against agy 1.5.30. agy also reads ~/.agents/skills, where every
 * install already writes the skills. Only
 * rules/AGENTS.md loads from rules/, and it is capped at 24,000 bytes, so the command reference
 * ships beside it for the agent to read on demand.
 *
 * Before this, agy got only the Airlock hook (GH-430). Machines that ran the integration removed
 * in 1.0.3 still carry its MCP-first plugin and an `agenfk` MCP server entry: the install replaces
 * the one and drops the other unless --with-mcp.
 *
 * Runs the real installer and uninstaller into a throwaway HOME.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { runInstall, runUninstall, cleanupHome, makeHome, REPO_ROOT } from './helpers/runInstaller';
// @ts-ignore — plain ESM helper with no type declarations
import { buildAgyPluginHooks, buildAgyRules, AGY_RULES_MAX_BYTES } from '../../../../scripts/install-helpers.mjs';

const homes: string[] = [];
afterAll(() => { for (const h of homes) cleanupHome(h); });

const GEMINI_RULES = fs.readFileSync(path.join(REPO_ROOT, 'geminirules', 'GEMINI.md'), 'utf8');
const commandsOf = (cfg: any, name: string, event: string) =>
  (cfg[name]?.[event] ?? []).flatMap((g: any) => (g.hooks ?? [g]).map((h: any) => h.command));

describe('GH-451 buildAgyPluginHooks', () => {
  const bin = '/h/.agenfk/bin';
  const cfg = buildAgyPluginHooks(bin);
  const cmd = (script: string) => `node "${path.join(bin, script)}" --client agy`;

  it('gates every agy edit tool with the gatekeeper', () => {
    const [group] = cfg['agenfk-gatekeeper'].PreToolUse;
    expect(group.hooks).toEqual([{ type: 'command', command: cmd('agenfk-gatekeeper.mjs') }]);
    const matcher = new RegExp(`^(?:${group.matcher})$`);
    for (const tool of ['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']) {
      expect(matcher.test(tool), tool).toBe(true);
    }
    expect(matcher.test('run_command')).toBe(false);
    expect(matcher.test('read_file')).toBe(false);
  });

  it('runs the enforcer on the shell and file-reading tools', () => {
    const [group] = cfg['agenfk-mcp-enforcer'].PreToolUse;
    expect(group.hooks).toEqual([{ type: 'command', command: cmd('agenfk-mcp-enforcer.mjs') }]);
    const matcher = new RegExp(`^(?:${group.matcher})$`);
    for (const tool of ['run_command', 'read_file', 'view_file']) expect(matcher.test(tool), tool).toBe(true);
    expect(matcher.test('write_file')).toBe(false);
  });

  it('runs the PR hook after shell commands and before each model call, which is where agy can add context', () => {
    expect(cfg['agenfk-pr-hook'].PostToolUse).toEqual([
      { matcher: 'run_command', hooks: [{ type: 'command', command: cmd('agenfk-pr-hook.mjs') }] },
    ]);
    // PreInvocation is a flat list of handlers, not matcher groups.
    expect(cfg['agenfk-pr-hook'].PreInvocation).toEqual([{ type: 'command', command: cmd('agenfk-pr-hook.mjs') }]);
  });
});

describe('GH-451 buildAgyRules', () => {
  const { rules, reference } = buildAgyRules(GEMINI_RULES, '/h/plugins/agenfk-plugin/reference.md');

  it('fits the shipped rules under agy\'s per-file cap', () => {
    expect(AGY_RULES_MAX_BYTES).toBe(24000);
    expect(Buffer.byteLength(rules, 'utf8')).toBeLessThanOrEqual(AGY_RULES_MAX_BYTES);
  });

  it('is CLI-first and says the rules are enforced by hooks, not that agy has none', () => {
    expect(rules).toContain('CLI-only by default');
    expect(rules).not.toMatch(/does not support PreToolUse hooks/);
    expect(rules).toMatch(/Antigravity/);
    expect(rules).toMatch(/hooks/i);
  });

  it('keeps the workflow sections inline and moves the command reference beside them', () => {
    expect(rules).toContain('### Clean Start');
    expect(rules).toContain('### STRICTLY FORBIDDEN shortcuts');
    expect(rules).not.toContain('### Command Reference');
    expect(reference).toContain('### Command Reference');
    expect(reference).toContain('### Optional: MCP mode');
    expect(rules).toContain('/h/plugins/agenfk-plugin/reference.md');
  });

  it('loses no text: rules and reference together carry every section of the source', () => {
    for (const heading of GEMINI_RULES.split('\n').filter((l) => l.startsWith('### '))) {
      expect(rules.includes(heading) || reference.includes(heading), heading).toBe(true);
    }
  });
});

describe('GH-451 installer: --only=agy', () => {
  function agyHome(label: string) {
    const home = makeHome(label);
    homes.push(home);
    const config = path.join(home, '.gemini', 'config');
    // What the pre-1.0.3 integration left behind, and a user's own MCP server and hook.
    const stale = path.join(config, 'plugins', 'agenfk-plugin', 'skills', 'agenfk-release');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'SKILL.md'), '---\nname: agenfk-release\n---\nstale');
    fs.writeFileSync(path.join(config, 'mcp_config.json'), JSON.stringify({
      mcpServers: { agenfk: { command: 'node', args: ['/old/server.js'] }, runpod: { command: 'runpod-mcp' } },
    }));
    fs.writeFileSync(path.join(config, 'hooks.json'), JSON.stringify({
      'user-hook': { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo mine' }] }] },
    }));
    return { home, config, plugin: path.join(config, 'plugins', 'agenfk-plugin') };
  }

  it('installs the plugin (rules, reference, hooks; skills come from ~/.agents/skills), drops the stale MCP entry and keeps the user\'s', () => {
    const { home, config, plugin } = agyHome('agenfk-agy-plugin');
    const r = runInstall(['--only=agy'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);

    expect(JSON.parse(fs.readFileSync(path.join(plugin, 'plugin.json'), 'utf8')).name).toBe('agenfk-plugin');

    const expected = buildAgyRules(GEMINI_RULES, path.join(plugin, 'reference.md'));
    expect(fs.readFileSync(path.join(plugin, 'rules', 'AGENTS.md'), 'utf8')).toBe(expected.rules);
    expect(fs.readFileSync(path.join(plugin, 'reference.md'), 'utf8')).toBe(expected.reference);

    // agy reads skills from ~/.agents/skills (step 8e) as well as from plugins, so the plugin ships
    // none - a second copy lists every skill twice. The stale pre-1.0.3 skills are gone with it.
    expect(fs.existsSync(path.join(plugin, 'skills'))).toBe(false);
    const skill = fs.readFileSync(path.join(home, '.agents', 'skills', 'agenfk', 'SKILL.md'), 'utf8');
    expect(skill).toMatch(/^---[\s\S]*name: agenfk\b/);

    const bin = path.join(home, '.agenfk', 'bin');
    const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks.json'), 'utf8'));
    expect(hooks).toEqual(buildAgyPluginHooks(bin));
    for (const script of ['agenfk-gatekeeper.mjs', 'agenfk-mcp-enforcer.mjs', 'agenfk-pr-hook.mjs']) {
      expect(fs.existsSync(path.join(bin, script)), script).toBe(true);
    }

    const mcp = JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf8'));
    expect(mcp.mcpServers.agenfk).toBeUndefined();
    expect(mcp.mcpServers.runpod).toEqual({ command: 'runpod-mcp' });

    const global = JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'));
    expect(global['user-hook']).toBeDefined();
    expect(commandsOf(global, 'agenfk-airlock', 'PreToolUse')).toHaveLength(1);
  }, 180_000);

  it('registers the agenfk MCP server for agy with --with-mcp', () => {
    const { home, config } = agyHome('agenfk-agy-mcp');
    const r = runInstall(['--only=agy', '--with-mcp'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const mcp = JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf8'));
    expect(mcp.mcpServers.agenfk.command).toBe('node');
    expect(mcp.mcpServers.agenfk.args[0]).toMatch(/packages[/\\]server[/\\]dist[/\\]index\.js$/);
    expect(mcp.mcpServers.runpod).toEqual({ command: 'runpod-mcp' });
  }, 180_000);

  it('does nothing for agy on a machine without it', () => {
    const home = makeHome('agenfk-agy-absent');
    homes.push(home);
    const r = runInstall(['--only=agy'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', 'agenfk-plugin'))).toBe(false);
  }, 180_000);

  it('uninstall removes the plugin, the Airlock hook and the MCP entry, and keeps the user\'s', () => {
    const { home, config, plugin } = agyHome('agenfk-agy-uninstall');
    expect(runInstall(['--only=agy', '--with-mcp'], home).status).toBe(0);
    const u = runUninstall(['-y', '--only=agy'], home);
    expect(u.status, u.stdout + u.stderr).toBe(0);

    expect(fs.existsSync(plugin)).toBe(false);
    const mcp = JSON.parse(fs.readFileSync(path.join(config, 'mcp_config.json'), 'utf8'));
    expect(mcp.mcpServers.agenfk).toBeUndefined();
    expect(mcp.mcpServers.runpod).toEqual({ command: 'runpod-mcp' });
    const global = JSON.parse(fs.readFileSync(path.join(config, 'hooks.json'), 'utf8'));
    expect(global['agenfk-airlock']).toBeUndefined();
    expect(global['user-hook']).toBeDefined();
  }, 180_000);
});
