import { expect, test, type Browser, type Page, type TestInfo } from '@playwright/test';

import type { api as browserApi } from '../src/api/client.js';
import type { webE2ee as browserWebE2ee } from '../src/e2ee/web-e2ee.js';

import { assertManagedWebBase } from './safety.js';

const markReadRpc = '**/api/patches.v1.DirectMessageService/MarkConversationRead';
const getConversationRpc = '**/api/patches.v1.DirectMessageService/GetConversation';
const listConversationsRpc = '**/api/patches.v1.DirectMessageService/ListConversations';

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

interface LabAccount {
  readonly page: Page;
  readonly handle: string;
  readonly close: () => Promise<void>;
}

async function saveJourneyScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: 'image/png' });
}

/** Registers a fresh lab account in its own browser context and enrolls it as a messaging
 * device. Every account here is brand new, so the first device on the account always
 * bootstraps straight to `enrolled` — `needs-authority` has no other device to defer to. */
async function registerAndEnroll(browser: Browser, label: string): Promise<LabAccount> {
  const suffix = uniqueSuffix();
  const handle = `dm_${label}_${suffix}`.slice(0, 30);
  const password = `Patches-e2e-${suffix}-password`;
  const context = await browser.newContext();
  const page = await context.newPage();

  await page.goto('/register');
  await page.getByLabel('Invite code').fill('local-lab-no-invite');
  await page.getByLabel('Handle').fill(handle);
  await page.getByLabel('Display name').fill(`DM ${label} ${suffix}`);
  await page.getByLabel('Email').fill(`${handle}@patches.invalid`);
  await page.getByLabel('Password').fill(password);
  await page.getByLabel('I have read the privacy notice').check();
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page).toHaveURL(/\/$/);

  await page.goto('/messages');
  await expect(page.getByRole('heading', { name: 'Messages' })).toBeVisible();
  await page.getByRole('button', { name: 'Enroll this browser as a messaging device' }).click();
  await expect(page.getByRole('button', { name: 'New direct message' })).toBeVisible({
    timeout: 15_000,
  });

  return { page, handle, close: () => context.close() };
}

/** §183.2: a conversation may only be opened between mutual follows. Both directions have to
 * be established before either side can start one, so this is setup, not part of the flow
 * under test. */
async function followEachOther(a: LabAccount, b: LabAccount): Promise<void> {
  for (const [viewer, target] of [
    [a, b],
    [b, a],
  ] as const) {
    await viewer.page.goto(`/@${target.handle}`);
    const follow = viewer.page.getByRole('button', { name: 'Follow', exact: true });
    await expect(follow).toBeVisible();
    await follow.click();
    await expect(viewer.page.getByRole('button', { name: 'Following', exact: true })).toBeVisible();
  }
}

/**
 * Owner-reported P0 (issues #320/#323): with both accounts enrolled, starting a conversation
 * failed with a blind "The conversation could not be started." and the profile "Message"
 * button was a stub that never called anything. This proves the whole round trip: the profile
 * button opens the real compose flow, the first message lands, the recipient polls it up, and
 * a reply travels back.
 */
