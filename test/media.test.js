import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { formatSize, renderMedia } from '../plugins/media/media.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';
import { versionOf } from '../src/workspace/write.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');

test('an image is shown from /files under the mount point, a pdf opens in a tab of its own', () => {
  const image = renderMedia('shots/a b.png', 2048, '/docs').html;
  assert.match(image, /<img src="\/docs\/files\/shots\/a%20b\.png" alt="a b\.png">/);
  assert.match(image, /a b\.png · 2\.0 KB/);
  const pdf = renderMedia('r"<x>.pdf', 3 * 1024 * 1024).html;
  assert.match(pdf, /<a class="media-open" href="\/files\/r%22%3Cx%3E\.pdf" target="_blank" rel="noopener">/);
  assert.ok(!pdf.includes('<x>'), pdf);
  assert.deepEqual([formatSize(10), formatSize(1536), formatSize(50 * 1024 * 1024)], ['10 B', '1.5 KB', '50 MB']);
});

async function start(t, { serveAll = false } = {}) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-media-')));
  await fs.writeFile(path.join(root, 'dot.png'), PNG);
  await fs.writeFile(path.join(root, 'r.pdf'), '%PDF-1.4\n%%EOF\n');
  await fs.writeFile(path.join(root, 'big.png'), Buffer.alloc(6 * 1024 * 1024, 1));
  await fs.writeFile(path.join(root, 'n.md'), '# N\n');
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  clearTreeCache();
  const server = createApp({ root, plugins, serveAll });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });
  const call = (method, url, body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: { 'Content-Type': 'application/json', Origin: base } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, json: text.startsWith('{') ? JSON.parse(text) : text }));
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  return { root, base, call };
}

test('an image or a pdf opens whatever its size, is never searched or saved, and a pdf is served once a plugin shows it', async (t) => {
  const { base, call } = await start(t);
  const tree = (await call('GET', '/api/tree')).json;
  assert.deepEqual(tree.children.map((c) => c.name).sort(), ['big.png', 'dot.png', 'n.md', 'r.pdf']);

  const big = (await call('GET', '/api/file?path=big.png')).json;
  assert.equal(big.type, 'media.view');
  assert.equal(big.editable, false);
  assert.equal(big.version, versionOf(Buffer.alloc(6 * 1024 * 1024, 1)));
  assert.equal((await call('GET', '/api/search?q=PDF')).json.results.length, 0);

  const pdf = await fetch(`${base}/files/r.pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(pdf.headers.get('content-security-policy'), null); // a sandbox would stop Chrome's viewer

  assert.equal((await call('GET', '/api/raw?path=dot.png')).status, 400);
  assert.equal((await call('PUT', '/api/file?path=dot.png', { source: 'x', version: versionOf(PNG), eol: 'lf' })).status, 403);
});

test('a remark on an image is on the whole file: kept with no quote or line, and a fix that left the file alone is flagged', async (t) => {
  const { root, call } = await start(t);
  assert.equal((await call('POST', '/api/comments', { path: 'dot.png', line: 1, quote: 'x', version: versionOf(PNG), text: 'no' })).status, 400);

  const made = await call('POST', '/api/comments', { path: 'dot.png', whole: true, text: 'crop the margin' });
  assert.equal(made.status, 201);
  assert.deepEqual([made.json.location, made.json.quote, made.json.version], ['whole file', '', versionOf(PNG).slice(0, 8)]);
  const file = await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8');
  assert.match(file, /### c_[0-9a-f]+ · whole file · user · .+ · v[0-9a-f]{8}\n\ncrop the margin\n/);
  // the image's bytes are not copied: nothing diffs an image
  assert.deepEqual(await fs.readdir(path.join(root, '.reviewdesk', 'snapshots')).catch(() => []), []);

  const { id } = made.json;
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed', note: 'done' });
  let doc = (await call('GET', '/api/file?path=dot.png')).json;
  assert.deepEqual([doc.comments[0].status, doc.comments[0].unchanged, doc.comments[0].line], ['fixed', true, null]);
  assert.deepEqual((await call('GET', `/api/comments/${id}/change`)).json, { available: true, hunks: [], unchanged: true, whole: true });

  await call('POST', `/api/comments/${id}/reopen`, {});
  await fs.writeFile(path.join(root, 'dot.png'), Buffer.concat([PNG, Buffer.from([0])]));
  await call('POST', `/api/comments/${id}/resolve`, { outcome: 'fixed', note: 'cropped' });
  doc = (await call('GET', '/api/file?path=dot.png')).json;
  assert.equal(doc.comments[0].unchanged, false);
  assert.equal((await call('GET', `/api/comments/${id}/change`)).json.unchanged, false);
});

test('a markdown document takes a remark on the whole file too', async (t) => {
  const { call } = await start(t);
  const made = await call('POST', '/api/comments', { path: 'n.md', whole: true, text: 'split it' });
  assert.equal(made.status, 201);
  const doc = (await call('GET', '/api/file?path=n.md')).json;
  assert.deepEqual(doc.comments.map((c) => [c.location, c.text]), [['whole file', 'split it']]);
});
