/**
 * `WebE2eeManager.setActor` concurrency tests. `useE2ee` fires `setActor` from an effect
 * with no cleanup (`use-e2ee.ts`), and React StrictMode double-invokes effects — so two
 * calls can overlap in flight. The single-owner vault invariant (`vault.ts:36-38`) means
 * the loser must never leave its own opened vault connection dangling.
 */
import 'fake-indexeddb/auto';

import { create } from '@bufbuild/protobuf';
import { E2EE_PROTOCOL } from '@patches/crypto';
import type { VerifiedCertifiedDevice, VerifiedRosterSnapshot } from '@patches/crypto';
import { ActorSchema } from '@patches/proto/es';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clearActorSession, setActorSession } from '../api/session.js';
import { approveLinkOffer, beginDeviceLinkOffer, pollLinkedEnrollment } from './device-link.js';
import { enrollThisDevice, loadStoredEnrollment } from './enrollment.js';
import type { LocalDeviceIdentity } from './local-identity.js';
import { E2eeNotEnrolledError } from './runtime.js';
import { E2eeSessionRuntime } from './runtime-session.js';
import {
  createFakeE2eeNode,
  fakeMessagingMailboxTransport,
  fakeMessagingSendTransport,
  fakeTransport,
  registerMessagingDevice,
  type FakeE2eeNode,
} from './test-support.js';
import { createWebE2eeManager, WEB_E2EE_COPY, WebE2eeUnavailableError } from './web-e2ee.js';
import {
  createRatchetSessionVault,
  IndexedDbRatchetVaultStore,
  type RatchetSessionVault,
} from './vault.js';
import type { E2eeApiSurface } from './transports.js';

/** setActor never reaches the network on this path (no stored enrollment), but the
 * manager still constructs an `E2eeApiSurface` on `new` — a minimal stub is enough. */
const fakeApi = { e2ee: {} } as unknown as E2eeApiSurface;

let counter = 0;

function freshActorId(): string {
  counter += 1;
  return `actor-${counter}`;
}

/**
 * A structurally valid `LocalDeviceIdentity` with placeholder (not cryptographically
 * meaningful) key material. `WebE2eeManager.bind`/`createWebE2eeTransports` only close
 * over the identity's shape — they never verify it — so this is enough to reach
 * `enroll`'s already-enrolled short-circuit and `send`'s availability guard, both of
 * which run before any real crypto or network call.
 */
function stubIdentity(actorId: string): LocalDeviceIdentity {
  const key32 = (): Uint8Array => new Uint8Array(32);
  const key64 = (): Uint8Array => new Uint8Array(64);
  const deviceId = `${actorId}-device`;
  // Placeholder (not cryptographically meaningful) `Verified*` shapes — real branding
  // can only be produced by `@patches/crypto`'s verifiers, but these tests never run
  // one, so a structural cast is the honest equivalent of the old plain-object fixture.
  const selfDevice = {
    actorId,
    deviceId,
    rootGeneration: 1,
    rootPublicKey: key32(),
    certificateVersion: 1,
    signingPublicKey: key32(),
    agreementPublicKey: key32(),
    supportedProtocolVersions: [E2EE_PROTOCOL],
    createdAtMs: 0,
    expiresAtMs: 1,
    certificateBytes: new Uint8Array(1),
    rootSignature: key64(),
    certificateDigest: key32(),
  } as unknown as VerifiedCertifiedDevice;
  const ownRoster = {
    actorId,
    rootGeneration: 1,
    rootPublicKey: key32(),
    sequence: 1,
    previousDigest: key32(),
    createdAtMs: 0,
    entries: [{ deviceId, certificateDigest: key32(), active: true, addedAtMs: 0 }],
    rosterBytes: new Uint8Array(1),
    rootSignature: key64(),
    rosterDigest: key32(),
    root: {
      actorId,
      generation: 1,
      publicKey: key32(),
      rootBytes: new Uint8Array(1),
      selfSignature: key64(),
      createdAtMs: 0,
    },
    devices: [selfDevice],
  } as unknown as VerifiedRosterSnapshot;
  return {
    actorId,
    deviceId,
    keys: {
      signing: { publicKey: key32(), privateKey: key32() },
      agreement: { publicKey: key32(), privateKey: key32() },
    },
    selfDevice,
    ownRoster,
    signedPreKey: {
      id: 1,
      keyPair: { publicKey: key32(), privateKey: key32() },
      createdAtMs: 0,
      expiresAtMs: 1,
    },
    ownBundle: { bundleBytes: new Uint8Array(1), deviceSignature: key64() },
    oneTimePreKeys: [],
  };
}

