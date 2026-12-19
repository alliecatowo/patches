/**
 * B-107 — the enrollment entry points on `:devices` and `:accounts`: capability
 * gating (`GetE2eeCapability`), explicit confirm, progress, and the ADR 0020 §3
 * peer-warning copy surfaced with the result.
 */
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { stripSgr } from './ansi.js';
import type { ActiveSession } from '../src/auth/session.js';
import { makeActor } from '../src/test/wire-fixtures.js';
import { DevicesScreen } from '../src/screens/DevicesScreen.js';
import { AccountsScreen } from '../src/screens/AccountsScreen.js';
import { ENROLLMENT_PEER_WARNING_COPY } from '../src/e2ee/enrollment.js';
import { DeviceLinkError } from '../src/e2ee/device-link.js';
import type { PatchesApi } from '../src/api/client.js';
import { setActiveTheme } from '../src/theme/index.js';
import { BUILT_IN_THEMES } from '../src/theme/themes/registry.js';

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

async function waitForFrame(lastFrame: () => string | undefined, text: string): Promise<string> {
  const deadline = Date.now() + 2_000;
  let frame = stripSgr(lastFrame() ?? '');
  while (!frame.includes(text)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${text}. Last frame:\n${frame}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    frame = stripSgr(lastFrame() ?? '');
  }
  return frame;
}

function devicesApi(): PatchesApi {
  return {
    target: 'patches.test',
    getDeviceRoster: vi.fn(() =>
      Promise.resolve({
        roster: undefined,
        certificates: [
          {
            deviceId: 'device-aaa',
            actorId: 'actor-1',
            rootGeneration: 1,
            status: 1,
          },
        ],
      }),
    ),
  } as unknown as PatchesApi;
}

function accountsApi(): PatchesApi {
  return {
    target: 'patches.test',
    listCredentials: vi.fn(() => Promise.resolve({ credentials: [] })),
  } as unknown as PatchesApi;
}

function enrollOutcomeOk() {
  return () =>
    Promise.resolve({
      ok: true,
      copy: 'This device is enrolled for end-to-end encrypted messages.',
      peerWarning: ENROLLMENT_PEER_WARNING_COPY,
    });
}

describe('DevicesScreen enrollment entry point (B-107)', () => {
  it('offers enroll where the capability allows, confirms, then shows the peer warning', async () => {
    const api = devicesApi();
    const onEnrollE2ee = vi.fn(enrollOutcomeOk());
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onEnrollE2ee={onEnrollE2ee}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    expect(stripSgr(lastFrame() ?? '')).toContain('e enroll this device');

    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    // The confirm states the key boundary before anything runs.
    expect(stripSgr(lastFrame() ?? '')).toContain('never leave');
    stdin.write('y');
    await waitForFrame(lastFrame, 'new-device security notice');

    expect(onEnrollE2ee).toHaveBeenCalledTimes(1);
    const frame = stripSgr(lastFrame() ?? '');
    expect(frame).toContain('enrolled for end-to-end encrypted messages');
    // ADR 0020 §3: the visible-security-event warning is on the result, not in help.
    expect(frame).toContain('safety number');
  });

  it('hides the entry point when the node reports E2EE disabled', async () => {
    const api = devicesApi();
    const onEnrollE2ee = vi.fn(enrollOutcomeOk());
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={1}
        onEnrollE2ee={onEnrollE2ee}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    expect(stripSgr(lastFrame() ?? '')).not.toContain('e enroll this device');
    stdin.write('e');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stripSgr(lastFrame() ?? '')).not.toContain('Enroll THIS computer');
    expect(onEnrollE2ee).not.toHaveBeenCalled();
  });

  it('marks the row that is THIS machine once enrolled', async () => {
    const api = devicesApi();
    const { lastFrame } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        thisDeviceId="device-aaa"
        onBack={() => {}}
      />,
    );
    const frame = await waitForFrame(lastFrame, 'device-aaa');
    expect(frame).toContain('(this device)');
  });

  it('renders a refusal honestly when enrollment is not possible here', async () => {
    const api = devicesApi();
    const onEnrollE2ee = vi.fn(() =>
      Promise.resolve({
        ok: false,
        copy:
          'This account already has a messaging identity published from another device, and ' +
          'this computer does not hold its authority key.',
      }),
    );
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onEnrollE2ee={onEnrollE2ee}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    stdin.write('y');
    await waitForFrame(lastFrame, 'authority key');
    expect(stripSgr(lastFrame() ?? '')).not.toContain('security notice');
  });
});

