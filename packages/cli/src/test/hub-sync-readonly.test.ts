import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  readReadonlySyncCache,
  readonlySyncCachePath,
  readonlyFlowsCachePath,
} from '@agenfk/core';
import {
  runReadonlyHubSync,
  ReadonlyHubSyncError,
  DEFAULT_SERVICE_TOKEN_ENV,
} from '../commands/hubSyncReadonly';
import { fetchAirlockPolicyWithFallback } from '../commands/airlock';

/**
 * CLI read-only Hub sync (`agenfk hub sync --readonly`) and local Airlock pickup (GH-432).
 *
 * Exercises:
 *  - Missing URL / missing token env var / invalid URL errors
 *  - Custom `--token-env` variable and `AGENFK_HUB_URL` fallback
 *  - Atomic write of `readonly-sync.json`, `flows-snapshot.json`, and `airlock-state.json`
 *  - `If-None-Match` -> `304 Not Modified` lightweight refresh
 *  - Error resilience (existing cache is preserved if Hub returns 401/500)
 *  - Airlock policy pickup via `fetchAirlockPolicyWithFallback` when local server is down
 */

const SAMPLE_POLICY = {
  schemaVersion: 1,
  mode: 'enforce',
  models: [{ client: 'pi', provider: 'cloudflare-workers-ai' }],
  appliesWhenModelUnknown: true,
  hosts: { allow: ['github.com'], deny: ['evil.example'] },
  iocHosts: { revision: '2', hosts: ['malware.bad'], updatedAt: '2026-12-01T00:00:00.000Z' },
  rules: {},
  projects: {
    'github.com/acme/app': { hosts: { allow: ['internal.acme'], deny: [] } },
  },
};

