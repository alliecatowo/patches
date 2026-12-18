/**
 * The vault-backed send/receive pipeline for end-to-end conversations (B-101,
 * P13-006 × P13-010, ADR 0020 §4).
 *
 * This is the ONLY route an E2EE conversation's traffic may take in this client — never
 * a fallback to the plaintext RPC, not "just this once" (ADR 0020 §1.2). All protocol
 * composition lives in `../e2ee/runtime-session.ts`; this module owns what the shell
 * actually holds:
 *
 *   1. one lazily-opened, keyring-wrapped vault per account, whose faults are sticky and
 *      coarse (`corrupt`/`rollback` — inaccessible-history banners, never silent resets);
 *   2. the bridge to an enrolled identity + transports (B-107). Without an enrolled
 *      messaging device, sends fail with `E2eeNotEnrolledError`, which the messages
 *      screen renders as its enrolled-device copy — stated plainly, never downgraded.
 *      Enrollment itself (`enroll()`) runs against this SAME vault instance so the
 *      single-owner rule holds; `restoreEnrollment()` re-binds a previously submitted
 *      enrollment on session start;
 *   3. the explicit wipe path (audit P1-2): wiping routes through the LIVE store's
 *      `wipe()`/`close()` so locks and in-memory secrets are released by the same object
 *      that acquired them, drops this factory's cached instance, unbinds any enrolled
 *      identity, and clears the sticky fault state so a wiped account can start over.
 */
import { randomUUID } from 'node:crypto';

import type {
  E2eeMailboxTransport,
  E2eeSendTransport,
  InboxMessageRow,
  InboxRow,
} from '../e2ee/runtime.js';
import { E2eeNotEnrolledError } from '../e2ee/runtime.js';
import {
  inboundMessageRow,
  loadInboundMessages,
  type InboundMessageRecord,
} from '../e2ee/inbound-messages.js';
import { loadInboxNotices } from '../e2ee/inbox-notices.js';
import { clearUnread, loadUnread } from '../e2ee/conversation-unread.js';
import {
  loadOwnMessages,
  mergeOwnMessages,
  ownMessageRow,
  recordOwnMessage,
  type OwnMessageRecord,
} from '../e2ee/own-messages.js';
import {
  acceptPeerIdentityReset,
  isUnverifiedReset,
  type ServedIdentityRoot,
} from '../e2ee/peer-trust.js';
import { E2eeSessionRuntime } from '../e2ee/runtime-session.js';
import type { LocalDeviceIdentity } from '../e2ee/local-identity.js';
import {
  createRatchetSessionVault,
  loadPeerIdentityPin,
  type RatchetSessionVault,
} from '../e2ee/ratchet-vault.js';
import { VaultCorruptionError, VaultRollbackError } from '../e2ee/vault-errors.js';
import type { VaultAccount } from '../e2ee/vault-key-providers.js';
import {
  enrollThisDevice,
  isSelfCertificateExpired,
  loadStoredEnrollment,
  type EnrollOutcome,
  type EnrollmentTransport,
} from '../e2ee/enrollment.js';
import {
  discardExpiredIdentityKeepingHistory,
  renewDeviceIdentity,
  type RenewalOutcome,
} from '../e2ee/renewal.js';
import {
  approveLinkOffer,
  beginDeviceLinkOffer,
  listLinkOffers,
  pollLinkedEnrollment,
  rotateMessagingRoot,
  type ApproveLinkOfferResult,
  type BeginDeviceLinkOfferResult,
  type PendingLinkOfferSummary,
  type PollLinkedEnrollmentResult,
  type RotateMessagingRootResult,
} from '../e2ee/device-link.js';

/** Sticky, content-free vault faults surfaced verbatim as inaccessible-history states. */
export type E2eeVaultFault = 'corrupt' | 'rollback';

/** The conversation has no established ratchet session on this device yet. */
export class E2eeSessionUnavailableError extends Error {
  constructor() {
    super('No established end-to-end session with this conversation exists on this device yet.');
    this.name = new.target.name;
  }
}

/** The shell provided no authenticated `SendEnvelopes` composition to deliver through. */
export class E2eeTransportUnavailableError extends Error {
  constructor() {
    super('Encrypted delivery is not wired up in this build.');
    this.name = new.target.name;
  }
}

export interface E2eeTransports extends E2eeSendTransport, E2eeMailboxTransport {}

