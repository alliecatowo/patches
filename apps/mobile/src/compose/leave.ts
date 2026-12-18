import { createComposeDraftState, type ComposeDraftState } from './draft.js';

export function hasUnsentChanges(state: ComposeDraftState): boolean {
  const initial = createComposeDraftState(state.target);
  const { draft } = state;
  return (
    draft.body !== initial.draft.body ||
    state.cwEnabled !== initial.cwEnabled ||
    draft.contentWarning !== initial.draft.contentWarning ||
    draft.mediaIds.length !== initial.draft.mediaIds.length ||
    draft.mediaIds.some((id, i) => id !== initial.draft.mediaIds[i])
  );
}

/** The screen installs a fresh token on every edit. A stale alert must never
 * discard a different draft, including after changing accounts. */
export function requestLeave(
  pending: { readonly current: object | null },
  confirm: (discard: () => void) => void,
  leave: () => void,
): void {
  const token = pending.current;
  if (token === null) {
    leave();
    return;
  }
  confirm(() => {
    if (token === pending.current) leave();
  });
}