describe('agenfk hub sync --readonly & Airlock cache pickup', () => {
  let tmpDir: string;
  let server: http.Server | null = null;
  let baseUrl = '';
  let expectedToken = 'svc_test_token_12345';
  let currentEtag = 'W/"3:2:abcdef1234567890"';
  let currentRevision = 3;
  let forceStatus: number | null = null;
  let seenHeaders: http.IncomingHttpHeaders[] = [];
  let seenUrls: string[] = [];

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenfk-ro-sync-'));
    expectedToken = 'svc_test_token_12345';
    currentEtag = 'W/"3:2:abcdef1234567890"';
    currentRevision = 3;
    forceStatus = null;
    seenHeaders = [];
    seenUrls = [];

    server = http.createServer((req, res) => {
      seenHeaders.push(req.headers);
      seenUrls.push(req.url ?? '');

      if (forceStatus !== null) {
        res.writeHead(forceStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `forced ${forceStatus}` }));
        return;
      }

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid or revoked service token' }));
        return;
      }

      if (req.headers['if-none-match'] === currentEtag) {
        res.writeHead(304, { ETag: currentEtag });
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json', ETag: currentEtag });
      res.end(
        JSON.stringify({
          orgId: 'acme',
          revision: currentRevision,
          iocRevision: 2,
          etag: currentEtag,
          syncedAt: '2026-12-04T00:00:00.000Z',
          airlock: {
            policy: SAMPLE_POLICY,
            revision: currentRevision,
            iocRevision: 2,
            updatedAt: '2026-12-03T00:00:00.000Z',
          },
          flows: {
            active: {
              flow: { id: 'flow-1', name: 'Org Standard', steps: [{ id: 's1', name: 'verify' }] },
              hubVersion: 4,
              scope: 'org',
              targetId: '',
            },
            defaultFlowId: 'flow-1',
            available: [{ id: 'flow-1', name: 'Org Standard', version: 4, isDefault: true }],
            assignments: [{ scope: 'org', targetId: '', flowId: 'flow-1' }],
          },
        }),
      );
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind test server');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('fails cleanly when Hub URL or service token env var is missing', async () => {
    await expect(
      runReadonlyHubSync({ cacheDir: tmpDir, env: {} }),
    ).rejects.toThrow(/Hub URL is required/);

    await expect(
      runReadonlyHubSync({ hubUrl: baseUrl, cacheDir: tmpDir, env: {} }),
    ).rejects.toThrow(new RegExp(DEFAULT_SERVICE_TOKEN_ENV));

    await expect(
      runReadonlyHubSync({ hubUrl: 'ftp://bad', cacheDir: tmpDir, env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken } }),
    ).rejects.toThrow(/Invalid Hub URL/);
  });

  it('records when the hub was last asked, also when it answers that nothing changed', async () => {
    const cacheDir = path.join(tmpDir, 'cache');
    const sync = () => runReadonlyHubSync({ cacheDir, env: { AGENFK_HUB_URL: baseUrl, [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken } });
    const start = Date.now();
    await sync();
    const file = readonlySyncCachePath(cacheDir);
    const first = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Date.parse(first.checkedAt)).toBeGreaterThanOrEqual(start);
    // As if that was long ago.
    fs.writeFileSync(file, JSON.stringify({ ...first, checkedAt: '2026-01-01T00:00:00.000Z' }));
    expect((await sync()).status).toBe('not-modified');
    const again = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Date.parse(again.checkedAt)).toBeGreaterThanOrEqual(start);
    expect(again).toEqual({ ...first, checkedAt: again.checkedAt });
  });

  it('syncs atomically, sends If-None-Match for 304 refresh, and refreshes when ETag changes', async () => {
    const cacheDir = path.join(tmpDir, 'cache');

    // 1. Initial sync using AGENFK_HUB_URL + custom --token-env
    const r1 = await runReadonlyHubSync({
      tokenEnv: 'CUSTOM_SVC_TOKEN',
      cacheDir,
      repo: 'https://github.com/acme/app.git',
      env: {
        AGENFK_HUB_URL: baseUrl,
        CUSTOM_SVC_TOKEN: expectedToken,
      },
    });

    expect(r1.status).toBe('synced');
    expect(r1.orgId).toBe('acme');
    expect(r1.revision).toBe(3);
    expect(r1.iocRevision).toBe(2);
    expect(r1.airlockMode).toBe('enforce');
    expect(r1.flowCount).toBe(1);
    expect(r1.activeFlowId).toBe('flow-1');
    expect(seenUrls[0]).toBe('/v1/readonly/sync?repo=https%3A%2F%2Fgithub.com%2Facme%2Fapp.git');

    // Atomic files written with no leftover .tmp files
    expect(fs.existsSync(readonlySyncCachePath(cacheDir))).toBe(true);
    expect(fs.existsSync(readonlyFlowsCachePath(cacheDir))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, 'airlock-state.json'))).toBe(true);
    const entries = fs.readdirSync(cacheDir);
    expect(entries.some((f) => f.endsWith('.tmp'))).toBe(false);

    if (process.platform !== 'win32') {
      const mode = fs.statSync(readonlySyncCachePath(cacheDir)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    const cached = readReadonlySyncCache(cacheDir);
    expect(cached?.orgId).toBe('acme');
    expect(cached?.airlock.policy?.mode).toBe('enforce');
    expect(cached?.airlock.policy?.iocHosts?.hosts).toEqual(['malware.bad']);
    expect(cached?.flows.defaultFlowId).toBe('flow-1');

    // 2. Second sync sends If-None-Match -> 304 Not Modified
    const r2 = await runReadonlyHubSync({
      hubUrl: baseUrl,
      cacheDir,
      env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken },
    });
    expect(r2.status).toBe('not-modified');
    expect(seenHeaders[1]['if-none-match']).toBe(currentEtag);

    // 3. Hub bumps revision & ETag -> 200 OK updates cache
    currentRevision = 4;
    currentEtag = 'W/"4:2:9999999999999999"';
    const r3 = await runReadonlyHubSync({
      hubUrl: baseUrl,
      cacheDir,
      env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken },
    });
    expect(r3.status).toBe('synced');
    expect(r3.revision).toBe(4);
    expect(readReadonlySyncCache(cacheDir)?.revision).toBe(4);
  });

  it('preserves existing cache when Hub returns 401 or 500', async () => {
    const cacheDir = path.join(tmpDir, 'cache');
    await runReadonlyHubSync({
      hubUrl: baseUrl,
      cacheDir,
      env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken },
    });

    // Invalid token -> 401
    await expect(
      runReadonlyHubSync({
        hubUrl: baseUrl,
        cacheDir,
        env: { [DEFAULT_SERVICE_TOKEN_ENV]: 'svc_wrong' },
      }),
    ).rejects.toThrow(ReadonlyHubSyncError);

    // 500 error
    forceStatus = 500;
    await expect(
      runReadonlyHubSync({
        hubUrl: baseUrl,
        cacheDir,
        env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken },
      }),
    ).rejects.toThrow(/HTTP 500/);

    // Existing valid cache is untouched
    expect(readReadonlySyncCache(cacheDir)?.revision).toBe(3);
  });

  it('Airlock policy pickup falls back to readonly cache when local server is unreachable (no hub join)', async () => {
    const cacheDir = path.join(tmpDir, 'cache');
    await runReadonlyHubSync({
      hubUrl: baseUrl,
      cacheDir,
      env: { [DEFAULT_SERVICE_TOKEN_ENV]: expectedToken },
    });

    // Simulate ECONNREFUSED from local AgEnFK server
    const failingGet = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3000');
    };

    const view = await fetchAirlockPolicyWithFallback(
      'http://127.0.0.1:3000/airlock/policy',
      failingGet,
      undefined,
      cacheDir,
    );

    expect(view.source).toBe('hub');
    expect(view.hubManaged).toBe(true);
    expect(view.revision).toBe(3);
    expect(view.effective.mode).toBe('enforce');
    expect(view.effective.hosts.allow).toContain('github.com');
    expect(view.effective.iocHosts.hosts).toContain('malware.bad');
    expect(view.readonlySync.orgId).toBe('acme');

    // Without a cache, ECONNREFUSED still propagates
    await expect(
      fetchAirlockPolicyWithFallback(
        'http://127.0.0.1:3000/airlock/policy',
        failingGet,
        undefined,
        path.join(tmpDir, 'empty-dir'),
      ),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});
