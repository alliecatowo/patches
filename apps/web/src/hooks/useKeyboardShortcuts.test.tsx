import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useKeyboardShortcuts } from './useKeyboardShortcuts.js';

it('leaves the View source select letter key available for option search', () => {
  const compose = vi.fn();

  function ShortcutFixture(): React.JSX.Element {
    useKeyboardShortcuts({ c: compose });
    return (
      <select aria-label="View source">
        <option>Tag</option>
        <option>Community</option>
      </select>
    );
  }

  render(<ShortcutFixture />);
  const select = screen.getByRole('combobox', { name: 'View source' });
  select.focus();
  const fromSelect = createEvent.keyDown(select, { key: 'c', bubbles: true, cancelable: true });
  fireEvent(select, fromSelect);
  expect(fromSelect.defaultPrevented).toBe(false);
  expect(compose).not.toHaveBeenCalled();

  select.blur();
  fireEvent.keyDown(window, { key: 'c' });
  expect(compose).toHaveBeenCalledTimes(1);
});
