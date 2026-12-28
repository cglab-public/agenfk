import { Router, Request, Response, NextFunction } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { signInviteToken, verifyInviteToken, burnInviteNonce, INVITE_TTL_MS, MAX_INVITE_TOKEN_LEN } from '../auth/inviteToken.js';
import { publicHubUrl, requestOrigin } from '../util/publicUrl.js';
import { HubServerContext } from '../server.js';
import { DB } from '../db.js';
import { requireSession, requireAdmin } from '../auth/session.js';
import { hashToken, issueApiKey } from '../auth/apiKey.js';
import { issueAdminCliToken } from '../auth/adminCliToken.js';
import { upsertInstallation } from '../services/installations.js';
import { ipKeyGenerator } from 'express-rate-limit';
import { clientIp, rateLimit, sessionUserKey } from '../util/rateLimit.js';
import { asyncRoute } from '../util/asyncRoute.js';

// Plug-and-play hub onboarding endpoints — see the STORY for context.
//
// /hub/device/* implements an OAuth-style device-authorization flow so a dev
// can run `agenfk hub login --url <hub>` without ever copy-pasting a token.
// /hub/invite/* turns an admin-issued, HMAC-signed blob into a one-line
// `agenfk hub join <token>` command for offline distribution.

const DEVICE_CODE_TTL_S = 600;        // 10 minutes
const ENROLL_GRANT_TTL_S = 300;       // 5 minutes for one-time loopback PKCE code
const DEFAULT_SELF_ENROLL_TTL_DAYS = 30;
const DEVICE_POLL_INTERVAL_S = 2;

// /device/start is unauthenticated; without limits anyone can inflate the
// device_codes table unbounded (and expired rows were never pruned). Cap the
// pending backlog and rate-limit per IP. (Security: bug 72f8da10.)
const MAX_PENDING_DEVICE_CODES = 1000;

