/**
 * @file GH-281 — server.ts helpers that decide a run, judged directly.
 *
 * - outsideState (83c1cbca, c03ae9f7, 62f87741): the content beside a
 *   subdirectory project's root, as one hash. A partial run over an entry
 *   needs it unchanged since the entry; dirty-entry-partial-runs keeps one
 *   end-to-end case each way, the input variants are here.
 * - WHOLE_SUITE_FILE / GRAPH_FILE (a36047ea, de5e5a03): the changed files a
 *   related-tests run cannot stand for; affected-capture keeps one end-to-end
 *   case per list.
 * - receiptsModeOf / freshRootClose (RFC-002): Shadow and Enforce alike make
 *   a root card close on a fresh run.
 *
 * Real git, no HTTP: the server module is imported, never started.
 */
import { removeTestDb, testDbPath } from './helpers/testDb';
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const TEST_DB = testDbPath('server-pure-helpers-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;

import * as server from '../server';
import { echoRepo } from './helpers/echoRepo';
import { gitSync } from './helpers/gitFixture';

const dirs: string[] = [];
const tmp = (prefix: string) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); dirs.push(d); return d; };
afterAll(async () => {
  await removeTestDb(TEST_DB, server.closeStorage);
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// Read through the module so a missing export fails the test that needs it, not the whole file.
const outsideState = (root: string, head: string): string | null => (server as any).outsideState(root, head);
const receiptsModeOf = (project: unknown): 'shadow' | 'enforce' | null => (server as any).receiptsModeOf(project);
const freshRootClose = (item: unknown, project: unknown): boolean => (server as any).freshRootClose(item, project);
const WHOLE_SUITE_FILE = (): RegExp => (server as any).WHOLE_SUITE_FILE;
const GRAPH_FILE = (): RegExp => (server as any).GRAPH_FILE;
const isGraphFile = (file: string, exts?: readonly string[]): boolean => (server as any).isGraphFile(file, exts);
const relatedPlan = (root: string, setting: any, entry: any, changed: string[]): any => (server as any).relatedPlan(root, setting, entry, changed);

/** A repository whose project is `top/sub`, with shared.js beside it; `head` is its one commit. */
function subProject() {
  const top = echoRepo({ 'shared.js': 'module.exports = 0;\n', 'sub/lib.js': 'module.exports = 1;\n' }, 'agenfk-outside-');
  dirs.push(top);
  const root = path.join(top, 'sub');
  return { top, root, head: gitSync(top, 'rev-parse', 'HEAD') };
}
/** A repository nested beside the project (vendor/), with one commit. Built in place: it lives at a fixed path inside `top`. */
function nestedRepo(top: string) {
  const nested = path.join(top, 'vendor');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'x.js'), 'module.exports = 1;\n');
  gitSync(nested, 'init', '-q', '-b', 'main');
  gitSync(nested, 'config', 'user.email', 't@t');
  gitSync(nested, 'config', 'user.name', 't');
  gitSync(nested, 'add', '.');
  gitSync(nested, 'commit', '-qm', 'one');
  return nested;
}

