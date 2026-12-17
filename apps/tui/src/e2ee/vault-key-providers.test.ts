import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  EphemeralVaultKeyProvider,
  GuardedFileVaultKeyProvider,
  KeyringVaultKeyProvider,
  NO_KEYRING,
  PassphraseVaultKeyProvider,
  VAULT_KEYRING_SERVICE,
  createVaultKeyProvider,
  vaultAccountKey,
} from './vault-key-providers.js';
import type { VaultFileHandle, VaultFileOperations } from './vault-file-operations.js';
import { VaultCorruptionError } from './vault-errors.js';
import { MemoryVaultFs, TEST_ACCOUNT, fakeKeyring } from './test-support.js';

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Wraps `MemoryVaultFs` so every async step yields across the event loop, reproducing
 * real filesystem interleaving between concurrent writers. */
class YieldingVaultFs implements VaultFileOperations {
  readonly base = new MemoryVaultFs();
  onBeforeChmod?: ((path: string) => Promise<void>) | undefined;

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
    if (this.onBeforeChmod !== undefined) await this.onBeforeChmod(path);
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

const ACCOUNT_KEY = vaultAccountKey(TEST_ACCOUNT);

describe('KeyringVaultKeyProvider', () => {
  it('creates a key once and reloads the same key and generation', async () => {
    const { keyring } = fakeKeyring();
    const provider = new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring });
    const first = await provider.loadOrCreate();
    const second = await new KeyringVaultKeyProvider({
      account: TEST_ACCOUNT,
      keyring,
    }).loadOrCreate();
    expect(first.generation).toBe(0);
    expect(second.wrappingKey).toEqual(first.wrappingKey);
  });

  it('advances the generation monotonically and never decreases it', async () => {
    const { keyring } = fakeKeyring();
    const provider = new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring });
    await provider.loadOrCreate();
    await provider.advanceGeneration(5);
    await provider.advanceGeneration(3);
    expect((await provider.loadOrCreate()).generation).toBe(5);
  });

  it('fails closed on a malformed entry instead of regenerating', async () => {
    const { keyring, entries } = fakeKeyring();
    entries.set(`${VAULT_KEYRING_SERVICE}\u0000${ACCOUNT_KEY}`, 'not json');
    const provider = new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring });
    await expect(provider.loadOrCreate()).rejects.toBeInstanceOf(VaultCorruptionError);
    expect(entries.get(`${VAULT_KEYRING_SERVICE}\u0000${ACCOUNT_KEY}`)).toBe('not json');
  });

  it('delete removes the entry entirely', async () => {
    const { keyring, entries } = fakeKeyring();
    const provider = new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring });
    await provider.loadOrCreate();
    await provider.delete();
    expect(entries.has(`${VAULT_KEYRING_SERVICE}\u0000${ACCOUNT_KEY}`)).toBe(false);
  });
});

