/**
 * `E2eeSessionRuntime` tests (B-185). The happy path (compose a session, seal one
 * envelope, decrypt it on the other side) is the least likely part of this module to be
 * wrong — everything here targets the failure and crash paths instead:
 *
 *   - the staged-commit crash window around `send()`'s catch block (`:191-208`): a
 *     freshly created session is deleted on failure (its X3DH envelope never left, so
 *     nothing could ever authenticate against it), while a pre-existing session's
 *     staged advance is confirmed/adopted instead of left pending (audit P1-1);
 *   - what a genuine process crash (not a caught throw) leaves behind for a freshly
 *     created session — see the `BUG (suspected)` test below;
 *   - the mailbox's replay-duplicate acknowledgement (`:289-297`);
 *   - the franking-failure `unverifiable` path (`:378-386`);
 *   - responder-side session establishment from an inbound initial envelope (`:340-356`).
 *
 * Identities are built with the same primitives `enrollment.ts` uses in production
 * (`signDeviceCertificate`, `signDeviceRoster`, `signPreKeyBundle`), so sessions here run
 * the real X3DH/Double Ratchet code, not a stand-in.
 */
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import 'fake-indexeddb/auto';

import {
  commitFranking,
  createFrankingOpeningKey,
  generateKeyAgreementKeyPair,
  generateSigningKeyPair,
  sealDeviceEnvelope,
  signDeviceCertificate,
  signDeviceRoster,
  signMessagingRoot,
  signPreKeyBundle,
  verifyCertifiedDevice,
  verifyMessagingRoot,
  verifyRosterSnapshot,
  E2EE_PROTOCOL,
  KEY_BYTES,
} from '@patches/crypto';
import { E2EE_FRANKING_PROFILE_V1 } from '@patches/domain';
import { describe, expect, it, vi } from 'vitest';

import { loadUnread } from './conversation-unread.js';
import { approveLinkOffer, beginDeviceLinkOffer, pollLinkedEnrollment } from './device-link.js';
import { buildHistoryTransfer } from './history-transfer.js';
import { loadInboxNotices } from './inbox-notices.js';
import { loadInboundMessages } from './inbound-messages.js';
import { ENROLLMENT_RECORD_KEY, enrollThisDevice, loadStoredEnrollment } from './enrollment.js';
import type { LocalDeviceIdentity } from './local-identity.js';
import { selfPrekeyBundle } from './local-identity.js';
import { E2eeSessionRuntime } from './runtime-session.js';
import {
  encodeChatPlaintext,
  encodeHistoryPlaintext,
  sessionIdFor,
  E2EE_QUARANTINE_LIMIT_COPY,
  E2EE_RECEIVE_UNAVAILABLE_COPY,
  MAX_QUARANTINED_PER_DRAIN,
  type ClaimedPeerBundle,
  type E2eeMailboxEnvelopeLike,
  type E2eeMailboxTransport,
  type E2eeSendTransport,
  type FanoutPlan,
  type SendEnvelopesRequestLike,
} from './runtime.js';
import { loadSessionIndex } from './session-index.js';
import {
  establishInitiatorSession,
  isInitialEnvelopeHeader,
  withInitialFraming,
} from './session-setup.js';
import {
  createFakeE2eeNode,
  fakeMessagingMailboxTransport,
  fakeMessagingSendTransport,
  fakeTransport,
  registerMessagingDevice,
} from './test-support.js';
import { createRatchetSessionVault, type RatchetSessionVault } from './vault.js';

const NOW = 1_700_000_000_000;
const CONVERSATION_ID = 'c1';

let counter = 0;

function freshId(label: string): string {
  counter += 1;
  return `${label}-${counter}`;
}

// ---------------------------------------------------------------------------
// Identity fixture — the same statements enrollment.ts's crypto-native family makes
// ---------------------------------------------------------------------------

