import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launch, menuItem, saveOnDisk } from './helpers.js';

let app;
test.beforeAll(async () => {
  app = await launch();
});
test.afterAll(() => app.stop());

const SOURCE = 'function add(a, b) {\n  /* the sum,\n     never the product */\n  return a + b;\n}\n';
test.beforeEach(async () => {
  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true, force: true });
  await saveOnDisk(app.root, 'add.js', SOURCE);
});

const open = async (page) => {
  await page.goto(`${app.base}/?path=add.js`);
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
};
const lineEl = (page, n) => page.locator(`#doc .text-line[data-n="${n}"]`);

test('a code file opens from the explorer highlighted, one numbered line per source line', async ({ page }) => {
  await page.goto(app.base);
  await page.locator('#tree a.file[data-path="add.js"]').click();
  await expect(page.locator('#doc .text-line')).toHaveCount(5);
  await expect(lineEl(page, 1).locator('.hljs-keyword')).toHaveText('function');
  // the comment runs over two lines and is coloured on both
  await expect(lineEl(page, 3).locator('.hljs-comment')).toHaveText('     never the product */');
  expect(await lineEl(page, 4).evaluate((el) => getComputedStyle(el, '::before').content)).toBe('"4"');
  // the numbers are drawn, not text: a selection of the file copies only the code
  const copied = await page.evaluate(() => {
    getSelection().selectAllChildren(document.querySelector('#doc .text-source'));
    return String(getSelection());
  });
  expect(copied.trim()).toBe(SOURCE.trim());
});

test('a selection over several lines takes a comment, whose card sits under the line it ends on', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const from = document.querySelector('#doc .text-line[data-n="2"] .hljs-comment').firstChild;
    const to = document.querySelector('#doc .text-line[data-n="3"] .hljs-comment').firstChild;
    getSelection().setBaseAndExtent(from, 2, to, to.data.indexOf('product') + 'product'.length);
  });
  await page.keyboard.press('c');
  await page.locator('body > #composer textarea').fill('say why');
  await page.locator('body > #composer').getByRole('button', { name: 'Save' }).click();

  const card = page.locator('#doc .rd-comment');
  await expect(card).toHaveText('say why');
  expect(await card.evaluate((el) => el.previousElementSibling.dataset.n)).toBe('3');
  const file = await fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');
  expect(file).toMatch(/### c_[0-9a-f]+ · line 2 · user · .+\n> the sum, never the product\n/);
  expect(await page.evaluate(() => [...CSS.highlights.get('rd-comment')].map(String).join('|'))).toContain('never the product');
});

test('a code file is edited as text, and the view follows the save', async ({ page }) => {
  await open(page);
  await page.locator('#mode-edit').click();
  await page.locator('#editor').fill('let x = 1;\n');
  await page.locator('#save').click();
  await expect.poll(() => fs.readFile(path.join(app.root, 'add.js'), 'utf8')).toBe('let x = 1;\n');
  await page.locator('#mode-view').click();
  await expect(page.locator('#doc .text-line')).toHaveText(['let x = 1;']);
});

test('an html file shows its source, and nothing in it runs or renders', async ({ page }) => {
  await saveOnDisk(app.root, 'page.html', '<h1 id="big">Title</h1>\n<img src=x onerror="document.title=\'pwned\'">\n');
  await page.goto(`${app.base}/?path=page.html`);
  await expect(page.locator('#doc .text-line').first()).toHaveText('<h1 id="big">Title</h1>');
  await expect(page.locator('#doc h1#big, #doc img')).toHaveCount(0);
  expect(await page.title()).not.toBe('pwned');
});

test('the context menu offers a comment on a selected line', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const node = document.querySelector('#doc .text-line[data-n="4"]').lastChild;
    getSelection().setBaseAndExtent(node, 0, node, node.data.length);
  });
  const box = await page.evaluate(() => {
    const r = getSelection().getRangeAt(0).getClientRects()[0];
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(box.x, box.y, { button: 'right' });
  await expect(menuItem(page, 'Add comment')).toBeVisible();
});