export interface CreateVaultE2eeSenderOptions {
  readonly account: VaultAccount;
  readonly allowInsecureKeyFile: boolean;
  /** Injectable for tests; defaults to the real keyring-wrapped file vault. */
  readonly vault?: RatchetSessionVault;
  /** Injectable clock for certificate validity windows (tests only). */
  readonly nowMs?: () => number;
  /**
   * The enrolled identity and its bound transports. Absent until an enrollment flow
   * produces a messaging device — sends and mailbox polls then fail with fixed copy
   * rather than pretending (ADR 0020 §1.2).
   */
  readonly enrolled?: {
    readonly identity: LocalDeviceIdentity;
    readonly transports: E2eeTransports;
  };
  /**
   * B-107: builds the authenticated transports once an enrolled identity is known —
   * either restored from this vault at startup or produced by `enroll()`. Without it a
   * restored identity stays dormant (the pre-enrollment behavior), never half-bound.
   * Receives the open vault: the transports enforce peer-identity pinning (C1/C2)
   * through it, so a builder cannot forget to hand it over.
   */
  readonly buildTransports?: (
    identity: LocalDeviceIdentity,
    vault: RatchetSessionVault,
  ) => E2eeTransports;
}

export interface EnrollThroughVaultInput {
  /** The signed-in account's actor id (certificates are issued per actor). */
  readonly actorId: string;
  /** The enrollment flow's RPC seam (capability probe, root publish, `EnrollDevice`). */
  readonly transport: EnrollmentTransport;
}

/** ADR 0037 §2: present only when this device holds the CURRENTLY served root's private
 * key locally (an imported recovery archive) — see `rotateMessagingRoot`'s own doc. */
