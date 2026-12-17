import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  accountsIndexPath,
  createDefaultCredentialStore,
  credentialsFilePath,
  CredentialStoreBackendError,
  CredentialStorePermissionError,
  FileCredentialStore,
  KeyringCredentialStore,
  MemoryCredentialStore,
  type KeyringModuleLike,
  type StoredCredential,
} from './credential-store.js';

const ALICE: StoredCredential = {
  nodeOrigin: 'patches.example:443',
  userId: 'user-1',
  actorHandle: 'alice',
  refreshToken: 'refresh-alice',
  refreshExpiresAt: '2026-09-01T00:00:00.000Z',
};

const BOB: StoredCredential = {
  nodeOrigin: 'patches.example:443',
  userId: 'user-2',
  actorHandle: 'bob',
  refreshToken: 'refresh-bob',
  refreshExpiresAt: '2026-09-01T00:00:00.000Z',
};

const OTHER_NODE: StoredCredential = {
  nodeOrigin: 'other.example:443',
  userId: 'user-1',
  actorHandle: 'alice',
  refreshToken: 'refresh-alice-other',
  refreshExpiresAt: '2026-09-01T00:00:00.000Z',
};

describe('MemoryCredentialStore', () => {
  it('round-trips a credential by node + user id', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toEqual(ALICE);
  });

  it('resolves the sole account for a node when userId is omitted', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    await expect(store.get(ALICE.nodeOrigin)).resolves.toEqual(ALICE);
  });

  it('refuses to guess when a node has more than one stored account', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    await store.set(BOB);
    await expect(store.get(ALICE.nodeOrigin)).resolves.toBeUndefined();
  });

  it('keeps accounts on different nodes independent, even with the same userId', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    await store.set(OTHER_NODE);
    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toEqual(ALICE);
    await expect(store.get(OTHER_NODE.nodeOrigin, OTHER_NODE.userId)).resolves.toEqual(OTHER_NODE);
  });

  it('never exposes refreshToken from list()', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    const [summary] = await store.list();
    expect(summary).toEqual({
      nodeOrigin: ALICE.nodeOrigin,
      userId: ALICE.userId,
      actorHandle: ALICE.actorHandle,
      refreshExpiresAt: ALICE.refreshExpiresAt,
    });
    expect(summary).not.toHaveProperty('refreshToken');
  });

  it('deletes a stored credential', async () => {
    const store = new MemoryCredentialStore();
    await store.set(ALICE);
    await store.delete(ALICE.nodeOrigin, ALICE.userId);
    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toBeUndefined();
  });
});

