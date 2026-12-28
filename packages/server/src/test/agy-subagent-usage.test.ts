/**
 * GH-411: what agy's subagents use is charged like Claude Code's.
 *
 * agy gives every subagent a conversation (and a session id) of its own, and
 * records whose it is only in conversation_summaries.db. A subagent goes by its
 * own claims, before the first of them by that first one, and with none by the
 * card of the conversation that spawned it. One run in a worktree agy made
 * under its own data folder works for the project its spawner is in.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { DatabaseSync } from 'node:sqlite';
import type { TokenEvent } from '@agenfk/core';
import { SQLiteStorageProvider } from '@agenfk/storage-sqlite';
import { createUsageIngestion, defaultIngestionSources } from '../token-ingestion/service';
import { reattributeAgySubagents } from '../token-ingestion/reattribute';
import { rechargeAfterClaims } from '../token-ingestion/transcriptCards';
import { computeCardUsage } from '../usage/stepUsage';

const CARD_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const CARD_B = 'bbbbbbbb-0000-4000-8000-000000000002';
const ROOT = '10000000-0000-4000-8000-000000000001';
const SUB = '20000000-0000-4000-8000-000000000002';
const NESTED = '30000000-0000-4000-8000-000000000003';

const t = (hhmm: string) => `2026-12-20T${hhmm}:00.000Z`;

describe('usage of agy subagents (GH-411)', () => {
  let home: string;
  let agyDir: string;
  let repo: string;
  let storage: SQLiteStorageProvider;
  let steps: Record<string, number>;

  const logOf = (conv: string) => path.join(agyDir, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
  const write = (conv: string, record: Record<string, unknown>) => {
    const file = logOf(conv);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    steps[conv] = (steps[conv] ?? 0) + 1;
    fs.appendFileSync(file, JSON.stringify({ step_index: steps[conv], status: 'DONE', ...record }) + '\n');
    return String(steps[conv]);
  };
  /** A model turn; returns its turn id. */
  const turn = (conv: string, at: string, extra: Record<string, unknown> = {}) => write(conv, {
    type: 'PLANNER_RESPONSE', source: 'MODEL', created_at: at, model: 'gemini-4-neon-medium', input_tokens: 10, output_tokens: 5, ...extra,
  });
  /** The conversation takes a card, with a call that costs nothing itself. */
  const claim = (conv: string, at: string, card: string) => {
    turn(conv, at, {
      input_tokens: 0, output_tokens: 0,
      tool_calls: [{ name: 'run_command', args: { CommandLine: JSON.stringify(`agenfk verify ${card} --evidence "x"`) } }],
    });
    write(conv, { type: 'GENERIC', source: 'MODEL', created_at: at, content: 'Validation Passed!' });
  };
  const conversation = (id: string, parent: string, workspace: string) => {
    const db = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, parent_conversation_id text NOT NULL DEFAULT "")');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(id, JSON.stringify([pathToFileURL(workspace).href]), parent);
    db.close();
  };
  const worktreeOf = (parent: string, name: string) => path.join(agyDir, 'worktrees', parent, name);

  const sources = () => defaultIngestionSources(home, {});
  const service = () => createUsageIngestion({ storage, sources: sources(), now: () => new Date('2026-12-01T00:00:00Z') });
  const eventOf = async (conv: string, turnId: string) =>
    (await storage.queryTokenEvents({ client: 'agy', sessionId: conv })).find((e) => e.turnId === turnId);
  const cardOf = async (conv: string, turnId: string) => (await eventOf(conv, turnId))?.itemId ?? null;

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-gh411-'));
    agyDir = path.join(home, '.gemini', 'antigravity-cli');
    repo = path.join(home, 'code', 'repo');
    fs.mkdirSync(agyDir, { recursive: true });
    steps = {};
    storage = new SQLiteStorageProvider();
    await storage.init({ path: ':memory:' });
    // A project at the home folder contains agy's own worktrees, as one did in the field.
    await storage.createProject({ id: 'home', name: 'home', projectRoot: home, createdAt: new Date(), updatedAt: new Date() } as any);
    await storage.createProject({ id: 'repo', name: 'repo', projectRoot: repo, createdAt: new Date(), updatedAt: new Date() } as any);
    for (const id of [CARD_A, CARD_B]) {
      await storage.createItem({ id, projectId: 'repo', type: 'TASK', title: id, status: 'IN_PROGRESS', createdAt: new Date(t('09:00')), updatedAt: new Date() } as any);
    }
    conversation(ROOT, '', repo);
  });
  afterEach(async () => { await storage.shutdown(); fs.rmSync(home, { recursive: true, force: true }); });

  it('charges a subagent that never takes a card to the card its spawner was on at that moment', async () => {
    conversation(SUB, ROOT, repo);
    claim(ROOT, t('10:00'), CARD_A);
    claim(ROOT, t('11:00'), CARD_B);
    const before = turn(SUB, t('09:30'));
    const onA = turn(SUB, t('10:30'));
    const onB = turn(SUB, t('11:30'));

    await service().runOnce();

    expect(await cardOf(SUB, before)).toBeNull();
    expect(await cardOf(SUB, onA)).toBe(CARD_A);
    expect(await cardOf(SUB, onB)).toBe(CARD_B);
  });

  it('charges the turns before a subagent takes its card to that card, though they were stored earlier', async () => {
    conversation(SUB, ROOT, repo);
    claim(ROOT, t('10:00'), CARD_A);
    const early = turn(SUB, t('10:10'));
    const svc = service();
    await svc.runOnce();
    expect(await cardOf(SUB, early)).toBe(CARD_A);

    claim(SUB, t('10:20'), CARD_B);
    const later = turn(SUB, t('10:30'));
    await svc.runOnce();

    expect(await cardOf(SUB, early)).toBe(CARD_B);
    expect(await cardOf(SUB, later)).toBe(CARD_B);
  });

  it('moves a helper’s stored turns when the claim of its spawner is read after them', async () => {
    conversation(SUB, ROOT, repo);
    const helper = turn(SUB, t('10:30'));
    const svc = service();
    await svc.runOnce();
    expect(await cardOf(SUB, helper)).toBeNull();

    claim(ROOT, t('10:00'), CARD_A);
    await svc.runOnce();

    expect(await cardOf(SUB, helper)).toBe(CARD_A);
  });

  it('takes a helper spawned by a subagent to that subagent’s card, not the root’s', async () => {
    conversation(SUB, ROOT, repo);
    conversation(NESTED, SUB, repo);
    claim(ROOT, t('10:00'), CARD_A);
    const helper = turn(NESTED, t('10:10'));
    const svc = service();
    await svc.runOnce();
    claim(SUB, t('10:20'), CARD_B);
    await svc.runOnce();

    expect(await cardOf(NESTED, helper)).toBe(CARD_B);
  });

  it('leaves a subagent’s turns after its card closed on no card', async () => {
    conversation(SUB, ROOT, repo);
    claim(ROOT, t('10:00'), CARD_A);
    claim(SUB, t('10:10'), CARD_B);
    await storage.recordCardClose(CARD_B, t('10:30'));
    const after = turn(SUB, t('10:40'));

    await service().runOnce();

    expect(await cardOf(SUB, after)).toBeNull();
  });

  it('counts a subagent in an agy worktree for its spawner’s project', async () => {
    conversation(SUB, ROOT, worktreeOf(ROOT, 'subagent-one'));
    conversation(NESTED, SUB, worktreeOf(SUB, 'subagent-two'));
    const direct = turn(SUB, t('10:00'));
    const nested = turn(NESTED, t('10:00'));

    await service().runOnce();

    expect((await eventOf(SUB, direct))?.projectId).toBe('repo');
    expect((await eventOf(NESTED, nested))?.projectId).toBe('repo');
  });

  it('corrects the project of a conversation whose worktree an earlier version had saved', async () => {
    const worktree = worktreeOf(ROOT, 'subagent-one');
    conversation(SUB, ROOT, worktree);
    turn(SUB, t('10:00'));
    const svc = service();
    await svc.runOnce();
    const state = (await storage.getIngestionState(logOf(SUB)))!;
    await storage.setIngestionState({ ...state, parserState: JSON.stringify({ cwd: worktree }) });

    const next = turn(SUB, t('10:10'));
    await svc.runOnce();

    expect((await eventOf(SUB, next))?.projectId).toBe('repo');
  });

  it('a flush of the spawner’s session reads its subagents’ logs too', async () => {
    conversation(SUB, ROOT, repo);
    conversation(NESTED, SUB, repo);
    claim(ROOT, t('10:00'), CARD_A);
    const helper = turn(SUB, t('10:10'));
    const nested = turn(NESTED, t('10:10'));

    await service().flush([{ client: 'agy', sessionId: ROOT }]);

    expect(await cardOf(SUB, helper)).toBe(CARD_A);
    expect(await cardOf(NESTED, nested)).toBe(CARD_A);
  });

  describe('turns stored before the fix', () => {
    let seq = 0;
    const stored = async (conv: string, at: string, over: Partial<TokenEvent> = {}) => {
      const id = `old-${++seq}`;
      await storage.insertTokenEvent({
        id, ts: at, client: 'agy', sessionId: conv, turnId: id, dedupKey: `${conv}:${id}`, model: 'gemini-4-neon-medium',
        input: 10, cachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 5, reasoning: 0, total: 15,
        projectId: 'home', sourcePath: logOf(conv), sourceOffset: seq, ...over,
      });
      return id;
    };
    const byId = async (id: string) => (await storage.queryTokenEvents({})).find((e) => e.id === id)!;
    const claimed = (conv: string, at: string, itemId: string) =>
      storage.recordTranscriptClaim({ client: 'agy', sessionId: conv, agentId: '', itemId, projectId: 'repo', at });
    const migrate = () => reattributeAgySubagents(storage, { log: () => {} });

    it('are charged again once: to their card, else to the right project', async () => {
      conversation(SUB, ROOT, worktreeOf(ROOT, 'subagent-one'));
      await claimed(ROOT, t('10:00'), CARD_A);
      const beforeAnyCard = await stored(SUB, t('09:30'));
      const helper = await stored(SUB, t('10:30'));
      const cardUsage = await computeCardUsage(storage, CARD_A, true, null, 'DONE');
      await storage.updateItem(CARD_A, { cardUsage } as any);
      expect(cardUsage!.total.turns).toBe(0);

      expect(await migrate()).toMatchObject({ skipped: false, moved: 1, reprojected: 1, cardsRecomputed: 1 });

      expect(await byId(helper)).toMatchObject({ itemId: CARD_A, projectId: 'repo' });
      expect((await byId(beforeAnyCard)).itemId ?? null).toBeNull();
      expect((await byId(beforeAnyCard)).projectId).toBe('repo');
      expect(((await storage.getItem(CARD_A)) as any).cardUsage.total.turns).toBe(1);
      expect(await migrate()).toMatchObject({ skipped: true });
    });

    it('interrupted before the totals were recomputed, recomputes them on the next start', async () => {
      conversation(SUB, ROOT, repo);
      await claimed(ROOT, t('10:00'), CARD_A);
      await stored(SUB, t('10:30'));
      await storage.updateItem(CARD_A, { cardUsage: await computeCardUsage(storage, CARD_A, true, null, 'DONE') } as any);
      const updateItem = storage.updateItem.bind(storage);
      storage.updateItem = async () => { throw new Error('stopped'); };
      await expect(migrate()).rejects.toThrow('stopped');
      storage.updateItem = updateItem;

      await migrate();

      expect(((await storage.getItem(CARD_A)) as any).cardUsage.total.turns).toBe(1);
    });

    it('a claim read late lets the server answer requests while it charges many turns again', async () => {
      conversation(SUB, ROOT, repo);
      for (let i = 0; i < 450; i++) await stored(SUB, t('10:30'));
      await claimed(ROOT, t('10:00'), CARD_A);
      let answered = 0;
      const request = () => { answered++; pending = setImmediate(request); };
      let pending = setImmediate(request);
      const moved = await rechargeAfterClaims(storage, 'agy', [{ sessionId: ROOT, agentId: '', at: t('10:00') }], new Set(), logOf(ROOT));
      clearImmediate(pending);
      expect(moved).toBe(450);
      expect(answered).toBeGreaterThanOrEqual(2);
    });

    it('leaves alone a turn already on a card, and every turn of a root conversation', async () => {
      conversation(SUB, ROOT, repo);
      await claimed(ROOT, t('10:00'), CARD_A);
      const onCard = await stored(SUB, t('10:30'), { itemId: CARD_B, projectId: 'repo' });
      const root = await stored(ROOT, t('10:30'));

      expect(await migrate()).toMatchObject({ moved: 0, reprojected: 0 });

      expect((await byId(onCard)).itemId).toBe(CARD_B);
      expect(await byId(root)).toMatchObject({ projectId: 'home' });
    });
  });
});
