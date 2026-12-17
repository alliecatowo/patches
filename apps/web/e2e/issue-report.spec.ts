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
