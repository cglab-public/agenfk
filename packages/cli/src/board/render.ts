/**
 * GH-458 — the terminal board's renderer: board + view -> the lines to paint.
 *
 * Pure: the caller owns the terminal. Every line fits the width it is given and
 * the result never has more lines than the height, so a narrow herdr side pane
 * paints cleanly. At 80 columns or more the open columns sit side by side; below
 * that they stack, each under its own heading.
 */
import chalk from 'chalk';
import type { Board, BoardItem, BoardColumn } from './model';
import type { BoardView } from './keys';
import { textOn } from './colors';

export const WIDE_MIN = 80;
/** Narrowest column worth laying side by side: type, id and ~14 characters of title. */
export const MIN_COLUMN = 26;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
export function stripAnsi(s: string): string {
  return s.replace(ANSI, '');
}

/**
 * A card's title is anybody's text: an escape sequence in it would drive the
 * terminal (retitle it, move the cursor, worse). Control characters become spaces.
 */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
export function clean(s: string): string {
  return s.replace(CONTROL, ' ');
}

/**
 * Terminal cells a character takes: CJK, Hangul, fullwidth forms and most emoji
 * take two, combining marks and joiners none. Counting code points instead let
 * a title of wide characters overflow the line and corrupt the rows below.
 */
const EMOJI = /\p{Emoji_Presentation}/u;
const VS16 = '\uFE0F';
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if ((cp >= 0x0300 && cp <= 0x036f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  // Emoji drawn as emoji (🚀, ✅) take two cells; text-style ones (©, ™) one.
  if (EMOJI.test(ch)) return 2;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) return 2;
  return 1;
}

/** Cells a string takes on screen (ANSI codes take none). */
export function cellWidth(s: string): number {
  let w = 0;
  let prev = 0;
  for (const ch of stripAnsi(s)) {
    const cw = charWidth(ch);
    // VS16 asks for emoji presentation: a one-cell symbol (❤, ✔) becomes two.
    if (ch === VS16 && prev === 1) { w += 1; prev = 2; continue; }
    w += cw;
    prev = cw;
  }
  return w;
}

/** The longest prefix of `s` that fits in `width` cells. */
export function take(s: string, width: number): string {
  let w = 0;
  let out = '';
  let prev = 0;
  let prevLen = 0;
  for (const ch of s) {
    if (ch === VS16 && prev === 1) {
      // The symbol before it grows to two cells: keep both, or drop the symbol.
      if (w + 1 > width) { out = out.slice(0, out.length - prevLen); break; }
      w += 1; out += ch; prev = 2;
      continue;
    }
    const cw = charWidth(ch);
    if (w + cw > width) break;
    w += cw;
    out += ch;
    prev = cw;
    prevLen = ch.length;
  }
  return out;
}

function cut(s: string, width: number): string {
  if (width <= 0) return '';
  if (cellWidth(s) <= width) return s;
  return take(s, width - 1) + '…';
}

/** Word-wrap to `width` cells, hard-breaking words longer than a line. */
export function wrap(s: string, width: number): string[] {
  if (!s) return [''];
  const out: string[] = [];
  let line = '';
  for (let word of s.split(' ')) {
    while (cellWidth(word) > width) {
      if (line) { out.push(line); line = ''; }
      const head = take(word, width) || [...word][0];
      out.push(head);
      word = word.slice(head.length);
    }
    const next = line ? `${line} ${word}` : word;
    if (cellWidth(next) > width) { out.push(line); line = word; } else line = next;
  }
  out.push(line);
  return out;
}

function pad(s: string, width: number): string {
  const len = cellWidth(s);
  return len >= width ? s : s + ' '.repeat(width - len);
}

const TYPE_LETTER: Record<string, string> = { EPIC: 'E', STORY: 'S', TASK: 'T', BUG: 'B' };
const TYPE_COLOR: Record<string, (s: string) => string> = {
  E: chalk.magenta,
  S: chalk.blue,
  T: chalk.cyan,
  B: chalk.red,
};

