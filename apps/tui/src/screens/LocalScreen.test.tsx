import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { clearListCache } from '../hooks/usePaginatedPosts.js';
import { makeActor, makePageInfo, makePost } from '../test/wire-fixtures.js';
import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { LocalScreen } from './LocalScreen.js';

function hasColorSgr(frame: string): boolean {
  let index = 0;
  while (index < frame.length) {
    if (frame.codePointAt(index) === 0x1b && frame[index + 1] === '[') {
      let scan = index + 2;
      while (
        scan < frame.length &&
        (frame[scan] === ';' || (frame[scan]! >= '0' && frame[scan]! <= '9'))
      ) {
        scan += 1;
      }
      if (frame[scan] === 'm') {
        const params = frame
          .slice(index + 2, scan)
          .split(';')
          .filter((part) => part !== '')
          .map(Number);
        for (const code of params) {
          if (
            (code >= 30 && code <= 37) ||
            (code >= 40 && code <= 47) ||
            (code >= 90 && code <= 97) ||
            (code >= 100 && code <= 107) ||
            code === 38 ||
            code === 48
          ) {
            return true;
          }
        }
        index = scan + 1;
        continue;
      }
    }
    index += 1;
  }
  return false;
}

describe('LocalScreen', () => {
  beforeEach(() => {
    clearListCache();
  });

  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
    clearListCache();
  });

  it('shows error title, hint, and retry guidance instead of "No local posts yet." when offline, shows Retrying… on R, and recovers', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    let resolveRetry:
      | ((value: {
          posts: ReturnType<typeof makePost>[];
          page: ReturnType<typeof makePageInfo>;
        }) => void)
      | undefined;
    const listLocalFeed = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 14 }))
      .mockImplementationOnce(
        () =>
          new Promise<{
            posts: ReturnType<typeof makePost>[];
            page: ReturnType<typeof makePageInfo>;
          }>((resolve) => {
            resolveRetry = resolve;
          }),
      );
    const api = { target: '127.0.0.1:59999', listLocalFeed } as unknown as PatchesApi;

    const { lastFrame, stdin } = render(<LocalScreen api={api} isActive actions={{}} />);

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain("Can't reach the Patches server at 127.0.0.1:59999.");
      expect(frame).toContain('Check that it is running');
      expect(frame).toContain('Press R to retry or q to quit.');
      expect(frame).not.toContain('No local posts yet.');
      expect(hasColorSgr(frame)).toBe(false);
    });

    stdin.write('R');
    await vi.waitFor(() => {
      expect(lastFrame() ?? '').toContain('Retrying…');
    });

    resolveRetry?.({
      posts: [
        makePost({
          id: 'post-recovered',
          author: makeActor({ id: 'a1', handle: 'synth_alice' }),
          body: 'Recovered local post.',
        }),
      ],
      page: makePageInfo({ hasMore: false }),
    });

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recovered local post.');
      expect(hasColorSgr(frame)).toBe(false);
    });
    expect(listLocalFeed).toHaveBeenCalledTimes(2);
  });

  it('still shows "No local posts yet." when the server returns an empty feed without error', async () => {
    const api = {
      target: '127.0.0.1:59998',
      listLocalFeed: vi.fn().mockResolvedValue({
        posts: [],
        page: makePageInfo({ hasMore: false }),
      }),
    } as unknown as PatchesApi;

    const { lastFrame } = render(<LocalScreen api={api} isActive actions={{}} />);

    await vi.waitFor(() => {
      expect(lastFrame() ?? '').toContain('No local posts yet.');
    });
  });
});
