import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ActorSchema, SessionSchema } from '@patches/proto/es';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `withSession` here mirrors `@patches/client`'s real single-flight-refresh contract
 * closely enough for this module's own logic (attach header, clear on failure) without
 * pulling in a real transport — `SessionManager` itself is already unit-tested in
 * `packages/client/src/session.test.ts`. `vi.mock`'s factory is hoisted above every
 * top-level statement in this file (including plain `const`s), so anything it references
 * has to be created inside `vi.hoisted` instead of a normal top-level `const`.
 */
const { state, sessionManagerMock, getCurrentSession, logout, credentialLoad } = vi.hoisted(() => {
  const hoistedState: { accessToken: string | undefined } = { accessToken: undefined };
  return {
    state: hoistedState,
    sessionManagerMock: {
      getAccessToken: vi.fn(() => Promise.resolve(hoistedState.accessToken)),
      setSession: vi.fn((session: { accessToken: string; refreshToken: string }) => {
        hoistedState.accessToken = session.accessToken;
        return Promise.resolve();
      }),
      clear: vi.fn(() => {
        hoistedState.accessToken = undefined;
        return Promise.resolve();
      }),
      withSession: vi.fn(async <T>(fn: (accessToken: string) => Promise<T>): Promise<T> => {
        if (hoistedState.accessToken === undefined) throw new Error('Not signed in.');
        return fn(hoistedState.accessToken);
      }),
    },
    getCurrentSession: vi.fn(),
    logout: vi.fn(),
    credentialLoad: vi.fn(),
  };
});

// `vi.mock` is hoisted above every import in this file by vitest, so `./session.js` below
// (a plain static import) already sees the mocked `./client.js` when it evaluates.
vi.mock('./client.js', () => ({
  api: { auth: { getCurrentSession, logout } },
  credentialStore: { load: credentialLoad },
  sessionManager: sessionManagerMock,
  setSessionDeadHandler: vi.fn(),
}));

import {
  establishSession,
  getCurrentActor,
  restoreSession,
  signOut,
  subscribeSession,
} from './session.js';

function actor(handle: string) {
  return create(ActorSchema, { id: `actor-${handle}`, handle });
}