describe('FileCredentialStore', () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-credstore-'));
    path = join(dir, 'nested', 'credentials.json');
  });

  afterEach(async () => {
    await chmod(dir, 0o700).catch(() => undefined);
    await chmod(join(dir, 'nested'), 0o700).catch(() => undefined);
    await chmod(path, 0o600).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it('refuses to construct without explicit opt-in', () => {
    expect(() => new FileCredentialStore({ allowInsecure: false, path })).toThrow(
      /allow-insecure-credential-file/,
    );
  });

  it('warns on construction', () => {
    const warnings: string[] = [];
    const store = new FileCredentialStore({
      allowInsecure: true,
      path,
      warn: (m) => warnings.push(m),
    });
    expect(store).toBeInstanceOf(FileCredentialStore);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('plaintext');
  });

  it('persists to disk with mode 0600', async () => {
    const store = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await store.set(ALICE);

    const raw = await readFile(path, 'utf8');
    expect(JSON.parse(raw)).toEqual([ALICE]);

    const stats = await stat(path);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('round-trips get/set/delete/list across separate store instances (same file)', async () => {
    const first = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await first.set(ALICE);
    await first.set(BOB);

    const second = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await expect(second.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toEqual(ALICE);
    await expect(second.list()).resolves.toHaveLength(2);

    await second.delete(ALICE.nodeOrigin, ALICE.userId);
    await expect(second.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toBeUndefined();
    await expect(second.list()).resolves.toHaveLength(1);
  });

  it('starts empty when the file does not exist yet', async () => {
    const store = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.get('nowhere.example', 'nobody')).resolves.toBeUndefined();
  });

  it('throws CredentialStorePermissionError and does not quarantine an unreadable credentials file (chmod 0000)', async () => {
    const store = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await store.set(ALICE);
    await chmod(path, 0o000);

    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).rejects.toMatchObject({
      name: 'CredentialStorePermissionError',
      code: 'EACCES',
      operation: 'read',
      path,
    });
    await expect(store.list()).rejects.toBeInstanceOf(CredentialStorePermissionError);

    const files = await readdir(join(dir, 'nested'));
    expect(files).toEqual(['credentials.json']);

    await chmod(path, 0o600);
    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).resolves.toEqual(ALICE);
  });

  it('throws CredentialStorePermissionError on write when the parent directory is read-only (chmod 0500)', async () => {
    const store = new FileCredentialStore({ allowInsecure: true, path, warn: () => undefined });
    await store.set(ALICE);
    const parent = join(dir, 'nested');
    await chmod(parent, 0o500);

    await expect(store.set(BOB)).rejects.toMatchObject({
      name: 'CredentialStorePermissionError',
      code: 'EACCES',
      operation: 'write',
      path,
    });
  });
});

describe('createDefaultCredentialStore', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-credstore-factory-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns FileCredentialStore directly without probing keyring when allowInsecureFile is true', async () => {
    const probeKeyring = vi.fn().mockResolvedValue(true);
    const warnings: string[] = [];
    const filePath = join(dir, 'credentials.json');

    const store = await createDefaultCredentialStore({
      allowInsecureFile: true,
      filePath,
      probeKeyring,
      warn: (message) => warnings.push(message),
    });

    expect(store).toBeInstanceOf(FileCredentialStore);
    expect(probeKeyring).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('plaintext');
  });

  it('uses OS keyring first when allowInsecureFile is false and keyring is available', async () => {
    const probeKeyring = vi.fn().mockResolvedValue(true);
    const store = await createDefaultCredentialStore({
      allowInsecureFile: false,
      probeKeyring,
      warn: () => undefined,
    });

    expect(probeKeyring).toHaveBeenCalledTimes(1);
    expect(store).toBeInstanceOf(KeyringCredentialStore);
  });

  it('falls back to MemoryCredentialStore (never FileCredentialStore) when keyring is unavailable and allowInsecureFile is false', async () => {
    const warnings: string[] = [];
    const store = await createDefaultCredentialStore({
      allowInsecureFile: false,
      probeKeyring: () => Promise.resolve(false),
      warn: (message) => warnings.push(message),
    });

    expect(store).toBeInstanceOf(MemoryCredentialStore);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('--allow-insecure-credential-file');
  });

  it('honors injected env.HOME and env.XDG_CONFIG_HOME with XDG_CONFIG_HOME taking precedence', async () => {
    const fakeHome = join(dir, 'fake-home');
    const fakeXdg = join(dir, 'fake-xdg');

    expect(credentialsFilePath({ HOME: fakeHome })).toBe(
      join(fakeHome, '.config', 'patches', 'credentials.json'),
    );
    expect(accountsIndexPath({ HOME: fakeHome })).toBe(
      join(fakeHome, '.config', 'patches', 'accounts.json'),
    );
    expect(credentialsFilePath({ HOME: fakeHome, XDG_CONFIG_HOME: fakeXdg })).toBe(
      join(fakeXdg, 'patches', 'credentials.json'),
    );
    expect(accountsIndexPath({ HOME: fakeHome, XDG_CONFIG_HOME: fakeXdg })).toBe(
      join(fakeXdg, 'patches', 'accounts.json'),
    );

    const homeStore = await createDefaultCredentialStore({
      allowInsecureFile: true,
      env: { HOME: fakeHome },
      warn: () => undefined,
    });
    await homeStore.set(ALICE);
    const homeRaw = await readFile(
      join(fakeHome, '.config', 'patches', 'credentials.json'),
      'utf8',
    );
    expect(JSON.parse(homeRaw)).toEqual([ALICE]);

    const xdgStore = await createDefaultCredentialStore({
      allowInsecureFile: true,
      env: { HOME: fakeHome, XDG_CONFIG_HOME: fakeXdg },
      warn: () => undefined,
    });
    await xdgStore.set(BOB);
    const xdgRaw = await readFile(join(fakeXdg, 'patches', 'credentials.json'), 'utf8');
    expect(JSON.parse(xdgRaw)).toEqual([BOB]);
  });
});

describe('KeyringCredentialStore runtime error handling', () => {
  let dir: string;
  let indexPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'patches-keyring-store-'));
    indexPath = join(dir, 'accounts.json');
  });

  afterEach(async () => {
    await chmod(dir, 0o700).catch(() => undefined);
    await chmod(indexPath, 0o600).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  it('surfaces CredentialStoreBackendError when the OS keyring is locked or throws at runtime (never falls back to file)', async () => {
    const lockedKeyring: KeyringModuleLike = {
      Entry: class {
        getPassword(): string | null {
          throw new Error('User interaction is not allowed');
        }
        setPassword(): void {
          throw new Error('Keychain is locked');
        }
        deletePassword(): boolean {
          throw new Error('Keychain is locked');
        }
      },
    };
    const store = new KeyringCredentialStore({ indexPath, keyring: lockedKeyring });

    await expect(store.set(ALICE)).rejects.toBeInstanceOf(CredentialStoreBackendError);
    await expect(store.list()).resolves.toEqual([]);

    await writeFile(
      indexPath,
      JSON.stringify({
        accounts: [
          {
            nodeOrigin: ALICE.nodeOrigin,
            userId: ALICE.userId,
            actorHandle: ALICE.actorHandle,
            refreshExpiresAt: ALICE.refreshExpiresAt,
          },
        ],
      }),
    );
    await expect(store.get(ALICE.nodeOrigin, ALICE.userId)).rejects.toBeInstanceOf(
      CredentialStoreBackendError,
    );
    await expect(store.delete(ALICE.nodeOrigin, ALICE.userId)).rejects.toBeInstanceOf(
      CredentialStoreBackendError,
    );
  });
});
