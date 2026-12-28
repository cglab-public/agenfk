/**
 * @file a36047ea — a step that changed code runs only the tests it affects.
 *
 * Leaving a coding step ran the whole suite whenever any source file changed.
 * A project that sets `testReport.relatedCommand` (a template with {files},
 * e.g. `npx vitest related --run {files}`) now runs only the tests related to
 * the files changed since the step's entry capture, and merges them over the
 * entry's results for every test file the run did not report - as the
 * test-only lazy run (acceaa54) does. It falls back to the whole suite for a
 * config, lockfile or setup change, a deleted file, a declared surface file,
 * too many files, a change outside the root, a changed test file the run did
 * not report, or an exit no failing test explains. The final step's verify
 * command still runs everything.
 */
import { removeTestDb, testDbPath } from './helpers/testDb';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('axios', () => { const m = vi.fn() as any; m.get = vi.fn(); m.post = vi.fn(); m.create = vi.fn(() => m); return { default: m }; });

const TEST_DB = testDbPath('affected-capture-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

import { app, initStorage, closeStorage, storage, VERIFY_TOKEN } from '../server';
import { describeCapture } from '../checkEngine';
import { echoRepo, IGNORE_REPORT } from './helpers/echoRepo';
import { gitSync } from './helpers/gitFixture';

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
let seq = 0;
const s = (name: string, order: number, extra: Record<string, unknown> = {}) => ({ id: `${name}-${order}-${++seq}`, name, label: name, order, ...extra });

/**
 * A fake runner. Test files hold lines `pass NAME` / `fail NAME`. With no
 * arguments it runs every test file; `related` mode takes changed files and
 * runs the test files that depend on them, per a dependency map kept OUTSIDE
 * the tree (so editing it never changes the tree), plus any test file given.
 * An `omit` marker outside the tree makes a related run leave a changed test
 * file out of its report. Every run is logged outside the tree.
 */
const RUNNER = (log: string, deps: string, omit: string) => `
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
const related = argv[0] === 'related';
const args = related ? argv.slice(1) : [];
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
const all = walk('.').map(f => path.relative('.', f)).filter(f => f.endsWith('.test.js')).sort();
const map = JSON.parse(fs.readFileSync(${JSON.stringify(deps)}, 'utf8'));
let files = related ? all.filter(t => args.includes(t) || (map[t] || []).some(d => args.includes(d))) : all;
if (related && fs.existsSync(${JSON.stringify(omit)})) files = files.filter(f => !args.includes(f));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(related ? { related: args, ran: files } : 'ALL') + '\\n');
let failed = 0;
const cases = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean).map(l => {
  const [st, ...n] = l.split(' ');
  if (st === 'fail') failed++;
  return '<testcase classname="t" name="' + n.join(' ') + '" file="' + f + '">' + (st === 'fail' ? '<failure message="expected 1 to be 2" type="AssertionError"/>' : '') + '</testcase>';
}));
fs.writeFileSync('report.xml', '<testsuites><testsuite name="s">' + cases.join('') + '</testsuite></testsuites>');
process.exit(failed ? 1 : 0);
`;

/** START -> PLAN -> BUILD (existing-tests-still-green: leaving PLAN records the entry, leaving BUILD captures) -> END. */
async function setup(opts: { related?: boolean | string; steps?: any[] } = { related: true }) {
  const f = await agent().post('/flows').send({ name: `af-${++seq}`, steps: opts.steps ?? [
    s('START', 0, { isAnchor: true }), s('PLAN', 1), s('BUILD', 2, { checks: [{ id: 'existing-tests-still-green' }] }), s('END', 3, { isAnchor: true }),
  ] });
  expect(f.status, JSON.stringify(f.body)).toBe(201);
  const repo = echoRepo({
    'lib.js': 'module.exports = 1;\n',
    'my lib.js': 'module.exports = 3;\n',
    'other.js': 'module.exports = 2;\n',
    'package.json': '{"name":"af","private":true}\n',
    'a.test.js': 'pass adds\npass subtracts\n',
    'b.test.js': 'pass other works\n',
    'c.test.js': 'pass spaced works\n',
    ...IGNORE_REPORT,
  }, 'agenfk-af-repo-');
  dirs.push(repo);
  const tools = tmp('agenfk-af-tools-');
  const log = path.join(tools, 'runs');
  const deps = path.join(tools, 'deps.json');
  const omit = path.join(tools, 'omit');
  fs.writeFileSync(deps, JSON.stringify({ 'a.test.js': ['lib.js'], 'b.test.js': ['other.js'], 'c.test.js': ['my lib.js'] }));
  const runner = path.join(tools, 'runner.js');
  fs.writeFileSync(runner, RUNNER(log, deps, omit));
  const related = opts.related ?? true;
  const relatedCommand = typeof related === 'string' ? related : related ? `node ${runner} related {files}` : undefined;
  const p = await agent().post('/projects').send({ name: `af-${++seq}` });
  await storage.updateProject(p.body.id, { flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0',
    testReport: { format: 'junit-xml', command: `node ${runner}`, reportPath: 'report.xml', ...(relatedCommand ? { relatedCommand } : {}) } } as never);
  const c = await agent().post('/items').send({ type: 'TASK', title: `af-${++seq}`, projectId: p.body.id });
  await storage.updateItem(c.body.id, { status: 'PLAN' } as any);
  const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const edit = (rel: string, text: string) => fs.writeFileSync(path.join(repo, rel), text);
  return { id: c.body.id as string, pid: p.body.id as string, repo, runs, edit, omit: () => fs.writeFileSync(omit, '1') };
}

const validate = (id: string) => agent().post(`/items/${id}/validate`).set(internal()).send({ evidence: 'ok' });
const captureAt = async (id: string, step: string) => ((((await storage.getItem(id)) as any)?.stepRecords ?? []) as any[]).filter(r => r.kind === 'capture' && r.step === step).pop();
const verdicts = (tests: any[]) => tests.map(t => `${t.file}:${t.name}=${t.status}`).sort();

/** Into BUILD with its entry capture recorded (a whole run on the clean tree). */
async function enterBuild(t: Awaited<ReturnType<typeof setup>>) {
  const res = await validate(t.id);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(((await storage.getItem(t.id)) as any).status).toBe('BUILD');
  expect(t.runs()).toEqual(['ALL']);
}

describe('a36047ea: a code change runs only the tests it affects', () => {
  it('runs the tests related to the changed source file, merged over the entry for the rest', async () => {
    const t = await setup();
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().slice(1)).toEqual([{ related: ['lib.js'], ran: ['a.test.js'] }]);
    // The reply says it ran only the affected tests.
    expect(res.body.message).toMatch(/ran the 1 test file\(s\) affected by 1 changed file\(s\)/);
    const rec = await captureAt(t.id, 'BUILD');
    expect(rec).toMatchObject({ available: true, lazy: true, related: true, ranFiles: ['a.test.js'] });
    // The parser names a test by its file and title.
    expect(verdicts(rec.tests)).toEqual(['a.test.js:a.test.js > adds=passed', 'a.test.js:a.test.js > subtracts=passed', 'b.test.js:b.test.js > other works=passed', 'c.test.js:c.test.js > spaced works=passed']);
  });

  it('a failure in an affected test refuses the step, like a whole run would', async () => {
    const t = await setup();
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    t.edit('a.test.js', 'fail adds\npass subtracts\n');
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(t.runs().slice(1)).toEqual([{ related: ['a.test.js', 'lib.js'], ran: ['a.test.js'] }]);
    expect(((await storage.getItem(t.id)) as any).status).toBe('BUILD');
  });

  it('passes each changed file as one argument, spaces and all', async () => {
    const t = await setup();
    await enterBuild(t);
    t.edit('my lib.js', 'module.exports = 30;\n');
    expect((await validate(t.id)).status).toBe(200);
    expect(t.runs().slice(1)).toEqual([{ related: ['my lib.js'], ran: ['c.test.js'] }]);
  });
});