/** One card on one line: type letter, short id, title, and the external key at the right. */
export function cardLine(item: BoardItem, depth: number, width: number, live = false): string {
  const indent = '  '.repeat(depth) + (live ? '● ' : '');
  const letter = TYPE_LETTER[item.type] ?? '?';
  const id = clean(item.id).slice(0, 8);
  const title = clean(item.title);
  const ext = item.externalId ? take(clean(item.externalId), 16) : '';
  const prefixLen = indent.length + letter.length + 1 + cellWidth(id) + 1;
  const extW = cellWidth(ext);

  let room = width - prefixLen;
  const showExt = !!ext && room - extW - 1 >= 4;
  if (showExt) room -= extW + 1;
  if (room < 1) return cut(`${indent}${letter} ${id}`, width);

  const t = cut(title, room);
  const shownIndent = live ? indent.slice(0, -2) + chalk.greenBright('● ') : indent;
  const left = `${shownIndent}${(TYPE_COLOR[letter] ?? (x => x))(letter)} ${chalk.gray(id)} ${t}`;
  if (!showExt) return left;
  const gap = width - prefixLen - cellWidth(t) - extW;
  return `${left}${' '.repeat(Math.max(1, gap))}${chalk.yellow(ext)}`;
}

export interface RenderOptions {
  width: number;
  height: number;
  /** Shown in the top line, e.g. the project name. */
  title?: string;
  /** Shown at the right of the top line: "live", "polling", an error. */
  status?: string;
  /** The selected card's details, shown in details mode. */
  details?: string[];
  /** No data yet: say so rather than "no cards". */
  loading?: boolean;
  /** compact: one line per card (the default, for --once and pipes); tiles: bordered cards, for the interactive board. */
  style?: 'compact' | 'tiles';
  /** Cards an agent is working on right now. */
  liveIds?: ReadonlySet<string>;
  /** The live icon's current frame (a spinner the caller advances); tiles only. */
  liveFrame?: string;
}

const HELP = 'q quit · ↑↓←→ move · ⏎ details · o open · c copy id · / filter · a all · p project';

function topLine(opts: RenderOptions): string {
  const left = `agenfk ui${opts.title ? ` · ${clean(opts.title)}` : ''}`;
  const right = opts.status ? clean(opts.status) : '';
  const room = opts.width - cellWidth(right) - 1;
  if (!right || room < 10) return chalk.bold(cut(left, opts.width));
  return pad(chalk.bold(cut(left, room)), room) + ' ' + chalk.gray(right);
}

function bottomLine(view: BoardView, width: number): string {
  if (view.mode === 'filter') return chalk.cyan(cut(`/${clean(view.filterInput)}▏ ⏎ apply · esc clear`, width));
  if (view.mode === 'details') return chalk.gray(cut('any key: back to the board', width));
  const f = view.filter ? `filter: ${clean(view.filter)} · ` : '';
  return chalk.gray(cut(f + HELP, width));
}

function collapsedSummary(board: Board, width: number): string | null {
  const parts = board.columns.filter(c => c.collapsed).map(c => `${clean(c.label)} ${c.count}`);
  return parts.length ? chalk.gray(cut(parts.join(' · '), width)) : null;
}

function heading(c: BoardColumn): string {
  // A flow's labels come from its author - a registry or a hub - not from us.
  return `${clean(c.label)} (${c.count})`;
}

/** First row to show so `sel` is inside a window of `size` rows. */
function scrollStart(sel: number, total: number, size: number): number {
  if (size <= 0 || total <= size) return 0;
  return Math.max(0, Math.min(sel - Math.floor(size / 2), total - size));
}

