import { fromDate } from '../api/wire/time.js';
import type { Actor, Session } from '../api/wire/types.js';
import { describe, expect, it, vi } from 'vitest';

import { getAmbientAccessToken, setAmbientAccessToken } from '../api/ambient-token.js';
import {
  CredentialStorePermissionError,
  MemoryCredentialStore,
  type StoredCredential,
} from './credential-store.js';
import { SessionExpiredError, SessionManager, type SessionAuthApi } from './session.js';
import { makeActor, makeSession } from '../test/wire-fixtures.js';

const NODE = 'patches.example:443';

function actor(id: string, handle: string): Actor {
  return makeActor({
    id,
    handle,
    displayName: handle,
    joinedAt: fromDate(new Date('2026-01-01T00:00:00.000Z')),
  });
}

function session(overrides: Partial<Session> = {}): Session {
  return makeSession({
    accessToken: 'access-1',
    accessExpiresAt: fromDate(new Date(Date.now() + 15 * 60 * 1000)),
    refreshToken: 'refresh-1',
    refreshExpiresAt: fromDate(new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)),
    actor: actor('user-1', 'alice'),
    emailVerified: false,
    node: NODE,
    ...overrides,
  });
}

function fakeApi(overrides: Partial<SessionAuthApi> = {}): SessionAuthApi {
  return {
    register: vi.fn().mockResolvedValue({ session: session() }),
    login: vi.fn().mockResolvedValue({ session: session() }),
    recoveryLogin: vi.fn().mockResolvedValue({ session: session() }),
    refreshSession: vi.fn().mockResolvedValue({ session: session() }),
    logout: vi.fn().mockResolvedValue({}),
    beginSshLogin: vi.fn(),
    completeSshLogin: vi.fn(),
    ...overrides,
  };
}

describe('SessionManager.register / loginWithPassword', () => {
  it('applies the returned session and persists the refresh token', async () => {
    const store = new MemoryCredentialStore();
    const api = fakeApi();
    const manager = new SessionManager({ api, store, nodeOrigin: NODE });

    const active = await manager.loginWithPassword('alice', 'hunter2');
    expect(active.accessToken).toBe('access-1');
    expect(manager.session?.accessToken).toBe('access-1');

    const stored = await store.get(NODE, 'user-1');
    expect(stored?.refreshToken).toBe('refresh-1');
    expect(stored?.actorHandle).toBe('alice');
  });

  it('registration flows through the same session application as login', async () => {
    const store = new MemoryCredentialStore();
    const api = fakeApi({
      register: vi.fn().mockResolvedValue({ session: session({ emailVerified: false }) }),
    });
    const manager = new SessionManager({ api, store, nodeOrigin: NODE });

    const active = await manager.register({
      email: '',
      handle: 'alice',
      displayName: 'Alice',
      password: 'hunter2',
      inviteCode: 'invite',
      clientRequestId: 'req-1',
      sshPublicKey: '',
      privacyNoticeVersionAcknowledged: 0,
    });
    expect(active.emailVerified).toBe(false);
  });

  it('loginWithRecoveryCode applies the returned session the same way (P15-003)', async () => {
    const store = new MemoryCredentialStore();
    const recoveryLogin = vi.fn().mockResolvedValue({ session: session() });
    const api = fakeApi({ recoveryLogin });
    const manager = new SessionManager({ api, store, nodeOrigin: NODE });

    const active = await manager.loginWithRecoveryCode('alice', 'ABCDE-FGHJK-MNPQR-STVWX');
    expect(recoveryLogin).toHaveBeenCalledWith({
      emailOrHandle: 'alice',
      code: 'ABCDE-FGHJK-MNPQR-STVWX',
    });
    expect(active.accessToken).toBe('access-1');
  });
});

describe('SessionManager.restore', () => {
  it('exchanges a stored refresh token for a fresh session', async () => {
    const store = new MemoryCredentialStore();
    await store.set({
      nodeOrigin: NODE,
      userId: 'user-1',
      actorHandle: 'alice',
      refreshToken: 'stored-refresh',
      refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const refreshSession = vi.fn().mockResolvedValue({ session: session() });
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
    });

    const active = await manager.restore();
    expect(active?.accessToken).toBe('access-1');
    expect(refreshSession).toHaveBeenCalledWith({ refreshToken: 'stored-refresh' });
  });

  it('resolves to undefined (never rejects) when nothing is stored', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await expect(manager.restore()).resolves.toBeUndefined();
  });

  it('resolves to undefined when the stored refresh token no longer works', async () => {
    const store = new MemoryCredentialStore();
    await store.set({
      nodeOrigin: NODE,
      userId: 'user-1',
      actorHandle: 'alice',
      refreshToken: 'dead-refresh',
      refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const refreshSession = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('nope'), { code: 16 }));
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
    });

    await expect(manager.restore()).resolves.toBeUndefined();
  });
});

