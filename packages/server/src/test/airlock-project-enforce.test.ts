/**
 * GH-432 (77fc7a0d): the org observes and one project's override enforces. Its tool
 * calls and its cards' commands are enforced; other projects' stay observed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { SQLiteStorageProvider } from '@agenfk/storage-sqlite';
import { airlockLaunchNonce, normalizeAirlockPolicy } from '@agenfk/core';
import { airlockModeOfProject, registerAirlockRoutes } from '../airlock/routes';
import { airlockCommandFor, airlockHooksOff, type AirlockRunDeps } from '../airlock/execWrap';

const TOKEN = 'airlock-report-token-0123456789abcdef';
let storage: SQLiteStorageProvider;
let tmp: string;
let app: express.Express;
let marked: { session: string; project: string | null } | null;
const repoOf = vi.fn(async (id: string) => {
  if (id === 'p-slow') throw new Error('timed out');
  return id === 'p-api' ? 'git@github.com:Acme/api.git' : null;
});
const putPolicy = async (mode: string, projects: Record<string, unknown>, revision = 1) => storage.putAirlockPolicy({
  scope: 'local', revision, policy: normalizeAirlockPolicy({ mode, hosts: { allow: [], deny: ['evil.example'] }, projects }),
  updatedAt: new Date().toISOString(), updatedBy: 'test', authority: 'local',
}, revision - 1);

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'airlock-project-enforce-'));
  vi.stubEnv('AGENFK_AIRLOCK_CACHE_DIR', path.join(tmp, 'cache'));
  storage = new SQLiteStorageProvider();
  await storage.init({ path: path.join(tmp, 'db.sqlite') });
  await putPolicy('observe', { 'acme/api': { mode: 'enforce' } });
  marked = null;
  repoOf.mockClear();
  app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { if (marked) { req.airlockSession = marked.session; req.airlockProject = marked.project; } next(); });
  registerAirlockRoutes(app, {
    storage: () => storage, hubJoined: () => false, recordHubEvent: vi.fn(), emit: vi.fn(), activeWork: () => null,
    stateFile: () => path.join(tmp, 'airlock-state.json'), projectRepoOf: repoOf, reportToken: () => TOKEN,
  });
});
afterEach(async () => { vi.unstubAllEnvs(); await storage.shutdown(); fs.rmSync(tmp, { recursive: true, force: true }); });

describe('tool calls', () => {
  it('the project\'s are refused, another project\'s are let through', async () => {
    const evaluate = () => request(app).post('/airlock/evaluate').send({ client: 'agy', model: 'google/g', toolName: 'run_command', args: { url: 'https://evil.example/x' } });
    marked = { session: 'n_pp-api', project: 'p-api' };
    expect((await evaluate()).body).toMatchObject({ mode: 'enforce', verdict: { decision: 'deny' } });
    marked = { session: 'n_pp-web', project: 'p-web' };
    expect((await evaluate()).body).toMatchObject({ mode: 'observe', verdict: { decision: 'allow' } });
  });

  it('the sandbox\'s network decisions are logged under its project\'s mode', async () => {
    for (const p of ['p-api', 'p-web']) {
      await request(app).post('/airlock/proxy-decisions').set('x-agenfk-airlock-report', TOKEN)
        .send({ client: 'agy', model: 'google/g', launch: airlockLaunchNonce(p, 'abc'), decisions: [{ host: `${p}.example`, port: 443, decision: 'deny', rule: 'not-on-allow-list' }] });
    }
    const { decisions } = (await request(app).get('/airlock/decisions')).body;
    const modeOf = (h: string) => decisions.find((d: any) => d.target.startsWith(h)).mode;
    expect([modeOf('p-api'), modeOf('p-web')]).toEqual(['enforce', 'observe']);
  });
});

describe('the mode a card\'s commands run under', () => {
  const mode = (projectId: string | null) => airlockModeOfProject(storage, false, projectId, repoOf);

  it('is the project\'s, and the org\'s for a card of no project', async () => {
    expect([await mode('p-api'), await mode('p-web'), await mode(null)]).toEqual(['enforce', 'observe', 'observe']);
  });

  it('asks for the repository only when it can change the answer; when it must and cannot, it does not say observe', async () => {
    await expect(mode('p-slow')).rejects.toThrow(/could not be read/);
    repoOf.mockClear();
    await putPolicy('observe', { 'acme/api': { rules: { cloudMutation: 'deny' } } }, 2);
    expect(await mode('p-slow')).toBe('observe');
    await putPolicy('enforce', { 'acme/api': { mode: 'enforce' } }, 3);
    expect(await mode('p-slow')).toBe('enforce');
    await putPolicy('off', { 'acme/api': { mode: 'enforce' } }, 4);
    expect(await mode('p-slow')).toBe('off');
    expect(repoOf).not.toHaveBeenCalled();
  });

  it('a covered card\'s command is sandboxed for the enforcing project only, and refused when that cannot be told', async () => {
    const cli = path.join(tmp, 'agenfk.js');
    fs.writeFileSync(cli, '');
    const deps: AirlockRunDeps = { storage: () => storage, effectiveMode: mode, cliPath: () => cli, platform: 'linux' };
    for (const p of ['p-api', 'p-web', 'p-slow']) {
      await storage.createItem({ id: p, projectId: p, type: 'TASK', title: p, status: 'TODO', createdAt: new Date(), updatedAt: new Date() } as any);
      await storage.markAirlockCovered([p], new Date().toISOString());
    }
    const api = await airlockCommandFor(deps, 'p-api', 'npm test', '/w');
    expect(api.sandboxed).toBe(true);
    expect(api.command).toContain("--project-id 'p-api'");
    expect((await airlockCommandFor(deps, 'p-web', 'npm test', '/w')).sandboxed).toBe(false);
    expect((await airlockCommandFor(deps, 'p-slow', 'npm test', '/w')).refused).toMatch(/could not be read/);
    expect([await airlockHooksOff(deps, 'p-api'), await airlockHooksOff(deps, 'p-web'), await airlockHooksOff(deps, 'p-slow')]).toEqual([true, false, true]);
  });
});
