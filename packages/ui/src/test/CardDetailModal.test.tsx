/**
 * @vitest-environment jsdom
 */
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react';
import { SocketProvider } from '../SocketContext';
import { CardDetailModal } from '../components/CardDetailModal';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '../ThemeContext';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ItemType, Status } from '../types';
import { itemTypeHint, ITEM_TYPE_VISUAL } from '../components/ItemTypeSquare';
import { api } from '../api';
import { rawPaletteClasses, deadHoverClasses } from './rawPaletteClasses';

// Mock window.matchMedia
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

// Mock scrollTo
if (typeof window !== 'undefined') {
  window.HTMLElement.prototype.scrollTo = vi.fn();
}

vi.mock('../api', () => ({
  api: {
    getItem: vi.fn(() => Promise.resolve({})),
    updateItem: vi.fn(() => Promise.resolve({})),
    listItems: vi.fn(() => Promise.resolve([])),
    listAgentRuns: vi.fn(() => Promise.resolve([])),
    listRunEvents: vi.fn(() => Promise.resolve([])),
    getGates: vi.fn(() => Promise.resolve({ step: 'TODO', approvalRequired: false, approvals: [], overrides: {}, lastChecks: null })),
    getTokenEvents: vi.fn(() => Promise.resolve([])),
    getCheckHistory: vi.fn(() => Promise.resolve([{ kind: 'approval', step: 'DISCOVERY', at: '2026-09-24T21:05:00.000Z', by: 'board', authority: 'unverified' }])),
  }
}));

// Capturing socket mock so tests can drive server-push events.
const socketHandlers: Record<string, (...args: any[]) => void> = {};
vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({
    connect: vi.fn(),
    on: (ev: string, cb: (...args: any[]) => void) => { socketHandlers[ev] = cb; },
    off: vi.fn(),
    emit: vi.fn(),
    disconnect: vi.fn(),
  })),
}));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: false },
  },
});

// SocketProvider owns the connection now (CGLAB-168), so the component only
// subscribes — it needs the provider above it to receive anything. The io()
// mock above still captures the handlers, so socketHandlers drives events
// exactly as before.
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={queryClient}>
    <SocketProvider>
      <ThemeProvider>
        {children}
      </ThemeProvider>
    </SocketProvider>
  </QueryClientProvider>
);

