/**
 * Issue #332 at the runtime level: a device is not in its own fanout, so a sent message
 * is only ever re-readable if this client wrote it to its own vault. Everything here runs
 * the real send pipeline (real X3DH/Double Ratchet against the shared fake node) over a
 * real encrypted `FileVaultStore`, then CLOSES it and opens a second sender against the
 * same bytes — the restart the in-memory local echo never survived.
 */
import { commitFranking, createFrankingOpeningKey, sealDeviceEnvelope } from '@patches/crypto';
import { E2EE_FRANKING_PROFILE_V1 } from '@patches/domain';
import { describe, expect, it } from 'vitest';

import { createVaultE2eeSender, type E2eeTransports } from './e2ee-send.js';
import {
  approveLinkOffer,
  beginDeviceLinkOffer,
  pollLinkedEnrollment,
} from '../e2ee/device-link.js';
import { enrollThisDevice, loadStoredEnrollment } from '../e2ee/enrollment.js';
import { buildHistoryTransfer } from '../e2ee/history-transfer.js';
import { loadInboundMessages } from '../e2ee/inbound-messages.js';
import { loadInboxNotices } from '../e2ee/inbox-notices.js';
import { selfPrekeyBundle, type LocalDeviceIdentity } from '../e2ee/local-identity.js';
import { TypedRatchetVault } from '../e2ee/ratchet-vault.js';
import { E2EE_RECEIVE_UNAVAILABLE_COPY, encodeHistoryPlaintext } from '../e2ee/runtime.js';
import { establishInitiatorSession, withInitialFraming } from '../e2ee/session-setup.js';
import {
  MemoryVaultFs,
  SimulatedCrash,
  TEST_ACCOUNT,
  createFakeE2eeNode,
  fakeKeyring,
  fakeMessagingMailboxTransport,
  fakeMessagingSendTransport,
  fakeTransport,
  registerMessagingDevice,
  type FakeE2eeNode,
} from '../e2ee/test-support.js';
import type { VaultFileHandle, VaultFileOperations } from '../e2ee/vault-file-operations.js';
import {
  GuardedFileVaultKeyProvider,
  KeyringVaultKeyProvider,
} from '../e2ee/vault-key-providers.js';
import { FileVaultStore, MemoryVaultStore } from '../e2ee/vault-store.js';

const CONVERSATION_ID = 'conv-332';
const VAULT_PATH = '/vault/patches.bin';
const NOW_MS = Date.UTC(2026, 7, 28);
const now = (): number => NOW_MS;

/** A durable vault whose bytes outlive any one store instance, so "reopen" is real. */
function durableVault(
  fs: VaultFileOperations,
  keyring: ReturnType<typeof fakeKeyring>,
): () => TypedRatchetVault {
  return () =>
    new TypedRatchetVault(
      new FileVaultStore({
        provider: new KeyringVaultKeyProvider({ account: TEST_ACCOUNT, keyring: keyring.keyring }),
        account: TEST_ACCOUNT,
        path: VAULT_PATH,
        fileOperations: fs,
      }),
    );
}

function transportsFor(
  node: FakeE2eeNode,
  identity: LocalDeviceIdentity,
  participantActorIds: readonly string[],
): E2eeTransports {
  return {
    ...fakeMessagingSendTransport({
      node,
      actorId: identity.actorId,
      deviceId: identity.deviceId,
      participantActorIds,
      nowMs: now,
    }),
    ...fakeMessagingMailboxTransport({ node, deviceId: identity.deviceId, nowMs: now }),
  };
}

async function enrolledIdentity(node: FakeE2eeNode, actorId: string): Promise<LocalDeviceIdentity> {
  const store = new MemoryVaultStore();
  await store.open();
  const vault = new TypedRatchetVault(store);
  await enrollThisDevice({
    actorId,
    transport: fakeTransport({ actorId, node }),
    vault,
    nowMs: now,
  });
  const stored = await loadStoredEnrollment(vault, NOW_MS);
  if (stored === undefined) throw new Error('test setup: enrollment must be stored');
  registerMessagingDevice(node, stored.identity);
  return stored.identity;
}

describe('vault-backed sender — own messages survive a restart (issue #332)', () => {
  it('re-reads a sent message from the vault after the sender is closed and reopened', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-332';
    const bob = 'bob-332';
    const fs = new MemoryVaultFs();
    const keyring = fakeKeyring();
    const openVault = durableVault(fs, keyring);

    // Alice's device identity is enrolled in its own vault; the durable vault under test
    // holds her ratchet + own-message state for this conversation.
    const aliceIdentity = await enrolledIdentity(node, alice);
    await enrolledIdentity(node, bob);
    const enrolled = {
      identity: aliceIdentity,
      transports: transportsFor(node, aliceIdentity, [alice, bob]),
    };

    const firstVault = openVault();
    const first = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: firstVault,
      nowMs: now,
      enrolled,
    });
    const sentRow = await first.send(CONVERSATION_ID, 'hello from alice');
    expect(sentRow).toMatchObject({ body: 'hello from alice', sentByViewer: true });
    // An injected vault is not owned by the sender, so the test releases the file lock the
    // way the app's own lifecycle would — a second store cannot open while the first holds it.
    first.close();
    firstVault.close();

    const secondVault = openVault();
    const second = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: secondVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    const reopened = await second.pollMailbox(CONVERSATION_ID);
    second.close();
    secondVault.close();

    // Nothing was redelivered — Alice is not in her own fanout — so this row can only
    // have come from the vault.
    expect(reopened.rows).toEqual([
      {
        kind: 'message',
        id: sentRow.id,
        senderLabel: 'you',
        body: 'hello from alice',
        sentByViewer: true,
        atMs: now(),
      },
    ]);
  });

  it('keeps a failed send, marked undelivered, instead of losing the text', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-332b';
    const bob = 'bob-332b';
    const fs = new MemoryVaultFs();
    const keyring = fakeKeyring();
    const openVault = durableVault(fs, keyring);

    const aliceIdentity = await enrolledIdentity(node, alice);
    await enrolledIdentity(node, bob);
    const broken: E2eeTransports = {
      ...transportsFor(node, aliceIdentity, [alice, bob]),
      sendEnvelopes: () => Promise.reject(new Error('network is down')),
    };

    const firstVault = openVault();
    const first = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: firstVault,
      nowMs: now,
      enrolled: { identity: aliceIdentity, transports: broken },
    });
    await expect(first.send(CONVERSATION_ID, 'never left the device')).rejects.toThrow();
    first.close();
    firstVault.close();

    const secondVault = openVault();
    const second = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: secondVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    const reopened = await second.pollMailbox(CONVERSATION_ID);
    second.close();
    secondVault.close();

    expect(reopened.rows).toHaveLength(1);
    const [row] = reopened.rows;
    if (row?.kind !== 'message') throw new Error('expected the stored own-message row');
    expect(row).toEqual({
      kind: 'message',
      id: row.id,
      senderLabel: 'you',
      body: 'never left the device',
      sentByViewer: true,
      atMs: now(),
      deliveryFailed: true,
    });
    // The send never reached the node, so no envelope id exists: the id can only be the
    // locally minted own-message one.
    expect(row.id.startsWith('own:')).toBe(true);
  });
});

