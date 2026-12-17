import type { PatchesApi } from '@patches/client';
import type { Actor } from '@patches/proto/es';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSession } from '../api/session.js';

const mockGetUnreadCount = vi.fn();
const mockSignOut = vi.fn();
const mockUseSession = vi.fn<() => AppSession | null>();

vi.mock('../api/client.js', () => ({
  api: {
    notifications: { getUnreadCount: mockGetUnreadCount },
  } as unknown as PatchesApi,
  signOut: mockSignOut,
}));

vi.mock('../components/PrivacyNoticeBanner.js', () => ({
  PrivacyNoticeBanner: () => null,
}));

vi.mock('../hooks/useSession.js', () => ({
  useSession: mockUseSession,
}));

// The landing page is its own lazy chunk with its own tests; here only the routing decision
// (who sees it, where) is under test.
vi.mock('./LandingRoute.js', () => ({
  LandingRoute: () => <h1>Landing page</h1>,
}));

const { RootLayout } = await import('./RootLayout.js');
const { ReportRoute } = await import('./ReportRoute.js');

function renderLayout(
  routeContent: ReactElement = <p>Route content</p>,
  initialPath = '/search',
): ReturnType<typeof render> & { router: ReturnType<typeof createMemoryRouter> } {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  // `createMemoryRouter`/`RouterProvider` (matching `router.tsx`'s real object-route
  // shape, see `LazyRouteBoundary.test.tsx`) — a plain `<Routes><Route path="*" .../>`
  // splat child of an exact `path="/"` parent does not reliably render under this
  // react-router version, and the "closes More" test below navigates to `/register`,
  // so both the index (`/`) and a catch-all path need a matched child.
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: <RootLayout />,
        children: [
          { index: true, element: routeContent },
          { path: 'report', element: <ReportRoute /> },
          { path: '*', element: routeContent },
        ],
      },
    ],
    { initialEntries: [initialPath] },
  );
  const tree: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
  return { ...render(tree), router };
}

function openMore(): HTMLElement {
  const button = screen.getByRole('button', { name: 'More' });
  expect(button).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-expanded', 'true');
  return screen.getByLabelText('More destinations');
}

function stubKeyboardHelpDialog(): HTMLDialogElement {
  const dialog = document.querySelector('dialog');
  if (dialog === null) throw new Error('Keyboard help dialog was not rendered');
  // jsdom does not implement the native modal dialog methods.
  Object.defineProperties(dialog, {
    showModal: {
      value: () => {
        dialog.open = true;
      },
    },
    close: {
      value: () => {
        dialog.open = false;
      },
    },
  });
  return dialog;
}

