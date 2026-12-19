import { Code, ConnectError } from '@connectrpc/connect';
import { fromDate } from '../api/wire/time.js';
import type { Actor, Post, Tag } from '../api/wire/types.js';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { ContentSizeProvider } from '../app/layout.js';
import { MemoryRecentQueriesStore } from '../search/recent-queries.js';
import { getActiveThemeDefinition, setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { stripSgr } from '../../test/ansi.js';
import { SearchScreen } from './SearchScreen.js';
import { makeActor, makePost, makeTag } from '../test/wire-fixtures.js';

const KEY = {
  enter: '\r',
  tab: '\t',
  up: '\x1b[A',
  down: '\x1b[B',
  escape: '\x1b',
  backspace: '\x7f',
} as const;

const ESCAPE_CODE = 0x1b;

/** Returns every SGR sequence in `frame` that sets a foreground or background colour. */
function findColorSgr(frame: string): string[] {
  const matches: string[] = [];
  let index = 0;
  while (index < frame.length) {
    if (frame.codePointAt(index) !== ESCAPE_CODE || frame[index + 1] !== '[') {
      index += 1;
      continue;
    }
    let scan = index + 2;
    while (
      scan < frame.length &&
      (frame[scan] === ';' || ((frame[scan] ?? '') >= '0' && (frame[scan] ?? '') <= '9'))
    ) {
      scan += 1;
    }
    if (frame[scan] === 'm') {
      const params = frame.slice(index + 2, scan).split(';');
      const isColor = params.some((raw) => {
        if (raw === '') return false;
        const code = Number(raw);
        return (
          (code >= 30 && code <= 38) ||
          (code >= 40 && code <= 48) ||
          (code >= 90 && code <= 97) ||
          (code >= 100 && code <= 107)
        );
      });
      if (isColor) matches.push(frame.slice(index, scan + 1));
      index = scan + 1;
      continue;
    }
    index += 1;
  }
  return matches;
}

function actor(id: string, handle: string): Actor {
  return makeActor({ id, handle });
}

function tag(id: string, name: string): Tag {
  return makeTag({ id, name, displayName: name });
}

function post(body: string, id = 'post-1'): Post {
  return makePost({ id, author: actor('actor-1', 'alice'), body, rootPostId: id });
}

function buildApi(overrides: Partial<PatchesApi> = {}): PatchesApi {
  return {
    target: 'patches.test:50051',
    searchActors: vi.fn().mockResolvedValue({ actors: [], page: undefined }),
    searchPosts: vi.fn().mockResolvedValue({ posts: [], page: undefined }),
    searchTags: vi.fn().mockResolvedValue({ tags: [], page: undefined }),
    resolveActor: vi.fn().mockResolvedValue({ actor: undefined }),
    ...overrides,
  } as unknown as PatchesApi;
}

/** Frames carry SGR colour (see `vitest.config.ts`), so match on characters. */
async function waitForFrame(lastFrame: () => string | undefined, text: string): Promise<string> {
  const deadline = Date.now() + 2_000;
  let frame = stripSgr(lastFrame() ?? '');
  while (!frame.includes(text)) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${text}. Last frame:\n${frame}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    frame = stripSgr(lastFrame() ?? '');
  }
  return frame;
}

function type(stdin: { write: (data: string) => void }, text: string): void {
  for (const char of text) stdin.write(char);
}

