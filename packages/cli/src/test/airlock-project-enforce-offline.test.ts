/**
 * GH-432 (77fc7a0d): the server does not answer and the rules come from the read-only
 * sync's cache. A project held to enforce stays so: its repository is the one the server
 * pinned (no sandbox can write that file), never what the checkout says now.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { normalizeAirlockPolicy, writeReadonlySyncCache } from '@agenfk/core';
import { fetchAirlockPolicyWithFallback } from '../commands/airlock';

let tmp: string;
let cacheDir: string;
const pins = () => path.join(tmp, 'repo-pins.json');
const cache = (mode: string, projects: Record<string, unknown>) => writeReadonlySyncCache({
  schemaVersion: 1, hubUrl: 'https://hub.example', orgId: 'o', etag: null, revision: 4, iocRevision: 0, syncedAt: new Date().toISOString(),
  airlock: { policy: normalizeAirlockPolicy({ mode, hosts: { allow: ['api.github.com'], deny: [] }, projects }), revision: 4, iocRevision: 0, updatedAt: null },
  flows: { active: null, defaultFlowId: null, available: [], assignments: [] },
}, cacheDir, { stateFile: path.join(tmp, 'state.json') });
const down = async () => { throw new Error('ECONNREFUSED'); };
const mode = async (projectId: string | null) => (await fetchAirlockPolicyWithFallback(
  `http://127.0.0.1:1/airlock/policy${projectId ? `?projectId=${projectId}` : ''}`, down, {}, cacheDir, pins())).effective.mode;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airlock-offline-'));
  cacheDir = path.join(tmp, 'cache');
  cache('observe', { 'acme/api': { mode: 'enforce' }, 'project:local-1': { mode: 'enforce' } });
  fs.writeFileSync(pins(), JSON.stringify({
    'p-api': { root: '/w/api', url: 'git@github.com:acme/api.git', pinnedAt: 'x' }, 'p-web': { root: '/w/web', url: 'https://github.com/acme/web', pinnedAt: 'x' },
    'local-1': { root: '/w/l', url: '', pinnedAt: 'x' },
  }));
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('the policy while no server answers', () => {
  it('enforces for the project the override names, by its pinned repository or its id, and observes for others', async () => {
    expect([await mode('p-api'), await mode('local-1'), await mode('p-web'), await mode(null)]).toEqual(['enforce', 'enforce', 'observe', 'observe']);
  });

  it('refuses for a project whose repository was never pinned, or whose pins cannot be read', async () => {
    await expect(mode('p-new')).rejects.toThrow(/agenfk up/);
    fs.writeFileSync(pins(), 'not json');
    await expect(mode('p-api')).rejects.toThrow(/agenfk up/);
    fs.rmSync(pins());
    await expect(mode('p-api')).rejects.toThrow(/agenfk up/);
  });

  it('needs no pin where no override\'s mode could change the answer', async () => {
    fs.rmSync(pins());
    cache('observe', { 'acme/api': { rules: { cloudMutation: 'deny' } } });
    expect(await mode('p-new')).toBe('observe');
    cache('enforce', { 'acme/api': { mode: 'enforce' } });
    expect(await mode('p-new')).toBe('enforce');
  });
});
