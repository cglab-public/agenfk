/**
 * @file CGLAB-457 (T1) — which sub-agent transcripts could be the reviewer's.
 *
 * When `agenfk review record` is refused over its transcript, the CLI lists
 * this session's sub-agent logs (newest first, each with the start of the
 * prompt it was given) so the author can pick the reviewer's. It only LISTS:
 * picking one itself would let any read-only sub-agent - an exploration run,
 * say - be recorded as the reviewer without having reviewed anything.
 */
import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ompSubagentTranscripts, subagentTranscripts } from '../reviewTranscripts';

const cleanup: string[] = [];
afterAll(() => { for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
function homeWith(session: string, agents: Array<{ id: string; prompt: unknown; mtime: number }>, project = '-repo'): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-rtx-'));
  cleanup.push(home);
  const dir = path.join(home, '.claude', 'projects', project, session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  for (const a of agents) {
    const f = path.join(dir, `agent-${a.id}.jsonl`);
    fs.writeFileSync(f, line({ type: 'user', isSidechain: true, agentId: a.id, sessionId: session, message: { role: 'user', content: a.prompt } }));
    fs.utimesSync(f, new Date(a.mtime), new Date(a.mtime));
  }
  return home;
}

describe('subagentTranscripts', () => {
  it("lists the session's sub-agent transcripts newest first, with the start of each one's prompt", () => {
    const home = homeWith('sess-1', [
      { id: 'old', prompt: 'Explore the repository layout', mtime: 1_000_000 },
      { id: 'new', prompt: 'You are an independent reviewer. Review the range 1a2b..HEAD', mtime: 2_000_000 },
    ]);
    const got = subagentTranscripts(home, 'sess-1');
    expect(got.map(c => path.basename(c.path))).toEqual(['agent-new.jsonl', 'agent-old.jsonl']);
    expect(got[0].prompt).toMatch(/^You are an independent reviewer/);
    expect(got[0].prompt.length).toBeLessThanOrEqual(80);
  });

  it('reads a prompt given as content blocks', () => {
    const home = homeWith('sess-2', [{ id: 'b', prompt: [{ type: 'text', text: 'Review this diff' }], mtime: 1_000_000 }]);
    expect(subagentTranscripts(home, 'sess-2')[0].prompt).toBe('Review this diff');
  });

  it("finds the session under whichever project folder holds it, and ignores other sessions'", () => {
    const home = homeWith('sess-3', [{ id: 'mine', prompt: 'p', mtime: 1_000_000 }], '-some-other-project');
    const other = path.join(home, '.claude', 'projects', '-repo', 'sess-other', 'subagents');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'agent-theirs.jsonl'), line({ type: 'user', sessionId: 'sess-other' }));
    expect(subagentTranscripts(home, 'sess-3').map(c => path.basename(c.path))).toEqual(['agent-mine.jsonl']);
  });

  it('still shows the prompt of a first record too long to read whole (second review)', () => {
    const home = homeWith('sess-4', [{ id: 'long', prompt: 'You are an independent reviewer. ' + 'x'.repeat(100_000), mtime: 1_000_000 }]);
    expect(subagentTranscripts(home, 'sess-4')[0].prompt).toMatch(/^You are an independent reviewer\./);
  });

  it('is empty, not an error, when there is nothing to list', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-rtx-empty-'));
    cleanup.push(home);
    expect(subagentTranscripts(home, 'nope')).toEqual([]);
    expect(subagentTranscripts(home, '../escape')).toEqual([]);
  });
});

/** GH-455: omp keeps a session's helpers in a folder named after its own file. */
describe('ompSubagentTranscripts', () => {
  const session = (id: string, prompt: string) => line({ type: 'title', title: 't' }) + line({ type: 'session', version: 3, id, cwd: '/w' })
    + line({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
  function omp() {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-rtx-'));
    cleanup.push(home);
    const own = path.join(home, '2026-12-28T13-05-13-045Z_01a2bcc1-4755-730b-949e-81bedcd19b7e.jsonl');
    const dir = own.replace(/\.jsonl$/, '');
    fs.mkdirSync(dir);
    fs.writeFileSync(own, session('own', 'Do the card'));
    const put = (name: string, body: string, at: number) => { fs.writeFileSync(path.join(dir, name), body); fs.utimesSync(path.join(dir, name), at, at); };
    put('Explore.jsonl', session('a', 'Explore the code'), 1000);
    put('CardReviewer.jsonl', session('b', 'You are an independent reviewer'), 2000);
    put('changes.jsonl', line({ path: 'math.js' }), 3000);
    return { own, dir };
  }

  it("lists the session's helpers newest first with their prompts, and not omp's record of changed files", () => {
    const { own } = omp();
    expect(ompSubagentTranscripts(own).map(c => [path.basename(c.path), c.prompt])).toEqual([
      ['CardReviewer.jsonl', 'You are an independent reviewer'], ['Explore.jsonl', 'Explore the code'],
    ]);
  });

  it('for a helper that is the author, lists the others beside it', () => {
    const { dir } = omp();
    expect(ompSubagentTranscripts(path.join(dir, 'Explore.jsonl')).map(c => path.basename(c.path))).toEqual(['CardReviewer.jsonl']);
  });

  it('has none for a session without helpers', () => {
    expect(ompSubagentTranscripts('/nowhere/2026-12-28T13-05-13-045Z_x.jsonl')).toEqual([]);
  });
});
