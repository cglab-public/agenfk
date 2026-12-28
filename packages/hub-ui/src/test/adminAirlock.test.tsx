/**
 * @vitest-environment jsdom
 *
 * Admin → Airlock (GH-294, T3). The org's Airlock policy is kept on the hub
 * and every joined installation adopts it. The page:
 *  - is reachable under Fleet;
 *  - says when the org has no policy yet, and saves the first one at
 *    expectedRevision 0;
 *  - shows the mode, model selectors and host lists of the stored policy, and
 *    saves edits as a new revision (one host per line);
 *  - shows the hub's refusal (a metadata host allow-listed) inline;
 *  - keeps the IOC host list through its own route, once a policy exists;
 *  - lists every installation with the revision it applied against the
 *    current one, those behind highlighted and a refused policy named (HUB-2);
 *  - lists the policy's revision history: who, when, from what to what, a
 *    page at a time;
 *  - lists the org's recent denials and alerts newest first (HUB-1): an
 *    observe-mode one named as what enforce would have done, an alert
 *    highlighted with its category, filterable by client, installation,
 *    source, alert and mode, a page at a time;
 *  - edits per-project overrides (PO-1/PO-2): each keyed by a repository (the
 *    org's known ones offered) or project:<id>, adding allowed and denied hosts
 *    and setting rules; saved into the org policy as its next revision, the rest
 *    of the policy as stored, `{}` when the last one is removed.
 */
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AdminAirlock } from '../pages/AdminAirlock';
import { AdminLayout } from '../pages/Admin';
import { ADMIN_GROUPS } from '../pages/adminSections';
import { api } from '../api';

vi.mock('../api', () => ({ api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() } }));
const get = api.get as unknown as ReturnType<typeof vi.fn>;
const put = api.put as unknown as ReturnType<typeof vi.fn>;

const STORED = {
  policy: {
    schemaVersion: 1,
    mode: 'enforce',
    models: [{ client: 'pi', provider: 'cloudflare-workers-ai' }],
    appliesWhenModelUnknown: true,
    hosts: { allow: ['github.com', 'registry.npmjs.org'], deny: ['evil.example'] },
    iocHosts: { revision: '2', hosts: ['bad.example'], updatedAt: '2026-10-20T10:00:00.000Z' },
    rules: { uploadToUnlistedHost: 'deny', credentialReadWithNetwork: 'deny', namespaceEscape: 'deny', cloudMutation: 'needs-human-approval' },
  },
  revision: 4,
  iocRevision: 2,
  updatedAt: '2026-10-21T09:30:00.000Z',
  updatedByEmail: 'admin@acme.test',
};

const NONE = { policy: null, revision: 0, iocRevision: 0, updatedAt: null, updatedByEmail: null };

const DATASET_OFF = { enabled: false, rows: 0, labels: 0, oldest: null, newest: null, limits: { maxRows: 100000, maxAgeDays: 90, maxRowBytes: 65536 } };

/** A host list, read as the lines it saves: one per row, "download"/"upload" after a one-way entry. */
const hostList = (label: string, root: HTMLElement = document.body) => within(root).getByRole('list', { name: label, hidden: true });
const hostsText = (label: string, root?: HTMLElement) => within(hostList(label, root)).queryAllByRole('listitem', { hidden: true }).map(li => li.getAttribute('data-entry')).join('\n');
/** Empty a host list (each row's Remove), then paste `text` into its add field. */
const setHosts = (label: string, text: string, root: HTMLElement = document.body) => {
  for (let b = within(hostList(label, root)).queryAllByRole('button', { name: /^Remove /, hidden: true })[0]; b; b = within(hostList(label, root)).queryAllByRole('button', { name: /^Remove /, hidden: true })[0]) fireEvent.click(b);
  if (text.trim()) fireEvent.paste(within(root).getByRole('textbox', { name: `Add to ${label}`, hidden: true }), { clipboardData: { getData: () => text } });
};

const NO_INSTALLATIONS = { currentRevision: 0, currentIocRevision: 0, installations: [] };
const NO_HISTORY = { entries: [], next: null };

const NO_DECISIONS = { decisions: [], next: null };

function hubAnswers(body: unknown, installations: unknown = NO_INSTALLATIONS, history: unknown = NO_HISTORY, decisions: unknown = NO_DECISIONS, projects: unknown = []) {
  get.mockImplementation(async (url: string) => {
    if (url === '/v1/admin/airlock') return { data: body };
    if (url === '/v1/admin/projects') return { data: projects };
    if (url === '/v1/admin/airlock/dataset') return { data: DATASET_OFF };
    if (url === '/v1/admin/airlock/installations') return { data: installations };
    if (url === '/v1/admin/airlock/history') return { data: history };
    if (url === '/v1/admin/airlock/decisions') return { data: decisions };
    throw new Error(`unexpected GET ${url}`);
  });
}

const installation = (over: Record<string, unknown>) => ({
  installationId: 'inst-x', osUser: 'x', gitName: null, gitEmail: null, lastSeen: '2026-10-27T10:00:00.000Z',
  appliedRevision: null, appliedIocRevision: null, appliedAt: null, reportedAt: null,
  refusedRevision: null, refusedIocRevision: null, refusedError: null, refusedAt: null, behind: false,
  ...over,
});

let lastQc: QueryClient;
/** The page opened on one of its tabs (user 2026-11-01): the cards of the others are hidden. */
const renderPage = (tab?: 'policy' | 'network' | 'sandbox' | 'projects' | 'activity' | 'learning') => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  lastQc = qc;
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[tab ? `/admin/airlock?tab=${tab}` : '/admin/airlock']}>
        <Routes>
          <Route path="/admin" element={<AdminLayout />}>
            <Route path="airlock" element={<AdminAirlock />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
};

/** Opens another of the page's tabs. */
const goTo = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));

