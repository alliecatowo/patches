import { describe, it, expect, vi } from 'vitest';
import { createComposeDraftState, type ComposeTarget } from './draft.js';
import { hasUnsentChanges, requestLeave } from './leave.js';

describe('leaving the composer', () => {
  const targets: ComposeTarget[] = [
    { kind: 'post' },
    { kind: 'reply', replyTo: { id: 'r' } },
    { kind: 'quote', quote: { id: 'q' } },
    { kind: 'edit', editing: { id: 'e', body: 'original', contentWarning: 'warning' } },
  ];
  for (const target of targets) {
    it('compares ' + target.kind + ' with its initial content', () => {
      const state = createComposeDraftState(target);
      expect(hasUnsentChanges(state)).toBe(false);
      for (const change of [
        { body: ' ' },
        { contentWarning: 'different' },
        { mediaIds: ['image'] },
      ]) {
        expect(hasUnsentChanges({ ...state, draft: { ...state.draft, ...change } })).toBe(true);
      }
      expect(hasUnsentChanges({ ...state, cwEnabled: !state.cwEnabled })).toBe(true);
    });
  }
  it('immediately leaves a clean composer', () => {
    const leave = vi.fn(),
      confirm = vi.fn();
    requestLeave({ current: null }, confirm, leave);
    expect(confirm).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledOnce();
  });
  it('keeps text until explicit discard', () => {
    const current = { body: 'keep this' };
    const leave = vi.fn(),
      confirm = vi.fn<(discard: () => void) => void>();
    requestLeave({ current }, confirm, leave);
    expect(leave).not.toHaveBeenCalled();
    expect(current.body).toBe('keep this');
    confirm.mock.calls[0]?.[0]();
    expect(leave).toHaveBeenCalledOnce();
  });
  it('ignores confirmation after another edit or account switch', () => {
    for (const replacement of [{}, null]) {
      const pending: { current: object | null } = { current: {} };
      const leave = vi.fn(),
        confirm = vi.fn<(discard: () => void) => void>();
      requestLeave(pending, confirm, leave);
      pending.current = replacement;
      confirm.mock.calls[0]?.[0]();
      expect(leave).not.toHaveBeenCalled();
    }
  });
});
