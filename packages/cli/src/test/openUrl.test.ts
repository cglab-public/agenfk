/**
 * CGLAB-702 review: a verification URL comes from the hub, so opening it must
 * never pass through a shell, and only http(s) is opened.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { execFile, exec } = vi.hoisted(() => ({ execFile: vi.fn(), exec: vi.fn() }));
vi.mock('child_process', async (orig) => ({ ...(await orig<any>()), execFile, exec }));

import { openUrlInBrowser, openUrlInBrowserChecked } from '../openUrl';
import { canUseLoopbackBrowser } from '../hub/loopbackLogin';

beforeEach(() => { execFile.mockReset(); exec.mockReset(); });

describe('openUrlInBrowser', () => {
  it('hands a URL full of shell syntax to the opener as ONE argument, with no shell', () => {
    const evil = 'https://hub.example/connect?code=$(touch /tmp/pwned)`id`&x=1;rm';
    expect(openUrlInBrowser(evil, 'darwin')).toBe(true);
    expect(exec).not.toHaveBeenCalled();
    expect(execFile).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = execFile.mock.calls[0];
    expect(cmd).toBe('open');
    expect(args).toEqual([new URL(evil).href]);
    expect(opts?.shell).toBeFalsy();
  });

  it('uses xdg-open on Linux and rundll32 (not cmd) on Windows', () => {
    openUrlInBrowser('https://hub.example/a&b', 'linux');
    openUrlInBrowser('https://hub.example/a&b', 'win32');
    expect(execFile.mock.calls[0][0]).toBe('xdg-open');
    expect(execFile.mock.calls[1][0]).toBe('rundll32');
    expect(execFile.mock.calls[1][1]).toEqual(['url.dll,FileProtocolHandler', 'https://hub.example/a&b']);
  });

  it('opens nothing that is not http(s)', () => {
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', '--help', 'not a url', 'smb://x/y']) {
      expect(openUrlInBrowser(bad, 'darwin')).toBe(false);
    }
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('openUrlInBrowserChecked', () => {
  const url = 'https://hub.example/connect';
  const finish = (err: Error | null) => execFile.mockImplementation((_c: any, _a: any, _o: any, cb: any) => { setImmediate(() => cb(err)); });

  it('says no when the opener is missing or fails, so the login can fall back to a code', async () => {
    finish(new Error('spawn xdg-open ENOENT'));
    expect(await openUrlInBrowserChecked(url, 'linux')).toBe(false);
  });

  it('says yes when the opener succeeds', async () => {
    finish(null);
    expect(await openUrlInBrowserChecked(url, 'darwin')).toBe(true);
  });

  it('does not wait for an opener that stays running, as xdg-open can with the browser', async () => {
    execFile.mockImplementation(() => {});
    expect(await openUrlInBrowserChecked(url, 'linux', 20)).toBe(true);
  });

  it('opens nothing that is not http(s)', async () => {
    expect(await openUrlInBrowserChecked('file:///etc/passwd', 'darwin')).toBe(false);
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('canUseLoopbackBrowser', () => {
  it('an SSH session into WSL has no browser to come back to', () => {
    expect(canUseLoopbackBrowser('linux', { WSL_DISTRO_NAME: 'Ubuntu', SSH_CONNECTION: '1' })).toBe(false);
    expect(canUseLoopbackBrowser('linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toBe(true);
  });
});