describe('outsideState: the content beside a subdirectory project', () => {
  it('a project at the repository top has nothing beside it', () => {
    const top = echoRepo({ 'a.js': '1\n' }, 'agenfk-outside-top-');
    dirs.push(top);
    fs.writeFileSync(path.join(top, 'a.js'), '2\n');
    expect(outsideState(top, gitSync(top, 'rev-parse', 'HEAD'))).toBe('');
  });

  it('nothing changed beside it is the empty state, whatever changed inside the root', () => {
    const p = subProject();
    fs.writeFileSync(path.join(p.root, 'lib.js'), 'module.exports = 2;\n');
    expect(outsideState(p.root, p.head)).toBe('');
  });

  it('the same work beside it reads as the same state again (tracked edits and untracked files alike)', () => {
    const p = subProject();
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 99;\n');
    fs.writeFileSync(path.join(p.top, 'scratch.txt'), "someone else's untracked file\n");
    const first = outsideState(p.root, p.head);
    expect(first).toEqual(expect.any(String));
    expect(first).not.toBe('');
    fs.writeFileSync(path.join(p.root, 'lib.js'), 'module.exports = 3;\n');
    expect(outsideState(p.root, p.head)).toBe(first);
  });

  it('work beside it that moved on is another state', () => {
    const p = subProject();
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 99;\n');
    const first = outsideState(p.root, p.head);
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 100;\n');
    expect(outsideState(p.root, p.head)).not.toBe(first);
  });

  it('work beside it that was reverted since is another state than the one with it', () => {
    const p = subProject();
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 99;\n');
    const withWork = outsideState(p.root, p.head);
    gitSync(p.top, 'checkout', '-q', '--', 'shared.js');
    const after = outsideState(p.root, p.head);
    expect(after).toBe('');
    expect(after).not.toBe(withWork);
  });

  it('a user\'s diff.relative does not hide an edit beside the root', () => {
    const p = subProject();
    gitSync(p.top, 'config', 'diff.relative', 'true');
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 99;\n');
    const first = outsideState(p.root, p.head);
    expect(first).not.toBe('');
    fs.writeFileSync(path.join(p.top, 'shared.js'), 'module.exports = 100;\n');
    expect(outsideState(p.root, p.head)).not.toBe(first);
  });

  it('a repository nested beside it is read by its commit: moved to another commit, another state', () => {
    const p = subProject();
    const nested = nestedRepo(p.top);
    const first = outsideState(p.root, p.head);
    expect(first).not.toBe('');
    expect(outsideState(p.root, p.head)).toBe(first);
    fs.writeFileSync(path.join(nested, 'x.js'), 'module.exports = 2;\n');
    gitSync(nested, 'commit', '-qam', 'two');
    expect(outsideState(p.root, p.head)).not.toBe(first);
  });

  it('a repository nested beside it with uncommitted work cannot be read: no state, so no partial run', () => {
    const p = subProject();
    const nested = nestedRepo(p.top);
    fs.writeFileSync(path.join(nested, 'x.js'), 'module.exports = 2;\n');
    expect(outsideState(p.root, p.head)).toBeNull();
  });
});

