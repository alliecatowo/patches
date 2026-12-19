/**
 * Display labels for E2EE message rows (issue #330). The receive pipelines label a peer
 * `@<actor id>` — the only identity an envelope carries — and persist rows that way, so the
 * conversation's members are resolved at render time: stored records need no migration and
 * a later handle change shows up without rewriting them.
 */
export interface LabelledMember {
  readonly actor?:
    | { readonly id: string; readonly handle: string; readonly displayName: string }
    | null
    | undefined;
}

/** Shown, with the tail of the id, for a sender no member of the conversation resolves. */
export const UNKNOWN_PEER_LABEL = 'unknown account';

/**
 * `Display name (@handle)`, or `@handle` without a display name. The handle always rides
 * along, so a display name such as "you" cannot pass as someone else. Labels that are not
 * `@<id>` (the viewer's own `you`) pass through unchanged. Callers rendering to a terminal
 * must still sanitize the result.
 */
export function resolvePeerLabel(label: string, members: readonly LabelledMember[]): string {
  if (!label.startsWith('@')) return label;
  const id = label.slice(1);
  // Members not loaded yet (or the fetch failed): that is not an unknown account.
  if (members.length === 0) return `peer ${id.slice(-8)}`;
  const actor = members.find((member) => member.actor?.id === id)?.actor;
  if (actor === null || actor === undefined || actor.handle === '') {
    // The id's tail keeps two unresolved senders apart (its head is a shared timestamp).
    return `${UNKNOWN_PEER_LABEL} ${id.slice(-8)}`;
  }
  return actor.displayName === '' ? `@${actor.handle}` : `${actor.displayName} (@${actor.handle})`;
}