describe('SessionManager.ensureAccessToken / auto-refresh', () => {
  it('returns the current token when it is not near expiry', async () => {
    const store = new MemoryCredentialStore();
    const refreshSession = vi.fn();
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
    });
    await manager.loginWithPassword('alice', 'x');

    await expect(manager.ensureAccessToken()).resolves.toBe('access-1');
    expect(refreshSession).not.toHaveBeenCalled();
  });

  it('refreshes proactively when within the skew window of expiry', async () => {
    const store = new MemoryCredentialStore();
    const almostExpired = session({
      accessExpiresAt: fromDate(new Date(Date.now() + 5_000)),
    });
    const refreshed = session({
      accessToken: 'access-2',
      accessExpiresAt: fromDate(new Date(Date.now() + 15 * 60 * 1000)),
    });
    const login = vi.fn().mockResolvedValue({ session: almostExpired });
    const refreshSession = vi.fn().mockResolvedValue({ session: refreshed });
    const manager = new SessionManager({
      api: fakeApi({ login, refreshSession }),
      store,
      nodeOrigin: NODE,
      refreshSkewMs: 30_000,
    });
    await manager.loginWithPassword('alice', 'x');

    await expect(manager.ensureAccessToken()).resolves.toBe('access-2');
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it('throws SessionExpiredError when nothing has ever been logged in', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await expect(manager.ensureAccessToken()).rejects.toBeInstanceOf(SessionExpiredError);
  });
});

describe('SessionManager.withAuth', () => {
  it('passes the access token straight through on success', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await manager.loginWithPassword('alice', 'x');

    const result = await manager.withAuth((token) => Promise.resolve(`used:${token}`));
    expect(result).toBe('used:access-1');
  });

  it('refreshes once and retries on UNAUTHENTICATED, then succeeds', async () => {
    const store = new MemoryCredentialStore();
    const refreshSession = vi.fn().mockResolvedValue({
      session: session({ accessToken: 'access-2' }),
    });
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
    });
    await manager.loginWithPassword('alice', 'x');

    let calls = 0;
    const call = vi.fn().mockImplementation((token: string) => {
      calls += 1;
      if (calls === 1) return Promise.reject(Object.assign(new Error('unauth'), { code: 16 }));
      return Promise.resolve(token);
    });

    const result = await manager.withAuth(call);
    expect(result).toBe('access-2');
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('surfaces "session expired, run patches login" when the retry also fails', async () => {
    const store = new MemoryCredentialStore();
    const refreshSession = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('nope'), { code: 16 }));
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
    });
    await manager.loginWithPassword('alice', 'x');

    const call = vi.fn().mockRejectedValue(Object.assign(new Error('unauth'), { code: 16 }));
    await expect(manager.withAuth(call)).rejects.toThrow('session expired, run patches login');
    expect(manager.session).toBeUndefined();
  });

  it('does not swallow non-auth errors', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await manager.loginWithPassword('alice', 'x');

    const call = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(manager.withAuth(call)).rejects.toThrow('boom');
  });
});

describe('SessionManager.logout', () => {
  it('revokes server-side, clears the store, and clears in-memory state', async () => {
    const store = new MemoryCredentialStore();
    const logout = vi.fn().mockResolvedValue({});
    const manager = new SessionManager({ api: fakeApi({ logout }), store, nodeOrigin: NODE });
    await manager.loginWithPassword('alice', 'x');

    await manager.logout();

    expect(logout).toHaveBeenCalledWith({ refreshToken: 'refresh-1' });
    expect(manager.session).toBeUndefined();
    await expect(store.get(NODE, 'user-1')).resolves.toBeUndefined();
  });

  it('is a no-op when nothing is logged in', async () => {
    const store = new MemoryCredentialStore();
    const logout = vi.fn();
    const manager = new SessionManager({ api: fakeApi({ logout }), store, nodeOrigin: NODE });
    await manager.logout();
    expect(logout).not.toHaveBeenCalled();
  });
});

