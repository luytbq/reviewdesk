import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

import { formatCommentFile } from '../src/shared/comment-file.js';
import { launch, menuItem, saveOnDisk, scrollPart, scrollTop, spySettled } from './helpers.js';

let root;
let base;
let stop;

test.beforeAll(async () => {
  ({ root, base, stop } = await launch());
});

test.afterAll(() => stop());

// Each test starts with no comments; the documents it writes are its own.
test.beforeEach(() => fs.rm(path.join(root, '.reviewdesk'), { recursive: true, force: true }));

const FILLER = Array.from({ length: 40 }, (_, i) => `Filler ${i + 1}.`).join('\n\n');
const DOC = `# Review

First paragraph with a weak claim in it.

Second paragraph.

\`\`\`html
<!-- [markdown-explorer-comment] only an example -->
\`\`\`

## Long

${FILLER}
`;
const FIRST = 'First paragraph with a weak claim in it.';

const composer = (page) => page.locator('body > #composer');
const cards = (page) => page.locator('#doc .rd-comment');
const onDisk = () => fs.readFile(path.join(root, 'review.md'), 'utf8');
const commentFile = (at = root) => fs.readFile(path.join(at, '.reviewdesk', 'comments.md'), 'utf8').catch(() => '');

let planted = 0;
/** Comments as a clone or another session left them in the comment file. */
async function plant(rel, comments, at = root) {
  await fs.mkdir(path.join(at, '.reviewdesk'), { recursive: true });
  const docs = [{ path: rel, comments: comments.map(([line, quote, text]) => ({
    id: `c_${(++planted).toString(16).padStart(4, '0')}`,
    location: `line ${line}`,
    author: 'user',
    time: '2026-12-01 10:00',
    version: null,
    status: null,
    quote,
    text,
    replies: [],
  })) }];
  await fs.writeFile(path.join(at, '.reviewdesk', 'comments.md'), formatCommentFile(docs));
}

/** A request the way another client of the server makes it, Origin and all. */
const call = (method, url, body) =>
  new Promise((resolve, reject) => {
    const { port } = new URL(base);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers: { 'Content-Type': 'application/json', Origin: base } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
      },
    );
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
const onlyComment = async () => (await call('GET', '/api/file?path=review.md')).json.comments[0];

async function open(page, at = base) {
  await saveOnDisk(root, 'review.md', DOC);
  await page.goto(`${at}/?path=review.md`);
  await expect(page.locator('#doc h1')).toHaveText('Review');
  await expect(page.locator('html[data-live="on"]')).toHaveCount(1);
}

/** Select `text`, which must sit inside one text node. */
const select = (page, text) =>
  page.evaluate((needle) => {
    const walker = document.createTreeWalker(document.getElementById('doc'), NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const at = walker.currentNode.data.indexOf(needle);
      if (at === -1) continue;
      getSelection().setBaseAndExtent(walker.currentNode, at, walker.currentNode, at + needle.length);
      return;
    }
    throw new Error(`not on the page: ${needle}`);
  }, text);

