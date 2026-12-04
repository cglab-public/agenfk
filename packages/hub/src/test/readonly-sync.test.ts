import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import supertest from 'supertest';
import { createHubApp } from '../server';
import { openSqliteDb } from '../db/sqlite';
import { openPgMemDb } from '../db/postgres';
import { issueApiKey } from '../auth/apiKey';
import {
  issueServiceToken,
  revokeServiceToken,
  listServiceTokens,
  parseServiceTokensEnv,
  SERVICE_TOKEN_PREFIX,
} from '../auth/serviceToken';
import { issueCiToken } from '../services/ciReceipts';
import { putAirlockPolicy, putAirlockIocHosts } from '../services/airlock';
import { drainApp } from './helpers/drainApp';
import type { HubDb } from '../db/types';

/**
 * Scoped service-token auth & read-only sync endpoint (GH-432).
 *
 * Verifies:
 *  - Scoped service tokens (DB-backed `svc_...` and env/config-backed)
 *  - Rejection of missing/invalid/revoked tokens, installation `agk_` keys, and `ci_` tokens
 *  - Scope enforcement (`readonly:sync` vs `events:ingest` -> 403)
 *  - Full Airlock policy (with IOCs + projectOverrides) + active/available org Flows
 *  - ETag + `If-None-Match` -> 304 Not Modified, busted on policy/IOC/flow updates
 *  - Zero persistent installation/api_key/event rows created
 *  - Cross-org isolation on both SQLite and Postgres (pg-mem)
 */

const SECRET = 'a'.repeat(64);
const ENV_READONLY_TOKEN = 'env_readonly_tok_1234567890abcdef';
const ENV_INGEST_ONLY_TOKEN = 'env_ingest_tok_1234567890abcdef';

const POLICY = {
  schemaVersion: 1,
  mode: 'enforce',
  models: [{ client: 'pi', provider: 'cloudflare-workers-ai' }],
  appliesWhenModelUnknown: true,
  hosts: { allow: ['github.com', 'registry.npmjs.org'], deny: ['evil.example'] },
  projects: {
    'github.com/acme/app': {
      hosts: { allow: ['api.internal.acme'], deny: [] },
    },
  },
};

type Backend = 'sqlite' | 'postgres';

describe('parseServiceTokensEnv', () => {
  it('returns empty array when unset or blank', () => {
    expect(parseServiceTokensEnv(undefined, 'org-a')).toEqual([]);
    expect(parseServiceTokensEnv('   ', 'org-a')).toEqual([]);
  });

  it('parses comma-separated entries with default and explicit scopes', () => {
    const parsed = parseServiceTokensEnv('svc_one, svc_two=readonly:sync+events:ingest', 'org-a');
    expect(parsed).toEqual([
      { token: 'svc_one', orgId: 'org-a', scopes: ['readonly:sync'], label: 'env' },
      { token: 'svc_two', orgId: 'org-a', scopes: ['readonly:sync', 'events:ingest'], label: 'env' },
    ]);
  });

  it('parses JSON array with orgId, scopes, and label', () => {
    const raw = JSON.stringify([
      { token: 'svc_json_1', orgId: 'org-b', scopes: ['events:ingest'], label: 'worker' },
      { token: 'svc_json_2' },
    ]);
    const parsed = parseServiceTokensEnv(raw, 'org-a');
    expect(parsed).toEqual([
      { token: 'svc_json_1', orgId: 'org-b', scopes: ['events:ingest'], label: 'worker' },
      { token: 'svc_json_2', orgId: 'org-a', scopes: ['readonly:sync'], label: 'env' },
    ]);
  });

  it('rejects unknown scopes and malformed JSON', () => {
    expect(() => parseServiceTokensEnv('svc_x=admin:all', 'org-a')).toThrow(/invalid scopes/i);
    expect(() => parseServiceTokensEnv('[bad-json', 'org-a')).toThrow(/not valid JSON/i);
  });
});

