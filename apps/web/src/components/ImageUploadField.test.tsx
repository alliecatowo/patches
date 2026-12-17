import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockCropImageToAspect = vi.fn();
const mockUploadMedia = vi.fn();

vi.mock('../lib/imageCrop.js', () => ({ cropImageToAspect: mockCropImageToAspect }));
vi.mock('../lib/mediaUpload.js', () => ({ uploadMedia: mockUploadMedia }));
vi.mock('./MediaImage.js', () => ({ MediaImage: () => null }));

const { ImageUploadField } = await import('./ImageUploadField.js');

describe('ImageUploadField', () => {
  afterEach(() => {
    mockCropImageToAspect.mockReset();
    mockUploadMedia.mockReset();
  });

  it.each([
    ['avatar', 'Avatar', 1],
    ['banner', 'Banner', 3],
  ] as const)(
    'opens the normal %s file picker without requesting a camera (#423)',
    (shape, label, aspect) => {
      render(
        <ImageUploadField
          aspect={aspect}
          shape={shape}
          label={label}
          currentMediaId=""
          onChange={vi.fn()}
        />,
      );

      const input: HTMLInputElement = screen.getByLabelText(label, { selector: 'input' });
      expect(input).toHaveAttribute('type', 'file');
      expect(input).not.toHaveAttribute('capture');
      expect(input.accept.split(',')).toEqual(['image/jpeg', 'image/png', 'image/webp']);

      const picker = vi.spyOn(input, 'click');
      const target = screen.getByRole('button', { name: `Upload or drag ${shape}` });
      fireEvent.click(target);
      fireEvent.keyDown(target, { key: 'Enter' });
      fireEvent.keyDown(target, { key: ' ' });
      expect(picker).toHaveBeenCalledTimes(3);
    },
  );

  it('crops, uploads, and reports the resulting media id (#324)', async () => {
    const cropped = new File(['cropped'], 'photo.png', { type: 'image/png' });
    mockCropImageToAspect.mockResolvedValue(cropped);
    mockUploadMedia.mockResolvedValue('media-42');
    const onChange = vi.fn();

    render(
      <ImageUploadField
        aspect={1}
        shape="avatar"
        label="Avatar"
        currentMediaId=""
        onChange={onChange}
      />,
    );

    const input: HTMLInputElement = screen.getByLabelText('Avatar', { selector: 'input' });
    const original = new File(['source'], 'photo.jpg', { type: 'image/jpeg' });
    Object.defineProperty(input, 'files', { value: [original] });
    input.dispatchEvent(new Event('change', { bubbles: true }));

    await waitFor(() => {
      expect(onChange).toHaveBeenCalledWith('media-42');
    });
    expect(mockCropImageToAspect).toHaveBeenCalledWith(original, 1);
    expect(mockUploadMedia).toHaveBeenCalledWith(cropped, expect.any(Function));
  });

  it('rejects an oversized file client-side without ever calling uploadMedia', async () => {
    const onChange = vi.fn();
    render(
      <ImageUploadField
        aspect={1}
        shape="avatar"
        label="Avatar"
        currentMediaId=""
        onChange={onChange}
      />,
    );

    const input: HTMLInputElement = screen.getByLabelText('Avatar', { selector: 'input' });
    const oversized = new File([new Uint8Array(11 * 1024 * 1024)], 'huge.png', {
      type: 'image/png',
    });
    Object.defineProperty(input, 'files', { value: [oversized] });
    input.dispatchEvent(new Event('change', { bubbles: true }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/too large/i);
    expect(mockUploadMedia).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('renders progressbar with ARIA attributes during upload', async () => {
    const cropped = new File(['cropped'], 'photo.png', { type: 'image/png' });
    mockCropImageToAspect.mockResolvedValue(cropped);
    mockUploadMedia.mockImplementation((_file: File, onProgress: (progress: number) => void) => {
      onProgress(0.5);
      return new Promise(() => {}); // never resolves to stay in uploading status
    });

    render(
      <ImageUploadField
        aspect={1}
        shape="avatar"
        label="Avatar"
        currentMediaId=""
        onChange={vi.fn()}
      />,
    );

    const dropzone = screen.getByRole('button', { name: 'Upload or drag Avatar' });
    expect(dropzone).toHaveAttribute('aria-disabled', 'false');

    const input: HTMLInputElement = screen.getByLabelText('Avatar', { selector: 'input' });
    const original = new File(['source'], 'photo.jpg', { type: 'image/jpeg' });
    Object.defineProperty(input, 'files', { value: [original] });
    input.dispatchEvent(new Event('change', { bubbles: true }));

    const progressbar = await screen.findByRole('progressbar', { name: /avatar upload progress/i });
    expect(progressbar).toHaveAttribute('aria-valuenow', '50');
    expect(progressbar).toHaveAttribute('aria-valuemin', '0');
    expect(progressbar).toHaveAttribute('aria-valuemax', '100');
    expect(dropzone).toHaveAttribute('aria-disabled', 'true');
    expect(input).toBeDisabled();
  });

  it.each([' ', 'Enter'])(
    'key %j on the dropzone prevents default and opens the picker once',
    (key) => {
      render(
        <ImageUploadField
          aspect={1}
          shape="avatar"
          label="Avatar"
          currentMediaId=""
          onChange={vi.fn()}
        />,
      );
      const input: HTMLInputElement = screen.getByLabelText('Avatar', { selector: 'input' });
      const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {});
      const dropzone = screen.getByRole('button', { name: 'Upload or drag Avatar' });

      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      dropzone.dispatchEvent(event);

      expect(event.defaultPrevented).toBe(true);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(input).toHaveAttribute('tabindex', '-1');
      expect(input).toHaveAttribute('aria-hidden', 'true');
    },
  );

  it.each([' ', 'Enter'])('key %j is suppressed (no picker) while uploading', async (key) => {
    mockCropImageToAspect.mockResolvedValue(new File(['c'], 'p.png', { type: 'image/png' }));
    mockUploadMedia.mockImplementation(() => new Promise(() => {}));
    render(
      <ImageUploadField
        aspect={1}
        shape="avatar"
        label="Avatar"
        currentMediaId=""
        onChange={vi.fn()}
      />,
    );
    const input: HTMLInputElement = screen.getByLabelText('Avatar', { selector: 'input' });
    const clickSpy = vi.spyOn(input, 'click').mockImplementation(() => {});
    Object.defineProperty(input, 'files', {
      value: [new File(['s'], 'p.jpg', { type: 'image/jpeg' })],
    });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await screen.findByRole('progressbar');

    const dropzone = screen.getByRole('button', { name: 'Upload or drag Avatar' });
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    dropzone.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(clickSpy).not.toHaveBeenCalled();
    expect(dropzone).toHaveAttribute('tabindex', '-1');
  });

  it('gives each field instance unique ids', () => {
    const { container } = render(
      <>
        <ImageUploadField
          aspect={1}
          shape="avatar"
          label="Avatar"
          currentMediaId=""
          onChange={vi.fn()}
        />
        <ImageUploadField
          aspect={1}
          shape="avatar"
          label="Avatar"
          currentMediaId=""
          onChange={vi.fn()}
        />
      </>,
    );
    const ids = [...container.querySelectorAll('[id]')].map((el) => el.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('shows a remove button once a media id is set, and clears it on click', async () => {
    const onChange = vi.fn();
    render(
      <ImageUploadField
        aspect={3}
        shape="banner"
        label="Banner"
        currentMediaId="media-existing"
        onChange={onChange}
      />,
    );

    const removeBtn = await screen.findByRole('button', { name: /remove banner/i });
    removeBtn.click();
    expect(onChange).toHaveBeenCalledWith('');
  });
});
