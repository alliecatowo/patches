import { readFile } from 'node:fs/promises';

import { expect, test } from '@playwright/test';

import { assertManagedWebBase, MANAGED_WEB_ORIGIN } from './safety.js';

test('downloads route templates in place of older tab breadcrumbs', async ({
  baseURL,
  context,
  page,
}) => {
  assertManagedWebBase(baseURL);
  const at = '2026-08-25T00:00:00.000Z';
  await page.addInitScript(
    ({ origin, at }) => {
      if (location.origin !== origin) return;
      sessionStorage.setItem(
        'patches.web.diagnostics-breadcrumbs.v1',
        JSON.stringify({
          v: 1,
          routeCounter: 2,
          crumbs: [
            { at, kind: 'route', detail: '#1 /messages/synthetic-private-thread' },
            { at, kind: 'route', detail: '#2 /page/synthetic-profile/synthetic-section' },
            { at, kind: 'console-error', detail: 'rpc status 14' },
          ],
        }),
      );
    },
    { origin: MANAGED_WEB_ORIGIN, at },
  );

  await page.goto('/report');
  const dialog = page.getByRole('dialog', { name: 'Report an issue' });
  await expect(dialog).toBeVisible();
  await context.setOffline(true);
  await dialog.getByRole('textbox').fill('Synthetic report for the download test');

  const downloadStarted = page.waitForEvent('download');
  await dialog.getByRole('button', { name: /^(Save|Download) report$/ }).click();
  const download = await downloadStarted;
  expect(download.suggestedFilename()).toBe('patches-report.json');
  const bytes = await readFile(await download.path(), 'utf8');

  expect(bytes).toContain('Synthetic report for the download test');
  expect(bytes).toContain('#1 /messages/:id');
  expect(bytes).toContain('#2 /page/:handle/:slug');
  expect(bytes).toContain('#3 /report');
  expect(bytes).toContain('rpc status 14');
  expect(bytes).not.toMatch(/synthetic-(?:private-thread|profile|section)/);
});
