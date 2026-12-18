import { Code, ConnectError, createClient, type Client, type Transport } from '@connectrpc/connect';
import { AuthService } from '@patches/proto/es';

import { isDefinitiveAuthFailure } from './errors.js';

/**
 * The subset of `patches.v1.Session` a client needs to keep making calls (spec §163,
 * ADR 0016 §9). Deliberately excludes `actor`/expiry timestamps/`emailVerified` — those
 * belong to application state, not transport plumbing; callers read them off the
 * `LoginResponse`/`RefreshSessionResponse` directly instead.
 */
export interface StoredSession {
  readonly accessToken: string;
  readonly refreshToken: string;
}

/**
 * Pluggable persistence for a `StoredSession`. The web app keys this by node origin in
 * `localStorage` (ADR 0016 §5), RN uses `expo-secure-store`, the TUI keeps its own
 * on-disk credential file (`docs/agents/LEARNINGS.md` — TUI CLI credential-store flag
 * gap) — this package only defines the seam and ships the in-memory default for tests
 * and short-lived scripts.
 */
export interface CredentialStore {
  load(): Promise<StoredSession | undefined>;
  save(session: StoredSession): Promise<void>;
  clear(): Promise<void>;
}

/** Default store: lives only as long as the process. Never persists a token to disk. */
export class InMemoryCredentialStore implements CredentialStore {
  private session: StoredSession | undefined;

  load(): Promise<StoredSession | undefined> {
    return Promise.resolve(this.session);
  }

  save(session: StoredSession): Promise<void> {
    this.session = session;
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.session = undefined;
    return Promise.resolve();
  }
}

export interface SessionManagerOptions {
  /** The transport used to call `AuthService.RefreshSession` — the same one `createPatchesApi`
   * builds its clients on, so a refresh never talks to a different node than the caller. */
  readonly transport: Transport;
  readonly credentialStore?: CredentialStore;
  /**
   * The `localStorage` key the credential store persists under, opt-in (B-169). When set
   * (and a `window` exists — web only; the TUI/RN never pass this), the manager listens
   * for `storage` events on exactly this key so login/logout/token rotation in another
   * tab of the same origin is adopted here instead of discovered on the next 401. The
   * key must match what the `CredentialStore` writes — e.g. the web app's
   * `LocalStorageCredentialStore` key for the same node base URL.
   */
  readonly storageKey?: string;
}

/**
 * `CustomEvent` fired on `window` (B-169) once a refresh has replaced the held tokens —
 * whether minted by this tab's own `RefreshSession` call or adopted from another tab's
 * rotation. UI uses it to re-read anything derived from the access token. The event
 * carries only the expiry timestamp, never the token or any other claim value.
 */
export const SESSION_REFRESHED_EVENT = 'patches:session-refreshed';

/** `detail` of the {@link SESSION_REFRESHED_EVENT} `CustomEvent`. */
export interface SessionRefreshedDetail {
  /** New access token's `exp` as ms since epoch, or `undefined` if unparseable. */
  readonly expiresAt: number | undefined;
}

/**
 * Reactive view of the held session for `useSyncExternalStore` consumers: what changed
 * and nothing secret. `signedIn` is false until the credential store's first (async)
 * load resolves — a snapshot is never a promise, so "not loaded yet" and "signed out"
 * are indistinguishable by design; either way there is no usable token yet.
 */
export interface SessionSnapshot {
  readonly signedIn: boolean;
  /** Current access token's `exp` (decoded JWT) as ms since epoch — `undefined` when
   * signed out or the token is malformed/opaque. A UI hint only; the server stays the
   * authority on authentication. */
  readonly expiresAt: number | undefined;
}

type SessionListener = () => void;

const SIGNED_OUT_SNAPSHOT: SessionSnapshot = Object.freeze({
  signedIn: false,
  expiresAt: undefined,
});

/**
 * Extracts `exp` from a JWT's payload and returns it as ms since epoch, without any
 * signature check (a client can't verify the signature anyway — it has no key; expiry
 * here is a UI hint, the server remains the authority). Malformed, opaque, or
 * non-JWT tokens return `undefined` instead of throwing — an unreadable token simply
 * has no known expiry. No dependency: base64url → `atob` → UTF-8 decode.
 */
