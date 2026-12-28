/**
 * GH-458 — the interactive board's state machine: data, view, details and
 * painting, with every bit of I/O injected (write a frame, the terminal size,
 * fetch a card, and effects for the caller to carry out). run.ts owns the TTY,
 * the server and the process; this owns what is on screen.
 */
import { buildBoard, type Board, type BoardFlow, type BoardItem } from './model';
import chalk from 'chalk';
import { layoutBoard, hitAt, clean, wrap, type Hit } from './render';
import { renderMarkdown } from './markdown';
import { reduceKey, reduceMouse, initialView, clampView, type BoardView, type BoardEffect } from './keys';
import { parseKeys } from './keys-input';

export interface BoardControllerIO {
  write: (frame: string) => void;
  size: () => { width: number; height: number };
  fetchItem: (id: string) => Promise<any>;
  /** open / copy / project / refresh / quit: the caller's business. */
  onEffect: (effect: BoardEffect) => void;
}

export interface BoardController {
  setData(data: { flow: BoardFlow; items: BoardItem[] }): void;
  /** Forget the data (a project switch): "loading" until the next setData. */
  clearData(): void;
  setStatus(status: string): void;
  setTitle(title: string): void;
  setFilter(filter: string): void;
  /** Cards an agent is working on now; repaints. */
  setLive(ids: ReadonlySet<string>): void;
  /** Advance the live spinner; repaints only when something is live. */
  tick(): void;
  input(chunk: string): void;
  /** Repaint what changed since the last frame (nothing, when nothing did). */
  paint(): void;
  /** Repaint the whole screen, whatever the last frame was. */
  repaintAll(): void;
  /** After this nothing is written, whatever answers arrive later. */
  close(): void;
}

const TYPE_NAME_STYLE: Record<string, (s: string) => string> = {
  EPIC: chalk.bgMagenta.whiteBright.bold,
  STORY: chalk.bgBlue.whiteBright.bold,
  TASK: chalk.bgCyan.black.bold,
  BUG: chalk.bgRed.whiteBright.bold,
};

/** A card's details, formatted for `width` cells: header, Markdown description, latest comments. */
export function detailLines(it: any, width: number): string[] {
  const w = Math.max(10, width);
  const lines: string[] = [];
  const type = clean(String(it.type ?? ''));
  lines.push(`${(TYPE_NAME_STYLE[type] ?? chalk.inverse)(` ${type} `)} ${chalk.gray(clean(String(it.id ?? '')))}`);
  for (const l of wrap(clean(String(it.title ?? '')), w)) lines.push(chalk.bold(l));
  lines.push('');
  const meta: Array<[string, unknown]> = [['Status', it.status], ['Issue', it.externalId], ['Parent', it.parentId], ['Branch', it.branchName], ['PR', it.prUrl]];
  for (const [k, v] of meta) if (v) lines.push(...wrap(`${k}: ${clean(String(v))}`, w).map((l, i) => (i ? l : chalk.gray(`${k}: `) + l.slice(k.length + 2))));
  if (it.description) lines.push('', ...renderMarkdown(String(it.description), w));
  const comments: any[] = Array.isArray(it.comments) ? it.comments.slice(-5) : [];
  if (comments.length) {
    lines.push('', chalk.bold.underline('Latest comments'));
    for (const c of comments) {
      lines.push('', chalk.yellow(clean(String(c.author ?? '?'))));
      const body = renderMarkdown(String(c.content ?? c.text ?? ''), w - 2);
      lines.push(...body.slice(0, 12).map(l => `  ${l}`));
      if (body.length > 12) lines.push(chalk.gray('  …'));
    }
  }
  lines.push('', chalk.gray('o opens it on the web board'));
  return lines;
}

/** The live icon, turning: an agent is on it right now. */
const SPINNER = ['◐', '◓', '◑', '◒'];

