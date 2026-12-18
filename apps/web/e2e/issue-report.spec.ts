import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { assertManagedWebBase } from './safety.js';

test('downloads the report file from the open form while offline', async ({
  page,
  context,
  baseURL,
}) => {
  assertManagedWebBase(baseURL);

  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto('/report');
  const dialog = page.getByRole('dialog', { name: 'Report an issue' });
  const downloadButton = dialog.getByRole('button', { name: 'Download report' });
  await expect(downloadButton).toBeInViewport();

  await context.setOffline(true);
  const description = 'The composer lost my draft when I reopened it.';
  await dialog.getByRole('textbox', { name: 'What happened? (optional)' }).fill(description);

  const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
  expect(download.suggestedFilename()).toBe('patches-report.json');
  expect(JSON.parse(await readFile(await download.path(), 'utf8'))).toMatchObject({
    schemaVersion: 1,
    app: 'web',
    notes: description,
  });

  await expect(dialog.getByRole('status')).toContainText('Look for patches-report.json');
  await expect(dialog.getByRole('link', { name: 'new GitHub issue' })).toHaveAttribute(
    'href',
    'https://github.com/alliecatowo/patches/issues/new',
  );
  await expect(dialog.getByRole('textbox')).toHaveValue(description);
});

test('downloads only the current screenshot when older image reads finish later', async ({
  page,
  context,
  baseURL,
}) => {
  assertManagedWebBase(baseURL);

  // Delay only fixture-selected reads. Chromium still decodes each real PNG, and
  // the reporter still produces its actual canvas output and download.
  await page.addInitScript(() => {
    window.createImageBitmap = new Proxy(window.createImageBitmap.bind(window), {
      async apply(decode, receiver, args) {
        const source: unknown = args[0];
        if (!(source instanceof File) || !source.name.startsWith('held-')) {
          return Reflect.apply(decode, receiver, args) as Promise<ImageBitmap>;
        }
        await new Promise<void>((release) => {
          window.addEventListener(`release:${source.name}`, () => release(), { once: true });
        });
        const bitmap = (await Reflect.apply(decode, receiver, args)) as ImageBitmap;
        // Notify after the native decoder resolves and the app consumes the bitmap.
        window.setTimeout(() => window.dispatchEvent(new Event(`decoded:${source.name}`)));
        return bitmap;
      },
    });
  });

  await page.setViewportSize({ width: 375, height: 740 });
  await page.goto('/report');
  const dialog = page.getByRole('dialog', { name: 'Report an issue' });
  const downloadButton = dialog.getByRole('button', { name: 'Download report' });
  const removeButton = dialog.getByRole('button', { name: 'Remove screenshot' });
  const preview = dialog.getByRole('img', { name: 'Screenshot attached to this report' });
  const picker = dialog.locator('input[type=file]');
  await expect(dialog.getByText(/Review the report and any screenshot/)).toBeVisible();
  await context.setOffline(true);

  const png = (color: string) =>
    page.evaluate((fill) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 2;
      const canvasContext = canvas.getContext('2d');
      if (canvasContext === null) throw new Error('Canvas could not create a PNG fixture');
      canvasContext.fillStyle = fill;
      canvasContext.fillRect(0, 0, 2, 2);
      return canvas.toDataURL('image/png');
    }, color);
  const original = await png('red');
  const replaced = await png('blue');
  const latest = await png('green');

  async function choose(name: string, dataUrl: string): Promise<void> {
    await picker.setInputFiles({
      name,
      mimeType: 'image/png',
      buffer: Buffer.from(dataUrl.replace('data:image/png;base64,', ''), 'base64'),
    });
  }

  async function finishReading(name: string): Promise<void> {
    await page.evaluate(
      (filename) =>
        new Promise<void>((resolve) => {
          window.addEventListener(`decoded:${filename}`, () => resolve(), { once: true });
          window.dispatchEvent(new Event(`release:${filename}`));
        }),
      name,
    );
  }

  async function downloadReport(): Promise<{ screenshotDataUrl?: string }> {
    const [download] = await Promise.all([page.waitForEvent('download'), downloadButton.click()]);
    return JSON.parse(await readFile(await download.path(), 'utf8')) as {
      screenshotDataUrl?: string;
    };
  }

  await choose('original.png', original);
  await expect(preview).toHaveAttribute('src', original);
  await choose('held-replaced.png', replaced);
  await expect(downloadButton).toBeDisabled();
  await expect(preview).toHaveCount(0);

  await choose('latest.png', latest);
  await expect(preview).toHaveAttribute('src', latest);
  await finishReading('held-replaced.png');
  await expect(preview).toHaveAttribute('src', latest);
  const reportWithScreenshot = await downloadReport();
  expect(reportWithScreenshot.screenshotDataUrl).toBe(latest);

  await removeButton.click();
  await expect(preview).toHaveCount(0);
  expect(await downloadReport()).not.toHaveProperty('screenshotDataUrl');

  await choose('held-removed.png', original);
  await expect(downloadButton).toBeDisabled();
  await removeButton.click();
  await expect(downloadButton).toBeEnabled();
  await finishReading('held-removed.png');
  await expect(preview).toHaveCount(0);
  const reportWithoutScreenshot = await downloadReport();
  expect(reportWithoutScreenshot).not.toHaveProperty('screenshotDataUrl');
});