export interface RotatePreviousRoot {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

export interface RotateRootThroughVaultInput extends EnrollThroughVaultInput {
  readonly previousRoot?: RotatePreviousRoot;
}

export interface ApproveLinkOfferThroughVaultInput extends EnrollThroughVaultInput {
  readonly linkId: string;
}

/** A link/rotation result paired with the device id this sender is now bound to, when
 * the operation newly bound one — `undefined` when nothing changed (e.g. still pending). */
export interface LinkPollOutcome {
  readonly result: PollLinkedEnrollmentResult;
  readonly deviceId?: string;
}

export interface RotateRootOutcome {
  readonly result: RotateMessagingRootResult;
  readonly deviceId?: string;
}

export interface BackgroundPollOptions {
  /** Returns the conversation id currently open and being read live, if any. */
  readonly activeConversation?: (() => string | undefined) | undefined;
  /** Optional predicate when multiple DM surfaces (e.g. main screen + drawer) can be open. */
  readonly isConversationActive?: ((conversationId: string) => boolean) | undefined;
  /** Returns true once this background poll's session/effect has been cancelled or switched. */
  readonly stopped: () => boolean;
  /** Invoked strictly after a fresh peer chat message durably commits unread in the vault. */
  readonly onCommitted?: ((conversationId: string) => void) | undefined;
}

export interface BackgroundPollResult {
  readonly committedConversationIds: readonly string[];
  readonly error?: string | undefined;
}

export interface VaultE2eeSender {
  /** The sticky fault from opening, if any — rendered as an explicit
   * inaccessible-history banner until the viewer explicitly wipes and resets. */
  fault(): E2eeVaultFault | undefined;
  /** Whether an enrolled messaging identity is bound (gates send and mailbox polling). */
  enrolled(): boolean;
  /**
   * True when this vault holds a submitted enrollment whose device certificate has expired
   * (P2-C1). Nothing is bound in that state; `renewCertificate()` replaces the device keys
   * (history kept) when this device holds the root key, and `enroll()` runs the
   * history-keeping reset otherwise so the ordinary link flow can proceed.
   */
  certificateExpired(): boolean;
  /**
   * Renews this device's certificate when it is expired or inside the renewal window and
   * this device holds the root key (device replacement under the same root, ADR 0038).
   * `needs-relink` means a linked device that must go through the link flow instead.
   */
  renewCertificate(input: EnrollThroughVaultInput): Promise<RenewalOutcome>;
  /**
   * Sends `body` and durably records it as this device's own message (issue #332),
   * resolving the row the thread should render for it. A failed send is recorded too,
   * marked undelivered, so the viewer's text survives the failure.
   */
  send(conversationId: string, body: string): Promise<InboxMessageRow>;
  /**
   * Drains this account's encrypted mailbox (optionally only `conversationId`'s
   * envelopes) and returns render-ready rows. A conversation-scoped drain durably stores
   * the received message rows it produces (`inbound-messages.ts`, issue #352) and merges
   * them with this device's stored own messages, so both halves of a thread survive a
   * restart — no fanout ever redelivers either side. Requires an enrolled identity.
   *
   * When `reading` is false (a drain for a conversation the user is not looking at right
   * now), the count of newly drained received messages is added to the conversation's
   * durable unread store, so "messages received since I last looked" survives a reload
   * (issue #383). The open thread drains with `reading` true — those messages are being
   * read live and are not counted. The default keeps call sites that only ever drain the
   * open thread behaving as "reading".
   */
  pollMailbox(
    conversationId?: string,
    opts?: { readonly reading?: boolean },
  ): Promise<E2eeSessionRuntimePollResult>;
  /**
   * Drains non-active conversations in background (`reading: false`) mode (issue #403),
   * serialized through this sender's exclusive queue. Exits immediately as a no-op if
   * `opts.stopped()` is already true or if no enrolled identity is bound.
   */
  pollBackground(opts: BackgroundPollOptions): Promise<BackgroundPollResult>;
  /**
   * "Reset secure session" (audit P2-H1): drops this device's sessions for the conversation
   * so the next send runs a fresh handshake that the peer adopts. History is untouched.
   * Requires an enrolled identity; the screen binding for it is tracked separately.
   */
  resetSession(conversationId: string): Promise<number>;
  /** Whether `root` is an uncountersigned, strictly newer reset of this peer's pinned identity
   * (offered for explicit acceptance); false when there is no pin or nothing to accept. */
  peerResetPending(actorId: string, root: ServedIdentityRoot): Promise<boolean>;
  /**
   * Re-pins a peer whose messaging identity was reset without a countersignature (audit
   * P2-H2). Only ever called from an explicit user confirmation after comparing the new safety
   * number; `root` is exactly the root that number was computed from.
   */
  acceptPeerIdentityReset(actorId: string, root: ServedIdentityRoot): Promise<void>;
  /** This device's durable unread count for `conversationId` (issue #383); `undefined`
   * when this device has not yet set a read point here, in which case the caller falls
   * back to the server-managed `unreadCount`. Requires an open vault. */
  conversationUnread(conversationId: string): Promise<number | undefined>;
  /** Clears this device's durable unread for `conversationId` — the "marked read" side
   * of issue #383. The `0` is written to the vault, so a locally-read conversation stays
   * read across a reload even if the node's count lags. */
  clearConversationUnread(conversationId: string): Promise<void>;
  /**
   * B-107: restores a previously submitted enrollment from this vault and binds it
   * (and its transports) to the runtime. Resolves the bound identity, or `undefined`
   * when this vault holds none.
   */
  restoreEnrollment(): Promise<LocalDeviceIdentity | undefined>;
  /**
   * B-107: runs the device-enrollment flow through this sender's OWN vault — one
   * process owns the vault at a time (ADR 0020 §4) — then binds the resulting
   * identity. Idempotent: an already-submitted enrollment short-circuits.
   */
  enroll(input: EnrollThroughVaultInput): Promise<EnrollOutcome>;
  /** ADR 0037 §1 step 1: posts this device's link offer through this sender's OWN vault
   * (the offer material must survive a crash the same way enrollment material does). */
  beginLink(input: EnrollThroughVaultInput): Promise<BeginDeviceLinkOfferResult>;
  /** ADR 0037 §1 step 4: polls for the authority's approval. On `'enrolled'`, binds the
   * newly-certified identity exactly as `enroll()` does. */
  pollLink(input: EnrollThroughVaultInput): Promise<LinkPollOutcome>;
  /** ADR 0037 §2: mints and publishes the next root generation, then binds the result. */
  rotateRoot(input: RotateRootThroughVaultInput): Promise<RotateRootOutcome>;
  /** ADR 0037 §1 step 2: this account's pending link offers, authority-only. */
  listPendingLinks(input: EnrollThroughVaultInput): Promise<readonly PendingLinkOfferSummary[]>;
  /** ADR 0037 §1 step 3: signs and relays the new device's certificate after the caller
   * has already confirmed the SAS out of band. */
  approveLink(input: ApproveLinkOfferThroughVaultInput): Promise<ApproveLinkOfferResult>;
  /** Destroys local E2EE state through the live store and forgets this instance. */
  wipe(): Promise<void>;
  close(): void;
}

type E2eeSessionRuntimePollResult = Awaited<ReturnType<E2eeSessionRuntime['pollMailbox']>>;

export function createVaultE2eeSender(options: CreateVaultE2eeSenderOptions): VaultE2eeSender {
  let vault: RatchetSessionVault | undefined = options.vault;
  let owned = options.vault === undefined;
  let fault: E2eeVaultFault | undefined;
  let runtime: E2eeSessionRuntime | undefined;
  let binding: { identity: LocalDeviceIdentity; transports: E2eeTransports } | undefined =
    options.enrolled;
  // Stores this factory has already successfully opened (owned stores are opened
  // lazily below; injected stores arrive unopened and are opened here exactly once,
  // so their open-time faults surface through the same sticky-fault path).
  const openedStores = new WeakSet<object>();
  let expiredCertificate = false;
  // Serializes every vault-touching public operation on this sender so concurrent
  // thread-open unread clears, mailbox polls, sends, and lifecycle flows never race
  // on lazy open, ratchet commits, or key-record writes. Internal helpers (`ensureOpen`,
  // `ensureRuntime`, `bindSubmitted`) stay non-queued to avoid re-entrancy deadlocks.
  let operationTail: Promise<unknown> = Promise.resolve();

  function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = operationTail.then(operation, operation);
    operationTail = result.catch(() => undefined);
    return result;
  }