export function createBoardController(io: BoardControllerIO): BoardController {
  let data: { flow: BoardFlow; items: BoardItem[] } = { flow: { steps: [] }, items: [] };
  let loaded = false;
  let view: BoardView = initialView({ columns: [] });
  let board: Board = { columns: [] };
  let status = 'connecting…';
  let title = '';
  let detailsItem: any;
  let detailsError: string | undefined;
  let detailsRequest: symbol | null = null;
  let hits: Hit[] = [];
  let closed = false;
  let live: ReadonlySet<string> = new Set();
  let frame = 0;
  /** What is on screen now, to rewrite only the lines that change. */
  let shown: { lines: string[]; width: number; height: number } | null = null;

  const rebuild = () => {
    board = buildBoard(data.flow, data.items, { filter: view.filter, showAnchors: view.showAnchors });
    view = clampView(board, view);
  };

  function paint() {
    if (closed) return;
    const { width, height } = io.size();
    const details = detailsError ? wrap(clean(detailsError), width) : detailsItem ? detailLines(detailsItem, width) : undefined;
    // Past the end, ↑ must answer at once: keep the scroll within what there is to show.
    if (details) view = { ...view, detailScroll: Math.min(view.detailScroll, Math.max(0, details.length - (height - 3))) };
    const layout = layoutBoard(board, view, { width, height, title, status, details, loading: !loaded, style: 'tiles', liveIds: live, liveFrame: SPINNER[frame % SPINNER.length] });
    hits = layout.hits;
    const lines = layout.lines;
    // Erase each line BEFORE drawing it: after a full-width line the cursor
    // waits on the last column, and an erase-to-end there wipes that last cell.
    let out: string;
    if (!shown || shown.width !== width || shown.height !== height) {
      out = '\u001b[H' + lines.map(l => '\u001b[2K' + l).join('\r\n') + '\u001b[J';
    } else {
      // Only the lines that changed: rewriting every line on each key, socket
      // update and spinner tick made the screen flicker.
      out = '';
      lines.forEach((l, i) => { if (l !== shown!.lines[i]) out += `\u001b[${i + 1};1H\u001b[2K` + l; });
      if (lines.length < shown.lines.length) out += `\u001b[${lines.length + 1};1H\u001b[J`;
    }
    shown = { lines, width, height };
    if (!out) return;
    // Synchronized output: the terminal shows the frame at once, never half drawn.
    io.write('\u001b[?2026h' + out + '\u001b[?2026l');
  }

  function repaintAll() {
    shown = null;
    paint();
  }

  async function showDetails(itemId: string) {
    // Only the card asked for last may fill the details: an older, slower
    // answer must not replace it.
    const mine = Symbol(itemId);
    detailsRequest = mine;
    detailsItem = undefined;
    detailsError = undefined;
    let item: any;
    let error: string | undefined;
    try {
      item = await io.fetchItem(itemId);
    } catch (e: any) {
      error = `Could not load ${itemId}: ${e?.message ?? e}`;
    }
    if (detailsRequest === mine && view.mode === 'details') {
      detailsItem = item;
      detailsError = error;
      paint();
    }
  }

  function apply(next: BoardView, effect?: BoardEffect) {
    const before = view;
    view = next;
    if (before.mode === 'details' && view.mode !== 'details') { detailsItem = undefined; detailsError = undefined; detailsRequest = null; }
    if (before.filter !== view.filter || before.showAnchors !== view.showAnchors) rebuild();
    if (!effect) return;
    if (effect.kind === 'details') void showDetails(effect.itemId);
    else io.onEffect(effect);
  }

  return {
    setData(d) {
      data = d;
      loaded = true;
      rebuild();
      paint();
    },
    clearData() {
      data = { flow: { steps: [] }, items: [] };
      loaded = false;
      view = { ...view, col: 0, row: 0, mode: 'board' };
      detailsItem = undefined;
      detailsError = undefined;
      detailsRequest = null;
      rebuild();
      paint();
    },
    setStatus(s) { status = s; paint(); },
    setTitle(t) { title = t; paint(); },
    setFilter(f) { view = { ...view, filter: f }; rebuild(); },
    setLive(ids) {
      const same = ids.size === live.size && [...ids].every(id => live.has(id));
      live = new Set(ids);
      if (!same) paint();
    },
    tick() {
      if (!live.size) return;
      frame++;
      paint();
    },
    input(chunk) {
      if (closed) return;
      for (const key of parseKeys(chunk)) {
        if (closed) return;
        const m = /^(click|wheelup|wheeldown):(\d+):(\d+)$/.exec(key);
        const r = m
          ? reduceMouse(board, view, { kind: m[1] as 'click', target: hitAt(hits, Number(m[2]), Number(m[3])) })
          : reduceKey(board, view, key);
        apply(r.view, r.effect);
      }
      paint();
    },
    paint,
    repaintAll,
    close() { closed = true; },
  };
}
