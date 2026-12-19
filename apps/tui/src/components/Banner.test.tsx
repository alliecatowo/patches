import { render } from 'ink-testing-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setActiveTheme } from '../theme/index.js';
import { PlainModeProvider } from '../theme/plain-mode.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { Banner, StickyNewCount } from './Banner.js';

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

describe('Banner', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('is always exactly one row (the reserved notice row)', () => {
    const { lastFrame } = render(<Banner title="offline" retryAt={undefined} />);
    expect((lastFrame() ?? '').split('\n')).toHaveLength(1);
  });

  it('shows the title and the Ctrl+R hint', () => {
    const { lastFrame } = render(<Banner title="Can't reach the server." retryAt={undefined} />);
    expect(lastFrame()).toContain("Can't reach the server.");
    expect(lastFrame()).toContain('Ctrl+R');
  });

  it("renders FriendlyError's hint alongside the title", () => {
    const { lastFrame } = render(
      <Banner
        title="Can't reach the server."
        hint="Check that it is running."
        retryAt={undefined}
      />,
    );
    expect(lastFrame()).toContain("Can't reach the server.");
    expect(lastFrame()).toContain('Check that it is running.');
  });

  it('omits the hint segment entirely when none is given', () => {
    const { lastFrame } = render(<Banner title="offline" retryAt={undefined} />);
    expect(lastFrame()).toContain('offline · Ctrl+R retry');
  });

  it('counts down live to the scheduled retry', async () => {
    const { lastFrame } = render(<Banner title="offline" retryAt={4000} />);
    expect(lastFrame()).toContain('retrying in 4s');

    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(lastFrame()).toContain('retrying in 3s'));

    await vi.advanceTimersByTimeAsync(3000);
    await vi.waitFor(() => expect(lastFrame()).toContain('retrying in 0s'));
  });

  it('omits the countdown entirely for a non-retryable failure', () => {
    const { lastFrame } = render(<Banner title="permission denied" retryAt={undefined} />);
    expect(lastFrame()).not.toContain('retrying in');
  });

  it('drops the glyph in plain mode but keeps every word', () => {
    const rich = render(<Banner title="offline" retryAt={undefined} />).lastFrame() ?? '';
    const plainFrame =
      render(
        <PlainModeProvider plain>
          <Banner title="offline" retryAt={undefined} />
        </PlainModeProvider>,
      ).lastFrame() ?? '';
    expect(rich).toContain('●');
    expect(plainFrame).not.toContain('●');
    expect(plainFrame).toContain('offline');
    expect(plainFrame).toContain('Ctrl+R');
  });

  it('emits zero ANSI colour codes under mono theme', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(
      <Banner title="offline" hint="Check connection." retryAt={undefined} />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('offline');
    expect(frame).toContain('Check connection.');
    expect(hasColorSgr(frame)).toBe(false);
  });
});

describe('StickyNewCount', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });
  it('renders nothing at zero', () => {
    const { lastFrame } = render(<StickyNewCount count={0} />);
    expect(lastFrame()).toBe('');
  });

  it('shows the count and the default clear hint', () => {
    const { lastFrame } = render(<StickyNewCount count={7} />);
    expect(lastFrame()).toContain('7 new');
    expect(lastFrame()).toContain('g g');
    expect(lastFrame()).toContain('↑');
  });

  it('accepts a screen-specific clear hint', () => {
    const { lastFrame } = render(<StickyNewCount count={3} clearHint="Ctrl+R" />);
    expect(lastFrame()).toContain('Ctrl+R');
  });

  it('drops the glyph in plain mode but keeps the count and hint', () => {
    const { lastFrame } = render(
      <PlainModeProvider plain>
        <StickyNewCount count={2} />
      </PlainModeProvider>,
    );
    expect(lastFrame()).not.toContain('↑');
    expect(lastFrame()).toContain('2 new');
    expect(lastFrame()).toContain('g g');
  });

  it('emits zero ANSI colour codes under mono theme', () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame } = render(<StickyNewCount count={4} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('4 new');
    expect(hasColorSgr(frame)).toBe(false);
  });
});
