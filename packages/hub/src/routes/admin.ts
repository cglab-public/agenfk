import { Router, Request, Response } from 'express';
import { HubServerContext, HUB_VERSION } from '../server.js';
import { requireAdmin } from '../auth/session.js';
import { issueApiKey } from '../auth/apiKey.js';
import { revokeAdminCliToken } from '../auth/adminCliToken.js';
import { checkEmailAllowlist, checkHostedDomain, parseStoredList } from '../auth/oauth.js';
import { ENTRA_ALIAS_REFUSAL, ENTRA_TENANT_GUID, isEntraTenantAlias } from '../auth/entra.js';
import { encryptSecret } from '../crypto.js';
import { createPasswordUser, hashPassword } from '../auth/password.js';
import { randomUUID } from 'crypto';
import { DEFAULT_FLOW, describeFlowContract, mergeStepContracts, registryInstallSteps, flowChecksErrors } from '@agenfk/core';
import { getAgenfkReleases, resetAgenfkReleaseCache } from '../services/githubReleases.js';
import { compareSemver } from '../util/semver.js';
import { isOnboardingKeyLabel } from '../util/keyLabel.js';
import { eligibleInstallations } from '../services/fleetUpgrade.js';
import { invalidFlowDefinition } from '../services/flowDefinition.js';
import { sanitizeRemoteUrl } from '../util/remoteUrl.js';
import { recomputeRollups } from '../rollup.js';
import { loadModelMeta, isLicenseClass, isHarnessName } from '../util/modelMeta.js';
import { liveIdentityBlockers, blockersFor } from '../util/mergeLiveness.js';
import { loadAliasMap, resolveAliasKey, canonicaliseSourceKey } from '../util/userKeyAlias.js';
import { rateLimit, sessionUserKey } from '../util/rateLimit.js';
import { mintChildHubInvite } from './federation.js';
import { parentUrlFromInviteToken, inviteExpiryFromToken } from '../auth/inviteToken.js';
import { toChildHubDto, validChildHubName, isoOrNull, MAX_CHILD_HUB_NAME_LEN } from '../util/childHubRow.js';
import {
  readParentBinding, writeParentBinding, clearParentBinding, assertHttpUrl,
  releaseRequestedFlag, setReleaseRequestedFlag, readBindingStateUnverified,
} from '../services/federation/parentBinding.js';
import { outboxDepth } from '../services/federation/federationSync.js';
import { releaseParentFlows } from '../services/federation/parentFlows.js';
import {
  IDENTITY_FIELDS, IDENTITY_COLUMNS, IDENTITY_SELECT, asFieldCoding, codingFromWire, effectiveIdentityCoding, settingFromRow,
  type IdentityField, type FieldCoding,
} from '../services/federation/identityCoding.js';
import { httpFederationClient, type FederationClient } from '../services/federation/federationClient.js';
import { publicHubUrl, requestOrigin } from '../util/publicUrl.js';
import { loadModelMappings } from '../util/modelMapping.js';
import { asyncRoute } from '../util/asyncRoute.js';
import {
  PUBLIC_REGISTRY_REPO,
  getRegistryConfig,
  resolveRegistrySource,
  registryToken,
  saveRegistryConfig,
  isValidRegistryBranch,
  isValidRegistrySlug,
  probeWriteAccess,
  copyCommunityFlows,
  ghHeaders,
  listRegistryFiles,
} from '../services/flowRegistry.js';
import { listRegistryPulls } from '../services/registryPulls.js';
import { purgeRevokedJiraConnections } from '../services/jira.js';
import { entraAssertionEnabled, entraExchangeStatus } from '../auth/entraAssertion.js';

/**
 * Hosts a repoint campaign may never target. Every installation in the org
 * fetches the target with its live bearer token, so an internal address turns a
 * campaign into a token-harvest and a host-enumeration probe run from every
 * developer machine. Syntactic only — a public name resolving inward still gets
 * through, so this complements network policy rather than replacing it.
 */
function isPrivateHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  if (h.endsWith('.internal') || h.endsWith('.local')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 127 || a === 0 || a === 10) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

interface AuthConfigRow {
  org_id: string;
  password_enabled: number;
  google_enabled: number;
  google_client_id: string | null;
  google_client_secret_enc: string | null;
  entra_enabled: number;
  entra_tenant_id: string | null;
  entra_client_id: string | null;
  entra_client_secret_enc: string | null;
  email_allowlist: string | null;
  google_hosted_domains: string | null;
  join_mode: string;
  entra_required_role: string | null;
  self_enroll_ttl_days?: number | null;
}

export const JOIN_MODES = ['off', 'auto'] as const;
const MIN_SELF_ENROLL_TTL_DAYS = 1;
const MAX_SELF_ENROLL_TTL_DAYS = 365;
const DEFAULT_SELF_ENROLL_TTL_DAYS = 30;
/** An Entra app role value as the manifest allows it: no whitespace. */
const APP_ROLE_VALUE = /^[^\s]{1,120}$/;

function publicAuthConfig(row: AuthConfigRow) {
  return {
    passwordEnabled: !!row.password_enabled,
    googleEnabled: !!row.google_enabled,
    google: {
      clientId: row.google_client_id ?? '',
      clientSecretSet: !!row.google_client_secret_enc,
      hostedDomains: parseStoredList(row.google_hosted_domains) ?? [],
      // Sign-in denies everyone while a list is unreadable; the page must say
      // so rather than show an empty list an admin could save as "anyone".
      hostedDomainsUnreadable: parseStoredList(row.google_hosted_domains) === null,
    },
    entraEnabled: !!row.entra_enabled,
    entra: {
      tenantId: row.entra_tenant_id ?? '',
      clientId: row.entra_client_id ?? '',
      clientSecretSet: !!row.entra_client_secret_enc,
      requiredRole: row.entra_required_role ?? null,
      // Set by the operator (AGENFK_HUB_ENTRA_ASSERTION), not by this form.
      assertionEnabled: entraAssertionEnabled(),
      lastExchange: entraExchangeStatus(),
    },
    joinMode: row.join_mode,
    selfEnrollTtlDays: Number(row.self_enroll_ttl_days ?? DEFAULT_SELF_ENROLL_TTL_DAYS),
    emailAllowlist: parseStoredList(row.email_allowlist) ?? [],
    emailAllowlistUnreadable: parseStoredList(row.email_allowlist) === null,
  };
}

interface SignInAdmin { id?: string; email: string; password_hash: string | null; provider: string }

/**
 * Whether at least one of `admins` (the org's active admins) could still sign
 * in under this config, judged the way the sign-in routes judge it: password
 * login needs a password account and ignores the allowlist (/auth/login), and
 * Google/Entra need the provider on with everything its callback needs, plus
 * an email the allowlist lets through (auth/google.ts, auth/entra.ts). A
 * method being "on" is not enough; somebody has to be able to use it.
 *
 * A provider counts only for an admin it can still sign in: one whose row is
 * not yet bound (provider 'password') or is bound to that provider, since a
 * bound row is never rebound to another identity (auth/oauth.ts).
 *
 * Approximations, because the callbacks judge what the identity provider
 * returns and this judges the stored row: the allowlist is checked against
 * users.email, and the Workspace domains against that email's domain, which
 * is the account's hd claim for its primary domain. They differ only for an
 * admin who signs in under another address, or a Workspace secondary domain.
 */
export function adminCanStillSignIn(cfg: AuthConfigRow, admins: SignInAdmin[]): boolean {
  const byPassword = !!cfg.password_enabled && admins.some(a => a.provider === 'password' && !!a.password_hash);
  if (byPassword) return true;
  const google = !!cfg.google_enabled && !!cfg.google_client_id?.trim() && !!cfg.google_client_secret_enc;
  const entra = !!cfg.entra_enabled && !!cfg.entra_tenant_id?.trim() && !isEntraTenantAlias(cfg.entra_tenant_id ?? '')
    && !!cfg.entra_client_id?.trim() && (!!cfg.entra_client_secret_enc || entraAssertionEnabled());
  const unbound = (a: SignInAdmin) => a.provider === 'password';
  const allowed = (a: SignInAdmin) => checkEmailAllowlist(a.email, cfg.email_allowlist).allowed;
  const inWorkspace = (a: SignInAdmin) => checkHostedDomain(a.email.split('@').pop(), cfg.google_hosted_domains ?? null).allowed;
  return admins.some(a => allowed(a) && (
    (google && (unbound(a) || a.provider === 'google') && inWorkspace(a))
    || (entra && (unbound(a) || a.provider === 'entra'))
  ));
}

/** A bare domain as a Workspace or allowlist entry names it: acme.com, eu.acme.com. */
const BARE_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const bareDomain = (v: string): string | null => (BARE_DOMAIN.test(v.toLowerCase()) ? v.toLowerCase() : null);

/**
 * A list field of PUT /auth-config, trimmed, or the reason it is refused.
 * Stored lists are trusted at sign-in only as arrays of strings, so anything
 * else is refused here rather than saved and then denied for everyone.
 */
function cleanList(value: unknown, field: string, each?: (v: string) => string | null): { list: string[] } | { error: string } {
  if (!Array.isArray(value)) return { error: `${field} must be a list` };
  const list: string[] = [];
  for (const v of value) {
    if (typeof v !== 'string' || !v.trim()) return { error: `${field} entries must be non-empty text` };
    const cleaned = each ? each(v.trim()) : v.trim();
    if (cleaned === null) return { error: `${field}: "${v.trim()}" is not a bare domain such as acme.com` };
    list.push(cleaned);
  }
  return { list };
}

/** The org's active admins, as the sign-in checks need them. Exported for tests that hold this read. */
export const ACTIVE_ADMINS_SQL = "SELECT id, email, password_hash, provider FROM users WHERE org_id = ? AND role = 'admin' AND active = 1";

/** Why no admin could sign in under this config, for the refusal; null when one can. */
export function signInLockoutReason(cfg: AuthConfigRow, admins: SignInAdmin[]): string | null {
  if (adminCanStillSignIn(cfg, admins)) return null;
  if (cfg.password_enabled && !admins.some(a => a.provider === 'password' && !!a.password_hash)) {
    return 'This would leave no admin able to sign in: no admin has an email + password account any more '
      + '(signing in with Google or Entra once moves an account to it), and no single sign-on provider is set up '
      + 'with an allowlist and Workspace domains that let an admin in.';
  }
  return 'This would leave no admin able to sign in: keep email + password on, or finish setting up '
    + 'Google or Microsoft Entra (client ID, secret and, for Entra, the tenant) with an allowlist '
    + 'and Workspace domains that still let an admin in.';
}

/**
 * A WHERE fragment that holds unless the row is the org's last active admin.
 * Binds two parameters: the org id, then the row's id.
 */
const NOT_LAST_ACTIVE_ADMIN = `NOT (role = 'admin' AND active = 1 AND (
  SELECT COUNT(*) FROM users others
  WHERE others.org_id = ? AND others.role = 'admin' AND others.active = 1 AND others.id <> ?
) = 0)`;
const LAST_ADMIN_ERROR = 'This is the last active admin; make someone else an admin first.';

