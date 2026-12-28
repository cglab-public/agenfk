/**
 * GH-458 — the terminal board's model: flow + items -> columns of rows.
 *
 * Pure: no I/O, no terminal. The columns follow the project's ACTIVE flow, so a
 * custom flow (DISCOVERY, CREATE_UNIT_TESTS, ...) shows its own steps rather
 * than the default five.
 */
import { stepColor } from './colors';

export interface BoardItem {
  id: string;
  type: string;
  title: string;
  status: string;
  updatedAt?: string;
  parentId?: string;
  externalId?: string;
  projectId?: string;
}

export interface BoardStep {
  name: string;
  label?: string;
  order?: number;
  isAnchor?: boolean;
  isSpecial?: boolean;
  /** The flow author's hex colour for the step, if any. */
  color?: string;
}

export interface BoardFlow {
  steps: BoardStep[];
}

export interface BoardRow {
  item: BoardItem;
  depth: number;
}

export interface BoardColumn {
  name: string;
  label: string;
  /** `#rrggbb`, chosen as the web board chooses it (see colors.ts). */
  color: string;
  /** An anchor step (TODO, DONE) shown only as a count. */
  collapsed: boolean;
  /** Cards in the column after filtering, collapsed or not. */
  count: number;
  rows: BoardRow[];
}

export interface Board {
  columns: BoardColumn[];
}

export interface BuildOptions {
  filter?: string;
  showAnchors?: boolean;
}

/** Cards not in any flow step but still live work: their own column, last. */
export const HELD_COLUMN = 'PAUSED/BLOCKED';
const HELD = new Set(['PAUSED', 'BLOCKED']);
/** Gone from the board, as on the web board. */
const HIDDEN = new Set(['ARCHIVED', 'TRASHED']);

function matches(item: BoardItem, needle: string): boolean {
  if (!needle) return true;
  const n = needle.toLowerCase();
  return (
    item.title.toLowerCase().includes(n) ||
    item.id.toLowerCase().startsWith(n) ||
    (item.externalId ?? '').toLowerCase().includes(n)
  );
}

const newestFirst = (a: BoardItem, b: BoardItem) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');

/** Parents first, each followed by its children in the same column (depth+1). */
function nest(items: BoardItem[]): BoardRow[] {
  const ids = new Set(items.map(i => i.id));
  const children = new Map<string, BoardItem[]>();
  const roots: BoardItem[] = [];
  for (const it of items) {
    if (it.parentId && it.parentId !== it.id && ids.has(it.parentId)) {
      const list = children.get(it.parentId) ?? [];
      list.push(it);
      children.set(it.parentId, list);
    } else {
      roots.push(it);
    }
  }
  const rows: BoardRow[] = [];
  const seen = new Set<string>();
  const walk = (it: BoardItem, depth: number) => {
    if (seen.has(it.id)) return; // a parent cycle in bad data must not loop
    seen.add(it.id);
    rows.push({ item: it, depth });
    for (const c of (children.get(it.id) ?? []).sort(newestFirst)) walk(c, depth + 1);
  };
  for (const r of roots.sort(newestFirst)) walk(r, 0);
  // Anything only reachable through a cycle: show it rather than lose it.
  for (const it of items.sort(newestFirst)) if (!seen.has(it.id)) walk(it, 0);
  return rows;
}

export function buildBoard(flow: BoardFlow, items: BoardItem[], opts: BuildOptions = {}): Board {
  const steps = [...flow.steps].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const stepNames = new Set(steps.map(s => s.name));
  const visible = items.filter(i => !HIDDEN.has(i.status) && matches(i, opts.filter ?? ''));

  const byStatus = new Map<string, BoardItem[]>();
  for (const it of visible) {
    const key = stepNames.has(it.status) ? it.status : HELD.has(it.status) ? HELD_COLUMN : null;
    if (!key) continue;
    const list = byStatus.get(key) ?? [];
    list.push(it);
    byStatus.set(key, list);
  }

  const columns: BoardColumn[] = steps.map(s => {
    const its = byStatus.get(s.name) ?? [];
    const collapsed = !!(s.isAnchor || s.isSpecial) && !opts.showAnchors;
    return { name: s.name, label: s.label || s.name, color: stepColor(s.name, s.color), collapsed, count: its.length, rows: collapsed ? [] : nest(its) };
  });

  const held = byStatus.get(HELD_COLUMN);
  if (held?.length) {
    columns.push({ name: HELD_COLUMN, label: 'Paused / Blocked', color: stepColor('PAUSED'), collapsed: false, count: held.length, rows: nest(held) });
  }
  return { columns };
}