/** Opens a real vault for `actor` and returns it, bypassing private-field access
 * repetition. Bracket access on `manager['vault']` deliberately bypasses the field's
 * privacy (TS permits this for string-literal keys) rather than widening the field or
 * exporting the class — the alternative to testing these guards at all is not testing
 * them, since every one of them fires before any network call the public API surfaces. */
function openedVaultOf(manager: ReturnType<typeof createWebE2eeManager>): RatchetSessionVault {
  const vault = manager['vault'];
  if (vault === undefined) throw new Error('test setup: vault is not open');
  return vault;
}

function rawRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.addEventListener('success', () => resolve(request.result));
    request.addEventListener('error', () => reject(request.error ?? new Error('idb failure')));
  });
}

/** Flips a byte in the sealed document straight in IndexedDB, matching
 * `IndexedDbRatchetVaultStore`'s own database-naming rule (`vault.ts`'s
 * `databaseName`), to reproduce a corruption fault without a second exported seam. */
async function corruptSealedDocument(actorId: string): Promise<void> {
  const name = `patches-e2ee-vault/${encodeURIComponent(location.origin)}/${actorId}`;
  const db = await rawRequest(indexedDB.open(name));
  try {
    const read = db.transaction('state', 'readonly').objectStore('state');
    const blob = await rawRequest<Uint8Array>(read.get('doc') as IDBRequest<Uint8Array>);
    const tampered = blob.slice();
    const last = tampered.length - 1;
    tampered[last] = (tampered[last] ?? 0) ^ 0x01;
    const write = db.transaction('state', 'readwrite').objectStore('state');
    await rawRequest(write.put(tampered, 'doc'));
  } finally {
    db.close();
  }
}

describe('WebE2eeManager.setActor — overlapping calls', () => {
  it('closes the loser’s vault instead of leaking it, and the winner ends up usable', async () => {
    const closeSpy = vi.spyOn(IndexedDbRatchetVaultStore.prototype, 'close');
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };

    // Two calls for the same actor, fired back to back with no await in between —
    // the same shape as a StrictMode double-invoked effect or a rapid re-navigation.
    const first = manager.setActor(actor);
    const second = manager.setActor(actor);
    await Promise.all([first, second]);

    // Exactly one vault opened by these two calls was closed (the superseded one); the
    // winner's vault stays open and is the one the manager actually owns.
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });

    // The retained vault is genuinely open and usable, not a reference to a closed one.
    await expect(manager.wipe()).resolves.toBeUndefined();

    closeSpy.mockRestore();
  });

  it('the last call for a given actor always wins the final status', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    const actorA = { id: freshActorId() };
    const actorB = { id: freshActorId() };

    // Switch actors twice with no await between them; only actorB's state may end up
    // live no matter which underlying open() resolves first.
    const first = manager.setActor(actorA);
    const second = manager.setActor(actorB);
    await Promise.all([first, second]);

    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
    await expect(manager.wipe()).resolves.toBeUndefined();
  });
});