describe('AccountsScreen enrollment entry point (B-107)', () => {
  it('shows the encrypted-device flow behind an explicit confirm and the peer warning', async () => {
    const api = accountsApi();
    const onEnrollE2ee = vi.fn(enrollOutcomeOk());
    const { lastFrame, stdin } = render(
      <AccountsScreen
        api={api}
        env={{}}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={4}
        onOpenDevices={() => {}}
        onEnrollE2ee={onEnrollE2ee}
        onLogout={() => {}}
        onResendVerification={() => {}}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'not enrolled for encrypted messages yet');
    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    stdin.write(KEY.enter);
    await waitForFrame(lastFrame, 'new-device security notice');
    expect(onEnrollE2ee).toHaveBeenCalledTimes(1);
    expect(stripSgr(lastFrame() ?? '')).toContain('enrolled for end-to-end encrypted messages');
  });

  it('states the enrolled device instead of offering re-enrollment', async () => {
    const api = accountsApi();
    const onEnrollE2ee = vi.fn(enrollOutcomeOk());
    const { lastFrame, stdin } = render(
      <AccountsScreen
        api={api}
        env={{}}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        e2eeEnrolledDeviceId="device-aaa"
        onOpenDevices={() => {}}
        onEnrollE2ee={onEnrollE2ee}
        onLogout={() => {}}
        onResendVerification={() => {}}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'Encrypted-messaging device enrolled here');
    expect(stripSgr(lastFrame() ?? '')).toContain('D devices');
    stdin.write('e');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stripSgr(lastFrame() ?? '')).not.toContain('Enroll THIS computer');
    expect(onEnrollE2ee).not.toHaveBeenCalled();
  });
});

describe('ADR 0037 needs-authority hand-off', () => {
  it('DevicesScreen hands off to the link/rotate chooser instead of rendering a dead end', async () => {
    const api = devicesApi();
    const onEnrollE2ee = vi.fn(() =>
      Promise.resolve({
        ok: false,
        copy: 'This account already has a messaging identity published from another device.',
        needsAuthority: true,
      }),
    );
    const onNeedsAuthority = vi.fn();
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onEnrollE2ee={onEnrollE2ee}
        onNeedsAuthority={onNeedsAuthority}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    stdin.write('y');
    await vi.waitFor(() => expect(onNeedsAuthority).toHaveBeenCalledTimes(1));
    expect(stripSgr(lastFrame() ?? '')).not.toContain('does not hold its authority key');
  });

  it('AccountsScreen hands off to the link/rotate chooser too', async () => {
    const api = accountsApi();
    const onEnrollE2ee = vi.fn(() =>
      Promise.resolve({ ok: false, copy: 'needs authority', needsAuthority: true }),
    );
    const onNeedsAuthority = vi.fn();
    const { lastFrame, stdin } = render(
      <AccountsScreen
        api={api}
        env={{}}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={4}
        onOpenDevices={() => {}}
        onEnrollE2ee={onEnrollE2ee}
        onNeedsAuthority={onNeedsAuthority}
        onLogout={() => {}}
        onResendVerification={() => {}}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'not enrolled for encrypted messages yet');
    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    stdin.write(KEY.enter);
    await vi.waitFor(() => expect(onNeedsAuthority).toHaveBeenCalledTimes(1));
  });
});

describe('DevicesScreen pending link requests (ADR 0037 §1 step 2)', () => {
  const pendingLink = {
    linkId: 'link-1',
    deviceId: 'device-bbb-new',
    sas: '0001-0002-0003-0004-0005',
    expiresAtMs: Date.now() + 5 * 60_000,
  };

  it('approves a link once the SAS is confirmed to match', async () => {
    const api = devicesApi();
    const onApproveLink = vi.fn(() => Promise.resolve(undefined));
    const onListPendingLinks = vi.fn(() => Promise.resolve([pendingLink]));
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onListPendingLinks={onListPendingLinks}
        onApproveLink={onApproveLink}
        onDiscardLink={() => Promise.resolve(undefined)}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, '0001-0002-0003-0004-0005');
    stdin.write('a');
    await waitForFrame(lastFrame, 'Does the code on the other device match?');
    stdin.write('y');
    await vi.waitFor(() => expect(onApproveLink).toHaveBeenCalledWith('link-1'));
    await waitForFrame(lastFrame, 'Linked device device-bbb-new');
  });

  it('discards a mismatched link and never approves it', async () => {
    const api = devicesApi();
    const onApproveLink = vi.fn(() => Promise.resolve(undefined));
    const onDiscardLink = vi.fn(() => Promise.resolve(undefined));
    const onListPendingLinks = vi.fn(() => Promise.resolve([pendingLink]));
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onListPendingLinks={onListPendingLinks}
        onApproveLink={onApproveLink}
        onDiscardLink={onDiscardLink}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, '0001-0002-0003-0004-0005');
    stdin.write('a');
    await waitForFrame(lastFrame, 'Does the code on the other device match?');
    stdin.write('n');
    await vi.waitFor(() => expect(onDiscardLink).toHaveBeenCalledWith('link-1'));
    await waitForFrame(lastFrame, 'Nothing was approved');
    expect(onApproveLink).not.toHaveBeenCalled();
  });

  it('renders the not-authority copy when this device holds no root key', async () => {
    const api = devicesApi();
    const onListPendingLinks = vi.fn(() => Promise.reject(new DeviceLinkError('not-authority')));
    const { lastFrame } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onListPendingLinks={onListPendingLinks}
        onApproveLink={() => Promise.resolve(undefined)}
        onDiscardLink={() => Promise.resolve(undefined)}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, 'cannot approve links');
  });

  it('does not discard a pending link when Enter is pressed', async () => {
    const api = devicesApi();
    const onApproveLink = vi.fn(() => Promise.resolve(undefined));
    const onDiscardLink = vi.fn(() => Promise.resolve(undefined));
    const onListPendingLinks = vi.fn(() => Promise.resolve([pendingLink]));
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onListPendingLinks={onListPendingLinks}
        onApproveLink={onApproveLink}
        onDiscardLink={onDiscardLink}
        onBack={() => {}}
      />,
    );
    await waitForFrame(lastFrame, '0001-0002-0003-0004-0005');
    stdin.write('a');
    await waitForFrame(lastFrame, 'y approve · n discard · Esc back');
    stdin.write(KEY.enter);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(onDiscardLink).not.toHaveBeenCalled();
    expect(onApproveLink).not.toHaveBeenCalled();
    expect(stripSgr(lastFrame() ?? '')).toContain('Does the code on the other device match?');
  });
});

