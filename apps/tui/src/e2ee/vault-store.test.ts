import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { encodeRatchetState } from '@patches/crypto';

import {
  GuardedFileVaultKeyProvider,
  KeyringVaultKeyProvider,
  type KeyringModuleLike,
} from './vault-key-providers.js';
import {
  defaultVaultFileOperations,
  type VaultFileHandle,
  type VaultFileOperations,
} from './vault-file-operations.js';
import {
  VaultCorruptionError,
  VaultLockError,
  VaultRollbackError,
  VaultTransactionError,
} from './vault-errors.js';
import { FileVaultStore, MemoryVaultStore } from './vault-store.js';
import { MemoryVaultFs, TEST_ACCOUNT, fakeKeyring, testRatchetState } from './test-support.js';

const VAULT_PATH = '/cfg/patches/e2ee/test.vault';
const RECORD_A = encodeRatchetState(testRatchetState());
const RECORD_B = encodeRatchetState(testRatchetState());
const RECORD_C = encodeRatchetState(testRatchetState());

interface Harness {
  readonly fs: MemoryVaultFs;
  readonly keyring: KeyringModuleLike;
  readonly entries: Map<string, string>;
  store(): FileVaultStore;
  open(): Promise<FileVaultStore>;
}

function harness(path = VAULT_PATH): Harness {
  const fs = new MemoryVaultFs();
  const { keyring, entries } = fakeKeyring();
  const store = () =>
    new FileVaultStore({
      provider: new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring }),
      account: TEST_ACCOUNT,
      path,
      fileOperations: fs,
    });
  return {
    fs,
    keyring,
    entries,
    store,
    open: async () => {
      const opened = store();
      await opened.open();
      return opened;
    },
  };
}

