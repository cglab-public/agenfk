/**
 * GH-294 T4: the installer ships the Airlock adapters. The shared
 * agenfk-airlock.mjs goes to ~/.agenfk/bin on every run (pi spawns it and the
 * OpenCode plugin imports it from there, so a targeted --only install needs it
 * too), and the OpenCode plugin goes to ~/.config/opencode/plugins.
 *
 * Runs the real installer into a throwaway HOME (helpers/runInstaller).
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { runInstall, cleanupHome, makeHome, REPO_ROOT } from './helpers/runInstaller';
// @ts-ignore — plain ESM helper with no type declarations
import { buildAgyHooksConfig } from '../../../../scripts/install-helpers.mjs';

const homes: string[] = [];
afterAll(() => { for (const h of homes) cleanupHome(h); });

const source = (name: string) => fs.readFileSync(path.join(REPO_ROOT, 'bin', name), 'utf8');

describe('GH-294 T4 - the installer ships the Airlock adapters', () => {
  it('agenfk-airlock.mjs copied on --only=pi', () => {
    const home = makeHome('agenfk-airlock-pi');
    homes.push(home);
    const r = runInstall(['--only=pi'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const installed = path.join(home, '.agenfk', 'bin', 'agenfk-airlock.mjs');
    expect(fs.existsSync(installed)).toBe(true);
    expect(fs.readFileSync(installed, 'utf8')).toBe(source('agenfk-airlock.mjs'));
    // It imports the port discovery from its sibling, which must be there too.
    expect(fs.existsSync(path.join(home, '.agenfk', 'bin', 'agenfk-gatekeeper.mjs'))).toBe(true);
  }, 180_000);

  it('opencode airlock plugin installed', () => {
    const home = makeHome('agenfk-airlock-opencode');
    homes.push(home);
    // OpenCode is "present" when its config dir exists.
    fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
    const r = runInstall(['--only=opencode'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const plugin = path.join(home, '.config', 'opencode', 'plugins', 'agenfk-airlock.mjs');
    expect(fs.existsSync(plugin)).toBe(true);
    expect(fs.readFileSync(plugin, 'utf8')).toBe(source('agenfk-airlock-opencode.mjs'));
    expect(fs.existsSync(path.join(home, '.agenfk', 'bin', 'agenfk-airlock.mjs'))).toBe(true);
  }, 180_000);

  // GH-356: Codex takes hooks only from hooks.json, so the Airlock hook is registered there, by a path
  // that is the same inside the machine. It does nothing outside the sandbox.
  it('codex: the Airlock hook is installed to ~/.agenfk/bin and registered as a PreToolUse hook', () => {
    const home = makeHome('agenfk-airlock-codex');
    homes.push(home);
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const r = runInstall(['--only=codex'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const script = path.join(home, '.agenfk', 'bin', 'agenfk-airlock-hook.mjs');
    expect(fs.readFileSync(script, 'utf8')).toBe(source('agenfk-airlock-hook.mjs'));
    const hooks = JSON.parse(fs.readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
    expect(hooks.hooks.PreToolUse.flatMap((e: any) => e.hooks.map((h: any) => h.command))).toContain(`node "${script}"`);
  }, 180_000);

  it('claude: its settings get no Airlock hook (the launcher gives it to a sandboxed claude)', () => {
    const home = makeHome('agenfk-airlock-claude');
    homes.push(home);
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const r = runInstall(['--only=claude'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const settings = fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8');
    expect(settings).not.toContain('agenfk-airlock-hook');
    expect(fs.existsSync(path.join(home, '.agenfk', 'bin', 'agenfk-airlock-hook.mjs'))).toBe(true);
  }, 180_000);

  // GH-430: Antigravity CLI (agy) reads named hook groups from ~/.gemini/config/hooks.json.
  it('agy: the Airlock hook is installed to ~/.agenfk/bin and registered under "agenfk-airlock" without clobbering existing hooks', () => {
    const home = makeHome('agenfk-airlock-agy');
    homes.push(home);
    const configDir = path.join(home, '.gemini', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    const hooksPath = path.join(configDir, 'hooks.json');
    const existing = {
      'user-custom-hook': {
        PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
      },
    };
    fs.writeFileSync(hooksPath, JSON.stringify(existing, null, 2));

    const r = runInstall(['--only=agy'], home);
    expect(r.status, r.stdout + r.stderr).toBe(0);

    const script = path.join(home, '.agenfk', 'bin', 'agenfk-airlock-hook.mjs');
    expect(fs.readFileSync(script, 'utf8')).toBe(source('agenfk-airlock-hook.mjs'));

    const expectedCmd = `node "${script}" --client agy`;
    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    expect(hooks['user-custom-hook']).toEqual(existing['user-custom-hook']);
    expect(hooks['agenfk-airlock']).toEqual({
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: expectedCmd }],
        },
      ],
    });

    // Re-install is idempotent and preserves existing user hooks.
    const r2 = runInstall(['--only=agy'], home);
    expect(r2.status, r2.stdout + r2.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(hooksPath, 'utf8'))).toEqual(hooks);
  }, 180_000);
});

describe('GH-430 — buildAgyHooksConfig', () => {
  const CMD = 'node "/h/.agenfk/bin/agenfk-airlock-hook.mjs" --client agy';

  it('registers agenfk-airlock PreToolUse with wildcard matcher', () => {
    const cfg = buildAgyHooksConfig({}, CMD);
    expect(cfg).toEqual({
      'agenfk-airlock': {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [{ type: 'command', command: CMD }],
          },
        ],
      },
    });
  });

  it('preserves existing named keys and user hooks and is idempotent on re-install', () => {
    const existing = {
      'my-audit': {
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '/usr/local/bin/audit' }] }],
      },
      'post-notify': {
        PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: '/usr/local/bin/notify' }] }],
      },
    };
    const once = buildAgyHooksConfig(existing, CMD);
    const twice = buildAgyHooksConfig(once, CMD);
    expect(twice['my-audit']).toEqual(existing['my-audit']);
    expect(twice['post-notify']).toEqual(existing['post-notify']);
    expect(twice['agenfk-airlock'].PreToolUse).toHaveLength(1);
    expect(twice['agenfk-airlock'].PreToolUse[0].hooks).toEqual([{ type: 'command', command: CMD }]);
    // Does not mutate input object
    expect(existing).not.toHaveProperty('agenfk-airlock');
  });

  it('handles null/invalid existing config safely', () => {
    expect(buildAgyHooksConfig(null, CMD)['agenfk-airlock'].PreToolUse).toHaveLength(1);
    expect(buildAgyHooksConfig([], CMD)['agenfk-airlock'].PreToolUse).toHaveLength(1);
  });
});