/**
 * Wraps `MemoryVaultFs` to count real vault commits (atomic temp -> vault renames) and
 * inject a `SimulatedCrash` on the N-th vault commit while leaving lock-file writes untouched.
 */
class FaultingVaultFs implements VaultFileOperations {
  readonly base = new MemoryVaultFs();
  vaultCommitAttempts = 0;
  failOnCommit: number | undefined;
  faultTriggered = false;

  mkdir(path: string, _options: { recursive: true; mode: number }): Promise<unknown> {
    return this.base.mkdir(path);
  }
  openWriteExclusive(path: string, mode: number): Promise<VaultFileHandle> {
    return this.base.openWriteExclusive(path, mode);
  }
  readFile(path: string): Promise<Uint8Array> {
    return this.base.readFile(path);
  }
  rename(from: string, to: string): Promise<void> {
    if (to === VAULT_PATH) {
      this.vaultCommitAttempts += 1;
      if (this.failOnCommit === this.vaultCommitAttempts) {
        this.faultTriggered = true;
        this.failOnCommit = undefined;
        return Promise.reject(new SimulatedCrash());
      }
    }
    return this.base.rename(from, to);
  }
  readdir(path: string): Promise<string[]> {
    return this.base.readdir(path);
  }
  rm(path: string, _options: { force: true }): Promise<void> {
    return this.base.rm(path);
  }
  chmod(path: string, mode: number): Promise<void> {
    return this.base.chmod(path, mode);
  }
  syncDirectory(_path: string): Promise<void> {
    return this.base.syncDirectory();
  }
  isProcessAlive(pid: number): boolean {
    return this.base.isProcessAlive(pid);
  }
}

interface SpiedTransports {
  readonly transports: E2eeTransports;
  readonly ackCalls: (readonly string[])[];
  readonly ackedIds: string[];
}

function spiedTransportsFor(
  node: FakeE2eeNode,
  identity: LocalDeviceIdentity,
  participantActorIds: readonly string[],
): SpiedTransports {
  const base = transportsFor(node, identity, participantActorIds);
  const ackCalls: (readonly string[])[] = [];
  const ackedIds: string[] = [];
  return {
    ackCalls,
    ackedIds,
    transports: {
      ...base,
      acknowledge: (ids) => {
        ackCalls.push([...ids]);
        ackedIds.push(...ids);
        return base.acknowledge(ids);
      },
    },
  };
}

interface ReceiveFixture {
  readonly node: FakeE2eeNode;
  readonly convId: string;
  readonly alice: string;
  readonly bob: string;
  readonly bobIdentity: LocalDeviceIdentity;
  readonly bobFs: FaultingVaultFs;
  readonly bobKeyring: ReturnType<typeof fakeKeyring>;
  readonly openBobVault: () => TypedRatchetVault;
  readonly deliveredEnvelopeId: string;
  readonly replayDeliveredEnvelope: () => void;
}

async function setupAliceToBobDelivery(options: {
  readonly suffix: string;
  readonly body?: string;
  readonly enrollBobInDurableVault?: boolean;
}): Promise<ReceiveFixture> {
  const node = createFakeE2eeNode();
  const alice = `alice-403-${options.suffix}`;
  const bob = `bob-403-${options.suffix}`;
  const convId = `conv-403-${options.suffix}`;
  const body = options.body ?? 'hello bob from alice';

  const aliceIdentity = await enrolledIdentity(node, alice);
  const bobFs = new FaultingVaultFs();
  const bobKeyring = fakeKeyring();
  const openBobVault = durableVault(bobFs, bobKeyring);

  let bobIdentity: LocalDeviceIdentity;
  if (options.enrollBobInDurableVault === true) {
    const enrollVault = openBobVault();
    await enrollVault.open();
    await enrollThisDevice({
      actorId: bob,
      transport: fakeTransport({ actorId: bob, node }),
      vault: enrollVault,
      nowMs: now,
    });
    const stored = await loadStoredEnrollment(enrollVault, NOW_MS);
    enrollVault.close();
    if (stored === undefined) throw new Error('test setup: bob enrollment must be stored');
    registerMessagingDevice(node, stored.identity);
    bobIdentity = stored.identity;
    // Reset commit counter after enrollment setup so commit #1 is the first receive write.
    bobFs.vaultCommitAttempts = 0;
  } else {
    bobIdentity = await enrolledIdentity(node, bob);
  }

  const aliceVault = new TypedRatchetVault(new MemoryVaultStore());
  const aliceSender = createVaultE2eeSender({
    account: TEST_ACCOUNT,
    allowInsecureKeyFile: false,
    vault: aliceVault,
    nowMs: now,
    enrolled: {
      identity: aliceIdentity,
      transports: transportsFor(node, aliceIdentity, [alice, bob]),
    },
  });
  await aliceSender.send(convId, body);
  aliceSender.close();
  aliceVault.close();

  const deliveredSnapshot = [...(node.mailboxesByDevice.get(bobIdentity.deviceId) ?? [])];
  if (deliveredSnapshot.length !== 1 || deliveredSnapshot[0] === undefined) {
    throw new Error('test setup: expected exactly one delivered envelope for bob');
  }
  const deliveredEnvelopeId = deliveredSnapshot[0].envelopeId;

  return {
    node,
    convId,
    alice,
    bob,
    bobIdentity,
    bobFs,
    bobKeyring,
    openBobVault,
    deliveredEnvelopeId,
    replayDeliveredEnvelope: () => {
      node.mailboxesByDevice.set(bobIdentity.deviceId, [...deliveredSnapshot]);
    },
  };
}

