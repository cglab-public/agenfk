/**
 * GH-458 task 533436dd — the terminal board takes each column's colour from
 * the flow, the way the web board does (KanbanBoard: `flowStep.color ??
 * DEFAULT_STEP_COLORS[status] ?? colorForUnknownStatus(status)`), instead of
 * a fixed palette indexed by column position. Defaults are the board's
 * dark-theme token values (packages/brand/tokens.css): terminals are dark.
 */
import { describe, it, expect, afterEach } from 'vitest';
import chalk from 'chalk';
import { buildBoard, HELD_COLUMN, type BoardFlow, type BoardItem } from '../board/model';
/** Loaded per test, so each test fails by name until the module exists. */
const colors = () => import('../board/colors');
import { layoutBoard, stripAnsi } from '../board/render';
import { initialView } from '../board/keys';

const level = chalk.level;
afterEach(() => { chalk.level = level; });

/** The SGR for a 24-bit background / foreground of `hex`. */
const bg = (hex: string) => `\x1b[48;2;${rgb(hex).join(';')}m`;
const fg = (hex: string) => `\x1b[38;2;${rgb(hex).join(';')}m`;
function rgb(hex: string): number[] {
  const h = hex.slice(1);
  return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
}

function item(over: Partial<BoardItem> & { id: string }): BoardItem {
  return { type: 'TASK', title: `title ${over.id}`, status: 'IN_PROGRESS', updatedAt: '2026-12-01T00:00:00Z', ...over };
}

/** This project's own TDD flow: four steps with a colour, three without. */
const tdd: BoardFlow = {
  steps: [
    { name: 'TODO', label: 'To Do', order: 0, isAnchor: true },
    { name: 'DISCOVERY', label: 'Discovery', order: 1, color: '#d0e5a4' },
    { name: 'CREATE_UNIT_TESTS', label: 'Unit Tests', order: 2, color: '#498373' },
    { name: 'IN_PROGRESS', label: 'In Progress', order: 3 },
    { name: 'REFACTOR', label: 'Refactor', order: 4, color: '#438976' },
    { name: 'REVIEW', label: 'Review', order: 5, color: '#cdbc04' },
    { name: 'DONE', label: 'Done', order: 6, isAnchor: true },
  ],
};

describe('stepColor: the web board\'s rule', () => {
  it('uses the step\'s own hex colour first', async () => {
    const { stepColor } = await colors();
    expect(stepColor('REVIEW', '#cdbc04')).toBe('#cdbc04');
    expect(stepColor('ANYTHING', '#ABCDEF')).toBe('#abcdef');
  });

  it('expands a 3-digit hex colour', async () => {
    const { stepColor } = await colors();
    expect(stepColor('QA', '#f80')).toBe('#ff8800');
  });

  it('ignores a colour that is not a hex colour and falls back', async () => {
    const { stepColor } = await colors();
    expect(stepColor('REVIEW', 'var(--accent)')).toBe('#cc8124');
    expect(stepColor('REVIEW', 'red')).toBe('#cc8124');
    expect(stepColor('REVIEW', '\x1b[31m#fff')).toBe('#cc8124');
  });

  it('gives the standard statuses the web board\'s dark-theme defaults', async () => {
    const { stepColor } = await colors();
    expect(stepColor('TODO')).toBe('#8f9299');
    expect(stepColor('IN_PROGRESS')).toBe('#7778ec');
    expect(stepColor('REVIEW')).toBe('#cc8124');
    expect(stepColor('TEST')).toBe('#4a9be0');
    expect(stepColor('DONE')).toBe('#5fd39a');
    expect(stepColor('BLOCKED')).toBe('#f26d7e');
    expect(stepColor('PAUSED')).toBe('#f5c451');
    expect(stepColor('ARCHIVED')).toBe('#cacdd2');
    expect(stepColor('IDEAS')).toBe('#8f9299');
  });

  it('hashes an unknown step name onto the web board\'s cycle, so both boards agree', async () => {
    const { stepColor } = await colors();
    expect(stepColor('QA')).toBe('#1ba592');
    expect(stepColor('DESIGN')).toBe('#cc5fe0');
    expect(stepColor('DISCOVERY')).toBe('#cc8124');
  });
});

describe('textOn: readable text on a coloured bar', () => {
  it('puts dark text on a light colour and white text on a dark one', async () => {
    const { textOn } = await colors();
    expect(textOn('#d0e5a4')).toBe('black');
    expect(textOn('#cdbc04')).toBe('black');
    expect(textOn('#498373')).toBe('white');
    expect(textOn('#438976')).toBe('white');
    expect(textOn('#000000')).toBe('white');
    expect(textOn('#ffffff')).toBe('black');
  });
});

