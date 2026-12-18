import { Router, Request, Response } from 'express';
import { requestOrigin } from '../util/publicUrl.js';
import axios from 'axios';
import jwt, { JwtHeader, SigningKeyCallback } from 'jsonwebtoken';
import jwksClient, { JwksClient } from 'jwks-rsa';
import { HubServerContext } from '../server.js';
import { decryptSecret } from '../crypto.js';
import { checkEmailAllowlist, classifyProviderError, completeSsoLogin, consumeOAuthNext, createSsoMember, findInvitedSsoUser, issueOAuthState, refuseSso, setOAuthNext, ssoRefusal, verifyOAuthState } from './oauth.js';
import { rateLimit } from '../util/rateLimit.js';
import { asyncRoute } from '../util/asyncRoute.js';
import { CLIENT_ASSERTION_TYPE, StsAssertionError, describeEntraFailure, entraAssertionEnabled, getStsClientAssertion, EntraFailure, recordEntraExchange } from './entraAssertion.js';

/** A Directory (tenant) ID as Entra shows it. */
export const ENTRA_TENANT_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The multi-tenant aliases. Their discovery document names the issuer as the
 * `{tenantid}` template, so a token never verifies against it, and nothing
 * would say which tenant a sign-in belongs to. Multi-tenant sign-in arrives
 * with the join policy (a list of allowed tenant ids), not through these.
 */
const ENTRA_TENANT_ALIASES = new Set(['organizations', 'common', 'consumers']);
export const isEntraTenantAlias = (tenant: string): boolean => ENTRA_TENANT_ALIASES.has(tenant.trim().toLowerCase());
export const ENTRA_ALIAS_REFUSAL = 'Microsoft Entra sign-in needs the Directory (tenant) ID of one tenant, or one of its verified domains. '
  + 'The organizations, common and consumers aliases are not supported; signing in several tenants will come with the join policy.';

/**
 * The tenant a discovery document's issuer names: the GUID for a tenant
 * configured by id or by verified domain, the literal {tenantid} template for
 * the aliases (null then, since it names no tenant).
 */
export function issuerTenant(issuer: string): string | null {
  const m = /^https:\/\/login\.microsoftonline\.com\/([^/]+)\/v2\.0\/?$/i.exec(issuer);
  if (!m || m[1].includes('{') || isEntraTenantAlias(m[1])) return null;
  return m[1].toLowerCase();
}

interface EntraCfg {
  entra_enabled: number;
  entra_tenant_id: string | null;
  entra_client_id: string | null;
  entra_client_secret_enc: string | null;
  email_allowlist: string | null;
  join_mode: string;
  entra_required_role: string | null;
}

interface DiscoveryDoc {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  issuer: string;
}

/** The refusal for a first join, and for a later sign-in of a member a first join created. */
const MISSING_APP_ROLE = "This Microsoft account does not carry the hub's app role; ask your admin to add you to the group assigned to the AgEnFK app";

const discoveryCache = new Map<string, { doc: DiscoveryDoc; jwks: JwksClient; fetchedAt: number }>();
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

async function readEntraConfig(ctx: HubServerContext): Promise<EntraCfg | undefined> {
  return ctx.db.get<EntraCfg>(
    'SELECT entra_enabled, entra_tenant_id, entra_client_id, entra_client_secret_enc, email_allowlist, join_mode, entra_required_role FROM auth_config WHERE org_id = ?',
    [ctx.config.defaultOrgId],
  );
}

async function getDiscovery(tenantId: string) {
  const hit = discoveryCache.get(tenantId);
  if (hit && Date.now() - hit.fetchedAt < DISCOVERY_TTL_MS) return hit;
  const url = `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/v2.0/.well-known/openid-configuration`;
  const { data } = await axios.get<DiscoveryDoc>(url, { timeout: 10_000 });
  const jwks = jwksClient({ jwksUri: data.jwks_uri, cache: true, rateLimit: true });
  const entry = { doc: data, jwks, fetchedAt: Date.now() };
  discoveryCache.set(tenantId, entry);
  return entry;
}

// The host the user is browsing, never AGENFK_HUB_PUBLIC_URL: the state cookie
// was set on this host, so the provider must send the user back to it. The
// protocol honours X-Forwarded-Proto only from a trusted proxy.
function callbackUrl(req: Request): string {
  return `${requestOrigin(req)}/auth/entra/callback`;
}

function verifyIdToken(idToken: string, jwks: JwksClient, audience: string, issuer: string): Promise<jwt.JwtPayload> {
  return new Promise((resolve, reject) => {
    const getKey = (header: JwtHeader, cb: SigningKeyCallback) => {
      jwks.getSigningKey(header.kid as string, (err, key) => {
        if (err) return cb(err);
        cb(null, key?.getPublicKey());
      });
    };
    jwt.verify(idToken, getKey, { algorithms: ['RS256'], audience, issuer }, (err, decoded) => {
      if (err) return reject(err);
      resolve(decoded as jwt.JwtPayload);
    });
  });
}