beforeEach(() => { get.mockReset(); put.mockReset(); localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Admin → Airlock', () => {
  it('is a Fleet section, reachable from the admin nav', () => {
    const fleet = ADMIN_GROUPS.find(g => g.id === 'fleet')!;
    expect(fleet.sections.map(s => s.to)).toContain('airlock');
    hubAnswers(NONE);
    renderPage();
    const nav = screen.getByRole('navigation', { name: /admin sections/i });
    const group = within(nav).getByRole('group', { name: 'Fleet' });
    expect(within(group).getByRole('link', { name: /airlock/i })).toHaveAttribute('href', '/admin/airlock');
  });

  it('marks Airlock as Preview in the admin navigation (sidebar badge and mobile select)', () => {
    const fleet = ADMIN_GROUPS.find(g => g.id === 'fleet')!;
    const airlockSection = fleet.sections.find(s => s.to === 'airlock');
    expect(airlockSection?.badge).toBe('Preview');
    hubAnswers(NONE);
    renderPage();
    const nav = screen.getByRole('navigation', { name: /admin sections/i });
    const group = within(nav).getByRole('group', { name: 'Fleet' });
    const airlockLink = within(group).getByRole('link', { name: /airlock/i });
    expect(within(airlockLink).getByText('Preview')).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: /admin section/i });
    expect(within(select).getByRole('option', { name: 'Airlock (Preview)' })).toHaveValue('airlock');
  });

  it('shows a Preview banner on the Airlock page that can be dismissed', async () => {
    hubAnswers(NONE);
    renderPage();
    expect(await screen.findByText(/airlock is in preview/i)).toBeInTheDocument();
    expect(screen.getByText(/early preview feature/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /dismiss preview notice/i }));
    expect(screen.queryByText(/airlock is in preview/i)).not.toBeInTheDocument();

    cleanup();
    renderPage();
    await screen.findByText(/no airlock policy yet/i);
    expect(screen.queryByText(/airlock is in preview/i)).not.toBeInTheDocument();
  });

  it('says the org has no policy yet, and saves the first one at revision 0', async () => {
    hubAnswers(NONE);
    put.mockResolvedValue({ data: { ...STORED, revision: 1 } });
    renderPage();
    expect(await screen.findByText(/no airlock policy yet/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const [url, body] = put.mock.calls[0];
    expect(url).toBe('/v1/admin/airlock');
    expect(body.expectedRevision).toBe(0);
    expect(body.policy.mode).toBe('observe');
  });

  it('shows the stored policy: mode, revision, who saved it, models and hosts', async () => {
    hubAnswers(STORED);
    renderPage();
    expect(await screen.findByText(/revision 4/i)).toBeInTheDocument();
    expect(screen.getByText(/admin@acme.test/)).toBeInTheDocument();
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('enforce');
    expect(hostsText('Allowed hosts')).toBe('github.com\nregistry.npmjs.org');
    expect(hostsText('Denied hosts')).toBe('evil.example');
    expect((screen.getByLabelText(/models/i) as HTMLTextAreaElement).value).toBe('pi cloudflare-workers-ai');
  });

  it('shows each entry with its direction ticked, and saves a direction pasted after a host (2026-11-02)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, hosts: { allow: ['github.com'], deny: ['evil.example', 'pastebin.com'], allowDownload: ['*.datadoghq.com'], denyUpload: ['pastebin.com'] } } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    expect(hostsText('Allowed hosts')).toBe('github.com\n*.datadoghq.com download');
    expect(hostsText('Denied hosts')).toBe('evil.example\npastebin.com upload');
    expect((within(hostList('Allowed hosts')).getByRole('checkbox', { name: 'Upload: *.datadoghq.com', hidden: true }) as HTMLInputElement).checked).toBe(false);
    expect((within(hostList('Denied hosts')).getByRole('checkbox', { name: 'Upload: pastebin.com', hidden: true }) as HTMLInputElement).checked).toBe(true);
    setHosts('Allowed hosts', 'github.com\n*.datadoghq.com download\nuploads.corp.io upload');
    setHosts('Denied hosts', 'evil.example\npastebin.com upload\nwarez.io download');
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.hosts).toEqual({
      allow: ['github.com'], deny: ['evil.example', 'pastebin.com', 'warez.io'],
      allowDownload: ['*.datadoghq.com'], allowUpload: ['uploads.corp.io'], denyUpload: ['pastebin.com'], denyDownload: ['warez.io'],
    });
  });

  it('saves an edit as the next revision, one host per line, blank lines dropped', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    setHosts('Allowed hosts', 'github.com\n\n  pypi.org  \n');
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const [url, body] = put.mock.calls[0];
    expect(url).toBe('/v1/admin/airlock');
    expect(body.expectedRevision).toBe(4);
    expect(body.policy.hosts.allow).toEqual(['github.com', 'pypi.org']);
    expect(body.policy.hosts.deny).toEqual(['evil.example']);
    expect(body.policy.models).toEqual([{ client: 'pi', provider: 'cloudflare-workers-ai' }]);
    expect(body.policy.rules.cloudMutation).toBe('needs-human-approval');
  });

  it('shows the machine image the policy names, and saves an edit of it (CGLAB-696)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, machineImage: 'ghcr.io/acme/airlock:1.2' } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const image = await screen.findByLabelText(/machine image/i) as HTMLInputElement;
    expect(image.value).toBe('ghcr.io/acme/airlock:1.2');
    fireEvent.change(image, { target: { value: '  ghcr.io/acme/airlock:1.3  ' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.machineImage).toBe('ghcr.io/acme/airlock:1.3');
  });

  it('an empty machine image saves none: installations use the AgEnFK base image or their repository\'s (CGLAB-696)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, machineImage: 'ghcr.io/acme/airlock:1.2' } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const image = await screen.findByLabelText(/machine image/i);
    fireEvent.change(image, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect('machineImage' in put.mock.calls[0][1].policy).toBe(false);
  });

  it('protects credentials unless the policy opens the home folder, and saves the choice (story 525cd331)', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const home = await screen.findByLabelText('Home access') as HTMLSelectElement;
    expect(home.value).toBe('protect-credentials');
    fireEvent.change(home, { target: { value: 'home-read-only' } });
    expect(screen.getByText(/the agent can read your users' credentials/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.homeAccess).toBe('home-read-only');
  });

  it('going back to protect credentials saves no home access (story 525cd331)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, homeAccess: 'home-read-write' } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const home = await screen.findByLabelText('Home access') as HTMLSelectElement;
    expect(home.value).toBe('home-read-write');
    fireEvent.change(home, { target: { value: 'protect-credentials' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect('homeAccess' in put.mock.calls[0][1].policy).toBe(false);
  });

  it('says what runs when it is empty, and that a project override can name its own (CGLAB-696)', async () => {
    hubAnswers(STORED);
    renderPage();
    expect((await screen.findByLabelText(/^machine image$/i) as HTMLInputElement).value).toBe('');
    expect(screen.getByText(/each project override can name its own/)).toBeInTheDocument();
    expect(screen.getByText(/AgEnFK base image/)).toBeInTheDocument();
    expect(screen.queryByText(/airlock\.json/)).toBeNull();
  });

  it('edits the publish rule; a policy stored before it existed shows and saves its default (c9bdbe61)', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const publish = await screen.findByLabelText(/publish through an allowed host/i) as HTMLSelectElement;
    expect(publish.value).toBe('needs-human-approval');
    fireEvent.change(publish, { target: { value: 'deny' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.rules.publishThroughAllowedHost).toBe('deny');
  });

  it("shows the hub's refusal inline", async () => {
    hubAnswers(STORED);
    put.mockRejectedValue({
      isAxiosError: true,
      response: { status: 400, data: { error: 'Invalid Airlock policy', errors: ['hosts.allow: "169.254.169.254" would allow the built-in metadata host 169.254.169.254, which is always denied'] } },
      message: 'Request failed with status code 400',
    });
    renderPage();
    await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    setHosts('Allowed hosts', '169.254.169.254');
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/metadata host/);
  });

  it('saves the IOC host list through its own route', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, iocRevision: 3 } });
    renderPage('network');
    const ioc = await screen.findByLabelText(/ioc hosts/i);
    expect((ioc as HTMLTextAreaElement).value).toBe('bad.example');
    fireEvent.change(ioc, { target: { value: 'bad.example\nworse.example' } });
    fireEvent.click(screen.getByRole('button', { name: /save ioc list/i }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/v1/admin/airlock/ioc', { hosts: ['bad.example', 'worse.example'] }));
  });

  it('offers no IOC list until a policy exists', async () => {
    hubAnswers(NONE);
    renderPage();
    await screen.findByText(/no airlock policy yet/i);
    expect(screen.queryByRole('button', { name: /save ioc list/i })).toBeNull();
    expect(screen.getByText(/save a policy first/i)).toBeInTheDocument();
  });

  describe('installations', () => {
    const FLEET = {
      currentRevision: 4,
      currentIocRevision: 2,
      installations: [
        installation({ installationId: 'inst-alice', gitEmail: 'alice@acme.test', appliedRevision: 4, appliedIocRevision: 2, appliedAt: '2026-10-27T10:00:00.000Z', behind: false }),
        installation({ installationId: 'inst-bob', gitEmail: 'bob@acme.test', appliedRevision: 3, appliedIocRevision: 2, appliedAt: '2026-10-26T08:15:00.000Z', behind: true }),
        installation({ installationId: 'inst-carol', osUser: 'carol', appliedRevision: null, behind: true }),
        installation({
          installationId: 'inst-dan', gitEmail: 'dan@acme.test', appliedRevision: 3, appliedIocRevision: 2, behind: true,
          refusedRevision: 4, refusedIocRevision: 2, refusedError: 'Hub returned an invalid Airlock policy: hosts.allow: bad', refusedAt: '2026-10-27T11:00:00.000Z',
        }),
      ],
    };

    const rowOf = async (name: RegExp) => {
      const table = await screen.findByRole('table', { name: /installations/i });
      const row = within(table).getByText(name).closest('tr');
      expect(row).not.toBeNull();
      return row as HTMLElement;
    };

    it('lists each installation with the revision it applied, against the current one', async () => {
      hubAnswers(STORED, FLEET);
      renderPage('activity');
      const table = await screen.findByRole('table', { name: /installations/i });
      expect(within(table).getAllByRole('row')).toHaveLength(1 + 4);
      const alice = await rowOf(/alice@acme.test/);
      expect(alice).toHaveTextContent(/revision 4/i);
      expect(alice).toHaveTextContent('2026-10-27 10:00 UTC');
      expect(alice).toHaveTextContent(/up to date/i);
      expect(alice).toHaveAttribute('data-behind', 'false');
      expect(screen.getByText(/current revision 4/i)).toBeInTheDocument();
    });

    it('highlights the installations that are behind, and says so in words', async () => {
      hubAnswers(STORED, FLEET);
      renderPage('activity');
      const bob = await rowOf(/bob@acme.test/);
      expect(bob).toHaveAttribute('data-behind', 'true');
      expect(bob).toHaveTextContent(/behind/i);
      const carol = await rowOf(/^carol$/);
      expect(carol).toHaveAttribute('data-behind', 'true');
      expect(carol).toHaveTextContent(/not reported/i);
    });

    it('names a refused policy and why', async () => {
      hubAnswers(STORED, FLEET);
      renderPage('activity');
      const dan = await rowOf(/dan@acme.test/);
      expect(dan).toHaveTextContent(/refused revision 4 with IOC list 2/i);
      expect(dan).toHaveTextContent(/hosts\.allow: bad/);
    });

    it('says when no installation has joined yet', async () => {
      hubAnswers(STORED);
      renderPage('activity');
      expect(await screen.findByText(/no installation has joined/i)).toBeInTheDocument();
    });
  });

  describe('revision history', () => {
    const HISTORY = {
      next: null,
      entries: [
        { id: 'a3', at: '2026-10-22T12:00:00.000Z', actorEmail: 'sec@acme.test', source: 'board', action: 'airlock.ioc', before: { revision: 4, iocRevision: 1 }, after: { revision: 4, iocRevision: 2 } },
        { id: 'a2', at: '2026-10-21T09:30:00.000Z', actorEmail: 'admin@acme.test', source: 'board', action: 'airlock.update', before: { revision: 3, iocRevision: 1 }, after: { revision: 4, iocRevision: 1 } },
        { id: 'a1', at: '2026-10-01T08:00:00.000Z', actorEmail: 'admin@acme.test', source: 'board', action: 'airlock.update', before: null, after: { revision: 1, iocRevision: 0 } },
      ],
    };

    it('lists who changed the policy, when, and from which revision to which, newest first', async () => {
      hubAnswers(STORED, NO_INSTALLATIONS, HISTORY);
      renderPage('activity');
      const list = await screen.findByRole('list', { name: /revision history/i });
      const items = within(list).getAllByRole('listitem');
      expect(items).toHaveLength(3);
      expect(items[0]).toHaveTextContent(/IOC list 1 → 2/);
      expect(items[0]).toHaveTextContent('sec@acme.test');
      expect(items[0]).toHaveTextContent('2026-10-22 12:00 UTC');
      expect(items[1]).toHaveTextContent(/revision 3 → 4/i);
      expect(items[1]).toHaveTextContent('admin@acme.test');
      expect(items[2]).toHaveTextContent(/first saved as revision 1/i);
    });

    it('loads the next page of history with the cursor the hub gave, and stops at the last page', async () => {
      const entry = (id: string, from: number) => ({
        id, at: '2026-10-01T08:00:00.000Z', actorEmail: 'admin@acme.test', source: 'board', action: 'airlock.update',
        before: { revision: from, iocRevision: 0 }, after: { revision: from + 1, iocRevision: 0 },
      });
      get.mockImplementation(async (url: string, config?: { params?: { cursor?: string } }) => {
        if (url === '/v1/admin/airlock') return { data: STORED };
        if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
        if (url === '/v1/admin/airlock/history') {
          return config?.params?.cursor === 'page-2'
            ? { data: { entries: [entry('h2', 1)], next: null } }
            : { data: { entries: [entry('h3', 2)], next: 'page-2' } };
        }
        throw new Error(`unexpected GET ${url}`);
      });
      renderPage('activity');
      const list = await screen.findByRole('list', { name: /revision history/i });
      expect(within(list).getAllByRole('listitem')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: /load more/i }));
      await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(2));
      expect(within(list).getAllByRole('listitem')[1]).toHaveTextContent(/revision 1 → 2/i);
      expect(get).toHaveBeenCalledWith('/v1/admin/airlock/history', { params: { cursor: 'page-2' } });
      await waitFor(() => expect(screen.queryByRole('button', { name: /load more/i })).toBeNull());
    });

    it('says when the policy has no history yet', async () => {
      hubAnswers(NONE);
      renderPage('activity');
      expect(await screen.findByText(/no changes yet/i)).toBeInTheDocument();
    });
  });

  describe('recent denials', () => {
    const denial = (over: Record<string, unknown>) => ({
      eventId: 'ev-x', at: '2026-10-27T10:00:00.000Z', installationId: 'inst-alice', userKey: 'alice@acme.test',
      client: 'pi', model: 'cloudflare-workers-ai/qwen', tool: 'bash', capabilityKind: 'url', target: 'https://evil.example/upload',
      decision: 'deny', rule: 'uploadToUnlistedHost', mode: 'enforce', source: 'tool', alert: null, itemId: null,
      revision: 4, policySource: 'hub',
      ...over,
    });
    const RECENT = {
      next: null,
      decisions: [
        denial({ eventId: 'ev-3', at: '2026-10-27T12:00:00.000Z', target: '169.254.169.254', source: 'proxy', tool: 'proxy', alert: 'metadata-endpoint', mode: 'observe', decision: 'deny', rule: 'metadataHost' }),
        denial({ eventId: 'ev-2', at: '2026-10-27T11:00:00.000Z', target: 'aws s3 rm s3://prod', decision: 'needs-human-approval', rule: 'cloudMutation', client: 'opencode', userKey: 'bob@acme.test', installationId: 'inst-bob' }),
        denial({ eventId: 'ev-1' }),
      ],
    };
    const FLEET = {
      currentRevision: 4, currentIocRevision: 0,
      installations: [
        installation({ installationId: 'inst-alice', gitEmail: 'alice@acme.test' }),
        installation({ installationId: 'inst-bob', gitEmail: 'bob@acme.test' }),
      ],
    };

    const section = async () => {
      const table = await screen.findByRole('table', { name: /recent denials/i });
      return table.closest('section') as HTMLElement;
    };
    const rowsOf = async () => within(await screen.findByRole('table', { name: /recent denials/i })).getAllByRole('row').slice(1);
    const decisionCalls = () => get.mock.calls.filter(c => c[0] === '/v1/admin/airlock/decisions');

    it('lists the org denials newest first: when, who, client, what and the rule', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const rows = await rowsOf();
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent('169.254.169.254');
      expect(rows[1]).toHaveTextContent('aws s3 rm s3://prod');
      expect(rows[1]).toHaveTextContent('bob@acme.test');
      expect(rows[1]).toHaveTextContent('opencode');
      expect(rows[1]).toHaveTextContent(/needs approval/i);
      expect(rows[1]).toHaveTextContent('cloudMutation');
      expect(rows[2]).toHaveTextContent('2026-10-27 10:00 UTC');
      expect(rows[2]).toHaveTextContent(/denied/i);
      expect(rows[2]).toHaveTextContent('uploadToUnlistedHost');
    });

    it('names an observe-mode denial as what enforce would have done', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const rows = await rowsOf();
      expect(rows[0]).toHaveTextContent(/observe: would deny/i);
      expect(rows[2]).not.toHaveTextContent(/observe/i);
    });

    it('highlights an alert and names its category', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const rows = await rowsOf();
      expect(rows[0]).toHaveAttribute('data-alert', 'metadata-endpoint');
      expect(rows[0].className).toMatch(/bg-status-danger-bg/);
      expect(rows[0]).toHaveTextContent(/metadata endpoint/i);
      expect(rows[2]).not.toHaveAttribute('data-alert');
      expect(rows[2].className).not.toMatch(/bg-status-danger-bg/);
    });

    it('filters by every Airlock client, Claude Code and Codex included (GH-356)', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const s = await section();
      const client = within(s).getByLabelText(/^client$/i) as HTMLSelectElement;
      expect(Array.from(client.options).map(o => [o.value, o.textContent])).toEqual(
        [['', 'Any'], ['pi', 'pi'], ['omp', 'omp'], ['opencode', 'opencode'], ['claude', 'Claude Code'], ['codex', 'Codex'], ['agy', 'Antigravity CLI']],
      );
      fireEvent.change(client, { target: { value: 'claude' } });
      await waitFor(() => expect(get).toHaveBeenCalledWith('/v1/admin/airlock/decisions', { params: { client: 'claude' } }));
    });

    it('asks the hub again with each filter chosen', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const s = await section();
      await waitFor(() => expect(within(s).getByRole('option', { name: 'bob@acme.test' })).toBeInTheDocument());
      fireEvent.change(within(s).getByLabelText(/^client$/i), { target: { value: 'pi' } });
      fireEvent.change(within(s).getByLabelText(/^installation$/i), { target: { value: 'inst-bob' } });
      fireEvent.change(within(s).getByLabelText(/^source$/i), { target: { value: 'proxy' } });
      fireEvent.change(within(s).getByLabelText(/^alert$/i), { target: { value: 'ioc-host' } });
      fireEvent.change(within(s).getByLabelText(/^policy mode$/i), { target: { value: 'observe' } });
      await waitFor(() => expect(get).toHaveBeenCalledWith('/v1/admin/airlock/decisions', {
        params: { client: 'pi', installation: 'inst-bob', source: 'proxy', alert: 'ioc-host', mode: 'observe' },
      }));
      // The first read carried no filter at all.
      expect(decisionCalls()[0][1]).toEqual({ params: {} });
    });

    it('offers every alert category, and any alert', async () => {
      hubAnswers(STORED, FLEET, NO_HISTORY, RECENT);
      renderPage('activity');
      const s = await section();
      const alert = within(s).getByLabelText(/^alert$/i);
      const values = within(alert).getAllByRole('option').map(o => (o as HTMLOptionElement).value);
      expect(values).toEqual(['', 'any', 'cloud-storage', 'metadata-endpoint', 'ioc-host']);
    });

    it('loads the next page with the cursor and the filters chosen, and stops at the last page', async () => {
      get.mockImplementation(async (url: string, config?: { params?: Record<string, string> }) => {
        if (url === '/v1/admin/airlock') return { data: STORED };
        if (url === '/v1/admin/airlock/installations') return { data: FLEET };
        if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
        if (url === '/v1/admin/airlock/decisions') {
          return config?.params?.cursor === 'page-2'
            ? { data: { decisions: [denial({ eventId: 'ev-old', target: 'older.example' })], next: null } }
            : { data: { decisions: [denial({ eventId: 'ev-new', target: 'newer.example' })], next: 'page-2' } };
        }
        throw new Error(`unexpected GET ${url}`);
      });
      renderPage('activity');
      const s = await section();
      fireEvent.change(within(s).getByLabelText(/^source$/i), { target: { value: 'proxy' } });
      await waitFor(() => expect(get).toHaveBeenCalledWith('/v1/admin/airlock/decisions', { params: { source: 'proxy' } }));
      fireEvent.click(await within(s).findByRole('button', { name: /load more/i }));
      await waitFor(async () => expect(await rowsOf()).toHaveLength(2));
      expect((await rowsOf())[1]).toHaveTextContent('older.example');
      expect(get).toHaveBeenCalledWith('/v1/admin/airlock/decisions', { params: { source: 'proxy', cursor: 'page-2' } });
      await waitFor(() => expect(within(s).queryByRole('button', { name: /load more/i })).toBeNull());
    });

    it('says when there is nothing to show', async () => {
      hubAnswers(STORED);
      renderPage('activity');
      expect(await screen.findByText(/no denials or alerts/i)).toBeInTheDocument();
    });
  });
});

