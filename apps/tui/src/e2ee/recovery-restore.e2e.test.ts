/**
 * End-to-end recovery archive restore (issue #272, ADR 0020 §10): bootstrap-enroll a
 * device against a fake node → export a recovery archive → simulate losing the vault →
 * import it → run `enrollThisDevice` again. Asserts a NEW device certificate/id, the
 * SAME root public key, and — via a vault double that throws on every ratchet-session
 * method — that nothing in this path ever touches session state (ADR 0020 §10: restore
 * is a fresh enrollment, never a resurrection).
 */
import { create } from '@bufbuild/protobuf';
import {
  E2eeIdentityRootSchema,
  type E2eeDeviceCertificate,
  type E2eeDeviceRoster,
  type E2eeIdentityRoot,
  type EnrollDeviceRequest,
  type PublishIdentityRootRequest,
} from '@patches/proto/es';
import {
  assertRosterSucceeds,
  E2EE_PROTOCOL_V1,
  E2eeContractError,
  encodeRecoveryCode,
  verifyRosterSignature,
} from '@patches/domain';
import { bytesEqual, signingKeyPairFromPrivate, type DoubleRatchetState } from '@patches/crypto';
import { describe, expect, it } from 'vitest';

import {
  buildExportDocument,
  buildRestoredEnrollmentRecord,
  runImportRecoveryFlow,
} from '../cli/e2ee-recovery.js';
import type { CliIo } from '../cli/io.js';
import { identityRootFromWire, rosterViewFromWire, sha256Digest, strictVerifier } from './chain.js';
import {
  ENROLLMENT_RECORD_KEY,
  enrollThisDevice,
  loadStoredEnrollment,
  saveStoredEnrollment,
  type EnrollmentCapability,
  type EnrollmentTransport,
} from './enrollment.js';
import {
  buildRestorePlan,
  generateRecoveryKey,
  openRecoveryArchive,
  sealRecoveryArchive,
} from './recovery-archive.js';
import type { RatchetSessionVault } from './ratchet-vault.js';
import type { VaultOpenInfo } from './vault-store.js';

const ACTOR_ID = 'actor-restore';
const NOW_MS = 1_780_000_000_000;

const usableCapability: EnrollmentCapability = {
  state: 3,
  supportedProtocolVersions: [E2EE_PROTOCOL_V1],
};

function scriptedIo(
  recoveryCode: string,
): CliIo & { readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    isTTY: true,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    prompt: () => Promise.reject(new Error('prompt() not scripted')),
    promptPassword: () => Promise.resolve(recoveryCode),
    readStdin: () => Promise.reject(new Error('readStdin() not scripted')),
  };
}

/**
 * A vault double whose ratchet-session methods throw — the same shape the web client's
 * own enrollment tests use. Any code path in this file that touched session state (a
 * skipped key, a prekey, an old device key) would fail the test immediately rather than
 * requiring a separate assertion to notice.
 */
function memoryVault(): RatchetSessionVault & { readonly records: Map<string, Uint8Array> } {
  const records = new Map<string, Uint8Array>();
  const unused = (): never => {
    throw new Error('recovery restore must never touch ratchet session state');
  };
  return {
    records,
    open: (): Promise<VaultOpenInfo> =>
      Promise.resolve({ generation: 0, adoptedStagedSessions: [], discardedTempFiles: [] }),
    listSessions: () => Promise.resolve([...records.keys()]),
    getSession: (): Promise<DoubleRatchetState | undefined> => unused(),
    stageSend: (): Promise<void> => unused(),
    confirmSend: (): Promise<void> => unused(),
    applyUpdate: (): Promise<void> => unused(),
    deleteSession: (): Promise<void> => unused(),
    getOpaqueRecord: (key) => Promise.resolve(records.get(key)),
    putOpaqueRecord: (key, value) => {
      records.set(key, value.slice());
      return Promise.resolve();
    },
    wipe: () => {
      records.clear();
      return Promise.resolve();
    },
    close: () => undefined,
  };
}

interface FakeNodeState {
  identityRoot?: E2eeIdentityRoot;
  roster?: E2eeDeviceRoster;
  certificates: E2eeDeviceCertificate[];
  enrollRequests: EnrollDeviceRequest[];
}

/** One fake node whose published root/roster survives a local vault loss and enforces the
 * same monotonic roster-chain rules as the real server (`roster-chain.ts#appendRoster`):
 * `sequence === previous.sequence + 1`, `previousDigest === previous.digest`, signature
 * under the published root, and every prior device carried forward verbatim. */
