import { render } from 'ink-testing-library';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PatchesApi } from '../api/client.js';
import { PASSWORD_AUTH_MODE } from '../api/wire/enums.js';
import type { SessionManager } from '../auth/session.js';
import { setActiveTheme } from '../theme/index.js';
import { BUILT_IN_THEMES } from '../theme/themes/registry.js';
import { LoginScreen } from './LoginScreen.js';

const KEY = { enter: '\r', tab: '\t', escape: '\u001b' } as const;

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

function makeApi(passwordAuth: number = PASSWORD_AUTH_MODE.OPTIONAL): PatchesApi {
  return {
    target: '127.0.0.1:50051',
    getAuthPolicy: vi.fn().mockResolvedValue({
      passwordAuth,
      githubAuth: false,
      oidcProviders: [],
    }),
  } as unknown as PatchesApi;
}

function makeSessionManager(
  loginWithPassword = vi.fn().mockRejectedValue(Object.assign(new Error('down'), { code: 14 })),
): SessionManager {
  return {
    loginWithPassword,
  } as unknown as SessionManager;
}

describe('LoginScreen', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('shows explicit validation error + hint on empty submit, moves focus to empty field, and emits zero ANSI colours under mono', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const loginWithPassword = vi.fn();
    const { lastFrame, stdin } = render(
      <LoginScreen
        api={makeApi()}
        sessionManager={makeSessionManager(loginWithPassword)}
        env={{}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isActive
      />,
    );

    const initial = lastFrame() ?? '';
    expect(initial).toContain('> email or handle');
    expect(initial).toContain('New here? Run `patches register` in a terminal.');
    expect(hasColorSgr(initial)).toBe(false);

    // First Enter advances to password; second Enter validates instead of silent no-op.
    stdin.write(KEY.enter);
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('> password'));
    stdin.write(KEY.enter);

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Enter both your email or handle and password.');
      expect(frame).toContain('Tab switches fields; Esc cancels.');
      // Focus returns to the empty emailOrHandle field.
      expect(frame).toContain('> email or handle');
      expect(hasColorSgr(frame)).toBe(false);
    });
    expect(loginWithPassword).not.toHaveBeenCalled();
  });

  it('renders error.hint beneath error.title when password login fails with a hint', async () => {
    const loginWithPassword = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('offline'), { code: 14 }));
    const { lastFrame, stdin } = render(
      <LoginScreen
        api={makeApi()}
        sessionManager={makeSessionManager(loginWithPassword)}
        env={{}}
        onCancel={() => {}}
        onSuccess={() => {}}
        isActive
      />,
    );

    stdin.write('synth_user');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('synth_user'));
    stdin.write(KEY.tab);
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('> password'));
    stdin.write('wrong-pass');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('**********'));
    stdin.write(KEY.enter);

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain("Can't reach the Patches server at 127.0.0.1:50051.");
      expect(frame).toContain('Check that it is running');
    });
  });

  it('lets the viewer fall back from an SSH error directly to password login with p', async () => {
    setActiveTheme(BUILT_IN_THEMES.mono);
    const { lastFrame, stdin } = render(
      <LoginScreen
        api={makeApi(PASSWORD_AUTH_MODE.OPTIONAL)}
        sessionManager={makeSessionManager()}
        env={{ SSH_AUTH_SOCK: '/tmp/nonexistent-patches-test.sock' }}
        onCancel={() => {}}
        onSuccess={() => {}}
        isActive
      />,
    );

    expect(lastFrame() ?? '').toContain('(p)assword or (s)sh key?');
    expect(lastFrame() ?? '').toContain('New here? Run `patches register` in a terminal.');

    stdin.write('s');
    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Could not reach the SSH agent');
      expect(frame).toContain('r retry · p password · Esc cancel');
      expect(hasColorSgr(frame)).toBe(false);
    });

    stdin.write('p');
    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('> email or handle');
      expect(frame).toContain('password');
      expect(hasColorSgr(frame)).toBe(false);
    });
  });

  it('auto-switches to SSH cleanly under StrictMode when PASSWORD_AUTH_MODE.OFF and hides p fallback', async () => {
    const api = makeApi(PASSWORD_AUTH_MODE.OFF);
    const { lastFrame, stdin } = render(
      <StrictMode>
        <LoginScreen
          api={api}
          sessionManager={makeSessionManager()}
          env={{ SSH_AUTH_SOCK: '/tmp/nonexistent-patches-strict.sock' }}
          onCancel={() => {}}
          onSuccess={() => {}}
          isActive
        />
      </StrictMode>,
    );

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Could not reach the SSH agent');
      expect(frame).toContain('r retry · Esc cancel');
      expect(frame).not.toContain('p password');
    });

    stdin.write('p');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(lastFrame() ?? '').not.toContain('email or handle');
  });

  it('does not leave a blank SSH screen when slow getAuthPolicy resolves OFF after s -> error -> p', async () => {
    let resolvePolicy:
      | ((policy: { passwordAuth: number; githubAuth: boolean; oidcProviders: never[] }) => void)
      | undefined;
    const api = {
      target: '127.0.0.1:50051',
      getAuthPolicy: vi.fn(
        () =>
          new Promise<{ passwordAuth: number; githubAuth: boolean; oidcProviders: never[] }>(
            (resolve) => {
              resolvePolicy = resolve;
            },
          ),
      ),
    } as unknown as PatchesApi;

    const { lastFrame, stdin } = render(
      <LoginScreen
        api={api}
        sessionManager={makeSessionManager()}
        env={{ SSH_AUTH_SOCK: '/tmp/nonexistent-patches-slow-policy.sock' }}
        onCancel={() => {}}
        onSuccess={() => {}}
        isActive
      />,
    );

    // 1. User manually tries SSH before slow policy resolves -> hits SSH error.
    stdin.write('s');
    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Could not reach the SSH agent');
      expect(frame).toContain('r retry · p password · Esc cancel');
    });

    // 2. User falls back to password form.
    stdin.write('p');
    await vi.waitFor(() => expect(lastFrame() ?? '').toContain('> email or handle'));

    // 3. Slow policy now resolves PASSWORD_AUTH_MODE.OFF -> transitions back to SSH and
    //    re-attempts SSH cleanly rather than stranding the user on a blank idle SSH view.
    resolvePolicy?.({
      passwordAuth: PASSWORD_AUTH_MODE.OFF,
      githubAuth: false,
      oidcProviders: [],
    });

    await vi.waitFor(() => {
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Could not reach the SSH agent');
      expect(frame).toContain('r retry · Esc cancel');
      expect(frame).not.toContain('p password');
    });
  });
});