describe('WebE2eeManager — sticky fault (B-185)', () => {
  it('wipe() clears the persisted cause of an open()-time fault (B-190), so the "only exit from a sticky fault" genuinely exits it and the next setActor for the same actor succeeds clean', async () => {
    // module header: "faults (corrupt/rollback) are sticky and coarse... never a
    // silent wipe"; `wipe()`'s own doc comment: "also the only exit from a sticky
    // fault". Reproducing the exact fault vault.test.ts covers at the store layer
    // ("refuses a vanished vault when this browser committed a later generation") —
    // here through the manager, to check whether its "only exit" actually exits.
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    const anchorKey = `patches-e2ee-vault/generation/${location.origin}/${actor.id}`;
    localStorage.setItem(anchorKey, '5');

    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'fault', copy: WEB_E2EE_COPY.vaultFault });

    // Sticky under the real caller shape too: a second call for the same actor while
    // the underlying cause is unchanged never silently recovers into something else.
    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'fault', copy: WEB_E2EE_COPY.vaultFault });

    // The documented "only exit": an explicit, labeled destructive reset.
    await manager.wipe();
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });

    // This fault's `this.vault` was never assigned in the first place
    // (`createRatchetSessionVault` closes and discards the store itself before
    // rethrowing on a failed `open()`, per `vault.ts`) — `wipe()` must still reach the
    // rollback anchor this fault is keyed on directly by account key. Once cleared, the
    // very next `setActor` for this actor opens a genuinely fresh vault instead of
    // faulting again for the identical, previously-uncleared reason.
    expect(localStorage.getItem(anchorKey)).toBeNull();
    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
  });

  it('a wipe from a vault-open fault (corruption) also leaves recoverable state, and the next setActor succeeds clean', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };

    // Open once normally and commit a record so a real sealed document exists to
    // corrupt (a fresh vault never writes the `doc` key until its first commit), then
    // close it before tampering (matches `vault.test.ts`'s "fails closed when the
    // sealed document has been tampered with").
    await manager.setActor(actor);
    await openedVaultOf(manager).putOpaqueRecord('marker', new Uint8Array([1]));
    manager['release']();
    await corruptSealedDocument(actor.id);

    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'fault', copy: WEB_E2EE_COPY.vaultFault });

    await manager.wipe();
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });

    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
  });
});

describe('WebE2eeManager.enroll — guards', () => {
  it('refuses before any actor is set (signed-out, no vault)', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    await expect(manager.enroll()).rejects.toThrow(WebE2eeUnavailableError);
    await expect(manager.enroll()).rejects.toThrow(WEB_E2EE_COPY.notEnrolled);
  });

  it('refuses while a vault is still loading', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    manager['setStatus']({ kind: 'loading' });
    await expect(manager.enroll()).rejects.toThrow(WebE2eeUnavailableError);
  });

  it('refuses once enrollment is already in flight (no double submission)', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    manager['setStatus']({ kind: 'enrolling' });
    await expect(manager.enroll()).rejects.toThrow(WebE2eeUnavailableError);
  });

  it('refuses when status claims not-enrolled but no vault was ever actually opened', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    manager['setStatus']({ kind: 'not-enrolled' });
    await expect(manager.enroll()).rejects.toThrow(WEB_E2EE_COPY.notEnrolled);
  });

  it('short-circuits to already-enrolled without touching the transport once bound with an identity', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    await manager.setActor(actor);
    const vault = openedVaultOf(manager);
    const identity = stubIdentity(`${actor.id}-device-owner`);
    manager['bind'](vault, identity);
    manager['setStatus']({ kind: 'enrolled' });

    const outcome = await manager.enroll();

    expect(outcome).toEqual({ status: 'already-enrolled', identity });
  });
});

describe('WebE2eeManager.send — refuses while session setup is unavailable (B-132)', () => {
  it('refuses before enrollment, without ever constructing a runtime', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    await expect(manager.send('conversation-1', 'hello')).rejects.toThrow(E2eeNotEnrolledError);
  });

  it('no longer refuses before reaching the runtime: session setup is possible now', async () => {
    // Pre-ADR-0033 this rejected unconditionally with fixed "unavailable" copy, because no
    // browser could establish a session. That condition is gone, so `send` must actually
    // attempt the fanout — a failure here comes from the stub transport, not from a
    // pre-emptive refusal.
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    await manager.setActor(actor);
    const vault = openedVaultOf(manager);
    manager['bind'](vault, stubIdentity(`${actor.id}-device-sender`));

    await expect(manager.send('conversation-1', 'hello')).rejects.not.toThrow(
      /does not work in the web client/i,
    );
  });
});