function buildIdentity(actorId: string, deviceId: string): LocalDeviceIdentity {
  const rootKeys = generateSigningKeyPair();
  const signing = generateSigningKeyPair();
  const agreement = generateKeyAgreementKeyPair();
  const createdAtMs = NOW;
  const expiresAtMs = NOW + 30 * 24 * 60 * 60 * 1_000;

  const signedRoot = signMessagingRoot(rootKeys.privateKey, {
    actorId,
    generation: 1,
    publicKey: rootKeys.publicKey,
    createdAtMs,
  });
  const root = verifyMessagingRoot({
    rootBytes: signedRoot.rootBytes,
    selfSignature: signedRoot.selfSignature,
    nowMs: NOW,
  });

  const signedCertificate = signDeviceCertificate(rootKeys.privateKey, {
    actorId,
    deviceId,
    rootGeneration: 1,
    rootPublicKey: rootKeys.publicKey,
    certificateVersion: 1,
    signingPublicKey: signing.publicKey,
    agreementPublicKey: agreement.publicKey,
    supportedProtocolVersions: [E2EE_PROTOCOL],
    createdAtMs,
    expiresAtMs,
  });
  const selfDevice = verifyCertifiedDevice({
    certificateBytes: signedCertificate.certificateBytes,
    rootSignature: signedCertificate.rootSignature,
    root,
    nowMs: NOW,
  });

  const signedRoster = signDeviceRoster(rootKeys.privateKey, {
    actorId,
    rootGeneration: 1,
    rootPublicKey: rootKeys.publicKey,
    sequence: 1,
    previousDigest: new Uint8Array(KEY_BYTES),
    createdAtMs,
    entries: [
      {
        deviceId,
        certificateDigest: signedCertificate.certificateDigest,
        active: true,
        addedAtMs: createdAtMs,
      },
    ],
  });
  const ownRoster = verifyRosterSnapshot({
    rosterBytes: signedRoster.rosterBytes,
    rootSignature: signedRoster.rootSignature,
    root,
    certificates: [
      {
        certificateBytes: signedCertificate.certificateBytes,
        rootSignature: signedCertificate.rootSignature,
      },
    ],
    nowMs: NOW,
  });

  const signedPreKeyId = 1;
  const signedPreKeyPair = generateKeyAgreementKeyPair();
  const signedPreKeyExpiresAtMs = NOW + 7 * 24 * 60 * 60 * 1_000;
  const signedBundle = signPreKeyBundle(signing.privateKey, {
    actorId,
    deviceId,
    certificateDigest: signedCertificate.certificateDigest,
    signedPrekeyId: signedPreKeyId,
    signedPrekeyPublicKey: signedPreKeyPair.publicKey,
    createdAtMs,
    expiresAtMs: signedPreKeyExpiresAtMs,
  });

  return {
    actorId,
    deviceId,
    keys: { signing, agreement },
    selfDevice,
    ownRoster,
    signedPreKey: {
      id: signedPreKeyId,
      keyPair: signedPreKeyPair,
      createdAtMs,
      expiresAtMs: signedPreKeyExpiresAtMs,
    },
    ownBundle: {
      bundleBytes: signedBundle.bundleBytes,
      deviceSignature: signedBundle.deviceSignature,
    },
    oneTimePreKeys: [{ id: 1, keyPair: generateKeyAgreementKeyPair() }],
  };
}

function claimedBundle(identity: LocalDeviceIdentity): ClaimedPeerBundle {
  const oneTime = identity.oneTimePreKeys[0];
  return {
    actorId: identity.actorId,
    deviceId: identity.deviceId,
    bundle: selfPrekeyBundle(
      identity,
      oneTime === undefined ? undefined : { id: oneTime.id, publicKey: oneTime.keyPair.publicKey },
      NOW,
    ),
    roster: identity.ownRoster,
  };
}

async function openVault(): Promise<RatchetSessionVault> {
  return createRatchetSessionVault({
    account: { origin: 'https://node.example', actorId: freshId('actor') },
  });
}

// ---------------------------------------------------------------------------
// Transport fakes
// ---------------------------------------------------------------------------

function sendTransportFor(
  plan: FanoutPlan,
  peerIdentity: LocalDeviceIdentity,
  opts: { sendThrows?: Error | undefined },
): { transport: E2eeSendTransport; state: { claims: number; sent: SendEnvelopesRequestLike[] } } {
  const state = { claims: 0, sent: [] as SendEnvelopesRequestLike[] };
  const transport: E2eeSendTransport = {
    loadFanoutPlan: () => Promise.resolve(plan),
    claimPrekeyBundles: () => {
      state.claims += 1;
      return Promise.resolve([claimedBundle(peerIdentity)]);
    },
    sendEnvelopes: (request) => {
      if (opts.sendThrows !== undefined) return Promise.reject(opts.sendThrows);
      state.sent.push(request);
      return Promise.resolve(undefined);
    },
  };
  return { transport, state };
}

// A send-side transport this test never expects to be called, for receive-only tests.
function deadSendTransport(): E2eeSendTransport {
  return {
    loadFanoutPlan: () => Promise.reject(new Error('unused in this test: send never runs')),
    claimPrekeyBundles: () => Promise.reject(new Error('unused in this test: send never runs')),
    sendEnvelopes: () => Promise.reject(new Error('unused in this test: send never runs')),
  };
}

function deadMailboxTransport(): E2eeMailboxTransport {
  return {
    listMailboxPage: () => Promise.resolve({ envelopes: [], nextCursor: '' }),
    acknowledge: () => Promise.resolve(undefined),
    loadPeerRoster: () => Promise.reject(new Error('unused in this test: mailbox never polls')),
  };
}

function queueMailbox(
  pages: readonly (readonly E2eeMailboxEnvelopeLike[])[],
  rosterByActor: ReadonlyMap<string, LocalDeviceIdentity>,
): { transport: E2eeMailboxTransport; state: { acked: string[]; ackCalls: number } } {
  const state = { acked: [] as string[], ackCalls: 0 };
  let pageIndex = 0;
  const transport: E2eeMailboxTransport = {
    listMailboxPage: () => {
      const envelopes = pages[pageIndex] ?? [];
      pageIndex += 1;
      return Promise.resolve({ envelopes, nextCursor: '' });
    },
    acknowledge: (ids) => {
      state.ackCalls += 1;
      state.acked.push(...ids);
      return Promise.resolve(undefined);
    },
    loadPeerRoster: (actorId) => {
      const identity = rosterByActor.get(actorId);
      if (identity === undefined)
        return Promise.reject(new Error(`no roster fixture for ${actorId}`));
      return Promise.resolve(identity.ownRoster);
    },
  };
  return { transport, state };
}

