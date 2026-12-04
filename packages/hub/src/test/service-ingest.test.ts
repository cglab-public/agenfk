import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as zlib from 'node:zlib';
import supertest from 'supertest';
import { createHubApp } from '../server';
import { openSqliteDb } from '../db/sqlite';
import { openPgMemDb } from '../db/postgres';
import { issueApiKey } from '../auth/apiKey';
import { issueServiceToken, revokeServiceToken } from '../auth/serviceToken';
import { issueCiToken } from '../services/ciReceipts';
import { createPasswordUser } from '../auth/password';
import { loginAs } from './helpers/loginAs';
import { drainApp } from './helpers/drainApp';
import type { HubDb } from '../db/types';

/**
 * Service-token Hub ingestion endpoint & actor_kind rollups (GH-433).
 *
 * Exercises both SQLite and Postgres (pg-mem) for:
 *  - Auth: 401 missing/invalid/revoked/agk_/ci_, 403 wrong scope, 200 events:ingest
 *  - Schema validation, batch size caps, per-item rejections, org isolation
 *  - Idempotent deduplication on retry for agentRuns, tokenEvents, prs, ciReceipts
 *  - actor_kind default ('human' for spokes vs 'automation'/'factory' for autonomous)
 *  - Requester attribution (email, alias resolution, requesterId, fallback) & zero installations rows
 *  - modelMapping + priceTable normalization on tokenEvents & prs
 *  - Rollup aggregation & filtering by ?actorKind= / ?actor_kind= across
 *    /v1/metrics, /v1/prs/overview, /v1/adherence, /v1/timeline, /v1/usage/overview
 */

const SECRET = 'a'.repeat(64);
const ENV_INGEST_TOKEN = 'env_ingest_tok_abcdef1234567890';
const ENV_READONLY_TOKEN = 'env_readonly_tok_abcdef1234567890';

type Backend = 'sqlite' | 'postgres';

const TEST_PRICE_TABLE = {
  prices: [
    { id: 'claude-sonnet-4.5', input: 3, output: 15, input_cached: 0.3 },
    { id: 'qwen3.8:27b', input: 0.5, output: 1.5, input_cached: 0.1 },
  ],
};

function makeReceipt(id: string, repo: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    version: 1,
    kind: 'verification',
    repo,
    reusable: true,
    card: { id: 'card-1' },
    content: { gitTree: 'a'.repeat(40) },
    execution: { commandRevision: 1, exitCode: 0 },
    ...overrides,
  };
}

