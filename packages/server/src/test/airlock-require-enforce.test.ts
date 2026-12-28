/**
 * GH-432 (77fc7a0d): a launch made with --require-enforce, while the org observes.
 * The server judges its tool calls as enforced, remembers the cards it touched, and
 * runs their commands in the sandbox, enforced; everything else stays observed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SQLiteStorageProvider } from '@agenfk/storage-sqlite';
import {
  AIRLOCK_SESSION_HEADER, airlockLaunchNonce, mintAirlockSessionMarker, normalizeAirlockPolicy, writeReadonlySyncCache,
} from '@agenfk/core';
import { registerAirlockRoutes } from '../airlock/routes';
import { airlockCoverageMiddleware, coverWritesIn } from '../airlock/coverage';
import { airlockCommandFor, airlockHooksOff, type AirlockRunDeps } from '../airlock/execWrap';

const TOKEN = 'airlock-report-token-0123456789abcdef';
let storage: SQLiteStorageProvider;
let tmp: string;
let app: express.Express;

const orgPolicy = (mode: string) => normalizeAirlockPolicy({ mode, hosts: { allow: ['api.github.com'], deny: ['evil.example'] }, models: [{ client: 'opencode' }] });
const putOrg = (mode: string, revision = 1) => storage.putAirlockPolicy({
  scope: 'local', revision, policy: orgPolicy(mode), updatedAt: new Date().toISOString(), updatedBy: 'test', authority: 'local',
}, revision - 1);

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'airlock-require-enforce-')));
  vi.stubEnv('AGENFK_AIRLOCK_CACHE_DIR', path.join(tmp, 'cache'));
  storage = coverWritesIn(new SQLiteStorageProvider());
  await storage.init({ path: path.join(tmp, 'db.sqlite') });
  await putOrg('observe');
  for (const [id, parentId] of [['s1', undefined], ['t1', 's1'], ['s2', undefined]] as const) {
    await storage.createItem({ id, projectId: 'p', type: parentId ? 'TASK' : 'STORY', title: id, status: 'TODO', parentId, createdAt: new Date(), updatedAt: new Date() } as any);
  }
  app = express();
  app.use(express.json());
  app.use(airlockCoverageMiddleware({ storage: () => storage, reportToken: () => TOKEN }));
  registerAirlockRoutes(app, {
    storage: () => storage, hubJoined: () => false, recordHubEvent: vi.fn(), emit: vi.fn(), activeWork: () => null,
    stateFile: () => path.join(tmp, 'airlock-state.json'), projectRepoOf: async () => null, reportToken: () => TOKEN,
  });
  app.put('/items/:id', (_req, res) => { res.json({ ok: true }); });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await storage.shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const launch = (requireEnforce: boolean, random = requireEnforce ? 'strict' : 'plain') => airlockLaunchNonce('p', random, { requireEnforce });
const marked = (requireEnforce: boolean) => ({ [AIRLOCK_SESSION_HEADER]: mintAirlockSessionMarker(TOKEN, launch(requireEnforce)) });
const evaluate = (headers: Record<string, string>) => request(app).post('/airlock/evaluate').set(headers)
  .send({ client: 'agy', model: 'google/gemini-3', toolName: 'run_command', args: { url: 'https://evil.example/x' } });

describe('tool calls', () => {
  it('are refused for the launch that requires enforce, its model unselected by the org, and allowed for any other', async () => {
    const strict = await evaluate(marked(true));
    expect(strict.body.verdict.decision).toBe('deny');
    expect(strict.body).toMatchObject({ mode: 'enforce', applies: true });
    expect((await evaluate(marked(false))).body.verdict.decision).toBe('allow');
    expect((await evaluate({})).body.verdict.decision).toBe('allow');
  });

  it('stay refused when the org turns the policy off while the session runs', async () => {
    await putOrg('off', 2);
    expect((await evaluate(marked(true))).body.verdict.decision).toBe('deny');
  });

  it('are logged under the mode that judged them', async () => {
    await evaluate(marked(true));
    const { body } = await request(app).get('/airlock/decisions');
    expect(body.decisions[0]).toMatchObject({ decision: 'deny', mode: 'enforce' });
  });

  it('a proxy decision is logged under its launch\'s mode', async () => {
    const report = (l: string, host: string) => request(app).post('/airlock/proxy-decisions').set('x-agenfk-airlock-report', TOKEN)
      .send({ client: 'agy', model: 'google/gemini-3', launch: l, decisions: [{ host, port: 443, decision: 'deny', rule: 'not-on-allow-list' }] });
    await report(launch(true), 'a.example');
    await report(launch(false), 'b.example');
    const { body } = await request(app).get('/airlock/decisions');
    const modeOf = (h: string) => body.decisions.find((d: any) => d.target.startsWith(h)).mode;
    expect(modeOf('a.example')).toBe('enforce');
    expect(modeOf('b.example')).toBe('observe');
  });
});

describe('commands of the cards it touched', () => {
  let cli: string;
  const deps = (): AirlockRunDeps => ({
    storage: () => storage, effectiveMode: async () => 'observe', cliPath: () => cli, platform: 'linux',
  });
  beforeEach(() => { cli = path.join(tmp, 'agenfk.js'); fs.writeFileSync(cli, ''); });

  it('run sandboxed and enforced, from any card of the tree, though the org observes', async () => {
    await request(app).put('/items/t1').set(marked(true)).send({});
    for (const id of ['t1', 's1']) {
      const r = await airlockCommandFor(deps(), id, 'npm test', '/w');
      expect(r.sandboxed, id).toBe(true);
      expect(r.command).toContain(' airlock exec --no-process-group --require-enforce ');
      expect(await airlockHooksOff(deps(), id)).toBe(true);
    }
    expect((await airlockCommandFor(deps(), 's2', 'npm test', '/w')).sandboxed).toBe(false);
  });

  it('a card an observing launch touched first is enforced once a strict launch touches it', async () => {
    await request(app).put('/items/t1').set(marked(false)).send({});
    expect((await airlockCommandFor(deps(), 't1', 'npm test', '/w')).sandboxed).toBe(false);
    expect(await airlockHooksOff(deps(), 't1')).toBe(false);
    await request(app).put('/items/t1').set(marked(true)).send({});
    expect((await airlockCommandFor(deps(), 't1', 'npm test', '/w')).sandboxed).toBe(true);
  });

  it('a card a strict launch creates is remembered too, and an observing one later does not undo it', async () => {
    app.post('/make', async (_req, res) => {
      await storage.createItem({ id: 'made', projectId: 'p', type: 'TASK', title: 'made', status: 'TODO', createdAt: new Date(), updatedAt: new Date() } as any);
      res.json({});
    });
    await request(app).post('/make').set(marked(true)).send({});
    await request(app).put('/items/made').set(marked(false)).send({});
    expect((await airlockCommandFor(deps(), 'made', 'npm test', '/w')).command).toContain('--require-enforce');
  });

  it('under an org that enforces, a card no strict launch touched runs as before', async () => {
    await request(app).put('/items/t1').set(marked(false)).send({});
    const r = await airlockCommandFor({ ...deps(), effectiveMode: async () => 'enforce' }, 't1', 'npm test', '/w');
    expect(r.sandboxed).toBe(true);
    expect(r.command).not.toContain('--require-enforce');
  });
});

describe('GET /airlock/policy', () => {
  it('says this server can hold a launch to enforce', async () => {
    expect((await request(app).get('/airlock/policy')).body.capabilities).toContain('require-enforce');
  });

  it('says when a policy from the read-only sync was last checked; a local one has no such date', async () => {
    expect((await request(app).get('/airlock/policy?projectId=p')).body.readonlySync).toBeUndefined();
    const checkedAt = '2026-12-27T10:00:00.000Z';
    writeReadonlySyncCache({
      schemaVersion: 1, hubUrl: 'https://hub.example', orgId: 'o', etag: null, revision: 4, iocRevision: 0,
      syncedAt: '2026-12-01T00:00:00.000Z', checkedAt,
      airlock: { policy: orgPolicy('observe'), revision: 4, iocRevision: 0, updatedAt: null },
      flows: { active: null, defaultFlowId: null, available: [], assignments: [] },
    }, path.join(tmp, 'cache'), { stateFile: path.join(tmp, 'state.json') });
    const { body } = await request(app).get('/airlock/policy?projectId=p');
    expect(body.source).toBe('hub');
    expect(body.readonlySync.checkedAt).toBe(checkedAt);
  });
});