/** Seals a real initial (X3DH-carrying) envelope from `sender` to `recipient`. Binds one fixed
 * `oneTimePreKeys[0]` bundle from `recipient` regardless of what a fake node's own claim
 * bookkeeping currently offers — callers reconstructing a "reused claim" pass the recipient
 * snapshot captured BEFORE consumption. `nowMs`/`conversationId` default to this file's shared
 * fixtures, but a caller enrolling under its own clock (issue #153's tests) must pass its own. */
function sealInitialEnvelope(params: {
  readonly sender: LocalDeviceIdentity;
  readonly recipient: LocalDeviceIdentity;
  readonly body: string | Uint8Array;
  readonly envelopeId: string;
  readonly conversationId?: string;
  readonly nowMs?: number;
}): E2eeMailboxEnvelopeLike {
  const nowMs = params.nowMs ?? NOW;
  const conversationId = params.conversationId ?? CONVERSATION_ID;
  const recipientOneTime = params.recipient.oneTimePreKeys[0];
  const established = establishInitiatorSession({
    identity: params.sender,
    peerBundle: selfPrekeyBundle(
      params.recipient,
      recipientOneTime === undefined
        ? undefined
        : { id: recipientOneTime.id, publicKey: recipientOneTime.keyPair.publicKey },
      nowMs,
    ),
    peerRoster: params.recipient.ownRoster,
    nowMs,
  });
  const plaintext =
    typeof params.body === 'string' ? encodeChatPlaintext(params.body) : params.body;
  const openingKey = createFrankingOpeningKey();
  const context = {
    frankingProfile: E2EE_FRANKING_PROFILE_V1,
    conversationId,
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
    conversationId,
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

/** The vault key of the session that currently sends for one device pair (session-index.ts). */
async function primaryKeyFor(vault: RatchetSessionVault, baseId: string): Promise<string> {
  const key = (await loadSessionIndex(vault)).get(baseId)?.primaryKey;
  if (key === undefined || key === '') throw new Error('test setup: no primary session indexed');
  return key;
}

function flipByte(bytes: Uint8Array): Uint8Array {
  const out = bytes.slice();
  out[0] = (out[0] ?? 0) ^ 0x01;
  return out;
}

// ---------------------------------------------------------------------------
// send() — staged-commit crash window
// ---------------------------------------------------------------------------

describe('E2eeSessionRuntime.send — staged-commit recovery on transport failure', () => {
  it('keeps a freshly created session when the send fails and resends its setup block under the same handshake', async () => {
    const self = buildIdentity('alice', 'dev-a');
    const peer = buildIdentity('bob', 'dev-b');
    const vault = await openVault();
    const plan: FanoutPlan = {
      conversationId: CONVERSATION_ID,
      membershipEpoch: 1n,
      targets: [{ actorId: peer.actorId, deviceId: peer.deviceId }],
    };
    const opts: { sendThrows?: Error | undefined } = { sendThrows: new Error('network down') };
    const { transport, state } = sendTransportFor(plan, peer, opts);
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: transport,
      mailboxTransport: deadMailboxTransport(),
      nowMs: () => NOW,
    });
    const baseId = sessionIdFor(CONVERSATION_ID, peer.actorId, peer.deviceId);

    await expect(runtime.send(CONVERSATION_ID, 'hello', 'req-1')).rejects.toThrow('network down');

    // An ambiguous failure (the node may have stored the message and lost the response) must
    // not delete the session: a fresh X3DH next time would be a second, conflicting handshake.
    const key = await primaryKeyFor(vault, baseId);
    expect(await vault.getSession(key)).toBeDefined();
    const entry = (await loadSessionIndex(vault)).get(baseId)?.entries[0];
    expect(entry?.role).toBe('initiator');
    expect(entry?.confirmed).toBe(false);
    expect(state.claims).toBe(1);

    opts.sendThrows = undefined;
    await runtime.send(CONVERSATION_ID, 'hello again', 'req-2');

    // Same handshake, no new claim; the setup block is still attached because the peer has
    // not answered yet.
    expect(state.claims).toBe(1);
    expect(await primaryKeyFor(vault, baseId)).toBe(key);
    const header = state.sent[0]?.message.deviceEnvelopes[0]?.encryptedHeader;
    expect(header !== undefined && isInitialEnvelopeHeader(header)).toBe(true);
    vault.close();
  });

  it('confirms (adopts) a pre-existing session’s staged advance when the send fails, instead of leaving it pending', async () => {
    const self = buildIdentity('gina', 'dev-g');
    const peer = buildIdentity('hank', 'dev-h');
    const vault = await openVault();
    const plan: FanoutPlan = {
      conversationId: CONVERSATION_ID,
      membershipEpoch: 1n,
      targets: [{ actorId: peer.actorId, deviceId: peer.deviceId }],
    };
    const opts: { sendThrows?: Error | undefined } = {};
    const { transport, state } = sendTransportFor(plan, peer, opts);
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: transport,
      mailboxTransport: deadMailboxTransport(),
      nowMs: () => NOW,
    });
    const baseId = sessionIdFor(CONVERSATION_ID, peer.actorId, peer.deviceId);

    await runtime.send(CONVERSATION_ID, 'first', 'req-1');
    const sessionId = await primaryKeyFor(vault, baseId);
    const established = await vault.getSession(sessionId);
    if (established === undefined) throw new Error('test setup: session was not established');

    opts.sendThrows = new Error('network down');
    await expect(runtime.send(CONVERSATION_ID, 'second', 'req-2')).rejects.toThrow('network down');

    const afterFailure = await vault.getSession(sessionId);
    expect(afterFailure).toBeDefined();
    // The ratchet is confirmed AHEAD of the failed send, not reverted or dropped
    // (audit P1-1): the next send flows normally from here.
    expect(afterFailure?.sentCount).toBeGreaterThan(established.sentCount);
    // Pre-existing session: no re-claim on failure, unlike the freshly-created case above.
    expect(state.claims).toBe(1);

    opts.sendThrows = undefined;
    await runtime.send(CONVERSATION_ID, 'third', 'req-3');
    expect(state.claims).toBe(1);
    vault.close();
  });

  it('BUG (suspected): a real crash between staging and confirming a NEW session — not a caught throw — leaves the vault presenting it as an already-advanced, live session on reopen, even though its X3DH envelope never left the process', async () => {
    // `send()`'s catch block (runtime-session.ts:191-208) only runs for an in-process
    // exception. A genuine crash (tab kill, OOM, power loss) between the `stageSend`
    // at :164-167 and that catch never runs any recovery code at all — the vault's own
    // crash contract (verified in vault.test.ts's "adopts a staged send left behind by
    // a crash between stage and confirm") is generic per-session and has no notion of
    // "this session was only just created and its first envelope never sent". On
    // reopen it promotes the staged, POST-send state to live regardless. This
    // reproduces exactly that sequence without going through `send()`'s own catch, to
    // show what state a real crash — not a thrown/caught error — actually leaves.
    const self = buildIdentity('carol', 'dev-c');
    const peer = buildIdentity('dave', 'dev-d');
    const account = { origin: 'https://node.example', actorId: freshId('crash-actor') };
    const sessionId = sessionIdFor(CONVERSATION_ID, peer.actorId, peer.deviceId);

    const first = await createRatchetSessionVault({ account });
    const peerOneTime = peer.oneTimePreKeys[0];
    const established = establishInitiatorSession({
      identity: self,
      peerBundle: selfPrekeyBundle(
        peer,
        peerOneTime === undefined
          ? undefined
          : { id: peerOneTime.id, publicKey: peerOneTime.keyPair.publicKey },
        NOW,
      ),
      peerRoster: peer.ownRoster,
      nowMs: NOW,
    });
    // Mirrors `ensureSendSession`: commit the freshly created session before anything
    // is sealed against it (runtime-session.ts:244).
    await first.applyUpdate(sessionId, established.state);
    const createdState = await first.getSession(sessionId);
    if (createdState === undefined) throw new Error('test setup: session was not stored');

    const plaintext = encodeChatPlaintext('never actually sent');
    const openingKey = createFrankingOpeningKey();
    const context = {
      frankingProfile: E2EE_FRANKING_PROFILE_V1,
      conversationId: CONVERSATION_ID,
      membershipEpoch: 1,
      senderActorId: self.actorId,
      senderDeviceId: self.deviceId,
    };
    const commitment = commitFranking(openingKey, context, plaintext);
    const transition = sealDeviceEnvelope(createdState, {
      context,
      recipient: { recipientActorId: peer.actorId, recipientDeviceId: peer.deviceId },
      logicalMessageId: 'req-1',
      plaintext,
      openingKey,
      commitment,
    });
    // Mirrors the durable pre-send stage (runtime-session.ts:164-167). The "crash"
    // happens right here: no bytes left the process, and neither `deleteSession` nor
    // `confirmSend` (the catch block's two branches) ever runs.
    await first.stageSend(sessionId, transition.state);
    first.close();

    const second = await createRatchetSessionVault({ account });
    const reopened = await second.getSession(sessionId);

    expect(reopened).toBeDefined();
    // The vault silently adopted the post-send state as live — one message ahead of
    // what the peer (who never received `transition.output`) could possibly know
    // about. A subsequent real send would use this advanced chain and address the
    // peer as an existing session (no setup prefix), which the peer cannot open: see
    // `processEnvelope`'s `storedState === undefined` branch returning
    // `undisplayable` for a non-initial header with no local session. The message
    // would be silently lost rather than the conversation being wedged loudly.
    expect(reopened?.sentCount).toBe(1);
    second.close();
  });
});

