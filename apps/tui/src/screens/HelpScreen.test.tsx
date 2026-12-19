import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';

import { createKeyLayerStack, KeyLayerProvider } from '../app/input.js';
import { ContentSizeProvider } from '../app/layout.js';
import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { HelpScreen } from './HelpScreen.js';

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

describe('HelpScreen', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('includes offline error hint in ServerSummary and emits zero ANSI colour codes under mono', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const stack = createKeyLayerStack();
    const { lastFrame } = render(
      <KeyLayerProvider stack={stack}>
        <ContentSizeProvider size={{ rows: 20, columns: 160 }}>
          <HelpScreen
            target="node.test"
            serverInfo={{
              status: 'error',
              error: {
                title: 'Server unreachable.',
                hint: 'Check that it is running.',
                retryable: true,
                code: 14,
              },
            }}
            contextScreen="local"
            isActive
            onClose={() => {}}
          />
        </ContentSizeProvider>
      </KeyLayerProvider>,
    );

    const frame = lastFrame() ?? '';
    expect(frame).toContain('offline —');
    expect(frame).toContain('Check that it is running.');
    expect(frame).toContain('Here — Local');
    expect(hasColorSgr(frame)).toBe(false);
  });
});
