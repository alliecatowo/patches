/**
 * `E2eeSessionRuntime` one-time prekey consumption tests (issue #153, ADR 0020 §5): a
 * responder handshake must spend the one-time private key it names — both from the
 * in-memory identity (so this runtime never offers it again) and from the vault-persisted
 * enrollment record (so it stays spent across restarts). Everything else this class does
 * (send crash-window recovery, replay/franking handling) is already covered by
 * `two-device-interop.test.ts`; this file is scoped to the prekey-consumption defect only.
 *
 * Built over the same `test-support.js` fake node + real `enrollThisDevice`/
 * `E2eeSessionRuntime` public API `two-device-interop.test.ts` uses, so every handshake here
 * runs the real X3DH/Double Ratchet code, not a stand-in.
 */
import {
  commitFranking,
  createFrankingOpeningKey,
  sealDeviceEnvelope,
  sha256Hash,
} from '@patches/crypto';
import { E2EE_FRANKING_PROFILE_V1, encodeControlEnvelope } from '@patches/domain';
import { describe, expect, it } from 'vitest';

import { loadUnread, unreadRecordKey } from './conversation-unread.js';
import { approveLinkOffer, beginDeviceLinkOffer, pollLinkedEnrollment } from './device-link.js';
import { ENROLLMENT_RECORD_KEY, enrollThisDevice, loadStoredEnrollment } from './enrollment.js';
import { buildHistoryTransfer } from './history-transfer.js';
import { inboundRecordKey, loadInboundMessages } from './inbound-messages.js';
import { inboxNoticeKey, loadInboxNotices } from './inbox-notices.js';
import { selfPrekeyBundle, type LocalDeviceIdentity } from './local-identity.js';
import { E2eeSessionRuntime } from './runtime-session.js';
import {
  E2EE_RECEIVE_UNAVAILABLE_COPY,
  encodeChatPlaintext,
  encodeControlPlaintext,
  encodeHistoryPlaintext,
  sessionIdFor,
  type E2eeMailboxEnvelopeLike,
} from './runtime.js';
import { loadSessionIndex } from './session-index.js';
import { primarySessionKey } from './test-support.js';
import { TypedRatchetVault, type RatchetSessionVault } from './ratchet-vault.js';
import { establishInitiatorSession, withInitialFraming } from './session-setup.js';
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
} from './test-support.js';
import type { VaultFileHandle, VaultFileOperations } from './vault-file-operations.js';
import { KeyringVaultKeyProvider } from './vault-key-providers.js';
import { FileVaultStore, MemoryVaultStore } from './vault-store.js';

/** Seals a real initial (X3DH-carrying) envelope from `sender` to `recipient`, binding one
 * fixed `oneTimePreKeys[0]` bundle from `recipient` regardless of what the fake node's own
 * claim bookkeeping currently offers — used to reconstruct a "reused claim" independent of the
 * node's own consumption tracking. */
function sealInitialEnvelope(params: {
  readonly sender: LocalDeviceIdentity;
  readonly recipient: LocalDeviceIdentity;
  readonly body: string;
  readonly envelopeId: string;
  readonly conversationId: string;
  readonly nowMs: number;
}): E2eeMailboxEnvelopeLike {
  const recipientOneTime = params.recipient.oneTimePreKeys[0];
  const established = establishInitiatorSession({
    identity: params.sender,
    peerBundle: selfPrekeyBundle(
      params.recipient,
      recipientOneTime === undefined
        ? undefined
        : { id: recipientOneTime.id, publicKey: recipientOneTime.keyPair.publicKey },
      params.nowMs,
    ),
    peerRoster: params.recipient.ownRoster,
    nowMs: params.nowMs,
  });
  const plaintext = encodeChatPlaintext(params.body);
  const openingKey = createFrankingOpeningKey();
  const context = {
    frankingProfile: E2EE_FRANKING_PROFILE_V1,
    conversationId: params.conversationId,
    membershipEpoch: 1,
    senderActorId: params.sender.actorId,
    senderDeviceId: params.sender.deviceId,
  };
  const commitment = commitFranking(openingKey, context, plaintext);
  const transition = sealDeviceEnvelope(established.state, {
    context,
    recipient: {
      recipientActorId: params.recipient.actorId,
      recipientDeviceId: params.recipient.deviceId,
    },
    logicalMessageId: params.envelopeId,
    plaintext,
    openingKey,
    commitment,
  });
  return {
    envelopeId: params.envelopeId,
    logicalMessageId: params.envelopeId,
    conversationId: params.conversationId,
    membershipEpoch: 1n,
    senderActorId: params.sender.actorId,
    senderDeviceId: params.sender.deviceId,
    recipientDeviceId: params.recipient.deviceId,
    encryptedHeader: withInitialFraming(established.setupPrefix, transition.output.encryptedHeader),
    ciphertext: transition.output.ciphertext,
    frankingCommitment: commitment,
    frankingTag: { profile: E2EE_FRANKING_PROFILE_V1 },
  };
}

async function openVault(): Promise<TypedRatchetVault> {
  const store = new MemoryVaultStore();
  await store.open();
  return new TypedRatchetVault(store);
}

/** Wraps a vault to record the ORDER `applyUpdate` (session commit) and `putOpaqueRecord`
 * (enrollment record, including the consumed-prekey removal) calls land in, without changing
 * their behavior — every other method passes straight through. */
function withPersistenceOrderSpy(vault: RatchetSessionVault): {
  readonly vault: RatchetSessionVault;
  readonly order: string[];
} {
  const order: string[] = [];
  const spied: RatchetSessionVault = {
    open: () => vault.open(),
    listSessions: () => vault.listSessions(),
    getSession: (sessionId) => vault.getSession(sessionId),
    stageSend: (sessionId, next) => vault.stageSend(sessionId, next),
    confirmSend: (sessionId, successor) => vault.confirmSend(sessionId, successor),
    applyUpdate: (sessionId, next, associated) => {
      order.push(`applyUpdate:${sessionId}`);
      return vault.applyUpdate(sessionId, next, associated);
    },
    deleteSession: (sessionId) => vault.deleteSession(sessionId),
    getOpaqueRecord: (key) => vault.getOpaqueRecord(key),
    putOpaqueRecord: (key, value) => {
      order.push(`putOpaqueRecord:${key}`);
      return vault.putOpaqueRecord(key, value);
    },
    wipe: () => vault.wipe(),
    close: () => vault.close(),
  };
  return { vault: spied, order };
}

