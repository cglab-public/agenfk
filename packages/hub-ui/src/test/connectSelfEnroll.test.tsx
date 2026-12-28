/**
 * @vitest-environment jsdom
 *
 * Phase 2 of the Hub auto-join epic (INFRA-463, STORY d9b28988).
 * Tests ConnectPage in loopback PKCE self-enrollment mode and AdminAuth's
 * self-enrollment re-sign-in window (selfEnrollTtlDays).
 */
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectPage } from '../pages/Connect';
import { AdminAuth } from '../pages/Admin';
import { ThemeProvider } from '../ThemeContext';
import { api } from '../api';

vi.mock('../api', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;

function mountConnect(search: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <ThemeProvider>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[`/connect${search}`]}>
          <ConnectPage />
        </MemoryRouter>
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  for (const f of [api.get, api.post, api.put, api.delete]) fn(f).mockReset();
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('ConnectPage in loopback self-enrollment mode', () => {
  it('shows the machine identity and calls POST /hub/enroll/authorize on approval', async () => {
    fn(api.post).mockResolvedValue({ data: { redirectUrl: 'http://127.0.0.1:43210/callback?code=c1&state=st1', expiresAt: '2027-01-14T00:00:00.000Z' } });
    const search = '?mode=loopback&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback&code_challenge=abc123456789012345678901234567890123456789012&code_challenge_method=S256&state=st1&installation_id=inst-ui-1&os_user=alice&git_email=alice%40cglab.com';
    mountConnect(search);

    expect(screen.getByText(/inst-ui-1/)).toBeInTheDocument();
    expect(screen.getByText(/alice@cglab\.com/)).toBeInTheDocument();
    const btn = screen.getByRole('button', { name: /approve & connect/i });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);

    await waitFor(() => expect(api.post).toHaveBeenCalled());
    const [url, body] = fn(api.post).mock.calls[0];
    expect(url).toBe('/hub/enroll/authorize');
    expect(body).toMatchObject({
      redirectUri: 'http://127.0.0.1:43210/callback',
      codeChallengeMethod: 'S256',
      state: 'st1',
      installation: { installationId: 'inst-ui-1', osUser: 'alice', gitEmail: 'alice@cglab.com' },
    });
  });
});

describe('AdminAuth re-sign-in window (selfEnrollTtlDays)', () => {
  it('displays and saves the configured self-enrollment token window in days', async () => {
    fn(api.get).mockResolvedValue({
      data: {
        passwordEnabled: true, googleEnabled: false, entraEnabled: true,
        google: { clientId: '', clientSecretSet: false, hostedDomains: [] },
        entra: { tenantId: '0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0', clientId: 'cid', clientSecretSet: true, requiredRole: 'AgEnFK.Member' },
        emailAllowlist: [],
        joinMode: 'auto',
        selfEnrollTtlDays: 30,
      },
    });
    fn(api.put).mockResolvedValue({ data: {} });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <ThemeProvider>
        <QueryClientProvider client={qc}>
          <MemoryRouter><AdminAuth /></MemoryRouter>
        </QueryClientProvider>
      </ThemeProvider>,
    );

    const input = await screen.findByLabelText(/re-sign-in window/i);
    expect(input).toHaveValue(30);
    fireEvent.change(input, { target: { value: '14' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    expect(fn(api.put).mock.calls[0][1].selfEnrollTtlDays).toBe(14);
  });
});