function renderWide(board: Board, view: BoardView, width: number, bodyH: number, live?: ReadonlySet<string>): string[] {
  const open = board.columns.map((c, i) => ({ c, i })).filter(x => !x.c.collapsed);
  if (!open.length) return [];
  const sep = chalk.gray('│');
  const colW = Math.floor((width - (open.length - 1)) / open.length);
  const lines: string[] = [open.map(({ c }) => pad(chalk.hex(c.color).bold(cut(heading(c), colW)), colW)).join(sep)];
  const rowsH = bodyH - 1;
  const starts = open.map(({ c, i }) => (i === view.col ? scrollStart(view.row, c.rows.length, rowsH) : 0));
  for (let r = 0; r < rowsH; r++) {
    const cells = open.map(({ c, i }, k) => {
      const idx = starts[k] + r;
      const row = c.rows[idx];
      if (!row) return ' '.repeat(colW);
      const cell = pad(cardLine(row.item, row.depth, colW, !!live?.has(row.item.id)), colW);
      return i === view.col && idx === view.row && view.mode !== 'filter' ? chalk.inverse(stripAnsi(cell)) : cell;
    });
    lines.push(cells.join(sep));
  }
  // Drop trailing blank rows so a short board does not paint a screenful of spaces.
  while (lines.length > 1 && !stripAnsi(lines[lines.length - 1]).replace(/│/g, '').trim()) lines.pop();
  return lines;
}

function renderStacked(board: Board, view: BoardView, width: number, bodyH: number, live?: ReadonlySet<string>): string[] {
  const all: string[] = [];
  let selLine = 0;
  for (const [i, c] of board.columns.entries()) {
    if (c.collapsed) continue;
    all.push(chalk.hex(c.color).bold(take(`── ${heading(c)} ${'─'.repeat(width)}`, width)));
    if (!c.rows.length) all.push(chalk.gray(cut('  (empty)', width)));
    for (const [r, row] of c.rows.entries()) {
      const line = cardLine(row.item, row.depth, width, !!live?.has(row.item.id));
      if (i === view.col && r === view.row) {
        selLine = all.length;
        all.push(view.mode === 'filter' ? line : chalk.inverse(pad(stripAnsi(line), width)));
      } else {
        all.push(line);
      }
    }
  }
  const start = scrollStart(selLine, all.length, bodyH);
  return all.slice(start, start + bodyH);
}

/** What a click on a screen cell means. */
export type HitTarget = { kind: 'card'; col: number; row: number } | { kind: 'anchors' } | { kind: 'key'; key: string };
export interface Hit { x: number; y: number; w: number; h: number; target: HitTarget }

export function hitAt(hits: Hit[], x: number, y: number): HitTarget | undefined {
  return hits.find(h => x >= h.x && x < h.x + h.w && y >= h.y && y < h.y + h.h)?.target;
}

export interface Layout { lines: string[]; hits: Hit[] }

export function renderBoard(board: Board, view: BoardView, opts: RenderOptions): string[] {
  return layoutBoard(board, view, opts).lines;
}

export function layoutBoard(board: Board, view: BoardView, opts: RenderOptions): Layout {
  if (opts.style === 'tiles') return layoutTiles(board, view, opts);
  return { lines: renderCompact(board, view, opts), hits: [] };
}

function renderCompact(board: Board, view: BoardView, opts: RenderOptions): string[] {
  const width = Math.max(10, opts.width);
  const height = Math.max(3, opts.height);
  const head = [topLine({ ...opts, width })];
  const summary = collapsedSummary(board, width);
  if (summary) head.push(summary);
  const foot = bottomLine(view, width);
  const bodyH = Math.max(0, height - head.length - 1);

  let body: string[];
  if (view.mode === 'details') {
    body = (opts.details ?? ['loading…']).flatMap(l => wrap(clean(l), width)).slice(0, bodyH);
  } else if (opts.loading) {
    body = [chalk.gray(cut('Loading the board…', width))];
  } else if (board.columns.every(c => c.count === 0)) {
    body = [chalk.gray(cut(view.filter ? `No cards match "${clean(view.filter)}".` : 'No cards on this board yet.', width))];
  } else {
    // Side by side only while each column still has room for a readable title.
    const open = board.columns.filter(c => !c.collapsed).length || 1;
    const wide = width >= WIDE_MIN && Math.floor((width - (open - 1)) / open) >= MIN_COLUMN;
    body = wide ? renderWide(board, view, width, bodyH, opts.liveIds) : renderStacked(board, view, width, bodyH, opts.liveIds);
  }
  return [...head, ...body.slice(0, bodyH), foot].slice(0, height);
}

