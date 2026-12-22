import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { runHeadlessVerify, writeAndExit, type HeadlessContext, type HeadlessVerifyResult } from '../commands/verifyHeadless';
import { EXEC_CANNOT_SANDBOX } from '../airlock/exec';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-headless-'));
  git(dir, ['init']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.name', 'Test Worker']);
  git(dir, ['config', 'user.email', 'worker@example.com']);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/org/repo.git']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
  fs.writeFileSync(path.join(dir, 'src', 'math.test.ts'), 'import { add } from "./math";\n// baseline test file\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'initial commit']);
  return dir;
}

function vitestReport(root: string, files: Array<{
  relPath: string;
  status?: 'passed' | 'failed';
  message?: string;
  assertions: Array<{ fullName: string; status: 'passed' | 'failed' | 'skipped'; failureMessages?: string[] }>;
}>): string {
  return JSON.stringify({
    testResults: files.map((f) => ({
      name: path.join(root, f.relPath),
      status: f.status ?? (f.assertions.some((a) => a.status === 'failed') ? 'failed' : 'passed'),
      message: f.message ?? '',
      assertionResults: f.assertions.map((a) => ({
        fullName: a.fullName,
        title: a.fullName,
        status: a.status,
        failureMessages: a.failureMessages ?? [],
      })),
    })),
  });
}

function writeJson(dir: string, name: string, data: unknown): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, JSON.stringify(data, null, 2));
  return p;
}

