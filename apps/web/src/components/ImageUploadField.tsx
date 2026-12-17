import { describeError } from '@patches/client';
import { useId, useRef, useState, type DragEvent, type JSX } from 'react';

import { cropImageToAspect } from '../lib/imageCrop.js';
import { uploadMedia } from '../lib/mediaUpload.js';
import { MediaImage } from './MediaImage.js';
import { MediaUploadPreview } from './MediaUploadPreview.js';
import styles from './ImageUploadField.module.css';

// Mirrors `packages/media/src/limits.ts` (§28) — not imported: that package pulls in the
// `@aws-sdk/client-s3` presigning client, which has no business in a browser bundle (same
// "duplicated here rather than imported" reasoning `packages/terminal-media`'s renderer.ts
// documents for the same numbers).
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ACCEPTED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface ImageUploadFieldProps {
  /** `1` for an avatar (square), `3` for a banner (wide). */
  aspect: number;
  shape: 'avatar' | 'banner';
  label: string;
  /** The currently-persisted media id, if any — renders as the initial preview. */
  currentMediaId: string;
  /** Called with a fresh `media_id` once the crop is uploaded and `FinalizeMediaUpload`
   * has been called; called with `''` when the user removes the image. */
  onChange: (mediaId: string) => void;
}

/**
 * Direct-to-R2 avatar/banner picker (#324): file-pick or drag-drop, a centered
 * aspect-enforced crop (`cropImageToAspect`), then the existing presigned-PUT upload
 * (`uploadMedia`) — image bytes never transit this app's Node server (§30, §153).
 */
export function ImageUploadField({
  aspect,
  shape,
  label,
  currentMediaId,
  onChange,
}: ImageUploadFieldProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState<'idle' | 'uploading' | 'error'>('idle');
  const [error, setError] = useState('');

  // useId keeps ids unique when several fields (or two of the same shape) render together.
  const baseId = useId();
  const fieldId = `${baseId}-input`;
  const labelId = `${baseId}-label`;
  const actionId = `${baseId}-action`;

  const handleFile = (file: File | undefined): void => {
    if (!file) return;
    if (!ACCEPTED_TYPES.has(file.type)) {
      setStatus('error');
      setError('Only JPEG, PNG, or WebP images are supported.');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setStatus('error');
      setError('Image is too large — max 10 MB.');
      return;
    }
    setStatus('uploading');
    setError('');
    setProgress(0);

    void (async () => {
      try {
        const cropped = await cropImageToAspect(file, aspect);
        setPendingFile(cropped);
        const mediaId = await uploadMedia(cropped, setProgress);
        setStatus('idle');
        onChange(mediaId);
      } catch (uploadError) {
        setStatus('error');
        setError(describeError(uploadError).message);
      }
    })();
  };

  const shapeClass = shape === 'avatar' ? styles['avatarShape'] : styles['bannerShape'];

  return (
    <div className={styles['wrap']}>
      <label id={labelId} htmlFor={fieldId}>
        {label}
      </label>
      {/* Visually hidden action prefix: accessible name = "Upload or drag <label>". */}
      <span
        id={actionId}
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clip: 'rect(0 0 0 0)',
          whiteSpace: 'nowrap',
        }}
      >
        Upload or drag
      </span>
      <div
        className={`${styles['dropzone']} ${shapeClass ?? ''} ${dragActive ? (styles['dropzoneActive'] ?? '') : ''}`}
        role="button"
        tabIndex={status === 'uploading' ? -1 : 0}
        aria-labelledby={`${actionId} ${labelId}`}
        aria-disabled={status === 'uploading'}
        onClick={() => {
          if (status !== 'uploading') inputRef.current?.click();
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            // Space would otherwise scroll the page; Enter/Space activate the picker once.
            event.preventDefault();
            if (status !== 'uploading') inputRef.current?.click();
          }
        }}
        onDragOver={(event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          if (status !== 'uploading') setDragActive(true);
        }}
        onDragLeave={() => setDragActive(false)}
        onDrop={(event: DragEvent<HTMLDivElement>) => {
          event.preventDefault();
          setDragActive(false);
          if (status !== 'uploading') handleFile(event.dataTransfer.files[0]);
        }}
      >
        {pendingFile ? (
          <MediaUploadPreview file={pendingFile} alt={label} className={styles['preview']} />
        ) : currentMediaId !== '' ? (
          <MediaImage mediaId={currentMediaId} altText={label} className={styles['preview']} />
        ) : (
          <span>Choose or drop an image ({shape === 'avatar' ? '1:1' : '3:1'})</span>
        )}
      </div>
      <input
        ref={inputRef}
        id={fieldId}
        // The dropzone is the single accessible control (same name via aria-labelledby);
        // keep the hidden input out of the tab order and accessibility tree.
        tabIndex={-1}
        aria-hidden="true"
        className={styles['hiddenInput']}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        // Omit capture so mobile browsers can offer existing photos and files (#423).
        disabled={status === 'uploading'}
        tabIndex={-1}
        onChange={(event) => {
          handleFile(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      {status === 'uploading' ? (
        <div
          className={styles['progressRow']}
          role="progressbar"
          aria-label={`${label} upload progress`}
          aria-valuenow={Math.round(progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
        >
          <div className={styles['progressTrack']}>
            <div
              className={styles['progressFill']}
              style={{ width: `${String(Math.round(progress * 100))}%` }}
            />
          </div>
          <span>{Math.round(progress * 100)}%</span>
        </div>
      ) : null}
      {status === 'error' ? (
        <p className={styles['error']} role="alert">
          {error}
        </p>
      ) : null}
      {currentMediaId !== '' && status !== 'uploading' ? (
        <button
          type="button"
          className={styles['removeBtn']}
          aria-label={`Remove ${shape}`}
          onClick={() => {
            setPendingFile(null);
            onChange('');
          }}
        >
          Remove {shape}
        </button>
      ) : null}
    </div>
  );
}