/* ------------------------------------------------------------------ tiles */

/** A column's accent from its step colour (colors.ts): a filled bar, and the selected tile's border. */
function accentOf(c: BoardColumn): { bar: (s: string) => string; fg: (s: string) => string } {
  const text = textOn(c.color) === 'black' ? chalk.black : chalk.whiteBright;
  return { bar: s => chalk.bgHex(c.color)(text.bold(s)), fg: chalk.hex(c.color) };
}
const BADGE: Record<string, (s: string) => string> = {
  E: chalk.bgMagenta.whiteBright.bold,
  S: chalk.bgBlue.whiteBright.bold,
  T: chalk.bgCyan.black.bold,
  B: chalk.bgRed.whiteBright.bold,
};
const LIGHT = { tl: '╭', tr: '╮', bl: '╰', br: '╯', h: '─', v: '│' };
const HEAVY = { tl: '┏', tr: '┓', bl: '┗', br: '┛', h: '━', v: '┃' };
/** Narrowest tile column worth laying side by side. */
export const MIN_TILE_COLUMN = 28;

/** A card as a bordered tile, `width` cells wide: 3 lines, or 4 when the title needs two. */
export function cardTile(item: BoardItem, depth: number, width: number, selected: boolean, accent: (s: string) => string, liveFrame?: string): string[] {
  const indentW = Math.min(depth * 2, Math.max(0, width - 16));
  const indent = ' '.repeat(indentW);
  const w = width - indentW;
  const b = selected ? HEAVY : LIGHT;
  // Selected: the column's accent, heavy. Live (an agent on it now): green.
  const paint = selected ? (x: string) => accent(chalk.bold(x)) : liveFrame ? chalk.green : chalk.gray;
  const icon = liveFrame ? take(liveFrame, 1) : '';
  const iconPart = icon ? cellWidth(icon) + 1 : 0;
  const letter = TYPE_LETTER[item.type] ?? '?';
  const badge = (BADGE[letter] ?? chalk.inverse)(` ${letter} `);
  const ext = item.externalId ? take(clean(item.externalId), 16) : '';
  const inner = Math.max(1, w - 4);

  // Top border: ╭ ␣S␣ 6576ff1d ───── GH-458 ╮ - corner, space, badge, space,
  // id, space, rule, [space, key], space, corner: exactly `w` cells.
  let id = clean(item.id).slice(0, 8);
  if (cellWidth(id) > w - 10 - iconPart) id = take(id, Math.max(0, w - 10 - iconPart));
  const extPart = ext ? cellWidth(ext) + 1 : 0;
  const showExt = !!ext && w - cellWidth(id) - 9 - iconPart - extPart >= 1;
  const rule = Math.max(0, w - cellWidth(id) - 9 - iconPart - (showExt ? extPart : 0));
  const top = fitCells(
    `${indent}${paint(b.tl)} ${badge} ${icon ? chalk.greenBright.bold(icon) + ' ' : ''}${chalk.gray(id)} ${paint(b.h.repeat(rule))}${showExt ? ' ' + chalk.yellow(ext) : ''} ${paint(b.tr)}`,
    width,
  );

  const titleLines = wrap(clean(item.title), inner).filter(l => l.length);
  if (titleLines.length > 2) titleLines.splice(1, titleLines.length - 1, cut(titleLines.slice(1).join(' '), inner));
  if (!titleLines.length) titleLines.push('');
  const body = titleLines.map(t => `${indent}${paint(b.v)} ${pad(selected ? chalk.bold(t) : t, inner)} ${paint(b.v)}`);
  const bottom = `${indent}${paint(b.bl + b.h.repeat(Math.max(0, w - 2)) + b.br)}`;
  return [top, ...body, bottom].map(l => fitCells(l, width));
}

