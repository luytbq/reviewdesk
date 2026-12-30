import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SHIPPED_DIR, loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';
import { formatCommentFile, parseCommentFile } from '../src/shared/comment-file.js';

const DIFF = '--- a/src/app.go\n+++ b/src/app.go\n@@ -1,2 +1,2 @@\n package app\n-var x = 1\n+var x = 2\n';

/** A plugin that hands its api to the test, so the test pushes as a plugin would. */
async function pusher(t, name = 'pusher', capabilities = ['diffs.write']) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `rd-${name}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'reviewdesk-plugin.json'), JSON.stringify({ name, version: '0.1.0', apiVersion: 1, server: './server.js', capabilities }));
  await fs.writeFile(path.join(dir, 'server.js'), `export function activate(api) { globalThis.__api ??= {}; globalThis.__api[${JSON.stringify(name)}] = api; }`);
  return dir;
}

async function start(t, specs, files) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-diffs-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
  const plugins = await loadPlugins(specs, { root, appVersion: APP_VERSION, checkPermissions: false, stderr: () => {} });
  clearTreeCache();
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await plugins.deactivate();
  });
  const json = async (url) => (await fetch(base + url)).json();
  return { root, base, json, plugins };
}

test('a pushed diff comes with the document as marks, and the explorer lists the file', async (t) => {
  const { json } = await start(t, [{ dir: await pusher(t) }], { 'src/app.go': 'package app\nvar x = 2\n' });
  const api = globalThis.__api.pusher;
  await api.diffs.set('src/app.go', 'head', DIFF, { label: 'Since last commit', note: 'HEAD abc1234' });

  const doc = await json('/api/file?path=src%2Fapp.go');
  assert.deepEqual(doc.diffs, [
    { id: 'head', label: 'Since last commit', note: 'HEAD abc1234', stale: false, added: [], changed: [2], removed: [{ before: 2, lines: ['var x = 1'] }] },
  ]);
  assert.deepEqual((await json('/api/diffs')).files, [{ path: 'src/app.go', baselines: [{ id: 'head', label: 'Since last commit' }] }]);

  api.diffs.clear('src/app.go', 'head');
  assert.deepEqual((await json('/api/diffs')).files, []);
  assert.deepEqual((await json('/api/file?path=src%2Fapp.go')).diffs, []);
});

test('a diff the file no longer matches is served stale, and the plugin hears the file changed', async (t) => {
  const { root, json } = await start(t, [{ dir: await pusher(t) }], { 'src/app.go': 'package app\nvar x = 2\n' });
  const api = globalThis.__api.pusher;
  const heard = [];
  api.diffs.onFileChange((rel) => heard.push(rel));
  await api.diffs.set('src/app.go', 'head', DIFF);
  await fs.writeFile(path.join(root, 'src', 'app.go'), 'package app\nvar x = 3\n');
  const [diff] = (await json('/api/file?path=src%2Fapp.go')).diffs;
  assert.equal(diff.stale, true);
  assert.deepEqual([diff.changed, diff.removed], [[], []]);
  for (let i = 0; i < 40 && heard.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(heard, ['src/app.go']);
  // a neighbour changing wakes the same folder watch, and says nothing about this file
  await fs.writeFile(path.join(root, 'src', 'other.txt'), 'x');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(heard, ['src/app.go']);
});

test('a diff is refused outside the root, off a file, and in any spelling but the page\'s; one the page could not open as text is kept unseen', async (t) => {
  const files = { 'src/app.go': 'package app\n', '.env': 'KEY=1\n', 'notes.rs': 'x', 'logo.png': 'x' };
  const { json } = await start(t, [{ dir: await pusher(t) }], files);
  const api = globalThis.__api.pusher;
  const diff = '--- a/f\n+++ b/f\n@@ -1 +1 @@\n-a\n+b\n';
  for (const rel of ['missing.go', 'src', '../x.go', './src/app.go', 'src//app.go', '/src/app.go']) {
    await assert.rejects(api.diffs.set(rel, 'head', diff), Error, rel);
  }
  await assert.rejects(api.diffs.set('src/app.go', 'Head', diff), /baseline must match/);
  await assert.rejects(api.diffs.set('src/app.go', 'head', `${diff}--- a/g\n+++ b/g\n@@ -1 +1 @@\n-a\n+b\n`), /more than one file/);

  for (const rel of ['.env', 'notes.rs', 'logo.png']) await api.diffs.set(rel, 'head', diff);
  assert.deepEqual((await json('/api/diffs')).files, []);
});

test('a plugin that pushes while it activates, before the type that opens the file is loaded, still has its diff shown', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-early-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'reviewdesk-plugin.json'), JSON.stringify({ name: 'early', version: '0.1.0', apiVersion: 1, server: './server.js', capabilities: ['diffs.write'] }));
  await fs.writeFile(path.join(dir, 'server.js'), `export async function activate(api) { await api.diffs.set('src/app.go', 'head', ${JSON.stringify(DIFF)}); }`);
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-diffs-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'app.go'), 'package app\nvar x = 2\n');
  // the order the plugin file gives: the pusher before the go type
  const plugins = await loadPlugins([{ dir }, { dir: path.join(SHIPPED_DIR, 'go'), packaged: true }], { root, appVersion: APP_VERSION, includeShipped: false, checkPermissions: false, stderr: () => {} });
  t.after(() => plugins.deactivate());
  assert.deepEqual(plugins.diffs.list().map((f) => f.path), ['src/app.go']);
});

test('only a plugin that declares diffs.write gets api.diffs, and a plugin clears only its own baselines', async (t) => {
  const { json } = await start(t, [{ dir: await pusher(t, 'one') }, { dir: await pusher(t, 'two') }, { dir: await pusher(t, 'plain', []) }], {
    'src/app.go': 'package app\nvar x = 2\n',
  });
  const { one, two, plain } = globalThis.__api;
  assert.equal(plain.diffs, undefined);
  await one.diffs.set('src/app.go', 'head', DIFF);
  await two.diffs.set('src/app.go', 'turn', DIFF);
  two.diffs.clear('src/app.go', 'head');
  two.diffs.clear('src/app.go');
  assert.deepEqual((await json('/api/diffs')).files[0].baselines.map((b) => b.id), ['head']);
  one.diffs.clear('src/app.go');
  assert.deepEqual((await json('/api/diffs')).files, []);
});

const run = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

test('the git plugin pushes, for repos under the root, the diff since HEAD and since the base branch, and drops the HEAD one once committed', async (t) => {
  const { root } = await start(t, [], { 'svc/a/Main.java': 'class Main {\n  int x = 1;\n}\n', 'svc/b/main.go': 'package main\n' });
  const repoA = path.join(root, 'svc', 'a');
  const repoB = path.join(root, 'svc', 'b');
  for (const repo of [repoA, repoB]) {
    run(repo, 'init', '-q', '-b', 'main');
    run(repo, 'add', '.');
    run(repo, 'commit', '-q', '-m', 'init');
    run(repo, 'checkout', '-q', '-b', 'feature');
  }
  await fs.writeFile(path.join(repoA, 'Main.java'), 'class Main {\n  int x = 2;\n}\n');
  run(repoA, 'commit', '-q', '-am', 'two');
  await fs.writeFile(path.join(repoA, 'Main.java'), 'class Main {\n  int x = 3;\n}\n');
  await fs.writeFile(path.join(repoB, 'util.go'), 'package main\n\nfunc util() {}\n');

  const plugins = await loadPlugins([{ dir: path.join(SHIPPED_DIR, 'git'), packaged: true }], { root, appVersion: APP_VERSION, stderr: () => {} });
  t.after(() => plugins.deactivate());
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });
  const get = async (url) => (await fetch(`http://127.0.0.1:${port}${url}`)).json();

  assert.deepEqual((await get('/api/diffs')).files, [
    { path: 'svc/a/Main.java', baselines: [{ id: 'head', label: 'Since last commit' }, { id: 'base:main', label: 'Since main' }] },
    { path: 'svc/b/util.go', baselines: [{ id: 'head', label: 'Since last commit' }] },
  ]);
  const doc = await get('/api/file?path=svc%2Fa%2FMain.java');
  const byId = Object.fromEntries(doc.diffs.map((d) => [d.id, d]));
  assert.deepEqual(byId.head.removed, [{ before: 2, lines: ['  int x = 2;'] }]);
  assert.deepEqual(byId['base:main'].removed, [{ before: 2, lines: ['  int x = 1;'] }]);
  assert.deepEqual(byId.head.changed, [2]);
  assert.deepEqual((await get('/api/file?path=svc%2Fb%2Futil.go')).diffs[0].added, [1, 2, 3]);

  run(repoB, 'add', '.');
  run(repoB, 'commit', '-q', '-m', 'util');
  // committed on the feature branch: no longer changed since HEAD, still changed since main
  let ids = [];
  for (let i = 0; i < 80; i++) {
    ids = (await get('/api/diffs')).files.find((f) => f.path === 'svc/b/util.go')?.baselines.map((b) => b.id);
    if (ids?.join() === 'base:main') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.deepEqual(ids, ['base:main']);
});