describe('agenfk verify --headless', () => {
  let repo: string;
  let auxDir: string;

  beforeEach(() => {
    repo = initTempGitRepo();
    auxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-headless-aux-'));
  });

  afterEach(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(auxDir, { recursive: true, force: true });
  });

  describe('TDD step transitions and --context handoff', () => {
    it('fails test-authoring when non-test production files are modified', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'src', 'math.ts'), 'export function add(a: number, b: number) { return a + b + 1; }\n');
      fs.writeFileSync(path.join(repo, 'src', 'math.test.ts'), 'export const t = 2;\n');

      const entryReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const ctxPath = writeJson(auxDir, 'ctx.json', {
        baseRef,
        stepEntryTests: {
          step: 'entry',
          head: baseRef,
          exitCode: 0,
          available: true,
          tests: [{ name: 'src/math.test.ts > adds two numbers', file: 'src/math.test.ts', status: 'passed' }],
        },
      } satisfies HeadlessContext);

      const newReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [
          { fullName: 'adds two numbers', status: 'passed' },
          { fullName: 'subtracts two numbers', status: 'failed', failureMessages: ['AssertionError: expected 1 to be 2'] },
        ],
      }]);

      const res = await runHeadlessVerify({
        stepRole: 'test-authoring',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 1, stdout: newReport, stderr: '' }),
      });

      expect(res.passed).toBe(false);
      expect(res.exitCode).toBe(1);
      const onlyTest = res.results.find((r) => r.id === 'only-test-files-changed');
      expect(onlyTest?.outcome).toBe('fail');
      expect(onlyTest?.blocking).toBe(true);
      expect(entryReport).toBeTruthy();
    });

    it('runs full test-authoring -> coding -> refactoring handoff via --context snapshots', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);

      // Step 1: test-authoring — edit only test file, add a failing assertion test
      fs.writeFileSync(path.join(repo, 'src', 'math.test.ts'), 'export const t = "with-new-test";\n');
      const step1Ctx = writeJson(auxDir, 'step1-ctx.json', {
        baseRef,
        stepEntryTests: {
          step: 'entry',
          head: baseRef,
          exitCode: 0,
          available: true,
          tests: [{ name: 'src/math.test.ts > adds two numbers', file: 'src/math.test.ts', status: 'passed' }],
        },
      } satisfies HeadlessContext);

      const redReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [
          { fullName: 'adds two numbers', status: 'passed' },
          { fullName: 'multiplies two numbers', status: 'failed', failureMessages: ['AssertionError: expected undefined to be 6'] },
        ],
      }]);

      const step1Res = await runHeadlessVerify({
        stepRole: 'test-authoring',
        workdir: repo,
        contextPath: step1Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 1, stdout: redReport, stderr: '' }),
      });

      expect(step1Res.passed).toBe(true);
      expect(step1Res.exitCode).toBe(0);
      expect(step1Res.snapshot.redSet).toEqual(['src/math.test.ts > multiplies two numbers']);
      expect(step1Res.snapshot.testSurface?.files['src/math.test.ts']).toBeDefined();
      expect(step1Res.snapshot.authoredTests).toContain('src/math.test.ts > multiplies two numbers');

      // Commit test-authoring work
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'add failing multiply test']);

      // Step 2a: coding fails when red test still fails
      const step2Ctx = writeJson(auxDir, 'step2-ctx.json', {
        ...step1Res.snapshot,
        baseRef: git(repo, ['rev-parse', 'HEAD']),
        checks: [{ id: 'no-nonfunctional-comments' }],
      } satisfies HeadlessContext);

      const stillRedRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: step2Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 1, stdout: redReport, stderr: '' }),
      });
      expect(stillRedRes.passed).toBe(false);
      expect(stillRedRes.results.find((r) => r.id === 'red-set-passes-by-name')?.outcome).toBe('fail');

      // Step 2b: coding fails no-nonfunctional-comments when narration comment is added
      fs.writeFileSync(
        path.join(repo, 'src', 'math.ts'),
        'export function add(a: number, b: number) { return a + b; }\n// multiply two numbers here\nexport function multiply(a: number, b: number) { return a * b; }\n',
      );
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [
          { fullName: 'adds two numbers', status: 'passed' },
          { fullName: 'multiplies two numbers', status: 'passed' },
        ],
      }]);

      const commentFailRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: step2Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });
      expect(commentFailRes.passed).toBe(false);
      expect(commentFailRes.results.find((r) => r.id === 'no-nonfunctional-comments')?.outcome).toBe('fail');

      // Step 2c: remove narration comment -> coding passes!
      fs.writeFileSync(
        path.join(repo, 'src', 'math.ts'),
        'export function add(a: number, b: number) { return a + b; }\nexport function multiply(a: number, b: number) { return a * b; }\n',
      );
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'implement multiply']);

      const step2Res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: step2Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });
      expect(step2Res.passed).toBe(true);
      expect(step2Res.results.find((r) => r.id === 'red-set-passes-by-name')?.outcome).toBe('pass');
      expect(step2Res.results.find((r) => r.id === 'no-nonfunctional-comments')?.outcome).toBe('pass');
      expect(step2Res.results.find((r) => r.id === 'test-count-not-lower')?.outcome).toBe('pass');

      // Step 3a: refactoring fails if test file is edited (test-surface-frozen strict)
      const step3Ctx = writeJson(auxDir, 'step3-ctx.json', {
        ...step2Res.snapshot,
      } satisfies HeadlessContext);

      fs.writeFileSync(path.join(repo, 'src', 'math.test.ts'), 'export const t = "tampered";\n');
      const refactorTamperRes = await runHeadlessVerify({
        stepRole: 'refactoring',
        workdir: repo,
        contextPath: step3Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });
      expect(refactorTamperRes.passed).toBe(false);
      expect(refactorTamperRes.results.find((r) => r.id === 'test-surface-frozen')?.outcome).toBe('fail');

      // Step 3b: restore test file, refactor only src/math.ts -> refactoring passes!
      git(repo, ['checkout', '--', 'src/math.test.ts']);
      fs.writeFileSync(
        path.join(repo, 'src', 'math.ts'),
        'export const add = (a: number, b: number): number => a + b;\nexport const multiply = (a: number, b: number): number => a * b;\n',
      );
      const step3Res = await runHeadlessVerify({
        stepRole: 'refactoring',
        workdir: repo,
        contextPath: step3Ctx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });
      expect(step3Res.passed).toBe(true);
      expect(step3Res.results.find((r) => r.id === 'test-surface-frozen')?.outcome).toBe('pass');
      expect(step3Res.results.find((r) => r.id === 'test-set-identical')?.outcome).toBe('pass');
    });

    it('detects broken test files and red-is-assertion warnings', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'src', 'math.test.ts'), 'export const t = "broken";\n');

      const ctxPath = writeJson(auxDir, 'ctx.json', {
        baseRef,
        stepEntryTests: {
          step: 'entry',
          head: baseRef,
          exitCode: 0,
          available: true,
          tests: [],
        },
      } satisfies HeadlessContext);

      const brokenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        status: 'failed',
        message: 'SyntaxError: Unexpected token',
        assertions: [],
      }]);

      const res = await runHeadlessVerify({
        stepRole: 'test-authoring',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 1, stdout: brokenReport, stderr: '' }),
      });

      expect(res.passed).toBe(false);
      expect(res.results.find((r) => r.id === 'no-broken-test-files')?.outcome).toBe('fail');
    });

    it('loads custom checks from --flow JSON', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(
        path.join(repo, 'src', 'math.ts'),
        'export function add(a: number, b: number) {\n  // TODO: clean up later\n  return a + b;\n}\n',
      );

      const flowPath = writeJson(auxDir, 'flow.json', {
        steps: [
          { name: 'WRITE_TESTS', order: 1, role: 'test-authoring' },
          { name: 'IMPLEMENT', order: 2, role: 'coding', checks: [{ id: 'no-nonfunctional-comments' }] },
        ],
      });
      const ctxPath = writeJson(auxDir, 'ctx.json', { baseRef } satisfies HeadlessContext);
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);

      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        flowPath,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(res.passed).toBe(false);
      expect(res.results.find((r) => r.id === 'no-nonfunctional-comments')?.outcome).toBe('fail');
    });
  });

  describe('Independent review validation (review-record / review-brief)', () => {
    it('fails review when no reviewRecord is provided and emits reviewBrief', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'refactor add']);

      const ctxPath = writeJson(auxDir, 'review-missing.json', {
        baseRef,
        authorModel: 'claude-opus-4-6',
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'review',
        workdir: repo,
        contextPath: ctxPath,
      });

      expect(res.passed).toBe(false);
      expect(res.results.find((r) => r.id === 'review-record')?.outcome).toBe('fail');
      expect(res.reviewBrief).toBeDefined();
      expect(res.reviewBrief?.changedFiles).toContain('src/math.ts');
      expect(res.reviewBrief?.authorModel).toBe('claude-opus-4-6');
    });

    it('fails review when authorModel and reviewerModel are identical without distinct session', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      const head = git(repo, ['rev-parse', 'HEAD']);
      const transcriptPath = path.join(auxDir, 'reviewer.jsonl');
      fs.writeFileSync(transcriptPath, '{"type":"session","id":"rev-1"}\n');

      const ctxPath = writeJson(auxDir, 'self-review.json', {
        baseRef,
        authorModel: 'claude-opus-4-6',
        reviewerModel: 'claude-opus-4-6',
        reviewRecord: {
          transcript: transcriptPath,
          range: { from: baseRef, to: head },
          findings: [],
        },
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'review',
        workdir: repo,
        contextPath: ctxPath,
      });

      expect(res.passed).toBe(false);
      const rev = res.results.find((r) => r.id === 'review-record');
      expect(rev?.outcome).toBe('fail');
      expect(rev?.detail).toContain('not independent');
    });

    it('fails review when findings are invalid (rejected without reason)', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      const head = git(repo, ['rev-parse', 'HEAD']);

      const ctxPath = writeJson(auxDir, 'bad-findings.json', {
        baseRef,
        authorModel: 'claude-opus-4-6',
        reviewerModel: 'gpt-5.2',
        reviewRecord: {
          range: { from: baseRef, to: head },
          findings: [{ title: 'missing null check', state: 'rejected' }],
        },
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'review',
        workdir: repo,
        contextPath: ctxPath,
      });

      expect(res.passed).toBe(false);
      const rev = res.results.find((r) => r.id === 'review-record');
      expect(rev?.outcome).toBe('fail');
      expect(rev?.detail).toContain('rejected without a reason');
    });

    it('passes review when independent reviewer model and valid findings/transcript are provided, emitting a review CI receipt', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(repo, 'src', 'math.ts'), 'export const add = (a: number, b: number) => a + b;\n');
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', 'update add']);
      const head = git(repo, ['rev-parse', 'HEAD']);
      const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']);

      const transcriptPath = path.join(auxDir, 'independent-reviewer.jsonl');
      fs.writeFileSync(transcriptPath, '{"role":"reviewer","verdict":"approved"}\n');

      const ctxPath = writeJson(auxDir, 'good-review.json', {
        baseRef,
        authorModel: 'claude-opus-4-6',
        reviewerModel: 'gpt-5.2',
        reviewRecord: {
          transcript: transcriptPath,
          range: { from: baseRef, to: head },
          lenses: ['general', 'security'],
          findings: [
            { title: 'add return type', state: 'fixed', severity: 'LOW' },
            { title: 'micro-opt', state: 'rejected', severity: 'LOW', reason: 'not on hot path' },
          ],
        },
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'review',
        workdir: repo,
        contextPath: ctxPath,
      });

      expect(res.passed).toBe(true);
      expect(res.exitCode).toBe(0);
      expect(res.results.find((r) => r.id === 'review-record')?.outcome).toBe('pass');
      expect(res.ciReceipt).toBeDefined();
      expect(res.ciReceipt?.kind).toBe('review');
      expect(res.ciReceipt?.reusable).toBe(true);
      expect(res.ciReceipt?.content.gitTree).toBe(headTree);
      expect(res.ciReceipt?.review?.lenses).toEqual(['general', 'security']);
      expect(res.ciReceipt?.review?.findings).toHaveLength(2);
      expect(res.ciReceipt?.review?.transcriptSha256).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  describe('--sandbox fail-closed exit code 125', () => {
    it('preserves exit code 125 when sandbox runner fails closed', async () => {
      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        verifyCmd: 'npm test',
        sandbox: true,
        execCommand: async (req) => {
          expect(req.sandbox).toBe(true);
          return { exitCode: EXEC_CANNOT_SANDBOX, stdout: '', stderr: '[agenfk airlock] policy unavailable. The command was not run.' };
        },
      });

      expect(res.passed).toBe(false);
      expect(res.exitCode).toBe(125);
      expect(res.error).toContain('policy unavailable');
    });
  });

  describe('CI receipt and leaf-only PR sizing', () => {
    it('emits reusable verification CI receipt on clean tree and non-reusable on dirty tree', async () => {
      const head = git(repo, ['rev-parse', 'HEAD']);
      const headTree = git(repo, ['rev-parse', 'HEAD^{tree}']);
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);

      const ctxPath = writeJson(auxDir, 'receipt-ctx.json', {
        commandRevision: 7,
        receiptsMode: 'enforce',
        card: { id: 'card-1', title: 'Test card', type: 'TASK' },
      } satisfies HeadlessContext);

      const cleanRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(cleanRes.passed).toBe(true);
      expect(cleanRes.ciReceipt).toBeDefined();
      expect(cleanRes.ciReceipt?.kind).toBe('verification');
      expect(cleanRes.ciReceipt?.version).toBe(1);
      expect(cleanRes.ciReceipt?.reusable).toBe(true);
      expect(cleanRes.ciReceipt?.content.commit).toBe(head);
      expect(cleanRes.ciReceipt?.content.gitTree).toBe(headTree);
      expect(cleanRes.ciReceipt?.execution?.commandRevision).toBe(7);

      // Dirty the tree -> receipt must not be reusable
      fs.writeFileSync(path.join(repo, 'src', 'extra.ts'), 'export const x = 1;\n');
      const dirtyRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });
      expect(dirtyRes.passed).toBe(true);
      expect(dirtyRes.ciReceipt?.reusable).toBe(false);
      expect(dirtyRes.ciReceipt?.notReusableReason).toBe('uncommitted_changes');
    });

    it('computes leaf-only PR sizing buckets (xs..xl) without double-counting parent containers', async () => {
      const cases: Array<{ items: HeadlessContext['items']; expectedPoints: number; expectedBucket: string }> = [
        {
          // 1 EPIC + 1 container STORY + 1 TASK (2 pts) -> xs (EPIC and container STORY don't add points)
          items: [
            { id: 'e1', type: 'EPIC' },
            { id: 's1', type: 'STORY', parentId: 'e1' },
            { id: 't1', type: 'TASK', parentId: 's1' },
          ],
          expectedPoints: 2,
          expectedBucket: 'xs',
        },
        {
          // 1 leaf STORY (4 pts) + 1 TASK (2 pts) -> 6 pts -> s
          items: [
            { id: 's1', type: 'STORY' },
            { id: 't1', type: 'TASK' },
          ],
          expectedPoints: 6,
          expectedBucket: 's',
        },
        {
          // 3 leaf STORYs (12 pts) + 1 BUG (1 pt) -> 13 pts -> m
          items: [
            { id: 's1', type: 'STORY' },
            { id: 's2', type: 'STORY' },
            { id: 's3', type: 'STORY' },
            { id: 'b1', type: 'BUG' },
          ],
          expectedPoints: 13,
          expectedBucket: 'm',
        },
        {
          // 5 leaf STORYs (20 pts) -> l
          items: [
            { id: 's1', type: 'STORY' },
            { id: 's2', type: 'STORY' },
            { id: 's3', type: 'STORY' },
            { id: 's4', type: 'STORY' },
            { id: 's5', type: 'STORY' },
          ],
          expectedPoints: 20,
          expectedBucket: 'l',
        },
        {
          // 8 leaf STORYs (32 pts) -> xl
          items: Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, type: 'STORY' })),
          expectedPoints: 32,
          expectedBucket: 'xl',
        },
      ];

      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);

      for (const [idx, c] of cases.entries()) {
        const ctxPath = writeJson(auxDir, `sizing-${idx}.json`, { items: c.items } satisfies HeadlessContext);
        const res = await runHeadlessVerify({
          stepRole: 'coding',
          workdir: repo,
          contextPath: ctxPath,
          verifyCmd: 'vitest run --reporter=json',
          execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
        });
        expect(res.prSizing.points).toBe(c.expectedPoints);
        expect(res.prSizing.bucket).toBe(c.expectedBucket);
      }
    });
  });

  describe('CLI subprocess integration (no running server, no ~/.agenfk)', () => {
    const cliBin = path.resolve(__dirname, '../../bin/agenfk.js');

    it('runs agenfk verify --headless --json end-to-end without server or verify-token', () => {
      const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-no-home-'));
      try {
        const reportFile = path.join(auxDir, 'report.json');
        fs.writeFileSync(reportFile, vitestReport(repo, [{
          relPath: 'src/math.test.ts',
          assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
        }]));
        const ctxPath = writeJson(auxDir, 'cli-ctx.json', {
          items: [{ id: 's1', type: 'STORY' }],
          commandRevision: 3,
        } satisfies HeadlessContext);

        const proc = spawnSync(
          process.execPath,
          [
            cliBin,
            'verify',
            '--headless',
            '--step-role', 'coding',
            '--workdir', repo,
            '--context', ctxPath,
            '--verify-cmd', `node -e "process.stdout.write(require('fs').readFileSync(process.env.AGENFK_TEST_REPORT_FILE, 'utf8'))"`,
            '--json',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              NODE_ENV: 'production',
              HOME: isolatedHome,
              USERPROFILE: isolatedHome,
              AGENFK_API_URL: 'http://127.0.0.1:1',
              AGENFK_TEST_REPORT_FILE: reportFile,
            },
          },
        );

        expect(proc.status, `stdout=${proc.stdout}\nstderr=${proc.stderr}`).toBe(0);
        const parsed = JSON.parse(proc.stdout) as HeadlessVerifyResult;
        expect(parsed.passed).toBe(true);
        expect(parsed.stepRole).toBe('coding');
        expect(parsed.prSizing.bucket).toBe('s');
        expect(parsed.prSizing.points).toBe(4);
        expect(parsed.ciReceipt?.kind).toBe('verification');
        expect(parsed.ciReceipt?.reusable).toBe(true);
      } finally {
        fs.rmSync(isolatedHome, { recursive: true, force: true });
      }
    });

    it('exits 125 fail-closed when --sandbox cannot reach Airlock policy', () => {
      const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-no-home-sbx-'));
      try {
        const proc = spawnSync(
          process.execPath,
          [
            cliBin,
            'verify',
            '--headless',
            '--step-role', 'coding',
            '--workdir', repo,
            '--verify-cmd', 'echo should-not-run',
            '--sandbox',
            '--json',
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, NODE_ENV: 'production', HOME: isolatedHome, USERPROFILE: isolatedHome, AGENFK_API_URL: 'http://127.0.0.1:1' },
          },
        );

        expect(proc.status).toBe(125);
        const parsed = JSON.parse(proc.stdout) as HeadlessVerifyResult;
        expect(parsed.passed).toBe(false);
        expect(parsed.exitCode).toBe(125);
      } finally {
        fs.rmSync(isolatedHome, { recursive: true, force: true });
      }
    });

    it('runs warn and block command-checks end-to-end via --flow and returns output, exitCode, and durationMs in JSON', () => {
      const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-no-home-cmd-'));
      try {
        const reportFile = path.join(auxDir, 'report-cmd.json');
        fs.writeFileSync(reportFile, vitestReport(repo, [{
          relPath: 'src/math.test.ts',
          assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
        }]));
        const flowPath = writeJson(auxDir, 'cmd-flow.json', {
          steps: [
            {
              name: 'IMPLEMENT',
              order: 1,
              role: 'coding',
              checks: [
                {
                  id: 'command-check',
                  severity: 'warn',
                  params: {
                    name: 'advisory-check',
                    argv: [process.execPath, '-e', 'console.log("advisory finding line"); process.exit(2)'],
                  },
                },
                {
                  id: 'command-check',
                  severity: 'block',
                  params: {
                    name: 'gate-check',
                    argv: [process.execPath, '-e', 'console.log("gate ok"); process.exit(0)'],
                  },
                },
              ],
            },
          ],
        });

        const proc = spawnSync(
          process.execPath,
          [
            cliBin,
            'verify',
            '--headless',
            '--step-role', 'coding',
            '--workdir', repo,
            '--flow', flowPath,
            '--verify-cmd', `node -e "process.stdout.write(require('fs').readFileSync(process.env.AGENFK_TEST_REPORT_FILE, 'utf8'))"`,
            '--json',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              NODE_ENV: 'production',
              HOME: isolatedHome,
              USERPROFILE: isolatedHome,
              AGENFK_API_URL: 'http://127.0.0.1:1',
              AGENFK_TEST_REPORT_FILE: reportFile,
            },
          },
        );

        expect(proc.status, `stdout=${proc.stdout}\nstderr=${proc.stderr}`).toBe(0);
        const parsed = JSON.parse(proc.stdout) as HeadlessVerifyResult;
        expect(parsed.passed).toBe(true);
        const warnCheck = parsed.results.find((r) => r.id === 'command-check:advisory-check');
        expect(warnCheck?.severity).toBe('warn');
        expect(warnCheck?.outcome).toBe('fail');
        expect(warnCheck?.blocking).toBe(false);
        expect(warnCheck?.meta?.exitCode).toBe(2);
        expect(typeof warnCheck?.meta?.durationMs).toBe('number');
        expect(warnCheck?.meta?.output).toContain('advisory finding line');

        const gateCheck = parsed.results.find((r) => r.id === 'command-check:gate-check');
        expect(gateCheck?.severity).toBe('block');
        expect(gateCheck?.outcome).toBe('pass');
        expect(gateCheck?.blocking).toBe(false);
        expect(gateCheck?.meta?.exitCode).toBe(0);
        expect(typeof gateCheck?.meta?.durationMs).toBe('number');
      } finally {
        fs.rmSync(isolatedHome, { recursive: true, force: true });
      }
    });

    it('exits 125 fail-closed when --sandbox cannot reach Airlock policy for a command-check', () => {
      const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-no-home-cmd-sbx-'));
      try {
        const marker = path.join(repo, 'should-not-exist-sbx.txt');
        const flowPath = writeJson(auxDir, 'cmd-sbx-flow.json', {
          steps: [
            {
              name: 'IMPLEMENT',
              order: 1,
              role: 'coding',
              checks: [
                {
                  id: 'command-check',
                  severity: 'warn',
                  params: {
                    name: 'sandboxed-check',
                    argv: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
                  },
                },
              ],
            },
          ],
        });

        const proc = spawnSync(
          process.execPath,
          [
            cliBin,
            'verify',
            '--headless',
            '--step-role', 'coding',
            '--workdir', repo,
            '--flow', flowPath,
            '--sandbox',
            '--json',
          ],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              NODE_ENV: 'production',
              HOME: isolatedHome,
              USERPROFILE: isolatedHome,
              AGENFK_API_URL: 'http://127.0.0.1:1',
            },
          },
        );

        expect(proc.status, `stdout=${proc.stdout}\nstderr=${proc.stderr}`).toBe(125);
        const parsed = JSON.parse(proc.stdout) as HeadlessVerifyResult;
        expect(parsed.passed).toBe(false);
        expect(parsed.exitCode).toBe(125);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        fs.rmSync(isolatedHome, { recursive: true, force: true });
      }
    });
  });

  describe('command-check execution in headless mode (GH-437)', () => {
    it('supports severity: warn returning findings, output, exitCode, and durationMs without failing passed', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const flowPath = writeJson(auxDir, 'warn-flow.json', {
        steps: [
          {
            name: 'IMPLEMENT',
            order: 1,
            role: 'coding',
            checks: [
              {
                id: 'command-check',
                severity: 'warn',
                params: {
                  name: 'style-audit',
                  argv: [process.execPath, '-e', 'console.log("cwd=" + process.cwd()); console.error("warning: unused symbol"); process.exit(3)'],
                },
              },
            ],
          },
        ],
      });

      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        flowPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(res.passed).toBe(true);
      expect(res.exitCode).toBe(0);
      const check = res.results.find((r) => r.id === 'command-check:style-audit');
      expect(check).toBeDefined();
      expect(check?.severity).toBe('warn');
      expect(check?.outcome).toBe('fail');
      expect(check?.blocking).toBe(false);
      expect(check?.detail).toContain('exited 3');
      expect(check?.meta?.ran).toBe(true);
      expect(check?.meta?.exitCode).toBe(3);
      expect(typeof check?.meta?.durationMs).toBe('number');
      expect(check!.meta!.durationMs!).toBeGreaterThanOrEqual(0);
      expect(check?.meta?.output).toContain(`cwd=${fs.realpathSync(repo)}`);
      expect(check?.meta?.output).toContain('warning: unused symbol');
    });

    it('supports severity: block failing passed on non-zero exit code and passing on exit 0', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const failFlowPath = writeJson(auxDir, 'block-fail-flow.json', {
        steps: [
          {
            name: 'IMPLEMENT',
            order: 1,
            role: 'coding',
            checks: [
              {
                id: 'command-check',
                severity: 'block',
                params: {
                  name: 'strict-gate',
                  argv: [process.execPath, '-e', 'console.error("blocking violation"); process.exit(1)'],
                },
              },
            ],
          },
        ],
      });

      const failRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        flowPath: failFlowPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(failRes.passed).toBe(false);
      expect(failRes.exitCode).toBe(1);
      const failedCheck = failRes.results.find((r) => r.id === 'command-check:strict-gate');
      expect(failedCheck?.severity).toBe('block');
      expect(failedCheck?.outcome).toBe('fail');
      expect(failedCheck?.blocking).toBe(true);
      expect(failedCheck?.meta?.exitCode).toBe(1);
      expect(failedCheck?.meta?.output).toContain('blocking violation');
      expect(typeof failedCheck?.meta?.durationMs).toBe('number');

      const passFlowPath = writeJson(auxDir, 'block-pass-flow.json', {
        steps: [
          {
            name: 'IMPLEMENT',
            order: 1,
            role: 'coding',
            checks: [
              {
                id: 'command-check',
                severity: 'block',
                params: {
                  name: 'strict-gate',
                  argv: [process.execPath, '-e', 'console.log("all clean"); process.exit(0)'],
                },
              },
            ],
          },
        ],
      });

      const passRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        flowPath: passFlowPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(passRes.passed).toBe(true);
      expect(passRes.exitCode).toBe(0);
      const passedCheck = passRes.results.find((r) => r.id === 'command-check:strict-gate');
      expect(passedCheck?.outcome).toBe('pass');
      expect(passedCheck?.blocking).toBe(false);
      expect(passedCheck?.meta?.exitCode).toBe(0);
      expect(passedCheck?.meta?.output).toContain('all clean');
    });

    it('runs argv directly without a shell and strips AGENFK_* environment variables', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const pwnFile = path.join(repo, 'pwned.txt');
      const trickyArg = `literal; touch ${pwnFile}`;
      const ctxPath = writeJson(auxDir, 'argv-no-shell-ctx.json', {
        checks: [
          {
            id: 'command-check',
            severity: 'block',
            params: {
              name: 'argv-check',
              argv: [
                process.execPath,
                '-e',
                'console.log(JSON.stringify({ arg: process.argv[1], hasAgenfk: Object.keys(process.env).some(k => k.startsWith("AGENFK_")) }))',
                trickyArg,
              ],
            },
          },
        ],
      } satisfies HeadlessContext);

      const prevSecret = process.env.AGENFK_SECRET_TEST_437;
      process.env.AGENFK_SECRET_TEST_437 = 'must-not-leak';
      try {
        const res = await runHeadlessVerify({
          stepRole: 'coding',
          workdir: repo,
          contextPath: ctxPath,
          verifyCmd: 'vitest run --reporter=json',
          execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
        });

        expect(res.passed).toBe(true);
        expect(fs.existsSync(pwnFile)).toBe(false);
        const check = res.results.find((r) => r.id === 'command-check:argv-check');
        expect(check?.outcome).toBe('pass');
        const payload = JSON.parse(check!.meta!.output!);
        expect(payload.arg).toBe(trickyArg);
        expect(payload.hasAgenfk).toBe(false);
      } finally {
        if (prevSecret === undefined) delete process.env.AGENFK_SECRET_TEST_437;
        else process.env.AGENFK_SECRET_TEST_437 = prevSecret;
      }
    });

    it('handles command-check timeout and ENOENT program-not-found errors', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);

      const timeoutCtx = writeJson(auxDir, 'timeout-ctx.json', {
        checks: [
          {
            id: 'command-check',
            severity: 'block',
            params: {
              name: 'slow-cmd',
              argv: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'],
            },
          },
        ],
      } satisfies HeadlessContext);

      const timeoutRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: timeoutCtx,
        verifyCmd: 'vitest run --reporter=json',
        commandTimeoutMs: 150,
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(timeoutRes.passed).toBe(false);
      const timedOutCheck = timeoutRes.results.find((r) => r.id === 'command-check:slow-cmd');
      expect(timedOutCheck?.outcome).toBe('fail');
      expect(timedOutCheck?.blocking).toBe(true);
      expect(timedOutCheck?.detail).toContain('timed out');
      expect(timedOutCheck?.meta?.timedOut).toBe(true);
      expect(timedOutCheck?.meta?.exitCode).toBeNull();
      expect(timedOutCheck!.meta!.durationMs!).toBeGreaterThanOrEqual(100);

      const enoentCtx = writeJson(auxDir, 'enoent-ctx.json', {
        checks: [
          {
            id: 'command-check',
            severity: 'warn',
            params: {
              name: 'missing-bin',
              argv: ['__agenfk_nonexistent_binary_437__', '--version'],
            },
          },
        ],
      } satisfies HeadlessContext);

      const enoentRes = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: enoentCtx,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(enoentRes.passed).toBe(true);
      const missingCheck = enoentRes.results.find((r) => r.id === 'command-check:missing-bin');
      expect(missingCheck?.outcome).toBe('fail');
      expect(missingCheck?.blocking).toBe(false);
      expect(missingCheck?.detail).toContain('program not found');
      expect(missingCheck?.meta?.notFound).toBe(true);
      expect(missingCheck?.meta?.exitCode).toBeNull();
    });

    it('preserves fail-closed exit 125 when --sandbox fails for a command-check', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const ctxPath = writeJson(auxDir, 'sandbox-cmd-ctx.json', {
        card: { projectId: 'proj-437' },
        checks: [
          {
            id: 'command-check',
            severity: 'warn',
            params: {
              name: 'sandboxed-lint',
              argv: ['my-linter', '--strict'],
            },
          },
        ],
      } satisfies HeadlessContext);

      const seenReqs: Array<{ argv: string[]; cwd: string; sandbox: boolean; projectId?: string }> = [];
      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        sandbox: true,
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
        execArgv: async (req) => {
          seenReqs.push({ argv: req.argv, cwd: req.cwd, sandbox: req.sandbox, projectId: req.projectId });
          return {
            exitCode: EXEC_CANNOT_SANDBOX,
            stdout: '',
            stderr: '[agenfk airlock] sandbox unavailable for command-check. The command was not run.',
            durationMs: 12,
          };
        },
      });

      expect(seenReqs).toEqual([{ argv: ['my-linter', '--strict'], cwd: repo, sandbox: true, projectId: 'proj-437' }]);
      expect(res.passed).toBe(false);
      expect(res.exitCode).toBe(EXEC_CANNOT_SANDBOX);
      expect(res.error).toContain('sandbox unavailable');
    });

    it('refuses to run command-checks from a community registry flow', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const flowPath = writeJson(auxDir, 'registry-flow.json', {
        origin: 'registry',
        steps: [
          {
            name: 'IMPLEMENT',
            order: 1,
            role: 'coding',
            checks: [
              {
                id: 'command-check',
                severity: 'block',
                params: {
                  name: 'untrusted',
                  argv: [process.execPath, '-e', 'process.exit(0)'],
                },
              },
            ],
          },
        ],
      });

      let ran = false;
      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        flowPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
        execArgv: async () => {
          ran = true;
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      });

      expect(ran).toBe(false);
      expect(res.passed).toBe(false);
      const check = res.results.find((r) => r.id === 'command-check:untrusted');
      expect(check?.outcome).toBe('fail');
      expect(check?.detail).toContain('community registry');
    });

    it('refuses approval:person command-checks without running them in headless mode', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const ctxPath = writeJson(auxDir, 'person-approval-ctx.json', {
        checks: [
          {
            id: 'command-check',
            severity: 'block',
            params: {
              name: 'privileged',
              argv: [process.execPath, '-e', 'process.exit(0)'],
              approval: 'person',
            },
          },
        ],
      } satisfies HeadlessContext);

      let ran = false;
      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
        execArgv: async () => {
          ran = true;
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 1 };
        },
      });

      expect(ran).toBe(false);
      expect(res.passed).toBe(false);
      const check = res.results.find((r) => r.id === 'command-check:privileged');
      expect(check?.outcome).toBe('fail');
      expect(check?.meta?.ran).toBe(false);
      expect(check?.detail).toContain('approval: person');
    });

    it('rejects invalid argv including NUL bytes as unavailable without crashing', async () => {
      const greenReport = vitestReport(repo, [{
        relPath: 'src/math.test.ts',
        assertions: [{ fullName: 'adds two numbers', status: 'passed' }],
      }]);
      const ctxPath = writeJson(auxDir, 'invalid-argv-ctx.json', {
        checks: [
          {
            id: 'command-check',
            severity: 'warn',
            params: {
              name: 'nul-arg',
              argv: ['echo', 'bad\0arg'],
            },
          },
        ],
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'coding',
        workdir: repo,
        contextPath: ctxPath,
        verifyCmd: 'vitest run --reporter=json',
        execCommand: async () => ({ exitCode: 0, stdout: greenReport, stderr: '' }),
      });

      expect(res.passed).toBe(true);
      const check = res.results.find((r) => r.id === 'command-check:nul-arg');
      expect(check?.outcome).toBe('unavailable');
      expect(check?.meta?.ran).toBe(false);
    });

    it('runs command-checks even without --verify-cmd (e.g. on review role)', async () => {
      const baseRef = git(repo, ['rev-parse', 'HEAD']);
      const head = git(repo, ['rev-parse', 'HEAD']);
      const ctxPath = writeJson(auxDir, 'review-cmd-ctx.json', {
        baseRef,
        authorModel: 'claude-opus-4-6',
        reviewerModel: 'gpt-5.2',
        reviewRecord: {
          range: { from: baseRef, to: head },
          findings: [],
        },
        checks: [
          {
            id: 'command-check',
            severity: 'warn',
            params: {
              name: 'review-advisory',
              argv: [process.execPath, '-e', 'process.stdout.write("line1"); process.stderr.write("line2"); process.exit(1)'],
            },
          },
        ],
      } satisfies HeadlessContext);

      const res = await runHeadlessVerify({
        stepRole: 'review',
        workdir: repo,
        contextPath: ctxPath,
      });

      expect(res.passed).toBe(true);
      const check = res.results.find((r) => r.id === 'command-check:review-advisory');
      expect(check?.outcome).toBe('fail');
      expect(check?.blocking).toBe(false);
      expect(check?.meta?.output).toBe('line1\nline2');
      expect(check?.meta?.exitCode).toBe(1);
    });

    it('waits for stdout write callback before exiting verify --headless --json (prevents >64KB pipe truncation)', async () => {
      let flushed = false;
      let exitCodeSeen: number | null = null;
      const chunks: string[] = [];
      const slowStream = {
        write(chunk: string, cb?: () => void) {
          chunks.push(chunk);
          setTimeout(() => {
            flushed = true;
            cb?.();
          }, 15);
          return false;
        },
      };

      const done = writeAndExit(slowStream, '{"passed":true}', 0, (code) => {
        expect(flushed).toBe(true);
        exitCodeSeen = code;
      });
      expect(exitCodeSeen).toBeNull();
      await done;
      expect(exitCodeSeen).toBe(0);
      expect(chunks.join('')).toBe('{"passed":true}\n');
    });
  });
});
