import { Code, ConnectError } from '@connectrpc/connect';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { useLayoutEffect, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { clearListCache, usePaginatedPosts, type PostPage } from './usePaginatedPosts.js';
import { makePageInfo, makePost } from '../test/wire-fixtures.js';

function Harness({
  fetch,
  cacheKey,
}: {
  fetch: (cursor: string) => Promise<PostPage>;
  cacheKey?: string;
}): ReactElement {
  const { posts, loading } = usePaginatedPosts('patches.test:50051', fetch, cacheKey);
  return <Text>{`loading:${String(loading)} posts:${String(posts.length)}`}</Text>;
}

function page(): Promise<PostPage> {
  // A real `Post` isn't needed — only the count and the `loading` flag are asserted.
  return Promise.resolve({ posts: [{}, {}] as never[], page: makePageInfo() });
}

describe('usePaginatedPosts background-snapshot cache (B-043)', () => {
  it('seeds a second mount sharing a cacheKey from the first mount, with no second fetch', async () => {
    const fetchPage = vi.fn(page);
    const key = 'home:patches.test:50051:0';

    const first = render(<Harness fetch={fetchPage} cacheKey={key} />);
    await vi.waitFor(() => expect(first.lastFrame()).toContain('loading:false'));
    expect(first.lastFrame()).toContain('posts:2');
    first.unmount();

    fetchPage.mockClear();
    // The overlay's `renderToString` snapshot is exactly this: an independent second
    // mount of the same screen. Left uncached it would render `loading:true` on its
    // very first (and only, frozen) frame — the "Loading" the owner reported seeing
    // under an already-loaded feed.
    const second = render(<Harness fetch={fetchPage} cacheKey={key} />);
    expect(second.lastFrame()).toContain('loading:false');
    expect(second.lastFrame()).toContain('posts:2');
    expect(fetchPage).not.toHaveBeenCalled();
    second.unmount();
  });

  it('still fetches fresh with no cacheKey — the default is unchanged', async () => {
    const fetchPage = vi.fn(page);
    const { lastFrame, unmount } = render(<Harness fetch={fetchPage} />);
    expect(lastFrame()).toContain('loading:true');
    await vi.waitFor(() => expect(lastFrame()).toContain('loading:false'));
    expect(fetchPage).toHaveBeenCalledOnce();
    unmount();
  });

  it('a new cacheKey (e.g. a bumped refresh nonce) still fetches fresh', async () => {
    const fetchPage = vi.fn(page);
    const first = render(<Harness fetch={fetchPage} cacheKey="home:patches.test:50051:1" />);
    await vi.waitFor(() => expect(first.lastFrame()).toContain('loading:false'));
    first.unmount();

    fetchPage.mockClear();
    const second = render(<Harness fetch={fetchPage} cacheKey="home:patches.test:50051:2" />);
    expect(second.lastFrame()).toContain('loading:true');
    await vi.waitFor(() => expect(second.lastFrame()).toContain('loading:false'));
    expect(fetchPage).toHaveBeenCalledOnce();
    second.unmount();
  });
});

interface HarnessControls {
  loadMore: () => void;
  refresh: () => void;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function ActionHarness({
  fetch,
  cacheKey,
  onControls,
}: {
  fetch: (cursor: string) => Promise<PostPage>;
  cacheKey?: string | undefined;
  onControls: (controls: HarnessControls) => void;
}): ReactElement {
  const { posts, loading, loadingMore, hasMore, error, loadMore, refresh, refreshing } =
    usePaginatedPosts('patches.test:50051', fetch, cacheKey);
  useLayoutEffect(() => {
    onControls({ loadMore, refresh });
  }, [loadMore, onControls, refresh]);
  const ids = posts.map((post) => post.id).join(',');
  return (
    <Text>
      {`loading:${String(loading)} loadingMore:${String(loadingMore)} refreshing:${String(refreshing)} hasMore:${String(hasMore)} posts:${String(posts.length)} ids:${ids} error:${error?.title ?? 'none'}`}
    </Text>
  );
}

describe('usePaginatedPosts reconnect, error recovery, and cancellation', () => {
  beforeEach(() => {
    clearListCache();
  });

  it('clears a stale initial offline error when a subsequent reconnect fetch succeeds and keeps hasMore false while empty', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };
    const offlineFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockRejectedValue(new ConnectError('offline', Code.Unavailable));
    const { lastFrame, rerender, unmount } = render(
      <ActionHarness
        fetch={offlineFetch}
        cacheKey="local:patches.test:50051:0"
        onControls={onControls}
      />,
    );

    await vi.waitFor(() => expect(lastFrame()).toContain('loading:false'));
    expect(lastFrame()).toContain('posts:0');
    expect(lastFrame()).toContain('hasMore:false');
    expect(lastFrame()).not.toContain('error:none');
    expect(controls).toBeDefined();

    // Reconnect (Ctrl+R bumping refreshKey -> new fetch + cacheKey) succeeds.
    const onlineFetch = vi.fn<(cursor: string) => Promise<PostPage>>().mockResolvedValue({
      posts: [makePost({ id: 'p1' }), makePost({ id: 'p2' })],
      page: makePageInfo({ nextCursor: 'c1', hasMore: true }),
    });
    rerender(
      <ActionHarness
        fetch={onlineFetch}
        cacheKey="local:patches.test:50051:1"
        onControls={onControls}
      />,
    );

    await vi.waitFor(() => expect(lastFrame()).toContain('posts:2'));
    expect(lastFrame()).toContain('ids:p1,p2');
    expect(lastFrame()).toContain('hasMore:true');
    expect(lastFrame()).toContain('error:none');
    unmount();
  });

  it('clears a stale error when refresh() succeeds after an initial failure', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };
    const fetchPage = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockRejectedValueOnce(new ConnectError('offline', Code.Unavailable))
      .mockResolvedValueOnce({
        posts: [makePost({ id: 'p1' })],
        page: makePageInfo({ nextCursor: '', hasMore: false }),
      });

    const { lastFrame, unmount } = render(
      <ActionHarness
        fetch={fetchPage}
        cacheKey="local:patches.test:50051:refresh"
        onControls={onControls}
      />,
    );

    await vi.waitFor(() => expect(lastFrame()).toContain('loading:false'));
    expect(lastFrame()).not.toContain('error:none');

    controls?.refresh();
    await vi.waitFor(() => expect(lastFrame()).toContain('posts:1'));
    expect(lastFrame()).toContain('error:none');
    expect(lastFrame()).toContain('refreshing:false');
    unmount();
  });

  it('clears a stale error when a subsequent loadMore() succeeds', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };
    const fetchPage = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockResolvedValueOnce({
        posts: [makePost({ id: 'p1' }), makePost({ id: 'p2' })],
        page: makePageInfo({ nextCursor: 'c1', hasMore: true }),
      })
      .mockRejectedValueOnce(new ConnectError('transient drop', Code.Unavailable))
      .mockResolvedValueOnce({
        posts: [makePost({ id: 'p3' })],
        page: makePageInfo({ nextCursor: '', hasMore: false }),
      });

    const { lastFrame, unmount } = render(
      <ActionHarness
        fetch={fetchPage}
        cacheKey="local:patches.test:50051:loadmore"
        onControls={onControls}
      />,
    );

    await vi.waitFor(() => expect(lastFrame()).toContain('posts:2'));
    expect(lastFrame()).toContain('hasMore:true');

    controls?.loadMore();
    await vi.waitFor(() => expect(lastFrame()).not.toContain('error:none'));
    expect(lastFrame()).toContain('loadingMore:false');
    expect(lastFrame()).toContain('posts:2');

    controls?.loadMore();
    await vi.waitFor(() => expect(lastFrame()).toContain('posts:3'));
    expect(lastFrame()).toContain('ids:p1,p2,p3');
    expect(lastFrame()).toContain('hasMore:false');
    expect(lastFrame()).toContain('loadingMore:false');
    expect(lastFrame()).toContain('error:none');
    unmount();
  });

  it('ignores a cancelled initial fetch and keeps fetchingRef active for a superseding reconnect', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };
    const firstDeferred = deferred<PostPage>();
    const secondDeferred = deferred<PostPage>();
    const firstFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockReturnValue(firstDeferred.promise);
    const secondFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockReturnValue(secondDeferred.promise);

    const { lastFrame, rerender, unmount } = render(
      <ActionHarness
        fetch={firstFetch}
        cacheKey="local:patches.test:50051:race-0"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(firstFetch).toHaveBeenCalledOnce());

    // Supersede the still-in-flight first fetch before it settles.
    rerender(
      <ActionHarness
        fetch={secondFetch}
        cacheKey="local:patches.test:50051:race-1"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(secondFetch).toHaveBeenCalledOnce());

    // First fetch settles late (with stale data) while second fetch is still in flight.
    firstDeferred.resolve({
      posts: [makePost({ id: 'stale' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Stale first fetch must neither overwrite state nor clobber `fetchingRef`.
    expect(lastFrame()).toContain('posts:0');
    controls?.refresh();
    expect(secondFetch).toHaveBeenCalledOnce();

    secondDeferred.resolve({
      posts: [makePost({ id: 'fresh-1' }), makePost({ id: 'fresh-2' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });

    await vi.waitFor(() => expect(lastFrame()).toContain('posts:2'));
    expect(lastFrame()).toContain('ids:fresh-1,fresh-2');
    expect(lastFrame()).toContain('error:none');
    expect(lastFrame()).toContain('loading:false');
    unmount();
  });

  it('ignores a stale refresh() response superseded by a newer cacheKey/fetch', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };
    const refreshDeferred = deferred<PostPage>();
    const initialFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockResolvedValueOnce({
        posts: [makePost({ id: 'p1' })],
        page: makePageInfo({ nextCursor: '', hasMore: false }),
      })
      .mockReturnValueOnce(refreshDeferred.promise);

    const { lastFrame, rerender, unmount } = render(
      <ActionHarness
        fetch={initialFetch}
        cacheKey="local:patches.test:50051:sup-0"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('ids:p1'));

    controls?.refresh();
    await vi.waitFor(() => expect(lastFrame()).toContain('refreshing:true'));

    const newerFetch = vi.fn<(cursor: string) => Promise<PostPage>>().mockResolvedValue({
      posts: [makePost({ id: 'p2' }), makePost({ id: 'p3' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });
    rerender(
      <ActionHarness
        fetch={newerFetch}
        cacheKey="local:patches.test:50051:sup-1"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('ids:p2,p3'));
    expect(lastFrame()).toContain('refreshing:false');

    // Late resolution from the old `refresh()` must be ignored.
    refreshDeferred.resolve({
      posts: [makePost({ id: 'stale-refresh' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastFrame()).toContain('ids:p2,p3');
    expect(lastFrame()).toContain('posts:2');
    unmount();
  });

  it('hydrates a warm cacheKey and clears loading/refreshing/loadingMore when switching back from in-flight uncached fetches', async () => {
    let controls: HarnessControls | undefined;
    const onControls = (next: HarnessControls): void => {
      controls = next;
    };

    const warmFetch = vi.fn<(cursor: string) => Promise<PostPage>>().mockResolvedValueOnce({
      posts: [makePost({ id: 'warm-1' }), makePost({ id: 'warm-2' })],
      page: makePageInfo({ nextCursor: 'warm-c1', hasMore: true }),
    });
    const { lastFrame, rerender, unmount } = render(
      <ActionHarness
        fetch={warmFetch}
        cacheKey="home:patches.test:50051:warm"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('ids:warm-1,warm-2'));
    expect(lastFrame()).toContain('hasMore:true');
    expect(warmFetch).toHaveBeenCalledOnce();

    // Switch to an uncached view, load page 1, and leave a `loadMore()` in flight.
    const coldMoreDeferred = deferred<PostPage>();
    const coldFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockResolvedValueOnce({
        posts: [makePost({ id: 'cold-1' })],
        page: makePageInfo({ nextCursor: 'cold-c1', hasMore: true }),
      })
      .mockReturnValueOnce(coldMoreDeferred.promise);
    rerender(
      <ActionHarness
        fetch={coldFetch}
        cacheKey="home:patches.test:50051:cold"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('ids:cold-1'));

    controls?.loadMore();
    await vi.waitFor(() => expect(lastFrame()).toContain('loadingMore:true'));

    // Switching back to the already-warm key must clear `loadingMore`, hydrate the warm
    // items immediately without issuing a second network call, and ignore the late cold response.
    rerender(
      <ActionHarness
        fetch={warmFetch}
        cacheKey="home:patches.test:50051:warm"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(lastFrame()).toContain('ids:warm-1,warm-2'));
    expect(lastFrame()).toContain('loading:false');
    expect(lastFrame()).toContain('loadingMore:false');
    expect(lastFrame()).toContain('refreshing:false');
    expect(lastFrame()).toContain('hasMore:true');
    expect(lastFrame()).toContain('error:none');
    expect(warmFetch).toHaveBeenCalledOnce();

    coldMoreDeferred.resolve({
      posts: [makePost({ id: 'stale-cold-2' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lastFrame()).toContain('ids:warm-1,warm-2');
    unmount();

    // Also cover a fresh mount with `loading:true` switching to a warm cacheKey mid-flight.
    const pendingInitial = deferred<PostPage>();
    const pendingFetch = vi
      .fn<(cursor: string) => Promise<PostPage>>()
      .mockReturnValue(pendingInitial.promise);
    const second = render(
      <ActionHarness
        fetch={pendingFetch}
        cacheKey="home:patches.test:50051:cold-initial"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(pendingFetch).toHaveBeenCalledOnce());
    expect(second.lastFrame()).toContain('loading:true');

    second.rerender(
      <ActionHarness
        fetch={warmFetch}
        cacheKey="home:patches.test:50051:warm"
        onControls={onControls}
      />,
    );
    await vi.waitFor(() => expect(second.lastFrame()).toContain('ids:warm-1,warm-2'));
    expect(second.lastFrame()).toContain('loading:false');
    expect(second.lastFrame()).toContain('refreshing:false');
    expect(second.lastFrame()).toContain('loadingMore:false');
    expect(warmFetch).toHaveBeenCalledOnce();

    pendingInitial.resolve({
      posts: [makePost({ id: 'stale-initial' })],
      page: makePageInfo({ nextCursor: '', hasMore: false }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(second.lastFrame()).toContain('ids:warm-1,warm-2');
    second.unmount();
  });
});