describe('a36047ea: what still runs the whole suite', () => {
  const whole = async (t: Awaited<ReturnType<typeof setup>>) => {
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().slice(1)).toEqual(['ALL']);
    return res;
  };

  // A project with no relatedCommand: "suggests a relatedCommand when a code change ran everything for want of one".
  it('a package.json change', async () => {
    const t = await setup();
    await enterBuild(t);
    t.edit('package.json', '{"name":"af","private":true,"type":"module"}\n');
    await whole(t);
  });

  // Which other files are whole-suite files (configs, lockfiles, setup): WHOLE_SUITE_FILE in server-pure-helpers.unit.test.ts.
  it('a deleted source file', async () => {
    const t = await setup();
    await enterBuild(t);
    fs.rmSync(path.join(t.repo, 'other.js'));
    await whole(t);
  });

  it('a related run that leaves a changed test file out of its report', async () => {
    const t = await setup();
    await enterBuild(t);
    t.omit();
    t.edit('lib.js', 'module.exports = 10;\n');
    t.edit('a.test.js', 'pass adds\npass subtracts\npass multiplies\n');
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().slice(1).at(-1)).toBe('ALL');
  });

  it('suggests a relatedCommand when a code change ran everything for want of one', async () => {
    const t = await setup({ related: false });
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    const res = await whole(t);
    expect(res.body.message).toMatch(/--test-report-related-command/);
  });
});

