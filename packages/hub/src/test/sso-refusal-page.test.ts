/**
 * STORY cc296e35 (INFRA-463):
 * SSO refusals reach a browser user as a readable page at /login?sso_error=<code>
 * rather than a raw JSON body or a misleading 400 "Missing authorization code"
 * when Microsoft Entra itself refuses with AADSTS50105. Non-browser callers
 * keep the JSON HTTP status and error body. 502 exchange responses omit noisy
 * jsonwebtoken detail.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import axios from 'axios';
import { createHubApp } from '../server';
import { encryptSecret } from '../crypto';
import { _resetEntraDiscoveryCache } from '../auth/entra';
import { drainApp } from './helpers/drainApp';

let server: any;
let ctx: any;
let mockClaims: any = {};
let mockVerifyErr: Error | null = null;

vi.mock('jsonwebtoken', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jsonwebtoken')>();
  const verify = ((t: any, k: any, o: any, cb: any) => {
    if (typeof cb === 'function') {
      if (mockVerifyErr) return cb(mockVerifyErr);
      return cb(null, mockClaims);
    }
    return (actual.verify as any)(t, k, o);
  }) as any;
  return { ...actual, verify, default: { ...(actual.default ?? actual), verify } };
});

vi.mock('jwks-rsa', () => ({
  default: () => ({ getSigningKey: (_k: any, cb: any) => cb(null, { getPublicKey: () => 'pem' }) }),
}));

const TEST_DB = path.join(os.tmpdir(), `agenfk-hub-sso-refusal-${process.pid}.sqlite`);
const SECRET = 'a'.repeat(64);
const cleanup = () => { for (const s of ['', '-wal', '-shm']) if (fs.existsSync(TEST_DB + s)) fs.unlinkSync(TEST_DB + s); };

const DISCOVERY = {
  authorization_endpoint: 'https://login.microsoftonline.com/tenant-uuid/oauth2/v2.0/authorize',
  token_endpoint: 'https://login.microsoftonline.com/tenant-uuid/oauth2/v2.0/token',
  jwks_uri: 'https://login.microsoftonline.com/tenant-uuid/discovery/v2.0/keys',
  issuer: 'https://login.microsoftonline.com/tenant-uuid/v2.0',
};

const BROWSER_ACCEPT = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';

beforeEach(async () => {
  cleanup();
  _resetEntraDiscoveryCache();
  mockClaims = {};
  mockVerifyErr = null;
  vi.restoreAllMocks();
  const out = await createHubApp({ dbPath: TEST_DB, secretKey: SECRET, sessionSecret: 'test-secret', defaultOrgId: 'org' });
  ctx = out.ctx;
  server = out.app.listen(0);
  await ctx.db.run(
    `UPDATE auth_config SET entra_enabled = 1, entra_tenant_id = 'tenant-uuid', entra_client_id = 'app-cid',
       entra_client_secret_enc = ?, join_mode = 'auto', entra_required_role = 'AgEnFK.Member',
       email_allowlist = '["cglab.com"]' WHERE org_id = 'org'`,
    [encryptSecret('e-secret', SECRET)],
  );
  await ctx.db.run(
    `UPDATE auth_config SET google_enabled = 1, google_client_id = 'gid',
       google_client_secret_enc = ?, google_hosted_domains = '["cglab.com"]' WHERE org_id = 'org'`,
    [encryptSecret('g-secret', SECRET)],
  );
});

afterEach(async () => {
  await drainApp(server);
  await ctx.db.close();
  cleanup();
});

async function startEntra() {
  vi.spyOn(axios, 'get').mockResolvedValueOnce({ data: DISCOVERY } as any);
  const start = await supertest(server).get('/auth/entra/start');
  const state = new URL(start.headers.location).searchParams.get('state')!;
  const cookie = (start.headers['set-cookie'] as string[]).map(c => c.split(';')[0]).join('; ');
  return { state, cookie };
}

describe('Entra callback refusals', () => {
  it('handles AADSTS50105 from Entra: redirects browser to /login?sso_error=entra_not_assigned and gives JSON 403 to API callers', async () => {
    const desc = encodeURIComponent('AADSTS50105: Your administrator has configured the application AgEnFK Hub to block users unless they are specifically granted access.');
    const { state, cookie } = await startEntra();

    const browser = await supertest(server)
      .get(`/auth/entra/callback?error=access_denied&error_description=${desc}&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', BROWSER_ACCEPT);
    expect(browser.status).toBe(302);
    expect(browser.headers.location).toBe('/login?sso_error=entra_not_assigned');

    const api = await supertest(server)
      .get(`/auth/entra/callback?error=access_denied&error_description=${desc}&state=${state}`)
      .set('Cookie', cookie);
    expect(api.status).toBe(403);
    expect(api.body.error).toMatch(/AADSTS50105|not assigned|group/i);
  });

  it('redirects browser refusals for missing_app_role, wrong_tenant, email_not_allowed, not_invited, bound_elsewhere, and account_deactivated', async () => {
    const scenarios: Array<{
      name: string;
      setup?: () => Promise<void>;
      claims: Record<string, unknown>;
      expectedCode: string;
    }> = [
      {
        name: 'missing app role',
        claims: { oid: 'o1', email: 'a@cglab.com', tid: 'tenant-uuid', roles: [] },
        expectedCode: 'missing_app_role',
      },
      {
        name: 'wrong tenant',
        claims: { oid: 'o2', email: 'a@cglab.com', tid: 'other-tenant', roles: ['AgEnFK.Member'] },
        expectedCode: 'wrong_tenant',
      },
      {
        name: 'outside allowlist',
        claims: { oid: 'o3', email: 'outsider@other.com', tid: 'tenant-uuid', roles: ['AgEnFK.Member'] },
        expectedCode: 'email_not_allowed',
      },
      {
        name: 'not invited when join_mode off',
        setup: async () => { await ctx.db.run("UPDATE auth_config SET join_mode = 'off' WHERE org_id = 'org'"); },
        claims: { oid: 'o4', email: 'new@cglab.com', tid: 'tenant-uuid', roles: ['AgEnFK.Member'] },
        expectedCode: 'not_invited',
      },
      {
        name: 'bound elsewhere',
        setup: async () => {
          await ctx.db.run(
            "INSERT INTO users (id, org_id, email, provider, provider_subject, role, active) VALUES ('u1', 'org', 'taken@cglab.com', 'entra', 'oid-original', 'viewer', 1)",
          );
        },
        claims: { oid: 'oid-impostor', email: 'taken@cglab.com', tid: 'tenant-uuid', roles: ['AgEnFK.Member'] },
        expectedCode: 'bound_elsewhere',
      },
      {
        name: 'account deactivated',
        setup: async () => {
          await ctx.db.run(
            "INSERT INTO users (id, org_id, email, provider, provider_subject, role, active) VALUES ('u2', 'org', 'off@cglab.com', 'entra', 'oid-off', 'viewer', 0)",
          );
        },
        claims: { oid: 'oid-off', email: 'off@cglab.com', tid: 'tenant-uuid', roles: ['AgEnFK.Member'] },
        expectedCode: 'account_deactivated',
      },
    ];

    for (const sc of scenarios) {
      await ctx.db.run("UPDATE auth_config SET join_mode = 'auto' WHERE org_id = 'org'");
      if (sc.setup) await sc.setup();
      const { state, cookie } = await startEntra();
      vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { id_token: 'tok' } } as any);
      mockClaims = sc.claims;

      const browser = await supertest(server)
        .get(`/auth/entra/callback?code=ok&state=${state}`)
        .set('Cookie', cookie)
        .set('Accept', BROWSER_ACCEPT);
      expect(browser.status, sc.name).toBe(302);
      expect(browser.headers.location, sc.name).toBe(`/login?sso_error=${sc.expectedCode}`);
    }
  });

  it('omits noisy jsonwebtoken detail from 502 responses and redirects browser to /login?sso_error=sign_in_failed', async () => {
    const { state, cookie } = await startEntra();
    vi.spyOn(axios, 'post').mockResolvedValue({ data: { id_token: 'bad' } } as any);
    mockVerifyErr = new Error('jwt audience invalid. expected: app-cid kid=12345');

    const api = await supertest(server)
      .get(`/auth/entra/callback?code=ok&state=${state}`)
      .set('Cookie', cookie);
    expect(api.status).toBe(502);
    // The client-assertion change answers a fixed phrase in detail; the library text stays in the log.
    expect(api.body.detail).toBe('Entra sign-in failed');
    expect(JSON.stringify(api.body)).not.toContain('kid=12345');

    const browser = await supertest(server)
      .get(`/auth/entra/callback?code=ok&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', BROWSER_ACCEPT);
    expect(browser.status).toBe(302);
    expect(browser.headers.location).toBe('/login?sso_error=sign_in_failed');
    expect(browser.headers.vary).toMatch(/Accept/i);
    expect(browser.headers['cache-control']).toBe('no-store');
  });

  it('negotiates Accept strictly (q=0, JSON-preferred, case-insensitive, */*) and matches AADSTS50105 on word boundary', async () => {
    const { state, cookie } = await startEntra();
    const desc501051 = encodeURIComponent('AADSTS501051: Some different code');

    // AADSTS501051 must NOT match AADSTS50105
    const prefix = await supertest(server)
      .get(`/auth/entra/callback?error=access_denied&error_description=${desc501051}&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', BROWSER_ACCEPT);
    expect(prefix.status).toBe(302);
    expect(prefix.headers.location).toBe('/login?sso_error=provider_denied');

    // Case-insensitive TEXT/HTML redirects
    const upper = await supertest(server)
      .get(`/auth/entra/callback?error=access_denied&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', 'TEXT/HTML');
    expect(upper.status).toBe(302);

    // text/html;q=0 and JSON-preferred get JSON 403, not redirect
    for (const accept of ['text/html;q=0, application/json', 'application/json, text/html;q=0.5', '*/*']) {
      const r = await supertest(server)
        .get(`/auth/entra/callback?error=access_denied&state=${state}`)
        .set('Cookie', cookie)
        .set('Accept', accept);
      expect(r.status, accept).toBe(403);
      expect(r.headers.vary).toMatch(/Accept/i);
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('Google callback refusals', () => {
  it('redirects browser provider error and workspace_domain refusal to /login?sso_error=...', async () => {
    const start = await supertest(server).get('/auth/google/start');
    const state = new URL(start.headers.location).searchParams.get('state')!;
    const cookie = (start.headers['set-cookie'] as string[]).map(c => c.split(';')[0]).join('; ');

    const denied = await supertest(server)
      .get(`/auth/google/callback?error=access_denied&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', BROWSER_ACCEPT);
    expect(denied.status).toBe(302);
    expect(denied.headers.location).toBe('/login?sso_error=provider_denied');

    vi.spyOn(axios, 'post').mockResolvedValueOnce({ data: { access_token: 'at' } } as any);
    vi.spyOn(axios, 'get').mockResolvedValueOnce({ data: { sub: 'g1', email: 'me@gmail.com', email_verified: true } } as any);
    const wrongHd = await supertest(server)
      .get(`/auth/google/callback?code=ok&state=${state}`)
      .set('Cookie', cookie)
      .set('Accept', BROWSER_ACCEPT);
    expect(wrongHd.status).toBe(302);
    expect(wrongHd.headers.location).toBe('/login?sso_error=workspace_domain');
  });
});