describe('WebE2eeManager.wipe', () => {
  it('is a safe status-only reset when nothing was ever opened', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });

    await expect(manager.wipe()).resolves.toBeUndefined();

    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
  });

  it('releases the manager’s own vault reference and resets status', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    await manager.setActor(actor);
    openedVaultOf(manager);

    await manager.wipe();

    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
    expect(manager['vault']).toBeUndefined();
    expect(manager['identity']).toBeUndefined();
  });

  it('actually clears the underlying vault storage (B-190): wipe() erases the store before releasing/closing it, not after', async () => {
    // `wipe()`'s own doc comment calls this "the explicit, labeled destructive reset".
    // `IndexedDbRatchetVaultStore.wipe()` starts with `if (this.closed) return;`
    // (vault.ts), so the underlying wipe has to run on the still-open store, before it
    // is released/closed — otherwise it is a guaranteed no-op. A record written before
    // `wipe()` must not survive a reopen of the same account afterwards.
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    await manager.setActor(actor);
    const vault = openedVaultOf(manager);
    await vault.putOpaqueRecord('marker', new Uint8Array([1]));

    await manager.wipe();
    await manager.setActor(actor);
    const reopened = openedVaultOf(manager);

    expect(await reopened.getOpaqueRecord('marker')).toBeUndefined();
  });

  it('closes the vault exactly once (B-190): no leaked connection, no double-close', async () => {
    const closeSpy = vi.spyOn(IndexedDbRatchetVaultStore.prototype, 'close');
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    await manager.setActor(actor);

    await manager.wipe();

    expect(closeSpy).toHaveBeenCalledTimes(1);
    closeSpy.mockRestore();
  });

  it('a wipe from a vault-open fault (rollback) leaves clean, recoverable localStorage state and both IndexedDB and localStorage are erased for the account', async () => {
    const manager = createWebE2eeManager({ api: fakeApi });
    const actor = { id: freshActorId() };
    const anchorKey = `patches-e2ee-vault/generation/${location.origin}/${actor.id}`;
    const secretKey = `patches-e2ee-vault/secret/${location.origin}/${actor.id}`;
    localStorage.setItem(anchorKey, '3');
    localStorage.setItem(secretKey, 'not-a-real-secret-but-present');

    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'fault', copy: WEB_E2EE_COPY.vaultFault });

    await manager.wipe();

    expect(localStorage.getItem(anchorKey)).toBeNull();
    expect(localStorage.getItem(secretKey)).toBeNull();

    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
  });
});

/** Minimal in-memory `navigator.locks` shared by every manager in the test (= one browser). */
function installFakeLocks(): void {
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      request: async (
        name: string,
        options: { ifAvailable?: boolean },
        callback: (lock: object | null) => Promise<void> | undefined,
      ) => {
        if (held.has(name)) {
          if (options.ifAvailable === true) return callback(null);
          throw new Error('test fake only supports ifAvailable');
        }
        held.add(name);
        try {
          return await callback({ name });
        } finally {
          held.delete(name);
        }
      },
    },
  });
}

