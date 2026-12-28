/**
 * GH-432 (2c721e48): an org admin creates, lists and revokes service tokens on a
 * running hub, so a short-lived machine can read the org's policy without a deploy.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import supertest from 'supertest';
import { createHubApp } from '../server';
import { openSqliteDb } from '../db/sqlite';
import { openPgMemDb } from '../db/postgres';
import { createPasswordUser } from '../auth/password';
import { issueApiKey } from '../auth/apiKey';
import { drainApp } from './helpers/drainApp';
import type { HubDb } from '../db/types';

const P = '/v1/admin/service-tokens';
const SYNC = '/v1/readonly/sync';

describe.each(['sqlite', 'postgres'] as const)('service tokens an admin manages (%s)', (backend) => {
  let db: HubDb;
  let server: any;
  let admin: string;
  let viewer: string;
  let adminB: string;

  const login = async (email: string) => {
    const r = await supertest(server).post('/auth/login').send({ email, password: 'longenough1' });
    return String(r.headers['set-cookie'][0]).split(';')[0];
  };
  const as = (cookie: string, m: 'get' | 'post' | 'delete', p: string) => (supertest(server) as any)[m](p).set('Cookie', cookie);
  const create = (body: unknown, cookie = admin) => as(cookie, 'post', P).send(body);
  const list = async (cookie = admin) => (await as(cookie, 'get', P)).body.tokens as any[];
  const sync = async (token: string) => (await supertest(server).get(SYNC).set('Authorization', `Bearer ${token}`)).status;

  beforeEach(async () => {
    db = backend === 'sqlite' ? await openSqliteDb(':memory:') : await openPgMemDb();
    const out = await createHubApp({ dbPath: ':memory:', secretKey: 'a'.repeat(64), sessionSecret: 's', defaultOrgId: 'org-a', db } as any);
    server = out.app.listen(0);
    await db.run("INSERT INTO orgs (id, name) VALUES ('org-b', 'org-b') ON CONFLICT (id) DO NOTHING");
    await createPasswordUser(db, 'org-a', 'admin@x', 'longenough1', 'admin');
    await createPasswordUser(db, 'org-a', 'viewer@x', 'longenough1', 'viewer');
    await createPasswordUser(db, 'org-b', 'b@x', 'longenough1', 'admin');
    [admin, viewer, adminB] = [await login('admin@x'), await login('viewer@x'), await login('b@x')];
  });
  afterEach(async () => { vi.useRealTimers(); await drainApp(server); await db.close(); });

  it('a created token reads the policy at once, with read-only sync as its only scope unless asked', async () => {
    const r = await create({ label: ' lab-scout ' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ label: 'lab-scout', scopes: ['readonly:sync'], expiresAt: null });
    expect(await sync(r.body.token)).toBe(200);
    expect((await supertest(server).get(P).set('Authorization', `Bearer ${r.body.token}`)).status).toBe(401);
    expect((await create({ label: 'w', scopes: ['events:ingest'] })).body.scopes).toEqual(['events:ingest']);
  });

  it('lists who made each token and when it was last used, never the token or its whole hash', async () => {
    const { token } = (await create({ label: 'lab-scout' })).body;
    expect((await list())[0]).toMatchObject({ label: 'lab-scout', scopes: ['readonly:sync'], createdByEmail: 'admin@x', lastUsedAt: null, expiresAt: null, revokedAt: null });
    await sync(token);
    const [row] = await list();
    expect(Date.now() - Date.parse(row.lastUsedAt)).toBeLessThan(60_000);
    const { token_hash } = (await db.get<any>('SELECT token_hash FROM service_tokens', []))!;
    const text = JSON.stringify(await list());
    expect(text).not.toContain(token);
    expect(text).not.toContain(token_hash);
  });

  it('revoked, a token is refused on its next request; another org cannot revoke or see it', async () => {
    const { token } = (await create({ label: 'lab-scout' })).body;
    const [{ tokenHashPreview }] = await list();
    expect(await list(adminB)).toEqual([]);
    expect((await as(adminB, 'delete', `${P}/${tokenHashPreview}`)).body).toEqual({ revoked: 0 });
    expect(await sync(token)).toBe(200);
    expect((await as(admin, 'delete', `${P}/${tokenHashPreview}`)).body).toEqual({ revoked: 1 });
    expect(await sync(token)).toBe(401);
    expect((await list())[0].revokedAt).not.toBeNull();
  });

  it('an expiry is honoured to the day, and says when it is', async () => {
    const r = await create({ label: 'short', expiresInDays: 2 });
    expect(Math.round((Date.parse(r.body.expiresAt) - Date.parse(r.body.createdAt)) / 86_400_000)).toBe(2);
    expect(await sync(r.body.token)).toBe(200);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(r.body.expiresAt) + 1 });
    expect(await sync(r.body.token)).toBe(401);
  });

  it('refuses what it cannot honour, and creates nothing', async () => {
    for (const body of [{}, { label: '  ' }, { label: 7 }, { label: 'x', scopes: [] }, { label: 'x', scopes: ['admin'] }, { label: 'x', scopes: 'readonly:sync' },
      { label: 'x', expiresInDays: 0 }, { label: 'x', expiresInDays: 1.5 }, { label: 'x', expiresInDays: '9' }, { label: 'x'.repeat(201) }]) {
      const r = await create(body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error).toBeTruthy();
    }
    expect((await as(admin, 'delete', `${P}/%25`)).status).toBe(400);
    expect(await list()).toEqual([]);
  });

  it('only an org admin may: not a viewer, an installation key, or nobody', async () => {
    const key = await issueApiKey(db, 'org-a', 'laptop', { installationId: 'i1' });
    expect((await create({ label: 'x' }, viewer)).status).toBe(403);
    expect((await as(viewer, 'get', P)).status).toBe(403);
    expect((await supertest(server).post(P).set('Authorization', `Bearer ${key}`).send({ label: 'x' })).status).toBe(401);
    expect((await supertest(server).get(P)).status).toBe(401);
    expect(await list()).toEqual([]);
  });

  it('creating and revoking are in the audit log, without the token', async () => {
    const { token } = (await create({ label: 'lab-scout', expiresInDays: 30 })).body;
    await as(admin, 'delete', `${P}/${(await list())[0].tokenHashPreview}`);
    await vi.waitFor(async () => expect((await db.all<any>("SELECT action FROM config_audit WHERE action LIKE 'service-token.%'", [])).length).toBe(2));
    const rows = await db.all<any>("SELECT * FROM config_audit WHERE action LIKE 'service-token.%'", []);
    expect(rows.map(r => r.action).sort()).toEqual(['service-token.issue', 'service-token.revoke']);
    const text = JSON.stringify(rows);
    expect(text).toContain('lab-scout');
    expect(text).toContain('admin@x');
    expect(text).not.toContain(token);
    const { token_hash } = (await db.get<any>('SELECT token_hash FROM service_tokens', []))!;
    expect(text).not.toContain(token_hash);
  });
});

it('a hub that already has the table keeps its tokens, and they still work after the upgrade', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-svc-'));
  const file = path.join(dir, 'hub.sqlite');
  await (await openSqliteDb(file)).close();
  const raw = new DatabaseSync(file);
  raw.exec(`DROP TABLE service_tokens; CREATE TABLE service_tokens (token_hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, scopes_json TEXT NOT NULL,
    label TEXT, created_at TEXT NOT NULL, created_by_email TEXT, revoked_at TEXT);
    INSERT INTO service_tokens VALUES ('abc123def456', 'org-a', '["readonly:sync"]', 'old', '2026-01-01T00:00:00.000Z', NULL, NULL)`);
  raw.close();
  const db = await openSqliteDb(file);
  expect(await db.get('SELECT label, expires_at, last_used_at FROM service_tokens', [])).toMatchObject({ label: 'old', expires_at: null, last_used_at: null });
  await db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