function fakeTransport(state: FakeNodeState): EnrollmentTransport {
  return {
    getCapability: () => Promise.resolve(usableCapability),
    getIdentityRoot: (): Promise<E2eeIdentityRoot | undefined> =>
      Promise.resolve(state.identityRoot),
    publishIdentityRoot: (request: PublishIdentityRootRequest): Promise<unknown> => {
      state.identityRoot = request.identityRoot ?? create(E2eeIdentityRootSchema);
      return Promise.resolve(undefined);
    },
    getDeviceRoster: () =>
      Promise.resolve({ roster: state.roster, certificates: [...state.certificates] }),
    beginDeviceLink: () => Promise.reject(new Error('not used by the restore flow')),
    listPendingDeviceLinks: () => Promise.reject(new Error('not used by the restore flow')),
    cancelDeviceLink: () => Promise.reject(new Error('not used by the restore flow')),
    revokeDevice: () => Promise.reject(new Error('not used by the restore flow')),
    getPrekeyInventory: () => Promise.reject(new Error('not used by the restore flow')),
    uploadPrekeys: () => Promise.reject(new Error('not used by the restore flow')),
    enrollDevice: (request: EnrollDeviceRequest): Promise<unknown> => {
      if (state.identityRoot === undefined) {
        return Promise.reject(new E2eeContractError('No published identity root.'));
      }
      if (request.certificate === undefined || request.roster === undefined) {
        return Promise.reject(
          new E2eeContractError('EnrollDevice requires certificate and roster.'),
        );
      }
      const rootView = identityRootFromWire(state.identityRoot);
      const nextView = rosterViewFromWire(request.roster);
      verifyRosterSignature(nextView, rootView, {
        verifier: strictVerifier,
        digest: sha256Digest,
      });
      const previousView = state.roster === undefined ? null : rosterViewFromWire(state.roster);
      assertRosterSucceeds(previousView, nextView);
      const enrolledEntry = nextView.entries.find(
        (entry) => entry.deviceId === request.certificate?.deviceId,
      );
      if (
        enrolledEntry === undefined ||
        !enrolledEntry.active ||
        !bytesEqual(enrolledEntry.certificateDigest, request.certificate.certificateDigest)
      ) {
        return Promise.reject(
          new E2eeContractError('Enrolled device must be an active entry with matching digest.'),
        );
      }
      state.enrollRequests.push(request);
      state.roster = request.roster;
      state.certificates.push(request.certificate);
      return Promise.resolve(undefined);
    },
  };
}