describe.each<Backend>(['sqlite', 'postgres'])('POST /v1/ingest/autonomous & actor_kind rollups (%s)', (backend) => {
  let db: HubDb;
  let server: any;
  let ctx: any;
  let cookie: string;

  const srv = () => supertest(server);

  beforeEach(async () => {
    db = backend === 'sqlite' ? await openSqliteDb(':memory:') : await openPgMemDb();
    const out = await createHubApp({
      dbPath: ':memory:',
      secretKey: SECRET,
      sessionSecret: 'test-session-secret',
      defaultOrgId: 'org-a',
      db,
      priceTable: TEST_PRICE_TABLE,
      serviceTokens: [
        { token: ENV_INGEST_TOKEN, orgId: 'org-a', scopes: ['events:ingest'], label: 'asf-env' },
        { token: ENV_READONLY_TOKEN, orgId: 'org-a', scopes: ['readonly:sync'], label: 'ro-env' },
      ],
    } as any);
    ctx = out.ctx;
    server = out.app.listen(0);
    await db.run("INSERT INTO orgs (id, name) VALUES ('org-b', 'org-b') ON CONFLICT (id) DO NOTHING");
    await createPasswordUser(db, 'org-a', 'admin@acme.com', 'pass12345678', 'admin');
    cookie = await loginAs(server, 'admin@acme.com', 'pass12345678');
  });

  afterEach(async () => {
    await drainApp(server);
    ctx.stopWorkers?.();
    await db.close();
  });

  it('enforces service-token auth (401 missing/invalid/revoked/non-service, 403 wrong scope, 200 events:ingest)', async () => {
    const sampleBody = {
      agentRuns: [{ id: 'auth-run-1', occurredAt: '2026-06-01T10:00:00Z' }],
    };

    // Missing token -> 401
    expect((await srv().post('/v1/ingest/autonomous').send(sampleBody)).status).toBe(401);

    // Invalid token -> 401
    expect(
      (await srv().post('/v1/ingest/autonomous').set('Authorization', 'Bearer svc_invalid').send(sampleBody)).status,
    ).toBe(401);

    // Installation API key -> 401
    const apiKey = await issueApiKey(db, 'org-a', 'laptop', { installationId: 'inst-1' });
    expect(
      (await srv().post('/v1/ingest/autonomous').set('Authorization', `Bearer ${apiKey}`).send(sampleBody)).status,
    ).toBe(401);

    // CI token -> 401
    const ci = await issueCiToken(db, 'org-a', { scope: 'org', label: 'ci' }, 'admin@acme.com');
    expect(
      (await srv().post('/v1/ingest/autonomous').set('Authorization', `Bearer ${ci.token}`).send(sampleBody)).status,
    ).toBe(401);

    // Env token with readonly:sync only -> 403
    const rEnvRo = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`)
      .send(sampleBody);
    expect(rEnvRo.status).toBe(403);
    expect(rEnvRo.body.requiredScope).toBe('events:ingest');

    // DB token with readonly:sync only -> 403
    const dbRo = await issueServiceToken(db, 'org-a', { scopes: ['readonly:sync'], label: 'ro-db' });
    const rDbRo = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${dbRo.token}`)
      .send(sampleBody);
    expect(rDbRo.status).toBe(403);

    // Env token with events:ingest -> 200
    const rEnvOk = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send(sampleBody);
    expect(rEnvOk.status).toBe(200);
    expect(rEnvOk.body.ingested).toBe(1);

    // DB token with events:ingest -> 200, then revoked -> 401
    const dbIngest = await issueServiceToken(db, 'org-a', { scopes: ['events:ingest'], label: 'worker-db' });
    const rDbOk = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${dbIngest.token}`)
      .send({ agentRuns: [{ id: 'auth-run-2', occurredAt: '2026-06-01T10:01:00Z' }] });
    expect(rDbOk.status).toBe(200);
    expect(rDbOk.body.ingested).toBe(1);

    await revokeServiceToken(db, 'org-a', dbIngest.tokenHashPreview);
    expect(
      (await srv().post('/v1/ingest/autonomous').set('Authorization', `Bearer ${dbIngest.token}`).send(sampleBody)).status,
    ).toBe(401);
  });

  it('validates batch schema, enforces batch cap, and reports per-item rejections cleanly', async () => {
    // Empty batch -> 400
    expect(
      (await srv().post('/v1/ingest/autonomous').set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`).send({})).status,
    ).toBe(400);

    // Invalid batch actorKind -> 400
    expect(
      (
        await srv()
          .post('/v1/ingest/autonomous')
          .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
          .send({ actorKind: 'robot', agentRuns: [{ id: 'x', occurredAt: '2026-06-01T10:00:00Z' }] })
      ).status,
    ).toBe(400);

    // Batch-level orgId mismatch -> 403
    expect(
      (
        await srv()
          .post('/v1/ingest/autonomous')
          .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
          .send({ orgId: 'org-b', agentRuns: [{ id: 'x', occurredAt: '2026-06-01T10:00:00Z' }] })
      ).status,
    ).toBe(403);

    // > 500 items -> 413
    const tooMany = Array.from({ length: 501 }, (_, i) => ({
      id: `cap-${i}`,
      occurredAt: '2026-06-01T10:00:00Z',
    }));
    expect(
      (
        await srv()
          .post('/v1/ingest/autonomous')
          .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
          .send({ agentRuns: tooMany })
      ).status,
    ).toBe(413);

    // Mixed valid + invalid items in one batch
    const res = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send({
        agentRuns: [
          { id: 'good-1', occurredAt: '2026-06-01T10:00:00Z' },
          { id: '', occurredAt: '2026-06-01T10:00:00Z' }, // missing id
          { id: 'bad-org', orgId: 'org-b', occurredAt: '2026-06-01T10:00:00Z' },
          { id: 'bad-ak', actorKind: 'alien', occurredAt: '2026-06-01T10:00:00Z' },
        ],
        prs: [
          { id: 'bad-pr', occurredAt: '2026-06-01T10:00:00Z', repo: 'acme/app', prNumber: -1 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.ingested).toBe(1);
    expect(res.body.rejected).toBe(4);
    expect(res.body.rejections.map((r: any) => r.reason)).toEqual([
      'invalid',
      'org_mismatch',
      'invalid_actor_kind',
      'invalid',
    ]);
  });

  it('deduplicates all 4 payload kinds idempotently on retry and creates zero installation rows', async () => {
    const reportGz = zlib.gzipSync(Buffer.from('all tests passed\n')).toString('base64');
    const payload = {
      source: 'factory',
      workerId: 'asf-worker-01',
      requesterEmail: 'dev@acme.com',
      repo: 'acme/platform',
      'agent-runs': [
        {
          idempotencyKey: 'run-idem-1',
          occurredAt: '2026-06-02T09:00:00Z',
          type: 'item.closed',
          itemId: 'card-100',
          itemType: 'STORY',
          itemTitle: 'Autonomous story',
        },
      ],
      'token-events': [
        {
          idempotencyKey: 'tok-idem-1',
          occurredAt: '2026-06-02T09:05:00Z',
          itemId: 'card-100',
          client: 'pi',
          model: 'claude-sonnet-4.5',
          turns: 2,
          input: 100_000,
          output: 20_000,
          cacheRead: 50_000,
          cacheWrite: 0,
        },
      ],
      prs: [
        {
          idempotencyKey: 'pr-idem-1',
          occurredAt: '2026-06-02T09:10:00Z',
          repo: 'acme/platform',
          prNumber: 77,
          itemId: 'card-100',
          model: 'claude-sonnet-4.5',
          harness: 'asf',
          sizing: { leafStory: 1, task: 2, bug: 0 },
        },
      ],
      'ci/receipts': [
        {
          receipt: makeReceipt('rcpt-idem-1', 'acme/platform'),
          report: { encoding: 'gzip+base64', data: reportGz, bytes: 17 },
        },
      ],
    };

    const first = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send(payload);
    expect(first.status).toBe(200);
    expect(first.body.ingested).toBe(4);
    expect(first.body.skipped).toBe(0);
    expect(first.body.rejected).toBe(0);
    expect(first.body.counts).toEqual({
      agentRuns: { ingested: 1, skipped: 0, rejected: 0 },
      tokenEvents: { ingested: 1, skipped: 0, rejected: 0 },
      prs: { ingested: 1, skipped: 0, rejected: 0 },
      ciReceipts: { ingested: 1, skipped: 0, rejected: 0 },
    });

    // Retry identical batch -> all 4 skipped, 0 new rows
    const retry = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send(payload);
    expect(retry.status).toBe(200);
    expect(retry.body.ingested).toBe(0);
    expect(retry.body.skipped).toBe(4);
    expect(retry.body.rejected).toBe(0);

    // Conflicting receipt body under same id -> rejected with receipt_conflict
    const conflict = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send({
        ciReceipts: [
          { receipt: makeReceipt('rcpt-idem-1', 'acme/platform', { card: { id: 'card-DIFFERENT' } }) },
        ],
      });
    expect(conflict.status).toBe(200);
    expect(conflict.body.rejected).toBe(1);
    expect(conflict.body.rejections[0].reason).toBe('receipt_conflict');

    // Verify DB rows: actor_kind='factory' (inferred from source='factory'), zero installations
    const evRows = await db.all<{ event_id: string; actor_kind: string; user_key: string }>(
      'SELECT event_id, actor_kind, user_key FROM events WHERE org_id = ? ORDER BY event_id',
      ['org-a'],
    );
    expect(evRows).toHaveLength(3);
    expect(evRows.every((r) => r.actor_kind === 'factory')).toBe(true);
    expect(evRows.every((r) => r.user_key === 'dev@acme.com')).toBe(true);

    const rcptRow = await db.get<{ id: string; actor_kind: string }>(
      'SELECT id, actor_kind FROM receipts WHERE id = ?',
      ['rcpt-idem-1'],
    );
    expect(rcptRow).toEqual({ id: 'rcpt-idem-1', actor_kind: 'factory' });

    const instCount = await db.get<{ n: number | string }>('SELECT COUNT(*) AS n FROM installations');
    expect(Number(instCount?.n ?? 0)).toBe(0);
  });

  it('applies org modelMapping and priceTable normalization to ingested tokenEvents and prs', async () => {
    // Configure an org model alias: qwen38-27b -> qwen3.8:27b
    await db.run(
      `INSERT INTO model_mappings (org_id, alias_model, canonical_model)
       VALUES ('org-a', 'qwen38-27b', 'qwen3.8:27b')`,
    );

    const res = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send({
        actorKind: 'factory',
        tokenEvents: [
          {
            id: 'tok-mapped-1',
            occurredAt: '2026-06-03T12:00:00Z',
            itemId: 'card-m1',
            client: 'pi',
            model: 'coding4/qwen38-27b',
            turns: 3,
            input: 1_000_000,   // $0.50 at qwen3.8:27b rate
            output: 1_000_000,  // $1.50 at qwen3.8:27b rate
            cacheRead: 1_000_000, // $0.10 at qwen3.8:27b cached rate
            cacheWrite: 0,
          },
          {
            id: 'tok-unpriced-1',
            occurredAt: '2026-06-03T12:05:00Z',
            itemId: 'card-m1',
            client: 'pi',
            model: 'custom-internal-model-v9',
            turns: 2,
            input: 500,
            output: 200,
          },
          {
            id: 'tok-reported-1',
            occurredAt: '2026-06-03T12:10:00Z',
            client: 'pi',
            model: 'qwen38-27b',
            turns: 1,
            input: 1000,
            output: 500,
            costUsd: 0.42,
          },
        ],
        prs: [
          {
            id: 'pr-mapped-1',
            occurredAt: '2026-06-03T12:15:00Z',
            repo: 'acme/app',
            prNumber: 91,
            model: 'coding4/qwen38-27b',
            harness: 'pi',
            sizing: { leafStory: 1, task: 1, bug: 0 },
          },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.ingested).toBe(4);

    // Check stored normalized token event
    const mappedRow = await db.get<{ payload: string }>('SELECT payload FROM events WHERE event_id = ?', ['tok-mapped-1']);
    const mappedPayload = JSON.parse(mappedRow!.payload).payload;
    expect(mappedPayload.model).toBe('qwen3.8:27b');
    expect(mappedPayload.rawModel).toBe('coding4/qwen38-27b');
    expect(mappedPayload.usage.total.estimatedCostUsd).toBeCloseTo(2.1, 6);
    expect(mappedPayload.usage.total.unpricedTurns).toBe(0);

    // Check unpriced model keeps unpricedTurns = turns
    const unpricedRow = await db.get<{ payload: string }>('SELECT payload FROM events WHERE event_id = ?', ['tok-unpriced-1']);
    const unpricedPayload = JSON.parse(unpricedRow!.payload).payload;
    expect(unpricedPayload.usage.total.estimatedCostUsd).toBe(0);
    expect(unpricedPayload.usage.total.unpricedTurns).toBe(2);

    // Check reported costUsd is preserved without overwriting with estimate
    const reportedRow = await db.get<{ payload: string }>('SELECT payload FROM events WHERE event_id = ?', ['tok-reported-1']);
    const reportedPayload = JSON.parse(reportedRow!.payload).payload;
    expect(reportedPayload.model).toBe('qwen3.8:27b');
    expect(reportedPayload.usage.total.costUsd).toBeCloseTo(0.42, 6);
    expect(reportedPayload.usage.total.estimatedCostUsd).toBe(0);
    expect(reportedPayload.usage.total.unpricedTurns).toBe(0);

    // Check /v1/usage/overview aggregates card + off-card autonomous tokenEvents
    const usageRes = await srv().get('/v1/usage/overview').set('Cookie', cookie);
    expect(usageRes.status).toBe(200);
    expect(usageRes.body.total.input).toBe(1_001_500);
    expect(usageRes.body.total.estimatedCostUsd).toBeCloseTo(2.1, 6);
    expect(usageRes.body.total.costUsd).toBeCloseTo(0.42, 6);
    expect(usageRes.body.noCard.total.input).toBe(1000);
    expect(usageRes.body.byModel).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ client: 'pi', model: 'qwen3.8:27b', input: 1_000_000 }),
      ]),
    );
    expect(usageRes.body.byActorKind).toEqual(
      expect.arrayContaining([expect.objectContaining({ actor_kind: 'factory' })]),
    );
  });

  it('defaults spoke events to actor_kind=human and supports actorKind filtering & breakdowns across rollups', async () => {
    // 1. Ingest human spoke events via /v1/events (no actor_kind field)
    const apiKey = await issueApiKey(db, 'org-a', 'alice-laptop', { installationId: 'inst-alice' });
    const spokeRes = await srv()
      .post('/v1/events')
      .set('Authorization', `Bearer ${apiKey}`)
      .send({
        events: [
          {
            eventId: 'human-close-1',
            installationId: 'inst-alice',
            orgId: 'org-a',
            occurredAt: '2026-06-05T10:00:00Z',
            type: 'item.closed',
            itemId: 'card-h1',
            actor: { osUser: 'alice', gitName: 'Alice', gitEmail: 'alice@acme.com' },
            payload: {},
          },
          {
            eventId: 'human-trans-1',
            installationId: 'inst-alice',
            orgId: 'org-a',
            occurredAt: '2026-06-05T10:05:00Z',
            type: 'step.transitioned',
            itemId: 'card-h1',
            actor: { osUser: 'alice', gitName: 'Alice', gitEmail: 'alice@acme.com' },
            payload: { fromStatus: 'WORK', toStatus: 'REVIEW', flowRevision: 1, compliant: true },
          },
          {
            eventId: 'human-pr-1',
            installationId: 'inst-alice',
            orgId: 'org-a',
            occurredAt: '2026-06-05T10:10:00Z',
            type: 'pr.opened',
            itemId: 'card-h1',
            actor: { osUser: 'alice', gitName: 'Alice', gitEmail: 'alice@acme.com' },
            payload: { repo: 'acme/web', prNumber: 10, leafStory: 1, sizingShadow: { task: 1, bug: 0 }, model: 'claude-sonnet-4.5', harness: 'claude-code' },
          },
        ],
      });
    expect(spokeRes.status).toBe(200);
    expect(spokeRes.body.ingested).toBe(3);

    // 2. Ingest autonomous factory events via /v1/ingest/autonomous
    const autoRes = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send({
        actorKind: 'factory',
        workerId: 'asf-1',
        requesterEmail: 'bob@acme.com',
        agentRuns: [
          {
            id: 'factory-close-1',
            occurredAt: '2026-06-05T11:00:00Z',
            type: 'item.closed',
            itemId: 'card-f1',
          },
          {
            id: 'factory-trans-1',
            occurredAt: '2026-06-05T11:05:00Z',
            type: 'step.transitioned',
            itemId: 'card-f1',
            fromStatus: 'WORK',
            toStatus: 'REVIEW',
            flowRevision: 1,
            compliant: false,
          },
        ],
        prs: [
          {
            id: 'factory-pr-1',
            occurredAt: '2026-06-05T11:10:00Z',
            repo: 'acme/web',
            prNumber: 11,
            itemId: 'card-f1',
            model: 'claude-sonnet-4.5',
            harness: 'asf',
            sizing: { leafStory: 1, task: 3, bug: 0 }, // 4 + 6 = 10 pts (m)
          },
        ],
      });
    expect(autoRes.status).toBe(200);
    expect(autoRes.body.ingested).toBe(3);

    // 3. Ingest default actorKind ('automation') event
    const defaultAkRes = await srv()
      .post('/v1/ingest/autonomous')
      .set('Authorization', `Bearer ${ENV_INGEST_TOKEN}`)
      .send({
        agentRuns: [{ id: 'auto-default-1', occurredAt: '2026-06-05T12:00:00Z', type: 'validate.passed' }],
      });
    expect(defaultAkRes.status).toBe(200);
    const defaultRow = await db.get<{ actor_kind: string }>('SELECT actor_kind FROM events WHERE event_id = ?', ['auto-default-1']);
    expect(defaultRow?.actor_kind).toBe('automation');

    // 4. /v1/metrics: combined + byActorKind + filtered
    const metricsAll = await srv().get('/v1/metrics').set('Cookie', cookie);
    expect(metricsAll.status).toBe(200);
    expect(metricsAll.body.totals.events_count).toBe(7);
    expect(metricsAll.body.totals.items_closed).toBe(2);
    expect(metricsAll.body.totals.prs_opened).toBe(2);
    expect(metricsAll.body.totals.validate_passes).toBe(1);
    expect(metricsAll.body.byActorKind.human.items_closed).toBe(1);
    expect(metricsAll.body.byActorKind.factory.items_closed).toBe(1);
    expect(metricsAll.body.byActorKind.automation.validate_passes).toBe(1);

    const metricsFactory = await srv().get('/v1/metrics?actorKind=factory').set('Cookie', cookie);
    expect(metricsFactory.status).toBe(200);
    expect(metricsFactory.body.totals.events_count).toBe(3);
    expect(metricsFactory.body.totals.items_closed).toBe(1);
    expect(metricsFactory.body.totals.prs_opened).toBe(1);

    const metricsSnake = await srv().get('/v1/metrics?actor_kind=human').set('Cookie', cookie);
    expect(metricsSnake.status).toBe(200);
    expect(metricsSnake.body.totals.events_count).toBe(3);

    // Invalid actorKind query param -> 400
    expect((await srv().get('/v1/metrics?actorKind=bogus').set('Cookie', cookie)).status).toBe(400);

    // 5. /v1/adherence: combined + byActorKind + filtered
    const adhAll = await srv().get('/v1/adherence').set('Cookie', cookie);
    expect(adhAll.status).toBe(200);
    expect(adhAll.body.judged).toBe(2);
    expect(adhAll.body.compliant).toBe(1);
    expect(adhAll.body.score).toBeCloseTo(0.5, 6);
    expect(adhAll.body.byActorKind.human).toEqual({ judged: 1, compliant: 1, score: 1 });
    expect(adhAll.body.byActorKind.factory).toEqual({ judged: 1, compliant: 0, score: 0 });

    const adhHuman = await srv().get('/v1/adherence?actorKind=human').set('Cookie', cookie);
    expect(adhHuman.status).toBe(200);
    expect(adhHuman.body.judged).toBe(1);
    expect(adhHuman.body.compliant).toBe(1);
    expect(adhHuman.body.score).toBe(1);

    // 6. /v1/prs/overview: combined + byActorKind + filtered
    const prsAll = await srv().get('/v1/prs/overview').set('Cookie', cookie);
    expect(prsAll.status).toBe(200);
    expect(prsAll.body.totals.prs).toBe(2);
    expect(prsAll.body.byActorKind).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ actorKind: 'human', prs: 1 }),
        expect.objectContaining({ actorKind: 'factory', prs: 1, sizePoints: 10 }),
      ]),
    );

    const prsFactory = await srv().get('/v1/prs/overview?actorKind=factory').set('Cookie', cookie);
    expect(prsFactory.status).toBe(200);
    expect(prsFactory.body.totals.prs).toBe(1);
    expect(prsFactory.body.prs[0]).toMatchObject({ prNumber: 11, actorKind: 'factory' });

    // 7. /v1/timeline: returns actor_kind & filters by actor_kind
    const tlFactory = await srv().get('/v1/timeline?actor_kind=factory').set('Cookie', cookie);
    expect(tlFactory.status).toBe(200);
    expect(tlFactory.body.total).toBe(3);
    expect(tlFactory.body.events.every((e: any) => e.actor_kind === 'factory')).toBe(true);
  });
});
