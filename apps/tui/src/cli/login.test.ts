import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { fromDate } from '../api/wire/time.js';
import { makeActor, makeSession } from '../test/wire-fixtures.js';
import type { CliIo } from './io.js';
import { parseLoginFlags, runLogin } from './login.js';

function makeIo(stdin = 's3cret-pass'): CliIo & { out: string[]; err: string[] } {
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
    prompt: () => Promise.reject(new Error('prompt not expected')),
    promptPassword: () => Promise.reject(new Error('promptPassword not expected')),
    readStdin: () => Promise.resolve(stdin),
  };
}

describe('parseLoginFlags', () => {
  it('defaults to no mode selected', () => {
    const flags = parseLoginFlags([]);
    expect('error' in flags).toBe(false);
    if ('error' in flags) return;
    expect(flags).toMatchObject({ ssh: false, password: false, recovery: false });
  });

  it('accepts --recovery (P15-003)', () => {
    const flags = parseLoginFlags(['--recovery', '--email-or-handle', 'alice']);
    expect('error' in flags).toBe(false);
    if ('error' in flags) return;
    expect(flags.recovery).toBe(true);
    expect(flags.emailOrHandle).toBe('alice');
  });

  it('accepts --allow-insecure-credential-file without reporting an unknown option', () => {
    const flags = parseLoginFlags([
      '--password',
      '--email-or-handle',
      'alice',
      '--allow-insecure-credential-file',
    ]);
    expect('error' in flags).toBe(false);
    if ('error' in flags) return;
    expect(flags.password).toBe(true);
    expect(flags.emailOrHandle).toBe('alice');
  });

  it('rejects combining --recovery with --ssh or --password', () => {
    const first = parseLoginFlags(['--recovery', '--ssh']);
    expect('error' in first).toBe(true);
    const second = parseLoginFlags(['--recovery', '--password']);
    expect('error' in second).toBe(true);
  });

  it('still accepts the pre-existing --ssh/--password combination check', () => {
    const flags = parseLoginFlags(['--ssh', '--password']);
    expect('error' in flags).toBe(true);
  });
});

describe('runLogin credential-store error handling', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await chmod(dir, 0o700).catch(() => undefined);
      await chmod(join(dir, 'patches'), 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('exits 1 without claiming sign-in or printing a stack trace when credential dir is read-only', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-login-ro-'));
    await chmod(dir, 0o500);
    const io = makeIo();
    const login = vi.fn().mockResolvedValue({
      session: makeSession({
        actor: makeActor({ id: 'u1', handle: 'alice' }),
        accessToken: 'access-1',
        accessExpiresAt: fromDate(new Date(Date.now() + 60_000)),
        refreshToken: 'refresh-1',
        refreshExpiresAt: fromDate(new Date(Date.now() + 86_400_000)),
      }),
    });
    const fakeApi = { login, close: vi.fn() } as unknown as PatchesApi;

    const exitCode = await runLogin(
      [
        '--password',
        '--email-or-handle',
        'alice',
        '--password-stdin',
        '--allow-insecure-credential-file',
      ],
      {
        io,
        env: { XDG_CONFIG_HOME: dir },
        target: '127.0.0.1:50051',
        insecure: true,
        createApi: () => fakeApi,
      },
    );

    expect(exitCode).toBe(1);
    expect(io.out.join('')).not.toContain('Signed in');
    expect(io.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(io.err.join('')).not.toContain('    at ');
  });
});
