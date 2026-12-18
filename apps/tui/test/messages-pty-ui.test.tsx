import { create } from '@bufbuild/protobuf';
import { GetConversationResponseSchema, ListConversationsResponseSchema } from '@patches/proto/es';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../src/api/client.js';
import { CONVERSATION_SECURITY_MODE } from '../src/api/wire/enums.js';
import type { Conversation } from '../src/api/wire/types.js';
import { App } from '../src/app/App.js';
import type { E2eeVaultFault, VaultE2eeSender } from '../src/app/e2ee-send.js';
import { MemoryCredentialStore } from '../src/auth/credential-store.js';
import { MemoryDraftStore } from '../src/compose/draft-store.js';
import {
  E2EE_RECEIVE_UNAVAILABLE_COPY,
  type InboxMessageRow,
  type PollResult,
} from '../src/e2ee/runtime.js';
import { clearListCache } from '../src/hooks/usePaginatedPosts.js';
import { MemoryPageDraftStore } from '../src/pages/draft-store.js';
import { MemoryPreferenceStore } from '../src/preferences/store.js';
import {
  MessagesScreen,
  VAULT_FAULT_COPY,
  type MessagesScreenApi,
} from '../src/screens/MessagesScreen.js';
import { makeActor, makeConversation, makeConversationMember } from '../src/test/wire-fixtures.js';
import { MemorySavedViewsStore } from '../src/views/saved-views-store.js';
import { createFakeApi, expectFrame, flush, KEY, stripSgr, waitForFrame } from './harness.js';
import { renderInWindow } from './window.js';

const CTRL_D = '\u0004';
const CTRL_P = '\u0010';
const CTRL_R = '\u0012';

/** Collapses Ink soft-wraps so assertions match long sentences reliably across terminal widths. */
function oneLine(frame: string): string {
  return frame.replaceAll('\n', ' ').replaceAll(/ {2,}/g, ' ');
}

interface SyntheticE2eeSender {
  sender: VaultE2eeSender;
  send: ReturnType<
    typeof vi.fn<(conversationId: string, body: string) => Promise<InboxMessageRow>>
  >;
  pollMailbox: ReturnType<
    typeof vi.fn<
      (conversationId?: string, opts?: { readonly reading?: boolean }) => Promise<PollResult>
    >
  >;
  clearConversationUnread: ReturnType<typeof vi.fn<(conversationId: string) => Promise<void>>>;
  setFault: (fault: E2eeVaultFault | undefined) => void;
}

function createSyntheticSender(): SyntheticE2eeSender {
  let currentFault: E2eeVaultFault | undefined;
  let sentSeq = 0;

  const send = vi.fn<(conversationId: string, body: string) => Promise<InboxMessageRow>>(
    (_conversationId, body) => {
      sentSeq += 1;
      return Promise.resolve({
        kind: 'message',
        id: `own:msg-${String(sentSeq)}`,
        senderLabel: 'you',
        body,
        sentByViewer: true,
      });
    },
  );
  const pollMailbox = vi.fn<
    (conversationId?: string, opts?: { readonly reading?: boolean }) => Promise<PollResult>
  >(() => Promise.resolve({ rows: [] }));
  const clearConversationUnread = vi.fn<(conversationId: string) => Promise<void>>(() =>
    Promise.resolve(),
  );

  const unused = (): Promise<never> => Promise.reject(new Error('not used in UI test'));

  const sender: VaultE2eeSender = {
    fault: () => currentFault,
    enrolled: () => true,
    certificateExpired: () => false,
    renewCertificate: () => Promise.resolve({ status: 'not-due' }),
    send,
    pollMailbox,
    pollBackground: () => Promise.resolve({ committedConversationIds: [] }),
    resetSession: () => Promise.resolve(0),
    peerResetPending: () => Promise.resolve(false),
    acceptPeerIdentityReset: () => Promise.resolve(),
    conversationUnread: () => Promise.resolve(undefined),
    clearConversationUnread,
    restoreEnrollment: () => Promise.resolve(undefined),
    enroll: unused,
    beginLink: unused,
    pollLink: unused,
    rotateRoot: unused,
    listPendingLinks: unused,
    approveLink: unused,
    wipe: () => Promise.resolve(),
    close: () => undefined,
  };

  return {
    sender,
    send,
    pollMailbox,
    clearConversationUnread,
    setFault: (fault) => {
      currentFault = fault;
    },
  };
}