/** Right-click the middle of whatever is selected. */
async function rightClickSelection(page) {
  const { x, y } = await page.evaluate(() => {
    const r = getSelection().getRangeAt(0).getClientRects()[0];
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(x, y, { button: 'right' });
}

async function addComment(page) {
  await rightClickSelection(page);
  await menuItem(page, 'Add comment').click();
}

async function comment(page, passage, text) {
  await select(page, passage);
  await addComment(page);
  await composer(page).locator('textarea').fill(text);
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(composer(page)).toBeHidden();
}

test('a comment on a selection goes to the comment file, never into the document, and is shown and marked', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite a source\nor cut it');

  expect(await onDisk()).toBe(DOC);
  expect(await commentFile()).toMatch(/^### c_[0-9a-f]+ · line 3 · user · .+\n> weak claim\n\ncite a source\nor cut it\n$/m);
  await expect(cards(page)).toHaveCount(1); // the comment line in the code block is markdown-explorer's, and text
  await expect(cards(page)).toHaveText('cite a source\nor cut it'); // the remark alone, the passage is marked above it
  expect(await page.evaluate(() => [...CSS.highlights.get('rd-comment')].map(String))).toEqual(['weak claim']);
});

test('a word repeated in its table is quoted with enough around it to find the one selected', async ({ page }) => {
  await saveOnDisk(root, 'review.md', '| a | b |\n|---|---|\n| lock with CAS here | x |\n| later on, write by CAS, hold it | CAS again |\n');
  await page.goto(`${base}/?path=review.md`);
  await expect(page.locator('#doc table')).toBeVisible();
  await page.evaluate(() => {
    const node = [...document.querySelectorAll('#doc td')][2].firstChild;
    const at = node.data.indexOf('CAS');
    getSelection().setBaseAndExtent(node, at, node, at + 3);
  });
  await addComment(page);
  await composer(page).locator('textarea').fill('spell it out');
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(cards(page)).toHaveCount(1);

  expect(await commentFile()).toContain('> by CAS\n\nspell it out');
  expect(await page.evaluate(() => [...CSS.highlights.get('rd-comment')].map(String))).toEqual(['by CAS']);
});

test('a triple click comments on its own paragraph, not the next', async ({ page }) => {
  await open(page);
  await page.locator('#doc p', { hasText: 'First paragraph' }).click({ clickCount: 3 });
  await addComment(page);
  await composer(page).locator('textarea').fill('rewrite');
  await page.keyboard.press('ControlOrMeta+Enter');
  await expect(cards(page)).toHaveCount(1);
  expect(await commentFile()).toContain(`> ${FIRST}\n\nrewrite`);
});

test('commenting leaves the page scrolled where it was', async ({ page }) => {
  await open(page);
  const before = await scrollPart(page, 0.5);
  await spySettled(page); // a scroll event still on its way would close the menu
  const passage = await page.evaluate(() => {
    const pane = document.getElementById('content').getBoundingClientRect();
    return [...document.querySelectorAll('#doc p')].find((p) => p.getBoundingClientRect().top > pane.top + 100).textContent;
  });

  // Hold the answer until the watcher has reported the write, so its event cannot
  // win the race and reload to the section heading.
  await page.route('**/api/comments', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fulfill({ response });
  });

  // Every position the pane passes through, because the final one is right either way.
  await page.evaluate(() => {
    window.tops = [];
    const pane = document.getElementById('content');
    pane.addEventListener('scroll', () => window.tops.push(pane.scrollTop));
  });
  await comment(page, passage, 'why?');
  await page.waitForTimeout(400);

  expect(await scrollTop(page)).toBe(before);
  expect((await page.evaluate(() => window.tops)).filter((top) => top !== before)).toEqual([]);
});

test('a comment can be edited and deleted', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'first try');

  await cards(page).click({ button: 'right' });
  await menuItem(page, 'Edit comment').click();
  await expect(composer(page).locator('textarea')).toHaveValue('first try');
  await composer(page).locator('textarea').fill('second try');
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(cards(page)).toContainText('second try');
  expect(await commentFile()).toContain('> weak claim\n\nsecond try');

  page.once('dialog', (dialog) => dialog.accept());
  // The marked passage answers for its card.
  await page.evaluate(() => getSelection().removeAllRanges());
  const passage = await page.evaluate(() => {
    const r = [...CSS.highlights.get('rd-comment')][0].getClientRects()[0];
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(passage.x, passage.y, { button: 'right' });
  await menuItem(page, 'Delete comment').click();
  await expect(cards(page)).toHaveCount(0);
  expect(await commentFile()).not.toContain('weak claim');
  expect(await onDisk()).toBe(DOC);
});

test('a comment whose passage is rewritten on disk stays, labelled as changed', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite a source');
  await saveOnDisk(root, 'review.md', DOC.replace('a weak claim', 'a sourced claim'));
  await expect(page.locator('#doc')).toContainText('a sourced claim');
  await expect(cards(page)).toHaveCount(1);
  await expect(cards(page).locator('.rd-comment-lost')).toHaveText('This passage changed: weak claim');
  // Under the paragraph the passage was in, not at the top of the page.
  await expect(cards(page).locator('xpath=preceding-sibling::*[1]')).toHaveText('First paragraph with a sourced claim in it.');
  await expect(page.locator('#comment-list')).toContainText('This passage changed: cite a source');
});

