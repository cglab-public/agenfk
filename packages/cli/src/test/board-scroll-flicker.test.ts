/**
 * GH-458 — the terminal board: ↓/↑ and the mouse wheel walk every card, across
 * columns, and repaints write only what changed, inside one synchronized frame.
 */
import { describe, it, expect, vi } from 'vitest';
import { buildBoard, type BoardItem, type BoardFlow } from '../board/model';
import { initialView, reduceKey, reduceMouse } from '../board/keys';
import { createBoardController } from '../board/controller';

const flow: BoardFlow = {
  steps: [
    { name: 'TODO', label: 'To Do', order: 0, isAnchor: true },
    { name: 'IN_PROGRESS', label: 'In Progress', order: 1 },
    { name: 'REFACTOR', label: 'Refactor', order: 2 },
    { name: 'REVIEW', label: 'Review', order: 3 },
    { name: 'DONE', label: 'Done', order: 4, isAnchor: true },
  ],
};
const item = (id: string, status: string, updatedAt: string): BoardItem => ({ id, type: 'TASK', title: `title ${id}`, status, updatedAt });
// REFACTOR is empty: moving across columns must skip it.
const items = [
  item('aaaaaaaa1', 'IN_PROGRESS', '2026-12-03T00:00:00Z'),
  item('bbbbbbbb2', 'IN_PROGRESS', '2026-12-02T00:00:00Z'),
  item('cccccccc3', 'REVIEW', '2026-12-01T00:00:00Z'),
];
const board = buildBoard(flow, items);
const at = (col: number, row: number) => ({ ...initialView(board), col, row });

describe('↓/↑ and the wheel cross columns', () => {
  it('↓ on the last card of a column moves to the first card of the next column with cards', () => {
    expect(reduceKey(board, at(1, 1), 'down').view).toMatchObject({ col: 3, row: 0 });
    expect(reduceKey(board, at(1, 1), 'j').view).toMatchObject({ col: 3, row: 0 });
  });
  it('↑ on the first card of a column moves to the last card of the previous column with cards', () => {
    expect(reduceKey(board, at(3, 0), 'up').view).toMatchObject({ col: 1, row: 1 });
    expect(reduceKey(board, at(3, 0), 'k').view).toMatchObject({ col: 1, row: 1 });
  });
  it('the mouse wheel does the same', () => {
    expect(reduceMouse(board, at(1, 1), { kind: 'wheeldown' }).view).toMatchObject({ col: 3, row: 0 });
    expect(reduceMouse(board, at(3, 0), { kind: 'wheelup' }).view).toMatchObject({ col: 1, row: 1 });
  });
  it('stops at the very first and very last card', () => {
    expect(reduceKey(board, at(3, 0), 'down').view).toMatchObject({ col: 3, row: 0 });
    expect(reduceKey(board, at(1, 0), 'up').view).toMatchObject({ col: 1, row: 0 });
  });
  it('the wheel walks across columns through the controller: two wheel-downs from the first card reach Review', async () => {
    const fetchItem = vi.fn(async () => ({}));
    const c = createBoardController({ write: () => {}, size: () => ({ width: 50, height: 40 }), fetchItem, onEffect: vi.fn() });
    c.setData({ flow, items });
    // SGR 65 = wheel down, anywhere on screen; Enter opens the selected card.
    c.input('\u001b[<65;5;5M\u001b[<65;5;5M\r');
    expect(fetchItem).toHaveBeenCalledWith('cccccccc3');
    c.close();
  });
});

/** A tiny terminal: applies what the controller wrote, returns the visible rows. */
function terminal() {
  const rows: string[] = [];
  let r = 0;
  return {
    feed(s: string) {
      for (const tok of s.match(/\u001b\[[0-9;?]*[A-Za-z]|\r\n|[^\u001b\r]+|[\s\S]/g) ?? []) {
        if (tok === '\r\n') r++;
        else if (tok === '\u001b[H') r = 0;
        else if (/^\u001b\[\d+;1H$/.test(tok)) r = Number(tok.slice(2, tok.indexOf(';'))) - 1;
        else if (tok === '\u001b[2K') rows[r] = '';
        else if (tok === '\u001b[J') rows.length = Math.min(rows.length, r + 1);
        else if (tok.startsWith('\u001b')) continue;
        else rows[r] = (rows[r] ?? '') + tok;
      }
    },
    screen: () => [...rows].map(x => x ?? ''),
  };
}

describe('repaints without flicker', () => {
  function setup(width = 50, height = 30) {
    const writes: string[] = [];
    const c = createBoardController({ write: s => writes.push(s), size: () => ({ width, height }), fetchItem: vi.fn(), onEffect: vi.fn() });
    c.setData({ flow, items });
    return { c, writes };
  }

  it('wraps every frame in synchronized output, so the terminal shows it at once', () => {
    const { c, writes } = setup();
    c.input('j');
    expect(writes.length).toBeGreaterThan(1);
    for (const w of writes) {
      expect(w.startsWith('\u001b[?2026h')).toBe(true);
      expect(w.endsWith('\u001b[?2026l')).toBe(true);
    }
  });

  it('a repaint that changes nothing writes nothing', () => {
    const { c, writes } = setup();
    const n = writes.length;
    c.paint();
    c.paint();
    expect(writes.length).toBe(n);
  });

  it('moving the selection rewrites only the lines that changed, not the whole screen', () => {
    const { c, writes } = setup(50, 30);
    c.input('j');
    const erased = (writes[writes.length - 1].match(/\u001b\[2K/g) ?? []).length;
    expect(erased).toBeGreaterThan(0);
    expect(erased).toBeLessThan(15);
  });

  it('the screen built from the partial repaints equals a fresh full paint', () => {
    const { c, writes } = setup(50, 30);
    c.input('jjkj');
    const t = terminal();
    for (const w of writes) t.feed(w);

    // The same final state, painted whole by a new controller.
    const full: string[] = [];
    const g = createBoardController({ write: s => full.push(s), size: () => ({ width: 50, height: 30 }), fetchItem: vi.fn(), onEffect: vi.fn() });
    g.setData({ flow, items });
    g.input('jjkj');
    g.repaintAll();
    const ref2 = terminal();
    ref2.feed(full[full.length - 1]);
    expect(ref2.screen().join('\n')).toContain('cccccccc');
    expect(t.screen()).toEqual(ref2.screen());
  });

  it('a resize repaints everything', () => {
    let width = 50;
    const writes: string[] = [];
    const c = createBoardController({ write: s => writes.push(s), size: () => ({ width, height: 30 }), fetchItem: vi.fn(), onEffect: vi.fn() });
    c.setData({ flow, items });
    width = 60;
    c.paint();
    expect(writes[writes.length - 1]).toContain('\u001b[H');
    expect((writes[writes.length - 1].match(/\u001b\[2K/g) ?? []).length).toBe(30);
  });
});
