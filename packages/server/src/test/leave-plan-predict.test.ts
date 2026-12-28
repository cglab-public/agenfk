/**
 * @file 2ebacb23 (story e6e34594, CGLAB-164) - the dry run: what leaving the
 * step will run ON THIS TREE, predicted without running anything.
 *
 * GET /items/:id/leave-plan?predict=1 adds, to the static plan, the mode the
 * run would take now: a reuse of a green of this very tree, only the test
 * files changed since the step's entry, only the tests a code change affects,
 * the whole suite, a sibling's green of this tree (final step), or none. Every
 * prediction is checked against the verify that follows it, with a runner that
 * logs which files each run was given, and the dry run itself changes nothing.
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

const TEST_DB = testDbPath('leave-plan-predict-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

import { app, initStorage, closeStorage, storage, VERIFY_TOKEN } from '../server';
import { cloneGitTemplate, gitSync, writeFiles, type GitTemplateBuild } from './helpers/gitFixture';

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
const tmp = (prefix: string) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); dirs.push(d); return d; };
/** A clone of a template (#311), long-form and removed when the file ends, as tmp() gives. */
const cloned = (key: string, build: GitTemplateBuild, prefix: string) => { const d = fs.realpathSync(cloneGitTemplate(key, build, prefix)); dirs.push(d); return d; };
/** The one-commit project setup() works in. */
const buildProject: GitTemplateBuild = (repo) => {
  writeFiles(repo, { 'a.test.js': 'pass adds\npass subtracts\n', 'lib.js': 'module.exports = 1;\n' });
  gitSync(repo, 'init', '-q', '-b', 'main');
  gitSync(repo, 'config', 'user.email', 't@t');
  gitSync(repo, 'config', 'user.name', 't');
  writeFiles(repo, { '.gitignore': 'report.xml\n' });
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-qm', 'one');
};
/** One file `f` in one commit. */
const buildOneFile: GitTemplateBuild = (repo) => {
  gitSync(repo, 'init', '-q', '-b', 'main');
  gitSync(repo, 'config', 'user.email', 't@t');
  gitSync(repo, 'config', 'user.name', 't');
  writeFiles(repo, { f: 'x\n' });
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-qm', 'one');
};

let seq = 0;
const s = (name: string, order: number, extra: Record<string, unknown> = {}) => ({ id: `${name}-${order}`, name, label: name, order, ...extra });

/** A fake vitest: `*.test.js` files hold `pass NAME` / `fail NAME` lines; with file arguments it runs only those. Each run's file list is logged. */
const RUNNER = (log: string) => `
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2).filter(a => a !== 'run');
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const all = walk('.').filter(f => f.endsWith('.test.js')).sort();
const files = args.length ? args : all;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args.length ? files : 'ALL') + '\\n');
let failed = 0;
const cases = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean).map(l => {
  const [st, ...n] = l.split(' ');
  if (st === 'fail') failed++;
  return '<testcase classname="t" name="' + n.join(' ') + '" file="' + f + '">' + (st === 'fail' ? '<failure message="expected 1 to be 2" type="AssertionError"/>' : '') + '</testcase>';
}));
fs.writeFileSync('report.xml', '<testsuites><testsuite name="s">' + cases.join('') + '</testsuite></testsuites>');
process.exit(failed ? 1 : 0);
`;