  function closeNow(): void {
    if (owned && vault !== undefined) vault.close();
    owned = false;
    vault = undefined;
    runtime = undefined;
    binding = undefined;
  }

  function noteFault(error: unknown): void {
    if (error instanceof VaultCorruptionError) fault = 'corrupt';
    else if (error instanceof VaultRollbackError) fault = 'rollback';
  }

  async function ensureOpen(): Promise<RatchetSessionVault> {
    if (vault !== undefined) {
      if (!openedStores.has(vault)) {
        try {
          await vault.open();
        } catch (error) {
          noteFault(error);
          throw error;
        }
        openedStores.add(vault);
      }
      return vault;
    }
    const created = await createRatchetSessionVault({
      account: options.account,
      allowInsecureKeyFile: options.allowInsecureKeyFile,
    });
    try {
      await created.open();
    } catch (error) {
      // Corruption and rollback are disclosed as inaccessible-history states — never
      // silently reset (P13-006). Everything else propagates as itself.
      noteFault(error);
      throw error;
    }
    vault = created;
    openedStores.add(created);
    return created;
  }

  async function ensureRuntime(): Promise<E2eeSessionRuntime> {
    if (binding === undefined) throw new E2eeNotEnrolledError();
    if (runtime !== undefined) return runtime;
    const store = await ensureOpen();
    runtime = new E2eeSessionRuntime({
      vault: store,
      identity: binding.identity,
      sendTransport: binding.transports,
      mailboxTransport: binding.transports,
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
    return runtime;
  }

  /** Binds a submitted enrollment record through the caller-supplied transport builder. */
  async function bindSubmitted(): Promise<LocalDeviceIdentity | undefined> {
    if (binding !== undefined) return binding.identity;
    if (options.buildTransports === undefined) return undefined;
    const store = await ensureOpen();
    const record = await loadStoredEnrollment(store, (options.nowMs ?? Date.now)());
    if (record?.submitted !== true) return undefined;
    if (isSelfCertificateExpired(record.identity, (options.nowMs ?? Date.now)())) {
      // A lapsed certificate can neither send nor be received to (P2-C1): stay unbound and
      // let the caller renew or re-link, instead of binding an identity every peer rejects.
      expiredCertificate = true;
      return undefined;
    }
    expiredCertificate = false;
    binding = {
      identity: record.identity,
      transports: options.buildTransports(record.identity, store),
    };
    runtime = undefined;
    return binding.identity;
  }

  return {
    fault: () => fault,
    enrolled: () => binding !== undefined,
    certificateExpired: () => expiredCertificate,
    renewCertificate(input): Promise<RenewalOutcome> {
      return exclusive(async () => {
        const store = await ensureOpen();
        const outcome = await renewDeviceIdentity({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
        });
        if (outcome.status === 'renewed') {
          // The old identity's ratchets are gone and the runtime is bound to the old device.
          binding = undefined;
          runtime = undefined;
          await bindSubmitted();
        }
        return outcome;
      });
    },
    restoreEnrollment(): Promise<LocalDeviceIdentity | undefined> {
      return exclusive(async () => {
        try {
          return await bindSubmitted();
        } catch (error) {
          noteFault(error);
          throw error;
        }
      });
    },
    enroll(input): Promise<EnrollOutcome> {
      return exclusive(async () => {
        const store = await ensureOpen();
        if (expiredCertificate) {
          const nowMs = options.nowMs ?? Date.now;
          // An authority device replaces its own lapsed keys; a linked one gets the
          // history-keeping reset so enrollment resumes as not-enrolled -> needs-authority.
          const renewal = await renewDeviceIdentity({
            actorId: input.actorId,
            transport: input.transport,
            vault: store,
            nowMs,
          });
          binding = undefined;
          runtime = undefined;
          if (renewal.status === 'renewed') {
            const identity = await bindSubmitted();
            if (identity !== undefined) return { status: 'already-enrolled', identity };
          } else {
            await discardExpiredIdentityKeepingHistory(store, nowMs());
            expiredCertificate = false;
          }
        }
        const outcome = await enrollThisDevice({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
        });
        if (outcome.status === 'enrolled' || outcome.status === 'already-enrolled') {
          await bindSubmitted();
        }
        return outcome;
      });
    },
    beginLink(input): Promise<BeginDeviceLinkOfferResult> {
      return exclusive(async () => {
        const store = await ensureOpen();
        return beginDeviceLinkOffer({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
        });
      });
    },
    pollLink(input): Promise<LinkPollOutcome> {
      return exclusive(async () => {
        const store = await ensureOpen();
        const result = await pollLinkedEnrollment({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
        });
        if (result !== 'enrolled') return { result };
        const identity = await bindSubmitted();
        return { result, ...(identity === undefined ? {} : { deviceId: identity.deviceId }) };
      });
    },
    rotateRoot(input): Promise<RotateRootOutcome> {
      return exclusive(async () => {
        const store = await ensureOpen();
        const result = await rotateMessagingRoot({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
          ...(input.previousRoot === undefined ? {} : { previousRoot: input.previousRoot }),
        });
        const identity = await bindSubmitted();
        return { result, ...(identity === undefined ? {} : { deviceId: identity.deviceId }) };
      });
    },
    listPendingLinks(input): Promise<readonly PendingLinkOfferSummary[]> {
      return exclusive(async () => {
        const store = await ensureOpen();
        return listLinkOffers({
          actorId: input.actorId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
        });
      });
    },
    approveLink(input): Promise<ApproveLinkOfferResult> {
      return exclusive(async () => {
        const store = await ensureOpen();
        return approveLinkOffer({
          actorId: input.actorId,
          linkId: input.linkId,
          transport: input.transport,
          vault: store,
          nowMs: options.nowMs ?? Date.now,
        });
      });
    },
    send(conversationId, body): Promise<InboxMessageRow> {
      return exclusive(async () => {
        const active = await ensureRuntime();
        const store = await ensureOpen();
        const clientMessageId = randomUUID();
        const sentAtMs = (options.nowMs ?? Date.now)();
        try {
          await active.send(conversationId, body, clientMessageId);
        } catch (error) {
          noteFault(error);
          // A device is not in its own fanout (issue #332): if this is not written the
          // viewer's own text is gone, and a failed send is exactly when losing it hurts
          // most. Best-effort — a vault that cannot be written must not mask the send
          // error that the caller has to see.
          try {
            await recordOwnMessage(store, conversationId, {
              clientMessageId,
              body,
              sentAtMs,
              deliveryState: 'failed',
            });
          } catch (writeError) {
            noteFault(writeError);
          }
          throw error;
        }
        const record = {
          clientMessageId,
          body,
          sentAtMs,
          deliveryState: 'sent',
        } as const;
        await recordOwnMessage(store, conversationId, record);
        return ownMessageRow(record);
      });
    },
    peerResetPending(actorId: string, root: ServedIdentityRoot): Promise<boolean> {
      return exclusive(async () => {
        const store = await ensureOpen();
        const pin = await loadPeerIdentityPin(store, actorId);
        return pin !== undefined && isUnverifiedReset(pin, root, (options.nowMs ?? Date.now)());
      });
    },
    acceptPeerIdentityReset(actorId: string, root: ServedIdentityRoot): Promise<void> {
      return exclusive(async () => {
        const store = await ensureOpen();
        await acceptPeerIdentityReset({
          vault: store,
          actorId,
          root,
          nowMs: (options.nowMs ?? Date.now)(),
        });
      });
    },
    resetSession(conversationId: string): Promise<number> {
      return exclusive(async () => {
        const active = await ensureRuntime();
        return active.resetSessions(conversationId);
      });
    },
    pollMailbox(
      conversationId?: string,
      opts?: { readonly reading?: boolean },
    ): Promise<E2eeSessionRuntimePollResult> {
      return exclusive(async () => {
        const active = await ensureRuntime();
        // `E2eeSessionRuntime.pollMailbox` durably commits each envelope's ratchet advance,
        // session index, received message/notice, and (when `reading === false`) unread bump
        // atomically in one vault generation BEFORE acknowledging the mailbox (issue #403).
        const result = await active.pollMailbox({
          ...(conversationId === undefined ? {} : { conversationId }),
          countUnread: opts?.reading === false,
        });
        if (conversationId === undefined) return result;
        const store = await ensureOpen();
        let own: readonly OwnMessageRecord[];
        let inboundRecords: readonly InboundMessageRecord[];
        let notices: readonly InboxRow[];
        try {
          own = await loadOwnMessages(store, conversationId);
          inboundRecords = await loadInboundMessages(store, conversationId);
          notices = await loadInboxNotices(store, conversationId);
        } catch (error) {
          noteFault(error);
          throw error;
        }
        const all: readonly InboxRow[] = [
          ...inboundRecords.map(inboundMessageRow),
          ...notices,
          ...result.rows,
        ];
        const seen = new Set<string>();
        const drained = all.filter((row) => {
          if (seen.has(row.id)) return false;
          seen.add(row.id);
          return true;
        });
        // Own messages are per-conversation, so they merge only into a thread-scoped
        // drain — an account-wide drain has no single conversation to attribute them to.
        if (own.length === 0 && drained.length === 0) return result;
        return { ...result, rows: mergeOwnMessages(own, drained) };
      });
    },
    pollBackground(opts: BackgroundPollOptions): Promise<BackgroundPollResult> {
      return exclusive(async () => {
        if (opts.stopped() || binding === undefined) {
          return { committedConversationIds: [] };
        }
        let active: E2eeSessionRuntime;
        try {
          active = await ensureRuntime();
        } catch (error) {
          noteFault(error);
          if (opts.stopped()) return { committedConversationIds: [] };
          throw error;
        }
        if (opts.stopped()) {
          return { committedConversationIds: [] };
        }
        const committed = new Set<string>();
        const result = await active.pollMailbox({
          countUnread: true,
          skip: (conversationId) =>
            conversationId === opts.activeConversation?.() ||
            opts.isConversationActive?.(conversationId) === true,
          stopped: opts.stopped,
          onCommitted: (conversationId) => {
            committed.add(conversationId);
            opts.onCommitted?.(conversationId);
          },
        });
        return {
          committedConversationIds: [...committed],
          ...(result.error === undefined ? {} : { error: result.error }),
        };
      });
    },
    conversationUnread(conversationId: string): Promise<number | undefined> {
      return exclusive(async () => loadUnread(await ensureOpen(), conversationId));
    },
    clearConversationUnread(conversationId: string): Promise<void> {
      return exclusive(async () => {
        await clearUnread(await ensureOpen(), conversationId);
      });
    },
    wipe(): Promise<void> {
      return exclusive(async () => {
        // Route the wipe through the LIVE store (audit P1-2): the same object that holds
        // the lock and the in-memory secrets performs the destruction.
        let target = vault;
        let createdHere = false;
        if (target === undefined) {
          target = await createRatchetSessionVault({
            account: options.account,
            allowInsecureKeyFile: options.allowInsecureKeyFile,
          });
          createdHere = true;
        }
        try {
          await target.wipe();
        } finally {
          if (createdHere) target.close();
        }
        closeNow();
        fault = undefined;
      });
    },
    close(): void {
      closeNow();
    },
  };
}
