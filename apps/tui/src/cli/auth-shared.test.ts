import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CredentialStoreBackendError,
  CredentialStorePermissionError,
  FileCredentialStore,
} from '../auth/credential-store.js';
import { runAccounts } from './accounts.js';
import {
  ALLOW_INSECURE_CREDENTIAL_FILE_FLAG,
  isAllowInsecureCredentialFile,
  openCredentialStore,
  reportAuthError,
  stripSharedAuthFlags,
} from './auth-shared.js';
import type { CliIo } from './io.js';
import { parseLogoutFlags, runLogout } from './logout.js';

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

describe('auth-shared helpers', () => {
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

  it('recognises --allow-insecure-credential-file and PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE=1', () => {
    expect(isAllowInsecureCredentialFile([ALLOW_INSECURE_CREDENTIAL_FILE_FLAG], {})).toBe(true);
    expect(isAllowInsecureCredentialFile([], { PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE: '1' })).toBe(
      true,
    );
    expect(isAllowInsecureCredentialFile([], { PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE: '0' })).toBe(
      false,
    );
    expect(isAllowInsecureCredentialFile([], {})).toBe(false);
  });

  it('stripSharedAuthFlags removes --allow-insecure-credential-file regardless of position', () => {
    expect(
      stripSharedAuthFlags([ALLOW_INSECURE_CREDENTIAL_FILE_FLAG, '--all', '--user', 'u1']),
    ).toEqual(['--all', '--user', 'u1']);
    expect(parseLogoutFlags(['--all', ALLOW_INSECURE_CREDENTIAL_FILE_FLAG])).toEqual({
      all: true,
      help: false,
    });
  });

  it('openCredentialStore emits newline-terminated warning and uses FileCredentialStore when opted in', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-auth-shared-'));
    const io = makeIo();
    const store = await openCredentialStore(io, { XDG_CONFIG_HOME: dir }, [
      ALLOW_INSECURE_CREDENTIAL_FILE_FLAG,
    ]);
    expect(store).toBeInstanceOf(FileCredentialStore);
    expect(io.err.join('')).toContain('plaintext');
    expect(io.err.join('').endsWith('\n')).toBe(true);
  });

  it('reportAuthError prints credential store errors cleanly without misreporting a server error or stack trace', () => {
    const io = makeIo();
    reportAuthError(
      io,
      new CredentialStorePermissionError('read', '/tmp/credentials.json', 'EACCES'),
      '127.0.0.1:50051',
    );
    expect(io.err.join('')).toContain('permission denied');
    expect(io.err.join('')).not.toContain('server hit an unexpected problem');
    expect(io.err.join('')).not.toContain('    at ');

    const io2 = makeIo();
    reportAuthError(
      io2,
      new CredentialStoreBackendError('read', new Error('Keychain locked\n    at secret.js:1:1')),
      '127.0.0.1:50051',
    );
    expect(io2.err.join('')).toContain('Keychain locked');
    expect(io2.err.join('')).not.toContain('    at ');
  });

  it('accounts and logout report permission-denied credential files cleanly with exit code 1', async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-auth-denied-'));
    const patchesDir = join(dir, 'patches');
    const credPath = join(patchesDir, 'credentials.json');
    const store = new FileCredentialStore({
      allowInsecure: true,
      path: credPath,
      warn: () => undefined,
    });
    await store.set({
      nodeOrigin: '127.0.0.1:50051',
      userId: 'u1',
      actorHandle: 'alice',
      refreshToken: 'tok',
      refreshExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    await chmod(credPath, 0o000);

    const accountsIo = makeIo();
    const accountsExit = await runAccounts([ALLOW_INSECURE_CREDENTIAL_FILE_FLAG], {
      io: accountsIo,
      env: { XDG_CONFIG_HOME: dir },
    });
    expect(accountsExit).toBe(1);
    expect(accountsIo.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(accountsIo.err.join('')).not.toContain('    at ');

    const logoutIo = makeIo();
    const logoutExit = await runLogout(['--all', ALLOW_INSECURE_CREDENTIAL_FILE_FLAG], {
      io: logoutIo,
      env: { XDG_CONFIG_HOME: dir },
      target: '127.0.0.1:50051',
      insecure: true,
    });
    expect(logoutExit).toBe(1);
    expect(logoutIo.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(logoutIo.err.join('')).not.toContain('    at ');

    // Also verify write-denied credential directory (0500) fails cleanly on logout --all.
    await chmod(credPath, 0o600);
    await chmod(patchesDir, 0o500);
    const writeDeniedLogoutIo = makeIo();
    const writeDeniedLogoutExit = await runLogout(['--all', ALLOW_INSECURE_CREDENTIAL_FILE_FLAG], {
      io: writeDeniedLogoutIo,
      env: { XDG_CONFIG_HOME: dir },
      target: '127.0.0.1:50051',
      insecure: true,
    });
    expect(writeDeniedLogoutExit).toBe(1);
    expect(writeDeniedLogoutIo.err.join('')).toMatch(/permission denied|EACCES/i);
    expect(writeDeniedLogoutIo.err.join('')).not.toContain('    at ');
  });
});
