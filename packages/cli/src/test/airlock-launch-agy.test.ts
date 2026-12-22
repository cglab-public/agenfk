/**
 * GH-429: `agenfk airlock agy` launches Antigravity CLI inside Airlock with API-key
 * isolation (`GEMINI_API_KEY` / `GOOGLE_GENERATIVE_AI_API_KEY`), protected config mounts,
 * and custom `GOOGLE_GEMINI_BASE_URL` routing. Tested with a fake runtime.
 */
import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { Command } from 'commander';
import { runAirlockLaunch, type LaunchDeps } from '../airlock/launch';
import { registerAirlockCommands } from '../commands/airlock';
import type { SandboxCommand } from '../airlock/runtime';
import type { SandboxSpec } from '../airlock/spec';

const describePosix = process.platform === 'win32' ? describe.skip : describe;

const HOME = '/home/u';
const CWD = '/work/repo';
const HOOK = `node "${HOME}/.agenfk/bin/agenfk-airlock-hook.mjs"`;
const AGY_SETTINGS = path.join(HOME, '.gemini', 'antigravity-cli', 'settings.json');
const AGY_HOOKS = path.join(HOME, '.gemini', 'config', 'hooks.json');

function deps(over: Partial<LaunchDeps> = {}, files: Record<string, unknown> = {}): LaunchDeps & { warnings: string[] } {
  const warnings: string[] = [];
  const launched = { pid: 99, kill: vi.fn(() => true), exited: Promise.resolve({ code: 0, signal: null }) };
  return {
    fetchPolicy: vi.fn(async () => ({
      effective: { mode: 'enforce', hosts: { allow: ['api.github.com'], deny: [] } },
      source: 'local',
      revision: 3,
      capabilities: ['sandboxed-commands', 'machine-image'],
    })),
    runtime: {
      id: 'fake',
      check: vi.fn(async () => ({ ok: true as const, warnings: [] })),
      launch: vi.fn(async (_spec: SandboxSpec, _cmd: SandboxCommand) => launched),
      dispose: vi.fn(async () => undefined),
    },
    reportToken: () => 'airlock-report-token-0123456789abcdef',
    startRelay: vi.fn(async () => ({ host: '127.0.0.1', port: 47001, close: vi.fn(async () => undefined) })),
    env: {},
    home: HOME,
    cwd: CWD,
    tmpDir: '/tmp/t',
    apiUrl: 'http://localhost:3123',
    readJson: (p: string) => (p in files && typeof files[p] !== 'string' ? files[p] : null),
    readText: (p: string) => (typeof files[p] === 'string' ? files[p] as string : null),
    exists: (p: string) => p in files,
    runtimePackageDir: '/home/u/.agenfk/smolvm/1.32.4',
    installDirs: ['/home/u/.agenfk-system'],
    log: vi.fn(),
    warn: (m: string) => { warnings.push(m); },
    onSignal: vi.fn(() => () => undefined),
    listDir: () => [],
    realpath: (p: string) => p,
    isDirectory: () => false,
    platform: 'linux',
    ensurePrivateDir: vi.fn(),
    agenfkVersion: () => '2.1.0-test.1',
    ...over,
    warnings,
  } as LaunchDeps & { warnings: string[] };
}

const specOf = (d: LaunchDeps): SandboxSpec => (d.runtime.launch as any).mock.calls[0][0];
const cmdOf = (d: LaunchDeps): SandboxCommand => (d.runtime.launch as any).mock.calls[0][1];

