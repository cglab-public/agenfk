/** GH-458 — copying a card's id from the terminal board. */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildBoard, type BoardFlow, type BoardItem } from '../board/model';
import { reduceKey, reduceMouse, initialView } from '../board/keys';
import { layoutBoard, stripAnsi } from '../board/render';
import { createBoardController } from '../board/controller';
import { copyText, clipboardCommands, runTool } from '../board/clipboard';

const flow: BoardFlow = { steps: [{ name: 'IN_PROGRESS', label: 'In Progress', order: 0 }] };
const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-2222-4222-8222-222222222222';
const card = (id: string, updatedAt: string): BoardItem => ({ id, type: 'TASK', title: `title ${id[0]}`, status: 'IN_PROGRESS', updatedAt });
const items = [card(A, '2026-12-02T00:00:00Z'), card(B, '2026-12-01T00:00:00Z')];
const board = buildBoard(flow, items);

describe('the c key', () => {
  it('copies the full id of the selected card and leaves the view as it was', () => {
    const view = { ...initialView(board), row: 1 };
    expect(reduceKey(board, view, 'c')).toEqual({ view, effect: { kind: 'copy', itemId: B } });
  });

  it('does nothing on a board with no card to copy', () => {
    const empty = buildBoard(flow, []);
    expect(reduceKey(empty, initialView(empty), 'c').effect).toBeUndefined();
  });

  it('is an ordinary letter while a filter is being typed', () => {
    const r = reduceKey(board, { ...initialView(board), mode: 'filter' }, 'c');
    expect(r.effect).toBeUndefined();
    expect(r.view.filterInput).toBe('c');
  });

  it('keeps its pill in a side pane 45 columns wide', () => {
    const { lines } = layoutBoard(board, initialView(board), { width: 45, height: 20, style: 'tiles' });
    expect(stripAnsi(lines[lines.length - 1])).toContain(' c  copy ');
  });

  it('has a pill in the footer, still there at 80 columns with every other one, and clicking it copies', () => {
    const view = initialView(board);
    const { lines, hits } = layoutBoard(board, view, { width: 80, height: 20, style: 'tiles' });
    const foot = stripAnsi(lines[lines.length - 1]);
    expect(foot).toContain(' c  copy ');
    expect(foot).toContain('project');
    const pill = hits.find(h => h.target.kind === 'key' && h.target.key === 'c')!;
    expect(reduceMouse(board, view, { kind: 'click', target: pill.target }).effect).toEqual({ kind: 'copy', itemId: A });
  });
});

describe('in a card\'s details', () => {
  const setup = async () => {
    const onEffect = vi.fn();
    let screen = '';
    const ctl = createBoardController({
      write: f => { screen += f; },
      size: () => ({ width: 100, height: 20 }),
      fetchItem: async id => ({ id, type: 'TASK', title: 'shown' }),
      onEffect,
    });
    ctl.setData({ flow, items });
    ctl.input('\r');
    await vi.waitFor(() => expect(stripAnsi(screen)).toContain('shown'));
    return { ctl, onEffect, screen: () => stripAnsi(screen), clear: () => { screen = ''; } };
  };

  it('c copies the card shown and stays in the details; the footer says so', async () => {
    const { ctl, onEffect, screen, clear } = await setup();
    expect(screen()).toMatch(/c: copy id/);
    ctl.input('c');
    expect(onEffect).toHaveBeenCalledWith({ kind: 'copy', itemId: A });
    clear();
    ctl.repaintAll();
    expect(screen()).toContain('shown');
  });

  it('clicking "c: copy id" copies too, and a click elsewhere still goes back', async () => {
    const { ctl, onEffect, screen, clear } = await setup();
    ctl.input('\u001b[<0;3;20M');
    expect(onEffect).toHaveBeenCalledWith({ kind: 'copy', itemId: A });
    clear();
    ctl.input('\u001b[<0;3;5M');
    expect(screen()).toContain('title a');
    expect(onEffect).toHaveBeenCalledTimes(1);
  });

  it('copies the card shown even when the board reordered under it', async () => {
    const { ctl, onEffect } = await setup();
    ctl.setData({ flow, items: [card(A, '2026-12-02T00:00:00Z'), card(B, '2026-12-09T00:00:00Z')] });
    ctl.input('c');
    expect(onEffect).toHaveBeenCalledWith({ kind: 'copy', itemId: A });
  });
});

describe('copyText', () => {
  const OSC = `\u001b]52;c;${Buffer.from(A).toString('base64')}\u0007`;
  const io = (over: Partial<Parameters<typeof copyText>[1]> = {}) => ({
    platform: 'darwin' as NodeJS.Platform, env: {} as NodeJS.ProcessEnv, run: vi.fn(async () => true), write: vi.fn(), ...over,
  });

  it('uses the system clipboard', async () => {
    const o = io();
    expect(await copyText(A, o)).toBe('system');
    expect(o.run).toHaveBeenCalledWith(['pbcopy'], A);
    expect(o.write).not.toHaveBeenCalled();
  });

  it('asks the terminal when no clipboard tool works', async () => {
    const o = io({ platform: 'linux', env: { DISPLAY: ':0' }, run: vi.fn(async () => false) });
    expect(await copyText(A, o)).toBe('terminal');
    expect(o.write).toHaveBeenCalledWith(OSC);
  });

  it('asks the terminal over SSH: the clipboard tool there is the wrong machine\'s', async () => {
    const o = io({ env: { SSH_CONNECTION: '10.0.0.1 1 10.0.0.2 22' } });
    expect(await copyText(A, o)).toBe('terminal');
    expect(o.run).not.toHaveBeenCalled();
    expect(o.write).toHaveBeenCalledWith(OSC);
  });

  it('picks each platform\'s tools', () => {
    expect(clipboardCommands('win32', {})).toEqual([['clip']]);
    expect(clipboardCommands('linux', { WAYLAND_DISPLAY: 'wayland-0' })[0]).toEqual(['wl-copy']);
    expect(clipboardCommands('linux', { DISPLAY: ':0' })[0]).toEqual(['xclip', '-selection', 'clipboard']);
    expect(clipboardCommands('linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toContainEqual(['clip.exe']);
    expect(clipboardCommands('linux', {})).toEqual([]);
  });
});

describe('runTool', () => {
  it('hands the text to the tool and reports success', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'copy-id-'));
    try {
      const file = join(dir, 'out');
      const js = "process.stdin.pipe(require('fs').createWriteStream(process.argv[1]))";
      expect(await runTool([process.execPath, '-e', js, file], A)).toBe(true);
      expect(readFileSync(file, 'utf8')).toBe(A);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports failure for a tool that is missing or exits non-zero', async () => {
    expect(await runTool(['agenfk-no-such-clipboard-tool'], A)).toBe(false);
    expect(await runTool([process.execPath, '-e', 'process.exit(1)'], A)).toBe(false);
  });
});
