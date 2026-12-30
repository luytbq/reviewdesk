import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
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
  // one group per baseline, each listing the file
  await expect(page.locator('#changes a.change-file')).toHaveText(['shop.go', 'shop.go']);
  await page.locator('#changes a.change-file').first().click();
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

test('a click on a removed row comments on it; the card stands on the row, and on the line after it once the row is gone', async ({ page }) => {
  await page.goto(`${app.base}/?path=shop.go`);
  const row = page.locator('#doc .rd-diff-removed').first();
  await row.click();
  const composer = page.locator('body > #composer');
  await expect(composer).toContainText('return 1');
  await composer.locator('textarea').fill('why change the total?');
  await composer.getByRole('button', { name: 'Save' }).click();
  await expect(composer).toBeHidden();

  const card = page.locator('#doc .rd-comment');
  await expect(card).toHaveCount(1);
  await expect(card.locator('.rd-comment-removed')).toHaveText('On removed lines');
  await expect(page.locator('#doc .rd-diff-removed.rd-comment-on')).toHaveAttribute('data-text', '\treturn 1');
  expect(await card.evaluate((el) => el.previousElementSibling?.dataset.text)).toBe('\treturn 1');
  // kept on the real line after the removed one, marked removed
  const file = await fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');
  expect(file).toMatch(/### c_[0-9a-f]+ · total\(\) line 4 · user · [^\n]* · v[0-9a-f]{8} · removed\n> return 1\n/);

  await page.locator('#diff-pick').selectOption('');
  await expect(page.locator('#doc .rd-diff-removed')).toHaveCount(0);
  await expect(card.locator('.rd-comment-removed')).toHaveText('On removed lines: return 1');
  // the card stands right under the line that followed the removed row
  expect(await card.evaluate((el) => el.previousElementSibling?.dataset.n)).toBe('4');
});

test('a root a plugin adds shows in the explorer without a reload, its files open, and it goes when removed', async ({ page }) => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-e2e-repo-'));
  await fs.writeFile(path.join(repo, 'pay.go'), 'package pay\n');
  try {
    await page.goto(`${app.base}/?path=README.md`);
    await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
    const label = await app.plugins.roots.add(await fs.realpath(repo));
    const folder = page.locator(`#tree [data-path="${label}"]`);
    await expect(folder).toHaveCount(1);
    await page.goto(`${app.base}/?path=${encodeURIComponent(`${label}/pay.go`)}`);
    await expect(page.locator('#doc .text-line[data-n="1"]')).toHaveText('package pay');
    await expect(page.locator('html[data-live="on"]')).toHaveCount(1);

    app.plugins.roots.remove(label);
    await expect(page.locator(`#tree [data-path="${label}"]`)).toHaveCount(0);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('"✓ Done" on a group and "Done reviewing" on a file hide diffs and say the files are unchanged; a plugin that does not listen gets no button', async ({ page }) => {
  await page.goto(`${app.base}/?path=README.md`);
  await expect(page.locator('#changes .change-group')).toHaveCount(2);
  await expect(page.locator('#changes .change-done')).toHaveCount(0);
  await expect(page.locator('#changes-done-all')).toBeHidden();
  await page.locator('#changes a.change-file').first().click({ button: 'right' });
  await expect(page.locator('#ctx-menu button', { hasText: 'Done reviewing' })).toHaveCount(0);
  await page.keyboard.press('Escape');

  const stop = app.plugins.diffs.setDone(null, ({ baseline, paths }) => {
    for (const rel of paths) app.plugins.diffs.clear(rel, baseline);
  });
  try {
    await page.reload();
    const groups = page.locator('#changes .change-group');
    await expect(groups.locator('.change-group-head > span')).toHaveText(['Since last commit', 'Since main']);
    await expect(page.locator('#changes-done-all')).toBeVisible();

    await groups.first().locator('.change-done').click();
    await expect(page.locator('#banner')).toContainText('Hid 1 diff. Files are not changed.');
    await expect(groups.locator('.change-group-head > span')).toHaveText(['Since main']);
    expect(await fs.readFile(path.join(app.root, 'shop.go'), 'utf8')).toBe(SOURCE);

    await groups.first().locator('a.change-file').click({ button: 'right' });
    await page.locator('#ctx-menu button', { hasText: 'Done reviewing' }).click();
    await expect(page.locator('#changes')).toBeHidden();
  } finally {
    stop();
  }
});

test('ctrl- and shift-click select rows of Changes without opening them, and "Done reviewing N files" acts on the selection', async ({ page }) => {
  for (const name of ['a.go', 'b.go', 'c.go']) {
    await saveOnDisk(app.root, name, SOURCE);
    await app.plugins.diffs.set(name, 'head', HEAD.replaceAll('shop.go', name), { label: 'Since last commit' });
  }
  const stop = app.plugins.diffs.setDone(null, ({ baseline, paths }) => {
    for (const rel of paths) app.plugins.diffs.clear(rel, baseline);
  });
  try {
    await page.goto(`${app.base}/?path=README.md`);
    const head = page.locator('#changes .change-group').first().locator('a.change-file');
    await expect(head).toHaveText(['a.go', 'b.go', 'c.go', 'shop.go']);

    await head.nth(0).click({ modifiers: ['ControlOrMeta'] });
    await head.nth(2).click({ modifiers: ['Shift'] });
    await expect(page.locator('#changes a.change-file.selected')).toHaveText(['a.go', 'b.go', 'c.go']);
    expect(new URL(page.url()).searchParams.get('path')).toBe('README.md');
    await head.nth(1).click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('#changes a.change-file.selected')).toHaveText(['a.go', 'c.go']);

    await head.nth(2).click({ button: 'right' });
    await page.locator('#ctx-menu button', { hasText: 'Done reviewing 2 files' }).click();
    await expect(page.locator('#banner')).toContainText('Hid 2 diffs. Files are not changed.');
    await expect(page.locator('#changes .change-group').first().locator('a.change-file')).toHaveText(['b.go', 'shop.go']);
    await expect(page.locator('#changes a.change-file.selected')).toHaveCount(0);
    // pushed again, a file comes back unselected
    await app.plugins.diffs.set('a.go', 'head', HEAD.replaceAll('shop.go', 'a.go'), { label: 'Since last commit' });
    await expect(page.locator('#changes .change-group').first().locator('a.change-file')).toHaveText(['a.go', 'b.go', 'shop.go']);
    await expect(page.locator('#changes a.change-file.selected')).toHaveCount(0);
  } finally {
    stop();
    for (const name of ['a.go', 'b.go', 'c.go']) app.plugins.diffs.clear(name);
  }
});