describe('describeCapture', () => {
  it('names an affected-only run for what it was', () => {
    expect(describeCapture({ kind: 'capture', lazy: true, related: true, ranFiles: ['a.test.js', 'b.test.js'], changedFiles: ['lib.js'] }))
      .toMatch(/ran the 2 test file\(s\) affected by 1 changed file\(s\), over its entry results/);
  });
});

describe('PUT /projects/:id/test-report with relatedCommand', () => {
  const put = (id: string, body: Record<string, unknown>) => agent().put(`/projects/${id}/test-report`).set(internal()).send(body);
  const base = { format: 'junit-xml', command: 'node run.js', reportPath: 'report.xml' };

  it('stores a template that takes {files}', async () => {
    const t = await setup({ related: false });
    const r = await put(t.pid, { ...base, relatedCommand: 'npx vitest related --run {files}' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(((await storage.getProject(t.pid)) as any).testReport.relatedCommand).toBe('npx vitest related --run {files}');
  });

  it('refuses a template without {files}, or one that is not text', async () => {
    const t = await setup({ related: false });
    expect((await put(t.pid, { ...base, relatedCommand: 'npx vitest related --run' })).status).toBe(400);
    expect((await put(t.pid, { ...base, relatedCommand: 42 })).status).toBe(400);
  });

  it('stores normalized relatedExtensions and refuses invalid values', async () => {
    const t = await setup({ related: false });
    const r = await put(t.pid, { ...base, relatedCommand: 'pytest --testmon {files}', relatedExtensions: ['py', '.GO', '.py'] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(((await storage.getProject(t.pid)) as any).testReport.relatedExtensions).toEqual(['.py', '.go']);
    for (const bad of [[], '.py', [''], ['../foo'], [42]]) {
      expect((await put(t.pid, { ...base, relatedExtensions: bad })).status, JSON.stringify(bad)).toBe(400);
    }
  });
});

describe('GH-439: Python related-tests capture and whole-suite fallbacks', () => {
  async function setupPy(extraReport: Record<string, unknown> = {}) {
    const f = await agent().post('/flows').send({ name: `py-af-${++seq}`, steps: [
      s('START', 0, { isAnchor: true }), s('PLAN', 1), s('BUILD', 2, { checks: [{ id: 'existing-tests-still-green' }] }), s('END', 3, { isAnchor: true }),
    ] });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    const repo = echoRepo({
      'src/service.py': 'def add(a, b): return a + b\n',
      'src/other.py': 'def mul(a, b): return a * b\n',
      'tests/test_service.py': 'pass adds\n',
      'tests/test_other.py': 'pass muls\n',
      'tests/conftest.py': '# shared fixtures\n',
      'tests/helpers/factory.py': 'def make(): return 1\n',
      'pyproject.toml': '[project]\nname = "demo"\n',
      'uv.lock': 'version = 1\n',
      'setup.cfg': '[metadata]\nname = demo\n',
      ...IGNORE_REPORT,
    }, 'agenfk-py-af-repo-');
    dirs.push(repo);
    const tools = tmp('agenfk-py-af-tools-');
    const log = path.join(tools, 'runs');
    const deps = path.join(tools, 'deps.json');
    fs.writeFileSync(deps, JSON.stringify({ 'tests/test_service.py': ['src/service.py'], 'tests/test_other.py': ['src/other.py'] }));
    const runner = path.join(tools, 'py-runner.js');
    fs.writeFileSync(runner, `
      const fs = require('fs'), path = require('path');
      const argv = process.argv.slice(2);
      const related = argv[0] === 'related';
      const args = related ? argv.slice(1) : [];
      const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
      const all = walk('.').map(f => path.relative('.', f).replace(/\\\\/g, '/')).filter(f => /(^|\\/)test_[^/]+\\.py$/.test(f)).sort();
      const map = JSON.parse(fs.readFileSync(${JSON.stringify(deps)}, 'utf8'));
      const files = related ? all.filter(t => args.includes(t) || (map[t] || []).some(d => args.includes(d))) : all;
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(related ? { related: args, ran: files } : 'ALL') + '\\n');
      let failed = 0;
      const cases = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\\n').filter(Boolean).map(l => {
        const [st, ...n] = l.split(' ');
        if (st === 'fail') failed++;
        return '<testcase classname="t" name="' + n.join(' ') + '" file="' + f + '">' + (st === 'fail' ? '<failure message="failed" type="AssertionError"/>' : '') + '</testcase>';
      }));
      fs.writeFileSync('report.xml', '<testsuites><testsuite name="s">' + cases.join('') + '</testsuite></testsuites>');
      process.exit(failed ? 1 : 0);
    `);
    const p = await agent().post('/projects').send({ name: `py-af-${++seq}` });
    await storage.updateProject(p.body.id, {
      flowId: f.body.id, projectRoot: repo, verifyCommand: 'exit 0',
      testReport: {
        format: 'junit-xml', command: `node ${runner}`, reportPath: 'report.xml',
        relatedCommand: `node ${runner} related {files}`,
        ...extraReport,
      },
    } as never);
    const c = await agent().post('/items').send({ type: 'TASK', title: `py-af-${++seq}`, projectId: p.body.id });
    await storage.updateItem(c.body.id, { status: 'PLAN' } as any);
    const runs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
    const edit = (rel: string, text: string) => fs.writeFileSync(path.join(repo, rel), text);
    const enter = async () => {
      const res = await validate(c.body.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(runs()).toEqual(['ALL']);
    };
    return { id: c.body.id as string, pid: p.body.id as string, repo, runs, edit, enter };
  }

  it('runs only affected tests when a .py source file changes', async () => {
    const t = await setupPy();
    await t.enter();
    t.edit('src/service.py', 'def add(a, b): return a + b + 0\n');
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().slice(1)).toEqual([{ related: ['src/service.py'], ran: ['tests/test_service.py'] }]);
    const rec = await captureAt(t.id, 'BUILD');
    expect(rec).toMatchObject({ available: true, lazy: true, related: true, ranFiles: ['tests/test_service.py'] });
  });

  it.each(['tests/conftest.py', 'pyproject.toml', 'uv.lock', 'setup.cfg'])('falls back to whole suite when %s changes', async (file) => {
    const t = await setupPy();
    await t.enter();
    t.edit(file, '# changed\n');
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().slice(1)).toEqual(['ALL']);
  });

  it('falls back to whole suite when a .py file is deleted or a testReport.surface helper changes', async () => {
    const t1 = await setupPy();
    await t1.enter();
    fs.rmSync(path.join(t1.repo, 'src/other.py'));
    expect((await validate(t1.id)).status).toBe(200);
    expect(t1.runs().slice(1)).toEqual(['ALL']);

    const t2 = await setupPy({ surface: ['tests/helpers'] });
    await t2.enter();
    t2.edit('tests/helpers/factory.py', 'def make(): return 2\n');
    expect((await validate(t2.id)).status).toBe(200);
    expect(t2.runs().slice(1)).toEqual(['ALL']);
  });
});

/*
 * de5e5a03 (review of 6caae168, finding 1): a related run follows imports. A
 * change it cannot trace - a snapshot, a fixture a test reads from disk - left
 * the affected tests out of its report, and the merge kept their entry greens.
 * Only code files the runner's graph follows run affected-only; a related run
 * that finds no test at all means the whole suite; and a testing step, whose
 * whole job is the suite, never runs a part of it.
 */
describe('de5e5a03: an affected-only run never stands in for tests it cannot trace', () => {
  const whole = async (t: Awaited<ReturnType<typeof setup>>) => {
    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(t.runs().at(-1)).toBe('ALL');
    return res;
  };

  // Which files a related run cannot follow (a snapshot, a fixture): GRAPH_FILE in server-pure-helpers.unit.test.ts.
  it('a data file a test reads changed: the whole suite runs', async () => {
    const t = await setup();
    t.edit('fixture.json', '{"n":1}\n');
    gitSync(t.repo, 'add', '.');
    gitSync(t.repo, 'commit', '-qm', 'fixture');
    await enterBuild(t);
    t.edit('fixture.json', '{"n":2}\n');
    await whole(t);
    expect(t.runs().slice(1)).toEqual(['ALL']);
  });

  it('a related run that finds no test for the change: the whole suite runs after it', async () => {
    const t = await setup();
    await enterBuild(t);
    t.edit('orphan.js', 'module.exports = 5;\n');
    await whole(t);
    expect(t.runs().slice(1)).toEqual([{ related: ['orphan.js'], ran: [] }, 'ALL']);
    expect(await captureAt(t.id, 'BUILD')).not.toHaveProperty('lazy');
  });

  it('a testing step runs the whole suite, even over an affected-only entry', async () => {
    const t = await setup({ steps: [
      s('START', 0, { isAnchor: true }), s('PLAN', 1, { checks: [{ id: 'suite-green' }] }), s('BUILD', 2, { checks: [{ id: 'suite-green' }] }),
      s('CHECK', 3, { role: 'testing' }), s('SHIP', 4), s('END', 5, { isAnchor: true }),
    ] });
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    expect((await validate(t.id)).status).toBe(200);            // BUILD -> CHECK: a coding change, affected-only
    expect(t.runs().slice(1)).toEqual([{ related: ['lib.js'], ran: ['a.test.js'] }]);
    expect(((await storage.getItem(t.id)) as any).status).toBe('CHECK');
    t.edit('lib.js', 'module.exports = 11;\n');
    await whole(t);                                                // CHECK -> SHIP: the suite, all of it
    expect(await captureAt(t.id, 'CHECK')).not.toHaveProperty('lazy');
  });

  // 83c1cbca (second review, finding 2; user 2026-09-28): refactoring changes code, not tests - where the graph misses most.
  it('a refactoring step runs the whole suite, even over an affected-only entry', async () => {
    const t = await setup({ steps: [
      s('START', 0, { isAnchor: true }), s('PLAN', 1, { checks: [{ id: 'suite-green' }] }), s('BUILD', 2, { checks: [{ id: 'suite-green' }] }),
      s('TIDY', 3, { role: 'refactoring' }), s('SHIP', 4), s('END', 5, { isAnchor: true }),
    ] });
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    expect((await validate(t.id)).status).toBe(200);            // BUILD -> TIDY: affected-only
    expect(t.runs().slice(1)).toEqual([{ related: ['lib.js'], ran: ['a.test.js'] }]);
    expect(((await storage.getItem(t.id)) as any).status).toBe('TIDY');
    t.edit('lib.js', 'module.exports = 11;\n');
    await whole(t);                                                // TIDY -> SHIP: all of it
    expect(await captureAt(t.id, 'TIDY')).not.toHaveProperty('lazy');
  });
});


/*
 * ef1342b8 review: the close may stand on a green of this tree already on
 * record - but never over a capture THIS move ran red. A related run is the one
 * capture that runs before the reuse lookup, so it can be red on a state another
 * card already holds a whole green for; with suite-green a warning the gate lets
 * it through, and the verify command must still decide the close.
 */
describe('ef1342b8: a red run on this move is not outvoted by an older green of the tree', () => {
  it('a related run red on the move that ends the flow: the verify command runs, though a green of this tree is on record', async () => {
    const t = await setup({
      related: `node -e "require('fs').writeFileSync('report.xml','<testsuites><testsuite name=\\"s\\"><testcase classname=\\"t\\" name=\\"adds\\" file=\\"a.test.js\\"><failure message=\\"no\\" type=\\"AssertionError\\"/></testcase></testsuite></testsuites>');process.exit(1)" {files}`,
      steps: [s('START', 0, { isAnchor: true }), s('PLAN', 1),
        s('BUILD', 2, { checks: [{ id: 'existing-tests-still-green', severity: 'warn' }, { id: 'suite-green', severity: 'warn' }] }), s('END', 3, { isAnchor: true })],
    });
    const project: any = await storage.getProject(t.pid);
    await storage.updateProject(t.pid, { verifyCommand: project.testReport.command } as never);
    await enterBuild(t);
    t.edit('lib.js', 'module.exports = 10;\n');
    // Another card, same tree: a whole green of exactly this content.
    const other = await agent().post('/items').send({ type: 'TASK', title: `af-${++seq}`, projectId: t.pid });
    await storage.updateItem(other.body.id, { status: 'PLAN' } as any);
    const cap = await agent().post(`/items/${other.body.id}/step-records/capture`).set(internal()).send({});
    expect(cap.status, JSON.stringify(cap.body)).toBe(200);
    expect(t.runs()).toEqual(['ALL', 'ALL']);

    const res = await validate(t.id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(((await storage.getItem(t.id)) as any).status).toBe('END');
    expect(t.runs(), 'an older green outvoted the red this move ran').toEqual(['ALL', 'ALL', 'ALL']);
  });
});
