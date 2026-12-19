import { describe, expect, it } from 'vitest';

import { RetryRequestKey } from './retryRequestKey.js';

function counterKeys(): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `key-${String(n)}`;
  };
}

describe('RetryRequestKey (#718)', () => {
  it('reuses the key for an unchanged retry', () => {
    const holder = new RetryRequestKey(counterKeys());
    expect(holder.keyFor('payload-a')).toBe('key-1');
    expect(holder.keyFor('payload-a')).toBe('key-1');
  });

  it('allocates a new key when the payload changes', () => {
    const holder = new RetryRequestKey(counterKeys());
    expect(holder.keyFor('payload-a')).toBe('key-1');
    expect(holder.keyFor('payload-b')).toBe('key-2');
  });

  it('allocates a new key after release, even for an identical payload', () => {
    const holder = new RetryRequestKey(counterKeys());
    expect(holder.keyFor('payload-a')).toBe('key-1');
    holder.release();
    expect(holder.keyFor('payload-a')).toBe('key-2');
  });

  it('defaults to crypto.randomUUID', () => {
    const key = new RetryRequestKey().keyFor('payload');
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  });
});
