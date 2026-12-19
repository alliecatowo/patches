import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Code } from '@connectrpc/connect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { PASSWORD_AUTH_MODE } from '../api/wire/enums.js';
import { fromDate } from '../api/wire/time.js';
import { makeActor, makeSession } from '../test/wire-fixtures.js';
import type { CliIo } from './io.js';
import { parseRegisterFlags, runRegister } from './register.js';

function makeIo(options: { isTTY?: boolean; stdin?: string } = {}): CliIo & {
  out: string[];
  err: string[];
  promptMock: ReturnType<typeof vi.fn<CliIo['prompt']>>;
  promptPasswordMock: ReturnType<typeof vi.fn<CliIo['promptPassword']>>;
} {
  const promptMock = vi.fn<CliIo['prompt']>(() => Promise.resolve(''));
  const promptPasswordMock = vi.fn<CliIo['promptPassword']>(() => Promise.resolve(''));
  return {
    isTTY: options.isTTY ?? false,
    out: [],
    err: [],
    stdout(text: string) {
      this.out.push(text);
    },
    stderr(text: string) {
      this.err.push(text);
    },
    prompt: promptMock,
    promptPassword: promptPasswordMock,
    promptMock,
    promptPasswordMock,
    readStdin: () => Promise.resolve(options.stdin ?? 'valid-password-123'),
  };
}

describe('parseRegisterFlags', () => {
  it('accepts --allow-insecure-credential-file cleanly alongside register flags', () => {
    const parsed = parseRegisterFlags([
      '--allow-insecure-credential-file',
      '--handle',
      'alice',
      '--email',
      'alice@example.test',
      '--password-stdin',
    ]);
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;
    expect(parsed.handle).toBe('alice');
    expect(parsed.email).toBe('alice@example.test');
    expect(parsed.passwordStdin).toBe(true);
  });
});

describe('runRegister defensive behavior', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await chmod(dir, 0o700).catch(() => undefined);
      await chmod(join(dir, 'patches'), 0o700).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('fails fast before prompting when getAuthPolicy hits a connection or TLS error', async () => {
    const io = makeIo({ isTTY: true });
    const tlsError = Object.assign(
      new Error('write EPROTO 40F7:SSL routines:ssl3_get_record:wrong version number'),
      { code: 'ERR_SSL_WRONG_VERSION_NUMBER' },
    );
    const fakeApi = {
      getAuthPolicy: vi.fn().mockRejectedValue(tlsError),
      close: vi.fn(),
    } as unknown as PatchesApi;

    const exitCode = await runRegister(['--allow-insecure-credential-file'], {
      io,
      env: {},
      target: '127.0.0.1:50051',
      insecure: false,
      createApi: () => fakeApi,
    });

    expect(exitCode).toBe(1);
    expect(io.promptMock).not.toHaveBeenCalled();
    expect(io.promptPasswordMock).not.toHaveBeenCalled();
    expect(io.err.join('')).toContain('--insecure');
    expect(io.err.join('')).not.toContain('40F7');
  });

  it('still tolerates UNIMPLEMENTED from getAuthPolicy on older servers', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-register-unimpl-'));
    const io = makeIo();
    const fakeApi = {
      getAuthPolicy: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('unimplemented'), { code: Code.Unimplemented })),
      getNodePolicy: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('unimplemented'), { code: Code.Unimplemented })),
      register: vi.fn().mockResolvedValue({
        session: makeSession({
          actor: makeActor({ id: 'u1', handle: 'alice' }),
          accessToken: 'acc-1',
          accessExpiresAt: fromDate(new Date(Date.now() + 60_000)),
          refreshToken: 'ref-1',
          refreshExpiresAt: fromDate(new Date(Date.now() + 86_400_000)),
        }),
      }),
      close: vi.fn(),
    } as unknown as PatchesApi;

    const exitCode = await runRegister(
      ['--handle', 'alice', '--password-stdin', '--allow-insecure-credential-file'],
      {
        io,
        env: { XDG_CONFIG_HOME: dir },
        target: '127.0.0.1:50051',
        insecure: true,
        createApi: () => fakeApi,
      },
    );

    expect(exitCode).toBe(0);
    expect(io.out.join('')).toContain('Registered as @alice');
  });

  it('exits 1 without claiming registration succeeded when credential storage is read-only', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-register-ro-'));
    await chmod(dir, 0o500);
    const io = makeIo();
    const fakeApi = {
      getAuthPolicy: vi.fn().mockResolvedValue({ passwordAuth: PASSWORD_AUTH_MODE.OPTIONAL }),
      getNodePolicy: vi
        .fn()
        .mockResolvedValue({ policy: { privacyNoticeVersion: 1, privacyNoticeSummary: '' } }),
      register: vi.fn().mockResolvedValue({
        session: makeSession({
          actor: makeActor({ id: 'u1', handle: 'alice' }),
          accessToken: 'acc-1',
          accessExpiresAt: fromDate(new Date(Date.now() + 60_000)),
          refreshToken: 'ref-1',
          refreshExpiresAt: fromDate(new Date(Date.now() + 86_400_000)),
        }),
      }),
      close: vi.fn(),
    } as unknown as PatchesApi;

    const exitCode = await runRegister(
      ['--handle', 'alice', '--password-stdin', '--allow-insecure-credential-file'],
      {
        io,
        env: { XDG_CONFIG_HOME: dir },
        target: '127.0.0.1:50051',
        insecure: true,
        createApi: () => fakeApi,
      },
    );

    expect(exitCode).toBe(1);
    expect(io.out.join('')).not.toContain('Registered as');
    expect(io.out.join('')).not.toContain('Logged in');
    expect(io.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(io.err.join('')).not.toContain('    at ');
  });
});
