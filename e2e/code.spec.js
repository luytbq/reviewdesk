import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch, saveOnDisk } from './helpers.js';

let app;
test.beforeAll(async () => {
  app = await launch();
});
test.afterAll(() => app.stop());

const filler = (n) => Array.from({ length: n }, (_, i) => `        int v${i} = ${i};`).join('\n');
const SOURCE = `package shop;

public class Refunds {
    public void refund(long id) {
        check(id);
${filler(40)}
        done(id);
    }

    int total() {
        return 0;
    }
}
`;

test.beforeEach(async () => {
  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true, force: true });
  await saveOnDisk(app.root, 'Refunds.java', SOURCE);
});

const open = async (page) => {
  await page.goto(`${app.base}/?path=Refunds.java`);
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
};
const lineEl = (page, n) => page.locator(`#doc .text-line[data-n="${n}"]`);

test('the outline lists the class and its methods, and a click goes to the method', async ({ page }) => {
  await open(page);
  await expect(page.locator('#toc a')).toHaveText(['class Refunds', 'refund(long)', 'total()']);
  // a declaration's line is a heading for the outline, and still reads as code
  const size = (n) => lineEl(page, n).evaluate((el) => getComputedStyle(el).fontSize);
  expect(await size(4)).toBe(await size(5));
  await page.locator('#toc a', { hasText: 'total()' }).click();
  await expect(lineEl(page, 49)).toBeInViewport();
});

test('a method folds from the gutter, a click on its code does not fold it, and the folded row unfolds it', async ({ page }) => {
  await open(page);
  await lineEl(page, 4).click();
  await expect(lineEl(page, 5)).toBeVisible();

  const fold = page.locator('#doc details.code-fold').nth(1);
  await fold.locator(':scope > summary').click();
  await expect(lineEl(page, 5)).toBeHidden();
  await expect(lineEl(page, 46)).toBeHidden();
  // the closing brace and the next method stay
  await expect(lineEl(page, 47)).toBeVisible();
  await expect(lineEl(page, 49)).toBeVisible();
  const row = fold.locator(':scope > summary');
  await expect(row).toHaveAttribute('data-hidden', '42');
  expect((await row.boundingBox()).height).toBeGreaterThan(0);
  await row.click();
  await expect(lineEl(page, 5)).toBeVisible();
});

test('a selection of the whole file copies the source, toggles and all', async ({ page }) => {
  await open(page);
  const copied = await page.evaluate(() => {
    getSelection().selectAllChildren(document.querySelector('#doc .text-source'));
    return String(getSelection());
  });
  expect(copied.trim()).toBe(SOURCE.trim());
});

test('a comment inside a method names the method in the comment file', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const line = document.querySelector('#doc .text-line[data-n="46"]');
    getSelection().selectAllChildren(line);
  });
  await page.keyboard.press('c');
  await page.locator('body > #composer textarea').fill('log the refund');
  await page.locator('body > #composer').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#doc .rd-comment')).toHaveText('log the refund');
  const file = await fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');
  expect(file).toMatch(/### c_[0-9a-f]+ · Refunds\.refund\(long\) line 46 · user · /);
});
