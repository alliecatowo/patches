/**
 * `patches e2ee export-recovery` / `patches e2ee import-recovery` (issue #272, ADR 0020
 * §10, ADR 0037 §2) — the only user-reachable surface for the optional recovery archive.
 *
 * Export seals this device's messaging-root private key and current verified roster
 * under a freshly generated recovery key, shown exactly once as a checksummed recovery
 * code. Import decodes that code, opens the archive, and turns the restore plan into a
 * fresh, unsubmitted enrollment record — a brand-new device certificate and prekeys
 * seeded only by the archived root, never a resurrection of old device or session state
 * (ADR 0020 §10's "restore is a fresh enrollment, never a resurrection"). The actual
 * `EnrollDevice` submission happens the next time this device runs the ordinary
 * enrollment flow (`enrollThisDevice`'s resume path), not here.
 */
import { randomUUID } from 'node:crypto';
import { chmod, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { Code } from '@connectrpc/connect';
import {
  bytesEqual,
  verifyMessagingRoot,
  verifyRosterSnapshot,
  zeroize,
  type VerifiedMessagingRoot,
  type VerifiedRosterSnapshot,
} from '@patches/crypto';
import {
  decodeRecoveryCode,
  E2eeContractError,
  encodeRecoveryCode,
  groupRecoveryCodeForDisplay,
  type E2eeRecoveryArchiveDocument,
  type E2eeRecoveryRestorePlan,
} from '@patches/domain';

import { grpcStatusCode } from '../api/errors.js';
import { createEnrollmentTransport } from '../app/e2ee-transports.js';
import {
  disposeStoredEnrollment,
  ENROLLMENT_RECORD_KEY,
  generateEnrollment,
  loadStoredEnrollment,
  saveStoredEnrollment,
  type EnrollmentDeviceRoster,
  type EnrollmentTransport,
  type StoredEnrollment,
} from '../e2ee/enrollment.js';
import {
  buildRestorePlan,
  generateRecoveryKey,
  openRecoveryArchive,
  RecoveryArchiveError,
  sealRecoveryArchive,
  zeroizeRestorePlan,
} from '../e2ee/recovery-archive.js';
import { createRatchetSessionVault, type RatchetSessionVault } from '../e2ee/ratchet-vault.js';
import type { VaultAccount } from '../e2ee/vault-key-providers.js';
import { SessionManager } from '../auth/session.js';
import {
  createApi,
  isAllowInsecureCredentialFile,
  openCredentialStore,
  reportAuthError,
} from './auth-shared.js';
import { runE2eeApproveLink, runE2eeLink, runE2eeRotateRoot } from './e2ee-link.js';
import type { CliIo } from './io.js';

/** The fixed copy ADR 0020 §10 requires wherever a recovery code is shown. */
export const RECOVERY_CODE_WARNING_COPY =
  'Write this down. Without it and without an enrolled device, your encrypted history ' +
  'cannot be recovered. Patches cannot reset it.';

/** Refusal copy for a restore whose archived root has already rotated (generation > 1) —
 * `generateEnrollment`'s resume path only mints a fresh generation-1 root-signed device,
 * so a rotated identity needs the linked-device flow (#265) instead of this CLI. */
export const ROTATED_ROOT_RESTORE_REFUSAL_COPY =
  'This recovery archive holds a messaging identity that has since rotated (generation > 1), ' +
  'which this version cannot restore — enroll from a device that already links the current ' +
  'identity instead.';

/** Refusal copy when `import-recovery` is run on a machine that already has an E2EE vault —
 * never silently overwrite an existing device's enrollment or ratchet history. */
export const ALREADY_ENROLLED_RESTORE_REFUSAL_COPY =
  'This machine already has an enrolled encrypted-messaging vault for this account. ' +
  'Refusing to overwrite it — clear or revoke this device first before importing a recovery archive.';

const DEFAULT_EXPORT_FILENAME = 'patches-recovery-archive.pvearc';

const EXPORT_USAGE = `Usage: patches e2ee export-recovery [--out <path>] [--allow-insecure-credential-file]

Seals this device's messaging-root key and current device roster into a recovery
archive (ADR 0020 §10), under a freshly generated recovery key printed exactly once.
Store the archive file and the code somewhere safe and separate from each other.

Options:
  --out <path>                      where to write the archive (default: ./${DEFAULT_EXPORT_FILENAME})
  --allow-insecure-credential-file  fall back to guarded files when no OS keyring is available
  -h, --help                        show this message
`;

const IMPORT_USAGE = `Usage: patches e2ee import-recovery <path> [--allow-insecure-credential-file]

Opens a recovery archive written by \`patches e2ee export-recovery\` and prepares this
device to become a messaging authority again. Prompts for the recovery code (not
echoed). This does not finish enrollment by itself — open the TUI's Accounts → Devices
screen afterward and enroll this device.

Options:
  --allow-insecure-credential-file  fall back to guarded files when no OS keyring is available
  -h, --help                        show this message
`;

const E2EE_USAGE = `Usage: patches e2ee <command> [options]

Commands:
  export-recovery [--out <path>]   seal messaging-root key and roster into a recovery archive
  import-recovery <path>           open a recovery archive and prepare this device to enroll
  link                             start a device-link offer for this machine (prints SAS)
  approve-link [<link-id>]         review and approve pending device-link requests (authority)
  rotate-root                      start a new messaging identity generation (recovery reset)

Run \`patches e2ee <command> --help\` for command-specific options.
`;

export interface E2eeRecoveryDeps {
  readonly io: CliIo;
  readonly env: NodeJS.ProcessEnv;
  readonly target: string;
  readonly insecure: boolean;
}

/** Verified server-side roster snapshot + certificates used to chain a restored device's
 * enrollment onto the account's current roster (`sequence = currentRoster.sequence + 1`). */
export interface RestoredEnrollmentRosterContext {
  readonly currentRoster: VerifiedRosterSnapshot;
  readonly certificates: readonly {
    readonly certificateBytes: Uint8Array;
    readonly rootSignature: Uint8Array;
  }[];
}

// ---------------------------------------------------------------------------
// Pure helpers — exported for direct testing without a network/vault double
// ---------------------------------------------------------------------------

/** Builds the archive document from a submitted enrollment: the root keypair and the
 * exact, already-verified roster this device holds. Never conversations, history, or
 * settings — #272's scope is root + roster only. */
export function buildExportDocument(
  actorId: string,
  enrollment: StoredEnrollment,
  nowMs: number,
): E2eeRecoveryArchiveDocument {
  const root = enrollment.identity.ownRoster.root;
  if (enrollment.rootPrivate === undefined) {
    // A linked device (ADR 0037 §1) never holds the root; only an authority device can export.
    throw new RecoveryArchiveError('This device does not hold the messaging identity root.');
  }
  return {
    actorId,
    rootGeneration: root.generation,
    rootPrivateKey: enrollment.rootPrivate,
    rootPublicKey: enrollment.rootPublic,
    rootBytes: root.rootBytes,
    rootSelfSignature: root.selfSignature,
    rosterBytes: enrollment.identity.ownRoster.rosterBytes,
    rosterSignature: enrollment.identity.ownRoster.rootSignature,
    rosterSequence: BigInt(enrollment.identity.ownRoster.sequence),
    rosterDigest: enrollment.identity.ownRoster.rosterDigest,
    createdAtMs: nowMs,
    conversations: [],
    history: [],
    settings: undefined,
  };
}

/**
 * Turns a validated restore plan into a fresh, unsubmitted `StoredEnrollment`: a brand
 * new device signing/agreement keypair, certificate, and prekeys, certified by the
 * archive's root key — the ONLY material this pulls from the archive. When
 * `rosterContext` is provided (always on real-server restores), the minted roster chains
 * onto the verified served roster (`sequence + 1`, `previousDigest = currentRoster.rosterDigest`)
 * and carries every existing device forward verbatim.
 *
 * No ratchet state, skipped key, prekey, or old device key from anywhere ever reaches the
 * returned record (`generateEnrollment` mints all of that fresh; see its own contract).
 */
export function buildRestoredEnrollmentRecord(
  plan: E2eeRecoveryRestorePlan,
  nowMs: number,
  rosterContext?: RestoredEnrollmentRosterContext,
): StoredEnrollment {
  const verifiedRoot = verifyMessagingRoot({
    rootBytes: plan.rootBytes,
    selfSignature: plan.rootSelfSignature,
    nowMs,
  });
  if (verifiedRoot.generation !== 1) {
    throw new RecoveryArchiveError(ROTATED_ROOT_RESTORE_REFUSAL_COPY);
  }
  if (rosterContext !== undefined) {
    if (
      rosterContext.currentRoster.actorId !== plan.actorId ||
      rosterContext.currentRoster.rootGeneration !== verifiedRoot.generation ||
      !bytesEqual(rosterContext.currentRoster.rootPublicKey, plan.rootPublicKey)
    ) {
      throw new RecoveryArchiveError(
        'The served device roster does not match the messaging identity root in this archive.',
      );
    }
  }
  // Copy the root keys so zeroizing `plan` after building this record cannot silently
  // zeroize `record.rootPrivate` before it is persisted to the vault.
  const generated = generateEnrollment({
    actorId: plan.actorId,
    root: {
      privateKey: plan.rootPrivateKey.slice(),
      publicKey: plan.rootPublicKey.slice(),
      createdAtMs: verifiedRoot.createdAtMs,
      generation: verifiedRoot.generation,
      ...(rosterContext === undefined
        ? {}
        : {
            currentRoster: rosterContext.currentRoster,
            certificates: rosterContext.certificates,
          }),
    },
    nowMs,
  });
  return generated.record;
}

export function parseExportRecoveryFlags(
  rest: readonly string[],
): { readonly out?: string; readonly help: boolean } | { readonly error: string } {
  if (rest.includes('-h') || rest.includes('--help')) return { help: true };
  let out: string | undefined;
  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index];
    if (argument === '--out') {
      const value = rest[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith('-')) {
        return { error: '--out needs a path.' };
      }
      out = value;
      index += 1;
    } else if (argument?.startsWith('--out=') === true) {
      const value = argument.slice('--out='.length);
      if (value.length === 0) {
        return { error: '--out needs a path.' };
      }
      out = value;
    } else if (argument === '--allow-insecure-credential-file') {
      // Forwarded to `openCredentialStore`/`createRatchetSessionVault` via `rest`.
    } else {
      return { error: `Unknown option for export-recovery: ${argument ?? ''}` };
    }
  }
  return { help: false, ...(out === undefined ? {} : { out }) };
}