/** Last guard: never let a line exceed `width` cells (keeps colour codes intact by cutting plain text only when needed). */
function fitCells(line: string, width: number): string {
  if (cellWidth(line) <= width) return line;
  return take(stripAnsi(line), width);
}

function columnBar(c: BoardColumn, width: number): string {
  const label = ` ${cut(clean(c.label), Math.max(1, width - 6))}`;
  const count = `${c.count} `;
  const gap = Math.max(1, width - cellWidth(label) - cellWidth(count));
  return accentOf(c).bar(fitCells(label + ' '.repeat(gap) + count, width));
}

const FOOTER_KEYS: Array<[string, string, string]> = [
  ['q', 'q', 'quit'],
  ['enter', '⏎', 'details'],
  ['o', 'o', 'open'],
  ['c', 'c', 'copy'],
  ['/', '/', 'filter'],
  ['a', 'a', 'all'],
  ['p', 'p', 'project'],
];

function pillsLine(parts: Array<{ text: string; target: HitTarget; style: (s: string) => string; after?: string }>, width: number, y: number, hits: Hit[]): string {
  let x = 0;
  let out = '';
  for (const p of parts) {
    const after = p.after ?? ' ';
    const w = cellWidth(p.text) + cellWidth(after);
    if (x + w > width) break;
    out += p.style(p.text) + chalk.gray(after);
    hits.push({ x, y, w, h: 1, target: p.target });
    x += w;
  }
  return out;
}

interface TileBlock { lines: string[]; start: number; end: number; row: number }

function columnTiles(c: BoardColumn, ci: number, view: BoardView, width: number, accent: (s: string) => string, opts: RenderOptions): { lines: string[]; blocks: TileBlock[] } {
  const lines: string[] = [];
  const blocks: TileBlock[] = [];
  if (!c.rows.length) lines.push(chalk.gray(cut('  (empty)', width)));
  for (const [r, row] of c.rows.entries()) {
    const sel = ci === view.col && r === view.row && view.mode === 'board';
    const frame = opts.liveIds?.has(row.item.id) ? opts.liveFrame || '●' : undefined;
    const t = cardTile(row.item, row.depth, width, sel, accent, frame);
    blocks.push({ lines: t, start: lines.length, end: lines.length + t.length, row: r });
    lines.push(...t);
  }
  return { lines, blocks };
}

/** First line to show so lines [s, e) are inside a window of `size`. */
function windowStart(s: number, e: number, total: number, size: number): number {
  if (total <= size) return 0;
  let start = 0;
  if (e > size) start = e - size;
  if (s < start) start = s;
  return Math.max(0, Math.min(start, total - size));
}