describe('CardDetailModal', () => {
  const mockItem = {
    id: 'i1',
    projectId: 'p1',
    type: ItemType.STORY,
    title: 'Test Story',
    description: 'Test Description',
    status: Status.TODO,
    createdAt: new Date(),
    updatedAt: new Date(),
    // GH-389: the Usage tab reads the per-step usage the server records.
    usageByStep: [{
      step: 'IN_PROGRESS', to: 'REVIEW', enteredAt: '2026-11-19T09:00:00.000Z', leftAt: '2026-11-19T10:00:00.000Z', complete: true,
      byModel: [{ client: 'codex', model: 'gpt-4', turns: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0, costUsd: 0, unpricedTurns: 1 }],
      total: { turns: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0, costUsd: 0, unpricedTurns: 1 },
    }],
    tests: [{ id: 'r1', command: 'npm test', output: 'ok', status: 'PASSED', executedAt: new Date() }],
    implementationPlan: '# Plan\n- step 1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    for (const k of Object.keys(socketHandlers)) delete socketHandlers[k];
  });

  afterEach(() => {
    cleanup();
  });

  // The detail modal's tracker badge was gated on externalUrl, so a card linked
  // while JIRA was disconnected — which stores the key with no URL by design —
  // showed no reference at all here.
  const renderModal = (item: Record<string, unknown>) => {
    (api.getItem as any).mockResolvedValue(item);
    return render(
      <CardDetailModal
        item={item as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper }
    );
  };

  // d263ae8f: the title lived in the Overview body, so another tab lost it and
  // a running verify's output pushed it down. It belongs to the card, not a tab.
  describe('the title stays in the header', () => {
    const tab = (name: RegExp) => screen.getByRole('button', { name });

    it('is visible on every tab, not only Overview', () => {
      renderModal(mockItem);
      for (const name of [/^History/, /^Test Results/, /^Plan/, /^Usage/, /^Overview/]) {
        fireEvent.click(tab(name));
        expect(screen.getByRole('heading', { name: 'Test Story' })).toBeDefined();
      }
    });

    it("sits above the tabs, so a running verify's output never pushes it down", () => {
      renderModal({ ...mockItem, activeRun: { runId: 'run-1', step: 'IN_PROGRESS', startedAt: new Date().toISOString() } });
      const heading = screen.getByRole('heading', { name: 'Test Story' });
      const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      expect(follows(heading, tab(/^Overview/))).toBe(true);
      expect(follows(heading, screen.getByTestId('verify-running'))).toBe(true);
    });

    it('keeps the title being edited on screen when you switch tabs', () => {
      (api.getItem as any).mockResolvedValue(mockItem);
      render(
        <CardDetailModal
          item={mockItem as any}
          allItems={[]}
          onClose={() => {}}
          onSelectItem={() => {}}
          onAddItem={async () => {}}
          onDeleteItem={async () => {}}
          onUpdateItem={async () => {}}
        />,
        { wrapper },
      );
      fireEvent.click(screen.getByRole('button', { name: 'Edit item' }));
      fireEvent.change(screen.getByTestId('edit-title'), { target: { value: 'Renamed story' } });
      fireEvent.click(tab(/^History/));
      expect((screen.getByTestId('edit-title') as HTMLInputElement).value).toBe('Renamed story');
    });

    it('saves the edited title from any tab, not only Overview', async () => {
      const onUpdateItem = vi.fn(async () => {});
      (api.getItem as any).mockResolvedValue(mockItem);
      render(
        <CardDetailModal
          item={mockItem as any}
          allItems={[]}
          onClose={() => {}}
          onSelectItem={() => {}}
          onAddItem={async () => {}}
          onDeleteItem={async () => {}}
          onUpdateItem={onUpdateItem}
        />,
        { wrapper },
      );
      fireEvent.click(screen.getByRole('button', { name: 'Edit item' }));
      fireEvent.change(screen.getByTestId('edit-title'), { target: { value: 'Renamed story' } });
      fireEvent.click(tab(/^History/));
      fireEvent.click(screen.getByTestId('save-edit'));
      await waitFor(() => expect(onUpdateItem).toHaveBeenCalled());
      expect((onUpdateItem.mock.calls[0] as any[]).some(arg => JSON.stringify(arg).includes('Renamed story'))).toBe(true);
    });

    it('takes its accessible name from the visible title heading', () => {
      renderModal(mockItem);
      const heading = screen.getByRole('heading', { name: 'Test Story' });
      expect(screen.getByRole('dialog', { name: 'Test Story' }).getAttribute('aria-labelledby')).toBe(heading.id);
    });
  });

  it('shows when the card was created and when it was last updated', async () => {
    const created = '2026-09-12T14:03:00Z';
    const updated = '2026-09-29T09:30:00Z';
    renderModal({ ...mockItem, status: Status.DONE, createdAt: created, updatedAt: updated });
    expect(await screen.findByText(`Created: ${new Date(created).toLocaleString()}`)).toBeTruthy();
    expect(screen.getByText(`Updated: ${new Date(updated).toLocaleString()}`)).toBeTruthy();
  });

  it('shows a JIRA reference that has no browse URL', async () => {
    renderModal({ ...mockItem, externalId: 'CGLAB-163' });
    expect(screen.getByText('CGLAB-163')).toBeDefined();
  });

  it('does not render the url-less reference as a link', async () => {
    renderModal({ ...mockItem, externalId: 'CGLAB-163' });
    expect(screen.getByText('CGLAB-163').closest('a')).toBeNull();
  });

  it('still renders a clickable badge when the URL is present', async () => {
    renderModal({
      ...mockItem,
      externalId: 'CGLAB-163',
      externalUrl: 'https://cg-lab.atlassian.net/browse/CGLAB-163',
    });
    expect(screen.getByText('CGLAB-163').closest('a')).not.toBeNull();
  });

  it('renders no reference badge when externalId is null', async () => {
    renderModal({ ...mockItem, externalId: null, externalUrl: null });
    expect(screen.queryByText('CGLAB-163')).toBeNull();
  });

  // 5ee2c3b1: approvals and checks have their own tab; the go-ahead itself stays on Overview.
  it('has a Checks tab showing the card\'s check history', async () => {
    renderModal(mockItem);
    fireEvent.click(screen.getByRole('button', { name: /^Checks/ }));
    expect(await screen.findByText(/Approved DISCOVERY/)).toBeDefined();
  });

  it('should render item details and switch tabs', async () => {
    (api.getItem as any).mockResolvedValue(mockItem);
    
    render(
      <CardDetailModal 
        item={mockItem as any} 
        allItems={[]} 
        onClose={() => {}} 
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );
    
    expect(screen.getByText('Test Story')).toBeDefined();
    
    // Switch to Plan tab
    const planTab = screen.getByRole('button', { name: /Plan/i });
    fireEvent.click(planTab);
    expect(screen.getByText(/step 1/i)).toBeDefined();

    // Switch to Test Results tab
    const testsTab = screen.getByRole('button', { name: /Test Results/i });
    fireEvent.click(testsTab);
    expect(screen.getByText(/npm test/i)).toBeDefined();

    // Switch to Usage tab
    const usageTab = screen.getByRole('button', { name: /Usage/i });
    fireEvent.click(usageTab);
    expect(within(screen.getByRole('list', { name: 'Models' })).getByText('gpt-4')).toBeDefined();
  });

  it('GH-389: a card carrying only the legacy tokenUsage has no Usage tab', () => {
    const { usageByStep: _u, ...rest } = mockItem as any;
    render(
      <CardDetailModal
        item={{ ...rest, tokenUsage: [{ model: 'gpt-4', input: 100, output: 50 }] } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper }
    );
    expect(screen.queryByRole('button', { name: /^Usage/ })).toBeNull();
  });

  it('GH-411: a parent with no usage of its own has a Usage tab once something under it has', () => {
    const { usageByStep, ...epic } = mockItem as any;
    const story = { ...epic, id: 'story', parentId: epic.id };
    const task = { ...epic, id: 'task', parentId: 'story' };
    const modal = (allItems: any[]) => (
      <CardDetailModal
        item={epic}
        allItems={allItems}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />
    );
    const { rerender } = render(modal([epic, story, task]), { wrapper });
    expect(screen.queryByRole('button', { name: /^Usage/ })).toBeNull();
    rerender(modal([epic, story, { ...task, usageByStep }]));
    expect(screen.getByRole('button', { name: /^Usage/ })).toBeDefined();
  });

  it('should render subitems for stories', async () => {
    const subitem = { id: 'sub1', parentId: 'i1', title: 'Sub Task', type: ItemType.TASK, status: Status.DONE };
    render(
      <CardDetailModal 
        item={mockItem as any} 
        allItems={[subitem as any]} 
        onClose={() => {}} 
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );

    const subitemsTab = screen.getByRole('button', { name: /Subitems/i });
    fireEvent.click(subitemsTab);
    expect(await screen.findByText('Sub Task')).toBeDefined();
    expect(screen.getByText('DONE')).toBeDefined();
  });

  it('should show "No subitems found" message', () => {
    render(
      <CardDetailModal 
        item={mockItem as any} 
        allItems={[]} 
        onClose={() => {}} 
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );

    const subitemsTab = screen.getByRole('button', { name: /Subitems/i });
    fireEvent.click(subitemsTab);
    expect(screen.getByText(/No subitems found/i)).toBeDefined();
  });

  it('should allow adding a subitem', async () => {
    const onAddItem = vi.fn().mockResolvedValue(undefined);
    render(
      <CardDetailModal 
        item={mockItem as any} 
        allItems={[]} 
        onClose={() => {}} 
        onSelectItem={() => {}}
        onAddItem={onAddItem}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );

    const subitemsTab = screen.getByRole('button', { name: /Subitems/i });
    fireEvent.click(subitemsTab);

    const input = screen.getByPlaceholderText(/Quick add/i);
    fireEvent.change(input, { target: { value: 'New Task' } });
    fireEvent.submit(input.closest('form')!);

    expect(onAddItem).toHaveBeenCalledWith('New Task', ItemType.TASK, Status.TODO);
  });

  it('should always show the History tab even if empty', () => {
    const itemWithNoHistory = { ...mockItem, history: [] };
    render(
      <CardDetailModal 
        item={itemWithNoHistory as any} 
        allItems={[]} 
        onClose={() => {}} 
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );

    const historyTab = screen.getByRole('button', { name: /History/i });
    expect(historyTab).toBeDefined();
    
    fireEvent.click(historyTab);
    expect(screen.getByText(/No state transitions recorded/i)).toBeDefined();
  });

  it('should enter edit mode when pencil button is clicked', async () => {
    const onUpdateItem = vi.fn().mockResolvedValue({});
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
        onUpdateItem={onUpdateItem}
      />,
      { wrapper },
    );

    const editBtn = screen.getByTitle(/Edit item/i);
    fireEvent.click(editBtn);

    const editTitleInput = screen.getByTestId('edit-title') as HTMLInputElement;
    expect(editTitleInput.value).toBe('Test Story');
  });

  it('should save edit changes when Save button is clicked', async () => {
    const onUpdateItem = vi.fn().mockResolvedValue({});
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
        onUpdateItem={onUpdateItem}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByTitle(/Edit item/i));
    const editTitle = screen.getByTestId('edit-title');
    fireEvent.change(editTitle, { target: { value: 'Updated Title' } });

    fireEvent.click(screen.getByRole('button', { name: /Save/i }));
    await waitFor(() => {
      expect(onUpdateItem).toHaveBeenCalledWith('i1', expect.objectContaining({ title: 'Updated Title' }));
    });
  });

  it('should cancel edit mode without saving', async () => {
    const onUpdateItem = vi.fn().mockResolvedValue({});
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
        onUpdateItem={onUpdateItem}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByTitle(/Edit item/i));
    const editTitle = screen.getByTestId('edit-title');
    fireEvent.change(editTitle, { target: { value: 'Changed Title' } });

    // Click cancel (pencil button again in editing state says 'Cancel editing')
    fireEvent.click(screen.getByTitle(/Cancel editing/i));
    expect(onUpdateItem).not.toHaveBeenCalled();
    // Should show original title
    expect(screen.getByText('Test Story')).toBeDefined();
  });

  it('should close on Escape key press', () => {
    const onClose = vi.fn();
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={onClose}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('should render history when history tab is clicked', async () => {
    const itemWithHistory = {
      ...mockItem,
      history: [{ id: 'h1', fromStatus: 'TODO', toStatus: 'IN_PROGRESS', timestamp: new Date().toISOString(), triggeredBy: 'user' }],
    };
    render(
      <CardDetailModal
        item={itemWithHistory as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /History/i }));
    expect(screen.getByText('IN_PROGRESS')).toBeDefined();
  });

  it('should render EPIC subitems as STORY type', async () => {
    const epicItem = { ...mockItem, type: ItemType.EPIC };
    const storySubitem = { id: 'sub2', parentId: 'i1', title: 'Sub Story', type: ItemType.STORY, status: Status.TODO };
    render(
      <CardDetailModal
        item={epicItem as any}
        allItems={[storySubitem as any]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    const subitemsTab = screen.getByRole('button', { name: /Subitems/i });
    fireEvent.click(subitemsTab);
    expect(await screen.findByText('Sub Story')).toBeDefined();
  });

  it('should add STORY type subitem for EPIC parent via Quick Add', async () => {
    const epicItem = { ...mockItem, type: ItemType.EPIC };
    const onAddItem = vi.fn().mockResolvedValue(undefined);
    render(
      <CardDetailModal
        item={epicItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={onAddItem}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /Subitems/i }));
    const input = screen.getByPlaceholderText(/Quick add/i);
    fireEvent.change(input, { target: { value: 'New Story' } });
    fireEvent.submit(input.closest('form')!);
    expect(onAddItem).toHaveBeenCalledWith('New Story', ItemType.STORY, Status.TODO);
  });

  it('should call onDeleteItem when Delete is confirmed', async () => {
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={onClose}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={onDeleteItem}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /Delete/i }));
    await waitFor(() => {
      expect(onDeleteItem).toHaveBeenCalledWith('i1');
    });
  });

  it('should NOT call onDeleteItem when Delete is cancelled', async () => {
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={onDeleteItem}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /Delete/i }));
    expect(onDeleteItem).not.toHaveBeenCalled();
  });

  it('should render create form when item has no id (isNew)', () => {
    const newItem = { type: ItemType.TASK, status: Status.TODO, title: '', description: '', projectId: 'p1' };
    render(
      <CardDetailModal
        item={newItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    expect(screen.getByPlaceholderText(/Title of your new task/i)).toBeDefined();
    expect(screen.getByRole('button', { name: /Create task/i })).toBeDefined();
  });

  it('should call onAddItem with new item details via create form', async () => {
    const onAddItem = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const newItem = { type: ItemType.TASK, status: Status.TODO, title: '', description: '', projectId: 'p1' };
    render(
      <CardDetailModal
        item={newItem as any}
        allItems={[]}
        onClose={onClose}
        onSelectItem={() => {}}
        onAddItem={onAddItem}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    const titleInput = screen.getByPlaceholderText(/Title of your new task/i);
    fireEvent.change(titleInput, { target: { value: 'Brand New Task' } });
    fireEvent.click(screen.getByRole('button', { name: /Create task/i }));
    await waitFor(() => {
      expect(onAddItem).toHaveBeenCalledWith('Brand New Task', ItemType.TASK, Status.TODO, '');
    });
  });

  it('should navigate to subitem when subitem row is clicked', async () => {
    const subitem = { id: 'sub1', parentId: 'i1', title: 'Sub Task', type: ItemType.TASK, status: Status.DONE };
    const onSelectItem = vi.fn();
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[subitem as any]}
        onClose={() => {}}
        onSelectItem={onSelectItem}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole('button', { name: /Subitems/i }));
    const subitemRow = await screen.findByText('Sub Task');
    const row = subitemRow.closest('tr')!;
    fireEvent.click(row);
    expect(onSelectItem).toHaveBeenCalledWith(subitem);
  });

  it('should enter confirm state and then delete on double-click of delete subitem button', async () => {
    const onDeleteItem = vi.fn().mockResolvedValue(undefined);
    const subitem = { id: 'sub1', parentId: 'i1', title: 'Sub Task', type: ItemType.TASK, status: Status.TODO };
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[subitem as any]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={onDeleteItem}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole('button', { name: /Subitems/i }));
    await screen.findByText('Sub Task');

    const deleteBtn = screen.getByTestId('delete-subitem-sub1');
    // First click: enter confirm state
    fireEvent.click(deleteBtn);
    expect(screen.getByText('Confirm?')).toBeDefined();

    // Second click: execute delete
    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(onDeleteItem).toHaveBeenCalledWith('sub1');
    });
  });

  it('should display step badge beside author when comment has a step field', () => {
    const itemWithComments = {
      ...mockItem,
      comments: [
        {
          id: 'c1',
          author: 'agent',
          content: 'evidence text',
          timestamp: new Date().toISOString(),
          step: 'create_unit_tests',
        },
      ],
    };
    render(
      <CardDetailModal
        item={itemWithComments as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    // Author is shown
    expect(screen.getByText('@agent')).toBeDefined();
    // Step badge is shown beside the author
    expect(screen.getByText('create_unit_tests')).toBeDefined();
  });

  it('should not display any step badge when comment has no step field', () => {
    const itemWithComments = {
      ...mockItem,
      comments: [
        {
          id: 'c2',
          author: 'user',
          content: 'plain comment',
          timestamp: new Date().toISOString(),
        },
      ],
    };
    render(
      <CardDetailModal
        item={itemWithComments as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    expect(screen.getByText('@user')).toBeDefined();
    // No step badge rendered
    expect(screen.queryByTestId('comment-step-badge')).toBeNull();
  });

  it('should copy ID to clipboard when clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, {
      clipboard: {
        writeText,
      },
    });

    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />, 
      { wrapper }
    );

    const copyButton = screen.getByTitle(/Copy full ID/i);
    fireEvent.click(copyButton);

    expect(writeText).toHaveBeenCalledWith(mockItem.id);
  });

  // CGLAB-21 follow-up #1: the Runs tab is conditional on agent runs existing.
  // A server-pushed run:event must make it appear live, without a manual refresh.
  it('reveals the Runs tab live when a run:event socket arrives', async () => {
    (api.getItem as any).mockResolvedValue(mockItem);
    vi.mocked(api.listAgentRuns).mockResolvedValue([] as any);

    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper }
    );

    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    // No runs yet → no Runs tab.
    expect(screen.queryByRole('button', { name: /Runs/i })).toBeNull();

    // A run gets recorded; the server pushes a run:event for this item.
    vi.mocked(api.listAgentRuns).mockResolvedValue([
      { id: 'r1', itemId: 'i1', step: 'IN_PROGRESS', actor: 'worker', harness: 'pi', model: 'qwen3.6:27b', status: 'running', startedAt: '2026-07-21T10:00:00.000Z' },
    ] as any);
    await act(async () => {
      socketHandlers['run:event']?.({ itemId: 'i1', runId: 'r1', event: {} });
    });

    // Tab appears without any manual refetch.
    await waitFor(() => expect(screen.getByRole('button', { name: /Runs/i })).toBeDefined());
  });

  // CGLAB-21 follow-up #5: status is shown once (the header chip). The old
  // "Status: …" line under the title in Overview must be gone.
  it('shows the workflow status only once (header chip, not under the title)', async () => {
    (api.getItem as any).mockResolvedValue(mockItem);
    render(
      <CardDetailModal
        item={mockItem as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper }
    );

    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    // The status value (TODO) appears exactly once — the header chip.
    expect(screen.getAllByText('TODO')).toHaveLength(1);
    // The old under-title "Status:" line is gone.
    expect(screen.queryByText(/^Status:/)).toBeNull();
  });

  // CGLAB-565: the CGLAB-381 review records were server-written but never
  // shown — the tab was hard-hidden. A card with reviewRecords now shows the
  // tab, the reviewer identity and each finding.
  const reviewRecord = {
    id: 'rec1',
    at: '2026-10-08T12:00:00.000Z',
    reviewer: { client: 'claude', sessionId: 'sess-1', agentId: 'agent-9', transcript: '/tmp/t.jsonl' },
    range: { from: 'aaa1111', to: 'bbb2222' },
    findings: [
      { title: 'SQL injection in handler', state: 'fixed', severity: 'HIGH', reason: 'parameterized' },
      { title: 'Logging secrets', state: 'rejected', severity: 'LOW', reason: 'not secrets' },
    ],
  };

  it('shows a Reviews tab when the card carries review records', async () => {
    renderModal({ ...mockItem, reviewRecords: [reviewRecord] });
    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Reviews/i }));
    expect(screen.getByText(/Independent Reviews \(1\)/)).toBeDefined();
  });

  // CGLAB-565: within a record, findings lead with the most serious — HIGH
  // before MEDIUM before LOW, unlabelled last — whatever order they were
  // recorded in.
  it('orders findings by severity, most serious first', async () => {
    const shuffled = {
      ...reviewRecord,
      findings: [
        { title: 'no label', state: 'fixed' },
        { title: 'medium one', state: 'fixed', severity: 'MEDIUM' },
        { title: 'low one', state: 'rejected', severity: 'LOW', reason: 'r' },
        { title: 'high one', state: 'fixed', severity: 'HIGH' },
      ],
    };
    renderModal({ ...mockItem, reviewRecords: [shuffled] });
    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Reviews/i }));
    const list = screen.getByText('high one').closest('ul')!;
    const titles = Array.from(list.querySelectorAll('li > div > p:first-child')).map(p => p.textContent);
    expect(titles).toEqual(['high one', 'medium one', 'low one', 'no label']);
  });

  it('renders reviewer identity, range and findings for each record', async () => {
    renderModal({ ...mockItem, reviewRecords: [reviewRecord] });
    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    fireEvent.click(screen.getByRole('button', { name: /Reviews/i }));
    expect(screen.getByText(/claude/)).toBeDefined();
    expect(screen.getByText(/sess-1/)).toBeDefined();
    expect(screen.getByText(/bbb2222/)).toBeDefined();
    expect(screen.getByText('SQL injection in handler')).toBeDefined();
    expect(screen.getByText(/^fixed$/i)).toBeDefined();
    expect(screen.getByText('HIGH')).toBeDefined();
    expect(screen.getByText('Logging secrets')).toBeDefined();
    expect(screen.getByText(/^rejected$/i)).toBeDefined();
    expect(screen.getByText('LOW')).toBeDefined();
  });

  it('hides the Reviews tab when the card has no review records', async () => {
    renderModal({ ...mockItem });
    await waitFor(() => expect(screen.getByText('Test Story')).toBeDefined());
    expect(screen.queryByRole('button', { name: /Reviews/i })).toBeNull();
  });
});