function openBobSender(
  fixture: ReceiveFixture,
  spied: SpiedTransports,
): {
  readonly vault: TypedRatchetVault;
  readonly sender: ReturnType<typeof createVaultE2eeSender>;
} {
  const vault = fixture.openBobVault();
  const sender = createVaultE2eeSender({
    account: TEST_ACCOUNT,
    allowInsecureKeyFile: false,
    vault,
    nowMs: now,
    enrolled: { identity: fixture.bobIdentity, transports: spied.transports },
  });
  return { vault, sender };
}

async function runPollExpectingFault(
  sender: ReturnType<typeof createVaultE2eeSender>,
  convId: string,
  reading: boolean,
): Promise<{ readonly threw: boolean; readonly error: string | undefined }> {
  try {
    const result = await sender.pollMailbox(convId, { reading });
    return { threw: false, error: result.error };
  } catch {
    return { threw: true, error: undefined };
  }
}

describe('vault-backed sender — durable receive and unread atomicity (issue #403)', () => {
  it('fault on the very first vault write of a non-reading receive leaves zero ACKs and unchanged vault, then recovers on retry and replay', async () => {
    const fixture = await setupAliceToBobDelivery({ suffix: 'first-write' });
    const spied = spiedTransportsFor(fixture.node, fixture.bobIdentity, [
      fixture.alice,
      fixture.bob,
    ]);
    fixture.bobFs.failOnCommit = 1;

    const first = openBobSender(fixture, spied);
    const failedOutcome = await runPollExpectingFault(first.sender, fixture.convId, false);
    first.sender.close();
    first.vault.close();

    expect(fixture.bobFs.faultTriggered).toBe(true);
    expect(failedOutcome.threw || failedOutcome.error === E2EE_RECEIVE_UNAVAILABLE_COPY).toBe(true);
    expect(spied.ackedIds).toEqual([]);

    // Reopen fresh vault against the SAME MemoryVaultFs bytes: state must be unchanged.
    const inspect = openBobSender(fixture, spied);
    expect(await inspect.sender.conversationUnread(fixture.convId)).toBeUndefined();
    expect(await inspect.vault.listSessions()).toEqual([]);
    expect(await loadInboundMessages(inspect.vault, fixture.convId)).toEqual([]);

    // Retry with fault cleared: exactly 1 ACK, 1 decrypted message row, durable unread === 1.
    const retried = await inspect.sender.pollMailbox(fixture.convId, { reading: false });
    inspect.sender.close();
    inspect.vault.close();

    expect(retried.error).toBeUndefined();
    expect(spied.ackCalls).toEqual([[fixture.deliveredEnvelopeId]]);
    expect(retried.rows).toEqual([
      {
        kind: 'message',
        id: fixture.deliveredEnvelopeId,
        senderLabel: `@${fixture.alice}`,
        body: 'hello bob from alice',
        sentByViewer: false,
      },
    ]);

    const afterRetry = openBobSender(fixture, spied);
    expect(await afterRetry.sender.conversationUnread(fixture.convId)).toBe(1);
    expect(await loadInboundMessages(afterRetry.vault, fixture.convId)).toEqual([
      {
        id: fixture.deliveredEnvelopeId,
        senderLabel: `@${fixture.alice}`,
        body: 'hello bob from alice',
      },
    ]);
    afterRetry.sender.close();
    afterRetry.vault.close();

    // Simulate a lost ACK by replaying the exact same envelope, reopening, and polling again.
    fixture.replayDeliveredEnvelope();
    const onReplay = openBobSender(fixture, spied);
    const replayed = await onReplay.sender.pollMailbox(fixture.convId, { reading: false });
    onReplay.sender.close();
    onReplay.vault.close();

    expect(replayed.error).toBeUndefined();
    expect(replayed.rows).toHaveLength(1);

    const afterReplay = openBobSender(fixture, spied);
    expect(await afterReplay.sender.conversationUnread(fixture.convId)).toBe(1);
    expect(await loadInboundMessages(afterReplay.vault, fixture.convId)).toHaveLength(1);
    afterReplay.sender.close();
    afterReplay.vault.close();
  });

  it('never leaves an orphan ratchet advance or premature ACK at ANY vault commit boundary during a non-reading receive', async () => {
    let testedCommits = 0;
    for (let failAtCommit = 1; failAtCommit <= 10; failAtCommit += 1) {
      const fixture = await setupAliceToBobDelivery({
        suffix: `boundary-${String(failAtCommit)}`,
      });
      const spied = spiedTransportsFor(fixture.node, fixture.bobIdentity, [
        fixture.alice,
        fixture.bob,
      ]);
      fixture.bobFs.failOnCommit = failAtCommit;

      const first = openBobSender(fixture, spied);
      const outcome = await runPollExpectingFault(first.sender, fixture.convId, false);
      first.sender.close();
      first.vault.close();

      if (!fixture.bobFs.faultTriggered) break;
      testedCommits += 1;

      expect(
        outcome.threw || outcome.error === E2EE_RECEIVE_UNAVAILABLE_COPY,
        `commit #${String(failAtCommit)} fault must fail the poll`,
      ).toBe(true);
      expect(spied.ackedIds, `commit #${String(failAtCommit)} fault must send ZERO ACKs`).toEqual(
        [],
      );

      // Reopen fresh store: vault state must be completely unchanged (no orphan ratchet,
      // no partial unread without message, no message without unread).
      const reopened = openBobSender(fixture, spied);
      expect(
        await reopened.sender.conversationUnread(fixture.convId),
        `commit #${String(failAtCommit)} fault must leave unread undefined`,
      ).toBeUndefined();
      expect(
        await reopened.vault.listSessions(),
        `commit #${String(failAtCommit)} fault must leave no orphan ratchet/index records`,
      ).toEqual([]);
      expect(
        await loadInboundMessages(reopened.vault, fixture.convId),
        `commit #${String(failAtCommit)} fault must leave zero persisted inbound rows`,
      ).toEqual([]);

      // Clear fault and retry on the reopened store: 1 ACK, 1 message row, durable unread === 1.
      const retried = await reopened.sender.pollMailbox(fixture.convId, { reading: false });
      reopened.sender.close();
      reopened.vault.close();

      expect(retried.error).toBeUndefined();
      expect(spied.ackCalls).toEqual([[fixture.deliveredEnvelopeId]]);
      expect(retried.rows).toHaveLength(1);

      const verified = openBobSender(fixture, spied);
      expect(await verified.sender.conversationUnread(fixture.convId)).toBe(1);
      expect(await loadInboundMessages(verified.vault, fixture.convId)).toHaveLength(1);
      verified.sender.close();
      verified.vault.close();

      // Replay the same envelope (lost ACK) and reopen again: no duplicate row, no double unread.
      fixture.replayDeliveredEnvelope();
      const replayRun = openBobSender(fixture, spied);
      await replayRun.sender.pollMailbox(fixture.convId, { reading: false });
      replayRun.sender.close();
      replayRun.vault.close();

      const afterReplay = openBobSender(fixture, spied);
      expect(await afterReplay.sender.conversationUnread(fixture.convId)).toBe(1);
      expect(await loadInboundMessages(afterReplay.vault, fixture.convId)).toHaveLength(1);
      afterReplay.sender.close();
      afterReplay.vault.close();
    }
    expect(testedCommits).toBe(1);
  });

  it('does not prematurely ACK or leave ghost unread / lost message when the final non-reading receive write fails', async () => {
    // Measure how many vault commits a clean non-reading receive performs so we always hit
    // the FINAL receive persistence write (commit #4 on unfixed split commits; commit #1 once atomic).
    const probe = await setupAliceToBobDelivery({ suffix: 'probe-final' });
    const probeSpied = spiedTransportsFor(probe.node, probe.bobIdentity, [probe.alice, probe.bob]);
    const probeBob = openBobSender(probe, probeSpied);
    await probeBob.sender.pollMailbox(probe.convId, { reading: false });
    probeBob.sender.close();
    probeBob.vault.close();
    const finalCommitIndex = probe.bobFs.vaultCommitAttempts;
    expect(finalCommitIndex).toBeGreaterThanOrEqual(1);

    const fixture = await setupAliceToBobDelivery({ suffix: 'final-write' });
    const spied = spiedTransportsFor(fixture.node, fixture.bobIdentity, [
      fixture.alice,
      fixture.bob,
    ]);
    fixture.bobFs.failOnCommit = finalCommitIndex;

    const first = openBobSender(fixture, spied);
    await runPollExpectingFault(first.sender, fixture.convId, false);
    first.sender.close();
    first.vault.close();

    expect(fixture.bobFs.faultTriggered).toBe(true);

    const reopened = openBobSender(fixture, spied);
    const unreadOnReopen = await reopened.sender.conversationUnread(fixture.convId);
    const inboundOnReopen = await loadInboundMessages(reopened.vault, fixture.convId);
    // Required durability invariant: ZERO ACKs sent before receive persistence finishes,
    // and no ghost unread count without the corresponding message row on reopen.
    expect({
      ackedIds: spied.ackedIds,
      unreadOnReopen,
      inboundCountOnReopen: inboundOnReopen.length,
      remainingInMailbox: (fixture.node.mailboxesByDevice.get(fixture.bobIdentity.deviceId) ?? [])
        .length,
    }).toEqual({
      ackedIds: [],
      unreadOnReopen: undefined,
      inboundCountOnReopen: 0,
      remainingInMailbox: 1,
    });

    const retried = await reopened.sender.pollMailbox(fixture.convId, { reading: false });
    reopened.sender.close();
    reopened.vault.close();

    expect(retried.error).toBeUndefined();
    expect(spied.ackCalls).toEqual([[fixture.deliveredEnvelopeId]]);
    expect(retried.rows).toHaveLength(1);

    const afterRetry = openBobSender(fixture, spied);
    expect(await afterRetry.sender.conversationUnread(fixture.convId)).toBe(1);
    expect(await loadInboundMessages(afterRetry.vault, fixture.convId)).toHaveLength(1);
    afterRetry.sender.close();
    afterRetry.vault.close();
  });

  it('does not prematurely ACK or lose a received message when the final reading-mode vault write fails', async () => {
    const probe = await setupAliceToBobDelivery({ suffix: 'probe-reading' });
    const probeSpied = spiedTransportsFor(probe.node, probe.bobIdentity, [probe.alice, probe.bob]);
    const probeBob = openBobSender(probe, probeSpied);
    await probeBob.sender.pollMailbox(probe.convId, { reading: true });
    probeBob.sender.close();
    probeBob.vault.close();
    const finalCommitIndex = probe.bobFs.vaultCommitAttempts;

    const fixture = await setupAliceToBobDelivery({ suffix: 'reading-final' });
    const spied = spiedTransportsFor(fixture.node, fixture.bobIdentity, [
      fixture.alice,
      fixture.bob,
    ]);
    fixture.bobFs.failOnCommit = finalCommitIndex;

    const first = openBobSender(fixture, spied);
    await runPollExpectingFault(first.sender, fixture.convId, true);
    first.sender.close();
    first.vault.close();

    expect(fixture.bobFs.faultTriggered).toBe(true);

    const reopened = openBobSender(fixture, spied);
    // Open the injected vault via sender before inspecting persisted records directly.
    const unreadOnReopen = await reopened.sender.conversationUnread(fixture.convId);
    const inboundOnReopen = await loadInboundMessages(reopened.vault, fixture.convId);
    expect({
      ackedIds: spied.ackedIds,
      unreadOnReopen,
      inboundCountOnReopen: inboundOnReopen.length,
      remainingInMailbox: (fixture.node.mailboxesByDevice.get(fixture.bobIdentity.deviceId) ?? [])
        .length,
    }).toEqual({
      ackedIds: [],
      unreadOnReopen: undefined,
      inboundCountOnReopen: 0,
      remainingInMailbox: 1,
    });
    const retried = await reopened.sender.pollMailbox(fixture.convId, { reading: true });
    reopened.sender.close();
    reopened.vault.close();

    expect(retried.error).toBeUndefined();
    expect(spied.ackCalls).toEqual([[fixture.deliveredEnvelopeId]]);
    expect(retried.rows).toHaveLength(1);

    const afterRetry = openBobSender(fixture, spied);
    expect(await afterRetry.sender.conversationUnread(fixture.convId)).toBeUndefined();
    expect(await loadInboundMessages(afterRetry.vault, fixture.convId)).toHaveLength(1);
    afterRetry.sender.close();
    afterRetry.vault.close();
  });

  it('on an enrolled durable vault, a post-ratchet prekey-consumption or history write fault never loses the message or unread on retry', async () => {
    let testedCommits = 0;
    for (let failAtCommit = 1; failAtCommit <= 10; failAtCommit += 1) {
      const fixture = await setupAliceToBobDelivery({
        suffix: `enrolled-${String(failAtCommit)}`,
        enrollBobInDurableVault: true,
      });
      const spied = spiedTransportsFor(fixture.node, fixture.bobIdentity, [
        fixture.alice,
        fixture.bob,
      ]);
      fixture.bobFs.failOnCommit = failAtCommit;

      const first = openBobSender(fixture, spied);
      await runPollExpectingFault(first.sender, fixture.convId, false);
      first.sender.close();
      first.vault.close();

      if (!fixture.bobFs.faultTriggered) break;
      testedCommits += 1;

      // Zero premature ACKs on ANY write failure during receive.
      expect(
        spied.ackedIds,
        `enrolled commit #${String(failAtCommit)} fault must send ZERO ACKs`,
      ).toEqual([]);

      // On reopen, inbound history and unread MUST agree (either both absent or both present —
      // never a committed ratchet without history/unread or ghost unread without history).
      const reopened = openBobSender(fixture, spied);
      const unreadBeforeRetry = await reopened.sender.conversationUnread(fixture.convId);
      const inboundBeforeRetry = await loadInboundMessages(reopened.vault, fixture.convId);
      const allOrNothing =
        (inboundBeforeRetry.length === 0 && unreadBeforeRetry === undefined) ||
        (inboundBeforeRetry.length === 1 && unreadBeforeRetry === 1);
      expect(
        allOrNothing,
        `enrolled commit #${String(failAtCommit)} left split state: inbound=${String(inboundBeforeRetry.length)}, unread=${String(unreadBeforeRetry)}`,
      ).toBe(true);

      // Clear fault and retry on the reopened store: 1 ACK, 1 decrypted message row, unread === 1.
      const retried = await reopened.sender.pollMailbox(fixture.convId, { reading: false });
      reopened.sender.close();
      reopened.vault.close();

      expect(retried.error).toBeUndefined();
      expect(spied.ackCalls).toEqual([[fixture.deliveredEnvelopeId]]);
      expect(
        retried.rows,
        `enrolled commit #${String(failAtCommit)} retry must yield the 1 decrypted message row (not drop it as a replay duplicate)`,
      ).toHaveLength(1);

      const afterRetry = openBobSender(fixture, spied);
      expect(await afterRetry.sender.conversationUnread(fixture.convId)).toBe(1);
      expect(await loadInboundMessages(afterRetry.vault, fixture.convId)).toHaveLength(1);
      afterRetry.sender.close();
      afterRetry.vault.close();

      // Replay the same envelope (lost ACK) and reopen again: no duplicate row, no double unread.
      fixture.replayDeliveredEnvelope();
      const replayRun = openBobSender(fixture, spied);
      await replayRun.sender.pollMailbox(fixture.convId, { reading: false });
      replayRun.sender.close();
      replayRun.vault.close();

      const afterReplay = openBobSender(fixture, spied);
      expect(await afterReplay.sender.conversationUnread(fixture.convId)).toBe(1);
      expect(await loadInboundMessages(afterReplay.vault, fixture.convId)).toHaveLength(1);
      afterReplay.sender.close();
      afterReplay.vault.close();
    }
    expect(testedCommits).toBeGreaterThanOrEqual(1);
  });

  it('persists linked own-device chat echoes atomically across restart without incrementing unread', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-403-echo';
    const bob = 'bob-403-echo';
    const convId = 'conv-403-echo';

    // Alice enrolls device A1, links second device A2 (ADR 0037 §1), and Bob enrolls B1.
    const a1Store = new MemoryVaultStore();
    await a1Store.open();
    const a1Vault = new TypedRatchetVault(a1Store);
    const a1EnrollTransport = fakeTransport({ actorId: alice, node });
    await enrollThisDevice({
      actorId: alice,
      transport: a1EnrollTransport,
      vault: a1Vault,
      nowMs: now,
    });

    const a2SeedStore = new MemoryVaultStore();
    await a2SeedStore.open();
    const a2SeedVault = new TypedRatchetVault(a2SeedStore);
    const a2EnrollTransport = fakeTransport({ actorId: alice, node });
    const offer = await beginDeviceLinkOffer({
      actorId: alice,
      transport: a2EnrollTransport,
      vault: a2SeedVault,
      nowMs: now,
    });
    await approveLinkOffer({
      actorId: alice,
      linkId: offer.linkId,
      transport: a1EnrollTransport,
      vault: a1Vault,
      nowMs: now,
    });
    expect(
      await pollLinkedEnrollment({
        actorId: alice,
        transport: a2EnrollTransport,
        vault: a2SeedVault,
        nowMs: now,
      }),
    ).toBe('enrolled');

    const storedA1 = await loadStoredEnrollment(a1Vault, NOW_MS);
    const storedA2 = await loadStoredEnrollment(a2SeedVault, NOW_MS);
    if (storedA1 === undefined || storedA2 === undefined) {
      throw new Error('test setup: A1 and A2 enrollments must exist');
    }
    registerMessagingDevice(node, storedA1.identity);
    registerMessagingDevice(node, storedA2.identity);
    await enrolledIdentity(node, bob);

    // Device A1 sends a chat message; ADR 0020 §7 fanout delivers an own-device echo to A2.
    const a1Sender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: new TypedRatchetVault(new MemoryVaultStore()),
      nowMs: now,
      enrolled: {
        identity: storedA1.identity,
        transports: transportsFor(node, storedA1.identity, [alice, bob]),
      },
    });
    await a1Sender.send(convId, 'sent from device 1');
    a1Sender.close();

    const deliveredToA2 = [...(node.mailboxesByDevice.get(storedA2.identity.deviceId) ?? [])];
    expect(deliveredToA2).toHaveLength(1);
    const echoEnvelopeId = deliveredToA2[0]?.envelopeId;
    if (echoEnvelopeId === undefined) throw new Error('test setup: missing echo envelope');

    const a2Fs = new FaultingVaultFs();
    const a2Keyring = fakeKeyring();
    const openA2Vault = durableVault(a2Fs, a2Keyring);
    const spied = spiedTransportsFor(node, storedA2.identity, [alice, bob]);
    const openA2 = () => {
      const vault = openA2Vault();
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: false,
        vault,
        nowMs: now,
        enrolled: { identity: storedA2.identity, transports: spied.transports },
      });
      return { vault, sender };
    };

    // Fault commit #1: 0 ACKs, unchanged vault.
    a2Fs.failOnCommit = 1;
    const first = openA2();
    const failed = await first.sender.pollMailbox(convId, { reading: false });
    first.sender.close();
    first.vault.close();
    expect(a2Fs.faultTriggered).toBe(true);
    expect(failed.error).toBe(E2EE_RECEIVE_UNAVAILABLE_COPY);
    expect(spied.ackedIds).toEqual([]);

    // Reopen, retry with fault cleared: 1 ACK, persisted with sentByViewer: true, unread still undefined.
    const retry = openA2();
    const retried = await retry.sender.pollMailbox(convId, { reading: false });
    retry.sender.close();
    retry.vault.close();
    expect(retried.error).toBeUndefined();
    expect(spied.ackCalls).toEqual([[echoEnvelopeId]]);
    expect(retried.rows).toEqual([
      {
        kind: 'message',
        id: echoEnvelopeId,
        senderLabel: 'you',
        body: 'sent from device 1',
        sentByViewer: true,
      },
    ]);

    // Reopen fresh vault (empty mailbox): own-device echo survives restart with zero unread bump.
    const reopened = openA2();
    expect(await reopened.sender.conversationUnread(convId)).toBeUndefined();
    const reloaded = await reopened.sender.pollMailbox(convId, { reading: true });
    reopened.sender.close();
    reopened.vault.close();
    expect(reloaded.rows).toEqual([
      {
        kind: 'message',
        id: echoEnvelopeId,
        senderLabel: 'you',
        body: 'sent from device 1',
        sentByViewer: true,
      },
    ]);

    // Replay same echo envelope (lost ACK) + reopen: no duplicate, unread still undefined.
    node.mailboxesByDevice.set(storedA2.identity.deviceId, [...deliveredToA2]);
    const onReplay = openA2();
    await onReplay.sender.pollMailbox(convId, { reading: false });
    onReplay.sender.close();
    onReplay.vault.close();

    const afterReplay = openA2();
    expect(await afterReplay.sender.conversationUnread(convId)).toBeUndefined();
    expect(await loadInboundMessages(afterReplay.vault, convId)).toHaveLength(1);
    afterReplay.sender.close();
    afterReplay.vault.close();
  });

  it('persists inbound messages and unread durably across conversations on an account-wide drain', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-403-wide';
    const bob = 'bob-403-wide';
    const convA = 'conv-403-wide-a';
    const convB = 'conv-403-wide-b';

    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    const aliceSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: new TypedRatchetVault(new MemoryVaultStore()),
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    await aliceSender.send(convA, 'message in thread A');
    await aliceSender.send(convB, 'message in thread B');
    aliceSender.close();

    const bobFs = new FaultingVaultFs();
    const bobKeyring = fakeKeyring();
    const openBobVault = durableVault(bobFs, bobKeyring);
    const spied = spiedTransportsFor(node, bobIdentity, [alice, bob]);
    const openBob = () => {
      const vault = openBobVault();
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: false,
        vault,
        nowMs: now,
        enrolled: { identity: bobIdentity, transports: spied.transports },
      });
      return { vault, sender };
    };

    // Fault on first commit during account-wide drain: 0 ACKs, both envelopes remain queued.
    bobFs.failOnCommit = 1;
    const first = openBob();
    const failed = await first.sender.pollMailbox(undefined, { reading: false });
    first.sender.close();
    first.vault.close();
    expect(bobFs.faultTriggered).toBe(true);
    expect(failed.error).toBe(E2EE_RECEIVE_UNAVAILABLE_COPY);
    expect(spied.ackedIds).toEqual([]);

    // Reopen and retry account-wide drain: both conversations persisted and ACKed.
    const retry = openBob();
    const wide = await retry.sender.pollMailbox(undefined, { reading: false });
    retry.sender.close();
    retry.vault.close();
    expect(wide.error).toBeUndefined();
    expect(spied.ackedIds).toHaveLength(2);

    // Reopen fresh vault: both threads hold their durable message + unread === 1.
    const reopened = openBob();
    expect(await reopened.sender.conversationUnread(convA)).toBe(1);
    expect(await reopened.sender.conversationUnread(convB)).toBe(1);
    const threadA = await reopened.sender.pollMailbox(convA, { reading: true });
    const threadB = await reopened.sender.pollMailbox(convB, { reading: true });
    reopened.sender.close();
    reopened.vault.close();

    expect(threadA.rows).toEqual([
      expect.objectContaining({
        kind: 'message',
        body: 'message in thread A',
        sentByViewer: false,
      }),
    ]);
    expect(threadB.rows).toEqual([
      expect.objectContaining({
        kind: 'message',
        body: 'message in thread B',
        sentByViewer: false,
      }),
    ]);
  });

  it('persists transferred history rows durably so VaultE2eeSender reloads them after restart', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-403-hist';
    const bob = 'bob-403-hist';
    const convId = 'conv-403-hist';
    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    const record = buildHistoryTransfer({
      conversationId: convId,
      fromActorId: alice,
      fromDeviceId: aliceIdentity.deviceId,
      entries: [
        {
          conversationId: convId,
          logicalMessageId: 'hist-row-1',
          senderActorId: alice,
          senderDeviceId: aliceIdentity.deviceId,
          membershipEpoch: 1n,
          acceptedAtMs: NOW_MS - 5_000,
          plaintext: new TextEncoder().encode('archived synthetic note'),
        },
      ],
    });
    const plaintext = encodeHistoryPlaintext(record.recordBytes);
    const oneTime = bobIdentity.oneTimePreKeys[0];
    const established = establishInitiatorSession({
      identity: aliceIdentity,
      peerBundle: selfPrekeyBundle(
        bobIdentity,
        oneTime === undefined
          ? undefined
          : { id: oneTime.id, publicKey: oneTime.keyPair.publicKey },
        NOW_MS,
      ),
      peerRoster: bobIdentity.ownRoster,
      nowMs: NOW_MS,
    });
    const openingKey = createFrankingOpeningKey();
    const context = {
      frankingProfile: E2EE_FRANKING_PROFILE_V1,
      conversationId: convId,
      membershipEpoch: 1,
      senderActorId: alice,
      senderDeviceId: aliceIdentity.deviceId,
    };
    const commitment = commitFranking(openingKey, context, plaintext);
    const sealed = sealDeviceEnvelope(established.state, {
      context,
      recipient: { recipientActorId: bob, recipientDeviceId: bobIdentity.deviceId },
      logicalMessageId: 'hist-env-1',
      plaintext,
      openingKey,
      commitment,
    });
    node.mailboxesByDevice.set(bobIdentity.deviceId, [
      {
        envelopeId: 'hist-env-1',
        logicalMessageId: 'hist-env-1',
        conversationId: convId,
        membershipEpoch: 1n,
        senderActorId: alice,
        senderDeviceId: aliceIdentity.deviceId,
        recipientDeviceId: bobIdentity.deviceId,
        encryptedHeader: withInitialFraming(established.setupPrefix, sealed.output.encryptedHeader),
        ciphertext: sealed.output.ciphertext,
        frankingCommitment: commitment,
        frankingTag: { profile: E2EE_FRANKING_PROFILE_V1 },
      },
    ]);

    const bobFs = new FaultingVaultFs();
    const bobKeyring = fakeKeyring();
    const openBobVault = durableVault(bobFs, bobKeyring);
    const spied = spiedTransportsFor(node, bobIdentity, [alice, bob]);
    const openBob = () => {
      const vault = openBobVault();
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: false,
        vault,
        nowMs: now,
        enrolled: { identity: bobIdentity, transports: spied.transports },
      });
      return { vault, sender };
    };

    const first = openBob();
    const drained = await first.sender.pollMailbox(convId, { reading: false });
    first.sender.close();
    first.vault.close();
    expect(drained.error).toBeUndefined();
    expect(spied.ackCalls).toEqual([['hist-env-1']]);

    // Reopen fresh vault (mailbox empty): history row survives restart and unread stays undefined.
    const reopened = openBob();
    expect(await reopened.sender.conversationUnread(convId)).toBeUndefined();
    expect(await loadInboxNotices(reopened.vault, convId)).toHaveLength(1);
    const reloaded = await reopened.sender.pollMailbox(convId, { reading: true });
    reopened.sender.close();
    reopened.vault.close();

    expect(reloaded.rows).toEqual([
      {
        kind: 'history',
        id: 'hist-env-1',
        fromLabel: `@${alice}`,
        entries: [{ senderLabel: `@${alice}`, body: 'archived synthetic note' }],
      },
    ]);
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