describe('buildBoard carries each column\'s colour', () => {
  it('resolves the colour per step, by name, not by position', () => {
    const board = buildBoard(tdd, [], { showAnchors: true });
    const byName = Object.fromEntries(board.columns.map(c => [c.name, c.color]));
    expect(byName).toEqual({
      TODO: '#8f9299',
      DISCOVERY: '#d0e5a4',
      CREATE_UNIT_TESTS: '#498373',
      IN_PROGRESS: '#7778ec',
      REFACTOR: '#438976',
      REVIEW: '#cdbc04',
      DONE: '#5fd39a',
    });
  });

  it('gives the paused / blocked column the paused colour', () => {
    const board = buildBoard(tdd, [item({ id: 'p1', status: 'PAUSED' })]);
    expect(board.columns.find(c => c.name === HELD_COLUMN)?.color).toBe('#f5c451');
  });
});

describe('the tiles board paints with the flow\'s colours', () => {
  const items = [
    item({ id: 'aaaaaaaa1', status: 'DISCOVERY' }),
    item({ id: 'bbbbbbbb2', status: 'CREATE_UNIT_TESTS' }),
    item({ id: 'cccccccc3', status: 'REVIEW' }),
  ];
  const board = buildBoard(tdd, items);

  it('fills each column bar with its step\'s colour, text picked by contrast (wide layout)', () => {
    chalk.level = 3;
    const { lines } = layoutBoard(board, initialView(board), { width: 200, height: 30, style: 'tiles' });
    const bar = lines.find(l => stripAnsi(l).includes('Discovery'))!;
    expect(bar).toContain(bg('#d0e5a4'));
    expect(bar).toContain(bg('#498373'));
    expect(bar).toContain(bg('#7778ec'));
    expect(bar).toContain(bg('#438976'));
    expect(bar).toContain(bg('#cdbc04'));
    // Dark text on the light Discovery bar, white on the dark Unit Tests bar.
    expect(bar).toMatch(new RegExp(`${esc(bg('#d0e5a4'))}(\\x1b\\[[0-9;]*m)*\\x1b\\[30m`));
    expect(bar).toMatch(new RegExp(`${esc(bg('#498373'))}(\\x1b\\[[0-9;]*m)*\\x1b\\[97m`));
  });

  it('fills the column bars with the step colour in the stacked (narrow) layout too', () => {
    chalk.level = 3;
    const { lines } = layoutBoard(board, initialView(board), { width: 40, height: 60, style: 'tiles' });
    const disc = lines.find(l => stripAnsi(l).includes('Discovery'))!;
    const rev = lines.find(l => stripAnsi(l).includes('Review'))!;
    expect(disc).toContain(bg('#d0e5a4'));
    expect(rev).toContain(bg('#cdbc04'));
  });

  it('draws the selected tile\'s border in its column\'s colour', () => {
    chalk.level = 3;
    const view = initialView(board);
    const { lines } = layoutBoard(board, view, { width: 200, height: 30, style: 'tiles' });
    const selCol = board.columns[view.col];
    expect(selCol.name).toBe('DISCOVERY');
    const top = lines.find(l => stripAnsi(l).includes('┏'))!;
    expect(top).toContain(fg('#d0e5a4'));
  });

  it('downsamples to the 256-colour palette when the terminal has no true colour', () => {
    chalk.level = 2;
    const { lines } = layoutBoard(board, initialView(board), { width: 200, height: 30, style: 'tiles' });
    const bar = lines.find(l => stripAnsi(l).includes('Discovery'))!;
    expect(bar).toMatch(/\x1b\[48;5;\d+m/);
    expect(bar).not.toContain('\x1b[48;2;');
  });

  it('colours the compact headings with the step colour', () => {
    chalk.level = 3;
    const { lines } = layoutBoard(board, initialView(board), { width: 200, height: 30, style: 'compact' });
    const head = lines.find(l => stripAnsi(l).includes('Discovery'))!;
    expect(head).toContain(fg('#d0e5a4'));
    expect(head).toContain(fg('#cdbc04'));
  });

  it('colours the compact headings with the step colour in the stacked (narrow) layout too', () => {
    chalk.level = 3;
    const { lines } = layoutBoard(board, initialView(board), { width: 40, height: 60, style: 'compact' });
    expect(lines.find(l => stripAnsi(l).includes('Discovery'))).toContain(fg('#d0e5a4'));
    expect(lines.find(l => stripAnsi(l).includes('Review'))).toContain(fg('#cdbc04'));
  });

  it('prints no colour at all when piped', () => {
    chalk.level = 0;
    const { lines } = layoutBoard(board, initialView(board), { width: 200, height: 30, style: 'tiles' });
    expect(lines.join('\n')).not.toMatch(/\x1b\[/);
  });
});

function esc(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
