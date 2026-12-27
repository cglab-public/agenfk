/**
 * GH-432 (77fc7a0d): inside the machine, a launch that requires enforce leaves a file
 * root owns beside the policy state. While the server cannot answer, every adapter then
 * refuses, though the state says the org observes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
// @ts-ignore — a plain ESM hook script with no type declarations
import { decideWhenUnreachable } from '../../../../bin/agenfk-airlock.mjs';
// @ts-ignore — a plain ESM hook script with no type declarations
import { judgeHookCall } from '../../../../bin/agenfk-airlock-hook.mjs';
// @ts-ignore — a plain ESM hook script with no type declarations
import * as airlock from '../../../../bin/agenfk-airlock.mjs';
import { airlockWhenUnreachable, readAirlockStateFile } from '../../../../bin/agenfk-pi-extension';

let home: string;
let stateFile: string;
const state = { mode: 'observe', revision: 3, source: 'hub', models: [{ client: 'opencode' }], appliesWhenModelUnknown: false };
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'airlock-strict-hooks-'));
  fs.mkdirSync(path.join(home, '.agenfk'));
  stateFile = path.join(home, '.agenfk', 'airlock-state.json');
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });
const requireEnforce = () => fs.writeFileSync(path.join(home, '.agenfk', 'airlock-require-enforce'), '');

describe.each([['the state says observe', true], ['there is no state', false]])('the server cannot answer, %s', (_n, withState) => {
  beforeEach(() => { if (withState) fs.writeFileSync(stateFile, JSON.stringify(state)); });

  it('Claude Code, Codex, agy and OpenCode: allowed without the file, refused with it, whatever the model', () => {
    for (const session of [{ client: 'agy', model: 'google/gemini-3' }, { client: 'claude', model: null }]) {
      expect(decideWhenUnreachable(null, stateFile, session).block).toBe(false);
    }
    requireEnforce();
    for (const session of [{ client: 'agy', model: 'google/gemini-3' }, { client: 'claude', model: null }]) {
      expect(decideWhenUnreachable(null, stateFile, session).block).toBe(true);
    }
  });

  it('pi: the same', () => {
    const decide = () => airlockWhenUnreachable(null, readAirlockStateFile(home), { provider: 'google', id: 'gemini-3' }).block;
    expect(decide()).toBe(false);
    requireEnforce();
    expect(decide()).toBe(true);
  });
});

it('the agy hook denies the call, with a reason', async () => {
  fs.writeFileSync(stateFile, JSON.stringify(state));
  requireEnforce();
  const down = { ...airlock, requestVerdict: async () => ({ status: 'unreachable', reason: 'down' }) };
  const answer = await judgeHookCall({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } } }, { env: { AGENFK_AIRLOCK_SANDBOX: 'agy' }, argv: [], airlock: down, stateFile });
  expect(answer).toEqual({ decision: 'deny', reason: expect.stringContaining('could not be reached') });
});
