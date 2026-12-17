import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readJsonOr, writeFileAtomic } from '../fs/atomic-json.js';

/**
 * A refresh session for one (node, user) pair, held on disk/in the keyring.
 *
 * Access tokens are deliberately absent — they are short-lived (spec §35) and
 * live only in memory, in `SessionManager` (spec §37).
 */
export interface StoredCredential {
  /** The Patches node this credential authenticates against (spec §163, §169). */
  nodeOrigin: string;
  userId: string;
  actorHandle: string;
  refreshToken: string;
  /** ISO-8601. */
  refreshExpiresAt: string;
}

/** What `list()` returns — no `refreshToken`, so a listing can never leak a secret. */
export type AccountSummary = Omit<StoredCredential, 'refreshToken'>;

/**
 * Where the TUI keeps proof that a person is signed in, per node (spec §37).
 *
 * `get`/`list` never fail merely because nothing is stored — they resolve to
 * `undefined`/`[]`. They fail (reject) only for a real I/O/backend problem.
 */
export interface CredentialStore {
  /**
   * `userId` omitted: resolves the single stored account for `nodeOrigin`, or
   * `undefined` if there are zero or more than one (ambiguous — callers with
   * multiple accounts on one node must pass `userId`).
   */
  get(nodeOrigin: string, userId?: string): Promise<StoredCredential | undefined>;
  set(credential: StoredCredential): Promise<void>;
  delete(nodeOrigin: string, userId: string): Promise<void>;
  list(): Promise<AccountSummary[]>;
}

function configDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg !== undefined && xdg.trim() !== '') return join(xdg, 'patches');
  const home = env.HOME;
  const resolvedHome = home !== undefined && home.trim() !== '' ? home : homedir();
  return join(resolvedHome, '.config', 'patches');
}

/** Account metadata only, never secrets — see module doc on `KeyringCredentialStore`. */
export function accountsIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), 'accounts.json');
}

/** The insecure fallback store's file, guarded by `FileCredentialStore`'s constructor. */
export function credentialsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configDir(env), 'credentials.json');
}

function accountKey(nodeOrigin: string, userId: string): string {
  return `${nodeOrigin}:${userId}`;
}

function toSummary(credential: StoredCredential): AccountSummary {
  const { nodeOrigin, userId, actorHandle, refreshExpiresAt } = credential;
  return { nodeOrigin, userId, actorHandle, refreshExpiresAt };
}

