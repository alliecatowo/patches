import { Code, ConnectError } from '@connectrpc/connect';
import type { PatchesApi } from '@patches/client';
import type { GetNodeInfoResponse } from '@patches/proto/es';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearActorSession } from '../api/session.js';

// Vitest hoists `vi.mock` above imports; a variable referenced inside the factory must be
// prefixed `mock` so the hoisting transform lifts it together with the mock call.
const mockGetNodeInfo = vi.fn<() => Promise<GetNodeInfoResponse>>();
const mockListLocalFeed = vi.fn();
const mockListHomeFeed = vi.fn();

vi.mock('../api/client.js', () => ({
  api: {
    node: { getNodeInfo: mockGetNodeInfo },
    feeds: { listLocalFeed: mockListLocalFeed, listHomeFeed: mockListHomeFeed },
  } as unknown as PatchesApi,
}));

// Imported after the mock above so `HomeRoute` picks up the mocked `../api/client.js`.
const { HomeRoute } = await import('./HomeRoute.js');

function renderHome(): ReturnType<typeof render> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <HomeRoute />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(tree);
}

describe('HomeRoute (B-044)', () => {
  afterEach(() => {
    clearActorSession();
    mockGetNodeInfo.mockReset();
    mockListLocalFeed.mockReset();
    mockListHomeFeed.mockReset();
  });

  it('shows an invite-only panel and hides the "Everyone here" tab when signed out on a PUBLIC_READ=false node', async () => {
    mockGetNodeInfo.mockResolvedValue({ publicRead: false } as unknown as GetNodeInfoResponse);

    renderHome();

    expect(await screen.findByText(/this server is invite-only/i)).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /everyone here/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/login');
    expect(mockListLocalFeed).not.toHaveBeenCalled();
  });

  it('shows the renamed "Everyone here" tab with its explainer when the node allows public reads', async () => {
    mockGetNodeInfo.mockResolvedValue({ publicRead: true } as unknown as GetNodeInfoResponse);
    mockListLocalFeed.mockResolvedValue({ posts: [], page: undefined });

    renderHome();

    const localTab = await screen.findByRole('tab', { name: /everyone here/i });
    expect(localTab).toBeInTheDocument();
    expect(localTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tablist', { name: /timeline feeds/i })).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toBeInTheDocument();
    expect(screen.getByText(/every public post on this server/i)).toBeInTheDocument();
    expect(screen.queryByText(/invite-only/i)).not.toBeInTheDocument();
  });

  it('renders title tooltips on saved view action buttons when saved views are present', async () => {
    mockGetNodeInfo.mockResolvedValue({ publicRead: true } as unknown as GetNodeInfoResponse);
    mockListLocalFeed.mockResolvedValue({ posts: [], page: undefined });

    // Pre-populate saved views using createSavedView to populate in-memory state
    const { createSavedView, deleteSavedView } = await import('../lib/savedViews.js');
    const created = createSavedView('Tech', { kind: 'tag', tag: 'tech' });

    renderHome();

    const renameBtn = await screen.findByRole('button', { name: /rename tech/i });
    const deleteBtn = screen.getByRole('button', { name: /delete tech/i });

    expect(renameBtn).toHaveAttribute('title', 'Rename Tech');
    expect(deleteBtn).toHaveAttribute('title', 'Delete Tech');

    if (created) deleteSavedView(created.id);
  });

  it('never renders blank when node-info fails: falls through to the local timeline', async () => {
    mockGetNodeInfo.mockRejectedValue(new ConnectError('cold', Code.Unavailable));
    mockListLocalFeed.mockResolvedValue({ posts: [], page: undefined });

    const { container } = renderHome();

    expect(screen.getByRole('status')).toBeInTheDocument(); // not blank while pending
    expect(await screen.findByRole('tab', { name: /everyone here/i })).toBeInTheDocument();
    expect(mockListLocalFeed).toHaveBeenCalled();
    expect(container).not.toBeEmptyDOMElement();
  });
});
