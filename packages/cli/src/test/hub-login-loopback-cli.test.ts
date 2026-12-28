/**
 * Phase 2 of the Hub auto-join epic (INFRA-463): `agenfk hub login --url <hub>`
 * signs in through the loopback PKCE flow by default and falls back to the
 * device-code flow when it cannot use it.
 *
 * hub-self-enroll-cli.test.ts proves the loopback helper against a real Hub.
 * This file drives the command itself, with axios and the helper mocked, so
 * the choice between the two flows is pinned:
 *  - the Hub advertises loopbackEnroll: the browser opens the /connect URL and
 *    the returned key is written, with no device code requested;
 *  - the flag is false, /auth/providers fails, the browser does not open, the
 *    shell cannot open a local browser, or --device is passed: device flow.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import * as fs from 'fs';
import * as path from 'path';
import { registerHubCommands } from '../commands/hub';

const { sandboxHome } = vi.hoisted(() => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');
  return { sandboxHome: fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-hub-loopback-login-')) };
});
const { mockGet, mockPost, loopback, browser } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  loopback: { canUse: true, run: vi.fn() },
  browser: { opens: true, opened: [] as string[] },
}));
vi.mock('axios', () => ({ default: { get: mockGet, post: mockPost } }));
vi.mock('@agenfk/telemetry', () => ({
  getApiUrl: () => 'http://localhost:3000',
  getInstallationId: () => 'inst-test',
}));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: actual, homedir: () => sandboxHome };
});
vi.mock('../hub/loopbackLogin', () => ({
  canUseLoopbackBrowser: () => loopback.canUse,
  runLoopbackEnrollment: (opts: any) => loopback.run(opts),
}));
vi.mock('../openUrl', () => ({
  openUrlInBrowser: (url: string) => { browser.opened.push(url); return browser.opens; },
  openUrlInBrowserChecked: async (url: string) => { browser.opened.push(url); return browser.opens; },
}));

const HUB = 'https://hub.acme.com';
const AUTHORIZE_URL = `${HUB}/connect?mode=loopback&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback`;
const HUB_CONFIG = path.join(sandboxHome, '.agenfk', 'hub.json');

/** GET router. `providers` undefined = /auth/providers fails. */
function route(providers?: Record<string, unknown>): void {
  mockGet.mockImplementation(async (url: string) => {
    if (url.endsWith('/healthz')) return { status: 200, data: { ok: true, service: 'agenfk-hub' } };
    if (url.endsWith('/auth/providers')) {
      if (providers === undefined) throw new Error('ECONNRESET');
      return { status: 200, data: providers };
    }
    if (url.includes('/internal/hub/status')) return { status: 200, data: { enabled: true, outboxDepth: 0, orgs: {} } };
    throw new Error(`unexpected GET ${url}`);
  });
}

/** POST router: the device flow approves on the first poll. */
function routeDevice(): void {
  mockPost.mockImplementation(async (url: string) => {
    if (url.endsWith('/hub/device/start')) {
      return { status: 200, data: { deviceCode: 'dc', userCode: 'UC-1', verificationUri: `${HUB}/hub/device`, interval: 1 } };
    }
    if (url.endsWith('/hub/device/poll')) {
      return { status: 200, data: { status: 'approved', token: 'tok-device', orgId: 'acme', hubUrl: HUB } };
    }
    if (url.includes('/internal/hub/reload')) return { status: 200, data: { changed: true } };
    throw new Error(`unexpected POST ${url}`);
  });
}

/** The loopback helper opens the authorize URL through the command's callback, then returns a key. */
function loopbackApproves(): void {
  loopback.run.mockImplementation(async (opts: any) => {
    await opts.onAuthorizeUrl(AUTHORIZE_URL);
    return { token: 'tok-loopback', orgId: 'acme', hubUrl: HUB, user: { email: 'dev@acme.com' } };
  });
}

const devicePosts = () => mockPost.mock.calls.filter(c => String(c[0]).endsWith('/hub/device/start'));
const providerGets = () => mockGet.mock.calls.filter(c => String(c[0]).endsWith('/auth/providers'));

