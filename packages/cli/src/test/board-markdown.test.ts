/**
 * GH-458 — card descriptions and comments are Markdown; the terminal board's
 * details view formats them instead of printing the raw syntax.
 */
import { describe, it, expect } from 'vitest';
import { renderMarkdown } from '../board/markdown';
import { stripAnsi } from '../board/render';
import chalk from 'chalk';

const plain = (md: string, width = 60) => renderMarkdown(md, width).map(stripAnsi);
const screenCells = (s: string) => [...stripAnsi(s)].reduce((w, ch) => w + (/[\u4e00-\u9fff]|\p{Emoji_Presentation}/u.test(ch) ? 2 : 1), 0);

describe('renderMarkdown', () => {
  it('drops heading marks and styles the heading', () => {
    const level = chalk.level;
    chalk.level = 1;
    try {
      const out = renderMarkdown('## Why this matters', 60);
      expect(stripAnsi(out[0])).toBe('Why this matters');
      expect(out[0]).not.toBe(stripAnsi(out[0]));
    } finally {
      chalk.level = level;
    }
  });

  it('turns list markers into bullets and keeps numbers, with wrapped lines hanging under the text', () => {
    const out = plain('- first item that is long enough to wrap onto a second line here\n* second\n1. numbered', 30);
    expect(out[0].startsWith('• first')).toBe(true);
    expect(out[1].startsWith('  ')).toBe(true);
    expect(out).toContain('• second');
    expect(out.some(l => l.startsWith('1. numbered'))).toBe(true);
  });

  it('nests indented list items', () => {
    expect(plain('- top\n  - inner')).toEqual(['• top', '  ◦ inner']);
  });

  it('removes inline marks: bold, italic, code, and shows a link as its text with the URL after it', () => {
    expect(plain('a **bold** and *it* and `code` and [the docs](https://x.dev/d)')).toEqual(['a bold and it and code and the docs (https://x.dev/d)']);
  });

  it('styles inline code and bold differently from the text around them', () => {
    const level = chalk.level;
    chalk.level = 1;
    try {
      const [line] = renderMarkdown('x `code` **b** y', 60);
      expect(line).toContain(chalk.cyan('code'));
      expect(line).toContain(chalk.bold('b'));
    } finally {
      chalk.level = level;
    }
  });

  it('keeps fenced code verbatim, unwrapped marks and all, inside a gutter', () => {
    const out = plain('```ts\nconst x = **not bold**;\n```');
    expect(out).toEqual(['│ const x = **not bold**;']);
  });

  it('shows block quotes in a gutter and checkboxes as boxes', () => {
    expect(plain('> quoted')).toEqual(['▎ quoted']);
    expect(plain('- [ ] todo\n- [x] done')).toEqual(['☐ todo', '☑ done']);
  });

  it('draws a horizontal rule across the width', () => {
    expect(plain('---', 20)).toEqual(['─'.repeat(20)]);
  });

  it('keeps blank lines between paragraphs, without piling them up', () => {
    expect(plain('one\n\n\n\ntwo')).toEqual(['one', '', 'two']);
  });

  it('never exceeds the width, wide characters and long words included', () => {
    const md = '# ' + '界'.repeat(40) + '\n- 🚀 ' + 'deploy '.repeat(20) + '\n' + 'x'.repeat(120) + '\n```\n' + 'y'.repeat(120) + '\n```';
    for (const w of [20, 37, 57]) for (const l of renderMarkdown(md, w)) expect(screenCells(l)).toBeLessThanOrEqual(w);
  });

  it('lets no control character from the text reach the terminal', () => {
    const out = renderMarkdown('evil \u001b]52;c;eA==\u0007 text\n```\n\u001b[2J\n```', 60);
    for (const l of out) expect(l).not.toMatch(/\u001b(?!\[[0-9;]*m)|[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f]/);
  });
});
