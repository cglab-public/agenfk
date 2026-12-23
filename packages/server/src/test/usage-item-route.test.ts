/**
 * GH-411: GET /items/:id/usage - a card's usage so far with its sub-cards',
 * whether or not it has closed. The board shows it on an open parent, whose
 * own steps say nothing of what the agents on its sub-cards used.
 */
import { removeTestDb, testDbPath } from './helpers/testDb';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import * as fs from 'fs';
import type { TokenEvent } from '@agenfk/core';

const TEST_DB = testDbPath('usage-item-route-test-db.sqlite');
process.env.AGENFK_DB_PATH = TEST_DB;
if (fs.existsSync(TEST_DB)) fs.unlinkSync(TEST_DB);

import { app, initStorage, closeStorage, storage } from '../server';

let __server: import('http').Server;
const agent = () => request(__server);
beforeAll(async () => { await initStorage(); __server = app.listen(0); });
afterAll(async () => { await new Promise<void>(r => __server.close(() => r())); });
afterAll(async () => { await removeTestDb(TEST_DB, closeStorage); });

let n = 0;
const turn = (itemId: string, input: number): TokenEvent => ({
  id: `iu-${++n}`, ts: new Date().toISOString(), client: 'agy', sessionId: 's', model: 'gemini-4-neon-medium', itemId,
  input, cachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: input, sourcePath: '/logs/t.jsonl', sourceOffset: n,
});

describe('GET /items/:id/usage', () => {
  let ids: Record<'epic' | 'story' | 'task' | 'idle', string>;
  beforeAll(async () => {
    const projectId = (await agent().post('/projects').send({ name: 'item-usage' })).body.id;
    const create = async (type: string, title: string, parentId?: string) =>
      (await agent().post('/items').send({ type, title, projectId, parentId })).body.id as string;
    const epic = await create('EPIC', 'epic');
    const story = await create('STORY', 'story', epic);
    ids = { epic, story, task: await create('TASK', 'task', story), idle: await create('STORY', 'idle', epic) };
    await storage.insertTokenEvent(turn(ids.epic, 1));
    await storage.insertTokenEvent(turn(ids.story, 20));
    await storage.insertTokenEvent(turn(ids.task, 300));
  });

  it('adds up an open card and everything under it, and splits it by direct sub-card', async () => {
    const r = await agent().get(`/items/${ids.epic}/usage`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.total).toMatchObject({ turns: 3, input: 321 });
    expect(r.body.cards).toBe(4);
    expect(r.body.byModel).toEqual([expect.objectContaining({ client: 'agy', model: 'gemini-4-neon-medium', turns: 3 })]);
    const subs = Object.fromEntries(r.body.subCards.map((s: any) => [s.id, s]));
    expect(subs[ids.story]).toMatchObject({ title: 'story', total: { turns: 2, input: 320 } });
    expect(subs[ids.idle]).toMatchObject({ title: 'idle', total: { turns: 0 } });
    expect(Object.keys(subs)).toHaveLength(2);
  });

  it('answers 404 for a card that does not exist', async () => {
    expect((await agent().get('/items/00000000-0000-4000-8000-000000000000/usage')).status).toBe(404);
  });
});
