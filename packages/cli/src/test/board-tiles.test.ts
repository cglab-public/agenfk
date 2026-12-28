/**
 * GH-458 task 37dfa5f9 — the interactive board is visual and takes the mouse:
 * bordered card tiles, coloured column bars, clickable pills, and SGR mouse
 * clicks / wheel. The stateful terminal side lives in a controller with its
 * I/O injected, so quitting and late answers can be pinned without a TTY.
 */
import { describe, it, expect, vi } from 'vitest';
import { buildBoard, type BoardItem, type BoardFlow } from '../board/model';
import { layoutBoard, renderBoard, stripAnsi, hitAt, cardTile } from '../board/render';
import { initialView, reduceMouse } from '../board/keys';
import { parseKeys } from '../board/run';
import { createBoardController } from '../board/controller';

const flow: BoardFlow = {
  steps: [
    { name: 'TODO', label: 'To Do', order: 0, isAnchor: true },
    { name: 'IN_PROGRESS', label: 'In Progress', order: 1 },
    { name: 'REVIEW', label: 'Review', order: 2 },
    { name: 'DONE', label: 'Done', order: 3, isAnchor: true },
  ],
};

function item(over: Partial<BoardItem> & { id: string }): BoardItem {
  return { type: 'TASK', title: `title ${over.id}`, status: 'IN_PROGRESS', updatedAt: '2026-12-01T00:00:00Z', ...over };
}

const screenCells = (s: string) => [...stripAnsi(s)].reduce((w, ch) => w + (/[\u4e00-\u9fff]|\p{Emoji_Presentation}/u.test(ch) ? 2 : 1), 0);

const items = [
  item({ id: 'aaaaaaaa1', type: 'STORY', title: 'Working card', externalId: 'GH-458', updatedAt: '2026-12-03T00:00:00Z' }),
  item({ id: 'bbbbbbbb2', title: 'A second card with a much longer title that will need two lines to show', updatedAt: '2026-12-02T00:00:00Z' }),
  item({ id: 'cccccccc3', status: 'REVIEW', title: 'Reviewed card' }),
  item({ id: 'dddddddd4', status: 'DONE' }),
];
const board = buildBoard(flow, items);

function tiles(width: number, height = 40, view = initialView(board)) {
  return layoutBoard(board, view, { width, height, style: 'tiles' });
}

