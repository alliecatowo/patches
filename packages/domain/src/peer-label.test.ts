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
    expect(resolvePeerLabel('@a-9', members)).toBe(UNKNOWN_PEER_LABEL);
    expect(resolvePeerLabel('@a-1', [])).toBe(UNKNOWN_PEER_LABEL);
  });

  it('leaves the viewer label alone', () => {
    expect(resolvePeerLabel('you', members)).toBe('you');
  });
});
