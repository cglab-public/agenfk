/**
 * @vitest-environment jsdom
 *
 * A verify starting or finishing must refresh the board's cards, not just
 * the header chip: the card's verifying badge comes from item.activeRun,
 * which only arrives with a fresh ['items'] fetch. KanbanBoard therefore
 * invalidates ['items'] on 'verify_runs' too.
 */
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import { KanbanBoard } from '../components/KanbanBoard';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '../ThemeContext';
import { ActiveProjectProvider } from '../ActiveProject';
import { SocketProvider } from '../SocketContext';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { api } from '../api';
import { ItemType, Status } from '../types';

// Multiple subscribers can listen to the same event (e.g. KanbanBoard and
// VerifyRunsChip both listen to 'verify_runs'), so keep every handler and
// fire them all — matching how the real socket behaves.
const socketHandlers: Record<string, Array<(payload: unknown) => void>> = {};
vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({
    connected: true,
    connect: vi.fn(),
    on: vi.fn((event: string, handler: (payload: unknown) => void) => {
      (socketHandlers[event] ??= []).push(handler);
    }),
    off: vi.fn((event: string, handler: (payload: unknown) => void) => {
      socketHandlers[event] = (socketHandlers[event] ?? []).filter((h) => h !== handler);
    }),
    emit: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: vi.fn().mockImplementation(query => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
});
window.HTMLElement.prototype.scrollIntoView = vi.fn();

const DEFAULT_FLOW_MOCK = {
  id: 'default',
  name: 'Default Flow',
  projectId: '__builtin__',
  steps: [
    { id: 's-ideas', name: 'IDEAS', label: 'IDEAS', order: 0, isSpecial: true },
    { id: 's-todo', name: 'TODO', label: 'TODO', order: 1 },
    { id: 's-ip', name: 'IN_PROGRESS', label: 'IN PROGRESS', order: 2 },
    { id: 's-review', name: 'REVIEW', label: 'REVIEW', order: 3 },
    { id: 's-done', name: 'DONE', label: 'DONE', order: 4 },
  ],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

vi.mock('../api', () => ({
  api: {
    listProjects: vi.fn(() => Promise.resolve([])),
    listItems: vi.fn(() => Promise.resolve([])),
    getItem: vi.fn(() => Promise.resolve({})),
    createItem: vi.fn(() => Promise.resolve({})),
    updateItem: vi.fn(() => Promise.resolve({})),
    deleteItem: vi.fn(() => Promise.resolve({})),
    deleteProject: vi.fn(() => Promise.resolve({})),
    createProject: vi.fn(() => Promise.resolve({ id: 'p1', name: 'P1' })),
    bulkUpdateItems: vi.fn(() => Promise.resolve({})),
    trashArchivedItems: vi.fn(() => Promise.resolve({})),
    getJiraStatus: vi.fn(() => Promise.resolve({ configured: false, connected: false })),
    getLatestRelease: vi.fn(() => Promise.resolve(null)),
    getVersion: vi.fn(() => Promise.resolve({ version: '1.0.0' })),
    getProjectFlow: vi.fn(() => Promise.resolve(DEFAULT_FLOW_MOCK)),
    getGitHubStatus: vi.fn(() => Promise.resolve({ configured: false })),
    getActiveRun: vi.fn(() => Promise.resolve(null)),
    listAgentRuns: vi.fn(() => Promise.resolve([])),
    listRunEvents: vi.fn(() => Promise.resolve([])),
    getGates: vi.fn(() => Promise.resolve({ step: 'IN_PROGRESS', approvalRequired: false, approvals: [], overrides: {} })),
    getCheckHistory: vi.fn(() => Promise.resolve([])),
    getSettings: vi.fn(() => Promise.resolve({ boardPinned: false, pinnedProjects: [] })),
  },
}));

const NOW = new Date();
const PROJECT = { id: 'p1', name: 'P1', createdAt: NOW, updatedAt: NOW };
const RUN = { runId: 'run-1', step: 'IN_PROGRESS', startedAt: new Date(Date.now() - 5_000).toISOString() };
const IDLE = { id: 'task-1', projectId: 'p1', type: ItemType.TASK, title: 'The card', status: Status.IN_PROGRESS, createdAt: NOW, updatedAt: NOW };
const RUNNING = { ...IDLE, activeRun: RUN };

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <SocketProvider>
      <ActiveProjectProvider>
        <ThemeProvider>{children}</ThemeProvider>
      </ActiveProjectProvider>
    </SocketProvider>
  </QueryClientProvider>
);

describe('verify_runs refreshes the board cards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of Object.keys(socketHandlers)) delete socketHandlers[k];
    localStorage.clear();
    queryClient.clear();
    window.history.pushState({}, '', '/?project=p1');
    vi.mocked(api.listProjects).mockResolvedValue([PROJECT] as never);
    vi.mocked(api.getProjectFlow).mockResolvedValue(DEFAULT_FLOW_MOCK as never);
  });
  afterEach(() => { cleanup(); window.history.pushState({}, '', '/'); });

  it('fetches items again on verify_runs, so a started verify shows its badge', async () => {
    vi.mocked(api.listItems)
      .mockResolvedValueOnce([IDLE] as never)
      .mockResolvedValue([RUNNING] as never);
    render(<KanbanBoard />, { wrapper });
    await screen.findByText('The card');
    expect(document.getElementById('card-task-1')!.querySelector('[data-testid="verify-running"]')).toBeNull();

    await act(() => {
      for (const handler of socketHandlers['verify_runs'] ?? []) {
        handler([{ startedAt: RUN.startedAt }]);
      }
    });

    await waitFor(() =>
      expect(document.getElementById('card-task-1')!.querySelector('[data-testid="verify-running"]')).not.toBeNull(),
      { timeout: 3000 });
  });
});