export function parseImportRecoveryFlags(
  rest: readonly string[],
): { readonly path: string; readonly help: boolean } | { readonly error: string } {
  if (rest.includes('-h') || rest.includes('--help')) return { path: '', help: true };
  let path: string | undefined;
  let unknownOption: string | undefined;
  for (const argument of rest) {
    if (argument === '--allow-insecure-credential-file') {
      // Forwarded to `openCredentialStore`/`createRatchetSessionVault` via `rest`.
      continue;
    }
    if (argument.startsWith('-')) {
      unknownOption ??= argument;
      continue;
    }
    if (path !== undefined) {
      return { error: `Unexpected argument for import-recovery: ${argument}` };
    }
    path = argument;
  }
  if (path === undefined) {
    return { error: 'A recovery archive path is required: patches e2ee import-recovery <path>' };
  }
  if (unknownOption !== undefined) {
    return { error: `Unknown option for import-recovery: ${unknownOption}` };
  }
  return { path, help: false };
}

/** Writes a sealed recovery archive atomically via a mode-`0600` sibling temp file + `fsync`
 * + `rename`, removing the temp file if any step fails. */
export async function writeRecoveryArchiveAtomically(
  outPath: string,
  archive: Uint8Array,
): Promise<void> {
  const directory = dirname(outPath);
  const base = basename(outPath);
  const tempPath = join(directory, `.${base}.${String(process.pid)}.${randomUUID()}.tmp`);
  let createdTemp = false;
  try {
    const handle = await open(tempPath, 'wx', 0o600);
    createdTemp = true;
    try {
      await handle.writeFile(archive);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tempPath, 0o600);
    await rename(tempPath, outPath);
    createdTemp = false;
  } finally {
    if (createdTemp) {
      try {
        await rm(tempPath, { force: true });
      } catch {
        // Best-effort cleanup of a temporary export file after a failed write.
      }
    }
  }
}