describe('E2eeSessionRuntime — one-time prekey consumption on responder establishment (issue #153)', () => {
  it('removes the consumed one-time prekey from the stored enrollment record, and rejects a second initial message that reuses it', async () => {
    const nowMs = Date.UTC(2026, 0, 1);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-153a';
    const bob = 'bob-153a';
    const convFirst = 'conv-153a-1';
    const convSecond = 'conv-153a-2';

    const transportA = fakeTransport({ actorId: alice, node });
    const vaultA = await openVault();
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await openVault();
    await enrollThisDevice({ actorId: bob, transport: transportB, vault: vaultB, nowMs: now });
    const storedB = await loadStoredEnrollment(vaultB, nowMs);
    if (storedB === undefined) throw new Error('test setup: B must be enrolled');
    registerMessagingDevice(node, storedB.identity);
    const claimedId = storedB.identity.oneTimePreKeys[0]?.id;
    if (claimedId === undefined) throw new Error('test setup: B must hold a one-time prekey');

    const runtimeA = new E2eeSessionRuntime({
      vault: vaultA,
      identity: storedA.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: alice,
        deviceId: storedA.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });
    const runtimeB = new E2eeSessionRuntime({
      vault: vaultB,
      identity: storedB.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: bob,
        deviceId: storedB.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedB.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });

    await runtimeA.send(convFirst, 'first handshake', 'req-1');
    const firstPoll = await runtimeB.pollMailbox({ conversationId: convFirst });
    expect(firstPoll.error).toBeUndefined();
    expect(firstPoll.rows).toEqual([
      expect.objectContaining({ kind: 'message', body: 'first handshake' }),
    ]);

    const afterFirst = await loadStoredEnrollment(vaultB, nowMs);
    expect(afterFirst?.identity.oneTimePreKeys.some((prekey) => prekey.id === claimedId)).toBe(
      false,
    );

    // Seals a SECOND initial envelope directly against `storedB.identity` — the pristine,
    // pre-consumption snapshot captured above — to model a claim that reused the already-spent
    // bundle (a stale relay, or two initiators racing the same claim) independently of whatever
    // the fake node's own claim bookkeeping would now do. Delivered under a different
    // conversation id so it hits the `storedState === undefined` responder-establishment path,
    // not a redelivery of the first session.
    const replay = sealInitialEnvelope({
      sender: storedA.identity,
      recipient: storedB.identity,
      body: 'replays the spent prekey',
      envelopeId: 'env-153a-replay',
      conversationId: convSecond,
      nowMs,
    });
    node.mailboxesByDevice.set(storedB.identity.deviceId, [
      ...(node.mailboxesByDevice.get(storedB.identity.deviceId) ?? []),
      replay,
    ]);
    const secondPoll = await runtimeB.pollMailbox({ conversationId: convSecond });

    // Issue #260: a reused one-time prekey is a structural/contract violation caught before
    // any ratchet step (`establishResponderSession` throws `E2eeContractError`) — deterministic
    // and envelope-caused, so it is quarantined (content-free, acknowledged) rather than
    // fail-stopping the whole mailbox behind it.
    expect(secondPoll.rows).toEqual([
      { kind: 'quarantined', id: 'env-153a-replay', reason: 'malformed' },
    ]);
    expect(secondPoll.error).toBeUndefined();
    const secondSessionId = sessionIdFor(convSecond, alice, storedA.identity.deviceId);
    expect(await vaultB.getSession(secondSessionId)).toBeUndefined();
  });

  it('leaves the one-time prekey inventory untouched when the initiator falls back to a handshake with no one-time prekey', async () => {
    const nowMs = Date.UTC(2026, 0, 2);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-153b';
    const bob = 'bob-153b';
    const conv = 'conv-153b';

    const transportA = fakeTransport({ actorId: alice, node });
    const vaultA = await openVault();
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await openVault();
    await enrollThisDevice({ actorId: bob, transport: transportB, vault: vaultB, nowMs: now });
    const storedB = await loadStoredEnrollment(vaultB, nowMs);
    if (storedB === undefined) throw new Error('test setup: B must be enrolled');
    // Registers a snapshot with B's one-time prekeys stripped out — models a node that had
    // none left to hand an initiator. B's OWN vault still holds its full, untouched batch,
    // which is exactly what this test checks stays that way.
    registerMessagingDevice(node, { ...storedB.identity, oneTimePreKeys: [] });
    const beforeIds = storedB.identity.oneTimePreKeys.map((prekey) => prekey.id).sort();
    expect(beforeIds.length).toBeGreaterThan(0);

    const runtimeA = new E2eeSessionRuntime({
      vault: vaultA,
      identity: storedA.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: alice,
        deviceId: storedA.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });
    const runtimeB = new E2eeSessionRuntime({
      vault: vaultB,
      identity: storedB.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: bob,
        deviceId: storedB.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedB.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });

    await runtimeA.send(conv, 'no prekey available', 'req-1');
    const polled = await runtimeB.pollMailbox({ conversationId: conv });

    expect(polled.error).toBeUndefined();
    expect(polled.rows).toEqual([
      expect.objectContaining({ kind: 'message', body: 'no prekey available' }),
    ]);

    const afterPoll = await loadStoredEnrollment(vaultB, nowMs);
    const afterIds = (afterPoll?.identity.oneTimePreKeys ?? []).map((prekey) => prekey.id).sort();
    expect(afterIds).toEqual(beforeIds);
  });

  it('persists the responder session BEFORE removing the consumed prekey from the enrollment record', async () => {
    const nowMs = Date.UTC(2026, 0, 3);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-153c';
    const bob = 'bob-153c';
    const conv = 'conv-153c';

    const transportA = fakeTransport({ actorId: alice, node });
    const vaultA = await openVault();
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await openVault();
    await enrollThisDevice({ actorId: bob, transport: transportB, vault: vaultB, nowMs: now });
    const storedB = await loadStoredEnrollment(vaultB, nowMs);
    if (storedB === undefined) throw new Error('test setup: B must be enrolled');
    registerMessagingDevice(node, storedB.identity);

    const { vault: spiedVaultB, order } = withPersistenceOrderSpy(vaultB);
    const runtimeA = new E2eeSessionRuntime({
      vault: vaultA,
      identity: storedA.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: alice,
        deviceId: storedA.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });
    const runtimeB = new E2eeSessionRuntime({
      vault: spiedVaultB,
      identity: storedB.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: bob,
        deviceId: storedB.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedB.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });

    await runtimeA.send(conv, 'order check', 'req-1');
    const polled = await runtimeB.pollMailbox({ conversationId: conv });
    expect(polled.error).toBeUndefined();

    const sessionId = await primarySessionKey(
      spiedVaultB,
      sessionIdFor(conv, alice, storedA.identity.deviceId),
    );
    const applyIndex = order.indexOf(`applyUpdate:${sessionId}`);
    const enrollmentIndex = order.indexOf(`putOpaqueRecord:${ENROLLMENT_RECORD_KEY}`);
    expect(applyIndex).toBeGreaterThanOrEqual(0);
    expect(enrollmentIndex).toBeGreaterThan(applyIndex);
  });
});