describe('mobile session store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.accessToken = undefined;
    sessionManagerMock.clear.mockReset().mockImplementation(() => {
      state.accessToken = undefined;
      return Promise.resolve();
    });
    getCurrentSession.mockReset();
    logout.mockReset().mockResolvedValue({});
    credentialLoad.mockReset().mockResolvedValue(undefined);
  });

  it('establishSession persists tokens and sets the current actor', async () => {
    const session = create(SessionSchema, {
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      actor: actor('allie'),
    });

    await establishSession(session);

    expect(sessionManagerMock.setSession).toHaveBeenCalledWith({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
    });
    expect(getCurrentActor()?.handle).toBe('allie');
  });

  it('signOut revokes the stored refresh token before clearing the local session', async () => {
    credentialLoad.mockResolvedValue({ accessToken: 'a', refreshToken: 'refresh-1' });
    await establishSession(
      create(SessionSchema, { accessToken: 'a', refreshToken: 'r', actor: actor('allie') }),
    );

    const result = await signOut();

    expect(logout).toHaveBeenCalledWith({ refreshToken: 'refresh-1' }, { timeoutMs: 5_000 });
    expect(sessionManagerMock.clear).toHaveBeenCalled();
    expect(getCurrentActor()).toBeNull();
    expect(result).toEqual({ serverRevoked: true, localCleared: true });
  });

  it('coalesces concurrent sign-out taps into one server request and one local clear', async () => {
    credentialLoad.mockResolvedValue({ accessToken: 'a', refreshToken: 'refresh-1' });
    let finishLogout!: () => void;
    logout.mockReturnValue(
      new Promise<void>((resolve) => {
        finishLogout = resolve;
      }),
    );

    const first = signOut();
    const second = signOut();
    expect(second).toBe(first);
    await vi.waitFor(() => expect(logout).toHaveBeenCalledTimes(1));

    finishLogout();
    await Promise.all([first, second]);
    expect(sessionManagerMock.clear).toHaveBeenCalledTimes(1);
  });

  it('clears locally when the server is offline', async () => {
    credentialLoad.mockResolvedValue({ accessToken: 'a', refreshToken: 'refresh-1' });
    logout.mockRejectedValue(new Error('offline'));
    await establishSession(
      create(SessionSchema, { accessToken: 'a', refreshToken: 'r', actor: actor('allie') }),
    );

    await expect(signOut()).resolves.toEqual({ serverRevoked: false, localCleared: true });
    expect(sessionManagerMock.clear).toHaveBeenCalledTimes(1);
    expect(getCurrentActor()).toBeNull();
  });

  it('clears locally when secure credential reading fails and skips server logout', async () => {
    credentialLoad.mockRejectedValue(new Error('SecureStore unavailable'));
    await establishSession(
      create(SessionSchema, { accessToken: 'a', refreshToken: 'r', actor: actor('allie') }),
    );

    await expect(signOut()).resolves.toEqual({ serverRevoked: false, localCleared: true });
    expect(logout).not.toHaveBeenCalled();
    expect(sessionManagerMock.clear).toHaveBeenCalledTimes(1);
    expect(getCurrentActor()).toBeNull();
  });

  it('clears the actor even if secure credential deletion fails', async () => {
    await establishSession(
      create(SessionSchema, { accessToken: 'a', refreshToken: 'r', actor: actor('allie') }),
    );
    sessionManagerMock.clear.mockRejectedValue(new Error('SecureStore unavailable'));

    await expect(signOut()).resolves.toEqual({ serverRevoked: true, localCleared: false });
    expect(getCurrentActor()).toBeNull();
  });

  it('restoreSession returns null with no stored token, without calling the server', async () => {
    const result = await restoreSession();

    expect(result).toBeNull();
    expect(getCurrentSession).not.toHaveBeenCalled();
  });

  it('restoreSession fetches the actor with an explicit bearer header (AuthService is not auto-authed)', async () => {
    state.accessToken = 'stored-token';
    getCurrentSession.mockResolvedValue({ actor: actor('allie') });

    const result = await restoreSession();

    expect(result?.handle).toBe('allie');
    expect(getCurrentSession).toHaveBeenCalledWith(
      {},
      { headers: { authorization: 'Bearer stored-token' } },
    );
  });

  it('restoreSession clears the session when the server rejects the stored token', async () => {
    state.accessToken = 'stale-token';
    getCurrentSession.mockRejectedValue(new ConnectError('nope', Code.Unauthenticated));

    const result = await restoreSession();

    expect(result).toBeNull();
    expect(sessionManagerMock.clear).toHaveBeenCalled();
    expect(getCurrentActor()).toBeNull();
  });

  it('restoreSession keeps the tokens and retries through a cold start (503 then success)', async () => {
    state.accessToken = 'stored-token';
    getCurrentSession
      .mockRejectedValueOnce(new ConnectError('cold', Code.Unavailable))
      .mockRejectedValueOnce(new ConnectError('slow', Code.DeadlineExceeded))
      .mockResolvedValue({ actor: actor('allie') });

    const result = await restoreSession({ retryDelaysMs: [0, 0, 0] });

    expect(result?.handle).toBe('allie');
    expect(sessionManagerMock.clear).not.toHaveBeenCalled();
    expect(state.accessToken).toBe('stored-token');
  });

  it('restoreSession does not wipe tokens when the server stays unreachable; it throws', async () => {
    state.accessToken = 'stored-token';
    getCurrentSession.mockRejectedValue(new ConnectError('down', Code.Unavailable));

    await expect(restoreSession({ retryDelaysMs: [0, 0] })).rejects.toMatchObject({
      code: Code.Unavailable,
    });

    expect(getCurrentSession).toHaveBeenCalledTimes(3);
    expect(sessionManagerMock.clear).not.toHaveBeenCalled();
    expect(state.accessToken).toBe('stored-token');
  });

  it('notifies subscribers when the actor changes', async () => {
    const seen: (string | null)[] = [];
    const unsubscribe = subscribeSession((next) => seen.push(next?.handle ?? null));

    await establishSession(
      create(SessionSchema, { accessToken: 'a', refreshToken: 'r', actor: actor('allie') }),
    );
    await signOut();
    unsubscribe();

    expect(seen).toEqual(['allie', null]);
  });
});
