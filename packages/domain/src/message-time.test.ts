import { describe, expect, it } from 'vitest';

import { daySeparators, formatMessageDay, formatMessageTime, orderByTime } from './message-time.js';

const at = (day: number, hour: number, minute = 0): number =>
  new Date(2026, 0, day, hour, minute).getTime();

describe('message time labels', () => {
  it('formats local time and day', () => {
    expect(formatMessageTime(at(5, 9, 7))).toBe('09:07');
    expect(formatMessageDay(at(5, 9))).toBe('Mon, 5 Jan 2026');
  });

  it('separates on a change of day, ignoring untimed rows', () => {
    const separators = daySeparators([
      { id: 'legacy' },
      { id: 'a', atMs: at(5, 23, 59) },
      { id: 'notice' },
      { id: 'b', atMs: at(5, 23, 59) },
      { id: 'c', atMs: at(6, 0, 0) },
    ]);
    expect([...separators]).toEqual([
      ['a', 'Mon, 5 Jan 2026'],
      ['c', 'Tue, 6 Jan 2026'],
    ]);
  });

  it('orders timed rows and leaves untimed ones where they are', () => {
    const rows = [{ atMs: 3 }, { atMs: undefined }, { atMs: 1 }];
    expect(orderByTime(rows)).toEqual([{ atMs: 1 }, { atMs: undefined }, { atMs: 3 }]);
  });
});
