import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';

import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { TerminalTooSmall } from './TerminalTooSmall.js';

function hasColorSgr(frame: string): boolean {
  let index = 0;
  while (index < frame.length) {
    if (frame.codePointAt(index) === 0x1b && frame[index + 1] === '[') {
      let scan = index + 2;
      while (
        scan < frame.length &&
        (frame[scan] === ';' || (frame[scan]! >= '0' && frame[scan]! <= '9'))
      ) {
        scan += 1;
      }
      if (frame[scan] === 'm') {
        const params = frame
          .slice(index + 2, scan)
          .split(';')
          .filter((part) => part !== '')
          .map(Number);
        for (const code of params) {
          if (
            (code >= 30 && code <= 37) ||
            (code >= 40 && code <= 47) ||
            (code >= 90 && code <= 97) ||
            (code >= 100 && code <= 107) ||
            code === 38 ||
            code === 48
          ) {
            return true;
          }
        }
        index = scan + 1;
        continue;
      }
    }
    index += 1;
  }
  return false;
}

describe('TerminalTooSmall', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('shows current size, minimum size, resize guidance, and quit shortcuts', () => {
    const { lastFrame } = render(<TerminalTooSmall columns={40} rows={12} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('too small');
    expect(frame).toContain('60x20');
    expect(frame).toContain('40x12');
    expect(frame).toContain('Press q or Ctrl+C to quit.');
  });

  it('emits zero ANSI colour codes under mono theme', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(<TerminalTooSmall columns={40} rows={12} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Press q or Ctrl+C to quit.');
    expect(hasColorSgr(frame)).toBe(false);
  });
});