test('a fixed comment whose passage the fix rewrote stays where the passage was, showing what it quoted', async ({ page }) => {
  await open(page);
  await comment(page, 'Second paragraph.', 'say more');
  const { id } = await onlyComment();
  await saveOnDisk(root, 'review.md', DOC.replace('Second paragraph.', 'Second paragraph, with more.'));
  await expect(page.locator('#doc')).toContainText('Second paragraph, with more.');
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed' });
  await expect(cards(page).locator('.rd-comment-state')).toHaveText('Fixed by user');

  await expect(cards(page).locator('.rd-comment-lost')).toHaveText('Was: Second paragraph.');
  await expect(cards(page).locator('xpath=preceding-sibling::*[1]')).toHaveText('Second paragraph, with more.');
  await expect(page.locator('#comment-list')).toHaveText('Fixed: say more · Was: Second paragraph.');
});

test('a comment finds its paragraph again when the file moves underneath it', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await addComment(page);
  await composer(page).locator('textarea').fill('cite');

  const moved = DOC.replace('# Review\n', '# Review\n\nInserted by somebody else.\n');
  await saveOnDisk(root, 'review.md', moved);
  await expect(page.locator('#doc')).toContainText('Inserted by somebody else.');
  await composer(page).getByRole('button', { name: 'Save' }).click();

  await expect(cards(page)).toHaveCount(1);
  expect(await onDisk()).toBe(moved);
  expect(await commentFile()).toMatch(/ · line 5 · user · .+\n> weak claim\n/);
});

test('a comment whose paragraph was rewritten is refused and kept', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await addComment(page);
  await composer(page).locator('textarea').fill('cite');

  const rewritten = DOC.replace(FIRST, 'Nothing like it.');
  await saveOnDisk(root, 'review.md', rewritten);
  await expect(page.locator('#doc')).toContainText('Nothing like it.');
  await composer(page).getByRole('button', { name: 'Save' }).click();

  await expect(composer(page).locator('.composer-error')).toContainText('changed on disk');
  await expect(composer(page).locator('textarea')).toHaveValue('cite');
  expect(await commentFile()).toBe('');
});

test('read-only shows comments and offers no way to write one', async ({ page }) => {
  const other = await launch({ readOnly: true });
  try {
    await saveOnDisk(other.root, 'review.md', `${FIRST}\n`);
    await plant('review.md', [[1, 'weak claim', 'cite']], other.root);
    await page.goto(`${other.base}/?path=review.md`);
    await expect(cards(page)).toContainText('cite');
    await cards(page).click({ button: 'right' });
    await expect(page.locator('#ctx-menu')).toBeHidden();
    await select(page, 'weak claim');
    await rightClickSelection(page);
    await expect(page.locator('#ctx-menu')).toBeHidden();
    await page.keyboard.press('c');
    await expect(composer(page)).toBeHidden();
  } finally {
    await other.stop();
  }
});

test('the comment file reporting our own comment does not start a second reload', async ({ page }) => {
  await open(page);
  let renders = 0;
  await page.route('**/api/file?*', async (route) => {
    if (route.request().method() === 'GET') {
      renders++;
      await new Promise((resolve) => setTimeout(resolve, 500)); // well past the watcher's debounce
    }
    await route.continue();
  });
  await comment(page, 'weak claim', 'cite');
  await expect(cards(page)).toHaveCount(1);
  await page.waitForTimeout(200);
  expect(renders).toBe(1);
});

