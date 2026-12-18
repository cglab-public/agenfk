import * as http from 'http';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import axios from 'axios';

export interface LoopbackInstallationIdentity {
  installationId: string;
  osUser: string;
  gitName: string | null;
  gitEmail: string | null;
}

export interface LoopbackEnrollmentResult {
  token: string;
  orgId: string;
  hubUrl: string;
  expiresAt?: string;
  user?: { email: string };
}

export interface LoopbackEnrollmentOptions {
  hubUrl: string;
  installation: LoopbackInstallationIdentity;
  timeoutMs?: number;
  /** Called once the loopback listener is ready with the Hub `/connect` URL to open in a browser. */
  onAuthorizeUrl: (authorizeUrl: string) => void | Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

const CONNECTED_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>AgEnFK Connected</title>
<style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:480px;margin:4rem auto;padding:0 1.25rem;color:#111}
.card{border:1px solid #d4d4d8;border-radius:12px;padding:1.5rem}h1{margin:0 0 .5rem;font-size:1.25rem}</style></head>
<body><div class="card"><h1>Connected to AgEnFK Hub</h1><p>Your CLI has received its credentials. You can close this tab and return to your terminal.</p></div></body></html>`;

/**
 * Whether this shell looks capable of opening a local desktop browser that can
 * reach 127.0.0.1. Headless Linux containers and remote SSH sessions without a
 * display fall back to the device-code flow immediately rather than waiting out
 * the loopback timeout.
 */
export function canUseLoopbackBrowser(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (platform === 'darwin' || platform === 'win32') {
    return !env.SSH_CONNECTION && !env.SSH_TTY;
  }
  // WSL can launch the host Windows browser via cmd.exe / wslview even without X11.
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  if (env.SSH_CONNECTION || env.SSH_TTY) return false;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * RFC 8252 loopback PKCE (S256) self-enrollment flow for `agenfk hub login`.
 * Starts an ephemeral HTTP listener on 127.0.0.1:0, opens the Hub's `/connect`
 * page, waits for the single-use authorization code callback, verifies state
 * in constant time, and exchanges (code, codeVerifier, redirectUri) for a
 * member-bound installation API key.
 */
export async function runLoopbackEnrollment(opts: LoopbackEnrollmentOptions): Promise<LoopbackEnrollmentResult> {
  const hubBase = opts.hubUrl.replace(/\/$/, '');
  const timeoutMs = Math.max(5_000, opts.timeoutMs ?? 10 * 60 * 1000);
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Prevent unhandled rejection if the timeout/error fires while onAuthorizeUrl is still awaiting.
  codePromise.catch(() => {});

  let expectedHost = '';
  const server = http.createServer((req, res) => {
    try {
      // Defense-in-depth against DNS rebinding to 127.0.0.1.
      const host = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
      if (expectedHost && host !== expectedHost) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden host');
        return;
      }
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'GET' || reqUrl.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const receivedState = reqUrl.searchParams.get('state') ?? '';
      const receivedCode = reqUrl.searchParams.get('code') ?? '';
      const errParam = reqUrl.searchParams.get('error');
      if (!receivedState || !safeEqual(receivedState, state)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Invalid state parameter');
        return;
      }
      if (errParam) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Authorization refused', () => {
          rejectCode(new Error(`Hub refused authorization: ${errParam}`));
        });
        return;
      }
      if (!receivedCode) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Missing authorization code');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(CONNECTED_HTML, () => {
        resolveCode(receivedCode);
      });
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Could not determine loopback listener port');
  }
  expectedHost = `127.0.0.1:${addr.port}`;
  const redirectUri = `http://${expectedHost}/callback`;

  const authUrl = new URL(`${hubBase}/connect`);
  authUrl.searchParams.set('mode', 'loopback');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('installation_id', opts.installation.installationId);
  if (opts.installation.osUser) authUrl.searchParams.set('os_user', opts.installation.osUser);
  if (opts.installation.gitName) authUrl.searchParams.set('git_name', opts.installation.gitName);
  if (opts.installation.gitEmail) authUrl.searchParams.set('git_email', opts.installation.gitEmail);

  const timer = setTimeout(() => {
    rejectCode(new Error('Timed out waiting for browser authorization.'));
  }, timeoutMs);

  let code: string;
  try {
    await Promise.resolve(opts.onAuthorizeUrl(authUrl.toString()));
    code = await codePromise;
  } finally {
    clearTimeout(timer);
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      (server as any).closeIdleConnections?.();
      setTimeout(() => {
        (server as any).closeAllConnections?.();
        resolve();
      }, 250).unref?.();
    });
  }

  const { data } = await axios.post(
    `${hubBase}/hub/enroll/exchange`,
    { code, codeVerifier, redirectUri },
    { timeout: 10_000 },
  );
  return {
    token: String(data.token),
    orgId: String(data.orgId),
    hubUrl: String(data.hubUrl ?? hubBase).replace(/\/$/, ''),
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : undefined,
    user: data.user && typeof data.user.email === 'string' ? { email: data.user.email } : undefined,
  };
}