function resolveByNode<T extends { nodeOrigin: string; userId: string }>(
  entries: readonly T[],
  nodeOrigin: string,
  userId: string | undefined,
): T | undefined {
  if (userId !== undefined) {
    return entries.find((entry) => entry.nodeOrigin === nodeOrigin && entry.userId === userId);
  }
  const forNode = entries.filter((entry) => entry.nodeOrigin === nodeOrigin);
  return forNode.length === 1 ? forNode[0] : undefined;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

export type CredentialStoreFsErrorCode = 'EACCES' | 'EPERM' | 'EROFS';

/**
 * Thrown when the credential store's file or parent directory cannot be read or
 * written due to filesystem permissions or a read-only filesystem. Never
 * silently downgraded to an empty store or to another backend.
 */
export class CredentialStorePermissionError extends Error {
  readonly code: CredentialStoreFsErrorCode;
  readonly path: string;
  readonly operation: 'read' | 'write';

  constructor(
    operation: 'read' | 'write',
    path: string,
    code: CredentialStoreFsErrorCode,
    options?: ErrorOptions,
  ) {
    const detail = code === 'EROFS' ? 'read-only filesystem' : 'permission denied';
    super(
      `Cannot ${operation} credential file at ${path} (${detail}: ${code}). Check file and directory permissions.`,
      options,
    );
    this.name = 'CredentialStorePermissionError';
    this.code = code;
    this.path = path;
    this.operation = operation;
  }
}

/**
 * Thrown when the OS keyring backend is locked or unavailable at runtime.
 * Never silently falls back to plaintext file storage (spec §37).
 */
export class CredentialStoreBackendError extends Error {
  readonly operation: 'read' | 'write' | 'delete';

  constructor(operation: 'read' | 'write' | 'delete', cause: unknown) {
    const rawDetail = cause instanceof Error ? cause.message : String(cause);
    const firstLine = rawDetail.split('\n')[0]?.trim() ?? '';
    const detail = firstLine === '' ? 'backend unavailable' : firstLine;
    super(
      `OS keyring failed while attempting to ${operation} credentials (${detail}). Unlock your system keyring, or pass --allow-insecure-credential-file to opt into plaintext file storage.`,
      { cause },
    );
    this.name = 'CredentialStoreBackendError';
    this.operation = operation;
  }
}

export function isCredentialStoreError(
  error: unknown,
): error is CredentialStorePermissionError | CredentialStoreBackendError {
  return (
    error instanceof CredentialStorePermissionError || error instanceof CredentialStoreBackendError
  );
}

function asPermissionError(
  operation: 'read' | 'write',
  path: string,
  error: unknown,
): CredentialStorePermissionError | undefined {
  const code = errnoCode(error);
  if (code === 'EACCES' || code === 'EPERM') {
    return new CredentialStorePermissionError(operation, path, code, { cause: error });
  }
  if (operation === 'write' && code === 'EROFS') {
    return new CredentialStorePermissionError(operation, path, code, { cause: error });
  }
  return undefined;
}

async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    // Corrupt/truncated JSON falls back (and is quarantined) rather than crashing launch,
    // while EACCES/EPERM is rethrown so permission-denied credential files are never treated
    // as signed-out or quarantined.
    return await readJsonOr(path, fallback, { rethrowPermissionErrors: true });
  } catch (error) {
    const permissionError = asPermissionError('read', path, error);
    if (permissionError !== undefined) throw permissionError;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// MemoryCredentialStore — tests, and the "no persistence" fallback when no
// secure backend exists and the insecure file has not been opted into.
// ---------------------------------------------------------------------------

// `async` with no `await` is deliberate here: `CredentialStore` is async everywhere
// (the real backends do I/O), so `MemoryCredentialStore` keeps the same shape rather
// than making callers special-case a synchronous implementation.
export class MemoryCredentialStore implements CredentialStore {
  private readonly entries = new Map<string, StoredCredential>();

  get(nodeOrigin: string, userId?: string): Promise<StoredCredential | undefined> {
    return Promise.resolve(resolveByNode([...this.entries.values()], nodeOrigin, userId));
  }

  set(credential: StoredCredential): Promise<void> {
    this.entries.set(accountKey(credential.nodeOrigin, credential.userId), credential);
    return Promise.resolve();
  }

  delete(nodeOrigin: string, userId: string): Promise<void> {
    this.entries.delete(accountKey(nodeOrigin, userId));
    return Promise.resolve();
  }

  list(): Promise<AccountSummary[]> {
    return Promise.resolve([...this.entries.values()].map(toSummary));
  }
}

// ---------------------------------------------------------------------------
// FileCredentialStore — the guarded, explicitly-opted-into fallback (spec §37).
// ---------------------------------------------------------------------------

export interface FileCredentialStoreOptions {
  /** Must be true — the caller is responsible for gating this on the flag/env var. */
  allowInsecure: boolean;
  /** Overridable for tests. */
  path?: string;
  /** Overridable for tests; defaults to `process.stderr`. */
  warn?: (message: string) => void;
}

/**
 * The plaintext-on-disk fallback. Only ever constructed when the caller has
 * already checked `--allow-insecure-credential-file` /
 * `PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE=1` — this class re-checks and throws
 * rather than trusting the caller, since a credential store is exactly the kind
 * of thing that must not silently downgrade its own guarantees (spec §37).
 */
export class FileCredentialStore implements CredentialStore {
  private readonly path: string;
  private readonly warn: (message: string) => void;

  constructor(options: FileCredentialStoreOptions) {
    if (!options.allowInsecure) {
      throw new Error(
        'Storing credentials in a plaintext file requires --allow-insecure-credential-file ' +
          'or PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE=1.',
      );
    }
    this.path = options.path ?? credentialsFilePath();
    this.warn = options.warn ?? ((message) => process.stderr.write(`${message}\n`));
    this.warn(
      `patches: storing refresh tokens in plaintext at ${this.path} ` +
        '(mode 0600). This is less secure than the system keyring.',
    );
  }

  private async readAll(): Promise<StoredCredential[]> {
    const parsed = await readJsonFile<unknown>(this.path, []);
    return Array.isArray(parsed) ? (parsed as StoredCredential[]) : [];
  }

  private async writeAll(entries: readonly StoredCredential[]): Promise<void> {
    try {
      // Temp file + rename (mode forced to 0600 against umask widening, research note §4).
      await writeFileAtomic(this.path, `${JSON.stringify(entries, null, 2)}\n`, {
        mode: 0o600,
        dirMode: 0o700,
      });
    } catch (error) {
      const permissionError = asPermissionError('write', this.path, error);
      if (permissionError !== undefined) throw permissionError;
      throw error;
    }
  }

  async get(nodeOrigin: string, userId?: string): Promise<StoredCredential | undefined> {
    return resolveByNode(await this.readAll(), nodeOrigin, userId);
  }

  async set(credential: StoredCredential): Promise<void> {
    const entries = await this.readAll();
    const key = accountKey(credential.nodeOrigin, credential.userId);
    const next = entries.filter((entry) => accountKey(entry.nodeOrigin, entry.userId) !== key);
    next.push(credential);
    await this.writeAll(next);
  }

  async delete(nodeOrigin: string, userId: string): Promise<void> {
    const entries = await this.readAll();
    const key = accountKey(nodeOrigin, userId);
    await this.writeAll(
      entries.filter((entry) => accountKey(entry.nodeOrigin, entry.userId) !== key),
    );
  }

  async list(): Promise<AccountSummary[]> {
    return (await this.readAll()).map(toSummary);
  }
}

// ---------------------------------------------------------------------------
// KeyringCredentialStore — the OS keyring backend (spec §37, preferred).
// ---------------------------------------------------------------------------

/** The slice of `@napi-rs/keyring`'s `Entry` this module actually uses. */
export interface KeyringEntryLike {
  getPassword(): string | null;
  setPassword(password: string): void;
  deletePassword(): boolean;
}

export interface KeyringModuleLike {
  Entry: new (service: string, username: string) => KeyringEntryLike;
}

const KEYRING_SERVICE = 'patches';

let keyringModulePromise: Promise<KeyringModuleLike | undefined> | undefined;

/**
 * Imported dynamically and defensively (spec §37, docs/research/infra-and-security-libs.md
 * §4): `@napi-rs/keyring` can fail to load on headless/Termux environments with no D-Bus
 * secret-service and no `keyutils`, and that must never crash the whole CLI.
 */
async function loadKeyring(): Promise<KeyringModuleLike | undefined> {
  keyringModulePromise ??= import('@napi-rs/keyring').then(
    (module_) => module_ as unknown as KeyringModuleLike,
    () => undefined,
  );
  return keyringModulePromise;
}

export async function isKeyringAvailable(): Promise<boolean> {
  return (await loadKeyring()) !== undefined;
}

async function readAccountsIndex(path: string): Promise<AccountSummary[]> {
  const parsed = await readJsonFile<{ accounts?: AccountSummary[] }>(path, {});
  return Array.isArray(parsed.accounts) ? parsed.accounts : [];
}

async function writeAccountsIndex(
  path: string,
  accounts: readonly AccountSummary[],
): Promise<void> {
  try {
    await writeFileAtomic(path, `${JSON.stringify({ accounts }, null, 2)}\n`);
  } catch (error) {
    const permissionError = asPermissionError('write', path, error);
    if (permissionError !== undefined) throw permissionError;
    throw error;
  }
}

export interface KeyringCredentialStoreOptions {
  indexPath?: string | undefined;
  /** Environment used to resolve `XDG_CONFIG_HOME` / `HOME` when `indexPath` is omitted. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Overridable for tests so unit tests never touch the host OS keyring. */
  keyring?: KeyringModuleLike | undefined;
}

/**
 * Secrets live only in the OS keyring, one `Entry` per (node, user); the
 * keyring has no "list all entries for this service" API, so a small
 * secret-free JSON index tracks *which* (node, user) pairs exist, for
 * `list()`/`patches accounts` (spec §37: "index of accounts ... no secrets").
 */
export class KeyringCredentialStore implements CredentialStore {
  private readonly indexPath: string;
  private readonly injectedKeyring: KeyringModuleLike | undefined;

  constructor(options: KeyringCredentialStoreOptions = {}) {
    this.indexPath = options.indexPath ?? accountsIndexPath(options.env);
    this.injectedKeyring = options.keyring;
  }

  private async resolveKeyring(): Promise<KeyringModuleLike | undefined> {
    if (this.injectedKeyring !== undefined) return this.injectedKeyring;
    return loadKeyring();
  }

  private async resolveSummary(
    nodeOrigin: string,
    userId: string | undefined,
  ): Promise<AccountSummary | undefined> {
    return resolveByNode(await readAccountsIndex(this.indexPath), nodeOrigin, userId);
  }

  async get(nodeOrigin: string, userId?: string): Promise<StoredCredential | undefined> {
    const summary = await this.resolveSummary(nodeOrigin, userId);
    if (summary === undefined) return undefined;
    const keyring = await this.resolveKeyring();
    if (keyring === undefined) {
      throw new CredentialStoreBackendError('read', 'No OS keyring is available on this system.');
    }
    let refreshToken: string | null;
    try {
      const entry = new keyring.Entry(
        KEYRING_SERVICE,
        accountKey(summary.nodeOrigin, summary.userId),
      );
      refreshToken = entry.getPassword();
    } catch (error) {
      throw new CredentialStoreBackendError('read', error);
    }
    if (refreshToken === null) return undefined;
    return { ...summary, refreshToken };
  }

  async set(credential: StoredCredential): Promise<void> {
    const keyring = await this.resolveKeyring();
    if (keyring === undefined) {
      throw new CredentialStoreBackendError('write', 'No OS keyring is available on this system.');
    }
    try {
      const entry = new keyring.Entry(
        KEYRING_SERVICE,
        accountKey(credential.nodeOrigin, credential.userId),
      );
      entry.setPassword(credential.refreshToken);
    } catch (error) {
      throw new CredentialStoreBackendError('write', error);
    }

    const accounts = await readAccountsIndex(this.indexPath);
    const summary = toSummary(credential);
    const key = accountKey(summary.nodeOrigin, summary.userId);
    const next = accounts.filter((entry_) => accountKey(entry_.nodeOrigin, entry_.userId) !== key);
    next.push(summary);
    await writeAccountsIndex(this.indexPath, next);
  }

  async delete(nodeOrigin: string, userId: string): Promise<void> {
    const keyring = await this.resolveKeyring();
    if (keyring !== undefined) {
      try {
        const entry = new keyring.Entry(KEYRING_SERVICE, accountKey(nodeOrigin, userId));
        entry.deletePassword();
      } catch (error) {
        throw new CredentialStoreBackendError('delete', error);
      }
    }
    const accounts = await readAccountsIndex(this.indexPath);
    const key = accountKey(nodeOrigin, userId);
    await writeAccountsIndex(
      this.indexPath,
      accounts.filter((entry) => accountKey(entry.nodeOrigin, entry.userId) !== key),
    );
  }

  async list(): Promise<AccountSummary[]> {
    return readAccountsIndex(this.indexPath);
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export interface CreateCredentialStoreOptions {
  allowInsecureFile: boolean;
  warn?: ((message: string) => void) | undefined;
  /** Environment used to resolve `XDG_CONFIG_HOME` / `HOME` when paths are not overridden. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Overridable for tests so unit tests never touch the host OS keyring. */
  probeKeyring?: (() => Promise<boolean>) | undefined;
  /** Overridable path for the insecure file store (tests). */
  filePath?: string | undefined;
}

/**
 * Picks a backend the way spec §37 requires:
 * - When `allowInsecureFile` is explicitly true (`--allow-insecure-credential-file` /
 *   `PATCHES_ALLOW_INSECURE_CREDENTIAL_FILE=1`), use `FileCredentialStore` directly
 *   without probing or loading `@napi-rs/keyring`, guaranteeing isolated/disposable runs
 *   never touch the host OS keyring.
 * - Otherwise prefer the OS keyring first, falling back only to `MemoryCredentialStore`
 *   (never silently downgrading to a plaintext file).
 */
export async function createDefaultCredentialStore(
  options: CreateCredentialStoreOptions,
): Promise<CredentialStore> {
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
  if (options.allowInsecureFile) {
    return new FileCredentialStore({
      allowInsecure: true,
      path: options.filePath ?? credentialsFilePath(options.env),
      warn,
    });
  }

  const available =
    options.probeKeyring !== undefined ? await options.probeKeyring() : await isKeyringAvailable();
  if (available) return new KeyringCredentialStore({ env: options.env });

  warn(
    'patches: no OS keyring is available and --allow-insecure-credential-file was not given — ' +
      'your session will not be remembered after this command exits.',
  );
  return new MemoryCredentialStore();
}

/** Test/CLI helper: remove the on-disk index and file store entirely. */
export async function clearCredentialStoreFiles(): Promise<void> {
  await rm(accountsIndexPath(), { force: true });
  await rm(credentialsFilePath(), { force: true });
}