describe('tiles layout', () => {
  it('draws each card as a bordered tile: type badge, id and issue key on the top border, title inside', () => {
    for (const width of [44, 120]) {
      const text = tiles(width).lines.map(stripAnsi);
      const top = text.find(l => l.includes('aaaaaaaa'))!;
      expect(top).toMatch(/[╭┏]/);
      expect(top).toContain(' S ');
      expect(top).toContain('GH-458');
      const i = text.indexOf(top);
      expect(text[i + 1]).toContain('Working card');
      expect(text.slice(i, i + 5).some(l => /[╰┗]/.test(l))).toBe(true);
    }
  });

  it('draws every line of a tile exactly the tile width, with or without an issue key, selected or not', () => {
    for (const width of [20, 31, 44]) {
      for (const it of [item({ id: 'aaaaaaaa1', externalId: 'GH-458' }), item({ id: 'bbbbbbbb2' }), item({ id: 'c', externalId: 'CGLAB-16300' })]) {
        for (const sel of [false, true]) {
          for (const depth of [0, 1]) {
            const lines = cardTile(it, depth, width, sel, s => s);
            for (const l of lines) expect(screenCells(l)).toBe(width);
          }
        }
      }
    }
  });

  it('wraps a long title over two lines inside the tile', () => {
    const text = tiles(44).lines.map(stripAnsi);
    const i = text.findIndex(l => l.includes('bbbbbbbb'));
    expect(text[i + 1]).toMatch(/A second card/);
    expect(text[i + 2]).toMatch(/\w/);
    expect(text[i + 2]).not.toMatch(/[╰┗]/);
  });

  it('marks the selected tile with a heavy border and only that one', () => {
    const text = tiles(120).lines.map(stripAnsi).join('\n');
    expect(text.match(/┏/g)?.length).toBe(1);
    const sel = tiles(120).lines.map(stripAnsi).find(l => l.includes('┏'))!;
    expect(sel).toContain('aaaaaaaa');
  });

  it('puts each open column under a header bar naming it and its count, and the anchors in pills', () => {
    for (const width of [44, 120]) {
      const text = tiles(width).lines.map(stripAnsi).join('\n');
      expect(text).toMatch(/In Progress\s+2/);
      expect(text).toMatch(/Review\s+1/);
      expect(text).toMatch(/To Do 0/);
      expect(text).toMatch(/Done 1/);
    }
  });

  it('never draws past the width (in screen cells) or the height, emoji and CJK titles included', () => {
    const wide = buildBoard(flow, [
      item({ id: 'e1', title: '🚀 Deploy ✅ '.repeat(10) }),
      item({ id: 'e2', title: '界'.repeat(60), externalId: 'CGLAB-163' }),
      ...Array.from({ length: 30 }, (_, i) => item({ id: `n${i}` })),
    ]);
    for (const width of [30, 44, 57, 120, 200]) {
      const { lines } = layoutBoard(wide, initialView(wide), { width, height: 25, style: 'tiles' });
      expect(lines.length).toBeLessThanOrEqual(25);
      for (const l of lines) expect(screenCells(l)).toBeLessThanOrEqual(width);
    }
  });

  it('scrolls so the selected tile stays fully on screen', () => {
    const many = buildBoard(flow, Array.from({ length: 40 }, (_, i) => item({ id: `id${String(i).padStart(6, '0')}`, title: `card ${i}`, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 80 - i)).toISOString() })));
    const view = { ...initialView(many), row: 30 };
    for (const width of [44, 120]) {
      const text = layoutBoard(many, view, { width, height: 20, style: 'tiles' }).lines.map(stripAnsi);
      const i = text.findIndex(l => l.includes('┏'));
      expect(i).toBeGreaterThanOrEqual(0);
      expect(text[i + 1]).toContain('card 30');
      expect(text.slice(i).some(l => l.includes('┗'))).toBe(true);
    }
  });

  it('compact stays the default style, one line per card, for --once and pipes', () => {
    const text = renderBoard(board, initialView(board), { width: 120, height: 30 }).map(stripAnsi).join('\n');
    expect(text).not.toMatch(/[╭┏]/);
    expect(text).toContain('Working card');
  });
});

describe('hit regions', () => {
  it('maps every cell of a tile to that card', () => {
    for (const width of [44, 120]) {
      const { lines, hits } = tiles(width);
      const y = lines.map(stripAnsi).findIndex(l => l.includes('cccccccc'));
      const x = stripAnsi(lines[y]).indexOf('cccccccc');
      expect(hitAt(hits, x, y)).toEqual({ kind: 'card', col: 2, row: 0 });
      expect(hitAt(hits, x, y + 1)).toEqual({ kind: 'card', col: 2, row: 0 });
    }
  });

  it('maps the anchor pills and the footer key pills', () => {
    const { lines, hits } = tiles(120);
    const text = lines.map(stripAnsi);
    const py = text.findIndex(l => l.includes('Done 1'));
    expect(hitAt(hits, text[py].indexOf('Done 1'), py)).toEqual({ kind: 'anchors' });
    const fy = text.length - 1;
    const qx = text[fy].indexOf('quit');
    expect(hitAt(hits, qx, fy)).toEqual({ kind: 'key', key: 'q' });
  });

  it('empty space hits nothing', () => {
    const { hits } = tiles(120, 40);
    expect(hitAt(hits, 119, 35)).toBeUndefined();
  });
});

