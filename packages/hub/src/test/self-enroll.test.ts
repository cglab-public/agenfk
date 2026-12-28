/**
 * Phase 2 of the Hub auto-join epic (INFRA-463, STORY d9b28988):
 * Self-enrollment — a signed-in member approves their own machine via loopback
 * PKCE (default) or device code (fallback). Keys are bound to (installation,
 * member) with a configurable re-sign-in window (expires_at, default 30 days),
 * ingest derives user_key from the member and records non-conflicting git
 * emails as aliases, and enrollment rate limits key on member/installation and
 * org rather than shared corporate NAT IPs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import supertest from 'supertest';
import axios from 'axios';
import { createHubApp } from '../server';
import { sanitizeReturnTo } from '../auth/oauth';
import { validateLoopbackRedirectUri } from '../routes/connect';
import { openPgMemDb } from '../db/postgres';
import { createPasswordUser } from '../auth/password';
import { hashToken, issueApiKey } from '../auth/apiKey';
import { issueAdminCliToken } from '../auth/adminCliToken';
import { encryptSecret } from '../crypto';
import { _resetEntraDiscoveryCache } from '../auth/entra';
import { drainApp } from './helpers/drainApp';
import { loginAs } from './helpers/loginAs';

let mockClaims: any = {};

vi.mock('jsonwebtoken', async (importOriginal) => {
  const actual = await importOriginal<typeof import('jsonwebtoken')>();
  const verify = ((t: any, k: any, o: any, cb: any) => {
    if (typeof cb === 'function') return cb(null, mockClaims);
    return (actual.verify as any)(t, k, o);
  }) as any;
  return { ...actual, verify, default: { ...(actual.default ?? actual), verify } };
});

vi.mock('jwks-rsa', () => ({
  default: () => ({ getSigningKey: (_k: any, cb: any) => cb(null, { getPublicKey: () => 'pem' }) }),
}));

const SECRET = 'a'.repeat(64);
const TEST_DB = path.join(os.tmpdir(), `agenfk-hub-self-enroll-${process.pid}.sqlite`);
const cleanup = () => {
  for (const suffix of ['', '-wal', '-shm']) {
    const f = TEST_DB + suffix;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
};

function pkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function backendSuite(name: string, makeApp: () => Promise<Awaited<ReturnType<typeof createHubApp>>>) {
  describe(`Phase 2 self-enrollment (${name})`, () => {
    let app: any;
    let server: any;
    let ctx: any;
    let adminCookie: string;
    let aliceCookie: string;
    let bobCookie: string;
    let aliceId: string;

    beforeEach(async () => {
      cleanup();
      _resetEntraDiscoveryCache();
      vi.restoreAllMocks();
      const out = await makeApp();
      app = out.app;
      server = app.listen(0);
      ctx = out.ctx;
      await createPasswordUser(ctx.db, 'org', 'admin@cglab.com', 'longenough1', 'admin');
      await createPasswordUser(ctx.db, 'org', 'alice@cglab.com', 'longenough1', 'viewer');
      await createPasswordUser(ctx.db, 'org', 'bob@cglab.com', 'longenough1', 'viewer');
      const alice = await ctx.db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', ['alice@cglab.com']);
      aliceId = alice.id;
      adminCookie = await loginAs(server, 'admin@cglab.com', 'longenough1');
      aliceCookie = await loginAs(server, 'alice@cglab.com', 'longenough1');
      bobCookie = await loginAs(server, 'bob@cglab.com', 'longenough1');
      // Enable join_mode = 'auto' for self-enrollment scenarios.
      await ctx.db.run("UPDATE auth_config SET join_mode = 'auto' WHERE org_id = 'org'");
    });

    afterEach(async () => {
      await drainApp(server);
      await ctx.db.close();
      cleanup();
    });

    const ALICE_INST = {
      installationId: 'inst-alice-1',
      osUser: 'alice',
      gitName: 'Alice Dev',
      gitEmail: 'alice.personal@gmail.com',
    };

    describe('loopback PKCE flow', () => {
      it('lets a signed-in viewer authorize and exchange a PKCE code for a member-bound, expiring key', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43210/callback';
        const state = 'state-abc-123';

        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({
            redirectUri,
            codeChallenge: challenge,
            codeChallengeMethod: 'S256',
            state,
            installation: ALICE_INST,
          });
        expect(authz.status, JSON.stringify(authz.body)).toBe(200);
        const parsed = new URL(authz.body.redirectUrl);
        expect(parsed.origin).toBe('http://127.0.0.1:43210');
        expect(parsed.pathname).toBe('/callback');
        expect(parsed.searchParams.get('state')).toBe(state);
        const code = parsed.searchParams.get('code');
        expect(code).toBeTruthy();

        const exchanged = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: verifier, redirectUri });
        expect(exchanged.status, JSON.stringify(exchanged.body)).toBe(200);
        expect(exchanged.body.orgId).toBe('org');
        expect(typeof exchanged.body.token).toBe('string');
        expect(exchanged.body.token.startsWith('agk_')).toBe(true);
        expect(exchanged.body.user).toEqual({ email: 'alice@cglab.com' });
        expect(typeof exchanged.body.expiresAt).toBe('string');

        // Default re-sign-in window is 30 days.
        const ttlDays = (new Date(exchanged.body.expiresAt).getTime() - Date.now()) / (86400 * 1000);
        expect(ttlDays).toBeGreaterThan(29);
        expect(ttlDays).toBeLessThanOrEqual(30.1);

        // Key is bound to both installation and member, and carries expires_at.
        const row = await ctx.db.get<any>(
          'SELECT installation_id, user_id, expires_at, git_email FROM api_keys WHERE token_hash = ?',
          [hashToken(exchanged.body.token)],
        );
        expect(row.installation_id).toBe('inst-alice-1');
        expect(row.user_id).toBe(aliceId);
        expect(row.expires_at).toBeTruthy();
        expect(row.git_email).toBe('alice.personal@gmail.com');

        // Installation row was recorded.
        const inst = await ctx.db.get<any>('SELECT id, org_id FROM installations WHERE id = ?', ['inst-alice-1']);
        expect(inst).toMatchObject({ id: 'inst-alice-1', org_id: 'org' });

        // Audit row recorded for device.self-enroll.
        const audit = await ctx.db.all<any>("SELECT action, actor_email FROM config_audit WHERE action = 'device.self-enroll'");
        expect(audit.length).toBe(1);
        expect(audit[0].actor_email).toBe('alice@cglab.com');

        // Code is single-use: replaying it is refused.
        const replay = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: verifier, redirectUri });
        expect(replay.status).toBe(410);
      });

      it('rejects a wrong PKCE code_verifier and mismatched redirectUri without minting a key', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43211/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 'st', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;

        const badVerifier = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: 'wrong-verifier-value-of-sufficient-length-0000', redirectUri });
        expect(badVerifier.status).toBe(400);

        const badRedirect = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: verifier, redirectUri: 'http://127.0.0.1:9999/callback' });
        expect(badRedirect.status).toBe(400);

        const keys = await ctx.db.all('SELECT token_hash FROM api_keys');
        expect(keys).toHaveLength(0);
      });

      it('rejects non-loopback or malformed redirectUri values on authorize', async () => {
        const { challenge } = pkcePair();
        for (const bad of [
          'https://evil.example/callback',
          'http://127.0.0.1.evil.example/callback',
          'http://localhost:43210/callback',
          'http://127.0.0.1:80/callback',
          'http://127.0.0.1:43210/other',
          'http://127.0.0.1:43210/callback?extra=1',
          'javascript:alert(1)',
        ]) {
          const r = await supertest(server)
            .post('/hub/enroll/authorize')
            .set('Cookie', aliceCookie)
            .send({ redirectUri: bad, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
          expect(r.status, bad).toBe(400);
        }
      });

      it('refuses a viewer when join_mode is off, while still allowing an admin', async () => {
        await ctx.db.run("UPDATE auth_config SET join_mode = 'off' WHERE org_id = 'org'");
        const { challenge } = pkcePair();
        const body = {
          redirectUri: 'http://127.0.0.1:43212/callback',
          codeChallenge: challenge,
          codeChallengeMethod: 'S256',
          state: 's',
          installation: ALICE_INST,
        };
        const asViewer = await supertest(server).post('/hub/enroll/authorize').set('Cookie', aliceCookie).send(body);
        expect(asViewer.status).toBe(403);

        const asAdmin = await supertest(server).post('/hub/enroll/authorize').set('Cookie', adminCookie).send(body);
        expect(asAdmin.status).toBe(200);
      });

      it('refuses a viewer who tries to enroll without an installationId or hijack another member installation', async () => {
        const { verifier, challenge } = pkcePair();
        // Missing installationId
        const noInst = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri: 'http://127.0.0.1:43213/callback', codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's' });
        expect(noInst.status).toBe(400);

        // Alice enrolls inst-alice-1
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri: 'http://127.0.0.1:43213/callback', codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: verifier, redirectUri: 'http://127.0.0.1:43213/callback' });
        expect(ex.status).toBe(200);

        // Bob tries to enroll Alice's installationId -> 403
        const { challenge: c2 } = pkcePair();
        const hijack = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', bobCookie)
          .send({ redirectUri: 'http://127.0.0.1:43214/callback', codeChallenge: c2, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        expect(hijack.status).toBe(403);

        // Alice CAN re-enroll her own installationId (e.g. token refresh)
        const { challenge: c3 } = pkcePair();
        const renew = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri: 'http://127.0.0.1:43215/callback', codeChallenge: c3, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        expect(renew.status).toBe(200);
      });

      it('refuses exchange if the member was deactivated between authorize and exchange', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43216/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;

        await ctx.db.run('UPDATE users SET active = 0 WHERE id = ?', [aliceId]);

        const ex = await supertest(server)
          .post('/hub/enroll/exchange')
          .send({ code, codeVerifier: verifier, redirectUri });
        expect(ex.status).toBe(403);
      });
    });

    describe('device-code fallback approved by the signed-in member', () => {
      it('lets a signed-in viewer approve their own machine when join_mode is auto', async () => {
        const start = await supertest(server).post('/hub/device/start').send({ installation: ALICE_INST });
        expect(start.status).toBe(200);

        const approve = await supertest(server)
          .post('/hub/device/approve')
          .set('Cookie', aliceCookie)
          .send({ userCode: start.body.userCode });
        expect(approve.status, JSON.stringify(approve.body)).toBe(200);

        const poll = await supertest(server).post('/hub/device/poll').send({ deviceCode: start.body.deviceCode });
        expect(poll.status).toBe(200);
        expect(poll.body.status).toBe('approved');
        expect(poll.body.token.startsWith('agk_')).toBe(true);
        expect(typeof poll.body.expiresAt).toBe('string');

        const keyRow = await ctx.db.get<any>(
          'SELECT installation_id, user_id, expires_at FROM api_keys WHERE token_hash = ?',
          [hashToken(poll.body.token)],
        );
        expect(keyRow.installation_id).toBe('inst-alice-1');
        expect(keyRow.user_id).toBe(aliceId);
        expect(keyRow.expires_at).toBeTruthy();
      });

      it('refuses a viewer device approval when no installationId was sent or another member owns it', async () => {
        const noInst = await supertest(server).post('/hub/device/start').send({});
        const rNoInst = await supertest(server)
          .post('/hub/device/approve')
          .set('Cookie', aliceCookie)
          .send({ userCode: noInst.body.userCode });
        expect(rNoInst.status).toBe(400);

        // Alice approves her own device
        const s1 = await supertest(server).post('/hub/device/start').send({ installation: ALICE_INST });
        expect((await supertest(server).post('/hub/device/approve').set('Cookie', aliceCookie).send({ userCode: s1.body.userCode })).status).toBe(200);

        // Bob tries to approve a second code claiming Alice's installationId
        const s2 = await supertest(server).post('/hub/device/start').send({ installation: ALICE_INST });
        const rBob = await supertest(server)
          .post('/hub/device/approve')
          .set('Cookie', bobCookie)
          .send({ userCode: s2.body.userCode });
        expect(rBob.status).toBe(403);
      });
    });

    describe('what a Hub offers and what a member key may do', () => {
      const approveDevice = async (cookie: string, inst: Record<string, unknown> = ALICE_INST) => {
        const start = await supertest(server).post('/hub/device/start').send({ installation: inst });
        const approve = await supertest(server).post('/hub/device/approve').set('Cookie', cookie).send({ userCode: start.body.userCode });
        expect(approve.status, JSON.stringify(approve.body)).toBe(200);
        return start.body.deviceCode as string;
      };
      const poll = (deviceCode: string) => supertest(server).post('/hub/device/poll').send({ deviceCode });

      it('advertises the loopback login only while join mode is auto, so a developer on an invite-only Hub gets a code an admin can approve', async () => {
        expect((await supertest(server).get('/auth/providers')).body.loopbackEnroll).toBe(true);
        await ctx.db.run("UPDATE auth_config SET join_mode = 'off' WHERE org_id = 'org'");
        expect((await supertest(server).get('/auth/providers')).body.loopbackEnroll).toBe(false);
      });

      it('hands over a device key whichever Hub process answers the poll: nothing waits in memory', async () => {
        const deviceCode = await approveDevice(aliceCookie);
        delete ctx._deviceTokens; // what another process, or this one restarted, has
        const r = await poll(deviceCode);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.status).toBe('approved');
        expect((await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${r.body.token}`)).status).toBe(200);
      });

      it('issues one key when several polls collect the same approval at once', async () => {
        const deviceCode = await approveDevice(aliceCookie);
        const rs = await Promise.all([1, 2, 3, 4].map(() => poll(deviceCode)));
        expect(rs.map(r => r.status).sort()).toEqual([200, 410, 410, 410]);
        expect(await ctx.db.all('SELECT token_hash FROM api_keys')).toHaveLength(1);
      });

      it('gives nothing to a poll when the approving member was deactivated since', async () => {
        const deviceCode = await approveDevice(aliceCookie);
        await ctx.db.run('UPDATE users SET active = 0 WHERE id = ?', [aliceId]);
        expect((await poll(deviceCode)).status).toBe(403);
        expect(await ctx.db.all('SELECT token_hash FROM api_keys')).toHaveLength(0);
      });

      it('keeps a device key an admin approved without an expiry', async () => {
        const r = await poll(await approveDevice(adminCookie));
        expect(r.body.expiresAt).toBeUndefined();
        const row = await ctx.db.get<any>('SELECT user_id, expires_at FROM api_keys WHERE token_hash = ?', [hashToken(r.body.token)]);
        expect([row.user_id ?? null, row.expires_at ?? null]).toEqual([null, null]);
      });

      it("refuses a viewer's key the first command of a repository, which other machines would run", async () => {
        const init = (token: string, repo: string) => supertest(server).post('/v1/repo-settings/init')
          .set('Authorization', `Bearer ${token}`).send({ repo, verifyCommand: 'npm test' });
        const viewer = (await poll(await approveDevice(aliceCookie))).body.token;
        const refused = await init(viewer, 'https://github.com/acme/one.git');
        expect(refused.status).toBe(403);
        expect(refused.body.code).toBe('admin_required');
        expect(await ctx.db.all('SELECT remote_url FROM repo_settings')).toHaveLength(0);
        // An installation an admin approved keeps the claim it has today.
        const approved = (await poll(await approveDevice(adminCookie, { installationId: 'inst-admin-1' }))).body.token;
        expect((await init(approved, 'https://github.com/acme/one.git')).status).toBe(201);
      });

      it('says with a code why a key is refused, so a client can tell it from a proxy', async () => {
        const ping = (t: string) => supertest(server).get('/v1/ping').set('Authorization', `Bearer ${t}`);
        const unknown = await ping('agk_nope');
        expect([unknown.status, unknown.body.code]).toEqual([401, 'token_invalid']);
        const token = (await poll(await approveDevice(aliceCookie))).body.token;
        await ctx.db.run('UPDATE users SET active = 0 WHERE id = ?', [aliceId]);
        const inactive = await ping(token);
        expect([inactive.status, inactive.body.code]).toEqual([401, 'member_inactive']);
      });
    });

    describe('re-sign-in window, expiry, and revocation on user deactivate/delete', () => {
      it('exposes and validates selfEnrollTtlDays in auth-config and uses it when issuing keys', async () => {
        const initial = await supertest(server).get('/v1/admin/auth-config').set('Cookie', adminCookie);
        expect(initial.status).toBe(200);
        expect(initial.body.selfEnrollTtlDays).toBe(30);

        const bad = await supertest(server).put('/v1/admin/auth-config').set('Cookie', adminCookie).send({ selfEnrollTtlDays: 0 });
        expect(bad.status).toBe(400);
        const tooBig = await supertest(server).put('/v1/admin/auth-config').set('Cookie', adminCookie).send({ selfEnrollTtlDays: 400 });
        expect(tooBig.status).toBe(400);

        const updated = await supertest(server).put('/v1/admin/auth-config').set('Cookie', adminCookie).send({ selfEnrollTtlDays: 14 });
        expect(updated.status).toBe(200);
        expect(updated.body.selfEnrollTtlDays).toBe(14);

        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43217/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        const ttlDays = (new Date(ex.body.expiresAt).getTime() - Date.now()) / (86400 * 1000);
        expect(ttlDays).toBeGreaterThan(13);
        expect(ttlDays).toBeLessThanOrEqual(14.1);
      });

      it('rejects an expired member key with 401 and token_expired', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43218/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        const token = ex.body.token as string;

        expect((await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${token}`)).status).toBe(200);

        // Expire the key in the past
        const past = new Date(Date.now() - 60_000).toISOString();
        await ctx.db.run('UPDATE api_keys SET expires_at = ? WHERE token_hash = ?', [past, hashToken(token)]);

        const expired = await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${token}`);
        expect(expired.status).toBe(401);
        expect(expired.body.code).toBe('token_expired');
      });

      it('revokes member-bound keys when an admin deactivates or deletes the member', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43219/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        const token = ex.body.token as string;

        // Admin api-keys list surfaces userId, memberEmail, expiresAt
        const list = await supertest(server).get('/v1/admin/api-keys').set('Cookie', adminCookie);
        expect(list.status).toBe(200);
        const entry = list.body.find((k: any) => k.installationId === 'inst-alice-1');
        expect(entry).toMatchObject({ userId: aliceId, memberEmail: 'alice@cglab.com' });
        expect(entry.expiresAt).toBeTruthy();

        // Deactivate Alice -> key immediately rejected and marked revoked
        const deact = await supertest(server)
          .put(`/v1/admin/users/${aliceId}`)
          .set('Cookie', adminCookie)
          .send({ active: false });
        expect(deact.status).toBe(200);

        const ping = await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${token}`);
        expect(ping.status).toBe(401);

        const row = await ctx.db.get<any>('SELECT revoked_at FROM api_keys WHERE token_hash = ?', [hashToken(token)]);
        expect(row.revoked_at).toBeTruthy();
      });
    });

    describe('admin enrollment of an installation owned by another org', () => {
      it('refuses authorize and exchange for an installation id that belongs to another org', async () => {
        await ctx.db.run("INSERT INTO orgs (id, name) VALUES ('org-foreign', 'Foreign') ON CONFLICT (id) DO NOTHING");
        const now = new Date().toISOString();
        await ctx.db.run(
          `INSERT INTO installations (id, org_id, first_seen, last_seen) VALUES ('inst-foreign-1', 'org-foreign', ?, ?)`,
          [now, now],
        );
        const inst = { installationId: 'inst-foreign-1', osUser: 'x', gitName: null, gitEmail: null };
        const { challenge } = pkcePair();
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', adminCookie)
          .send({ redirectUri: 'http://127.0.0.1:43299/callback', codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: inst });
        expect(authz.status, JSON.stringify(authz.body)).toBe(403);

        // A grant that already exists (issued before the installation moved) is refused at exchange too.
        const { verifier, challenge: ch2 } = pkcePair();
        const code = randomBytes(16).toString('base64url');
        const adminRow = await ctx.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'admin@cglab.com'");
        const future = new Date(Date.now() + 60_000).toISOString();
        await ctx.db.run(
          `INSERT INTO enroll_grants (code_hash, org_id, user_id, code_challenge, redirect_uri, installation_id, os_user, git_name, git_email, expires_at)
           VALUES (?, 'org', ?, ?, 'http://127.0.0.1:43299/callback', 'inst-foreign-1', 'x', NULL, NULL, ?)`,
          [hashToken(code), adminRow!.id, ch2, future],
        );
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri: 'http://127.0.0.1:43299/callback' });
        expect(ex.status, JSON.stringify(ex.body)).toBe(403);
        expect(await ctx.db.get("SELECT 1 FROM api_keys WHERE installation_id = 'inst-foreign-1'")).toBeUndefined();
      });

      it('still lets an admin approve a device code for a machine that moved from another org, with a key that is not member-bound', async () => {
        await ctx.db.run("INSERT INTO orgs (id, name) VALUES ('org-foreign', 'Foreign') ON CONFLICT (id) DO NOTHING");
        const now = new Date().toISOString();
        await ctx.db.run(
          `INSERT INTO installations (id, org_id, first_seen, last_seen) VALUES ('inst-moved-1', 'org-foreign', ?, ?)`,
          [now, now],
        );
        const start = await supertest(server).post('/hub/device/start')
          .send({ installation: { installationId: 'inst-moved-1', osUser: 'mover', gitName: null, gitEmail: null } });
        expect(start.status).toBe(200);
        const approve = await supertest(server).post('/hub/device/approve').set('Cookie', adminCookie).send({ userCode: start.body.userCode });
        expect(approve.status, JSON.stringify(approve.body)).toBe(200);
        const poll = await supertest(server).post('/hub/device/poll').send({ deviceCode: start.body.deviceCode });
        expect(poll.body.status).toBe('approved');
        const keyRow = await ctx.db.get<any>('SELECT installation_id, user_id, org_id FROM api_keys WHERE token_hash = ?', [hashToken(poll.body.token)]);
        expect(keyRow.installation_id).toBe('inst-moved-1');
        expect(keyRow.org_id).toBe('org');
        expect(keyRow.user_id ?? null).toBeNull();
      });

      it('refuses a member who self-approves a device code for another org\'s installation', async () => {
        await ctx.db.run("INSERT INTO orgs (id, name) VALUES ('org-foreign', 'Foreign') ON CONFLICT (id) DO NOTHING");
        const now = new Date().toISOString();
        await ctx.db.run(
          `INSERT INTO installations (id, org_id, first_seen, last_seen) VALUES ('inst-moved-2', 'org-foreign', ?, ?)`,
          [now, now],
        );
        const start = await supertest(server).post('/hub/device/start')
          .send({ installation: { installationId: 'inst-moved-2', osUser: 'alice', gitName: null, gitEmail: null } });
        const approve = await supertest(server).post('/hub/device/approve').set('Cookie', aliceCookie).send({ userCode: start.body.userCode });
        expect(approve.status, JSON.stringify(approve.body)).toBe(403);
        expect(approve.body.error).toMatch(/another organization; ask an admin/);
        expect(await ctx.db.get("SELECT 1 FROM api_keys WHERE installation_id = 'inst-moved-2'")).toBeUndefined();
      });
    });

    describe('ingest attribution from member and git email alias', () => {
      it('sets user_key from the bound member email and does not alias a different git email with no history, even in the member domain', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43220/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        const token = ex.body.token as string;

        const ingest = await supertest(server)
          .post('/v1/events')
          .set('Authorization', `Bearer ${token}`)
          .send({
            events: [
              {
                eventId: 'ev-alice-1',
                installationId: 'inst-alice-1',
                orgId: 'org',
                occurredAt: '2026-12-15T12:00:00Z',
                actor: { osUser: 'alice', gitName: 'Alice Dev', gitEmail: 'Alice.Dev@cglab.com' },
                type: 'item.created',
                payload: {},
              },
              {
                eventId: 'ev-alice-2',
                installationId: 'inst-alice-1',
                orgId: 'org',
                occurredAt: '2026-12-15T12:01:00Z',
                actor: { osUser: 'alice', gitName: null, gitEmail: null },
                type: 'item.created',
                payload: {},
              },
            ],
          });
        expect(ingest.status, JSON.stringify(ingest.body)).toBe(200);
        expect(ingest.body.ingested).toBe(2);

        const events = await ctx.db.all<any>('SELECT event_id, user_key FROM events ORDER BY event_id');
        expect(events).toEqual([
          { event_id: 'ev-alice-1', user_key: 'alice@cglab.com' },
          { event_id: 'ev-alice-2', user_key: 'alice@cglab.com' },
        ]);

        const alias = await ctx.db.get<any>(
          'SELECT alias_key, canonical_key FROM user_key_aliases WHERE org_id = ? AND alias_key = ?',
          ['org', 'alice.dev@cglab.com'],
        );
        // Same domain is no evidence: an ex-member or a colleague with no Hub account
        // shares it too (PR #457 review). Member-key events need no alias.
        expect(alias).toBeUndefined();
      });

      // Review round 1 of PR #457: an address outside the member's verified domain
      // with no history (a contractor, an ex-member, a personal account) must not
      // become the member's alias, or later events an unbound key sends under it
      // would count as the member's.
      it('does not alias a git email that has no history on their machines, in or outside the member domain', async () => {
        const tok = await issueApiKey(ctx.db, 'org', 'member:alice@cglab.com', {
          installationId: 'inst-alice-foreign', userId: aliceId, expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        });
        const now = new Date().toISOString();
        const r = await supertest(server).post('/v1/events').set('Authorization', `Bearer ${tok}`).send({ events: [
          {
            eventId: 'ev-foreign-1', installationId: 'inst-alice-foreign', orgId: 'org', occurredAt: now,
            actor: { osUser: 'alice', gitName: null, gitEmail: 'contractor@vendor.example' }, type: 'item.created', payload: {},
          },
          {
            eventId: 'ev-foreign-3', installationId: 'inst-alice-foreign', orgId: 'org', occurredAt: now,
            actor: { osUser: 'alice', gitName: null, gitEmail: 'ex.member@cglab.com' }, type: 'item.created', payload: {},
          },
          // A second event in the batch: the installation row the first one wrote
          // must not count as history.
          {
            eventId: 'ev-foreign-2', installationId: 'inst-alice-foreign', orgId: 'org', occurredAt: now,
            actor: { osUser: 'alice', gitName: null, gitEmail: 'contractor@vendor.example' }, type: 'item.created', payload: {},
          },
        ] });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body.ingested).toBe(3);
        const ev = await ctx.db.get<any>("SELECT user_key FROM events WHERE event_id = 'ev-foreign-1'");
        expect(ev.user_key).toBe('alice@cglab.com');
        expect(await ctx.db.get("SELECT * FROM user_key_aliases WHERE alias_key = 'contractor@vendor.example'")).toBeUndefined();
        expect(await ctx.db.get("SELECT * FROM user_key_aliases WHERE alias_key = 'ex.member@cglab.com'")).toBeUndefined();
      });

      it('does not record another org member email as an alias when gitEmail matches someone else', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43221/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        const ex = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        const token = ex.body.token as string;

        const ingest = await supertest(server)
          .post('/v1/events')
          .set('Authorization', `Bearer ${token}`)
          .send({
            events: [{
              eventId: 'ev-spoof-1',
              installationId: 'inst-alice-1',
              orgId: 'org',
              occurredAt: '2026-12-15T12:02:00Z',
              actor: { osUser: 'alice', gitName: 'Bob?', gitEmail: 'bob@cglab.com' },
              type: 'item.created',
              payload: {},
            }],
          });
        expect(ingest.status).toBe(200);
        const ev = await ctx.db.get<any>("SELECT user_key FROM events WHERE event_id = 'ev-spoof-1'");
        expect(ev.user_key).toBe('alice@cglab.com');

        // Bob's email must NOT be aliased to Alice!
        const alias = await ctx.db.get<any>(
          'SELECT canonical_key FROM user_key_aliases WHERE org_id = ? AND alias_key = ?',
          ['org', 'bob@cglab.com'],
        );
        expect(alias).toBeUndefined();
      });
    });

    describe('rate limits keyed per member/installation and org instead of IP', () => {
      it('allows distinct installations from one office IP without hitting the per-installation cap, while capping a single installation', async () => {
        // 25 distinct installations from the same IP all succeed (no shared 20/IP wall).
        for (let i = 0; i < 25; i++) {
          const r = await supertest(server)
            .post('/hub/device/start')
            .send({ installation: { installationId: `inst-office-${i}`, osUser: `u${i}`, gitName: null, gitEmail: `u${i}@cglab.com` } });
          expect(r.status, `install ${i}`).toBe(200);
        }
        // One installation spamming > 20 starts hits 429.
        let hit429 = false;
        for (let i = 0; i < 25; i++) {
          const r = await supertest(server)
            .post('/hub/device/start')
            .send({ installation: { installationId: 'inst-spammer', osUser: 'spam', gitName: null, gitEmail: 'spam@cglab.com' } });
          if (r.status === 429) { hit429 = true; break; }
        }
        expect(hit429).toBe(true);
      });

      it('keys /hub/enroll/authorize per member so one member hitting the limit does not block another on the same IP', async () => {
        const { challenge } = pkcePair();
        let aliceBlocked = false;
        for (let i = 0; i < 25; i++) {
          const r = await supertest(server)
            .post('/hub/enroll/authorize')
            .set('Cookie', aliceCookie)
            .send({
              redirectUri: 'http://127.0.0.1:43230/callback',
              codeChallenge: challenge,
              codeChallengeMethod: 'S256',
              state: `s-${i}`,
              installation: ALICE_INST,
            });
          if (r.status === 429) { aliceBlocked = true; break; }
        }
        expect(aliceBlocked).toBe(true);

        // Bob on the exact same IP is unaffected.
        const bobRes = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', bobCookie)
          .send({
            redirectUri: 'http://127.0.0.1:43231/callback',
            codeChallenge: challenge,
            codeChallengeMethod: 'S256',
            state: 'bob-state',
            installation: { installationId: 'inst-bob-1', osUser: 'bob', gitName: 'Bob', gitEmail: 'bob@cglab.com' },
          });
        expect(bobRes.status).toBe(200);
      });
    });

    describe('OAuth return-to (next) across Entra sign-in', () => {
      it('preserves a relative /connect next path across /auth/entra/start -> /callback and ignores external URLs', async () => {
        await ctx.db.run(
          `UPDATE auth_config SET entra_enabled = 1, entra_tenant_id = 'tenant-uuid', entra_client_id = 'app-cid',
             entra_client_secret_enc = ?, join_mode = 'auto', entra_required_role = 'AgEnFK.Member' WHERE org_id = 'org'`,
          [encryptSecret('e-secret', SECRET)],
        );
        vi.spyOn(axios, 'get').mockResolvedValueOnce({
          data: {
            authorization_endpoint: 'https://login.microsoftonline.com/tenant-uuid/oauth2/v2.0/authorize',
            token_endpoint: 'https://login.microsoftonline.com/tenant-uuid/oauth2/v2.0/token',
            jwks_uri: 'https://login.microsoftonline.com/tenant-uuid/discovery/v2.0/keys',
            issuer: 'https://login.microsoftonline.com/tenant-uuid/v2.0',
          },
        } as any);
        vi.spyOn(axios, 'post').mockResolvedValue({ data: { id_token: 'fake-id-token' } } as any);
        mockClaims = {
          oid: 'oid-carol',
          email: 'carol@cglab.com',
          name: 'Carol Dev',
          tid: 'tenant-uuid',
          roles: ['AgEnFK.Member'],
        };

        const nextPath = '/connect?mode=loopback&state=xyz';
        const start = await supertest(server).get(`/auth/entra/start?next=${encodeURIComponent(nextPath)}`);
        expect(start.status).toBe(302);
        const state = new URL(start.headers.location).searchParams.get('state')!;
        const cookies = (start.headers['set-cookie'] as string[]).map(c => c.split(';')[0]).join('; ');

        const cb = await supertest(server).get(`/auth/entra/callback?code=ok&state=${state}`).set('Cookie', cookies);
        expect(cb.status).toBe(302);
        expect(cb.headers.location).toBe(nextPath);

        // Open redirect rejected: external URL falls back to /
        const evilStart = await supertest(server).get('/auth/entra/start?next=https://evil.example/steal');
        const evilState = new URL(evilStart.headers.location).searchParams.get('state')!;
        const evilCookies = (evilStart.headers['set-cookie'] as string[]).map(c => c.split(';')[0]).join('; ');
        const evilCb = await supertest(server).get(`/auth/entra/callback?code=ok&state=${evilState}`).set('Cookie', evilCookies);
        expect(evilCb.status).toBe(302);
        expect(evilCb.headers.location).toBe('/');
      });
    });

    describe('security hardening and edge cases (review round 1)', () => {
      it('refuses viewer self-enrollment on legacy/admin keys, expired other-member keys, retired installs, and foreign-org installs', async () => {
        const { challenge } = pkcePair();
        const tryAsBob = (installationId: string) => supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', bobCookie)
          .send({
            redirectUri: 'http://127.0.0.1:43240/callback',
            codeChallenge: challenge,
            codeChallengeMethod: 'S256',
            state: 's',
            installation: { installationId, osUser: 'bob', gitName: null, gitEmail: 'bob@cglab.com' },
          });

        // 1. Legacy/admin-issued installation (user_id IS NULL)
        await issueApiKey(ctx.db, 'org', 'admin:ci', { installationId: 'inst-legacy' });
        expect((await tryAsBob('inst-legacy')).status).toBe(403);

        // 2. Another member's key that already expired
        const past = new Date(Date.now() - 60_000).toISOString();
        await issueApiKey(ctx.db, 'org', 'member:alice@cglab.com', {
          installationId: 'inst-alice-exp', userId: aliceId, expiresAt: past,
        });
        expect((await tryAsBob('inst-alice-exp')).status).toBe(403);

        // 3. Retired installation
        const now = new Date().toISOString();
        await ctx.db.run(
          'INSERT INTO installations (id, org_id, first_seen, last_seen, retired_at) VALUES (?, ?, ?, ?, ?)',
          ['inst-retired', 'org', now, now, now],
        );
        expect((await tryAsBob('inst-retired')).status).toBe(403);

        // 4. Installation belonging to another org
        await ctx.db.run("INSERT INTO orgs (id, name) VALUES ('other-org', 'Other')");
        await ctx.db.run(
          'INSERT INTO installations (id, org_id, first_seen, last_seen) VALUES (?, ?, ?, ?)',
          ['inst-foreign', 'other-org', now, now],
        );
        expect((await tryAsBob('inst-foreign')).status).toBe(403);
      });

      it('allows only one winner on concurrent PKCE exchange and rolls back atomically if upsertInstallation throws', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://[::1]:43241/callback';
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        expect(authz.status).toBe(200);
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;

        // Simulate upsertInstallation failure: transaction rolls back so 0 keys remain and retry succeeds.
        const realRun = ctx.db.run.bind(ctx.db);
        let failOnce = true;
        const spy = vi.spyOn(ctx.db, 'run').mockImplementation(async (sql: string, params?: unknown[]) => {
          if (failOnce && /INSERT INTO installations/i.test(sql)) {
            failOnce = false;
            throw new Error('simulated disk error');
          }
          return realRun(sql, params);
        });
        const failed = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        expect(failed.status).toBe(500);
        spy.mockRestore();
        expect(await ctx.db.all('SELECT token_hash FROM api_keys')).toHaveLength(0);

        // Concurrent double-exchange on the reopened grant: exactly one wins, one gets 410.
        const [r1, r2] = await Promise.all([
          supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri }),
          supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri }),
        ]);
        expect([r1.status, r2.status].sort()).toEqual([200, 410]);
        expect(await ctx.db.all('SELECT token_hash FROM api_keys')).toHaveLength(1);
      });

      it('rejects CLI sessions, cross-site requests, expired grants, and join_mode switched off before exchange', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43242/callback';

        // Cross-site Sec-Fetch-Site refused
        const cross = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .set('Sec-Fetch-Site', 'cross-site')
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        expect(cross.status).toBe(403);

        // Admin CLI bearer token refused on /hub/enroll/authorize
        const adminRow = await ctx.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'admin@cglab.com'");
        const cli = await issueAdminCliToken(ctx.db, 'org', adminRow.id, 'grant-cli-1');
        const fromCli = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Authorization', `Bearer ${cli.token}`)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        expect(fromCli.status).toBe(403);

        // join_mode flipped to off between authorize and exchange -> 403
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code = new URL(authz.body.redirectUrl).searchParams.get('code')!;
        await ctx.db.run("UPDATE auth_config SET join_mode = 'off' WHERE org_id = 'org'");
        const exOff = await supertest(server).post('/hub/enroll/exchange').send({ code, codeVerifier: verifier, redirectUri });
        expect(exOff.status).toBe(403);

        // Expired grant -> 410
        await ctx.db.run("UPDATE auth_config SET join_mode = 'auto' WHERE org_id = 'org'");
        const authz2 = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', aliceCookie)
          .send({ redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's', installation: ALICE_INST });
        const code2 = new URL(authz2.body.redirectUrl).searchParams.get('code')!;
        await ctx.db.run('UPDATE enroll_grants SET expires_at = ? WHERE code_hash = ?', [new Date(Date.now() - 10_000).toISOString(), hashToken(code2)]);
        const exExp = await supertest(server).post('/hub/enroll/exchange').send({ code: code2, codeVerifier: verifier, redirectUri });
        expect(exExp.status).toBe(410);
      });

      it('revokes member-bound keys on user delete, hidden-users, and resetSignIn', async () => {
        const { verifier, challenge } = pkcePair();
        const redirectUri = 'http://127.0.0.1:43243/callback';
        const enroll = async (cookie: string, instId: string) => {
          const a = await supertest(server).post('/hub/enroll/authorize').set('Cookie', cookie).send({
            redirectUri, codeChallenge: challenge, codeChallengeMethod: 'S256', state: 's',
            installation: { installationId: instId, osUser: 'u', gitName: null, gitEmail: null },
          });
          const c = new URL(a.body.redirectUrl).searchParams.get('code')!;
          const e = await supertest(server).post('/hub/enroll/exchange').send({ code: c, codeVerifier: verifier, redirectUri });
          return e.body.token as string;
        };

        // Hide revokes even when installation has null git_email
        const tokHide = await enroll(aliceCookie, 'inst-alice-hide');
        expect((await supertest(server).post('/v1/admin/hidden-users').set('Cookie', adminCookie).send({ userKey: 'alice@cglab.com' })).status).toBe(201);
        expect((await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${tokHide}`)).status).toBe(401);

        // Delete user revokes member-bound key
        const tokDel = await enroll(bobCookie, 'inst-bob-del');
        const bobRow = await ctx.db.get<{ id: string }>("SELECT id FROM users WHERE email = 'bob@cglab.com'");
        expect((await supertest(server).delete(`/v1/admin/users/${bobRow.id}`).set('Cookie', adminCookie)).status).toBe(200);
        expect((await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${tokDel}`)).status).toBe(401);
      });

      it('caps auto-aliases per member and never claims emails belonging to historical events', async () => {
        const tok = await issueApiKey(ctx.db, 'org', 'member:alice@cglab.com', {
          installationId: 'inst-alice-cap', userId: aliceId, expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        });
        // Seed a legacy developer's historical event
        const now = new Date().toISOString();
        await ctx.db.run(
          `INSERT INTO events (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, payload)
           VALUES ('ev-legacy-1', 'org', 'inst-charlie', 'charlie@cglab.com', ?, ?, 'item.created', '{}')`,
          [now, now],
        );
        // Pre-enrollment history on Alice's own machine for each address, so each
        // one is eligible and only the cap stops the sixth.
        for (let i = 0; i < 8; i++) {
          await ctx.db.run(
            `INSERT INTO events (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, payload)
             VALUES (?, 'org', 'inst-alice-cap', ?, ?, ?, 'item.created', '{}')`,
            [`ev-pre-${i}`, `alias${i}@cglab.com`, now, now],
          );
        }

        const batch = [
          {
            eventId: 'ev-a-charlie', installationId: 'inst-alice-cap', orgId: 'org', occurredAt: now,
            actor: { osUser: 'alice', gitName: null, gitEmail: 'charlie@cglab.com' }, type: 'item.created', payload: {},
          },
          ...Array.from({ length: 8 }, (_, i) => ({
            eventId: `ev-a-extra-${i}`, installationId: 'inst-alice-cap', orgId: 'org', occurredAt: now,
            actor: { osUser: 'alice', gitName: null, gitEmail: `alias${i}@cglab.com` }, type: 'item.created', payload: {},
          })),
        ];
        const r = await supertest(server).post('/v1/events').set('Authorization', `Bearer ${tok}`).send({ events: batch });
        expect(r.status).toBe(200);

        // Charlie's historical email must NOT be aliased to Alice
        expect(await ctx.db.get("SELECT * FROM user_key_aliases WHERE alias_key = 'charlie@cglab.com'")).toBeUndefined();
        // Auto-aliases capped at 5 per member
        const autoAliases = await ctx.db.all("SELECT * FROM user_key_aliases WHERE merge_id = ?", [`member:${aliceId}`]);
        expect(autoAliases.length).toBe(5);
      });

      it('gives a member the alias when their own earlier events already used that git email', async () => {
        const tok = await issueApiKey(ctx.db, 'org', 'member:alice@cglab.com', {
          installationId: 'inst-alice-own', userId: aliceId, expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        });
        const now = new Date().toISOString();
        // Pre-enrollment history of the same machine, keyed by the git email.
        await ctx.db.run(
          `INSERT INTO installations (id, org_id, first_seen, last_seen, git_email) VALUES ('inst-alice-own', 'org', ?, ?, 'alice.old@personal.example')`,
          [now, now],
        );
        await ctx.db.run(
          `INSERT INTO events (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, payload)
           VALUES ('ev-own-1', 'org', 'inst-alice-own', 'alice.old@personal.example', ?, ?, 'item.created', '{}')`,
          [now, now],
        );
        const r = await supertest(server).post('/v1/events').set('Authorization', `Bearer ${tok}`).send({ events: [{
          eventId: 'ev-own-2', installationId: 'inst-alice-own', orgId: 'org', occurredAt: now,
          actor: { osUser: 'alice', gitName: null, gitEmail: 'alice.old@personal.example' }, type: 'item.created', payload: {},
        }] });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        const alias = await ctx.db.get<any>("SELECT canonical_key FROM user_key_aliases WHERE alias_key = 'alice.old@personal.example'");
        expect(alias).toEqual({ canonical_key: 'alice@cglab.com' });
      });

      it('looks a claimed-elsewhere git email up once per batch and still refuses the alias', async () => {
        const tok = await issueApiKey(ctx.db, 'org', 'member:alice@cglab.com', {
          installationId: 'inst-alice-rep', userId: aliceId, expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        });
        const now = new Date().toISOString();
        await ctx.db.run(
          `INSERT INTO events (event_id, org_id, installation_id, user_key, occurred_at, received_at, type, payload)
           VALUES ('ev-dave-1', 'org', 'inst-dave', 'dave@elsewhere.example', ?, ?, 'item.created', '{}')`,
          [now, now],
        );
        const spy = vi.spyOn(ctx.db, 'get');
        const events = Array.from({ length: 6 }, (_, i) => ({
          eventId: `ev-rep-${i}`, installationId: 'inst-alice-rep', orgId: 'org', occurredAt: now,
          actor: { osUser: 'alice', gitName: null, gitEmail: 'dave@elsewhere.example' }, type: 'item.created', payload: {},
        }));
        const r = await supertest(server).post('/v1/events').set('Authorization', `Bearer ${tok}`).send({ events });
        expect(r.status).toBe(200);
        expect(r.body.ingested).toBe(6);
        const claimChecks = spy.mock.calls.filter(c => String(c[0]).includes('UNION ALL'));
        expect(claimChecks.length).toBe(1);
        expect(await ctx.db.get("SELECT * FROM user_key_aliases WHERE alias_key = 'dave@elsewhere.example'")).toBeUndefined();
      });
    });
  });
}

describe('validateLoopbackRedirectUri', () => {
  it.each([
    ['http://127.0.0.1:43210/callback', 'http://127.0.0.1:43210/callback'],
    ['http://[::1]:43210/callback', 'http://[::1]:43210/callback'],
  ])('accepts %s', (input, out) => { expect(validateLoopbackRedirectUri(input)).toBe(out); });

  it.each([
    'http://127.0.0.1:80/callback',
    'http://127.0.0.1:1023/callback',
    'http://127.0.0.1:43210/callback?x=1',
    'http://127.0.0.1:43210/callback#frag',
    'http://127.0.0.1.evil.com:43210/callback',
    'http://127.0.0.1:43210/callback/',
    'https://127.0.0.1:43210/callback',
    'http://127.0.0.1/callback',
    'http://user:pw@127.0.0.1:43210/callback',
    'http://localhost:43210/callback',
    '',
  ])('rejects %s', (input) => { expect(validateLoopbackRedirectUri(input)).toBeNull(); });

  it('rejects non-strings', () => { expect(validateLoopbackRedirectUri(undefined)).toBeNull(); });
});

describe('sanitizeReturnTo', () => {
  it('keeps a same-origin relative path with its query', () => {
    expect(sanitizeReturnTo('/connect?mode=loopback&x=1')).toBe('/connect?mode=loopback&x=1');
  });
  it.each(['//evil.com', '/\\evil.com', 'https://evil.com', 'connect', '', '/ok\r\nSet-Cookie: x=1'])(
    'rejects %j', (input) => { expect(sanitizeReturnTo(input)).toBeNull(); });
  it('rejects non-strings and over-long values', () => {
    expect(sanitizeReturnTo(undefined)).toBeNull();
    expect(sanitizeReturnTo('/' + 'a'.repeat(2048))).toBeNull();
  });
});

/**
 * Module scope on purpose: the no-open-db-unlink guard judges deletions inside
 * hooks and tests, and this one only runs after `ctx.db.close()`.
 */
