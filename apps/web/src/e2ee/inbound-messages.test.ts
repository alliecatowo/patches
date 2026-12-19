/**
 * Inbound-message vault store (issue #352): the round trip, dedupe by envelope id,
 * retention, fail-closed behavior on a record that will not decode, and — the point of
 * the whole store — the received half of a conversation surviving a page reload in real
 * (faked) IndexedDB, where the drained rows are the only copy (the mailbox acknowledges
 * them).
 */
import 'fake-indexeddb/auto';

import { describe, expect, it } from 'vitest';

import { IndexedDbRatchetVaultStore, TypedRatchetVault } from './vault.js';
import {
  encodeInboundMessages,
  INBOUND_MESSAGE_RETENTION,
  inboundRecordKey,
  inboundMessageRow,
  inboundMessagesToRecords,
  loadInboundMessages,
  mergeInboundMessages,
  recordInboundMessages,
} from './inbound-messages.js';
import { memoryVault } from './test-support.js';
import { VaultCorruptionError } from './vault-errors.js';

describe('inbound-message vault store', () => {
  it('round-trips received messages and keeps conversations separate', async () => {
    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv-a', [
      { id: 'env-1', senderLabel: '@peer', body: 'first' },
    ]);
    await recordInboundMessages(vault, 'conv-b', [
      { id: 'env-2', senderLabel: '@other', body: 'elsewhere' },
    ]);

    expect(await loadInboundMessages(vault, 'conv-a')).toEqual([
      { id: 'env-1', senderLabel: '@peer', body: 'first' },
    ]);
    expect((await loadInboundMessages(vault, 'conv-b')).map((row) => row.body)).toEqual([
      'elsewhere',
    ]);
    expect(await loadInboundMessages(vault, 'conv-c')).toEqual([]);
  });

  it('dedupes by envelope id across drains and never renders a replay twice', async () => {
    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'first' },
    ]);
    // A lost-acknowledgement replay (or a re-drain after a transient fault) redelivers
    // the same envelope id — it must not be stored twice.
    await recordInboundMessages(vault, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'first' },
      { id: 'env-2', senderLabel: '@peer', body: 'second' },
    ]);

    expect((await loadInboundMessages(vault, 'conv')).map((row) => row.id)).toEqual([
      'env-1',
      'env-2',
    ]);
  });

  it('filters drains to received message rows only', () => {
    expect(
      inboundMessagesToRecords([
        { kind: 'message', id: 'env-1', senderLabel: '@peer', body: 'theirs', sentByViewer: false },
        { kind: 'message', id: 'own:cid', senderLabel: 'you', body: 'mine', sentByViewer: true },
        { kind: 'quarantined', id: 'env-2', reason: 'undecryptable' },
      ]),
    ).toEqual([{ id: 'env-1', senderLabel: '@peer', body: 'theirs' }]);
  });

  it('merges a later drain after stored rows, newest retained', async () => {
    const vault = memoryVault();
    const merged = mergeInboundMessages(
      [{ id: 'env-1', senderLabel: '@peer', body: 'first' }],
      [{ id: 'env-2', senderLabel: '@peer', body: 'second' }],
    );
    expect(merged.map((row) => row.id)).toEqual(['env-1', 'env-2']);
    await recordInboundMessages(vault, 'conv', merged);
    expect((await loadInboundMessages(vault, 'conv')).map((row) => row.body)).toEqual([
      'first',
      'second',
    ]);
  });

  it('keeps the newest entries once retention is exceeded', async () => {
    const vault = memoryVault();
    const records = Array.from({ length: INBOUND_MESSAGE_RETENTION + 3 }, (_, index) => ({
      id: `env-${String(index)}`,
      senderLabel: '@peer',
      body: `m${String(index)}`,
    }));
    await recordInboundMessages(vault, 'conv', records);
    const stored = await loadInboundMessages(vault, 'conv');
    expect(stored).toHaveLength(INBOUND_MESSAGE_RETENTION);
    expect(stored[0]?.id).toBe('env-3');
  });

  it('maps a stored record back to a render-ready row preserving sentByViewer', () => {
    expect(inboundMessageRow({ id: 'env-1', senderLabel: '@peer', body: 'theirs' })).toEqual({
      kind: 'message',
      id: 'env-1',
      senderLabel: '@peer',
      body: 'theirs',
      sentByViewer: false,
    });
    expect(
      inboundMessageRow({ id: 'env-2', senderLabel: 'you', body: 'echo', sentByViewer: true }),
    ).toEqual({
      kind: 'message',
      id: 'env-2',
      senderLabel: 'you',
      body: 'echo',
      sentByViewer: true,
    });
  });

  it('encodes v1 when no viewer rows are present and v2 when any row has sentByViewer: true', async () => {
    const peerOnly = encodeInboundMessages([
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
      { id: 'env-2', senderLabel: '@peer', body: 'also theirs', sentByViewer: false },
    ]);
    expect(peerOnly[0]).toBe(1);

    const mixed = encodeInboundMessages([
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
      { id: 'env-2', senderLabel: 'you', body: 'from other device', sentByViewer: true },
    ]);
    expect(mixed[0]).toBe(2);

    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv-v1', [
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
    ]);
    expect(await loadInboundMessages(vault, 'conv-v1')).toEqual([
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
    ]);

    await recordInboundMessages(vault, 'conv-v2', [
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
      { id: 'env-2', senderLabel: 'you', body: 'from other device', sentByViewer: true },
    ]);
    // Peer rows omit sentByViewer on decode; viewer rows retain sentByViewer: true.
    expect(await loadInboundMessages(vault, 'conv-v2')).toEqual([
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
      { id: 'env-2', senderLabel: 'you', body: 'from other device', sentByViewer: true },
    ]);
  });

  it('fails closed on an invalid v2 sentByViewer flag byte', async () => {
    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv', [
      { id: 'env-1', senderLabel: 'you', body: 'echo', sentByViewer: true },
    ]);
    for (const [key, value] of vault.records) {
      expect(value[0]).toBe(2);
      const corrupted = value.slice();
      corrupted[corrupted.length - 1] = 2;
      vault.records.set(key, corrupted);
    }

    await expect(loadInboundMessages(vault, 'conv')).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('fails closed rather than reporting an empty history for an undecodable record', async () => {
    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
    ]);
    for (const [key, value] of vault.records) {
      value[0] = 99;
      vault.records.set(key, value);
    }

    await expect(loadInboundMessages(vault, 'conv')).rejects.toBeInstanceOf(VaultCorruptionError);
  });

  it('is erased by a vault wipe', async () => {
    const vault = memoryVault();
    await recordInboundMessages(vault, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'theirs' },
    ]);
    await vault.wipe();

    expect(await loadInboundMessages(vault, 'conv')).toEqual([]);
  });

  it('survives a page reload: a closed and reopened IndexedDB vault still holds it', async () => {
    // The drain acknowledged this envelope, so nothing will redeliver it — a row read
    // back from a second store instance can only have come from durable storage.
    const account = { origin: 'https://node.example', actorId: 'actor-inbound-messages' };
    const first = new TypedRatchetVault(new IndexedDbRatchetVaultStore({ account }));
    await first.open();
    await recordInboundMessages(first, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'received before the reload' },
    ]);
    first.close();

    const second = new TypedRatchetVault(new IndexedDbRatchetVaultStore({ account }));
    await second.open();
    const rows = (await loadInboundMessages(second, 'conv')).map(inboundMessageRow);
    second.close();

    expect(rows).toEqual([
      {
        kind: 'message',
        id: 'env-1',
        senderLabel: '@peer',
        body: 'received before the reload',
        sentByViewer: false,
      },
    ]);
  });

  it('preserves sentByViewer: true across a closed and reopened IndexedDB vault', async () => {
    const account = { origin: 'https://node.example', actorId: 'actor-inbound-viewer-echo' };
    const first = new TypedRatchetVault(new IndexedDbRatchetVaultStore({ account }));
    await first.open();
    await recordInboundMessages(first, 'conv', [
      { id: 'env-1', senderLabel: '@peer', body: 'peer message' },
      { id: 'env-2', senderLabel: 'you', body: 'linked device echo', sentByViewer: true },
    ]);
    first.close();

    const second = new TypedRatchetVault(new IndexedDbRatchetVaultStore({ account }));
    await second.open();
    const rows = (await loadInboundMessages(second, 'conv')).map(inboundMessageRow);
    second.close();

    expect(rows).toEqual([
      {
        kind: 'message',
        id: 'env-1',
        senderLabel: '@peer',
        body: 'peer message',
        sentByViewer: false,
      },
      {
        kind: 'message',
        id: 'env-2',
        senderLabel: 'you',
        body: 'linked device echo',
        sentByViewer: true,
      },
    ]);
  });

  it('keeps receive times, and still reads records stored without them (#330)', async () => {
    const vault = memoryVault();
    const untimed = { id: 'env-1', senderLabel: '@peer', body: 'old' };
    // A version-1 record, as written before times were kept.
    const stored = encodeInboundMessages([untimed]);
    expect(stored[0]).toBe(1);
    await vault.putOpaqueRecord(inboundRecordKey('conv'), stored);

    await recordInboundMessages(vault, 'conv', [
      { id: 'env-2', senderLabel: '@peer', body: 'new', atMs: 1_767_600_000_000 },
    ]);

    const loaded = await loadInboundMessages(vault, 'conv');
    expect(loaded).toEqual([
      untimed,
      { id: 'env-2', senderLabel: '@peer', body: 'new', atMs: 1_767_600_000_000 },
    ]);
    expect(loaded.map((record) => inboundMessageRow(record).atMs)).toEqual([
      undefined,
      1_767_600_000_000,
    ]);
  });
});
