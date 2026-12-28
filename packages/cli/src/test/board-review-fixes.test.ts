/** GH-458 — fixes from the second independent review of the terminal board. */
import { describe, it, expect } from 'vitest';
import { buildBoard, type BoardFlow } from '../board/model';
import { reduceKey, initialView } from '../board/keys';
import { parseKeys } from '../board/keys-input';
import { seedLive } from '../board/live';
import { cellWidth, take } from '../board/render';

const flow: BoardFlow = { steps: [{ name: 'TODO', label: 'To Do', order: 0, isAnchor: true }, { name: 'IN_PROGRESS', label: 'In Progress', order: 1 }, { name: 'DONE', label: 'Done', order: 2, isAnchor: true }] };
const board = buildBoard(flow, [{ id: 'a1', type: 'TASK', title: 'A', status: 'IN_PROGRESS' }], {});

describe('quitting from the details view', () => {
  const details = { ...initialView(board), mode: 'details' as const };
  it('ctrl-c quits, since raw mode sends no SIGINT', () => {
    expect(reduceKey(board, details, 'ctrl-c').effect).toEqual({ kind: 'quit' });
  });
  it('q quits too', () => {
    expect(reduceKey(board, details, 'q').effect).toEqual({ kind: 'quit' });
  });
  it('another key still goes back', () => {
    const r = reduceKey(board, details, 'x');
    expect(r.effect).toBeUndefined();
    expect(r.view.mode).toBe('board');
  });
});

describe('unknown SS3 sequences', () => {
  it('ESC O q (keypad 1 in application mode) is skipped whole, never a q', () => {
    expect(parseKeys('\u001bOq')).toEqual([]);
    expect(parseKeys('\u001bOqj')).toEqual(['j']);
  });
  it('SS3 arrows still parse', () => {
    expect(parseKeys('\u001bOA')).toEqual(['up']);
  });
});

describe('live seeding takes the newest runs', () => {
  it('with more than 20 running runs in the API order (oldest first), the newest one is asked about', async () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const runs = Array.from({ length: 25 }, (_, i) => ({
      id: `r${i}`, itemId: `item${i}`, status: 'running',
      startedAt: new Date(now - (25 - i) * 60_000).toISOString(),
    }));
    const asked: string[] = [];
    const seen = await seedLive(runs, async id => {
      asked.push(id);
      return id === 'r24' ? [{ ts: new Date(now - 1000).toISOString() }] : [];
    }, now);
    expect(asked).toContain('r24');
    expect(asked).not.toContain('r0');
    expect(seen).toEqual([{ itemId: 'item24', at: now - 1000 }]);
  });
});

describe('emoji presentation selector (VS16)', () => {
  it('a text-default symbol followed by U+FE0F takes two cells', () => {
    expect(cellWidth('\u2764\uFE0F')).toBe(2);
    expect(cellWidth('\u2714\uFE0Fok')).toBe(4);
  });
  it('take never splits it to overflow the width', () => {
    expect(cellWidth(take('\u2764\uFE0F\u2764\uFE0F\u2764\uFE0F', 5))).toBeLessThanOrEqual(5);
    expect(take('a\u2764\uFE0F', 2)).toBe('a');
  });
});
