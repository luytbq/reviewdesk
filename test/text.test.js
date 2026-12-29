import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { languageOf, renderText, splitLines } from '../plugins/text/text.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const lines = (html) => [...html.matchAll(/<span class="text-line" data-line="(\d+)" data-line-end="(\d+)" data-n="(\d+)">/g)].map((m) => m.slice(1).map(Number));

test('a highlight span that runs over a line break is closed and opened again on every line it covers', () => {
  assert.deepEqual(splitLines('<span class="a">x\ny<span class="b">z\nw</span></span>q'), [
    '<span class="a">x</span>',
    '<span class="a">y<span class="b">z</span></span>',
    '<span class="a"><span class="b">w</span></span>q',
  ]);
  const { html } = renderText('/* one\n two */\nlet x;\n', 'a.js');
  assert.match(html, /data-n="2"><span class="hljs-comment"> two \*\/<\/span><\/span>/);
});

test('every source line is one block carrying its zero-based line, and the final newline makes no line of its own', () => {
  assert.deepEqual(lines(renderText('a\n\nb\n', 'n.txt').html), [[0, 1, 1], [1, 2, 2], [2, 3, 3]]);
  assert.deepEqual(lines(renderText('﻿a\r\nb', 'n.txt').html), [[0, 1, 1], [1, 2, 2]]);
  assert.match(renderText('', 'n.txt').html, /This file is empty/);
});

test('html and svg are shown as their source, escaped, never as markup', () => {
  for (const name of ['page.html', 'logo.svg', 'notes.txt']) {
    const { html } = renderText('<svg onload="alert(1)"><script>x()</script></svg>\n', name);
    assert.ok(!/<svg|<script/.test(html), `${name}: ${html}`);
    assert.match(html, /&lt;/);
  }
});

test('the language follows the extension or the whole name, and a file too large to highlight is still shown', () => {
  assert.deepEqual(['a.py', 'b.yml', 'Dockerfile', 'Makefile', 'x.mmd', 'y.LOG'].map(languageOf), ['python', 'yaml', 'dockerfile', 'makefile', null, null]);
  const big = renderText('const a = 1;\n'.repeat(10), 'a.js', { maxHighlight: 50 });
  assert.match(big.html, /Too large to highlight/);
  assert.ok(!big.html.includes('hljs-keyword'));
  assert.equal(lines(big.html).length, 10);
});

test('a code file opens, takes a comment on a line, and saves', async (t) => {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-text-')));
  await fs.writeFile(path.join(root, 'app.js'), 'const a = 1;\nconst b = a + 1;\n');
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  clearTreeCache();
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });
  const send = (method, url, body) =>
    fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify(body) });

  const doc = await (await fetch(`${base}/api/file?path=app.js`)).json();
  assert.equal(doc.type, 'text.source');
  assert.equal(doc.editable, true);
  assert.deepEqual(doc.headings, []);

  const added = await send('POST', '/api/comments', { path: 'app.js', line: 2, quote: 'a + 1', text: 'why +1?', version: doc.version });
  assert.equal(added.status, 201);
  const again = await (await fetch(`${base}/api/file?path=app.js`)).json();
  assert.deepEqual(again.comments.map((c) => [c.location, c.quote]), [['line 2', 'a + 1']]);

  const raw = await (await fetch(`${base}/api/raw?path=app.js`)).json();
  const saved = await send('PUT', '/api/file?path=app.js', { source: 'const a = 2;\n', version: raw.version, eol: raw.eol });
  assert.equal(saved.status, 200);
  assert.equal(await fs.readFile(path.join(root, 'app.js'), 'utf8'), 'const a = 2;\n');
});