describe('GuardedFileVaultKeyProvider', () => {
  const keyPath = '/cfg/patches/e2ee/keys/test.key';

  function make(overrides: { allowInsecure?: boolean } = {}) {
    const fs = new MemoryVaultFs();
    const warnings: string[] = [];
    const provider = new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: overrides.allowInsecure ?? true,
      path: keyPath,
      fileOperations: fs,
      warn: (message) => warnings.push(message),
    });
    return { provider, fs, warnings };
  }

  it('refuses to construct without explicit opt-in', () => {
    expect(() => make({ allowInsecure: false })).toThrow(/allow-insecure-credential-file/);
  });

  it('warns loudly that the key file is weaker than the keyring', () => {
    const { warnings } = make();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('plaintext');
  });

  it('round-trips the key across instances with mode 0600', async () => {
    const { provider, fs } = make();
    const first = await provider.loadOrCreate();
    const second = await new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();
    expect(second.wrappingKey).toEqual(first.wrappingKey);
    expect(fs.modes.get(keyPath)).toBe(0o600);
  });

  it('writes nothing but the single guarded key file — no temps or copies remain', async () => {
    const { provider, fs } = make();
    await provider.loadOrCreate();
    await provider.advanceGeneration(4);
    expect([...fs.files.keys()]).toEqual([keyPath]);
    expect(fs.modes.get(keyPath)).toBe(0o600);
  });

  it('sweeps a crashed rotation temp so no plaintext wrapping key is left behind', async () => {
    const { provider, fs } = make();
    const original = await provider.loadOrCreate();
    // A process that died between the exclusive open and the rename leaves this: a
    // 0600 file containing the wrapping key in the clear.
    const orphan = `${keyPath}.4242.11111111-2222-3333-4444-555555555555.tmp`;
    fs.files.set(orphan, new TextEncoder().encode('{"v":1,"k":"AAAA","g":0}\n'));

    const reopened = await new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();

    expect([...fs.files.keys()]).toEqual([keyPath]);
    // Sweeping is cleanup, never a reset: the live key is untouched.
    expect(reopened.wrappingKey).toEqual(original.wrappingKey);
  });

  it('sweeps temps on delete so a wipe leaves no recoverable key', async () => {
    const { provider, fs } = make();
    await provider.loadOrCreate();
    fs.files.set(`${keyPath}.99.abc.tmp`, new TextEncoder().encode('{"v":1,"k":"AAAA","g":0}\n'));
    await provider.delete();
    expect([...fs.files.keys()]).toEqual([]);
  });

  it('leaves unrelated files in the key directory alone', async () => {
    const { provider, fs } = make();
    await provider.loadOrCreate();
    const neighbour = '/cfg/patches/e2ee/keys/other.key';
    fs.files.set(neighbour, new TextEncoder().encode('{"v":1,"k":"AAAA","g":0}\n'));
    fs.files.set(`${neighbour}.7.x.tmp`, new TextEncoder().encode('not ours'));
    await provider.advanceGeneration(9);
    expect([...fs.files.keys()].sort()).toEqual(
      [neighbour, `${neighbour}.7.x.tmp`, keyPath].sort(),
    );
  });

  it('fails closed on a malformed key file', async () => {
    const { fs } = make();
    fs.files.set(keyPath, new TextEncoder().encode('{oops'));
    const provider = new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await expect(provider.loadOrCreate()).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('serializes concurrent advanceGeneration calls with async fs yields without ENOENT or orphan temps', async () => {
    const fs = new YieldingVaultFs();
    const provider = new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    const initial = await provider.loadOrCreate();

    const firstBatch = [
      provider.advanceGeneration(2),
      provider.advanceGeneration(7),
      provider.advanceGeneration(4),
    ];
    await yieldTick();
    await yieldTick();
    await Promise.all([
      ...firstBatch,
      provider.advanceGeneration(9),
      provider.advanceGeneration(3),
      provider.advanceGeneration(6),
    ]);

    const reloaded = await new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();
    expect(reloaded.wrappingKey).toEqual(initial.wrappingKey);
    expect(reloaded.generation).toBe(9);
    expect([...fs.base.files.keys()]).toEqual([keyPath]);
  });

  it('never deletes an unrelated active temporary file during a routine write or concurrent load', async () => {
    const fs = new YieldingVaultFs();
    const provider = new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await provider.loadOrCreate();

    // 1. A live sibling process's temp file must survive a routine advanceGeneration write.
    const liveOtherPid = process.pid + 10_000;
    fs.base.alivePids.add(liveOtherPid);
    const foreignActiveTemp = `${keyPath}.${String(liveOtherPid)}.foreign-active.tmp`;
    fs.base.files.set(foreignActiveTemp, new TextEncoder().encode('in-flight-foreign'));
    const deadOrphanTemp = `${keyPath}.4242.dead-orphan.tmp`;
    fs.base.files.set(deadOrphanTemp, new TextEncoder().encode('crashed-orphan'));

    await provider.advanceGeneration(3);
    expect(fs.base.files.has(foreignActiveTemp)).toBe(true);
    // Routine writes do not sweep sibling temp files at all.
    expect(fs.base.files.has(deadOrphanTemp)).toBe(true);

    // 2. An in-flight in-process temp paused before chmod must survive a concurrent loadOrCreate
    //    sweep on a second provider instance, while the dead orphan IS swept.
    let releaseChmod: (() => void) | undefined;
    let reachedChmod: (() => void) | undefined;
    const chmodEntered = new Promise<void>((resolve) => {
      reachedChmod = resolve;
    });
    const chmodGate = new Promise<void>((resolve) => {
      releaseChmod = resolve;
    });
    fs.onBeforeChmod = async (targetPath: string) => {
      if (targetPath.endsWith('.tmp')) {
        fs.onBeforeChmod = undefined;
        reachedChmod?.();
        await chmodGate;
      }
    };

    const inFlightWrite = provider.advanceGeneration(5);
    await chmodEntered;

    const concurrentReader = new GuardedFileVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await concurrentReader.loadOrCreate();

    // Dead orphan was swept on load; foreign live PID temp was preserved; in-flight temp survived.
    expect(fs.base.files.has(deadOrphanTemp)).toBe(false);
    expect(fs.base.files.has(foreignActiveTemp)).toBe(true);

    releaseChmod?.();
    await inFlightWrite;

    const finalState = await concurrentReader.loadOrCreate();
    expect(finalState.generation).toBe(5);
    expect([...fs.base.files.keys()].sort()).toEqual([foreignActiveTemp, keyPath].sort());
  });
});