test('a right click away from the selection keeps the browser menu', async ({ page }) => {
  await open(page);
  // What macOS does on its own: the word under the press is selected before
  // contextmenu fires. Done by hand so it happens on every platform.
  await page.evaluate(() => {
    document.getElementById('doc').addEventListener(
      'mousedown',
      (event) => getSelection().selectAllChildren(event.target),
      true,
    );
  });
  await page.locator('#doc p', { hasText: 'Second paragraph' }).click({ button: 'right', position: { x: 20, y: 10 } });
  expect(await page.evaluate(() => String(getSelection()).trim())).not.toBe('');
  await expect(page.locator('#ctx-menu')).toBeHidden();
});

test('c comments on the selection', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await page.keyboard.press('c');
  await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');
  await expect(composer(page).locator('textarea')).toHaveValue('');
});

test('Ctrl+K comments on the selection', async ({ page }) => {
  await open(page);
  await select(page, 'weak claim');
  await page.keyboard.press('Control+k');
  await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');
  await expect(composer(page).locator('textarea')).toHaveValue('');
});

test('Ctrl+K on a marked passage edits its comment', async ({ page }) => {
  await plant('review.md', [[3, 'weak claim', 'cite it']]);
  await open(page);
  await expect(cards(page)).toHaveCount(1);
  await select(page, 'claim');
  await page.evaluate(() => getSelection().collapseToStart()); // where a click on the word leaves it
  await page.keyboard.press('Control+k');
  await expect(composer(page).locator('textarea')).toHaveValue('cite it');
});

test('Ctrl+K with nothing selected does nothing', async ({ page }) => {
  await open(page);
  await page.evaluate(() => getSelection().removeAllRanges());
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(200); // the composer opens synchronously, so this is margin, not a race
  await expect(composer(page)).toBeHidden();
});

const THREE = [[3, 'weak claim', 'near the top'], [51, 'Filler 20.', 'in the middle'], [71, 'Filler 30.', 'further down']];
const items = (page) => page.locator('#comment-list button');

/** Where an element sits in the document pane, 0 at the top and 1 at the foot. */
const placeInPane = (locator) =>
  locator.evaluate((el) => {
    const pane = document.getElementById('content').getBoundingClientRect();
    return (el.getBoundingClientRect().top - pane.top) / pane.height;
  });

test('the Comments tab lists the comments and scrolls to the one clicked', async ({ page }) => {
  await open(page);
  await expect(page.locator('#toc')).toBeVisible(); // the outline is the default
  await expect(page.locator('#comment-count')).toHaveText('');
  await plant('review.md', THREE);
  await page.reload();
  await expect(page.locator('#comment-count')).toHaveText('3');

  await page.getByRole('button', { name: 'Comments' }).click();
  await expect(page.locator('#toc')).toBeHidden();
  await expect(items(page)).toHaveText(['near the top', 'in the middle', 'further down']);

  for (const i of [1, 2, 0]) {
    await items(page).nth(i).click();
    await expect.poll(() => placeInPane(cards(page).nth(i))).toBeGreaterThan(0);
    await expect.poll(() => placeInPane(cards(page).nth(i))).toBeLessThan(0.4);
  }

  await page.getByRole('button', { name: 'Outline', exact: true }).click();
  await expect(page.locator('#toc a.active')).toBeVisible();
  await expect(page.locator('#comment-list')).toBeHidden();
});

