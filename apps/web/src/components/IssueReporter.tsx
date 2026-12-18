import {
  useCallback,
  useEffect,
  useState,
  useRef,
  type ChangeEvent,
  type JSX,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useSession } from '../hooks/useSession.js';
import {
  buildWebDiagnosticsBundle,
  installGlobalCollectors,
  recordRoute,
} from '../lib/diagnosticsReporter.js';
import { fileToScreenshotDataUrl } from '../lib/screenshot.js';
import styles from './IssueReporter.module.css';

const NEW_ISSUE_URL = 'https://github.com/alliecatowo/patches/issues/new';
const REPORT_DOWNLOAD_NAME = 'patches-report.json';

type DownloadState = 'idle' | 'requested' | 'error';
type ScreenshotState =
  | { status: 'empty' }
  | { status: 'reading' }
  | { status: 'attached'; name: string; dataUrl: string }
  | { status: 'failed'; message: string };

export interface IssueReporterProps {
  /** `floating` = bottom-corner chip (error screens); `inline` = Settings entry. */
  variant?: 'floating' | 'inline';
  /**
   * Open the modal on mount — error boundaries auto-invite the report instead of
   * waiting for a second click on an already-bad day.
   */
  autoOpen?: boolean;
}

/** Web reports download locally, with app details redacted by the shared diagnostics builder. */
export function IssueReporter({
  variant = 'floating',
  autoOpen = false,
}: IssueReporterProps): JSX.Element {
  const [open, setOpen] = useState(autoOpen);
  const location = useLocation();
  const navigate = useNavigate();

  // Automatic breadcrumbs: route changes while mounted, plus the global window/
  // console-error collectors (installed once, first mount wins).
  useEffect(() => {
    installGlobalCollectors();
    recordRoute(location.pathname);
  }, [location.pathname]);

  // B-152: on the dedicated /report route the modal is the whole page. Closing it
  // must return to the screen the report was opened from — home when /report was
  // deep-linked with no in-app history — never leave the user on the entry page.
  const close = useCallback((): void => {
    setOpen(false);
    if (location.pathname !== '/report' && !location.pathname.startsWith('/report/')) return;
    const idx = historyIndex();
    if (idx !== undefined && idx > 0) void navigate(-1);
    else void navigate('/');
  }, [location.pathname, navigate]);

  return (
    <>
      <button
        type="button"
        className={variant === 'floating' ? styles['chip'] : styles['navEntry']}
        onClick={() => setOpen(true)}
        onPointerDown={steadyTap}
      >
        Report an issue
      </button>
      {open ? <IssueReportModal onClose={close} /> : null}
    </>
  );
}

