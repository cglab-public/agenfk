/**
 * GH-458 — `agenfk ui --terminal`: the dashboard command opens the terminal
 * board instead of a browser or the desktop app; inside herdr, beside you.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const runBoard = vi.fn(async () => {});
const launchInHerdr = vi.fn(() => 'w1:p2');
vi.mock('../board/run', () => ({ runBoard, parseKeys: () => [] }));
vi.mock('../board/run.js', () => ({ runBoard, parseKeys: () => [] }));
vi.mock('../board/herdr', () => ({ inHerdr: (env: any) => !!(env.HERDR_PANE_ID && env.HERDR_SOCKET_PATH), launchInHerdr }));
vi.mock('../board/herdr.js', () => ({ inHerdr: (env: any) => !!(env.HERDR_PANE_ID && env.HERDR_SOCKET_PATH), launchInHerdr }));
vi.mock('child_process', async (orig) => {
  const actual = await orig<typeof import('child_process')>();
  return { ...actual, execSync: vi.fn(() => { throw new Error('must not open a browser'); }), execFileSync: vi.fn(() => { throw new Error('must not open the app'); }) };
});

import { program } from '../index';

describe('agenfk ui --terminal', () => {
  beforeEach(() => {
    runBoard.mockClear();
    launchInHerdr.mockClear();
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_SOCKET_PATH;
  });

  it('--terminal runs the board here, for the given project', async () => {
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', '--project', 'p1']);
    expect(runBoard).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }));
    expect(launchInHerdr).not.toHaveBeenCalled();
  });

  it('--terminal with no mode stays plain even inside herdr', async () => {
    process.env.HERDR_PANE_ID = 'w1:p1';
    process.env.HERDR_SOCKET_PATH = '/tmp/s';
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', '--project', 'p1']);
    expect(runBoard).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1' }));
    expect(launchInHerdr).not.toHaveBeenCalled();
  });

  it('--terminal pane opens a side pane and --terminal tab a new tab, each relaunching ui --terminal plain', async () => {
    process.env.HERDR_PANE_ID = 'w1:p1';
    process.env.HERDR_SOCKET_PATH = '/tmp/s';
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', 'pane', '--project', 'p1']);
    expect(launchInHerdr).toHaveBeenLastCalledWith('pane', expect.anything(), expect.anything(), expect.anything());
    const argv = launchInHerdr.mock.calls[0][2] as string[];
    expect(argv.slice(2)).toEqual(['ui', '--terminal', '--project', 'p1']);
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', 'tab', '--project', 'p1', '--open', 'abc12345']);
    expect(launchInHerdr).toHaveBeenLastCalledWith('tab', expect.anything(), expect.anything(), expect.anything());
    expect((launchInHerdr.mock.calls[1][2] as string[]).slice(2)).toEqual(['ui', '--terminal', '--project', 'p1', '--open', 'abc12345']);
    expect(runBoard).not.toHaveBeenCalled();
  });

  it('refuses a mode other than tab or pane', async () => {
    process.exitCode = undefined;
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', 'side', '--project', 'p1']);
    expect(process.exitCode).toBe(1);
    expect(runBoard).not.toHaveBeenCalled();
    expect(launchInHerdr).not.toHaveBeenCalled();
    process.exitCode = undefined;
  });

  it('with --open, starts the board filtered to that card', async () => {
    await program.parseAsync(['node', 'agenfk', 'ui', '--terminal', '--project', 'p1', '--open', 'abc12345']);
    expect(runBoard).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', filter: 'abc12345' }));
  });

  it('there is no separate board command: everything is under ui --terminal', () => {
    expect(program.commands.map(c => c.name())).not.toContain('board');
  });
});