// ---------------------------------------------------------------------------
// pollMailbox — responder establishment, replay, franking failure
// ---------------------------------------------------------------------------

describe('E2eeSessionRuntime.pollMailbox', () => {
  it('establishes the responder side of a session from an inbound initial envelope', async () => {
    const self = buildIdentity('erin', 'dev-e');
    const peer = buildIdentity('frank', 'dev-f');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi there',
      envelopeId: 'env-1',
    });
    const mailbox = queueMailbox(
      [[{ ...envelope, receivedAt: timestampFromDate(new Date(NOW)) }]],
      new Map([[peer.actorId, peer]]),
    );
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: mailbox.transport,
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([
      {
        kind: 'message',
        id: 'env-1',
        senderLabel: `@${peer.actorId}`,
        body: 'hi there',
        sentByViewer: false,
        atMs: NOW,
      },
    ]);
    expect(mailbox.state.acked).toEqual(['env-1']);
    // The responder session is durably committed, ready for the next inbound message.
    const baseId = sessionIdFor(CONVERSATION_ID, peer.actorId, peer.deviceId);
    expect(await vault.getSession(await primaryKeyFor(vault, baseId))).toBeDefined();
    vault.close();
  });

  it('acknowledges a redelivered envelope on the replay guard without re-processing it a second time', async () => {
    const self = buildIdentity('erin2', 'dev-e2');
    const peer = buildIdentity('frank2', 'dev-f2');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi',
      envelopeId: 'env-1',
    });
    // The same envelope redelivered in one page — a lost ack followed by mailbox
    // redelivery looks exactly like this from the runtime's point of view.
    const mailbox = queueMailbox([[envelope, envelope]], new Map([[peer.actorId, peer]]));
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: mailbox.transport,
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(result.error).toBeUndefined();
    // Rendered exactly once, never twice.
    expect(result.rows).toHaveLength(1);
    // Both deliveries are acknowledged so the mailbox actually drains.
    expect(mailbox.state.acked).toEqual(['env-1', 'env-1']);
    vault.close();
  });

  it('renders unverifiable and still acknowledges when the franking check fails, without committing any session state', async () => {
    const self = buildIdentity('erin3', 'dev-e3');
    const peer = buildIdentity('frank3', 'dev-f3');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi',
      envelopeId: 'env-1',
    });
    const tampered: E2eeMailboxEnvelopeLike = {
      ...envelope,
      frankingCommitment: flipByte(envelope.frankingCommitment),
    };
    const mailbox = queueMailbox([[tampered]], new Map([[peer.actorId, peer]]));
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: mailbox.transport,
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(result.error).toBeUndefined();
    expect(result.rows).toEqual([
      { kind: 'unverifiable', id: 'env-1', senderLabel: `@${peer.actorId}` },
    ]);
    expect(mailbox.state.acked).toEqual(['env-1']);
    // Never rendered, never silent (ADR 0025 §4) — and no session state was committed
    // for a handshake that never authenticated.
    const sessionId = sessionIdFor(CONVERSATION_ID, peer.actorId, peer.deviceId);
    expect(await vault.getSession(sessionId)).toBeUndefined();
    vault.close();
  });

  it('surfaces a fixed error and stops paging when a later page fetch fails, still acknowledging what was already processed', async () => {
    const self = buildIdentity('erin4', 'dev-e4');
    const peer = buildIdentity('frank4', 'dev-f4');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi',
      envelopeId: 'env-1',
    });
    const acked: string[] = [];
    let calls = 0;
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: {
        listMailboxPage: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve({ envelopes: [envelope], nextCursor: 'more' });
          return Promise.reject(new Error('network down'));
        },
        acknowledge: (ids) => {
          acked.push(...ids);
          return Promise.resolve(undefined);
        },
        loadPeerRoster: () => Promise.resolve(peer.ownRoster),
      },
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(calls).toBe(2);
    expect(result.rows).toHaveLength(1);
    expect(acked).toEqual(['env-1']);
    // Fixed, content-free copy — never the underlying transport error.
    expect(result.error).toBe('Could not fetch new encrypted messages.');
    vault.close();
  });

  it('quarantines a structurally invalid envelope (issue #260) and keeps draining past it', async () => {
    const self = buildIdentity('erin5', 'dev-e5');
    const peer = buildIdentity('frank5', 'dev-f5');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi',
      envelopeId: 'env-1',
    });
    // A membership epoch above the accepted u32 range fails `epochToNumber`'s contract check
    // before any ratchet step runs — deterministic and envelope-caused.
    const malformed: E2eeMailboxEnvelopeLike = {
      ...envelope,
      envelopeId: 'env-malformed',
      membershipEpoch: 0x1_0000_0000n,
    };
    const mailbox = queueMailbox([[malformed, envelope]], new Map([[peer.actorId, peer]]));
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: mailbox.transport,
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(result.error).toBeUndefined();
    expect(result.rows).toMatchObject([
      { kind: 'quarantined', id: 'env-malformed', reason: 'malformed' },
      { kind: 'message', id: 'env-1', body: 'hi' },
    ]);
    // Quarantined envelopes are still acknowledged so the mailbox keeps draining.
    expect(mailbox.state.acked).toEqual(['env-malformed', 'env-1']);
    vault.close();
  });

  it('fail-stops without acknowledging on a local vault fault, never quarantining a decryptable envelope', async () => {
    const self = buildIdentity('erin6', 'dev-e6');
    const peer = buildIdentity('frank6', 'dev-f6');
    const vault = await openVault();
    const envelope = sealInitialEnvelope({
      sender: peer,
      recipient: self,
      body: 'hi',
      envelopeId: 'env-1',
    });
    const acked: string[] = [];
    const runtime = new E2eeSessionRuntime({
      vault: {
        ...vault,
        getSession: () => Promise.reject(new Error('vault I/O exploded')),
      },
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: {
        listMailboxPage: () => Promise.resolve({ envelopes: [envelope], nextCursor: '' }),
        acknowledge: (ids) => {
          acked.push(...ids);
          return Promise.resolve(undefined);
        },
        loadPeerRoster: () => Promise.resolve(peer.ownRoster),
      },
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    // A fault local to this device (not the envelope) fail-stops unacknowledged, so the same
    // envelope can redeliver and open once the fault clears — never quarantined.
    expect(result.rows).toEqual([]);
    expect(result.error).toBe(E2EE_RECEIVE_UNAVAILABLE_COPY);
    expect(acked).toEqual([]);
    vault.close();
  });

  it.each(['chat', 'history', 'quarantine'] as const)(
    'does not publish or acknowledge %s before its durable write',
    async (kind) => {
      const self = buildIdentity('receiver', 'receiver-device');
      const peer = buildIdentity('peer', 'peer-device');
      const account = { origin: 'https://test.node', actorId: freshId('notice') };
      const text = 'durable synthetic message';
      const body =
        kind === 'history'
          ? encodeHistoryPlaintext(
              buildHistoryTransfer({
                conversationId: CONVERSATION_ID,
                fromActorId: peer.actorId,
                fromDeviceId: peer.deviceId,
                entries: [
                  {
                    conversationId: CONVERSATION_ID,
                    logicalMessageId: 'previous-message',
                    senderActorId: peer.actorId,
                    senderDeviceId: peer.deviceId,
                    membershipEpoch: 1n,
                    acceptedAtMs: NOW - 1,
                    plaintext: new TextEncoder().encode(text),
                  },
                ],
              }).recordBytes,
            )
          : text;
      const valid = sealInitialEnvelope({
        sender: peer,
        recipient: self,
        body,
        envelopeId: 'env-1',
      });
      const envelope =
        kind === 'quarantine' ? { ...valid, membershipEpoch: 0x1_0000_0000n } : valid;
      // Deliver the same envelope on retry and after a simulated lost acknowledgement.
      const mailbox = queueMailbox(
        [[envelope], [envelope], [envelope]],
        new Map([[peer.actorId, peer]]),
      );
      const onCommitted = vi.fn();
      const open = async () => {
        const vault = await createRatchetSessionVault({ account });
        const runtime = new E2eeSessionRuntime({
          vault,
          identity: self,
          sendTransport: deadSendTransport(),
          mailboxTransport: mailbox.transport,
          nowMs: () => NOW,
        });
        return { vault, poll: () => runtime.pollMailbox({ onCommitted }) };
      };

      const first = await open();
      const put = Reflect.get<IDBObjectStore, 'put'>(IDBObjectStore.prototype, 'put');
      const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        const request = put.call(this, value, key);
        this.transaction.abort();
        return request;
      });
      try {
        expect(await first.poll()).toEqual({ rows: [], error: E2EE_RECEIVE_UNAVAILABLE_COPY });
        expect(fault).toHaveBeenCalledOnce();
        expect(mailbox.state.acked).toEqual([]);
        expect(onCommitted).not.toHaveBeenCalled();
      } finally {
        fault.mockRestore();
        first.vault.close();
      }

      const retry = await open();
      try {
        expect(await loadInboxNotices(retry.vault, CONVERSATION_ID)).toEqual([]);
        expect(await loadInboundMessages(retry.vault, CONVERSATION_ID)).toEqual([]);
        expect(await loadUnread(retry.vault, CONVERSATION_ID)).toBeUndefined();
        expect((await loadSessionIndex(retry.vault)).size).toBe(0);
        const result = await retry.poll();
        expect(result.error).toBeUndefined();
        expect(result.rows).toMatchObject([
          {
            kind: kind === 'chat' ? 'message' : kind === 'quarantine' ? 'quarantined' : kind,
            id: envelope.envelopeId,
          },
        ]);
        expect(mailbox.state.acked).toEqual([envelope.envelopeId]);
      } finally {
        retry.vault.close();
      }

      const replay = await open();
      try {
        expect((await replay.poll()).error).toBeUndefined();
        expect(mailbox.state.acked).toEqual([envelope.envelopeId, envelope.envelopeId]);
        const notices = await loadInboxNotices(replay.vault, CONVERSATION_ID);
        const inbound = await loadInboundMessages(replay.vault, CONVERSATION_ID);
        if (kind === 'chat') {
          expect(notices).toEqual([]);
          expect(inbound).toEqual([{ id: envelope.envelopeId, senderLabel: '@peer', body: text }]);
          expect(await loadUnread(replay.vault, CONVERSATION_ID)).toBe(1);
          expect(onCommitted).toHaveBeenCalledTimes(1);
          expect(onCommitted).toHaveBeenCalledWith(CONVERSATION_ID);
        } else {
          expect(inbound).toEqual([]);
          expect(await loadUnread(replay.vault, CONVERSATION_ID)).toBeUndefined();
          expect(onCommitted).not.toHaveBeenCalled();
          expect(notices).toEqual([
            kind === 'history'
              ? {
                  kind,
                  id: envelope.envelopeId,
                  fromLabel: '@peer',
                  entries: [{ senderLabel: '@peer', body: text }],
                }
              : { kind: 'quarantined', id: envelope.envelopeId, reason: 'malformed' },
          ]);
        }
      } finally {
        replay.vault.close();
      }
    },
  );

  it('persists own-device chat echoes atomically before ack without incrementing unread, and handles abort/retry/replay', async () => {
    const nowMs = Date.UTC(2026, 0, 4);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const actor = freshId('own-echo-actor');
    const peerActor = freshId('own-echo-peer');

    const transportA1 = fakeTransport({ actorId: actor, node });
    const vaultA1 = await openVault();
    await enrollThisDevice({ actorId: actor, transport: transportA1, vault: vaultA1, nowMs: now });
    const storedA1Initial = await loadStoredEnrollment(vaultA1, nowMs);
    if (storedA1Initial === undefined) throw new Error('test setup: A1 must be enrolled');
    registerMessagingDevice(node, storedA1Initial.identity);

    const transportB1 = fakeTransport({ actorId: peerActor, node });
    const vaultB1 = await openVault();
    await enrollThisDevice({
      actorId: peerActor,
      transport: transportB1,
      vault: vaultB1,
      nowMs: now,
    });
    const storedB1 = await loadStoredEnrollment(vaultB1, nowMs);
    if (storedB1 === undefined) throw new Error('test setup: B1 must be enrolled');
    registerMessagingDevice(node, storedB1.identity);

    const accountA2 = { origin: 'https://test.node', actorId: freshId('own-echo-a2') };
    const transportA2 = fakeTransport({ actorId: actor, node });
    const vaultA2Setup = await createRatchetSessionVault({ account: accountA2 });
    const begin = await beginDeviceLinkOffer({
      actorId: actor,
      transport: transportA2,
      vault: vaultA2Setup,
      nowMs: now,
    });
    await approveLinkOffer({
      actorId: actor,
      linkId: begin.linkId,
      transport: transportA1,
      vault: vaultA1,
      nowMs: now,
    });
    expect(
      await pollLinkedEnrollment({
        actorId: actor,
        transport: transportA2,
        vault: vaultA2Setup,
        nowMs: now,
      }),
    ).toBe('enrolled');
    const storedA2 = await loadStoredEnrollment(vaultA2Setup, nowMs);
    if (storedA2 === undefined) throw new Error('test setup: A2 must be enrolled');
    registerMessagingDevice(node, storedA2.identity);
    vaultA2Setup.close();

    const storedA1 = await loadStoredEnrollment(vaultA1, nowMs);
    if (storedA1 === undefined) throw new Error('test setup: A1 must remain enrolled');

    const runtimeA1 = new E2eeSessionRuntime({
      vault: vaultA1,
      identity: storedA1.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: actor,
        deviceId: storedA1.identity.deviceId,
        participantActorIds: [actor, peerActor],
        nowMs: now,
      }),
      mailboxTransport: deadMailboxTransport(),
      nowMs: now,
    });

    const text = 'durable own-device echo';
    await runtimeA1.send(CONVERSATION_ID, text, 'req-own-echo-durable');
    const queued = node.mailboxesByDevice.get(storedA2.identity.deviceId) ?? [];
    expect(queued).toHaveLength(1);
    const envelope = queued[0];
    if (envelope === undefined) throw new Error('test setup: expected own-device envelope');

    // Deliver the same real own-device envelope across: aborted commit, retry, and lost-ACK replay.
    const mailbox = queueMailbox(
      [[envelope], [envelope], [envelope]],
      new Map([[actor, storedA2.identity]]),
    );
    const onCommitted = vi.fn();
    const openA2 = async () => {
      const vault = await createRatchetSessionVault({ account: accountA2 });
      const runtime = new E2eeSessionRuntime({
        vault,
        identity: storedA2.identity,
        sendTransport: deadSendTransport(),
        mailboxTransport: mailbox.transport,
        nowMs: now,
      });
      return { vault, poll: () => runtime.pollMailbox({ onCommitted }) };
    };

    const first = await openA2();
    const put = Reflect.get<IDBObjectStore, 'put'>(IDBObjectStore.prototype, 'put');
    const fault = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      const request = put.call(this, value, key);
      this.transaction.abort();
      return request;
    });
    try {
      expect(await first.poll()).toEqual({ rows: [], error: E2EE_RECEIVE_UNAVAILABLE_COPY });
      expect(fault).toHaveBeenCalledOnce();
      expect(mailbox.state.acked).toEqual([]);
      expect(onCommitted).not.toHaveBeenCalled();
    } finally {
      fault.mockRestore();
      first.vault.close();
    }

    const retry = await openA2();
    try {
      expect(await loadInboxNotices(retry.vault, CONVERSATION_ID)).toEqual([]);
      expect(await loadInboundMessages(retry.vault, CONVERSATION_ID)).toEqual([]);
      expect(await loadUnread(retry.vault, CONVERSATION_ID)).toBeUndefined();
      expect((await loadSessionIndex(retry.vault)).size).toBe(0);
      const result = await retry.poll();
      expect(result.error).toBeUndefined();
      expect(result.rows).toEqual([
        {
          kind: 'message',
          id: envelope.envelopeId,
          senderLabel: 'you',
          body: text,
          sentByViewer: true,
        },
      ]);
      expect(mailbox.state.acked).toEqual([envelope.envelopeId]);
      expect(await loadUnread(retry.vault, CONVERSATION_ID)).toBeUndefined();
      expect(onCommitted).not.toHaveBeenCalled();
    } finally {
      retry.vault.close();
    }

    const replay = await openA2();
    try {
      const replayResult = await replay.poll();
      expect(replayResult.error).toBeUndefined();
      expect(replayResult.rows).toEqual([]);
      expect(mailbox.state.acked).toEqual([envelope.envelopeId, envelope.envelopeId]);
      expect(await loadInboxNotices(replay.vault, CONVERSATION_ID)).toEqual([]);
      expect(await loadInboundMessages(replay.vault, CONVERSATION_ID)).toEqual([
        { id: envelope.envelopeId, senderLabel: 'you', body: text, sentByViewer: true },
      ]);
      expect(await loadUnread(replay.vault, CONVERSATION_ID)).toBeUndefined();
      expect(onCommitted).not.toHaveBeenCalled();
    } finally {
      replay.vault.close();
      vaultA1.close();
      vaultB1.close();
    }
  });

  it('bounds one drain to MAX_QUARANTINED_PER_DRAIN quarantined envelopes, leaving the rest queued', async () => {
    const self = buildIdentity('erin7', 'dev-e7');
    const peer = buildIdentity('frank7', 'dev-f7');
    const vault = await openVault();
    const envelopes: E2eeMailboxEnvelopeLike[] = [];
    for (let index = 0; index < MAX_QUARANTINED_PER_DRAIN + 1; index += 1) {
      const sealed = sealInitialEnvelope({
        sender: peer,
        recipient: self,
        body: 'hi',
        envelopeId: `env-${String(index)}`,
      });
      envelopes.push({ ...sealed, membershipEpoch: 0x1_0000_0000n });
    }
    const mailbox = queueMailbox([envelopes], new Map([[peer.actorId, peer]]));
    const runtime = new E2eeSessionRuntime({
      vault,
      identity: self,
      sendTransport: deadSendTransport(),
      mailboxTransport: mailbox.transport,
      nowMs: () => NOW,
    });

    const result = await runtime.pollMailbox();

    expect(result.rows).toHaveLength(MAX_QUARANTINED_PER_DRAIN);
    expect(mailbox.state.acked).toHaveLength(MAX_QUARANTINED_PER_DRAIN);
    expect(result.error).toBe(E2EE_QUARANTINE_LIMIT_COPY);
    vault.close();
  });
});

