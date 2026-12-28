import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ompSessionRoots, ompParentChain, ompParentSessionIds } from '../ompSessions';
import { readTranscriptIdentity } from '../reviewRecords';

/** GH-455: omp session files, as omp 19.8.6 writes them. */
const PARENT = '01a2bca3-2b45-7170-9c6b-67f413246722';
const CHILD = '01a2bca3-4a41-76cc-a552-2879eaaadaaa';
const at = (s: number) => `2026-12-28T12:32:${String(s).padStart(2, '0')}.000Z`;

describe('omp session files', () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-omp-'));
    process.env.HOME = process.env.USERPROFILE = home;
  });
  afterEach(() => {
    process.env.HOME = saved.HOME;
    process.env.USERPROFILE = saved.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const write = (rel: string, records: object[]) => {
    const file = path.join(home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  };
  const session = (id: string, extra: object[] = []) => [
    { type: 'title', title: 'x', pad: ' ' },
    { type: 'session', version: 3, id, timestamp: at(1), cwd: '/w' },
    { type: 'message', id: 'u1', timestamp: at(2), message: { role: 'user', content: [{ type: 'text', text: 'Review this' }] } },
    ...extra,
  ];

  it('finds the default session folder, every profile\'s, and a moved config folder', () => {
    fs.mkdirSync(path.join(home, '.omp', 'profiles', 'work', 'agent'), { recursive: true });
    expect(ompSessionRoots(home, {})).toEqual([
      path.join(home, '.omp', 'agent', 'sessions'),
      path.join(home, '.omp', 'profiles', 'work', 'agent', 'sessions'),
    ]);
    expect(ompSessionRoots(home, { PI_CONFIG_DIR: '.omp-alt' })).toEqual([path.join(home, '.omp-alt', 'agent', 'sessions')]);
  });

  it('reads a subagent\'s parents from the folder its transcript is in, nearest first', () => {
    const dir = path.join(home, '.omp', 'agent', 'sessions', '-w', `2026-12-28T12-32-19-781Z_${PARENT}`);
    expect(ompParentSessionIds(path.join(dir, 'ChildEcho.jsonl'))).toEqual([PARENT]);
    expect(ompParentSessionIds(path.join(dir, `2026-12-28T12-33-00-000Z_${CHILD}`, 'Deep.jsonl'))).toEqual([CHILD, PARENT]);
    expect(ompParentSessionIds(`${dir}.jsonl`)).toEqual([]);
  });

  it('follows who started whom from the headers, within the session\'s own folder', () => {
    const base = `.omp/agent/sessions/-w/2026-12-28T12-32-19-781Z_${PARENT}`;
    const top = write(`${base}.jsonl`, session(PARENT));
    const startedBy = (id: string, parentSession: string) => session(id).map((r: any) => (r.type === 'session' ? { ...r, parentSession } : r));
    const child = write(`${base}/Echo.jsonl`, startedBy(CHILD, top));
    const deep = write(`${base}/Deep.jsonl`, startedBy('deep', child));
    expect(ompParentChain(deep)).toEqual([CHILD, PARENT]);
    expect(ompParentChain(child)).toEqual([PARENT]);
    expect(ompParentChain(top)).toEqual([]);
    // A header that names itself, or a file elsewhere: the folder's own session is all that is known.
    expect(ompParentChain(write(`${base}/Loop.jsonl`, startedBy('loop', path.join(path.dirname(child), 'Loop.jsonl'))))).toEqual([PARENT]);
    expect(ompParentChain(write(`${base}/Odd.jsonl`, startedBy('odd', '/etc/passwd')))).toEqual([PARENT]);
  });

  it('names an omp session as the reviewer, in the default folder and in a profile', () => {
    for (const base of ['.omp/agent', '.omp/profiles/work/agent']) {
      const file = write(`${base}/sessions/-w/2026-12-28T12-32-19-781Z_${PARENT}.jsonl`, session(PARENT));
      expect(readTranscriptIdentity(file)).toMatchObject({ client: 'omp', sessionId: PARENT, startedAt: at(2), edits: [], advancedCards: false });
    }
  });

  it('names an omp subagent by its own id, not its parent\'s', () => {
    const file = write(`.omp/agent/sessions/-w/2026-12-28T12-32-19-781Z_${PARENT}/Reviewer.jsonl`, session(CHILD));
    expect(readTranscriptIdentity(file)).toMatchObject({ client: 'omp', sessionId: CHILD });
  });

  it('refuses a transcript that sits in neither place', () => {
    const file = write('.omp/agent/sessions/-w/notes.jsonl', session(PARENT));
    expect(() => readTranscriptIdentity(file)).toThrow(/does not match its session/);
  });

  it('sees the files an omp reviewer edited, whatever the edit format, and a verify it ran', () => {
    const file = write(`.omp/agent/sessions/-w/2026-12-28T12-32-19-781Z_${PARENT}.jsonl`, session(PARENT, [
      { type: 'message', id: 'a1', timestamp: at(3), message: { role: 'assistant', content: [
        { type: 'toolCall', id: 't1', name: 'edit', arguments: { input: '@@:open one.ts\n@@:find\na\n@@:rep\nb' } },
        { type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'agenfk verify abc --evidence "x"' } },
      ] } },
      { type: 'message', id: 'r1', timestamp: at(4), message: { role: 'toolResult', toolName: 'edit', isError: false, details: { op: 'update', path: '/w/one.ts' } } },
      { type: 'message', id: 'r2', timestamp: at(5), message: { role: 'toolResult', toolName: 'edit', isError: false, details: { perFileResults: [{ path: '/w/two.ts' }, { path: '/w/three.ts' }] } } },
      { type: 'message', id: 'r3', timestamp: at(6), message: { role: 'toolResult', toolName: 'edit', isError: true, details: { path: '/w/refused.ts' } } },
    ]));
    const id = readTranscriptIdentity(file);
    expect(id.edits.sort()).toEqual(['/w/one.ts', '/w/three.ts', '/w/two.ts']);
    expect(id.advancedCards).toBe(true);
  });
});
