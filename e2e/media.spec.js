import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

let app;
test.beforeAll(async () => {
  app = await launch();
  await fs.writeFile(path.join(app.root, 'shot.png'), PNG);
  await fs.writeFile(path.join(app.root, 'report.pdf'), '%PDF-1.4\n%%EOF\n');
});
test.afterAll(() => app.stop());
test.beforeEach(() => fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true, force: true }));

const composer = (page) => page.locator('body > #composer');
const commentFile = () => fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');

test('an image opens from the explorer, and takes a remark on the whole file from its button', async ({ page }) => {
  await page.goto(app.base);
  await page.locator('#tree a.file[data-path="shot.png"]').click();
  await expect(page.locator('#doc .media-image img')).toHaveAttribute('src', '/files/shot.png');
  await expect.poll(() => page.locator('#doc .media-image img').evaluate((img) => img.naturalWidth)).toBe(1);
  await expect(page.locator('#mode-edit')).toBeDisabled();

  await page.getByRole('button', { name: 'Comment on this file' }).click();
  await expect(composer(page).locator('.composer-quote')).toHaveText('The whole file');
  await composer(page).locator('textarea').fill('crop the margin');
  await composer(page).getByRole('button', { name: 'Save' }).click();

  const card = page.locator('#doc .rd-comment');
  await expect(card.locator('.rd-comment-whole')).toHaveText('On the whole file');
  await expect(card.locator('.rd-comment-text')).toHaveText('crop the margin');
  await expect(card.locator('.rd-comment-lost')).toHaveCount(0);
  expect(await commentFile()).toMatch(/ · whole file · user · .+\n\ncrop the margin\n/);
  await expect(page.locator('#tree a.file[data-path="shot.png"]')).toHaveAttribute('data-comments', '1');
});

test('c on an image starts a remark on the whole file', async ({ page }) => {
  await page.goto(`${app.base}/?path=shot.png`);
  await expect(page.locator('#doc .media-image')).toBeVisible();
  await page.keyboard.press('c');
  await expect(composer(page).locator('.composer-quote')).toHaveText('The whole file');
});

test('a pdf offers to open in a tab of its own, which the server serves', async ({ page }) => {
  await page.goto(`${app.base}/?path=report.pdf`);
  const link = page.locator('#doc a.media-open');
  await expect(link).toHaveAttribute('href', '/files/report.pdf');
  await expect(link).toHaveAttribute('target', '_blank');
  expect((await page.request.get(`${app.base}/files/report.pdf`)).status()).toBe(200);
});

test('read-only offers no way to remark on an image', async ({ page }) => {
  const other = await launch({ readOnly: true });
  try {
    await fs.writeFile(path.join(other.root, 'shot.png'), PNG);
    await page.goto(`${other.base}/?path=shot.png`);
    await expect(page.locator('#doc .media-image')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Comment on this file' })).toHaveCount(0);
    await page.keyboard.press('c');
    await expect(composer(page)).toBeHidden();
  } finally {
    await other.stop();
  }
});
