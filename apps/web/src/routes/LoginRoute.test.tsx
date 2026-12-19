import { Code, ConnectError } from '@connectrpc/connect';
import type { PatchesApi } from '@patches/client';
import { PasswordAuthMode } from '@patches/proto/es';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetAuthPolicy = vi.fn();
const mockLogin = vi.fn();
const mockRecoveryLogin = vi.fn();
const mockBeginPasskeyLogin = vi.fn();
const mockBeginDeviceLink = vi.fn();
const mockBeginGitHubLogin = vi.fn();
const mockBeginOidcLogin = vi.fn();

vi.mock('../api/client.js', () => ({
  api: {
    auth: {
      getAuthPolicy: mockGetAuthPolicy,
      login: mockLogin,
      recoveryLogin: mockRecoveryLogin,
      beginPasskeyLogin: mockBeginPasskeyLogin,
      beginDeviceLink: mockBeginDeviceLink,
      beginGitHubLogin: mockBeginGitHubLogin,
      beginOidcLogin: mockBeginOidcLogin,
    },
  } as unknown as PatchesApi,
  establishSession: vi.fn(),
}));

const { LoginRoute } = await import('./LoginRoute.js');

function renderLogin(): ReturnType<typeof render> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={['/login']}>
        <LoginRoute />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(tree);
}

describe('LoginRoute keyboard and accessibility behavior', () => {
  beforeEach(() => {
    mockGetAuthPolicy.mockResolvedValue({
      passwordAuth: PasswordAuthMode.OPTIONAL,
      githubAuth: true,
      oidcProviders: [
        { $typeName: 'patches.v1.OidcProviderInfo', id: 'synth-lab', displayName: 'SynthLab' },
      ],
    });
  });

  afterEach(() => {
    mockGetAuthPolicy.mockReset();
    mockLogin.mockReset();
    mockRecoveryLogin.mockReset();
    mockBeginPasskeyLogin.mockReset();
    mockBeginDeviceLink.mockReset();
    mockBeginGitHubLogin.mockReset();
    mockBeginOidcLogin.mockReset();
  });

  it('does not steal focus on mount and orders the recovery toggle immediately after the form', async () => {
    renderLogin();
    expect(document.activeElement).toBe(document.body);

    expect(await screen.findByRole('button', { name: 'Sign in with GitHub' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with SynthLab' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign in with a passkey' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve from your terminal' })).toBeInTheDocument();

    const submitButton = screen.getByRole('button', { name: 'Sign in' });
    const recoveryToggle = screen.getByRole('button', { name: 'Use a recovery code instead' });
    const passkeyButton = screen.getByRole('button', { name: 'Sign in with a passkey' });

    expect(submitButton.compareDocumentPosition(recoveryToggle)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(recoveryToggle.compareDocumentPosition(passkeyButton)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('announces and focuses login errors and links inputs via aria-invalid and aria-describedby', async () => {
    mockLogin.mockRejectedValue(new ConnectError('invalid credentials', Code.Unauthenticated));
    renderLogin();

    fireEvent.change(screen.getByLabelText('Email or handle'), { target: { value: 'synth_user' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-secret-00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('id', 'login-error');
    expect(alert).toHaveTextContent('Wrong handle/email or password.');
    await waitFor(() => expect(document.activeElement).toBe(alert));

    expect(screen.getByLabelText('Email or handle')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Email or handle')).toHaveAttribute(
      'aria-describedby',
      'login-error',
    );
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Password')).toHaveAttribute('aria-describedby', 'login-error');
  });

  it('resets stale errors and shifts focus cleanly when toggling password and recovery code modes', async () => {
    mockLogin.mockRejectedValue(new ConnectError('invalid credentials', Code.Unauthenticated));
    mockRecoveryLogin.mockRejectedValue(
      new ConnectError('invalid credentials', Code.Unauthenticated),
    );
    renderLogin();

    fireEvent.change(screen.getByLabelText('Email or handle'), { target: { value: 'synth_user' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-secret-00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: 'Use a recovery code instead' }));

    const recoveryInput = screen.getByLabelText('Recovery code');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(recoveryInput);

    fireEvent.change(recoveryInput, { target: { value: 'SYNTH-BAD-CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with recovery code' }));
    await screen.findByRole('alert');

    fireEvent.click(screen.getByRole('button', { name: 'Use a password instead' }));

    const passwordInput = screen.getByLabelText('Password');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(passwordInput);
    expect(passwordInput).not.toHaveAttribute('aria-invalid');
  });
});