test('a comment handled elsewhere shows how, and Accept takes it out of the page and the file', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite');
  await page.getByRole('button', { name: 'Comments' }).click();
  await expect(items(page)).toHaveText(['cite']);

  // as Claude does through its plugin: no document changes, and the page still hears of it
  const { id } = await onlyComment();
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'answered', note: 'see section 2' });
  await expect(cards(page).locator('.rd-comment-state')).toHaveText('Answered by user');
  await expect(cards(page).locator('.rd-comment-reply')).toContainText('see section 2');
  await expect(items(page)).toHaveText(['Answered: cite']);

  await cards(page).getByRole('button', { name: 'Accept' }).click();
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#comment-list')).toHaveText('No comments.');
  expect(await commentFile()).not.toContain('cite');
});

test('Reopen sends a handled comment back to open with the reason in its history', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite');
  const { id } = await onlyComment();
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'declined', note: 'it is cited below' });
  await expect(cards(page).locator('.rd-comment-state')).toHaveText('Declined by user');

  await cards(page).getByRole('button', { name: 'Reopen' }).click();
  await composer(page).locator('textarea').fill('it is not');
  await composer(page).getByRole('button', { name: 'Save' }).click();
  await expect(cards(page).locator('.rd-comment-state')).toHaveCount(0);
  await expect(cards(page).locator('.rd-comment-reply')).toHaveText([/it is cited below/, /it is not/]);
  expect((await onlyComment()).status).toBe(null);
});

test('Show change puts the lines of the passage before and after the fix under the card, and an untouched fix is flagged', async ({ page }) => {
  await open(page);
  await comment(page, 'weak claim', 'cite');
  const { id } = await onlyComment();
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed' });
  await expect(cards(page).locator('.rd-comment-flag')).toHaveText('Marked fixed, but the passage reads the same');

  await call('POST', `/api/comments/${id}/reopen`, {});
  await saveOnDisk(root, 'review.md', DOC.replace('a weak claim', 'a claim (Smith 2020)'));
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed', note: 'cited' });
  await expect(cards(page).locator('.rd-comment-state')).toHaveText('Fixed by user');
  await expect(cards(page).locator('.rd-comment-flag')).toHaveCount(0);

  await cards(page).getByRole('button', { name: 'Show change' }).click();
  const change = cards(page).locator('.rd-comment-change');
  await expect(change.locator('.del')).toHaveText(`- ${FIRST}\n`);
  await expect(change.locator('.ins')).toHaveText('+ First paragraph with a claim (Smith 2020) in it.\n');
  await cards(page).getByRole('button', { name: 'Show change' }).click();
  await expect(change).toHaveCount(0);
});

