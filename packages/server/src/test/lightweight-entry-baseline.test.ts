/**
 * @file GH-440: leaving a `planning` step into `test-authoring` when
 * `existing-tests-still-green` is disabled avoids running the full test suite
 * just to capture `entryBaseline`, while keeping all remaining red-TDD checks
 * (`new-tests-exist`, `some-new-test-red`, `new-tests-born-green`,
 * `red-is-assertion`, `no-broken-test-files`) enforcing with zero regression.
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

const TEST_DB = testDbPath('lightweight-entry-baseline-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

import { app, initStorage, closeStorage, storage, VERIFY_TOKEN } from '../server';
import { cloneGitTemplate, gitSync, writeFiles, type GitTemplateBuild } from './helpers/gitFixture';
import { nodeCommand } from './helpers/nodeCommand';

let __server: import('http').Server;
const agent = () => request(__server);
const dirs: string[] = [];
beforeAll(async () => { await initStorage(); __server = app.listen(0); });
afterAll(async () => { await new Promise<void>(r => __server.close(() => r())); });
afterAll(async () => {
  await removeTestDb(TEST_DB, closeStorage);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const internal = () => ({ 'x-agenfk-internal': VERIFY_TOKEN! });

const buildRepo: GitTemplateBuild = (dir) => {
  gitSync(dir, 'init', '-q', '-b', 'main');
  gitSync(dir, 'config', 'user.email', 't@t');
  gitSync(dir, 'config', 'user.name', 't');
  writeFiles(dir, {
    'tests/a.test.js': "describe('existing', () => {\n  it('t0', () => {});\n  it('t1', () => {});\n});\n",
    '.gitignore': 'report.*\n',
  });
  gitSync(dir, 'add', '.');
  gitSync(dir, 'commit', '-qm', 'init');
};

function makeRepo(): string {
  const dir = cloneGitTemplate('lightweight-entry:repo', buildRepo, 'agenfk-lw-');
  dirs.push(dir);
  return dir;
}

const s = (name: string, order: number, extra: Record<string, unknown> = {}) => ({
  id: `${name}-${order}`,
  name,
  label: name,
  order,
  ...extra,
});

let seq = 0;

/** Store a flow directly (source: 'hub' so disabledChecks is preserved by getActiveFlow). */
async function hubFlow(steps: any[]): Promise<string> {
  const created = await storage.createFlow({
    id: `lw-flow-${++seq}`,
    name: `lw-flow-${seq}`,
    steps,
    source: 'hub',
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any);
  return created.id;
}

async function createProject(flowId: string, extra: Record<string, unknown> = {}): Promise<string> {
  const p = await agent().post('/projects').send({ name: `lw-proj-${++seq}` });
  expect(p.status).toBe(201);
  await storage.updateProject(p.body.id, { flowId, ...extra } as never);
  return p.body.id as string;
}

async function createCard(projectId: string, status: string): Promise<string> {
  const c = await agent().post('/items').send({ type: 'TASK', title: `lw-card-${++seq}`, projectId });
  expect(c.status).toBe(201);
  await storage.updateItem(c.body.id, { status } as any);
  return c.body.id as string;
}

const validate = (id: string) => agent().post(`/items/${id}/validate`).set(internal()).send({ evidence: 'ok' });
const leavePlan = async (id: string) => {
  const res = await agent().get(`/items/${id}/leave-plan?predict=1`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const capturesOf = async (id: string, step: string) =>
  (((await agent().get(`/items/${id}?records=1`)).body.stepRecords ?? []) as any[])
    .filter(r => r?.kind === 'capture' && r.step === step);

/** Build a counted command that writes a JUnit XML report from a spec file outside the repo. */
function makeRunner() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-lw-run-'));
  dirs.push(tmp);
  const logFile = path.join(tmp, 'runs');
  const specFile = path.join(tmp, 'spec.json');
  const setSpec = (spec: { xml?: string; json?: Record<string, unknown>; exit?: number }) => {
    fs.writeFileSync(specFile, JSON.stringify(spec));
  };
  const command = nodeCommand(`
    const fs = require('fs');
    fs.appendFileSync(${JSON.stringify(logFile)}, 'run\\n');
    const spec = JSON.parse(fs.readFileSync(${JSON.stringify(specFile)}, 'utf8'));
    if (spec.xml !== undefined) fs.writeFileSync('report.xml', spec.xml);
    if (spec.json !== undefined) fs.writeFileSync('report.json', JSON.stringify(spec.json));
    if (spec.exit) process.exit(spec.exit);
  `);
  const runCount = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).length : 0);
  return { command, setSpec, runCount };
}

