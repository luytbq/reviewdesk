import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch, saveOnDisk } from './helpers.js';

let app;
test.beforeAll(async () => {
  app = await launch();
});
test.afterAll(() => app.stop());

const PATCH = [
  'diff --git a/src/server.js b/src/server.js',
  'index 1111111..2222222 100644',
  '--- a/src/server.js',
  '+++ b/src/server.js',
  '@@ -10,3 +10,3 @@ function handleWrite(req) {',
  '   const host = req.headers.host;',
  '-  const expected = derive(req);',
  '+  const expected = opts.origin ?? derive(req);',
  '   return expected;',
  'diff --git a/docs/new.md b/docs/new.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/docs/new.md',
  '@@ -0,0 +1 @@',
  '+# New',
  '',
].join('\n');

test.beforeEach(async () => {
  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true, force: true });
  await saveOnDisk(app.root, 'fix.patch', PATCH);
});

const row = (page, kind, text) => page.locator(`#doc .diff-${kind}`, { hasText: text });

test('a patch shows each file under its path with its hunks, both sides numbered, and no way to edit it', async ({ page }) => {
  await page.goto(app.base);
  await page.locator('#tree a.file[data-path="fix.patch"]').click();
  await expect(page.locator('#doc .diff-path')).toHaveText(['src/server.js', 'docs/new.md added']);
  await expect(page.locator('#toc a')).toHaveText(['src/server.js', 'docs/new.md']);
  await expect(page.locator('#doc .diff-hunk').first()).toHaveText('@@ -10,3 +10,3 @@ function handleWrite(req) {');
  const added = row(page, 'add', 'opts.origin');
  expect(await added.evaluate((el) => [getComputedStyle(el, '::before').content, getComputedStyle(el, '::after').content])).toEqual(['""', '"11"']);
  expect(await row(page, 'del', 'derive(req);').evaluate((el) => getComputedStyle(el, '::before').content)).toBe('"11"');
  await expect(page.locator('#mode-edit')).toBeDisabled();
});

test('a comment on a line of the patch names the line of the file it changes, and its card sits under that line', async ({ page }) => {
  await page.goto(`${app.base}/?path=fix.patch`);
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
  await page.evaluate(() => {
    const node = [...document.querySelectorAll('#doc .diff-add .diff-code')].find((el) => el.textContent.includes('opts.origin')).firstChild;
    const at = node.data.indexOf('opts.origin');
    getSelection().setBaseAndExtent(node, at, node, at + 'opts.origin'.length);
  });
  await page.keyboard.press('c');
  await page.locator('body > #composer textarea').fill('validate it as a URL');
  await page.locator('body > #composer').getByRole('button', { name: 'Save' }).click();

  const card = page.locator('#doc .rd-comment');
  await expect(card).toHaveText('validate it as a URL');
  expect(await card.evaluate((el) => el.previousElementSibling.textContent)).toContain('opts.origin');
  const file = await fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');
  expect(file).toMatch(/### c_[0-9a-f]+ · src\/server\.js new side line 11 · user · .+\n> opts\.origin\n/);
});

test('a selection over several lines of the patch copies as a piece of it, without the line numbers', async ({ page }) => {
  await page.goto(`${app.base}/?path=fix.patch`);
  await expect(page.locator('#doc .diff-add')).toHaveCount(2);
  const copied = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#doc .diff-del, #doc .diff-add')].slice(0, 2);
    getSelection().setBaseAndExtent(rows[0], 0, rows[1], rows[1].childNodes.length);
    return String(getSelection());
  });
  expect(copied.trim()).toBe('-  const expected = derive(req);\n+  const expected = opts.origin ?? derive(req);');
});