describe('WebE2eeManager — cross-tab vault ownership (F-H7)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('a second tab for the same account reports locked and never opens the vault', async () => {
    installFakeLocks();
    const actor = { id: freshActorId() };
    const tabA = createWebE2eeManager({ api: fakeApi });
    const tabB = createWebE2eeManager({ api: fakeApi });

    await tabA.setActor(actor);
    await tabB.setActor(actor);

    expect(tabA.getStatus().kind).toBe('not-enrolled');
    expect(tabB.getStatus()).toEqual({
      kind: 'locked',
      copy: WEB_E2EE_COPY.lockedElsewhere,
    });
    await expect(tabB.enroll()).rejects.toBeInstanceOf(WebE2eeUnavailableError);
  });

  it('StrictMode-style repeat binds in the owning tab keep the grant', async () => {
    installFakeLocks();
    const actor = { id: freshActorId() };
    const tab = createWebE2eeManager({ api: fakeApi });

    await Promise.all([tab.setActor(actor), tab.setActor(actor)]);

    expect(tab.getStatus().kind).toBe('not-enrolled');
  });

  it('releases on sign-out so another tab can take over', async () => {
    installFakeLocks();
    const actor = { id: freshActorId() };
    const tabA = createWebE2eeManager({ api: fakeApi });
    const tabB = createWebE2eeManager({ api: fakeApi });

    await tabA.setActor(actor);
    await tabA.setActor(null);
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the lock callback settle
    await tabB.setActor(actor);

    expect(tabB.getStatus().kind).toBe('not-enrolled');
  });
});

describe('WebE2eeManager — expired device certificate (P2-C1)', () => {
  const DAY = 24 * 60 * 60 * 1_000;

  /** Seeds a real IndexedDB vault with an enrollment made `ageMs` ago, then closes it. */
  async function seedEnrolledVault(
    actorId: string,
    options: { readonly linked: boolean; readonly ageMs: number },
  ): Promise<void> {
    const { enrollThisDevice } = await import('./enrollment.js');
    const { beginDeviceLinkOffer, approveLinkOffer, pollLinkedEnrollment } =
      await import('./device-link.js');
    const { createFakeE2eeNode, fakeTransport, memoryVault } = await import('./test-support.js');
    const { createRatchetSessionVault } = await import('./vault.js');
    const enrolledAt = Date.now() - options.ageMs;
    const now = () => enrolledAt;
    const node = createFakeE2eeNode();
    const account = { origin: location.origin, actorId };
    const authorityTransport = fakeTransport({ actorId, node });
    const authorityVault = options.linked
      ? memoryVault()
      : await createRatchetSessionVault({ account });
    await enrollThisDevice({
      actorId,
      transport: authorityTransport,
      vault: authorityVault,
      nowMs: now,
    });
    let target = authorityVault;
    if (options.linked) {
      target = await createRatchetSessionVault({ account });
      const linkedTransport = fakeTransport({ actorId, node });
      const begin = await beginDeviceLinkOffer({
        actorId,
        transport: linkedTransport,
        vault: target,
        nowMs: now,
      });
      await approveLinkOffer({
        actorId,
        linkId: begin.linkId,
        transport: authorityTransport,
        vault: authorityVault,
        nowMs: now,
      });
      await pollLinkedEnrollment({
        actorId,
        transport: linkedTransport,
        vault: target,
        nowMs: now,
      });
    }
    await target.putOpaqueRecord('\0history-fixture', new Uint8Array([4, 2]));
    await target.putOpaqueRecord('conversation:peer:device', new Uint8Array([1]));
    target.close();
  }

  it('an expired authority device that cannot reach the node lands in renewal-required, not fault or not-enrolled', async () => {
    const actor = { id: freshActorId() };
    await seedEnrolledVault(actor.id, { linked: false, ageMs: 40 * DAY });
    const manager = createWebE2eeManager({ api: fakeApi });
    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({
      kind: 'renewal-required',
      copy: WEB_E2EE_COPY.certificateExpired,
      canRenew: true,
    });
    // No send path is bound to the lapsed identity.
    await expect(manager.send('c', 'hi')).rejects.toThrow(E2eeNotEnrolledError);
    // Nothing was wiped.
    expect(await openedVaultOf(manager).getOpaqueRecord('\0history-fixture')).toEqual(
      new Uint8Array([4, 2]),
    );
  });

  it('an expired linked device offers a history-keeping reset that returns it to not-enrolled', async () => {
    const actor = { id: freshActorId() };
    await seedEnrolledVault(actor.id, { linked: true, ageMs: 40 * DAY });
    const manager = createWebE2eeManager({ api: fakeApi });
    await manager.setActor(actor);
    expect(manager.getStatus()).toMatchObject({ kind: 'renewal-required', canRenew: false });

    await manager.renewExpiredDevice();
    expect(manager.getStatus()).toEqual({ kind: 'not-enrolled' });
    const vault = openedVaultOf(manager);
    expect(await vault.getOpaqueRecord('\0history-fixture')).toEqual(new Uint8Array([4, 2]));
    expect(await vault.getOpaqueRecord('conversation:peer:device')).toBeUndefined();
  });

  it('a live device is unaffected', async () => {
    const actor = { id: freshActorId() };
    await seedEnrolledVault(actor.id, { linked: false, ageMs: DAY });
    const manager = createWebE2eeManager({ api: fakeApi });
    await manager.setActor(actor);
    expect(manager.getStatus()).toEqual({ kind: 'enrolled' });
  });
});

