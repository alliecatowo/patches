import type { Actor, Session } from '@patches/proto/es';

import { isDefinitiveAuthFailure, isTransientError } from '@patches/client';

import { api, credentialStore, sessionManager, setSessionDeadHandler } from './client.js';

/**
 * The signed-in actor the UI renders from. Deliberately in-memory only (no persistence
 * layer of its own, unlike `apps/web`'s `localStorage`-backed actor cache): the tokens
 * `sessionManager` already persists in `expo-secure-store` are enough to restore a session
 * after a cold start via `restoreSession` below, and an `Actor` is not sensitive the way a
 * token is, but there's no benefit to caching it across restarts either — one authenticated
 * round trip on boot is cheap and always fresh.
 */
export type SessionListener = (actor: Actor | null) => void;

let currentActor: Actor | null = null;
const listeners = new Set<SessionListener>();

function notify(): void {
  for (const listener of listeners) listener(currentActor);
}

export function getCurrentActor(): Actor | null {
  return currentActor;
}

export function subscribeSession(listener: SessionListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setCurrentActor(actor: Actor | null): void {
  currentActor = actor;
  notify();
}

// A definitively dead session (see `client.ts`) must not leave a signed-in-looking UI behind.
setSessionDeadHandler(() => setCurrentActor(null));

/** Persists a `Session` proto (from `Login`) into the token store and updates the actor
 * the UI renders. */
export async function establishSession(session: Session): Promise<void> {
  if (!session.actor) return;
  await sessionManager.setSession({
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
  });
  setCurrentActor(session.actor);
}

export interface SignOutResult {
  /** False when credentials could not be read or the server could not revoke the token. */
  serverRevoked: boolean;
  /** False when SecureStore rejected the local credential deletion. */
  localCleared: boolean;
}

let signOutInFlight: Promise<SignOutResult> | undefined;

/** Revokes the current refresh token when possible, then always clears the local session.
 * Concurrent taps share one operation. Network and SecureStore failures are returned to
 * the caller so the UI can explain which cleanup step needs attention without leaving the
 * app looking signed in. */
export function signOut(): Promise<SignOutResult> {
  if (signOutInFlight !== undefined) return signOutInFlight;

  signOutInFlight = performSignOut().finally(() => {
    signOutInFlight = undefined;
  });
  return signOutInFlight;
}

async function performSignOut(): Promise<SignOutResult> {
  let serverRevoked = true;
  let localCleared = true;

  try {
    const credentials = await credentialStore.load();
    if (credentials !== undefined) {
      // Keep the local exit responsive even if an offline transport never settles. Auth
      // calls default to 15 seconds; sign-out only needs a short best-effort window.
      await api.auth.logout({ refreshToken: credentials.refreshToken }, { timeoutMs: 5_000 });
    }
  } catch {
    // A failed read prevents revocation; an offline server can also reject Logout. Neither
    // failure should keep this device's signed-in UI or tokens around.
    serverRevoked = false;
  } finally {
    try {
      await sessionManager.clear();
    } catch {
      // SessionManager drops its in-memory tokens before deleting SecureStore. Keep the
      // actor/UI in sync even if persistent deletion itself fails.
      localCleared = false;
    } finally {
      setCurrentActor(null);
    }
  }

  return { serverRevoked, localCleared };
}

/**
 * Restores the signed-in actor from a token already in `expo-secure-store` (i.e. a cold
 * app restart) — `SessionManager` persists tokens, but never the actor itself, so a
 * restart needs one authenticated round trip. `AuthService.GetCurrentSession` is on
 * `AuthService`, which `client.ts`'s `authInterceptor` deliberately skips (same as
 * `apps/web`), so the bearer header is attached explicitly here.
 * `sessionManager.withSession` handles the single-flight refresh-and-retry-once itself, so
 * a token that's simply expired (15m access-token TTL, ADR 0016 §9) still recovers.
 */
export async function restoreSession(
  options: { retryDelaysMs?: readonly number[] } = {},
): Promise<Actor | null> {
  const token = await sessionManager.getAccessToken();
  if (token === undefined) return null;
  const delays = options.retryDelaysMs ?? RESTORE_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await sessionManager.withSession((accessToken) =>
        api.auth.getCurrentSession({}, { headers: { authorization: `Bearer ${accessToken}` } }),
      );
      setCurrentActor(response.actor ?? null);
      return getCurrentActor();
    } catch (error) {
      if (isDefinitiveAuthFailure(error)) {
        // The refresh token itself is invalid/expired — the caller must sign in again.
        await sessionManager.clear();
        setCurrentActor(null);
        return null;
      }
      // Anything else (timeout while a scale-to-zero Fly machine boots, 502/503, offline)
      // says nothing about the stored tokens: keep them, back off and retry, and if the
      // server stays unreachable surface the error so the app can show "can't reach server"
      // instead of destroying a valid session.
      const delay = delays[attempt];
      if (delay === undefined || !isTransientError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/** Backoff between boot-time restore attempts (1s, 2s, 4s, 8s, 8s). */
const RESTORE_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000, 8000, 8000];
