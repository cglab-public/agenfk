import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { TokenEvent, IngestionState } from '@agenfk/core';
import { parseOmpJsonl } from '../token-ingestion/parsers/pi';
import { createUsageIngestion, defaultIngestionSources } from '../token-ingestion/service';
import { summarizeToolCall } from '../agent-runs/pi-parser';

/** GH-455: usage of omp sessions, record shapes as omp 19.8.6 writes them. */
const PARENT = '01a2bca3-2b45-7170-9c6b-67f413246722';
const CHILD = '01a2bca3-4a41-76cc-a552-2879eaaadaaa';
const usage = (n: number) => ({ input: n, output: 10, cacheRead: 5, cacheWrite: 1, totalTokens: n + 16, reasoningTokens: 4, cost: { total: 0.25 } });
const head = (id: string) => [{ type: 'title', title: 'x' }, { type: 'session', version: 3, id, timestamp: '2026-12-28T12:00:00.000Z', cwd: '/repo' }];
const turn = (id: string, over: object = {}, n = 100) => ({
  type: 'message', id, timestamp: '2026-12-28T12:00:05.000Z',
  message: { role: 'assistant', provider: 'bridge', model: 'haiku', content: [], usage: usage(n), timestamp: 1798461139844, ...over },
});
const text = (...rs: object[]) => rs.map((r) => JSON.stringify(r)).join('\n') + '\n';

describe('parseOmpJsonl', () => {
  it('counts each response as omp, with its reasoning tokens', () => {
    const [ev, ...rest] = parseOmpJsonl(text(...head(PARENT), turn('e1', { responseId: 'chatcmpl-1' })), '/p/x.jsonl', 0);
    expect(rest).toEqual([]);
    expect(ev).toMatchObject({
      client: 'omp', sessionId: PARENT, cwd: '/repo', model: 'haiku', input: 100, output: 10, cacheRead: 5, cacheWrite: 1,
      reasoning: 4, total: 116, costUsd: 0.25, dedupKey: 'chatcmpl-1',
    });
  });

  it('counts the calls omp makes outside the conversation (titles, compaction, judges)', () => {
    const side = { type: 'model_usage', id: 'm1', timestamp: '2026-12-28T12:00:06.000Z', purpose: 'title', provider: 'typesafe', model: 'jev-1.14.0', usage: usage(824) };
    const events = parseOmpJsonl(text(...head(PARENT), side), '/p/x.jsonl', 0);
    expect(events).toEqual([expect.objectContaining({ client: 'omp', model: 'jev-1.14.0', input: 824, sessionId: PARENT })]);
  });

  it('counts a turn once when a fork copies it under a new session id, with or without a response id', () => {
    for (const over of [{ responseId: 'chatcmpl-1' }, {}]) {
      const [a] = parseOmpJsonl(text(...head(PARENT), turn('e1', over)), '/p/a.jsonl', 0);
      const [b] = parseOmpJsonl(text(...head(CHILD), turn('e1', over)), '/p/b.jsonl', 0);
      expect(a.dedupKey).toBeTruthy();
      expect(b.dedupKey).toBe(a.dedupKey);
    }
    const [c] = parseOmpJsonl(text(...head(CHILD), turn('e1', { timestamp: 1798461139999 })), '/p/c.jsonl', 0);
    const [d] = parseOmpJsonl(text(...head(CHILD), turn('e1')), '/p/d.jsonl', 0);
    expect(c.dedupKey).not.toBe(d.dedupKey);
  });
});