function layoutTiles(board: Board, view: BoardView, opts: RenderOptions): Layout {
  const width = Math.max(10, opts.width);
  const height = Math.max(3, opts.height);
  const hits: Hit[] = [];
  const head = [topLine({ ...opts, width })];

  const collapsed = board.columns.filter(c => c.collapsed);
  const hasAnchors = collapsed.length > 0 || view.showAnchors;
  if (hasAnchors) {
    const parts = collapsed.length
      ? collapsed.map(c => ({ text: ` ${clean(c.label)} ${c.count} `, target: { kind: 'anchors' } as HitTarget, style: chalk.inverse }))
      : [{ text: ' hide To Do / Done ', target: { kind: 'anchors' } as HitTarget, style: chalk.inverse }];
    head.push(pillsLine(parts, width, head.length, hits));
  }

  const bodyH = Math.max(0, height - head.length - 1);
  const footY = head.length + bodyH;
  let foot: string;
  if (view.mode === 'filter') foot = chalk.cyan(cut(`/${clean(view.filterInput)}▏ ⏎ apply · esc clear`, width));
  else if (view.mode === 'details') {
    const copy = 'c: copy id';
    foot = chalk.gray(cut(`${copy} · ↑↓ or wheel: scroll · q: quit · any other key or click: back`, width));
    hits.push({ x: 0, y: -1, w: Math.min(copy.length, width), h: 1, target: { kind: 'key', key: 'c' } });
  }
  else {
    const filt = view.filter ? [{ text: ` filter: ${cut(clean(view.filter), 20)} ✕ `, target: { kind: 'key', key: 'escape' } as HitTarget, style: chalk.bgYellow.black }] : [];
    foot = pillsLine(
      [...filt, ...FOOTER_KEYS.map(([key, cap, label]) => ({ text: ` ${cap} `, after: ` ${label}  `, target: { kind: 'key', key } as HitTarget, style: chalk.inverse }))],
      width,
      -1,
      hits,
    );
  }
  for (const h of hits) if (h.y === -1) h.y = head.length + bodyH;

  let body: string[] = [];
  if (view.mode === 'details') {
    // Tiles take details already formatted to the width (Markdown, colour): fit, scroll, show.
    const all = (opts.details ?? [chalk.gray('loading…')]).map(l => fitCells(l, width));
    const from = Math.max(0, Math.min(view.detailScroll ?? 0, all.length - bodyH));
    body = all.slice(from, from + bodyH);
  } else if (opts.loading) {
    body = [chalk.gray(cut('Loading the board…', width))];
  } else if (board.columns.every(c => c.count === 0)) {
    body = [chalk.gray(cut(view.filter ? `No cards match "${clean(view.filter)}".` : 'No cards on this board yet.', width))];
  } else {
    const open = board.columns.map((c, i) => ({ c, i })).filter(x => !x.c.collapsed);
    const colW = open.length ? Math.floor((width - (open.length - 1)) / open.length) : width;
    const bodyY = head.length;
    if (width >= WIDE_MIN && colW >= MIN_TILE_COLUMN) {
      body.push(open.map(({ c, i }) => columnBar(c, colW)).join(' '));
      const rowsH = bodyH - 1;
      const cols = open.map(({ c, i }) => {
        const t = columnTiles(c, i, view, colW, accentOf(c).fg, opts);
        const sel = i === view.col ? t.blocks.find(b => b.row === view.row) : undefined;
        const start = sel ? windowStart(sel.start, sel.end, t.lines.length, rowsH) : 0;
        return { ...t, start };
      });
      for (let r = 0; r < rowsH; r++) {
        body.push(cols.map(col => pad(col.lines[col.start + r] ?? '', colW)).join(' '));
      }
      while (body.length > 1 && !stripAnsi(body[body.length - 1]).trim()) body.pop();
      cols.forEach((col, k) => {
        const x = k * (colW + 1);
        for (const b of col.blocks) {
          const y0 = Math.max(b.start, col.start);
          const y1 = Math.min(b.end, col.start + rowsH);
          if (y1 > y0) hits.push({ x, y: bodyY + 1 + (y0 - col.start), w: colW, h: y1 - y0, target: { kind: 'card', col: open[k].i, row: b.row } });
        }
      });
    } else {
      const all: string[] = [];
      const blocks: Array<TileBlock & { col: number }> = [];
      let sel: TileBlock | undefined;
      for (const { c, i } of open) {
        all.push(columnBar(c, width));
        const t = columnTiles(c, i, view, width, accentOf(c).fg, opts);
        for (const b of t.blocks) {
          const moved = { ...b, start: b.start + all.length, end: b.end + all.length, col: i };
          blocks.push(moved);
          if (i === view.col && b.row === view.row) sel = moved;
        }
        all.push(...t.lines);
      }
      const start = sel ? windowStart(sel.start, sel.end, all.length, bodyH) : 0;
      body = all.slice(start, start + bodyH);
      for (const b of blocks) {
        const y0 = Math.max(b.start, start);
        const y1 = Math.min(b.end, start + bodyH);
        if (y1 > y0) hits.push({ x: 0, y: bodyY + (y0 - start), w: width, h: y1 - y0, target: { kind: 'card', col: b.col, row: b.row } });
      }
    }
  }
  body = body.slice(0, bodyH);
  // Keep the footer on the last line however short the body is.
  while (body.length < bodyH) body.push('');
  return { lines: [...head, ...body, foot].slice(0, height), hits: hits.filter(h => h.y < height) };
}