describe('DevicesScreen accessibility and escape-trap fixes', () => {
  afterEach(() => {
    setActiveTheme(BUILT_IN_THEMES.patches);
  });

  it('keeps local state and stays on DevicesScreen when Esc is pressed on offering_wipe', async () => {
    const api = {
      ...devicesApi(),
      revokeDevice: vi.fn(() => Promise.resolve({})),
    } as unknown as PatchesApi;
    const onWipeE2ee = vi.fn(() => Promise.resolve(undefined));
    const onBack = vi.fn();
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        onWipeE2ee={onWipeE2ee}
        onBack={onBack}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    stdin.write('v');
    await waitForFrame(lastFrame, 'Revoke device device-aaa?');
    stdin.write('y');
    await waitForFrame(lastFrame, 'Revoked device device-aaa');
    // Dismiss done -> offering_wipe
    stdin.write(' ');
    await waitForFrame(lastFrame, 'Also erase THIS computer');
    stdin.write(KEY.escape);
    await waitForFrame(lastFrame, 'j/k select · v revoke');
    expect(onWipeE2ee).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
  });

  it('ignores Esc while enrollment is in flight and catches rejected enrollment promises', async () => {
    const api = devicesApi();
    let rejectEnroll: ((error: Error) => void) | undefined;
    const onEnrollE2ee = vi.fn(
      () =>
        new Promise<{ ok: boolean; copy: string }>((_resolve, reject) => {
          rejectEnroll = reject;
        }),
    );
    const onBack = vi.fn();
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        onEnrollE2ee={onEnrollE2ee}
        onBack={onBack}
      />,
    );
    await waitForFrame(lastFrame, 'device-aaa');
    stdin.write('e');
    await waitForFrame(lastFrame, 'Enroll THIS computer');
    stdin.write('y');
    await waitForFrame(lastFrame, 'Enrolling this device...');

    stdin.write(KEY.escape);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(onBack).not.toHaveBeenCalled();

    rejectEnroll?.(new Error('vault unavailable'));
    await waitForFrame(lastFrame, 'vault unavailable');

    // Keys are unlocked again after error; Esc dismisses error instead of staying wedged.
    stdin.write(KEY.escape);
    await waitForFrame(lastFrame, 'j/k select · v revoke');
    expect(onBack).not.toHaveBeenCalled();
  });

  it('hides the enroll hint once thisDeviceId is already enrolled', async () => {
    const api = devicesApi();
    const { lastFrame } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        e2eeCapabilityState={5}
        thisDeviceId="device-aaa"
        onEnrollE2ee={vi.fn(enrollOutcomeOk())}
        onBack={() => {}}
      />,
    );
    const frame = await waitForFrame(lastFrame, '(this device)');
    expect(frame).not.toContain('e enroll this device');
  });

  it('renders error hint and retries loading devices on r', async () => {
    const getDeviceRoster = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('down'), { code: 14 }))
      .mockResolvedValueOnce({
        roster: undefined,
        certificates: [
          {
            deviceId: 'device-recovered',
            actorId: 'actor-1',
            rootGeneration: 1,
            status: 1,
          },
        ],
      });
    const api = { target: 'patches.test', getDeviceRoster } as unknown as PatchesApi;
    const { lastFrame, stdin } = render(
      <DevicesScreen
        api={api}
        session={session}
        isActive
        ensureAccessToken={() => Promise.resolve('token-1')}
        onBack={() => {}}
      />,
    );
    const errFrame = await waitForFrame(lastFrame, 'r retry · Esc back');
    expect(errFrame).toContain('Check that it is running');
    stdin.write('r');
    await waitForFrame(lastFrame, 'device-recovered');
    expect(getDeviceRoster).toHaveBeenCalledTimes(2);
  });
});
