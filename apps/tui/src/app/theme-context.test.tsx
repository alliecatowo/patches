import { Text } from 'ink';
import { render } from 'ink-testing-library';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StatusBar } from '../components/StatusBar.js';
import { getActiveThemeDefinition, setActiveTheme, theme, useToneProps } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { ActiveThemeProvider, useThemeColor } from './theme-context.js';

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

function Probe(): ReactElement {
  const ctxAccent = useThemeColor('accent') ?? 'none';
  const toneColor = useToneProps();
  const reactiveAccent = toneColor('accent').color ?? 'none';
  return <Text>{`ctx=${ctxAccent} tone=${reactiveAccent} legacy=${theme.accent || 'empty'}`}</Text>;
}

describe('ActiveThemeProvider', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('synchronizes the theme singleton on mount and runtime theme updates', async () => {
    const { lastFrame, rerender } = render(
      <ActiveThemeProvider theme={BUILT_IN_THEMES.paper}>
        <Probe />
      </ActiveThemeProvider>,
    );

    await vi.waitFor(() => {
      expect(getActiveThemeDefinition().name).toBe('paper');
      expect(lastFrame() ?? '').toContain(`tone=${BUILT_IN_THEMES.paper.colors.accent}`);
    });

    rerender(
      <ActiveThemeProvider theme={BUILT_IN_THEMES.mono}>
        <Probe />
      </ActiveThemeProvider>,
    );

    await vi.waitFor(() => {
      expect(getActiveThemeDefinition().name).toBe('mono');
      const frame = lastFrame() ?? '';
      expect(frame).toContain('ctx=none');
      expect(frame).toContain('tone=none');
      expect(frame).toContain('legacy=empty');
    });
  });

  it('repaints a StatusBar child (which does not read ActiveThemeContext) to 0 ANSI colours on runtime switch to mono', async () => {
    // Keep the exact same child element reference across rerenders to prove React's
    // children-reference bailout cannot leave StatusBar painted in stale colours.
    const statusBar = (
      <StatusBar
        target="patches.social"
        breadcrumb={['patches', 'Local']}
        connection="error"
        handle="alice"
        unreadCount={2}
        width={80}
      />
    );

    const { lastFrame, rerender } = render(
      <ActiveThemeProvider theme={BUILT_IN_THEMES.patches}>{statusBar}</ActiveThemeProvider>,
    );

    await vi.waitFor(() => {
      const coloredFrame = lastFrame() ?? '';
      expect(coloredFrame).toContain('patches › Local');
      expect(hasColorSgr(coloredFrame)).toBe(true);
    });

    rerender(<ActiveThemeProvider theme={BUILT_IN_THEMES.mono}>{statusBar}</ActiveThemeProvider>);

    await vi.waitFor(() => {
      const monoFrame = lastFrame() ?? '';
      expect(monoFrame).toContain('patches › Local');
      expect(monoFrame).toContain('@alice');
      expect(hasColorSgr(monoFrame)).toBe(false);
    });
  });

  it('repaints StatusBar to 0 ANSI colours when mounted directly under mono theme', async () => {
    const { lastFrame } = render(
      <ActiveThemeProvider theme={BUILT_IN_THEMES.mono}>
        <StatusBar
          target="patches.social"
          breadcrumb={['patches', 'Local']}
          connection="ready"
          width={80}
        />
      </ActiveThemeProvider>,
    );

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('patches › Local');
      expect(hasColorSgr(frame)).toBe(false);
    });
  });

  it('returns undefined from useThemeColor under terminal theme', () => {
    const { lastFrame } = render(
      <ActiveThemeProvider theme={BUILT_IN_THEMES.terminal}>
        <Probe />
      </ActiveThemeProvider>,
    );
    expect(lastFrame() ?? '').toContain('ctx=none');
  });
});