describe('SessionManager.withSession (P12-011 inline re-auth)', () => {
  function unauthenticatedManager(): {
    manager: SessionManager;
    login: ReturnType<typeof vi.fn>;
  } {
    const store = new MemoryCredentialStore();
    const refreshSession = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('nope'), { code: 16 }));
    const login = vi.fn().mockResolvedValue({ session: session({ accessToken: 'access-reauth' }) });
    const manager = new SessionManager({
      api: fakeApi({ refreshSession, login }),
      store,
      nodeOrigin: NODE,
    });
    return { manager, login };
  }

  it('passes a successful call straight through, same as withAuth', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await manager.loginWithPassword('alice', 'x');

    const result = await manager.withSession((token) => Promise.resolve(`used:${token}`));
    expect(result).toBe('used:access-1');
  });

  /** Rejects UNAUTHENTICATED exactly once (simulating the expired access token), then
   * succeeds — matching the existing `withAuth` tests' shape for the underlying call. */
  function unauthenticatedOnce<T>(onSuccess: (token: string) => T): (token: string) => Promise<T> {
    let calls = 0;
    return (token: string) => {
      calls += 1;
      if (calls === 1) return Promise.reject(Object.assign(new Error('unauth'), { code: 16 }));
      return Promise.resolve(onSuccess(token));
    };
  }

  it('emits needsReauth instead of throwing when a 401 survives the refresh, then replays the call on completeReauth — the draft the caller closed over is never touched', async () => {
    const { manager } = unauthenticatedManager();
    await manager.loginWithPassword('alice', 'x');

    const events: string[] = [];
    manager.onSessionEvent((event) => events.push(event.type));

    // Stands in for a compose draft: `withSession`'s job is that this is never mutated on
    // the way to a successful post, no matter how many times the underlying call retries.
    const draft = { body: 'unsent thoughts' };
    const call = vi.fn(unauthenticatedOnce((token) => `${token}:${draft.body}`));

    const pending = manager.withSession(call);
    // The promise must not resolve/reject before the shell answers.
    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await vi.waitFor(() => expect(events).toEqual(['needsReauth']));
    expect(settled).toBe(false);

    await manager.completeReauth('alice', 'new-password');
    const result = await pending;

    expect(result).toBe('access-reauth:unsent thoughts');
    expect(draft.body).toBe('unsent thoughts');
    expect(events).toEqual(['needsReauth', 'reauthResolved']);
  });

  it('shares one pending re-auth across concurrent withSession calls — only one needsReauth', async () => {
    const { manager } = unauthenticatedManager();
    await manager.loginWithPassword('alice', 'x');

    const events: string[] = [];
    manager.onSessionEvent((event) => events.push(event.type));

    const callA = vi.fn(unauthenticatedOnce((token) => `a:${token}`));
    const callB = vi.fn(unauthenticatedOnce((token) => `b:${token}`));

    const pendingA = manager.withSession(callA);
    const pendingB = manager.withSession(callB);
    await vi.waitFor(() => expect(events).toEqual(['needsReauth']));

    await manager.completeReauth('alice', 'new-password');
    await expect(pendingA).resolves.toBe('a:access-reauth');
    await expect(pendingB).resolves.toBe('b:access-reauth');
  });

  it('cancelReauth rejects every waiting call with SessionExpiredError and leaves the draft untouched', async () => {
    const { manager } = unauthenticatedManager();
    await manager.loginWithPassword('alice', 'x');

    const events: string[] = [];
    manager.onSessionEvent((event) => events.push(event.type));

    const draft = { body: 'still here' };
    const call = vi.fn(unauthenticatedOnce((token) => `${token}:${draft.body}`));
    const pending = manager.withSession(call);
    await vi.waitFor(() => expect(events).toEqual(['needsReauth']));

    manager.cancelReauth();

    await expect(pending).rejects.toBeInstanceOf(SessionExpiredError);
    expect(draft.body).toBe('still here');
  });

  it('does not swallow a non-auth error', async () => {
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await manager.loginWithPassword('alice', 'x');

    const call = vi.fn().mockRejectedValue(new Error('boom'));
    await expect(manager.withSession(call)).rejects.toThrow('boom');
  });
});

