import { Router, Request, Response } from 'express';
import { requestOrigin } from '../util/publicUrl.js';
import axios from 'axios';
import { HubServerContext } from '../server.js';
import { decryptSecret } from '../crypto.js';
import { checkEmailAllowlist, checkHostedDomain, classifyProviderError, completeSsoLogin, consumeOAuthNext, createSsoMember, findInvitedSsoUser, issueOAuthState, parseStoredList, refuseSso, setOAuthNext, ssoRefusal, verifyOAuthState } from './oauth.js';
import { rateLimit } from '../util/rateLimit.js';
import { asyncRoute } from '../util/asyncRoute.js';

const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO = 'https://openidconnect.googleapis.com/v1/userinfo';

interface GoogleCfg {
  google_enabled: number; google_client_id: string | null; google_client_secret_enc: string | null;
  email_allowlist: string | null; google_hosted_domains: string | null; join_mode: string;
}

async function readGoogleConfig(ctx: HubServerContext): Promise<GoogleCfg | undefined> {
  return ctx.db.get<GoogleCfg>(
    'SELECT google_enabled, google_client_id, google_client_secret_enc, email_allowlist, google_hosted_domains, join_mode FROM auth_config WHERE org_id = ?',
    [ctx.config.defaultOrgId],
  );
}

// The host the user is browsing, never AGENFK_HUB_PUBLIC_URL: the state cookie
// was set on this host, so the provider must send the user back to it. The
// protocol honours X-Forwarded-Proto only from a trusted proxy.
function callbackUrl(req: Request): string {
  return `${requestOrigin(req)}/auth/google/callback`;
}

export function googleRouter(ctx: HubServerContext): Router {
  const router = Router();

  // Unauthenticated entry point, so it is the front door: bound it before a
  // caller can drive config reads and redirects in a loop.
  router.use(rateLimit({ windowMs: 15 * 60 * 1000, max: 60, message: 'Too many sign-in requests, slow down.' }));

  router.get('/start', asyncRoute(async (req: Request, res: Response) => {
    const cfg = await readGoogleConfig(ctx);
    if (!cfg?.google_enabled || !cfg.google_client_id) {
      return refuseSso(req, res, 404, 'provider_disabled', 'Google sign-in is not enabled');
    }
    const state = issueOAuthState(res);
    setOAuthNext(res, req.query.next);
    const url = new URL(GOOGLE_AUTH);
    url.searchParams.set('client_id', cfg.google_client_id);
    url.searchParams.set('redirect_uri', callbackUrl(req));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'openid email profile');
    url.searchParams.set('state', state);
    res.redirect(url.toString());
  }));

  router.get('/callback', asyncRoute(async (req: Request, res: Response) => {
    const cfg = await readGoogleConfig(ctx);
    if (!cfg?.google_enabled || !cfg.google_client_id || !cfg.google_client_secret_enc) {
      return refuseSso(req, res, 404, 'provider_disabled', 'Google sign-in is not enabled');
    }
    if (!verifyOAuthState(req, req.query.state as string | undefined)) {
      return refuseSso(req, res, 400, 'invalid_state', 'Invalid OAuth state');
    }
    const providerErr = classifyProviderError('google', req.query.error, req.query.error_description);
    if (providerErr) {
      return refuseSso(req, res, providerErr.status, providerErr.code, providerErr.message);
    }
    const code = req.query.code as string | undefined;
    if (!code) return refuseSso(req, res, 400, 'sign_in_failed', 'Missing authorization code');

    // `name` comes free with the `profile` scope we already request, and is
    // optional — sign-in must still succeed without it.
    let userinfo: { sub: string; email: string; email_verified?: boolean; name?: string; hd?: string };
    try {
      const clientSecret = decryptSecret(cfg.google_client_secret_enc, ctx.config.secretKey);
      const tokenResp = await axios.post(GOOGLE_TOKEN, new URLSearchParams({
        code,
        client_id: cfg.google_client_id,
        client_secret: clientSecret,
        redirect_uri: callbackUrl(req),
        grant_type: 'authorization_code',
      }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10_000 });
      const accessToken = tokenResp.data.access_token;
      const userResp = await axios.get(GOOGLE_USERINFO, {
        headers: { Authorization: `Bearer ${accessToken}` }, timeout: 10_000,
      });
      userinfo = userResp.data;
    } catch (e: any) {
      console.warn(`[HUB] Google OAuth exchange failed: ${e?.message ?? e}`);
      return refuseSso(req, res, 502, 'sign_in_failed', 'Google OAuth exchange failed');
    }
    if (!userinfo.email || userinfo.email_verified === false) {
      return refuseSso(req, res, 403, 'unverified_email', 'Google account email is not verified');
    }

    // The email's domain does not prove Workspace membership; hd does, and a
    // consumer account carries none (Google, "Authenticate with a backend server").
    const workspace = checkHostedDomain(userinfo.hd, cfg.google_hosted_domains);
    if (!workspace.allowed) return refuseSso(req, res, 403, 'workspace_domain', workspace.reason ?? 'Google Workspace domain not allowed');

    const allow = checkEmailAllowlist(userinfo.email, cfg.email_allowlist);
    if (!allow.allowed) return refuseSso(req, res, 403, 'email_not_allowed', allow.reason ?? 'Email not allowed');

    const identity = { provider: 'google' as const, subject: userinfo.sub, email: userinfo.email, name: userinfo.name };
    let found = await findInvitedSsoUser(ctx.db, ctx.config.defaultOrgId, identity, req.ip ?? null);
    // Without Workspace domains every Google account passes the hd gate, so
    // creating members then would open the hub to anyone with one.
    if (!('user' in found) && found.refused === 'not-invited' && cfg.join_mode === 'auto'
      && (parseStoredList(cfg.google_hosted_domains) ?? []).length > 0) {
      found = await createSsoMember(ctx.db, ctx.config.defaultOrgId, identity, req.ip ?? null);
    }
    if (!('user' in found)) {
      const codeKey = found.refused === 'bound-elsewhere' ? 'bound_elsewhere' : 'not_invited';
      return refuseSso(req, res, 403, codeKey, ssoRefusal(found));
    }
    const { user } = found;
    if (!user.active) return refuseSso(req, res, 403, 'account_deactivated', 'Account is deactivated');
    await completeSsoLogin(ctx.db, res, user, ctx.config.sessionSecret);
    res.redirect(consumeOAuthNext(req, res));
  }));

  return router;
}
