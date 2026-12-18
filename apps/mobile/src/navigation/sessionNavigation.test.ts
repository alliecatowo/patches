import { describe, expect, it } from 'vitest';

import {
  initialSessionNavigation,
  isCurrentSessionActor,
  sessionNavigationReducer,
} from './sessionNavigation.js';

describe('account-scoped mobile navigation', () => {
  it('resets page, tab, and compose target when signing out', () => {
    const composing = sessionNavigationReducer(initialSessionNavigation('actor-a'), {
      type: 'openCompose',
      actorId: 'actor-a',
      target: { kind: 'edit', editing: { id: 'post-a', body: 'private draft seed' } },
    });
    const onPage = sessionNavigationReducer(composing, {
      type: 'openPage',
      actorId: 'actor-a',
      handle: 'someone',
    });

    expect(sessionNavigationReducer(onPage, { type: 'sessionChanged', actorId: null })).toEqual(
      initialSessionNavigation(null),
    );
  });

  it('does not carry one actor’s page or compose target into another actor session', () => {
    const prior = {
      ...initialSessionNavigation('actor-a'),
      tab: 'compose' as const,
      composeTarget: { kind: 'reply' as const, replyTo: { id: 'post-a' } },
      pageHandle: 'alice',
    };

    expect(sessionNavigationReducer(prior, { type: 'sessionChanged', actorId: 'actor-b' })).toEqual(
      initialSessionNavigation('actor-b'),
    );
  });

  it('preserves navigation for refreshes that retain the same actor identity', () => {
    const state = {
      ...initialSessionNavigation('actor-a'),
      tab: 'notifications' as const,
    };

    expect(sessionNavigationReducer(state, { type: 'sessionChanged', actorId: 'actor-a' })).toBe(
      state,
    );
  });

  it('applies a navigation action to the new actor’s clean state if identity changed first', () => {
    const prior = {
      ...initialSessionNavigation('actor-a'),
      pageHandle: 'alice',
    };

    expect(
      sessionNavigationReducer(prior, {
        type: 'openCompose',
        actorId: 'actor-b',
        target: { kind: 'post' },
      }),
    ).toEqual({
      ...initialSessionNavigation('actor-b'),
      tab: 'compose',
      composeTarget: { kind: 'post' },
    });
  });

  it('rejects a callback retained from the previous actor after a switch', () => {
    expect(isCurrentSessionActor('actor-a', 'actor-b')).toBe(false);
    expect(isCurrentSessionActor('actor-b', 'actor-b')).toBe(true);
    expect(isCurrentSessionActor('actor-a', null)).toBe(false);
  });
});