describe('E2eeSessionRuntime — send fan-out failure cleanup (audit H8)', () => {
  async function setup(wrap: (vault: RatchetSessionVault) => RatchetSessionVault) {
    const nowMs = Date.UTC(2026, 0, 3);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-h8';
    const bob = 'bob-h8';
    const conv = 'conv-h8';

    const vaultA = await openVault();
    await enrollThisDevice({
      actorId: alice,
      transport: fakeTransport({ actorId: alice, node }),
      vault: vaultA,
      nowMs: now,
    });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const vaultB = await openVault();
    await enrollThisDevice({
      actorId: bob,
      transport: fakeTransport({ actorId: bob, node }),
      vault: vaultB,
      nowMs: now,
    });
    const storedB = await loadStoredEnrollment(vaultB, nowMs);
    if (storedB === undefined) throw new Error('test setup: B must be enrolled');
    registerMessagingDevice(node, storedB.identity);

    const runtimeA = new E2eeSessionRuntime({
      vault: wrap(vaultA),
      identity: storedA.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: alice,
        deviceId: storedA.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });
    return {
      runtimeA,
      vaultA,
      sessionId: sessionIdFor(conv, bob, storedB.identity.deviceId),
      conv,
    };
  }

  it('keeps a freshly created session when staging throws, and the retry still carries its setup block', async () => {
    let failStage = true;
    const { runtimeA, vaultA, sessionId, conv } = await setup((vault) => ({
      ...vault,
      open: () => vault.open(),
      listSessions: () => vault.listSessions(),
      getSession: (id) => vault.getSession(id),
      confirmSend: (id, successor) => vault.confirmSend(id, successor),
      applyUpdate: (id, next, associated) => vault.applyUpdate(id, next, associated),
      deleteSession: (id) => vault.deleteSession(id),
      getOpaqueRecord: (key) => vault.getOpaqueRecord(key),
      putOpaqueRecord: (key, value) => vault.putOpaqueRecord(key, value),
      wipe: () => vault.wipe(),
      close: () => vault.close(),
      stageSend: (id, next) =>
        failStage ? Promise.reject(new Error('disk full')) : vault.stageSend(id, next),
    }));

    await expect(runtimeA.send(conv, 'hello', 'req-h8-1')).rejects.toThrow('disk full');
    // The session is kept as an UNANSWERED initiator (audit P2-H1): until the peer replies in
    // it, every envelope carries the setup block, so the retry cannot leave the peer unable
    // to open anything (the failure mode audit H8 originally guarded against by deleting it).
    const entry = (await loadSessionIndex(vaultA)).get(sessionId)?.entries[0];
    expect(entry?.role).toBe('initiator');
    expect(entry?.confirmed).toBe(false);
    expect(entry?.setupPrefix.length).toBeGreaterThan(0);

    failStage = false;
    await expect(runtimeA.send(conv, 'hello again', 'req-h8-1b')).resolves.toBeUndefined();
    expect((await loadSessionIndex(vaultA)).get(sessionId)?.entries).toHaveLength(1);
  });

  it('does not fail a delivered send when a post-send confirm throws', async () => {
    const { runtimeA, conv } = await setup((vault) => ({
      open: () => vault.open(),
      listSessions: () => vault.listSessions(),
      getSession: (id) => vault.getSession(id),
      stageSend: (id, next) => vault.stageSend(id, next),
      confirmSend: () => Promise.reject(new Error('disk error')),
      applyUpdate: (id, next, associated) => vault.applyUpdate(id, next, associated),
      deleteSession: (id) => vault.deleteSession(id),
      getOpaqueRecord: (key) => vault.getOpaqueRecord(key),
      putOpaqueRecord: (key, value) => vault.putOpaqueRecord(key, value),
      wipe: () => vault.wipe(),
      close: () => vault.close(),
    }));

    await expect(runtimeA.send(conv, 'hello', 'req-h8-2')).resolves.toBeUndefined();
  });
});

const DURABLE_VAULT_PATH = '/vault/runtime-403.bin';