export function adminRouter(ctx: HubServerContext): Router {
  const router = Router();

  // Admin routes are session-guarded, but several mutate state or run wide
  // queries, so bound them too rather than relying on the guard alone.
  // Keyed by the signed-in user, not the address: the hub is reached through
  // shared corporate egress, and an IP bucket would be an office-wide cap.
  router.use(rateLimit({ windowMs: 60 * 1000, max: 300, keyFn: sessionUserKey(ctx.config.sessionSecret, ctx.db), message: 'Too many requests, slow down.' }));
  const guard = requireAdmin(ctx.config.sessionSecret, ctx.db);

  const activeAdmins = (orgId: string) => ctx.db.all<SignInAdmin>(ACTIVE_ADMINS_SQL, [orgId]);
  /**
   * Whether taking `userId`'s admin access away leaves no admin who can sign
   * in. Counting active admins is not enough: an admin outside the allowlist,
   * or without a password account once password is off, still counts but can
   * never sign in again once their session ends. Judged as "makes it worse",
   * like the sign-in config guard: an org already in that state is not blocked.
   */
  const removalStrandsSignIn = (orgId: string, userId: string): Promise<boolean> => changeStrandsSignIn(orgId, userId, null);
  /** The same judgement for a change to `userId`'s row: `next` is what it becomes, null when it stops being an admin. */
  const changeStrandsSignIn = async (
    orgId: string, userId: string, next: Pick<SignInAdmin, 'provider' | 'password_hash'> | null,
  ): Promise<boolean> => {
    const cfg = await ctx.db.get<AuthConfigRow>('SELECT * FROM auth_config WHERE org_id = ?', [orgId]);
    if (!cfg) return false;
    const admins = await activeAdmins(orgId);
    if (!admins.some(a => a.id === userId)) return false;
    const after = admins.flatMap(a => (a.id !== userId ? [a] : next ? [{ ...a, ...next }] : []));
    return adminCanStillSignIn(cfg, admins) && !adminCanStillSignIn(cfg, after);
  };
  const STRANDS_SIGN_IN = 'This would leave no admin able to sign in: the admins left are outside the allowlist or '
    + 'have no way to sign in that is switched on. Fix the sign-in settings first.';

  // ── Auth config ──────────────────────────────────────────────────────────
  router.get('/auth-config', guard, asyncRoute(async (req: Request, res: Response) => {
    const row = await ctx.db.get<AuthConfigRow>('SELECT * FROM auth_config WHERE org_id = ?', [req.session!.orgId]);
    if (!row) return res.status(404).json({ error: 'auth_config row missing for org' });
    res.json(publicAuthConfig(row));
  }));

  router.put('/auth-config', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const b = req.body ?? {};
    const current = await ctx.db.get<AuthConfigRow>('SELECT * FROM auth_config WHERE org_id = ?', [orgId]);
    if (!current) return res.status(404).json({ error: 'auth_config row missing for org' });
    const next: AuthConfigRow = { ...current };
    const updates: string[] = [];
    const params: any[] = [];
    const setField = (col: keyof AuthConfigRow, val: any) => { updates.push(`${col} = ?`); params.push(val); (next as any)[col] = val; };

    if (b.passwordEnabled !== undefined) setField('password_enabled', b.passwordEnabled ? 1 : 0);
    if (b.googleEnabled !== undefined) setField('google_enabled', b.googleEnabled ? 1 : 0);
    if (b.google?.clientId !== undefined) setField('google_client_id', b.google.clientId || null);
    if (typeof b.google?.clientSecret === 'string' && b.google.clientSecret) {
      setField('google_client_secret_enc', encryptSecret(b.google.clientSecret, ctx.config.secretKey));
    }
    if (b.entraEnabled !== undefined) setField('entra_enabled', b.entraEnabled ? 1 : 0);
    if (b.google?.hostedDomains !== undefined) {
      const domains = cleanList(b.google.hostedDomains, 'Workspace domains', bareDomain);
      if ('error' in domains) return res.status(400).json({ error: domains.error });
      setField('google_hosted_domains', JSON.stringify(domains.list));
    }
    if (b.entra?.tenantId === null) setField('entra_tenant_id', null);
    else if (b.entra?.tenantId !== undefined) {
      if (typeof b.entra.tenantId !== 'string') return res.status(400).json({ error: 'The Entra tenant must be text' });
      const tenant = b.entra.tenantId.trim();
      if (tenant && isEntraTenantAlias(tenant)) return res.status(400).json({ error: ENTRA_ALIAS_REFUSAL });
      // Entra discovery takes the tenant by id or by one of its verified
      // domains (contoso.onmicrosoft.com); both name a single tenant.
      const stored = !tenant ? null : ENTRA_TENANT_GUID.test(tenant) ? tenant : bareDomain(tenant);
      if (tenant && !stored) {
        return res.status(400).json({ error: 'The Entra tenant must be the Directory (tenant) ID, a GUID such as 0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0, or a verified domain of the tenant' });
      }
      setField('entra_tenant_id', stored);
    }
    if (b.entra?.clientId !== undefined) setField('entra_client_id', b.entra.clientId || null);
    if (typeof b.entra?.clientSecret === 'string' && b.entra.clientSecret) {
      setField('entra_client_secret_enc', encryptSecret(b.entra.clientSecret, ctx.config.secretKey));
    }
    if (b.emailAllowlist !== undefined) {
      const allowlist = cleanList(b.emailAllowlist, 'Email allowlist');
      if ('error' in allowlist) return res.status(400).json({ error: allowlist.error });
      setField('email_allowlist', JSON.stringify(allowlist.list));
    }
    if (b.joinMode !== undefined) {
      if (!(JOIN_MODES as readonly unknown[]).includes(b.joinMode)) {
        return res.status(400).json({ error: `The join mode must be one of: ${JOIN_MODES.join(', ')}` });
      }
      setField('join_mode', b.joinMode);
    }
    if (b.entra?.requiredRole !== undefined) {
      const role = typeof b.entra.requiredRole === 'string' ? b.entra.requiredRole.trim() : b.entra.requiredRole;
      if (role !== null && role !== '' && (typeof role !== 'string' || !APP_ROLE_VALUE.test(role))) {
        return res.status(400).json({ error: 'The required app role must be the role\'s value as the Entra app defines it, with no spaces' });
      }
      setField('entra_required_role', role || null);
    }
    if (b.selfEnrollTtlDays !== undefined) {
      const days = Number(b.selfEnrollTtlDays);
      if (!Number.isInteger(days) || days < MIN_SELF_ENROLL_TTL_DAYS || days > MAX_SELF_ENROLL_TTL_DAYS) {
        return res.status(400).json({ error: `Re-sign-in window must be a whole number of days between ${MIN_SELF_ENROLL_TTL_DAYS} and ${MAX_SELF_ENROLL_TTL_DAYS}` });
      }
      setField('self_enroll_ttl_days', days);
    }

    if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' });
    // The app role is what keeps automatic join closed when the enterprise
    // app's assignment requirement is switched off by mistake.
    if (next.join_mode === 'auto' && next.entra_enabled && !next.entra_required_role) {
      return res.status(400).json({ error: 'Automatic join with Microsoft Entra needs the app role a token must carry; set it under Microsoft Entra' });
    }
    // Saving a config nobody can sign in with locks the whole org out, the
    // admin making the change included.
    const admins = await activeAdmins(orgId);
    // Refuse only a save that makes things worse: a config already stored in a
    // state no admin can sign in under (saved before this guard existed) must
    // still accept a step towards fixing it.
    if (adminCanStillSignIn(current, admins)) {
      const reason = signInLockoutReason(next, admins);
      if (reason) return res.status(400).json({ error: reason });
    }
    params.push(orgId);
    await ctx.db.run(`UPDATE auth_config SET ${updates.join(', ')} WHERE org_id = ?`, params);
    const row = await ctx.db.get<AuthConfigRow>('SELECT * FROM auth_config WHERE org_id = ?', [orgId]);
    if (!row) return res.status(404).json({ error: 'auth_config row missing for org' });
    res.json(publicAuthConfig(row));
  }));

  // ── Admin CLI sessions (CGLAB-702) ──────────────────────────────────────
  // Live admin CLI tokens of this org, so an admin can end one (a lost laptop)
  // without waiting out its 12 hours. Never the hash: an id is enough to revoke.
  router.get('/cli-sessions', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<any>(
      `SELECT t.id, t.user_id, t.created_at, t.expires_at, u.email
         FROM admin_cli_tokens t LEFT JOIN users u ON u.id = t.user_id
        WHERE t.org_id = ? AND t.revoked_at IS NULL
        ORDER BY t.created_at DESC`,
      [req.session!.orgId],
    );
    const now = Date.now();
    const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
    res.json(rows
      .filter(r => new Date(r.expires_at).getTime() > now)
      .map(r => ({
        id: r.id,
        userId: r.user_id,
        userEmail: r.email ?? null,
        createdAt: iso(r.created_at),
        expiresAt: iso(r.expires_at),
        current: req.session!.cliTokenId === r.id,
      })));
  }));

  router.delete('/cli-sessions/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    const ok = await revokeAdminCliToken(ctx.db, req.session!.orgId, String(req.params.id));
    if (!ok) { res.status(404).json({ error: 'No live admin CLI session with that id' }); return; }
    res.json({ ok: true });
  }));

  // ── API keys (installation tokens) ───────────────────────────────────────
  router.get('/api-keys', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<any>(
      `SELECT k.token_hash, k.label, k.created_at, k.revoked_at, k.installation_id,
              k.os_user, k.git_name, k.git_email, k.user_id, k.expires_at,
              u.email AS member_email
         FROM api_keys k
         LEFT JOIN users u ON u.id = k.user_id
        WHERE k.org_id = ?
        ORDER BY k.created_at DESC`,
      [req.session!.orgId],
    );
    const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
    res.json(rows.map(r => ({
      tokenHashPreview: r.token_hash.slice(0, 8),
      label: r.label,
      createdAt: r.created_at,
      revokedAt: r.revoked_at,
      installationId: r.installation_id ?? null,
      osUser: r.os_user ?? null,
      gitName: r.git_name ?? null,
      gitEmail: r.git_email ?? null,
      userId: r.user_id ?? null,
      memberEmail: r.member_email ?? null,
      expiresAt: iso(r.expires_at),
    })));
  }));

  router.post('/api-keys', guard, asyncRoute(async (req: Request, res: Response) => {
    const label = typeof req.body?.label === 'string' ? req.body.label : null;
    // Reserved: `invite:` / `device:` / bare `invite` mark a key the onboarding
    // flows minted for ONE machine, and that label is what lets ingest bind an
    // unbound key to the machine reporting through it. Letting a caller type it
    // here would let a shared key inherit a single-machine binding — the machine
    // that reported first would win and every other machine on that key would be
    // refused as foreign_installation. The label has to stay hub-written for the
    // binding rule to mean anything (util/keyLabel.ts).
    if (isOnboardingKeyLabel(label)) {
      return res.status(400).json({
        error: 'label must not start with invite:/device: — those prefixes are reserved for the '
          + 'onboarding flows, which bind the key to one machine. Onboard with `agenfk hub join` instead.',
      });
    }
    const token = await issueApiKey(ctx.db, req.session!.orgId, label ?? undefined);
    // This route cannot bind an installation — it never has one to bind, and it
    // must not pretend otherwise, because an unbound key gets 204 from
    // GET /v1/upgrade-directive forever while ingest keeps working.
    res.status(201).json({
      token,
      label,
      unbound: true,
      warning: 'Not bound to an installation: this key can ingest events, but it cannot receive '
        + 'fleet upgrade directives, and it will not become bound on its own — discard it if you '
        + 'meant to onboard a machine. To onboard, run `agenfk hub join <hubUrl> <inviteToken>` on '
        + 'the machine (or `agenfk hub login` for the device-code flow); those issue a key already '
        + 'bound to that installation.',
    });
  }));

  router.delete('/api-keys/:tokenHashPreview', guard, asyncRoute(async (req: Request, res: Response) => {
    const preview = String(req.params.tokenHashPreview);
    // The segment fed straight into LIKE, so DELETE /api-keys/% revoked every
    // key in the org in one unconfirmed call — a fleet-wide kill switch nobody
    // asked for. Token hashes are hex, so anything else is not a prefix of one
    // and '%' / '_' can only be a wildcard. A minimum length keeps a one-char
    // slip from matching a swathe of keys. (Security: CGLAB-75.)
    if (!/^[0-9a-f]{8,64}$/i.test(preview)) {
      res.status(400).json({
        error: 'tokenHashPreview must be 8-64 hexadecimal characters — a prefix of the key hash, not a pattern.',
      });
      return;
    }
    // A prefix can match more than one hash. Vanishingly unlikely with hex, but
    // the response reports a count, so revoking two keys would read as an
    // ordinary success. Refuse and ask for more characters instead.
    const matches = await ctx.db.all<{ token_hash: string }>(
      'SELECT token_hash FROM api_keys WHERE org_id = ? AND token_hash LIKE ? AND revoked_at IS NULL',
      [req.session!.orgId, `${preview}%`],
    );
    if (matches.length > 1) {
      res.status(409).json({
        error: `"${preview}" matches ${matches.length} live keys. Use a longer prefix to name just one.`,
        matches: matches.length,
      });
      return;
    }
    const result = await ctx.db.run(
      "UPDATE api_keys SET revoked_at = datetime('now') WHERE org_id = ? AND token_hash LIKE ? AND revoked_at IS NULL",
      [req.session!.orgId, `${preview}%`],
    );
    // A revoked key's JIRA token must not outlive it (CGLAB-412).
    await purgeRevokedJiraConnections(ctx.db, req.session!.orgId);
    res.json({ revoked: result.changes });
  }));

  // ── Hidden people (CGLAB-31) ─────────────────────────────────────────────
  // Person-level hide keyed on events.user_key (lowercased git email).
  // Selection surfaces only — historical data (events, rollups, dashboards)
  // is deliberately untouched. Fully reversible via DELETE.
  router.get('/hidden-users', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<Record<string, unknown>>(
      `SELECT user_key, hidden_by_user_id, hidden_by_email, created_at
         FROM hidden_users
         WHERE org_id = ?
         ORDER BY created_at DESC`,
      [req.session!.orgId],
    );
    res.json(rows.map((r: any) => ({
      userKey: r.user_key,
      hiddenByUserId: r.hidden_by_user_id ?? null,
      hiddenByEmail: r.hidden_by_email ?? null,
      createdAt: r.created_at,
    })));
  }));

  router.post('/hidden-users', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const raw = req.body?.userKey;
    const userKey = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!userKey) {
      return res.status(400).json({ error: 'Body must be { userKey: string } (non-empty).' });
    }

    // Hide + revoke the person's installation api_keys atomically: if the
    // revocation fails the hide must not persist (and vice versa), so a
    // hidden install can never keep a live token.
    let hiddenByEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>(
        'SELECT email FROM users WHERE id = ?',
        [req.session.userId],
      );
      hiddenByEmail = u?.email ?? null;
    }
    let revokedApiKeys = 0;
    await ctx.db.transaction(async () => {
      await ctx.db.run(
        `INSERT OR IGNORE INTO hidden_users (org_id, user_key, hidden_by_user_id, hidden_by_email)
         VALUES (?, ?, ?, ?)`,
        [orgId, userKey, req.session!.userId, hiddenByEmail],
      );
      const r = await ctx.db.run(
        `UPDATE api_keys SET revoked_at = datetime('now')
          WHERE org_id = ? AND revoked_at IS NULL
            AND (
              installation_id IN (
                SELECT id FROM installations
                 WHERE org_id = ? AND lower(git_email) = ?
              )
              OR user_id IN (
                SELECT id FROM users
                 WHERE org_id = ? AND lower(email) = ?
              )
            )`,
        [orgId, orgId, userKey, orgId, userKey],
      );
      revokedApiKeys = r.changes;
      await purgeRevokedJiraConnections(ctx.db, orgId);
    });

    res.status(201).json({ userKey, revokedApiKeys });
  }));

  router.delete('/hidden-users/:userKey', guard, asyncRoute(async (req: Request, res: Response) => {
    // Express has already decoded the param; decoding again turned a key
    // holding %40 into a different person's (and threw on a bare %).
    const userKey = String(req.params.userKey).trim().toLowerCase();
    const r = await ctx.db.run(
      'DELETE FROM hidden_users WHERE org_id = ? AND user_key = ?',
      [req.session!.orgId, userKey],
    );
    // Note: api_key revocation is permanent — unhiding does NOT restore
    // revoked tokens (the person must re-register their installation).
    res.json({ userKey, unhidden: r.changes > 0 });
  }));

  // ── Model mappings ───────────────────────────────────────────────────────
  // Admin-curated model identity: an alias reported by an installation folds
  // into a canonical name the admin chose. Read-time overlay only — `events`
  // keeps what was actually reported, so DELETE reverts the dashboards and no
  // recompute job is involved. See util/modelMapping.ts for why resolution is
  // an exact lookup rather than a normalization rule.
  //
  // Ids are stored EXACTLY as typed, not lowercased or trimmed beyond the outer
  // whitespace: the canonical name is the admin's literal string and the UI
  // shows it verbatim. Trimming is applied because a trailing space is invisible
  // in a table cell and would otherwise make an alias unmatchable.
  const MODEL_ID_MAX_LENGTH = 200;

  function validModelId(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const v = value.trim();
    if (!v || v.length > MODEL_ID_MAX_LENGTH) return null;
    // Control characters cannot be typed deliberately but arrive via paste, and
    // would make an alias that can never be matched or read.
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(v)) return null;
    return v;
  }

  // The table the admin edits, plus every model id actually seen in events so
  // the UI can offer real values instead of free typing. The DISTINCT scan is
  // over an append-only table and reads a JSON field, so it is bounded by total
  // event volume rather than by the window — acceptable at current scale, and
  // the reason this is an admin page rather than something on every dashboard
  // load. A materialized model column would replace it if that ever bites.
  router.get('/models', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const [mappings, seen, metaRows] = await Promise.all([
      ctx.db.all<Record<string, unknown>>(
        `SELECT alias_model, canonical_model, created_by_user_id, created_by_email, created_at
           FROM model_mappings WHERE org_id = ? ORDER BY canonical_model, alias_model`,
        [orgId],
      ),
      ctx.db.all<{ model: string | null; prs: number }>(
        `SELECT json_extract(payload, '$.payload.model') AS model,
                COUNT(*) AS prs
           FROM events
          WHERE org_id = ? AND type IN ('pr.opened', 'pr.updated')
          GROUP BY model`,
        [orgId],
      ),
      // Seeded on first read, so the admin sees an editable table immediately.
      loadModelMeta(ctx.db, orgId),
    ]);

    const mapped = new Map(mappings.map((m: any) => [m.alias_model as string, m.canonical_model as string]));
    const observed = seen
      .filter(r => r.model)
      .map(r => ({
        model: r.model as string,
        prs: Number(r.prs),
        // A reported id already folded into a canonical name: shown grouped
        // under that name rather than as its own row.
        canonicalModel: mapped.get(r.model as string) ?? (r.model as string),
        isMapped: mapped.has(r.model as string),
      }))
      .sort((a, b) => b.prs - a.prs || a.model.localeCompare(b.model));

    res.json({
      mappings: mappings.map((m: any) => ({
        aliasModel: m.alias_model,
        canonicalModel: m.canonical_model,
        createdByUserId: m.created_by_user_id ?? null,
        createdByEmail: m.created_by_email ?? null,
        createdAt: m.created_at,
      })),
      observed,
      meta: metaRows.map(m => ({
        model: m.model,
        provider: m.provider,
        licenseClass: m.licenseClass,
        license: m.license,
        source: m.source,
      })),
    });
  }));

  // ── Model provider / license metadata (CGLAB-133 follow-up) ──────────────
  // The table is seeded from util/modelMetaSeed.ts on first read and is the
  // source of truth afterwards, so these routes are the ONLY way to correct a
  // classification. Nothing here is inferred: an admin either sets a row or the
  // model stays whatever the seed said.

  router.put('/models/meta', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const model = validModelId(req.body?.model);
    const provider = typeof req.body?.provider === 'string' ? req.body.provider.trim() : '';
    const license = typeof req.body?.license === 'string' ? req.body.license.trim() : '';
    const licenseClass = req.body?.licenseClass;

    if (!model) {
      return res.status(400).json({
        error: `Body must be { model: string, provider: string, licenseClass: 'open_weights'|'commercial', license: string }, model non-empty and at most ${MODEL_ID_MAX_LENGTH} characters.`,
      });
    }
    // Provider/license are free text on purpose — vendor naming is the admin's
    // call — but they must not be blank, or the facet renders an empty chip and
    // the licence tooltip says nothing.
    if (!provider || provider.length > MODEL_ID_MAX_LENGTH || !license || license.length > MODEL_ID_MAX_LENGTH) {
      return res.status(400).json({
        error: `provider and license are required, each non-empty and at most ${MODEL_ID_MAX_LENGTH} characters.`,
      });
    }
    if (!isLicenseClass(licenseClass)) {
      return res.status(400).json({ error: "licenseClass must be 'open_weights' or 'commercial'." });
    }
    // A harness name would classify a runtime as a model; the resolver already
    // refuses to match these, so refuse the row too rather than store dead data.
    if (isHarnessName(model)) {
      return res.status(400).json({
        error: `"${model}" is an agent runtime, not a model — it is always shown as unclassified.`,
      });
    }

    let updatedByEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
      updatedByEmail = u?.email ?? null;
    }

    // Upsert, and mark source='admin': an explicit save is an override, and it
    // must survive a future seed refresh.
    await ctx.db.run(
      `INSERT INTO model_meta (org_id, model, provider, license_class, license, source, updated_by_user_id, updated_by_email)
       VALUES (?, ?, ?, ?, ?, 'admin', ?, ?)
       ON CONFLICT(org_id, model) DO UPDATE SET
         provider = excluded.provider,
         license_class = excluded.license_class,
         license = excluded.license,
         source = 'admin',
         updated_by_user_id = excluded.updated_by_user_id,
         updated_by_email = excluded.updated_by_email,
         updated_at = CURRENT_TIMESTAMP`,
      [orgId, model, provider, licenseClass, license, req.session!.userId ?? null, updatedByEmail],
    );
    res.status(201).json({ model, provider, licenseClass, license, source: 'admin' });
  }));

  router.delete('/models/meta/:model', guard, asyncRoute(async (req: Request, res: Response) => {
    const model = validModelId(String(req.params.model)) // Express has decoded it once already;
    if (!model) return res.status(400).json({ error: 'Invalid model id.' });
    const r = await ctx.db.run(
      'DELETE FROM model_meta WHERE org_id = ? AND model = ?',
      [req.session!.orgId, model],
    );
    // Deleting a seeded row leaves that model unclassified until it is re-added
    // (the seed only inserts when the org has NO rows at all), which is the
    // honest outcome: the admin said "I don't know", and we do not guess.
    res.json({ model, removed: r.changes > 0 });
  }));

  router.post('/models/mappings', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const aliasModel = validModelId(req.body?.aliasModel);
    const canonicalModel = validModelId(req.body?.canonicalModel);
    if (!aliasModel || !canonicalModel) {
      return res.status(400).json({
      error: `Body must be { aliasModel: string, canonicalModel: string }, each non-empty and at most ${MODEL_ID_MAX_LENGTH} characters.`,
      });
    }
    if (aliasModel === canonicalModel) {
      return res.status(400).json({ error: 'An alias must differ from the canonical name it maps to.' });
    }

    // Reject an alias that would resolve to a different canonical name than the
    // one already on file. Overwriting silently would re-file every PR behind
    // that alias under a new model with no audit trail, so the admin has to
    // delete the existing row first and say so deliberately.
    const existing = await ctx.db.get<{ canonical_model: string }>(
      'SELECT canonical_model FROM model_mappings WHERE org_id = ? AND alias_model = ?',
      [orgId, aliasModel],
    );
    if (existing && existing.canonical_model !== canonicalModel) {
      return res.status(409).json({
        error: `"${aliasModel}" is already mapped to "${existing.canonical_model}". Delete that mapping first.`,
        canonicalModel: existing.canonical_model,
      });
    }

    // A chain (A→B where B is itself an alias of C) would resolve A→B while the
    // dashboard shows B grouped under C, so A's PRs land in a group that looks
    // empty. Reject rather than resolve transitively: the admin's intent when
    // mapping A is to name it, and pointing A at the final name is one edit.
    const aliasIsAlsoAlias = await ctx.db.get<{ canonical_model: string }>(
      'SELECT canonical_model FROM model_mappings WHERE org_id = ? AND alias_model = ?',
      [orgId, canonicalModel],
    );
    if (aliasIsAlsoAlias) {
      return res.status(409).json({
        error: `"${canonicalModel}" is itself mapped to "${aliasIsAlsoAlias.canonical_model}". Map "${aliasModel}" to that final name instead.`,
      });
    }

    let createdByEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
      createdByEmail = u?.email ?? null;
    }

    await ctx.db.run(
      `INSERT INTO model_mappings (org_id, alias_model, canonical_model, created_by_user_id, created_by_email)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(org_id, alias_model) DO NOTHING`,
      [orgId, aliasModel, canonicalModel, req.session!.userId, createdByEmail],
    );
    res.status(201).json({ aliasModel, canonicalModel });
  }));

  router.delete('/models/mappings/:aliasModel', guard, asyncRoute(async (req: Request, res: Response) => {
    const aliasModel = validModelId(String(req.params.aliasModel)) // Express has decoded it once already;
    if (!aliasModel) return res.status(400).json({ error: 'Invalid alias model id.' });
    const r = await ctx.db.run(
      'DELETE FROM model_mappings WHERE org_id = ? AND alias_model = ?',
      [req.session!.orgId, aliasModel],
    );
    res.json({ aliasModel, removed: r.changes > 0 });
  }));

  // ── Users ────────────────────────────────────────────────────────────────
  router.get('/installations', guard, asyncRoute(async (req: Request, res: Response) => {
    // CGLAB-31: installations belonging to hidden people are excluded by
    // default (this endpoint feeds the Admin installations list, the upgrade
    // picker and the flow-assignment installation picker). ?includeHidden=1
    // returns them flagged with hidden:true so the UI can render a
    // show-hidden toggle.
    const includeHidden = req.query.includeHidden === '1' || req.query.includeHidden === 'true';
    // CGLAB-64: retired installations are dead endpoints. They are hidden by
    // default for the same reason hidden people are — they would otherwise sit
    // in the upgrade picker and inflate campaign denominators forever.
    const includeRetired = req.query.includeRetired === '1' || req.query.includeRetired === 'true';
    const rows = await ctx.db.all<Record<string, unknown>>(
      `SELECT i.id, i.agenfk_version, i.agenfk_version_updated_at, i.first_seen, i.last_seen,
              i.os_user, i.git_name, i.git_email,
              i.retired_at, i.retired_by_email,
              CASE WHEN h.user_key IS NULL THEN 0 ELSE 1 END AS hidden
         FROM installations i
         LEFT JOIN hidden_users h
           ON h.org_id = i.org_id AND h.user_key = lower(i.git_email)
        WHERE i.org_id = ?
        ORDER BY i.last_seen DESC`,
      [req.session!.orgId],
    );
    res.json(
      rows
        .filter((r: any) => includeHidden || !r.hidden)
        .filter((r: any) => includeRetired || !r.retired_at)
        .map((r: any) => ({
          id: r.id,
          agenfkVersion: r.agenfk_version ?? null,
          agenfkVersionUpdatedAt: r.agenfk_version_updated_at ?? null,
          firstSeen: r.first_seen ?? null,
          lastSeen: r.last_seen ?? null,
          osUser: r.os_user ?? null,
          gitName: r.git_name ?? null,
          gitEmail: r.git_email ?? null,
          hidden: !!r.hidden,
          retired: !!r.retired_at,
          retiredAt: r.retired_at ?? null,
          retiredByEmail: r.retired_by_email ?? null,
        })),
    );
  }));

  /**
   * Manual rollup repair. The merge recomputes after its transaction commits
   * and is not retried, so a crash or a proxy timeout between the two leaves
   * historical rollups_daily permanently wrong — the periodic timer is
   * forward-only by design and will never notice. This is the way back.
   */
  router.post('/rollups/recompute', guard, asyncRoute(async (req: Request, res: Response) => {
    const since = req.body?.since;
    const full = req.body?.full === true;
    if (!full && (typeof since !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(since))) {
      res.status(400).json({ error: 'Pass since as YYYY-MM-DD, or full: true' });
      return;
    }
    const out = await recomputeRollups(ctx.db, {
      ...(full ? { full: true } : { since }),
      orgId: req.session!.orgId,
    });
    res.json({ days: out.days, since: full ? null : since, full });
  }));

  // ── Identity hygiene (task 2b7a391b) ──────────────────────────────────────
  //
  // installation_id is immutable provenance, so the hub can infer that an
  // install whose current git_email implies one user_key while its history
  // carries another is a merge candidate.
  //
  // What it must NOT do is act on that alone. Historical keys predate the
  // osUser namespacing, so a source key can still be a BARE username ('dev',
  // 'ubuntu', 'runner') that belonged to several people at once; merging one
  // into the first email seen would attribute one person's history to another.
  // Hence the confidence split — conflated candidates are reported with their
  // breakdown and are never offered as a single action. Merges are revertible
  // now, but a revert an admin never realises they need is no protection.

  router.get('/identity-suggestions', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const rows = await ctx.db.all<{
      from_key: string; to_key: string; installation_id: string;
      events: number; first_seen: string; last_seen: string;
    }>(
      `SELECT e.user_key AS from_key,
              lower(i.git_email) AS to_key,
              i.id AS installation_id,
              COUNT(*) AS events,
              MIN(e.occurred_at) AS first_seen,
              MAX(e.occurred_at) AS last_seen
         FROM events e
         JOIN installations i ON i.id = e.installation_id
        -- installations.id is a GLOBAL primary key, so without this predicate
        -- an event naming another tenant's installation id leaks that org's
        -- git_email and installation id into this org's suggestions.
        WHERE e.org_id = ? AND i.org_id = e.org_id
          AND i.git_email IS NOT NULL AND i.git_email <> ''
          AND e.user_key <> lower(i.git_email)
        GROUP BY e.user_key, lower(i.git_email), i.id`,
      [orgId],
    );
    if (rows.length === 0) { res.json([]); return; }

    // How many installations produced each source key, across the whole org —
    // this is what separates "one person's old identity" from "a shared bucket".
    const sourceSpread = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!sourceSpread.has(r.from_key)) sourceSpread.set(r.from_key, new Set());
      sourceSpread.get(r.from_key)!.add(r.installation_id);
    }
    const targetsPerSource = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!targetsPerSource.has(r.from_key)) targetsPerSource.set(r.from_key, new Set());
      targetsPerSource.get(r.from_key)!.add(r.to_key);
    }

    // Installations that could still EMIT one of these keys: the merge endpoint
    // 409s on those, so report it rather than letting the UI discover it by
    // failing. Keyed on what each installation derives TODAY — asking only
    // "did it ever produce this key and does it hold a live key?" blocked
    // merges that were already safe, because a machine that has since acquired
    // a git email can never re-derive its old osuser: key. (CGLAB-72.)
    const blockers = await liveIdentityBlockers(ctx.db, orgId);

    // Collapse per-installation rows into one suggestion per (from, to) pair.
    const merged = new Map<string, {
      from: string; to: string; events: number;
      firstSeen: string; lastSeen: string; installations: string[];
    }>();
    for (const r of rows) {
      const key = `${r.from_key}\u0000${r.to_key}`;
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, {
          from: r.from_key, to: r.to_key, events: Number(r.events),
          firstSeen: String(r.first_seen), lastSeen: String(r.last_seen),
          installations: [r.installation_id],
        });
        continue;
      }
      existing.events += Number(r.events);
      if (String(r.first_seen) < existing.firstSeen) existing.firstSeen = String(r.first_seen);
      if (String(r.last_seen) > existing.lastSeen) existing.lastSeen = String(r.last_seen);
      existing.installations.push(r.installation_id);
    }

    const out = [...merged.values()].map(m => {
      const spread = sourceSpread.get(m.from)?.size ?? 1;
      const targets = targetsPerSource.get(m.from)?.size ?? 1;
      return {
        ...m,
        installations: m.installations.sort(),
        sourceInstallationCount: spread,
        targetCandidateCount: targets,
        confidence: spread === 1 && targets === 1 ? 'unambiguous' : 'conflated',
        blockedByLiveKey: blockersFor(blockers, m.from).length > 0,
        blockingInstallations: blockersFor(blockers, m.from),
      };
    });
    // Most history first: the biggest attribution errors are worth fixing first.
    out.sort((a, b) => b.events - a.events);
    res.json(out);
  }));

  /**
   * Undo one merge. Restores exactly the rows that merge moved, using the
   * provenance stamped on them — a timestamp plus installation ids would be
   * inexact whenever the target produced its own events in the same window.
   *
   * LIFO by construction: an event carries only its LAST merge, so reverting an
   * older merge after a newer one claimed the same rows finds nothing. That is
   * reported as zero-restored with a note, never as a silent success.
   */
  router.post('/user-keys/merges/:id/revert', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const id = String(req.params.id);
    const record = await ctx.db.get<{
      id: string; from_user_key: string; to_user_key: string; reverted_at: string | null;
    }>(
      'SELECT id, from_user_key, to_user_key, reverted_at FROM user_key_merges WHERE id = ? AND org_id = ?',
      [id, orgId],
    );
    if (!record) { res.status(404).json({ error: 'Unknown merge' }); return; }
    if (record.reverted_at) { res.status(409).json({ error: 'This merge has already been reverted' }); return; }

    // Superseded: the merge moved events, and a newer merge has since taken
    // every one of them onward. Reverting now would move nothing yet mark this
    // merge reverted, using it up for good. Refuse, and keep it revertable for
    // when the newer merge has been reverted first. (A merge that moved no
    // events has nothing to supersede and reverts as before.)
    const claim = await ctx.db.get<{ journaled: number; on_target: number }>(
      `SELECT COUNT(*) AS journaled,
              SUM(CASE WHEN lower(e.user_key) = lower(?) THEN 1 ELSE 0 END) AS on_target
         FROM user_key_merge_events j
         JOIN events e ON e.event_id = j.event_id AND e.org_id = ?
        WHERE j.merge_id = ?`,
      [record.to_user_key, orgId, id],
    );
    const journaled = Number(claim?.journaled ?? 0);
    const SUPERSEDED = 'A newer merge has since taken these events. Revert the newer merge first; this one stays revertable.';
    if (journaled > 0 && Number(claim?.on_target ?? 0) === 0) {
      res.status(409).json({ error: SUPERSEDED });
      return;
    }
    // Thrown inside the transaction when a merge landed after the check above:
    // rolls the revert back instead of marking it reverted with nothing moved.
    class Superseded extends Error {}

    // Oldest affected day BEFORE the restore, or the range is unrecoverable.
    const span = await ctx.db.get<{ first_day: string | null }>(
      `SELECT MIN(date(e.occurred_at)) AS first_day
         FROM user_key_merge_events j
         JOIN events e ON e.event_id = j.event_id
        WHERE e.org_id = ? AND j.merge_id = ?`,
      [orgId, id],
    );

    let eventsRestored = 0;
    let aliasesRemoved = 0;
    let aliasesRestored = 0;
    try {
    await ctx.db.transaction(async () => {
      // Only rows still sitting on this merge's target are ours to move: if a
      // later merge took them onward, reverting here would corrupt the chain.
      const restored = await ctx.db.run(
        `UPDATE events
            SET user_key = (
              SELECT j.previous_user_key FROM user_key_merge_events j
               WHERE j.merge_id = ? AND j.event_id = events.event_id
            )
          WHERE org_id = ?
            AND lower(user_key) = lower(?)
            AND event_id IN (SELECT event_id FROM user_key_merge_events WHERE merge_id = ?)`,
        [id, orgId, record.to_user_key, id],
      );
      eventsRestored = restored.changes;
      if (eventsRestored === 0 && journaled > 0) throw new Superseded(SUPERSEDED);
      if (eventsRestored > 0) {
        // Both identities change shape, so neither's stale rows may survive:
        // the recompute only rebuilds groups that still have events.
        await ctx.db.run(
          'DELETE FROM rollups_daily WHERE org_id = ? AND user_key IN (?, ?)',
          [orgId, record.from_user_key, record.to_user_key],
        );
        // Put the installation identity back too, or the next ingested event
        // recreates the merged key and undoes this immediately.
        await ctx.db.run(
          'UPDATE installations SET git_email = ? WHERE org_id = ? AND lower(git_email) = lower(?)',
          [record.from_user_key, orgId, record.to_user_key],
        );
        // Drop the alias this merge wrote, or the source key stays redirected
        // and the revert is cosmetic. Only when the restore actually happened:
        // on the superseded path a later merge has chained past this one, and
        // deleting the alias there frees the source key to resurrect as a THIRD
        // identity while we report having done nothing. Scoped by merge_id so a
        // later merge that re-claimed the same alias_key keeps it.
        // Capture the keys BEFORE deleting them. They were derived correctly
        // when written — matching what ingest actually produces — so they are
        // the only safe thing to hand back. Recomputing from
        // user_key_merges.from_user_key would re-insert the raw value an admin
        // typed: 'Old@CGLab.com' where ingest derives 'old@cglab.com', or a bare
        // 'gcs' where it derives 'osuser:gcs@<prefix>'. That is an alias nothing
        // can ever resolve, which is the bug this whole table exists to avoid.
        const doomed = await ctx.db.all<{ alias_key: string }>(
          'SELECT alias_key FROM user_key_aliases WHERE org_id = ? AND merge_id = ?',
          [orgId, id],
        );
        const aliases = await ctx.db.run(
          'DELETE FROM user_key_aliases WHERE org_id = ? AND merge_id = ?',
          [orgId, id],
        );
        aliasesRemoved = aliases.changes;

        // Two un-reverted merges can share a source in data written before the
        // re-merge refusal existed, and only the latest carries the aliases.
        // Deleting them would leave the older merge live with none at all — the
        // unprotected state this table exists to eliminate. Hand protection back
        // to the next most recent live merge on the same source, if any. Every
        // key, not one: a bare source was a bucket, so it legitimately holds one
        // alias per installation.
        if (doomed.length > 0) {
          const predecessor = await ctx.db.get<{ id: string; to_user_key: string }>(
            `SELECT id, to_user_key FROM user_key_merges
              WHERE org_id = ? AND id <> ? AND reverted_at IS NULL
                AND lower(from_user_key) = lower(?)
              ORDER BY created_at DESC, id DESC`,
            [orgId, id, record.from_user_key],
          );
          if (predecessor) {
            for (const d of doomed) {
              const restored = await ctx.db.run(
                `INSERT INTO user_key_aliases (org_id, alias_key, canonical_key, merge_id)
                 VALUES (?, ?, ?, ?)
                 ON CONFLICT(org_id, alias_key) DO NOTHING`,
                [orgId, d.alias_key, predecessor.to_user_key, predecessor.id],
              );
              // Counted from rows actually written: DO NOTHING can insert none,
              // and reporting a restore that did not happen is worse than none.
              aliasesRestored += restored.changes;
            }
          }
        }
      }
      await ctx.db.run(
        "UPDATE user_key_merges SET reverted_at = datetime('now') WHERE id = ? AND org_id = ?",
        [id, orgId],
      );
    });
    } catch (e) {
      if (e instanceof Superseded) { res.status(409).json({ error: e.message }); return; }
      throw e;
    }

    let daysRecomputed = 0;
    if (eventsRestored > 0) {
      daysRecomputed = (await recomputeRollups(ctx.db, {
        since: span?.first_day ?? undefined,
        full: !span?.first_day,
        orgId,
      })).days;
    }

    res.json({
      mergeId: id,
      from: record.from_user_key,
      to: record.to_user_key,
      eventsRestored,
      aliasesRemoved,
      aliasesRestored,
      daysRecomputed,
      // A superseded merge is refused above, so a zero here is a merge that
      // never moved anything.
      note: eventsRestored === 0 ? 'This merge moved no events, so there was nothing to move back.' : null,
    });
  }));

  router.get('/user-keys/merges', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<Record<string, unknown>>(
      `SELECT id, from_user_key, to_user_key, events_moved, merged_by_email, reverted_at, created_at
         FROM user_key_merges WHERE org_id = ? ORDER BY created_at DESC`,
      [req.session!.orgId],
    );
    res.json(rows.map((r: any) => ({
      id: r.id,
      from: r.from_user_key,
      to: r.to_user_key,
      eventsMoved: Number(r.events_moved ?? 0),
      mergedByEmail: r.merged_by_email ?? null,
      revertedAt: r.reverted_at ?? null,
      createdAt: r.created_at ?? null,
    })));
  }));

  // ── Repoint campaigns (CGLAB-66) ──────────────────────────────────────────
  //
  // Moving the hub to a new DNS name needs no rejoin: clients hold only
  // {url, token, orgId} and api keys are org-scoped, not host-scoped. What is
  // missing is push-down — /v1/ping cannot tell a connected install that the
  // hub moved. A campaign is that push-down; its per-target rows are what make
  // dropping the old name safe rather than hopeful.

  /** The open campaign for an org, if any. */
  async function openCampaign(orgId: string) {
    return ctx.db.get<{ id: string; target_url: string; allowed_host: string; created_at: string }>(
      `SELECT id, target_url, allowed_host, created_at
         FROM repoint_campaigns
        WHERE org_id = ? AND closed_at IS NULL
        ORDER BY created_at DESC
        LIMIT 1`,
      [orgId],
    );
  }

  router.post('/repoint', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const raw = String(req.body?.targetUrl ?? '').trim().replace(/\/$/, '');
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      res.status(400).json({ error: 'targetUrl must be an absolute URL' });
      return;
    }
    if (parsed.protocol !== 'https:') {
      // A plaintext hub would ship org telemetry and a bearer token in clear,
      // and the client refuses such a target anyway.
      res.status(400).json({ error: 'targetUrl must use https' });
      return;
    }
    if (parsed.username || parsed.password) {
      res.status(400).json({ error: 'targetUrl must not carry userinfo' });
      return;
    }
    if (isPrivateHostname(parsed.hostname)) {
      // Every installation in the org would fetch this with its live bearer
      // token. The client refuses these too; rejecting here means an admin
      // finds out immediately instead of via a board full of failures.
      res.status(400).json({
        error: 'targetUrl must not be a private, loopback, link-local or internal address',
      });
      return;
    }
    if (await openCampaign(orgId)) {
      res.status(409).json({ error: 'An address change is already under way. End it before starting another.' });
      return;
    }

    let actorEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
      actorEmail = u?.email ?? null;
    }

    // Retired installations are excluded: they are never coming back, so
    // counting them would keep the board from ever draining — which is exactly
    // what makes an old DNS name undroppable.
    const targets = await ctx.db.all<{ id: string }>(
      'SELECT id FROM installations WHERE org_id = ? AND retired_at IS NULL',
      [orgId],
    );
    const id = randomUUID();
    await ctx.db.transaction(async () => {
      await ctx.db.run(
        `INSERT INTO repoint_campaigns (id, org_id, target_url, allowed_host, created_by_user_id, created_by_email)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, orgId, raw, parsed.hostname.toLowerCase(), req.session!.userId ?? null, actorEmail],
      );
      for (const t of targets) {
        await ctx.db.run(
          `INSERT INTO repoint_campaign_targets (campaign_id, installation_id, state) VALUES (?, ?, 'pending')`,
          [id, t.id],
        );
      }
    });
    res.status(201).json({ id, targetUrl: raw, allowedHost: parsed.hostname.toLowerCase(), targeted: targets.length });
  }));

  router.get('/repoint', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const campaign = await openCampaign(orgId);
    if (!campaign) { res.json({ campaign: null, counts: {}, targets: [], drained: false }); return; }

    // Retired installations drop out of the board entirely — retiring a wiped
    // laptop is the documented way to finish a campaign it can never complete.
    const rows = await ctx.db.all<Record<string, unknown>>(
      `SELECT t.installation_id, t.state, t.attempted_at, t.finished_at, t.reported_url, t.error_message,
              i.git_email, i.git_name, i.os_user, i.last_seen
         FROM repoint_campaign_targets t
         JOIN installations i ON i.id = t.installation_id
        WHERE t.campaign_id = ? AND i.retired_at IS NULL
        ORDER BY t.state ASC, i.last_seen DESC`,
      [campaign.id],
    );
    const counts: Record<string, number> = { pending: 0, succeeded: 0, blocked_by_env: 0, failed: 0, cancelled: 0 };
    for (const r of rows) {
      const st = String((r as any).state);
      counts[st] = (counts[st] ?? 0) + 1;
    }
    res.json({
      campaign: {
        id: campaign.id,
        targetUrl: campaign.target_url,
        allowedHost: campaign.allowed_host,
        createdAt: campaign.created_at,
      },
      counts,
      // Drained means nothing non-retired is left un-moved: either every
      // remaining installation confirmed on the new hostname, or the stragglers
      // were retired. Requiring rows.length > 0 would invert the documented
      // escape hatch — retiring the LAST install would wedge the campaign
      // permanently instead of finishing it.
      drained: rows.every((r: any) => r.state === 'succeeded'),
      targets: rows.map((r: any) => ({
        installationId: r.installation_id,
        state: r.state,
        attemptedAt: r.attempted_at ?? null,
        finishedAt: r.finished_at ?? null,
        reportedUrl: r.reported_url ?? null,
        errorMessage: r.error_message ?? null,
        gitEmail: r.git_email ?? null,
        gitName: r.git_name ?? null,
        osUser: r.os_user ?? null,
        lastSeen: r.last_seen ?? null,
      })),
    });
  }));

  router.post('/repoint/:id/close', guard, asyncRoute(async (req: Request, res: Response) => {
    const r = await ctx.db.run(
      "UPDATE repoint_campaigns SET closed_at = datetime('now') WHERE id = ? AND org_id = ? AND closed_at IS NULL",
      [req.params.id, req.session!.orgId],
    );
    if (r.changes === 0) { res.status(404).json({ error: 'Unknown or already-ended address change' }); return; }
    res.json({ id: req.params.id, closed: true });
  }));

  // ── Identity merge (CGLAB-65) ─────────────────────────────────────────────
  //
  // Dashboards and rollups_daily are keyed on user_key — the lowercased git
  // email, falling back to the OS username (routes/events.ts userKeyFor) — never
  // on installation_id. So re-attributing a person's history is a user_key
  // merge, not an installation_id rewrite: installation_id is immutable
  // provenance and stays put. Two real cases: a developer's git email changed,
  // or an install with no git config created a phantom osUser identity sitting
  // beside the real person.

  router.post('/user-keys/merge', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    // Preserve case: userKeyFor lowercases gitEmail only, so an osUser-derived
    // key ('Daniel', 'DPolistchuck' on Windows) is stored as-is. Lowercasing the
    // input made those keys unaddressable — the UPDATE matched nothing and the
    // endpoint answered 200 with eventsMoved 0, a silent no-op reported as
    // success. Self-merge is still compared case-insensitively.
    const typedFrom = String(req.body?.from ?? '').trim();
    const requestedTo = String(req.body?.to ?? '').trim();
    if (!typedFrom || !requestedTo) { res.status(400).json({ error: 'Both from and to are required' }); return; }

    // Match what ingest actually writes, not what the admin typed. See
    // canonicaliseSourceKey: a case-mismatched source used to answer 200 with
    // nothing moved and leave a dead alias behind.
    const from = await canonicaliseSourceKey(ctx.db, orgId, typedFrom);

    // Merging ONTO a key that has itself been merged away would split the
    // identity: history would land on the stale target while ingest, which
    // resolves aliases, kept sending new events onward to the real one. The
    // admin typed a name they saw somewhere; follow it to the same place ingest
    // would. Reported back as `to` so the response never misstates what it did.
    const aliasMap = await loadAliasMap(ctx.db, orgId);
    const to = resolveAliasKey(requestedTo, aliasMap);

    // Re-merging a source that was already merged away moved nothing while
    // re-stamping its alias row with the new merge id, so reverting the ORIGINAL
    // merge then removed no alias and left the identity permanently split.
    //
    // Repeating the SAME merge stays a no-op success — that is a documented
    // guarantee, and retrying after a dropped connection must not be an error.
    // It returns the original merge id rather than recording a second one, so
    // the alias keeps pointing at the merge that can actually revert it.
    const already = aliasMap.get(from);
    if (already) {
      if (already.toLowerCase() === to.toLowerCase()) {
        const prior = await ctx.db.get<{ id: string }>(
          `SELECT id FROM user_key_merges
            WHERE org_id = ? AND lower(from_user_key) = lower(?) AND lower(to_user_key) = lower(?)
              AND reverted_at IS NULL
            ORDER BY created_at DESC`,
          [orgId, from, to],
        );
        res.json({
          mergeId: prior?.id ?? null, from, to,
          eventsMoved: 0, daysRecomputed: 0, sourceWasHidden: false, alreadyMerged: true,
        });
        return;
      }
      res.status(409).json({
        error: `"${from}" has already been merged into "${already}". Revert that merge first, `
             + `or merge "${already}" onward to "${to}" instead.`,
        canonical: already,
      });
      return;
    }
    if (from.toLowerCase() === to.toLowerCase()) {
      res.status(400).json({ error: 'Cannot merge a user key onto itself' });
      return;
    }

    // Ordering guard. Merging while the source can still ingest means new events
    // keep landing under the old key behind us, so the repair silently undoes
    // itself. Retire the installation (or revoke its key) first.
    //
    // Shared with the Identities tab's advisory flag, and deliberately asks what
    // each installation derives TODAY. The previous guard compared os_user to
    // the bare username, but keys are namespaced (osuser:<user>@<prefix>) and
    // the migration rewrote the historical bare ones — so the branch written for
    // exactly this case matched nothing and let the merge through. (CGLAB-72.)
    //
    // Only recently-seen machines block: a laptop dormant for weeks would
    // otherwise hold a repair hostage forever. What stops it resurrecting the
    // key when it does wake is the alias recorded below, not this guard.
    const blocking = blockersFor(await liveIdentityBlockers(ctx.db, orgId), from);
    if (blocking.length > 0) {
      res.status(409).json({
        error: `Refusing to merge: ${blocking.length} active installation(s) with a live api key still `
             + `report as "${from}". Retire those installations (or revoke their keys) first, `
             + 'otherwise new events keep arriving under the old key after the merge.',
        installations: blocking,
      });
      return;
    }

    let actorEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
      actorEmail = u?.email ?? null;
    }

    // Oldest affected day, captured BEFORE the rewrite — afterwards these rows
    // no longer match the source key and the range would be unrecoverable.
    const span = await ctx.db.get<{ first_day: string | null }>(
      `SELECT MIN(date(occurred_at)) AS first_day FROM events WHERE org_id = ? AND user_key = ?`,
      [orgId, from],
    );
    const sourceHidden = await ctx.db.get(
      'SELECT 1 AS x FROM hidden_users WHERE org_id = ? AND user_key = ?',
      [orgId, from],
    );
    const sourceWasHidden = !!sourceHidden;

    let eventsMoved = 0;
    const mergeId = randomUUID();
    await ctx.db.transaction(async () => {
      // Journal exactly which rows move, BEFORE moving them: counts alone made
      // a mistaken merge permanent, and the Identities tab makes merging one
      // click. Recorded per merge rather than as a column on events, so a chain
      // can be unwound step by step instead of one slot being overwritten.
      await ctx.db.run(
        `INSERT INTO user_key_merge_events (merge_id, event_id, previous_user_key)
         SELECT ?, event_id, user_key FROM events WHERE org_id = ? AND user_key = ?`,
        [mergeId, orgId, from],
      );
      const moved = await ctx.db.run(
        'UPDATE events SET user_key = ? WHERE org_id = ? AND user_key = ?',
        [to, orgId, from],
      );
      eventsMoved = moved.changes;

      // The recompute can never remove these: with no events left carrying the
      // source key, its upsert produces no group and the stale per-day rows
      // would keep the retired identity on the dashboard forever.
      await ctx.db.run('DELETE FROM rollups_daily WHERE org_id = ? AND user_key = ?', [orgId, from]);

      // Without this the next ingested event rebuilds the old key from the
      // installation's git_email and the merge undoes itself. Only reaches
      // email-derived sources — an osuser: key has no git_email to repoint,
      // which is what the alias below covers.
      await ctx.db.run(
        'UPDATE installations SET git_email = ? WHERE org_id = ? AND lower(git_email) = lower(?)',
        [to, orgId, from],
      );

      // Where this identity went, so a machine waking after the liveness window
      // resolves onto the merged key instead of starting a second identity.
      // Chains are NOT flattened here — resolveAliasKey walks them transitively
      // instead, which keeps revert exact (each row belongs to one merge) at the
      // cost of a bounded walk at ingest.
      await ctx.db.run(
        `INSERT INTO user_key_aliases (org_id, alias_key, canonical_key, merge_id)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(org_id, alias_key) DO UPDATE SET
           canonical_key = excluded.canonical_key,
           merge_id = excluded.merge_id`,
        [orgId, from, to, mergeId],
      );

      // Deliberately NOT inherited by the target: a merge asserts the two keys
      // are the same human, and silently hiding an active developer would stop
      // their ingest. Reported instead, so an admin can re-hide on purpose.
      if (sourceWasHidden) {
        await ctx.db.run('DELETE FROM hidden_users WHERE org_id = ? AND user_key = ?', [orgId, from]);
      }

      await ctx.db.run(
        `INSERT INTO user_key_merges (id, org_id, from_user_key, to_user_key, events_moved, merged_by_user_id, merged_by_email)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [mergeId, orgId, from, to, eventsMoved, req.session!.userId ?? null, actorEmail],
      );
    });

    // Outside the transaction: recompute is idempotent and re-runnable, and
    // holding a write transaction across a full-history scan would block ingest.
    let daysRecomputed = 0;
    if (eventsMoved > 0) {
      daysRecomputed = (await recomputeRollups(ctx.db, { since: span?.first_day ?? undefined, full: !span?.first_day, orgId })).days;
    }

    res.json({
      mergeId, from, to, eventsMoved, daysRecomputed, sourceWasHidden,
      // Only differs when the requested target had itself been merged away.
      requestedTo: requestedTo === to ? undefined : requestedTo,
    });
  }));

  // ── Installation retirement (CGLAB-64) ────────────────────────────────────
  //
  // Retiring is the soft, reversible counterpart to hidden-users, applied to a
  // machine rather than a person: a wiped laptop or a departed dev's install
  // keeps every event it ever sent (history is attributed by user_key, not
  // installation_id) but stops counting as a live target. Without the directive
  // cancellation below, retiring would be cosmetic — an upgrade or repoint
  // campaign board would still wait forever on a machine that is never coming
  // back, which is precisely what makes an old hub DNS name undroppable.

  /** Look up an installation inside the caller's org, or null. */
  async function findInstallation(orgId: string, id: string) {
    return ctx.db.get<{ id: string; retired_at: string | null }>(
      'SELECT id, retired_at FROM installations WHERE id = ? AND org_id = ?',
      [id, orgId],
    );
  }

  router.post('/installations/:id/retire', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const id = String(req.params.id);
    const existing = await findInstallation(orgId, id);
    if (!existing) { res.status(404).json({ error: 'Unknown installation' }); return; }

    let actorEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
      actorEmail = u?.email ?? null;
    }

    let revokedApiKeys = 0;
    let cancelledDirectiveTargets = 0;
    let retiredAt = existing.retired_at;

    // One transaction: a retire that revoked keys but failed to cancel
    // directives (or vice versa) would leave a half-dead installation that
    // still blocks campaigns while being unable to report progress.
    await ctx.db.transaction(async () => {
      // Idempotent: re-retiring must not move the original timestamp.
      if (!existing.retired_at) {
        await ctx.db.run(
          `UPDATE installations
              SET retired_at = ?, retired_by_user_id = ?, retired_by_email = ?
            WHERE id = ? AND org_id = ?`,
          [new Date().toISOString(), req.session!.userId ?? null, actorEmail, id, orgId],
        );
      }
      const revoked = await ctx.db.run(
        `UPDATE api_keys SET revoked_at = datetime('now')
          WHERE org_id = ? AND installation_id = ? AND revoked_at IS NULL`,
        [orgId, id],
      );
      revokedApiKeys = revoked.changes;
      await purgeRevokedJiraConnections(ctx.db, orgId);
      // Only in-flight work is cancelled; a finished target keeps its verdict.
      const cancelled = await ctx.db.run(
        `UPDATE upgrade_directive_targets
            SET state = 'cancelled', finished_at = ?
          WHERE installation_id = ?
            AND state IN ('pending', 'in_progress')
            AND directive_id IN (SELECT id FROM upgrade_directives WHERE org_id = ?)`,
        [new Date().toISOString(), id, orgId],
      );
      cancelledDirectiveTargets = cancelled.changes;
    });

    if (!retiredAt) {
      const fresh = await findInstallation(orgId, id);
      retiredAt = fresh?.retired_at ?? null;
    }
    res.json({ id, retired: true, retiredAt, revokedApiKeys, cancelledDirectiveTargets });
  }));

  router.delete('/installations/:id/retire', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const id = String(req.params.id);
    if (!(await findInstallation(orgId, id))) {
      res.status(404).json({ error: 'Unknown installation' });
      return;
    }
    await ctx.db.run(
      `UPDATE installations SET retired_at = NULL, retired_by_user_id = NULL, retired_by_email = NULL
        WHERE id = ? AND org_id = ?`,
      [id, orgId],
    );
    // Deliberately asymmetric, matching hidden-users: revocation is permanent,
    // so the machine re-joins rather than silently regaining a live token.
    res.json({ id, retired: false });
  }));

  router.get('/users', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all(
      'SELECT id, email, provider, role, active, created_at, last_login_at FROM users WHERE org_id = ? ORDER BY created_at DESC',
      [req.session!.orgId],
    );
    res.json(rows);
  }));

  router.post('/users/invite', guard, asyncRoute(async (req: Request, res: Response) => {
    const { email, password, role } = req.body ?? {};
    if (typeof email !== 'string' || !email.trim()) {
      return res.status(400).json({ error: 'email required' });
    }
    // Password is optional: an SSO-only invite omits it. When provided, it
    // must meet the same length policy as before.
    const hasPassword = password !== undefined && password !== null && password !== '';
    if (hasPassword && (typeof password !== 'string' || password.length < 8)) {
      return res.status(400).json({ error: 'password must be ≥8 chars when provided' });
    }
    if (role !== 'admin' && role !== 'viewer') return res.status(400).json({ error: 'role must be admin or viewer' });
    try {
      if (hasPassword) {
        const u = await createPasswordUser(ctx.db, req.session!.orgId, email, password, role);
        res.status(201).json({ id: u.id, email: u.email, role: u.role });
      } else {
        // SSO-only invite: row is created with NULL password_hash. Password
        // login is gated by `!user.password_hash → 401` in /auth/login. The
        // first successful Google/Entra sign-in upgrades provider in place.
        const id = randomUUID();
        await ctx.db.run(
          'INSERT INTO users (id, org_id, email, password_hash, provider, role) VALUES (?, ?, ?, ?, ?, ?)',
          [id, req.session!.orgId, email, null, 'password', role],
        );
        res.status(201).json({ id, email, role });
      }
    } catch (e: any) {
      res.status(409).json({ error: 'A user with that email already exists' });
    }
  }));

  router.put('/users/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    const { role, active, password, resetSignIn } = req.body ?? {};
    const sets: string[] = [];
    const params: any[] = [];
    const orgId = req.session!.orgId;
    const newHash = typeof password === 'string' && password.length >= 8 ? hashPassword(password) : null;
    // A row bound to one sign-in identity is never rebound by email
    // (auth/oauth.ts); unlinking it here is how it moves. Not your own: the
    // session would outlive the only way back in.
    if (resetSignIn === true) {
      if (req.session!.userId === req.params.id) {
        return res.status(400).json({ error: 'You cannot reset your own sign-in; ask another admin.' });
      }
      const target = await ctx.db.get<{ provider: string; provider_subject: string | null }>(
        'SELECT provider, provider_subject FROM users WHERE id = ? AND org_id = ?', [req.params.id, orgId],
      );
      if (!target) return res.status(404).json({ error: 'User not found' });
      // Defence in depth: an unbound row still counts under every SSO provider,
      // so today only the rows refused below can strand sign-in. Judged on the
      // row as the reset leaves it, and first, so the admin hears that reason.
      if (await changeStrandsSignIn(orgId, String(req.params.id), { provider: 'password', password_hash: newHash })) {
        return res.status(409).json({ error: STRANDS_SIGN_IN });
      }
      // Clearing the password of a row with no identity bound would be a
      // password removal under another name.
      if (target.provider === 'password' && !target.provider_subject) {
        return res.status(409).json({ error: 'This account signs in with email and password; there is nothing to unlink.' });
      }
      sets.push("provider = 'password'", 'provider_subject = NULL');
      // The password goes too, unless this request sets a new one: an SSO
      // account can still hold the hash of the password it was invited with,
      // which provider = 'password' would make valid again for whoever knew it
      // (an address reused after its owner left).
      if (!newHash) sets.push('password_hash = NULL');
    }
    if (role === 'admin' || role === 'viewer') { sets.push('role = ?'); params.push(role); }
    if (active === true || active === false) { sets.push('active = ?'); params.push(active ? 1 : 0); }
    if (newHash) { sets.push('password_hash = ?'); params.push(newHash); }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    const removesAdminAccess = role === 'viewer' || active === false;
    if (removesAdminAccess && req.session!.userId === req.params.id) {
      return res.status(400).json({ error: 'You cannot demote or deactivate your own account; ask another admin.' });
    }
    if (removesAdminAccess && await removalStrandsSignIn(orgId, String(req.params.id))) {
      return res.status(409).json({ error: STRANDS_SIGN_IN });
    }
    params.push(req.params.id, orgId);
    // The session guard has checked the actor is an active admin, but another
    // admin's change can land between that read and this write (two admins
    // demoting each other). So the last-admin check sits in the UPDATE itself:
    // on SQLite, where writes are serialised, that closes the race outright;
    // on Postgres two exactly simultaneous cross-demotions could still both
    // pass under READ COMMITTED.
    let where = 'id = ? AND org_id = ?';
    if (removesAdminAccess) {
      where += ` AND ${NOT_LAST_ACTIVE_ADMIN}`;
      params.push(orgId, req.params.id);
    }
    let updated = 0;
    await ctx.db.transaction(async () => {
      const result = await ctx.db.run(`UPDATE users SET ${sets.join(', ')} WHERE ${where}`, params);
      updated = result.changes;
      if (updated > 0 && (active === false || resetSignIn === true)) {
        await ctx.db.run(
          "UPDATE api_keys SET revoked_at = datetime('now') WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL",
          [orgId, req.params.id],
        );
        await purgeRevokedJiraConnections(ctx.db, orgId);
      }
    });
    if (updated === 0) {
      const exists = await ctx.db.get('SELECT id FROM users WHERE id = ? AND org_id = ?', [req.params.id, orgId]);
      if (!exists) return res.status(404).json({ error: 'User not found' });
      return res.status(409).json({ error: LAST_ADMIN_ERROR });
    }
    res.json({ ok: true });
  }));

  router.delete('/users/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    if (req.session!.userId === req.params.id) return res.status(400).json({ error: 'Cannot delete the signed-in user' });
    const orgId = req.session!.orgId;
    if (await removalStrandsSignIn(orgId, String(req.params.id))) return res.status(409).json({ error: STRANDS_SIGN_IN });
    let deleted = 0;
    await ctx.db.transaction(async () => {
      const result = await ctx.db.run(
        `DELETE FROM users WHERE id = ? AND org_id = ? AND ${NOT_LAST_ACTIVE_ADMIN}`,
        [req.params.id, orgId, orgId, req.params.id],
      );
      deleted = result.changes;
      if (deleted > 0) {
        await ctx.db.run(
          "UPDATE api_keys SET revoked_at = datetime('now') WHERE org_id = ? AND user_id = ? AND revoked_at IS NULL",
          [orgId, req.params.id],
        );
        await purgeRevokedJiraConnections(ctx.db, orgId);
      }
    });
    if (deleted === 0) {
      const exists = await ctx.db.get('SELECT id FROM users WHERE id = ? AND org_id = ?', [req.params.id, orgId]);
      if (!exists) return res.status(404).json({ error: 'User not found' });
      return res.status(409).json({ error: LAST_ADMIN_ERROR });
    }
    res.json({ ok: true });
  }));

  // ── Flows ────────────────────────────────────────────────────────────────
  interface FlowRow {
    id: string;
    org_id: string;
    name: string;
    description: string | null;
    definition_json: string;
    source: 'hub' | 'community' | 'parent';
    version: number;
    created_at: string;
    updated_at: string;
    created_by_user_id: string | null;
    org_available?: number | boolean;
  }

  const presentFlow = (r: FlowRow) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    source: r.source,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    definition: JSON.parse(r.definition_json),
    orgAvailable: !!r.org_available,
  });

  // Validate that a flow definition body has the minimal shape we expect.
  // Mirrors core's `Flow` type contract (name + non-empty steps[] with id/name/order).
  const validateDefinition = (def: any): string | null => invalidFlowDefinition(def);

  /**
   * A flow this hub received from its parent hub is not this hub's to change
   * (CGLAB-182). The parent owns the definition and re-dispatches it; letting a
   * child edit it would produce a flow that silently reverts on the next
   * dispatch, and letting a child delete it would produce one that silently
   * comes back.
   *
   * SERVER-side on purpose. hub-ui disables the controls and says why, but that
   * is the explanation — this is the control, and it holds for the CLI, a
   * script, or any other client talking to the API.
   *
   * Deliberately NOT applied to org-availability: the definition is the
   * parent's, but which flows this hub offers its own teams is the child's own
   * choice. And it is keyed on the ORIGIN, never the name — a flow the child
   * authored that happens to share a dispatched flow's name is an ordinary
   * local flow, which is exactly what the install-alongside rule produces.
   */
  const PARENT_FLOW_LOCKED =
    'This flow was sent by the parent hub and is managed there. It stays if this hub leaves the group, and becomes editable then.';
  const parentOwned = (row: { source?: string | null }) => row.source === 'parent';

  // ── Project discovery (for assignment UI pickers) ───────────────────────
  // Returns the distinct project ids ever ingested for this org, with the
  // most-recent occurrence timestamp. Used by the hub-ui Assignments panel.
  router.get('/projects', guard, asyncRoute(async (req: Request, res: Response) => {
    // Repo discovery for the assignment UI. The globally-shared identity is the
    // git repo (remote URL), NOT the local per-installation projectId — two
    // clones of the same repo have different projectIds. We therefore surface
    // the distinct, already-sanitized remote URLs seen in this org's events.
    // `projectId` mirrors `remoteUrl` so the existing picker shape still holds;
    // the repo is the pick key.
    const rows = await ctx.db.all<{ remote_url: string; last_seen: string }>(
      `SELECT e.remote_url, MAX(e.occurred_at) AS last_seen
       FROM events e
       WHERE e.org_id = ? AND e.remote_url IS NOT NULL AND e.remote_url != ''
       GROUP BY e.remote_url
       ORDER BY last_seen DESC`,
      [req.session!.orgId],
    );
    res.json(rows.map(r => ({
      projectId: r.remote_url,
      remoteUrl: r.remote_url,
      lastSeen: r.last_seen,
    })));
  }));

  // Built-in default flow — declared BEFORE /flows/:id so the literal ":id"
  // doesn't swallow `/flows/default`.
  router.get('/flows/default', guard, (_req: Request, res: Response) => {
    res.json(DEFAULT_FLOW);
  });

  router.get('/flows', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<FlowRow>(
      'SELECT * FROM flows WHERE org_id = ? ORDER BY updated_at DESC',
      [req.session!.orgId],
    );
    res.json(rows.map(presentFlow));
  }));

  router.post('/flows', guard, asyncRoute(async (req: Request, res: Response) => {
    const definition = req.body?.definition;
    const sourceIn = req.body?.source;
    const source: 'hub' | 'community' = sourceIn === 'community' ? 'community' : 'hub';
    const err = validateDefinition(definition);
    if (err) return res.status(400).json({ error: err });
    const id = randomUUID();
    await ctx.db.run(
      `INSERT INTO flows (id, org_id, name, description, definition_json, source, version, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        id,
        req.session!.orgId,
        definition.name,
        definition.description ?? null,
        JSON.stringify(definition),
        source,
        req.session!.userId ?? null,
      ],
    );
    const row = await ctx.db.get<FlowRow>('SELECT * FROM flows WHERE id = ?', [id]);
    res.status(201).json(presentFlow(row!));
  }));

  // CGLAB-384: what a draft's steps mean, for the flow editor. Declared
  // before /flows/:id; computed with the core functions that validate it.
  router.post('/flows/contract', guard, (req: Request, res: Response) => {
    res.json(describeFlowContract(req.body?.steps));
  });

  router.get('/flows/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    const row = await ctx.db.get<FlowRow>(
      'SELECT * FROM flows WHERE id = ? AND org_id = ?',
      [req.params.id, req.session!.orgId],
    );
    if (!row) return res.status(404).json({ error: 'Flow not found' });
    res.json(presentFlow(row));
  }));

  router.put('/flows/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    const existing = await ctx.db.get<FlowRow>(
      'SELECT * FROM flows WHERE id = ? AND org_id = ?',
      [req.params.id, req.session!.orgId],
    );
    if (!existing) return res.status(404).json({ error: 'Flow not found' });
    if (parentOwned(existing)) return res.status(409).json({ error: PARENT_FLOW_LOCKED });
    let definition = req.body?.definition;
    // CGLAB-380: a step that omits role/checks keeps the stored ones, so an
    // older hub-ui never wipes a contract. Validated after the merge.
    if (definition && typeof definition === 'object' && Array.isArray(definition.steps)) {
      let stored: any[] | undefined;
      try { stored = JSON.parse(existing.definition_json)?.steps; } catch { stored = undefined; }
      definition = { ...definition, steps: mergeStepContracts(definition.steps, stored) };
    }
    const err = validateDefinition(definition);
    if (err) return res.status(400).json({ error: err });
    await ctx.db.run(
      `UPDATE flows
       SET name = ?, description = ?, definition_json = ?, version = version + 1, updated_at = datetime('now')
       WHERE id = ? AND org_id = ?`,
      [
        definition.name,
        definition.description ?? null,
        JSON.stringify(definition),
        req.params.id,
        req.session!.orgId,
      ],
    );
    const row = await ctx.db.get<FlowRow>('SELECT * FROM flows WHERE id = ?', [req.params.id]);
    res.json(presentFlow(row!));
  }));

  router.put('/flows/:id/availability', guard, asyncRoute(async (req: Request, res: Response) => {
    const existing = await ctx.db.get<FlowRow>(
      'SELECT id FROM flows WHERE id = ? AND org_id = ?',
      [req.params.id, req.session!.orgId],
    );
    if (!existing) return res.status(404).json({ error: 'Flow not found' });
    const available = req.body?.available === true;
    await ctx.db.run(
      'UPDATE flows SET org_available = ? WHERE id = ? AND org_id = ?',
      [available ? 1 : 0, req.params.id, req.session!.orgId],
    );
    res.json({ id: req.params.id, orgAvailable: available });
  }));

  router.delete('/flows/:id', guard, asyncRoute(async (req: Request, res: Response) => {
    const owned = await ctx.db.get<{ source: string }>(
      'SELECT source FROM flows WHERE id = ? AND org_id = ?',
      [req.params.id, req.session!.orgId],
    );
    if (owned && parentOwned(owned)) return res.status(409).json({ error: PARENT_FLOW_LOCKED });
    // Refuse to delete a flow that is currently assigned at any scope.
    const assignments = await ctx.db.all<{ scope: string; target_id: string }>(
      'SELECT scope, target_id FROM flow_assignments WHERE org_id = ? AND flow_id = ?',
      [req.session!.orgId, req.params.id],
    );
    if (assignments.length > 0) {
      const summary = assignments
        .map(a => a.scope === 'org' ? 'org default' : `${a.scope} ${a.target_id}`)
        .join(', ');
      return res.status(409).json({
        error: `Flow is currently assigned (${summary}) — clear the assignment(s) first.`,
      });
    }
    const result = await ctx.db.run(
      'DELETE FROM flows WHERE id = ? AND org_id = ?',
      [req.params.id, req.session!.orgId],
    );
    if (result.changes === 0) return res.status(404).json({ error: 'Flow not found' });
    res.json({ ok: true });
  }));

  // ── Flow assignments (multi-scope) ───────────────────────────────────────
  // List shape: array of { scope, targetId, flowId, updatedAt } so hub-ui can
  // render org/project/installation overrides in one pass.
  router.get('/flow-assignments', guard, asyncRoute(async (req: Request, res: Response) => {
    const rows = await ctx.db.all<{ scope: string; target_id: string; flow_id: string; updated_at: string }>(
      'SELECT scope, target_id, flow_id, updated_at FROM flow_assignments WHERE org_id = ? ORDER BY scope, target_id',
      [req.session!.orgId],
    );

    // BUG b976a525: enrich project-scoped rows with their git remote URL so
    // the admin UI can render a recognizable identity instead of a UUID.
    const projectTargetIds = rows
      .filter(r => r.scope === 'project')
      .map(r => r.target_id);
    const remoteByProjectId = new Map<string, string | null>();
    if (projectTargetIds.length > 0) {
      // BUG ab9b39d3: this used a GROUP BY with a correlated subquery in the
      // SELECT list, correlated on `e.org_id`. Postgres rejects an ungrouped
      // outer column inside a subquery ("subquery uses ungrouped column
      // e.org_id from outer query") while SQLite silently allows the bare
      // column — so the route 500'd on every real deployment with the SQLite
      // tests green. Correlating on the grouped `project_id` instead is legal
      // in real Postgres but unsupported by pg-mem, which backs the parity
      // suite, and DISTINCT ON is Postgres-only.
      //
      // So: one bounded LIMIT 1 lookup per assigned project. That is a small
      // fixed number of queries (one per project-scoped assignment, which an
      // admin configures by hand) each returning at most one row — as opposed
      // to a single unbounded query streaming every matching event row into
      // Node, which is what a naive de-correlation would do on the ingestion
      // table. idx_events_org_project_time backs the lookup.
      // Run them concurrently: project-scoped assignment targetIds are not
      // validated on write, so an admin can accumulate a lot of them and a
      // sequential loop would add one round-trip each to every page load.
      // Safe here ONLY because this route opens no transaction — PgAdapter pins
      // a single client for the duration of transaction(), so parallel queries
      // inside one would interleave statements on that client. Don't copy this
      // shape into a transactional path.
      const remotes = await Promise.all(
        projectTargetIds.map(projectId =>
          ctx.db
            .get<{ remote_url: string | null }>(
              `SELECT remote_url
               FROM events
               WHERE org_id = ? AND project_id = ? AND remote_url IS NOT NULL
               ORDER BY occurred_at DESC
               LIMIT 1`,
              [req.session!.orgId, projectId],
            )
            .then(row => [projectId, row?.remote_url ?? null] as const),
        ),
      );
      for (const [projectId, remoteUrl] of remotes) remoteByProjectId.set(projectId, remoteUrl);
    }

    res.json(rows.map(r => ({
      scope: r.scope,
      targetId: r.target_id,
      flowId: r.flow_id,
      updatedAt: r.updated_at,
      remoteUrl: r.scope === 'repo'
        ? r.target_id
        : r.scope === 'project' ? (remoteByProjectId.get(r.target_id) ?? null) : null,
    })));
  }));

  // ── Community registry proxy ────────────────────────────────────────────
  // Mirrors the local server's /registry/flows surface so the FlowEditorModal
  // running inside hub-ui can browse and install community flows without
  // talking to a per-installation agenfk server.
  // CGLAB-138: the repo is no longer a process-wide env constant. Each org
  // resolves its own — the public community registry by default, or a private
  // repo its admin chose. Reads carry the org's token when one applies,
  // because an anonymous fetch 404s on a private repo.
  const GITHUB_API = 'https://api.github.com';

  interface RegistryFlowEntry {
    filename: string;
    name: string;
    author?: string;
    version?: string;
    stepCount: number;
    description?: string;
    steps?: { name: string; label: string }[];
  }

  // ── Per-org registry config (CGLAB-138) ─────────────────────────────
  // The admin of a hub-connected company points the org's flow registry at an
  // EXISTING repo of their own. GET never returns the token — only that one
  // exists — because the UI has no legitimate reason to render a secret.
  router.get('/registry-config', guard, asyncRoute(async (req: Request, res: Response) => {
    res.json(await getRegistryConfig(ctx.db, req.session!.orgId));
  }));

  router.put('/registry-config', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const b = req.body ?? {};

    const repo = typeof b.repo === 'string' ? b.repo.trim() : '';
    if (!isValidRegistrySlug(repo)) {
      return res.status(400).json({ error: 'repo must be "owner/repo" using only letters, digits, dot, dash, underscore' });
    }
    const token = typeof b.token === 'string' && b.token.trim() ? b.token.trim() : null;
    const current = await getRegistryConfig(ctx.db, orgId);
    // Validate the RAW value, not the trimmed one. `trim()` strips a trailing
    // newline, and `$` in a JS regex matches before a trailing newline, so
    // validating post-trim would wave "main\n" straight through into the
    // column. The trim below is for storage, not for the decision.
    if (b.branch !== undefined && !isValidRegistryBranch(b.branch)) {
      return res.status(400).json({ error: 'branch must be a git ref name: letters, digits, dot, dash, underscore, and internal slashes' });
    }
    const branch = typeof b.branch === 'string' && b.branch.trim() ? b.branch.trim() : current.branch;
    const toPublic = repo === PUBLIC_REGISTRY_REPO;

    // A private target is unreadable by the fleet without a token and
    // un-writable by the copy. Refuse before touching GitHub.
    if (!toPublic && !token && !current.hasToken) {
      return res.status(400).json({ error: 'a private registry repo requires a GitHub token with contents:write on it' });
    }

    // Act with a freshly supplied token, else the stored one.
    let effectiveToken = token;
    if (!effectiveToken && !toPublic) {
      effectiveToken = await registryToken(ctx.db, orgId, ctx.config.secretKey);
    }

    // FAIL THE SAVE: probe write access BEFORE persisting anything, so an
    // admin is never left believing the org points at a repo it cannot write.
    if (!toPublic) {
      const probe = await probeWriteAccess(fetch, repo, effectiveToken!);
      if (!probe.ok) {
        return res.status(422).json({ error: `cannot write to ${repo}: ${probe.error}. No changes were saved.` });
      }
    }

    // Moving back to public needs NO reverse copy — the community flows are
    // already public, and writing them into a repo the org has no relationship
    // with would be pointless and would leak the org's credential in the diff.
    if (toPublic) {
      await saveRegistryConfig(ctx.db, orgId, { repo, branch, token, secretKey: ctx.config.secretKey, copiedAt: null });
      res.json({ ...(await getRegistryConfig(ctx.db, orgId)), copied: 0, failed: [] });
      return;
    }

    // One-time copy of the community flows present at switch time. A failed
    // copy does NOT roll the setting back: the repo is reachable (we just
    // probed it) and `sync` exists to finish the job. Rolling back would
    // strand the org with a half-copied repo and no way to complete it.
    const copy = await copyCommunityFlows(
      fetch, PUBLIC_REGISTRY_REPO, current.branch, repo, branch,
      effectiveToken!, `hub:${orgId}`,
    );

    await saveRegistryConfig(ctx.db, orgId, {
      repo, branch, token, secretKey: ctx.config.secretKey,
      copiedAt: new Date().toISOString(),
    });
    res.json({
      ...(await getRegistryConfig(ctx.db, orgId)),
      copied: copy.copied, skipped: copy.skipped, failed: copy.failed, truncated: copy.truncated,
    });
  }));

  // Re-run the copy after a partial or failed one. Tops up the repo the org
  // already points at; does not re-probe-and-switch.
  router.post('/registry-config/sync', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const cfg = await getRegistryConfig(ctx.db, orgId);
    if (cfg.isPublic) {
      return res.status(409).json({ error: 'the org is on the public registry - there is nowhere to copy to' });
    }
    const token = await registryToken(ctx.db, orgId, ctx.config.secretKey);
    if (!token) return res.status(409).json({ error: 'no registry token stored for this org' });

    const copy = await copyCommunityFlows(
      fetch, PUBLIC_REGISTRY_REPO, cfg.branch, cfg.repo, cfg.branch, token, `hub:${orgId}`,
    );
    await saveRegistryConfig(ctx.db, orgId, {
      repo: cfg.repo, branch: cfg.branch, secretKey: ctx.config.secretKey,
      copiedAt: new Date().toISOString(),
    });
    res.json({ copied: copy.copied, skipped: copy.skipped, failed: copy.failed, truncated: copy.truncated });
  }));

  // ── Open pull requests on the org's registry (CGLAB-368) ─────────────
  // What installations have published (CGLAB-367) and is waiting for review.
  // Read-only here: every entry links to GitHub, where review and merge
  // happen. An org still on the public community registry has no repo of its
  // own to review, so it is told so rather than shown every community PR.
  router.get('/registry/pulls', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const cfg = await getRegistryConfig(ctx.db, orgId);
    if (cfg.isPublic) {
      res.json({ repo: cfg.repo, branch: cfg.branch, isPublic: true, pulls: [] });
      return;
    }
    let token: string | null;
    try {
      token = await registryToken(ctx.db, orgId, ctx.config.secretKey);
    } catch {
      // A rotated hub secret leaves a stored token that cannot be read.
      res.status(409).json({ error: `the stored GitHub token for ${cfg.repo} cannot be decrypted; re-enter it in Admin > Flows`, repo: cfg.repo });
      return;
    }
    if (!token) {
      res.status(409).json({ error: `no GitHub token is stored for the org registry ${cfg.repo}`, repo: cfg.repo });
      return;
    }
    const listed = await listRegistryPulls(fetch, cfg.repo, cfg.branch, token);
    if (!listed.ok) {
      // Never 200-with-empty: "nothing to review" is a claim, and a failure
      // must not make it.
      res.status(502).json({ error: listed.error, repo: cfg.repo });
      return;
    }
    res.json({
      repo: cfg.repo, branch: cfg.branch, isPublic: false, pulls: listed.pulls,
      truncated: listed.truncated, allUrl: `https://github.com/${cfg.repo}/pulls`,
    });
  }));


  router.get('/registry/flows', guard, asyncRoute(async (req: Request, res: Response) => {
    const resolved = await resolveRegistrySource(
      ctx.db, req.session!.orgId, ctx.config.secretKey, req.query?.source,
    );
    if (!resolved.ok) return res.status(400).json({ error: resolved.error });
    const { repo, branch, token } = resolved;
    const url = `${GITHUB_API}/repos/${repo}/contents/flows?ref=${encodeURIComponent(branch)}`;
    try {
      const resp = await fetch(url, { headers: ghHeaders(token) });
      if (resp.status === 404) return res.json([]);
      if (!resp.ok) return res.status(resp.status).json({ error: 'Failed to fetch registry' });
      const entries: any = await resp.json();
      if (!Array.isArray(entries)) return res.json([]);
      const jsonFiles = entries.filter((e: any) => e.type === 'file' && e.name.endsWith('.json'));
      const flows: RegistryFlowEntry[] = await Promise.all(
        jsonFiles.map(async (file: any) => {
          try {
            const r = await fetch(file.download_url, { headers: ghHeaders(token) });
            if (!r.ok) throw new Error(`download ${r.status}`);
            const content: any = await r.json();
            return {
              filename: file.name,
              name: content.name ?? file.name.replace('.json', ''),
              author: content.author,
              version: content.version,
              stepCount: Array.isArray(content.steps) ? content.steps.length : 0,
              description: content.description,
              steps: Array.isArray(content.steps)
                ? content.steps.map((s: any) => ({ name: s.name ?? '', label: s.label ?? s.name ?? '' }))
                : undefined,
            };
          } catch {
            return { filename: file.name, name: file.name.replace('.json', ''), stepCount: 0 };
          }
        }),
      );
      res.json(flows);
    } catch (e: any) {
      res.status(502).json({ error: 'Failed to fetch registry', detail: e?.message });
    }
  }));

  // ── Install from registry into the org's flows table (source='community') ──
  router.post('/flows/install', guard, asyncRoute(async (req: Request, res: Response) => {
    const filename = typeof req.body?.filename === 'string' ? req.body.filename : null;
    if (!filename) return res.status(400).json({ error: 'filename is required' });
    const resolved = await resolveRegistrySource(
      ctx.db, req.session!.orgId, ctx.config.secretKey, req.body?.source,
    );
    if (!resolved.ok) return res.status(400).json({ error: resolved.error });
    const { repo, branch, token } = resolved;
    const url = `${GITHUB_API}/repos/${repo}/contents/flows/${encodeURIComponent(filename)}?ref=${encodeURIComponent(branch)}`;
    try {
      const r = await fetch(url, { headers: ghHeaders(token) });
      if (!r.ok) return res.status(r.status).json({ error: 'Failed to fetch registry file' });
      const fileInfo: any = await r.json();
      const rawContent = Buffer.from(fileInfo.content, 'base64').toString('utf8');
      const flowData = JSON.parse(rawContent);

      // Fresh anchors, each step's contract kept: the same transform as the
      // local server's /registry/flows/install, so installed flows behave
      // identically wherever they land. An invalid contract is refused whole.
      const steps = registryInstallSteps(flowData.steps, randomUUID);
      const contractErrors = flowChecksErrors(steps);
      if (contractErrors.length) return res.status(422).json({ error: `The registry flow cannot be installed: ${contractErrors.join(' ')}` });
      const definition = {
        name: flowData.name ?? filename.replace('.json', ''),
        description: flowData.description ?? '',
        steps,
        // 281adef0: where the flow runs the suite travels with it.
        ...(flowData.verifyAt === 'parent' ? { verifyAt: 'parent' } : {}),
        ...(flowData?.verifyAtScope === 'project' ? { verifyAtScope: 'project' } : {}),
      };

      const id = randomUUID();
      await ctx.db.run(
        `INSERT INTO flows (id, org_id, name, description, definition_json, source, version, created_by_user_id)
         VALUES (?, ?, ?, ?, ?, 'community', 1, ?)`,
        [id, req.session!.orgId, definition.name, definition.description, JSON.stringify(definition), req.session!.userId ?? null],
      );
      const row = await ctx.db.get<FlowRow>('SELECT * FROM flows WHERE id = ?', [id]);
      res.status(201).json(presentFlow(row!));
    } catch (e: any) {
      res.status(502).json({ error: 'Failed to install flow', detail: e?.message });
    }
  }));

  router.put('/flow-assignments', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const body = req.body ?? {};
    // Default scope to 'org' for legacy callers that send only `{ flowId }`.
    const scope: 'org' | 'repo' | 'project' | 'installation' = body.scope ?? 'org';
    if (!['org', 'repo', 'project', 'installation'].includes(scope)) {
      return res.status(400).json({ error: "scope must be 'org', 'repo', 'project', or 'installation'" });
    }
    // Repo targets are normalized to the canonical remote-URL key so admin
    // writes collide with the client's resolution path and event remote_urls.
    const rawTarget: string = scope === 'org' ? '' : (body.targetId ?? '');
    const targetId: string = scope === 'repo' ? sanitizeRemoteUrl(rawTarget) : rawTarget;
    if (scope !== 'org' && !targetId) {
      return res.status(400).json({ error: `targetId is required for scope='${scope}'` });
    }
    const flowId = body.flowId;

    // Clear path: flowId === null deletes the assignment row.
    if (flowId === null) {
      await ctx.db.run(
        'DELETE FROM flow_assignments WHERE org_id = ? AND scope = ? AND target_id = ?',
        [orgId, scope, targetId],
      );
      return res.json({ scope, targetId: targetId || null, flowId: null });
    }
    if (typeof flowId !== 'string' || !flowId) {
      return res.status(400).json({ error: 'flowId must be a string or null' });
    }

    // Validate flowId belongs to this org.
    const owned = await ctx.db.get<FlowRow>(
      'SELECT id FROM flows WHERE id = ? AND org_id = ?',
      [flowId, orgId],
    );
    if (!owned) return res.status(404).json({ error: 'Flow not found in this org' });

    // Validate targetId for installation scope.
    if (scope === 'installation') {
      const inst = await ctx.db.get<{ id: string }>(
        'SELECT id FROM installations WHERE id = ? AND org_id = ?',
        [targetId, orgId],
      );
      if (!inst) return res.status(404).json({ error: 'Installation not found in this org' });
    }
    // Project scope: project ids are not enforced here — the events table is
    // the only source of project ids and we don't want to refuse pre-creating
    // an override before any event has been ingested. Validation could be added
    // later via /v1/admin/projects discovery.

    await ctx.db.transaction(async () => {
      await ctx.db.run(
        'DELETE FROM flow_assignments WHERE org_id = ? AND scope = ? AND target_id = ?',
        [orgId, scope, targetId],
      );
      await ctx.db.run(
        `INSERT INTO flow_assignments (org_id, scope, target_id, flow_id, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?)`,
        [orgId, scope, targetId, flowId, req.session!.userId ?? null],
      );
      if (scope === 'org') {
        await ctx.db.run('UPDATE flows SET org_available = ? WHERE id = ? AND org_id = ?', [1, flowId, orgId]);
      }
    });
    res.json({ scope, targetId: targetId || null, flowId });
  }));

  // ── Fleet upgrade directives (Story 2 of EPIC 541c12b3) ────────────────
  // Strict semver allowlist mirrors the CLI's SEMVER_TAG_RE — a directive's
  // targetVersion is interpolated into shell calls on the fleet side
  // (gh release view / git tag), so we never accept anything else.
  const SEMVER_TAG_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

  // GET /v1/admin/upgrade/available-versions — versions an admin can target,
  // sourced from the public agenfk GitHub release list and filtered to
  // releases >= the org's fleet floor (the oldest agenfk_version any
  // installation in this org has reported). Sorted newest → oldest.
  router.get('/upgrade/available-versions', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    // Admin-triggered cache invalidation: ?refresh=1 lets an admin force a
    // fresh fetch right after a new release is cut, instead of waiting for
    // the in-memory TTL to expire.
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    if (refresh) resetAgenfkReleaseCache();
    let releases: string[];
    try {
      releases = await getAgenfkReleases();
    } catch (e: any) {
      return res.status(503).json({ error: `Could not fetch release list: ${e?.message ?? e}` });
    }

    // ?unfiltered=1 skips the fleet floor. The floor is the oldest version
    // among THIS org's own installations, which is the right bound for the
    // fleet form and the wrong one for a group upgrade: a parent never sees a
    // child's installations, so its own floor says nothing about theirs, and
    // a parent whose own fleet is on the newest release could otherwise not
    // pin children to anything older (CGLAB-360). POST /upgrade-dispatches
    // only requires the release to exist.
    const unfiltered = req.query.unfiltered === '1' || req.query.unfiltered === 'true';
    const versionRows = unfiltered ? [] : await ctx.db.all<{ agenfk_version: string }>(
      `SELECT agenfk_version FROM installations
        WHERE org_id = ? AND agenfk_version IS NOT NULL AND agenfk_version <> ''`,
      [orgId],
    );
    const fleetFloor = versionRows.length === 0
      ? null
      : versionRows
          .map(r => r.agenfk_version)
          .reduce((oldest, v) => (compareSemver(v, oldest) < 0 ? v : oldest));

    const filtered = fleetFloor
      ? releases.filter(v => compareSemver(v, fleetFloor) >= 0)
      : releases.slice();
    filtered.sort((a, b) => compareSemver(b, a)); // newest → oldest

    res.json({ versions: filtered, fleetFloor });
  }));

  router.post('/upgrade', guard, asyncRoute(async (req: Request, res: Response) => {
    const { targetVersion, scope, confirmDowngrade } = req.body ?? {};
    if (typeof targetVersion !== 'string' || !SEMVER_TAG_RE.test(targetVersion)) {
      return res.status(400).json({ error: 'targetVersion must be a semver string (e.g. 0.3.1 or 0.3.0-beta.22)' });
    }
    if (!scope || (scope.type !== 'all' && scope.type !== 'installation' && scope.type !== 'installations')) {
      return res.status(400).json({ error: "scope.type must be 'all', 'installation', or 'installations'" });
    }
    if (scope.type === 'installation' && (typeof scope.installationId !== 'string' || !scope.installationId)) {
      return res.status(400).json({ error: 'scope.installationId required when scope.type=installation' });
    }
    if (scope.type === 'installations') {
      if (!Array.isArray(scope.installationIds) || scope.installationIds.length === 0
          || !scope.installationIds.every((id: unknown) => typeof id === 'string' && id.length > 0)) {
        return res.status(400).json({ error: 'scope.installationIds must be a non-empty array of strings when scope.type=installations' });
      }
    }

    const releaseExists = ctx.config.releaseExists ?? defaultReleaseExists;
    const exists = await releaseExists(targetVersion);
    if (!exists) {
      return res.status(422).json({ error: `Release ${targetVersion} not found` });
    }

    const orgId = req.session!.orgId;
    type Inst = { id: string; agenfk_version: string | null };
    let installations: Inst[];
    if (scope.type === 'all') {
      // The rules (skip hidden people's machines, CGLAB-31; skip retired ones,
      // CGLAB-64) now live in services/fleetUpgrade so the child-hub fan-out
      // for a group upgrade uses the SAME definition of "which machines count"
      // rather than a second copy that can drift from this one. The policy
      // stays here: an admin naming a machine explicitly still gets a 409
      // below, where a child hub skips and reports instead.
      installations = await eligibleInstallations(ctx.db, orgId);
    } else if (scope.type === 'installation') {
      const inst = await ctx.db.get<Inst>(
        'SELECT id, agenfk_version FROM installations WHERE id = ? AND org_id = ?',
        [scope.installationId, orgId],
      );
      if (!inst) return res.status(404).json({ error: 'Installation not found in this org' });
      installations = [inst];
    } else {
      // 'installations' — subset of the fleet. Refuse the whole batch if any
      // requested id is missing in this org so we never silently drop one.
      const ids: string[] = scope.installationIds;
      const placeholders = ids.map(() => '?').join(',');
      installations = await ctx.db.all<Inst>(
        `SELECT id, agenfk_version FROM installations WHERE org_id = ? AND id IN (${placeholders})`,
        [orgId, ...ids],
      );
      if (installations.length !== ids.length) {
        const found = new Set(installations.map(i => i.id));
        const missing = ids.filter(id => !found.has(id));
        return res.status(404).json({ error: 'One or more installations not found in this org', missing });
      }
    }

    // CGLAB-31: explicitly targeting a hidden person's installation is
    // rejected — the admin must unhide the person first. (scope=all silently
    // skips them above; an explicit name is a deliberate act we refuse.)
    if (installations.length > 0) {
      const ids = installations.map(i => i.id);
      const placeholders = ids.map(() => '?').join(',');
      const hiddenTargets = await ctx.db.all<{ id: string }>(
        `SELECT i.id FROM installations i
          JOIN hidden_users h ON h.org_id = i.org_id AND h.user_key = lower(i.git_email)
          WHERE i.org_id = ? AND i.id IN (${placeholders})`,
        [orgId, ...ids],
      );
      if (hiddenTargets.length > 0) {
        return res.status(409).json({
          error: 'One or more installations belong to a hidden person. Unhide them first to target their installations.',
          hidden: hiddenTargets.map(t => t.id),
        });
      }
      // Same treatment for retired installations: scope=all skips them, an
      // explicit name is a deliberate act we refuse rather than silently queue
      // work a revoked key can never collect. (CGLAB-64.)
      const retiredTargets = await ctx.db.all<{ id: string }>(
        `SELECT id FROM installations
          WHERE org_id = ? AND retired_at IS NOT NULL AND id IN (${placeholders})`,
        [orgId, ...ids],
      );
      if (retiredTargets.length > 0) {
        return res.status(409).json({
          error: 'One or more installations are retired. Restore them first to target them.',
          retired: retiredTargets.map(t => t.id),
        });
      }
    }

    // Story 5: single-pending guard. Refuse if any in-scope installation
    // already has a pending or in_progress target on a prior directive.
    if (installations.length > 0) {
      const ids = installations.map(i => i.id);
      const placeholders = ids.map(() => '?').join(',');
      const conflicts = await ctx.db.all<{ installation_id: string; directive_id: string }>(
        `SELECT t.installation_id, t.directive_id
         FROM upgrade_directive_targets t
         JOIN upgrade_directives d ON d.id = t.directive_id
         WHERE d.org_id = ?
           AND t.installation_id IN (${placeholders})
           AND t.state IN ('pending', 'in_progress')`,
        [orgId, ...ids],
      );
      // NB: the child-hub fan-out asks the same question through
      // inFlightInstallationIds in services/fleetUpgrade. This one also needs
      // WHICH directive conflicts, to name it in the 409, so it keeps its own
      // projection over the identical predicate.
      if (conflicts.length > 0) {
        return res.status(409).json({
          error: 'One or more installations already have an upgrade in progress',
          conflicts: conflicts.map(c => ({
            installationId: c.installation_id,
            conflictingDirectiveId: c.directive_id,
          })),
        });
      }
    }

    // Story 5: downgrade confirmation. Compare against each installation's
    // last-known agenfk_version; if the target moves any of them backwards,
    // require confirmDowngrade=true.
    if (confirmDowngrade !== true) {
      const downgrades: Array<{ installationId: string; currentVersion: string; targetVersion: string }> = [];
      for (const inst of installations) {
        if (inst.agenfk_version && compareSemver(targetVersion, inst.agenfk_version) < 0) {
          downgrades.push({
            installationId: inst.id,
            currentVersion: inst.agenfk_version,
            targetVersion,
          });
        }
      }
      if (downgrades.length > 0) {
        return res.status(409).json({
          error: 'Directive would downgrade one or more installations. Re-submit with confirmDowngrade=true to proceed.',
          downgrades,
        });
      }
    }

    const directiveId = randomUUID();
    const requestIp = (req.ip || req.socket?.remoteAddress || '').toString();
    let createdByEmail: string | null = null;
    if (req.session?.userId) {
      const u = await ctx.db.get<{ email: string }>(
        'SELECT email FROM users WHERE id = ?',
        [req.session.userId],
      );
      createdByEmail = u?.email ?? null;
    }
    await ctx.db.transaction(async () => {
      await ctx.db.run(
        `INSERT INTO upgrade_directives
           (id, org_id, target_version, scope_type, scope_id, created_by_user_id, created_by_email, request_ip)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          directiveId, orgId, targetVersion,
          // scope_id captures the single id for the legacy 'installation' shape.
          // For 'all' and 'installations' (subset) the actual targets live in
          // upgrade_directive_targets — scope_id stays null and the
          // directive's scope_type is the audit label.
          scope.type, scope.type === 'installation' ? scope.installationId : null,
          req.session!.userId ?? null,
          createdByEmail,
          requestIp,
        ],
      );
      for (const inst of installations) {
        await ctx.db.run(
          `INSERT INTO upgrade_directive_targets (directive_id, installation_id, state)
           VALUES (?, ?, 'pending')`,
          [directiveId, inst.id],
        );
      }
    });

    res.status(201).json({ directiveId, targetVersion, targetCount: installations.length });
  }));

  router.get('/upgrade', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const directives = await ctx.db.all<{
      id: string; target_version: string; scope_type: string; scope_id: string | null;
      created_by_user_id: string | null; created_by_email: string | null; request_ip: string | null;
      created_at: string; expires_at: string | null;
    }>(
      `SELECT id, target_version, scope_type, scope_id, created_by_user_id, created_by_email, request_ip, created_at, expires_at
       FROM upgrade_directives WHERE org_id = ? ORDER BY created_at DESC`,
      [orgId],
    );
    const out: any[] = [];
    for (const d of directives) {
      // Identity comes from the installations row, which ingest refreshes from
      // every event's actor. The api_key label the UI used to prefer is a
      // snapshot from issue time and goes stale — an install that had no git
      // email when it redeemed its invite kept showing invite:<osuser> forever.
      const targets = await ctx.db.all<{
        installation_id: string; state: string;
        attempted_at: string | null; finished_at: string | null;
        result_version: string | null; error_message: string | null;
        agenfk_version: string | null; agenfk_version_updated_at: string | null;
        git_name: string | null; git_email: string | null; os_user: string | null;
      }>(
        `SELECT t.installation_id, t.state, t.attempted_at, t.finished_at, t.result_version, t.error_message,
                i.agenfk_version, i.agenfk_version_updated_at,
                i.git_name, i.git_email, i.os_user
         FROM upgrade_directive_targets t
         LEFT JOIN installations i ON i.id = t.installation_id
         WHERE t.directive_id = ?`,
        [d.id],
      );
      const progress = { pending: 0, in_progress: 0, succeeded: 0, failed: 0, cancelled: 0 };
      for (const t of targets) {
        if (t.state in progress) (progress as any)[t.state] = Number((progress as any)[t.state]) + 1;
      }
      out.push({
        directiveId: d.id,
        targetVersion: d.target_version,
        scope: { type: d.scope_type, installationId: d.scope_id },
        createdAt: d.created_at,
        createdByUserId: d.created_by_user_id,
        createdByEmail: d.created_by_email,
        requestIp: d.request_ip,
        expiresAt: d.expires_at,
        progress,
        targets: targets.map(t => ({
          installationId: t.installation_id,
          state: t.state,
          attemptedAt: t.attempted_at,
          finishedAt: t.finished_at,
          resultVersion: t.result_version,
          errorMessage: t.error_message,
          agenfkVersion: t.agenfk_version,
          agenfkVersionUpdatedAt: t.agenfk_version_updated_at,
          gitName: t.git_name ?? null,
          gitEmail: t.git_email ?? null,
          osUser: t.os_user ?? null,
        })),
      });
    }
    res.json({ directives: out });
  }));

  /**
   * The most hubs one dispatch may name.
   *
   * childHubIds is caller-supplied and was unbounded, so a 50k-element array
   * became a 50k-row IN list on one authenticated admin request. Well above any
   * real group, and below SQLite's 999-variable statement limit once the org id
   * is added.
   */
  const MAX_DISPATCH_TARGETS = 500;

  /**
   * The ids a dispatch body names, or the reason it is not usable.
   *
   * A non-string or empty element is REFUSED rather than filtered out. Quietly
   * dropping it is the same defect as quietly dropping an unknown hub — the
   * admin names two hubs, one is `null` from a client bug, and a dispatch to one
   * hub comes back 200 as though both had been targeted.
   */
  function readDispatchTargetIds(raw: unknown): { ids: string[] } | { error: string } {
    if (!Array.isArray(raw)) return { ids: [] };
    if (raw.some(v => typeof v !== 'string' || !v)) {
      return { error: 'childHubIds must contain only non-empty strings' };
    }
    if (raw.length > MAX_DISPATCH_TARGETS) {
      return { error: `childHubIds may name at most ${MAX_DISPATCH_TARGETS} hubs` };
    }
    // De-duplicated: a repeated id from a multi-select is an ordinary client
    // bug, and without this the second target insert violates PRIMARY KEY
    // (dispatch_id, child_hub_id), rolls the transaction back and turns it
    // into a 500.
    return { ids: Array.from(new Set(raw as string[])) };
  }

  /**
   * The ids a 'selected' dispatch cannot target, in the order they were named.
   *
   * Both dispatch kinds — flows and group upgrades — name hubs the same way and
   * must refuse the same way. An id from another org, a typo, or a hub that
   * detached since the picker loaded belongs here. Skipping those silently
   * creates a dispatch with no target rows, which the directive feed can never
   * serve to anyone and which reads in the admin listing exactly like an 'all'
   * dispatch nobody has polled yet.
   *
   * One query, not one per id — the shape POST /upgrade already uses for the
   * same question.
   */
  async function untargetableChildHubs(orgId: string, ids: string[]): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await ctx.db.all<{ id: string }>(
      `SELECT id FROM child_hubs
        WHERE org_id = ? AND detached_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`,
      [orgId, ...ids],
    );
    const found = new Set(rows.map(r => r.id));
    return ids.filter(id => !found.has(id));
  }

  /**
   * Write one target row, but only for a hub that is STILL targetable.
   *
   * The validation above runs before the transaction, so a hub that detaches in
   * between would otherwise get a target row anyway: there is no foreign key on
   * flow_dispatch_targets.child_hub_id, the insert cannot fail, and the feed's
   * predicate matches that row forever — the dispatch sits half-pending on the
   * board with no hub able to answer it. Putting the condition in the STATEMENT
   * is the same rule the detach route insists on for itself.
   *
   * Returns false when the race was lost, so the caller can abandon the batch.
   */
  async function insertDispatchTarget(
    table: 'flow_dispatch_targets' | 'upgrade_dispatch_targets',
    dispatchId: string, childHubId: string, orgId: string, now: string,
  ): Promise<boolean> {
    const r = await ctx.db.run(
      // The CASTs are load-bearing on Postgres: in an INSERT ... SELECT the
       // parameter types are resolved from the SELECT list, not from the target
       // columns, so an un-cast placeholder arrives as text and the insert is
       // refused ("column updated_at is of type timestamp with time zone but
       // expression is of type text"). SQLite gives TIMESTAMPTZ numeric
       // affinity, which leaves an ISO string untouched, so the same statement
       // works on both. The pg parity test for a 'selected' dispatch exists
       // because this broke the moment it was written.
      `INSERT INTO ${table} (dispatch_id, child_hub_id, state, updated_at)
       SELECT CAST(? AS TEXT), id, 'pending', CAST(? AS TIMESTAMPTZ) FROM child_hubs
        WHERE id = ? AND org_id = ? AND detached_at IS NULL`,
      [dispatchId, now, childHubId, orgId],
    );
    return r.changes > 0;
  }

  const CHILD_HUBS_NOT_TARGETABLE = 'One or more child hubs are not in this group, or have detached';
  /** Thrown inside the dispatch transaction to roll it back; see insertDispatchTarget. */
  class TargetVanished extends Error {
    constructor(readonly childHubId: string) { super(`child hub ${childHubId} detached mid-dispatch`); }
  }

  // POST /v1/admin/upgrade/:directiveId/cancel — admin-driven cancel for a
  // pending directive. Flips every target still in 'pending' to 'cancelled';
  // leaves in_progress/succeeded/failed alone (those flights have already
  // started or finished — we cannot recall them). Idempotent.
  //
  // Body { force: true } additionally flips 'in_progress' targets to
  // 'cancelled' (BUG 5707f067): an agent that died mid-upgrade — or whose
  // terminal fleet:upgrade:* event was lost — otherwise wedges its
  // installation forever, since the single-pending guard on POST /upgrade
  // treats in_progress as active. Force-cancelled rows get finished_at and
  // an error_message so the admin view shows when and why they were closed.
  // succeeded/failed targets are never touched, with or without force.
  /**
   * Flow dispatch (CGLAB-182): send one of this org's flows to its child hubs.
   *
   * `scope: 'all'` is stored as intent, NOT expanded into a target list, because
   * it means every current AND FUTURE child hub — a hub enrolling next month
   * must receive it on its first poll. `scope: 'selected'` names hubs up front,
   * so its targets are written here.
   */
  router.post('/flow-dispatches', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const flowId = typeof req.body?.flowId === 'string' ? req.body.flowId : '';
      const scope = req.body?.scope === 'selected' ? 'selected' : req.body?.scope === 'all' ? 'all' : null;
      if (!scope) return res.status(400).json({ error: "scope must be 'all' or 'selected'" });

      // The flow must be one this org owns — dispatching by id alone would let
      // an admin push another tenant's flow into their own group.
      const flow = await ctx.db.get<{ id: string; version: number; definition_json: string }>(
        'SELECT id, version, definition_json FROM flows WHERE id = ? AND org_id = ?', [flowId, orgId],
      );
      if (!flow) return res.status(404).json({ error: 'Flow not found' });

      const parsed = readDispatchTargetIds(req.body?.childHubIds);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      const ids = parsed.ids;
      if (scope === 'selected' && !ids.length) {
        return res.status(400).json({ error: 'childHubIds is required when scope is selected' });
      }
      if (scope === 'selected') {
        const missing = await untargetableChildHubs(orgId, ids);
        if (missing.length) {
          return res.status(404).json({ error: CHILD_HUBS_NOT_TARGETABLE, missing });
        }
      }

      const dispatchId = randomUUID();
      const now = new Date().toISOString();
      // Denormalised for the audit trail, the same way model mappings and
      // upgrade directives do it — the user row may be gone by the time anyone
      // reads back who sent this flow to the group.
      const actor = await ctx.db.get<{ email: string }>(
        'SELECT email FROM users WHERE id = ?', [req.session!.userId],
      );
      await ctx.db.transaction(async () => {
        await ctx.db.run(
          `INSERT INTO flow_dispatches (id, org_id, flow_id, flow_version, definition_json, scope_type,
                                        created_by_user_id, created_by_email, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [dispatchId, orgId, flow.id, Number(flow.version), flow.definition_json, scope,
           req.session!.userId ?? null, actor?.email ?? null, now],
        );
        if (scope === 'selected') {
          for (const id of ids) {
            if (!await insertDispatchTarget('flow_dispatch_targets', dispatchId, id, orgId, now)) {
              throw new TargetVanished(id);
            }
          }
        }
      });
      res.json({ id: dispatchId, flowId: flow.id, flowVersion: Number(flow.version), scope });
    } catch (err) {
      if (err instanceof TargetVanished) {
        return res.status(409).json({ error: CHILD_HUBS_NOT_TARGETABLE, missing: [err.childHubId] });
      }
      next(err);
    }
  });

  router.get('/flow-dispatches', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const rows = await ctx.db.all<any>(
        `SELECT id, flow_id, flow_version, scope_type, created_by_email, created_at, cancelled_at
         FROM flow_dispatches WHERE org_id = ? ORDER BY created_at DESC`, [orgId],
      );
      const targets = await ctx.db.all<any>(
        `SELECT t.dispatch_id, t.child_hub_id, t.state, t.detail, t.updated_at, c.name
         FROM flow_dispatch_targets t
         JOIN flow_dispatches d ON d.id = t.dispatch_id
         LEFT JOIN child_hubs c ON c.id = t.child_hub_id
         WHERE d.org_id = ?`, [orgId],
      );
      const byDispatch = new Map<string, any[]>();
      for (const t of targets) {
        const list = byDispatch.get(t.dispatch_id) ?? [];
        list.push({
          childHubId: t.child_hub_id,
          name: t.name ?? t.child_hub_id,
          state: t.state,
          detail: t.detail ?? null,
          updatedAt: isoOrNull(t.updated_at),
        });
        byDispatch.set(t.dispatch_id, list);
      }
      res.json({
        dispatches: rows.map(r => ({
          id: r.id,
          flowId: r.flow_id,
          flowVersion: Number(r.flow_version),
          scope: r.scope_type,
          createdByEmail: r.created_by_email ?? null,
          createdAt: isoOrNull(r.created_at),
          cancelledAt: isoOrNull(r.cancelled_at),
          // Under scope 'all' a target appears only once a hub has been served,
          // so an empty list means "nobody has polled yet", not "nobody is targeted".
          targets: byDispatch.get(r.id) ?? [],
        })),
      });
    } catch (err) { next(err); }
  });

  /**
   * A child's report detail is a JSON blob of counts and skip reasons. It is
   * read back as an object where possible, and as a bare string when it is
   * not — an older child, or a plain message, must not break the board.
   */
  const parseTargetDetail = (raw: unknown): unknown => {
    if (typeof raw !== 'string' || !raw) return null;
    try { return JSON.parse(raw); } catch { return raw; }
  };

  // ── Group upgrades (CGLAB-183) ───────────────────────────────────────────
  //
  // The parent names a target version; each child hub fans it out over its OWN
  // installations. Deliberately the same shape as flow dispatch, including the
  // rule that serving a directive is not the upgrade landing.

  router.post('/upgrade-dispatches', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const targetVersion = typeof req.body?.targetVersion === 'string' ? req.body.targetVersion : '';
      if (!SEMVER_TAG_RE.test(targetVersion)) {
        return res.status(400).json({ error: 'targetVersion must be a semver string (e.g. 0.3.1 or 0.3.0-beta.22)' });
      }
      const scope = req.body?.scope === 'selected' ? 'selected' : req.body?.scope === 'all' ? 'all' : null;
      if (!scope) return res.status(400).json({ error: "scope must be 'all' or 'selected'" });

      const parsed = readDispatchTargetIds(req.body?.childHubIds);
      if ('error' in parsed) return res.status(400).json({ error: parsed.error });
      const ids = parsed.ids;
      if (scope === 'selected' && !ids.length) {
        return res.status(400).json({ error: 'childHubIds is required when scope is selected' });
      }
      if (scope === 'selected') {
        const missing = await untargetableChildHubs(orgId, ids);
        if (missing.length) {
          return res.status(404).json({ error: CHILD_HUBS_NOT_TARGETABLE, missing });
        }
      }

      // The same allowlist gate POST /upgrade applies, and applied HERE rather
      // than on each child: a version that does not exist should be refused
      // where the admin who typed it can read the error, not discovered by a
      // child hub in the middle of the night.
      const releaseExists = ctx.config.releaseExists ?? defaultReleaseExists;
      if (!(await releaseExists(targetVersion))) {
        return res.status(422).json({ error: `Release ${targetVersion} not found` });
      }

      const dispatchId = randomUUID();
      const now = new Date().toISOString();
      const actor = await ctx.db.get<{ email: string }>(
        'SELECT email FROM users WHERE id = ?', [req.session!.userId],
      );
      const confirmDowngrade = req.body?.confirmDowngrade === true;
      await ctx.db.transaction(async () => {
        await ctx.db.run(
          `INSERT INTO upgrade_dispatches (id, org_id, target_version, scope_type, confirm_downgrade,
                                           created_by_user_id, created_by_email, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [dispatchId, orgId, targetVersion, scope, confirmDowngrade ? 1 : 0,
           req.session!.userId ?? null, actor?.email ?? null, now],
        );
        if (scope === 'selected') {
          for (const id of ids) {
            if (!await insertDispatchTarget('upgrade_dispatch_targets', dispatchId, id, orgId, now)) {
              throw new TargetVanished(id);
            }
          }
        }
      });
      res.json({ id: dispatchId, targetVersion, scope, confirmDowngrade });
    } catch (err) {
      if (err instanceof TargetVanished) {
        return res.status(409).json({ error: CHILD_HUBS_NOT_TARGETABLE, missing: [err.childHubId] });
      }
      next(err);
    }
  });

  router.get('/upgrade-dispatches', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const rows = await ctx.db.all<any>(
        `SELECT id, target_version, scope_type, confirm_downgrade, created_by_email, created_at, cancelled_at
         FROM upgrade_dispatches WHERE org_id = ? ORDER BY created_at DESC`, [orgId],
      );
      const targets = await ctx.db.all<any>(
        `SELECT t.dispatch_id, t.child_hub_id, t.state, t.detail, t.updated_at, c.name
         FROM upgrade_dispatch_targets t
         JOIN upgrade_dispatches d ON d.id = t.dispatch_id
         LEFT JOIN child_hubs c ON c.id = t.child_hub_id
         WHERE d.org_id = ?`, [orgId],
      );
      const byDispatch = new Map<string, any[]>();
      for (const t of targets) {
        const list = byDispatch.get(t.dispatch_id) ?? [];
        list.push({
          childHubId: t.child_hub_id,
          name: t.name ?? t.child_hub_id,
          state: t.state,
          // The child's aggregate counts and skip reasons, as it reported them.
          detail: parseTargetDetail(t.detail),
          updatedAt: isoOrNull(t.updated_at),
        });
        byDispatch.set(t.dispatch_id, list);
      }
      res.json({
        dispatches: rows.map(r => ({
          id: r.id,
          targetVersion: r.target_version,
          scope: r.scope_type,
          confirmDowngrade: !!r.confirm_downgrade,
          createdByEmail: r.created_by_email ?? null,
          createdAt: isoOrNull(r.created_at),
          cancelledAt: isoOrNull(r.cancelled_at),
          // Under scope 'all' a target appears only once a hub has been served,
          // so an empty list means "nobody has polled yet", not "nobody is targeted".
          targets: byDispatch.get(r.id) ?? [],
        })),
      });
    } catch (err) { next(err); }
  });

  router.post('/upgrade-dispatches/:id/cancel', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const now = new Date().toISOString();
      const result = await ctx.db.run(
        `UPDATE upgrade_dispatches SET cancelled_at = ?
          WHERE id = ? AND org_id = ? AND cancelled_at IS NULL`,
        [now, req.params.id, orgId],
      );
      // Hubs that already took the directive have to be TOLD. Moving them to
      // `cancel-pending` is what puts the cancel on the feed for them, and it
      // is deliberately not `cancelled`: the parent never assumes, so a hub
      // that never polls keeps showing as still being asked rather than being
      // claimed as stopped. Terminal states are untouched — a cancel cannot
      // un-upgrade a fleet that already finished.
      await ctx.db.run(
        `UPDATE upgrade_dispatch_targets
            SET state = 'cancel-pending', updated_at = ?
          WHERE dispatch_id = ? AND state IN ('pending', 'running')
            AND dispatch_id IN (SELECT id FROM upgrade_dispatches WHERE org_id = ?)`,
        [now, req.params.id, orgId],
      );
      if (Number(result.changes ?? 0) === 0) {
        const exists = await ctx.db.get<{ id: string }>(
          'SELECT id FROM upgrade_dispatches WHERE id = ? AND org_id = ?', [req.params.id, orgId],
        );
        if (!exists) return res.status(404).json({ error: 'Dispatch not found' });
      }
      res.json({ ok: true, id: req.params.id });
    } catch (err) { next(err); }
  });

  router.post('/flow-dispatches/:id/cancel', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      // `cancelled_at IS NULL` in the statement, not a prior read, so two
      // admins cancelling at once cannot both claim to have done it.
      const r = await ctx.db.run(
        `UPDATE flow_dispatches SET cancelled_at = ?
         WHERE id = ? AND org_id = ? AND cancelled_at IS NULL`,
        [new Date().toISOString(), req.params.id, orgId],
      );
      if (!r.changes) {
        const exists = await ctx.db.get<{ id: string }>(
          'SELECT id FROM flow_dispatches WHERE id = ? AND org_id = ?', [req.params.id, orgId],
        );
        if (!exists) return res.status(404).json({ error: 'Dispatch not found' });
      }
      res.json({ ok: true, cancelled: true });
    } catch (err) { next(err); }
  });

  router.post('/upgrade/:directiveId/cancel', guard, asyncRoute(async (req: Request, res: Response) => {
    const orgId = req.session!.orgId;
    const directiveId = req.params.directiveId;
    const force = req.body?.force === true;
    const directive = await ctx.db.get<{ id: string }>(
      'SELECT id FROM upgrade_directives WHERE id = ? AND org_id = ?',
      [directiveId, orgId],
    );
    if (!directive) return res.status(404).json({ error: 'Directive not found' });

    let cancelledCount = 0;
    let forcedCount = 0;
    const leftAlone = { in_progress: 0, succeeded: 0, failed: 0 };
    await ctx.db.transaction(async () => {
      const result = await ctx.db.run(
        `UPDATE upgrade_directive_targets SET state = 'cancelled'
         WHERE directive_id = ? AND state = 'pending'`,
        [directiveId],
      );
      cancelledCount = Number(result.changes ?? 0);
      if (force) {
        const now = new Date().toISOString();
        const forced = await ctx.db.run(
          `UPDATE upgrade_directive_targets
             SET state = 'cancelled',
                 finished_at = ?,
                 error_message = 'force-cancelled by admin while in_progress'
           WHERE directive_id = ? AND state = 'in_progress'`,
          [now, directiveId],
        );
        forcedCount = Number(forced.changes ?? 0);
        cancelledCount += forcedCount;
      }
      const remaining = await ctx.db.all<{ state: string }>(
        `SELECT state FROM upgrade_directive_targets WHERE directive_id = ?`,
        [directiveId],
      );
      for (const r of remaining) {
        if (r.state in leftAlone) (leftAlone as any)[r.state] = (leftAlone as any)[r.state] + 1;
      }
    });

    res.json({ directiveId, cancelledCount, forcedCount, leftAlone });
  }));


  // ── Child hubs (CGLAB-181) ────────────────────────────────────────────────
  //
  // Task 1 shipped the enforcement — every federation route refuses a detached
  // hub — but no way to reach it. These are the routes that make a child hub's
  // credential revocable through the product rather than through psql.

  async function findChildHub(orgId: string, id: string) {
    return ctx.db.get<{ id: string; name: string; detached_at: string | Date | null; detached_by_email: string | null }>(
      'SELECT id, name, detached_at, detached_by_email FROM child_hubs WHERE id = ? AND org_id = ?',
      [id, orgId],
    );
  }

  router.get('/child-hubs', guard, async (req: Request, res: Response, next) => {
    try {
      // Detached hubs are dead endpoints, hidden by the same reasoning as
      // retired installations: left in the list they would sit in every future
      // dispatch picker and inflate denominators forever.
      const includeDetached = req.query.includeDetached === '1' || req.query.includeDetached === 'true';
      const rows = await ctx.db.all<Record<string, unknown>>(
        `SELECT id, name, hub_version, first_seen, last_seen, detached_at, detached_by_email,
                release_requested_at, release_reason
           FROM child_hubs
          WHERE org_id = ?
          ORDER BY last_seen DESC`,
        [req.session!.orgId],
      );
      const childHubs = rows
        .filter((r: any) => includeDetached || !r.detached_at)
        .map((r: any) => toChildHubDto(r));
      // Whether this hub is a parent at all — a standalone hub should say so
      // rather than render an empty table. Counted over ALL rows, so detaching
      // the last child does not make the tab claim the hub was never a parent.
      res.json({ isParent: rows.length > 0, childHubs });
    } catch (err) { next(err); }
  });

  router.put('/child-hubs/:id', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const raw = req.body?.name;
      const name = validChildHubName(raw);
      if (!name) {
        const tooLong = typeof raw === 'string' && raw.trim().length > MAX_CHILD_HUB_NAME_LEN;
        res.status(400).json({
          error: tooLong ? `name exceeds ${MAX_CHILD_HUB_NAME_LEN} characters` : 'name required',
        });
        return;
      }
      if (!(await findChildHub(orgId, String(req.params.id)))) {
        res.status(404).json({ error: 'Unknown child hub' });
        return;
      }
      const upd = await ctx.db.run('UPDATE child_hubs SET name = ? WHERE id = ? AND org_id = ?', [name, req.params.id, orgId]);
      // The row can be deleted between the lookup and the write; reporting a
      // rename that did not happen would have the tab show the old name back
      // on the next refresh with no explanation.
      if (upd.changes === 0) { res.status(404).json({ error: 'Unknown child hub' }); return; }
      res.json({ id: req.params.id, name });
    } catch (err) { next(err); }
  });

  router.post('/child-hubs/:id/detach', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      if (!(await findChildHub(orgId, String(req.params.id)))) {
        res.status(404).json({ error: 'Unknown child hub' });
        return;
      }

      let actorEmail: string | null = null;
      if (req.session?.userId) {
        const u = await ctx.db.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [req.session.userId]);
        actorEmail = u?.email ?? null;
      }

      let revokedKeys = 0;
      // One transaction: marking the hub detached but failing to revoke its
      // keys would leave a credential alive that the board says is gone.
      await ctx.db.transaction(async () => {
        // `detached_at IS NULL` in the statement itself, not a prior read —
        // two admins clicking Detach at the same moment would both observe a
        // null and both write, and the later write would move the recorded
        // time. The predicate makes the database the arbiter.
        await ctx.db.run(
          `UPDATE child_hubs
              SET detached_at = ?, detached_by_user_id = ?, detached_by_email = ?
            WHERE id = ? AND org_id = ? AND detached_at IS NULL`,
          [new Date().toISOString(), req.session!.userId ?? null, actorEmail, req.params.id, orgId],
        );
        const revoked = await ctx.db.run(
          `UPDATE federation_keys SET revoked_at = ?
            WHERE org_id = ? AND child_hub_id = ? AND revoked_at IS NULL`,
          [new Date().toISOString(), orgId, req.params.id],
        );
        revokedKeys = revoked.changes;
      });

      const fresh = await findChildHub(orgId, String(req.params.id));
      res.json({
        id: req.params.id,
        detached: true,
        detachedAt: isoOrNull(fresh?.detached_at ?? null),
        detachedByEmail: fresh?.detached_by_email ?? null,
        revokedKeys,
      });
    } catch (err) { next(err); }
  });

  // The same invite as /hub/federation/invite/create, reachable from the tab
  // that manages child hubs so an admin never has to leave it.
  router.post('/child-hubs/invite', guard, (req: Request, res: Response) => {
    res.json(mintChildHubInvite(req.session!.orgId, ctx.config.secretKey, publicHubUrl(req)));
  });


  // ── This hub's own parent (CGLAB-181) ─────────────────────────────────────
  //
  // Joining is the child's to do; LEAVING IS NOT. A child hub cannot let
  // itself out of a group: DELETE succeeds only once the parent has detached
  // it, which is what flips the binding to 'revoked'. That keeps the roster at
  // the parent authoritative — a child cannot quietly vanish from a dispatch
  // target list — and it is why there is a release REQUEST rather than a
  // release action.

  const federationClient = (): FederationClient =>
    (ctx.config.federationClient as FederationClient | undefined) ?? httpFederationClient();

  /**
   * Surface the parent's own sentence rather than a bare 500 — "invite token
   * already used" is the message worth reading. Bounded and shape-checked,
   * because the admin chooses the URL: reflecting an arbitrary upstream body
   * would turn this route into a readout for whatever it was pointed at.
   */
  const parentError = (err: unknown): { status: number; error: string } => {
    // The DNS guard's refusal is this hub's own sentence, not upstream content,
    // and it names the fix; "could not be reached" would hide it (CGLAB-371).
    if ((err as any)?.code === 'EPRIVATEADDR' && typeof (err as any)?.message === 'string') {
      return { status: 400, error: (err as any).message };
    }
    const status = (err as any)?.response?.status;
    const fromParent = (err as any)?.response?.data?.error;
    const looksLikeHub = typeof fromParent === 'string' && fromParent.length > 0 && fromParent.length <= 200
      && !/[<>]/.test(fromParent);
    if (looksLikeHub && status >= 400 && status < 500) return { status, error: fromParent };
    return { status: 502, error: 'the parent hub refused the request or could not be reached' };
  };

  router.post('/federation/join', guard, async (req: Request, res: Response, next) => {
    try {
      const inviteToken = typeof req.body?.inviteToken === 'string' ? req.body.inviteToken.trim() : '';
      if (!inviteToken) { res.status(400).json({ error: 'inviteToken required' }); return; }

      // The destination comes out of the token, never off the request. An
      // admin who pastes a join token has said everything they need to; a
      // parentUrl sent alongside it is ignored, so neither a stale form field
      // nor a doctored request can point an enrolment at a different hub than
      // the one that issued the invite.
      const claimed = parentUrlFromInviteToken(inviteToken);
      if (!claimed) {
        res.status(400).json({
          error: 'this is not a usable join token. If it came from a hub running an older version, '
            + 'that hub must be upgraded before it can issue one — its tokens do not carry its address.',
        });
        return;
      }
      // The parent would refuse a stale invite anyway, but only after this hub
      // has sent a stranger's server a request and relayed back a 4xx the admin
      // cannot act on. The expiry is unverified like the URL; it costs nothing
      // to believe it when it says "too late".
      const claimedExpiry = inviteExpiryFromToken(inviteToken);
      if (claimedExpiry !== null && claimedExpiry < Date.now()) {
        res.status(400).json({ error: 'this join token has expired — ask the parent hub for a new one' });
        return;
      }
      let parentUrl: string;
      try {
        parentUrl = assertHttpUrl(claimed, {
          allowPrivate: process.env.AGENFK_HUB_ALLOW_PRIVATE_PARENT === '1',
        });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
        return;
      }
      // A footgun guard, not a control: an admin typing a loopback address or a
      // different scheme walks past it. It catches the obvious paste, which is
      // what it is for - including this hub's OTHER name: a hub served on two
      // hostnames is the same hub under either, whichever one
      // AGENFK_HUB_PUBLIC_URL calls canonical.
      try {
        // Each name judged on its own: one that assertHttpUrl refuses (a
        // link-local browse address, BUG 9afde47e) must not skip the other.
        const selves = [publicHubUrl(req), requestOrigin(req)].map((u) => {
          try { return assertHttpUrl(u, { allowPrivate: true }); } catch { return null; }
        });
        if (selves.includes(parentUrl)) {
          res.status(400).json({ error: 'a hub cannot enrol with itself as its own parent' });
          return;
        }
      } catch { /* a malformed Host header is not the admin's problem */ }

      if (await readParentBinding(ctx.db, ctx.config.secretKey)) {
        res.status(409).json({ error: 'this hub already has a parent; it must be released before joining another' });
        return;
      }

      // What this hub will be CALLED on the parent's roster. Defaulting to the
      // org id put every unconfigured child on the board as "default", which is
      // an internal tenant key and indistinguishable between siblings.
      const requested = typeof req.body?.name === 'string' ? req.body.name : '';
      const name = validChildHubName(requested)
        ?? validChildHubName(new URL(publicHubUrl(req)).host)
        ?? ctx.config.defaultOrgId;

      let enrolled;
      try {
        enrolled = await federationClient().enroll({
          parentUrl,
          inviteToken,
          name,
          hubVersion: HUB_VERSION,
        });
      } catch (err) {
        const { status, error } = parentError(err);
        res.status(status).json({ error });
        return;
      }
      if (!enrolled?.token || !enrolled?.childHubId) {
        res.status(502).json({ error: 'the parent hub returned an unusable enrolment response' });
        return;
      }

      try {
        await writeParentBinding(ctx.db, ctx.config.secretKey, {
          parentUrl, token: enrolled.token, childHubId: enrolled.childHubId,
          identity: codingFromWire(enrolled),
        });
      } catch (err) {
        // The parent has already created the row and burnt the invite, so a
        // bare 500 would leave an orphan on its roster that nobody can name.
        console.error(`[FEDERATION] enrolled as ${enrolled.childHubId} at ${parentUrl} but could not store the binding:`, (err as Error).message);
        res.status(500).json({
          error: `enrolled with the parent as ${enrolled.childHubId}, but this hub could not store the credential. Ask the parent hub to detach ${enrolled.childHubId}, then try again.`,
        });
        return;
      }
      // Deliberately no token in the response: it is a credential the browser
      // has no use for.
      res.json({ parentUrl, childHubId: enrolled.childHubId, state: 'active' });
    } catch (err) { next(err); }
  });

  router.get('/federation', guard, async (_req: Request, res: Response, next) => {
    try {
      const depth = await outboxDepth(ctx.db);
      let binding;
      try {
        binding = await readParentBinding(ctx.db, ctx.config.secretKey);
      } catch (err) {
        // A binding encrypted under a rotated key: say so rather than claiming
        // the hub has no parent.
        res.json({ bound: true, unreadable: true, error: (err as Error).message, outboxDepth: depth });
        return;
      }
      if (!binding) { res.json({ bound: false, outboxDepth: depth }); return; }
      const releaseRequested = await releaseRequestedFlag(ctx.db);
      res.json({
        bound: true,
        parentUrl: binding.parentUrl,
        childHubId: binding.childHubId,
        state: binding.state,
        enrolledAt: binding.enrolledAt,
        outboxDepth: depth,
        identity: binding.identity,
        releaseRequested,
        // The UI disables Leave on this, and the route enforces it too.
        canLeave: binding.state === 'revoked',
      });
    } catch (err) { next(err); }
  });

  router.post('/federation/release-request', guard, async (req: Request, res: Response, next) => {
    try {
      const binding = await readParentBinding(ctx.db, ctx.config.secretKey);
      if (!binding) { res.status(409).json({ error: 'this hub has no parent to be released from' }); return; }
      if (binding.state === 'revoked') { res.status(409).json({ error: 'this hub has already been released' }); return; }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : null;
      try {
        await federationClient().requestRelease({ parentUrl: binding.parentUrl, token: binding.token, reason });
      } catch (err) {
        const { status, error } = parentError(err);
        res.status(status).json({ error });
        return;
      }
      // Only after the parent accepted. Setting it first meant a refused
      // request still hid the reason field behind "waiting for the parent",
      // stranding the admin with no way to ask again.
      await setReleaseRequestedFlag(ctx.db, true);
      res.json({ ok: true, releaseRequested: true });
    } catch (err) { next(err); }
  });

  router.delete('/federation', guard, async (_req: Request, res: Response, next) => {
    try {
      // Read the state WITHOUT the key. Treating "cannot decrypt" as "no
      // parent" and clearing the row made rotating AGENFK_HUB_SECRET_KEY a
      // product-surface way out of the group: restart under a new key, and
      // two clicks later the hub was standalone and free to join elsewhere.
      // Whether the parent has released this hub is not a secret, so it is
      // stored in clear and gates this route on its own.
      const { present, state } = await readBindingStateUnverified(ctx.db);
      if (!present) {
        // Nothing usable to leave: an absent or unparseable row. Release the
        // flows anyway — a hub with no readable binding is a hub with no
        // parent, and leaving them locked would strand them permanently. This
        // is also the repair path for a crash in the ordered pair below.
        await releaseParentFlows(ctx.db);
        await clearParentBinding(ctx.db);
        await setReleaseRequestedFlag(ctx.db, false);
        res.json({ bound: false });
        return;
      }
      if (state !== 'revoked') {
        res.status(409).json({
          error: 'this hub cannot leave on its own — ask the parent hub to release it, then leave once it has',
        });
        return;
      }
      // The outbox is deliberately left in place: it is this hub's own record
      // of what it never managed to send, and discarding it here would destroy
      // data as a side effect of tidying up a relationship.
      // The flows the parent sent STAY, and become this hub's own — detaching
      // must not take away what a team is working under.
      //
      // ORDER MATTERS, and there is deliberately no transaction: release
      // first, forget the parent second. These two writes are not atomic, and
      // the other order is unrecoverable — a crash between them would leave a
      // hub reading as unbound with its flows still locked to a parent it can
      // no longer name, and hub-ui renders the JOIN form the moment a hub
      // reads unbound, so the Leave button that would retry is gone. This way
      // a crash leaves the hub still bound and still revoked, so the admin's
      // retry finishes the job. Releasing a fraction early is harmless.
      await releaseParentFlows(ctx.db);
      await clearParentBinding(ctx.db);
      await setReleaseRequestedFlag(ctx.db, false);
      res.json({ bound: false });
    } catch (err) { next(err); }
  });


  /**
   * What child hubs code before they forward (GH-395): the person and the
   * installation, each as written or coded. A group default per field, and
   * per child hub an override per field (`null` follows the group). Nothing
   * set is as written. Without these routes the setting could only be
   * changed with a psql session, which is not a control anyone can operate.
   */
  /** The fields a request names, each checked; a string is the reason it is refused. */
  function identityChanges(body: unknown, allowNull: boolean): Partial<Record<IdentityField, FieldCoding | null>> | string {
    const changes: Partial<Record<IdentityField, FieldCoding | null>> = {};
    for (const f of IDENTITY_FIELDS) {
      if (!body || typeof body !== 'object' || !(f in body)) continue;
      const raw = (body as Record<string, unknown>)[f];
      if (raw === null && allowNull) { changes[f] = null; continue; }
      const v = asFieldCoding(raw);
      if (!v) return `${f} must be 'as-written' or 'coded'${allowNull ? ', or null to follow the group' : ''}`;
      changes[f] = v;
    }
    return Object.keys(changes).length > 0 ? changes : 'name at least one field: person or installation';
  }

  router.get('/federation/identity', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const groupRow = await ctx.db.get<Record<string, unknown>>(
        `SELECT ${IDENTITY_SELECT} FROM org_settings WHERE org_id = ?`, [orgId],
      );
      const children = await ctx.db.all<Record<string, unknown> & { id: string; name: string }>(
        `SELECT id, name, ${IDENTITY_SELECT} FROM child_hubs WHERE org_id = ? AND detached_at IS NULL ORDER BY name ASC`,
        [orgId],
      );
      const group = settingFromRow(groupRow);
      res.json({
        group,
        effective: effectiveIdentityCoding(group, null),
        childHubs: children.map(c => {
          const override = settingFromRow(c);
          return { id: c.id, name: c.name, override, effective: effectiveIdentityCoding(group, override) };
        }),
      });
    } catch (err) { next(err); }
  });

  router.put('/federation/identity', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const changes = identityChanges(req.body, false);
      if (typeof changes === 'string') { res.status(400).json({ error: changes }); return; }
      const fields = Object.keys(changes) as IdentityField[];
      const cols = fields.map(f => IDENTITY_COLUMNS[f]);
      await ctx.db.run(
        `INSERT INTO org_settings (org_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
         ON CONFLICT(org_id) DO UPDATE SET ${cols.map(c => `${c} = excluded.${c}`).join(', ')}`,
        [orgId, ...fields.map(f => changes[f])],
      );
      const group = settingFromRow(await ctx.db.get<Record<string, unknown>>(
        `SELECT ${IDENTITY_SELECT} FROM org_settings WHERE org_id = ?`, [orgId],
      ));
      console.log(`[FEDERATION] group identity coding for ${orgId}: person ${group.person ?? 'as-written'}, installation ${group.installation ?? 'as-written'}`);
      res.json({ group, effective: effectiveIdentityCoding(group, null) });
    } catch (err) { next(err); }
  });

  router.put('/child-hubs/:id/identity', guard, async (req: Request, res: Response, next) => {
    try {
      const orgId = req.session!.orgId;
      const id = String(req.params.id);
      const changes = identityChanges(req.body, true);
      if (typeof changes === 'string') { res.status(400).json({ error: changes }); return; }
      if (!(await findChildHub(orgId, id))) {
        res.status(404).json({ error: 'Unknown child hub' });
        return;
      }
      const fields = Object.keys(changes) as IdentityField[];
      await ctx.db.run(
        `UPDATE child_hubs SET ${fields.map(f => `${IDENTITY_COLUMNS[f]} = ?`).join(', ')} WHERE id = ? AND org_id = ?`,
        [...fields.map(f => changes[f]), id, orgId],
      );
      const override = settingFromRow(await ctx.db.get<Record<string, unknown>>(
        `SELECT ${IDENTITY_SELECT} FROM child_hubs WHERE id = ? AND org_id = ?`, [id, orgId],
      ));
      const group = settingFromRow(await ctx.db.get<Record<string, unknown>>(
        `SELECT ${IDENTITY_SELECT} FROM org_settings WHERE org_id = ?`, [orgId],
      ));
      console.log(`[FEDERATION] identity coding for child hub ${id}: person ${override.person ?? 'inherit'}, installation ${override.installation ?? 'inherit'}`);
      res.json({ id, override, effective: effectiveIdentityCoding(group, override) });
    } catch (err) { next(err); }
  });

  return router;
}

/**
 * Default version-existence check: hits the GitHub Releases API. Replaced by
 * the test stub via HubServerConfig.releaseExists.
 */
async function defaultReleaseExists(version: string): Promise<boolean> {
  const tag = version.startsWith('v') ? version : `v${version}`;
  try {
    const resp = await fetch(`https://api.github.com/repos/cglab-public/agenfk/releases/tags/${tag}`, {
      headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'agenfk-hub' },
    });
    return resp.status === 200;
  } catch {
    return false;
  }
}
