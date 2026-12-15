/**
 * @vitest-environment node
 *
 * What a repository may declare about its own project.
 *
 * `.agenfk/project.json` is checked in, so everything it says travels to
 * whoever clones — which is the point, and also the whole risk. The rules
 * pinned here came from reading the real database rather than from theory:
 * three flows share the name "TDD Flow" with different ids, one project's
 * root is an absolute path under one person's home, and a real verifyCommand
 * carries a hard-coded nvm PATH.
 */
import { describe, it, expect } from 'vitest';
import { readProjectFile, mergeProjectSettings, flowReference } from '../projectFile';

const file = (o: unknown): string => JSON.stringify(o);

describe('what the file may declare', () => {
  it('still reads a legacy id, and says it belongs in local.json (CGLAB-625)', () => {
    // A repository from before the split keeps working; the problem is the
    // nudge to move the id out of the committed file.
    const { value, problems } = readProjectFile(file({ projectId: 'p1' }));
    expect(value.projectId).toBe('p1');
    expect(problems.join(' ')).toMatch(/projectId.*one machine/i);
    expect(problems.join(' ')).toMatch(/\.agenfk\/local\.json/);
    expect(problems.join(' ')).toMatch(/agenfk init/);
  });

  it('finds no problem in a file that declares settings and no id (CGLAB-625)', () => {
    // The id lives in the git-ignored local.json now: its absence here is normal.
    const { value, problems } = readProjectFile(file({ verifyCommand: 'npm test' }));
    expect(problems).toEqual([]);
    expect(value.projectId).toBeNull();
  });

  it('carries the settings that describe the project', () => {
    const { value, problems } = readProjectFile(file({
      name: 'horizon-lab',
      flow: 'TDD Flow',
      autoWorktree: true,
      askBeforeCommit: true,
      verifyCommand: 'npm test',
      setupCommand: 'npm ci',
    }));
    expect(problems).toEqual([]);
    expect(value.settings).toEqual({
      name: 'horizon-lab',
      flow: 'TDD Flow',
      autoWorktree: true,
      askBeforeCommit: true,
      verifyCommand: 'npm test',
      setupCommand: 'npm ci',
    });
  });

  it('refuses a machine path, and says why', () => {
    // The file is found BECAUSE you are already in the folder; a root written
    // inside it is circular here and wrong on anybody else's machine.
    const { value, problems } = readProjectFile(file({
      projectId: 'p1',
      projectRoot: '/Users/leonardorosa/GitHub/horizon-lab',
      worktreeRoot: '/Users/leonardorosa/.agenfk-worktrees',
    }));
    // Not merely absent from the answer: not a key this type has at all.
    expect('projectRoot' in value.settings).toBe(false);
    expect(problems.join(' ')).toMatch(/projectRoot.*this machine/i);
    expect(problems.join(' ')).toMatch(/worktreeRoot/);
  });

  it('accepts a hub reference, which is the one id that travels', () => {
    // A flow installed from the hub carries `source: 'hub'` and a `hubFlowId`,
    // and THAT id means the same thing on every machine.
    const { value, problems } = readProjectFile(file({
      flow: 'hub:47719f30-62d2-4048-a227-23e125774e3c',
    }));
    expect(problems).toEqual([]);
    expect(flowReference(value.settings.flow)).toEqual({
      kind: 'hub', hubFlowId: '47719f30-62d2-4048-a227-23e125774e3c',
    });
  });

  it('reads a plain string as the flow’s name', () => {
    const { value } = readProjectFile(file({ projectId: 'p1', flow: 'TDD Flow' }));
    expect(flowReference(value.settings.flow)).toEqual({ kind: 'name', name: 'TDD Flow' });
  });

  it('refuses a flow given by a BARE id, because that is a row in one machine’s database', () => {
    // Three flows on this machine are called "TDD Flow" with different ids.
    // Committing one hands whoever clones a pointer to nothing.
    const { value, problems } = readProjectFile(file({
      projectId: 'p1', flow: '608cf282-0415-4a26-ba45-24d72bd8024c',
    }));
    expect(value.settings.flow).toBeUndefined();
    expect(problems.join(' ')).toMatch(/hub:<id>|flow's name/i);
  });

  it('refuses a command carrying somebody’s home directory', () => {
    // The real one: `cd /Users/leonardorosa/... && PATH=/Users/.../nvm/... vitest run`.
    // Committed, it breaks for everyone else.
    const { value, problems } = readProjectFile(file({
      projectId: 'p1',
      verifyCommand: 'cd /Users/leonardorosa/GitHub/horizon-lab/apps/web && vitest run',
    }));
    expect(value.settings.verifyCommand).toBeUndefined();
    expect(problems.join(' ')).toMatch(/absolute path|home/i);
  });

  it('ignores a key it does not know, and says so rather than failing', () => {
    // A file written by a newer version must not stop an older one working.
    const { value, problems } = readProjectFile(file({ projectId: 'p1', futureThing: 1 }));
    expect(value.projectId).toBe('p1');
    expect(problems.join(' ')).toMatch(/futureThing/);
  });

  it('answers with problems, never a throw, for a file that is not JSON', () => {
    const { value, problems } = readProjectFile('{ not json');
    expect(value.projectId).toBeNull();
    expect(problems.join(' ')).toMatch(/could not be read/i);
  });

  it('refuses a value of the wrong type instead of coercing it', () => {
    const { value, problems } = readProjectFile(file({ projectId: 'p1', autoWorktree: 'yes' }));
    expect(value.settings.autoWorktree).toBeUndefined();
    expect(problems.join(' ')).toMatch(/autoWorktree/);
  });

  describe('testReport in .agenfk/project.json', () => {
    it('reads a full valid testReport configuration with all supported fields', () => {
      const { value, problems } = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=.agenfk/report.xml',
          reportPath: '.agenfk/report.xml',
          relatedCommand: 'pytest --testmon --junitxml=.agenfk/report.xml {files}',
          relatedExtensions: ['py', '.TS', '.py'],
          reuseIgnore: ['docs/**', '**/*.md'],
          surface: ['tests/conftest.py', 'tests/fixtures'],
          sandbox: true,
        },
      }));
      expect(problems).toEqual([]);
      expect(value.settings.testReport).toEqual({
        format: 'junit-xml',
        command: 'pytest --junitxml=.agenfk/report.xml',
        reportPath: '.agenfk/report.xml',
        relatedCommand: 'pytest --testmon --junitxml=.agenfk/report.xml {files}',
        relatedExtensions: ['.py', '.ts'],
        reuseIgnore: ['docs/**', '**/*.md'],
        surface: ['tests/conftest.py', 'tests/fixtures'],
        sandbox: true,
      });
    });

    it('accepts vitest-json and multiple reportPath entries as string[]', () => {
      const { value, problems } = readProjectFile(file({
        testReport: {
          format: 'vitest-json',
          command: 'npx vitest run --reporter=json --outputFile=report.json',
          reportPath: ['packages/a/report.json', 'packages/b/report.json'],
          reuseIgnore: [],
          sandbox: false,
        },
      }));
      expect(problems).toEqual([]);
      expect(value.settings.testReport).toEqual({
        format: 'vitest-json',
        command: 'npx vitest run --reporter=json --outputFile=report.json',
        reportPath: ['packages/a/report.json', 'packages/b/report.json'],
        reuseIgnore: [],
        sandbox: false,
      });
    });

    it('normalizes a single-element reportPath array to a string', () => {
      const { value, problems } = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: ['report.xml'],
        },
      }));
      expect(problems).toEqual([]);
      expect(value.settings.testReport?.reportPath).toBe('report.xml');
    });

    it('ignores testReport when it is not an object and reports a problem', () => {
      for (const bad of [null, 'junit-xml', ['a'], 42]) {
        const { value, problems } = readProjectFile(file({ testReport: bad }));
        expect(value.settings.testReport).toBeUndefined();
        expect(problems.join(' ')).toMatch(/testReport.*object/i);
      }
    });

    it('rejects testReport with invalid format or missing required fields without throwing', () => {
      const { value, problems } = readProjectFile(file({
        testReport: {
          format: 'tap',
          command: '',
          reportPath: [],
        },
      }));
      expect(value.settings.testReport).toBeUndefined();
      expect(problems.join(' ')).toMatch(/testReport\.format/);
      expect(problems.join(' ')).toMatch(/testReport\.command/);
      expect(problems.join(' ')).toMatch(/testReport\.reportPath/);
    });

    it('refuses HOME_PATH in testReport.command and testReport.reportPath (string or array)', () => {
      const badCmd = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: '/home/alice/.venv/bin/pytest --junitxml=report.xml',
          reportPath: 'report.xml',
        },
      }));
      expect(badCmd.value.settings.testReport).toBeUndefined();
      expect(badCmd.problems.join(' ')).toMatch(/testReport\.command.*home/i);

      const badPathStr = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: '~/reports/junit.xml',
        },
      }));
      expect(badPathStr.value.settings.testReport).toBeUndefined();
      expect(badPathStr.problems.join(' ')).toMatch(/testReport\.reportPath.*home/i);

      const badPathArr = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: ['report.xml', '/Users/bob/other.xml'],
        },
      }));
      expect(badPathArr.value.settings.testReport).toBeUndefined();
      expect(badPathArr.problems.join(' ')).toMatch(/testReport\.reportPath.*home/i);
    });

    it('rejects relatedCommand missing {files} or containing HOME_PATH, keeping valid required fields', () => {
      const missingPlaceholder = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: 'report.xml',
          relatedCommand: 'pytest --testmon',
        },
      }));
      expect(missingPlaceholder.value.settings.testReport).toEqual({
        format: 'junit-xml',
        command: 'pytest --junitxml=report.xml',
        reportPath: 'report.xml',
      });
      expect(missingPlaceholder.problems.join(' ')).toMatch(/testReport\.relatedCommand.*\{files\}/i);

      const homeRelated = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: 'report.xml',
          relatedCommand: '/Users/alice/.venv/bin/pytest {files}',
        },
      }));
      expect(homeRelated.value.settings.testReport?.relatedCommand).toBeUndefined();
      expect(homeRelated.problems.join(' ')).toMatch(/testReport\.relatedCommand.*home/i);
    });

    it('rejects HOME_PATH in testReport.surface and invalid optional fields', () => {
      const { value, problems } = readProjectFile(file({
        testReport: {
          format: 'junit-xml',
          command: 'pytest --junitxml=report.xml',
          reportPath: 'report.xml',
          surface: ['tests/helpers', '/home/bob/fixtures'],
          relatedExtensions: [],
          reuseIgnore: [123],
          sandbox: 'yes',
          unknownField: true,
        },
      }));
      expect(value.settings.testReport).toEqual({
        format: 'junit-xml',
        command: 'pytest --junitxml=report.xml',
        reportPath: 'report.xml',
      });
      expect(problems.join(' ')).toMatch(/testReport\.surface.*home/i);
      expect(problems.join(' ')).toMatch(/testReport\.relatedExtensions/);
      expect(problems.join(' ')).toMatch(/testReport\.reuseIgnore/);
      expect(problems.join(' ')).toMatch(/testReport\.sandbox/);
      expect(problems.join(' ')).toMatch(/testReport\.unknownField/);
    });
  });
});