test('two enrolled accounts exchange messages and keep read state across a failed sync', async ({
  browser,
  baseURL,
}, testInfo) => {
  assertManagedWebBase(baseURL);
  test.setTimeout(90_000);

  const alice = await registerAndEnroll(browser, 'a');
  const bob = await registerAndEnroll(browser, 'b');
  await followEachOther(alice, bob);

  // --- Alice starts the conversation from Bob's profile (#323). ---
  await alice.page.goto(`/@${bob.handle}`);
  await alice.page.getByRole('button', { name: `Send message to @${bob.handle}` }).click();
  await expect(alice.page).toHaveURL(new RegExp(`/messages\\?to=${bob.handle}$`));
  await expect(alice.page.getByRole('heading', { name: `Message @${bob.handle}` })).toBeVisible();
  await saveJourneyScreenshot(alice.page, testInfo, 'a-compose-from-profile');

  const firstMessage = 'first message from the web client';
  await alice.page.getByRole('textbox', { name: 'Message body' }).fill(firstMessage);
  await alice.page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(alice.page).toHaveURL(/\/messages\/[0-9a-f-]{36}$/, { timeout: 30_000 });
  // A device is not in its own fanout, so nothing will ever redeliver this message to the
  // person who wrote it — but the thread must still show it, rather than claiming it holds
  // nothing.
  await expect(alice.page.getByText(firstMessage)).toBeVisible();
  await saveJourneyScreenshot(alice.page, testInfo, 'a-sent');

  // Issue #332: the echo above used to be in-memory only, so a reload emptied the sender's
  // half of her own thread. It now comes back out of this browser's vault.
  await alice.page.reload();
  await expect(alice.page.getByText(firstMessage)).toBeVisible({ timeout: 30_000 });
  await saveJourneyScreenshot(alice.page, testInfo, 'a-sent-after-reload');

  // --- Bob polls it up and replies. ---
  await bob.page.goto('/messages');
  const conversationRow = bob.page.getByRole('link', { name: new RegExp(`@${alice.handle}`) });
  const badge = conversationRow.getByRole('status', { name: /^\d+ unread$/ });
  const divider = bob.page.getByRole('separator', { name: 'Unread messages' });
  await expect(conversationRow).toBeVisible({ timeout: 60_000 });
  await expect(badge).toBeVisible();
  await expect(badge).toHaveAccessibleName('1 unread');

  // Interrupt only the read-state update. The lab still serves the actual conversation, including
  // its stale unread count, and the mailbox still delivers the real encrypted envelope.
  await bob.page.route(markReadRpc, (route) => route.abort('connectionreset'));
  const failedMarkRead = bob.page.waitForEvent('requestfailed', {
    predicate: (request) =>
      request.url().endsWith('/patches.v1.DirectMessageService/MarkConversationRead'),
    timeout: 15_000,
  });
  await conversationRow.click();
  await failedMarkRead;
  await expect(bob.page.getByText(firstMessage)).toBeVisible({ timeout: 60_000 });
  await saveJourneyScreenshot(bob.page, testInfo, 'b-received');

  // Load the list in a fresh document. Its only reason to hide the server's badge is the
  // persisted zero in this browser's vault.
  const [staleList] = await Promise.all([
    bob.page.waitForResponse(listConversationsRpc, { timeout: 15_000 }),
    bob.page.goto('/messages'),
  ]);
  expect(staleList.ok()).toBe(true);
  expect(await staleList.json()).toMatchObject({ conversations: [{ unreadCount: 1 }] });
  await expect(conversationRow).toBeVisible();
  await expect(badge).toHaveCount(0);
  await conversationRow.click();
  await expect(bob.page).toHaveURL(/\/messages\/[0-9a-f-]{36}$/);
  await expect(bob.page.getByText(firstMessage)).toBeVisible();

  // Issue #352: the received half used to be in-memory only (the mailbox acknowledges each
  // drain), so a reload emptied Bob's thread of the message Alice sent. It now comes back out
  // of this browser's vault, along with its locally read state (#404).
  const [staleThread] = await Promise.all([
    bob.page.waitForResponse(getConversationRpc, { timeout: 15_000 }),
    bob.page.reload(),
  ]);
  expect(staleThread.ok()).toBe(true);
  expect(await staleThread.json()).toMatchObject({ conversation: { unreadCount: 1 } });
  await expect(bob.page.getByText(firstMessage)).toBeVisible({ timeout: 30_000 });
  await expect(divider).toHaveCount(0);
  await saveJourneyScreenshot(bob.page, testInfo, 'b-received-after-reload');

  // Restore the request path and reopen the conversation. The real node now catches up.
  await bob.page.unroute(markReadRpc);
  await bob.page.goto('/messages');
  const [markRead] = await Promise.all([
    bob.page.waitForResponse(markReadRpc, { timeout: 15_000 }),
    conversationRow.click(),
  ]);
  expect(markRead.ok()).toBe(true);
  const [syncedList] = await Promise.all([
    bob.page.waitForResponse(listConversationsRpc, { timeout: 15_000 }),
    bob.page.goto('/messages'),
  ]);
  expect(syncedList.ok()).toBe(true);
  const list = (await syncedList.json()) as { conversations: { unreadCount?: number }[] };
  expect(list.conversations).toHaveLength(1);
  expect(list.conversations[0]?.unreadCount ?? 0).toBe(0);
  await conversationRow.click();

  const reply = 'reply from the other browser';
  await bob.page.getByRole('textbox', { name: 'Message body' }).fill(reply);
  await bob.page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(bob.page.getByText(reply)).toBeVisible();

  // --- Alice sees the reply. ---
  await expect(alice.page.getByText(reply)).toBeVisible({ timeout: 60_000 });
  await saveJourneyScreenshot(alice.page, testInfo, 'a-received-reply');

  // Issue #352 (received side, other direction): Alice's copy of the reply must also survive
  // a reload out of her vault.
  await alice.page.reload();
  await expect(alice.page.getByText(reply)).toBeVisible({ timeout: 30_000 });
  await saveJourneyScreenshot(alice.page, testInfo, 'a-received-reply-after-reload');

  await bob.close();
  await alice.close();
});

/**
 * The other half of #320: the node answers every unavailable-recipient case with one uniform
 * `not_found` (spec §62), so a client that only reports "the conversation could not be
 * started" leaves the person with nothing to act on. Two accounts that are not mutual follows
 * (§183.2) must be told which fact is in the way, before they spend a message finding out.
 */