describe('ambient access token publication (B-040)', () => {
  it('publishes the token on login and clears it on logout', async () => {
    setAmbientAccessToken(undefined);
    const store = new MemoryCredentialStore();
    const manager = new SessionManager({ api: fakeApi({}), store, nodeOrigin: NODE });

    await manager.loginWithPassword('alice', 'x');
    // Every read RPC that takes no explicit token now carries this one, so a signed-in user
    // is not treated as anonymous by a node with PUBLIC_READ=false.
    expect(getAmbientAccessToken()).toBe('access-1');

    await manager.logout();
    expect(getAmbientAccessToken()).toBeUndefined();
  });
});

describe('SessionManager.restore with an unreadable store', () => {
  it('resolves undefined instead of rejecting when the store throws', async () => {
    const store = new MemoryCredentialStore();
    store.get = () => Promise.reject(new SyntaxError('Unexpected end of JSON input'));
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
    await expect(manager.restore()).resolves.toBeUndefined();
  });
});

describe('SessionManager refresh single-flight', () => {
  it('shares one refresh call between concurrent ensureAccessToken callers', async () => {
    const store = new MemoryCredentialStore();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshSession = vi.fn().mockImplementation(async () => {
      await gate;
      return { session: session({ accessToken: 'access-2', refreshToken: 'refresh-2' }) };
    });
    const api = fakeApi({ refreshSession });
    const manager = new SessionManager({
      api,
      store,
      nodeOrigin: NODE,
      refreshSkewMs: 60 * 60 * 1000,
    });
    await manager.loginWithPassword('alice', 'hunter2');

    const calls = [
      manager.ensureAccessToken(),
      manager.ensureAccessToken(),
      manager.ensureAccessToken(),
    ];
    release();
    const tokens = await Promise.all(calls);

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(tokens).toEqual(['access-2', 'access-2', 'access-2']);
    expect((await store.get(NODE, 'user-1'))?.refreshToken).toBe('refresh-2');
  });

  it('allows a later refresh after the first settles', async () => {
    const store = new MemoryCredentialStore();
    const refreshSession = vi.fn().mockResolvedValue({ session: session() });
    const manager = new SessionManager({
      api: fakeApi({ refreshSession }),
      store,
      nodeOrigin: NODE,
      refreshSkewMs: 60 * 60 * 1000,
    });
    await manager.loginWithPassword('alice', 'hunter2');
    await manager.ensureAccessToken();
    await manager.ensureAccessToken();
    expect(refreshSession).toHaveBeenCalledTimes(2);
  });
});