/**
 * Writing a card from nothing (CGLAB-164).
 *
 * Reported by a user who could not answer his own question: "I'm starting a
 * new task from scratch — do I write it in agenfk?" The route exists, and
 * what it opens is the same modal a finished card opens: 72rem wide, the full
 * window height, a Metrics panel reading a cycle time of zero, a Hierarchy
 * panel saying the parent is None, and an empty Progress Log — all of it
 * describing a card that does not exist yet, wrapped around three inputs.
 *
 * Two changes, and neither is a redesign: the draft is sized to what a draft
 * actually has, and the type control gets the grammar every tracker already
 * uses. The dropdown itself stays exactly where it was.
 */
describe('the create form is a draft, not a finished card', () => {
  const draft = { type: ItemType.TASK, status: Status.TODO, title: '', description: '', projectId: 'p1' };

  const openDraft = (over: Record<string, unknown> = {}) =>
    render(
      <CardDetailModal
        item={{ ...draft, ...over } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );

  afterEach(cleanup);

  it('drops the panels that can only describe a card that already exists', () => {
    // Cycle time of a card created zero seconds ago, a parent of "None", and a
    // progress log with nothing in it. Three panels, all of them answering
    // questions nobody asked of a blank form.
    openDraft();
    expect(screen.queryByText(/cycle time/i)).toBeNull();
    expect(screen.queryByText(/^Hierarchy$/i)).toBeNull();
    expect(screen.queryByText(/progress log/i)).toBeNull();
  });

  it('keeps every one of those panels on a card that does exist', () => {
    /*
     * The half that makes the test above mean something. "Hide it" is one
     * character away from "hide it always", and the detail view is the screen
     * these panels were built for.
     */
    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.TASK, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    expect(screen.getByText(/cycle time/i)).toBeDefined();
    expect(screen.getByText(/^Hierarchy$/i)).toBeDefined();
    expect(screen.getByText(/progress log/i)).toBeDefined();
  });

  it('draws no tab strip, because a draft has exactly one tab', () => {
    // Plan, Subitems, History, Tests, Usage and Runs are all hidden on a card
    // with no id, which leaves a tab bar with a single tab in it — a control
    // that cannot be used for anything.
    openDraft();
    expect(screen.queryByRole('button', { name: /^overview$/i })).toBeNull();
  });

  it('keeps the tab strip on a card that has more than one tab', () => {
    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.STORY, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date(), implementationPlan: '# Plan' } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    expect(screen.getByRole('button', { name: /^overview$/i })).toBeDefined();
  });

  it('is sized to its content instead of taking the whole window', () => {
    // max-w-6xl h-[calc(100vh-2rem)] — 72rem wide and the full window height,
    // for a title, a description and a type. It makes a small decision look
    // like a large one and pushes Create a screen away from the field you
    // just typed into.
    const { container } = openDraft();
    const panel = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(panel).toBeTruthy();
    // Positive as well as negative: deleting the size branch entirely would
    // satisfy both "not 6xl" and "not full height" while leaving the dialog
    // with NO max-width at all — edge to edge, worse than what it replaced.
    expect(panel.className).toMatch(/max-w-xl/);
    expect(panel.className).not.toMatch(/max-w-6xl/);
    // Anchored on the class boundary: `max-h-[calc(100vh-2rem)]` is a CEILING
    // and is fine — an unanchored match would read it as the fixed height and
    // fail a correct implementation.
    expect(panel.className).not.toMatch(/(^|\s)h-\[calc\(100vh-2rem\)\]/);
  });

  it('keeps the detail view at the size it already was', () => {
    // The card this fixes is about CREATING a card. A finished card has tabs,
    // a run panel and a progress log, and it earns the room.
    const { container } = render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.TASK, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    const panel = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(panel.className).toMatch(/max-w-6xl/);
  });

  it('is announced as a dialog with a name', () => {
    // Before this it was an unnamed <div> over the app: a screen reader
    // announced nothing at all when it opened.
    openDraft();
    const dialog = screen.getByRole('dialog', { name: /new item/i });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
  });

  it('hands the type hint to whoever focuses the type control', () => {
    /*
     * Not just on screen — reachable from the control it describes. A sighted
     * user reads the line under the picker; someone tabbing into it hears
     * "Type, button, TASK" and would never reach the sentence, which sits
     * several elements away in the DOM. Every OPTION carries its own hint now,
     * but the closed control still has to describe itself.
     */
    openDraft();
    const control = screen.getByRole('button', { name: /type/i });
    const describedBy = control.getAttribute('aria-describedby');
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(itemTypeHint(ItemType.TASK));
  });

  it('puts focus inside itself when it opens', () => {
    /*
     * `aria-modal="true"` tells assistive tech that everything behind this is
     * inert. Opening it with focus still out there on the board contradicts
     * that on the first Tab. The draft aims focus at the first field; the
     * detail view has no field to aim at, so the panel takes it — the same
     * shape the card picker already uses.
     */
    openDraft();
    expect(document.activeElement).toBe(screen.getByLabelText('Title'));
    cleanup();

    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.TASK, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Real card' }));
  });

  it('draws no focus ring around the whole panel it focuses (BUG c02ff6a2)', () => {
    // The ring was the brand's own `:focus-visible` rule (brand/tokens.css,
    // CGLAB-434), framing the entire card because the panel takes focus to keep
    // it inside the dialog. The panel is out of the Tab order and not a
    // control: it opts out on purpose; fields and buttons keep their rings.
    // jsdom applies no CSS, so this pins the opt-out marker, not the rendering.
    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.TASK, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    const panel = screen.getByRole('dialog', { name: 'Real card' });
    expect(document.activeElement).toBe(panel);
    expect(panel.classList.contains('focus:outline-hidden')).toBe(true);
  });

  it('names the type control, which was an unlabelled combobox', () => {
    // One <label> served three inputs. The type <select> had none, so it was
    // announced as "combobox" and nothing else.
    openDraft();
    // A button that opens a listbox, not a combobox: an <option> cannot draw
    // the type's square or carry what the type means, which is the whole
    // reason the native select was replaced.
    expect(screen.getByRole('button', { name: /type/i })).toBeDefined();
  });

  it('names the description box, which was an unlabelled textbox', () => {
    openDraft();
    expect(screen.getByRole('textbox', { name: /description/i })).toBeDefined();
  });

  it('says which step the card will land in, because the flow is configurable', () => {
    // Nobody should have to know a project's first step by heart, and it is
    // not always TODO — flows are per-project and their steps are renamed.
    openDraft({ status: 'BACKLOG' });
    expect(screen.getByText(/lands in/i).textContent).toMatch(/BACKLOG/);
  });

  it('shows the tracker square for the selected type, and changes it with the selection', () => {
    // The grammar, attached to the control that was four bare words. The
    // <select> is untouched; what changes is that you can now see which type
    // you are on without reading it.
    openDraft();
    const square = screen.getByTestId('new-item-type-square');
    expect(square.className).toMatch(/bg-type-task/); // TASK
    fireEvent.click(screen.getByRole('button', { name: /type/i }));
    fireEvent.click(screen.getByTestId(`new-item-type-option-${ItemType.EPIC}`));
    expect(screen.getByTestId('new-item-type-square').className).toMatch(/bg-type-epic/);
  });

  it('says what the chosen type means, and updates when it changes', () => {
    /*
     * The wiring, not the wording: that the line on screen is the one written
     * for the type currently selected. What those sentences must and must not
     * claim is pinned in ItemTypeSquare.test.tsx, next to the function that
     * writes them — including the ban on promising a worktree, which nothing
     * in the server gates on type.
     */
    openDraft();
    expect(screen.getByTestId('new-item-type-hint').textContent).toBe(itemTypeHint(ItemType.TASK));
    fireEvent.click(screen.getByRole('button', { name: /type/i }));
    fireEvent.click(screen.getByTestId(`new-item-type-option-${ItemType.EPIC}`));
    expect(screen.getByTestId('new-item-type-hint').textContent).toBe(itemTypeHint(ItemType.EPIC));
    expect(itemTypeHint(ItemType.EPIC)).not.toBe(itemTypeHint(ItemType.TASK));
  });

  it('shows the card it creates in the SAME grammar it taught while creating it', () => {
    /*
     * This test used to assert the opposite — that a real card must keep its
     * old tint and must NOT wear the create form's grammar — and in doing so
     * it pinned the defect in place. Pick STORY in the draft, see green, press
     * Create: the card arrived wearing blue, among TASKs wearing green. The
     * one screen that teaches the colour→type mapping taught the reverse of
     * every screen the card then appears on.
     *
     * The draft's square was the correct half (JIRA's grammar, asked for by
     * name); the rest of the product was the outlier. The badge is now one
     * component, and this asserts the agreement instead of the divergence.
     */
    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.STORY, title: 'Real card', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    const badge = screen.getAllByTestId('item-type-badge')[0];
    expect(badge.textContent).toContain('STORY');
    expect((badge.firstElementChild as HTMLElement).className).toContain(ITEM_TYPE_VISUAL[ItemType.STORY].fill);
    // No `not.toMatch(/story-blue/)` here: the badge is one shared component
    // now, so that assertion would read a string this test's own dependency
    // defines. Every other surface that shows a type pins its own rendered
    // square the same way (KanbanBoard, CardPicker, ProjectPage, AskAgenfk,
    // ItemTypePicker and both import modals).
    // The CONTROL stays exclusive to the draft: a settled type is shown, not chosen.
    expect(screen.queryByTestId('new-item-type-square')).toBeNull();
    expect(screen.queryByRole('combobox', { name: /type/i })).toBeNull();
  });

  it('uses that same grammar in the Subitems table, which had a third palette of its own', () => {
    // STORY=`blue-50`, TASK=`emerald-50` lived here — a third mapping, on the
    // one screen where a parent and its children are read side by side.
    render(
      <CardDetailModal
        item={{ id: 'i9', projectId: 'p1', type: ItemType.EPIC, title: 'Parent', status: Status.TODO, createdAt: new Date(), updatedAt: new Date() } as any}
        allItems={[{ id: 'sub1', parentId: 'i9', projectId: 'p1', title: 'A child', type: ItemType.STORY, status: Status.TODO } as any]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.click(screen.getByRole('button', { name: /^subitems/i }));
    const child = screen.getAllByTestId('item-type-badge').find(b => b.textContent?.includes('STORY'))!;
    expect(child).toBeTruthy();
    expect((child.firstElementChild as HTMLElement).className).toContain(ITEM_TYPE_VISUAL[ItemType.STORY].fill);
  });

  it('carries the description through to the card it creates', () => {
    // The `id`/`htmlFor` pairing added for the label sits on a CONTROLLED
    // input: getting it wrong breaks the binding silently, and the existing
    // create test passes an empty description, which cannot see that.
    const onAddItem = vi.fn().mockResolvedValue(undefined);
    render(
      <CardDetailModal
        item={draft as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={onAddItem}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.change(screen.getByPlaceholderText(/Title of your new task/i), { target: { value: 'With a reason' } });
    fireEvent.change(screen.getByRole('textbox', { name: /description/i }), { target: { value: 'The constraint you will forget' } });
    fireEvent.click(screen.getByRole('button', { name: /Create task/i }));
    return waitFor(() =>
      expect(onAddItem).toHaveBeenCalledWith('With a reason', ItemType.TASK, Status.TODO, 'The constraint you will forget'),
    );
  });

  it('still creates the card it was always able to create', () => {
    // The regression this whole change must not cause: everything above is
    // chrome around one button that has to keep working.
    const onAddItem = vi.fn().mockResolvedValue(undefined);
    render(
      <CardDetailModal
        item={draft as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={onAddItem}
        onDeleteItem={async () => {}}
      />,
      { wrapper },
    );
    fireEvent.change(screen.getByPlaceholderText(/Title of your new task/i), { target: { value: 'Still works' } });
    fireEvent.click(screen.getByRole('button', { name: /Create task/i }));
    return waitFor(() =>
      expect(onAddItem).toHaveBeenCalledWith('Still works', ItemType.TASK, Status.TODO, ''),
    );
  });
});

// ── No hardcoded neutral surface colour, on every tab this modal has ────────
// Same defect and same row of artifact aca414c7 §04 as the flow editor: 273
// raw ramp classes, every `bg-white dark:bg-slate-900` a theme decision taken
// twice and reachable by neither toggle.
//
// The tabs are the point. `activeTab` defaults to 'overview', so a test that
// renders the modal and asserts once has never drawn the plan, the sub-items
// table, the history timeline, the test-output well or the usage table —
// which is exactly where a depth inversion and an invisible timeline rail
// were found after the first pass.
describe('CardDetailModal — no hardcoded neutral surface colour (aca414c7 §04)', () => {
  const DRAFT = {
    id: '',
    projectId: 'p1',
    type: ItemType.TASK,
    title: '',
    description: '',
    status: Status.TODO,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  // Everything switched on at once, so every tab exists and every conditional
  // surface inside it is drawn.
  const FULL = {
    id: 'i9',
    projectId: 'p1',
    type: ItemType.STORY,
    title: 'A card with everything on it',
    description: 'Body',
    status: Status.TODO,
    createdAt: new Date(),
    updatedAt: new Date(),
    // GH-389: the Usage tab reads the per-step usage the server records.
    usageByStep: [{
      step: 'IN_PROGRESS', to: 'REVIEW', enteredAt: '2026-11-19T09:00:00.000Z', leftAt: '2026-11-19T10:00:00.000Z', complete: true,
      byModel: [{ client: 'codex', model: 'gpt-4', turns: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0, costUsd: 0, unpricedTurns: 1 }],
      total: { turns: 1, input: 100, cacheRead: 0, cacheWrite: 0, output: 50, reasoning: 0, costUsd: 0, unpricedTurns: 1 },
    }],
    tests: [{ id: 'r1', command: 'npm test', output: 'ok', status: 'PASSED', executedAt: new Date() }],
    implementationPlan: '# Plan\n- step 1',
    history: [{ id: 'h1', fromStatus: Status.TODO, toStatus: Status.IN_PROGRESS, timestamp: new Date(), evidence: 'moved' }],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
  });

  afterEach(() => { cleanup(); });

  const renderIt = (item: Record<string, unknown>) => {
    (api.getItem as any).mockResolvedValue(item);
    return render(
      <CardDetailModal
        item={item as any}
        allItems={[]}
        onClose={() => {}}
        onSelectItem={() => {}}
        onAddItem={async () => {}}
        onDeleteItem={async () => {}}
      />,
      { wrapper }
    ).baseElement;
  };

  it('paints the new-card draft from tokens', async () => {
    const root = renderIt(DRAFT);
    await waitFor(() => screen.getByTestId('new-item-type-square'));
    expect(rawPaletteClasses(root)).toEqual([]);
  });

  it('paints the detail view from tokens', async () => {
    const root = renderIt(FULL);
    await waitFor(() => screen.getByText('A card with everything on it'));
    expect(rawPaletteClasses(root)).toEqual([]);
  });

  // One test per tab rather than one loop, so a failure names the tab instead
  // of naming the loop.
  for (const tab of ['Plan', 'History', 'Test Results', 'Usage']) {
    it(`paints the ${tab} tab from tokens`, async () => {
      const root = renderIt(FULL);
      await waitFor(() => screen.getByText('A card with everything on it'));
      const button = screen.getAllByRole('button').find(b => b.textContent?.trim().startsWith(tab));
      expect(button, `the ${tab} tab is not rendered`).toBeDefined();
      fireEvent.click(button!);
      expect(rawPaletteClasses(root)).toEqual([]);
    });
  }

  it('leaves no control whose hover is its own ground', async () => {
    const root = renderIt(FULL);
    await waitFor(() => screen.getByText('A card with everything on it'));
    expect(deadHoverClasses(root)).toEqual([]);
  });
});

// BUG ec325925 (task 2b943048): a bug's tasks had no Subitems tab to live in.
describe('CardDetailModal: a bug and its tasks', () => {
  const bug = { id: 'b1', projectId: 'p1', type: ItemType.BUG, title: 'The Bug', status: Status.IN_PROGRESS, createdAt: new Date(), updatedAt: new Date() };
  afterEach(() => cleanup());
  const open = (item: any, allItems: any[], onAddItem = vi.fn().mockResolvedValue(undefined)) => {
    render(
      <CardDetailModal item={item} allItems={allItems} onClose={() => {}} onSelectItem={() => {}} onAddItem={onAddItem} onDeleteItem={async () => {}} />,
      { wrapper },
    );
    return onAddItem;
  };

  it('has a Subitems tab listing its tasks', async () => {
    open(bug, [{ id: 't1', parentId: 'b1', title: 'Fix it', type: ItemType.TASK, status: Status.TODO }]);
    fireEvent.click(screen.getByRole('button', { name: /Subitems/i }));
    expect(await screen.findByText('Fix it')).toBeDefined();
  });

  it('quick-adds a TASK under a bug', () => {
    const onAddItem = open(bug, []);
    fireEvent.click(screen.getByRole('button', { name: /Subitems/i }));
    const input = screen.getByPlaceholderText(/Quick add Task/i);
    fireEvent.change(input, { target: { value: 'Reproduce it' } });
    fireEvent.submit(input.closest('form')!);
    expect(onAddItem).toHaveBeenCalledWith('Reproduce it', ItemType.TASK, Status.TODO);
  });

  it('shows the tab on a task that has children, and not on one that has none', () => {
    const task = { ...bug, id: 'x1', type: ItemType.TASK, title: 'A Task' };
    open(task, [{ id: 'x2', parentId: 'x1', title: 'Sub', type: ItemType.TASK, status: Status.TODO }]);
    expect(screen.getByRole('button', { name: /Subitems/i })).toBeDefined();
    cleanup();
    open(task, []);
    expect(screen.queryByRole('button', { name: /Subitems/i })).toBeNull();
  });
});