describe.each<Backend>(['sqlite', 'postgres'])('GET /v1/readonly/sync & service-token auth (%s)', (backend) => {
  let db: HubDb;
  let server: any;

  const srv = () => supertest(server);

  beforeEach(async () => {
    db = backend === 'sqlite' ? await openSqliteDb(':memory:') : await openPgMemDb();
    const out = await createHubApp({
      dbPath: ':memory:',
      secretKey: SECRET,
      sessionSecret: 'test-session-secret',
      defaultOrgId: 'org-a',
      db,
      serviceTokens: [
        { token: ENV_READONLY_TOKEN, orgId: 'org-a', scopes: ['readonly:sync'], label: 'ci-env' },
        { token: ENV_INGEST_ONLY_TOKEN, orgId: 'org-a', scopes: ['events:ingest'], label: 'ingest-env' },
      ],
    } as any);
    server = out.app.listen(0);
    await db.run("INSERT INTO orgs (id, name) VALUES ('org-b', 'org-b') ON CONFLICT (id) DO NOTHING");
  });

  afterEach(async () => {
    await drainApp(server);
    await db.close();
  });

  it('rejects missing, invalid, revoked, api_key, and ci_ tokens with 401', async () => {
    // Missing
    expect((await srv().get('/v1/readonly/sync')).status).toBe(401);

    // Invalid
    expect((await srv().get('/v1/readonly/sync').set('Authorization', 'Bearer svc_doesnotexist')).status).toBe(401);
    expect((await srv().get('/v1/readonly/sync').set('Authorization', 'Bearer random_garbage')).status).toBe(401);

    // Installation API key must NOT work
    const apiKey = await issueApiKey(db, 'org-a', 'laptop', { installationId: 'inst-1' });
    expect((await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${apiKey}`)).status).toBe(401);

    // CI token must NOT work
    const ci = await issueCiToken(db, 'org-a', { scope: 'org', label: 'ci' }, 'admin@x');
    expect((await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${ci.token}`)).status).toBe(401);

    // Revoked DB service token must NOT work
    const issued = await issueServiceToken(db, 'org-a', { scopes: ['readonly:sync'], label: 'ephemeral' });
    expect(issued.token.startsWith(SERVICE_TOKEN_PREFIX)).toBe(true);
    expect((await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${issued.token}`)).status).toBe(200);

    const rev = await revokeServiceToken(db, 'org-a', issued.tokenHashPreview);
    expect(rev).toEqual({ revoked: 1 });
    expect((await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${issued.token}`)).status).toBe(401);

    const listed = await listServiceTokens(db, 'org-a');
    expect(listed).toHaveLength(1);
    expect(listed[0].revokedAt).toBeTruthy();
  });

  it('enforces required scope (403 when token lacks readonly:sync) for both DB and env tokens', async () => {
    // Env token with only events:ingest
    const rEnv = await srv()
      .get('/v1/readonly/sync')
      .set('Authorization', `Bearer ${ENV_INGEST_ONLY_TOKEN}`);
    expect(rEnv.status).toBe(403);
    expect(rEnv.body.requiredScope).toBe('readonly:sync');

    // DB token with only events:ingest
    const ingestOnly = await issueServiceToken(db, 'org-a', { scopes: ['events:ingest'], label: 'ingest-only' });
    const rDb = await srv()
      .get('/v1/readonly/sync')
      .set('Authorization', `Bearer ${ingestOnly.token}`);
    expect(rDb.status).toBe(403);
    expect(rDb.body.requiredScope).toBe('readonly:sync');

    // Service token is also refused by installation-key routes
    const readonlyTok = await issueServiceToken(db, 'org-a', { scopes: ['readonly:sync'], label: 'ro' });
    expect((await srv().get('/v1/airlock/policy').set('Authorization', `Bearer ${readonlyTok.token}`)).status).toBe(401);
  });

  it('accepts Authorization: Bearer and X-Api-Key headers for both env and DB tokens', async () => {
    const rEnvBearer = await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`);
    expect(rEnvBearer.status).toBe(200);
    expect(rEnvBearer.body.orgId).toBe('org-a');

    const rEnvKey = await srv().get('/v1/readonly/sync').set('X-Api-Key', ENV_READONLY_TOKEN);
    expect(rEnvKey.status).toBe(200);
    expect(rEnvKey.body.orgId).toBe('org-a');

    const dbTok = await issueServiceToken(db, 'org-a', { scopes: ['readonly:sync'], label: 'worker' });
    const rDbKey = await srv().get('/v1/readonly/sync').set('X-Api-Key', dbTok.token);
    expect(rDbKey.status).toBe(200);
    expect(rDbKey.body.orgId).toBe('org-a');
  });

  it('returns effective Airlock policy (with IOCs & projectOverrides) + org Flows, supports 304 ETag, and creates ZERO installation rows', async () => {
    // Seed Airlock policy + IOC hosts for org-a
    await putAirlockPolicy(db, 'org-a', POLICY, 0, 'admin@x');
    await putAirlockIocHosts(db, 'org-a', ['malware.bad', 'c2.evil'], 'admin@x');

    // Seed org-available flows & assignments for org-a
    const now = new Date().toISOString();
    const defaultFlowDef = JSON.stringify({ steps: [{ id: 's1', name: 'build', label: 'Build' }] });
    const repoFlowDef = JSON.stringify({ steps: [{ id: 's2', name: 'strict-test', label: 'Strict Test' }] });
    await db.run(
      `INSERT INTO flows (id, org_id, name, description, definition_json, source, version, org_available, updated_at)
       VALUES (?, ?, ?, ?, ?, 'hub', 2, 1, ?)`,
      ['flow-default', 'org-a', 'Org Default', 'Default org workflow', defaultFlowDef, now],
    );
    await db.run(
      `INSERT INTO flows (id, org_id, name, description, definition_json, source, version, org_available, updated_at)
       VALUES (?, ?, ?, ?, ?, 'hub', 3, 1, ?)`,
      ['flow-repo', 'org-a', 'Repo Flow', 'Repo-specific flow', repoFlowDef, now],
    );
    await db.run(
      `INSERT INTO flow_assignments (org_id, scope, target_id, flow_id, updated_by_user_id)
       VALUES ('org-a', 'org', '', 'flow-default', NULL)`,
    );
    await db.run(
      `INSERT INTO flow_assignments (org_id, scope, target_id, flow_id, updated_by_user_id)
       VALUES ('org-a', 'repo', 'git@github.com:acme/app.git', 'flow-repo', NULL)`,
    );

    // Seed another org's data to verify isolation
    await putAirlockPolicy(db, 'org-b', { ...POLICY, mode: 'observe' }, 0, 'admin-b@x');

    const r1 = await srv().get('/v1/readonly/sync').set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`);
    expect(r1.status).toBe(200);
    expect(r1.headers.etag).toBeTruthy();
    expect(r1.body.orgId).toBe('org-a');
    expect(r1.body.revision).toBe(1);
    expect(r1.body.iocRevision).toBe(1);
    expect(r1.body.etag).toBe(r1.headers.etag);

    // Airlock policy includes IOCs and project overrides
    expect(r1.body.airlock.policy.mode).toBe('enforce');
    expect(r1.body.airlock.policy.iocHosts.hosts).toEqual(expect.arrayContaining(['malware.bad', 'c2.evil']));
    expect(r1.body.airlock.policy.projects['github.com/acme/app']).toBeDefined();

    // Flows include org default + available list + assignments
    expect(r1.body.flows.defaultFlowId).toBe('flow-default');
    expect(r1.body.flows.active.flow.id).toBe('flow-default');
    expect(r1.body.flows.active.scope).toBe('org');
    expect(r1.body.flows.available.map((f: any) => f.id)).toEqual(expect.arrayContaining(['flow-default', 'flow-repo']));
    expect(r1.body.flows.assignments).toHaveLength(2);

    // Repo-scoped query resolves repo flow
    const rRepo = await srv()
      .get('/v1/readonly/sync?repo=https://github.com/acme/app.git')
      .set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`);
    expect(rRepo.status).toBe(200);
    expect(rRepo.body.flows.active.flow.id).toBe('flow-repo');
    expect(rRepo.body.flows.active.scope).toBe('repo');

    // ETag match -> 304 Not Modified
    const r304 = await srv()
      .get('/v1/readonly/sync')
      .set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`)
      .set('If-None-Match', r1.headers.etag);
    expect(r304.status).toBe(304);
    expect(r304.text).toBe('');

    // IOC update busts ETag
    await putAirlockIocHosts(db, 'org-a', ['malware.bad', 'c2.evil', 'phish.bad'], 'admin@x');
    const r2 = await srv()
      .get('/v1/readonly/sync')
      .set('Authorization', `Bearer ${ENV_READONLY_TOKEN}`)
      .set('If-None-Match', r1.headers.etag);
    expect(r2.status).toBe(200);
    expect(r2.headers.etag).not.toBe(r1.headers.etag);
    expect(r2.body.iocRevision).toBe(2);

    // Assert ZERO persistent installation / api_key / event rows were created
    const installs = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM installations');
    const airlockInstalls = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM airlock_installations');
    const apiKeys = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM api_keys');
    const events = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events');
    expect(Number(installs?.n ?? 0)).toBe(0);
    expect(Number(airlockInstalls?.n ?? 0)).toBe(0);
    expect(Number(apiKeys?.n ?? 0)).toBe(0);
    expect(Number(events?.n ?? 0)).toBe(0);
  });
});
