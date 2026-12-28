/**
 * @vitest-environment jsdom
 *
 * STORY cc296e35 (INFRA-463): LoginPage renders a readable alert for known
 * ?sso_error=<code> reason codes and ignores unknown / arbitrary values.
 */
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LoginPage } from '../pages/Login';
import { ThemeProvider } from '../ThemeContext';
import { api } from '../api';

vi.mock('../api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;

/** Renders the router's current search string so a test can read the address. */
function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location-search">{location.search}</output>;
}

function mountLogin(url: string) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <ThemeProvider>
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <LoginPage />
          <LocationProbe />
        </MemoryRouter>
      </QueryClientProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  fn(api.get).mockResolvedValue({ data: { password: false, google: false, entra: true, requiresSetup: false } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('LoginPage SSO refusal messages', () => {
  it('renders a clear message for entra_not_assigned and keeps the sign-in button available', async () => {
    mountLogin('/login?sso_error=entra_not_assigned');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/not assigned|group/i);
    expect(await screen.findByRole('link', { name: /sign in with microsoft/i })).toBeInTheDocument();
  });

  it('renders a clear message for missing_app_role', async () => {
    mountLogin('/login?sso_error=missing_app_role');
    expect(await screen.findByRole('alert')).toHaveTextContent(/app role|group/i);
  });

  it('never reflects arbitrary unknown sso_error text into the page', async () => {
    mountLogin('/login?sso_error=Call+555-EVIL-PHISH');
    await screen.findByRole('link', { name: /sign in with microsoft/i });
    expect(screen.queryByText(/555-EVIL-PHISH/)).not.toBeInTheDocument();
    // Falls back to generic sign-in refusal copy, never the raw query string.
    expect(screen.getByRole('alert')).toHaveTextContent(/sign-in could not be completed/i);
  });

  it('removes sso_error from the address and keeps the message on screen', async () => {
    mountLogin('/login?sso_error=entra_not_assigned');
    expect(await screen.findByRole('alert')).toHaveTextContent(/not assigned|group/i);
    await waitFor(() => expect(screen.getByTestId('location-search').textContent).toBe(''));
    expect(screen.getByRole('alert')).toHaveTextContent(/not assigned|group/i);
  });

  it('removes only sso_error and keeps any other parameter in the address', async () => {
    mountLogin('/login?sso_error=missing_app_role&next=%2Fconnect');
    expect(await screen.findByRole('alert')).toHaveTextContent(/app role|group/i);
    await waitFor(() => expect(screen.getByTestId('location-search').textContent).toBe('?next=%2Fconnect'));
  });

  it('handles Object.prototype property names safely without crashing React', async () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf']) {
      mountLogin(`/login?sso_error=${encodeURIComponent(key)}`);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/sign-in could not be completed/i);
      expect(alert.textContent).not.toContain('[object');
      cleanup();
    }
  });
});
