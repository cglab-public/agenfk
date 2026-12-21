/**
 * GH-458 — Markdown for the terminal board's details view.
 *
 * Card descriptions and comments are written in Markdown; printed raw they are
 * a page of `##`, `**` and `- `. This formats the common subset - headings,
 * lists (nested, numbered, checkboxes), quotes, fenced code, rules, bold,
 * italic, inline code, links - into styled lines that fit `width` cells.
 * Everything else is shown as text. No dependency: the board's own cell-width
 * and sanitising helpers are what keep the lines safe and inside the pane.
 */
import chalk from 'chalk';
import { cellWidth, clean, take } from './render';

type Style = (s: string) => string;
interface Run { text: string; style: Style }

const id: Style = s => s;

/**
 * Inline marks -> styled runs. Underscore emphasis must start at a word
 * boundary, so snake_case and file_names_like_this stay as they are.
 */
const INLINE = /`([^`]+)`|\*\*([^*]+)\*\*|(?<!\w)__([^_]+)__(?!\w)|\*([^*\s][^*]*)\*|(?<!\w)_([^_\s][^_]*)_(?!\w)|\[([^\]]+)\]\(([^)\s]+)\)/g;

function inline(text: string): Run[] {
  const runs: Run[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index! > last) runs.push({ text: text.slice(last, m.index), style: id });
    if (m[1] !== undefined) runs.push({ text: m[1], style: chalk.cyan });
    else if (m[2] !== undefined || m[3] !== undefined) runs.push({ text: (m[2] ?? m[3])!, style: chalk.bold });
    else if (m[4] !== undefined || m[5] !== undefined) runs.push({ text: (m[4] ?? m[5])!, style: chalk.italic });
    else if (m[6] !== undefined) {
      runs.push({ text: m[6], style: chalk.underline });
      runs.push({ text: ` (${m[7]})`, style: chalk.gray });
    }
    last = m.index! + m[0].length;
  }
  if (last < text.length) runs.push({ text: text.slice(last), style: id });
  return runs;
}

/**
 * Greedy word wrap of styled runs. A word can span runs ("**b**,"), so words
 * are lists of pieces; a word longer than a line is broken by cells.
 */
function wrapRuns(runs: Run[], width: number, first: string, rest: string, base: Style = id): string[] {
  type Piece = Run;
  const words: Piece[][] = [];
  let cur: Piece[] = [];
  for (const r of runs) {
    for (const part of r.text.split(/( +)/)) {
      if (!part) continue;
      if (/^ +$/.test(part)) {
        if (cur.length) { words.push(cur); cur = []; }
      } else {
        cur.push({ text: part, style: r.style });
      }
    }
  }
  if (cur.length) words.push(cur);

  const out: string[] = [];
  let prefix = first;
  let line = '';
  let used = 0;
  const room = () => Math.max(1, width - cellWidth(prefix));
  const flush = () => { out.push(prefix + line); prefix = rest; line = ''; used = 0; };
  const paint = (p: Piece[]) => p.map(x => base(x.style(x.text))).join('');

  const cells = (p: Piece[]) => p.reduce((n, x) => n + cellWidth(x.text), 0);
  /** Split a word at `n` cells (at least one character, so a too-wide glyph still moves on). */
  const splitAt = (word: Piece[], n: number): [Piece[], Piece[]] => {
    const head: Piece[] = [];
    const tail: Piece[] = [];
    let left = n;
    for (const p of word) {
      if (left <= 0) { tail.push(p); continue; }
      let t = take(p.text, left);
      if (!t && !head.length) t = [...p.text][0];
      if (t) head.push({ text: t, style: p.style });
      left -= cellWidth(t);
      if (t.length < p.text.length) { tail.push({ text: p.text.slice(t.length), style: p.style }); left = 0; }
    }
    return [head, tail];
  };

  for (let word of words) {
    if (used && used + 1 + cells(word) > room()) flush();
    // Longer than a whole line: break it by cells.
    while (cells(word) > room() - used) {
      if (used) { flush(); continue; }
      const [head, tail] = splitAt(word, room());
      line = paint(head);
      flush();
      word = tail;
    }
    if (!word.length) continue;
    line += (used ? ' ' : '') + paint(word);
    used += (used ? 1 : 0) + cells(word);
  }
  if (line || !out.length) out.push(prefix + line);
  return out;
}

const HEADING: Style[] = [chalk.bold.magentaBright, chalk.bold.blueBright, chalk.bold.cyanBright, chalk.bold];

export function renderMarkdown(md: string, width: number): string[] {
  const w = Math.max(4, width);
  const out: string[] = [];
  let fence = false;
  const blank = () => { if (out.length && out[out.length - 1] !== '') out.push(''); };

  for (const raw of String(md ?? '').split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; continue; }
    if (fence) {
      // Verbatim: no inline marks, broken by cells rather than words.
      let text = clean(raw.replace(/\t/g, '  '));
      do {
        const part = take(text, w - 2);
        out.push(chalk.gray('│ ') + chalk.cyan(part));
        text = text.slice(part.length || 1);
      } while (text.length);
      continue;
    }
    const line = clean(raw.replace(/\t/g, '  '));
    if (!line.trim()) { blank(); continue; }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push(chalk.gray('─'.repeat(w))); continue; }

    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      out.push(...wrapRuns(inline(h[2]), w, '', '', HEADING[Math.min(h[1].length, HEADING.length) - 1]));
      continue;
    }

    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      const g = chalk.gray('▎ ');
      out.push(...wrapRuns(inline(q[1]), w, g, g, chalk.italic));
      continue;
    }

    const li = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([ xX])\]\s+)?(.*)$/.exec(line);
    if (li) {
      const depth = Math.min(Math.floor(li[1].replace(/\t/g, '  ').length / 2), 4);
      const bullet = li[3] !== undefined ? (li[3] === ' ' ? '☐' : '☑') : /\d/.test(li[2]) ? li[2] : depth % 2 ? '◦' : '•';
      const lead = '  '.repeat(depth);
      const first = lead + chalk.yellow(bullet) + ' ';
      const rest = ' '.repeat(cellWidth(lead + bullet) + 1);
      out.push(...wrapRuns(inline(li[4]), w, first, rest));
      continue;
    }

    out.push(...wrapRuns(inline(line.trim()), w, '', ''));
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out;
}
