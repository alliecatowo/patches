import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';

import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { resolvePageTheme } from '../pages/render/theme.js';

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

function Boom(): never {
  throw new Error('boom');
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('renders children normally', () => {
    const { lastFrame } = render(
      <ErrorBoundary>
        <Text>fine</Text>
      </ErrorBoundary>,
    );
    expect(lastFrame()).toBe('fine');
  });

  it('shows a fallback instead of crashing when a child throws', () => {
    const { lastFrame } = render(
      <ErrorBoundary message="could not be displayed">
        <Boom />
      </ErrorBoundary>,
    );
    expect(lastFrame()).toContain('could not be displayed');
  });

  it('emits zero ANSI colour codes in its fallback under mono theme', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(
      <ErrorBoundary message="monochrome crash fallback">
        <Boom />
      </ErrorBoundary>,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('monochrome crash fallback');
    expect(hasColorSgr(frame)).toBe(false);
  });
});

describe('hostile page theme', () => {
  it('drops a non-colour accent and renders safely through Ink', () => {
    const resolved = resolvePageTheme({ accent: 'level' }, false);
    expect(resolved.accent).toBeUndefined();
    const { lastFrame } = render(
      <Text {...(resolved.accent === undefined ? {} : { color: resolved.accent })}>ok</Text>,
    );
    expect(lastFrame()).toBe('ok');
  });
});
