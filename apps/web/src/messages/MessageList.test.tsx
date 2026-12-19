import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { InboxRow } from '../e2ee/runtime.js';
import { MessageList } from './MessageList.js';

function messageRow(
  id: string,
  senderLabel: string,
  body: string,
  sentByViewer: boolean,
): InboxRow {
  return { kind: 'message', id, senderLabel, body, sentByViewer };
}

describe('MessageList', () => {
  it('groups consecutive bubbles from the same sender under one label', () => {
    const rows: InboxRow[] = [
      messageRow('m1', 'violet', 'hey', false),
      messageRow('m2', 'violet', 'you there?', false),
      messageRow('m3', 'you', 'yep', true),
    ];
    render(<MessageList rows={rows} initialUnreadCount={0} />);

    // "violet" label appears once even though it sent two consecutive bubbles.
    expect(screen.getAllByText('violet')).toHaveLength(1);
    expect(screen.getByText('hey')).toBeInTheDocument();
    expect(screen.getByText('you there?')).toBeInTheDocument();
    expect(screen.getByText('yep')).toBeInTheDocument();
  });

  it('places an unread divider before the last N rows matching the unread snapshot', () => {
    const rows: InboxRow[] = [
      messageRow('m1', 'violet', 'old', false),
      messageRow('m2', 'violet', 'new one', false),
    ];
    render(<MessageList rows={rows} initialUnreadCount={1} />);

    expect(screen.getByRole('separator', { name: 'Unread messages' })).toBeInTheDocument();
  });

  it('renders a log role for the thread so screen readers announce new messages', () => {
    render(<MessageList rows={[messageRow('m1', 'violet', 'hi', false)]} initialUnreadCount={0} />);
    expect(screen.getByRole('log', { name: 'Messages' })).toBeInTheDocument();
  });

  it('names a peer by member display name and handle, never the actor id (#330)', () => {
    render(
      <MessageList
        rows={[messageRow('m1', '@actor-1', 'hi', false)]}
        initialUnreadCount={0}
        members={[{ actor: { id: 'actor-1', handle: 'violet', displayName: 'Violet' } }]}
      />,
    );
    expect(screen.getByText('Violet (@violet)')).toBeInTheDocument();
    expect(screen.queryByText('@actor-1')).not.toBeInTheDocument();
  });

  it('shows each message time and a separator per day, skipping untimed rows (#330)', () => {
    const timed = (id: string, day: number): InboxRow => ({
      kind: 'message',
      id,
      senderLabel: 'you',
      body: id,
      sentByViewer: true,
      atMs: new Date(2026, 0, day, 9, 30).getTime(),
    });
    render(
      <MessageList
        rows={[messageRow('old', 'you', 'untimed', true), timed('a', 5), timed('b', 6)]}
        initialUnreadCount={0}
      />,
    );
    expect(screen.getAllByRole('separator').map((node) => node.textContent)).toEqual([
      'Mon, 5 Jan 2026',
      'Tue, 6 Jan 2026',
    ]);
    expect(screen.getAllByText('09:30')).toHaveLength(2);
  });
});