test.describe('in a wide window', () => {
  test.use({ viewport: { width: 1700, height: 900 } });

  /** The box of each card and of the text, and the top of each marked passage. */
  const layout = (page) =>
    page.evaluate(() => {
      const box = (el) => {
        const { top, bottom, left, right } = el.getBoundingClientRect();
        return { top, bottom, left, right };
      };
      return {
        cards: [...document.querySelectorAll('#doc .rd-comment')].map(box),
        text: box(document.querySelector('#doc p, #doc table')),
        doc: box(document.getElementById('doc')),
        marks: [...CSS.highlights.get('rd-comment')].map((r) => r.getBoundingClientRect().top),
      };
    });

  test('cards stand in a column right of the text, level with their passages and never over each other', async ({ page }) => {
    await plant('review.md', [[3, 'First paragraph', 'one'], [3, 'weak claim', 'two\nlines'], [51, 'Filler 20.', 'far below']]);
    await open(page);
    await expect(cards(page)).toHaveCount(3);
    const { cards: boxes, text, doc, marks } = await layout(page);
    for (const box of boxes) {
      expect(box.left).toBeGreaterThanOrEqual(text.right);
      expect(box.right).toBeLessThanOrEqual(doc.right);
    }
    expect(Math.abs(boxes[0].top - marks[0])).toBeLessThan(2);
    expect(boxes[1].top).toBeGreaterThan(boxes[0].bottom);
    expect(Math.abs(boxes[2].top - marks[2])).toBeLessThan(2);
  });

  test('a card that grows pushes the next one down, and a narrow window puts them back under the text', async ({ page }) => {
    await plant('review.md', [[3, 'First paragraph', 'one'], [3, 'weak claim', 'two']]);
    await open(page);
    await expect(cards(page)).toHaveCount(2);
    await cards(page).first().evaluate((el) => (el.querySelector('.rd-comment-text').textContent = 'x\n'.repeat(12)));
    await expect.poll(async () => {
      const { cards: [a, b] } = await layout(page);
      return b.top - a.bottom;
    }).toBeGreaterThan(0);

    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(page.locator('#doc.rd-comment-column')).toHaveCount(0);
    const { cards: [card], text } = await layout(page);
    expect(card.left).toBe(text.left);
    expect(card.top).toBeGreaterThanOrEqual(text.bottom);
  });

  test('a stack of cards longer than the document can be scrolled to its end', async ({ page }) => {
    await plant('review.md', Array.from({ length: 12 }, (_, i) => [79, 'Filler 34.', `${i}\n`.repeat(10).trim()]));
    await open(page);
    await expect(cards(page)).toHaveCount(12);
    await page.evaluate(() => (document.getElementById('content').scrollTop = 1e6));
    const { cards: boxes, doc } = await layout(page);
    expect(boxes.at(-1).bottom).toBeLessThan(doc.bottom);
  });

  test('a card on a table row leaves no row behind', async ({ page }) => {
    await saveOnDisk(root, 'review.md', '| a | b |\n|---|---|\n| one | x |\n| two | y |\n');
    await plant('review.md', [[3, 'one', 'which?']]);
    await page.goto(`${base}/?path=review.md`);
    await expect(cards(page)).toHaveCount(1);
    const gap = await page.evaluate(() => {
      const [first, , second] = document.querySelectorAll('#doc tbody tr');
      return second.getBoundingClientRect().top - first.getBoundingClientRect().bottom;
    });
    expect(gap).toBeLessThan(2);
    const { cards: [card], marks: [mark] } = await layout(page);
    expect(Math.abs(card.top - mark)).toBeLessThan(2);
  });

  test('the first comment brings the column without moving the passage being read', async ({ page }) => {
    const long = Array.from({ length: 40 }, (_, i) => `Entry ${i}. ${'words that wrap at the width of the pane '.repeat(9)}`).join('\n\n');
    await saveOnDisk(root, 'review.md', `# Review\n\n${long}\n`);
    await page.goto(`${base}/?path=review.md`);
    await expect(page.locator('#doc p')).toHaveCount(40);
    await scrollPart(page, 0.5);
    await spySettled(page);
    const top = () =>
      page.evaluate(() => {
        const pane = document.getElementById('content').getBoundingClientRect();
        window.reading ??= [...document.querySelectorAll('#doc p')].find((p) => p.getBoundingClientRect().top >= pane.top).dataset.line;
        return document.querySelector(`#doc p[data-line="${window.reading}"]`).getBoundingClientRect().top;
      });
    const before = await top();
    const entry = await page.evaluate(() => document.querySelector(`#doc p[data-line="${window.reading}"]`).textContent.split('.')[0]);
    await comment(page, `${entry}.`, 'why?');
    await expect(cards(page)).toHaveCount(1);
    expect(Math.abs((await top()) - before)).toBeLessThan(2);
  });
});

