import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { LinkThisDeviceScreen } from './LinkThisDeviceScreen.js';

const KEY = { enter: '\r', escape: '\u001b' } as const;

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

describe('LinkThisDeviceScreen', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('requires explicit y (never Enter) to confirm identity rotation and emits zero colours under mono', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const onRotateRoot = vi.fn().mockResolvedValue({ generation: 2, planned: false });
    const { lastFrame, stdin } = render(
      <LinkThisDeviceScreen
        isActive
        onBeginLink={vi.fn()}
        onPollLink={vi.fn()}
        onRotateRoot={onRotateRoot}
        onDone={() => {}}
        onBack={() => {}}
      />,
    );

    expect(hasColorSgr(lastFrame() ?? '')).toBe(false);
    stdin.write('r');
    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('y start a new identity · n/Esc cancel');
      expect(frame).not.toContain('y/Enter');
      expect(hasColorSgr(frame)).toBe(false);
    });

    // Accidental Enter must NOT trigger destructive rotation.
    stdin.write(KEY.enter);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onRotateRoot).not.toHaveBeenCalled();

    // Explicit y triggers rotation.
    stdin.write('y');
    await vi.waitFor(() => expect(onRotateRoot).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('generation 2'));
  });

  it('allows retrying device linking with r from link-error', async () => {
    const onBeginLink = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary relay error'))
      .mockResolvedValueOnce({
        linkId: 'link-2',
        sas: '1111-2222-3333-4444-5555',
        expiresAtMs: Date.now() + 60_000,
      });

    const { lastFrame, stdin } = render(
      <LinkThisDeviceScreen
        isActive
        onBeginLink={onBeginLink}
        onPollLink={vi.fn().mockResolvedValue('pending')}
        onRotateRoot={vi.fn()}
        onDone={() => {}}
        onBack={() => {}}
      />,
    );

    stdin.write('l');
    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('temporary relay error');
      expect(frame).toContain('r retry · Esc back');
    });

    stdin.write('r');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('1111'));
    expect(onBeginLink).toHaveBeenCalledTimes(2);
  });
});