/** Exposes a `FakeE2eeNode` through the Connect `E2eeApiSurface` `WebE2eeManager` consumes. */
function apiForFakeNode(node: FakeE2eeNode): E2eeApiSurface {
  return {
    e2ee: {
      getIdentityRoot: ({ actorId }: { actorId: string }) =>
        Promise.resolve({ identityRoot: node.rootByActor.get(actorId) }),
      getDeviceRoster: ({ actorId }: { actorId: string }) => {
        const served = node.rosterByActor.get(actorId);
        return Promise.resolve({
          roster: served?.roster,
          certificates: served?.certificates ?? [],
        });
      },
      listMailboxEnvelopes: async ({
        deviceId,
        cursor,
        conversationId,
      }: {
        deviceId: string;
        cursor: string;
        limit: number;
        conversationId: string;
      }) => {
        const transport = fakeMessagingMailboxTransport({ node, deviceId });
        const page = await transport.listMailboxPage(
          cursor,
          conversationId === '' ? undefined : conversationId,
        );
        return {
          envelopes: page.envelopes,
          page: { nextCursor: page.nextCursor },
        };
      },
      acknowledgeEnvelopes: async ({
        deviceId,
        envelopeIds,
      }: {
        deviceId: string;
        envelopeIds: readonly string[];
      }) => {
        const transport = fakeMessagingMailboxTransport({ node, deviceId });
        await transport.acknowledge(envelopeIds);
        return {};
      },
    },
  } as unknown as E2eeApiSurface;
}