test('a recipient who is not a mutual follow is explained, not silently refused', async ({
  browser,
  baseURL,
}: {
  browser: Browser;
  baseURL: string | undefined;
}, testInfo) => {
  assertManagedWebBase(baseURL);

  const alice = await registerAndEnroll(browser, 'x');
  const stranger = await registerAndEnroll(browser, 'y');

  await alice.page.goto(`/@${stranger.handle}`);
  await alice.page.getByRole('button', { name: `Send message to @${stranger.handle}` }).click();
  await expect(
    alice.page.getByRole('heading', { name: `Message @${stranger.handle}` }),
  ).toBeVisible();

  await expect(alice.page.getByText(`@${stranger.handle} has to follow you back`)).toBeVisible({
    timeout: 15_000,
  });
  await expect(alice.page.getByRole('textbox', { name: 'Message body' })).toBeDisabled();
  await expect(alice.page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
  await saveJourneyScreenshot(alice.page, testInfo, 'x-not-mutual');

  await stranger.close();
  await alice.close();
});

test('receives unread encrypted messages outside the thread and keeps the count after reload', async ({
  browser,
  baseURL,
}) => {
  assertManagedWebBase(baseURL);
  test.setTimeout(90_000);
  const sender = await registerAndEnroll(browser, 'sender');
  try {
    const recipient = await registerAndEnroll(browser, 'recv');
    try {
      await followEachOther(sender, recipient);
      await sender.page.goto('/messages?to=' + recipient.handle);
      const compose = sender.page.getByRole('textbox', { name: 'Message body' });
      const send = sender.page.getByRole('button', { name: 'Send', exact: true });
      const initial = 'message read before going offline';
      await compose.fill(initial);
      await send.click();
      await expect(sender.page).toHaveURL(/\/messages\/[0-9a-f-]{36}$/, { timeout: 30_000 });
      await expect(sender.page.getByText(initial)).toBeVisible();

      await recipient.page.goto('/messages');
      const thread = recipient.page.getByRole('link', { name: new RegExp(`@${sender.handle}`) });
      const badge = thread.getByRole('status', { name: /^\d+ unread$/ });
      const [readResponse] = await Promise.all([
        recipient.page.waitForResponse(markReadRpc, { timeout: 15_000 }),
        thread.click(),
      ]);
      expect(readResponse.ok()).toBe(true);
      await expect(recipient.page.getByText(initial)).toBeVisible({ timeout: 30_000 });

      await recipient.page
        .getByRole('navigation', { name: 'Primary' })
        .getByRole('link', { name: 'Home', exact: true })
        .click();
      await expect(recipient.page).toHaveURL(/\/$/);
      const context = recipient.page.context();
      await context.setOffline(true);
      await expect.poll(() => recipient.page.evaluate(() => navigator.onLine)).toBe(false);

      const unreadMessage = 'encrypted message received while home';
      await compose.fill(unreadMessage);
      await send.click();
      await expect(sender.page.getByText(unreadMessage)).toBeVisible();
      await expect(recipient.page).toHaveURL(/\/$/);

      const acknowledged = recipient.page.waitForResponse(
        '**/api/patches.v1.E2eeService/AcknowledgeEnvelopes',
        { timeout: 30_000 },
      );
      await context.setOffline(false);
      const ack = await acknowledged;
      expect(ack.ok()).toBe(true);
      expect(await ack.json()).toMatchObject({ acknowledgedCount: 1 });
      await expect(recipient.page).toHaveURL(/\/$/);

      // Move only server-side read state. The actual browser never entered the thread, and its
      // acknowledged background receive has already committed its own unread count to the vault.
      const conversationId = new URL(sender.page.url()).pathname.slice('/messages/'.length);
      const [markRead] = await Promise.all([
        recipient.page.waitForResponse(markReadRpc, { timeout: 15_000 }),
        recipient.page.evaluate(
          async ({ clientModule, id }) => {
            const { api } = (await import(clientModule)) as { api: typeof browserApi };
            await api.messages.markConversationRead({ conversationId: id, throughMessageId: '' });
          },
          { clientModule: '/src/api/client.ts', id: conversationId },
        ),
      ]);
      expect(markRead.ok()).toBe(true);

      await recipient.page.reload();
      const [listResponse] = await Promise.all([
        recipient.page.waitForResponse(listConversationsRpc, { timeout: 15_000 }),
        recipient.page.goto('/messages'),
      ]);
      expect(listResponse.ok()).toBe(true);
      const list = (await listResponse.json()) as {
        conversations: { unreadCount?: number }[];
      };
      expect(list.conversations).toHaveLength(1);
      expect(list.conversations[0]?.unreadCount ?? 0).toBe(0);
      await expect(badge).toHaveAccessibleName('1 unread');

      await thread.click();
      await expect(recipient.page.getByText(unreadMessage)).toBeVisible();
      await recipient.page.reload();
      await expect(recipient.page.getByText(unreadMessage)).toBeVisible();
      await recipient.page.goto('/messages');
      await expect(thread).toBeVisible();
      await expect(
        recipient.page.getByRole('button', { name: 'New direct message' }),
      ).toBeVisible();

      // Inspect the real device vault after reload. A missing record would also hide
      // the badge against a node count of zero, even with broken local persistence.
      const persistedUnread = await recipient.page.evaluate(
        async ({ e2eeModule, id }) => {
          const { webE2ee } = (await import(e2eeModule)) as { webE2ee: typeof browserWebE2ee };
          return webE2ee().getUnreadCount(id);
        },
        { e2eeModule: '/src/e2ee/web-e2ee.ts', id: conversationId },
      );
      expect(persistedUnread).toBe(0);
      await expect(badge).toHaveCount(0);
    } finally {
      await recipient.close();
    }
  } finally {
    await sender.close();
  }
});