// Avoid look-alikes (0/O, 1/I, etc.) so users can read codes off a screen.
const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function userCode(): string {
  // Rejection sampling rather than `% alphabet.length`. With today's 32-character
  // alphabet the modulo happens to be unbiased because 256 is an exact multiple
  // of 32 — but that is a property of the string, not of the code, and editing
  // the alphabet to any non-power-of-two length would skew codes silently.
  const limit = 256 - (256 % USER_CODE_ALPHABET.length);
  let s = '';
  while (s.length < 8) {
    for (const byte of randomBytes(8)) {
      if (byte >= limit) continue;          // would bias the tail; draw again
      s += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
      if (s.length === 8) break;
    }
  }
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** A user code not already pending in `table` (a few draws; the space is 32^8). */
async function freshUserCode(db: DB, table: 'device_codes' | 'admin_device_codes'): Promise<string> {
  let code = userCode();
  for (let i = 0; i < 5; i++) {
    if (!await db.get(`SELECT 1 AS x FROM ${table} WHERE user_code = ?`, [code])) break;
    code = userCode();
  }
  return code;
}

function isoPlus(seconds: number): string {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

/**
 * Sanitise the identity payload a CLI sends about itself. Each field is a
 * string-or-null; anything else is dropped rather than stored, since it lands in
 * admin UI and api_key labels.
 */
function sanitiseIdentity(raw: unknown): {
  installationId: string | null; osUser: string | null; gitName: string | null; gitEmail: string | null;
} {
  const inst = (raw ?? {}) as Record<string, unknown>;
  const str = (v: unknown, maxLen: number): string | null => {
    if (typeof v !== 'string') return null;
    // Strip ASCII control characters and bound length before persisting or logging.
    // eslint-disable-next-line no-control-regex
    const cleaned = v.replace(/[\x00-\x1f\x7f]/g, '').trim();
    return cleaned ? cleaned.slice(0, maxLen) : null;
  };
  return {
    installationId: str(inst.installationId, 128),
    osUser: str(inst.osUser, 128),
    gitName: str(inst.gitName, 200),
    gitEmail: str(inst.gitEmail, 254),
  };
}

/**
 * Human-readable api_key label. Prefer the git email so an admin can tell keys
 * apart at a glance; fall back through os user to the opaque discriminator.
 */
function identityLabel(prefix: string, id: { gitEmail: string | null; osUser: string | null }, fallback: string): string {
  return `${prefix}:${id.gitEmail ?? id.osUser ?? fallback}`;
}

const PKCE_RE = /^[A-Za-z0-9._~-]{43,128}$/;

/**
 * Validate a loopback redirect URI for PKCE self-enrollment (RFC 8252 §7.3).
 * Accepts only `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback`
 * on an unprivileged port (>= 1024), with no query, fragment, or credentials.
 */
export function validateLoopbackRedirectUri(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'http:') return null;
  if (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') return null;
  if (!u.port) return null;
  const port = Number(u.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  if (u.pathname !== '/callback') return null;
  if (u.search || u.hash || u.username || u.password) return null;
  return `${u.origin}${u.pathname}`;
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!PKCE_RE.test(verifier) || !PKCE_RE.test(challenge)) return false;
  const computed = createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readSelfEnrollPolicy(db: DB, orgId: string): Promise<{ joinMode: string; ttlDays: number }> {
  const row = await db.get<{ join_mode: string; self_enroll_ttl_days: number | null }>(
    'SELECT join_mode, self_enroll_ttl_days FROM auth_config WHERE org_id = ?',
    [orgId],
  );
  const rawDays = Number(row?.self_enroll_ttl_days ?? DEFAULT_SELF_ENROLL_TTL_DAYS);
  const ttlDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 365 ? rawDays : DEFAULT_SELF_ENROLL_TTL_DAYS;
  return { joinMode: row?.join_mode ?? 'off', ttlDays };
}

/**
 * Defense-in-depth same-origin check for browser-authenticated credential
 * issuance endpoints: rejects cross-site Sec-Fetch-Site or mismatched Origin.
 */
function assertSameOriginBrowser(req: Request): string | null {
  const fetchSite = typeof req.headers['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].toLowerCase() : '';
  if (fetchSite === 'cross-site') return 'Cross-site enrollment requests are refused';
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin && origin !== 'null') {
    const expected = requestOrigin(req);
    if (origin.toLowerCase() !== expected.toLowerCase()) {
      return 'Origin mismatch on enrollment request';
    }
  }
  return null;
}

/**
 * Guard that prevents a non-admin member from enrolling a machine belonging to
 * another organization, retired, legacy/admin-owned, or already owned by
 * another member (even if the other member's key expired or was revoked).
 */
async function assertMemberCanEnrollInstallation(
  db: DB,
  orgId: string,
  userId: string,
  installationId: string,
  isAdmin = false,
): Promise<{ status: number; error: string } | null> {
  const existingInst = await db.get<{ org_id: string; retired_at: string | Date | null }>(
    'SELECT org_id, retired_at FROM installations WHERE id = ?',
    [installationId],
  );
  if (existingInst) {
    if (existingInst.org_id !== orgId) {
      return {
        status: 403,
        error: isAdmin
          ? 'This installation belongs to another organization; approve it with the device code to move it here.'
          : 'This installation belongs to another organization; ask an admin.',
      };
    }
    // Admins may re-enroll retired or already-keyed machines, but never one
    // that belongs to another org: installations.id is a global primary key.
    if (isAdmin) return null;
    if (existingInst.retired_at) {
      return { status: 403, error: 'This installation is retired; ask an admin to restore it.' };
    }
  }
  if (isAdmin) return null;
  // Refuse if any non-revoked key on this installation belongs to another user
  // OR is an admin/legacy key (user_id IS NULL), regardless of expires_at.
  const otherKey = await db.get<{ token_hash: string }>(
    `SELECT token_hash FROM api_keys
      WHERE installation_id = ? AND revoked_at IS NULL
        AND (user_id IS NULL OR user_id <> ?)
      LIMIT 1`,
    [installationId, userId],
  );
  if (otherKey) {
    return { status: 403, error: 'This installation is already enrolled by another account or an admin; ask an admin.' };
  }
  // If the installation already exists in this org (e.g. its previous keys were
  // revoked by an admin), only a member who already owned a key on it may re-enroll it.
  if (existingInst) {
    const ownKey = await db.get<{ token_hash: string }>(
      'SELECT token_hash FROM api_keys WHERE org_id = ? AND installation_id = ? AND user_id = ? LIMIT 1',
      [orgId, installationId, userId],
    );
    if (!ownKey) {
      return { status: 403, error: 'This installation already exists and is not owned by your account; ask an admin.' };
    }
  }
  return null;
}

/**
 * The key for an approved device code. The approver is read as they are now: an
 * admin's approval gives the machine a key no member owns, without an expiry; a
 * member's gives one bound to them, held to the same rules as when they approved.
 */
async function issueDeviceKey(
  db: DB,
  orgId: string,
  approverId: string,
  row: { user_code: string; installation_id: string | null; os_user: string | null; git_name: string | null; git_email: string | null },
): Promise<{ token: string; expiresAt?: string } | { status: number; error: string }> {
  const user = await db.get<{ role: string; active: number; org_id: string }>('SELECT role, active, org_id FROM users WHERE id = ?', [approverId]);
  if (!user || !Number(user.active) || user.org_id !== orgId) return { status: 403, error: 'The account that approved this device is no longer active.' };
  let member: { userId?: string; expiresAt?: string } = {};
  if (user.role !== 'admin') {
    const policy = await readSelfEnrollPolicy(db, orgId);
    if (policy.joinMode !== 'auto' || !row.installation_id) return { status: 403, error: 'Admin role required' };
    const denied = await assertMemberCanEnrollInstallation(db, orgId, approverId, row.installation_id);
    if (denied) return denied;
    member = { userId: approverId, expiresAt: isoPlus(policy.ttlDays * 86400) };
  }
  const id = { installationId: row.installation_id, osUser: row.os_user, gitName: row.git_name, gitEmail: row.git_email };
  // Older CLIs send no identity: the label keeps its previous device:<code> form.
  const label = id.installationId || id.gitEmail || id.osUser ? identityLabel('device', id, row.user_code) : `device:${row.user_code}`;
  const token = await db.transaction(async () => {
    // The machine now gets its key: record the installation, so an admin can
    // manage it before its first event (GH-256). Not at approve time - a code
    // nobody collects would leave a row that every fleet upgrade then targets.
    if (id.installationId) await upsertInstallation(db, orgId, { ...id, installationId: id.installationId });
    return issueApiKey(db, orgId, label, { ...id, ...member });
  });
  return { token, ...(member.expiresAt ? { expiresAt: member.expiresAt } : {}) };
}

export function connectRouter(ctx: HubServerContext): Router {
  const router = Router();
  const ipv6Bucket = (req: Request) => ipKeyGenerator(clientIp(req), 64);
  // Per-instance rate limiters (not module-level) — see auth.ts rationale.
  // Phase 2 (INFRA-463): NAT-tolerant per-IP backstop runs BEFORE
  // the per-installation limiter so random attacker installationIds cannot
  // grow the per-install map unboundedly, while
  // real office NAT rollouts succeed because each machine has its own id.
  const deviceStartIpRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 300,
    message: 'Too many device-code requests from this network, slow down.',
  });
  const deviceStartPerInstallRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyFn: (req: Request) => {
      const id = sanitiseIdentity((req.body as any)?.installation).installationId;
      return id ? `inst:${id}` : `ip:${ipv6Bucket(req)}`;
    },
    message: 'Too many device-code requests for this installation, slow down.',
  });
  // Isolated limiter for /admin-device/start so /device/start traffic cannot
  // lock out admin CLI sign-ins.
  const adminDeviceStartRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    message: 'Too many admin sign-in requests, slow down.',
  });
  const enrollMemberRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyFn: sessionUserKey(ctx.config.sessionSecret, ctx.db),
    message: 'Too many device enrollment approvals for your account, slow down.',
  });
  const enrollOrgRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 600,
    // Runs after sessionGuard so req.session is already populated for both
    // browser cookies and admin CLI bearer tokens.
    keyFn: (req: Request) => (req.session?.orgId ? `org:${req.session.orgId}` : `ip:${ipv6Bucket(req)}`),
    message: 'Too many device enrollment approvals for this organization, try again later.',
  });
  const enrollExchangeRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 120,
    skipSuccessfulRequests: true,
    message: 'Too many failed enrollment exchanges, slow down.',
  });
  // Redeeming verifies a signed invite and mints an installation token, with
  // no session in front of it (CodeQL #114). Only FAILURES are counted: each
  // invite works once, so successes are already capped by the invites an admin
  // made, and a scripted rollout of many machines behind one office NAT must
  // not be cut off by its own progress. The key is the client IP, which a
  // directly-exposed hub cannot trust (see clientIp); the invite's signature,
  // expiry and single-use nonce are what actually protect this route.
  const inviteRedeemRateLimit = rateLimit({
    windowMs: 15 * 60 * 1000, max: 60, skipSuccessfulRequests: true,
    message: 'Too many failed invite redemptions, slow down.',
  });
  const sessionGuard = requireSession(ctx.config.sessionSecret, ctx.db);
  const adminGuard = requireAdmin(ctx.config.sessionSecret, ctx.db);

  // ── Loopback PKCE self-enrollment (INFRA-463, Phase 2) ───────────────────

  router.post('/enroll/authorize', sessionGuard, enrollMemberRateLimit, enrollOrgRateLimit, asyncRoute(async (req: Request, res: Response) => {
    if (req.session!.via === 'cli') {
      res.status(403).json({ error: 'Approve device self-enrollment from the browser, signed in as yourself.' });
      return;
    }
    const originErr = assertSameOriginBrowser(req);
    if (originErr) { res.status(403).json({ error: originErr }); return; }
    const { orgId, userId, role } = req.session!;
    const policy = await readSelfEnrollPolicy(ctx.db, orgId);
    if (role !== 'admin' && policy.joinMode !== 'auto') {
      res.status(403).json({ error: 'Admin role required' });
      return;
    }
    const redirectUri = validateLoopbackRedirectUri(req.body?.redirectUri);
    if (!redirectUri) {
      res.status(400).json({ error: 'redirectUri must be http://127.0.0.1:<port>/callback or http://[::1]:<port>/callback (port >= 1024)' });
      return;
    }
    const codeChallenge = typeof req.body?.codeChallenge === 'string' ? req.body.codeChallenge.trim() : '';
    const codeChallengeMethod = req.body?.codeChallengeMethod;
    if (codeChallengeMethod !== 'S256' || !PKCE_RE.test(codeChallenge)) {
      res.status(400).json({ error: 'Valid PKCE S256 codeChallenge is required' });
      return;
    }
    const state = typeof req.body?.state === 'string' ? req.body.state.trim() : '';
    if (!state || state.length > 256) {
      res.status(400).json({ error: 'state is required' });
      return;
    }
    const ident = sanitiseIdentity(req.body?.installation);
    if (!ident.installationId) {
      res.status(400).json({ error: 'Self-enrollment requires an installation id; upgrade your agenfk CLI and try again.' });
      return;
    }
    {
      const denied = await assertMemberCanEnrollInstallation(ctx.db, orgId, userId, ident.installationId, role === 'admin');
      if (denied) { res.status(denied.status).json({ error: denied.error }); return; }
    }

    const nowIso = new Date().toISOString();
    await ctx.db.run('DELETE FROM enroll_grants WHERE expires_at < ?', [nowIso]);
    const code = randomBytes(32).toString('base64url');
    const codeHash = hashToken(code);
    await ctx.db.run(
      `INSERT INTO enroll_grants
        (code_hash, org_id, user_id, code_challenge, redirect_uri, installation_id, os_user, git_name, git_email, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        codeHash, orgId, userId, codeChallenge, redirectUri,
        ident.installationId, ident.osUser, ident.gitName, ident.gitEmail,
        isoPlus(ENROLL_GRANT_TTL_S),
      ],
    );

    const redirectUrl = `${redirectUri}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    res.json({
      ok: true,
      redirectUrl,
      expiresAt: isoPlus(policy.ttlDays * 86400),
      ttlDays: policy.ttlDays,
    });
  }));

  router.post('/enroll/exchange', enrollExchangeRateLimit, asyncRoute(async (req: Request, res: Response) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const codeVerifier = typeof req.body?.codeVerifier === 'string' ? req.body.codeVerifier.trim() : '';
    const redirectUri = validateLoopbackRedirectUri(req.body?.redirectUri);
    if (!code || !codeVerifier || !redirectUri) {
      res.status(400).json({ error: 'code, codeVerifier, and valid redirectUri are required' });
      return;
    }
    const codeHash = hashToken(code);
    const row = await ctx.db.get<{
      org_id: string;
      user_id: string;
      code_challenge: string;
      redirect_uri: string;
      installation_id: string;
      os_user: string | null;
      git_name: string | null;
      git_email: string | null;
      expires_at: string | Date;
      consumed_at: string | Date | null;
    }>(
      `SELECT org_id, user_id, code_challenge, redirect_uri, installation_id,
              os_user, git_name, git_email, expires_at, consumed_at
         FROM enroll_grants WHERE code_hash = ?`,
      [codeHash],
    );
    if (!row) { res.status(404).json({ error: 'Unknown enrollment code' }); return; }
    if (row.consumed_at) { res.status(410).json({ error: 'Enrollment code already used' }); return; }
    if (new Date(row.expires_at).getTime() < Date.now()) { res.status(410).json({ error: 'Enrollment code expired' }); return; }
    if (row.redirect_uri !== redirectUri || !verifyPkceS256(codeVerifier, row.code_challenge)) {
      res.status(400).json({ error: 'Invalid PKCE verifier or redirectUri' });
      return;
    }

    // Atomically claim the one-time grant (including expiry) before minting.
    const nowIso = new Date().toISOString();
    const claim = await ctx.db.run(
      'UPDATE enroll_grants SET consumed_at = ? WHERE code_hash = ? AND consumed_at IS NULL AND expires_at >= ?',
      [nowIso, codeHash, nowIso],
    );
    if (claim.changes === 0) { res.status(410).json({ error: 'Enrollment code already used or expired' }); return; }

    const user = await ctx.db.get<{ id: string; email: string; role: string; active: number; org_id: string }>(
      'SELECT id, email, role, active, org_id FROM users WHERE id = ?',
      [row.user_id],
    );
    if (!user || !Number(user.active) || user.org_id !== row.org_id) {
      res.status(403).json({ error: 'Member account is no longer active' });
      return;
    }
    const policy = await readSelfEnrollPolicy(ctx.db, row.org_id);
    if (user.role !== 'admin') {
      if (policy.joinMode !== 'auto') {
        res.status(403).json({ error: 'Self-enrollment is disabled' });
        return;
      }
    }
    if (row.installation_id) {
      const denied = await assertMemberCanEnrollInstallation(ctx.db, row.org_id, user.id, row.installation_id, user.role === 'admin');
      if (denied) { res.status(denied.status).json({ error: denied.error }); return; }
    }

    const expiresAt = isoPlus(policy.ttlDays * 86400);
    const bind = {
      installationId: row.installation_id,
      osUser: row.os_user,
      gitName: row.git_name,
      gitEmail: row.git_email,
      userId: user.id,
      expiresAt,
    };
    const label = `member:${user.email}`;
    let token: string;
    try {
      // Atomic key insert + installation upsert: if either fails, neither
      // commits and consumed_at can safely be reopened without leaving an
      // orphaned live key.
      token = await ctx.db.transaction(async () => {
        await upsertInstallation(ctx.db, row.org_id, {
          installationId: row.installation_id,
          osUser: row.os_user,
          gitName: row.git_name,
          gitEmail: row.git_email,
        });
        return issueApiKey(ctx.db, row.org_id, label, bind);
      });
    } catch (err) {
      try {
        await ctx.db.run('UPDATE enroll_grants SET consumed_at = NULL WHERE code_hash = ?', [codeHash]);
      } catch { /* best-effort rollback */ }
      throw err;
    }

    res.json({
      token,
      orgId: row.org_id,
      hubUrl: publicHubUrl(req),
      expiresAt,
      user: { email: user.email },
    });
  }));

  // ── Device-code flow ──────────────────────────────────────────────────────

  router.post('/device/start', deviceStartIpRateLimit, deviceStartPerInstallRateLimit, asyncRoute(async (req: Request, res: Response) => {
    const nowIso = new Date().toISOString();
    // Prune expired rows so the table self-cleans, then refuse if the pending
    // backlog is already saturated (cheap DoS guard). (bug 72f8da10.)
    await ctx.db.run('DELETE FROM device_codes WHERE expires_at < ?', [nowIso]);
    const pending = await ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM device_codes WHERE approved_at IS NULL AND expires_at > ?',
      [nowIso],
    );
    if (pending && Number(pending.n) >= MAX_PENDING_DEVICE_CODES) {
      res.status(429).json({ error: 'Too many pending device codes, try again later.' });
      return;
    }
    const deviceCode = randomBytes(32).toString('base64url');
    const code = await freshUserCode(ctx.db, 'device_codes');
    // Persist the caller's identity alongside the pending code, so the token can
    // be BOUND to the installation when it is issued at approve time. An unbound
    // key is never handed a fleet directive, which made device-onboarded installs
    // permanently invisible to upgrades and repoints. (BUG 159360db.)
    const ident = sanitiseIdentity((req.body as any)?.installation);
    await ctx.db.run(
      `INSERT INTO device_codes (device_code, user_code, expires_at, installation_id, os_user, git_name, git_email)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [deviceCode, code, isoPlus(DEVICE_CODE_TTL_S),
       ident.installationId, ident.osUser, ident.gitName, ident.gitEmail],
    );
    res.json({
      deviceCode,
      userCode: code,
      verificationUri: `${publicHubUrl(req)}/connect?code=${code}`,
      expiresIn: DEVICE_CODE_TTL_S,
      interval: DEVICE_POLL_INTERVAL_S,
    });
  }));

  router.post('/device/poll', asyncRoute(async (req: Request, res: Response) => {
    const { deviceCode } = req.body ?? {};
    if (typeof deviceCode !== 'string' || !deviceCode) { res.status(400).json({ error: 'deviceCode required' }); return; }
    const row = await ctx.db.get<{
      user_code: string; org_id: string | null; approved_by: string | null; consumed_at: unknown; approved_at: unknown;
      expires_at: string | Date; installation_id: string | null; os_user: string | null; git_name: string | null; git_email: string | null;
    }>(
      `SELECT user_code, org_id, approved_by, consumed_at, approved_at, expires_at, installation_id, os_user, git_name, git_email
         FROM device_codes WHERE device_code = ?`,
      [deviceCode],
    );
    if (!row) { res.status(404).json({ error: 'unknown device code' }); return; }
    if (row.consumed_at) { res.status(410).json({ error: 'token already retrieved' }); return; }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      res.json({ status: 'expired' });
      return;
    }
    if (!row.approved_at || !row.org_id) {
      res.json({ status: 'pending' });
      return;
    }
    // Approved by a hub process from before approved_by existed, which kept the
    // token in its own memory: only that process can hand it over.
    if (!row.approved_by) { res.status(410).json({ error: 'token already retrieved' }); return; }
    const orgId = row.org_id, approverId = row.approved_by;

    // The key is minted by the one poll that claims the approval, as for the admin
    // CLI below: any hub process can answer, and no plaintext waits anywhere.
    const claim = await ctx.db.run(
      'UPDATE device_codes SET consumed_at = ? WHERE device_code = ? AND consumed_at IS NULL',
      [new Date().toISOString(), deviceCode],
    );
    if (claim.changes === 0) { res.status(410).json({ error: 'token already retrieved' }); return; }

    let issued: { token: string; expiresAt?: string } | { status: number; error: string };
    try {
      issued = await issueDeviceKey(ctx.db, orgId, approverId, row);
    } catch (err) {
      // Nothing was issued: hand the approval back, so the next poll collects it.
      try { await ctx.db.run('UPDATE device_codes SET consumed_at = NULL WHERE device_code = ?', [deviceCode]); }
      catch { /* the CLI has to start again */ }
      throw err;
    }
    if ('error' in issued) { res.status(issued.status).json({ error: issued.error }); return; }
    res.json({
      status: 'approved',
      token: issued.token,
      orgId,
      hubUrl: publicHubUrl(req),
      ...(issued.expiresAt ? { expiresAt: issued.expiresAt } : {}),
    });
  }));

  // Admins can always approve any device code (legacy or bound). When automatic
  // join is enabled (Phase 2, INFRA-463), any active signed-in member can also
  // approve a device code for their own machine — strictly requiring an
  // installation id, enforcing installation ownership, binding the key to
  // (installation, member), and capping its lifetime to self_enroll_ttl_days.
  // When join_mode is 'off', non-admins stay refused with 403 (CGLAB-75).
  router.post('/device/approve', sessionGuard, enrollMemberRateLimit, enrollOrgRateLimit, asyncRoute(async (req: Request, res: Response) => {
    const userCodeIn = String(req.body?.userCode ?? '').trim().toUpperCase();
    if (!userCodeIn) { res.status(400).json({ error: 'userCode required' }); return; }
    const { orgId, userId, role } = req.session!;
    const isAdmin = role === 'admin';
    const policy = isAdmin ? null : await readSelfEnrollPolicy(ctx.db, orgId);
    if (!isAdmin && policy!.joinMode !== 'auto') {
      res.status(403).json({ error: 'Admin role required' });
      return;
    }
    const row = await ctx.db.get<{
      device_code: string; expires_at: string; approved_at: string | null;
      installation_id: string | null; os_user: string | null; git_name: string | null; git_email: string | null;
    }>(
      `SELECT device_code, expires_at, approved_at, installation_id, os_user, git_name, git_email
         FROM device_codes WHERE user_code = ?`,
      [userCodeIn],
    );
    if (!row) { res.status(404).json({ error: 'unknown user code' }); return; }
    if (new Date(row.expires_at).getTime() < Date.now()) { res.status(410).json({ error: 'code expired' }); return; }
    if (row.approved_at) { res.status(409).json({ error: 'code already approved' }); return; }

    if (!isAdmin && !row.installation_id) {
      res.status(400).json({ error: 'Self-enrollment requires an installation id; upgrade your agenfk CLI and try again.' });
      return;
    }
    // The admin approval issues a key that is not member-bound, which is how an admin adopts a
    // machine that moved from another org (see the CGLAB-75 note in events.ts),
    // so only a member's self-approval goes through the ownership check.
    if (row.installation_id && !isAdmin) {
      const denied = await assertMemberCanEnrollInstallation(ctx.db, orgId, userId, row.installation_id, isAdmin);
      if (denied) { res.status(denied.status).json({ error: denied.error }); return; }
      // Someone else's approval of this machine that is still to be collected owns it already.
      const waiting = await ctx.db.get(
        'SELECT 1 AS x FROM device_codes WHERE installation_id = ? AND approved_by IS NOT NULL AND approved_by <> ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1',
        [row.installation_id, userId, new Date().toISOString()],
      );
      if (waiting) { res.status(403).json({ error: 'This installation is already enrolled by another account or an admin; ask an admin.' }); return; }
    }

    // Records who approved; the poll that collects it mints the key. The condition
    // makes two approvals at once a single winner.
    const approved = await ctx.db.run(
      "UPDATE device_codes SET org_id = ?, approved_by = ?, approved_at = datetime('now') WHERE device_code = ? AND approved_at IS NULL",
      [orgId, userId, row.device_code],
    );
    if (approved.changes === 0) { res.status(409).json({ error: 'code already approved' }); return; }

    res.json({
      ok: true,
      orgId,
      ...(policy ? { expiresAt: isoPlus(policy.ttlDays * 86400) } : {}),
      // Approving a bare code tells an admin nothing about what they let in.
      installation: {
        installationId: row.installation_id,
        osUser: row.os_user,
        gitName: row.git_name,
        gitEmail: row.git_email,
      },
    });
  }));

  // ── Admin CLI sign-in (CGLAB-702) ─────────────────────────────────────────
  //
  // The same shape as the installation flow above, for a different credential:
  // `agenfk hub admin login` starts a code, a signed-in admin approves it on
  // /connect?kind=admin, and the CLI collects a 12-hour admin bearer token for
  // THAT admin. Its own table, so neither kind of code redeems as the other.
  //
  // Approval only records WHO approved. The token is minted by the one poll
  // that claims the approved grant, so no plaintext is held between the two
  // requests: any hub process can answer the poll, a restart loses nothing,
  // and a poll can never see "approved" without a token to hand over.

  router.post('/admin-device/start', adminDeviceStartRateLimit, asyncRoute(async (req: Request, res: Response) => {
    const nowIso = new Date().toISOString();
    await ctx.db.run('DELETE FROM admin_device_codes WHERE expires_at < ?', [nowIso]);
    const pending = await ctx.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM admin_device_codes WHERE approved_at IS NULL AND expires_at > ?', [nowIso],
    );
    if (pending && Number(pending.n) >= MAX_PENDING_DEVICE_CODES) {
      res.status(429).json({ error: 'Too many pending device codes, try again later.' });
      return;
    }
    const deviceCode = randomBytes(32).toString('base64url');
    const code = await freshUserCode(ctx.db, 'admin_device_codes');
    await ctx.db.run(
      'INSERT INTO admin_device_codes (device_code, user_code, expires_at, created_at) VALUES (?, ?, ?, ?)',
      [deviceCode, code, isoPlus(DEVICE_CODE_TTL_S), nowIso],
    );
    res.json({
      deviceCode,
      userCode: code,
      verificationUri: `${publicHubUrl(req)}/connect?code=${code}&kind=admin`,
      expiresIn: DEVICE_CODE_TTL_S,
      interval: DEVICE_POLL_INTERVAL_S,
    });
  }));

  router.post('/admin-device/approve', adminGuard, asyncRoute(async (req: Request, res: Response) => {
    // A CLI session may not approve the next one: approval is a person at the
    // board, so a token cannot renew itself past its 12 hours.
    if (req.session!.via === 'cli') {
      res.status(403).json({ error: 'Approve admin CLI sign-ins from the board, signed in as yourself.' });
      return;
    }
    const userCodeIn = String(req.body?.userCode ?? '').trim().toUpperCase();
    if (!userCodeIn) { res.status(400).json({ error: 'userCode required' }); return; }
    const row = await ctx.db.get<{ device_code: string; expires_at: string | Date; approved_at: unknown }>(
      'SELECT device_code, expires_at, approved_at FROM admin_device_codes WHERE user_code = ?', [userCodeIn],
    );
    if (!row) { res.status(404).json({ error: 'unknown user code' }); return; }
    if (new Date(row.expires_at).getTime() < Date.now()) { res.status(410).json({ error: 'code expired' }); return; }
    if (row.approved_at) { res.status(409).json({ error: 'code already approved' }); return; }
    const { orgId, userId } = req.session!;
    // One statement sets all three, so a poll sees the grant whole or not at all;
    // the condition makes concurrent approvals a single winner.
    const claimed = await ctx.db.run(
      'UPDATE admin_device_codes SET approved_at = ?, org_id = ?, user_id = ? WHERE device_code = ? AND approved_at IS NULL',
      [new Date().toISOString(), orgId, userId, row.device_code],
    );
    if (claimed.changes === 0) { res.status(409).json({ error: 'code already approved' }); return; }
    res.json({ ok: true, orgId });
  }));

  router.post('/admin-device/poll', asyncRoute(async (req: Request, res: Response) => {
    const { deviceCode } = req.body ?? {};
    if (typeof deviceCode !== 'string' || !deviceCode) { res.status(400).json({ error: 'deviceCode required' }); return; }
    const row = await ctx.db.get<{ org_id: string | null; user_id: string | null; approved_at: unknown; consumed_at: unknown; expires_at: string | Date }>(
      'SELECT org_id, user_id, approved_at, consumed_at, expires_at FROM admin_device_codes WHERE device_code = ?', [deviceCode],
    );
    if (!row) { res.status(404).json({ error: 'unknown device code' }); return; }
    if (row.consumed_at) { res.status(410).json({ error: 'token already retrieved' }); return; }
    if (new Date(row.expires_at).getTime() < Date.now()) { res.json({ status: 'expired' }); return; }
    if (!row.approved_at || !row.org_id || !row.user_id) { res.json({ status: 'pending' }); return; }
    const orgId = row.org_id, userId = row.user_id;

    // The conditional UPDATE is the claim: exactly one poll gets changes = 1.
    // Not a db.transaction: the SQLite adapter runs every transaction on one
    // connection, and two polls interleaving their BEGINs would fail the second
    // with a 500 instead of the 410 it is owed.
    const claim = await ctx.db.run(
      'UPDATE admin_device_codes SET consumed_at = ? WHERE device_code = ? AND consumed_at IS NULL',
      [new Date().toISOString(), deviceCode],
    );
    const outcome = claim.changes === 0 ? { kind: 'taken' as const } : await (async () => {
      try {
        // The approver as they are NOW: demoted or deactivated since approving gets nothing.
        const user = await ctx.db.get<{ email: string; role: string; active: number; org_id: string }>(
          'SELECT email, role, active, org_id FROM users WHERE id = ?', [userId],
        );
        if (!user || !Number(user.active) || user.org_id !== orgId || user.role !== 'admin') return { kind: 'refused' as const };
        const issued = await issueAdminCliToken(ctx.db, orgId, userId, deviceCode);
        return { kind: 'issued' as const, issued, user };
      } catch (err) {
        // Minting failed after the claim: hand the grant back, so the CLI's
        // next poll can still collect it. Safe even if the insert did land: the
        // token's UNIQUE grant_code refuses a second token for this grant.
        try {
          await ctx.db.run('UPDATE admin_device_codes SET consumed_at = NULL WHERE device_code = ?', [deviceCode]);
        } catch (undoErr) {
          console.error(`[HUB] Admin CLI sign-in: could not reopen a grant after a failed issue; the CLI must sign in again: ${(undoErr as Error).message}`);
        }
        throw err;
      }
    })();
    if (outcome.kind === 'taken') { res.status(410).json({ error: 'token already retrieved' }); return; }
    if (outcome.kind === 'refused') { res.status(403).json({ error: 'The approving user is no longer an active admin.' }); return; }
    res.json({
      status: 'approved',
      token: outcome.issued.token,
      expiresAt: outcome.issued.expiresAt,
      orgId,
      user: { email: outcome.user.email, role: outcome.user.role },
      hubUrl: publicHubUrl(req),
    });
  }));

  // ── Magic-link invite ─────────────────────────────────────────────────────

  router.post('/invite/create', adminGuard, (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const nonce = randomBytes(18).toString('base64url');
    const exp = Date.now() + INVITE_TTL_MS;
    const inviteToken = signInviteToken({ orgId, nonce, exp, kind: 'installation' }, ctx.config.secretKey);
    const hubUrl = publicHubUrl(req);
    res.json({
      inviteToken,
      hubUrl,
      // Embed the hub URL so receivers don't need AGENFK_HUB_URL or prior config.
      joinCommand: `agenfk hub join ${hubUrl} ${inviteToken}`,
      expiresAt: new Date(exp).toISOString(),
    });
  });

  router.post('/invite/redeem', inviteRedeemRateLimit, async (req: Request, res: Response, next: NextFunction) => {
    try {
    const inviteToken = String(req.body?.inviteToken ?? '');
    if (!inviteToken) { res.status(400).json({ error: 'inviteToken required' }); return; }
    if (inviteToken.length > MAX_INVITE_TOKEN_LEN) { res.status(400).json({ error: 'invalid invite token' }); return; }
    const parsed = verifyInviteToken(inviteToken, ctx.config.secretKey, 'installation');
    if (!parsed) { res.status(400).json({ error: 'invalid invite token' }); return; }
    if (parsed.exp < Date.now()) { res.status(400).json({ error: 'invite token expired' }); return; }
    // Bind the issued token to the redeeming installation when the CLI
    // supplied one, so admins can see who's behind the key and revoke it
    // surgically. Each field is sanitised to a string-or-null.
    const bind = sanitiseIdentity(req.body?.installation);
    // Most identifying field available, so admins can tell tokens apart at a
    // glance. Note this is a SNAPSHOT: it is never refreshed, so fleet views
    // prefer the live installations row over it (task 8b857d4f).
    const label = bind.gitEmail ?? bind.osUser ?? bind.installationId
      ? identityLabel('invite', bind, bind.installationId ?? '')
      : 'invite';

    // Burn the nonce inside the same transaction that mints the key, and burn
    // it FIRST: minting before the insert let two concurrent redeems of one
    // invite hand out two api_keys, with the loser's constraint error landing
    // after the key had already been returned.
    const token = await ctx.db.transaction(async () => {
      if (!await burnInviteNonce(ctx.db, parsed.nonce, parsed.orgId)) return null;
      const issued = await issueApiKey(ctx.db, parsed.orgId, label, bind);
      if (bind.installationId) await upsertInstallation(ctx.db, parsed.orgId, { ...bind, installationId: bind.installationId });
      return issued;
    });
    if (!token) { res.status(400).json({ error: 'invite token already used' }); return; }
    res.json({ token, orgId: parsed.orgId, hubUrl: publicHubUrl(req) });
    } catch (err) {
      // Forwarded explicitly, so a DB failure answers rather than hangs on any
      // express version (express 4 did not forward a rejected promise).
      next(err);
    }
  });

  return router;
}