describe('vault-backed sender — concurrent DM open, poll, clear-unread, and send', () => {
  it('handles concurrent clearConversationUnread, pollMailbox(reading), and send on FileVaultStore + GuardedFileVaultKeyProvider with async yields', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-concurrent';
    const bob = 'bob-concurrent';
    const convId = 'conv-concurrent';
    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    const aliceVault = new TypedRatchetVault(new MemoryVaultStore());
    const aliceSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: aliceVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    await aliceSender.send(convId, 'first while away');

    const bobFs = new YieldingVaultFs();
    const bobVaultPath = '/vault/bob-concurrent.vault';
    const bobKeyPath = '/vault/keys/bob-concurrent.key';
    const openBob = () => {
      const vault = new TypedRatchetVault(
        new FileVaultStore({
          provider: new GuardedFileVaultKeyProvider({
            account: TEST_ACCOUNT,
            allowInsecure: true,
            path: bobKeyPath,
            fileOperations: bobFs,
            warn: () => undefined,
          }),
          account: TEST_ACCOUNT,
          path: bobVaultPath,
          fileOperations: bobFs,
        }),
      );
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: true,
        vault,
        nowMs: now,
        enrolled: {
          identity: bobIdentity,
          transports: transportsFor(node, bobIdentity, [alice, bob]),
        },
      });
      return { vault, sender };
    };

    // Bob drains the first message in background (non-reading) so unread === 1.
    const initial = openBob();
    const bg = await initial.sender.pollMailbox(convId, { reading: false });
    expect(bg.error).toBeUndefined();
    expect(await initial.sender.conversationUnread(convId)).toBe(1);

    // Alice sends a second message while Bob is about to open the thread and reply.
    await aliceSender.send(convId, 'second on open');
    aliceSender.close();
    aliceVault.close();

    // Live PTY race: opening the thread fires clearConversationUnread + pollMailbox(reading)
    // concurrently, and a user send can overlap on the same sender/vault/key-file.
    const [cleared, polled, sentRow] = await Promise.all([
      initial.sender.clearConversationUnread(convId),
      initial.sender.pollMailbox(convId, { reading: true }),
      initial.sender.send(convId, 'reply from bob'),
    ]);
    expect(cleared).toBeUndefined();
    expect(polled.error).toBeUndefined();
    expect(sentRow).toMatchObject({
      kind: 'message',
      body: 'reply from bob',
      sentByViewer: true,
    });

    initial.sender.close();
    initial.vault.close();
    await yieldTick();

    // Zero orphaned .tmp files anywhere in the vault or key directory.
    expect([...bobFs.base.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);
    expect([...bobFs.base.files.keys()].sort()).toEqual([bobVaultPath, bobKeyPath].sort());

    // Close & reopen against the exact same bytes: unread === 0 and full durable history intact.
    const reopened = openBob();
    expect(await reopened.sender.conversationUnread(convId)).toBe(0);
    const history = await reopened.sender.pollMailbox(convId, { reading: true });
    reopened.sender.close();
    reopened.vault.close();
    await yieldTick();

    expect(history.error).toBeUndefined();
    expect(
      history.rows.map((row) =>
        row.kind === 'message' ? `${row.senderLabel}:${row.body}` : row.kind,
      ),
    ).toEqual(['you:reply from bob', `@${alice}:first while away`, `@${alice}:second on open`]);
    expect([...bobFs.base.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);
  });

  it('handles simultaneous clearConversationUnread and pollMailbox on a fresh unopened sender without lock or ENOENT failures', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-fresh-open';
    const bob = 'bob-fresh-open';
    const convId = 'conv-fresh-open';
    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    const aliceVault = new TypedRatchetVault(new MemoryVaultStore());
    const aliceSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: aliceVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    await aliceSender.send(convId, 'arrived before open');
    aliceSender.close();
    aliceVault.close();

    const bobFs = new YieldingVaultFs();
    const bobVaultPath = '/vault/bob-fresh.vault';
    const bobKeyPath = '/vault/keys/bob-fresh.key';
    const openBob = () => {
      const vault = new TypedRatchetVault(
        new FileVaultStore({
          provider: new GuardedFileVaultKeyProvider({
            account: TEST_ACCOUNT,
            allowInsecure: true,
            path: bobKeyPath,
            fileOperations: bobFs,
            warn: () => undefined,
          }),
          account: TEST_ACCOUNT,
          path: bobVaultPath,
          fileOperations: bobFs,
        }),
      );
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: true,
        vault,
        nowMs: now,
        enrolled: {
          identity: bobIdentity,
          transports: transportsFor(node, bobIdentity, [alice, bob]),
        },
      });
      return { vault, sender };
    };

    const fresh = openBob();
    const [, polled] = await Promise.all([
      fresh.sender.clearConversationUnread(convId),
      fresh.sender.pollMailbox(convId, { reading: true }),
    ]);
    expect(polled.error).toBeUndefined();
    expect(polled.rows).toEqual([
      expect.objectContaining({
        kind: 'message',
        senderLabel: `@${alice}`,
        body: 'arrived before open',
        sentByViewer: false,
      }),
    ]);

    fresh.sender.close();
    fresh.vault.close();
    await yieldTick();
    expect([...bobFs.base.files.keys()].filter((key) => key.endsWith('.tmp'))).toEqual([]);

    const reopened = openBob();
    expect(await reopened.sender.conversationUnread(convId)).toBe(0);
    const history = await reopened.sender.pollMailbox(convId, { reading: true });
    reopened.sender.close();
    reopened.vault.close();
    expect(history.rows).toEqual([
      expect.objectContaining({
        kind: 'message',
        senderLabel: `@${alice}`,
        body: 'arrived before open',
        sentByViewer: false,
      }),
    ]);
  });
});

