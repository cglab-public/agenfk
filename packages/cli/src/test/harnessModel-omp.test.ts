import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { detectHarnessModel, harnessActor } from '../harnessModel';

/** GH-455: which model and session an omp shell belongs to. */
const ID = '01a2bca3-2b45-7170-9c6b-67f413246722';
const CHILD = '01a2bca3-4a41-76cc-a552-2879eaaadaaa';

describe('omp sessions', () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-omp-model-')); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const write = (rel: string, id: string, models: object[], cwd = '/work/proj') => {
    const file = path.join(home, '.omp', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [
      { type: 'title', title: 'x' }, { type: 'session', version: 3, id, cwd },
      ...models.map((m) => ({ type: 'model_change', ...m })),
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  };
  const top = `agent/sessions/-work-proj/2026-12-28T12-32-19-781Z_${ID}`;

  it('reports the model in force as omp, without the provider it was routed through', () => {
    const file = write(`${top}.jsonl`, ID, [{ model: 'bridge/haiku' }, { model: 'openrouter/anthropic/claude-haiku-5.5' }]);
    const want = { model: 'anthropic/claude-haiku-5.5', harness: 'omp', source: file };
    expect(detectHarnessModel({ cwd: '/work/proj', home, env: { PI_SESSION_FILE: file } })).toEqual(want);
    expect(detectHarnessModel({ cwd: '/work/proj', home, env: {} })).toEqual(want);
  });

  it('ignores a model chosen for another role (titles, planning)', () => {
    // omp bills those as model_usage, and leaves the session's model as it was.
    const file = write(`${top}.jsonl`, ID, [{ model: 'bridge/haiku', role: 'default' }, { type: 'model_usage', purpose: 'title', provider: 'bridge', model: 'tiny' }]);
    expect(detectHarnessModel({ cwd: '/work/proj', home, env: { PI_SESSION_FILE: file } })!.model).toBe('haiku');
  });

  it('follows every switch of the session\'s model: /model, a role, a handoff, a fallback', () => {
    for (const role of ['temporary', 'slow', 'smol', 'prewalk', 'fallback']) {
      const file = write(`${top}.jsonl`, ID, [{ model: 'bridge/haiku', role: 'default' }, { model: 'bridge/opus', role }]);
      expect(detectHarnessModel({ cwd: '/work/proj', home, env: { PI_SESSION_FILE: file } })!.model, role).toBe('opus');
    }
  });

  it('does not take a subagent\'s transcript for the session running in a folder', () => {
    write(`${top}.jsonl`, ID, [{ model: 'bridge/haiku' }]);
    const child = write(`${top}/Echo.jsonl`, CHILD, [{ model: 'bridge/other' }]);
    fs.utimesSync(child, new Date(), new Date(Date.now() + 5000));
    expect(detectHarnessModel({ cwd: '/work/proj', home, env: {} })!.model).toBe('haiku');
    expect(detectHarnessModel({ cwd: '/work/proj', home, env: { PI_SESSION_FILE: child } })!.model).toBe('other');
  });

  it('names the author as omp, by the id in the session header, subagents and profiles included', () => {
    const files: Array<[string, string]> = [
      [write(`${top}.jsonl`, ID, []), ID],
      [write(`${top}/Echo.jsonl`, CHILD, []), CHILD],
      [write(`profiles/work/agent/sessions/-p/t_${ID}.jsonl`, ID, []), ID],
    ];
    for (const [file, sessionId] of files) expect(harnessActor({ PI_SESSION_FILE: file }, home)).toEqual({ client: 'omp', sessionId });
  });

  it('prefers omp\'s own session over a Claude Code session omp was started from', () => {
    const file = write(`${top}.jsonl`, ID, []);
    expect(harnessActor({ PI_SESSION_FILE: file, CLAUDE_CODE_SESSION_ID: 'outer' }, home)).toEqual({ client: 'omp', sessionId: ID });
  });
});