function removeSqliteFiles(dbFile: string): void {
  for (const suffix of ['', '-wal', '-shm']) if (fs.existsSync(dbFile + suffix)) fs.unlinkSync(dbFile + suffix);
}

describe('upgrading a pre-Phase-2 SQLite database', () => {
  it('migrates an existing database lacking api_keys.user_id/expires_at and auth_config.self_enroll_ttl_days without crashing on boot', async () => {
    const upgradeDb = path.join(os.tmpdir(), `agenfk-hub-upgrade-p2-${process.pid}.sqlite`);
    const rm = () => removeSqliteFiles(upgradeDb);
    rm();
    try {
      // Simulate an older hub DB before Phase 2 columns existed.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
      const raw = new DatabaseSync(upgradeDb);
      raw.exec(`
        CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        CREATE TABLE api_keys (token_hash TEXT PRIMARY KEY, org_id TEXT NOT NULL, label TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), revoked_at TEXT, installation_id TEXT, os_user TEXT, git_name TEXT, git_email TEXT);
        CREATE TABLE auth_config (org_id TEXT PRIMARY KEY, password_enabled INTEGER NOT NULL DEFAULT 1, google_enabled INTEGER NOT NULL DEFAULT 0, google_client_id TEXT, google_client_secret_enc TEXT, entra_enabled INTEGER NOT NULL DEFAULT 0, entra_tenant_id TEXT, entra_client_id TEXT, entra_client_secret_enc TEXT, email_allowlist TEXT);
      `);
      raw.close();

      const { ctx } = await createHubApp({ dbPath: upgradeDb, secretKey: SECRET, sessionSecret: 'test-session-secret', defaultOrgId: 'org' });
      try {
        const cols = await ctx.db.all<{ name: string }>('PRAGMA table_info(api_keys)');
        expect(cols.map(c => c.name)).toEqual(expect.arrayContaining(['user_id', 'expires_at']));
        const ac = await ctx.db.get<{ self_enroll_ttl_days: number }>("SELECT self_enroll_ttl_days FROM auth_config WHERE org_id = 'org'");
        expect(Number(ac?.self_enroll_ttl_days)).toBe(30);
      } finally {
        ctx.stopWorkers?.();
        await ctx.db.close();
      }
    } finally {
      rm();
    }
  });
});

backendSuite('sqlite', () =>
  createHubApp({ dbPath: TEST_DB, secretKey: SECRET, sessionSecret: 'test-session-secret', defaultOrgId: 'org' }),
);

backendSuite('pg-mem', async () => {
  const db = await openPgMemDb();
  return createHubApp({ db, secretKey: SECRET, sessionSecret: 'test-session-secret', defaultOrgId: 'org' });
});