describe('recovery archive restore end-to-end', () => {
  it('bootstrap-enrolls, exports, wipes, imports with chained sequence-2 roster, and re-enrolls under the same root', async () => {
    const node: FakeNodeState = { certificates: [], enrollRequests: [] };
    const transport = fakeTransport(node);

    // 1. Bootstrap-enroll the first device (sequence 1).
    const firstVault = memoryVault();
    const firstOutcome = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault: firstVault,
      nowMs: () => NOW_MS,
    });
    expect(firstOutcome.status).toBe('enrolled');
    if (firstOutcome.status !== 'enrolled') return;
    const firstDeviceId = firstOutcome.identity.deviceId;
    const firstCertificateDigest = firstOutcome.identity.selfDevice.certificateDigest;
    const firstRosterDigest = firstOutcome.identity.ownRoster.rosterDigest;
    const rootPublicKey = firstOutcome.identity.ownRoster.root.publicKey;
    expect(node.roster?.sequence).toBe(1n);

    // 2. Export a recovery archive from the vault that just enrolled.
    const firstRecord = await loadStoredEnrollment(firstVault, NOW_MS);
    expect(firstRecord?.submitted).toBe(true);
    if (firstRecord === undefined) return;
    const document = buildExportDocument(ACTOR_ID, firstRecord, NOW_MS + 1_000);
    const recoveryKey = generateRecoveryKey();
    const recoveryCode = encodeRecoveryCode(recoveryKey);
    const { archive } = sealRecoveryArchive(document, recoveryKey);

    // 3. Simulate losing this device's vault entirely — a fresh vault double, nothing
    // carried over from `firstVault`.
    const secondVault = memoryVault();
    expect(secondVault.records.size).toBe(0);

    // 4. Import via the CLI recovery flow: verifies the served root & sequence-1 roster,
    // chains sequence 2 carrying Device 1 + new Device 2, and persists the unsubmitted record.
    const io = scriptedIo(recoveryCode);
    const importExit = await runImportRecoveryFlow({
      io,
      transport,
      openVault: () => Promise.resolve(secondVault),
      actorId: ACTOR_ID,
      archiveBytes: archive,
      nowMs: () => NOW_MS + 2_000,
    });
    expect(importExit).toBe(0);
    expect(io.err).toEqual([]);

    const restoredRecord = await loadStoredEnrollment(secondVault, NOW_MS + 2_000);
    expect(restoredRecord).toBeDefined();
    if (restoredRecord === undefined) return;
    expect(restoredRecord.submitted).toBe(false);
    expect(restoredRecord.createdRoot).toBe(false);
    expect(restoredRecord.identity.ownRoster.sequence).toBe(2);
    expect(restoredRecord.rootPrivate).toBeDefined();
    if (restoredRecord.rootPrivate === undefined) return;
    expect([...signingKeyPairFromPrivate(restoredRecord.rootPrivate).publicKey]).toEqual([
      ...rootPublicKey,
    ]);

    // 5. The next `enrollThisDevice` run on this vault submits the chained sequence-2 roster
    // against the strict server-equivalent transport.
    const secondOutcome = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault: secondVault,
      nowMs: () => NOW_MS + 3_000,
    });
    expect(secondOutcome.status).toBe('enrolled');
    if (secondOutcome.status !== 'enrolled') return;

    // A NEW device certificate/id — never the old device's identity resurrected.
    expect(secondOutcome.identity.deviceId).not.toBe(firstDeviceId);
    // The SAME messaging root — this is a link/restore, not an identity rotation.
    expect([...secondOutcome.identity.ownRoster.root.publicKey]).toEqual([...rootPublicKey]);
    expect(secondOutcome.createdRoot).toBe(false);
    expect(secondOutcome.rosterSequence).toBe(2n);

    // Server-side roster advanced monotonically to sequence 2, chaining from sequence 1's
    // digest and carrying forward Device 1 alongside the newly enrolled Device 2.
    expect(node.roster?.sequence).toBe(2n);
    if (node.roster === undefined) return;
    expect(bytesEqual(node.roster.previousDigest, firstRosterDigest)).toBe(true);
    expect(node.roster.entries).toHaveLength(2);
    const carriedFirst = node.roster.entries.find((entry) => entry.deviceId === firstDeviceId);
    const enrolledSecond = node.roster.entries.find(
      (entry) => entry.deviceId === secondOutcome.identity.deviceId,
    );
    expect(carriedFirst?.active).toBe(true);
    expect(
      carriedFirst !== undefined &&
        bytesEqual(carriedFirst.certificateDigest, firstCertificateDigest),
    ).toBe(true);
    expect(enrolledSecond?.active).toBe(true);

    // Negative assertions: the restored vault holds only the opaque enrollment record —
    // no session record, skipped key, prekey, or old device key ever reached it. (Every
    // ratchet-session method on this vault double throws if called at all, so a violation
    // anywhere above would already have failed the test.)
    expect([...secondVault.records.keys()]).toEqual([ENROLLMENT_RECORD_KEY]);
  });

  it('rejects an unchained sequence-1 genesis roster on restore (E2EE_ROSTER_CONFLICT guard)', async () => {
    const node: FakeNodeState = { certificates: [], enrollRequests: [] };
    const transport = fakeTransport(node);

    const firstVault = memoryVault();
    const firstOutcome = await enrollThisDevice({
      actorId: ACTOR_ID,
      transport,
      vault: firstVault,
      nowMs: () => NOW_MS,
    });
    expect(firstOutcome.status).toBe('enrolled');

    const firstRecord = await loadStoredEnrollment(firstVault, NOW_MS);
    if (firstRecord === undefined) throw new Error('expected stored first enrollment');
    const document = buildExportDocument(ACTOR_ID, firstRecord, NOW_MS + 1_000);
    const recoveryKey = generateRecoveryKey();
    const { archive } = sealRecoveryArchive(document, recoveryKey);

    const opened = openRecoveryArchive(archive, recoveryKey);
    if (node.roster === undefined) throw new Error('expected published roster');
    const plan = buildRestorePlan(opened, {
      sequence: node.roster.sequence,
      digest: node.roster.digest,
    });
    // Building without the served roster context mints a sequence-1 genesis roster, which
    // real server `roster-chain.ts#appendRoster` rejects with E2EE_ROSTER_CONFLICT.
    const unchainedRecord = buildRestoredEnrollmentRecord(plan, NOW_MS + 2_000);
    expect(unchainedRecord.identity.ownRoster.sequence).toBe(1);

    const secondVault = memoryVault();
    await saveStoredEnrollment(secondVault, unchainedRecord);
    await expect(
      enrollThisDevice({
        actorId: ACTOR_ID,
        transport,
        vault: secondVault,
        nowMs: () => NOW_MS + 3_000,
      }),
    ).rejects.toThrow(/Roster sequence must advance by exactly 1/);
  });
});