describe('FileVaultStore basics', () => {
  it('opens fresh (no file, anchor at 0) with an empty document', async () => {
    const h = harness();
    const store = await h.open();
    expect(await store.listSessions()).toEqual([]);
    expect(await store.getRecord('missing')).toBeUndefined();
    store.close();
  });

  it('round-trips records across store instances on the same files', async () => {
    const h = harness();
    const first = await h.open();
    await first.updateRecord('s1', RECORD_A);
    await first.updateRecord('s2', RECORD_B);
    first.close();

    const second = await h.open();
    expect(await second.listSessions()).toEqual(['s1', 's2']);
    expect(await second.getRecord('s1')).toEqual(RECORD_A);
    expect(await second.getRecord('s2')).toEqual(RECORD_B);
    await second.deleteRecord('s1');
    second.close();

    const third = await h.open();
    expect(await third.listSessions()).toEqual(['s2']);
    third.close();
  });

  it('commits a primary record and associated opaque records atomically in one generation', async () => {
    const h = harness();
    const first = await h.open();
    const metaA = new Uint8Array([1, 2, 3]);
    const metaB = new Uint8Array([4, 5, 6]);
    await first.updateRecord(
      's1',
      RECORD_A,
      new Map([
        ['\0meta-a', metaA],
        ['\0meta-b', metaB],
      ]),
    );
    first.close();

    const reopened = h.store();
    const info = await reopened.open();
    expect(info.generation).toBe(1);
    expect(await reopened.getRecord('s1')).toEqual(RECORD_A);
    expect(await reopened.getRecord('\0meta-a')).toEqual(metaA);
    expect(await reopened.getRecord('\0meta-b')).toEqual(metaB);
    reopened.close();
  });

  it('rejects self-collision and pending staged keys on multi-record updateRecord without mutating anything', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    await store.updateRecord('s2', RECORD_B);
    await store.stageRecord('s2', RECORD_C);

    await expect(
      store.updateRecord('s1', RECORD_B, new Map([['s1', RECORD_C]])),
    ).rejects.toBeInstanceOf(VaultTransactionError);
    await expect(
      store.updateRecord('s1', RECORD_B, new Map([['s2', RECORD_C]])),
    ).rejects.toBeInstanceOf(VaultTransactionError);
    await expect(
      store.updateRecord('s2', RECORD_B, new Map([['\0meta', new Uint8Array([9])]])),
    ).rejects.toBeInstanceOf(VaultTransactionError);

    expect(await store.getRecord('s1')).toEqual(RECORD_A);
    expect(await store.getRecord('s2')).toEqual(RECORD_B);
    expect(await store.getRecord('\0meta')).toBeUndefined();
    store.close();
  });

  it('writes the vault owner-only, with no plaintext state or session ids on disk', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'patches-vault-'));
    try {
      const { keyring } = fakeKeyring();
      const store = new FileVaultStore({
        provider: new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring }),
        account: TEST_ACCOUNT,
        path: join(dir, 'vault.bin'),
        fileOperations: defaultVaultFileOperations(),
      });
      await store.open();
      await store.updateRecord('s1', RECORD_A);
      store.close();

      const stats = await stat(join(dir, 'vault.bin'));
      expect(stats.mode & 0o777).toBe(0o600);
      const onDisk = await readFile(join(dir, 'vault.bin'));
      expect(onDisk.indexOf(RECORD_A)).toBe(-1);
      expect(onDisk.indexOf(new TextEncoder().encode('s1'))).toBe(-1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('FileVaultStore staged-send transaction', () => {
  it('stage then confirm promotes the staged state', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    await store.stageRecord('s1', RECORD_B);
    await store.confirmRecord('s1');
    expect(await store.getRecord('s1')).toEqual(RECORD_B);
    store.close();
  });

  it('confirm may carry a successor derived from the staged state', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    await store.stageRecord('s1', RECORD_B);
    await store.confirmRecord('s1', RECORD_C);
    expect(await store.getRecord('s1')).toEqual(RECORD_C);
    store.close();
  });

  it('refuses double staging and plain updates over a pending stage', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    await store.stageRecord('s1', RECORD_B);
    await expect(store.stageRecord('s1', RECORD_C)).rejects.toBeInstanceOf(VaultTransactionError);
    await expect(store.updateRecord('s1', RECORD_C)).rejects.toBeInstanceOf(VaultTransactionError);
    store.close();
  });

  it('refuses staging an unknown session', async () => {
    const h = harness();
    const store = await h.open();
    await expect(store.stageRecord('ghost', RECORD_A)).rejects.toBeInstanceOf(
      VaultTransactionError,
    );
    store.close();
  });

  it('adopts a pending staged send on reopen and reports it — old live never returns', async () => {
    const h = harness();
    const crashed = await h.open();
    await crashed.updateRecord('s1', RECORD_A);
    await crashed.stageRecord('s1', RECORD_B);
    crashed.close(); // crash between the durable stage and the confirm/send

    const recovered = h.store();
    const info = await recovered.open();
    expect(info.adoptedStagedSessions).toEqual(['s1']);
    expect(await recovered.getRecord('s1')).toEqual(RECORD_B);
    recovered.close();

    // The adoption commit is durable: a second reopen reports nothing left to adopt.
    const again = h.store();
    expect((await again.open()).adoptedStagedSessions).toEqual([]);
    expect(await again.getRecord('s1')).toEqual(RECORD_B);
    again.close();
  });
});

