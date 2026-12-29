import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { launch } from './helpers.js';

const CLAUDE_PLUGIN = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'plugins', 'claude');

const dock = (page) => page.locator('body > .rd-dock');
const panel = (page) => dock(page).locator('.rd-dock-panel:not([hidden])');

let app;
let folder;
let beat;
test.afterEach(async () => {
  clearInterval(beat);
  await app?.stop();
  app = null;
  if (folder) await fs.rm(folder, { recursive: true, force: true });
});

/** The Claude plugin with a status file the test writes as the dock would, beating every second. */
async function withDock(dock) {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-dock-'));
  const status = path.join(folder, 'status.json');
  const write = () => fs.writeFile(status, JSON.stringify({ updatedAt: Date.now(), requests: [], ...dock }));
  await write();
  beat = setInterval(() => void write(), 1000);
  const lines = [];
  app = await launch({
    plugins: [{ dir: CLAUDE_PLUGIN, options: { status }, packaged: true }],
    notify: (line) => lines.push(JSON.parse(line.slice('reviewdesk-plugin: '.length))),
  });
  return { dock, write, lines };
}

test('comments can be sent while a turn runs, a prompt cannot, and neither while the CLI waits', async ({ page }) => {
  const { dock: state, write, lines } = await withDock({ state: 'running', pendingComments: 1 });
  await page.goto(`${app.base}/`);
  await dock(page).getByRole('tab', { name: /^Claude/ }).click();
  const send = panel(page).getByRole('button', { name: 'Gửi', exact: true });
  const comments = panel(page).getByRole('button', { name: /^Gửi 1 comment/ });
  await panel(page).getByRole('textbox', { name: 'Prompt cho Claude' }).fill('xem lại');
  await expect(comments).toBeEnabled();
  await expect(send).toBeDisabled();

  state.state = 'waiting';
  await write();
  await expect(comments).toBeDisabled();

  state.state = 'running';
  await write();
  await expect(comments).toBeEnabled();
  await comments.click();
  await expect.poll(() => lines.filter((l) => l.type === 'send-comments').length).toBe(1);
});