export function decodeJwtExpiry(token: string): number | undefined {
  const exp = accessTokenClaims(token)?.['exp'];
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined;
}

function accessTokenClaims(token: string): Record<string, unknown> | undefined {
  const segments = token.split('.');
  const payloadSegment = segments[1];
  if (segments.length !== 3 || payloadSegment === undefined) return undefined;
  try {
    const payload: unknown = JSON.parse(decodeBase64UrlUtf8(payloadSegment));
    return typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// Used only to correlate tokens already in our credential store; never for authorization.
function sameSessionFamily(previous: StoredSession, next: StoredSession): boolean {
  const before = accessTokenClaims(previous.accessToken);
  const after = accessTokenClaims(next.accessToken);
  const sessionId = before?.['session_id'];
  const actorId = before?.['actor_id'];
  return (
    typeof sessionId === 'string' &&
    sessionId !== '' &&
    typeof actorId === 'string' &&
    actorId !== '' &&
    sessionId === after?.['session_id'] &&
    actorId === after?.['actor_id']
  );
}

/** Decodes a base64url-encoded UTF-8 JSON string. Throws on invalid input; callers catch. */
function decodeBase64UrlUtf8(value: string): string {
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function emitSessionRefreshed(accessToken: string): void {
  // Non-browser runtimes (TUI) and test environments without a DOM simply get no event;
  // the snapshot/subscribe seam below still notifies subscribers there.
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  if (typeof CustomEvent !== 'function') return;
  window.dispatchEvent(
    new CustomEvent<SessionRefreshedDetail>(SESSION_REFRESHED_EVENT, {
      detail: { expiresAt: decodeJwtExpiry(accessToken) },
    }),
  );
}

/**
 * Holds the caller's access/refresh token pair and refreshes it on demand.
 *
 * There is deliberately no automatic "attach this to every call" behaviour: only the
 * caller knows which RPCs are anonymous (spec §51 — `GetPost`/`GetActor` etc. work
 * signed out) versus which require a session, so `withSession` hands the current access
 * token to the caller's own closure rather than an interceptor guessing from the method
 * name.
 */
export class SessionManager {
  private readonly authClient: Client<typeof AuthService>;
  private readonly store: CredentialStore;
  private readonly storageKey: string | undefined;
  private current: StoredSession | undefined;
  private loaded = false;
  private generation = 0;
  private storageRead = 0;
  private persistence = Promise.resolve();
  private refreshing:
    { generation: number; initial: StoredSession; result: Promise<StoredSession> } | undefined;
  private readonly listeners = new Set<SessionListener>();
  private snapshot: SessionSnapshot = SIGNED_OUT_SNAPSHOT;

  constructor(options: SessionManagerOptions) {
    this.authClient = createClient(AuthService, options.transport);
    this.store = options.credentialStore ?? new InMemoryCredentialStore();
    this.storageKey = options.storageKey;
    // Cross-tab sync (B-169): `storage` fires in every *other* document of the origin,
    // never the one that wrote — exactly the signal this tab needs. Keyed strictly to
    // our own credential key so unrelated localStorage churn is ignored (`key === null`,
    // i.e. a cross-key `clear()`, is ignored for the same reason).
    if (
      this.storageKey !== undefined &&
      typeof window !== 'undefined' &&
      typeof window.addEventListener === 'function'
    ) {
      window.addEventListener('storage', this.handleStorageEvent);
    }
  }

  /**
   * Subscribes to every change of the held session — login, logout, refresh, or a
   * cross-tab `storage` event. Pairs with {@link getSnapshot} for `useSyncExternalStore`.
   * Subscribing also kicks the (async) credential-store load, so a fresh subscriber
   * isn't stuck on the pre-load signed-out snapshot when no RPC has run yet.
   */
  subscribe(listener: SessionListener): () => void {
    this.listeners.add(listener);
    // Load failure leaves the signed-out snapshot in place; the next RPC attempt
    // re-loads and surfaces the real store error through its caller.
    void this.ensureLoaded().catch(() => undefined);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Cached snapshot — the same object reference until the session actually changes,
   * which is what `useSyncExternalStore`'s identity check requires. */
  getSnapshot(): SessionSnapshot {
    return this.snapshot;
  }

  /**
   * Removes the `storage` listener registered in the constructor (B-174) — a no-op if
   * `storageKey` was never set or `window` never existed. Safe to call more than once.
   * Only needed by callers whose `SessionManager` doesn't live for the whole process:
   * a short-lived instance (e.g. one built per test, or per request in a multi-tenant
   * host) leaks one `window` listener per instance otherwise. An app-lifetime singleton
   * (e.g. `apps/web/src/api/client.ts`'s `sessionManager`) has no matching lifecycle
   * event to call this from and correctly never disposes — the listener dies with the
   * tab/process either way.
   */
  dispose(): void {
    if (
      this.storageKey !== undefined &&
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      window.removeEventListener('storage', this.handleStorageEvent);
    }
  }

  /** The current access token's `exp` as ms since epoch, or `undefined` when signed
   * out / not yet loaded / the token has no parseable `exp` (B-169 proactive-refresh UI). */
  async getExpiresAt(): Promise<number | undefined> {
    await this.ensureLoaded();
    return this.snapshot.expiresAt;
  }

  /** The current access token, if any — loads from the credential store on first use. */
  async getAccessToken(): Promise<string | undefined> {
    await this.ensureLoaded();
    return this.current?.accessToken;
  }

  /** Replaces the held session (e.g. right after `Login`) and persists it. */
  async setSession(session: StoredSession): Promise<void> {
    const generation = ++this.generation;
    this.current = session;
    this.loaded = true;
    await this.persist(() => this.store.save(session));
    if (generation === this.generation) this.commit();
  }

  /** Drops the session (e.g. `Logout`). Does not call the server — callers issue the
   * `Logout` RPC themselves before or after clearing local state. */
  async clear(): Promise<void> {
    const generation = ++this.generation;
    this.current = undefined;
    this.loaded = true;
    await this.persist(() => this.store.clear());
    if (generation === this.generation) this.commit();
  }

  private persist(write: () => Promise<void>): Promise<void> {
    const done = this.persistence.then(write);
    this.persistence = done.catch(() => undefined);
    return done;
  }

  /**
   * Runs `fn` with the current access token. If `fn` rejects with a Connect
   * `Code.Unauthenticated` error, refreshes once (single-flight — concurrent callers
   * share one in-flight refresh, ADR 0016 §9) and retries `fn` exactly once with the new
   * token. A second `Unauthenticated` propagates. A retry superseded by a session change
   * rejects as canceled.
   */
  async withSession<T>(fn: (accessToken: string) => Promise<T>): Promise<T> {
    await this.ensureLoaded();
    const initial = this.current;
    if (initial === undefined) {
      throw new ConnectError('Not signed in.', Code.Unauthenticated);
    }
    const generation = this.generation;
    try {
      return await fn(initial.accessToken);
    } catch (error) {
      if (!isUnauthenticated(error)) throw error;
      this.assertGeneration(generation);
      // A slower request with the old token may fail after its peers already rotated it.
      const refreshed =
        this.current === initial ? await this.refresh(generation, initial) : this.current;
      this.assertGeneration(generation);
      if (refreshed === undefined) throw error;
      return fn(refreshed.accessToken);
    }
  }

  private assertGeneration(generation: number): void {
    if (generation !== this.generation) {
      throw new ConnectError('The active session changed.', Code.Canceled);
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    const stored = await this.store.load();
    // A setSession/clear (or cross-tab reload) that landed while this read was in
    // flight has already published newer state — its result wins over this stale read.
    if (this.loaded) return;
    this.current = stored;
    this.loaded = true;
    this.commit();
  }

  /**
   * `storage` listener (B-169 cross-tab): another tab wrote or removed our credential
   * key. Never parses `event.newValue` — the `CredentialStore` owns the encoding — just
   * re-reads through it so this tab adopts whatever the other tab persisted.
   */
  private readonly handleStorageEvent = (event: StorageEvent): void => {
    if (this.storageKey === undefined || event.key !== this.storageKey) return;
    // Read failure keeps the last-known snapshot; the next RPC re-loads and surfaces
    // the real store error through its caller.
    void this.reloadFromCredentialStore().catch(() => undefined);
  };

  private async reloadFromCredentialStore(): Promise<void> {
    const generation = this.generation;
    const read = ++this.storageRead;
    await this.persistence;
    const stored = await this.store.load();
    if (generation !== this.generation || read !== this.storageRead) return;
    this.adoptStoredSession(stored);
  }

  private adoptStoredSession(stored: StoredSession | undefined): void {
    const previous = this.current;
    if (
      this.loaded &&
      previous?.accessToken === stored?.accessToken &&
      previous?.refreshToken === stored?.refreshToken
    ) {
      return;
    }
    const rotated =
      previous !== undefined && stored !== undefined && sameSessionFamily(previous, stored);
    if (!rotated) this.generation += 1;
    this.current = stored;
    this.loaded = true;
    this.commit();
    if (rotated) emitSessionRefreshed(stored.accessToken);
  }

  /** Recomputes the snapshot from the held session and wakes every subscriber. */
  private commit(): void {
    const token = this.current?.accessToken;
    this.snapshot =
      token === undefined
        ? SIGNED_OUT_SNAPSHOT
        : { signedIn: true, expiresAt: decodeJwtExpiry(token) };
    for (const listener of this.listeners) listener();
  }

  private refresh(generation: number, initial: StoredSession): Promise<StoredSession> {
    if (this.refreshing?.generation === generation && this.refreshing.initial === initial) {
      return this.refreshing.result;
    }
    const result = this.doRefresh(generation, initial).finally(() => {
      if (this.refreshing?.result === result) this.refreshing = undefined;
    });
    this.refreshing = { generation, initial, result };
    return result;
  }

  /** Recheck persistence both before sending and before applying a response. A delayed
   * storage event is not required to notice a different persisted session. */
  private async checkRefreshSession(
    generation: number,
    initial: StoredSession,
  ): Promise<StoredSession> {
    await this.persistence;
    this.assertGeneration(generation);
    const stored = await this.store.load();
    this.assertGeneration(generation);
    if (
      stored?.refreshToken !== initial.refreshToken ||
      stored.accessToken !== initial.accessToken
    ) {
      this.adoptStoredSession(stored);
      this.assertGeneration(generation);
    }
    return this.current ?? initial;
  }

  private async doRefresh(generation: number, initial: StoredSession): Promise<StoredSession> {
    const beforeRequest = await this.checkRefreshSession(generation, initial);
    this.assertGeneration(generation);
    if (beforeRequest !== initial) return beforeRequest;

    const response = await this.authClient
      .refreshSession({ refreshToken: initial.refreshToken })
      .catch(async (error: unknown) => {
        const current = await this.checkRefreshSession(generation, initial);
        this.assertGeneration(generation);
        if (current !== initial) return undefined;
        // Clear once per flight and only when this session's refresh was rejected.
        if (isDefinitiveAuthFailure(error)) {
          await this.clear();
          this.assertGeneration(generation + 1);
        }
        throw error;
      });
    const current = await this.checkRefreshSession(generation, initial);
    this.assertGeneration(generation);
    if (current !== initial) return current;
    if (response?.session === undefined) {
      throw new ConnectError('Refresh returned no session.', Code.Unknown);
    }
    const next: StoredSession = {
      accessToken: response.session.accessToken,
      refreshToken: response.session.refreshToken,
    };

    // Within this manager, a replacement save or logout clear must land after any
    // already-started refresh write, even if credential persistence itself is async.
    await this.persist(() => {
      this.assertGeneration(generation);
      return this.store.save(next);
    });
    this.assertGeneration(generation);
    if (
      this.current?.accessToken === next.accessToken &&
      this.current.refreshToken === next.refreshToken
    ) {
      return this.current;
    }
    this.storageRead += 1;
    this.current = next;
    this.commit();
    this.assertGeneration(generation);
    emitSessionRefreshed(next.accessToken);
    return next;
  }
}

function isUnauthenticated(error: unknown): boolean {
  return error instanceof ConnectError && error.code === Code.Unauthenticated;
}