const WITH_OVERRIDES = {
  ...STORED,
  policy: {
    ...STORED.policy,
    projects: {
      'github.com/acme/api': { hosts: { allow: ['pypi.org'], deny: ['tracker.example'] }, rules: { cloudMutation: 'deny' } },
      'project:local-1': { rules: { publishThroughAllowedHost: 'off' } },
    },
  },
};

describe('Admin → Airlock: per-project overrides (PO-2)', () => {
  it('shows each stored override: its key, its hosts, and the rules it sets (the rest are the org\'s)', async () => {
    hubAnswers(WITH_OVERRIDES);
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    expect((within(card).getByLabelText('Repository or project, override 1') as HTMLInputElement).value).toBe('github.com/acme/api');
    expect(hostsText('Allowed hosts, override 1', card)).toBe('pypi.org');
    expect(hostsText('Denied hosts, override 1', card)).toBe('tracker.example');
    expect((within(card).getByLabelText(/^Change cloud resources.*, override 1$/) as HTMLSelectElement).value).toBe('deny');
    expect((within(card).getByLabelText(/^Upload to a host.*, override 1$/) as HTMLSelectElement).value).toBe('');
    expect((within(card).getByLabelText('Repository or project, override 2') as HTMLInputElement).value).toBe('project:local-1');
    expect((within(card).getByLabelText(/^Publish through.*, override 2$/) as HTMLSelectElement).value).toBe('off');
  });

  it('adds one and saves the org policy as stored, with the overrides, as the next revision', async () => {
    hubAnswers(WITH_OVERRIDES);
    put.mockResolvedValue({ data: { ...WITH_OVERRIDES, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.click(within(card).getByRole('button', { name: 'Add a project override' }));
    fireEvent.change(within(card).getByLabelText('Repository or project, override 3'), { target: { value: ' git@github.com:acme/web.git ' } });
    setHosts('Denied hosts, override 3', 'a.example\n\nb.example', card);
    fireEvent.change(within(card).getByLabelText(/^Enter another namespace.*, override 3$/), { target: { value: 'needs-human-approval' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const [url, body] = put.mock.calls[0];
    expect(url).toBe('/v1/admin/airlock');
    expect(body.expectedRevision).toBe(4);
    const { iocHosts: _ioc, projects: _p, ...org } = WITH_OVERRIDES.policy;
    expect(body.policy).toMatchObject(org);
    expect(body.policy.iocHosts).toBeUndefined();
    expect(body.policy.projects).toEqual({
      'github.com/acme/api': { hosts: { allow: ['pypi.org'], deny: ['tracker.example'] }, rules: { cloudMutation: 'deny' } },
      'project:local-1': { rules: { publishThroughAllowedHost: 'off' } },
      'git@github.com:acme/web.git': { hosts: { allow: [], deny: ['a.example', 'b.example'] }, rules: { namespaceEscape: 'needs-human-approval' } },
    });
  });

  it('shows and saves a project\'s own machine image; an empty one is left out (CGLAB-696)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, projects: { 'acme/api': { machineImage: 'ghcr.io/acme/api-airlock:2' }, 'acme/web': { rules: { cloudMutation: 'deny' } } } } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    expect((within(card).getByLabelText('Machine image, override 1') as HTMLInputElement).value).toBe('ghcr.io/acme/api-airlock:2');
    fireEvent.change(within(card).getByLabelText('Machine image, override 2'), { target: { value: ' ghcr.io/acme/web-airlock:1 ' } });
    fireEvent.change(within(card).getByLabelText('Machine image, override 1'), { target: { value: '' } });
    setHosts('Allowed hosts, override 1', 'x.example', card);
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.projects).toEqual({
      'acme/api': { hosts: { allow: ['x.example'], deny: [] } },
      'acme/web': { rules: { cloudMutation: 'deny' }, machineImage: 'ghcr.io/acme/web-airlock:1' },
    });
  });

  it('holds one project to enforce, and names the installations too old to apply it (GH-432)', async () => {
    const inst = (installationId: string, ignoresProjectMode: boolean, agenfkVersion: string | null) => ({ installationId, osUser: null, gitName: null, gitEmail: `${installationId}@acme.example`, lastSeen: null,
      appliedRevision: 4, appliedIocRevision: 0, appliedAt: null, reportedAt: null, refusedRevision: null, refusedIocRevision: null, refusedError: null, refusedAt: null, behind: false, agenfkVersion, ignoresProjectMode });
    hubAnswers({ ...STORED, policy: { ...STORED.policy, projects: { 'acme/api': { mode: 'enforce' }, 'acme/web': { rules: { cloudMutation: 'deny' } } } } },
      { currentRevision: 4, currentIocRevision: 0, installations: [inst('old', true, '2.2.0-beta.12'), inst('new', false, '2.2.0-beta.13'), inst('silent', true, null)] });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    const mode = (n: number) => within(card).getByLabelText(`Mode, override ${n}`) as HTMLSelectElement;
    expect([mode(1).value, mode(2).value]).toEqual(['enforce', '']);
    const notice = await within(card).findByTestId('airlock-project-mode-too-old');
    expect(notice).toHaveTextContent('old@acme.example (2.2.0-beta.12)');
    expect(notice).toHaveTextContent('silent@acme.example (version unknown)');
    expect(notice).not.toHaveTextContent('new@acme.example');
    fireEvent.change(mode(1), { target: { value: '' } });
    expect(within(card).queryByTestId('airlock-project-mode-too-old')).toBeNull();
    setHosts('Denied hosts, override 1', 'x.example', card);
    fireEvent.change(mode(2), { target: { value: 'enforce' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.projects).toEqual({
      'acme/api': { hosts: { allow: [], deny: ['x.example'] } },
      'acme/web': { mode: 'enforce', rules: { cloudMutation: 'deny' } },
    });
  });

  it('an override takes a direction after a host, like the policy (2026-11-02)', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, projects: { 'acme/api': { hosts: { allow: [], deny: [], allowDownload: ['pypi.org'] } } } } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    expect(hostsText('Allowed hosts, override 1', card)).toBe('pypi.org download');
    setHosts('Denied hosts, override 1', 'pastebin.com upload', card);
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.projects).toEqual({
      'acme/api': { hosts: { allow: [], deny: ['pastebin.com'], allowDownload: ['pypi.org'], denyUpload: ['pastebin.com'] } },
    });
  });

  it('a rule set back to the org\'s is left out of the override', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, projects: { 'acme/api': { hosts: { allow: ['x.example'], deny: [] }, rules: { cloudMutation: 'deny' } } } } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.change(within(card).getByLabelText(/^Change cloud resources.*, override 1$/), { target: { value: '' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.projects).toEqual({ 'acme/api': { hosts: { allow: ['x.example'], deny: [] } } });
  });

  it('removing the last override saves none ({}), which clears them on the hub', async () => {
    hubAnswers({ ...STORED, policy: { ...STORED.policy, projects: { 'acme/api': { rules: { cloudMutation: 'deny' } } } } });
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.click(within(card).getByRole('button', { name: 'Remove override 1' }));
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    expect(put.mock.calls[0][1].policy.projects).toEqual({});
  });

  it('offers the org\'s known repositories as keys', async () => {
    hubAnswers(WITH_OVERRIDES, NO_INSTALLATIONS, NO_HISTORY, NO_DECISIONS, [
      { projectId: 'https://github.com/acme/api.git', remoteUrl: 'https://github.com/acme/api.git', lastSeen: '2026-10-27T10:00:00.000Z' },
      { projectId: 'git@github.com:acme/web.git', remoteUrl: 'git@github.com:acme/web.git', lastSeen: '2026-10-26T10:00:00.000Z' },
    ]);
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    const input = within(card).getByLabelText('Repository or project, override 1');
    const list = document.getElementById(input.getAttribute('list')!)!;
    await waitFor(() => expect([...list.querySelectorAll('option')].map(o => o.getAttribute('value'))).toEqual(['https://github.com/acme/api.git', 'git@github.com:acme/web.git']));
  });

  it("shows the hub's refusal inline", async () => {
    hubAnswers(WITH_OVERRIDES);
    put.mockRejectedValue({
      isAxiosError: true,
      response: { status: 400, data: { error: 'Invalid Airlock policy', errors: ['projects["not a repo"]: the key must name a repository'] } },
      message: 'Request failed with status code 400',
    });
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.change(within(card).getByLabelText('Repository or project, override 1'), { target: { value: 'not a repo' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent(/must name a repository/);
  });

  it('offers no overrides until a policy exists', async () => {
    hubAnswers(NONE);
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    expect(within(card).getByText(/overrides are part of the policy: save one first/i)).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Save overrides' })).toBeNull();
  });
});

describe('Admin → Airlock: PO-2 review (Codex gpt-6.1-sol 01a18308)', () => {
  /** The hub as a store: a PUT stores the next revision, and a GET reads what is stored. */
  function liveHub(start: typeof WITH_OVERRIDES) {
    let stored: any = start;
    get.mockImplementation(async (url: string) => {
      if (url === '/v1/admin/airlock') return { data: stored };
      if (url === '/v1/admin/projects') return { data: [] };
      if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
      if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
      if (url === '/v1/admin/airlock/decisions') return { data: NO_DECISIONS };
      throw new Error(`unexpected GET ${url}`);
    });
    put.mockImplementation(async (_url: string, body: any) => {
      stored = { ...stored, revision: stored.revision + 1, policy: { ...stored.policy, ...body.policy, iocHosts: stored.policy.iocHosts } };
      return { data: stored };
    });
  }

  it('saving the policy keeps the overrides card\'s unsaved edits, says so, and they save over the new revision', async () => {
    liveHub(WITH_OVERRIDES);
    renderPage('projects');
    const overrides = await screen.findByRole('form', { name: 'Per-project overrides' });
    setHosts('Denied hosts, override 1', 'tracker.example\nmore.example', overrides);
    goTo('Policy');
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    goTo('Projects');
    expect(await within(overrides).findByText(/changed elsewhere \(it is now at revision 5\)/i)).toBeInTheDocument();
    expect(hostsText('Denied hosts, override 1', overrides)).toBe('tracker.example\nmore.example');
    fireEvent.click(within(overrides).getByRole('button', { name: 'Keep my edits and save them over revision 5' }));
    fireEvent.click(within(overrides).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    const body = put.mock.calls[1][1];
    expect(body.expectedRevision).toBe(5);
    expect(body.policy.mode).toBe('observe');
    expect(body.policy.projects['github.com/acme/api'].hosts.deny).toEqual(['tracker.example', 'more.example']);
  });

  it('saving the overrides keeps the policy card\'s unsaved edits; discarding them loads the new revision', async () => {
    liveHub(WITH_OVERRIDES);
    renderPage('projects');
    const overrides = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'off' } });
    fireEvent.click(within(overrides).getByRole('button', { name: 'Remove override 2' }));
    fireEvent.click(within(overrides).getByRole('button', { name: 'Save overrides' }));
    expect(await screen.findByText(/changed elsewhere \(it is now at revision 5\)/i)).toBeInTheDocument();
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('off');
    // its own save is not a change elsewhere
    expect(within(overrides).queryByText(/changed elsewhere/i)).toBeNull();
    goTo('Policy');
    fireEvent.click(screen.getByRole('button', { name: 'Discard my edits and load revision 5' }));
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('enforce');
  });

  it('two overrides naming one key are refused before anything is sent, saying which', async () => {
    hubAnswers(WITH_OVERRIDES);
    renderPage('projects');
    const card = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.click(within(card).getByRole('button', { name: 'Add a project override' }));
    fireEvent.change(within(card).getByLabelText('Repository or project, override 3'), { target: { value: '  github.com/acme/api ' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Save overrides' }));
    expect(await within(card).findByRole('alert')).toHaveTextContent('Overrides 1 and 3 both name github.com/acme/api');
    expect(put).not.toHaveBeenCalled();
  });
});

describe('Admin → Airlock: PO-2 review 2 (Codex gpt-6.1-sol 01a18308)', () => {
  it('a save that the following reload fails to read keeps what was saved, and the next save is against it', async () => {
    let reads = 0;
    get.mockImplementation(async (url: string) => {
      if (url === '/v1/admin/airlock') {
        reads += 1;
        if (reads > 1) throw new Error('hub unreachable');
        return { data: WITH_OVERRIDES };
      }
      if (url === '/v1/admin/projects') return { data: [] };
      if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
      if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
      if (url === '/v1/admin/airlock/decisions') return { data: NO_DECISIONS };
      throw new Error(`unexpected GET ${url}`);
    });
    put.mockImplementation(async (_url: string, body: any) => ({ data: { ...WITH_OVERRIDES, revision: body.expectedRevision + 1, policy: { ...WITH_OVERRIDES.policy, ...body.policy } } }));
    renderPage();
    const mode = await screen.findByLabelText(/^mode$/i) as HTMLSelectElement;
    fireEvent.change(mode, { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(reads).toBeGreaterThan(1));
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('observe');
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'off' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1][1].expectedRevision).toBe(5);
  });

  it('edits put back as they were adopt the newer revision instead of hiding the conflict', async () => {
    let stored: any = WITH_OVERRIDES;
    get.mockImplementation(async (url: string) => {
      if (url === '/v1/admin/airlock') return { data: stored };
      if (url === '/v1/admin/projects') return { data: [] };
      if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
      if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
      if (url === '/v1/admin/airlock/decisions') return { data: NO_DECISIONS };
      throw new Error(`unexpected GET ${url}`);
    });
    put.mockImplementation(async (_url: string, body: any) => {
      stored = { ...stored, revision: stored.revision + 1, policy: { ...stored.policy, ...body.policy, iocHosts: stored.policy.iocHosts } };
      return { data: stored };
    });
    renderPage('projects');
    const overrides = await screen.findByRole('form', { name: 'Per-project overrides' });
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'off' } });
    fireEvent.click(within(overrides).getByRole('button', { name: 'Remove override 2' }));
    fireEvent.click(within(overrides).getByRole('button', { name: 'Save overrides' }));
    expect(await screen.findByText(/changed elsewhere \(it is now at revision 5\)/i)).toBeInTheDocument();
    goTo('Policy');
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'enforce' } });
    await waitFor(() => expect(screen.queryByText(/changed elsewhere/i)).toBeNull());
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1][1].expectedRevision).toBe(5);
  });
});

