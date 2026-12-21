/**
 * A column's colour, chosen the way the web board chooses it (KanbanBoard:
 * `flowStep.color ?? DEFAULT_STEP_COLORS[status] ?? colorForUnknownStatus(status)`),
 * so the terminal and the web board show a flow in the same colours.
 *
 * The web board's defaults are theme tokens; these are their dark-theme
 * values (packages/brand/tokens.css), since terminals are mostly dark. chalk
 * maps them to the nearest 256 or 16 colour where the terminal has no true
 * colour, and drops them when the output is piped.
 */

/** DEFAULT_STEP_COLORS, resolved against the dark theme. */
const DEFAULT_STEP_COLORS: Record<string, string> = {
  TODO: '#8f9299', // --text-tertiary
  IN_PROGRESS: '#7778ec', // --accent
  REVIEW: '#cc8124', // --series-4
  TEST: '#4a9be0', // --series-5
  DONE: '#5fd39a', // --status-ok-text
  BLOCKED: '#f26d7e', // --status-danger-text
  PAUSED: '#f5c451', // --status-warn-text
  ARCHIVED: '#cacdd2', // --color-slate-300
  IDEAS: '#8f9299', // --text-tertiary
};

/** UNKNOWN_STEP_COLOR_CYCLE: --series-1 … --series-5, dark theme. */
const UNKNOWN_STEP_COLOR_CYCLE = ['#7778ec', '#1ba592', '#cc5fe0', '#cc8124', '#4a9be0'];

/** A `#rgb` or `#rrggbb` colour as lowercase `#rrggbb`; anything else is undefined. */
function normalizeHex(color: string | undefined): string | undefined {
  if (typeof color !== 'string') return undefined;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return undefined;
  const h = m[1].toLowerCase();
  return '#' + (h.length === 3 ? [...h].map(c => c + c).join('') : h);
}

/** colorForUnknownStatus: the same hash, so a custom step gets the same colour on both boards. */
function colorForUnknownStatus(status: string): string {
  let hash = 0;
  for (let i = 0; i < status.length; i++) hash = (hash * 31 + status.charCodeAt(i)) | 0;
  return UNKNOWN_STEP_COLOR_CYCLE[Math.abs(hash) % UNKNOWN_STEP_COLOR_CYCLE.length];
}

/** The colour of a step's column, as `#rrggbb`. */
export function stepColor(name: string, color?: string): string {
  return normalizeHex(color) ?? DEFAULT_STEP_COLORS[name] ?? colorForUnknownStatus(name);
}

/**
 * The text colour, black or white, for a bar filled with `hex`: YIQ
 * brightness, which matches what reads well better than WCAG contrast on mid
 * tones (a muted green like #498373 takes white text, not black).
 */
export function textOn(hex: string): 'black' | 'white' {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  return (r * 299 + g * 587 + b * 114) / 1000 >= 128 ? 'black' : 'white';
}
