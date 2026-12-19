import { create } from '@bufbuild/protobuf';
import { GetConversationResponseSchema, ListConversationsResponseSchema } from '@patches/proto/es';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../src/api/client.js';
import { CONVERSATION_SECURITY_MODE } from '../src/api/wire/enums.js';
import type { Conversation } from '../src/api/wire/types.js';
import { App } from '../src/app/App.js';
import {
  createVaultE2eeSender,
  type BackgroundPollOptions,
  type BackgroundPollResult,
  type E2eeTransports,
  type E2eeVaultFault,
  type VaultE2eeSender,
} from '../src/app/e2ee-send.js';
import type { ActiveSession } from '../src/auth/session.js';
import { MemoryCredentialStore } from '../src/auth/credential-store.js';
import { MemoryDraftStore } from '../src/compose/draft-store.js';
import { enrollThisDevice, loadStoredEnrollment } from '../src/e2ee/enrollment.js';
import type { LocalDeviceIdentity } from '../src/e2ee/local-identity.js';
import { TypedRatchetVault } from '../src/e2ee/ratchet-vault.js';
import {
  createFakeE2eeNode,
  fakeKeyring,
  fakeMessagingMailboxTransport,
  fakeMessagingSendTransport,
  fakeTransport,
  MemoryVaultFs,
  registerMessagingDevice,
  TEST_ACCOUNT,
  type FakeE2eeNode,
} from '../src/e2ee/test-support.js';
import { KeyringVaultKeyProvider } from '../src/e2ee/vault-key-providers.js';
import { FileVaultStore, MemoryVaultStore } from '../src/e2ee/vault-store.js';
import { clearListCache } from '../src/hooks/usePaginatedPosts.js';
import { MemoryPageDraftStore } from '../src/pages/draft-store.js';
import { MemoryPreferenceStore } from '../src/preferences/store.js';
import { VAULT_FAULT_COPY } from '../src/screens/MessagesScreen.js';
import { makeActor, makeConversation, makeConversationMember } from '../src/test/wire-fixtures.js';
import { MemorySavedViewsStore } from '../src/views/saved-views-store.js';
import { createFakeApi, expectFrame, flush, KEY, stripSgr, waitForFrame } from './harness.js';
import { renderInWindow } from './window.js';

const CTRL_D = '\u0004';
const CTRL_P = '\u0010';
const CTRL_R = '\u0012';
const NOW_MS = Date.UTC(2026, 7, 30);
const now = (): number => NOW_MS;
const ALICE_VAULT_PATH = '/vault/alice-journey-d.bin';

function oneLine(frame: string): string {
  return frame.replaceAll('\n', ' ').replaceAll(/ {2,}/g, ' ');
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await flush(15);
  }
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
  if (stored === undefined) throw new Error('test setup: enrollment must exist');
  registerMessagingDevice(node, stored.identity);
  return stored.identity;
}

async function loginAs(
  press: (input: string) => void,
  lastFrame: () => string | undefined,
  handle: string,
  password = 'x',
): Promise<void> {
  await expectFrame(lastFrame, 'Local');
  press('L');
  await flush();
  press(handle);
  await flush();
  press(KEY.enter);
  await flush();
  press(password);
  await flush();
  press(KEY.enter);
  await expectFrame(lastFrame, `· @${handle}`);
  await expectFrame(lastFrame, 'Home');
  await flush();
}

async function openMessages(
  press: (input: string) => void,
  lastFrame: () => string | undefined,
  expectedPeer: string,
): Promise<void> {
  press('g');
  await flush(40);
  press('d');
  await expectFrame(lastFrame, expectedPeer);
  await flush(40);
}

interface ControlledSenderHandle {
  readonly sender: VaultE2eeSender;
  readonly pollBackground: ReturnType<
    typeof vi.fn<(opts: BackgroundPollOptions) => Promise<BackgroundPollResult>>
  >;
  readonly close: ReturnType<typeof vi.fn<() => void>>;
  readonly setFault: (fault: E2eeVaultFault | undefined) => void;
}

