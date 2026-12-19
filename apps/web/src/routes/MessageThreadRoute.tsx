import type { JSX } from 'react';
import { useEffect, useLayoutEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';

import { api } from '../api/client.js';
import { ConversationSecurityMode } from '@patches/proto/es';
import { requiredConversationDisclosure } from '@patches/domain';
import type { InboxRow } from '../e2ee/runtime.js';
import { mergeUnread } from '../e2ee/conversation-unread.js';
import { useE2ee } from '../e2ee/use-e2ee.js';
import { useLocalUnreadCounts } from '../e2ee/use-local-unread.js';
import {
  webE2ee,
  usePeerIdentityEvents,
  WEB_E2EE_COPY,
  WebE2eeUnavailableError,
} from '../e2ee/web-e2ee.js';
import { PEER_IDENTITY_CHANGED_COPY, PEER_ROSTER_CHANGED_COPY } from '../e2ee/peer-security.js';
import { usePeerSecurityWatch } from '../messages/usePeerSecurityWatch.js';
import { useSession } from '../hooks/useSession.js';
import { ComposeIcon } from '../components/icons/Icons.js';
import { Button, EmptyState, SelectConversationIllustration } from '../components/ui/index.js';
import { ChatShell } from '../messages/ChatShell.js';
import { ConversationListPane } from '../messages/ConversationListPane.js';
import { Composer } from '../messages/Composer.js';
import { MessageList } from '../messages/MessageList.js';
import { ThreadHeader } from '../messages/ThreadHeader.js';
import { ThreadNotice } from '../messages/ThreadNotice.js';
import { useConversationsQuery } from '../messages/useConversationsQuery.js';
import styles from '../messages/ThreadPane.module.css';
import { E2eeStatusChip } from '../messages/E2eeStatusChip.js';
import { useQuery } from '@tanstack/react-query';
import {
  nextPollDelayMs,
  POLL_BACKOFF_MAX_MS,
  WEB_DM_POLL_MS,
  WEB_THREAD_MAIL_POLL_MS,
} from '../lib/poll-intervals.js';
import { toast } from 'sonner';

/**
 * `/messages/:id` — an E2EE conversation thread rendered inside the two-pane chat shell
 * (#321): conversation list on the left, this thread on the right; stacked with a back link
 * below tablet width. The node serves only metadata (`GetConversation`); bodies are decrypted
 * in this browser through the enrolled device's mailbox (`webE2ee().poll`), and sends go
 * through the sealed-envelope fanout (`webE2ee().send`). Nothing plaintext ever touches the
 * wire here.
 */
export function MessageThreadRoute(): JSX.Element {
  const { id } = useParams<{ id: string }>();
  const session = useSession();
  return <MessageThread key={JSON.stringify([session?.actor.id, id])} conversationId={id ?? ''} />;
}

function MessageThread({ conversationId }: { readonly conversationId: string }): JSX.Element {
  const session = useSession();
  const e2eeStatus = useE2ee(session);
  const navigate = useNavigate();
  const actorId = session?.actor.id;

  const conversationsQuery = useConversationsQuery();
  const conversationQuery = useQuery({
    queryKey: ['conversation', conversationId],
    queryFn: () => api.messages.getConversation({ id: conversationId }),
    enabled: conversationId !== '',
    // ADR 0032 §1: thread metadata updates within 60s while the tab is focused; single
    // source of truth in `lib/poll-intervals.ts` (P19-021).
    refetchInterval: WEB_DM_POLL_MS,
    refetchOnWindowFocus: true,
  });
  const conversation = conversationQuery.data?.conversation;
  const securityMode = conversation?.securityMode;
  const disclosedByConversation = securityMode === ConversationSecurityMode.E2EE_V1;

  const otherMembers = conversation?.members.filter((member) => member.leftAt === undefined) ?? [];
  const identityEvents = usePeerIdentityEvents();
  const memberIdentityEvents = identityEvents.filter((event) =>
    otherMembers.some((member) => member.actor?.id === event.actorId),
  );
  const peerActorId = otherMembers[0]?.actor?.id;
  const peerSecurityStatus = usePeerSecurityWatch(conversationId, peerActorId);

  const [rows, setRows] = useState<readonly InboxRow[]>([]);
  const [receipt, setReceipt] = useState<{
    readonly confirm: (isCurrent: () => boolean) => Promise<void>;
  }>();
  const [notice, setNotice] = useState<string | null>(null);
  const [sendFailed, setSendFailed] = useState(false);
  const [lastDraft, setLastDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [membershipRefused, setMembershipRefused] = useState(false);

  const enrolled = e2eeStatus.kind === 'enrolled';
  const localUnread = useLocalUnreadCounts(
    conversationsQuery.data?.conversations.map((c) => c.id) ?? [],
    enrolled,
  );

  // Keep server-side mark-read on thread open. The device confirms its own count
  // after the corresponding rows have committed to the UI.
  useEffect(() => {
    if (!enrolled || conversationId === '' || otherMembers.length === 0) return;
    void api.messages.markConversationRead({ conversationId, throughMessageId: '' }).catch(() => {
      // Best-effort sync with the node — the durable local clear is already authoritative
      // for this device, so a failed RPC does not resurrect unread.
    });
  }, [enrolled, conversationId, otherMembers.length]);

  useLayoutEffect(() => {
    if (!enrolled || !disclosedByConversation || receipt === undefined) return;
    let current = true;
    void receipt
      .confirm(() => current)
      .catch(() => {
        // Retain the durable count if the vault could not confirm this render.
      });
    return () => {
      current = false;
    };
  }, [enrolled, disclosedByConversation, receipt]);

  useEffect(() => {
    if (!enrolled || conversationId === '' || actorId === undefined) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // P19-027 / issue #384: bounded backoff on consecutive transient poll failures so a
    // sustained outage does not hammer the drain at the fixed 8s cadence. A success resets
    // the count, collapsing the gap straight back to the base interval. Drained envelopes
    // are persisted to the vault (issue #352) before this callback sees them, so backing
    // off loses nothing: the next poll re-reads them from the vault.
    let consecutiveFailures = 0;
    const poll = async (): Promise<void> => {
      if (cancelled) return;
      try {
        const result = await webE2ee().poll(conversationId, actorId, () => cancelled);
        if (cancelled) return;
        // Dedupe against the rows this updater is actually given, never against a ref.
        // A `setState` updater must be pure: React may call it more than once for a single
        // update, and a version that mutated an external `seenIds` set marked every row as
        // already-seen on the first call and then dropped it on the second — the surviving
        // return value. Nothing rendered, and because `poll()` acknowledges what it drains,
        // the message was gone for good.
        setRows((previous) => {
          const seen = new Set(previous.map((row) => row.id));
          const merged = [...previous];
          for (const row of result.rows) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            merged.push(row);
          }
          return merged;
        });
        setReceipt({ confirm: result.confirmRead });
        setNotice(result.failed ? WEB_E2EE_COPY.pollFailed : null);
        consecutiveFailures = result.failed ? consecutiveFailures + 1 : 0;
      } catch {
        if (!cancelled) setNotice(WEB_E2EE_COPY.pollFailed);
        // Each transient failure widens the gap up to the capped ceiling (P19-027 / #384).
        consecutiveFailures += 1;
      }
      if (cancelled) return;
      const delay = nextPollDelayMs(
        consecutiveFailures,
        WEB_THREAD_MAIL_POLL_MS,
        POLL_BACKOFF_MAX_MS,
      );
      timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enrolled, conversationId, actorId]);

  async function handleSend(body: string): Promise<void> {
    // A-072: refuse (not warn) on peer identity/roster change since this thread opened, mirroring
    // the TUI. Consuming a persisted draft is never a send — the refusal must not touch the draft.
    if (
      peerSecurityStatus.status === 'identityChanged' ||
      peerSecurityStatus.status === 'rosterChanged'
    ) {
      toast.error(
        peerSecurityStatus.status === 'identityChanged'
          ? PEER_IDENTITY_CHANGED_COPY
          : PEER_ROSTER_CHANGED_COPY,
      );
      return;
    }
    setSending(true);
    setLastDraft(body);
    try {
      await webE2ee().send(conversationId, body);
      const local: InboxRow = {
        kind: 'message',
        id: `local-${crypto.randomUUID()}`,
        senderLabel: 'you',
        body,
        sentByViewer: true,
      };
      setRows((previous) => [...previous, local]);
      setSendFailed(false);
    } catch (error) {
      setSendFailed(true);
      if (error instanceof WebE2eeUnavailableError && error.reason === 'membership') {
        setMembershipRefused(true);
      }
      toast.error(
        error instanceof WebE2eeUnavailableError ? error.message : WEB_E2EE_COPY.sendFailed,
      );
    } finally {
      setSending(false);
    }
  }

  async function handleAcceptMembership(): Promise<void> {
    try {
      await webE2ee().acceptNodeMembership(conversationId);
      setMembershipRefused(false);
      toast.success('Member list accepted. You can send again.');
    } catch {
      toast.error(WEB_E2EE_COPY.membershipMismatch);
    }
  }

  async function handleResetSession(): Promise<void> {
    try {
      await webE2ee().resetSecureSession(conversationId);
      toast.success('Secure session reset. Your next message starts a fresh one.');
    } catch (error) {
      toast.error(
        error instanceof WebE2eeUnavailableError ? error.message : WEB_E2EE_COPY.resetFailed,
      );
    }
  }

  const peer = otherMembers[0]?.actor;
  const peerHandle = peer?.handle;
  const peerName =
    peer?.displayName ?? (peerHandle === undefined ? 'Conversation' : `@${peerHandle}`);
  const threadEmpty = rows.length === 0;

  return (
    <ChatShell
      title="Messages"
      mobilePane="detail"
      statusChip={<E2eeStatusChip status={e2eeStatus} />}
      action={
        enrolled ? (
          <Button
            variant="primary"
            iconOnly
            icon={<ComposeIcon size={18} />}
            aria-label="New direct message"
            onClick={() => void navigate('/messages')}
          />
        ) : undefined
      }
      list={
        <ConversationListPane
          conversations={conversationsQuery.data?.conversations}
          viewerActorId={actorId}
          isPending={conversationsQuery.isPending}
          pollFailed={conversationsQuery.isError}
          activeConversationId={conversationId}
          canCompose={enrolled}
          localUnread={localUnread}
          onNewMessage={() => void navigate('/messages')}
        />
      }
      detail={
        <div className={styles['thread']}>
          <ThreadHeader
            name={peerName}
            handle={peerHandle}
            avatarUrl={peer?.avatar?.url}
            backTo="/messages"
            safetyTo={otherMembers.length === 0 ? undefined : `/messages/${conversationId}/safety`}
          />

          {disclosedByConversation ? (
            <ThreadNotice>{requiredConversationDisclosure('E2EE_V1')}</ThreadNotice>
          ) : null}

          {memberIdentityEvents.map((event) =>
            event.kind === 'reset-unverified' ? (
              <ThreadNotice key={event.kind + event.actorId} tone="alert" role="alert">
                This contact reset their messaging identity without a signature from their previous
                key, so messages with them are paused. Compare safety numbers with them, then accept
                the new identity on the{' '}
                <Link to={`/messages/${conversationId}/safety`}>verification page</Link>.
              </ThreadNotice>
            ) : (
              <ThreadNotice key={event.kind + event.actorId} tone="warning">
                {event.kind === 'first-seen'
                  ? 'This is the first message to this identity on this device — it is not verified yet. ' +
                    'Confirm it with them out-of-band before trusting this conversation.'
                  : 'This member rotated their messaging identity. The rotation was verified against their previous key.'}
              </ThreadNotice>
            ),
          )}

          {peerSecurityStatus.status === 'identityChanged' ? (
            <ThreadNotice tone="alert" role="alert">
              {PEER_IDENTITY_CHANGED_COPY}
            </ThreadNotice>
          ) : peerSecurityStatus.status === 'rosterChanged' ? (
            <ThreadNotice tone="warning" role="alert">
              {PEER_ROSTER_CHANGED_COPY}
            </ThreadNotice>
          ) : null}

          {e2eeStatus.kind === 'not-enrolled' || e2eeStatus.kind === 'refused' ? (
            <ThreadNotice tone="warning">
              {WEB_E2EE_COPY.notEnrolled} This browser can be enrolled as a messaging device from
              the Messages list.
            </ThreadNotice>
          ) : null}
          {e2eeStatus.kind === 'fault' ||
          e2eeStatus.kind === 'locked' ||
          e2eeStatus.kind === 'renewal-required' ? (
            <ThreadNotice tone="alert" role="alert">
              {e2eeStatus.copy}
            </ThreadNotice>
          ) : null}
          {enrolled && rows.some((row) => row.kind === 'unverifiable') ? (
            <ThreadNotice tone="warning" role="status">
              Some messages in this conversation could not be verified. If new messages keep
              failing, reset the secure session; your next message then starts a fresh one.{' '}
              <Button variant="secondary" onClick={() => void handleResetSession()}>
                Reset secure session
              </Button>
            </ThreadNotice>
          ) : null}
          {membershipRefused ? (
            <ThreadNotice tone="alert" role="alert">
              {WEB_E2EE_COPY.membershipMismatch}{' '}
              <Button variant="danger" onClick={() => void handleAcceptMembership()}>
                Accept the node’s member list
              </Button>
            </ThreadNotice>
          ) : null}
          {notice === null ? null : (
            <ThreadNotice tone="warning" role="status">
              {notice}
            </ThreadNotice>
          )}

          {conversationQuery.isPending && threadEmpty ? (
            <EmptyState compact title="Loading…" />
          ) : !conversationQuery.isPending && otherMembers.length === 0 && threadEmpty ? (
            <EmptyState
              compact
              illustration={<SelectConversationIllustration size={96} />}
              title="This conversation could not be loaded."
              description="It may have been deleted, or this device may not be a member of it."
            />
          ) : threadEmpty ? (
            <MessageList
              rows={rows}
              initialUnreadCount={0}
              emptyLabel={
                enrolled
                  ? 'No decrypted messages yet on this device.'
                  : 'Nothing to show on this device yet.'
              }
            />
          ) : (
            <MessageList
              rows={rows}
              members={conversation?.members ?? []}
              initialUnreadCount={mergeUnread(
                conversation?.unreadCount ?? 0,
                localUnread.get(conversationId),
              )}
            />
          )}

          {enrolled ? (
            <Composer
              status={sending ? 'sending' : sendFailed ? 'failed' : undefined}
              onSend={(body) => void handleSend(body)}
              onRetry={() => void handleSend(lastDraft)}
            />
          ) : null}
        </div>
      }
    />
  );
}
