import { useEffect, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ProvidersResponse } from '../api';
import { Logo } from '../components/Logo';
import { Button, buttonClass, Field, Input } from '../components/ui';

function safeNext(raw: string | null): string | null {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return null;
  return raw;
}

/** Router state a page can hand the sign-in page when it redirects here. */
export type LoginNotice = 'admin-created';
const NOTICES: Record<LoginNotice, string> = {
  'admin-created': 'Admin account created. Sign in with it.',
};

/** Static messages for ?sso_error=<code> redirects from OAuth callbacks (STORY cc296e35). */
const SSO_ERRORS = new Map<string, string>([
  ['entra_not_assigned', 'Microsoft Entra did not grant access to AgEnFK Hub (AADSTS50105). Ask your admin to add your account to the group assigned to the AgEnFK app, then try again.'],
  ['missing_app_role', "Your Microsoft account does not carry this hub's required app role. Ask your admin to add you to the group assigned to the AgEnFK app."],
  ['wrong_tenant', 'This Microsoft account belongs to a different tenant than the one this hub accepts.'],
  ['not_invited', 'Your account is not invited to this hub. Ask your admin to invite you first.'],
  ['bound_elsewhere', 'This email is linked to another sign-in identity. Ask your admin to reset your sign-in.'],
  ['email_not_allowed', 'Your email address is outside the domains allowed to sign in to this hub.'],
  ['workspace_domain', 'This Google account is not in a Google Workspace domain accepted by this hub.'],
  ['unverified_email', 'Your Google account email address is not verified.'],
  ['account_deactivated', 'Your account has been deactivated. Contact your hub admin.'],
  ['invalid_state', 'Your sign-in session expired or did not match. Try signing in again.'],
  ['provider_denied', 'The identity provider refused your sign-in request. Try again or contact your admin.'],
  ['provider_disabled', 'That single sign-on provider is not enabled on this hub.'],
  ['tenant_not_configured', 'Microsoft Entra sign-in is not configured for a single tenant on this hub. Contact your admin.'],
  ['sign_in_failed', 'Sign-in could not be completed. Try again, or contact your admin if it keeps failing.'],
]);

const GENERIC_SSO_ERROR = 'Sign-in could not be completed. Try again, or contact your admin if it keeps failing.';

function resolveSsoError(code: string | null): string | null {
  if (!code) return null;
  return SSO_ERRORS.get(code) ?? GENERIC_SSO_ERROR;
}

export function LoginPage() {
  const providers = useQuery<ProvidersResponse>({
    queryKey: ['providers'],
    queryFn: async () => (await api.get('/auth/providers')).data,
  });
  const nav = useNavigate();
  const qc = useQueryClient();
  const location = useLocation();
  const [params] = useSearchParams();
  const nextPath = safeNext(params.get('next'));
  const nextSuffix = nextPath ? `?next=${encodeURIComponent(nextPath)}` : '';
  // Read once, then drop it from history: a reload or Back must not announce
  // the account again. Local state keeps it on screen for this visit.
  const [notice, setNotice] = useState((location.state as { notice?: LoginNotice } | null)?.notice);
  const hasSsoErrorParam = params.has('sso_error');
  const rawSsoError = params.get('sso_error');
  const [ssoErr, setSsoErr] = useState<string | null>(() => resolveSsoError(rawSsoError));
  useEffect(() => {
    if (location.state) nav(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
  }, [location.state, location.pathname, location.search, location.hash, nav]);
  useEffect(() => {
    if (hasSsoErrorParam) {
      if (rawSsoError) setSsoErr(resolveSsoError(rawSsoError));
      const cleaned = new URLSearchParams(params);
      cleaned.delete('sso_error');
      const qs = cleaned.toString();
      nav(`${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`, { replace: true });
    }
  }, [hasSsoErrorParam, rawSsoError, params, location.pathname, location.hash, nav]);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const login = useMutation({
    mutationFn: async () => (await api.post('/auth/login', { email, password })).data,
    onSuccess: (data: any) => {
      // Seed ['me'] before navigating so RequireAuth on /connect?... does not
      // see a stale null cache entry and bounce straight back to /login.
      if (data?.id && data?.orgId && data?.role) {
        qc.setQueryData(['me'], { userId: data.id, orgId: data.orgId, role: data.role, email: data.email });
      } else {
        qc.removeQueries({ queryKey: ['me'] });
      }
      nav(nextPath ?? '/');
    },
    onError: (e: any) => setErr(e?.response?.data?.error ?? 'Login failed'),
  });

  const needsSetup = !!providers.data?.requiresSetup;
  useEffect(() => { if (needsSetup) nav('/setup'); }, [needsSetup, nav]);
  if (needsSetup) return null;

  return (
    <div className="min-h-screen flex items-center justify-center p-6 bg-canvas text-ink">
      <div className="w-full max-w-sm space-y-6 bg-card-glass backdrop-blur border border-border-soft rounded-2xl p-6">
        <Logo />
        <h1 className="text-title font-semibold">Sign in to AgEnFK Hub</h1>
        {notice && NOTICES[notice] && (
          <p role="status" className="text-body rounded-lg px-3 py-2 bg-status-ok-bg text-status-ok-text">{NOTICES[notice]}</p>
        )}
        {ssoErr && (
          <div role="alert" className="text-small rounded-lg px-3 py-2.5 bg-status-danger-bg border border-status-danger-text/40 text-status-danger-text">
            {ssoErr}
          </div>
        )}
        {providers.data?.password && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); setErr(null); setSsoErr(null); setNotice(undefined); login.mutate(); }}>
            <Field label="Email">
              <Input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            </Field>
            <Field label="Password">
              <Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <Button type="submit" variant="primary" className="w-full" disabled={login.isPending}>
              {login.isPending ? 'Signing in…' : 'Sign in'}
            </Button>
            {err && <div role="alert" className="text-body text-danger-text">{err}</div>}
          </form>
        )}
        <div className="space-y-2">
          {providers.data?.google && (
            <a href={`/auth/google/start${nextSuffix}`} className={buttonClass('secondary', 'md', 'w-full')}>Sign in with Google</a>
          )}
          {providers.data?.entra && (
            <a href={`/auth/entra/start${nextSuffix}`} className={buttonClass('secondary', 'md', 'w-full')}>Sign in with Microsoft</a>
          )}
        </div>
      </div>
    </div>
  );
}
