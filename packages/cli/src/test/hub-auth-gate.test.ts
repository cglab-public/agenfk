/**
 * An expired or revoked hub sign-in answers "Unauthenticated" and exits 4,
 * before the command does anything: an agent that sees a non-zero exit runs the
 * command again, so it must not have created a card the first time.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { installHubAuthGate, UNAUTHENTICATED_EXIT_CODE } from '../hubAuthGate';

function make(status: unknown) {
  const ran: string[] = [];
  const program = new Command();
  program.exitOverride();
  const add = (parent: Command, name: string) => parent.command(name).allowUnknownOption().argument('[x]').action(() => { ran.push(name); });
  for (const n of ['create', 'verify', 'list', 'gatekeeper', 'up', 'down', 'restart', 'upgrade', 'mcp', 'health']) add(program, n);
  const hub = program.command('hub');
  for (const n of ['login', 'logout', 'status']) add(hub, n);
  add(hub.command('admin'), 'users');
  const airlock = program.command('airlock');
  for (const n of ['exec', 'claude']) add(airlock, n);
  const read = vi.fn(async () => status);
  installHubAuthGate(program, read);
  return { ran, read, run: (...a: string[]) => program.parseAsync(a, { from: 'user' }) };
}

let err: any; let log: any;
beforeEach(() => {
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as any);
  err = vi.spyOn(console, 'error').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });
// The server runs the suite with colours on.
// eslint-disable-next-line no-control-regex
const said = () => err.mock.calls.flat().join('\n').replace(/\x1b\[[0-9;]*m/g, '');

describe('hub sign-in gate', () => {
  it('uses the exit code gh uses for "authentication required"', () => { expect(UNAUTHENTICATED_EXIT_CODE).toBe(4); });

  it.each([
    ['token_expired', /expired/], ['token_invalid', /revoked/], ['member_inactive', /deactivated/],
  ])('%s: refuses before the command runs, on stderr only', async (code, why) => {
    for (const cmd of ['create', 'verify', 'list', 'gatekeeper']) {
      const m = make({ enabled: true, authRejected: code });
      await expect(m.run(cmd)).rejects.toThrow('exit 4');
      expect(m.ran).toEqual([]);
    }
    expect(said()).toMatch(/^Unauthenticated: /);
    expect(said()).toMatch(why);
    expect(log).not.toHaveBeenCalled();
  });

  it('names the command that fixes it, except for a member an admin deactivated', async () => {
    await expect(make({ authRejected: 'token_expired' }).run('list')).rejects.toThrow();
    expect(said()).toContain('agenfk hub login');
    err.mockClear();
    await expect(make({ authRejected: 'member_inactive' }).run('list')).rejects.toThrow();
    expect(said()).toMatch(/admin/);
  });

  it('lets through the commands that fix it or run the services', async () => {
    for (const cmd of [['hub', 'login'], ['hub', 'logout'], ['hub', 'status'], ['hub', 'admin', 'users'], ['up'], ['down'], ['restart'], ['upgrade'], ['mcp'], ['health'], ['airlock', 'exec']]) {
      const m = make({ authRejected: 'token_expired' });
      await m.run(...cmd);
      expect(m.ran, cmd.join(' ')).toEqual([cmd[cmd.length - 1]]);
    }
  });

  it("lets the server's sandboxed test run through, but not a new sandbox", async () => {
    const m = make({ authRejected: 'token_expired' });
    await m.run('airlock', 'exec');
    await expect(m.run('airlock', 'claude')).rejects.toThrow('exit 4');
    expect(m.ran).toEqual(['exec']);
  });

  it.each([
    ['the hub is only unreachable', { enabled: true, authRejected: null, halted: true, consecutiveFailures: 9 }],
    ['no hub is configured', { enabled: false }],
    ['the local server does not answer', null],
    ['an older local server says nothing about it', { enabled: true, halted: true, lastError: 'HTTP 401: Invalid or revoked token' }],
  ])('runs the command when %s', async (_n, status) => {
    const m = make(status);
    await m.run('create');
    expect(m.ran).toEqual(['create']);
  });
});