test.describe('on a touchscreen', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a selection offers a button, and a tap on the card edits it', async ({ page }) => {
    await open(page);
    await select(page, 'weak claim');
    await page.locator('body > #comment-button').tap();
    await expect(composer(page).locator('textarea')).toBeFocused();
    await composer(page).locator('textarea').fill('cite');
    await composer(page).getByRole('button', { name: 'Save' }).tap();
    await expect(composer(page)).toBeHidden();
    expect(await commentFile()).toContain('> weak claim\n\ncite');

    await cards(page).tap();
    await menuItem(page, 'Edit comment').tap();
    await composer(page).locator('textarea').fill('cite it');
    await composer(page).getByRole('button', { name: 'Save' }).tap();
    await expect(cards(page)).toContainText('cite it');
  });

  test('picking from the list closes the drawer over the comment', async ({ page }) => {
    await plant('review.md', THREE);
    await open(page);
    await expect(cards(page)).toHaveCount(3);
    await page.locator('#open-right').tap();
    await page.getByRole('button', { name: 'Comments' }).tap();
    await items(page).nth(1).tap();
    await expect(page.locator('html[data-drawer]')).toHaveCount(0);
    await expect.poll(() => placeInPane(cards(page).nth(1))).toBeLessThan(0.4);
  });

  test('the button survives the tap that drops the selection, then goes', async ({ page }) => {
    await open(page);
    const offer = page.locator('body > #comment-button');
    await select(page, 'weak claim');
    await expect(offer).toBeVisible();
    // iOS collapses the selection between touchstart and click.
    await page.evaluate(async () => {
      getSelection().removeAllRanges();
      await new Promise((resolve) => setTimeout(resolve, 100));
      document.getElementById('comment-button').click();
    });
    await expect(composer(page).locator('.composer-quote')).toHaveText('weak claim');

    await composer(page).getByRole('button', { name: 'Cancel' }).tap();
    await select(page, 'weak claim');
    await expect(offer).toBeVisible();
    await page.evaluate(() => getSelection().removeAllRanges());
    await expect(offer).toBeHidden();
  });
});

test('a mouse selection raises no button', async ({ page }) => {
  await open(page);
  await page.mouse.click(600, 400);
  await select(page, 'weak claim');
  await page.waitForTimeout(100);
  await expect(page.locator('body > #comment-button')).toBeHidden();
});

test('the explorer marks a file once it holds a comment, and unmarks it when accepted', async ({ page }) => {
  const row = page.locator('#tree a.file[data-path="review.md"]');
  await open(page);
  await expect(row).not.toHaveAttribute('data-comments');

  await comment(page, 'weak claim', 'cite a source');
  await expect(row).toHaveAttribute('data-comments', '1');

  // Accepted from another page: this one hears of it through the comment file's change.
  await call('POST', `/api/comments/${(await onlyComment()).id}/accept`, {});
  await expect(row).not.toHaveAttribute('data-comments');
});

test('a closed directory hints at the comments inside it, an open one leaves that to its files', async ({ page }) => {
  await fs.mkdir(path.join(root, 'drafts'), { recursive: true });
  await saveOnDisk(root, 'drafts/plan.md', '# Plan\n\nStep.\n');
  await plant('drafts/plan.md', [[3, 'Step', 'which?']]);
  try {
    await open(page);
    const summary = page.locator('#tree details[data-path="drafts"] > summary');
    const ring = () => summary.evaluate((el) => getComputedStyle(el, '::after').content);

    // The server may still hold the previous test's tree for its cached second,
    // from before drafts/ existed; focus runs loadTree again until it lets go.
    const plan = page.locator('#tree a.file[data-path="drafts/plan.md"]');
    await expect(async () => {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(plan).toHaveAttribute('data-comments', '1', { timeout: 300 });
    }).toPass();
    await expect(summary).toHaveClass(/has-comments/);

    // Whether drafts/ arrives open depends on whether the expanded set was saved before it existed.
    const details = page.locator('#tree details[data-path="drafts"]');
    if (await details.getAttribute('open') !== null) await summary.click();
    await expect(details).not.toHaveAttribute('open');
    expect(await ring()).not.toBe('none');

    await summary.click();
    await expect(details).toHaveAttribute('open');
    expect(await ring()).toBe('none'); // open: the file's own dot is on screen
  } finally {
    await fs.rm(path.join(root, 'drafts'), { recursive: true, force: true });
  }
});