function createControlledSender(options: {
  readonly deviceId: string;
  readonly unreadByConversation?: Map<string, number>;
  readonly pollBackgroundImpl?: (opts: BackgroundPollOptions) => Promise<BackgroundPollResult>;
}): ControlledSenderHandle {
  let currentFault: E2eeVaultFault | undefined;
  const unread = options.unreadByConversation ?? new Map<string, number>();
  const close = vi.fn<() => void>();
  const pollBackground = vi.fn<(opts: BackgroundPollOptions) => Promise<BackgroundPollResult>>(
    options.pollBackgroundImpl ?? (() => Promise.resolve({ committedConversationIds: [] })),
  );
  const unused = (): Promise<never> =>
    Promise.reject(new Error('not used in background-poll test'));

  const sender: VaultE2eeSender = {
    fault: () => currentFault,
    enrolled: () => true,
    certificateExpired: () => false,
    renewCertificate: () => Promise.resolve({ status: 'not-due' }),
    send: unused,
    pollMailbox: () => Promise.resolve({ rows: [] }),
    pollBackground,
    resetSession: () => Promise.resolve(0),
    peerResetPending: () => Promise.resolve(false),
    acceptPeerIdentityReset: () => Promise.resolve(),
    conversationUnread: (cid) => Promise.resolve(unread.get(cid)),
    clearConversationUnread: (cid) => {
      unread.set(cid, 0);
      return Promise.resolve();
    },
    restoreEnrollment: () =>
      Promise.resolve({ deviceId: options.deviceId } as unknown as LocalDeviceIdentity),
    enroll: unused,
    beginLink: unused,
    pollLink: unused,
    rotateRoot: unused,
    listPendingLinks: unused,
    approveLink: unused,
    wipe: () => Promise.resolve(),
    close,
  };

  return {
    sender,
    pollBackground,
    close,
    setFault: (fault) => {
      currentFault = fault;
    },
  };
}