async function login(args: string[] = []): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerHubCommands(program);
  // The device flow sleeps `interval` seconds before each poll: drain it under a fake clock.
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  try {
    const done = program.parseAsync(['hub', 'login', '--url', HUB, ...args], { from: 'user' });
    // Observed now so a refusal settling while the timers drain is not reported as unhandled;
    // `await done` below still rejects with it.
    done.catch(() => {});
    await vi.runAllTimersAsync();
    await done;
  } finally {
    vi.useRealTimers();
  }
}

const savedConfig = () => JSON.parse(fs.readFileSync(HUB_CONFIG, 'utf8'));

beforeEach(() => {
  try { fs.unlinkSync(HUB_CONFIG); } catch { /* none yet */ }
  mockGet.mockReset(); mockPost.mockReset(); loopback.run.mockReset();
  loopback.canUse = true;
  browser.opens = true;
  browser.opened = [];
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as any);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('agenfk hub login: loopback by default, device flow as the fallback', () => {
  it('opens the loopback authorize URL and writes the returned key when the Hub advertises loopbackEnroll', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    loopbackApproves();
    await login();
    expect(loopback.run).toHaveBeenCalledTimes(1);
    expect(loopback.run.mock.calls[0][0].hubUrl).toBe(HUB);
    expect(browser.opened).toEqual([AUTHORIZE_URL]);
    expect(savedConfig()).toEqual({ url: HUB, token: 'tok-loopback', orgId: 'acme', source: 'flag' });
    expect(devicePosts()).toHaveLength(0);
  });

  it('uses the device flow when the Hub does not advertise loopbackEnroll', async () => {
    route({ loopbackEnroll: false });
    routeDevice();
    loopbackApproves();
    await login();
    expect(loopback.run).not.toHaveBeenCalled();
    expect(devicePosts()).toHaveLength(1);
    expect(savedConfig().token).toBe('tok-device');
  });

  it('uses the device flow when /auth/providers cannot be read', async () => {
    route(undefined);
    routeDevice();
    loopbackApproves();
    await login();
    expect(providerGets()).toHaveLength(1);
    expect(loopback.run).not.toHaveBeenCalled();
    expect(savedConfig().token).toBe('tok-device');
  });

  it('falls back to the device flow when the browser does not open the authorize URL', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    // The real helper waits for the browser's callback until it times out, so the
    // command must abort it from onAuthorizeUrl when the browser did not open.
    loopback.run.mockImplementation(async (opts: any) => {
      await opts.onAuthorizeUrl(AUTHORIZE_URL);
      throw new Error('Timed out waiting for the browser');
    });
    browser.opens = false;
    await login();
    expect(loopback.run).toHaveBeenCalledTimes(1);
    expect(devicePosts()).toHaveLength(1);
    expect(savedConfig().token).toBe('tok-device');
  });

  it('falls back to the device flow when the Hub answers the loopback exchange with 404', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    loopback.run.mockRejectedValue(Object.assign(new Error('Not Found'), { response: { status: 404 } }));
    await login();
    expect(devicePosts()).toHaveLength(1);
    expect(savedConfig().token).toBe('tok-device');
  });

  it('skips loopback without asking the Hub when this shell cannot open a local browser', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    loopbackApproves();
    loopback.canUse = false;
    await login();
    expect(providerGets()).toHaveLength(0);
    expect(loopback.run).not.toHaveBeenCalled();
    expect(savedConfig().token).toBe('tok-device');
  });

  it('--device forces the device flow even when the Hub advertises loopbackEnroll', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    loopbackApproves();
    await login(['--device']);
    expect(providerGets()).toHaveLength(0);
    expect(loopback.run).not.toHaveBeenCalled();
    expect(devicePosts()).toHaveLength(1);
    expect(savedConfig().token).toBe('tok-device');
  });

  it('stops with an error, writing nothing, when the loopback sign-in fails for another reason', async () => {
    route({ loopbackEnroll: true });
    routeDevice();
    loopback.run.mockRejectedValue(Object.assign(new Error('Request failed'), { response: { status: 403, data: { error: 'member_suspended' } } }));
    await expect(login()).rejects.toThrow('exit 1');
    expect(devicePosts()).toHaveLength(0);
    expect(fs.existsSync(HUB_CONFIG)).toBe(false);
  });
});
