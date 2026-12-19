import { Code, ConnectError } from '@connectrpc/connect';
import type { PatchesApi } from '@patches/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockRegister = vi.fn();

vi.mock('../api/client.js', () => ({
  api: {
    node: { getNodePolicy: vi.fn().mockResolvedValue({ policy: undefined }) },
    auth: { getAuthPolicy: vi.fn().mockResolvedValue({}), register: mockRegister },
    privacy: { acknowledgePrivacyNotice: vi.fn() },
  } as unknown as PatchesApi,
  establishSession: vi.fn(),
}));

const { RegisterRoute, validateInviteCode } = await import('./RegisterRoute.js');

function renderAt(url: string): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <RegisterRoute />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('validateInviteCode', () => {
  it('accepts the url-safe codes the admin CLI mints', () => {
    expect(validateInviteCode('Zm9vYmFyLV9iYXo')).toBeNull();
  });

  it('rejects empty, oversized and non url-safe codes', () => {
    expect(validateInviteCode('   ')).not.toBeNull();
    expect(validateInviteCode('a'.repeat(201))).not.toBeNull();
    expect(validateInviteCode('abc def')).not.toBeNull();
    expect(validateInviteCode('abc/def')).not.toBeNull();
  });
});

describe('RegisterRoute invite links', () => {
  it('prefills the invite code from ?invite= and says so', () => {
    renderAt('/register?invite=Zm9vYmFy');
    expect(screen.getByLabelText('Invite code')).toHaveValue('Zm9vYmFy');
    expect(screen.getByText('Filled in from your invite link.')).toBeInTheDocument();
  });

  it('flags a malformed linked code and disables submit', () => {
    renderAt('/register?invite=not%20a%20code');
    expect(screen.getByRole('alert')).toHaveTextContent('Invite codes only use');
    expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled();
  });

  afterEach(() => {
    mockRegister.mockReset();
  });

  it('leaves the field empty and quiet without a link', () => {
    renderAt('/register');
    expect(screen.getByLabelText('Invite code')).toHaveValue('');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create account' })).toHaveAttribute(
      'aria-describedby',
      'reg-submit-hint',
    );
    fireEvent.blur(screen.getByLabelText('Invite code'));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter the invite code');
  });

  it('announces and focuses the top-level error alert when registration fails', async () => {
    mockRegister.mockRejectedValue(new ConnectError('invite code not found', Code.NotFound));
    renderAt('/register?invite=SYNTH-INVALID-00');

    fireEvent.change(screen.getByLabelText('Handle'), { target: { value: 'synth_user' } });
    fireEvent.change(screen.getByLabelText('Email'), {
      target: { value: 'synth-user@example.test' },
    });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'not-a-secret-00' } });
    fireEvent.click(screen.getByLabelText('I have read the privacy notice'));

    const submit = screen.getByRole('button', { name: 'Create account' });
    expect(submit).toBeEnabled();
    expect(submit).not.toHaveAttribute('aria-describedby');
    fireEvent.click(submit);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('id', 'reg-error');
    expect(alert).toHaveTextContent('invite code not found');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
});

describe('RegisterRoute DM disclosure (#178)', () => {
  it('promises encryption only where the node offers DMs, and states the metadata limit', () => {
    renderAt('/register');
    const statement = screen.getByText(/Where this node offers direct messages/);
    expect(statement).toHaveTextContent(
      'Where this node offers direct messages, they are end-to-end encrypted: this node cannot read them, but it can see who you message and when. There is no unencrypted fallback.',
    );
    expect(document.body).not.toHaveTextContent(/server-visible|operators can read|private/i);
  });
});
