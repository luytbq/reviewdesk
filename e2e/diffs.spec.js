import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch, saveOnDisk } from './helpers.js';

let app;
test.beforeAll(async () => {
  app = await launch();
});
test.afterAll(() => app.stop());

const SOURCE = 'package shop\n\nfunc total() int {\n\treturn 2\n}\n\nfunc extra() {}\n';
const HEAD = `--- a/shop.go
+++ b/shop.go
@@ -1,7 +1,7 @@
 package shop
 
 func total() int {
-\treturn 1
+\treturn 2
 }
 
-func gone() {}
+func extra() {}
`;
const BASE = '--- /dev/null\n+++ b/shop.go\n@@ -0,0 +1,7 @@\n' + SOURCE.replace(/\n$/, '').split('\n').map((l) => `+${l}`).join('\n') + '\n';

test.beforeEach(async () => {
  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true, force: true });
  await saveOnDisk(app.root, 'shop.go', SOURCE);
  await app.plugins.diffs.set('shop.go', 'head', HEAD, { label: 'Since last commit' });
  await app.plugins.diffs.set('shop.go', 'base:main', BASE, { label: 'Since main' });
});
test.afterEach(() => app.plugins.diffs.clear('shop.go'));

const lineEl = (page, n) => page.locator(`#doc .text-line[data-n="${n}"]`);

test('the first baseline marks its lines, and a removed line is a row of its own that a copy leaves out', async ({ page }) => {
  await page.goto(`${app.base}/?path=shop.go`);
  await expect(page.locator('#diff-pick')).toHaveValue('head');
  await expect(lineEl(page, 4)).toHaveClass(/rd-diff-changed/);
  await expect(lineEl(page, 7)).toHaveClass(/rd-diff-changed/);
  await expect(lineEl(page, 1)).not.toHaveClass(/rd-diff-/);

  const removed = page.locator('#doc .rd-diff-removed');
  await expect(removed).toHaveCount(2);
  // each sits right in front of the line that replaced it
  expect(await removed.first().evaluate((el) => el.nextElementSibling.dataset.n)).toBe('4');
  await expect(removed.first()).toHaveAttribute('data-text', '\treturn 1');
  expect(await removed.first().evaluate((el) => getComputedStyle(el, '::before').content)).toContain('return 1');

  const copied = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.getElementById('doc'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    return getSelection().toString();
  });
  expect(copied).toContain('return 2');
  expect(copied).not.toContain('return 1');
  expect(copied).not.toContain('gone');
});

test('the picker switches baseline, turns marks off, and the choice holds on the next document load', async ({ page }) => {
  await page.goto(`${app.base}/?path=shop.go`);
  await page.locator('#diff-pick').selectOption('base:main');
  await expect(page.locator('#doc .rd-diff-removed')).toHaveCount(0);
  await expect(page.locator('#doc .rd-diff-added')).toHaveCount(7);

  await page.locator('#diff-pick').selectOption('');
  await expect(page.locator('#doc .rd-diff-added, #doc .rd-diff-changed, #doc .rd-diff-removed')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('#diff-pick')).toHaveValue('');
  await expect(page.locator('#doc .rd-diff-changed')).toHaveCount(0);
});

test('the Changes block lists the files with a diff, opens one, and follows a push without a reload', async ({ page }) => {
  await page.goto(`${app.base}/?path=README.md`);
  await expect(page.locator('#diff-pick')).toBeHidden();
  await expect(page.locator('#changes a.change-file')).toHaveText(['shop.go']);
  await page.locator('#changes a.change-file').click();
  await expect(page).toHaveURL(/path=shop\.go/);
  await expect(lineEl(page, 4)).toHaveClass(/rd-diff-changed/);

  app.plugins.diffs.clear('shop.go');
  await expect(page.locator('#changes')).toBeHidden();
  await expect(page.locator('#diff-pick')).toBeHidden();
  await expect(lineEl(page, 4)).not.toHaveClass(/rd-diff-/);
});

test('a diff the file no longer matches is offered as out of date and marks nothing', async ({ page }) => {
  await saveOnDisk(app.root, 'shop.go', SOURCE.replace('return 2', 'return 3'));
  await page.goto(`${app.base}/?path=shop.go`);
  await expect(page.locator('#diff-pick option[value="head"]')).toHaveText('Since last commit (out of date)');
  await expect(page.locator('#doc .rd-diff-changed, #doc .rd-diff-removed')).toHaveCount(0);
});