describe('RootLayout', () => {
  beforeEach(() => {
    vi.stubGlobal('__PATCHES_WEB_BUILT_AT__', '2026-08-22T00:00:00.000Z');
    vi.stubGlobal('__PATCHES_WEB_VERSION__', 'test');
    mockUseSession.mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    mockGetUnreadCount.mockReset();
    mockSignOut.mockReset();
    mockUseSession.mockReset();
  });

  it('shows signed-out visitors the landing page at the root, without the app shell', async () => {
    mockUseSession.mockReturnValue(null);
    renderLayout(<p>Route content</p>, '/');

    expect(await screen.findByRole('heading', { name: 'Landing page' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Primary' })).toBeNull();
    expect(screen.queryByText('Route content')).toBeNull();
    expect(mockGetUnreadCount).not.toHaveBeenCalled();
  });

  it('shows signed-out visitors the app, not the landing page, on every other path', () => {
    mockUseSession.mockReturnValue(null);
    renderLayout(<p>Route content</p>, '/search');

    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    expect(screen.getByText('Route content')).toBeInTheDocument();
  });

  it('shows signed-in people the app at the root', () => {
    mockUseSession.mockReturnValue({
      actor: { id: 'actor-1', handle: 'allie' } as unknown as Actor,
    });
    mockGetUnreadCount.mockResolvedValue({ count: 0 });
    renderLayout(<p>Route content</p>, '/');

    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    expect(screen.getByText('Route content')).toBeInTheDocument();
  });

  it('keeps the complete anonymous destination set reachable', () => {
    mockUseSession.mockReturnValue(null);
    renderLayout();

    const primary = screen.getByRole('navigation', { name: 'Primary' });
    for (const name of ['Home', 'Search', 'Notifications']) {
      expect(within(primary).getByRole('link', { name })).toBeInTheDocument();
    }
    // Signed-out visitors cannot post, so no compose entry points are offered.
    expect(screen.queryByRole('link', { name: /compose|new post/i })).toBeNull();
    expect(document.querySelector('a[href="/compose"]')).toBeNull();

    const more = within(openMore());
    expect(more.getByRole('link', { name: 'Mod log' })).toHaveAttribute('href', '/moderation/log');
    expect(more.getByRole('link', { name: 'Report a problem' })).toHaveAttribute('href', '/report');
    expect(more.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(more.getByRole('link', { name: 'Register' })).toHaveAttribute('href', '/register');
    expect(mockGetUnreadCount).not.toHaveBeenCalled();
  });

  it('exposes every signed-in secondary destination from More', () => {
    mockUseSession.mockReturnValue({
      actor: { id: 'actor-1', handle: 'allie' } as unknown as Actor,
    });
    mockGetUnreadCount.mockResolvedValue({ count: 0 });
    renderLayout();

    const more = within(openMore());
    const destinations = [
      ['Bookmarks', '/bookmarks'],
      ['Messages', '/messages'],
      ['Profile', '/@allie'],
      ['Settings', '/settings/profile'],
      ['Appeals', '/appeals'],
      ['Mod log', '/moderation/log'],
      ['Report a problem', '/report'],
    ] as const;

    for (const [name, href] of destinations) {
      expect(more.getByRole('link', { name })).toHaveAttribute('href', href);
    }
    expect(more.getByRole('button', { name: 'Sign out' })).toBeInTheDocument();
  });

  it('announces the unread notification count in the link name', async () => {
    mockUseSession.mockReturnValue({
      actor: { id: 'actor-1', handle: 'allie' } as unknown as Actor,
    });
    mockGetUnreadCount.mockResolvedValue({ count: 7 });
    renderLayout();

    expect(await screen.findByRole('link', { name: 'Notifications, 7 unread' })).toHaveAttribute(
      'href',
      '/notifications',
    );
  });

  it('closes More after choosing a destination', () => {
    mockUseSession.mockReturnValue(null);
    renderLayout();

    const more = within(openMore());
    fireEvent.click(more.getByRole('link', { name: 'Register' }));

    expect(screen.queryByLabelText('More destinations')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More' })).toHaveAttribute('aria-expanded', 'false');
  });

  // B-112: reporting must be possible from every route, so the chip mounts exactly
  // once here in RootLayout — individual routes must not add a second one.
  it('does not mount a persistent reporter chip — reporting lives in the fan-out and /report (B-112 follow-up)', () => {
    renderLayout();
    expect(screen.queryByRole('button', { name: 'Report an issue' })).toBeNull();
  });

  it('keeps an open report draft when app shortcuts are pressed', () => {
    mockUseSession.mockReturnValue({
      actor: { id: 'synthetic-actor', handle: 'synthetic' } as unknown as Actor,
    });
    mockGetUnreadCount.mockResolvedValue({ count: 0 });
    const { router } = renderLayout(<p>Route content</p>, '/report');
    const report = within(screen.getByRole('dialog', { name: 'Report an issue' }));
    const description = report.getByRole('textbox');
    const attach = report.getByRole('button', { name: 'Attach screenshot' });
    const help = stubKeyboardHelpDialog();
    fireEvent.change(description, { target: { value: 'Synthetic report draft' } });
    attach.focus();
    expect(attach).toHaveFocus();

    fireEvent.keyDown(attach, { key: 'c' });
    expect(router.state.location.pathname).toBe('/report');
    fireEvent.keyDown(attach, { key: '/' });
    expect(router.state.location.pathname).toBe('/report');
    fireEvent.keyDown(attach, { key: '?' });
    expect(help.open).toBe(false);
    attach.blur();
    fireEvent.keyDown(document.body, { key: 'c' });
    expect(router.state.location.pathname).toBe('/report');
    expect(description).toBeVisible();
    expect(description).toHaveValue('Synthetic report draft');

    fireEvent.click(report.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Report an issue' })).toBeNull();
    fireEvent.keyDown(document.body, { key: 'c' });
    expect(router.state.location.pathname).toBe('/compose');
    fireEvent.keyDown(document.body, { key: '/' });
    expect(router.state.location.pathname).toBe('/search');
  });

  it('toggles native keyboard help and blocks navigation until it closes', () => {
    const { router } = renderLayout(<p>Route content</p>, '/notifications');
    const help = stubKeyboardHelpDialog();

    fireEvent.keyDown(document.body, { key: '?' });
    expect(help.open).toBe(true);
    const close = within(help).getByRole('button', { name: 'Close' });
    fireEvent.keyDown(close, { key: 'c' });
    expect(router.state.location.pathname).toBe('/notifications');
    fireEvent.keyDown(close, { key: '/' });
    expect(router.state.location.pathname).toBe('/notifications');
    fireEvent.keyDown(close, { key: '?' });
    expect(help.open).toBe(false);

    fireEvent.keyDown(document.body, { key: 'c' });
    expect(router.state.location.pathname).toBe('/compose');
  });

  // P301: RootLayout state unrelated to routing (the "More" menu toggle here stands in
  // for the unread-badge poll tick, both just flip RootLayout's own state) must not
  // re-render the matched route's element — see the `useMemo`-wrapped `<Outlet />` in
  // RootLayout.tsx. Without it every visible list row on the current route would
  // re-render on every 30s poll tick while idle.
  it('does not re-render the matched route element when only RootLayout-local state changes', () => {
    mockUseSession.mockReturnValue(null);
    let renderCount = 0;
    function RouteContent(): ReactElement {
      renderCount += 1;
      return <p>Route content</p>;
    }
    renderLayout(<RouteContent />);
    expect(screen.getByText('Route content')).toBeInTheDocument();
    expect(renderCount).toBe(1);

    openMore();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));

    expect(renderCount).toBe(1);
  });
});
