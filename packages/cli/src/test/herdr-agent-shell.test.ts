/**
 * GH-458 — `ui --terminal tab|pane` from an agent's tool shell: herdr gives that
 * shell its socket, workspace and tab, but no pane of its own.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { inHerdr, launchInHerdr } from '../board/herdr';

const agentShell = { HERDR_SOCKET_PATH: '/tmp/s', HERDR_WORKSPACE_ID: 'w3V', HERDR_TAB_ID: 'w3V:t3' };
const paneList = JSON.stringify({ result: { panes: [
  { pane_id: 'w3V:p1', tab_id: 'w3V:t1', focused: true },
  { pane_id: 'w3V:p7', tab_id: 'w3V:t3', focused: false },
  { pane_id: 'w3V:p8', tab_id: 'w3V:t3', focused: true },
] } });

function fakeHerdr() {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'pane' && args[1] === 'list') return paneList;
    if (args[0] === 'pane' && args[1] === 'split') return JSON.stringify({ result: { pane: { pane_id: 'w3V:p9' } } });
    if (args[0] === 'tab' && args[1] === 'create') return JSON.stringify({ result: { root_pane: { pane_id: 'w3V:p10' }, tab: { tab_id: 'w3V:t4' } } });
    return '';
  };
  return { calls, run };
}

describe('herdr from a shell herdr did not spawn as a pane', () => {
  it('counts as inside herdr with the socket and a workspace or tab, not only with a pane id', () => {
    expect(inHerdr(agentShell)).toBe(true);
    expect(inHerdr({ HERDR_SOCKET_PATH: '/tmp/s', HERDR_WORKSPACE_ID: 'w3V' })).toBe(true);
    expect(inHerdr({ HERDR_WORKSPACE_ID: 'w3V', HERDR_TAB_ID: 'w3V:t3' })).toBe(false);
    expect(inHerdr({ HERDR_SOCKET_PATH: '/tmp/s' })).toBe(false);
  });

  it('pane: splits the focused pane of the caller\'s tab', () => {
    const { calls, run } = fakeHerdr();
    launchInHerdr('pane', agentShell, ['agenfk', 'ui', '--terminal'], { cwd: '/r', run, attempts: 1 });
    expect(calls).toContainEqual(['pane', 'list', '--workspace', 'w3V']);
    expect(calls.find(c => c[1] === 'split')?.[2]).toBe('w3V:p8');
  });

  it('pane: with no tab id, splits the focused pane of the workspace', () => {
    const { calls, run } = fakeHerdr();
    launchInHerdr('pane', { HERDR_SOCKET_PATH: '/tmp/s', HERDR_WORKSPACE_ID: 'w3V' }, ['agenfk'], { cwd: '/r', run, attempts: 1 });
    expect(calls.find(c => c[1] === 'split')?.[2]).toBe('w3V:p1');
  });

  it('tab: takes the workspace from the tab id when the workspace id is not set', () => {
    const { calls, run } = fakeHerdr();
    launchInHerdr('tab', { HERDR_SOCKET_PATH: '/tmp/s', HERDR_TAB_ID: 'w3V:t3' }, ['agenfk'], { cwd: '/r', run, attempts: 1 });
    const create = calls.find(c => c[0] === 'tab' && c[1] === 'create')!;
    expect(create.slice(create.indexOf('--workspace'), create.indexOf('--workspace') + 2)).toEqual(['--workspace', 'w3V']);
  });

  it('pane: a malformed pane list is a clear herdr error, never a TypeError or a wrong split', () => {
    for (const bad of ['not json', '{"result":{"panes":{}}}', '{"result":{"panes":[null, 7, {"pane_id": 5, "tab_id": "w3V:t3"}]}}', '{"result":{"panes":[]}}']) {
      const calls: string[][] = [];
      const run = (args: string[]) => { calls.push(args); return args[1] === 'list' ? bad : ''; };
      expect(() => launchInHerdr('pane', agentShell, ['agenfk'], { cwd: '/r', run, attempts: 1 })).toThrow(/herdr listed no pane/);
      expect(calls.some(c => c[1] === 'split')).toBe(false);
    }
  });

  it('pane: a herdr pane still splits itself, without listing panes', () => {
    const { calls, run } = fakeHerdr();
    launchInHerdr('pane', { ...agentShell, HERDR_PANE_ID: 'w3V:p7' }, ['agenfk'], { cwd: '/r', run, attempts: 1 });
    expect(calls.some(c => c[1] === 'list')).toBe(false);
    expect(calls.find(c => c[1] === 'split')?.[2]).toBe('w3V:p7');
  });
});

const runBoard = vi.fn(async () => {});
vi.mock('../board/run.js', () => ({ runBoard, parseKeys: () => [] }));
vi.mock('../board/run', () => ({ runBoard, parseKeys: () => [] }));
vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>();
  return { ...actual, execSync: vi.fn(() => { throw new Error('must not open a browser'); }), execFileSync: vi.fn(() => { throw new Error('no herdr here'); }) };
});

describe('ui --terminal tab|pane never falls back to running in place', () => {
  beforeEach(() => {
    runBoard.mockClear();
    for (const k of ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'HERDR_WORKSPACE_ID', 'HERDR_TAB_ID']) delete process.env[k];
    process.exitCode = undefined;
  });

  it('outside herdr, --terminal pane exits 1 and does not run the board in this shell', async () => {
    const { program } = await import('../index');
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', 'pane', '--project', 'p1']);
    expect(process.exitCode).toBe(1);
    expect(runBoard).not.toHaveBeenCalled();
    process.exitCode = undefined;
  });

  it('when herdr fails to open it, --terminal tab exits 1 and does not run the board in this shell', async () => {
    Object.assign(process.env, agentShell);
    const { program } = await import('../index');
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', 'tab', '--project', 'p1']);
    expect(process.exitCode).toBe(1);
    expect(runBoard).not.toHaveBeenCalled();
    process.exitCode = undefined;
  });
});