describe('mouse input', () => {
  it('parses SGR mouse presses (1-based) into 0-based events, and ignores releases', () => {
    expect(parseKeys('\u001b[<0;10;5M')).toEqual(['click:9:4']);
    expect(parseKeys('\u001b[<0;10;5m')).toEqual([]);
    expect(parseKeys('\u001b[<64;3;7M\u001b[<65;3;7M')).toEqual(['wheelup:2:6', 'wheeldown:2:6']);
    expect(parseKeys('\u001b[<0;1;1Mq')).toEqual(['click:0:0', 'q']);
  });

  it('a click selects a card; a click on the selected card opens its details', () => {
    const v0 = initialView(board);
    const r1 = reduceMouse(board, v0, { kind: 'click', target: { kind: 'card', col: 2, row: 0 } });
    expect(r1.view.col).toBe(2);
    expect(r1.effect).toBeUndefined();
    const r2 = reduceMouse(board, r1.view, { kind: 'click', target: { kind: 'card', col: 2, row: 0 } });
    expect(r2.effect).toEqual({ kind: 'details', itemId: 'cccccccc3' });
  });

  it('the wheel moves the selection; the anchor pill toggles TODO/DONE; a key pill acts like its key', () => {
    const v0 = initialView(board);
    expect(reduceMouse(board, v0, { kind: 'wheeldown' }).view.row).toBe(1);
    expect(reduceMouse(board, { ...v0, row: 1 }, { kind: 'wheelup' }).view.row).toBe(0);
    expect(reduceMouse(board, v0, { kind: 'click', target: { kind: 'anchors' } }).view.showAnchors).toBe(true);
    expect(reduceMouse(board, v0, { kind: 'click', target: { kind: 'key', key: 'q' } }).effect).toEqual({ kind: 'quit' });
  });

  it('in details mode a click anywhere goes back to the board', () => {
    const v = { ...initialView(board), mode: 'details' as const };
    expect(reduceMouse(board, v, { kind: 'click' }).view.mode).toBe('board');
  });

  it('a click on nothing does nothing', () => {
    const v = initialView(board);
    expect(reduceMouse(board, v, { kind: 'click' })).toEqual({ view: v });
  });
});

describe('createBoardController', () => {
  function setup(fetchItem = vi.fn()) {
    const writes: string[] = [];
    const effects: any[] = [];
    const c = createBoardController({
      write: s => writes.push(s),
      size: () => ({ width: 120, height: 40 }),
      fetchItem,
      onEffect: e => effects.push(e),
    });
    c.setData({ flow, items });
    return { c, writes, effects };
  }
  const screen = (writes: string[]) => stripAnsi(writes[writes.length - 1] ?? '');

  it('paints tiles, and a mouse click on a card selects it', () => {
    const { c, writes } = setup();
    expect(screen(writes)).toContain('┏');
    const lines = screen(writes).split('\r\n');
    const y = lines.findIndex(l => l.includes('cccccccc'));
    const x = lines[y].indexOf('cccccccc');
    c.input(`\u001b[<0;${x + 1};${y + 1}M`);
    const after = screen(writes).split('\r\n');
    expect(after.find(l => l.includes('┏'))).toContain('cccccccc');
  });

  it('forwards quit, open and project to the caller', () => {
    const { c, effects } = setup();
    c.input('o');
    c.input('p');
    c.input('q');
    expect(effects).toEqual([{ kind: 'open', itemId: 'aaaaaaaa1' }, { kind: 'project' }, { kind: 'quit' }]);
  });

  it('shows the details the server returns for the selected card', async () => {
    const fetchItem = vi.fn().mockResolvedValue({ id: 'aaaaaaaa1', type: 'STORY', title: 'Working card', status: 'IN_PROGRESS', description: 'the description' });
    const { c, writes } = setup(fetchItem);
    c.input('\r');
    await vi.waitFor(() => expect(screen(writes)).toContain('the description'));
  });

  it('drops a slow answer for an earlier card instead of showing it over the latest one', async () => {
    let answerA!: (v: any) => void;
    const fetchItem = vi.fn()
      .mockImplementationOnce(() => new Promise(r => { answerA = r; }))
      .mockResolvedValueOnce({ id: 'bbbbbbbb2', type: 'TASK', title: 'B', status: 'IN_PROGRESS', description: 'about B' });
    const { c, writes } = setup(fetchItem);
    c.input('\r');          // details of A (pending)
    c.input('\u001b');      // back
    c.input('\u001b[B');    // down to B
    c.input('\r');          // details of B
    await vi.waitFor(() => expect(screen(writes)).toContain('about B'));
    answerA({ id: 'aaaaaaaa1', type: 'STORY', title: 'A', status: 'IN_PROGRESS', description: 'about A' });
    await new Promise(r => setTimeout(r, 10));
    expect(screen(writes)).toContain('about B');
    expect(screen(writes)).not.toContain('about A');
  });

  it('writes nothing once closed, even when an answer arrives afterwards', async () => {
    let answer!: (v: any) => void;
    const { c, writes } = setup(vi.fn().mockImplementation(() => new Promise(r => { answer = r; })));
    c.input('\r');
    c.close();
    const n = writes.length;
    answer({ id: 'aaaaaaaa1', type: 'STORY', title: 'A', status: 'IN_PROGRESS' });
    c.setData({ flow, items });
    c.setStatus('live');
    await new Promise(r => setTimeout(r, 10));
    expect(writes.length).toBe(n);
  });
});

