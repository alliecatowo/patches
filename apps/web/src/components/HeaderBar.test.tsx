import { fireEvent, render, screen } from '@testing-library/react';
import type { JSX } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSession } from '../api/session.js';

const mockUseSession = vi.fn<() => AppSession | null>();

vi.mock('../hooks/useSession.js', () => ({
  useSession: () => mockUseSession(),
}));

const { HeaderBar } = await import('./HeaderBar.js');

function PathEcho(): JSX.Element {
  const { pathname } = useLocation();
  return <p data-testid="current-path">{pathname}</p>;
}

function renderHeader(
  initialEntries: string[],
  initialIndex = initialEntries.length - 1,
): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={initialEntries} initialIndex={initialIndex}>
      <HeaderBar />
      <Routes>
        <Route path="*" element={<PathEcho />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('HeaderBar signed-out navigation and titles', () => {
  beforeEach(() => {
    mockUseSession.mockReturnValue(null);
    window.history.replaceState(null, '');
  });

  afterEach(() => {
    mockUseSession.mockReset();
    window.history.replaceState(null, '');
  });

  it('omits the redundant Sign in link on /login and uses sentence-case title', () => {
    renderHeader(['/login']);
    expect(screen.getByText('Sign in')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /sign in/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Go back' })).toBeInTheDocument();
  });

  it('renders a back button, Reset password title, and Sign in link on /reset-password', () => {
    renderHeader(['/reset-password']);
    expect(screen.getByText('Reset password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go back' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('navigates safely to / on cold entry (history idx 0 or null)', () => {
    window.history.replaceState({ idx: 0 }, '');
    renderHeader(['/login']);

    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(screen.getByTestId('current-path')).toHaveTextContent('/');
  });

  it('navigates back to the previous in-app route when history idx > 0', () => {
    window.history.replaceState({ idx: 1 }, '');
    renderHeader(['/search', '/login'], 1);

    fireEvent.click(screen.getByRole('button', { name: 'Go back' }));
    expect(screen.getByTestId('current-path')).toHaveTextContent('/search');
  });
});