describe('Admin → Airlock: PO-2 review 2, each guard on its own', () => {
  const failingReloads = () => {
    let reads = 0;
    get.mockImplementation(async (url: string) => {
      if (url === '/v1/admin/airlock') {
        reads += 1;
        if (reads > 1) throw new Error('hub unreachable');
        return { data: WITH_OVERRIDES };
      }
      if (url === '/v1/admin/projects') return { data: [] };
      if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
      if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
      if (url === '/v1/admin/airlock/decisions') return { data: NO_DECISIONS };
      throw new Error(`unexpected GET ${url}`);
    });
    put.mockImplementation(async (_url: string, body: any) => ({ data: { ...WITH_OVERRIDES, revision: body.expectedRevision + 1, policy: { ...WITH_OVERRIDES.policy, ...body.policy } } }));
  };

  it('the other card learns of a save even when the reload fails, and saves against it', async () => {
    failingReloads();
    renderPage('projects');
    const overrides = await screen.findByRole('form', { name: 'Per-project overrides' });
    goTo('Policy');
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    goTo('Projects');
    fireEvent.click(within(overrides).getByRole('button', { name: 'Remove override 2' }));
    fireEvent.click(within(overrides).getByRole('button', { name: 'Save overrides' }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1][1].expectedRevision).toBe(5);
  });

  it('an older answer arriving after a save never replaces what was saved', async () => {
    failingReloads();
    renderPage();
    fireEvent.change(await screen.findByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    // a read that started before the save, answered after it
    await act(async () => {
      lastQc.setQueryData(['admin-airlock'], WITH_OVERRIDES);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByText(/revision 5/i)).toBeInTheDocument();
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('observe');
    expect(screen.queryByText(/changed elsewhere/i)).toBeNull();
    // with unsaved edits too: an older revision is no change elsewhere
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'off' } });
    await act(async () => {
      lastQc.setQueryData(['admin-airlock'], { ...WITH_OVERRIDES, revision: 3 });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText(/changed elsewhere/i)).toBeNull();
    expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('off');
  });
});

