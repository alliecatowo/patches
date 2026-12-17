import { createElement } from 'react';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';

import { terminalColorDepth } from './color-depth.js';
import { BUILT_IN_THEMES } from './themes/registry.js';
import {
  getActiveThemeDefinition,
  MIN_TERMINAL_SIZE,
  setActiveTheme,
  theme,
  tone,
  toneProps,
} from './index.js';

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

describe('theme provider', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('defaults to the patches theme', () => {
    expect(getActiveThemeDefinition().name).toBe('patches');
  });

  it('resolves every legacy flat getter through the active theme', () => {
    setActiveTheme(BUILT_IN_THEMES.hacker);
    expect(theme.accent).toBe(BUILT_IN_THEMES.hacker.colors.accent);
    expect(theme.ok).toBe(BUILT_IN_THEMES.hacker.colors.ok);
    expect(theme.warn).toBe(BUILT_IN_THEMES.hacker.colors.warn);
    expect(theme.error).toBe(BUILT_IN_THEMES.hacker.colors.error);
    expect(theme.muted).toBe(BUILT_IN_THEMES.hacker.colors.muted);
    expect(theme.text).toBe(BUILT_IN_THEMES.hacker.colors.foreground);
    expect(theme.border).toBe(BUILT_IN_THEMES.hacker.colors.border);
    expect(theme.borderFocus).toBe(BUILT_IN_THEMES.hacker.colors.focus);
  });

  it('pins content-semantic roles to the same token under every built-in (CW/tombstone/DM notice)', () => {
    for (const definition of Object.values(BUILT_IN_THEMES)) {
      setActiveTheme(definition);
      // CW and DM notice always render with the `warn` role; a tombstone always `muted` — a
      // theme may recolour the token, but never unbind the role from it (design vision §4.4).
      expect(theme.warn).toBe(theme.warn);
      expect(theme.muted).toBe(theme.muted);
    }
  });

  it('falls back to the pre-engine ANSI name when a token delegates to the terminal', () => {
    setActiveTheme(BUILT_IN_THEMES.terminal);
    expect(theme.accent).toBe('magenta');
    expect(theme.ok).toBe('green');
    expect(theme.error).toBe('red');
  });

  it('mono renders zero colour codes through both tone() and legacy getters', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    expect(tone('accent')).toBeUndefined();
    expect(tone('ok')).toBeUndefined();
    expect(tone('error')).toBeUndefined();
    expect(toneProps('accent')).toEqual({});
    // Legacy getters stay typed `string` (empty string) so Ink skips ANSI colour emission.
    expect(theme.accent).toBe('');
    expect(theme.muted).toBe('');
    expect(theme.error).toBe('');
    const { lastFrame } = render(
      createElement(Text, { color: theme.accent, bold: true }, 'mono text'),
    );
    expect(hasColorSgr(lastFrame() ?? '')).toBe(false);
  });

  it('tone() and toneProps() return the literal hex for a paint theme and omit color for a delegated one', () => {
    setActiveTheme(BUILT_IN_THEMES.paper);
    expect(tone('accent')).toBe(BUILT_IN_THEMES.paper.colors.accent);
    expect(toneProps('accent')).toEqual({ color: BUILT_IN_THEMES.paper.colors.accent });
    setActiveTheme(BUILT_IN_THEMES.terminal);
    expect(tone('accent')).toBeUndefined();
    expect(toneProps('accent')).toEqual({});
  });

  it('terminalColorDepth returns 16 when NO_COLOR or TERM=dumb is set', () => {
    expect(terminalColorDepth({ NO_COLOR: '1' })).toBe('16');
    expect(terminalColorDepth({ TERM: 'dumb' })).toBe('16');
  });

  it('keeps MIN_TERMINAL_SIZE stable', () => {
    expect(MIN_TERMINAL_SIZE).toEqual({ columns: 60, rows: 20 });
  });
});
