/**
 * @file Integration tests for `testReport` declared in `.agenfk/project.json`.
 *
 * Verifies that a repository declaring `testReport` (including `relatedCommand`,
 * `relatedExtensions`, `reuseIgnore`, `surface`, `sandbox`) in its checked-in
 * `.agenfk/project.json` gets live resolution in:
 *   - `GET /items/:id/leave-plan?predict=1` (`agenfk verify --plan`)
 *   - `POST /items/:id/validate` (`agenfk verify`)
 *   - `GET /projects` (`agenfk list-projects`) and `GET /projects/:id`
 * without requiring `agenfk update-project` to persist `testReport` in SQLite,
 * while preserving `hubRepoSettings.verifyCommand` precedence and
 * `WHOLE_SUITE_FILE` fallbacks.
 */
import { removeTestDb, testDbPath } from './helpers/testDb';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('axios', () => {
  const mockAxios = vi.fn() as any;
  mockAxios.get = vi.fn();
  mockAxios.post = vi.fn();
  mockAxios.create = vi.fn(() => mockAxios);
  return { default: mockAxios };
});

const TEST_DB = testDbPath('project-file-test-report-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

import { app, initStorage, closeStorage, storage, VERIFY_TOKEN } from '../server';
import { gitSync, writeFiles } from './helpers/gitFixture';
import { nodeCommand } from './helpers/nodeCommand';

let server: import('http').Server;
const agent = () => request(server);
const dirs: string[] = [];

beforeAll(async () => {
  await initStorage();
  server = app.listen(0);
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  await removeTestDb(TEST_DB, closeStorage);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const internal = () => ({ 'x-agenfk-internal': VERIFY_TOKEN! });
const tmp = (prefix: string) => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(d);
  return d;
};

let seq = 0;
const s = (name: string, order: number, extra: Record<string, unknown> = {}) => ({
  id: `${name}-${order}`,
  name,
  label: name,
  order,
  ...extra,
});

/** Relative runner committed inside the test repo (no HOME_PATH). */
const REPO_RUNNER = `
const fs = require('fs');
const args = process.argv.slice(2);
const mode = args[0] === 'related' ? 'related' : 'full';
const files = mode === 'related' ? args.slice(1) : [];
fs.appendFileSync('.agenfk/runner.log', JSON.stringify({ mode, files }) + '\\n');
const xml = '<testsuites><testsuite name="s"><testcase classname="t" name="smoke" file="tests/test_app.py"/></testsuite></testsuites>';
fs.writeFileSync('.agenfk/report.xml', xml);
process.exit(0);
`;

async function createRepoAndProject(projectFileBody: Record<string, unknown>, storedExtras: Record<string, unknown> = {}) {
  const f = await agent().post('/flows').send({
    name: `pftr-${++seq}`,
    steps: [
      s('START', 0, { isAnchor: true }),
      s('PLAN', 1),
      s('BUILD', 2, { checks: [{ id: 'existing-tests-still-green' }] }),
      s('END', 3, { isAnchor: true }),
    ],
  });
  expect(f.status, JSON.stringify(f.body)).toBe(201);

  const repo = tmp('agenfk-pftr-repo-');
  gitSync(repo, 'init', '-q', '-b', 'main');
  gitSync(repo, 'config', 'user.email', 't@t');
  gitSync(repo, 'config', 'user.name', 't');
  writeFiles(repo, {
    '.gitignore': '.agenfk/report.xml\n.agenfk/runner.log\n.agenfk/hub-ran.txt\n',
    '.agenfk/project.json': JSON.stringify(projectFileBody, null, 2),
    'scripts/runner.cjs': REPO_RUNNER,
    'src/app.py': 'x = 1\n',
    'src/util.ts': 'export const y = 1;\n',
    'tests/test_app.py': 'def test_ok(): assert True\n',
    'tests/conftest.py': '# pytest conftest\n',
    'tests/helpers/factory.py': 'def make(): return 1\n',
    'package.json': '{"name":"demo","version":"1.0.0"}\n',
  });
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-qm', 'seed');

  const p = await agent().post('/projects').send({ name: `pftr-${++seq}` });
  expect(p.status, JSON.stringify(p.body)).toBe(201);
  await storage.updateProject(p.body.id, {
    flowId: f.body.id,
    projectRoot: repo,
    ...storedExtras,
  } as never);

  const c = await agent().post('/items').send({ type: 'TASK', title: `pftr-card-${++seq}`, projectId: p.body.id });
  expect(c.status, JSON.stringify(c.body)).toBe(201);
  await storage.updateItem(c.body.id, { status: 'PLAN' } as any);

  const readLog = () => {
    const logPath = path.join(repo, '.agenfk', 'runner.log');
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  };

  return { projectId: p.body.id as string, itemId: c.body.id as string, repo, readLog };
}

const validate = (id: string) => agent().post(`/items/${id}/validate`).set(internal()).send({ evidence: 'ok' });
const predict = async (id: string) => {
  const r = await agent().get(`/items/${id}/leave-plan?predict=1`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
};

describe('testReport declared in .agenfk/project.json', () => {
  it('resolves testReport + relatedCommand live in leave-plan (--plan) for .py and .ts changes and falls back on WHOLE_SUITE_FILE / surface', async () => {
    const testReport = {
      format: 'junit-xml',
      command: 'node scripts/runner.cjs full',
      reportPath: '.agenfk/report.xml',
      relatedCommand: 'node scripts/runner.cjs related {files}',
      relatedExtensions: ['.py', '.ts'],
      surface: ['tests/helpers'],
    };
    const { projectId, itemId, repo, readLog } = await createRepoAndProject({
      verifyCommand: 'exit 0',
      testReport,
    });

    // Confirm SQLite has NO testReport stored — everything comes live from .agenfk/project.json.
    const rawStored: any = await storage.getProject(projectId);
    expect(rawStored.testReport).toBeUndefined();

    // Advance PLAN -> BUILD: entry baseline capture runs using .agenfk/project.json testReport.
    const enter = await validate(itemId);
    expect(enter.status, JSON.stringify(enter.body)).toBe(200);
    expect(readLog()).toEqual([{ mode: 'full', files: [] }]);

    // 1) Python .py change -> affected-tests narrowing
    fs.writeFileSync(path.join(repo, 'src/app.py'), 'x = 2\n');
    const pyPlan = await predict(itemId);
    expect(pyPlan.narrowing).toContain('affected-tests');
    expect(pyPlan.prediction).toMatchObject({ mode: 'affected-tests', files: ['src/app.py'] });

    // 2) TypeScript .ts change -> affected-tests narrowing
    gitSync(repo, 'checkout', '--', 'src/app.py');
    fs.writeFileSync(path.join(repo, 'src/util.ts'), 'export const y = 2;\n');
    const tsPlan = await predict(itemId);
    expect(tsPlan.narrowing).toContain('affected-tests');
    expect(tsPlan.prediction).toMatchObject({ mode: 'affected-tests', files: ['src/util.ts'] });

    // 3) WHOLE_SUITE_FILE (tests/conftest.py) -> full suite fallback
    gitSync(repo, 'checkout', '--', 'src/util.ts');
    fs.writeFileSync(path.join(repo, 'tests/conftest.py'), '# updated\n');
    expect((await predict(itemId)).prediction.mode).toBe('full');
    gitSync(repo, 'checkout', '--', 'tests/conftest.py');

    // 4) WHOLE_SUITE_FILE (package.json) -> full suite fallback
    fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"demo","version":"1.0.1"}\n');
    expect((await predict(itemId)).prediction.mode).toBe('full');
    gitSync(repo, 'checkout', '--', 'package.json');

    // 5) surface helper change -> full suite fallback
    fs.writeFileSync(path.join(repo, 'tests/helpers/factory.py'), 'def make(): return 2\n');
    expect((await predict(itemId)).prediction.mode).toBe('full');
  });

  it('exposes .agenfk/project.json testReport in GET /projects (list-projects) and overrides stale SQLite testReport', async () => {
    const fileReport = {
      format: 'junit-xml',
      command: 'node scripts/runner.cjs full',
      reportPath: '.agenfk/report.xml',
      relatedCommand: 'node scripts/runner.cjs related {files}',
    };
    const staleStoredReport = {
      format: 'vitest-json',
      command: 'npx vitest run',
      reportPath: 'old.json',
      sandbox: true,
    };
    const { projectId, repo } = await createRepoAndProject(
      { testReport: fileReport },
      { testReport: staleStoredReport },
    );

    const listRes = await agent().get('/projects');
    expect(listRes.status).toBe(200);
    const listed = listRes.body.find((p: any) => p.id === projectId);
    expect(listed.testReport).toEqual(fileReport);

    const getRes = await agent().get(`/projects/${projectId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.testReport).toEqual(fileReport);

    // When .agenfk/project.json omits testReport, the stored SQLite testReport stands.
    fs.writeFileSync(path.join(repo, '.agenfk/project.json'), JSON.stringify({ verifyCommand: 'exit 0' }));
    const fallbackRes = await agent().get(`/projects/${projectId}`);
    expect(fallbackRes.body.testReport).toEqual(staleStoredReport);
  });

  it('preserves hubRepoSettings.verifyCommand precedence over .agenfk/project.json verifyCommand and testReport', async () => {
    const hubMarker = nodeCommand(`require('fs').writeFileSync('.agenfk/hub-ran.txt', 'HUB_OK');`);
    const { projectId, itemId, repo } = await createRepoAndProject(
      {
        verifyCommand: 'echo FILE_VERIFY_SHOULD_NOT_WIN',
        testReport: {
          format: 'junit-xml',
          command: 'node scripts/runner.cjs full',
          reportPath: '.agenfk/report.xml',
          relatedCommand: 'node scripts/runner.cjs related {files}',
        },
      },
      {
        hubRepoSettings: {
          repoId: 'r-hub',
          remoteUrl: 'https://github.com/org/repo',
          verifyCommand: hubMarker,
          receiptsMode: 'off',
          revision: 3,
          syncedAt: new Date().toISOString(),
        },
      },
    );

    // Advance PLAN -> BUILD
    expect((await validate(itemId)).status).toBe(200);

    // On BUILD -> END (final step), leave-plan must report hubRepoSettings.verifyCommand as thenCommand (final gate).
    const plan = await predict(itemId);
    expect(plan.command).toBe('node scripts/runner.cjs full');
    expect(plan.thenCommand).toBe(hubMarker);
    expect(plan.narrowing).toContain('affected-tests');

    // Final verify executes hubRepoSettings.verifyCommand
    const finish = await validate(itemId);
    expect(finish.status, JSON.stringify(finish.body)).toBe(200);
    expect(fs.readFileSync(path.join(repo, '.agenfk/hub-ran.txt'), 'utf8')).toBe('HUB_OK');
    expect((await storage.getProject(projectId) as any).hubRepoSettings.verifyCommand).toBe(hubMarker);
  });
});