describe('cards being worked on now', () => {
  it('a card is live for 90s after its last run event, the web board rule', async () => {
    const { createLiveTracker, LIVE_TTL_MS } = await import('../board/live');
    expect(LIVE_TTL_MS).toBe(90_000);
    let now = 1_000_000;
    const t = createLiveTracker(() => now);
    t.touch('a', now);
    expect(t.ids()).toEqual(['a']);
    now += 89_000;
    expect(t.ids()).toEqual(['a']);
    now += 2_000;
    expect(t.ids()).toEqual([]);
  });

  it('an older event never pushes a card\'s last activity back', async () => {
    const { createLiveTracker } = await import('../board/live');
    const now = 1_000_000;
    const t = createLiveTracker(() => now);
    t.touch('a', now - 10_000);
    t.touch('a', now - 200_000);
    expect(t.ids()).toEqual(['a']);
  });

  it('seeds from the latest event of recent runs, so a board opened mid-run shows it at once', async () => {
    const { seedLive } = await import('../board/live');
    const now = Date.parse('2026-12-20T12:00:00Z');
    const runs = [
      { id: 'r1', itemId: 'busy', status: 'running', startedAt: '2026-12-20T11:00:00Z' },
      { id: 'r2', itemId: 'stale', status: 'running', startedAt: '2026-12-20T10:00:00Z' },
      { id: 'r3', itemId: 'ancient', status: 'running', startedAt: '2026-11-01T00:00:00Z' },
    ];
    const events: Record<string, Array<{ ts: string }>> = {
      r1: [{ ts: '2026-12-20T11:30:00Z' }, { ts: '2026-12-20T11:59:30Z' }],
      r2: [{ ts: '2026-12-20T10:05:00Z' }],
      r3: [{ ts: '2026-12-20T11:59:59Z' }],
    };
    const fetchEvents = vi.fn(async (id: string) => events[id]);
    const seen = await seedLive(runs, fetchEvents, now);
    expect(seen).toEqual([{ itemId: 'busy', at: Date.parse('2026-12-20T11:59:30Z') }]);
    // A run started more than a day ago is not asked about: the hook never closes runs,
    // so 'running' alone says nothing and their event lists only grow.
    expect(fetchEvents).not.toHaveBeenCalledWith('r3');
  });

  it('a seed that fails for one run still reports the others', async () => {
    const { seedLive } = await import('../board/live');
    const now = Date.parse('2026-12-20T12:00:00Z');
    const runs = [
      { id: 'bad', itemId: 'x', status: 'running', startedAt: '2026-12-20T11:00:00Z' },
      { id: 'ok', itemId: 'y', status: 'running', startedAt: '2026-12-20T11:00:00Z' },
    ];
    const fetchEvents = async (id: string) => { if (id === 'bad') throw new Error('500'); return [{ ts: '2026-12-20T11:59:00Z' }]; };
    expect((await seedLive(runs, fetchEvents, now)).map(s => s.itemId)).toEqual(['y']);
  });

  it('marks a live tile with the working icon and leaves the others plain', () => {
    const live = new Set(['cccccccc3']);
    for (const width of [44, 120]) {
      const { lines } = layoutBoard(board, initialView(board), { width, height: 40, style: 'tiles', liveIds: live, liveFrame: '◐' });
      const text = lines.map(stripAnsi);
      const top = text.find(l => l.includes('cccccccc'))!;
      expect(top).toContain('◐');
      expect(text.filter(l => l.includes('◐')).length).toBe(1);
      for (const l of lines) expect(screenCells(l)).toBeLessThanOrEqual(width);
    }
  });

  it('keeps every line of a live tile exactly the tile width', () => {
    for (const width of [20, 31, 44]) {
      for (const sel of [false, true]) {
        const lines = cardTile(item({ id: 'aaaaaaaa1', externalId: 'GH-458' }), 0, width, sel, s => s, '◐');
        for (const l of lines) expect(screenCells(l)).toBe(width);
      }
    }
  });

  it('marks a live card in the compact list too', () => {
    const text = renderBoard(board, initialView(board), { width: 50, height: 30, liveIds: new Set(['cccccccc3']) }).map(stripAnsi);
    expect(text.find(l => l.includes('Reviewed card'))).toMatch(/●/);
    expect(text.find(l => l.includes('Working card'))).not.toMatch(/●/);
  });

  it('the controller repaints with the marker when the live set changes', () => {
    const writes: string[] = [];
    const c = createBoardController({ write: s => writes.push(s), size: () => ({ width: 120, height: 40 }), fetchItem: vi.fn(), onEffect: vi.fn() });
    c.setData({ flow, items });
    expect(stripAnsi(writes[writes.length - 1])).not.toMatch(/[◐◓◑◒]/);
    c.setLive(new Set(['cccccccc3']));
    expect(stripAnsi(writes[writes.length - 1])).toMatch(/[◐◓◑◒]/);
    const before = stripAnsi(writes[writes.length - 1]).match(/[◐◓◑◒]/)![0];
    c.tick();
    expect(stripAnsi(writes[writes.length - 1]).match(/[◐◓◑◒]/)![0]).not.toBe(before);
  });
});