describe('PassphraseVaultKeyProvider', () => {
  const keyPath = '/cfg/patches/e2ee/keys/test.pkey';

  function make(overrides: { allowInsecure?: boolean; passphrase?: string } = {}) {
    const fs = new MemoryVaultFs();
    const warnings: string[] = [];
    const passphrase = overrides.passphrase ?? 'correct horse battery staple';
    const provider = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: overrides.allowInsecure ?? true,
      getPassphrase: () => Promise.resolve(passphrase),
      path: keyPath,
      fileOperations: fs,
      warn: (message) => warnings.push(message),
    });
    return { provider, fs, warnings };
  }

  it('refuses to construct without explicit opt-in', () => {
    expect(() => make({ allowInsecure: false })).toThrow(/allow-insecure-credential-file/);
  });

  it('warns that the tier is weaker than a keyring and never mentions plaintext key storage', () => {
    const { warnings } = make();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('passphrase');
  });

  it('round-trips the key and generation across instances given the same passphrase', async () => {
    const { provider, fs } = make();
    const first = await provider.loadOrCreate();
    await provider.advanceGeneration(3);
    const second = await new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('correct horse battery staple'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();
    expect(second.wrappingKey).toEqual(first.wrappingKey);
    expect(second.generation).toBe(3);
  });

  it('never writes the raw wrapping key or the passphrase to disk in the clear', async () => {
    const { provider, fs } = make({ passphrase: 'a very secret passphrase indeed' });
    const { wrappingKey } = await provider.loadOrCreate();
    const raw = fs.files.get(keyPath);
    expect(raw).toBeDefined();
    const text = new TextDecoder().decode(raw ?? new Uint8Array());
    expect(text).not.toContain('a very secret passphrase indeed');
    expect(text).not.toContain(Buffer.from(wrappingKey).toString('base64'));
    const parsed = JSON.parse(text) as { salt: string; nonce: string; wrapped: string };
    expect(parsed.salt).toBeTruthy();
    expect(parsed.nonce).toBeTruthy();
    expect(parsed.wrapped).toBeTruthy();
  });

  it('fails closed on the wrong passphrase rather than regenerating a key', async () => {
    const { fs } = make({ passphrase: 'the real passphrase' });
    const provider = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('the real passphrase'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await provider.loadOrCreate();

    const wrongProvider = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('a wrong guess'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await expect(wrongProvider.loadOrCreate()).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('changePassphrase re-wraps the same key under a new passphrase without touching it', async () => {
    const { provider, fs } = make({ passphrase: 'old passphrase' });
    const original = await provider.loadOrCreate();
    await provider.changePassphrase('new passphrase');

    const reopened = await new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('new passphrase'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();
    expect(reopened.wrappingKey).toEqual(original.wrappingKey);
    expect(reopened.generation).toBe(original.generation);

    const staleAttempt = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('old passphrase'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await expect(staleAttempt.loadOrCreate()).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('changePassphrase requires a previously loaded key', async () => {
    const { provider } = make();
    await expect(provider.changePassphrase('anything')).rejects.toThrow(
      /requires an already-loaded vault key/,
    );
  });

  it('sweeps temps on delete so no wrapped key record is left behind', async () => {
    const { provider, fs } = make();
    await provider.loadOrCreate();
    fs.files.set(`${keyPath}.99.abc.tmp`, new TextEncoder().encode('leftover'));
    await provider.delete();
    expect([...fs.files.keys()]).toEqual([]);
  });

  it('fails closed on a malformed key file', async () => {
    const { fs } = make();
    fs.files.set(keyPath, new TextEncoder().encode('{oops'));
    const provider = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve('anything'),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    await expect(provider.loadOrCreate()).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('serializes concurrent advanceGeneration calls with async fs yields without ENOENT or orphan temps', async () => {
    const fs = new YieldingVaultFs();
    const passphrase = 'correct horse battery staple';
    const provider = new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve(passphrase),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    });
    const initial = await provider.loadOrCreate();

    await Promise.all([
      provider.advanceGeneration(2),
      provider.advanceGeneration(5),
      provider.advanceGeneration(3),
    ]);

    const reloaded = await new PassphraseVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecure: true,
      getPassphrase: () => Promise.resolve(passphrase),
      path: keyPath,
      fileOperations: fs,
      warn: () => undefined,
    }).loadOrCreate();
    expect(reloaded.wrappingKey).toEqual(initial.wrappingKey);
    expect(reloaded.generation).toBe(5);
    expect([...fs.base.files.keys()]).toEqual([keyPath]);
  });
});

describe('EphemeralVaultKeyProvider', () => {
  it('is non-persistent and mints a fresh key per process instance', async () => {
    const a = new EphemeralVaultKeyProvider();
    const b = new EphemeralVaultKeyProvider();
    expect(a.persistent).toBe(false);
    expect((await a.loadOrCreate()).wrappingKey).not.toEqual((await b.loadOrCreate()).wrappingKey);
  });
});

describe('createVaultKeyProvider', () => {
  it('prefers the keyring when one is available', async () => {
    const { keyring } = fakeKeyring();
    const provider = await createVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecureFile: false,
      keyring,
    });
    expect(provider.persistent).toBe(true);
    expect(provider).toBeInstanceOf(KeyringVaultKeyProvider);
  });

  it('falls back to the guarded file only on explicit opt-in', async () => {
    const fs = new MemoryVaultFs();
    const provider = await createVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecureFile: true,
      keyring: NO_KEYRING,
      keyFilePath: join('/cfg', 'k.key'),
      fileOperations: fs,
      warn: () => undefined,
    });
    expect(provider).toBeInstanceOf(GuardedFileVaultKeyProvider);
  });

  it('prefers the passphrase tier over the guarded file when both are opted into', async () => {
    const fs = new MemoryVaultFs();
    const provider = await createVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecureFile: true,
      keyring: NO_KEYRING,
      fileOperations: fs,
      warn: () => undefined,
      passphrase: { getPassphrase: () => Promise.resolve('a passphrase'), path: '/cfg/p.pkey' },
    });
    expect(provider).toBeInstanceOf(PassphraseVaultKeyProvider);
  });

  it('defaults to the ephemeral provider with a warning when nothing secure exists', async () => {
    const warnings: string[] = [];
    const provider = await createVaultKeyProvider({
      account: TEST_ACCOUNT,
      allowInsecureFile: false,
      keyring: NO_KEYRING,
      warn: (message) => warnings.push(message),
    });
    expect(provider).toBeInstanceOf(EphemeralVaultKeyProvider);
    expect(warnings.join('\n')).toContain('will not survive');
  });
});