/** START -> PLAN -> TESTS (existing-tests-still-green) -> END; a card on PLAN. */
async function setup() {
  const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [
    s('START', 0, { isAnchor: true }), s('PLAN', 1),
    s('TESTS', 2, { checks: [{ id: 'existing-tests-still-green' }] }), s('END', 3, { isAnchor: true }),
  ] });
  expect(f.status, JSON.stringify(f.body)).toBe(201);
  const repo = cloned('leave-plan-predict:project', buildProject, 'agenfk-pr-repo-');
  const tools = tmp('agenfk-pr-tools-');
  const log = path.join(tools, 'runs');
  const runner = path.join(tools, 'vitest.js');
  fs.writeFileSync(runner, RUNNER(log));
  const p = await agent().post('/projects').send({ name: `pr-${++seq}` });
  await storage.updateProject(p.body.id, { flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0', testReport: { format: 'junit-xml', command: `node ${runner} run`, reportPath: 'report.xml' } } as never);
  const c = await agent().post('/items').send({ type: 'TASK', title: `pr-${++seq}`, projectId: p.body.id });
  await storage.updateItem(c.body.id, { status: 'PLAN' } as any);
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return { id: c.body.id as string, repo, runs };
}

const validate = (id: string) => agent().post(`/items/${id}/validate`).set(internal()).send({ evidence: 'ok' });
const predict = async (id: string) => {
  const res = await agent().get(`/items/${id}/leave-plan?predict=1`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};

/** Into TESTS with its entry capture recorded (a whole run on the clean tree). */
async function enterTests(t: Awaited<ReturnType<typeof setup>>) {
  const res = await validate(t.id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(t.runs()).toEqual(['ALL']);
}

describe('GET /items/:id/leave-plan?predict=1', () => {
  it('predicts a reuse when nothing changed since a green of this tree - and verify runs nothing', async () => {
    const t = await setup();
    await enterTests(t);
    const p = await predict(t.id);
    expect(p.prediction).toMatchObject({ mode: 'reuse' });
    await validate(t.id);
    expect(t.runs()).toEqual(['ALL']); // no new run
  });

  it('predicts only the changed test files when only tests changed, naming them in its advice - and verify runs exactly those', async () => {
    const t = await setup();
    await enterTests(t);
    fs.writeFileSync(path.join(t.repo, 'b.test.js'), 'pass divides\n');
    const p = await predict(t.id);
    expect(p.prediction).toMatchObject({ mode: 'test-files', files: ['b.test.js'] });
    // A line of advice names what it predicts.
    expect(p.prediction.advice).toMatch(/b\.test\.js/);
    await validate(t.id);
    expect(t.runs().slice(1)).toEqual([['b.test.js']]);
  });

  it('predicts the whole suite when code changed and no related-tests command is set, changing nothing itself - and verify runs it all', async () => {
    const t = await setup();
    await enterTests(t);
    fs.writeFileSync(path.join(t.repo, 'lib.js'), 'module.exports = 2;\n');
    const before: any = await storage.getItem(t.id);
    const p = await predict(t.id);
    expect(p.prediction).toMatchObject({ mode: 'full' });
    // The dry run itself changes nothing: no record, no step change, no run.
    const after: any = await storage.getItem(t.id);
    expect(after.status).toBe(before.status);
    expect((after.stepRecords ?? []).length).toBe((before.stepRecords ?? []).length);
    expect(t.runs()).toEqual(['ALL']);
    await validate(t.id);
    expect(t.runs().slice(1)).toEqual(['ALL']);
  });

  it('predicts none when leaving runs nothing', async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('A', 1), s('B', 2), s('END', 3, { isAnchor: true })] });
    const repo = cloned('leave-plan-predict:one-file', buildOneFile, 'agenfk-pr-none-');
    const p = await agent().post('/projects').send({ name: `pr-${++seq}` });
    await storage.updateProject(p.body.id, { flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0' } as never);
    const c = await agent().post('/items').send({ type: 'TASK', title: `pr-${++seq}`, projectId: p.body.id });
    await storage.updateItem(c.body.id, { status: 'A' } as any);
    expect((await predict(c.body.id)).prediction).toMatchObject({ mode: 'none' });
  });

  it("predicts a sibling's green on a flow whose exit step is not named DONE - and verify propagates it (6b34e5cc)", async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('A', 1), s('SHIPPED', 2, { isAnchor: true })] });
    const repo = cloned('leave-plan-predict:one-file', buildOneFile, 'agenfk-pr-sib-custom-');
    const p = await agent().post('/projects').send({ name: `pr-${++seq}` });
    await storage.updateProject(p.body.id, { flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0' } as never);
    const parent = await agent().post('/items').send({ type: 'STORY', title: `pr-${++seq}`, projectId: p.body.id });
    await storage.updateItem(parent.body.id, { status: 'A' } as any);
    const mk = async () => {
      const c = await agent().post('/items').send({ type: 'TASK', title: `pr-${++seq}`, projectId: p.body.id, parentId: parent.body.id });
      await storage.updateItem(c.body.id, { status: 'A' } as any);
      return c.body.id as string;
    };
    const first = await mk();
    const second = await mk();
    const done = await validate(first);
    expect(done.body.status, JSON.stringify(done.body)).toBe('SHIPPED');
    const pr = await predict(second);
    expect(pr.prediction).toMatchObject({ mode: 'sibling-green' });
    expect(pr.prediction.sibling?.id).toBe(first);
    const res = await validate(second);
    expect(res.body.message).toMatch(/sibling propagation/i);
  });

  it('on the final step with a test report, predicts the verify command too - never "nothing new" for the whole move', async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('PLAN', 1), s('TEST', 2, { role: 'testing' }), s('END', 3, { isAnchor: true })] });
    const t = await setup();
    const project: any = (await storage.getItem(t.id) as any)?.projectId;
    await storage.updateProject(project, { flowId: f.body.id } as never);
    await validate(t.id); // PLAN -> TEST
    const p = await predict(t.id);
    expect(p.thenCommand).toBeTruthy();
    expect(p.prediction.command).toMatchObject({ mode: 'full' });
    expect(p.prediction.advice).toMatch(/then/i);
  });

  it('on a mid-flow boundary, never predicts a sibling green: only the move that ends the flow propagates one', async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('A', 1), s('HOLD', 2, { isSpecial: true }), s('B', 3), s('DONE', 4, { isAnchor: true })] });
    const repo = cloned('leave-plan-predict:one-file', buildOneFile, 'agenfk-pr-bound-');
    const p = await agent().post('/projects').send({ name: `pr-${++seq}` });
    await storage.updateProject(p.body.id, { flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0' } as never);
    const parent = await agent().post('/items').send({ type: 'STORY', title: `pr-${++seq}`, projectId: p.body.id });
    await storage.updateItem(parent.body.id, { status: 'A' } as any);
    const mk = async (status: string) => {
      const c = await agent().post('/items').send({ type: 'TASK', title: `pr-${++seq}`, projectId: p.body.id, parentId: parent.body.id });
      await storage.updateItem(c.body.id, { status } as any);
      return c.body.id as string;
    };
    const first = await mk('B');
    expect((await validate(first)).status).toBe(200); // B -> DONE, a PASSED green of this tree
    const second = await mk('A');
    expect((await predict(second)).prediction).toMatchObject({ mode: 'full' });
  });

  it('with a related-tests command and a code change, names the changed files the command picks tests from', async () => {
    const t = await setup();
    const pid = (await storage.getItem(t.id) as any).projectId;
    const proj: any = await storage.getProject(pid);
    await storage.updateProject(pid, { testReport: { ...proj.testReport, relatedCommand: 'node related.js {files}' } } as never);
    await enterTests(t);
    fs.writeFileSync(path.join(t.repo, 'lib.js'), 'module.exports = 5;\n');
    const p = await predict(t.id);
    expect(p.prediction).toMatchObject({ mode: 'affected-tests', files: ['lib.js'] });
    expect(p.prediction.advice).toMatch(/lib\.js/);
  });

  it('predicts affected-tests for Python .py changes and falls back to full on whole-suite files, deleted files, and surface paths', async () => {
    const t = await setup();
    const pid = (await storage.getItem(t.id) as any).projectId;
    const proj: any = await storage.getProject(pid);
    await storage.updateProject(pid, {
      testReport: { ...proj.testReport, surface: ['tests/helpers'], relatedCommand: 'pytest --testmon --junitxml=report.xml {files}' },
    } as never);
    fs.mkdirSync(path.join(t.repo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(t.repo, 'tests/helpers'), { recursive: true });
    fs.writeFileSync(path.join(t.repo, 'src/app.py'), 'x = 1\n');
    fs.writeFileSync(path.join(t.repo, 'tests/conftest.py'), '# conf\n');
    fs.writeFileSync(path.join(t.repo, 'tests/helpers/factory.py'), 'def make(): return 1\n');
    gitSync(t.repo, 'add', '.');
    gitSync(t.repo, 'commit', '-qm', 'python files');
    await enterTests(t);

    fs.writeFileSync(path.join(t.repo, 'src/app.py'), 'x = 2\n');
    const pyPlan = await predict(t.id);
    expect(pyPlan.narrowing).toContain('affected-tests');
    expect(pyPlan.prediction).toMatchObject({ mode: 'affected-tests', files: ['src/app.py'] });
    expect(pyPlan.prediction.advice).toMatch(/src\/app\.py/);

    // Surface helper change -> full suite
    fs.writeFileSync(path.join(t.repo, 'tests/helpers/factory.py'), 'def make(): return 2\n');
    expect((await predict(t.id)).prediction.mode).toBe('full');
    gitSync(t.repo, 'checkout', '--', 'tests/helpers/factory.py');

    // conftest.py change -> full suite
    fs.writeFileSync(path.join(t.repo, 'tests/conftest.py'), '# updated\n');
    expect((await predict(t.id)).prediction.mode).toBe('full');
    gitSync(t.repo, 'checkout', '--', 'tests/conftest.py');

    // Deleted .py file -> full suite
    fs.rmSync(path.join(t.repo, 'src/app.py'));
    expect((await predict(t.id)).prediction.mode).toBe('full');
  });

  it('a final step with a capture but no verify command: predicts the capture, then the refusal - not "nothing"', async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('PLAN', 1), s('TEST', 2, { role: 'testing' }), s('END', 3, { isAnchor: true })] });
    const t = await setup();
    const pid = (await storage.getItem(t.id) as any).projectId;
    await validate(t.id); // PLAN -> TESTS on the original flow, recording a capture
    await storage.updateProject(pid, { flowId: f.body.id, verifyCommand: null } as never);
    await storage.updateItem(t.id, { status: 'TEST' } as any);
    const p = await predict(t.id);
    expect(p.refuses).toBe('NO_VERIFY_COMMAND');
    expect(p.prediction.mode).not.toBe('none');
    expect(p.prediction.advice).toMatch(/refuse/i);
  });

  it('a card with no tree and a test report: answers (never a 500) when the capture is only a non-blocking entry', async () => {
    const f = await agent().post('/flows').send({ name: `pr-${++seq}`, steps: [s('START', 0, { isAnchor: true }), s('PLAN', 1), s('TESTS', 2, { checks: [{ id: 'existing-tests-still-green', severity: 'warn' }] }), s('END', 3, { isAnchor: true })] });
    const p = await agent().post('/projects').send({ name: `pr-${++seq}` });
    await storage.updateProject(p.body.id, { flowId: f.body.id, verifyCommand: 'exit 0', testReport: { format: 'junit-xml', command: 'exit 0', reportPath: 'report.xml' } } as never);
    const c = await agent().post('/items').send({ type: 'TASK', title: `pr-${++seq}`, projectId: p.body.id });
    await storage.updateItem(c.body.id, { status: 'PLAN' } as any);
    const res = await agent().get(`/items/${c.body.id}/leave-plan?predict=1`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.refuses).toBeUndefined();
    expect(res.body.prediction.mode).toBe('full');
  });

  it('GH-438: testReport.sandbox=true preserves tests-only narrowing in leave-plan and wraps the narrowed command in agenfk airlock exec', async () => {
    if (process.platform === 'win32') return;
    const t = await setup();
    const pid = (await storage.getItem(t.id) as any).projectId as string;
    const proj: any = await storage.getProject(pid);

    // PUT /projects/:id/test-report validates and persists `sandbox: true`.
    const bad = await agent().put(`/projects/${pid}/test-report`).set(internal()).send({ ...proj.testReport, sandbox: 'yes' });
    expect(bad.status).toBe(400);
    const ok = await agent().put(`/projects/${pid}/test-report`).set(internal()).send({ ...proj.testReport, sandbox: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await storage.getProject(pid) as any).testReport.sandbox).toBe(true);

    // Stand-in for the agenfk CLI: logs the `airlock exec` argv and runs the command after `--` inside /bin/sh.
    const tools = tmp('agenfk-pr-airlock-');
    const execLog = path.join(tools, 'airlock-exec.log');
    const fakeCli = path.join(tools, 'agenfk.js');
    fs.writeFileSync(fakeCli, `
      const fs = require('fs');
      const { spawnSync } = require('child_process');
      const args = process.argv.slice(2);
      fs.appendFileSync(${JSON.stringify(execLog)}, JSON.stringify(args) + '\\n');
      const dash = args.indexOf('--');
      const cwdIdx = args.indexOf('--cwd');
      const cwd = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd();
      const cmd = args[dash + 1];
      const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, stdio: 'inherit' });
      process.exit(r.status ?? 1);
    `);

    const prevCli = process.env.AGENFK_AIRLOCK_EXEC_CLI;
    process.env.AGENFK_AIRLOCK_EXEC_CLI = fakeCli;
    try {
      // Entry capture runs in Airlock sandbox.
      await enterTests(t);

      // Author a new test file on the test-authoring step.
      fs.writeFileSync(path.join(t.repo, 'b.test.js'), 'pass divides\n');

      // `agenfk verify --plan --json` (GET /items/:id/leave-plan?predict=1) reports tests-only narrowing AND sandboxed: true.
      const p = await predict(t.id);
      expect(p.sandboxed).toBe(true);
      expect(p.prediction).toMatchObject({ mode: 'test-files', files: ['b.test.js'] });

      // Running verify executes the narrowed command inside `agenfk airlock exec`.
      const res = await validate(t.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(t.runs().slice(1)).toEqual([['b.test.js']]);

      const execCalls: string[][] = fs.readFileSync(execLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      // 1: entry full-suite capture, 2: narrowed tests-only capture, 3: final verifyCommand (`exit 0`).
      expect(execCalls).toHaveLength(3);
      const narrowedCall = execCalls[1];
      expect(narrowedCall.slice(0, 7)).toEqual(['airlock', 'exec', '--no-process-group', '--project-id', pid, '--cwd', t.repo]);
      expect(narrowedCall[7]).toBe('--');
      expect(narrowedCall[8]).toContain(`'b.test.js'`);
      expect(execCalls[2][8]).toBe('exit 0');

      // Fail-closed: when the Airlock CLI is missing, the command never runs unsandboxed.
      process.env.AGENFK_AIRLOCK_EXEC_CLI = path.join(tools, 'missing-agenfk.js');
      await storage.updateItem(t.id, { status: 'TESTS' } as any);
      fs.writeFileSync(path.join(t.repo, 'c.test.js'), 'pass multiplies\n');
      const runsBefore = t.runs().length;
      const refused = await validate(t.id);
      expect(refused.status).toBe(422);
      expect(t.runs().length).toBe(runsBefore);
      const afterItem: any = await storage.getItem(t.id);
      const lastCap = [...(afterItem.stepRecords ?? [])].reverse().find((r: any) => r.kind === 'capture');
      expect(lastCap).toMatchObject({ available: false, exitCode: 125 });
      expect(lastCap.parseError).toMatch(/testReport\.sandbox/);
    } finally {
      if (prevCli === undefined) delete process.env.AGENFK_AIRLOCK_EXEC_CLI;
      else process.env.AGENFK_AIRLOCK_EXEC_CLI = prevCli;
    }
  });
});