function createSeededDmHarness(options?: {
  sender?: SyntheticE2eeSender;
  window?: { columns: number; rows: number };
}) {
  clearListCache();
  const fake = createFakeApi();
  const alice = fake.addUser({ handle: 'alice', password: 'x', displayName: 'Alice', bio: '' });
  const bob = fake.addUser({ handle: 'bob', password: 'x', displayName: 'Bob', bio: '' });
  fake.addPost(alice.id, 'Alice home post');

  const bobActor = makeActor({ id: bob.id, handle: 'bob', displayName: 'Bob' });
  const aliceActor = makeActor({ id: alice.id, handle: 'alice', displayName: 'Alice' });
  const conversation: Conversation = makeConversation({
    id: 'conv-1',
    createdBy: bobActor,
    securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
    unreadCount: 2,
    members: [
      makeConversationMember({ actor: aliceActor }),
      makeConversationMember({ actor: bobActor }),
    ],
  });

  const listConversations = vi.fn<PatchesApi['listConversations']>(() =>
    Promise.resolve(create(ListConversationsResponseSchema, { conversations: [conversation] })),
  );
  const getConversation = vi.fn<PatchesApi['getConversation']>(() =>
    Promise.resolve(create(GetConversationResponseSchema, { conversation })),
  );
  const markConversationRead = vi.fn<PatchesApi['markConversationRead']>(() =>
    Promise.resolve({ $typeName: 'patches.v1.MarkConversationReadResponse' }),
  );
  const getUnreadCount = vi.fn<PatchesApi['getUnreadCount']>((request, accessToken) =>
    fake.api.getUnreadCount(request, accessToken),
  );

  const api: PatchesApi = {
    ...fake.api,
    close: () => fake.api.close(),
    listConversations,
    getConversation,
    markConversationRead,
    getUnreadCount,
  };

  const synthetic = options?.sender ?? createSyntheticSender();
  const e2eeSenderFactory = () => synthetic.sender;

  const element = (
    <App
      api={api}
      credentialStore={new MemoryCredentialStore()}
      draftStore={new MemoryDraftStore()}
      env={{}}
      pageDraftStore={new MemoryPageDraftStore()}
      preferenceStore={new MemoryPreferenceStore()}
      savedViewsStore={new MemorySavedViewsStore()}
      e2eeSenderFactory={e2eeSenderFactory}
    />
  );

  if (options?.window !== undefined) {
    const rendered = renderInWindow(element, options.window.columns, options.window.rows);
    return {
      ...rendered,
      synthetic,
      conversation,
      listConversations,
      getConversation,
      markConversationRead,
      getUnreadCount,
    };
  }

  const rendered = render(element);
  return {
    lastFrame: rendered.lastFrame,
    press: (input: string) => rendered.stdin.write(input),
    unmount: rendered.unmount,
    synthetic,
    conversation,
    listConversations,
    getConversation,
    markConversationRead,
    getUnreadCount,
  };
}

async function loginAsAlice(
  press: (input: string) => void,
  lastFrame: () => string | undefined,
): Promise<void> {
  await expectFrame(lastFrame, 'Local');
  press('L');
  await flush();
  press('alice');
  await flush();
  press(KEY.enter);
  await flush();
  press('x');
  await flush();
  press(KEY.enter);
  await expectFrame(lastFrame, '· @alice');
  await expectFrame(lastFrame, 'Home');
  await flush();
}

async function openMessagesFullScreen(
  press: (input: string) => void,
  lastFrame: () => string | undefined,
): Promise<void> {
  press('g');
  await flush(40);
  press('d');
  await expectFrame(lastFrame, 'Bob (@bob)');
  await flush(40);
}

