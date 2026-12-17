import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import stringWidth from 'string-width';

import { setActiveTheme } from '../theme/index.js';
import { PlainModeProvider } from '../theme/plain-mode.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { HintLine, StatusBar } from './StatusBar.js';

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

describe('StatusBar', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('is exactly one row, hard-clipped to width', () => {
    const { lastFrame } = render(
      <StatusBar
        target="patches.social"
        breadcrumb={['patches', 'Home']}
        connection="ready"
        width={40}
      />,
    );
    const lines = (lastFrame() ?? '').split('\n');
    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0] ?? '')).toBeLessThanOrEqual(40);
  });

  it('shows the breadcrumb path and the node host', () => {
    const { lastFrame } = render(
      <StatusBar
        target="patches.social"
        breadcrumb={['patches', 'Home', 'Thread']}
        connection="ready"
        width={80}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('patches › Home › Thread');
    expect(frame).toContain('patches.social');
  });

  it('renders the connection dot for each state', () => {
    for (const [connection, glyph] of [
      ['ready', '●'],
      ['connecting', '◐'],
      ['error', '○'],
    ] as const) {
      const { lastFrame } = render(
        <StatusBar target="t" breadcrumb={['patches']} connection={connection} width={40} />,
      );
      expect(lastFrame()).toContain(glyph);
    }
  });

  it('falls back to words, never glyphs, in plain mode', () => {
    const { lastFrame } = render(
      <PlainModeProvider plain>
        <StatusBar target="t" breadcrumb={['patches', 'Home']} connection="error" width={40} />
      </PlainModeProvider>,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('offline');
    expect(frame).not.toContain('○');
    expect(frame).toContain('patches > Home');
  });

  it('renders the unread pill only when the count is greater than zero', () => {
    const withCount = render(
      <StatusBar
        target="t"
        breadcrumb={['patches']}
        connection="ready"
        width={40}
        unreadCount={3}
      />,
    );
    expect(withCount.lastFrame()).toContain('✉ 3');

    const zero = render(
      <StatusBar
        target="t"
        breadcrumb={['patches']}
        connection="ready"
        width={40}
        unreadCount={0}
      />,
    );
    expect(zero.lastFrame()).not.toContain('✉');

    const signedOut = render(
      <StatusBar target="t" breadcrumb={['patches']} connection="ready" width={40} />,
    );
    expect(signedOut.lastFrame()).not.toContain('✉');
  });

  it('shows a bounded spinner in the connection slot while refreshing, never the dot', () => {
    const { lastFrame } = render(
      <StatusBar target="t" breadcrumb={['patches']} connection="ready" width={40} refreshing />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).not.toContain('●');
  });

  it('shows the handle when signed in, omits it when signed out', () => {
    const signedIn = render(
      <StatusBar
        target="t"
        breadcrumb={['patches']}
        connection="ready"
        width={40}
        handle="alice"
      />,
    );
    expect(signedIn.lastFrame()).toContain('@alice');

    const signedOut = render(
      <StatusBar target="t" breadcrumb={['patches']} connection="ready" width={40} />,
    );
    expect(signedOut.lastFrame()).not.toContain('@');
  });

  it('emits zero ANSI colour codes under mono theme while keeping content readable', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(
      <StatusBar
        target="patches.social"
        breadcrumb={['patches', 'Local']}
        connection="error"
        handle="alice"
        unreadCount={2}
        width={80}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('patches › Local');
    expect(frame).toContain('@alice');
    expect(frame).toContain('✉ 2');
    expect(hasColorSgr(frame)).toBe(false);
  });
});

describe('HintLine', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('is exactly one row, truncated to width, never wrapping', () => {
    const { lastFrame } = render(
      <HintLine keys={['j/k move', 'Enter thread', 'c post', 'r reply', '? help']} width={20} />,
    );
    const lines = (lastFrame() ?? '').split('\n');
    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0] ?? '')).toBeLessThanOrEqual(20);
  });

  it('emits zero ANSI colour codes under mono theme', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(<HintLine keys={['? help', 'q quit']} width={40} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('? help');
    expect(hasColorSgr(frame)).toBe(false);
  });
});
