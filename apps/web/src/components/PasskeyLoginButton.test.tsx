import { Code, ConnectError } from '@connectrpc/connect';
import type { PatchesApi } from '@patches/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockBeginPasskeyLogin = vi.fn();
const mockCompletePasskeyLogin = vi.fn();

vi.mock('../api/client.js', () => ({
  api: {
    auth: {
      beginPasskeyLogin: mockBeginPasskeyLogin,
      completePasskeyLogin: mockCompletePasskeyLogin,
    },
  } as unknown as PatchesApi,
  establishSession: vi.fn(),
}));

const { PasskeyLoginButton } = await import('./PasskeyLoginButton.js');

function renderButton(): ReturnType<typeof render> {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree: ReactElement = (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <PasskeyLoginButton />
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(tree);
}

describe('PasskeyLoginButton accessibility', () => {
  afterEach(() => {
    mockBeginPasskeyLogin.mockReset();
    mockCompletePasskeyLogin.mockReset();
  });

  it('announces and focuses the error alert when passkey login fails', async () => {
    mockBeginPasskeyLogin.mockRejectedValue(
      new ConnectError('passkey unavailable', Code.FailedPrecondition),
    );
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a passkey' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('passkey unavailable');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
});