describe('FileVaultStore crash windows', () => {
  it('a torn temp write (crash before rename) loses nothing committed', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);

    h.fs.crashAt = 'rename';
    await expect(store.updateRecord('s1', RECORD_B)).rejects.toThrow();
    store.close();

    const reopened = await h.open();
    expect(await reopened.getRecord('s1')).toEqual(RECORD_A);
    expect([...h.fs.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);
    reopened.close();
  });

  it('a crash after rename but before the anchor update is adopted, not flagged', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);

    h.fs.crashAt = 'syncDirectory';
    await expect(store.updateRecord('s1', RECORD_B)).rejects.toThrow();
    store.close();

    const reopened = await h.open();
    expect(await reopened.getRecord('s1')).toEqual(RECORD_B);
    reopened.close();
  });

  it('a crash before the file commit leaves the previous state intact', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);

    h.fs.crashAt = 'write';
    await expect(store.updateRecord('s1', RECORD_B)).rejects.toThrow();
    store.close();

    const reopened = await h.open();
    expect(await reopened.getRecord('s1')).toEqual(RECORD_A);
    reopened.close();
  });

  it('a crash before rename during a multi-record update rolls back both primary and associated records', async () => {
    const h = harness();
    const store = await h.open();
    const beforeMeta = new Uint8Array([10]);
    const afterMeta = new Uint8Array([20]);
    await store.updateRecord('s1', RECORD_A, new Map([['\0meta', beforeMeta]]));

    h.fs.crashAt = 'rename';
    await expect(
      store.updateRecord(
        's1',
        RECORD_B,
        new Map([
          ['\0meta', afterMeta],
          ['\0added', new Uint8Array([30])],
        ]),
      ),
    ).rejects.toThrow();

    // Neither in-memory state nor on-disk state mutated on the failed commit.
    expect(await store.getRecord('s1')).toEqual(RECORD_A);
    expect(await store.getRecord('\0meta')).toEqual(beforeMeta);
    expect(await store.getRecord('\0added')).toBeUndefined();
    store.close();

    const reopened = await h.open();
    expect(await reopened.getRecord('s1')).toEqual(RECORD_A);
    expect(await reopened.getRecord('\0meta')).toEqual(beforeMeta);
    expect(await reopened.getRecord('\0added')).toBeUndefined();
    reopened.close();
  });
});

describe('FileVaultStore rollback detection', () => {
  it('refuses an older vault file (restored backup) and releases the lock', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    const backup = h.fs.files.get(VAULT_PATH)?.slice();
    await store.updateRecord('s1', RECORD_B); // generation and anchor advance
    store.close();

    h.fs.files.set(VAULT_PATH, backup ?? new Uint8Array()); // restore the old file

    await expect(h.store().open()).rejects.toBeInstanceOf(VaultRollbackError);
    // Fail-closed must not leave the vault permanently locked.
    expect(h.fs.files.has(`${VAULT_PATH}.lock`)).toBe(false);
  });

  it('refuses a vanished vault file when the anchor says commits existed', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    store.close();
    h.fs.files.delete(VAULT_PATH);

    await expect(h.store().open()).rejects.toBeInstanceOf(VaultRollbackError);
  });

  it('an unchanged vault reopens cleanly after commits', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    store.close();
    await expect(h.open()).resolves.toBeTruthy();
  });
});

describe('FileVaultStore corruption', () => {
  it('fails closed on a flipped byte and does not reset silently', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    store.close();

    const flipped = h.fs.files.get(VAULT_PATH)?.slice() ?? new Uint8Array();
    const last = flipped.length - 1;
    flipped[last] = (flipped[last] ?? 0) ^ 0xff;
    h.fs.files.set(VAULT_PATH, flipped);

    await expect(h.store().open()).rejects.toBeInstanceOf(VaultCorruptionError);
    expect(h.fs.files.has(`${VAULT_PATH}.lock`)).toBe(false);
  });
});

describe('FileVaultStore single-owner lock', () => {
  it('blocks a second open while the owner lives, then frees on close', async () => {
    const h = harness();
    const owner = await h.open();
    await expect(h.store().open()).rejects.toBeInstanceOf(VaultLockError);
    owner.close();
    await expect(h.open()).resolves.toBeTruthy();
  });

  it('steals a stale lock left by a dead process', async () => {
    const h = harness();
    const store = await h.open();
    store.close();
    // Forge a lock as if a process crashed without cleanup: pid 999999 is dead.
    h.fs.files.set(`${VAULT_PATH}.lock`, new TextEncoder().encode('999999\n'));
    const reopened = await h.open();
    expect(await reopened.listSessions()).toEqual([]);
    reopened.close();
  });
});