describe('vault-backed sender — pollBackground active-thread exclusion, cancellation, and durability (#403)', () => {
  it('excludes the active conversation while durably draining inactive threads across restart with zero duplicate on replay', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-bg-send';
    const bob = 'bob-bg-send';
    const convActive = 'conv-bg-active';
    const convInactive = 'conv-bg-inactive';
    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    const aliceVault = new TypedRatchetVault(new MemoryVaultStore());
    const aliceSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: aliceVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [alice, bob]),
      },
    });
    await aliceSender.send(convActive, 'live active text');
    await aliceSender.send(convInactive, 'away background text');
    aliceSender.close();
    aliceVault.close();

    const inactiveSnapshot = (node.mailboxesByDevice.get(bobIdentity.deviceId) ?? []).filter(
      (env) => env.conversationId === convInactive,
    );
    expect(inactiveSnapshot).toHaveLength(1);

    const bobFs = new MemoryVaultFs();
    const bobKeyring = fakeKeyring();
    const openBobVault = durableVault(bobFs, bobKeyring);
    const spied = spiedTransportsFor(node, bobIdentity, [alice, bob]);
    const openBob = () => {
      const vault = openBobVault();
      const sender = createVaultE2eeSender({
        account: TEST_ACCOUNT,
        allowInsecureKeyFile: false,
        vault,
        nowMs: now,
        enrolled: { identity: bobIdentity, transports: spied.transports },
      });
      return { vault, sender };
    };

    const first = openBob();
    const notified: string[] = [];
    const bgRes = await first.sender.pollBackground({
      activeConversation: () => convActive,
      stopped: () => false,
      onCommitted: (cid) => notified.push(cid),
    });
    expect(bgRes).toEqual({ committedConversationIds: [convInactive] });
    expect(notified).toEqual([convInactive]);
    expect(spied.ackedIds).toEqual([inactiveSnapshot[0]?.envelopeId]);

    // Foreground open thread drains convActive in reading mode: zero unread bump.
    const fgRes = await first.sender.pollMailbox(convActive, { reading: true });
    expect(fgRes.error).toBeUndefined();
    expect(fgRes.rows).toEqual([
      expect.objectContaining({ kind: 'message', body: 'live active text' }),
    ]);
    expect(await first.sender.conversationUnread(convActive)).toBeUndefined();
    expect(await first.sender.conversationUnread(convInactive)).toBe(1);
    first.sender.close();
    first.vault.close();

    // Reopen fresh vault against the same bytes: durable unread === 1 survives restart.
    const reopened = openBob();
    expect(await reopened.sender.conversationUnread(convInactive)).toBe(1);
    await reopened.sender.clearConversationUnread(convInactive);
    const openedInactive = await reopened.sender.pollMailbox(convInactive, { reading: true });
    expect(openedInactive.rows).toEqual([
      expect.objectContaining({ kind: 'message', body: 'away background text' }),
    ]);
    expect(await reopened.sender.conversationUnread(convInactive)).toBe(0);

    // Lost-ACK replay of inactive envelope must not duplicate or bump unread or fire onCommitted.
    node.mailboxesByDevice.set(bobIdentity.deviceId, [...inactiveSnapshot]);
    const replayNotified: string[] = [];
    const replayRes = await reopened.sender.pollBackground({
      activeConversation: () => undefined,
      stopped: () => false,
      onCommitted: (cid) => replayNotified.push(cid),
    });
    expect(replayRes).toEqual({ committedConversationIds: [] });
    expect(replayNotified).toEqual([]);
    expect(await reopened.sender.conversationUnread(convInactive)).toBe(0);
    expect(await loadInboundMessages(reopened.vault, convInactive)).toHaveLength(1);
    reopened.sender.close();
    reopened.vault.close();
  });

  it('exits pollBackground immediately as a no-op without touching disk or network when stopped()', async () => {
    const node = createFakeE2eeNode();
    const alice = 'alice-bg-noop';
    const bob = 'bob-bg-noop';
    const aliceIdentity = await enrolledIdentity(node, alice);
    const bobIdentity = await enrolledIdentity(node, bob);

    let openedDisk = false;
    let listedNetwork = false;
    const baseStore = new MemoryVaultStore();
    const spyVault = new TypedRatchetVault({
      ...baseStore,
      open: () => {
        openedDisk = true;
        return baseStore.open();
      },
      listSessions: () => baseStore.listSessions(),
      getRecord: (id) => baseStore.getRecord(id),
      stageRecord: (id, next) => baseStore.stageRecord(id, next),
      confirmRecord: (id, succ) => baseStore.confirmRecord(id, succ),
      updateRecord: (id, next, assoc) => baseStore.updateRecord(id, next, assoc),
      deleteRecord: (id) => baseStore.deleteRecord(id),
      wipe: () => baseStore.wipe(),
      close: () => baseStore.close(),
    });
    const baseTransports = transportsFor(node, bobIdentity, [alice, bob]);
    const sender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: spyVault,
      nowMs: now,
      enrolled: {
        identity: bobIdentity,
        transports: {
          ...baseTransports,
          listMailboxPage: (cursor, cid) => {
            listedNetwork = true;
            return baseTransports.listMailboxPage(cursor, cid);
          },
        },
      },
    });
    void aliceIdentity;

    const res = await sender.pollBackground({
      activeConversation: () => undefined,
      stopped: () => true,
    });
    expect(res).toEqual({ committedConversationIds: [] });
    expect(openedDisk).toBe(false);
    expect(listedNetwork).toBe(false);
    sender.close();
  });
});