class FaultingRuntimeVaultFs implements VaultFileOperations {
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
    if (to === DURABLE_VAULT_PATH) {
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

function sealInitialRawPlaintext(params: {
  readonly sender: LocalDeviceIdentity;
  readonly recipient: LocalDeviceIdentity;
  readonly plaintext: Uint8Array;
  readonly envelopeId: string;
  readonly conversationId: string;
  readonly nowMs: number;
}): E2eeMailboxEnvelopeLike {
  const recipientOneTime = params.recipient.oneTimePreKeys[0];
  const established = establishInitiatorSession({
    identity: params.sender,
    peerBundle: selfPrekeyBundle(
      params.recipient,
      recipientOneTime === undefined
        ? undefined
        : { id: recipientOneTime.id, publicKey: recipientOneTime.keyPair.publicKey },
      params.nowMs,
    ),
    peerRoster: params.recipient.ownRoster,
    nowMs: params.nowMs,
  });
  const openingKey = createFrankingOpeningKey();
  const context = {
    frankingProfile: E2EE_FRANKING_PROFILE_V1,
    conversationId: params.conversationId,
    membershipEpoch: 1,
    senderActorId: params.sender.actorId,
    senderDeviceId: params.sender.deviceId,
  };
  const commitment = commitFranking(openingKey, context, params.plaintext);
  const transition = sealDeviceEnvelope(established.state, {
    context,
    recipient: {
      recipientActorId: params.recipient.actorId,
      recipientDeviceId: params.recipient.deviceId,
    },
    logicalMessageId: params.envelopeId,
    plaintext: params.plaintext,
    openingKey,
    commitment,
  });
  return {
    envelopeId: params.envelopeId,
    logicalMessageId: params.envelopeId,
    conversationId: params.conversationId,
    membershipEpoch: 1n,
    senderActorId: params.sender.actorId,
    senderDeviceId: params.sender.deviceId,
    recipientDeviceId: params.recipient.deviceId,
    encryptedHeader: withInitialFraming(established.setupPrefix, transition.output.encryptedHeader),
    ciphertext: transition.output.ciphertext,
    frankingCommitment: commitment,
    frankingTag: { profile: E2EE_FRANKING_PROFILE_V1 },
  };
}

describe('E2eeSessionRuntime — atomic durable receive before ACK (issue #403)', () => {
  it.each([
    'chat',
    'own-echo',
    'history',
    'unverifiable',
    'undisplayable',
    'quarantined',
    'control',
  ] as const)(
    'persists %s atomically before ACK, survives fault/reopen/retry, and stays idempotent on replay',
    async (kind) => {
      const nowMs = Date.UTC(2026, 7, 28);
      const now = () => nowMs;
      const node = createFakeE2eeNode();
      const convId = `conv-403-${kind}`;
      const senderActor = `sender-403-${kind}`;
      const receiverActor = kind === 'own-echo' ? senderActor : `receiver-403-${kind}`;

      const senderVault = await openVault();
      const senderTransport = fakeTransport({ actorId: senderActor, node });
      await enrollThisDevice({
        actorId: senderActor,
        transport: senderTransport,
        vault: senderVault,
        nowMs: now,
      });
      const initialSender = await loadStoredEnrollment(senderVault, nowMs);
      if (initialSender === undefined) throw new Error('test setup: sender enrollment missing');

      let senderIdentity = initialSender.identity;
      let receiverIdentity: LocalDeviceIdentity;

      if (kind === 'own-echo') {
        const linkedVault = await openVault();
        const linkedTransport = fakeTransport({ actorId: senderActor, node });
        const offer = await beginDeviceLinkOffer({
          actorId: senderActor,
          transport: linkedTransport,
          vault: linkedVault,
          nowMs: now,
        });
        await approveLinkOffer({
          actorId: senderActor,
          linkId: offer.linkId,
          transport: senderTransport,
          vault: senderVault,
          nowMs: now,
        });
        const linked = await pollLinkedEnrollment({
          actorId: senderActor,
          transport: linkedTransport,
          vault: linkedVault,
          nowMs: now,
        });
        expect(linked).toBe('enrolled');
        const reloadedSender = await loadStoredEnrollment(senderVault, nowMs);
        const storedReceiver = await loadStoredEnrollment(linkedVault, nowMs);
        if (reloadedSender === undefined || storedReceiver === undefined) {
          throw new Error('test setup: linked enrollments missing');
        }
        senderIdentity = reloadedSender.identity;
        receiverIdentity = storedReceiver.identity;
      } else {
        const receiverSeedVault = await openVault();
        await enrollThisDevice({
          actorId: receiverActor,
          transport: fakeTransport({ actorId: receiverActor, node }),
          vault: receiverSeedVault,
          nowMs: now,
        });
        const storedReceiver = await loadStoredEnrollment(receiverSeedVault, nowMs);
        if (storedReceiver === undefined)
          throw new Error('test setup: receiver enrollment missing');
        receiverIdentity = storedReceiver.identity;
      }
      registerMessagingDevice(node, senderIdentity);
      registerMessagingDevice(node, receiverIdentity);

      const envelopeId = `env-403-${kind}`;
      let envelope: E2eeMailboxEnvelopeLike;
      if (kind === 'history') {
        const record = buildHistoryTransfer({
          conversationId: convId,
          fromActorId: senderIdentity.actorId,
          fromDeviceId: senderIdentity.deviceId,
          entries: [
            {
              conversationId: convId,
              logicalMessageId: 'hist-1',
              senderActorId: senderIdentity.actorId,
              senderDeviceId: senderIdentity.deviceId,
              membershipEpoch: 1n,
              acceptedAtMs: nowMs - 1_000,
              plaintext: new TextEncoder().encode('synthetic transferred line'),
            },
          ],
        });
        envelope = sealInitialRawPlaintext({
          sender: senderIdentity,
          recipient: receiverIdentity,
          plaintext: encodeHistoryPlaintext(record.recordBytes),
          envelopeId,
          conversationId: convId,
          nowMs,
        });
      } else if (kind === 'control') {
        const built = encodeControlEnvelope(
          { type: 'TYPING_START', createdAtMs: nowMs },
          { digest: sha256Hash },
        );
        envelope = sealInitialRawPlaintext({
          sender: senderIdentity,
          recipient: receiverIdentity,
          plaintext: encodeControlPlaintext(built.envelopeBytes),
          envelopeId,
          conversationId: convId,
          nowMs,
        });
      } else {
        const base = sealInitialRawPlaintext({
          sender: senderIdentity,
          recipient: receiverIdentity,
          plaintext: encodeChatPlaintext('synthetic payload'),
          envelopeId,
          conversationId: convId,
          nowMs,
        });
        if (kind === 'unverifiable') {
          const tamperedCommitment = Uint8Array.from(base.frankingCommitment);
          tamperedCommitment[0] = (tamperedCommitment[0] ?? 0) ^ 0xff;
          envelope = { ...base, frankingCommitment: tamperedCommitment };
        } else if (kind === 'undisplayable') {
          envelope = { ...base, frankingTag: { profile: '' } };
        } else if (kind === 'quarantined') {
          envelope = { ...base, membershipEpoch: 0x1_0000_0000n };
        } else {
          envelope = base;
        }
      }

      const fs = new FaultingRuntimeVaultFs();
      const keyring = fakeKeyring();
      const acked: string[] = [];
      const openDurable = async () => {
        const store = new FileVaultStore({
          provider: new KeyringVaultKeyProvider({
            account: TEST_ACCOUNT,
            keyring: keyring.keyring,
          }),
          account: TEST_ACCOUNT,
          path: DURABLE_VAULT_PATH,
          fileOperations: fs,
        });
        await store.open();
        const vault = new TypedRatchetVault(store);
        const baseMailbox = fakeMessagingMailboxTransport({
          node,
          deviceId: receiverIdentity.deviceId,
          nowMs: now,
        });
        const runtime = new E2eeSessionRuntime({
          vault,
          identity: receiverIdentity,
          sendTransport: fakeMessagingSendTransport({
            node,
            actorId: receiverActor,
            deviceId: receiverIdentity.deviceId,
            participantActorIds:
              senderActor === receiverActor ? [senderActor] : [senderActor, receiverActor],
            nowMs: now,
          }),
          mailboxTransport: {
            ...baseMailbox,
            acknowledge: (ids) => {
              acked.push(...ids);
              return baseMailbox.acknowledge(ids);
            },
          },
          nowMs: now,
        });
        return { vault, runtime };
      };

      node.mailboxesByDevice.set(receiverIdentity.deviceId, [envelope]);
      fs.failOnCommit = 1;

      const failed = await openDurable();
      const failedPoll = await failed.runtime.pollMailbox({ countUnread: true });
      failed.vault.close();

      expect(fs.faultTriggered).toBe(true);
      expect(failedPoll).toEqual({ rows: [], error: E2EE_RECEIVE_UNAVAILABLE_COPY });
      expect(acked).toEqual([]);

      // Reopen fresh vault: nothing was committed before the failed write.
      const retry = await openDurable();
      expect(await retry.vault.listSessions()).toEqual([]);
      expect(await loadInboundMessages(retry.vault, convId)).toEqual([]);
      expect(await loadInboxNotices(retry.vault, convId)).toEqual([]);
      expect(await loadUnread(retry.vault, convId)).toBeUndefined();

      const okPoll = await retry.runtime.pollMailbox({ countUnread: true });
      retry.vault.close();

      expect(okPoll.error).toBeUndefined();
      expect(acked).toEqual([envelopeId]);
      if (kind === 'control') {
        expect(okPoll.rows).toEqual([]);
        expect(okPoll.controls).toHaveLength(1);
        expect(okPoll.controls?.[0]?.type).toBe('TYPING_START');
      } else {
        expect(okPoll.rows).toHaveLength(1);
      }

      // Reopen again and verify exact durable vault contents.
      const verifyDurable = async (): Promise<void> => {
        const reopened = await openDurable();
        try {
          const inbound = await loadInboundMessages(reopened.vault, convId);
          const notices = await loadInboxNotices(reopened.vault, convId);
          const unread = await loadUnread(reopened.vault, convId);

          if (kind === 'chat') {
            expect(inbound).toEqual([
              { id: envelopeId, senderLabel: `@${senderActor}`, body: 'synthetic payload' },
            ]);
            expect(notices).toEqual([]);
            expect(unread).toBe(1);
          } else if (kind === 'own-echo') {
            expect(inbound).toEqual([
              {
                id: envelopeId,
                senderLabel: 'you',
                body: 'synthetic payload',
                sentByViewer: true,
              },
            ]);
            expect(notices).toEqual([]);
            expect(unread).toBeUndefined();
          } else if (kind === 'control') {
            expect(inbound).toEqual([]);
            expect(notices).toEqual([]);
            expect(unread).toBeUndefined();
            expect(
              await primarySessionKey(
                reopened.vault,
                sessionIdFor(convId, senderActor, senderIdentity.deviceId),
              ),
            ).toBeTruthy();
          } else {
            expect(inbound).toEqual([]);
            expect(unread).toBeUndefined();
            expect(notices).toHaveLength(1);
            expect(notices[0]?.kind).toBe(kind);
            expect(notices[0]?.id).toBe(envelopeId);
          }
        } finally {
          reopened.vault.close();
        }
      };

      await verifyDurable();

      // Simulate lost ACK: replay the exact same envelope, reopen, poll, and re-verify.
      node.mailboxesByDevice.set(receiverIdentity.deviceId, [envelope]);
      const replay = await openDurable();
      const replayPoll = await replay.runtime.pollMailbox({ countUnread: true });
      replay.vault.close();
      expect(replayPoll.error).toBeUndefined();

      await verifyDurable();
    },
  );
});

describe('E2eeSessionRuntime — background poll filter hooks (skip, stopped, onCommitted)', () => {
  async function setupTwoParty(suffix: string) {
    const nowMs = Date.UTC(2026, 7, 29);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = `alice-bg-${suffix}`;
    const bob = `bob-bg-${suffix}`;

    const vaultA = await openVault();
    await enrollThisDevice({
      actorId: alice,
      transport: fakeTransport({ actorId: alice, node }),
      vault: vaultA,
      nowMs: now,
    });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A enrollment missing');
    registerMessagingDevice(node, storedA.identity);

    const vaultB = await openVault();
    await enrollThisDevice({
      actorId: bob,
      transport: fakeTransport({ actorId: bob, node }),
      vault: vaultB,
      nowMs: now,
    });
    const storedB = await loadStoredEnrollment(vaultB, nowMs);
    if (storedB === undefined) throw new Error('test setup: B enrollment missing');
    registerMessagingDevice(node, storedB.identity);

    const listCalls: string[] = [];
    const acked: string[] = [];
    const baseMailboxB = fakeMessagingMailboxTransport({
      node,
      deviceId: storedB.identity.deviceId,
      nowMs: now,
    });
    const runtimeA = new E2eeSessionRuntime({
      vault: vaultA,
      identity: storedA.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: alice,
        deviceId: storedA.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA.identity.deviceId,
        nowMs: now,
      }),
      nowMs: now,
    });
    const runtimeB = new E2eeSessionRuntime({
      vault: vaultB,
      identity: storedB.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: bob,
        deviceId: storedB.identity.deviceId,
        participantActorIds: [alice, bob],
        nowMs: now,
      }),
      mailboxTransport: {
        ...baseMailboxB,
        listMailboxPage: (cursor, convId) => {
          listCalls.push(`${cursor}:${convId ?? '*'}`);
          return baseMailboxB.listMailboxPage(cursor, convId);
        },
        acknowledge: (ids) => {
          acked.push(...ids);
          return baseMailboxB.acknowledge(ids);
        },
      },
      nowMs: now,
    });