describe('createBoardSource run events', () => {
  it('passes each run:event card id to onRunEvent', async () => {
    const { createBoardSource } = await import('../board/source');
    const handlers: Record<string, (p: any) => void> = {};
    const sock = { on: (ev: string, fn: any) => { handlers[ev] = fn; }, close: vi.fn() };
    const onRunEvent = vi.fn();
    const src = createBoardSource({ load: async () => ({}), connect: () => sock, onData: vi.fn(), onError: vi.fn(), onRunEvent, pollMs: 60_000 });
    await src.ready;
    handlers['run:event']({ itemId: 'abc', runId: 'r', event: { ts: '2026-12-20T11:59:00Z' } });
    handlers['run:event']({ runId: 'no-item' });
    expect(onRunEvent).toHaveBeenCalledTimes(1);
    expect(onRunEvent).toHaveBeenCalledWith('abc', Date.parse('2026-12-20T11:59:00Z'));
    src.stop();
  });
});

describe('details view', () => {
  function open(desc: string, height = 40) {
    const writes: string[] = [];
    const fetchItem = vi.fn().mockResolvedValue({ id: 'aaaaaaaa1', type: 'STORY', title: 'Working card', status: 'IN_PROGRESS', description: desc, comments: [{ author: 'agent', content: '**Done** with `x`' }] });
    const c = createBoardController({ write: s => writes.push(s), size: () => ({ width: 60, height }), fetchItem, onEffect: vi.fn() });
    c.setData({ flow, items });
    c.input('\r');
    return { c, screen: () => stripAnsi(writes[writes.length - 1]).split('\r\n') };
  }

  it('formats the description and comments as Markdown, not raw syntax', async () => {
    const { screen } = open('## Why\n- one **bold** point\n- `code`');
    await vi.waitFor(() => expect(screen().join('\n')).toContain('Why'));
    const text = screen().join('\n');
    expect(text).not.toContain('## Why');
    expect(text).toContain('• one bold point');
    expect(text).toContain('Done with x');
    expect(text).not.toContain('**');
  });

  it('scrolls a long description with the arrows and the wheel, and any other key goes back', async () => {
    const desc = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n\n');
    const { c, screen } = open(desc, 20);
    await vi.waitFor(() => expect(screen().join('\n')).toContain('line 0'));
    for (let i = 0; i < 30; i++) c.input('\u001b[B');
    expect(screen().join('\n')).not.toContain('line 0\n');
    expect(screen().join('\n')).toMatch(/line 1\d/);
    c.input('\u001b[<64;5;5M');
    c.input('\u001b[A');
    expect(screen().some(l => l.includes('┏') || l.includes('╭'))).toBe(false);
    c.input('x');
    expect(screen().some(l => l.includes('┏'))).toBe(true);
  });
});