describe('TUI #403 background E2EE mailbox polling & durable unread', () => {
  it('Journey D: drains away-from-thread message in background, preserves durable unread across restart over server 0, displays from vault and clears to 0 over lagging server 1, and resurfaces unread after readOverrideIds', async () => {
    const node = createFakeE2eeNode();
    const fake = createFakeApi();
    const aliceUser = fake.addUser({
      handle: 'alice',
      password: 'x',
      displayName: 'Alice',
      bio: '',
    });
    const bobUser = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
    fake.addPost(aliceUser.id, 'Alice home timeline post');

    const aliceFs = new MemoryVaultFs();
    const aliceKeyring = fakeKeyring();
    const openAliceVault = () =>
      new TypedRatchetVault(
        new FileVaultStore({
          provider: new KeyringVaultKeyProvider({
            account: TEST_ACCOUNT,
            keyring: aliceKeyring.keyring,
          }),
          account: TEST_ACCOUNT,
          path: ALICE_VAULT_PATH,
          fileOperations: aliceFs,
        }),
      );

    // Enroll Alice inside the durable vault so every restart reloads her real identity & history.
    const enrollVault = openAliceVault();
    await enrollVault.open();
    await enrollThisDevice({
      actorId: aliceUser.id,
      transport: fakeTransport({ actorId: aliceUser.id, node }),
      vault: enrollVault,
      nowMs: now,
    });
    const storedAlice = await loadStoredEnrollment(enrollVault, NOW_MS);
    enrollVault.close();
    if (storedAlice === undefined) throw new Error('test setup: alice enrollment missing');
    registerMessagingDevice(node, storedAlice.identity);

    const bobIdentity = await enrolledIdentity(node, bobUser.id);
    const bobVault = new TypedRatchetVault(new MemoryVaultStore());
    const bobSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: bobVault,
      nowMs: now,
      enrolled: {
        identity: bobIdentity,
        transports: transportsFor(node, bobIdentity, [aliceUser.id, bobUser.id]),
      },
    });

    const aliceActor = makeActor({ id: aliceUser.id, handle: 'alice', displayName: 'Alice' });
    const bobActor = makeActor({ id: bobUser.id, handle: 'bob', displayName: 'Bob' });
    let serverUnread = 0;
    const makeConv = (): Conversation =>
      makeConversation({
        id: 'conv-journey-d',
        createdBy: bobActor,
        securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
        unreadCount: serverUnread,
        members: [
          makeConversationMember({ actor: aliceActor }),
          makeConversationMember({ actor: bobActor }),
        ],
      });

    const api: PatchesApi = {
      ...fake.api,
      close: () => fake.api.close(),
      listConversations: () =>
        Promise.resolve(create(ListConversationsResponseSchema, { conversations: [makeConv()] })),
      getConversation: () =>
        Promise.resolve(create(GetConversationResponseSchema, { conversation: makeConv() })),
      markConversationRead: () =>
        Promise.resolve({ $typeName: 'patches.v1.MarkConversationReadResponse' }),
    };

    const mountAliceApp = () => {
      clearListCache();
      let liveVault: TypedRatchetVault | undefined;
      const rendered = render(
        <App
          api={api}
          credentialStore={new MemoryCredentialStore()}
          draftStore={new MemoryDraftStore()}
          env={{}}
          pageDraftStore={new MemoryPageDraftStore()}
          preferenceStore={new MemoryPreferenceStore()}
          savedViewsStore={new MemorySavedViewsStore()}
          backgroundMailPollMs={25}
          e2eeSenderFactory={() => {
            liveVault = openAliceVault();
            const inner = createVaultE2eeSender({
              account: TEST_ACCOUNT,
              allowInsecureKeyFile: false,
              vault: liveVault,
              nowMs: now,
              buildTransports: (identity) =>
                transportsFor(node, identity, [aliceUser.id, bobUser.id]),
            });
            return {
              ...inner,
              close: () => {
                inner.close();
                liveVault?.close();
              },
            };
          }}
        />,
      );
      return {
        ...rendered,
        press: (input: string) => rendered.stdin.write(input),
      };
    };

    try {
      // --- Session 1: Alice sits on Home; Bob sends while she is away ---
      const session1 = mountAliceApp();
      try {
        await loginAs(session1.press, session1.lastFrame, 'alice');
        await expectFrame(session1.lastFrame, 'Alice home timeline post');

        await bobSender.send('conv-journey-d', 'hello while alice is on home');
        expect(node.mailboxesByDevice.get(storedAlice.identity.deviceId)).toHaveLength(1);

        // Background poller drains & ACKs the mailbox while Alice stays on Home.
        await waitForCondition(
          () => (node.mailboxesByDevice.get(storedAlice.identity.deviceId)?.length ?? 0) === 0,
          'background poll to drain and ACK envelope while on Home',
        );
      } finally {
        session1.unmount();
      }

      // --- Session 2: Clean restart with server unread === 0 -> durable unread 1 survives ---
      serverUnread = 0;
      const session2 = mountAliceApp();
      try {
        await loginAs(session2.press, session2.lastFrame, 'alice');
        await openMessages(session2.press, session2.lastFrame, 'Bob (@bob)');

        const listWithUnread = await expectFrame(session2.lastFrame, '1 unread');
        expect(listWithUnread).toContain('Bob (@bob) [E2EE] · 1 unread');

        // Opening the thread renders Bob's decrypted message from the vault (zero redelivery)
        // and clears durable local unread to 0.
        session2.press(KEY.enter);
        const threadFrame = await expectFrame(session2.lastFrame, 'hello while alice is on home');
        expect(threadFrame).toContain(`@${bobUser.handle}): hello while alice is on home`);
        expect(node.mailboxesByDevice.get(storedAlice.identity.deviceId)).toEqual([]);

        // Returning to list clears badge and leaves conv-journey-d in readOverrideIds.
        session2.press(KEY.escape);
        const listAfterRead = await expectFrame(session2.lastFrame, 'Enter open');
        expect(listAfterRead).not.toContain('unread');

        // Second receive AFTER read while MessagesScreen still holds conv-journey-d in
        // readOverrideIds: background drain bumps durable unread to 1 and drops readOverrideIds!
        await bobSender.send('conv-journey-d', 'second message after read');
        const listResurfaced = await expectFrame(session2.lastFrame, '1 unread');
        expect(listResurfaced).toContain('Bob (@bob) [E2EE] · 1 unread');

        // Open again so both messages display and durable unread clears back to 0.
        session2.press(KEY.enter);
        const threadSecond = await expectFrame(session2.lastFrame, 'second message after read');
        expect(threadSecond).toContain('hello while alice is on home');
        session2.press(KEY.escape);
        await expectFrame(session2.lastFrame, 'Enter open');
      } finally {
        session2.unmount();
      }

      // --- Session 3: Clean restart with lagging server unread === 1 -> durable 0 wins ---
      serverUnread = 1;
      const session3 = mountAliceApp();
      try {
        await loginAs(session3.press, session3.lastFrame, 'alice');
        await openMessages(session3.press, session3.lastFrame, 'Bob (@bob)');
        await flush(100);
        expect(stripSgr(session3.lastFrame() ?? '')).not.toContain('unread');
      } finally {
        session3.unmount();
      }
    } finally {
      bobSender.close();
      bobVault.close();
    }
  });

  it('skips the active conversation in BOTH full-screen MessagesScreen (including under Ctrl+P overlay) and the wide DM drawer while still draining other threads', async () => {
    const node = createFakeE2eeNode();
    const fake = createFakeApi();
    const aliceUser = fake.addUser({
      handle: 'alice',
      password: 'x',
      displayName: 'Alice',
      bio: '',
    });
    const bobUser = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
    const carolUser = fake.addUser({
      handle: 'carol',
      password: 'x',
      displayName: 'Carol',
      bio: '',
    });
    fake.addPost(aliceUser.id, 'Home timeline');

    const aliceIdentity = await enrolledIdentity(node, aliceUser.id);
    const bobIdentity = await enrolledIdentity(node, bobUser.id);
    const carolIdentity = await enrolledIdentity(node, carolUser.id);

    const bobSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: new TypedRatchetVault(new MemoryVaultStore()),
      nowMs: now,
      enrolled: {
        identity: bobIdentity,
        transports: transportsFor(node, bobIdentity, [aliceUser.id, bobUser.id]),
      },
    });
    const carolSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: new TypedRatchetVault(new MemoryVaultStore()),
      nowMs: now,
      enrolled: {
        identity: carolIdentity,
        transports: transportsFor(node, carolIdentity, [aliceUser.id, carolUser.id]),
      },
    });

    const aliceActor = makeActor({ id: aliceUser.id, handle: 'alice', displayName: 'Alice' });
    const bobActor = makeActor({ id: bobUser.id, handle: 'bob', displayName: 'Bob' });
    const carolActor = makeActor({ id: carolUser.id, handle: 'carol', displayName: 'Carol' });
    const convBob = makeConversation({
      id: 'conv-bob',
      createdBy: bobActor,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 0,
      members: [
        makeConversationMember({ actor: aliceActor }),
        makeConversationMember({ actor: bobActor }),
      ],
    });
    const convCarol = makeConversation({
      id: 'conv-carol',
      createdBy: carolActor,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 0,
      members: [
        makeConversationMember({ actor: aliceActor }),
        makeConversationMember({ actor: carolActor }),
      ],
    });

    const api: PatchesApi = {
      ...fake.api,
      close: () => fake.api.close(),
      listConversations: () =>
        Promise.resolve(
          create(ListConversationsResponseSchema, { conversations: [convBob, convCarol] }),
        ),
      getConversation: ({ id }) =>
        Promise.resolve(
          create(GetConversationResponseSchema, {
            conversation: id === 'conv-carol' ? convCarol : convBob,
          }),
        ),
      markConversationRead: () =>
        Promise.resolve({ $typeName: 'patches.v1.MarkConversationReadResponse' }),
    };

    const aliceVault = new TypedRatchetVault(new MemoryVaultStore());
    const aliceSender = createVaultE2eeSender({
      account: TEST_ACCOUNT,
      allowInsecureKeyFile: false,
      vault: aliceVault,
      nowMs: now,
      enrolled: {
        identity: aliceIdentity,
        transports: transportsFor(node, aliceIdentity, [aliceUser.id, bobUser.id, carolUser.id]),
      },
    });
    const observedActiveInBg: (string | undefined)[] = [];
    const wrappedSender: VaultE2eeSender = {
      ...aliceSender,
      pollBackground: (opts) => {
        observedActiveInBg.push(opts.activeConversation?.());
        return aliceSender.pollBackground(opts);
      },
      close: () => undefined,
    };

    // 1. Full-screen MessagesScreen open on conv-bob + Ctrl+P overlay on top.
    clearListCache();
    const full = renderInWindow(
      <App
        api={api}
        credentialStore={new MemoryCredentialStore()}
        draftStore={new MemoryDraftStore()}
        env={{}}
        pageDraftStore={new MemoryPageDraftStore()}
        preferenceStore={new MemoryPreferenceStore()}
        savedViewsStore={new MemorySavedViewsStore()}
        backgroundMailPollMs={25}
        e2eeSenderFactory={() => wrappedSender}
      />,
      140,
      40,
    );
    try {
      await loginAs(full.press, full.lastFrame, 'alice');
      await openMessages(full.press, full.lastFrame, 'Bob (@bob)');

      // Open conv-bob full-screen.
      full.press(KEY.enter);
      await expectFrame(full.lastFrame, 'Draft:');

      // Open Command Palette overlay on top: conv-bob MUST stay excluded from background poll!
      full.press(CTRL_P);
      await expectFrame(full.lastFrame, 'Enter run · Tab complete');
      await flush(60);
      full.press(KEY.escape);
      await expectFrame(full.lastFrame, 'Draft:');

      observedActiveInBg.length = 0;
      await bobSender.send('conv-bob', 'live in full screen');
      await carolSender.send('conv-carol', 'background from carol');

      // Wait for background poll to drain Carol's message while skipping Bob's.
      await waitForCondition(
        async () => (await aliceSender.conversationUnread('conv-carol')) === 1,
        'background poll to commit unread for conv-carol',
      );
      expect(observedActiveInBg.every((cid) => cid === 'conv-bob')).toBe(true);
      // conv-bob stayed at durable unread 0 (cleared on open) and was never incremented by bg poll.
      expect(await aliceSender.conversationUnread('conv-bob')).toBe(0);

      // Foreground thread displays Bob's message via Ctrl+R / thread poll without duplicate.
      full.press(CTRL_R);
      const bobThreadFrame = await expectFrame(full.lastFrame, 'live in full screen');
      expect(bobThreadFrame.split('live in full screen').length - 1).toBe(1);
      expect(await aliceSender.conversationUnread('conv-bob')).toBe(0);

      // Return to Home, then open DM drawer (Ctrl+D) and open conv-bob inside the drawer!
      full.press(KEY.escape);
      await expectFrame(full.lastFrame, 'Carol (@carol) [E2EE] · 1 unread');
      full.press(KEY.escape);
      await expectFrame(full.lastFrame, 'Home timeline');

      full.press(CTRL_D);
      await expectFrame(full.lastFrame, 'Bob (@bob)');
      full.press(KEY.enter);
      await expectFrame(full.lastFrame, 'Draft:');

      observedActiveInBg.length = 0;
      await bobSender.send('conv-bob', 'live in dm drawer');
      await carolSender.send('conv-carol', 'second background from carol');

      await waitForCondition(
        async () => (await aliceSender.conversationUnread('conv-carol')) === 2,
        'background poll to commit second unread for conv-carol while conv-bob is open in drawer',
      );
      expect(observedActiveInBg.every((cid) => cid === 'conv-bob')).toBe(true);
      expect(await aliceSender.conversationUnread('conv-bob')).toBe(0);

      // Foreground drawer thread receives Bob's message in reading mode without incrementing unread.
      full.press(CTRL_R);
      const drawerBobFrame = await expectFrame(full.lastFrame, 'live in dm drawer');
      expect(drawerBobFrame.split('live in dm drawer').length - 1).toBe(1);
      expect(await aliceSender.conversationUnread('conv-bob')).toBe(0);

      // Closing the DM drawer (Esc -> Esc) releases active exclusion for conv-bob.
      full.press(KEY.escape);
      await expectFrame(full.lastFrame, 'Enter open');
      full.press(KEY.escape);
      await waitForFrame(full.lastFrame, (frame) => !frame.includes('> Messages'));

      await bobSender.send('conv-bob', 'arrived after drawer closed');
      await waitForCondition(
        async () => (await aliceSender.conversationUnread('conv-bob')) === 1,
        'background poll to drain conv-bob once DM drawer closes',
      );
    } finally {
      full.unmount();
      aliceSender.close();
      aliceVault.close();
      bobSender.close();
      carolSender.close();
    }
  });

  it('triggers an immediate single-flight background poll on Ctrl+R without stacking concurrent polls', async () => {
    clearListCache();
    const fake = createFakeApi();
    const alice = fake.addUser({ handle: 'alice', password: 'x', displayName: 'Alice', bio: '' });
    fake.addPost(alice.id, 'Home feed');

    let inFlight = 0;
    let maxConcurrent = 0;
    const resolvers: (() => void)[] = [];
    const controlled = createControlledSender({
      deviceId: 'dev-ctrl-r',
      pollBackgroundImpl: () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        return new Promise<BackgroundPollResult>((resolve) => {
          resolvers.push(() => {
            inFlight -= 1;
            resolve({ committedConversationIds: [] });
          });
        });
      },
    });

    const rendered = render(
      <App
        api={fake.api}
        credentialStore={new MemoryCredentialStore()}
        draftStore={new MemoryDraftStore()}
        env={{}}
        pageDraftStore={new MemoryPageDraftStore()}
        preferenceStore={new MemoryPreferenceStore()}
        savedViewsStore={new MemorySavedViewsStore()}
        backgroundMailPollMs={60_000}
        e2eeSenderFactory={() => controlled.sender}
      />,
    );
    try {
      await loginAs((input) => rendered.stdin.write(input), rendered.lastFrame, 'alice');
      // Initial poll starts immediately on enrollment restore.
      await waitForCondition(() => resolvers.length === 1, 'initial background poll to start');

      // Spam Ctrl+R 3 times while initial poll is in-flight: must NOT overlap!
      rendered.stdin.write(CTRL_R);
      rendered.stdin.write(CTRL_R);
      rendered.stdin.write(CTRL_R);
      await flush(60);
      expect(controlled.pollBackground).toHaveBeenCalledTimes(1);
      expect(maxConcurrent).toBe(1);

      // Finish poll #1 -> coalesced single rerun starts (poll #2, NOT #2/#3/#4).
      resolvers.shift()?.();
      await waitForCondition(() => resolvers.length === 1, 'coalesced single follow-up poll');
      expect(controlled.pollBackground).toHaveBeenCalledTimes(2);
      expect(maxConcurrent).toBe(1);

      // Finish poll #2 -> stays idle (60s timer), no extra stacked polls.
      resolvers.shift()?.();
      await flush(80);
      expect(controlled.pollBackground).toHaveBeenCalledTimes(2);

      // Pressing Ctrl+R while idle runs immediately without waiting 60s.
      rendered.stdin.write(CTRL_R);
      await waitForCondition(() => resolvers.length === 1, 'immediate idle Ctrl+R background poll');
      expect(controlled.pollBackground).toHaveBeenCalledTimes(3);
      resolvers.shift()?.();
      await flush(40);
      expect(maxConcurrent).toBe(1);
    } finally {
      while (resolvers.length > 0) resolvers.shift()?.();
      rendered.unmount();
    }
  });

  it('backs off on BOTH resolved { error } and thrown rejections, mirrors sender.fault(), and resets on success', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    clearListCache();
    const fake = createFakeApi();
    const alice = fake.addUser({ handle: 'alice', password: 'x', displayName: 'Alice', bio: '' });
    const bob = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
    fake.addPost(alice.id, 'Home feed');

    const bobActor = makeActor({ id: bob.id, handle: 'bob', displayName: 'Bob' });
    const aliceActor = makeActor({ id: alice.id, handle: 'alice', displayName: 'Alice' });
    const conv = makeConversation({
      id: 'conv-backoff',
      createdBy: bobActor,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 0,
      members: [
        makeConversationMember({ actor: aliceActor }),
        makeConversationMember({ actor: bobActor }),
      ],
    });
    const api: PatchesApi = {
      ...fake.api,
      close: () => fake.api.close(),
      listConversations: () =>
        Promise.resolve(create(ListConversationsResponseSchema, { conversations: [conv] })),
    };

    const callTimes: number[] = [];
    let attempt = 0;
    const controlled = createControlledSender({
      deviceId: 'dev-backoff',
      pollBackgroundImpl: () => {
        attempt += 1;
        callTimes.push(Date.now());
        if (attempt === 1) {
          return Promise.resolve({
            committedConversationIds: [],
            error: 'Could not fetch new encrypted messages.',
          });
        }
        if (attempt === 2) {
          controlled.setFault('corrupt');
          return Promise.reject(new Error('vault read fault'));
        }
        return Promise.resolve({ committedConversationIds: [] });
      },
    });

    const rendered = render(
      <App
        api={api}
        credentialStore={new MemoryCredentialStore()}
        draftStore={new MemoryDraftStore()}
        env={{}}
        pageDraftStore={new MemoryPageDraftStore()}
        preferenceStore={new MemoryPreferenceStore()}
        savedViewsStore={new MemorySavedViewsStore()}
        backgroundMailPollMs={40}
        e2eeSenderFactory={() => controlled.sender}
      />,
    );
    try {
      await loginAs((input) => rendered.stdin.write(input), rendered.lastFrame, 'alice');
      // Wait for 4 polls:
      // #1 (t0) fails with { error } -> delay = 80ms
      // #2 (t1) rejects + sets fault -> delay = 160ms
      // #3 (t2) succeeds -> resets delay back to 40ms
      // #4 (t3) runs ~40ms later
      await waitForCondition(() => callTimes.length >= 4, '4 backoff + recovery background polls');

      const gapAfterError = (callTimes[1] ?? 0) - (callTimes[0] ?? 0);
      const gapAfterThrow = (callTimes[2] ?? 0) - (callTimes[1] ?? 0);
      const gapAfterRecovery = (callTimes[3] ?? 0) - (callTimes[2] ?? 0);

      expect(gapAfterError).toBeGreaterThanOrEqual(55);
      expect(gapAfterThrow).toBeGreaterThan(gapAfterError);
      expect(gapAfterRecovery).toBeLessThan(gapAfterThrow);

      // Navigating to Messages displays the mirrored sticky vault fault banner.
      await openMessages((input) => rendered.stdin.write(input), rendered.lastFrame, 'Bob (@bob)');
      const faultFrame = oneLine(
        await waitForFrame(rendered.lastFrame, (frame) =>
          oneLine(frame).includes(VAULT_FAULT_COPY.corrupt),
        ),
      );
      expect(faultFrame).toContain(VAULT_FAULT_COPY.corrupt);
      expect(rejections).toEqual([]);
    } finally {
      rendered.unmount();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('fences in-flight background polls on logout and account switch without leaking faults or unhandled rejections', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    clearListCache();
    const fake = createFakeApi();
    const alice = fake.addUser({ handle: 'alice', password: 'x', displayName: 'Alice', bio: '' });
    const bob = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
    fake.addPost(alice.id, 'Alice post');
    fake.addPost(bob.id, 'Bob post');

    const bobActor = makeActor({ id: bob.id, handle: 'bob', displayName: 'Bob' });
    const aliceActor = makeActor({ id: alice.id, handle: 'alice', displayName: 'Alice' });
    const conv = makeConversation({
      id: 'conv-switch',
      createdBy: aliceActor,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 0,
      members: [
        makeConversationMember({ actor: aliceActor }),
        makeConversationMember({ actor: bobActor }),
      ],
    });
    const api: PatchesApi = {
      ...fake.api,
      close: () => fake.api.close(),
      listConversations: () =>
        Promise.resolve(create(ListConversationsResponseSchema, { conversations: [conv] })),
    };

    let alicePollOpts: BackgroundPollOptions | undefined;
    let rejectAliceInFlight: ((error: Error) => void) | undefined;
    const aliceControlled = createControlledSender({
      deviceId: 'dev-alice',
      pollBackgroundImpl: (opts) => {
        alicePollOpts = opts;
        return new Promise<BackgroundPollResult>((_resolve, reject) => {
          rejectAliceInFlight = reject;
        });
      },
    });
    const bobControlled = createControlledSender({
      deviceId: 'dev-bob',
      pollBackgroundImpl: () => Promise.resolve({ committedConversationIds: [] }),
    });

    const rendered = render(
      <App
        api={api}
        credentialStore={new MemoryCredentialStore()}
        draftStore={new MemoryDraftStore()}
        env={{}}
        pageDraftStore={new MemoryPageDraftStore()}
        preferenceStore={new MemoryPreferenceStore()}
        savedViewsStore={new MemorySavedViewsStore()}
        backgroundMailPollMs={50}
        e2eeSenderFactory={(activeSession: ActiveSession) =>
          activeSession.userId === alice.id ? aliceControlled.sender : bobControlled.sender
        }
      />,
    );
    try {
      const press = (input: string) => rendered.stdin.write(input);

      // 1. Alice signs in -> her in-flight background poll starts with stopped() === false.
      await loginAs(press, rendered.lastFrame, 'alice');
      await waitForCondition(
        () => alicePollOpts !== undefined,
        'alice in-flight background poll to start',
      );
      expect(alicePollOpts?.stopped()).toBe(false);

      // 2. Alice logs out via Accounts screen (`L` -> `x`): sender closes and stopped() flips true.
      press('L');
      await expectFrame(rendered.lastFrame, 'x log out');
      press('x');
      await expectFrame(rendered.lastFrame, 'Reading as a guest');

      expect(aliceControlled.close).toHaveBeenCalledTimes(1);
      expect(alicePollOpts?.stopped()).toBe(true);

      // 3. Bob signs in on the same App instance.
      await loginAs(press, rendered.lastFrame, 'bob');
      await waitForCondition(
        () => bobControlled.pollBackground.mock.calls.length >= 1,
        'bob background poll to start after account switch',
      );

      // 4. Stale late fault + callback + rejection from Alice's old poll MUST be ignored cleanly.
      aliceControlled.setFault('rollback');
      alicePollOpts?.onCommitted?.('conv-switch');
      rejectAliceInFlight?.(new Error('stale alice transport closed'));
      await flush(80);

      // Bob's Messages screen shows NO vault fault leaked from Alice's stale poll.
      await openMessages(press, rendered.lastFrame, 'Alice (@alice)');
      await flush(60);
      const bobFrame = oneLine(stripSgr(rendered.lastFrame() ?? ''));
      expect(bobFrame).not.toContain(VAULT_FAULT_COPY.rollback);
      expect(bobFrame).not.toContain(VAULT_FAULT_COPY.corrupt);
      expect(rejections).toEqual([]);
    } finally {
      rendered.unmount();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('keeps sessionRef torn down and leaves no VaultE2eeSender open across intermediate renders during a slow deferred logout RPC', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    clearListCache();
    const fake = createFakeApi();
    const alice = fake.addUser({ handle: 'alice', password: 'x', displayName: 'Alice', bio: '' });
    const bob = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
    fake.addPost(alice.id, 'Alice post during slow logout');

    const aliceActor = makeActor({ id: alice.id, handle: 'alice', displayName: 'Alice' });
    const bobActor = makeActor({ id: bob.id, handle: 'bob', displayName: 'Bob' });
    const conv = makeConversation({
      id: 'conv-slow-logout',
      createdBy: bobActor,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 0,
      members: [
        makeConversationMember({ actor: aliceActor }),
        makeConversationMember({ actor: bobActor }),
      ],
    });

    let logoutStarted = false;
    let resolveLogout: (() => void) | undefined;
    let unreadCountRequests = 0;
    const api: PatchesApi = {
      ...fake.api,
      close: () => fake.api.close(),
      listConversations: () =>
        Promise.resolve(create(ListConversationsResponseSchema, { conversations: [conv] })),
      getUnreadCount: (request, accessToken) => {
        unreadCountRequests += 1;
        return fake.api.getUnreadCount(request, accessToken);
      },
      logout: () => {
        logoutStarted = true;
        return new Promise((resolve) => {
          resolveLogout = () => {
            resolve({ $typeName: 'patches.v1.LogoutResponse' });
          };
        });
      },
    };

    let createdSenders = 0;
    let openSenders = 0;
    let alicePollOpts: BackgroundPollOptions | undefined;
    let resolveAliceInFlight: ((result: BackgroundPollResult) => void) | undefined;
    const aliceHandles: ControlledSenderHandle[] = [];

    const rendered = renderInWindow(
      <App
        api={api}
        credentialStore={new MemoryCredentialStore()}
        draftStore={new MemoryDraftStore()}
        env={{}}
        pageDraftStore={new MemoryPageDraftStore()}
        preferenceStore={new MemoryPreferenceStore()}
        savedViewsStore={new MemorySavedViewsStore()}
        backgroundMailPollMs={25}
        e2eeSenderFactory={() => {
          createdSenders += 1;
          openSenders += 1;
          let closed = false;
          const handle = createControlledSender({
            deviceId: `dev-slow-logout-${String(createdSenders)}`,
            pollBackgroundImpl: (opts) => {
              alicePollOpts = opts;
              return new Promise<BackgroundPollResult>((resolve) => {
                resolveAliceInFlight = resolve;
              });
            },
          });
          aliceHandles.push(handle);
          return {
            ...handle.sender,
            close: () => {
              handle.sender.close();
              if (!closed) {
                closed = true;
                openSenders -= 1;
              }
            },
          };
        }}
      />,
      140,
      40,
    );
    try {
      const { press } = rendered;

      await loginAs(press, rendered.lastFrame, 'alice');
      await waitForCondition(
        () => alicePollOpts !== undefined,
        'alice in-flight background poll to start',
      );
      expect(createdSenders).toBe(1);
      expect(openSenders).toBe(1);
      expect(alicePollOpts?.stopped()).toBe(false);

      // Start slow deferred logout from Accounts screen (`L` -> `x`).
      press('L');
      await expectFrame(rendered.lastFrame, 'x log out');
      press('x');
      await waitForCondition(() => logoutStarted, 'deferred api.logout RPC to start');

      // Teardown happened synchronously before `await sessionManager.logout()`.
      expect(openSenders).toBe(0);
      expect(alicePollOpts?.stopped()).toBe(true);

      // Force intermediate renders and attempt DM navigation while `api.logout` is still pending:
      // neither `sessionRef` nor any `VaultE2eeSender` may be restored or re-opened.
      press('P');
      press('~');
      press(CTRL_R);
      press(CTRL_D);
      press('g');
      await flush(30);
      press('d');
      await flush(60);

      expect(alicePollOpts?.stopped()).toBe(true);
      expect(createdSenders).toBe(1);
      expect(openSenders).toBe(0);

      // An in-flight background poll attempting to commit/fault/resolve during pending logout
      // must NOT update state, request unread refresh, or schedule a follow-up poll.
      const unreadCallsBeforeLateResolve = unreadCountRequests;
      aliceHandles[0]?.setFault('corrupt');
      alicePollOpts?.onCommitted?.('conv-slow-logout');
      resolveAliceInFlight?.({
        committedConversationIds: ['conv-slow-logout'],
        error: 'late error during logout',
      });
      await flush(80);

      expect(alicePollOpts?.stopped()).toBe(true);
      expect(aliceHandles[0]?.pollBackground).toHaveBeenCalledTimes(1);
      expect(unreadCountRequests).toBe(unreadCallsBeforeLateResolve);
      expect(createdSenders).toBe(1);
      expect(openSenders).toBe(0);

      // Complete the deferred `api.logout` RPC -> settles on logged-out guest root with 0 open senders.
      resolveLogout?.();
      await expectFrame(rendered.lastFrame, 'Reading as a guest');
      await flush(60);

      expect(createdSenders).toBe(1);
      expect(openSenders).toBe(0);
      expect(alicePollOpts?.stopped()).toBe(true);
      expect(rejections).toEqual([]);
    } finally {
      resolveLogout?.();
      resolveAliceInFlight?.({ committedConversationIds: [] });
      rendered.unmount();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