    return {
      nowMs,
      now,
      node,
      alice,
      bob,
      storedA: storedA.identity,
      storedB: storedB.identity,
      vaultA,
      vaultB,
      runtimeA,
      runtimeB,
      listCalls,
      acked,
    };
  }

  it('skips active conversations unacknowledged while draining and notifying onCommitted for others', async () => {
    const ctx = await setupTwoParty('skip');
    const convActive = 'conv-bg-active';
    const convOther = 'conv-bg-other';

    await ctx.runtimeA.send(convActive, 'live thread message', 'req-active-1');
    await ctx.runtimeA.send(convOther, 'background thread message', 'req-other-1');

    const committed: string[] = [];
    const bgPoll = await ctx.runtimeB.pollMailbox({
      countUnread: true,
      skip: (cid) => cid === convActive,
      onCommitted: (cid) => committed.push(cid),
    });

    expect(bgPoll.error).toBeUndefined();
    expect(committed).toEqual([convOther]);
    expect(ctx.acked).toHaveLength(1);
    expect(await loadUnread(ctx.vaultB, convOther)).toBe(1);
    expect(await loadUnread(ctx.vaultB, convActive)).toBeUndefined();
    expect(await loadInboundMessages(ctx.vaultB, convActive)).toEqual([]);
    // The active conversation's envelope remained queued for foreground reading mode.
    expect(ctx.node.mailboxesByDevice.get(ctx.storedB.deviceId)).toHaveLength(1);

    // Foreground poll in reading mode drains the active thread without counting unread or firing onCommitted.
    const fgCommitted: string[] = [];
    const fgPoll = await ctx.runtimeB.pollMailbox({
      conversationId: convActive,
      countUnread: false,
      onCommitted: (cid) => fgCommitted.push(cid),
    });
    expect(fgPoll.error).toBeUndefined();
    expect(fgCommitted).toEqual([]);
    expect(fgPoll.rows).toEqual([
      expect.objectContaining({ kind: 'message', body: 'live thread message' }),
    ]);
    expect(await loadUnread(ctx.vaultB, convActive)).toBeUndefined();
    expect(ctx.node.mailboxesByDevice.get(ctx.storedB.deviceId)).toEqual([]);
  });

  it('invokes onCommitted strictly for fresh peer chat unread commits — never for own-echo, notice, control, replay, or fault', async () => {
    const ctx = await setupTwoParty('oncommitted');
    const convPeer = 'conv-bg-peer';
    const convNotice = 'conv-bg-notice';
    const convControl = 'conv-bg-control';

    // Link a second device for Bob so Bob can send an own-device echo to storedB.
    const bobOtherVault = await openVault();
    const bobMainTransport = fakeTransport({ actorId: ctx.bob, node: ctx.node });
    const bobOtherTransport = fakeTransport({ actorId: ctx.bob, node: ctx.node });
    const offer = await beginDeviceLinkOffer({
      actorId: ctx.bob,
      transport: bobOtherTransport,
      vault: bobOtherVault,
      nowMs: ctx.now,
    });
    await approveLinkOffer({
      actorId: ctx.bob,
      linkId: offer.linkId,
      transport: bobMainTransport,
      vault: ctx.vaultB,
      nowMs: ctx.now,
    });
    expect(
      await pollLinkedEnrollment({
        actorId: ctx.bob,
        transport: bobOtherTransport,
        vault: bobOtherVault,
        nowMs: ctx.now,
      }),
    ).toBe('enrolled');
    const storedBobOther = await loadStoredEnrollment(bobOtherVault, ctx.nowMs);
    const reloadedBob = await loadStoredEnrollment(ctx.vaultB, ctx.nowMs);
    if (storedBobOther === undefined || reloadedBob === undefined) {
      throw new Error('test setup: linked bob devices missing');
    }
    registerMessagingDevice(ctx.node, reloadedBob.identity);
    registerMessagingDevice(ctx.node, storedBobOther.identity);

    const peerEnv = sealInitialEnvelope({
      sender: ctx.storedA,
      recipient: reloadedBob.identity,
      body: 'fresh peer message',
      envelopeId: 'env-bg-peer',
      conversationId: convPeer,
      nowMs: ctx.nowMs,
    });
    const echoEnv = sealInitialEnvelope({
      sender: storedBobOther.identity,
      recipient: reloadedBob.identity,
      body: 'own echo message',
      envelopeId: 'env-bg-echo',
      conversationId: convPeer,
      nowMs: ctx.nowMs,
    });
    const undisplayableEnv: E2eeMailboxEnvelopeLike = {
      ...sealInitialEnvelope({
        sender: ctx.storedA,
        recipient: reloadedBob.identity,
        body: 'bad tag',
        envelopeId: 'env-bg-notice',
        conversationId: convNotice,
        nowMs: ctx.nowMs,
      }),
      frankingTag: { profile: '' },
    };
    const controlBuilt = encodeControlEnvelope(
      { type: 'TYPING_START', createdAtMs: ctx.nowMs },
      { digest: sha256Hash },
    );
    const controlEnv = sealInitialRawPlaintext({
      sender: ctx.storedA,
      recipient: reloadedBob.identity,
      plaintext: encodeControlPlaintext(controlBuilt.envelopeBytes),
      envelopeId: 'env-bg-control',
      conversationId: convControl,
      nowMs: ctx.nowMs,
    });

    // Rebuild runtimeB with the updated roster-bearing identity (reloadedBob).
    const fs = new FaultingRuntimeVaultFs();
    const keyring = fakeKeyring();
    const openB = async () => {
      const store = new FileVaultStore({
        provider: new KeyringVaultKeyProvider({
          account: TEST_ACCOUNT,
          keyring: keyring.keyring,
        }),
        account: TEST_ACCOUNT,
        path: DURABLE_VAULT_PATH,
        fileOperations: fs,
      });
      await store.open();
      const vault = new TypedRatchetVault(store);
      const runtime = new E2eeSessionRuntime({
        vault,
        identity: reloadedBob.identity,
        sendTransport: fakeMessagingSendTransport({
          node: ctx.node,
          actorId: ctx.bob,
          deviceId: reloadedBob.identity.deviceId,
          participantActorIds: [ctx.alice, ctx.bob],
          nowMs: ctx.now,
        }),
        mailboxTransport: fakeMessagingMailboxTransport({
          node: ctx.node,
          deviceId: reloadedBob.identity.deviceId,
          nowMs: ctx.now,
        }),
        nowMs: ctx.now,
      });
      return { vault, runtime };
    };

    // 1. Fault on commitReceive -> onCommitted must NOT fire.
    ctx.node.mailboxesByDevice.set(reloadedBob.identity.deviceId, [peerEnv]);
    fs.failOnCommit = 1;
    const faulted: string[] = [];
    const runFault = await openB();
    const faultRes = await runFault.runtime.pollMailbox({
      countUnread: true,
      onCommitted: (cid) => faulted.push(cid),
    });
    runFault.vault.close();
    expect(faultRes.error).toBe(E2EE_RECEIVE_UNAVAILABLE_COPY);
    expect(faulted).toEqual([]);

    // 2. Deliver peer chat + own-echo + undisplayable notice + control -> ONLY peer chat fires onCommitted.
    ctx.node.mailboxesByDevice.set(reloadedBob.identity.deviceId, [
      peerEnv,
      echoEnv,
      undisplayableEnv,
      controlEnv,
    ]);
    const committed: string[] = [];
    const runMixed = await openB();
    const mixedRes = await runMixed.runtime.pollMailbox({
      countUnread: true,
      onCommitted: (cid) => committed.push(cid),
    });
    expect(mixedRes.error).toBeUndefined();
    expect(committed).toEqual([convPeer]);
    expect(await loadUnread(runMixed.vault, convPeer)).toBe(1);
    expect(await loadUnread(runMixed.vault, convNotice)).toBeUndefined();
    expect(await loadUnread(runMixed.vault, convControl)).toBeUndefined();
    runMixed.vault.close();

    // 3. Replay peerEnv -> duplicate replay must NOT fire onCommitted or double unread.
    ctx.node.mailboxesByDevice.set(reloadedBob.identity.deviceId, [peerEnv]);
    const replayed: string[] = [];
    const runReplay = await openB();
    const replayRes = await runReplay.runtime.pollMailbox({
      countUnread: true,
      onCommitted: (cid) => replayed.push(cid),
    });
    expect(replayRes.error).toBeUndefined();
    expect(replayed).toEqual([]);
    expect(await loadUnread(runReplay.vault, convPeer)).toBe(1);
    runReplay.vault.close();
  });

  it('checks stopped() before starting, between envelopes, before onCommitted, during post-commit cleanup, and before acknowledge()', async () => {
    const ctx = await setupTwoParty('stopped');
    const conv1 = 'conv-bg-stop-1';
    const conv2 = 'conv-bg-stop-2';
    await ctx.runtimeA.send(conv1, 'first', 'req-s-1');
    await ctx.runtimeA.send(conv2, 'second', 'req-s-2');

    // 1. Already stopped before start: zero mailbox calls, zero ACKs, zero commits.
    const preStoppedCommits: string[] = [];
    const resPre = await ctx.runtimeB.pollMailbox({
      countUnread: true,
      stopped: () => true,
      onCommitted: (cid) => preStoppedCommits.push(cid),
    });
    expect(resPre).toEqual({ rows: [] });
    expect(ctx.listCalls).toEqual([]);
    expect(ctx.acked).toEqual([]);
    expect(preStoppedCommits).toEqual([]);

    // 2. Stop inside onCommitted after envelope 1: stops before envelope 2 and skips acknowledge().
    let isStopped = false;
    const midCommits: string[] = [];
    const resMid = await ctx.runtimeB.pollMailbox({
      countUnread: true,
      stopped: () => isStopped,
      onCommitted: (cid) => {
        midCommits.push(cid);
        isStopped = true;
      },
    });
    expect(resMid.error).toBeUndefined();
    expect(midCommits).toEqual([conv1]);
    // Envelope 2 was never processed, and acknowledge() was skipped when stopped.
    expect(ctx.acked).toEqual([]);
    expect(await loadUnread(ctx.vaultB, conv1)).toBe(1);
    expect(await loadUnread(ctx.vaultB, conv2)).toBeUndefined();

    // 3. Stop right as commitReceive succeeds (and close the vault) before consumeOneTimePreKey runs:
    // cleanup stays safe without throwing or calling onCommitted or acknowledge().
    const ctxClose = await setupTwoParty('stopped-close');
    const convClose = 'conv-bg-stop-close';
    await ctxClose.runtimeA.send(convClose, 'close after commit', 'req-sc-1');
    let closedStop = false;
    const closedCommits: string[] = [];
    const closedAcked: string[] = [];
    const baseMailbox = fakeMessagingMailboxTransport({
      node: ctxClose.node,
      deviceId: ctxClose.storedB.deviceId,
      nowMs: ctxClose.now,
    });
    const baseVault = ctxClose.vaultB;
    const closingVault: RatchetSessionVault = {
      open: () => baseVault.open(),
      listSessions: () => baseVault.listSessions(),
      getSession: (id) => baseVault.getSession(id),
      stageSend: (id, next) => baseVault.stageSend(id, next),
      confirmSend: (id, succ) => baseVault.confirmSend(id, succ),
      applyUpdate: async (id, next, associated) => {
        await baseVault.applyUpdate(id, next, associated);
        // Flip stopped and close vault right after commitReceive succeeds, before OTK cleanup.
        closedStop = true;
        baseVault.close();
      },
      deleteSession: (id) => baseVault.deleteSession(id),
      getOpaqueRecord: (key) => baseVault.getOpaqueRecord(key),
      putOpaqueRecord: (key, value) => baseVault.putOpaqueRecord(key, value),
      wipe: () => baseVault.wipe(),
      close: () => baseVault.close(),
    };
    const runtimeClosing = new E2eeSessionRuntime({
      vault: closingVault,
      identity: ctxClose.storedB,
      sendTransport: fakeMessagingSendTransport({
        node: ctxClose.node,
        actorId: ctxClose.bob,
        deviceId: ctxClose.storedB.deviceId,
        participantActorIds: [ctxClose.alice, ctxClose.bob],
        nowMs: ctxClose.now,
      }),
      mailboxTransport: {
        ...baseMailbox,
        acknowledge: (ids) => {
          closedAcked.push(...ids);
          return baseMailbox.acknowledge(ids);
        },
      },
      nowMs: ctxClose.now,
    });

    const closeRes = await runtimeClosing.pollMailbox({
      countUnread: true,
      stopped: () => closedStop,
      onCommitted: (cid) => closedCommits.push(cid),
    });
    expect(closeRes.error).toBeUndefined();
    expect(closedCommits).toEqual([]);
    expect(closedAcked).toEqual([]);
  });

  it.each(['inbound', 'unread'] as const)(
    'aborts with zero vault commit, zero onCommitted, and zero ACK when stopped() flips true during %s read right before commitReceive',
    async (phase) => {
      const ctx = await setupTwoParty(`stop-precommit-${phase}`);
      const conv = `conv-stop-precommit-${phase}`;
      await ctx.runtimeA.send(conv, `stop during ${phase}`, `req-stop-${phase}`);

      const targetKey = phase === 'inbound' ? inboundRecordKey(conv) : unreadRecordKey(conv);
      let isStopped = false;
      let triggered = false;
      let commitAttempts = 0;
      const acked: string[] = [];
      const committed: string[] = [];

      const baseVault = ctx.vaultB;
      const spiedVault: RatchetSessionVault = {
        open: () => baseVault.open(),
        listSessions: () => baseVault.listSessions(),
        getSession: (id) => baseVault.getSession(id),
        stageSend: (id, next) => baseVault.stageSend(id, next),
        confirmSend: (id, succ) => baseVault.confirmSend(id, succ),
        applyUpdate: (id, next, associated) => {
          commitAttempts += 1;
          return baseVault.applyUpdate(id, next, associated);
        },
        deleteSession: (id) => baseVault.deleteSession(id),
        getOpaqueRecord: async (key) => {
          const result = await baseVault.getOpaqueRecord(key);
          if (key === targetKey) {
            triggered = true;
            isStopped = true;
          }
          return result;
        },
        putOpaqueRecord: (key, value) => baseVault.putOpaqueRecord(key, value),
        wipe: () => baseVault.wipe(),
        close: () => baseVault.close(),
      };
      const baseMailbox = fakeMessagingMailboxTransport({
        node: ctx.node,
        deviceId: ctx.storedB.deviceId,
        nowMs: ctx.now,
      });
      const runtime = new E2eeSessionRuntime({
        vault: spiedVault,
        identity: ctx.storedB,
        sendTransport: fakeMessagingSendTransport({
          node: ctx.node,
          actorId: ctx.bob,
          deviceId: ctx.storedB.deviceId,
          participantActorIds: [ctx.alice, ctx.bob],
          nowMs: ctx.now,
        }),
        mailboxTransport: {
          ...baseMailbox,
          acknowledge: (ids) => {
            acked.push(...ids);
            return baseMailbox.acknowledge(ids);
          },
        },
        nowMs: ctx.now,
      });

      const res = await runtime.pollMailbox({
        countUnread: true,
        stopped: () => isStopped,
        onCommitted: (cid) => committed.push(cid),
      });

      expect(triggered).toBe(true);
      expect(res.error).toBeUndefined();
      expect(res.rows).toEqual([]);
      expect(commitAttempts).toBe(0);
      expect(committed).toEqual([]);
      expect(acked).toEqual([]);
      expect(
        (await baseVault.listSessions()).filter((key) => key.startsWith(`${conv}\u0000`)),
      ).toEqual([]);
      expect((await loadSessionIndex(baseVault)).size).toBe(0);
      expect(await loadInboundMessages(baseVault, conv)).toEqual([]);
      expect(await loadUnread(baseVault, conv)).toBeUndefined();
      expect(ctx.node.mailboxesByDevice.get(ctx.storedB.deviceId)).toHaveLength(1);
    },
  );

  it.each(['inbound', 'unread'] as const)(
    'skips with zero vault commit, zero onCommitted, and zero ACK when skip() flips true during %s read right before commitReceive',
    async (phase) => {
      const ctx = await setupTwoParty(`skip-precommit-${phase}`);
      const convSkipped = `conv-skip-precommit-${phase}`;
      const convOther = `conv-other-precommit-${phase}`;
      await ctx.runtimeA.send(convSkipped, `skip during ${phase}`, `req-skip-${phase}-1`);
      await ctx.runtimeA.send(convOther, 'other thread message', `req-skip-${phase}-2`);

      const targetKey =
        phase === 'inbound' ? inboundRecordKey(convSkipped) : unreadRecordKey(convSkipped);
      let skippedConv: string | undefined;
      let triggered = false;
      const committedKeys: string[] = [];
      const acked: string[] = [];
      const committed: string[] = [];

      const baseVault = ctx.vaultB;
      const spiedVault: RatchetSessionVault = {
        open: () => baseVault.open(),
        listSessions: () => baseVault.listSessions(),
        getSession: (id) => baseVault.getSession(id),
        stageSend: (id, next) => baseVault.stageSend(id, next),
        confirmSend: (id, succ) => baseVault.confirmSend(id, succ),
        applyUpdate: (id, next, associated) => {
          committedKeys.push(id);
          return baseVault.applyUpdate(id, next, associated);
        },
        deleteSession: (id) => baseVault.deleteSession(id),
        getOpaqueRecord: async (key) => {
          const result = await baseVault.getOpaqueRecord(key);
          if (key === targetKey) {
            triggered = true;
            skippedConv = convSkipped;
          }
          return result;
        },
        putOpaqueRecord: (key, value) => baseVault.putOpaqueRecord(key, value),
        wipe: () => baseVault.wipe(),
        close: () => baseVault.close(),
      };
      const baseMailbox = fakeMessagingMailboxTransport({
        node: ctx.node,
        deviceId: ctx.storedB.deviceId,
        nowMs: ctx.now,
      });
      const runtime = new E2eeSessionRuntime({
        vault: spiedVault,
        identity: ctx.storedB,
        sendTransport: fakeMessagingSendTransport({
          node: ctx.node,
          actorId: ctx.bob,
          deviceId: ctx.storedB.deviceId,
          participantActorIds: [ctx.alice, ctx.bob],
          nowMs: ctx.now,
        }),
        mailboxTransport: {
          ...baseMailbox,
          acknowledge: (ids) => {
            acked.push(...ids);
            return baseMailbox.acknowledge(ids);
          },
        },
        nowMs: ctx.now,
      });

      const res = await runtime.pollMailbox({
        countUnread: true,
        skip: (cid) => cid === skippedConv,
        onCommitted: (cid) => committed.push(cid),
      });

      expect(triggered).toBe(true);
      expect(res.error).toBeUndefined();
      expect(committedKeys.some((key) => key.startsWith(`${convSkipped}\u0000`))).toBe(false);
      expect(committed).toEqual([convOther]);
      expect(acked).toHaveLength(1);
      expect(await loadInboundMessages(baseVault, convSkipped)).toEqual([]);
      expect(await loadUnread(baseVault, convSkipped)).toBeUndefined();
      expect(await loadUnread(baseVault, convOther)).toBe(1);
      expect(ctx.node.mailboxesByDevice.get(ctx.storedB.deviceId)).toHaveLength(1);

      // Foreground poll in reading mode still drains the untouched skipped envelope cleanly.
      const fg = await runtime.pollMailbox({ conversationId: convSkipped, countUnread: false });
      expect(fg.error).toBeUndefined();
      expect(fg.rows).toEqual([
        expect.objectContaining({ kind: 'message', body: `skip during ${phase}` }),
      ]);
      expect(await loadUnread(baseVault, convSkipped)).toBeUndefined();
      expect(ctx.node.mailboxesByDevice.get(ctx.storedB.deviceId)).toEqual([]);
    },
  );

  it('aborts or skips persistNotice without writing or ACKing if stopped()/skip() flips during prepareInboxNotice, and never quarantines or ACKs a conversation skipped mid-loadPeerRoster', async () => {
    // 1. persistNotice: skip() flips during prepareInboxNotice (getOpaqueRecord on inboxNoticeKey).
    const ctxNotice = await setupTwoParty('notice-fence');
    const convNotice = 'conv-notice-fence';
    const undisplayable: E2eeMailboxEnvelopeLike = {
      ...sealInitialEnvelope({
        sender: ctxNotice.storedA,
        recipient: ctxNotice.storedB,
        body: 'undisplayable body',
        envelopeId: 'env-notice-fence',
        conversationId: convNotice,
        nowMs: ctxNotice.nowMs,
      }),
      frankingTag: { profile: '' },
    };
    ctxNotice.node.mailboxesByDevice.set(ctxNotice.storedB.deviceId, [undisplayable]);

    let skipNotice = false;
    let noticeWriteCount = 0;
    const noticeAcked: string[] = [];
    const baseNoticeVault = ctxNotice.vaultB;
    const noticeVault: RatchetSessionVault = {
      open: () => baseNoticeVault.open(),
      listSessions: () => baseNoticeVault.listSessions(),
      getSession: (id) => baseNoticeVault.getSession(id),
      stageSend: (id, next) => baseNoticeVault.stageSend(id, next),
      confirmSend: (id, succ) => baseNoticeVault.confirmSend(id, succ),
      applyUpdate: (id, next, associated) => baseNoticeVault.applyUpdate(id, next, associated),
      deleteSession: (id) => baseNoticeVault.deleteSession(id),
      getOpaqueRecord: async (key) => {
        const result = await baseNoticeVault.getOpaqueRecord(key);
        if (key === inboxNoticeKey(convNotice)) {
          skipNotice = true;
        }
        return result;
      },
      putOpaqueRecord: (key, value) => {
        if (key === inboxNoticeKey(convNotice)) noticeWriteCount += 1;
        return baseNoticeVault.putOpaqueRecord(key, value);
      },
      wipe: () => baseNoticeVault.wipe(),
      close: () => baseNoticeVault.close(),
    };
    const baseNoticeMailbox = fakeMessagingMailboxTransport({
      node: ctxNotice.node,
      deviceId: ctxNotice.storedB.deviceId,
      nowMs: ctxNotice.now,
    });
    const noticeRuntime = new E2eeSessionRuntime({
      vault: noticeVault,
      identity: ctxNotice.storedB,
      sendTransport: fakeMessagingSendTransport({
        node: ctxNotice.node,
        actorId: ctxNotice.bob,
        deviceId: ctxNotice.storedB.deviceId,
        participantActorIds: [ctxNotice.alice, ctxNotice.bob],
        nowMs: ctxNotice.now,
      }),
      mailboxTransport: {
        ...baseNoticeMailbox,
        acknowledge: (ids) => {
          noticeAcked.push(...ids);
          return baseNoticeMailbox.acknowledge(ids);
        },
      },
      nowMs: ctxNotice.now,
    });

    const noticeRes = await noticeRuntime.pollMailbox({
      countUnread: true,
      skip: (cid) => skipNotice && cid === convNotice,
    });
    expect(skipNotice).toBe(true);
    expect(noticeRes).toEqual({ rows: [] });
    expect(noticeWriteCount).toBe(0);
    expect(noticeAcked).toEqual([]);
    expect(await loadInboxNotices(baseNoticeVault, convNotice)).toEqual([]);
    expect(ctxNotice.node.mailboxesByDevice.get(ctxNotice.storedB.deviceId)).toHaveLength(1);

    // 2. Mid-loadPeerRoster skip: a reused-prekey initial envelope that would throw in
    // establishResponderSession (and otherwise be quarantined + ACKed) must NOT be quarantined,
    // written, or ACKed if skip() flips true during loadPeerRoster.
    const ctxRoster = await setupTwoParty('roster-fence');
    const convFirst = 'conv-roster-first';
    const convRace = 'conv-roster-race';
    // Spend Bob's first one-time prekey in convFirst, then craft an initial envelope reusing it.
    await ctxRoster.runtimeA.send(convFirst, 'spend prekey', 'req-spend-1');
    const spent = await ctxRoster.runtimeB.pollMailbox({ conversationId: convFirst });
    expect(spent.error).toBeUndefined();

    const reusedPrekeyEnv = sealInitialEnvelope({
      sender: ctxRoster.storedA,
      recipient: ctxRoster.storedB,
      body: 'reused prekey during roster load',
      envelopeId: 'env-roster-reused',
      conversationId: convRace,
      nowMs: ctxRoster.nowMs,
    });
    ctxRoster.node.mailboxesByDevice.set(ctxRoster.storedB.deviceId, [reusedPrekeyEnv]);

    let skipRace = false;
    let rosterLoaded = false;
    const raceAcked: string[] = [];
    const baseRaceMailbox = fakeMessagingMailboxTransport({
      node: ctxRoster.node,
      deviceId: ctxRoster.storedB.deviceId,
      nowMs: ctxRoster.now,
    });
    const reloadedBob = await loadStoredEnrollment(ctxRoster.vaultB, ctxRoster.nowMs);
    if (reloadedBob === undefined) throw new Error('test setup: bob enrollment missing');
    const raceRuntime = new E2eeSessionRuntime({
      vault: ctxRoster.vaultB,
      identity: reloadedBob.identity,
      sendTransport: fakeMessagingSendTransport({
        node: ctxRoster.node,
        actorId: ctxRoster.bob,
        deviceId: reloadedBob.identity.deviceId,
        participantActorIds: [ctxRoster.alice, ctxRoster.bob],
        nowMs: ctxRoster.now,
      }),
      mailboxTransport: {
        ...baseRaceMailbox,
        loadPeerRoster: async (actorId) => {
          const roster = await baseRaceMailbox.loadPeerRoster(actorId);
          rosterLoaded = true;
          skipRace = true;
          return roster;
        },
        acknowledge: (ids) => {
          raceAcked.push(...ids);
          return baseRaceMailbox.acknowledge(ids);
        },
      },
      nowMs: ctxRoster.now,
    });

    const raceRes = await raceRuntime.pollMailbox({
      countUnread: true,
      skip: (cid) => skipRace && cid === convRace,
    });
    expect(rosterLoaded).toBe(true);
    expect(raceRes).toEqual({ rows: [] });
    expect(raceAcked).toEqual([]);
    expect(await raceRuntime.listQuarantined(convRace)).toEqual([]);
    expect(await loadInboxNotices(ctxRoster.vaultB, convRace)).toEqual([]);
    expect(ctxRoster.node.mailboxesByDevice.get(reloadedBob.identity.deviceId)).toHaveLength(1);
  });
});