describe('GH-440: planning -> test-authoring lightweight entryBaseline', () => {
  it('with existing-tests-still-green enabled, leaving planning still plans and runs the full suite for entryBaseline', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    runner.setSpec({
      xml: '<testsuite><testcase file="tests/a.test.js" name="t0"/><testcase file="tests/a.test.js" name="t1"/></testsuite>',
    });
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, { role: 'test-authoring' }),
      s('CODE', 3, { role: 'coding' }),
      s('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'junit-xml', reportPath: 'report.xml' },
    });
    const id = await createCard(pid, 'SPEC');

    const p = await leavePlan(id);
    expect(p).toMatchObject({
      step: 'SPEC',
      next: 'TESTS',
      runs: 'suite',
      entryBaseline: 'TESTS',
      prediction: { mode: 'full' },
    });

    const res = await validate(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(runner.runCount()).toBe(1);
    expect(await capturesOf(id, 'SPEC')).toHaveLength(1);
  });

  it('with existing-tests-still-green disabled, leaving planning skips full-suite entryBaseline and leave-plan reflects runs: nothing', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    runner.setSpec({
      xml: '<testsuite><testcase file="tests/a.test.js" name="t0"/><testcase file="tests/a.test.js" name="t1"/></testsuite>',
    });
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      s('CODE', 3, { role: 'coding' }),
      s('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'junit-xml', reportPath: 'report.xml' },
    });
    const id = await createCard(pid, 'SPEC');

    // GET /items/:id/leave-plan?predict=1 (backing `agenfk verify --plan --json`)
    const p = await leavePlan(id);
    expect(p).toMatchObject({
      step: 'SPEC',
      next: 'TESTS',
      runs: 'nothing',
      checks: [],
      entryBaseline: null,
      narrowing: [],
      prediction: { mode: 'none' },
    });
    expect(p.advice).toMatch(/runs no tests/i);

    // GET /projects/:id/flow/leave-plans (backing `agenfk flow show`)
    const flowPlansRes = await agent().get(`/projects/${pid}/flow/leave-plans`);
    expect(flowPlansRes.status).toBe(200);
    const specPlan = flowPlansRes.body.find((x: any) => x.step === 'SPEC');
    expect(specPlan).toMatchObject({ step: 'SPEC', next: 'TESTS', runs: 'nothing', entryBaseline: null });

    // Leaving SPEC advances without executing the test suite.
    const res = await validate(id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(runner.runCount()).toBe(0);
    expect(await capturesOf(id, 'SPEC')).toHaveLength(0);
  });

  it('enforces all red-TDD checks on test-authoring (new file) and produces redSet for coding with zero regression', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      s('CODE', 3, { role: 'coding' }),
      s('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'junit-xml', reportPath: 'report.xml' },
    });
    const id = await createCard(pid, 'SPEC');

    // Leave SPEC with zero test runs.
    expect((await validate(id)).status).toBe(200);
    expect(runner.runCount()).toBe(0);

    // Add a new test file with a red assertion test.
    writeFiles(dir, {
      'tests/new.test.js': "describe('new', () => { it('new_red', () => { expect(1).toBe(2); }); });\n",
    });
    runner.setSpec({
      xml: `<testsuite>
        <testcase file="tests/a.test.js" name="t0"/>
        <testcase file="tests/a.test.js" name="t1"/>
        <testcase file="tests/new.test.js" name="new_red"><failure message="expected 1 to be 2"/></testcase>
      </testsuite>`,
      exit: 1,
    });

    const leaveTests = await validate(id);
    expect(leaveTests.status, JSON.stringify(leaveTests.body)).toBe(200);
    expect(runner.runCount()).toBe(1);

    const cardAfterTests = (await agent().get(`/items/${id}?records=1`)).body;
    expect(cardAfterTests.status).toBe('CODE');
    const byId = Object.fromEntries((cardAfterTests.lastChecks.results as any[]).map(r => [r.id, r]));
    expect(byId['new-tests-exist']).toMatchObject({ outcome: 'pass' });
    expect(byId['some-new-test-red']).toMatchObject({ outcome: 'pass' });
    expect(byId['new-tests-born-green']).toMatchObject({ outcome: 'pass' });
    expect(byId['red-is-assertion']).toMatchObject({ outcome: 'pass' });
    expect(byId['no-broken-test-files']).toMatchObject({ outcome: 'pass' });

    // On CODE, making the red test pass satisfies red-set-passes-by-name & test-count-not-lower.
    runner.setSpec({
      xml: `<testsuite>
        <testcase file="tests/a.test.js" name="t0"/>
        <testcase file="tests/a.test.js" name="t1"/>
        <testcase file="tests/new.test.js" name="new_red"/>
      </testsuite>`,
      exit: 0,
    });
    const leaveCode = await validate(id);
    expect(leaveCode.status, JSON.stringify(leaveCode.body)).toBe(200);
    const cardAfterCode = (await agent().get(`/items/${id}?records=1`)).body;
    const codeById = Object.fromEntries((cardAfterCode.lastChecks.results as any[]).map(r => [r.id, r]));
    expect(codeById['red-set-passes-by-name']).toMatchObject({ outcome: 'pass' });
    expect(codeById['test-count-not-lower']).toMatchObject({ outcome: 'pass' });
  });

  it('distinguishes new tests from pre-existing tests inside a modified test file (no-op, born-green, error, red-assertion)', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      s('CODE', 3, { role: 'coding' }),
      s('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'junit-xml', reportPath: 'report.xml' },
    });
    const id = await createCard(pid, 'SPEC');
    expect((await validate(id)).status).toBe(200);
    expect(runner.runCount()).toBe(0);

    // 1. Touching an existing test file with only a comment: no new tests -> blocked.
    writeFiles(dir, {
      'tests/a.test.js': "// comment\ndescribe('existing', () => {\n  it('t0', () => {});\n  it('t1', () => {});\n});\n",
    });
    runner.setSpec({
      xml: '<testsuite><testcase file="tests/a.test.js" name="t0"/><testcase file="tests/a.test.js" name="t1"/></testsuite>',
      exit: 0,
    });
    const commentOnly = await validate(id);
    expect(commentOnly.status).toBe(422);
    const c1 = Object.fromEntries((commentOnly.body.checks as any[]).map(r => [r.id, r]));
    expect(c1['new-tests-exist']).toMatchObject({ outcome: 'fail', blocking: true });
    expect(c1['some-new-test-red']).toMatchObject({ outcome: 'fail', blocking: true });

    // 2. Adding a new passing test to tests/a.test.js: born-green flags ONLY born_green (not t0/t1), some-new-test-red blocks.
    writeFiles(dir, {
      'tests/a.test.js': "describe('existing', () => {\n  it('t0', () => {});\n  it('t1', () => {});\n  it('born_green', () => {});\n});\n",
    });
    runner.setSpec({
      xml: '<testsuite><testcase file="tests/a.test.js" name="t0"/><testcase file="tests/a.test.js" name="t1"/><testcase file="tests/a.test.js" name="born_green"/></testsuite>',
      exit: 0,
    });
    const bornGreen = await validate(id);
    expect(bornGreen.status).toBe(422);
    const c2 = Object.fromEntries((bornGreen.body.checks as any[]).map(r => [r.id, r]));
    expect(c2['new-tests-exist']).toMatchObject({ outcome: 'pass' });
    expect(c2['some-new-test-red']).toMatchObject({ outcome: 'fail', blocking: true });
    expect(c2['new-tests-born-green'].outcome).toBe('fail');
    expect(c2['new-tests-born-green'].detail).toContain('born_green');
    expect(c2['new-tests-born-green'].detail).not.toContain('t0');
    expect(c2['new-tests-born-green'].detail).not.toContain('t1');

    // 3. Adding a new failing test with an assertion in tests/a.test.js: passes cleanly, t0/t1 NOT misclassified as born-green.
    writeFiles(dir, {
      'tests/a.test.js': "describe('existing', () => {\n  it('t0', () => {});\n  it('t1', () => {});\n  it('new_assert', () => { expect(1).toBe(2); });\n});\n",
    });
    runner.setSpec({
      xml: `<testsuite>
        <testcase file="tests/a.test.js" name="t0"/>
        <testcase file="tests/a.test.js" name="t1"/>
        <testcase file="tests/a.test.js" name="new_assert"><failure message="expected 1 to be 2"/></testcase>
      </testsuite>`,
      exit: 1,
    });
    const ok = await validate(id);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const card = (await agent().get(`/items/${id}?records=1`)).body;
    const c3 = Object.fromEntries((card.lastChecks.results as any[]).map(r => [r.id, r]));
    expect(c3['new-tests-exist']).toMatchObject({ outcome: 'pass' });
    expect(c3['some-new-test-red']).toMatchObject({ outcome: 'pass' });
    expect(c3['new-tests-born-green']).toMatchObject({ outcome: 'pass' });
    expect(c3['red-is-assertion']).toMatchObject({ outcome: 'pass' });
  });

  it('still enforces red-is-assertion and no-broken-test-files on test-authoring after lightweight SPEC exit', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      s('CODE', 3, { role: 'coding' }),
      s('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'vitest-json', reportPath: 'report.json' },
    });
    const id = await createCard(pid, 'SPEC');
    expect((await validate(id)).status).toBe(200);
    expect(runner.runCount()).toBe(0);

    // Broken test file -> blocked by no-broken-test-files.
    writeFiles(dir, { 'tests/broken.test.js': 'import missing from "./nope";\n' });
    runner.setSpec({
      json: {
        testResults: [
          {
            name: path.join(dir, 'tests/a.test.js'),
            status: 'passed',
            assertionResults: [{ fullName: 'existing t0', status: 'passed' }],
          },
          {
            name: path.join(dir, 'tests/broken.test.js'),
            status: 'failed',
            message: 'Cannot find module ./nope',
            assertionResults: [],
          },
        ],
      },
      exit: 1,
    });
    const brokenRes = await validate(id);
    expect(brokenRes.status).toBe(422);
    const brokenById = Object.fromEntries((brokenRes.body.checks as any[]).map(r => [r.id, r]));
    expect(brokenById['no-broken-test-files']).toMatchObject({ outcome: 'fail', blocking: true });

    // File loads, new test fails with ReferenceError -> red-is-assertion warns while some-new-test-red passes.
    writeFiles(dir, { 'tests/broken.test.js': "it('throws ref error', () => { missingFn(); });\n" });
    runner.setSpec({
      json: {
        testResults: [
          {
            name: path.join(dir, 'tests/a.test.js'),
            status: 'passed',
            assertionResults: [{ fullName: 'existing t0', status: 'passed' }],
          },
          {
            name: path.join(dir, 'tests/broken.test.js'),
            status: 'failed',
            assertionResults: [{ fullName: 'throws ref error', status: 'failed', failureMessages: ['ReferenceError: missingFn is not defined'] }],
          },
        ],
      },
      exit: 1,
    });
    const errRes = await validate(id);
    expect(errRes.status, JSON.stringify(errRes.body)).toBe(200);
    const card = (await agent().get(`/items/${id}?records=1`)).body;
    const errById = Object.fromEntries((card.lastChecks.results as any[]).map(r => [r.id, r]));
    expect(errById['no-broken-test-files']).toMatchObject({ outcome: 'pass' });
    expect(errById['some-new-test-red']).toMatchObject({ outcome: 'pass' });
    expect(errById['red-is-assertion']).toMatchObject({ outcome: 'fail', severity: 'warn' });
  });

  it('still requires full-suite entryBaseline if test-authoring adds a check needing full entry state (e.g., test-set-identical)', async () => {
    const dir = makeRepo();
    const runner = makeRunner();
    const fid = await hubFlow([
      s('START', 0, { isAnchor: true }),
      s('SPEC', 1, { role: 'planning' }),
      s('TESTS', 2, {
        role: 'test-authoring',
        disabledChecks: ['existing-tests-still-green'],
        checks: [{ id: 'test-set-identical' }],
      }),
      s('END', 3, { isAnchor: true, role: 'closing' }),
    ]);
    const pid = await createProject(fid, {
      projectRoot: dir,
      verifyCommand: runner.command,
      testReport: { format: 'junit-xml', reportPath: 'report.xml' },
    });
    const id = await createCard(pid, 'SPEC');

    const p = await leavePlan(id);
    expect(p).toMatchObject({ step: 'SPEC', next: 'TESTS', runs: 'suite', entryBaseline: 'TESTS' });
  });
});
