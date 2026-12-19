/**
 * `patches e2ee export-recovery`/`import-recovery` (issue #272) — the pure, network-free
 * pieces: flag parsing, the export document builder, and the restore-plan-to-record
 * builder. The full round trip (export → wipe → import → enroll) is covered by
 * `../e2ee/recovery-restore.e2e.test.ts`, which needs a fake transport/vault.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  bytesEqual,
  generateSigningKeyPair,
  signMessagingRoot,
  signingKeyPairFromPrivate,
  verifyMessagingRoot,
  verifyRosterSnapshot,
} from '@patches/crypto';
import {
  decodeRecoveryCode,
  encodeRecoveryArchiveDocument,
  encodeRecoveryCode,
  planRecoveryRestore,
  type E2eeRecoveryArchiveDocument,
} from '@patches/domain';
import { afterEach, describe, expect, it } from 'vitest';

import {
  disposeStoredEnrollment,
  ENROLLMENT_RECORD_KEY,
  enrollThisDevice,
  loadStoredEnrollment,
  type StoredEnrollment,
} from '../e2ee/enrollment.js';
import { sha256Digest } from '../e2ee/history-transfer.js';
import {
  generateRecoveryKey,
  openRecoveryArchive,
  sealRecoveryArchive,
  zeroizeRestorePlan,
} from '../e2ee/recovery-archive.js';
import {
  createFakeE2eeNode,
  fakeTransport,
  memoryVault,
  testLocalIdentity,
} from '../e2ee/test-support.js';
import type { CliIo } from './io.js';
import {
  ALREADY_ENROLLED_RESTORE_REFUSAL_COPY,
  buildExportDocument,
  buildRestoredEnrollmentRecord,
  parseExportRecoveryFlags,
  parseImportRecoveryFlags,
  RECOVERY_CODE_WARNING_COPY,
  ROTATED_ROOT_RESTORE_REFUSAL_COPY,
  runE2ee,
  runExportRecoveryFlow,
  runImportRecoveryFlow,
  writeRecoveryArchiveAtomically,
} from './e2ee-recovery.js';

const ACTOR_ID = 'actor-1';
const NOW_MS = 1_770_000_000_000;

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function fakeIo(options?: {
  readonly isTTY?: boolean;
  readonly password?: string;
}): CliIo & { readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    isTTY: options?.isTTY ?? true,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    prompt: () => Promise.reject(new Error('prompt() not scripted')),
    promptPassword: () =>
      options?.password !== undefined
        ? Promise.resolve(options.password)
        : Promise.reject(new Error('promptPassword() not scripted')),
    readStdin: () => Promise.reject(new Error('readStdin() not scripted')),
  };
}

describe('parseExportRecoveryFlags', () => {
  it('defaults to no --out', () => {
    const parsed = parseExportRecoveryFlags([]);
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;
    expect(parsed.out).toBeUndefined();
    expect(parsed.help).toBe(false);
  });

  it('accepts --out <path>', () => {
    const parsed = parseExportRecoveryFlags(['--out', '/tmp/archive.bin']);
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;
    expect(parsed.out).toBe('/tmp/archive.bin');
  });

  it('accepts --out=<path>', () => {
    const parsed = parseExportRecoveryFlags(['--out=/tmp/archive.bin']);
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;
    expect(parsed.out).toBe('/tmp/archive.bin');
  });

  it('accepts --allow-insecure-credential-file alone and alongside --out', () => {
    expect(parseExportRecoveryFlags(['--allow-insecure-credential-file'])).toEqual({
      help: false,
    });
    expect(
      parseExportRecoveryFlags(['--allow-insecure-credential-file', '--out', '/tmp/archive.bin']),
    ).toEqual({
      help: false,
      out: '/tmp/archive.bin',
    });
    expect(
      parseExportRecoveryFlags(['--out=/tmp/archive.bin', '--allow-insecure-credential-file']),
    ).toEqual({
      help: false,
      out: '/tmp/archive.bin',
    });
  });

  it('rejects --out with no value or an empty value', () => {
    expect(parseExportRecoveryFlags(['--out'])).toMatchObject({
      error: '--out needs a path.',
    });
    expect(parseExportRecoveryFlags(['--out='])).toMatchObject({
      error: '--out needs a path.',
    });
  });

  it('rejects an unknown option', () => {
    const parsed = parseExportRecoveryFlags(['--bogus']);
    expect('error' in parsed).toBe(true);
    if (!('error' in parsed)) return;
    expect(parsed.error).toMatch(/Unknown option/);
  });

  it('recognizes -h/--help', () => {
    expect(parseExportRecoveryFlags(['--help'])).toMatchObject({ help: true });
    expect(parseExportRecoveryFlags(['-h'])).toMatchObject({ help: true });
  });
});

describe('parseImportRecoveryFlags', () => {
  it('requires a positional path', () => {
    const parsed = parseImportRecoveryFlags([]);
    expect('error' in parsed).toBe(true);
    if (!('error' in parsed)) return;
    expect(parsed.error).toMatch(/path is required/);
  });

  it('accepts a path', () => {
    const parsed = parseImportRecoveryFlags(['/tmp/archive.bin']);
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;
    expect(parsed.path).toBe('/tmp/archive.bin');
  });

  it('accepts --allow-insecure-credential-file before or after the path', () => {
    expect(
      parseImportRecoveryFlags(['--allow-insecure-credential-file', '/tmp/archive.bin']),
    ).toEqual({
      path: '/tmp/archive.bin',
      help: false,
    });
    expect(
      parseImportRecoveryFlags(['/tmp/archive.bin', '--allow-insecure-credential-file']),
    ).toEqual({
      path: '/tmp/archive.bin',
      help: false,
    });
  });

  it('rejects a flag-shaped first argument as the path', () => {
    const parsed = parseImportRecoveryFlags(['--out']);
    expect('error' in parsed).toBe(true);
    if (!('error' in parsed)) return;
    expect(parsed.error).toMatch(/path is required/);
  });

  it('rejects unknown options and unexpected extra positional arguments', () => {
    const unknown = parseImportRecoveryFlags(['/tmp/archive.bin', '--bogus']);
    expect('error' in unknown).toBe(true);
    if ('error' in unknown) {
      expect(unknown.error).toMatch(/Unknown option/);
    }
    const extra = parseImportRecoveryFlags(['/tmp/archive.bin', '/tmp/extra.bin']);
    expect('error' in extra).toBe(true);
    if ('error' in extra) {
      expect(extra.error).toMatch(/Unexpected argument/);
    }
  });

  it('recognizes -h/--help without requiring a path', () => {
    expect(parseImportRecoveryFlags(['--help'])).toMatchObject({ help: true });
    expect(parseImportRecoveryFlags(['-h'])).toMatchObject({ help: true });
  });
});

describe('buildExportDocument', () => {
  it('carries only the root keypair and current verified roster — never conversations or history', () => {
    const { local } = testLocalIdentity(ACTOR_ID, 'device-1');
    const enrollment: StoredEnrollment = {
      submitted: true,
      createdRoot: true,
      rootPrivate: generateSigningKeyPair().privateKey,
      rootPublic: local.ownRoster.root.publicKey,
      identity: local,
      nextOneTimePrekeyId: 1,
      previousSignedPreKeys: [],
      pendingPrekeyUpload: undefined,
    };

    const document = buildExportDocument(ACTOR_ID, enrollment, NOW_MS);

    expect(document.actorId).toBe(ACTOR_ID);
    expect(document.rootGeneration).toBe(local.ownRoster.root.generation);
    expect(document.rootPublicKey).toBe(enrollment.rootPublic);
    expect(document.rosterSequence).toBe(BigInt(local.ownRoster.sequence));
    expect(document.conversations).toHaveLength(0);
    expect(document.history).toHaveLength(0);
    expect(document.settings).toBeUndefined();
  });
});

describe('buildRestoredEnrollmentRecord', () => {
  function generation1Plan() {
    const root = generateSigningKeyPair();
    const signedRoot = signMessagingRoot(root.privateKey, {
      actorId: ACTOR_ID,
      generation: 1,
      publicKey: root.publicKey,
      createdAtMs: NOW_MS - 10_000,
    });
    const document: E2eeRecoveryArchiveDocument = {
      actorId: ACTOR_ID,
      rootGeneration: 1,
      rootPrivateKey: root.privateKey,
      rootPublicKey: root.publicKey,
      rootBytes: signedRoot.rootBytes,
      rootSelfSignature: signedRoot.selfSignature,
      rosterBytes: new Uint8Array(48).fill(7),
      rosterSignature: new Uint8Array(64).fill(9),
      rosterSequence: 1n,
      rosterDigest: new Uint8Array(32).fill(1),
      createdAtMs: NOW_MS - 5_000,
      conversations: [],
      history: [],
      settings: undefined,
    };
    const view = encodeRecoveryArchiveDocument(document, { digest: sha256Digest });
    return planRecoveryRestore(view);
  }

  it('mints a fresh, unsubmitted record certified by the restored root, no ratchet/prekey/old-device leakage', () => {
    const plan = generation1Plan();

    const record = buildRestoredEnrollmentRecord(plan, NOW_MS);

    expect(record.submitted).toBe(false);
    expect(record.createdRoot).toBe(false);
    expect([...record.rootPublic]).toEqual([...plan.rootPublicKey]);
    expect(record.identity.actorId).toBe(ACTOR_ID);
    // The record type itself has no field for ratchet state, skipped keys, or old device
    // keys — it holds only a freshly generated device identity plus the restored root.
    expect(Object.keys(record).sort()).toEqual(
      [
        'createdRoot',
        'identity',
        'nextOneTimePrekeyId',
        'pendingPrekeyUpload',
        'previousSignedPreKeys',
        'rootPrivate',
        'rootPublic',
        'submitted',
      ].sort(),
    );
    expect(Object.keys(record.identity).sort()).toEqual(
      [
        'actorId',
        'deviceId',
        'keys',
        'ownBundle',
        'ownRoster',
        'oneTimePreKeys',
        'selfDevice',
        'signedPreKey',
      ].sort(),
    );
  });

  it('copies the root private key so zeroizing the plan does not corrupt the restored record', () => {
    const plan = generation1Plan();
    const expectedPublic = plan.rootPublicKey.slice();

    const record = buildRestoredEnrollmentRecord(plan, NOW_MS);
    zeroizeRestorePlan(plan);

    expect(plan.rootPrivateKey.every((byte) => byte === 0)).toBe(true);
    expect(record.rootPrivate).toBeDefined();
    if (record.rootPrivate === undefined) return;
    expect([...signingKeyPairFromPrivate(record.rootPrivate).publicKey]).toEqual([
      ...expectedPublic,
    ]);
  });

  it('chains onto a verified served roster and carries forward existing devices', async () => {
    const node = createFakeE2eeNode();
    const transport = fakeTransport({ actorId: ACTOR_ID, node });
    const firstVault = memoryVault();
    const enrolled = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault: firstVault,
      nowMs: () => NOW_MS,
    });
    expect(enrolled.status).toBe('enrolled');
    if (enrolled.status !== 'enrolled') return;

    const stored = await loadStoredEnrollment(firstVault, NOW_MS);
    if (stored === undefined) throw new Error('expected stored enrollment');
    const document = buildExportDocument(ACTOR_ID, stored, NOW_MS + 1_000);
    const view = encodeRecoveryArchiveDocument(document, { digest: sha256Digest });
    const plan = planRecoveryRestore(view);

    const servedRootWire = await transport.getIdentityRoot(ACTOR_ID);
    const servedRosterWire = await transport.getDeviceRoster(ACTOR_ID);
    if (servedRootWire === undefined || servedRosterWire.roster === undefined) {
      throw new Error('expected served root and roster');
    }
    const servedRoot = verifyMessagingRoot({
      rootBytes: servedRootWire.rootBytes,
      selfSignature: servedRootWire.selfSignature,
      nowMs: NOW_MS + 2_000,
    });
    const certificates = servedRosterWire.certificates.map((certificate) => ({
      certificateBytes: certificate.certificateBytes,
      rootSignature: certificate.rootSignature,
    }));
    const currentRoster = verifyRosterSnapshot({
      rosterBytes: servedRosterWire.roster.rosterBytes,
      rootSignature: servedRosterWire.roster.rootSignature,
      root: servedRoot,
      certificates,
      nowMs: NOW_MS + 2_000,
    });

    const record = buildRestoredEnrollmentRecord(plan, NOW_MS + 2_000, {
      currentRoster,
      certificates,
    });

    expect(record.identity.ownRoster.sequence).toBe(2);
    expect(bytesEqual(record.identity.ownRoster.previousDigest, currentRoster.rosterDigest)).toBe(
      true,
    );
    expect(record.identity.ownRoster.entries).toHaveLength(2);
    expect(
      record.identity.ownRoster.entries.some(
        (entry) => entry.deviceId === enrolled.identity.deviceId,
      ),
    ).toBe(true);
    expect(
      record.identity.ownRoster.entries.some(
        (entry) => entry.deviceId === record.identity.deviceId,
      ),
    ).toBe(true);
  });

  it('refuses a rotated (generation > 1) root rather than minting a mismatched generation-1 certificate', () => {
    const plan = generation1Plan();
    const rotatedPlan = { ...plan, rootGeneration: 2 };

    // The signed root transcript itself still says generation 1 (only the plan's summary
    // field was altered), so this exercises `verifyMessagingRoot`'s own decoded generation
    // rather than a value this helper could be tricked by — build a real generation-2 root
    // instead to prove the refusal is genuine.
    const root = generateSigningKeyPair();
    const signedRoot = signMessagingRoot(root.privateKey, {
      actorId: ACTOR_ID,
      generation: 2,
      publicKey: root.publicKey,
      createdAtMs: NOW_MS - 10_000,
    });
    const generation2Plan = {
      ...rotatedPlan,
      rootPrivateKey: root.privateKey,
      rootPublicKey: root.publicKey,
      rootBytes: signedRoot.rootBytes,
      rootSelfSignature: signedRoot.selfSignature,
    };

    expect(() => buildRestoredEnrollmentRecord(generation2Plan, NOW_MS)).toThrow(
      ROTATED_ROOT_RESTORE_REFUSAL_COPY,
    );
  });
});

describe('runExportRecoveryFlow', () => {
  it('writes an atomic 0600 archive with no leftover temp files and disposes loaded enrollment keys', async () => {
    const node = createFakeE2eeNode();
    const transport = fakeTransport({ actorId: ACTOR_ID, node });
    const vault = memoryVault();
    const enrolled = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault,
      nowMs: () => NOW_MS,
    });
    expect(enrolled.status).toBe('enrolled');
    if (enrolled.status !== 'enrolled') return;

    const dir = await mkdtemp(join(tmpdir(), 'patches-e2ee-export-test-'));
    tempDirs.push(dir);
    const outPath = join(dir, 'recovery.pvearc');
    const io = fakeIo();
    let disposedRecord: StoredEnrollment | undefined;

    const exitCode = await runExportRecoveryFlow({
      io,
      vault,
      actorId: ACTOR_ID,
      outPath,
      nowMs: () => NOW_MS + 1_000,
      disposeEnrollment: (record) => {
        disposedRecord = record;
        disposeStoredEnrollment(record);
      },
    });

    expect(exitCode).toBe(0);
    expect(io.err).toEqual([]);
    expect(io.out.join('')).toContain(RECOVERY_CODE_WARNING_COPY);

    const fileStats = await stat(outPath);
    expect(fileStats.mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(['recovery.pvearc']);

    // Extract the printed recovery code and verify it opens the written file.
    const codeMatch = io.out.join('').match(/\n {2}([0-9a-f-]{66,})\n/i);
    expect(codeMatch?.[1]).toBeDefined();
    if (codeMatch?.[1] === undefined) return;
    const key = decodeRecoveryCode(codeMatch[1]);
    const opened = openRecoveryArchive(await readFile(outPath), key);
    expect(opened.actorId).toBe(ACTOR_ID);
    expect([...opened.rootPublicKey]).toEqual([...enrolled.identity.ownRoster.root.publicKey]);

    expect(disposedRecord?.rootPrivate).toBeDefined();
    expect(disposedRecord?.rootPrivate?.every((byte) => byte === 0)).toBe(true);
  });

  it('reports permission-denied cleanly without a stack trace and still disposes keys on EACCES', async () => {
    const node = createFakeE2eeNode();
    const transport = fakeTransport({ actorId: ACTOR_ID, node });
    const vault = memoryVault();
    await enrollThisDevice({ actorId: ACTOR_ID, transport, vault, nowMs: () => NOW_MS });

    const io = fakeIo();
    let disposedRecord: StoredEnrollment | undefined;
    const eacces = Object.assign(new Error('EACCES: permission denied, open /root/archive'), {
      code: 'EACCES',
    });

    const exitCode = await runExportRecoveryFlow({
      io,
      vault,
      actorId: ACTOR_ID,
      outPath: '/root/archive.pvearc',
      nowMs: () => NOW_MS + 1_000,
      writeArchive: () => Promise.reject(eacces),
      disposeEnrollment: (record) => {
        disposedRecord = record;
        disposeStoredEnrollment(record);
      },
    });

    expect(exitCode).toBe(1);
    expect(io.out).toEqual([]);
    const errText = io.err.join('');
    expect(errText).toMatch(/permission denied/i);
    expect(errText).not.toContain('\n    at ');
    expect(disposedRecord?.rootPrivate).toBeDefined();
    expect(disposedRecord?.rootPrivate?.every((byte) => byte === 0)).toBe(true);
  });
});

describe('runImportRecoveryFlow', () => {
  async function createEnrolledAccountArchive() {
    const node = createFakeE2eeNode();
    const transport = fakeTransport({ actorId: ACTOR_ID, node });
    const firstVault = memoryVault();
    const enrolled = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault: firstVault,
      nowMs: () => NOW_MS,
    });
    if (enrolled.status !== 'enrolled') throw new Error('expected enrolled');
    const stored = await loadStoredEnrollment(firstVault, NOW_MS);
    if (stored === undefined) throw new Error('expected stored enrollment');
    const document = buildExportDocument(ACTOR_ID, stored, NOW_MS + 1_000);
    const recoveryKey = generateRecoveryKey();
    const recoveryCode = encodeRecoveryCode(recoveryKey);
    const { archive } = sealRecoveryArchive(document, recoveryKey);
    return { node, transport, firstVault, enrolled, recoveryCode, archive };
  }

  it('chains the restored enrollment onto the served roster and keeps rootPrivate intact in the vault', async () => {
    const { transport, enrolled, recoveryCode, archive } = await createEnrolledAccountArchive();
    const secondVault = memoryVault();
    const io = fakeIo({ isTTY: true, password: recoveryCode });

    const exitCode = await runImportRecoveryFlow({
      io,
      transport,
      openVault: () => Promise.resolve(secondVault),
      actorId: ACTOR_ID,
      archiveBytes: archive,
      nowMs: () => NOW_MS + 2_000,
    });

    expect(exitCode).toBe(0);
    expect(io.err).toEqual([]);
    const restored = await loadStoredEnrollment(secondVault, NOW_MS + 2_000);
    expect(restored).toBeDefined();
    if (restored === undefined) return;
    expect(restored.submitted).toBe(false);
    expect(restored.identity.ownRoster.sequence).toBe(2);
    expect(restored.identity.ownRoster.entries).toHaveLength(2);
    expect(
      restored.identity.ownRoster.entries.some(
        (entry) => entry.deviceId === enrolled.identity.deviceId,
      ),
    ).toBe(true);
    expect(restored.rootPrivate).toBeDefined();
    if (restored.rootPrivate === undefined) return;
    expect([...signingKeyPairFromPrivate(restored.rootPrivate).publicKey]).toEqual([
      ...enrolled.identity.ownRoster.root.publicKey,
    ]);
  });

  it('refuses to overwrite an already-enrolled local vault', async () => {
    const { transport, firstVault, recoveryCode, archive } = await createEnrolledAccountArchive();
    const beforeBytes = firstVault.records.get(ENROLLMENT_RECORD_KEY)?.slice();
    expect(beforeBytes).toBeDefined();
    const io = fakeIo({ isTTY: true, password: recoveryCode });

    const exitCode = await runImportRecoveryFlow({
      io,
      transport,
      openVault: () => Promise.resolve(firstVault),
      actorId: ACTOR_ID,
      archiveBytes: archive,
      nowMs: () => NOW_MS + 2_000,
    });

    expect(exitCode).toBe(1);
    expect(io.err.join('')).toContain(ALREADY_ENROLLED_RESTORE_REFUSAL_COPY);
    expect(io.out).toEqual([]);
    expect([...(firstVault.records.get(ENROLLMENT_RECORD_KEY) ?? [])]).toEqual([
      ...(beforeBytes ?? []),
    ]);
  });

  it('refuses when the node serves a different identity root than the archive', async () => {
    const { recoveryCode, archive } = await createEnrolledAccountArchive();
    // Different node with a brand-new identity root for the same actor id.
    const otherNode = createFakeE2eeNode();
    const otherTransport = fakeTransport({ actorId: ACTOR_ID, node: otherNode });
    await enrollThisDevice({
      actorId: ACTOR_ID,
      transport: otherTransport,
      vault: memoryVault(),
      nowMs: () => NOW_MS,
    });

    const targetVault = memoryVault();
    const io = fakeIo({ isTTY: true, password: recoveryCode });
    const exitCode = await runImportRecoveryFlow({
      io,
      transport: otherTransport,
      openVault: () => Promise.resolve(targetVault),
      actorId: ACTOR_ID,
      archiveBytes: archive,
      nowMs: () => NOW_MS + 2_000,
    });

    expect(exitCode).toBe(1);
    expect(io.err.join('')).toMatch(/different messaging identity root/i);
    expect(targetVault.records.size).toBe(0);
  });
});

describe('writeRecoveryArchiveAtomically', () => {
  it('cleans up its sibling temp file when rename fails on an existing directory path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'patches-e2ee-atomic-test-'));
    tempDirs.push(dir);
    const existingDir = join(dir, 'already-a-dir');
    await mkdir(existingDir, { mode: 0o700 });

    await expect(
      writeRecoveryArchiveAtomically(existingDir, new Uint8Array([1, 2, 3, 4])),
    ).rejects.toThrow();

    expect(await readdir(dir)).toEqual(['already-a-dir']);
  });
});

describe('runE2ee dispatch and help output', () => {
  it('lists export-recovery, import-recovery, link, approve-link, and rotate-root', async () => {
    const io = fakeIo();
    const exitCode = await runE2ee(['--help'], {
      io,
      env: {},
      target: '127.0.0.1:50051',
      insecure: true,
    });

    expect(exitCode).toBe(0);
    const help = io.out.join('');
    expect(help).toContain('export-recovery');
    expect(help).toContain('import-recovery');
    expect(help).toContain('link');
    expect(help).toContain('approve-link');
    expect(help).toContain('rotate-root');
  });

  it('dispatches cleanly when --allow-insecure-credential-file precedes the subcommand', async () => {
    const exportIo = fakeIo();
    const exportExit = await runE2ee(
      ['--allow-insecure-credential-file', 'export-recovery', '--help'],
      {
        io: exportIo,
        env: {},
        target: '127.0.0.1:50051',
        insecure: true,
      },
    );
    expect(exportExit).toBe(0);
    expect(exportIo.err).toEqual([]);
    expect(exportIo.out.join('')).toContain('Usage: patches e2ee export-recovery');

    const approveHelpIo = fakeIo();
    const approveHelpExit = await runE2ee(
      ['--allow-insecure-credential-file', 'approve-link', '--help'],
      {
        io: approveHelpIo,
        env: {},
        target: '127.0.0.1:50051',
        insecure: true,
      },
    );
    expect(approveHelpExit).toBe(0);
    expect(approveHelpIo.err).toEqual([]);
    expect(approveHelpIo.out.join('')).toContain('Usage: patches e2ee approve-link');

    const approveNonTtyIo = fakeIo({ isTTY: false });
    const approveNonTtyExit = await runE2ee(['--allow-insecure-credential-file', 'approve-link'], {
      io: approveNonTtyIo,
      env: {},
      target: '127.0.0.1:50051',
      insecure: true,
    });
    expect(approveNonTtyExit).toBe(1);
    expect(approveNonTtyIo.err.join('')).not.toContain('Unknown e2ee subcommand');
    expect(approveNonTtyIo.err.join('')).toContain('interactive terminal');
  });
});
