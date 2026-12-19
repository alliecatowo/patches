import { describe, expect, it } from 'vitest';

import { resolvePeerLabel, UNKNOWN_PEER_LABEL } from './peer-label.js';

const members = [
  { actor: { id: 'a-1', handle: 'rosa', displayName: 'Rosa' } },
  { actor: { id: 'a-2', handle: 'sam', displayName: '' } },
  { actor: undefined },
];

describe('resolvePeerLabel', () => {
  it('shows display name with handle, or the handle alone', () => {
    expect(resolvePeerLabel('@a-1', members)).toBe('Rosa (@rosa)');
    expect(resolvePeerLabel('@a-2', members)).toBe('@sam');
  });

  it('never leaks an unresolved actor id', () => {
    const id = '0199aaaa-bbbb-7ccc-8ddd-eeee12345678';
    expect(resolvePeerLabel(`@${id}`, members)).toBe(`${UNKNOWN_PEER_LABEL} 12345678`);
    expect(resolvePeerLabel(`@${id}`, [])).toBe('peer 12345678');
  });

  it('leaves the viewer label alone', () => {
    expect(resolvePeerLabel('you', members)).toBe('you');
  });
});