export function entraRouter(ctx: HubServerContext): Router {
  const router = Router();

  // Unauthenticated entry point, so it is the front door: bound it before a
  // caller can drive config reads and redirects in a loop.
  router.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: 'Too many sign-in requests, slow down.' }));

  router.get('/start', asyncRoute(async (req: Request, res: Response) => {
    const cfg = await readEntraConfig(ctx);
    if (!cfg?.entra_enabled || !cfg.entra_tenant_id || !cfg.entra_client_id) {
      return refuseSso(req, res, 404, 'provider_disabled', 'Entra sign-in is not enabled');
    }
    // The callback refuses this tenant, so do not send anyone to Microsoft first.
    if (isEntraTenantAlias(cfg.entra_tenant_id)) {
      return refuseSso(req, res, 403, 'tenant_not_configured', ENTRA_ALIAS_REFUSAL);
    }
    let disc;
    try { disc = await getDiscovery(cfg.entra_tenant_id); }
    catch (e: any) {
      // The axios text stays in the log; an unauthenticated caller gets a fixed phrase.
      console.error(`[HUB] Entra discovery failed: ${e?.message ?? e}`);
      return refuseSso(req, res, 502, 'sign_in_failed', 'Entra discovery failed', { detail: 'Entra discovery unavailable' });
    }

    const state = issueOAuthState(res);
    setOAuthNext(res, req.query.next);
    const url = new URL(disc.doc.authorization_endpoint);
    url.searchParams.set('client_id', cfg.entra_client_id);
    url.searchParams.set('redirect_uri', callbackUrl(req));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('response_mode', 'query');
    url.searchParams.set('scope', 'openid profile email');
    url.searchParams.set('state', state);
    res.redirect(url.toString());
  }));

  router.get('/callback', asyncRoute(async (req: Request, res: Response) => {
    const cfg = await readEntraConfig(ctx);
    if (!cfg?.entra_enabled || !cfg.entra_tenant_id || !cfg.entra_client_id
      || (!cfg.entra_client_secret_enc && !entraAssertionEnabled())) {
      return refuseSso(req, res, 404, 'provider_disabled', 'Entra sign-in is not enabled');
    }
    if (!verifyOAuthState(req, req.query.state as string | undefined)) {
      return refuseSso(req, res, 400, 'invalid_state', 'Invalid OAuth state');
    }
    // Entra redirects here with error=...&error_description=AADSTS50105... when
    // assignment is required and the user is not in an assigned group.
    const providerErr = classifyProviderError('entra', req.query.error, req.query.error_description);
    if (providerErr) {
      return refuseSso(req, res, providerErr.status, providerErr.code, providerErr.message);
    }
    const code = req.query.code as string | undefined;
    if (!code) return refuseSso(req, res, 400, 'sign_in_failed', 'Missing authorization code');
    // A row saved before the admin route refused these: the hub cannot tell
    // which tenant such a sign-in should belong to, so it signs nobody in.
    if (isEntraTenantAlias(cfg.entra_tenant_id)) {
      return refuseSso(req, res, 403, 'tenant_not_configured', ENTRA_ALIAS_REFUSAL);
    }

    let claims: jwt.JwtPayload;
    let expectedTenant: string | null;
    try {
      const disc = await getDiscovery(cfg.entra_tenant_id);
      expectedTenant = issuerTenant(disc.doc.issuer);
      const redirectUri = callbackUrl(req);
      const exchange = (credential: Record<string, string>) => axios.post(disc.doc.token_endpoint, new URLSearchParams({
        code,
        client_id: cfg.entra_client_id!,
        ...credential,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        scope: 'openid profile email',
      }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10_000 });
      const secretCredential = () => ({ client_secret: decryptSecret(cfg.entra_client_secret_enc!, ctx.config.secretKey) });

      let tokenResp;
      if (!entraAssertionEnabled()) {
        tokenResp = await exchange(secretCredential());
        recordEntraExchange('secret');
      } else {
        // Federated credential first; the stored secret is the one retry, only
        // when the assertion could not be minted or Entra refused it as a client.
        let assertionFailure: EntraFailure | undefined;
        // Why the assertion was given up, for Admin → Sign-in: 'sts' or Entra's own OAuth error code.
        let fallbackReason: string | undefined;
        let clientAssertion: string | undefined;
        try {
          clientAssertion = await getStsClientAssertion();
        } catch (e: any) {
          if (!cfg.entra_client_secret_enc) throw e;
          assertionFailure = { detail: `STS: ${describeEntraFailure(e).detail}` };
          fallbackReason = 'sts';
        }
        if (clientAssertion) {
          try {
            tokenResp = await exchange({ client_assertion_type: CLIENT_ASSERTION_TYPE, client_assertion: clientAssertion });
            recordEntraExchange('assertion');
            console.log('[HUB] Entra code exchange succeeded with the AWS STS client assertion.');
          } catch (e: any) {
            const failure = describeEntraFailure(e);
            if (failure.entraError !== 'invalid_client' || !cfg.entra_client_secret_enc) throw e;
            assertionFailure = failure;
            fallbackReason = failure.entraError;
          }
        }
        if (assertionFailure) {
          console.warn(`[HUB] Entra client assertion path failed (${assertionFailure.detail}); retrying once with the client secret.`);
          tokenResp = await exchange(secretCredential());
          recordEntraExchange('secret-fallback', fallbackReason ?? 'unknown');
          console.log('[HUB] Entra code exchange succeeded with the client secret (assertion path failed).');
        }
      }
      const idToken = tokenResp!.data.id_token as string | undefined;
      if (!idToken) return refuseSso(req, res, 502, 'sign_in_failed', 'Entra response missing id_token');
      claims = await verifyIdToken(idToken, disc.jwks, cfg.entra_client_id, disc.doc.issuer);
    } catch (e: any) {
      // Full text stays in the log; the caller is unauthenticated and gets
      // codes only (Entra's description has Trace/Correlation IDs, STS's has the role ARN).
      const failure = describeEntraFailure(e);
      const fromSts = e instanceof StsAssertionError;
      console.error(`[HUB] Entra OAuth exchange failed${fromSts ? ' (STS)' : ''}: ${failure.detail}`
        + (failure.errorCodes?.length ? ` (error_codes: ${failure.errorCodes.join(',')})` : ''));
      return refuseSso(req, res, 502, 'sign_in_failed', 'Entra OAuth exchange failed', {
        detail: fromSts ? 'STS unavailable' : failure.entraError ? 'Entra rejected the token request' : 'Entra sign-in failed',
        ...(failure.entraError ? { entra_error: failure.entraError } : {}),
        ...(failure.errorCodes?.length ? { error_codes: failure.errorCodes } : {}),
      });
    }

    const subject = (claims.oid as string | undefined) || (claims.sub as string | undefined);
    const email = (claims.email as string | undefined) || (claims.preferred_username as string | undefined);
    // `name` comes free with the `profile` scope we already request. It is
    // optional: a tenant can withhold it, and sign-in must still succeed.
    const name = (claims.name as string | undefined)
      || [claims.given_name, claims.family_name].filter(Boolean).join(' ').trim()
      || undefined;
    if (!subject || !email) return refuseSso(req, res, 403, 'sign_in_failed', 'Entra ID token missing sub/email');
    // The issuer check pins the tenant only as far as the discovery document
    // does; tid is the claim Microsoft documents for "which tenant is this".
    // It is compared with the tenant the issuer names, which covers a tenant
    // stored as a verified domain as well as one stored by id.
    const tid = typeof claims.tid === 'string' ? claims.tid.toLowerCase() : null;
    if (!expectedTenant) return refuseSso(req, res, 403, 'tenant_not_configured', ENTRA_ALIAS_REFUSAL);
    if (!tid || tid !== expectedTenant) {
      return refuseSso(req, res, 403, 'wrong_tenant', 'This Microsoft account belongs to a different tenant than the one this hub signs in');
    }

    const allow = checkEmailAllowlist(email, cfg.email_allowlist);
    if (!allow.allowed) return refuseSso(req, res, 403, 'email_not_allowed', allow.reason ?? 'Email not allowed');

    const identity = { provider: 'entra' as const, subject, email, name };
    // The group assigned to the enterprise app is the gate; the app role it
    // carries proves the assignment was enforced.
    const roles = Array.isArray(claims.roles) ? claims.roles : [];
    const carriesRole = !!cfg.entra_required_role && roles.includes(cfg.entra_required_role);

    let found = await findInvitedSsoUser(ctx.db, ctx.config.defaultOrgId, identity, req.ip ?? null);
    if (!('user' in found) && found.refused === 'not-invited' && cfg.join_mode === 'auto') {
      // Without a stored role the Hub creates nobody, whatever the join mode says.
      if (!carriesRole) return refuseSso(req, res, 403, 'missing_app_role', MISSING_APP_ROLE);
      found = await createSsoMember(ctx.db, ctx.config.defaultOrgId, identity, req.ip ?? null);
    }
    if (!('user' in found)) {
      const codeKey = found.refused === 'bound-elsewhere' ? 'bound_elsewhere' : 'not_invited';
      return refuseSso(req, res, 403, codeKey, ssoRefusal(found));
    }
    const { user } = found;
    if (!user.active) return refuseSso(req, res, 403, 'account_deactivated', 'Account is deactivated');
    // The role let this member in, so it is read on every sign-in, like the
    // tenant and the allowlist: leaving the group ends access here even when
    // the app's assignment requirement is switched off. A member an admin
    // invited was never admitted by the role and is not held to it.
    if (user.join_source === 'jit' && cfg.entra_required_role && !carriesRole) {
      return refuseSso(req, res, 403, 'missing_app_role', MISSING_APP_ROLE);
    }
    await completeSsoLogin(ctx.db, res, user, ctx.config.sessionSecret);
    res.redirect(consumeOAuthNext(req, res));
  }));

  return router;
}

// Test-only escape hatch — clears discovery cache between tests.
export function _resetEntraDiscoveryCache(): void { discoveryCache.clear(); }
