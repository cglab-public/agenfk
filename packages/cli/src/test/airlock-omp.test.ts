/** GH-455: omp (Oh My Pi) in Airlock. Launched with a fake runtime, as airlock-launch.test.ts does for pi. */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import path from 'path';
import { runAirlockLaunch, type LaunchDeps } from '../airlock/launch';
import { runDatasetImport } from '../airlock/datasetImport';
import { runLearnImport } from '../airlock/learnImport';
import type { AirlockRuntime, SandboxCommand, SandboxExit } from '../airlock/runtime';
import type { SandboxSpec } from '../airlock/spec';

const describePosix = process.platform === 'win32' ? describe.skip : describe;
const HOME = '/home/u';
const CWD = '/work/repo';
const AGENT = '/home/u/.omp/agent';

function fakeRuntime(exit: SandboxExit = { code: 0, signal: null }, check: Awaited<ReturnType<AirlockRuntime['check']>> = { ok: true, warnings: [] }) {
  const launched = { pid: 99, kill: vi.fn(() => true), exited: Promise.resolve(exit) };
  const runtime = {
    id: 'fake',
    check: vi.fn(async () => check),
    launch: vi.fn(async (_spec: SandboxSpec, _cmd: SandboxCommand) => launched),
    dispose: vi.fn(async () => undefined),
  };
  return { runtime, launched };
}
function deps(over: Partial<LaunchDeps> = {}, files: Record<string, unknown> = {}): LaunchDeps & { warnings: string[] } {
  const warnings: string[] = [];
  const { runtime } = fakeRuntime();
  return {
    fetchPolicy: vi.fn(async () => ({ effective: { mode: 'enforce', hosts: { allow: ['api.github.com'], deny: [] } }, source: 'local', revision: 3, capabilities: ['sandboxed-commands', 'machine-image'] })),
    runtime,
    // enforce launches need it to mark the sandbox's requests to the server (SX-1)
    reportToken: () => 'airlock-report-token-0123456789abcdef',
    startRelay: vi.fn(async () => ({ host: '127.0.0.1', port: 47001, close: vi.fn(async () => undefined) })),
    env: { OPENAI_API_KEY: 'sk-real' },
    home: HOME,
    cwd: CWD,
    tmpDir: '/tmp/t',
    apiUrl: 'http://localhost:3123',
    readJson: (p: string) => (p in files ? files[p] : null),
    exists: (p: string) => p in files,
    runtimePackageDir: '/home/u/.agenfk/smolvm/1.32.4',
    installDirs: ['/home/u/.agenfk-system'],
    log: vi.fn(),
    warn: (m: string) => { warnings.push(m); },
    onSignal: vi.fn(() => () => undefined),
    listDir: () => [],
    realpath: (p: string) => p,
    isDirectory: () => false,
    platform: 'darwin',
    ensurePrivateDir: vi.fn(),
    agenfkVersion: () => '2.1.0-test.1',
    ...over,
    warnings,
  } as LaunchDeps & { warnings: string[] };
}

const specOf = (d: LaunchDeps): SandboxSpec => (d.runtime.launch as any).mock.calls[0][0];
const cmdOf = (d: LaunchDeps): SandboxCommand => (d.runtime.launch as any).mock.calls[0][1];
const yaml = (files: Record<string, string>, over: Partial<LaunchDeps> = {}) => deps({ readText: (p: string) => files[p] ?? null, ...over });
const launch = (d: LaunchDeps, args: string[] = []) => runAirlockLaunch('omp', args, { keyEnv: [] }, d);

