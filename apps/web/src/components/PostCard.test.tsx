import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { Post } from '@patches/proto/es';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { clearActorSession, setActorSession } from '../api/session.js';

import { PostCard } from './PostCard.js';

function renderPostCard(post: Post, focused = false): ReturnType<typeof render> {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<PostCard post={post} focused={focused} />} />
          <Route path="/p/:id" element={<div>Thread Page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(tree);
}

describe('PostCard', () => {
  afterEach(() => clearActorSession());

  const mockPost: Post = {
    $typeName: 'patches.v1.Post',
    id: 'post-123',
    body: 'Hello world from test',
    author: {
      $typeName: 'patches.v1.Actor',
      id: 'actor-allie',
      handle: 'allie',
      displayName: 'Allie',
      pinnedPostIds: [],
    },
    createdAt: timestampFromDate(new Date()),
    media: [],
    repostedBy: [],
    repostedByTotal: 0,
    tags: [],
    mentions: [],
    labels: [],
    deleted: false,
    contentWarning: '',
  } as unknown as Post;

  it('renders post body and author', () => {
    renderPostCard(mockPost);
    expect(screen.getByText('Hello world from test')).toBeInTheDocument();
    expect(screen.getByText('Allie')).toBeInTheDocument();
  });

  it('renders quote post button with aria-label', () => {
    renderPostCard(mockPost);
    expect(screen.getByRole('link', { name: 'Quote post' })).toBeInTheDocument();
  });

  it('renders filled bookmark icon when post is bookmarked and outlined when not', () => {
    const unbookmarkedPost = {
      ...mockPost,
      viewerState: { bookmarked: false, liked: false, reposted: false },
    } as unknown as Post;
    const { unmount } = renderPostCard(unbookmarkedPost);
    const bookmarkBtn = screen.getByRole('button', { name: 'Bookmark' });
    const svgUnbookmarked = bookmarkBtn.querySelector('svg');
    expect(svgUnbookmarked).toHaveAttribute('fill', 'none');
    unmount();

    const bookmarkedPost = {
      ...mockPost,
      viewerState: { bookmarked: true, liked: false, reposted: false },
    } as unknown as Post;
    renderPostCard(bookmarkedPost);
    const removeBookmarkBtn = screen.getByRole('button', { name: 'Remove bookmark' });
    const svgBookmarked = removeBookmarkBtn.querySelector('svg');
    expect(svgBookmarked).toHaveAttribute('fill', 'currentColor');
  });

  it('navigates to thread when card is clicked', () => {
    renderPostCard(mockPost);
    const card = screen.getByRole('article', { name: /Post by @allie/ });
    fireEvent.click(card);
    expect(screen.getByText('Thread Page')).toBeInTheDocument();
  });

  it('updates aria-expanded attribute when options menu is toggled', () => {
    // The menu is only offered to signed-in viewers (an empty one is useless to guests).
    setActorSession({ id: 'actor-viewer', handle: 'viewer' } as never);
    renderPostCard(mockPost);
    const optionsBtn = screen.getByRole('button', { name: 'More options' });
    expect(optionsBtn).toHaveAttribute('aria-haspopup', 'menu');
    expect(optionsBtn).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(optionsBtn);
    expect(optionsBtn).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(optionsBtn);
    expect(optionsBtn).toHaveAttribute('aria-expanded', 'false');
  });

  it('applies the author nameplate colour and glyph to the display name (B-129)', () => {
    const nameplated = {
      ...mockPost,
      author: {
        ...mockPost.author,
        nameplate: {
          $typeName: 'patches.v1.Nameplate',
          nameColor: '#FF69B4',
          glyph: '✿',
          badges: [],
          avatarFrame: '',
          statusLine: '',
          profileBorder: '',
        },
      },
    } as unknown as Post;
    renderPostCard(nameplated);

    // The display name's colour lives on the CosmeticText span wrapping it inside the
    // profile link, and the glyph rides along (aria-hidden — decorative).
    const displayName = screen.getByText('Allie');
    expect(displayName.closest('a')).not.toBeNull();
    expect(displayName).toHaveStyle({ color: '#FF69B4' });
    // Twice: once beside the display name, once on the @handle Nameplate.
    expect(screen.getAllByText('✿')).toHaveLength(2);
  });

  it('leaves the display name untouched when the author has no nameplate', () => {
    renderPostCard(mockPost);
    const displayName = screen.getByText('Allie');
    expect(displayName.closest('a')).not.toBeNull();
    // No inline colour — the plain stylesheet value applies.
    expect(displayName).not.toHaveStyle({ color: '#FF69B4' });
  });

  // B-180: spec §163's canonical `@handle@domain` identity for a remote reposter/quoted
  // author, now that B-179 put `Actor.home_server`/`Post.origin_server` on the wire —
  // mirrors `apps/tui/src/components/PostRow.tsx`'s remote-origin handling.
  describe('remote origin attribution (B-180)', () => {
    it('renders a remote reposter as plain @handle@home_server, undecorated', () => {
      const reposted = {
        ...mockPost,
        repostedByTotal: 1,
        repostedBy: [
          {
            $typeName: 'patches.v1.Actor',
            id: 'actor-remote',
            handle: 'nomad',
            homeServer: 'other.example',
            displayName: 'Nomad',
            pinnedPostIds: [],
          },
        ],
      } as unknown as Post;
      renderPostCard(reposted);
      expect(screen.getByText('@nomad@other.example')).toBeInTheDocument();
    });

    it('renders a local reposter (empty home_server) with no domain suffix', () => {
      const reposted = {
        ...mockPost,
        repostedByTotal: 1,
        repostedBy: [
          {
            $typeName: 'patches.v1.Actor',
            id: 'actor-local',
            handle: 'sam',
            homeServer: '',
            displayName: 'Sam',
            pinnedPostIds: [],
          },
        ],
      } as unknown as Post;
      renderPostCard(reposted);
      expect(screen.getByText('@sam')).toBeInTheDocument();
      expect(screen.queryByText(/@sam@/)).not.toBeInTheDocument();
    });

    it('renders a one-level remote quote embed as plain @handle@home_server', () => {
      const quoting = {
        ...mockPost,
        quotedPost: {
          $typeName: 'patches.v1.Post',
          id: 'quoted-1',
          body: 'A quoted remote post',
          originServer: 'other.example',
          author: {
            $typeName: 'patches.v1.Actor',
            id: 'actor-remote-2',
            handle: 'traveler',
            homeServer: 'other.example',
            displayName: 'Traveler',
            pinnedPostIds: [],
          },
          media: [],
          repostedBy: [],
          repostedByTotal: 0,
          tags: [],
          mentions: [],
          labels: [],
          deleted: false,
          contentWarning: '',
        },
      } as unknown as Post;
      renderPostCard(quoting);
      expect(screen.getByText('A quoted remote post')).toBeInTheDocument();
      expect(screen.getByText('@traveler@other.example')).toBeInTheDocument();
    });

    it('renders a one-level local quote embed with no domain suffix', () => {
      const quoting = {
        ...mockPost,
        quotedPost: {
          $typeName: 'patches.v1.Post',
          id: 'quoted-2',
          body: 'A quoted local post',
          originServer: '',
          author: {
            $typeName: 'patches.v1.Actor',
            id: 'actor-local-2',
            handle: 'homebody',
            homeServer: '',
            displayName: 'Homebody',
            pinnedPostIds: [],
          },
          media: [],
          repostedBy: [],
          repostedByTotal: 0,
          tags: [],
          mentions: [],
          labels: [],
          deleted: false,
          contentWarning: '',
        },
      } as unknown as Post;
      renderPostCard(quoting);
      expect(screen.getByText('A quoted local post')).toBeInTheDocument();
      expect(screen.getByText('@homebody')).toBeInTheDocument();
    });
  });

  describe('more-options menu', () => {
    it('lets a signed-in viewer open the report form from someone else’s post', () => {
      setActorSession({ id: 'actor-viewer', handle: 'viewer' } as never);
      renderPostCard(mockPost);

      fireEvent.click(screen.getByRole('button', { name: /more options/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Report post' }));

      // Regression: the dropdown used to close on this click and unmount the form.
      expect(screen.getByRole('form', { name: /report post/i })).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Report details'), { target: { value: 'spam' } });
      expect(screen.getByRole('form', { name: /report post/i })).toBeInTheDocument();
    });

    it('does not offer an empty options menu to signed-out viewers', () => {
      renderPostCard(mockPost);
      expect(screen.queryByRole('button', { name: /more options/i })).not.toBeInTheDocument();
    });
  });
});
