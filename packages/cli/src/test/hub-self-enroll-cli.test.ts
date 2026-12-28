/**
 * Phase 2 of the Hub auto-join epic (INFRA-463, STORY d9b28988):
 * CLI loopback PKCE helper used by `agenfk hub login` by default, with
 * device-code fallback for headless / --device / --no-open runs.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import axios from 'axios';
import supertest from 'supertest';
import { createHubApp } from '../../../hub/src/server';
import { createPasswordUser } from '../../../hub/src/auth/password';
import { loginAs } from '../../../hub/src/test/helpers/loginAs';
import { drainApp } from '../../../hub/src/test/helpers/drainApp';
import { canUseLoopbackBrowser, runLoopbackEnrollment } from '../hub/loopbackLogin';

const SECRET = 'a'.repeat(64);
const TEST_DB = path.join(os.tmpdir(), `agenfk-cli-self-enroll-${process.pid}.sqlite`);
const cleanup = () => {
  for (const s of ['', '-wal', '-shm']) if (fs.existsSync(TEST_DB + s)) fs.unlinkSync(TEST_DB + s);
};

describe('CLI loopback PKCE self-enrollment', () => {
  let server: any;
  let ctx: any;
  let hubUrl: string;
  let memberCookie: string;

  beforeEach(async () => {
    cleanup();
    const out = await createHubApp({ dbPath: TEST_DB, secretKey: SECRET, sessionSecret: 'test-secret', defaultOrgId: 'org' });
    ctx = out.ctx;
    server = out.app.listen(0);
    await new Promise<void>(r => server.once('listening', r));
    const addr = server.address();
    hubUrl = `http://127.0.0.1:${addr.port}`;
    await createPasswordUser(ctx.db, 'org', 'dev@cglab.com', 'longenough1', 'viewer');
    await ctx.db.run("UPDATE auth_config SET join_mode = 'auto' WHERE org_id = 'org'");
    memberCookie = await loginAs(server, 'dev@cglab.com', 'longenough1');
  });

  afterEach(async () => {
    await drainApp(server);
    await ctx.db.close();
    cleanup();
  });

  it('starts a 127.0.0.1 listener, rejects a bad state, receives the callback and exchanges PKCE for a member-bound key', async () => {
    const result = await runLoopbackEnrollment({
      hubUrl,
      installation: {
        installationId: 'inst-cli-loopback-1',
        osUser: 'dev',
        gitName: 'Dev Person',
        gitEmail: 'dev@cglab.com',
      },
      timeoutMs: 10_000,
      onAuthorizeUrl: async (authorizeUrl) => {
        const u = new URL(authorizeUrl);
        expect(u.pathname).toBe('/connect');
        expect(u.searchParams.get('mode')).toBe('loopback');
        const redirectUri = u.searchParams.get('redirect_uri')!;
        const codeChallenge = u.searchParams.get('code_challenge')!;
        const state = u.searchParams.get('state')!;
        expect(redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

        // Wrong state is refused by the loopback listener (400) and does not terminate it.
        const badStateResp = await axios.get(`${redirectUri}?code=fake&state=wrong-state`, { validateStatus: () => true });
        expect(badStateResp.status).toBe(400);

        // Signed-in member approves on the Hub, then browser follows the returned redirectUrl.
        const authz = await supertest(server)
          .post('/hub/enroll/authorize')
          .set('Cookie', memberCookie)
          .send({
            redirectUri,
            codeChallenge,
            codeChallengeMethod: 'S256',
            state,
            installation: {
              installationId: u.searchParams.get('installation_id'),
              osUser: u.searchParams.get('os_user'),
              gitName: u.searchParams.get('git_name'),
              gitEmail: u.searchParams.get('git_email'),
            },
          });
        expect(authz.status).toBe(200);
        const cbResp = await axios.get(authz.body.redirectUrl, { validateStatus: () => true });
        expect(cbResp.status).toBe(200);
        expect(String(cbResp.data)).toContain('Connected');
      },
    });

    expect(result.orgId).toBe('org');
    expect(result.token.startsWith('agk_')).toBe(true);
    expect(result.user?.email).toBe('dev@cglab.com');
    expect(result.expiresAt).toBeTruthy();

    // The returned token actually authenticates against the Hub.
    const ping = await supertest(server).get('/v1/ping').set('Authorization', `Bearer ${result.token}`);
    expect(ping.status).toBe(200);
    expect(ping.body.installationId).toBe('inst-cli-loopback-1');
  });

  it('detects headless and SSH shells so agenfk hub login falls back to device code immediately', () => {
    expect(canUseLoopbackBrowser('linux', {})).toBe(false);
    expect(canUseLoopbackBrowser('linux', { SSH_CONNECTION: '1 2 3 4', DISPLAY: ':0' })).toBe(false);
    expect(canUseLoopbackBrowser('linux', { DISPLAY: ':0' })).toBe(true);
    expect(canUseLoopbackBrowser('linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toBe(true);
    expect(canUseLoopbackBrowser('darwin', {})).toBe(true);
    expect(canUseLoopbackBrowser('darwin', { SSH_TTY: '/dev/pts/0' })).toBe(false);
    expect(canUseLoopbackBrowser('win32', {})).toBe(true);
  });
});
