/**
 * The real CLI asks the running server, so a machine whose hub comes only from the
 * server's environment (no hub.json) is stopped too, and the request that would
 * create the card is never sent.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('@agenfk/telemetry', () => ({
  TelemetryClient: vi.fn(function (this: any) { this.capture = vi.fn(); this.shutdown = vi.fn().mockResolvedValue(undefined); this.isEnabled = false; }),
  getInstallationId: vi.fn().mockReturnValue('test-install-id'),
  isTelemetryEnabled: vi.fn().mockReturnValue(false),
  getApiUrl: vi.fn().mockReturnValue('http://localhost:3000'),
  readServerPort: vi.fn().mockReturnValue(null),
  DEFAULT_API_PORT: 3000,
}));
vi.mock('axios');

import { program } from '../index';
import axios from 'axios';

const http = vi.mocked(axios, true);
const dir = path.join(os.homedir(), '.agenfk');
const token = path.join(dir, 'verify-token');
let err: any;

beforeEach(() => {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['hub.json', 'hub-deadletter.jsonl']) fs.rmSync(path.join(dir, f), { force: true });
  fs.writeFileSync(token, 'internal');
  vi.spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error(`exit ${c}`); }) as any);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  err = vi.spyOn(console, 'error').mockImplementation(() => {});
  http.post.mockResolvedValue({ data: { id: 'x', title: 't', type: 'TASK', status: 'TODO' } } as any);
});
afterEach(() => { fs.rmSync(token, { force: true }); vi.restoreAllMocks(); http.get.mockReset(); http.post.mockReset(); });

const create = () => program.parseAsync(['node', 'agenfk', 'create', 'TASK', 't', '--project', 'p1']);
const answer = (status: unknown) => {
  http.get.mockResolvedValue({ data: [] } as any);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (String(url).endsWith('/internal/hub/status')) return new Response(JSON.stringify(status));
    throw new Error(`unexpected ${url}`);
  });
};

describe('agenfk create with a hub sign-in the hub refused', () => {
  it('exits 4 and sends nothing', async () => {
    answer({ enabled: true, authRejected: 'token_expired' });
    await expect(create()).rejects.toThrow('exit 4');
    expect(http.post).not.toHaveBeenCalled();
    expect(err.mock.calls.flat().join(' ')).toContain('Unauthenticated');
  });

  it('creates the card when the sign-in is fine', async () => {
    answer({ enabled: true, authRejected: null });
    await create();
    expect(http.post).toHaveBeenCalled();
  });

  it('creates the card when the check gets no answer, and asks with a time limit', async () => {
    http.get.mockResolvedValue({ data: [] } as any);
    const ask = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timed out'));
    await create();
    expect(http.post).toHaveBeenCalled();
    expect(ask.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
  });
});