// ---------------------------------------------------------------------------
// One-time prekey consumption (issue #153, ADR 0020 §5)
// ---------------------------------------------------------------------------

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
    const vaultA = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('a-153a') },
    });
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('b-153a') },
    });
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
    // the fake node's own claim bookkeeping would do. Delivered under a different conversation
    // id so it hits the `storedState === undefined` responder-establishment path, not a
    // redelivery of the first session.
    const replay = sealInitialEnvelope({
      sender: storedA.identity,
      recipient: storedB.identity,
      body: 'replays the spent prekey',
      envelopeId: 'env-153a-replay',
      conversationId: convSecond,
      nowMs,
    });
    const bDeviceId = storedB.identity.deviceId;
    node.mailboxesByDevice.set(bDeviceId, [
      ...(node.mailboxesByDevice.get(bDeviceId) ?? []),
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

    vaultA.close();
    vaultB.close();
  });

  it('leaves the one-time prekey inventory untouched when the initiator falls back to a handshake with no one-time prekey', async () => {
    const nowMs = Date.UTC(2026, 0, 2);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-153b';
    const bob = 'bob-153b';
    const conv = 'conv-153b';

    const transportA = fakeTransport({ actorId: alice, node });
    const vaultA = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('a-153b') },
    });
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('b-153b') },
    });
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

    vaultA.close();
    vaultB.close();
  });

  it('persists the responder session BEFORE removing the consumed prekey from the enrollment record', async () => {
    const nowMs = Date.UTC(2026, 0, 3);
    const now = () => nowMs;
    const node = createFakeE2eeNode();
    const alice = 'alice-153c';
    const bob = 'bob-153c';
    const conv = 'conv-153c';

    const transportA = fakeTransport({ actorId: alice, node });
    const vaultA = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('a-153c') },
    });
    await enrollThisDevice({ actorId: alice, transport: transportA, vault: vaultA, nowMs: now });
    const storedA = await loadStoredEnrollment(vaultA, nowMs);
    if (storedA === undefined) throw new Error('test setup: A must be enrolled');
    registerMessagingDevice(node, storedA.identity);

    const transportB = fakeTransport({ actorId: bob, node });
    const vaultB = await createRatchetSessionVault({
      account: { origin: 'https://node.example', actorId: freshId('b-153c') },
    });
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

    const baseId = sessionIdFor(conv, alice, storedA.identity.deviceId);
    const sessionId = await primaryKeyFor(spiedVaultB, baseId);
    const applyIndex = order.indexOf(`applyUpdate:${sessionId}`);
    const enrollmentIndex = order.indexOf(`putOpaqueRecord:${ENROLLMENT_RECORD_KEY}`);
    expect(applyIndex).toBeGreaterThanOrEqual(0);
    expect(enrollmentIndex).toBeGreaterThan(applyIndex);

    vaultA.close();
    vaultB.close();
  });
});
