import { useState } from 'react';

/**
 * Idempotency key for a create call that the viewer may retry (#718).
 *
 * `CreatePost` is idempotent on `(author, clientRequestId)` (spec §45): the server returns
 * the original post for a repeated key and does NOT compare payloads. So:
 * - an unchanged retry (e.g. after the response was lost) must reuse the key, or a post
 *   the server already accepted is created a second time;
 * - a changed submission must get a fresh key, or the server would silently hand back the
 *   earlier post instead of creating the edited one;
 * - once the server has confirmed a post, the next submission is a new one — `release()`.
 *
 * `fingerprint` is any string that is equal exactly when the request payload is equal
 * (callers pass the serialized request minus the key itself).
 */
export class RetryRequestKey {
  private current: { fingerprint: string; key: string } | undefined;
  private readonly newKey: () => string;

  constructor(newKey: () => string = () => crypto.randomUUID()) {
    this.newKey = newKey;
  }

  keyFor(fingerprint: string): string {
    if (this.current?.fingerprint === fingerprint) return this.current.key;
    const key = this.newKey();
    this.current = { fingerprint, key };
    return key;
  }

  release(): void {
    this.current = undefined;
  }
}

/** One `RetryRequestKey` per mounted composer — stable across renders. */
export function useRetryRequestKey(): RetryRequestKey {
  const [holder] = useState(() => new RetryRequestKey());
  return holder;
}
