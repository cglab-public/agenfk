/** GH-458 — when the board may take over the terminal, and when it prints once. */
import { describe, it, expect, vi } from 'vitest';
import { isInteractive } from '../board/tty';

describe('isInteractive', () => {
  it('a real terminal on both ends is interactive', () => {
    expect(isInteractive({ stdinTTY: true, stdoutTTY: true, term: 'xterm-256color' })).toBe(true);
  });
  it('piped either way is not', () => {
    expect(isInteractive({ stdinTTY: false, stdoutTTY: true, term: 'xterm' })).toBe(false);
    expect(isInteractive({ stdinTTY: true, stdoutTTY: false, term: 'xterm' })).toBe(false);
  });
  it('TERM=dumb (an agent tool shell\'s pty) is not, so the board prints once and exits', () => {
    expect(isInteractive({ stdinTTY: true, stdoutTTY: true, term: 'dumb' })).toBe(false);
  });
});

vi.mock('axios', () => ({
  default: {
    get: vi.fn(async (url: string) => {
      if (url.endsWith('/flow')) return { data: { steps: [{ name: 'TODO', label: 'To Do', order: 0, isAnchor: true }, { name: 'IN_PROGRESS', label: 'In Progress', order: 1 }] } };
      if (url.includes('/items')) return { data: [{ id: 'aaaaaaaa1', type: 'TASK', title: 'One card', status: 'IN_PROGRESS' }] };
      return { data: [] };
    }),
  },
}));

describe('runBoard on TERM=dumb', () => {
  it('prints the board once and returns, without raw mode or the alternate screen, even on a pty', async () => {
    const { runBoard } = await import('../board/run');
    const saved = { term: process.env.TERM, inTTY: process.stdin.isTTY, outTTY: process.stdout.isTTY, raw: (process.stdin as any).setRawMode };
    const setRawMode = vi.fn();
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((s: any) => { written.push(String(s)); return true; }) as any);
    try {
      process.env.TERM = 'dumb';
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      (process.stdin as any).setRawMode = setRawMode;
      await runBoard({ apiUrl: 'http://x', projectId: 'p1', selfArgv: [] });
    } finally {
      write.mockRestore();
      process.env.TERM = saved.term;
      Object.defineProperty(process.stdin, 'isTTY', { value: saved.inTTY, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: saved.outTTY, configurable: true });
      (process.stdin as any).setRawMode = saved.raw;
    }
    expect(setRawMode).not.toHaveBeenCalled();
    const all = written.join('');
    expect(all).not.toContain('\u001b[?1049h');
    expect(all).toContain('One card');
  });
});
