/**
 * GH-458 — `agenfk board`: a read-only terminal Kanban for terminal-centred
 * users, and `--herdr side|tab` to open it beside the agent.
 *
 * The board is split so each part can be pinned without a TTY or a server:
 *   model  - flow + items -> columns of rows (pure)
 *   render - board + view -> lines that fit the width (pure)
 *   keys   - board + view + key -> next view and an effect (pure)
 *   herdr  - the herdr commands that open the board in a pane or tab
 *   source - refetch on the server's items_updated, poll when the socket is down
 */
import { describe, it, expect, vi } from 'vitest';
import { buildBoard, type BoardItem, type BoardFlow } from '../board/model';
import { renderBoard, cardLine, stripAnsi } from '../board/render';
import { reduceKey, initialView } from '../board/keys';
import { inHerdr, launchInHerdr } from '../board/herdr';
import { createBoardSource } from '../board/source';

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

describe('buildBoard', () => {
  it('makes one column per flow step, in flow order, whatever order the steps arrive in', () => {
    const shuffled: BoardFlow = { steps: [flow.steps[2], flow.steps[0], flow.steps[3], flow.steps[1]] };
    const board = buildBoard(shuffled, []);
    expect(board.columns.map(c => c.name)).toEqual(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE']);
  });

  it('collapses the anchor steps (TODO, DONE) to a count, and expands them on request', () => {
    const items = [item({ id: 'a', status: 'TODO' }), item({ id: 'b', status: 'DONE' }), item({ id: 'c', status: 'DONE' })];
    const board = buildBoard(flow, items);
    const done = board.columns.find(c => c.name === 'DONE')!;
    expect(done.collapsed).toBe(true);
    expect(done.count).toBe(2);
    expect(board.columns.find(c => c.name === 'IN_PROGRESS')!.collapsed).toBe(false);
    expect(buildBoard(flow, items, { showAnchors: true }).columns.find(c => c.name === 'DONE')!.collapsed).toBe(false);
  });

  it('puts PAUSED and BLOCKED cards in an extra column, and leaves ARCHIVED and TRASHED off the board', () => {
    const items = [
      item({ id: 'p', status: 'PAUSED' }),
      item({ id: 'k', status: 'BLOCKED' }),
      item({ id: 'x', status: 'ARCHIVED' }),
      item({ id: 't', status: 'TRASHED' }),
    ];
    const board = buildBoard(flow, items);
    const other = board.columns[board.columns.length - 1];
    expect(other.name).toBe('PAUSED/BLOCKED');
    expect(other.rows.map(r => r.item.id).sort()).toEqual(['k', 'p']);
    const all = board.columns.flatMap(c => c.rows.map(r => r.item.id));
    expect(all).not.toContain('x');
    expect(all).not.toContain('t');
  });

  it('has no extra column when nothing is paused or blocked', () => {
    expect(buildBoard(flow, [item({ id: 'a' })]).columns.map(c => c.name)).not.toContain('PAUSED/BLOCKED');
  });

  it('indents a child under its parent when both are in the same column', () => {
    const items = [
      item({ id: 'kid', parentId: 'story', updatedAt: '2026-12-09T00:00:00Z' }),
      item({ id: 'other', updatedAt: '2026-12-05T00:00:00Z' }),
      item({ id: 'story', type: 'STORY', updatedAt: '2026-12-01T00:00:00Z' }),
    ];
    const rows = buildBoard(flow, items).columns.find(c => c.name === 'IN_PROGRESS')!.rows;
    expect(rows.map(r => [r.item.id, r.depth])).toEqual([
      ['other', 0],
      ['story', 0],
      ['kid', 1],
    ]);
  });

  it('shows a child at the top level when its parent is in another column', () => {
    const items = [item({ id: 'story', type: 'STORY', status: 'REVIEW' }), item({ id: 'kid', parentId: 'story' })];
    const rows = buildBoard(flow, items).columns.find(c => c.name === 'IN_PROGRESS')!.rows;
    expect(rows).toEqual([{ item: expect.objectContaining({ id: 'kid' }), depth: 0 }]);
  });

  it('orders top-level cards by most recently updated first', () => {
    const items = [
      item({ id: 'old', updatedAt: '2026-01-01T00:00:00Z' }),
      item({ id: 'new', updatedAt: '2026-12-01T00:00:00Z' }),
    ];
    expect(buildBoard(flow, items).columns.find(c => c.name === 'IN_PROGRESS')!.rows.map(r => r.item.id)).toEqual(['new', 'old']);
  });

  it('filters by title, id prefix or external key, case-insensitively, keeping the counts honest', () => {
    const items = [
      item({ id: 'abc12345', title: 'Fix the picker' }),
      item({ id: 'def67890', title: 'Other thing', externalId: 'GH-458' }),
      item({ id: 'fff00000', title: 'Unrelated' }),
      item({ id: 'ddd', status: 'DONE', title: 'picker done' }),
    ];
    const ids = (f: string) => buildBoard(flow, items, { filter: f }).columns.flatMap(c => c.rows.map(r => r.item.id));
    expect(ids('PICKER')).toEqual(['abc12345']);
    expect(ids('def6')).toEqual(['def67890']);
    expect(ids('gh-458')).toEqual(['def67890']);
    expect(buildBoard(flow, items, { filter: 'picker' }).columns.find(c => c.name === 'DONE')!.count).toBe(1);
  });

  it('keeps a filtered-in child whose parent was filtered out, at the top level', () => {
    const items = [item({ id: 'story', type: 'STORY', title: 'parent' }), item({ id: 'kid', parentId: 'story', title: 'needle' })];
    const rows = buildBoard(flow, items, { filter: 'needle' }).columns.find(c => c.name === 'IN_PROGRESS')!.rows;
    expect(rows.map(r => [r.item.id, r.depth])).toEqual([['kid', 0]]);
  });
});

/** Independent of the renderer's own measure: CJK ideographs and emoji take two cells. */
const screenCells = (s: string) => [...stripAnsi(s)].reduce((w, ch) => w + (/[\u4e00-\u9fff]|\p{Emoji_Presentation}/u.test(ch) ? 2 : 1), 0);

describe('cardLine', () => {
  it('shows the type letter, the short id, the title and the external key', () => {
    const line = stripAnsi(cardLine(item({ id: '6576ff1d-7a4b', type: 'STORY', title: 'Terminal board', externalId: 'GH-458' }), 0, 60));
    expect(line).toMatch(/^S 6576ff1d Terminal board +GH-458$/);
  });

  it.each([['EPIC', 'E'], ['STORY', 'S'], ['TASK', 'T'], ['BUG', 'B']])('%s is %s', (type, letter) => {
    expect(stripAnsi(cardLine(item({ id: '12345678', type }), 0, 40)).startsWith(`${letter} `)).toBe(true);
  });

  it('never exceeds the width it is given, cutting the title with an ellipsis', () => {
    const it2 = item({ id: '12345678', title: 'x'.repeat(200), externalId: 'CGLAB-163' });
    for (const w of [20, 33, 50]) {
      const line = stripAnsi(cardLine(it2, 0, w));
      expect(line.length).toBeLessThanOrEqual(w);
      expect(line).toContain('…');
    }
  });

  it('measures wide characters (CJK, emoji) as two cells, so a line never overflows the pane', () => {
    for (const title of ['界'.repeat(40), '🐛 fix '.repeat(15), '🚀 Deploy ✅ done '.repeat(6), 'mixed 界 text '.repeat(8)]) {
      for (const w of [24, 40, 57]) {
        expect(screenCells(cardLine(item({ id: '12345678', title, externalId: 'GH-1' }), 0, w))).toBeLessThanOrEqual(w);
      }
    }
  });

  it('indents a child by its depth', () => {
    expect(stripAnsi(cardLine(item({ id: '12345678' }), 1, 40)).startsWith('  T 12345678')).toBe(true);
  });

  it('strips control characters from titles so a card cannot drive the terminal', () => {
    const line = stripAnsi(cardLine(item({ id: '12345678', title: 'evil\u001b]0;pwned\u0007\nnext' }), 0, 60));
    expect(line).not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

describe('renderBoard', () => {
  const items = [
    item({ id: 'aaaaaaaa', title: 'Working card' }),
    item({ id: 'bbbbbbbb', status: 'REVIEW', title: 'Reviewed card' }),
    item({ id: 'cccccccc', status: 'DONE' }),
  ];
  const board = buildBoard(flow, items);

  it('lays columns side by side at 80 columns or more, and no line is wider than the terminal', () => {
    const lines = renderBoard(board, initialView(board), { width: 100, height: 20 }).map(stripAnsi);
    const header = lines.find(l => l.includes('In Progress'))!;
    expect(header).toContain('Review');
    expect(lines.find(l => l.includes('Working card'))).toContain('Reviewed card');
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(100);
  });

  it('stacks the columns in a narrow side pane, each under its own heading', () => {
    const lines = renderBoard(board, initialView(board), { width: 40, height: 30 }).map(stripAnsi);
    const iProgress = lines.findIndex(l => l.includes('In Progress'));
    const iWorking = lines.findIndex(l => l.includes('Working card'));
    const iReview = lines.findIndex(l => l.includes('Review') && !l.includes('Reviewed'));
    const iReviewed = lines.findIndex(l => l.includes('Reviewed card'));
    expect(iProgress).toBeGreaterThanOrEqual(0);
    expect(iProgress).toBeLessThan(iWorking);
    expect(iWorking).toBeLessThan(iReview);
    expect(iReview).toBeLessThan(iReviewed);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(40);
  });

  it('shows the collapsed anchors as counts', () => {
    const text = renderBoard(board, initialView(board), { width: 100, height: 20 }).map(stripAnsi).join('\n');
    expect(text).toMatch(/Done 1/);
    expect(text).toMatch(/To Do 0/);
  });

  it('never returns more lines than the terminal height', () => {
    const many = buildBoard(flow, Array.from({ length: 80 }, (_, i) => item({ id: `id${String(i).padStart(6, '0')}` })));
    for (const width of [40, 120]) {
      expect(renderBoard(many, initialView(many), { width, height: 15 }).length).toBeLessThanOrEqual(15);
    }
  });

  it('scrolls so the selected card stays on screen', () => {
    const many = buildBoard(flow, Array.from({ length: 80 }, (_, i) => item({ id: `id${String(i).padStart(6, '0')}`, title: `card ${i}`, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 80 - i)).toISOString() })));
    let view = initialView(many);
    for (let i = 0; i < 60; i++) view = reduceKey(many, view, 'down').view;
    const text = renderBoard(many, view, { width: 40, height: 15 }).map(stripAnsi).join('\n');
    expect(text).toContain('card 60');
  });

  it('says it is loading, not that the board is empty, before the first data arrives', () => {
    const empty = buildBoard(flow, []);
    const text = renderBoard(empty, initialView(empty), { width: 60, height: 10, loading: true }).map(stripAnsi).join('\n');
    expect(text).toMatch(/loading/i);
    expect(text).not.toMatch(/no cards/i);
  });

  it('neutralises escape sequences in flow labels, which come from the flow author, in every layout and style', () => {
    const evil: BoardFlow = {
      steps: [
        { name: 'TODO', label: 'To\u001b]52;c;cHduZWQ=\u0007Do', order: 0, isAnchor: true },
        { name: 'IN_PROGRESS', label: 'Work\u001b[2J', order: 1 },
        { name: 'DONE', label: 'Do\u001b[Hne', order: 2, isAnchor: true },
      ],
    };
    const items = [item({ id: 'aaaaaaaa' }), item({ id: 'bbbbbbbb', status: 'TODO' }), item({ id: 'cccccccc', status: 'DONE' })];
    // Checked on the RAW output: only colour codes (SGR, ESC[...m) may reach the terminal.
    const unsafe = /\u001b(?!\[[0-9;]*m)|[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/;
    for (const showAnchors of [false, true]) {
      const b = buildBoard(evil, items, { showAnchors });
      for (const style of ['compact', 'tiles'] as const) {
        for (const width of [40, 120]) {
          for (const l of renderBoard(b, { ...initialView(b), showAnchors }, { width, height: 30, style })) {
            expect(l).not.toMatch(unsafe);
          }
        }
      }
    }
  });

  it('says so when the board is empty', () => {
    const empty = buildBoard(flow, []);
    expect(renderBoard(empty, initialView(empty), { width: 60, height: 10 }).map(stripAnsi).join('\n')).toMatch(/no cards/i);
  });

  it('wraps long detail lines to the pane width instead of cutting them', () => {
    const view = { ...initialView(board), mode: 'details' as const };
    const long = 'word '.repeat(30).trim();
    const lines = renderBoard(board, view, { width: 40, height: 30, details: ['T aaaaaaaa', long, 'x'.repeat(90)] }).map(stripAnsi);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(40);
    expect(lines.join(' ').split('word').length - 1).toBe(30);
    expect(lines.join('')).toContain('x'.repeat(90));
  });

  it('shows the filter being typed and the key help', () => {
    const view = { ...initialView(board), filterInput: 'pick', mode: 'filter' as const };
    const text = renderBoard(board, view, { width: 80, height: 20 }).map(stripAnsi).join('\n');
    expect(text).toContain('/pick');
    const help = renderBoard(board, initialView(board), { width: 80, height: 20 }).map(stripAnsi).join('\n');
    expect(help).toMatch(/q quit/);
  });
});

describe('reduceKey', () => {
  const items = [
    item({ id: 'a1', updatedAt: '2026-12-03T00:00:00Z' }),
    item({ id: 'a2', updatedAt: '2026-12-02T00:00:00Z' }),
    item({ id: 'r1', status: 'REVIEW' }),
  ];
  const board = buildBoard(flow, items);
  const sel = (v: ReturnType<typeof initialView>) => board.columns[v.col].rows[v.row]?.item.id;

  it('starts on the first card of the first open column', () => {
    expect(sel(initialView(board))).toBe('a1');
  });

  it('moves down and up within a column and stops at its ends', () => {
    let v = initialView(board);
    v = reduceKey(board, v, 'down').view; expect(sel(v)).toBe('a2');
    v = reduceKey(board, v, 'up').view; expect(sel(v)).toBe('a1');
    v = reduceKey(board, v, 'up').view; expect(sel(v)).toBe('a1');
  });

  it('moves right and left across open columns, skipping collapsed ones and clamping the row', () => {
    let v = reduceKey(board, initialView(board), 'down').view;
    v = reduceKey(board, v, 'right').view; expect(sel(v)).toBe('r1');
    v = reduceKey(board, v, 'right').view; expect(sel(v)).toBe('r1');
    v = reduceKey(board, v, 'left').view; expect(sel(v)).toBe('a1');
  });

  it('Enter asks for the details of the selected card, o opens it on the web board', () => {
    expect(reduceKey(board, initialView(board), 'enter').effect).toEqual({ kind: 'details', itemId: 'a1' });
    expect(reduceKey(board, initialView(board), 'o').effect).toEqual({ kind: 'open', itemId: 'a1' });
  });

  it('Enter and o on an empty board do nothing', () => {
    const empty = buildBoard(flow, []);
    expect(reduceKey(empty, initialView(empty), 'enter').effect).toBeUndefined();
    expect(reduceKey(empty, initialView(empty), 'o').effect).toBeUndefined();
  });

  it('q and ctrl-c quit; p asks for the project switch; a toggles the anchor columns', () => {
    expect(reduceKey(board, initialView(board), 'q').effect).toEqual({ kind: 'quit' });
    expect(reduceKey(board, initialView(board), 'ctrl-c').effect).toEqual({ kind: 'quit' });
    expect(reduceKey(board, initialView(board), 'p').effect).toEqual({ kind: 'project' });
    expect(reduceKey(board, initialView(board), 'a').view.showAnchors).toBe(true);
  });

  it('/ enters filter mode, typed characters build the filter, Enter applies it, Escape clears it', () => {
    let v = reduceKey(board, initialView(board), '/').view;
    expect(v.mode).toBe('filter');
    for (const ch of 'a2') v = reduceKey(board, v, ch).view;
    v = reduceKey(board, v, 'backspace').view;
    v = reduceKey(board, v, '2').view;
    expect(v.filterInput).toBe('a2');
    expect(v.filter).toBe('');
    v = reduceKey(board, v, 'enter').view;
    expect(v.mode).toBe('board');
    expect(v.filter).toBe('a2');
    v = reduceKey(board, reduceKey(board, v, '/').view, 'escape').view;
    expect(v.mode).toBe('board');
    expect(v.filter).toBe('');
  });

  it('q typed inside the filter is text, not quit', () => {
    const r = reduceKey(board, reduceKey(board, initialView(board), '/').view, 'q');
    expect(r.effect).toBeUndefined();
    expect(r.view.filterInput).toBe('q');
  });

  it('in details mode escape goes back to the board (q and ctrl-c quit: board-review-fixes.test.ts)', () => {
    const v = { ...initialView(board), mode: 'details' as const };
    expect(reduceKey(board, v, 'escape').view.mode).toBe('board');
    expect(reduceKey(board, v, 'escape').effect).toBeUndefined();
  });
});

describe('herdr launch', () => {
  it('knows it is inside herdr only when herdr set its pane and socket', () => {
    expect(inHerdr({ HERDR_PANE_ID: 'w1:p1', HERDR_SOCKET_PATH: '/tmp/s' })).toBe(true);
    expect(inHerdr({ HERDR_PANE_ID: 'w1:p1' })).toBe(false);
    expect(inHerdr({})).toBe(false);
  });

  const env = { HERDR_PANE_ID: 'w4A:p1', HERDR_SOCKET_PATH: '/tmp/s', HERDR_WORKSPACE_ID: 'w4A' };

  it('pane: splits the current pane to the right and runs the board in the new pane', () => {
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      return args[1] === 'split' ? JSON.stringify({ result: { pane: { pane_id: 'w4A:p9' } } }) : '{}';
    };
    const pane = launchInHerdr('pane', env, ['agenfk', 'ui', '--terminal', '--project', 'p1'], { cwd: '/repo', run });
    expect(pane).toBe('w4A:p9');
    // herdr's --ratio is the share the ORIGINAL pane keeps (measured: 0.35 gave the new pane 65%).
    expect(calls[0]).toEqual(['pane', 'split', 'w4A:p1', '--direction', 'right', '--ratio', '0.65', '--cwd', '/repo', '--focus']);
    expect(calls[calls.length - 1]).toEqual(['pane', 'run', 'w4A:p9', 'clear; agenfk ui --terminal --project p1']);
  });

  it('tab: creates a labelled tab in the CURRENT workspace (herdr defaults to another one) and runs the board in it', () => {
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      return args[1] === 'create' ? JSON.stringify({ result: { root_pane: { pane_id: 'w4A:p7' }, tab: { tab_id: 'w4A:t3' } } }) : '{}';
    };
    expect(launchInHerdr('tab', env, ['agenfk', 'ui', '--terminal'], { cwd: '/repo', run })).toBe('w4A:p7');
    expect(calls[0]).toEqual(['tab', 'create', '--workspace', 'w4A', '--label', 'agenfk ui', '--cwd', '/repo', '--focus']);
    expect(calls[calls.length - 1]).toEqual(['pane', 'run', 'w4A:p7', 'clear; agenfk ui --terminal']);
  });

  it('quotes arguments so a project name with spaces or quotes survives the shell in the pane', () => {
    const calls: string[][] = [];
    const run = (args: string[]) => { calls.push(args); return JSON.stringify({ result: { pane: { pane_id: 'x' } } }); };
    launchInHerdr('pane', env, ['agenfk', 'ui', '--terminal', '--filter', "it's a test"], { cwd: '/repo', run });
    expect(calls[calls.length - 1][3]).toBe(`clear; agenfk ui --terminal --filter 'it'\\''s a test'`);
  });

  it('types the command only once the new shell has RUN a probe, re-probing until it does', () => {
    const calls: string[][] = [];
    let waits = 0;
    const run = (args: string[]) => {
      calls.push(args);
      if (args[1] === 'wait-output' && ++waits < 3) throw new Error('timeout');
      return JSON.stringify({ result: { pane: { pane_id: 'p' } } });
    };
    launchInHerdr('pane', env, ['agenfk', 'ui', '--terminal'], { cwd: '/r', run });
    expect(calls.map(c => c[1])).toEqual(['split', 'run', 'wait-output', 'run', 'wait-output', 'run', 'wait-output', 'run']);
    // The probe's typed text must NOT match what is waited for; only its output does.
    const probe = calls[1][3];
    const pattern = new RegExp(calls[2][4].replace('(?m)', ''), 'm');
    expect(probe).toBe('echo __agenfk""_board_ready');
    expect(pattern.test(`❯ ${probe}`)).toBe(false);
    expect(pattern.test(`❯ ${probe}\n__agenfk_board_ready\n❯ `)).toBe(true);
    expect(calls[7][3]).toBe('clear; agenfk ui --terminal');
  });

  it('still types the command when the shell never answers the probes', () => {
    const calls: string[][] = [];
    const run = (args: string[]) => {
      calls.push(args);
      if (args[1] === 'wait-output') throw new Error('timeout');
      return JSON.stringify({ result: { pane: { pane_id: 'p' } } });
    };
    launchInHerdr('pane', env, ['agenfk', 'ui', '--terminal'], { cwd: '/r', run, attempts: 2 });
    expect(calls.map(c => c[1])).toEqual(['split', 'run', 'wait-output', 'run', 'wait-output', 'run']);
    expect(calls[5][3]).toBe('clear; agenfk ui --terminal');
  });

  it('throws a readable error when herdr returns no pane id', () => {
    expect(() => launchInHerdr('pane', env, ['agenfk', 'ui', '--terminal'], { cwd: '/r', run: () => '{"error":"nope"}' })).toThrow(/herdr/i);
  });

  it('refuses outside herdr', () => {
    expect(() => launchInHerdr('pane', {}, ['agenfk', 'ui', '--terminal'], { cwd: '/r', run: () => '' })).toThrow(/not inside herdr/i);
  });
});

describe('createBoardSource', () => {
  function fakeSocket() {
    const handlers: Record<string, Array<(...a: any[]) => void>> = {};
    return {
      on: (ev: string, fn: (...a: any[]) => void) => { (handlers[ev] ||= []).push(fn); },
      close: vi.fn(),
      fire: (ev: string, ...a: any[]) => (handlers[ev] || []).forEach(f => f(...a)),
    };
  }

  it('loads once at start and again on every items_updated event', async () => {
    const load = vi.fn().mockResolvedValue({ flow, items: [] });
    const sock = fakeSocket();
    const onData = vi.fn();
    const src = createBoardSource({ load, connect: () => sock, onData, onError: vi.fn(), pollMs: 60_000 });
    await src.ready;
    expect(load).toHaveBeenCalledTimes(1);
    sock.fire('items_updated');
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(onData).toHaveBeenCalledTimes(2);
    src.stop();
    expect(sock.close).toHaveBeenCalled();
  });

  it('polls while the socket is down, and stops polling once it connects', async () => {
    vi.useFakeTimers();
    try {
      const load = vi.fn().mockResolvedValue({ flow, items: [] });
      const sock = fakeSocket();
      const src = createBoardSource({ load, connect: () => sock, onData: vi.fn(), onError: vi.fn(), pollMs: 1000 });
      await src.ready;
      await vi.advanceTimersByTimeAsync(3000);
      expect(load.mock.calls.length).toBeGreaterThanOrEqual(3);
      sock.fire('connect');
      const n = load.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(load.mock.calls.length).toBe(n);
      sock.fire('disconnect');
      await vi.advanceTimersByTimeAsync(2000);
      expect(load.mock.calls.length).toBeGreaterThan(n);
      src.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reloads when the socket first connects, catching a change made between the first load and the connect', async () => {
    const load = vi.fn().mockResolvedValueOnce({ flow, items: [] }).mockResolvedValue({ flow, items: [item({ id: 'late' })] });
    const sock = fakeSocket();
    const onData = vi.fn();
    const src = createBoardSource({ load, connect: () => sock, onData, onError: vi.fn(), pollMs: 60_000 });
    await src.ready;
    sock.fire('connect');
    await vi.waitFor(() => expect(onData).toHaveBeenLastCalledWith({ flow, items: [expect.objectContaining({ id: 'late' })] }));
    src.stop();
  });

  it('reports a failed load to onError and keeps the last good data', async () => {
    const load = vi.fn().mockResolvedValueOnce({ flow, items: [] }).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const sock = fakeSocket();
    const onData = vi.fn();
    const onError = vi.fn();
    const src = createBoardSource({ load, connect: () => sock, onData, onError, pollMs: 60_000 });
    await src.ready;
    sock.fire('items_updated');
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'ECONNREFUSED' })));
    expect(onData).toHaveBeenCalledTimes(1);
    src.stop();
  });

  it('collapses a burst of events into one reload at a time', async () => {
    let resolve!: (v: any) => void;
    const load = vi.fn()
      .mockResolvedValueOnce({ flow, items: [] })
      .mockImplementationOnce(() => new Promise(r => { resolve = r; }))
      .mockResolvedValue({ flow, items: [] });
    const sock = fakeSocket();
    const src = createBoardSource({ load, connect: () => sock, onData: vi.fn(), onError: vi.fn(), pollMs: 60_000 });
    await src.ready;
    for (let i = 0; i < 10; i++) sock.fire('items_updated');
    expect(load).toHaveBeenCalledTimes(2);
    resolve({ flow, items: [] });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    await new Promise(r => setTimeout(r, 20));
    expect(load).toHaveBeenCalledTimes(3);
    src.stop();
  });
});

describe('parseKeys', () => {
  it('maps arrow sequences (both cursor-key modes), Enter, Backspace, Escape and ctrl-c', async () => {
    const { parseKeys } = await import('../board/run');
    expect(parseKeys('\u001b[A\u001b[B\u001b[C\u001b[D')).toEqual(['up', 'down', 'right', 'left']);
    expect(parseKeys('\u001bOA\u001bOB')).toEqual(['up', 'down']);
    expect(parseKeys('\r\n\u007f\u0003')).toEqual(['enter', 'enter', 'backspace', 'ctrl-c']);
    expect(parseKeys('\u001b')).toEqual(['escape']);
  });

  it('splits a pasted run of characters into keys, and skips sequences it does not handle', async () => {
    const { parseKeys } = await import('../board/run');
    expect(parseKeys('ab/q')).toEqual(['a', 'b', '/', 'q']);
    expect(parseKeys('\u001b[200~x\u001b[201~')).toEqual(['x']);
    expect(parseKeys('\u001b[3~')).toEqual([]);
  });
});
