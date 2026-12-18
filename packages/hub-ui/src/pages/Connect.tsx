import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import { Check, Cpu, AlertTriangle, KeyRound } from 'lucide-react';
import { api } from '../api';

export function ConnectPage() {
  const [params] = useSearchParams();
  const initial = (params.get('code') ?? '').toUpperCase();
  const [code, setCode] = useState(initial);
  // `agenfk hub admin login` (CGLAB-702) sends kind=admin: approving grants the
  // terminal ADMIN access as you, which is not what connecting a device does.
  const isAdmin = params.get('kind') === 'admin';
  // Phase 2 (INFRA-463): `agenfk hub login` opens /connect?mode=loopback with
  // PKCE parameters so a signed-in member can approve their own machine and
  // redirect straight back to the CLI's 127.0.0.1 callback listener.
  const isLoopback = !isAdmin && params.get('mode') === 'loopback';
  const redirectUri = params.get('redirect_uri') ?? '';
  const codeChallenge = params.get('code_challenge') ?? '';
  const codeChallengeMethod = params.get('code_challenge_method') ?? '';
  const state = params.get('state') ?? '';
  const installationId = params.get('installation_id') ?? '';
  const osUser = params.get('os_user');
  const gitName = params.get('git_name');
  const gitEmail = params.get('git_email');

  const approve = useMutation({
    mutationFn: async (userCode: string) =>
      (await api.post(isAdmin ? '/hub/admin-device/approve' : '/hub/device/approve', { userCode })).data,
  });

  const approveLoopback = useMutation({
    mutationFn: async () =>
      (await api.post('/hub/enroll/authorize', {
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        state,
        installation: {
          installationId,
          osUser: osUser || null,
          gitName: gitName || null,
          gitEmail: gitEmail || null,
        },
      })).data as { redirectUrl?: string; expiresAt?: string },
    onSuccess: (data) => {
      const target = typeof data?.redirectUrl === 'string' ? data.redirectUrl : '';
      try {
        const u = new URL(target);
        if (
          u.protocol === 'http:'
          && (u.hostname === '127.0.0.1' || u.hostname === '[::1]')
          && u.pathname === '/callback'
          && !u.username
          && !u.password
        ) {
          window.location.assign(u.toString());
        }
      } catch { /* invalid URL, jsdom, or blocked navigation */ }
    },
  });

  useEffect(() => {
    if (initial && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(initial)) setCode(initial);
  }, [initial]);

  const formatted = code.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 8);
  const display = formatted.length > 4 ? `${formatted.slice(0, 4)}-${formatted.slice(4)}` : formatted;
  const ready = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(display);
  const loopbackReady = Boolean(redirectUri && codeChallenge && codeChallengeMethod === 'S256' && state && installationId);
  const activeMutation = isLoopback ? approveLoopback : approve;

  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas p-6">
      <div className="w-full max-w-md bg-card-glass backdrop-blur border border-border-soft rounded-2xl shadow-sm p-7">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-accent-fill text-accent-ink flex items-center justify-center">
            {isAdmin ? <KeyRound className="w-5 h-5" /> : <Cpu className="w-5 h-5" />}
          </div>
          <div>
            <p className="eyebrow text-accent-ink">{isAdmin ? 'Admin CLI sign-in' : 'Connect a device'}</p>
            <h1 className="text-title font-bold text-ink">{isAdmin ? 'Authorize the admin CLI' : 'Authorize this installation'}</h1>
          </div>
        </div>

        {activeMutation.isSuccess ? (
          <div className="mt-5 p-4 rounded-xl bg-status-ok-bg border border-status-ok-text/40 flex items-start gap-3">
            <Check className="w-5 h-5 text-status-ok-text mt-0.5 shrink-0" />
            <div>
              <div className="text-body font-semibold text-status-ok-text">{isAdmin ? 'Admin CLI signed in' : 'Device connected'}</div>
              <p className="mt-0.5 text-small text-status-ok-text">Return to your terminal — the agenfk CLI will pick up the new credentials within a few seconds.</p>
            </div>
          </div>
        ) : isLoopback ? (
          <>
            <p className="mt-4 text-body text-ink-secondary">
              Approve connecting this machine to your Hub account. Only approve a request you started yourself from <span className="font-mono">agenfk hub login</span>.
            </p>
            <dl className="mt-4 space-y-1.5 rounded-xl border border-border-soft bg-canvas p-3 text-small">
              <div className="flex justify-between gap-2">
                <dt className="text-ink-tertiary">Installation</dt>
                <dd className="font-mono text-ink truncate">{installationId || 'unknown'}</dd>
              </div>
              {osUser && (
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-tertiary">OS user</dt>
                  <dd className="font-mono text-ink truncate">{osUser}</dd>
                </div>
              )}
              {gitEmail && (
                <div className="flex justify-between gap-2">
                  <dt className="text-ink-tertiary">Git email</dt>
                  <dd className="font-mono text-ink truncate">{gitEmail}</dd>
                </div>
              )}
            </dl>
            {approveLoopback.isError && (
              <div className="mt-3 p-3 rounded-xl bg-status-danger-bg border border-status-danger-text/40 text-small text-status-danger-text flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{(approveLoopback.error as any)?.response?.data?.error ?? 'Could not authorize this installation.'}</span>
              </div>
            )}
            <button
              disabled={!loopbackReady || approveLoopback.isPending}
              onClick={() => approveLoopback.mutate()}
              className="mt-5 w-full py-2.5 rounded-xl bg-brand text-navy disabled:opacity-50 font-bold transition-colors"
            >
              {approveLoopback.isPending ? 'Approving…' : 'Approve & connect'}
            </button>
          </>
        ) : (
          <>
            {isAdmin ? (
              <p className="mt-4 text-body text-ink-secondary">
                Enter the code shown by your <span className="font-mono">agenfk hub admin login</span> command. Approving gives that terminal admin access to this hub, as you, for 12 hours. Approve only a code you started yourself.
              </p>
            ) : (
              <p className="mt-4 text-body text-ink-secondary">
                Enter the code shown by your <span className="font-mono">agenfk hub login</span> command, then approve the connection. The token will be bound to your current org.
              </p>
            )}
            <label className="block mt-5">
              <span className="eyebrow text-ink-tertiary">Device code</span>
              <input
                value={display}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                placeholder="ABCD-EFGH"
                spellCheck={false}
                autoComplete="off"
                className="mt-1.5 w-full px-3 py-2.5 rounded-xl border border-border-soft bg-canvas text-ink font-mono tracking-[0.2em] text-center uppercase text-title focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-focus-ring"
              />
            </label>
            {approve.isError && (
              <div className="mt-3 p-3 rounded-xl bg-status-danger-bg border border-status-danger-text/40 text-small text-status-danger-text flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{(approve.error as any)?.response?.data?.error ?? 'Could not approve. Re-check the code.'}</span>
              </div>
            )}
            <button
              disabled={!ready || approve.isPending}
              onClick={() => approve.mutate(display)}
              className="mt-5 w-full py-2.5 rounded-xl bg-brand text-navy disabled:opacity-50 font-bold transition-colors"
            >
              {approve.isPending ? 'Approving…' : isAdmin ? 'Approve admin sign-in' : 'Approve & connect'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
