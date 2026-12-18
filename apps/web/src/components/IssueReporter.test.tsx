import { create } from '@bufbuild/protobuf';
import { ActorSchema } from '@patches/proto/es';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearActorSession, setActorSession } from '../api/session.js';
import { resetWebReporterForTests } from '../lib/diagnosticsReporter.js';
import { IssueReporter } from './IssueReporter.js';

function renderReporter(
  props: Parameters<typeof IssueReporter>[0] = {},
): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <IssueReporter {...props} />
    </MemoryRouter>,
  );
}

function renderOnReportRoute(previous: string | undefined): ReturnType<typeof render> {
  const entries = previous === undefined ? ['/report'] : [previous, '/report'];
  return render(
    <MemoryRouter initialEntries={entries}>
      <Routes>
        {previous === undefined ? null : (
          <Route path={previous} element={<p>{previous} screen</p>} />
        )}
        <Route path="/report" element={<IssueReporter variant="inline" autoOpen />} />
        <Route path="/" element={<p>home screen</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

/** Counts real anchor clicks for downloads while leaving every other tag untouched. */
function stubDownload(): { count: number } {
  const clicks = { count: 0 };
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    const element = realCreate(tag) as HTMLAnchorElement;
    if (tag === 'a') {
      Object.defineProperty(element, 'click', { value: (): number => (clicks.count += 1) });
    }
    return element;
  });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fake');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  return clicks;
}

describe('IssueReporter', () => {
  beforeEach(() => {
    resetWebReporterForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearActorSession();
  });

  it('renders the affordance in both variants and opens the modal', () => {
    const { unmount: unmountFloating } = render(
      <MemoryRouter>
        <IssueReporter variant="floating" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Report an issue' })).toBeInTheDocument();
    unmountFloating();

    renderReporter({ variant: 'inline' });
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByText(/Downloading works offline/)).toBeInTheDocument();
  });

  it('keeps the @handle checkbox opt-in (off by default)', () => {
    setActorSession(create(ActorSchema, { handle: 'lab-reporter' }));
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    expect(screen.getByRole('checkbox', { name: 'Include my handle' })).not.toBeChecked();
  });

  it('opens immediately when autoOpen is set (error-boundary invitation)', () => {
    renderReporter({ autoOpen: true });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  // §194-safe copy check: the reporter invites everything — bugs, jank, ideas — and
  // never frames itself around engagement or ranking.
  it('copy invites bugs, jank and ideas alike', () => {
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    expect(screen.getByLabelText('What happened? (optional)')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/feature you’d like/i)).toBeInTheDocument();
  });

  it('requests a local download without accessing the clipboard', () => {
    const clicks = stubDownload();
    const writeText = vi.fn();
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Download report' }));

    expect(screen.getByRole('status')).toHaveTextContent('Look for patches-report.json');
    expect(screen.getByRole('link', { name: 'new GitHub issue' })).toBeInTheDocument();
    expect(clicks.count).toBe(1);
    expect(writeText).not.toHaveBeenCalled();
  });

  it('keeps the description available when a download cannot start', () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('blob storage full');
    });
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    fireEvent.change(screen.getByLabelText(/What happened/), {
      target: { value: 'composer ate my draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Download report' }));

    expect(screen.getByText(/The report couldn’t download/)).toBeInTheDocument();
    expect(screen.getByLabelText(/What happened/)).toHaveValue('composer ate my draft');

    createObjectURL.mockRestore();
    const clicks = stubDownload();
    fireEvent.click(screen.getByRole('button', { name: 'Download report' }));
    expect(screen.getByRole('status')).toHaveTextContent('Look for patches-report.json');
    expect(screen.queryByText(/The report couldn’t download/)).not.toBeInTheDocument();
    expect(clicks.count).toBe(1);
  });

  it('closing on /report returns to the previous screen (B-152)', () => {
    renderOnReportRoute('/compose');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // React Router keeps its history index in window.history.state.idx.
    Object.defineProperty(window.history, 'state', { configurable: true, value: { idx: 1 } });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    } finally {
      Reflect.deleteProperty(window.history, 'state');
    }
    expect(screen.getByText('/compose screen')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a deep-linked /report (no in-app history) closes to home instead of stranding (B-152)', () => {
    renderOnReportRoute(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.getByText('home screen')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('attach is always enabled and opens the device image picker (B-150)', () => {
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    const attach = screen.getByRole('button', { name: /Attach screenshot/ });
    // No getDisplayMedia in jsdom — the picker path must still work everywhere.
    expect(attach).toBeEnabled();
    // The hidden input is the picker target; the button drives it.
    const input = document.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('accept')).toBe('image/*');
  });

  it('explains an unsupported file instead of silently doing nothing (B-150)', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn().mockRejectedValue(new Error('decode failed')));
    renderReporter();
    fireEvent.click(screen.getByRole('button', { name: 'Report an issue' }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(input, 'files', {
      value: [new File(['x'], 'broken.png', { type: 'image/png' })],
      configurable: true,
    });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByText('The image could not be read.')).toBeInTheDocument(),
    );
  });

  it('cycles past the hidden file input and restores focus to the opener', () => {
    renderReporter();
    const trigger = screen.getByRole('button', { name: 'Report an issue' });
    trigger.focus();
    fireEvent.click(trigger);
    const field = screen.getByRole('textbox');
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: 'Tab' });
    const attach = screen.getByRole('button', { name: 'Attach screenshot' });
    expect(attach).toHaveFocus();
    fireEvent.keyDown(attach, { key: 'Tab', shiftKey: true });
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: 'Tab', shiftKey: true });
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(field).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(trigger).toHaveFocus();
  });

  it('closes modal on Escape key press and backdrop click', () => {
    renderReporter();
    const trigger = screen.getByRole('button', { name: 'Report an issue' });
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Escape closes modal
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();

    // Reopen and test backdrop click
    fireEvent.click(trigger);
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    const backdrop = screen.getByRole('dialog').parentElement;
    expect(backdrop).not.toBeNull();
    if (backdrop) {
      fireEvent.click(backdrop);
    }
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