describe('WebE2eeManager — two-device own-device echo & background unread durability', () => {
  afterEach(() => {
    clearActorSession();
  });

  it('persists own-device echoes drained in background across reload without incrementing unread, and keeps peer unread accurate through confirmRead', async () => {
    const now = (): number => Date.now();
    const node = createFakeE2eeNode();
    const actorA = freshActorId();
    const actorB = freshActorId();
    const conv = 'conv-two-device-bg-unread';

    // 1. Enroll Device 1 (A1) and Peer B (B1), then link Device 2 (A2) into the browser origin vault.
    const transportA1 = fakeTransport({ actorId: actorA, node });
    const vaultA1 = await createRatchetSessionVault({
      account: { origin: 'https://device-1.example', actorId: actorA },
    });
    await enrollThisDevice({ actorId: actorA, transport: transportA1, vault: vaultA1, nowMs: now });
    const storedA1Initial = await loadStoredEnrollment(vaultA1, now());
    if (storedA1Initial === undefined) throw new Error('test setup: A1 must be enrolled');
    registerMessagingDevice(node, storedA1Initial.identity);

    const transportB1 = fakeTransport({ actorId: actorB, node });
    const vaultB1 = await createRatchetSessionVault({
      account: { origin: 'https://peer-b.example', actorId: actorB },
    });
    await enrollThisDevice({ actorId: actorB, transport: transportB1, vault: vaultB1, nowMs: now });
    const storedB1 = await loadStoredEnrollment(vaultB1, now());
    if (storedB1 === undefined) throw new Error('test setup: B1 must be enrolled');
    registerMessagingDevice(node, storedB1.identity);

    const transportA2 = fakeTransport({ actorId: actorA, node });
    const vaultA2Setup = await createRatchetSessionVault({
      account: { origin: location.origin, actorId: actorA },
    });
    const begin = await beginDeviceLinkOffer({
      actorId: actorA,
      transport: transportA2,
      vault: vaultA2Setup,
      nowMs: now,
    });
    await approveLinkOffer({
      actorId: actorA,
      linkId: begin.linkId,
      transport: transportA1,
      vault: vaultA1,
      nowMs: now,
    });
    expect(
      await pollLinkedEnrollment({
        actorId: actorA,
        transport: transportA2,
        vault: vaultA2Setup,
        nowMs: now,
      }),
    ).toBe('enrolled');
    const storedA2 = await loadStoredEnrollment(vaultA2Setup, now());
    if (storedA2 === undefined) throw new Error('test setup: A2 must be enrolled');
    registerMessagingDevice(node, storedA2.identity);
    vaultA2Setup.close();

    const storedA1 = await loadStoredEnrollment(vaultA1, now());
    if (storedA1 === undefined) throw new Error('test setup: A1 must remain enrolled');

    const runtimeA1 = new E2eeSessionRuntime({
      vault: vaultA1,
      identity: storedA1.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: actorA,
        deviceId: storedA1.identity.deviceId,
        participantActorIds: [actorA, actorB],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedA1.identity.deviceId,
        nowMs: now,
      }),
      transport: transportA1,
      refreshIntervalMs: 0,
      nowMs: now,
    });
    const runtimeB1 = new E2eeSessionRuntime({
      vault: vaultB1,
      identity: storedB1.identity,
      sendTransport: fakeMessagingSendTransport({
        node,
        actorId: actorB,
        deviceId: storedB1.identity.deviceId,
        participantActorIds: [actorA, actorB],
        nowMs: now,
      }),
      mailboxTransport: fakeMessagingMailboxTransport({
        node,
        deviceId: storedB1.identity.deviceId,
        nowMs: now,
      }),
      transport: transportB1,
      refreshIntervalMs: 0,
      nowMs: now,
    });

    const nodeApi = apiForFakeNode(node);
    setActorSession(create(ActorSchema, { id: actorA }));

    try {
      // 2. Device 1 sends to Peer B; Device 2 drains in background outside any open thread.
      await runtimeA1.send(conv, 'hello from device 1', 'req-a1-1');
      expect(node.mailboxesByDevice.get(storedA2.identity.deviceId) ?? []).toHaveLength(1);

      const manager1 = createWebE2eeManager({ api: nodeApi });
      await manager1.setActor({ id: actorA });
      expect(manager1.getStatus()).toEqual({ kind: 'enrolled' });
      const unreadListener1 = vi.fn();
      manager1.subscribeUnread(unreadListener1);

      await manager1.pollBackground(
        actorA,
        () => undefined,
        () => false,
      );
      // Mailbox is drained and ACKed, yet own-device echo never increments unread or notifies.
      expect(node.mailboxesByDevice.get(storedA2.identity.deviceId) ?? []).toHaveLength(0);
      expect(await manager1.getUnreadCount(conv)).toBeUndefined();
      expect(unreadListener1).not.toHaveBeenCalled();

      // Reload (close vault and open a fresh WebE2eeManager instance).
      await manager1.setActor(null);
      const manager2 = createWebE2eeManager({ api: nodeApi });
      await manager2.setActor({ id: actorA });
      expect(manager2.getStatus()).toEqual({ kind: 'enrolled' });
      expect(await manager2.getUnreadCount(conv)).toBeUndefined();

      const firstOpen = await manager2.poll(conv, actorA, () => false);
      expect(firstOpen.failed).toBe(false);
      expect(firstOpen.rows).toEqual([
        expect.objectContaining({
          kind: 'message',
          senderLabel: 'you',
          body: 'hello from device 1',
          sentByViewer: true,
        }),
      ]);
      expect(await manager2.getUnreadCount(conv)).toBeUndefined();

      // 3. Peer B replies; Device 2 drains in background and reloads -> unread === 1.
      const peerDrain = await runtimeB1.pollMailbox({ conversationId: conv });
      expect(peerDrain.error).toBeUndefined();
      await runtimeB1.send(conv, 'reply from peer B', 'req-b1-1');

      const unreadListener2 = vi.fn();
      manager2.subscribeUnread(unreadListener2);
      await manager2.pollBackground(
        actorA,
        () => undefined,
        () => false,
      );
      expect(unreadListener2).toHaveBeenCalledTimes(1);
      expect(await manager2.getUnreadCount(conv)).toBe(1);

      await manager2.setActor(null);
      const manager3 = createWebE2eeManager({ api: nodeApi });
      await manager3.setActor({ id: actorA });
      expect(await manager3.getUnreadCount(conv)).toBe(1);

      const secondOpen = await manager3.poll(conv, actorA, () => false);
      expect(secondOpen.failed).toBe(false);
      expect(secondOpen.rows).toEqual([
        expect.objectContaining({
          kind: 'message',
          senderLabel: 'you',
          body: 'hello from device 1',
          sentByViewer: true,
        }),
        expect.objectContaining({
          kind: 'message',
          senderLabel: `@${actorB}`,
          body: 'reply from peer B',
          sentByViewer: false,
        }),
      ]);

      // An own-device echo arriving between poll() and confirmRead() must NOT stall clearing unread.
      await runtimeA1.send(conv, 'follow-up from device 1', 'req-a1-2');
      const unreadListener3 = vi.fn();
      manager3.subscribeUnread(unreadListener3);
      await manager3.pollBackground(
        actorA,
        () => undefined,
        () => false,
      );
      expect(unreadListener3).not.toHaveBeenCalled();
      expect(await manager3.getUnreadCount(conv)).toBe(1);

      await secondOpen.confirmRead(() => true);
      expect(await manager3.getUnreadCount(conv)).toBe(0);
      expect(unreadListener3).toHaveBeenCalledTimes(1);

      // Reload confirms 0 unread and all three messages are durable.
      await manager3.setActor(null);
      const manager4 = createWebE2eeManager({ api: nodeApi });
      await manager4.setActor({ id: actorA });
      expect(await manager4.getUnreadCount(conv)).toBe(0);

      // 4. Conversely, a newer peer message arriving between poll() and confirmRead() retains unread.
      await runtimeB1.send(conv, 'second reply from peer B', 'req-b1-2');
      await manager4.pollBackground(
        actorA,
        () => undefined,
        () => false,
      );
      expect(await manager4.getUnreadCount(conv)).toBe(1);

      const thirdOpen = await manager4.poll(conv, actorA, () => false);
      expect(thirdOpen.rows.map((row) => (row.kind === 'message' ? row.body : ''))).toEqual([
        'hello from device 1',
        'reply from peer B',
        'follow-up from device 1',
        'second reply from peer B',
      ]);

      await runtimeB1.send(conv, 'third reply from peer B', 'req-b1-3');
      await manager4.pollBackground(
        actorA,
        () => undefined,
        () => false,
      );
      expect(await manager4.getUnreadCount(conv)).toBe(2);

      // Stale watermark: confirmRead retains unread because a newer peer message is unrendered.
      await thirdOpen.confirmRead(() => true);
      expect(await manager4.getUnreadCount(conv)).toBe(2);

      // Rendering the newer peer message then confirms read cleanly to 0.
      const fourthOpen = await manager4.poll(conv, actorA, () => false);
      expect(fourthOpen.rows.map((row) => (row.kind === 'message' ? row.body : ''))).toEqual([
        'hello from device 1',
        'reply from peer B',
        'follow-up from device 1',
        'second reply from peer B',
        'third reply from peer B',
      ]);
      await fourthOpen.confirmRead(() => true);
      expect(await manager4.getUnreadCount(conv)).toBe(0);

      await manager4.setActor(null);
    } finally {
      vaultA1.close();
      vaultB1.close();
    }
  });
});