describe('FileVaultStore wipe', () => {
  it('removes the database, temps, lock, and keyring anchor; a fresh vault starts clean', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);
    await store.stageRecord('s1', RECORD_B);
    await store.wipe();
    store.close();

    expect(h.fs.files.has(VAULT_PATH)).toBe(false);
    expect([...h.fs.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);
    expect(h.entries.size).toBe(0);

    const fresh = await h.open();
    expect(await fresh.listSessions()).toEqual([]);
    await fresh.updateRecord('s1', RECORD_A);
    fresh.close();
  });

  it('is idempotent on an empty vault', async () => {
    const h = harness();
    const store = await h.open();
    await store.wipe();
    await expect(store.wipe()).resolves.toBeUndefined();
    store.close();
  });

  it('leaves the store unusable until reopened', async () => {
    const h = harness();
    const store = await h.open();
    await store.wipe();
    await expect(store.listSessions()).rejects.toBeInstanceOf(VaultTransactionError);
    store.close();
  });
});

describe('MemoryVaultStore', () => {
  it('enforces the same staged-send transaction semantics', async () => {
    const store = new MemoryVaultStore();
    await store.open();
    await store.updateRecord('s1', RECORD_A);
    await store.stageRecord('s1', RECORD_B);
    await expect(store.stageRecord('s1', RECORD_C)).rejects.toBeInstanceOf(VaultTransactionError);
    await expect(store.updateRecord('s1', RECORD_C)).rejects.toBeInstanceOf(VaultTransactionError);
    await store.confirmRecord('s1');
    expect(await store.getRecord('s1')).toEqual(RECORD_B);
    await store.wipe();
    expect(await store.listSessions()).toEqual([]);
    store.close();
  });

  it('refuses use before open and after close', async () => {
    const unopened = new MemoryVaultStore();
    await expect(unopened.listSessions()).rejects.toBeInstanceOf(VaultTransactionError);
    const store = new MemoryVaultStore();
    await store.open();
    store.close();
    await expect(store.listSessions()).rejects.toBeInstanceOf(VaultTransactionError);
  });

  it('supports atomic multi-record updateRecord and enforces collision/staged rules', async () => {
    const store = new MemoryVaultStore();
    await store.open();
    await store.updateRecord('s1', RECORD_A, new Map([['\0meta', new Uint8Array([1, 2])]]));
    expect(await store.getRecord('s1')).toEqual(RECORD_A);
    expect(await store.getRecord('\0meta')).toEqual(new Uint8Array([1, 2]));

    await expect(
      store.updateRecord('s1', RECORD_B, new Map([['s1', RECORD_C]])),
    ).rejects.toBeInstanceOf(VaultTransactionError);

    await store.stageRecord('s1', RECORD_B);
    await expect(
      store.updateRecord('s2', RECORD_C, new Map([['s1', RECORD_C]])),
    ).rejects.toBeInstanceOf(VaultTransactionError);
    expect(await store.getRecord('s2')).toBeUndefined();
    store.close();
  });

  it('serializes concurrent updateRecord calls without losing writes', async () => {
    const store = new MemoryVaultStore();
    await store.open();
    await Promise.all([
      store.updateRecord('s1', RECORD_A),
      store.updateRecord('s2', RECORD_B),
      store.updateRecord('s3', RECORD_C),
    ]);
    expect((await store.listSessions()).sort()).toEqual(['s1', 's2', 's3']);
    expect(await store.getRecord('s1')).toEqual(RECORD_A);
    expect(await store.getRecord('s2')).toEqual(RECORD_B);
    expect(await store.getRecord('s3')).toEqual(RECORD_C);
    store.close();
  });
});

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class YieldingVaultFs implements VaultFileOperations {
  readonly base = new MemoryVaultFs();

  async mkdir(path: string, _options: { recursive: true; mode: number }): Promise<unknown> {
    await yieldTick();
    return this.base.mkdir(path);
  }
  async openWriteExclusive(path: string, mode: number): Promise<VaultFileHandle> {
    await yieldTick();
    const handle = await this.base.openWriteExclusive(path, mode);
    return {
      async writeFile(data: Uint8Array): Promise<void> {
        await yieldTick();
        await handle.writeFile(data);
      },
      async sync(): Promise<void> {
        await yieldTick();
        await handle.sync();
      },
      async close(): Promise<void> {
        await yieldTick();
        await handle.close();
      },
    };
  }
  async readFile(path: string): Promise<Uint8Array> {
    await yieldTick();
    return this.base.readFile(path);
  }
  async rename(from: string, to: string): Promise<void> {
    await yieldTick();
    await this.base.rename(from, to);
  }
  async readdir(path: string): Promise<string[]> {
    await yieldTick();
    return this.base.readdir(path);
  }
  async rm(path: string, _options: { force: true }): Promise<void> {
    await yieldTick();
    await this.base.rm(path);
  }
  async chmod(path: string, mode: number): Promise<void> {
    await yieldTick();
    await this.base.chmod(path, mode);
  }
  async syncDirectory(_path: string): Promise<void> {
    await yieldTick();
    await this.base.syncDirectory();
  }
  isProcessAlive(pid: number): boolean {
    return this.base.isProcessAlive(pid);
  }
}

