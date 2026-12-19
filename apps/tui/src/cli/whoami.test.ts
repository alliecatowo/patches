import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Code } from '@connectrpc/connect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { fromDate } from '../api/wire/time.js';
import { FileCredentialStore } from '../auth/credential-store.js';
import { makeActor, makeSession } from '../test/wire-fixtures.js';
import type { CliIo } from './io.js';
import { runWhoami } from './whoami.js';

const TARGET = '127.0.0.1:50051';

function makeIo(): CliIo & { out: string[]; err: string[] } {
  return {
    isTTY: false,
    out: [],
    err: [],
    stdout(text: string) {
      this.out.push(text);
    },
    stderr(text: string) {
      this.err.push(text);
    },
    prompt: () => Promise.reject(new Error('not used')),
    promptPassword: () => Promise.reject(new Error('not used')),
    readStdin: () => Promise.reject(new Error('not used')),
  };
}

describe('runWhoami', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await chmod(dir, 0o700).catch(() => undefined);
      await chmod(join(dir, 'patches'), 0o700).catch(() => undefined);
      await chmod(join(dir, 'patches', 'credentials.json'), 0o600).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function seedCredential(
    xdgConfigHome: string,
    refreshToken = 'refresh-1',
  ): Promise<string> {
    const credPath = join(xdgConfigHome, 'patches', 'credentials.json');
    const store = new FileCredentialStore({
      allowInsecure: true,
      path: credPath,
      warn: () => undefined,
    });
    await store.set({
      nodeOrigin: TARGET,
      userId: 'u1',
      actorHandle: 'alice',
      refreshToken,
      refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    return credPath;
  }

  it('persists rotated refresh tokens across consecutive whoami runs', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-whoami-ok-'));
    const credPath = await seedCredential(dir, 'refresh-1');
    const refreshSession = vi.fn().mockResolvedValue({
      session: makeSession({
        actor: makeActor({ id: 'u1', handle: 'alice' }),
        accessToken: 'acc-2',
        accessExpiresAt: fromDate(new Date(Date.now() + 60_000)),
        refreshToken: 'refresh-2',
        refreshExpiresAt: fromDate(new Date(Date.now() + 86_400_000)),
        emailVerified: true,
      }),
    });
    const fakeApi = { refreshSession, close: vi.fn() } as unknown as PatchesApi;
    const io = makeIo();

    const exitCode = await runWhoami(['--allow-insecure-credential-file'], {
      io,
      env: { XDG_CONFIG_HOME: dir },
      target: TARGET,
      insecure: true,
      createApi: () => fakeApi,
    });

    expect(exitCode).toBe(0);
    expect(io.out.join('')).toContain('@alice on 127.0.0.1:50051 (email verified)');
    const saved = JSON.parse(await readFile(credPath, 'utf8')) as Array<{ refreshToken: string }>;
    expect(saved[0]?.refreshToken).toBe('refresh-2');
  });

  it('reports permission denied (NOT "Not signed in") when credentials.json is chmod 0000', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-whoami-perm-'));
    const credPath = await seedCredential(dir);
    await chmod(credPath, 0o000);
    const fakeApi = { refreshSession: vi.fn(), close: vi.fn() } as unknown as PatchesApi;
    const io = makeIo();

    const exitCode = await runWhoami(['--allow-insecure-credential-file'], {
      io,
      env: { XDG_CONFIG_HOME: dir },
      target: TARGET,
      insecure: true,
      createApi: () => fakeApi,
    });

    expect(exitCode).toBe(1);
    expect(io.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(io.err.join('')).not.toContain('Not signed in');
    expect(io.err.join('')).not.toContain('    at ');
  });

  it('reports unreachable service (NOT "Not signed in") and preserves stored credentials when server is down', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-whoami-down-'));
    const credPath = await seedCredential(dir, 'keep-me');
    const fakeApi = {
      refreshSession: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('connect ECONNREFUSED'), { code: Code.Unavailable }),
        ),
      close: vi.fn(),
    } as unknown as PatchesApi;
    const io = makeIo();

    const exitCode = await runWhoami(['--allow-insecure-credential-file'], {
      io,
      env: { XDG_CONFIG_HOME: dir },
      target: TARGET,
      insecure: true,
      createApi: () => fakeApi,
    });

    expect(exitCode).toBe(1);
    expect(io.err.join('')).toContain("Can't reach");
    expect(io.err.join('')).not.toContain('Not signed in');
    const saved = JSON.parse(await readFile(credPath, 'utf8')) as Array<{ refreshToken: string }>;
    expect(saved[0]?.refreshToken).toBe('keep-me');
  });

  it('reports "Not signed in" only when no credential is stored or server rejects the token', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-whoami-signedout-'));
    const fakeApi = { refreshSession: vi.fn(), close: vi.fn() } as unknown as PatchesApi;
    const io = makeIo();

    const exitCode = await runWhoami(['--allow-insecure-credential-file'], {
      io,
      env: { XDG_CONFIG_HOME: dir },
      target: TARGET,
      insecure: true,
      createApi: () => fakeApi,
    });

    expect(exitCode).toBe(1);
    expect(io.err.join('')).toContain('Not signed in');
  });
});