describe('SessionManager durable persistence and restoreDetailed', () => {
  function slowStore(): {
    store: MemoryCredentialStore;
    finishWrite: () => void;
    writesCompleted: () => number;
  } {
    const store = new MemoryCredentialStore();
    let release: () => void = () => undefined;
    let completed = 0;
    const originalSet = store.set.bind(store);
    store.set = async (credential: StoredCredential): Promise<void> => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await originalSet(credential);
      completed += 1;
    };
    return {
      store,
      finishWrite: () => release(),
      writesCompleted: () => completed,
    };
  }

  it('awaits credential persistence before register, login, recovery login, ssh login, and restore return', async () => {
    // register
    {
      const { store, finishWrite, writesCompleted } = slowStore();
      const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
      let settled = false;
      const promise = manager
        .register({
          email: '',
          handle: 'alice',
          displayName: 'Alice',
          password: 'pw',
          inviteCode: '',
          clientRequestId: 'req-1',
          sshPublicKey: '',
          privacyNoticeVersionAcknowledged: 0,
        })
        .then(() => {
          settled = true;
        });
      await vi.waitFor(() => expect(settled).toBe(false));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      expect(writesCompleted()).toBe(0);
      finishWrite();
      await promise;
      expect(settled).toBe(true);
      expect(writesCompleted()).toBe(1);
    }

    // loginWithPassword
    {
      const { store, finishWrite, writesCompleted } = slowStore();
      const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
      let settled = false;
      const promise = manager.loginWithPassword('alice', 'pw').then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      finishWrite();
      await promise;
      expect(writesCompleted()).toBe(1);
    }

    // loginWithRecoveryCode
    {
      const { store, finishWrite, writesCompleted } = slowStore();
      const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
      let settled = false;
      const promise = manager.loginWithRecoveryCode('alice', 'CODE-1').then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      finishWrite();
      await promise;
      expect(writesCompleted()).toBe(1);
    }

    // applySshLoginResult
    {
      const { store, finishWrite, writesCompleted } = slowStore();
      const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });
      let settled = false;
      const promise = manager
        .applySshLoginResult({
          session: session(),
          $typeName: 'patches.v1.CompleteSshLoginResponse',
        })
        .then(() => {
          settled = true;
        });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      finishWrite();
      await promise;
      expect(writesCompleted()).toBe(1);
    }

    // restore (rotated token durability)
    {
      const baseStore = new MemoryCredentialStore();
      await baseStore.set({
        nodeOrigin: NODE,
        userId: 'user-1',
        actorHandle: 'alice',
        refreshToken: 'old-refresh',
        refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      let release: () => void = () => undefined;
      let writtenToken = '';
      const originalSet = baseStore.set.bind(baseStore);
      baseStore.set = async (credential: StoredCredential): Promise<void> => {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        await originalSet(credential);
        writtenToken = credential.refreshToken;
      };
      const manager = new SessionManager({
        api: fakeApi({
          refreshSession: vi.fn().mockResolvedValue({
            session: session({ refreshToken: 'rotated-refresh' }),
          }),
        }),
        store: baseStore,
        nodeOrigin: NODE,
      });
      let settled = false;
      const promise = manager.restore().then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(settled).toBe(false);
      release();
      await promise;
      expect(writtenToken).toBe('rotated-refresh');
    }
  });

  it('propagates CredentialStorePermissionError on login/register instead of claiming success', async () => {
    const store = new MemoryCredentialStore();
    const permissionError = new CredentialStorePermissionError(
      'write',
      '/tmp/credentials.json',
      'EACCES',
    );
    store.set = () => Promise.reject(permissionError);
    const manager = new SessionManager({ api: fakeApi(), store, nodeOrigin: NODE });

    await expect(manager.loginWithPassword('alice', 'hunter2')).rejects.toBe(permissionError);
    expect(manager.session).toBeUndefined();
  });

  it('restoreDetailed distinguishes signed_out, storage_error, and service_error while preserving credentials on service_error', async () => {
    const emptyStore = new MemoryCredentialStore();
    const emptyManager = new SessionManager({
      api: fakeApi(),
      store: emptyStore,
      nodeOrigin: NODE,
    });
    await expect(emptyManager.restoreDetailed()).resolves.toEqual({ status: 'signed_out' });

    const deniedStore = new MemoryCredentialStore();
    const permissionError = new CredentialStorePermissionError(
      'read',
      '/tmp/credentials.json',
      'EACCES',
    );
    deniedStore.get = () => Promise.reject(permissionError);
    const deniedManager = new SessionManager({
      api: fakeApi(),
      store: deniedStore,
      nodeOrigin: NODE,
    });
    await expect(deniedManager.restoreDetailed()).resolves.toEqual({
      status: 'storage_error',
      error: permissionError,
    });

    const credential: StoredCredential = {
      nodeOrigin: NODE,
      userId: 'user-1',
      actorHandle: 'alice',
      refreshToken: 'kept-refresh',
      refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const unreachableStore = new MemoryCredentialStore();
    await unreachableStore.set(credential);
    const unavailableError = Object.assign(new Error('connect ECONNREFUSED'), { code: 14 });
    const unreachableManager = new SessionManager({
      api: fakeApi({ refreshSession: vi.fn().mockRejectedValue(unavailableError) }),
      store: unreachableStore,
      nodeOrigin: NODE,
    });
    await expect(unreachableManager.restoreDetailed()).resolves.toEqual({
      status: 'service_error',
      error: unavailableError,
    });
    await expect(unreachableStore.get(NODE, 'user-1')).resolves.toEqual(credential);

    const rejectedStore = new MemoryCredentialStore();
    await rejectedStore.set(credential);
    const unauthManager = new SessionManager({
      api: fakeApi({
        refreshSession: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('revoked'), { code: 16 })),
      }),
      store: rejectedStore,
      nodeOrigin: NODE,
    });
    await expect(unauthManager.restoreDetailed()).resolves.toEqual({ status: 'signed_out' });

    const permDeniedManager = new SessionManager({
      api: fakeApi({
        refreshSession: vi.fn().mockRejectedValue(Object.assign(new Error('denied'), { code: 7 })),
      }),
      store: rejectedStore,
      nodeOrigin: NODE,
    });
    await expect(permDeniedManager.restoreDetailed()).resolves.toEqual({ status: 'signed_out' });
  });
});