function describeWriteArchiveError(outPath: string, error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === 'EACCES' || code === 'EPERM') {
    return `Could not write recovery archive to ${outPath}: permission denied.`;
  }
  if (code === 'ENOENT') {
    return `Could not write recovery archive to ${outPath}: directory does not exist.`;
  }
  if (code === 'EISDIR') {
    return `Could not write recovery archive to ${outPath}: path is a directory.`;
  }
  if (code === 'EROFS') {
    return `Could not write recovery archive to ${outPath}: filesystem is read-only.`;
  }
  if (code === 'ENOSPC') {
    return `Could not write recovery archive to ${outPath}: no space left on device.`;
  }
  return `Could not write recovery archive to ${outPath}.`;
}

// ---------------------------------------------------------------------------
// Pure flows — testable against fake transports/vaults without a real server
// ---------------------------------------------------------------------------

export interface ExportRecoveryFlowInput {
  readonly io: CliIo;
  readonly vault: RatchetSessionVault;
  readonly actorId: string;
  readonly outPath: string;
  readonly nowMs?: () => number;
  readonly writeArchive?: (outPath: string, archive: Uint8Array) => Promise<void>;
  readonly disposeEnrollment?: (record: StoredEnrollment) => void;
}

export async function runExportRecoveryFlow(input: ExportRecoveryFlowInput): Promise<number> {
  const { io, vault, actorId, outPath } = input;
  const nowMs = (input.nowMs ?? Date.now)();
  const writeArchive = input.writeArchive ?? writeRecoveryArchiveAtomically;
  const disposeEnrollment = input.disposeEnrollment ?? disposeStoredEnrollment;

  const enrollment = await loadStoredEnrollment(vault, nowMs);
  if (enrollment === undefined || !enrollment.submitted) {
    if (enrollment !== undefined) disposeEnrollment(enrollment);
    io.stderr('This device has no enrolled encrypted-messaging identity to export yet.\n');
    return 1;
  }

  try {
    const document = buildExportDocument(actorId, enrollment, nowMs);
    const recoveryKey = generateRecoveryKey();
    try {
      const { archive } = sealRecoveryArchive(document, recoveryKey);
      try {
        await writeArchive(outPath, archive);
      } catch (error) {
        io.stderr(`${describeWriteArchiveError(outPath, error)}\n`);
        return 1;
      }
      const code = groupRecoveryCodeForDisplay(encodeRecoveryCode(recoveryKey));
      io.stdout(`Recovery archive written to ${outPath}\n\n`);
      io.stdout(`Your recovery code (shown once — write it down now):\n\n  ${code}\n\n`);
      io.stdout(`${RECOVERY_CODE_WARNING_COPY}\n`);
      return 0;
    } finally {
      zeroize(recoveryKey);
    }
  } catch (error) {
    if (error instanceof RecoveryArchiveError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    throw error;
  } finally {
    disposeEnrollment(enrollment);
  }
}

export type ImportRecoveryTransport = Pick<
  EnrollmentTransport,
  'getIdentityRoot' | 'getDeviceRoster'
>;

export interface ImportRecoveryFlowInput {
  readonly io: CliIo;
  readonly transport: ImportRecoveryTransport;
  /** Opened only after archive validation and server verification succeed so no vault
   * lock is held across interactive stdin prompting or network RPCs. */
  readonly openVault: () => Promise<RatchetSessionVault>;
  readonly actorId: string;
  readonly archiveBytes: Uint8Array;
  readonly nowMs?: () => number;
}

export async function runImportRecoveryFlow(input: ImportRecoveryFlowInput): Promise<number> {
  const { io, transport, actorId, archiveBytes } = input;

  if (!io.isTTY) {
    io.stderr('A recovery code must be entered interactively (no terminal to prompt with).\n');
    return 1;
  }
  const code = await io.promptPassword('recovery code: ');
  let recoveryKey: Uint8Array;
  try {
    recoveryKey = decodeRecoveryCode(code);
  } catch (error) {
    io.stderr(
      `${error instanceof E2eeContractError ? error.message : 'That is not a recovery code.'}\n`,
    );
    return 1;
  }

  let view: ReturnType<typeof openRecoveryArchive>;
  try {
    view = openRecoveryArchive(archiveBytes, recoveryKey);
  } catch {
    io.stderr('The recovery archive could not be opened. Check the file and the code.\n');
    return 1;
  } finally {
    zeroize(recoveryKey);
  }

  try {
    if (view.actorId !== actorId) {
      io.stderr(
        'This recovery archive belongs to a different account than the one signed in here.\n',
      );
      return 1;
    }

    const nowMs = (input.nowMs ?? Date.now)();
    const servedRootWire = await transport.getIdentityRoot(actorId);
    if (servedRootWire === undefined || servedRootWire.publicKey.length === 0) {
      io.stderr(
        'This node has no published messaging identity root for this account; refusing to restore.\n',
      );
      return 1;
    }
    let servedRoot: VerifiedMessagingRoot;
    try {
      servedRoot = verifyMessagingRoot({
        rootBytes: servedRootWire.rootBytes,
        selfSignature: servedRootWire.selfSignature,
        nowMs,
      });
    } catch {
      io.stderr('This node served an invalid messaging identity root; refusing to restore.\n');
      return 1;
    }
    if (
      servedRoot.actorId !== actorId ||
      !bytesEqual(servedRoot.publicKey, view.rootPublicKey) ||
      servedRoot.generation !== view.rootGeneration
    ) {
      io.stderr(
        'This node publishes a different messaging identity root than the recovery archive. ' +
          'Nothing was restored.\n',
      );
      return 1;
    }

    let rosterResponse: EnrollmentDeviceRoster;
    try {
      rosterResponse = await transport.getDeviceRoster(actorId);
    } catch (error) {
      if (grpcStatusCode(error) === Code.NotFound) {
        rosterResponse = { roster: undefined, certificates: [] };
      } else {
        throw error;
      }
    }

    let rosterContext: RestoredEnrollmentRosterContext | undefined;
    let served: { readonly sequence: bigint; readonly digest: Uint8Array };
    if (rosterResponse.roster === undefined) {
      served = { sequence: 0n, digest: new Uint8Array(32) };
    } else {
      const certificates = rosterResponse.certificates.map((certificate) => ({
        certificateBytes: certificate.certificateBytes,
        rootSignature: certificate.rootSignature,
      }));
      let currentRoster: VerifiedRosterSnapshot;
      try {
        currentRoster = verifyRosterSnapshot({
          rosterBytes: rosterResponse.roster.rosterBytes,
          rootSignature: rosterResponse.roster.rootSignature,
          root: servedRoot,
          certificates,
          nowMs,
        });
      } catch {
        io.stderr('This node served an invalid device roster; refusing to restore.\n');
        return 1;
      }
      served = {
        sequence: BigInt(currentRoster.sequence),
        digest: currentRoster.rosterDigest,
      };
      rosterContext = { currentRoster, certificates };
    }

    let plan: E2eeRecoveryRestorePlan;
    try {
      plan = buildRestorePlan(view, served);
    } catch (error) {
      io.stderr(
        `${error instanceof Error ? error.message : 'The recovery archive could not be restored.'}\n`,
      );
      return 1;
    }

    let record: StoredEnrollment;
    try {
      record = buildRestoredEnrollmentRecord(plan, nowMs, rosterContext);
    } catch (error) {
      io.stderr(
        `${error instanceof Error ? error.message : 'This recovery archive could not be restored.'}\n`,
      );
      return 1;
    } finally {
      zeroizeRestorePlan(plan);
    }

    try {
      const vault = await input.openVault();
      try {
        const existing = await vault.getOpaqueRecord(ENROLLMENT_RECORD_KEY);
        if (existing !== undefined) {
          io.stderr(`${ALREADY_ENROLLED_RESTORE_REFUSAL_COPY}\n`);
          return 1;
        }
        await saveStoredEnrollment(vault, record);
      } finally {
        vault.close();
      }
    } finally {
      disposeStoredEnrollment(record);
    }

    io.stdout(
      'Recovery archive restored. Open the TUI, go to Accounts → Devices, and press "e" ' +
        'to finish enrolling this device.\n',
    );
    return 0;
  } finally {
    zeroize(view.rootPrivateKey);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function runE2eeExportRecovery(
  rest: readonly string[],
  deps: E2eeRecoveryDeps,
): Promise<number> {
  const { io, env, target, insecure } = deps;
  const parsed = parseExportRecoveryFlags(rest);
  if ('error' in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    io.stdout(EXPORT_USAGE);
    return 0;
  }

  const api = createApi(target, insecure);
  try {
    const store = await openCredentialStore(io, env, rest);
    const manager = new SessionManager({ api, store, nodeOrigin: target });
    const session = await manager.restore();
    if (session === undefined) {
      io.stderr(`Not signed in on ${target}. Run \`patches login\`.\n`);
      return 1;
    }
    const actorId = session.actor?.id ?? session.userId;
    const account: VaultAccount = { nodeOrigin: target, userId: session.userId };
    const vault = await createRatchetSessionVault({
      account,
      allowInsecureKeyFile: isAllowInsecureCredentialFile(rest, env),
    });
    try {
      await vault.open();
      return await runExportRecoveryFlow({
        io,
        vault,
        actorId,
        outPath: resolve(parsed.out ?? DEFAULT_EXPORT_FILENAME),
      });
    } finally {
      vault.close();
    }
  } catch (error) {
    reportAuthError(io, error, target);
    return 1;
  } finally {
    api.close();
  }
}

export async function runE2eeImportRecovery(
  rest: readonly string[],
  deps: E2eeRecoveryDeps,
): Promise<number> {
  const { io, env, target, insecure } = deps;
  const parsed = parseImportRecoveryFlags(rest);
  if ('error' in parsed) {
    io.stderr(`${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    io.stdout(IMPORT_USAGE);
    return 0;
  }

  const api = createApi(target, insecure);
  try {
    const store = await openCredentialStore(io, env, rest);
    const manager = new SessionManager({ api, store, nodeOrigin: target });
    const session = await manager.restore();
    if (session === undefined) {
      io.stderr(`Not signed in on ${target}. Run \`patches login\`.\n`);
      return 1;
    }
    const actorId = session.actor?.id ?? session.userId;

    let archiveBytes: Uint8Array;
    try {
      archiveBytes = await readFile(resolve(parsed.path));
    } catch {
      io.stderr(`Could not read ${parsed.path}.\n`);
      return 1;
    }

    const transport = createEnrollmentTransport({
      api,
      accessToken: () => manager.ensureAccessToken(),
    });
    return await runImportRecoveryFlow({
      io,
      transport,
      actorId,
      archiveBytes,
      openVault: async () => {
        const vaultAccount: VaultAccount = { nodeOrigin: target, userId: session.userId };
        const vault = await createRatchetSessionVault({
          account: vaultAccount,
          allowInsecureKeyFile: isAllowInsecureCredentialFile(rest, env),
        });
        try {
          await vault.open();
        } catch (error) {
          vault.close();
          throw error;
        }
        return vault;
      },
    });
  } catch (error) {
    reportAuthError(io, error, target);
    return 1;
  } finally {
    api.close();
  }
}

export async function runE2ee(rest: readonly string[], deps: E2eeRecoveryDeps): Promise<number> {
  const hasAllowInsecureFlag = rest.includes('--allow-insecure-credential-file');
  const [subcommand, ...strippedRemaining] = rest.filter(
    (argument) => argument !== '--allow-insecure-credential-file',
  );
  const remaining = hasAllowInsecureFlag
    ? [...strippedRemaining, '--allow-insecure-credential-file']
    : strippedRemaining;
  if (subcommand === '-h' || subcommand === '--help' || subcommand === undefined) {
    deps.io.stdout(E2EE_USAGE);
    return subcommand === undefined ? 1 : 0;
  }
  if (subcommand === 'export-recovery') return runE2eeExportRecovery(remaining, deps);
  if (subcommand === 'import-recovery') return runE2eeImportRecovery(remaining, deps);
  // ADR 0037 §1–§2: device linking and root rotation (issues #265/#266).
  if (subcommand === 'link') return runE2eeLink(remaining, deps);
  if (subcommand === 'approve-link') return runE2eeApproveLink(remaining, deps);
  if (subcommand === 'rotate-root') return runE2eeRotateRoot(remaining, deps);
  deps.io.stderr(`Unknown e2ee subcommand: ${subcommand}\n`);
  return 1;
}
