import { describe, it, expect } from 'vitest';
// The extension file is loaded by pi and omp themselves; here it is imported directly.
// @ts-ignore
import activate, { hostHarness } from '../../../../bin/agenfk-pi-extension.ts';

/**
 * GH-455: omp (Oh My Pi) runs pi's extension file unchanged, so the file has to
 * tell which of the two loaded it. Shapes below were read from the real programs
 * (omp 19.8.6, pi 1.4.0): omp's API object carries its bundled libraries, pi's does not.
 */
type Handler = (event: any, ctx: any) => unknown;

function host(kind: 'pi' | 'omp') {
  const handlers: Record<string, Handler[]> = {};
  const sent: string[] = [];
  const base = {
    on: (event: string, h: Handler) => { (handlers[event] ??= []).push(h); },
    sendMessage: (m: { content: string }) => { sent.push(m.content); },
  };
  const api = kind === 'omp' ? { ...base, logger: {}, zod: {}, arktype: {}, typebox: {} } : base;
  return { api, sent, fire: (event: string, e: any, ctx: any) => (handlers[event] ?? []).map((h) => h(e, ctx)) };
}

const asked: Array<[string | undefined, string]> = [];
const deps = {
  gatekeeperVerdict: () => null,
  enforcerVerdict: () => null,
  readVerdict: () => null,
  prReminder: (command: string | undefined, harness: string) => {
    asked.push([command, harness]);
    return { message: `harness = "${harness}"` };
  },
  readDefaultModel: () => null,
  readTranscriptModel: () => null,
  readEnvModel: () => null,
};

function run(kind: 'pi' | 'omp', command = 'agenfk pr create abc --title "T"', model: object | null = { provider: 'bridge', id: 'haiku' }, d: object = deps) {
  const h = host(kind);
  asked.length = 0;
  activate(h.api as any, d as any);
  const notes: string[] = [];
  const ctx = { cwd: '/w', model, ui: { notify: (m: string) => notes.push(m) } };
  h.fire('session_start', {}, ctx);
  const input = { command };
  h.fire('tool_call', { toolName: 'bash', input }, ctx);
  h.fire('tool_result', { toolName: 'bash', input }, ctx);
  return { command: input.command, sent: h.sent, notes, asked: [...asked] };
}

describe('the extension names the harness that loaded it', () => {
  it('knows omp by its API object, and pi by the lack of it', () => {
    expect(hostHarness(host('omp').api, '/usr/bin/node')).toBe('omp');
    expect(hostHarness(host('pi').api, '/usr/bin/node')).toBe('pi');
  });

  it('knows omp by its own binary when the API object gives no answer', () => {
    expect(hostHarness({}, '/Users/x/.local/bin/omp')).toBe('omp');
    expect(hostHarness({}, 'C:\\tools\\omp.exe')).toBe('omp');
    expect(hostHarness({}, '/opt/pompom/bin/pi')).toBe('pi');
    expect(hostHarness(undefined, undefined)).toBe('pi');
  });

  it('reports omp on the PR command, the reminder and the start notice', () => {
    const r = run('omp');
    expect(r.command).toBe('agenfk pr create abc --title "T" --model bridge/haiku --harness omp');
    expect(r.asked.map(([, h]) => h)).toEqual(['omp']);
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toContain('--harness omp');
    expect(r.sent[0]).not.toMatch(/harness (= )?"?pi\b/);
    expect(r.notes[0]).toContain('(omp)');
  });

  it('does not take pi\'s default model for omp\'s', () => {
    const cmd = 'agenfk pr create abc --title "T"';
    const settings = { ...deps, readDefaultModel: () => 'pi-default' };
    expect(run('omp', cmd, null, settings).command).toBe(cmd);
    expect(run('pi', cmd, null, settings).command).toBe(`${cmd} --model pi-default --harness pi`);
  });

  it('is judged by Airlock as omp: its own policy rules, its own launch command', () => {
    for (const kind of ['omp', 'pi'] as const) {
      const other = kind === 'omp' ? 'pi' : 'omp';
      const requests: any[] = [];
      const state = (client: string) => ({ mode: 'enforce', revision: 1, models: [{ client }] });
      const blocked = (client: string, input: Record<string, unknown>) => {
        const h = host(kind);
        activate(h.api as any, {
          ...deps, readAirlockState: () => state(client), isSandboxed: () => false,
          airlockVerdict: (r: any) => { requests.push(r); return { status: 'unreachable' }; },
        } as any);
        const ctx = { cwd: '/w', model: { provider: 'bridge', id: 'haiku' } };
        return h.fire('tool_call', { toolName: 'bash', input }, ctx).find((x: any) => x?.block) as any;
      };
      // The call the server could not judge, and the launch gate, which refuses any call outside the sandbox.
      const curl = { command: 'curl https://example.com' };
      expect(blocked(kind, curl)?.reason).toContain('could not be reached');
      expect(blocked(kind, {})?.reason).toContain(`agenfk airlock ${kind}`);
      for (const input of [curl, {}]) expect(blocked(other, input)).toBeUndefined();
      expect(new Set(requests.map((r) => r.client))).toEqual(new Set([kind]));
    }
  });

  it('still reports pi for a pi session', () => {
    const r = run('pi');
    expect(r.command).toBe('agenfk pr create abc --title "T" --model bridge/haiku --harness pi');
    expect(r.asked.map(([, h]) => h)).toEqual(['pi']);
    expect(r.sent[0]).toContain('--harness pi');
    expect(r.notes[0]).toContain('(pi)');
  });

  it('corrects a wrong harness even when the model is already right, or unknown', () => {
    const cmd = 'agenfk pr create abc --model bridge/haiku --harness pi';
    expect(run('omp', cmd).command).toBe(`${cmd} --harness omp`);
    expect(run('omp', `${cmd} | head`, null).command).toBe(`${cmd} --harness omp | head`);
    expect(run('omp', 'agenfk pr create abc --model bridge/haiku --harness omp').command)
      .toBe('agenfk pr create abc --model bridge/haiku --harness omp');
    expect(run('pi', cmd).command).toBe(cmd);
  });
});