describePosix('agenfk airlock omp', () => {
  it('launches omp under the policy, its key masked, with nothing of its folder but the sessions', async () => {
    const d = deps();
    expect(await launch(d, ['--model', 'openai/gpt-5', '-p', 'hi'])).toBe(0);
    const spec = specOf(d);
    expect(cmdOf(d)).toEqual({ file: 'omp', args: ['--model', 'openai/gpt-5', '-p', 'hi'], cwd: CWD });
    expect(spec.env.AGENFK_AIRLOCK_SANDBOX).toBe('omp');
    expect(spec.network.allow).toContain('api.openai.com');
    expect(spec.maskedEnv).toEqual([{ name: 'OPENAI_API_KEY', injectHosts: ['api.openai.com'] }]);
    expect(spec.filesystem.allowWrite.filter((p) => p.includes('.omp'))).toEqual([`${AGENT}/sessions`]);
    expect(spec.ompConfig).toEqual({ root: '/home/u/.omp', agentDir: AGENT });
  });

  it('makes the sessions folder on a machine where omp has not run, so it can be shared', async () => {
    const d = deps();
    await launch(d, ['--model', 'openai/x']);
    expect((d.ensurePrivateDir as any).mock.calls.flat()).toContain(`${AGENT}/sessions`);
    const had = deps({ exists: (p) => p === `${AGENT}/sessions` });
    await launch(had, ['--model', 'openai/x']);
    expect((had.ensurePrivateDir as any).mock.calls.flat()).not.toContain(`${AGENT}/sessions`);
  });

  it('takes the model from config.yml, and the endpoint and key variable from models.yml', async () => {
    for (const role of ['spark/GLM', '"spark/GLM:high"', 'spark/GLM, openai/x', '"@smol"']) {
      const d = yaml({
        [`${AGENT}/config.yml`]: `modelRoles:\n  default: ${role}\n  smol: spark/GLM\n`,
        [`${AGENT}/models.yml`]: 'providers:\n  spark:\n    baseUrl: https://spark.example.com/v1\n    apiKey: SPARK_KEY\n',
      }, { env: { SPARK_KEY: 'real' } });
      await launch(d);
      expect(specOf(d).network.allow, role).toContain('spark.example.com');
      expect(specOf(d).maskedEnv).toEqual([{ name: 'SPARK_KEY', injectHosts: ['spark.example.com'] }]);
      expect(specOf(d).env.AGENFK_AIRLOCK_MODEL).toBe('spark/GLM');
    }
  });

  it('follows the project\'s own model roles, which win over the person\'s', async () => {
    const d = yaml({ [`${AGENT}/config.yml`]: 'modelRoles: {default: openai/x, smol: openai/y}\n', [`${CWD}/.omp/config.yml`]: 'modelRoles: {default: anthropic/claude}\n' }, { env: { ANTHROPIC_API_KEY: 'k' } });
    await launch(d);
    expect(specOf(d).network.allow).toContain('api.anthropic.com');
    expect(specOf(d).maskedEnv).toEqual([{ name: 'ANTHROPIC_API_KEY', injectHosts: ['api.anthropic.com'] }]);
  });

  it('reads models.yaml, a model\'s own endpoint, and a built-in provider given only a key', async () => {
    const own = yaml({ [`${AGENT}/models.yaml`]: 'providers:\n  spark:\n    baseUrl: https://spark.example.com/v1\n    apiKey: SPARK_KEY\n    models:\n      - id: GLM\n        baseUrl: https://glm.example.com/v1\n' }, { env: { SPARK_KEY: 'real' } });
    await launch(own, ['--model', 'spark/GLM']);
    expect(specOf(own).maskedEnv).toEqual([{ name: 'SPARK_KEY', injectHosts: ['glm.example.com'] }]);
    const keyOnly = yaml({ [`${AGENT}/models.yml`]: 'providers:\n  openai:\n    apiKey: WORK_OPENAI_KEY\n' }, { env: { WORK_OPENAI_KEY: 'real' } });
    await launch(keyOnly, ['--model', 'openai/x']);
    expect(specOf(keyOnly).maskedEnv).toEqual([{ name: 'WORK_OPENAI_KEY', injectHosts: ['api.openai.com'] }]);
  });

  it('refuses a model that names no provider, and a config it cannot read as YAML', async () => {
    await expect(launch(deps(), ['--model', 'opus'])).rejects.toThrow(/agenfk airlock omp --model <provider>\/<model>/);
    await expect(launch(yaml({ [`${AGENT}/config.yml`]: 'modelRoles: [' }))).rejects.toThrow(/config\.yml.*not.*YAML/i);
  });

  it('uses the profile named by --profile or OMP_PROFILE, and tells the machine', async () => {
    const agent = '/home/u/.omp/profiles/work/agent';
    const config = { [`${agent}/config.yml`]: 'modelRoles: {default: openai/x}\n' };
    const byFlag = yaml(config);
    await launch(byFlag, ['--profile=work']);
    const byEnv = yaml(config, { env: { OPENAI_API_KEY: 'k', OMP_PROFILE: 'work', PI_CODING_AGENT_DIR: '/ignored' } });
    await launch(byEnv);
    for (const d of [byFlag, byEnv]) {
      expect(specOf(d).ompConfig).toEqual({ root: '/home/u/.omp', agentDir: agent });
      expect(specOf(d).filesystem.allowWrite).toContain(`${agent}/sessions`);
    }
    expect(specOf(byEnv).env).toMatchObject({ OMP_PROFILE: 'work' });
    expect(specOf(byEnv).env).not.toHaveProperty('PI_CODING_AGENT_DIR');
    await expect(launch(deps(), ['--profile', '../../x', '--model', 'openai/x'])).rejects.toThrow(/profile/);
  });

  it('uses a folder moved with PI_CODING_AGENT_DIR or PI_CONFIG_DIR, and tells the machine', async () => {
    const moved = deps({ env: { PI_CODING_AGENT_DIR: '~/omp-alt' } });
    await launch(moved, ['--model', 'openai/x']);
    expect(specOf(moved).ompConfig).toEqual({ root: '/home/u/.omp', agentDir: '/home/u/omp-alt' });
    expect(specOf(moved).env.PI_CODING_AGENT_DIR).toBe('/home/u/omp-alt');
    const config = deps({ env: { PI_CONFIG_DIR: '.omp2' } });
    await launch(config, ['--model', 'openai/x']);
    expect(specOf(config).ompConfig).toEqual({ root: '/home/u/.omp2', agentDir: '/home/u/.omp2/agent' });
    expect(specOf(config).env.PI_CONFIG_DIR).toBe('.omp2');
    await expect(launch(deps({ env: { PI_CONFIG_DIR: '../x' } }), ['--model', 'openai/x'])).rejects.toThrow(/PI_CONFIG_DIR/);
  });

  it('says that omp\'s logins stay on the host when it has no key to give', async () => {
    const d = deps({ env: {} });
    await launch(d, ['--model', 'openai/x']);
    expect(d.warnings.join('\n')).toMatch(/omp's logins.*stay on this machine/);
  });

  it('keeps every client from writing what the host\'s omp runs, and from reading its logins', async () => {
    const d = deps();
    await runAirlockLaunch('pi', ['--model', 'openai/x'], { keyEnv: [] }, d);
    const fsys = specOf(d).filesystem;
    expect(fsys.denyWrite).toEqual(expect.arrayContaining([`${AGENT}/extensions`, `${AGENT}/config.yml`, `${AGENT}/models.yml`, '/home/u/.omp/plugins']));
    expect(fsys.denyRead).toEqual(expect.arrayContaining([`${AGENT}/agent.db`, `${AGENT}/agent.db-wal`, `${AGENT}/auth.json`]));
    expect(specOf(d).ompConfig).toBeUndefined();
  });

  it('with the home folder opened by the policy, uses the host\'s folder as it is', async () => {
    const d = deps({ fetchPolicy: vi.fn(async () => ({ effective: { mode: 'enforce', homeAccess: 'home-read-only', hosts: { allow: [], deny: [] } }, source: 'local', revision: 3, capabilities: ['sandboxed-commands', 'machine-image'] })) });
    await launch(d, ['--model', 'openai/x']);
    expect(specOf(d).ompConfig).toBeUndefined();
    const { allowWrite, denyWrite } = specOf(d).filesystem;
    expect(allowWrite).toContain(AGENT);
    expect(specOf(d).inMemoryDirs).toEqual(['/home/u/.omp/natives']);
    expect((d.ensurePrivateDir as any).mock.calls.flat()).toContain('/home/u/.omp/natives');
    // Not the whole root: other profiles and plugins are what the host's omp runs.
    for (const p of ['/home/u/.omp', '/home/u/.omp/profiles', '/home/u/.omp/plugins']) expect(allowWrite).not.toContain(p);
    expect(denyWrite).toEqual(expect.arrayContaining(['.mcp.json', 'settings.json', 'config.yaml', 'models.yaml'].map((f) => `${AGENT}/${f}`)));
  });
});

describe('importing omp sessions into Airlock', () => {
  const session = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-omp-import-'));
    fs.writeFileSync(path.join(dir, 's.jsonl'), [
      { type: 'title', title: 'x' },
      { type: 'session', version: 3, id: 'omp-1', timestamp: '2026-12-28T12:00:00.000Z', cwd: '/w/shop' },
      { type: 'model_change', model: 'openrouter/z-ai/glm' },
      { type: 'message', timestamp: '2026-12-28T12:00:01.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'curl https://registry.example.com/x' } }] } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    return dir;
  };

  it('sends their tool calls to the dataset as omp\'s, with the model each was made with', async () => {
    const post = vi.fn(async (b: any) => ({ sent: b.calls.length, skipped: 0 }));
    await runDatasetImport({ piDir: null, ompDirs: [session()], openCodeDb: null }, { status: async () => ({ joined: true, enabled: true }), post, log: () => undefined });
    expect(post.mock.calls.map(([b]) => [b.client, b.sessionId, b.model, b.calls.length])).toEqual([['omp', 'omp-1', 'openrouter/z-ai/glm', 1]]);
  });

  it('proposes the hosts they reached as omp\'s', async () => {
    const post = vi.fn(async () => ({ data: { recorded: 1 } }));
    await runLearnImport({ client: 'omp', dir: session() }, { post, apiUrl: 'http://x', log: () => undefined, reverse: async () => [] });
    expect((post.mock.calls as any[]).map(([, b]) => [b.client, b.hosts.map((h: any) => h.host)])).toEqual([['omp', ['registry.example.com']]]);
  });
});
