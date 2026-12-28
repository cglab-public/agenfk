/**
 * GH-458 — the terminal board's key handling: board + view + key -> next view
 * and, when the key asks for something outside the view, an effect for the
 * caller to carry out (fetch a card's details, open the web board, quit).
 *
 * Read-only by design: no key changes a card. Approvals and overrides belong to
 * a person on the web board, and forward moves only happen through
 * `agenfk verify` - `o` is the way to the full board.
 */
import type { Board } from './model';
import type { HitTarget } from './render';

export type BoardMode = 'board' | 'filter' | 'details';

export interface BoardView {
  col: number;
  row: number;
  mode: BoardMode;
  /** The filter in force. */
  filter: string;
  /** What is being typed after `/`, applied on Enter. */
  filterInput: string;
  showAnchors: boolean;
  /** First line shown in the details view. */
  detailScroll: number;
  /** The card the details show: the cursor may stand on another once the board changes under them. */
  detailsId?: string;
}

export type BoardEffect =
  | { kind: 'details'; itemId: string }
  | { kind: 'open'; itemId: string }
  | { kind: 'copy'; itemId: string }
  | { kind: 'project' }
  | { kind: 'refresh' }
  | { kind: 'quit' };

export interface KeyResult {
  view: BoardView;
  effect?: BoardEffect;
}

/** Columns the cursor can stand in: open and holding at least one card. */
function selectable(board: Board): number[] {
  return board.columns.map((c, i) => (!c.collapsed && c.rows.length ? i : -1)).filter(i => i >= 0);
}

/** Keep the cursor on a real card after the board changed under it. */
export function clampView(board: Board, view: BoardView): BoardView {
  const cols = selectable(board);
  if (!cols.length) {
    const firstOpen = board.columns.findIndex(c => !c.collapsed);
    return { ...view, col: Math.max(0, firstOpen), row: 0 };
  }
  let col = cols.includes(view.col) ? view.col : (cols.find(c => c > view.col) ?? cols[cols.length - 1]);
  const max = board.columns[col].rows.length - 1;
  return { ...view, col, row: Math.max(0, Math.min(view.row, max)) };
}

export function initialView(board: Board): BoardView {
  return clampView(board, { col: 0, row: 0, mode: 'board', filter: '', filterInput: '', showAnchors: false, detailScroll: 0 });
}

function selectedId(board: Board, view: BoardView): string | undefined {
  return board.columns[view.col]?.rows[view.row]?.item.id;
}

const PRINTABLE = /^[^\u0000-\u001f\u007f]$/u;

export function reduceKey(board: Board, view: BoardView, key: string): KeyResult {
  if (view.mode === 'details') {
    // The arrows scroll a long description; c copies the id; q and ctrl-c quit (raw mode sends no SIGINT); any other key goes back.
    if (key === 'ctrl-c' || key === 'q') return { view, effect: { kind: 'quit' } };
    if (key === 'up' || key === 'k') return { view: { ...view, detailScroll: Math.max(0, view.detailScroll - 1) } };
    if (key === 'down' || key === 'j') return { view: { ...view, detailScroll: view.detailScroll + 1 } };
    if (key === 'c') return view.detailsId ? { view, effect: { kind: 'copy', itemId: view.detailsId } } : { view };
    return { view: { ...view, mode: 'board', detailScroll: 0 } };
  }

  if (view.mode === 'filter') {
    if (key === 'enter') return { view: { ...view, mode: 'board', filter: view.filterInput.trim() } };
    if (key === 'escape') return { view: { ...view, mode: 'board', filter: '', filterInput: '' } };
    if (key === 'ctrl-c') return { view, effect: { kind: 'quit' } };
    if (key === 'backspace') return { view: { ...view, filterInput: view.filterInput.slice(0, -1) } };
    if (PRINTABLE.test(key)) return { view: { ...view, filterInput: view.filterInput + key } };
    return { view };
  }

  const cols = selectable(board);
  const id = selectedId(board, view);
  switch (key) {
    // ↑/↓ (and the wheel) walk every card: past a column's end they go on into the
    // next column with cards. Stacked in a narrow pane the board reads as one
    // list, and stopping at a column's last card left the rest out of reach.
    case 'up':
    case 'k': {
      if (view.row > 0) return { view: { ...view, row: view.row - 1 } };
      const prev = [...cols].reverse().find(c => c < view.col);
      if (prev === undefined) return { view };
      return { view: { ...view, col: prev, row: board.columns[prev].rows.length - 1 } };
    }
    case 'down':
    case 'j': {
      const max = (board.columns[view.col]?.rows.length ?? 1) - 1;
      if (view.row < max) return { view: { ...view, row: view.row + 1 } };
      const next = cols.find(c => c > view.col);
      if (next === undefined) return { view };
      return { view: { ...view, col: next, row: 0 } };
    }
    case 'left':
    case 'h':
    case 'right':
    case 'l': {
      const back = key === 'left' || key === 'h';
      const next = back ? [...cols].reverse().find(c => c < view.col) : cols.find(c => c > view.col);
      if (next === undefined) return { view };
      return { view: clampView(board, { ...view, col: next }) };
    }
    case 'enter':
      return id ? { view: { ...view, mode: 'details', detailScroll: 0, detailsId: id }, effect: { kind: 'details', itemId: id } } : { view };
    case 'o':
      return id ? { view, effect: { kind: 'open', itemId: id } } : { view };
    case 'c':
      return id ? { view, effect: { kind: 'copy', itemId: id } } : { view };
    case '/':
      return { view: { ...view, mode: 'filter', filterInput: view.filter } };
    case 'escape':
      return { view: { ...view, filter: '', filterInput: '' } };
    case 'a':
      return { view: { ...view, showAnchors: !view.showAnchors } };
    case 'r':
      return { view, effect: { kind: 'refresh' } };
    case 'p':
      return { view, effect: { kind: 'project' } };
    case 'q':
    case 'ctrl-c':
      return { view, effect: { kind: 'quit' } };
    default:
      return { view };
  }
}

/** A mouse event, already resolved to what is under the pointer. */
export interface MouseEvent {
  kind: 'click' | 'wheelup' | 'wheeldown';
  target?: HitTarget;
}

/**
 * Clicks and the wheel. A click selects a card; a click on the card already
 * selected opens its details (a terminal has no reliable double-click). The
 * pills act like the keys they show.
 */
export function reduceMouse(board: Board, view: BoardView, ev: MouseEvent): KeyResult {
  if (view.mode === 'details') {
    if (ev.kind === 'wheelup') return reduceKey(board, view, 'up');
    if (ev.kind === 'wheeldown') return reduceKey(board, view, 'down');
    if (ev.target?.kind === 'key' && ev.target.key === 'c') return reduceKey(board, view, 'c');
    return { view: { ...view, mode: 'board', detailScroll: 0 } };
  }
  if (ev.kind === 'wheelup') return reduceKey(board, view, 'up');
  if (ev.kind === 'wheeldown') return reduceKey(board, view, 'down');
  const t = ev.target;
  if (!t) return { view };
  if (t.kind === 'anchors') return reduceKey(board, view, 'a');
  if (t.kind === 'key') return reduceKey(board, view.mode === 'filter' ? { ...view, mode: 'board' } : view, t.key);
  if (view.mode === 'filter') return { view };
  const id = board.columns[t.col]?.rows[t.row]?.item.id;
  if (!id) return { view };
  if (t.col === view.col && t.row === view.row) return reduceKey(board, view, 'enter');
  return { view: { ...view, col: t.col, row: t.row } };
}