describe('SearchScreen', () => {
  const initialTheme = getActiveThemeDefinition();

  afterEach(() => {
    setActiveTheme(initialTheme);
  });

  it('defaults to people mode and searches actors on Enter', async () => {
    const searchActors = vi
      .fn()
      .mockResolvedValue({ actors: [actor('a1', 'alice')], page: undefined });
    const api = buildApi({ searchActors });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    type(stdin, 'alice');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '@alice');
    expect(searchActors).toHaveBeenCalledWith({ query: 'alice', cursor: '', limit: 20 });
  });

  it('switches mode with Tab, cycling people -> posts -> tags -> people', async () => {
    const api = buildApi();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    await waitForFrame(lastFrame, '[people]');
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[posts]');
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[tags]');
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[people]');
  });

  it('switches mode with 1/2/3 while the query field is empty', async () => {
    const api = buildApi();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    await waitForFrame(lastFrame, '[people]');
    stdin.write('2');
    await waitForFrame(lastFrame, '[posts]');
    stdin.write('3');
    await waitForFrame(lastFrame, '[tags]');
    stdin.write('1');
    await waitForFrame(lastFrame, '[people]');
  });

  it('treats a digit as ordinary text once the query field is non-empty', async () => {
    const api = buildApi();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    type(stdin, 'since:2026-01-15');
    const frame = await waitForFrame(lastFrame, 'since:2026-01-15');
    expect(frame).toContain('[people]');
  });

  it('parses since:/from:/#tag out of a posts query, applies from: server-side and shows a filtered-locally note for since:/#tag', async () => {
    const inSince = post('tagged post about #patches', 'p1');
    const outSince = post('another #patches post', 'p2');
    const searchPosts = vi.fn().mockResolvedValue({
      posts: [inSince, outSince],
      page: { nextCursor: '', hasMore: false },
    });
    const api = buildApi({ searchPosts });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    stdin.write(KEY.tab); // -> posts
    await waitForFrame(lastFrame, '[posts]');
    type(stdin, 'rust since:2026-01-01 from:@alice #patches');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'filtered locally');
    expect(searchPosts).toHaveBeenCalledWith(
      {
        query: 'rust',
        cursor: '',
        limit: 20,
        authorHandle: 'alice',
        includeReplies: true,
      },
      undefined,
    );
  });

  it('never sends a sort/order field — SearchPostsRequest has no such field to send', async () => {
    const api = buildApi({
      searchPosts: vi.fn().mockResolvedValue({ posts: [], page: undefined }),
    });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[posts]');
    type(stdin, 'rust');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'No posts matched.');
    const sent = (api.searchPosts as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(Object.keys(sent)).not.toContain('sort');
    expect(Object.keys(sent)).not.toContain('order');
  });

  it('searches tags in tags mode and opens the selected tag on Enter', async () => {
    const onOpenTag = vi.fn();
    const api = buildApi({
      searchTags: vi.fn().mockResolvedValue({ tags: [tag('t1', 'patches')], page: undefined }),
    });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onOpenTag={onOpenTag}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    stdin.write(KEY.tab);
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[tags]');
    type(stdin, 'patches');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '#patches');
    stdin.write(KEY.enter);
    expect(onOpenTag).toHaveBeenCalledWith(tag('t1', 'patches'));
  });

  it('recalls the last 20 queries with Up and steps back out with Down', async () => {
    const store = new MemoryRecentQueriesStore(['second search', 'first search']);
    const api = buildApi();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={store}
      />,
    );
    await waitForFrame(lastFrame, 'recalls your last search');
    stdin.write(KEY.up);
    await waitForFrame(lastFrame, 'second search');
    stdin.write(KEY.up);
    await waitForFrame(lastFrame, 'first search');
    stdin.write(KEY.down);
    await waitForFrame(lastFrame, 'second search');
  });

  it('records a run query so it is recallable afterward', async () => {
    const store = new MemoryRecentQueriesStore([]);
    const api = buildApi({
      searchActors: vi.fn().mockResolvedValue({ actors: [actor('a1', 'alice')], page: undefined }),
    });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={store}
      />,
    );
    type(stdin, 'alice');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '@alice');
    expect(await store.load()).toEqual(['alice']);
  });

  it('Esc leaves the screen without picking anyone', async () => {
    const onCancel = vi.fn();
    const api = buildApi();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={onCancel}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );
    // A fresh mount's `useInput` subscribes on a later effect tick, not the mount
    // commit itself — wait for the first frame before sending Esc, or the keypress
    // lands in that gap and is dropped rather than delayed.
    await waitForFrame(lastFrame, '[people]');
    stdin.write(KEY.escape);
    // A solo Escape needs a short window to distinguish from the start of a
    // multi-byte escape sequence before Ink's keypress decoder fires `key.escape`.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onCancel).toHaveBeenCalled();
  });

  it('brackets only the active mode tab and renders non-color row cursors under mono theme', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const searchActors = vi.fn().mockResolvedValue({
      actors: [actor('a1', 'alice'), actor('a2', 'albert')],
      page: undefined,
    });
    const api = buildApi({ searchActors });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );

    const initial = await waitForFrame(lastFrame, '[people] posts tags');
    expect(initial).not.toContain('[posts]');
    expect(initial).not.toContain('[tags]');
    expect(findColorSgr(lastFrame() ?? '')).toEqual([]);

    type(stdin, 'al');
    stdin.write(KEY.enter);
    const resultsFrame = await waitForFrame(lastFrame, '› @alice');
    expect(resultsFrame).toContain('  @albert');
    // Focus left the query field and moved into the results list.
    expect(resultsFrame).not.toContain('query al█');
    expect(findColorSgr(lastFrame() ?? '')).toEqual([]);

    stdin.write('j');
    const movedFrame = await waitForFrame(lastFrame, '› @albert');
    expect(movedFrame).toContain('  @alice');
    expect(findColorSgr(lastFrame() ?? '')).toEqual([]);
  });

  it('returns to query editing on Backspace after people and tags results', async () => {
    const searchActors = vi.fn().mockImplementation(({ query }: { query: string }) => {
      if (query === 'albert') {
        return Promise.resolve({ actors: [actor('a2', 'albert')], page: undefined });
      }
      return Promise.resolve({
        actors: [actor('a1', 'alice'), actor('a2', 'albert')],
        page: undefined,
      });
    });
    const searchTags = vi.fn().mockImplementation(({ query }: { query: string }) => {
      if (query === 'paving') {
        return Promise.resolve({ tags: [tag('t2', 'paving')], page: undefined });
      }
      return Promise.resolve({
        tags: [tag('t1', 'patches'), tag('t2', 'paving')],
        page: undefined,
      });
    });
    const api = buildApi({ searchActors, searchTags });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );

    type(stdin, 'al');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '› @alice');

    // Backspace exits result focus, deletes one char, and allows immediate burst typing.
    stdin.write(KEY.backspace);
    type(stdin, 'lbert');
    await waitForFrame(lastFrame, 'query albert█');
    stdin.write(KEY.enter);
    const refinedPeople = await waitForFrame(lastFrame, '› @albert');
    expect(refinedPeople).not.toContain('@alice');

    // Same Backspace recovery + cursor movement in tags mode.
    stdin.write(KEY.tab);
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, 'people posts [tags]');
    for (let index = 0; index < 6; index += 1) stdin.write(KEY.backspace);
    type(stdin, 'pa');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '› #patches');
    stdin.write('j');
    await waitForFrame(lastFrame, '› #paving');

    stdin.write(KEY.backspace);
    type(stdin, 'aving');
    await waitForFrame(lastFrame, 'query paving█');
    stdin.write(KEY.enter);
    const refinedTags = await waitForFrame(lastFrame, '› #paving');
    expect(refinedTags).not.toContain('#patches');
  });

  it('allows direct editing and retrying when posts search returns zero matches', async () => {
    const searchPosts = vi
      .fn()
      .mockResolvedValueOnce({ posts: [], page: { nextCursor: '', hasMore: false } })
      .mockResolvedValueOnce({
        posts: [post('matching post', 'p1')],
        page: { nextCursor: '', hasMore: false },
      });
    const api = buildApi({ searchPosts });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );

    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, 'people [posts] tags');
    type(stdin, 'nomatch');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'No posts matched.');

    // No rows to navigate: typing edits directly without needing Backspace first.
    stdin.write('x');
    await waitForFrame(lastFrame, 'query nomatchx█');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'matching post');
    expect(searchPosts).toHaveBeenCalledTimes(2);
  });

  it('allows Esc and Tab while a search is loading and ignores stale responses', async () => {
    let resolveSlow!: (value: { actors: Actor[]; page: undefined }) => void;
    const slowPromise = new Promise<{ actors: Actor[]; page: undefined }>((resolve) => {
      resolveSlow = resolve;
    });
    const api = buildApi({ searchActors: vi.fn().mockReturnValue(slowPromise) });
    const onCancel = vi.fn();
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={onCancel}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );

    type(stdin, 'slow');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'Searching');

    // Tab cancels the in-flight people search and switches to posts cleanly.
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, 'people [posts] tags');
    resolveSlow({ actors: [actor('a1', 'stale')], page: undefined });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stripSgr(lastFrame() ?? '')).not.toContain('@stale');

    // Start a second slow search in people mode and cancel it immediately with Esc.
    let resolveSecond!: (value: { actors: Actor[]; page: undefined }) => void;
    const secondPromise = new Promise<{ actors: Actor[]; page: undefined }>((resolve) => {
      resolveSecond = resolve;
    });
    (api.searchActors as ReturnType<typeof vi.fn>).mockReturnValueOnce(secondPromise);
    stdin.write(KEY.tab);
    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, '[people] posts tags');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'Searching');

    stdin.write(KEY.escape);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onCancel).toHaveBeenCalledOnce();
    resolveSecond({ actors: [actor('a2', 'after-cancel')], page: undefined });
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it('shows error hint on RPC failure, clears error on edit, and recovers on retry', async () => {
    const searchActors = vi
      .fn()
      .mockRejectedValueOnce(new ConnectError('offline', Code.Unavailable))
      .mockResolvedValueOnce({ actors: [actor('a1', 'alice')], page: undefined });
    const api = buildApi({ searchActors });
    const { lastFrame, stdin } = render(
      <SearchScreen
        api={api}
        isActive
        onOpenActor={vi.fn()}
        onCancel={vi.fn()}
        recentQueriesStore={new MemoryRecentQueriesStore()}
      />,
    );

    type(stdin, 'boom');
    stdin.write(KEY.enter);
    const errFrame = await waitForFrame(lastFrame, "Can't reach the Patches server");
    expect(errFrame).toContain('Check that it is running');
    expect(errFrame).toContain('Enter retry');

    stdin.write(KEY.backspace);
    const editedFrame = await waitForFrame(lastFrame, 'query boo█');
    expect(editedFrame).not.toContain("Can't reach the Patches server");

    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, '› @alice');
  });

  it('keeps filtered post results and footer within a narrow 60x20 content region (58x14)', async () => {
    const recent = fromDate(new Date('2026-06-01T00:00:00Z'));
    const searchPosts = vi.fn().mockResolvedValue({
      posts: [
        makePost({
          id: 'p1',
          author: actor('actor-1', 'alice'),
          body: 'first rust post about #patches',
          rootPostId: 'p1',
          createdAt: recent,
        }),
        makePost({
          id: 'p2',
          author: actor('actor-1', 'alice'),
          body: 'second rust post about #patches',
          rootPostId: 'p2',
          createdAt: recent,
        }),
        makePost({
          id: 'p3',
          author: actor('actor-1', 'alice'),
          body: 'third rust post about #patches',
          rootPostId: 'p3',
          createdAt: recent,
        }),
      ],
      page: { nextCursor: '', hasMore: false },
    });
    const api = buildApi({ searchPosts });
    const { lastFrame, stdin } = render(
      <Box width={58} flexDirection="column">
        <ContentSizeProvider size={{ rows: 14, columns: 58 }}>
          <SearchScreen
            api={api}
            isActive
            onOpenActor={vi.fn()}
            onCancel={vi.fn()}
            recentQueriesStore={new MemoryRecentQueriesStore()}
          />
        </ContentSizeProvider>
      </Box>,
    );

    stdin.write(KEY.tab);
    await waitForFrame(lastFrame, 'people [posts] tags');
    type(stdin, 'rust since:2026-01-01 from:@alice #patches');
    stdin.write(KEY.enter);
    const frame = await waitForFrame(lastFrame, 'Backspace edit');
    const lines = frame.split('\n');
    expect(lines.length).toBeLessThanOrEqual(14);
    expect(frame).toContain('Filters:');
    expect(frame).toContain('Enter thread');
    expect(frame).toContain('Backspace edit');
    expect(frame).toContain('Esc');
  });
});
