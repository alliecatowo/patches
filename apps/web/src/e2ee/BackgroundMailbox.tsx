import { useEffect, useLayoutEffect, useRef } from 'react';
import { useMatch } from 'react-router-dom';

import { useSession } from '../hooks/useSession.js';
import { nextPollDelayMs, POLL_BACKOFF_MAX_MS } from '../lib/poll-intervals.js';
import { useE2ee } from './use-e2ee.js';
import { webE2ee } from './web-e2ee.js';

const BACKGROUND_MAILBOX_POLL_MS = 15_000;

/** The signed-in shell checks the device mailbox even when the inbox is closed. */
export default function BackgroundMailbox(): null {
  const session = useSession();
  const actorId = session?.actor.id;
  const status = useE2ee(session);
  const active = useMatch('/messages/:id')?.params.id;
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    if (actorId === undefined || status.kind !== 'enrolled') return;
    let cancelled = false;
    let running = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async (): Promise<void> => {
      if (cancelled || running || !navigator.onLine) return;
      running = true;
      clearTimeout(timer);
      try {
        await webE2ee().pollBackground(
          actorId,
          () => activeRef.current,
          () => cancelled,
        );
        failures = 0;
      } catch {
        // An unavailable mailbox leaves the last committed local count in place.
        failures += 1;
      } finally {
        running = false;
        if (!cancelled) {
          const delay = nextPollDelayMs(failures, BACKGROUND_MAILBOX_POLL_MS, POLL_BACKOFF_MAX_MS);
          timer = setTimeout(() => void poll(), delay);
        }
      }
    };
    const reconnect = (): void => {
      void poll();
    };

    window.addEventListener('online', reconnect);
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener('online', reconnect);
    };
  }, [actorId, status.kind]);

  return null;
}
