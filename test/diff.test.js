import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { lineOf, locationOf, parseDiff, renderDiff } from '../plugins/diff/diff.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const PATCH = [
  'From abc Mon Sep 17 00:00:00 2001',
  'Subject: [PATCH] check the origin',
  '',
  'diff --git a/src/server.js b/src/server.js',
  'index 1111111..2222222 100644',
  '--- a/src/server.js',
  '+++ b/src/server.js',
  '@@ -10,4 +10,4 @@ function handleWrite(req) {',
  '   const host = req.headers.host;',
  '--- a comment that starts like a header',
  '+  const expected = opts.origin ?? derive(req);',
  '   return expected;',
  ' }',
  '\\ No newline at end of file',
  'diff --git a/docs/new.md b/docs/new.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/docs/new.md',
  '@@ -0,0 +1,2 @@',
  '+# New',
  '+<script>alert(1)</script>',
  '',
].join('\n');

test('a git patch is read by file and hunk, its counts deciding where a hunk ends, its message kept as text', () => {
  const { rows, files } = parseDiff(PATCH);
  assert.deepEqual(files.map((f) => [f.oldPath, f.newPath]), [['src/server.js', 'src/server.js'], [null, 'docs/new.md']]);
  assert.deepEqual(rows.map((r) => r.kind), [
    'meta', 'meta', 'meta',
    'file', 'file', 'file', 'file', 'hunk', 'ctx', 'del', 'add', 'ctx', 'ctx', 'note',
    'file', 'file', 'file', 'file', 'hunk', 'add', 'add',
  ]);
  assert.deepEqual([rows[9].old, rows[10].new, rows[11].old, rows[11].new], [11, 11, 12, 12]);
});

test('a diff -u without diff lines starts a file at each --- pair', () => {
  const { files, rows } = parseDiff('--- a.txt\t2026-01-01\n+++ b.txt\n@@ -1 +1 @@\n-x\n+y\n--- c.txt\n+++ c.txt\n@@ -5 +5 @@\n-l\n+m\n');
  assert.deepEqual(files.map((f) => f.path), ['b.txt', 'c.txt']);
  assert.deepEqual(rows.at(-1), { kind: 'add', text: '+m', file: 'c.txt', old: null, new: 5 });
});

test('a comment on a diff line names the line of the file it changes, and the name finds the diff line again', () => {
  assert.equal(locationOf(PATCH, 10), 'src/server.js old side line 11');
  assert.equal(locationOf(PATCH, 11), 'src/server.js new side line 11');
  assert.equal(locationOf(PATCH, 9), 'src/server.js new side line 10'); // context: the new side
  assert.equal(locationOf(PATCH, 8), 'line 8'); // a hunk header is no line of the file
  assert.equal(locationOf(PATCH, 1), 'line 1');
  for (const line of [9, 10, 11, 20]) assert.equal(lineOf(PATCH, locationOf(PATCH, line)), line);
  assert.equal(lineOf(PATCH, 'src/server.js new side line 99'), null);
  assert.equal(lineOf(PATCH, 'line 3'), 3);
  // a path with a middle dot would split the comment heading
  assert.equal(locationOf('--- a/x · y\n+++ b/x · y\n@@ -1 +1 @@\n-a\n+b\n', 5), 'line 5');
});

test('the view escapes every line, numbers both sides, and heads each file in the outline', () => {
  const { html, headings } = renderDiff(PATCH, 'fix.patch');
  assert.ok(!html.includes('<script>'), html);
  assert.match(html, /<div class="diff-row diff-add" data-line="10" data-line-end="11" data-old="" data-new="11"><span class="diff-code">\+  const expected/);
  assert.deepEqual(headings.map((h) => [h.text, h.id]), [['src/server.js', 'diff-src-server-js'], ['docs/new.md', 'diff-docs-new-md']]);
  assert.match(html, /docs\/new\.md <span class="diff-what">added<\/span>/);
});

test('a comment on a patch keeps naming the changed file line when the patch moves under it, and the patch cannot be saved', async (t) => {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-diff-')));
  await fs.writeFile(path.join(root, 'fix.patch'), PATCH);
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
  const doc = async () => (await fetch(`${base}/api/file?path=fix.patch`)).json();

  const first = await doc();
  assert.equal(first.editable, false);
  const added = await send('POST', '/api/comments', { path: 'fix.patch', line: 11, quote: 'opts.origin', text: 'validate it', version: first.version });
  assert.equal(added.status, 201);
  assert.equal((await added.json()).location, 'src/server.js new side line 11');

  // the message grows by three lines: the comment's diff line moves, its file line does not
  await fs.writeFile(path.join(root, 'fix.patch'), PATCH.replace('\n\ndiff', '\n\nmore words\nand more\n\ndiff'));
  const moved = await doc();
  assert.deepEqual(moved.comments.map((c) => [c.location, c.line]), [['src/server.js new side line 11', 14]]);
  const file = await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8');
  assert.match(file, / · src\/server\.js new side line 11 · user · /);

  const raw = await (await fetch(`${base}/api/raw?path=fix.patch`)).json();
  assert.equal((await send('PUT', '/api/file?path=fix.patch', { source: 'x', version: raw.version, eol: raw.eol })).status, 403);
});