describe('omp usage on cards', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-omp-usage-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const dir = () => path.join(home, '.omp', 'agent', 'sessions', '-repo');
  const parentLog = () => path.join(dir(), `2026-12-28T12-00-00-000Z_${PARENT}`);
  const put = (file: string, body: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };

  function service(cards: Record<string, string>) {
    const inserted: TokenEvent[] = [];
    const states: Record<string, IngestionState> = {};
    const storage: any = {
      insertTokenEvent: async (ev: TokenEvent) => { inserted.push(ev); },
      getIngestionState: async (p: string) => states[p] ?? null,
      setIngestionState: async (s: IngestionState) => { states[s.sourcePath] = s; },
      ensureIngestionEpoch: async () => '2026-01-01T00:00:00.000Z',
      listProjects: async () => [],
      listItems: async () => [],
      queryTokenEvents: async () => [],
      sessionCardAt: async (client: string, id: string) => (client === 'omp' && cards[id] ? { itemId: cards[id] } : null),
    };
    const sources = defaultIngestionSources(home, {}).filter((s) => s.client === 'omp');
    return { inserted, svc: createUsageIngestion({ storage, sources }) };
  }
  const byId = (events: TokenEvent[]) => Object.fromEntries(events.map((e) => [e.sessionId, e.itemId]));

  it('reads the default folder and the profiles', () => {
    fs.mkdirSync(path.join(home, '.omp', 'profiles', 'work', 'agent'), { recursive: true });
    expect(defaultIngestionSources(home, {}).filter((s) => s.client === 'omp').map((s) => s.rootDir)).toEqual([
      path.join(home, '.omp', 'agent', 'sessions'), path.join(home, '.omp', 'profiles', 'work', 'agent', 'sessions'),
    ]);
  });

  it('charges a subagent with no card of its own to its parent\'s card', async () => {
    put(`${parentLog()}.jsonl`, text(...head(PARENT), turn('e1')));
    put(path.join(parentLog(), 'Echo.jsonl'), text(...head(CHILD), turn('e2')));
    const { inserted, svc } = service({ [PARENT]: 'card-p' });
    await svc.runOnce();
    expect(byId(inserted)).toEqual({ [PARENT]: 'card-p', [CHILD]: 'card-p' });
  });

  it('charges a helper\'s helper to the card of the helper that started it, not of the session above both', async () => {
    // omp keeps every level in the first session's folder: only the header names who started whom.
    const GRANDCHILD = '01a2bca3-5b52-7aaa-8bbb-3990fbbbebbb';
    const startedBy = (id: string, parentSession: string) => head(id).map((r: any) => (r.type === 'session' ? { ...r, parentSession, forkTrigger: 'task' } : r));
    put(`${parentLog()}.jsonl`, text(...head(PARENT), turn('e1')));
    put(path.join(parentLog(), 'Echo.jsonl'), text(...startedBy(CHILD, `${parentLog()}.jsonl`), turn('e2')));
    put(path.join(parentLog(), 'Deep.jsonl'), text(...startedBy(GRANDCHILD, path.join(parentLog(), 'Echo.jsonl')), turn('e3')));
    const both = service({ [PARENT]: 'card-p', [CHILD]: 'card-c' });
    await both.svc.runOnce();
    expect(byId(both.inserted)).toEqual({ [PARENT]: 'card-p', [CHILD]: 'card-c', [GRANDCHILD]: 'card-c' });
    const top = service({ [PARENT]: 'card-p' });
    await top.svc.runOnce();
    expect(byId(top.inserted)).toEqual({ [PARENT]: 'card-p', [CHILD]: 'card-p', [GRANDCHILD]: 'card-p' });
  });

  it('charges a subagent with a card of its own to that card', async () => {
    put(path.join(parentLog(), 'Echo.jsonl'), text(...head(CHILD), turn('e2')));
    const { inserted, svc } = service({ [PARENT]: 'card-p', [CHILD]: 'card-c' });
    await svc.runOnce();
    expect(byId(inserted)).toEqual({ [CHILD]: 'card-c' });
  });

  it('a verify reads the subagents\' logs too, whether the parent or the subagent ran it', async () => {
    put(path.join(parentLog(), 'Echo.jsonl'), text(...head(CHILD), turn('e2')));
    for (const sessionId of [PARENT, CHILD]) {
      const { inserted, svc } = service({ [PARENT]: 'card-p' });
      await svc.flush([{ client: 'omp', sessionId }]);
      expect(inserted.map((e) => e.sessionId)).toEqual([CHILD]);
    }
  });
});

describe('the runs panel on an omp edit', () => {
  it('names the files, not the start of the edit script', () => {
    expect(summarizeToolCall('edit', { input: '@@:open math.js\n@@:find\na\n@@:rep\nb\n@@:open test.js\n@@:find\nc' })).toBe('math.js, test.js');
  });
});