function IssueReportModal({ onClose }: { onClose: () => void }): JSX.Element {
  const session = useSession();
  const [description, setDescription] = useState('');
  const handle = session?.actor.handle;
  const [includedHandle, setIncludedHandle] = useState<string>();
  const [screenshot, setScreenshot] = useState<ScreenshotState>({ status: 'empty' });
  const [state, setState] = useState<DownloadState>('idle');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const screenshotRead = useRef(0);
  const isReading = screenshot.status === 'reading';
  const canRemoveScreenshot = isReading || screenshot.status === 'attached';
  const dialogRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const previousActiveElement =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    textareaRef.current?.focus();

    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'Tab' && dialogRef.current) {
        // WebKit may skip buttons during native tabbing. Include only visible
        // controls in this dialog, never the hidden file input.
        if (e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
        const controls = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button, a[href], input, select, textarea, [tabindex]',
          ),
        ).filter(
          (el) =>
            el.tabIndex >= 0 &&
            !el.matches(':disabled') &&
            !el.closest('[hidden], [inert], [aria-hidden="true"]') &&
            getComputedStyle(el).display !== 'none' &&
            getComputedStyle(el).visibility !== 'hidden',
        );
        if (!controls.length) return;
        const index = controls.findIndex((el) => el === document.activeElement);
        const next = e.shiftKey
          ? index <= 0
            ? controls.length - 1
            : index - 1
          : (index + 1) % controls.length;
        e.preventDefault();
        controls[next]?.focus();
      }
    };

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
      previousActiveElement?.focus();
    };
  }, [onClose]);

  /**
   * Attach path: the device's own image picker (photo library on iOS PWA, files on
   * desktop) — the only screenshot source that works on every platform AND the only
   * one that makes sense: live capture would show the reporter itself, not the bug.
   */
  function pickScreenshotFile(): void {
    fileInputRef.current?.click();
  }

  async function onScreenshotFile(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = event.currentTarget.files?.[0];
    // Allow re-picking the same file after detach: clear the input's value.
    event.currentTarget.value = '';
    if (file === undefined) return;

    const read = ++screenshotRead.current;
    setScreenshot({ status: 'reading' });
    setState('idle');
    const result = await fileToScreenshotDataUrl(file).catch(
      () =>
        ({
          ok: false,
          reason: 'unreadable',
        }) as const,
    );
    if (read !== screenshotRead.current) return;
    if (result.ok) {
      setScreenshot({ status: 'attached', name: file.name, dataUrl: result.dataUrl });
      return;
    }
    const message =
      result.reason === 'unsupported'
        ? 'Choose a supported image file.'
        : result.reason === 'too-large'
          ? 'The screenshot is too large to attach.'
          : 'The image could not be read.';
    setScreenshot({ status: 'failed', message });
  }

  function removeScreenshot(): void {
    screenshotRead.current += 1;
    setScreenshot({ status: 'empty' });
    setState('idle');
  }

  function downloadReport(): void {
    if (isReading) return;
    try {
      const optedInHandle = handle !== undefined && handle === includedHandle ? handle : undefined;
      const bundle = buildWebDiagnosticsBundle({
        sessionHandle:
          optedInHandle === undefined || optedInHandle.startsWith('@')
            ? optedInHandle
            : `@${optedInHandle}`,
        screenshotDataUrl: screenshot.status === 'attached' ? screenshot.dataUrl : undefined,
        notes: description.trim() === '' ? undefined : description.trim(),
      });
      downloadBundle(JSON.stringify(bundle, null, 2));
      setState('requested');
    } catch {
      setState('error');
    }
  }

  return (
    <div className={styles.backdrop} onClick={onClose} role="presentation">
      <div
        ref={dialogRef}
        className={styles.modal}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-issue-title"
      >
        <h2 id="report-issue-title" className={styles.title}>
          Report an issue
        </h2>
        <p className={styles.hint}>
          Download a report to attach to a GitHub issue. It includes the app version, recent error
          codes, and screens you visited. Downloading works offline.
        </p>

        <label className={styles.label} htmlFor="report-issue-description">
          What happened? (optional)
        </label>
        <textarea
          ref={textareaRef}
          id="report-issue-description"
          className={styles.textarea}
          rows={4}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          maxLength={2000}
          placeholder="Describe a bug, something that felt off, or a feature you’d like."
        />

        <div className={styles.controls}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={(event) => void onScreenshotFile(event)}
            aria-hidden="true"
            tabIndex={-1}
          />
          <button
            type="button"
            className={styles.controlButton}
            onClick={pickScreenshotFile}
            onPointerDown={steadyTap}
          >
            {canRemoveScreenshot ? 'Replace screenshot' : 'Attach screenshot'}
          </button>
          {canRemoveScreenshot ? (
            <button
              type="button"
              className={styles.controlButton}
              onClick={removeScreenshot}
              onPointerDown={steadyTap}
            >
              Remove screenshot
            </button>
          ) : null}
        </div>
        <div aria-live="polite" className={styles.note}>
          {isReading ? 'Preparing screenshot…' : null}
          {screenshot.status === 'failed' ? screenshot.message : null}
          {screenshot.status === 'attached' ? `Attached ${screenshot.name}` : null}
        </div>
        {screenshot.status === 'attached' ? (
          <img
            className={styles.screenshot}
            src={screenshot.dataUrl}
            alt="Screenshot attached to this report"
          />
        ) : null}
        <p className={styles.hint}>
          Review the report and any screenshot for private details before posting on GitHub.
        </p>

        {handle === undefined || handle === '' ? null : (
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={includedHandle === handle}
              onChange={(event) => setIncludedHandle(event.target.checked ? handle : undefined)}
            />
            Include my handle
          </label>
        )}

        <div role="status">
          {state === 'requested' ? (
            <p className={styles.note}>
              Look for {REPORT_DOWNLOAD_NAME} in your downloads. When you’re online, attach it to a{' '}
              <a href={NEW_ISSUE_URL} target="_blank" rel="noopener noreferrer">
                new GitHub issue
              </a>
              .
            </p>
          ) : null}
        </div>
        <div aria-live="assertive" className={styles.failure}>
          {state === 'error' ? (
            <p>The report couldn’t download. Your description is still here. Try again.</p>
          ) : null}
        </div>

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.primaryButton}
            disabled={isReading}
            onClick={downloadReport}
            onPointerDown={steadyTap}
          >
            Download report
          </button>
          <button
            type="button"
            className={styles.controlButton}
            onClick={() => onClose()}
            onPointerDown={steadyTap}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * B-149 (iOS PWA): WebKit can turn a tap that pulls focus off an editable with
 * pending typing into the system "Undo Typing" action, swallowing the tap. preventDefault()
 * on pointerdown keeps the tap out of WebKit's focus/undo machinery (the click still
 * fires) and blurring the active editable ends the typing session before the control acts.
 */
function steadyTap(event: ReactPointerEvent<HTMLButtonElement>): void {
  event.preventDefault();
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
}

/** React Router keeps its history index in `window.history.state.idx` (absent elsewhere). */
function historyIndex(): number | undefined {
  const state: unknown = window.history.state;
  if (typeof state !== 'object' || state === null || !('idx' in state)) return undefined;
  const idx = (state as { idx?: unknown }).idx;
  return typeof idx === 'number' ? idx : undefined;
}

function downloadBundle(bundleJson: string): void {
  const blob = new Blob([bundleJson], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = REPORT_DOWNLOAD_NAME;
    anchor.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
