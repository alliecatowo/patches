import type { ComposeTarget } from '../screens/ComposeScreen.js';

export type SessionTab = 'home' | 'compose' | 'notifications';

export interface SessionNavigationState {
  /** Identity whose account-scoped navigation this state belongs to. */
  actorId: string | null;
  tab: SessionTab;
  composeTarget: ComposeTarget;
  pageHandle: string | null;
}

export type SessionNavigationAction =
  | { type: 'sessionChanged'; actorId: string | null }
  | { type: 'setTab'; actorId: string; tab: SessionTab }
  | { type: 'openCompose'; actorId: string; target: ComposeTarget }
  | { type: 'closeCompose'; actorId: string }
  | { type: 'openPage'; actorId: string; handle: string }
  | { type: 'closePage'; actorId: string };

export function initialSessionNavigation(actorId: string | null): SessionNavigationState {
  return {
    actorId,
    tab: 'home',
    composeTarget: { kind: 'post' },
    pageHandle: null,
  };
}

/** Reject an event callback retained by a screen from a previous signed-in actor. */
export function isCurrentSessionActor(
  actionActorId: string,
  currentActorId: string | null,
): boolean {
  return actionActorId === currentActorId;
}

/**
 * Keep navigation and compose targets scoped to the signed-in actor. Actions carry the
 * actor id too, so an event racing a session change starts from that actor's clean state.
 */
export function sessionNavigationReducer(
  state: SessionNavigationState,
  action: SessionNavigationAction,
): SessionNavigationState {
  if (action.type === 'sessionChanged') {
    return state.actorId === action.actorId ? state : initialSessionNavigation(action.actorId);
  }

  const current =
    state.actorId === action.actorId ? state : initialSessionNavigation(action.actorId);

  switch (action.type) {
    case 'setTab':
      return { ...current, tab: action.tab };
    case 'openCompose':
      return { ...current, tab: 'compose', composeTarget: action.target };
    case 'closeCompose':
      return { ...current, tab: 'home', composeTarget: { kind: 'post' } };
    case 'openPage':
      return { ...current, pageHandle: action.handle };
    case 'closePage':
      return { ...current, pageHandle: null };
  }
}