describe('the changed files a related-tests run cannot stand for', () => {
  it('a runner config, manifest, lockfile or setup file means the whole suite', () => {
    for (const f of [
      'package.json', 'pkg/a/package-lock.json', 'yarn.lock', 'vitest.config.js', 'vite.config.mts',
      'tsconfig.base.json', 'test/setup.ts', 'conftest.py', 'tests/conftest.py', 'pyproject.toml',
      'uv.lock', 'setup.cfg', 'setup.py', 'pytest.ini', 'tox.ini', 'requirements.txt',
      'requirements-dev.txt', 'poetry.lock', 'Pipfile', 'Pipfile.lock',
    ]) {
      expect(WHOLE_SUITE_FILE().test(f), f).toBe(true);
    }
    for (const f of ['lib.js', 'src/config.ts', 'src/service.py', 'pkg/config.py', 'packages.md']) expect(WHOLE_SUITE_FILE().test(f), f).toBe(false);
  });

  it('JS, TS and Python sources are followed through imports by default; snapshots, fixtures and data files are not', () => {
    for (const f of ['lib.js', 'my lib.js', 'src/a.ts', 'ui/b.tsx', 'c.mjs', 'd.cts', 'src/app.py', 'pkg/my mod.py', 'PKG/MAIN.PY']) expect(GRAPH_FILE().test(f), f).toBe(true);
    for (const f of ['__snapshots__/a.test.js.snap', 'fixture.json', 'data.yml', 'README.md', 'template.html']) expect(GRAPH_FILE().test(f), f).toBe(false);
  });

  it('isGraphFile honors custom relatedExtensions when configured, and falls back to GRAPH_FILE otherwise', () => {
    expect(isGraphFile('src/app.py')).toBe(true);
    expect(isGraphFile('lib.js')).toBe(true);
    expect(isGraphFile('fixture.json')).toBe(false);
    expect(isGraphFile('cmd/main.go', ['.go'])).toBe(true);
    expect(isGraphFile('cmd/main.GO', ['go'])).toBe(true);
    expect(isGraphFile('src/app.py', ['.go'])).toBe(false);
    expect(isGraphFile('lib.js', ['.go'])).toBe(false);
    expect(isGraphFile('.go', ['.go'])).toBe(false);
    expect(isGraphFile('dir/.go', ['.go'])).toBe(false);
  });

  it('relatedPlan plans affected-tests for Python sources and falls back to null on all safety guards', () => {
    const dir = tmp('agenfk-rp-');
    const touch = (rel: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, '# file\n');
    };
    touch('src/service.py');
    touch('tests/test_service.py');
    touch('tests/conftest.py');
    touch('conftest.py');
    touch('pyproject.toml');
    touch('uv.lock');
    touch('setup.cfg');
    touch('setup.py');
    touch('tests/helpers/factory.py');
    touch('fixtures/sample.json');
    touch('pkg/calc.go');
    touch('-flag.py');

    const base = { format: 'junit-xml', command: 'pytest --junitxml=report.xml', reportPath: 'report.xml', relatedCommand: 'pytest --testmon --junitxml=report.xml {files}' };
    const entry = { kind: 'capture' };

    const pyOnly = relatedPlan(dir, base, entry, ['src/service.py']);
    expect(pyOnly).not.toBeNull();
    expect(pyOnly.related).toBe(true);
    expect(pyOnly.changed).toEqual(['src/service.py']);
    expect(pyOnly.ran).toEqual([]);
    expect(pyOnly.command).toContain('src/service.py');

    const pyAndTest = relatedPlan(dir, base, entry, ['src/service.py', 'tests/test_service.py']);
    expect(pyAndTest).not.toBeNull();
    expect(pyAndTest.related).toBe(true);
    expect(pyAndTest.ran).toEqual(['tests/test_service.py']);
    expect(pyAndTest.changed).toEqual(['src/service.py', 'tests/test_service.py']);

    // Custom relatedExtensions allows non-default languages and restricts to declared extensions.
    const goPlan = relatedPlan(dir, { ...base, relatedExtensions: ['.go'] }, entry, ['pkg/calc.go']);
    expect(goPlan).not.toBeNull();
    expect(goPlan.related).toBe(true);
    expect(relatedPlan(dir, { ...base, relatedExtensions: ['.go'] }, entry, ['src/service.py'])).toBeNull();

    // Safety fallbacks: WHOLE_SUITE_FILE, deleted files, testReport.surface, non-graph files, leading dash, missing template.
    for (const f of ['conftest.py', 'tests/conftest.py', 'pyproject.toml', 'uv.lock', 'setup.cfg', 'setup.py']) {
      expect(relatedPlan(dir, base, entry, [f]), f).toBeNull();
      expect(relatedPlan(dir, base, entry, ['src/service.py', f]), `mixed ${f}`).toBeNull();
    }
    expect(relatedPlan(dir, base, entry, ['src/deleted.py'])).toBeNull();
    expect(relatedPlan(dir, { ...base, surface: ['tests/helpers'] }, entry, ['tests/helpers/factory.py'])).toBeNull();
    expect(relatedPlan(dir, { ...base, surface: ['tests/helpers/factory.py'] }, entry, ['tests/helpers/factory.py'])).toBeNull();
    expect(relatedPlan(dir, base, entry, ['fixtures/sample.json'])).toBeNull();
    expect(relatedPlan(dir, base, entry, ['-flag.py'])).toBeNull();
    expect(relatedPlan(dir, { ...base, relatedCommand: undefined }, entry, ['src/service.py'])).toBeNull();
  });
});

describe('receiptsModeOf / freshRootClose (RFC-002): Shadow and Enforce are treated alike', () => {
  const project = (receiptsMode?: unknown) => ({ hubRepoSettings: receiptsMode === undefined ? {} : { receiptsMode } });

  it('reads Shadow and Enforce from the hub settings, and nothing else', () => {
    expect(receiptsModeOf(project('shadow'))).toBe('shadow');
    expect(receiptsModeOf(project('enforce'))).toBe('enforce');
    for (const m of ['off', 'ENFORCE', '', 1, null, undefined]) expect(receiptsModeOf(project(m)), String(m)).toBeNull();
    expect(receiptsModeOf(undefined)).toBeNull();
    expect(receiptsModeOf({})).toBeNull();
  });

  it('a root card closes on a fresh run under Shadow exactly as under Enforce', () => {
    for (const m of ['shadow', 'enforce']) expect(freshRootClose({ id: 'r' }, project(m)), m).toBe(true);
  });

  it('a child card never does, nor any card when receipts are off', () => {
    for (const m of ['shadow', 'enforce']) expect(freshRootClose({ id: 'c', parentId: 'r' }, project(m)), m).toBe(false);
    expect(freshRootClose({ id: 'r' }, project('off'))).toBe(false);
    expect(freshRootClose({ id: 'r' }, project())).toBe(false);
  });
});
