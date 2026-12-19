/**
 * Durable encrypted-vault record for non-message inbox rows (transferred history,
 * franking-failure placeholders, undisplayable envelopes, and quarantine notices).
 *
 * Mirrors `apps/web/src/e2ee/inbox-notices.ts` (ADR 0034 Stage 1): stored under a
 * leading-NUL reserved key per conversation so `renewal.ts`'s `dropRatchetSessions`
 * preserves it across certificate renewal and `vault.wipe()` erases it with all other
 * local state. Transferred history entries are content — never log or place them in
 * errors (spec §194).
 */
import { ByteReader, ByteWriter } from '@patches/crypto';
import { E2EE_HISTORY_TRANSFER_MAX_ENTRIES } from '@patches/domain';

import type { RatchetSessionVault } from './ratchet-vault.js';
import type { InboxRow } from './runtime.js';
import { VaultCorruptionError } from './vault-errors.js';

export type InboxNotice = Exclude<InboxRow, { kind: 'message' }>;

/** Prefix of the reserved opaque record key holding one conversation's inbox notices. */
export const INBOX_NOTICE_RECORD_PREFIX = '\0patches-e2ee-inbox-notices\0';

const VERSION = 1;
// History transfers can carry much more text than a chat row. Keep their retention
// separate so a flood of small error notices cannot evict transferred history.
export const HISTORY_NOTICE_RETENTION = 16;
export const SYSTEM_NOTICE_RETENTION = 128;

export function inboxNoticeKey(conversationId: string): string {
  return `${INBOX_NOTICE_RECORD_PREFIX}${conversationId}`;
}

function readNotice(reader: ByteReader): InboxNotice {
  const kind = reader.u8();
  const id = reader.string();
  switch (kind) {
    case 0:
      return { kind: 'undisplayable', id };
    case 1:
      return { kind: 'unverifiable', id, senderLabel: reader.string() };
    case 2: {
      const reason = reader.u8();
      if (reason !== 0 && reason !== 1) throw new VaultCorruptionError();
      return { kind: 'quarantined', id, reason: reason === 0 ? 'malformed' : 'undecryptable' };
    }
    case 3: {
      const fromLabel = reader.string();
      const count = reader.u32();
      if (count > E2EE_HISTORY_TRANSFER_MAX_ENTRIES) throw new VaultCorruptionError();
      const entries = Array.from({ length: count }, () => ({
        senderLabel: reader.string(),
        body: reader.string(),
      }));
      return { kind: 'history', id, fromLabel, entries };
    }
    default:
      throw new VaultCorruptionError();
  }
}

function writeNotice(writer: ByteWriter, row: InboxNotice): void {
  switch (row.kind) {
    case 'undisplayable':
      writer.u8(0).string(row.id);
      break;
    case 'unverifiable':
      writer.u8(1).string(row.id).string(row.senderLabel);
      break;
    case 'quarantined':
      writer
        .u8(2)
        .string(row.id)
        .u8(row.reason === 'malformed' ? 0 : 1);
      break;
    case 'history':
      writer.u8(3).string(row.id).string(row.fromLabel).u32(row.entries.length);
      for (const entry of row.entries) writer.string(entry.senderLabel).string(entry.body);
      break;
  }
}

/** Loads display-only non-message rows from the same encrypted vault as received chat. */
export async function loadInboxNotices(
  vault: Pick<RatchetSessionVault, 'getOpaqueRecord'>,
  conversationId: string,
): Promise<readonly InboxNotice[]> {
  const bytes = await vault.getOpaqueRecord(inboxNoticeKey(conversationId));
  if (bytes === undefined) return [];
  try {
    const reader = new ByteReader(bytes);
    if (reader.u8() !== VERSION) throw new VaultCorruptionError();
    const count = reader.u32();
    if (count > HISTORY_NOTICE_RETENTION + SYSTEM_NOTICE_RETENTION) {
      throw new VaultCorruptionError();
    }
    const notices = Array.from({ length: count }, () => readNotice(reader));
    reader.end();
    return notices;
  } catch {
    throw new VaultCorruptionError();
  }
}

/** Prepares a replacement record so the caller can commit it atomically with any ratchet
 * advance, or returns `undefined` when `row.id` is already persisted. */
export async function prepareInboxNotice(
  vault: Pick<RatchetSessionVault, 'getOpaqueRecord'>,
  conversationId: string,
  row: InboxNotice,
): Promise<Uint8Array | undefined> {
  const existing = await loadInboxNotices(vault, conversationId);
  if (existing.some(({ id }) => id === row.id)) return undefined;

  const isHistory = row.kind === 'history';
  const limit = isHistory ? HISTORY_NOTICE_RETENTION : SYSTEM_NOTICE_RETENTION;
  const sameKind = existing.filter((notice) => (notice.kind === 'history') === isHistory);
  const dropCount = Math.max(0, sameKind.length - limit + 1);
  const evicted = new Set(sameKind.slice(0, dropCount).map(({ id }) => id));
  const kept = existing.filter(({ id }) => !evicted.has(id));
  const writer = new ByteWriter().u8(VERSION).u32(kept.length + 1);
  for (const notice of kept) writeNotice(writer, notice);
  writeNotice(writer, row);
  return writer.finish();
}