describe('FileVaultStore concurrency', () => {
  it('serializes concurrent updateRecord calls with async fs yields, strictly monotonic generations, zero data loss, and no orphan temps', async () => {
    const fs = new YieldingVaultFs();
    const keyPath = '/cfg/patches/e2ee/keys/concurrent.key';
    const vaultPath = '/cfg/patches/e2ee/concurrent.vault';
    const observedGenerations: number[] = [];
    const makeProvider = () => {
      const inner = new GuardedFileVaultKeyProvider({
        account: TEST_ACCOUNT,
        allowInsecure: true,
        path: keyPath,
        fileOperations: fs,
        warn: () => undefined,
      });
      return {
        persistent: inner.persistent,
        loadOrCreate: () => inner.loadOrCreate(),
        advanceGeneration: async (generation: number) => {
          observedGenerations.push(generation);
          await inner.advanceGeneration(generation);
        },
        delete: () => inner.delete(),
      };
    };

    const store = new FileVaultStore({
      provider: makeProvider(),
      account: TEST_ACCOUNT,
      path: vaultPath,
      fileOperations: fs,
    });
    await store.open();

    const meta = new Uint8Array([7, 8, 9]);
    await Promise.all([
      store.updateRecord('s1', RECORD_A),
      store.updateRecord('s2', RECORD_B),
      store.updateRecord('s3', RECORD_C),
      store.updateRecord('\0meta', meta),
    ]);

    expect(observedGenerations).toEqual([1, 2, 3, 4]);
    expect((await store.listSessions()).sort()).toEqual(['\0meta', 's1', 's2', 's3'].sort());
    expect(await store.getRecord('s1')).toEqual(RECORD_A);
    expect(await store.getRecord('s2')).toEqual(RECORD_B);
    expect(await store.getRecord('s3')).toEqual(RECORD_C);
    expect(await store.getRecord('\0meta')).toEqual(meta);
    store.close();

    // Wait one tick so the best-effort lock unlink in close() settles before asserting files.
    await yieldTick();
    expect([...fs.base.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);

    const reopened = new FileVaultStore({
      provider: makeProvider(),
      account: TEST_ACCOUNT,
      path: vaultPath,
      fileOperations: fs,
    });
    const info = await reopened.open();
    expect(info.generation).toBe(4);
    expect(info.discardedTempFiles).toEqual([]);
    expect(await reopened.getRecord('s1')).toEqual(RECORD_A);
    expect(await reopened.getRecord('s2')).toEqual(RECORD_B);
    expect(await reopened.getRecord('s3')).toEqual(RECORD_C);
    expect(await reopened.getRecord('\0meta')).toEqual(meta);
    reopened.close();
  });

  it('on commit failure cleans up only its own temporary file and leaves unrelated active temps untouched', async () => {
    const h = harness();
    const store = await h.open();
    await store.updateRecord('s1', RECORD_A);

    const liveOtherPid = process.pid + 10_001;
    h.fs.alivePids.add(liveOtherPid);
    const otherActiveTemp = `${VAULT_PATH}.${String(liveOtherPid)}.active.tmp`;
    h.fs.files.set(otherActiveTemp, new TextEncoder().encode('other-writer'));

    h.fs.crashAt = 'rename';
    await expect(store.updateRecord('s1', RECORD_B)).rejects.toThrow();
    expect(h.fs.files.has(otherActiveTemp)).toBe(true);
    expect([...h.fs.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([otherActiveTemp]);
    store.close();
  });
});