describe('live-PTY MessagesScreen + App UI invariants', () => {
  it('fires markConversationRead and clearConversationUnread exactly once on open even as App re-renders from onReadStateChanged', async () => {
    const harness = createSeededDmHarness();
    try {
      await loginAsAlice(harness.press, harness.lastFrame);
      await openMessagesFullScreen(harness.press, harness.lastFrame);

      expect(harness.markConversationRead).not.toHaveBeenCalled();
      expect(harness.synthetic.clearConversationUnread).not.toHaveBeenCalled();

      harness.press(KEY.enter);
      await expectFrame(harness.lastFrame, 'Draft:');
      // Wait for markConversationRead -> onReadStateChanged -> unreadNonce bump -> App re-render.
      await flush(120);

      // Trigger extra re-renders while the same thread stays open.
      harness.press('hi');
      await expectFrame(harness.lastFrame, 'Draft: hi');
      await flush(120);

      expect(harness.markConversationRead).toHaveBeenCalledTimes(1);
      expect(harness.synthetic.clearConversationUnread).toHaveBeenCalledTimes(1);
      expect(harness.synthetic.clearConversationUnread).toHaveBeenCalledWith('conv-1');
    } finally {
      harness.unmount();
    }
  });

  it('does not re-fire markConversationRead or clearConversationUnread when standalone callback props change identity', async () => {
    const peer = makeActor({ id: 'actor-bob', handle: 'bob', displayName: 'Bob' });
    const conv = makeConversation({
      id: 'conv-ref-stability',
      createdBy: peer,
      securityMode: CONVERSATION_SECURITY_MODE.E2EE_V1,
      unreadCount: 1,
      members: [makeConversationMember({ actor: peer })],
    });
    const markConversationRead = vi.fn().mockResolvedValue({});
    const api: MessagesScreenApi = {
      listConversations: vi
        .fn()
        .mockResolvedValue(create(ListConversationsResponseSchema, { conversations: [conv] })),
      getConversation: vi
        .fn()
        .mockResolvedValue(create(GetConversationResponseSchema, { conversation: conv })),
      markConversationRead,
    };
    const clearCalls: string[] = [];
    const readChangedCalls: number[] = [];

    const { lastFrame, stdin, rerender, unmount } = render(
      <MessagesScreen
        api={api}
        isActive
        clearConversationUnread={(id) => {
          clearCalls.push(id);
        }}
        onReadStateChanged={() => {
          readChangedCalls.push(1);
        }}
      />,
    );
    try {
      await expectFrame(lastFrame, '@bob');
      stdin.write(KEY.enter);
      await expectFrame(lastFrame, 'Draft:');
      await flush(60);

      // Re-render with brand-new inline closures on every render.
      for (let i = 0; i < 3; i += 1) {
        rerender(
          <MessagesScreen
            api={api}
            isActive
            clearConversationUnread={(id) => {
              clearCalls.push(id);
            }}
            onReadStateChanged={() => {
              readChangedCalls.push(i + 2);
            }}
          />,
        );
      }
      await flush(80);

      expect(markConversationRead).toHaveBeenCalledTimes(1);
      expect(clearCalls).toEqual(['conv-ref-stability']);
      expect(readChangedCalls).toEqual([1]);
    } finally {
      unmount();
    }
  });

  it('catches rejected clearConversationUnread in App with zero unhandled rejections and surfaces vault faults', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    const synthetic = createSyntheticSender();
    synthetic.clearConversationUnread.mockImplementation(() => {
      synthetic.setFault('corrupt');
      return Promise.reject(new Error('vault persistence busy'));
    });

    const harness = createSeededDmHarness({ sender: synthetic });
    try {
      await loginAsAlice(harness.press, harness.lastFrame);
      await openMessagesFullScreen(harness.press, harness.lastFrame);

      harness.press(KEY.enter);
      await expectFrame(harness.lastFrame, 'Draft:');
      const faultFrame = oneLine(
        await waitForFrame(harness.lastFrame, (frame) =>
          oneLine(frame).includes(VAULT_FAULT_COPY.corrupt),
        ),
      );
      await flush(80);

      expect(faultFrame).toContain(VAULT_FAULT_COPY.corrupt);
      expect(synthetic.clearConversationUnread).toHaveBeenCalledTimes(1);
      expect(rejections).toEqual([]);
    } finally {
      harness.unmount();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('keeps composer typing inside an open DM thread without hijacking global shell shortcuts and sends the exact text', async () => {
    const harness = createSeededDmHarness();
    try {
      await loginAsAlice(harness.press, harness.lastFrame);
      await openMessagesFullScreen(harness.press, harness.lastFrame);

      harness.press(KEY.enter);
      await expectFrame(harness.lastFrame, 'Draft:');

      // Coalesced phrase containing 'c' ("alice") plus every global single-key shell shortcut.
      harness.press('reply from alice pty');
      await expectFrame(harness.lastFrame, 'Draft: reply from alice pty');
      for (const ch of [' ', 'q', 'g', '/', '?', '!', ':', 'L', 'P', 'C', 'N', ',', '~']) {
        harness.press(ch);
      }
      // Ctrl+W must stand down while typing so the following 'x' is not eaten by pane-focus prefix.
      harness.press(KEY.ctrlW);
      harness.press('x');

      const expectedBody = 'reply from alice pty qg/?!:LPCN,~x';
      const draftFrame = await expectFrame(harness.lastFrame, `Draft: ${expectedBody}`);
      expect(draftFrame).not.toContain('New Post');
      expect(draftFrame).not.toContain('Space/PgDn page');
      expect(draftFrame).not.toContain('Enter run · Tab complete');

      harness.press(KEY.enter);
      const sentFrame = await expectFrame(harness.lastFrame, `you: ${expectedBody}`);
      expect(sentFrame).not.toContain('New Post');
      expect(harness.synthetic.send).toHaveBeenCalledTimes(1);
      expect(harness.synthetic.send).toHaveBeenCalledWith('conv-1', expectedBody);

      // Returning to the list restores normal shell keys (`?`, `g h`, etc.).
      harness.press(KEY.escape);
      await expectFrame(harness.lastFrame, 'Enter open');
      harness.press('g');
      await flush(40);
      harness.press('h');
      await expectFrame(harness.lastFrame, 'Alice home post');
    } finally {
      harness.unmount();
    }
  });

  it('preserves one-Esc navigation across full-screen thread, list, modals, and the wide DM drawer', async () => {
    // 1. Full-screen Messages + modals on top.
    const fullScreen = createSeededDmHarness();
    try {
      await loginAsAlice(fullScreen.press, fullScreen.lastFrame);
      await openMessagesFullScreen(fullScreen.press, fullScreen.lastFrame);

      fullScreen.press(KEY.enter);
      await expectFrame(fullScreen.lastFrame, 'Draft:');
      fullScreen.press('keep draft');
      await expectFrame(fullScreen.lastFrame, 'Draft: keep draft');

      // Ctrl+P opens Command Palette on top of open thread; Esc closes ONLY the palette.
      fullScreen.press(CTRL_P);
      await expectFrame(fullScreen.lastFrame, 'Enter run · Tab complete');
      fullScreen.press(KEY.escape);
      await expectFrame(fullScreen.lastFrame, 'Draft: keep draft');

      // One Esc in the thread lands on the Messages conversation list — NOT Home.
      fullScreen.press(KEY.escape);
      const listFrame = await expectFrame(fullScreen.lastFrame, 'Enter open');
      expect(listFrame).toContain('Messages');
      expect(listFrame).toContain('Bob (@bob)');
      expect(listFrame).not.toContain('Alice home post');

      // Help modal on top of Messages list closes first on Esc without popping Messages.
      fullScreen.press('?');
      await expectFrame(fullScreen.lastFrame, 'Space/PgDn page');
      fullScreen.press(KEY.escape);
      const backToListAfterHelp = await expectFrame(fullScreen.lastFrame, 'Enter open');
      expect(backToListAfterHelp).toContain('Bob (@bob)');

      // A second Esc from the list returns to Home.
      fullScreen.press(KEY.escape);
      await expectFrame(fullScreen.lastFrame, 'Alice home post');
    } finally {
      fullScreen.unmount();
    }

    // 2. Wide DM drawer (Ctrl+D): composer typing + single-Esc thread -> list -> close drawer.
    const drawer = createSeededDmHarness({ window: { columns: 140, rows: 40 } });
    try {
      await loginAsAlice(drawer.press, drawer.lastFrame);
      drawer.press(CTRL_D);
      await expectFrame(drawer.lastFrame, 'Bob (@bob)');

      drawer.press(KEY.enter);
      await expectFrame(drawer.lastFrame, 'Draft:');

      drawer.press('reply from alice pty');
      const drawerDraft = await expectFrame(drawer.lastFrame, 'Draft: reply from alice pty');
      expect(drawerDraft).not.toContain('New Post');

      // First Esc returns from drawer thread to drawer list (drawer stays open).
      drawer.press(KEY.escape);
      const drawerList = await expectFrame(drawer.lastFrame, 'Enter open');
      expect(drawerList).toContain('Bob (@bob)');

      // Second Esc closes the drawer completely.
      drawer.press(KEY.escape);
      await waitForFrame(drawer.lastFrame, (frame) => !frame.includes('> Messages'));
      expect(stripSgr(drawer.lastFrame() ?? '')).toContain('Alice home post');
    } finally {
      drawer.unmount();
    }
  });

  it('surfaces transient mailbox/persistence drain errors while preserving existing rows and clears on Ctrl+R recovery', async () => {
    const rejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    const earlierRow: InboxMessageRow = {
      kind: 'message',
      id: 'env-existing-1',
      senderLabel: '@bob',
      body: 'earlier decrypted message',
      sentByViewer: false,
    };
    const recoveredRow: InboxMessageRow = {
      kind: 'message',
      id: 'env-recovered-2',
      senderLabel: '@bob',
      body: 'fresh message after retry',
      sentByViewer: false,
    };

    const synthetic = createSyntheticSender();
    synthetic.pollMailbox
      .mockResolvedValueOnce({ rows: [earlierRow] })
      .mockResolvedValueOnce({ rows: [], error: E2EE_RECEIVE_UNAVAILABLE_COPY })
      .mockRejectedValueOnce(new Error('transient persistence failure'))
      .mockResolvedValue({ rows: [earlierRow, recoveredRow] });

    const harness = createSeededDmHarness({ sender: synthetic });
    try {
      await loginAsAlice(harness.press, harness.lastFrame);
      await openMessagesFullScreen(harness.press, harness.lastFrame);

      // Drain #1 succeeds -> existing message renders without any error banner.
      harness.press(KEY.enter);
      const initial = await expectFrame(harness.lastFrame, 'earlier decrypted message');
      expect(initial).not.toContain(E2EE_RECEIVE_UNAVAILABLE_COPY);

      // Drain #2 (triggered via Ctrl+R inside the open thread) returns `{ rows: [], error }`.
      harness.press(CTRL_R);
      const softErrorFrame = oneLine(
        await waitForFrame(harness.lastFrame, (frame) =>
          oneLine(frame).includes(E2EE_RECEIVE_UNAVAILABLE_COPY),
        ),
      );
      expect(softErrorFrame).toContain('Press Ctrl+R to retry.');
      expect(softErrorFrame).toContain('earlier decrypted message');

      // Drain #3 rejects -> App catches into fixed content-free copy with zero unhandled rejection.
      harness.press(CTRL_R);
      const rejectErrorFrame = oneLine(
        await waitForFrame(harness.lastFrame, (frame) =>
          oneLine(frame).includes(
            'Could not receive encrypted messages right now. Press Ctrl+R to retry.',
          ),
        ),
      );
      expect(rejectErrorFrame).toContain('earlier decrypted message');
      expect(rejectErrorFrame).not.toContain('transient persistence failure');

      // Drain #4 succeeds -> banner clears and both messages are rendered.
      harness.press(CTRL_R);
      const recoveredFrame = oneLine(
        await expectFrame(harness.lastFrame, 'fresh message after retry'),
      );
      expect(recoveredFrame).toContain('earlier decrypted message');
      expect(recoveredFrame).not.toContain('Could not receive encrypted messages right now.');
      expect(recoveredFrame).not.toContain(E2EE_RECEIVE_UNAVAILABLE_COPY);
      expect(rejections).toEqual([]);
    } finally {
      harness.unmount();
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });
});
