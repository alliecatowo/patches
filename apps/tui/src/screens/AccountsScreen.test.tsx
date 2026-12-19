import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import type { ActiveSession } from '../auth/session.js';
import { makeActor, makeCredential } from '../test/wire-fixtures.js';
import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { AccountsScreen } from './AccountsScreen.js';

const KEY = { enter: '\r', escape: '\u001b' } as const;

const session = {
  nodeOrigin: 'patches.test',
  userId: 'actor-1',
  actor: makeActor({ id: 'actor-1', handle: 'alice' }),
  accessToken: 'token-1',
  accessExpiresAt: new Date(Date.now() + 60_000),
  refreshToken: 'r',
  refreshExpiresAt: new Date(Date.now() + 60_000),
  emailVerified: true,
} as ActiveSession;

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

describe('AccountsScreen accessibility and escape-trap fixes', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('catches rejected onEnrollE2ee promises and guards mid-flight Esc during enrollment', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const api = {
      target: 'patches.test',
      listCredentials: vi.fn().mockResolvedValue({ credentials: [] }),
    } as unknown as PatchesApi;
    let rejectEnroll: ((error: Error) => void) | undefined;
    const onEnrollE2ee = vi.fn(
      () =>
        new Promise<{ ok: boolean; copy: string }>((_resolve, reject) => {
          rejectEnroll = reject;
        }),
    );
    const onBack = vi.fn();

    const { lastFrame, stdin } = render(
      <AccountsScreen
        api={api}
        env={{}}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onEnrollE2ee={onEnrollE2ee}
        onLogout={() => {}}
        onResendVerification={() => {}}
        onBack={onBack}
      />,
    );

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('not enrolled for encrypted messages yet');
      expect(hasColorSgr(frame)).toBe(false);
    });

    stdin.write('e');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('Enroll THIS computer'));
    stdin.write(KEY.enter);
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('Enrolling this device…'));

    stdin.write(KEY.escape);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onBack).not.toHaveBeenCalled();

    rejectEnroll?.(new Error('vault failed'));
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('vault failed'));

    stdin.write(KEY.escape);
    await vi.waitFor(() => expect(lastFrame() ?? '').not.toContain('vault failed'));
    expect(onBack).not.toHaveBeenCalled();
  });

  it('renders credentials load error hint and retries cleanly on r', async () => {
    const listCredentials = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 14 }))
      .mockResolvedValueOnce({
        credentials: [makeCredential({ id: 'c-1', label: 'recovered-key' })],
      });
    const api = { target: 'patches.test', listCredentials } as unknown as PatchesApi;

    const { lastFrame, stdin } = render(
      <AccountsScreen
        api={api}
        env={{}}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        onLogout={() => {}}
        onResendVerification={() => {}}
        onBack={() => {}}
      />,
    );

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain("Can't reach the Patches server at patches.test.");
      expect(frame).toContain('Check that it is running');
      expect(frame).toContain('r retry · Esc back');
    });

    stdin.write('r');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('recovered-key'));
    expect(listCredentials).toHaveBeenCalledTimes(2);
  });
});
