import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockRequestInvite = vi.fn();
const mockStartDemo = vi.fn();
let demoBase: string | undefined = 'https://demo.example.test';

vi.mock('../api/client.js', () => ({
  api: { onboarding: { requestInvite: mockRequestInvite } },
}));

vi.mock('../demo/demo-mode.js', () => ({
  get DEMO_API_BASE() {
    return demoBase;
  },
}));

vi.mock('../demo/start-demo.js', () => {
  class DemoUnavailableError extends Error {
    readonly rateLimited: boolean;
    constructor(message: string, options: { rateLimited?: boolean } = {}) {
      super(message);
      this.rateLimited = options.rateLimited ?? false;
    }
  }
  return { startDemo: mockStartDemo, DemoUnavailableError };
});

const { LandingRoute, TUI_INSTALL_COMMAND } = await import('./LandingRoute.js');
const { DemoUnavailableError } = await import('../demo/start-demo.js');

function renderLanding(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <LandingRoute />
    </MemoryRouter>,
  );
}

describe('LandingRoute', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    demoBase = 'https://demo.example.test';
    fetchMock.mockReset().mockResolvedValue(new Response(null));
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    mockRequestInvite.mockReset();
    mockStartDemo.mockReset();
  });

  it('explains the product, shows the install command and a prominent demo button', () => {
    renderLanding();
    expect(
      screen.getByRole('heading', { level: 1, name: /a quiet social network/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try the demo' })).toBeInTheDocument();
    expect(screen.getByText(/end-to-end encrypted/i, { selector: 'p' })).toBeInTheDocument();
    expect(screen.getByText(TUI_INSTALL_COMMAND)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('makes no API call on mount; it only pings the demo node health check, no-cors', () => {
    renderLanding();
    expect(mockRequestInvite).not.toHaveBeenCalled();
    expect(mockStartDemo).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('https://demo.example.test/healthz', {
      mode: 'no-cors',
      cache: 'no-store',
    });
  });

  it('hides the demo button and sends no ping in a build without a demo node', () => {
    demoBase = undefined;
    renderLanding();
    expect(screen.queryByRole('button', { name: /try the demo/i })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Request an invite' })).toBeInTheDocument();
  });

  it('opens the full-screen setup on click and shows the failure with a retry', async () => {
    mockStartDemo.mockRejectedValue(new DemoUnavailableError('The demo server is waking up.'));
    renderLanding();
    fireEvent.click(screen.getByRole('button', { name: 'Try the demo' }));
    expect(mockStartDemo).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: /setting up your sandbox/i })).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('The demo server is waking up.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mockStartDemo).toHaveBeenCalledTimes(2);
  });

  it('moves to the keys step once the account exists', async () => {
    mockStartDemo.mockImplementation((onAccountCreated: () => void) => {
      onAccountCreated();
      return new Promise(() => undefined);
    });
    renderLanding();
    fireEvent.click(screen.getByRole('button', { name: 'Try the demo' }));
    await waitFor(() => {
      expect(
        within(screen.getByRole('list', { name: 'Setup progress' }))
          .getByText(/generating your encryption keys/i)
          .closest('li'),
      ).toHaveAttribute('aria-current', 'step');
    });
  });

  it('shows the friendly rate-limit message without a retry, and can go back', async () => {
    mockStartDemo.mockRejectedValue(
      new DemoUnavailableError(
        'Too many demos from your connection. Try again in a little while.',
        {
          rateLimited: true,
        },
      ),
    );
    renderLanding();
    fireEvent.click(screen.getByRole('button', { name: 'Try the demo' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/too many demos/i);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back to the landing page' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('copies the install command and announces status to screen readers', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderLanding();
    fireEvent.click(screen.getByRole('button', { name: 'Copy install command' }));
    expect(writeText).toHaveBeenCalledWith(TUI_INSTALL_COMMAND);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('Install command copied.');
    });
  });

  it('submits the invite request trimmed, thanks the visitor, and focuses the confirmation', async () => {
    mockRequestInvite.mockResolvedValue({});
    renderLanding();
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: ' me@example.test ' } });
    fireEvent.change(screen.getByLabelText(/what would you use it for/i), {
      target: { value: ' terminal person ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Request an invite' }));
    await waitFor(() => {
      expect(mockRequestInvite).toHaveBeenCalledWith({
        contact: 'me@example.test',
        message: 'terminal person',
      });
    });
    const thanks = await screen.findByText(/your request is saved/i);
    expect(thanks).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(thanks));
  });

  it('explains a rate-limited invite request, links the email input, and focuses the alert', async () => {
    mockRequestInvite.mockRejectedValue({ code: 8 });
    renderLanding();
    const emailInput = screen.getByLabelText('Email');
    fireEvent.change(emailInput, { target: { value: 'me@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Request an invite' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/too many requests/i);
    expect(alert).toHaveAttribute('id', 'invite-error');
    expect(emailInput).toHaveAttribute('aria-invalid', 'true');
    expect(emailInput).toHaveAttribute('aria-describedby', 'invite-error');
    await waitFor(() => expect(document.activeElement).toBe(alert));
  });
});