describe('who wins', () => {
  const stored = {
    name: 'stored name',
    autoWorktree: false,
    verifyCommand: 'make check',
    setupCommand: 'make deps',
  };

  it('the file, for the keys it names', () => {
    const merged = mergeProjectSettings({ autoWorktree: true }, stored);
    expect(merged.value.autoWorktree).toBe(true);
    expect(merged.fromFile).toEqual(['autoWorktree']);
  });

  it('the database, for everything the file is silent about', () => {
    const merged = mergeProjectSettings({ autoWorktree: true }, stored);
    expect(merged.value.verifyCommand).toBe('make check');
    expect(merged.value.name).toBe('stored name');
  });

  it('says which keys came from the file, so the screen can stop offering to edit them', () => {
    const merged = mergeProjectSettings(
      { autoWorktree: true, verifyCommand: 'npm test' },
      stored,
    );
    expect(merged.fromFile.sort()).toEqual(['autoWorktree', 'verifyCommand']);
  });

  it('treats an absent file as no opinion at all, not as empty values', () => {
    // A project with no file must keep every stored setting it has.
    const merged = mergeProjectSettings(null, stored);
    expect(merged.value).toEqual(stored);
    expect(merged.fromFile).toEqual([]);
  });

  it('uses the file testReport as the shared source over a stored SQLite testReport', () => {
    const storedWithReport = {
      ...stored,
      testReport: {
        format: 'vitest-json' as const,
        command: 'npx vitest run',
        reportPath: 'old.json',
        relatedCommand: 'npx vitest related {files}',
        sandbox: true,
      },
    };
    const fileReport = {
      format: 'junit-xml' as const,
      command: 'pytest --junitxml=report.xml',
      reportPath: 'report.xml',
    };
    const merged = mergeProjectSettings({ testReport: fileReport }, storedWithReport);
    // File replaces testReport as a whole so stale local SQLite fields (e.g. vitest relatedCommand) do not leak.
    expect(merged.value.testReport).toEqual(fileReport);
    expect(merged.fromFile).toEqual(['testReport']);
  });

  it('keeps stored testReport when the file does not declare testReport', () => {
    const storedWithReport = {
      ...stored,
      testReport: {
        format: 'junit-xml' as const,
        command: 'pytest --junitxml=report.xml',
        reportPath: 'report.xml',
      },
    };
    const merged = mergeProjectSettings({ autoWorktree: true, testReport: undefined }, storedWithReport);
    expect(merged.value.testReport).toEqual(storedWithReport.testReport);
    expect(merged.fromFile).toEqual(['autoWorktree']);
  });
});