function post(base, route, body) {
  const { port } = new URL(base);
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: route, method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

test('a comment on removed lines is kept on the line after them without its quote being in the file, and follows that line', async (t) => {
  const { root, base, json } = await start(t, [], { 'src/app.go': 'package app\nvar x = 2\n' });
  const { version } = await json('/api/file?path=src%2Fapp.go');
  const comment = { path: 'src/app.go', line: 2, quote: 'var x = 1', text: 'why?', removed: true };
  assert.equal(await post(base, '/api/comments', { ...comment, version: 'deadbeef' }), 409);
  assert.equal(await post(base, '/api/comments', { ...comment, removed: false, version }), 201);
  assert.equal(await post(base, '/api/comments', { ...comment, version }), 201);

  const [doc] = parseCommentFile(await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8'));
  assert.deepEqual(doc.comments.map((c) => c.removed), [false, true]);
  assert.equal(formatCommentFile([doc]).split('\n').filter((l) => l.endsWith(' · removed')).length, 1);

  await fs.writeFile(path.join(root, 'src', 'app.go'), 'package app\n\n// two lines above\nvar x = 2\n');
  const served = (await json('/api/file?path=src%2Fapp.go')).comments.find((c) => c.removed);
  assert.equal(served.line, 4);
});

test('a comment on a removed line whose text the file still holds elsewhere stays on the line after the removed one', async (t) => {
  const text = 'func a() {\n\treturn 1\n}\n\nfunc b() {\n\tlog()\n}\n';
  const { root, base, json } = await start(t, [], { 'src/app.go': text });
  const { version } = await json('/api/file?path=src%2Fapp.go');
  // the removed "}" stood before line 6; the file has a "}" at line 3
  assert.equal(await post(base, '/api/comments', { path: 'src/app.go', line: 6, quote: '}', text: 'why?', removed: true, version }), 201);
  const [doc] = parseCommentFile(await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8'));
  assert.match(doc.comments[0].location, /line 6$/);
  assert.equal((await json('/api/file?path=src%2Fapp.go')).comments[0].line, 6);
});

test('"Done reviewing" hands each plugin its own diffs, offers nothing for a plugin that does not listen, and wears a write\'s locks', async (t) => {
  const { base, json } = await start(t, [{ dir: await pusher(t, 'mine') }, { dir: await pusher(t, 'deaf') }], {
    'src/app.go': 'package app\nvar x = 2\n',
  });
  const { mine, deaf } = globalThis.__api;
  const heard = [];
  mine.diffs.onDone((items) => {
    heard.push(items);
    for (const rel of items.paths) mine.diffs.clear(rel, items.baseline);
  });
  await mine.diffs.set('src/app.go', 'head', DIFF, { label: 'Uncommitted' });
  await deaf.diffs.set('src/app.go', 'base:main', DIFF, { label: 'Since main' });
  assert.deepEqual(
    (await json('/api/diffs')).groups.map((g) => [g.plugin, g.baseline, g.label, g.done, g.paths]),
    [['mine', 'head', 'Uncommitted', true, ['src/app.go']], ['deaf', 'base:main', 'Since main', false, ['src/app.go']]],
  );

  const items = [{ path: 'src/app.go', baseline: 'head' }, { path: 'src/app.go', baseline: 'base:main' }];
  const { port } = new URL(base);
  const send = (headers) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify({ items });
      const req = http.request({ host: '127.0.0.1', port, path: '/api/diffs/done', method: 'POST', headers: { 'Content-Length': Buffer.byteLength(data), ...headers } }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end(data);
    });
  assert.equal((await send({ 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await send({ Origin: base, 'Content-Type': 'text/plain' })).status, 415);
  const done = await send({ Origin: base, 'Content-Type': 'application/json' });
  assert.deepEqual([done.status, JSON.parse(done.body)], [200, { hidden: 1 }]);
  assert.deepEqual(heard, [{ baseline: 'head', paths: ['src/app.go'] }]);
  assert.deepEqual((await json('/api/diffs')).groups.map((g) => g.baseline), ['base:main']);
});