describe('Admin → Airlock: PO-2 review 3 (Codex gpt-6.1-sol 01a18308)', () => {
  it('a save answered after a newer revision arrived does not take the newer one back', async () => {
    let hub: any = WITH_OVERRIDES;
    get.mockImplementation(async (url: string) => {
      if (url === '/v1/admin/airlock') {
        if (!hub) throw new Error('hub unreachable');
        return { data: hub };
      }
      if (url === '/v1/admin/projects') return { data: [] };
      if (url === '/v1/admin/airlock/installations') return { data: NO_INSTALLATIONS };
      if (url === '/v1/admin/airlock/history') return { data: NO_HISTORY };
      if (url === '/v1/admin/airlock/decisions') return { data: NO_DECISIONS };
      throw new Error(`unexpected GET ${url}`);
    });
    let answer!: (v: unknown) => void;
    put.mockImplementation(() => new Promise((r) => { answer = r; }));
    renderPage();
    fireEvent.change(await screen.findByLabelText(/^mode$/i), { target: { value: 'observe' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    // our save stored revision 5, another admin's revision 6 followed, and it reaches the page first
    const six = { ...WITH_OVERRIDES, revision: 6, policy: { ...WITH_OVERRIDES.policy, mode: 'off' } };
    // and the reload after our answer fails: what the cache holds is what stays
    hub = null;
    await act(async () => {
      lastQc.setQueryData(['admin-airlock'], six);
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      answer({ data: { ...WITH_OVERRIDES, revision: 5, policy: { ...WITH_OVERRIDES.policy, mode: 'observe' } } });
      await new Promise((r) => setTimeout(r, 20));
    });
    expect((lastQc.getQueryData(['admin-airlock']) as any).revision).toBe(6);
    await waitFor(() => expect((screen.getByLabelText(/^mode$/i) as HTMLSelectElement).value).toBe('off'));
    put.mockResolvedValue({ data: { ...WITH_OVERRIDES, revision: 7 } });
    fireEvent.change(screen.getByLabelText(/^mode$/i), { target: { value: 'enforce' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalledTimes(2));
    expect(put.mock.calls[1][1].expectedRevision).toBe(6);
  });
});

describe('Admin → Airlock: the dataset (DS-2)', () => {
  const withDataset = (dataset: unknown) => {
    hubAnswers(STORED);
    const base = get.getMockImplementation()!;
    get.mockImplementation(async (url: string, ...rest: unknown[]) => (url === '/v1/admin/airlock/dataset' ? { data: dataset } : base(url, ...rest)));
  };

  it('says it is off, what it would capture, and its bounds', async () => {
    withDataset(DATASET_OFF);
    renderPage('learning');
    const card = await screen.findByRole('form', { name: 'Airlock dataset' });
    const toggle = (await within(card).findByLabelText('Capture tool calls for the dataset')) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(card).toHaveTextContent(/off/i);
    expect(card).toHaveTextContent(/100,000 rows/);
    expect(card).toHaveTextContent(/90 days/);
  });

  it('turns it on through its own route', async () => {
    withDataset(DATASET_OFF);
    put.mockResolvedValue({ data: { ...DATASET_OFF, enabled: true } });
    renderPage('learning');
    const card = await screen.findByRole('form', { name: 'Airlock dataset' });
    fireEvent.click((await within(card).findByLabelText('Capture tool calls for the dataset')));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/v1/admin/airlock/dataset', { enabled: true }));
  });

  it('shows what it holds, and offers the JSONL download', async () => {
    withDataset({ ...DATASET_OFF, enabled: true, rows: 1234, labels: 56, oldest: '2026-10-01T00:00:00.000Z', newest: '2026-10-28T00:00:00.000Z' });
    renderPage('learning');
    const card = await screen.findByRole('form', { name: 'Airlock dataset' });
    expect(((await within(card).findByLabelText('Capture tool calls for the dataset')) as HTMLInputElement).checked).toBe(true);
    expect(card).toHaveTextContent(/1,234 rows/);
    expect(card).toHaveTextContent(/56 labels/);
    const link = within(card).getByRole('link', { name: /download jsonl/i });
    expect(link).toHaveAttribute('href', '/v1/admin/airlock/dataset/export');
    expect(link).toHaveAttribute('download');
  });

  it('offers no download while it holds nothing', async () => {
    withDataset(DATASET_OFF);
    renderPage('learning');
    const card = await screen.findByRole('form', { name: 'Airlock dataset' });
    await within(card).findByLabelText('Capture tool calls for the dataset');
    expect(card).toHaveTextContent(/0 rows/);
    expect(within(card).queryByRole('link', { name: /download jsonl/i })).toBeNull();
  });
});

// User 2026-11-01: the page is organised in tabs, one per subject, and long lists scroll within the
// viewport. Policy, Network and Sandbox edit one policy draft, saved by one Save.
describe('Admin → Airlock tabs', () => {
  const tabs = () => screen.getByRole('tablist', { name: /airlock sections/i });
  const open = (name: RegExp) => fireEvent.click(within(tabs()).getByRole('tab', { name }));
  const renderAt = (url: string) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[url]}>
          <Routes><Route path="/admin" element={<AdminLayout />}><Route path="airlock" element={<AdminAirlock />} /></Route></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('has six tabs, Policy first and open, showing mode, models and rules only', async () => {
    hubAnswers(STORED);
    renderPage();
    await screen.findByText(/revision 4/i);
    expect(within(tabs()).getAllByRole('tab').map(t => t.textContent)).toEqual(['Policy', 'Network', 'Sandbox', 'Projects', 'Activity', 'Learning']);
    expect(within(tabs()).getByRole('tab', { name: 'Policy' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('combobox', { name: /^mode$/i })).toBeVisible();
    expect(screen.getByRole('textbox', { name: /models/i })).toBeVisible();
    expect(screen.getByRole('group', { name: /rules/i })).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Allowed hosts' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: /machine image/i })).toBeNull();
    expect(screen.queryByRole('heading', { name: /installations/i })).toBeNull();
  });

  it('Network holds the host lists and the IOC hosts; Sandbox the machine image and home access', async () => {
    hubAnswers(STORED);
    renderPage();
    await screen.findByText(/revision 4/i);
    open(/^network$/i);
    expect(screen.getByRole('list', { name: 'Allowed hosts' })).toBeVisible();
    expect(screen.getByRole('list', { name: 'Denied hosts' })).toBeVisible();
    expect(screen.getByRole('heading', { name: /indicators of compromise/i })).toBeVisible();
    expect(screen.queryByRole('combobox', { name: /^mode$/i })).toBeNull();
    open(/^sandbox$/i);
    expect(screen.getByRole('textbox', { name: /machine image/i })).toBeVisible();
    expect(screen.getByRole('combobox', { name: /home access/i })).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Allowed hosts' })).toBeNull();
  });

  it('keeps one policy draft across Policy, Network and Sandbox, saved by one Save', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    await screen.findByText(/revision 4/i);
    fireEvent.change(screen.getByRole('combobox', { name: /^mode$/i }), { target: { value: 'observe' } });
    open(/^network$/i);
    setHosts('Allowed hosts', 'github.com\nexample.org');
    open(/^sandbox$/i);
    fireEvent.change(screen.getByRole('combobox', { name: /home access/i }), { target: { value: 'home-read-write' } });
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    const body = put.mock.calls[0][1];
    expect(body.policy.mode).toBe('observe');
    expect(body.policy.hosts.allow).toEqual(['github.com', 'example.org']);
    expect(body.policy.homeAccess).toBe('home-read-write');
  });

  it('Projects, Activity and Learning hold their cards', async () => {
    hubAnswers(STORED);
    renderPage();
    await screen.findByText(/revision 4/i);
    open(/^projects$/i);
    expect(screen.getByRole('heading', { name: /per-project overrides/i })).toBeVisible();
    expect(screen.queryByRole('button', { name: /save policy/i })).toBeNull();
    open(/^activity$/i);
    for (const h of [/^installations$/i, /recent denials/i, /revision history/i]) expect(screen.getByRole('heading', { name: h })).toBeVisible();
    open(/^learning$/i);
    expect(screen.getByRole('heading', { name: /^dataset$/i })).toBeVisible();
    expect(screen.getByRole('heading', { name: /proposed hosts/i })).toBeVisible();
  });

  it('opens the tab a link names', async () => {
    hubAnswers(STORED);
    renderAt('/admin/airlock?tab=activity');
    expect(await screen.findByRole('tab', { name: 'Activity' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: /revision history/i })).toBeVisible();
  });

  it('scrolls long lists within the viewport: installations, recent denials, revision history', async () => {
    const many = Array.from({ length: 40 }, (_, i) => installation({ installationId: `inst-${i}` }));
    hubAnswers(STORED, { currentRevision: 4, currentIocRevision: 2, installations: many },
      { next: null, entries: [{ id: 'h1', at: '2026-10-21T09:30:00.000Z', actorEmail: 'a@acme.test', source: 'board', action: 'airlock.update', before: null, after: { revision: 1, iocRevision: 0 } }] },
      { next: null, decisions: [{ eventId: 'd1', at: '2026-10-27T10:00:00.000Z', userKey: 'a@acme.test', installationId: 'inst-0', client: 'pi', source: 'tool', tool: 'bash', target: 'curl x', decision: 'deny', rule: 'uploadToUnlistedHost', mode: 'enforce', alert: null }] });
    renderPage();
    await screen.findByText(/revision 4/i);
    open(/^activity$/i);
    for (const name of [/^installations$/i, /recent denials/i]) {
      const box = (await screen.findByRole('table', { name })).closest('.overflow-y-auto');
      expect(box, String(name)).not.toBeNull();
      expect(box!.className).toMatch(/max-h-\[/);
    }
    const history = (await screen.findByRole('list', { name: /revision history/i })).closest('.overflow-y-auto');
    expect(history).not.toBeNull();
    expect(history!.className).toMatch(/max-h-\[/);
  });
});

describe('Admin → Airlock: the host lists are lists, one row per host (2026-11-02)', () => {
  const saveAndRead = async () => {
    fireEvent.click(screen.getByRole('button', { name: /save policy/i }));
    await waitFor(() => expect(put).toHaveBeenCalled());
    return put.mock.calls[0][1].policy.hosts;
  };

  it('unticking Upload makes a host download only, and its last ticked box cannot be unticked', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    const list = await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    fireEvent.click(within(list).getByRole('checkbox', { name: 'Upload: github.com', hidden: true }));
    expect((within(list).getByRole('checkbox', { name: 'Download: github.com', hidden: true }) as HTMLInputElement).disabled).toBe(true);
    expect(hostsText('Allowed hosts')).toBe('github.com download\nregistry.npmjs.org');
    expect(await saveAndRead()).toMatchObject({ allow: ['registry.npmjs.org'], allowDownload: ['github.com'] });
  });

  it('pasting several lines adds a row for each, with any trailing direction; Enter adds a typed host; Remove takes one out', async () => {
    hubAnswers(STORED);
    renderPage();
    await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    fireEvent.paste(screen.getByRole('textbox', { name: 'Add to Allowed hosts', hidden: true }), { clipboardData: { getData: () => 'pypi.org download\n\nfiles.vendor.io upload\n' } });
    expect(hostsText('Allowed hosts')).toBe('github.com\nregistry.npmjs.org\npypi.org download\nfiles.vendor.io upload');
    const add = screen.getByRole('textbox', { name: 'Add to Denied hosts', hidden: true }) as HTMLTextAreaElement;
    fireEvent.change(add, { target: { value: 'tracker.vendor.io' } });
    fireEvent.keyDown(add, { key: 'Enter' });
    expect(add.value).toBe('');
    fireEvent.click(within(hostList('Denied hosts')).getByRole('button', { name: 'Remove evil.example', hidden: true }));
    expect(hostsText('Denied hosts')).toBe('tracker.vendor.io');
  });

  it('`*` reads as every host, and `* download` saves', async () => {
    hubAnswers(STORED);
    put.mockResolvedValue({ data: { ...STORED, revision: 5 } });
    renderPage();
    await screen.findByRole('list', { name: 'Allowed hosts', hidden: true });
    fireEvent.paste(screen.getByRole('textbox', { name: 'Add to Allowed hosts', hidden: true }), { clipboardData: { getData: () => '* download' } });
    expect(within(hostList('Allowed hosts')).getByText(/every host/i)).toBeInTheDocument();
    expect(await saveAndRead()).toMatchObject({ allowDownload: ['*'] });
  });
});