describePosix('agenfk airlock agy (GH-429)', () => {
  it('launches agy with masked GEMINI_API_KEY, default google inference host, state dir, and --settings {"modelProvider":"gemini"}', async () => {
    const d = deps({ env: { GEMINI_API_KEY: 'AIza-real-secret' } });
    expect(await runAirlockLaunch('agy', ['--model', 'gemini-2.5-pro', '-p', 'hi'], { keyEnv: [] }, d)).toBe(0);
    expect(cmdOf(d)).toEqual({
      file: 'agy',
      args: ['--settings', '{"modelProvider":"gemini"}', '--model', 'gemini-2.5-pro', '-p', 'hi'],
      cwd: CWD,
    });
    const spec = specOf(d);
    expect(spec.env).toMatchObject({
      AGENFK_AIRLOCK_SANDBOX: 'agy',
      AGENFK_AIRLOCK_MODEL: 'google/gemini-2.5-pro',
    });
    expect(spec.network.allow).toEqual(expect.arrayContaining(['generativelanguage.googleapis.com', 'api.github.com']));
    expect(spec.maskedEnv).toEqual([{ name: 'GEMINI_API_KEY', injectHosts: ['generativelanguage.googleapis.com'] }]);
    expect(spec.filesystem.allowWrite).toContain('/home/u/.gemini/antigravity-cli');
    expect(spec.filesystem.allowWrite).toContain('/home/u/.gemini/config');
    expect(spec.filesystem.denyWrite).toEqual(expect.arrayContaining([
      '/home/u/.gemini/config/hooks.json',
      '/home/u/.gemini/config/plugins',
      '/home/u/.gemini/config/skills',
      '/home/u/.gemini/config/mcp_config.json',
    ]));
    expect(JSON.stringify(spec)).not.toContain('AIza-real-secret');
  });

  it('masks GOOGLE_GENERATIVE_AI_API_KEY too and injects --settings {"modelProvider":"gemini"}', async () => {
    const d = deps({ env: { GOOGLE_GENERATIVE_AI_API_KEY: 'AIza-alt-secret' } });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, d);
    expect(specOf(d).maskedEnv).toEqual([{ name: 'GOOGLE_GENERATIVE_AI_API_KEY', injectHosts: ['generativelanguage.googleapis.com'] }]);
    expect(cmdOf(d).args).toEqual(['--settings', '{"modelProvider":"gemini"}']);
  });

  it('resolves model from --model, then ~/.gemini/antigravity-cli/settings.json (model / defaultModel), or defaults to google/', async () => {
    const fromFlag = deps({ env: { GEMINI_API_KEY: 'k' } }, { [AGY_SETTINGS]: { model: 'gemini-2.5-flash' } });
    await runAirlockLaunch('agy', ['--model=gemini-2.5-pro'], { keyEnv: [] }, fromFlag);
    expect(specOf(fromFlag).env.AGENFK_AIRLOCK_MODEL).toBe('google/gemini-2.5-pro');

    const fromSettings = deps({ env: { GEMINI_API_KEY: 'k' } }, { [AGY_SETTINGS]: { model: 'gemini-2.5-flash' } });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, fromSettings);
    expect(specOf(fromSettings).env.AGENFK_AIRLOCK_MODEL).toBe('google/gemini-2.5-flash');

    const fromDefaultModel = deps({ env: { GEMINI_API_KEY: 'k' } }, { [AGY_SETTINGS]: { defaultModel: 'gemini-3-pro' } });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, fromDefaultModel);
    expect(specOf(fromDefaultModel).env.AGENFK_AIRLOCK_MODEL).toBe('google/gemini-3-pro');

    const none = deps({ env: { GEMINI_API_KEY: 'k' } });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, none);
    expect(specOf(none).env.AGENFK_AIRLOCK_MODEL).toBe('google/');
  });

  describe('--settings modelProvider injection', () => {
    it('merges modelProvider:"gemini" into inline JSON --settings when absent (--settings <json> and --settings=<json>)', async () => {
      const spaceForm = deps({ env: { GEMINI_API_KEY: 'k' } });
      await runAirlockLaunch('agy', ['--settings', '{"theme":"dark"}', '-p', 'hi'], { keyEnv: [] }, spaceForm);
      expect(cmdOf(spaceForm).args[0]).toBe('--settings');
      expect(JSON.parse(cmdOf(spaceForm).args[1])).toEqual({ theme: 'dark', modelProvider: 'gemini' });
      expect(cmdOf(spaceForm).args.slice(2)).toEqual(['-p', 'hi']);

      const eqForm = deps({ env: { GEMINI_API_KEY: 'k' } });
      await runAirlockLaunch('agy', ['--settings={"theme":"dark"}', '-p', 'hi'], { keyEnv: [] }, eqForm);
      expect(cmdOf(eqForm).args[0].startsWith('--settings=')).toBe(true);
      expect(JSON.parse(cmdOf(eqForm).args[0].slice('--settings='.length))).toEqual({ theme: 'dark', modelProvider: 'gemini' });
      expect(cmdOf(eqForm).args.slice(1)).toEqual(['-p', 'hi']);
    });

    it('leaves --settings untouched when user already specified modelProvider', async () => {
      const spaceForm = deps({ env: { GEMINI_API_KEY: 'k' } });
      await runAirlockLaunch('agy', ['--settings', '{"modelProvider":"vertex"}'], { keyEnv: [] }, spaceForm);
      expect(cmdOf(spaceForm).args).toEqual(['--settings', '{"modelProvider":"vertex"}']);

      const eqForm = deps({ env: { GEMINI_API_KEY: 'k' } });
      await runAirlockLaunch('agy', ['--settings={"modelProvider":"vertex"}'], { keyEnv: [] }, eqForm);
      expect(cmdOf(eqForm).args).toEqual(['--settings={"modelProvider":"vertex"}']);
    });

    it('prepends default --settings when user passed a non-JSON --settings path', async () => {
      const d = deps({ env: { GEMINI_API_KEY: 'k' } });
      await runAirlockLaunch('agy', ['--settings', '/path/to/custom.json'], { keyEnv: [] }, d);
      expect(cmdOf(d).args).toEqual(['--settings', '{"modelProvider":"gemini"}', '--settings', '/path/to/custom.json']);
    });

    it('does not inject --settings when no Gemini API key is set', async () => {
      const d = deps();
      await runAirlockLaunch('agy', ['-p', 'hi'], { keyEnv: [] }, d);
      expect(cmdOf(d).args).toEqual(['-p', 'hi']);
      expect(specOf(d).maskedEnv).toEqual([]);
    });
  });

  describe('GOOGLE_GEMINI_BASE_URL', () => {
    it('routes inference host to custom HTTPS endpoint, masks key for that host only, and passes GOOGLE_GEMINI_BASE_URL in spec.env', async () => {
      const d = deps({
        env: {
          GOOGLE_GEMINI_BASE_URL: 'https://gw.example.com/gemini',
          GEMINI_API_KEY: 'AIza-gw-real',
        },
      });
      await runAirlockLaunch('agy', [], { keyEnv: [] }, d);
      const spec = specOf(d);
      expect(spec.network.allow).toContain('gw.example.com');
      expect(spec.network.allow).not.toContain('generativelanguage.googleapis.com');
      expect(spec.maskedEnv).toEqual([{ name: 'GEMINI_API_KEY', injectHosts: ['gw.example.com'] }]);
      expect(spec.env.GOOGLE_GEMINI_BASE_URL).toBe('https://gw.example.com/gemini');
      expect(JSON.stringify(spec.env)).not.toContain('AIza-gw-real');
    });

    it('refuses launch when custom GOOGLE_GEMINI_BASE_URL host is denied by policy', async () => {
      const d = deps({
        fetchPolicy: vi.fn(async () => ({
          effective: { mode: 'enforce', hosts: { allow: [], deny: ['blocked.example.com'] } },
          source: 'local',
          revision: 3,
          capabilities: ['sandboxed-commands', 'machine-image'],
        })),
        env: {
          GOOGLE_GEMINI_BASE_URL: 'https://blocked.example.com/v1',
          GEMINI_API_KEY: 'k',
        },
      });
      await expect(runAirlockLaunch('agy', [], { keyEnv: [] }, d)).rejects.toThrow(/denied by the Airlock policy/);
      expect(d.runtime.launch).not.toHaveBeenCalled();
    });

    it('warns and leaves key unmasked (plainEnv) when GOOGLE_GEMINI_BASE_URL is plain http', async () => {
      const d = deps({
        env: {
          GOOGLE_GEMINI_BASE_URL: 'http://gw.example.com:8080/gemini',
          GEMINI_API_KEY: 'k',
        },
      });
      await runAirlockLaunch('agy', [], { keyEnv: [] }, d);
      const spec = specOf(d);
      expect(spec.maskedEnv).toEqual([]);
      expect(spec.plainEnv).toEqual(['GEMINI_API_KEY']);
      expect(d.warnings.join('\n')).toMatch(/plain http/i);
    });
  });

  it('warns when ~/.gemini/config/hooks.json has no agenfk-airlock-hook, and stays quiet when present', async () => {
    const without = deps({ env: { GEMINI_API_KEY: 'k' } });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, without);
    expect(without.warnings.join('\n')).toMatch(/hooks\.json[\s\S]*agenfk upgrade/);

    const withHook = deps({ env: { GEMINI_API_KEY: 'k' } }, {
      [AGY_HOOKS]: { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: HOOK }] }] } },
    });
    await runAirlockLaunch('agy', [], { keyEnv: [] }, withHook);
    expect(withHook.warnings.join('\n')).not.toMatch(/hooks\.json/);
  });

  it('rejects --login for agy (agy uses API-key masking)', async () => {
    for (const login of ['mount', 'host-held'] as const) {
      const d = deps({ env: { GEMINI_API_KEY: 'k' } });
      await expect(runAirlockLaunch('agy', [], { keyEnv: [], login }, d)).rejects.toThrow(/--login/);
      expect(d.runtime.launch).not.toHaveBeenCalled();
    }
  });
});

describe('agenfk airlock agy (command wiring, GH-429)', () => {
  it('registers agy and forwards every argument after its name verbatim', async () => {
    const launch = vi.fn(async () => 0);
    const program = new Command();
    program.exitOverride();
    registerAirlockCommands(program, { launch, exit: vi.fn() });
    const args = ['--help', '--model', 'gemini-2.5-pro', '--', '-p', 'a -- b'];
    await program.parseAsync(['node', 'agenfk', 'airlock', 'agy', ...args]);
    expect(launch).toHaveBeenCalledWith('agy', args, { keyEnv: [] });
  });
});
