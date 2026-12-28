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
test.beforeEach(() => saveOnDisk(app.root, 'data.csv', 'name,qty\n"apple, red",2\n<b>pear</b>,3\n'));

const open = async (page) => {
  await page.goto(`${app.base}/?path=data.csv`);
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
};

test('a csv opens from the explorer as a table', async ({ page }) => {
  await page.goto(app.base);
  await page.locator('#tree a.file[data-path="data.csv"]').click();
  await expect(page.locator('#doc thead th:not(.csv-line)')).toHaveText(['name', 'qty']);
  await expect(page.locator('#doc tbody td:not(.csv-line)')).toHaveText(['apple, red', '2', '<b>pear</b>', '3']);
  // the plugin's stylesheet, held to the document: line numbers drawn, the page around it untouched
  await expect(page.locator('#doc tbody .csv-line').first()).toHaveAttribute('data-n', '2');
  expect(await page.locator('#doc tbody .csv-line').first().evaluate((el) => getComputedStyle(el, '::before').content)).toBe('"2"');
  await expect(page.locator('#doc')).not.toContainText('csv-view');
});

test('a csv is edited as text, and the table follows the save', async ({ page }) => {
  await open(page);
  await page.locator('#mode-edit').click();
  await page.locator('#editor').fill('name,qty\nplum,9\n');
  await page.locator('#save').click();
  await expect.poll(() => fs.readFile(path.join(app.root, 'data.csv'), 'utf8')).toBe('name,qty\nplum,9\n');
  await page.locator('#mode-view').click();
  await expect(page.locator('#doc tbody td:not(.csv-line)')).toHaveText(['plum', '9']);
});

const cell = (page, text) => page.locator('#doc td:not(.csv-line)').getByText(text, { exact: true });
const store = () => fs.readFile(path.join(app.root, '.reviewdesk', 'comments.md'), 'utf8');

async function comment(page, target, text) {
  await target.selectText();
  await page.keyboard.press('c');
  await page.locator('#composer textarea').fill(text);
  await page.locator('#composer').getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('#composer')).toBeHidden();
}

const markedText = (page) =>
  page.evaluate(() => [...(CSS.highlights.get('rd-comment') ?? [])].map((r) => r.toString()));

test('a comment on a cell goes to the comment file, never into the csv, and can be edited and deleted', async ({ page }) => {
  const before = await fs.readFile(path.join(app.root, 'data.csv'), 'utf8');
  await open(page);
  await comment(page, cell(page, 'apple, red'), 'which red?');

  const card = page.locator('#doc tbody tr:nth-child(2) .rd-comment');
  await expect(card).toHaveText('which red?');
  expect(await markedText(page)).toEqual(['apple, red']);
  await expect(page.locator('#comment-list')).toContainText('which red?');
  expect(await store()).toMatch(/## data\.csv\n\n### c_\w+ · line 2 · user · [^\n]+\n> apple, red\n\nwhich red\?/);

  await card.click({ button: 'right' });
  await page.locator('#ctx-menu').getByText('Edit comment').click();
  await page.locator('#composer textarea').fill('dark red?');
  await page.locator('#composer').getByRole('button', { name: 'Save' }).click();
  await expect(card).toHaveText('dark red?');

  page.on('dialog', (dialog) => dialog.accept());
  await card.click({ button: 'right' });
  await page.locator('#ctx-menu').getByText('Delete comment').click();
  await expect(page.locator('#doc .rd-comment')).toHaveCount(0);
  expect(await store()).not.toContain('dark red?');
  expect(await fs.readFile(path.join(app.root, 'data.csv'), 'utf8')).toBe(before);
});

test('a value repeated in the file is marked on the line and in the cell it was commented on', async ({ page }) => {
  await saveOnDisk(app.root, 'data.csv', 'id,qty\n1,2\n12,2\n4,2\n');
  await open(page);
  await comment(page, page.locator('#doc tbody tr').nth(1).locator('td').nth(2), 'too few');
  await expect(page.locator('#doc tbody tr').nth(2).locator('.rd-comment')).toHaveText('too few');
  const at = await page.evaluate(() => {
    const [range] = CSS.highlights.get('rd-comment');
    const td = range.startContainer.parentElement;
    return [td.parentElement.dataset.line, td.cellIndex];
  });
  expect(at).toEqual(['2', 2]);

  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true });
});

test('a comment follows its passage when rows are added, and is kept with a label when the passage goes', async ({ page }) => {
  await open(page);
  await comment(page, cell(page, 'apple, red'), 'which red?');
  await saveOnDisk(app.root, 'data.csv', 'name,qty\nfig,1\nkiwi,1\n"apple, red",2\n');
  await expect(page.locator('#doc tbody tr').nth(3).locator('.rd-comment')).toHaveText('which red?');
  await saveOnDisk(app.root, 'data.csv', 'name,qty\nfig,1\n');
  await expect(page.locator('#doc .rd-comment-lost')).toHaveText('This passage changed: apple, red');
  await expect(page.locator('#comment-list')).toContainText('This passage changed: which red?');
  await fs.rm(path.join(app.root, '.reviewdesk'), { recursive: true });
});

test('a rename without an extension keeps the file a csv', async ({ page }) => {
  await open(page);
  await page.locator('#tree a.file[data-path="data.csv"]').click({ button: 'right' });
  await page.locator('#ctx-menu').getByText('Rename').click();
  await page.locator('.tree-input').fill('stock');
  await page.locator('.tree-input').press('Enter');
  await expect(page.locator('#tree a.file[data-path="stock.csv"]')).toBeVisible();
  await fs.rm(path.join(app.root, 'stock.csv'));
});

test("a file type's stylesheet reaches nothing outside the document, a stray brace included", async ({ page }) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-grid-'));
  await fs.writeFile(
    path.join(dir, 'reviewdesk-plugin.json'),
    JSON.stringify({ name: 'grid', version: '1.0.0', apiVersion: 1, server: './server.js', contributes: { fileTypes: [{ id: 'grid.grid', title: 'Grid', extensions: ['.grid'], style: './grid.css' }] } }),
  );
  await fs.writeFile(
    path.join(dir, 'server.js'),
    `export function activate(api) { api.fileTypes.registerRenderer('grid.grid', ({ text }) => ({ html: '<p class="grid" data-line="0" data-line-end="1">' + text + '</p>', title: 'g', headings: [] })); }`,
  );
  await fs.writeFile(path.join(dir, 'grid.css'), '.grid { color: rgb(255, 0, 0); }\n#tree { display: none; }\n} #tree { display: none; } x {');
  const other = await launch({ plugins: [{ dir }] });
  try {
    await saveOnDisk(other.root, 'a.grid', 'cell');
    await page.goto(`${other.base}/?path=a.grid`);
    await expect(page.locator('#doc .grid')).toHaveCSS('color', 'rgb(255, 0, 0)');
    await expect(page.locator('#tree')).toBeVisible();
  } finally {
    await other.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
