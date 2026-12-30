import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { Roots } from '../src/workspace/roots.js';
import { clearTreeCache } from '../src/workspace/tree.js';

async function tempDir(t, prefix) {
  const dir = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function write(base, files) {
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(base, rel)), { recursive: true });
    await fs.writeFile(path.join(base, rel), text);
  }
}

/** A plugin with roots.write that hands its api to the test. */
async function rooter(t, capabilities = ['roots.write']) {
  const dir = await tempDir(t, 'rd-rooter-');
  const name = `rooter${capabilities.length}`;
  await fs.writeFile(path.join(dir, 'reviewdesk-plugin.json'), JSON.stringify({ name, version: '0.1.0', apiVersion: 1, server: './server.js', capabilities }));
  await fs.writeFile(path.join(dir, 'server.js'), `export function activate(api) { globalThis.__rootApi ??= {}; globalThis.__rootApi[${JSON.stringify(name)}] = api; }`);
  return { dir, name };
}

async function start(t, { root, specs = [] }) {
  const plugins = await loadPlugins(specs, { root, appVersion: APP_VERSION, checkPermissions: false, stderr: () => {} });
  clearTreeCache();
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await plugins.deactivate();
  });
  const base = `http://127.0.0.1:${port}`;
  return { plugins, base, port, get: (url) => fetch(base + url) };
}

/** A write as the page sends it: http.request, since fetch drops Origin. */
function post(port, route, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: route, method: 'POST', headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

test('an added root is named by its folder, out of the way of the first root and the other roots, and the same folder keeps its label', async (t) => {
  const root = await tempDir(t, 'rd-first-');
  const parent = await tempDir(t, 'rd-repos-');
  await write(root, { 'svc/readme.md': '# x\n' });
  await write(parent, { 'a/svc/x.go': 'package x\n', 'b/svc/y.go': 'package y\n', 'c/my repo!/z.go': 'package z\n' });
  const roots = new Roots(root);
  assert.equal(await roots.add(path.join(parent, 'a', 'svc')), 'svc-2');
  assert.equal(await roots.add(path.join(parent, 'b', 'svc')), 'svc-3');
  assert.equal(await roots.add(path.join(parent, 'a', 'svc')), 'svc-2');
  assert.equal(await roots.add(path.join(parent, 'c', 'my repo!')), 'my-repo-');

  assert.equal(await roots.resolve('svc-2/x.go'), path.join(parent, 'a', 'svc', 'x.go'));
  assert.equal(await roots.resolve('svc/readme.md'), path.join(root, 'svc', 'readme.md'));
  assert.equal(roots.relOf(path.join(parent, 'b', 'svc', 'y.go')), 'svc-3/y.go');
  assert.equal(roots.relOf(path.join(root, 'svc', 'readme.md')), 'svc/readme.md');
  await assert.rejects(roots.resolve('svc-2/../../b/svc/y.go'), /escapes|outside|PathError/i);
});

test('a root may not contain or sit inside the first root, another root, or a fenced folder, and must be a folder', async (t) => {
  const root = await tempDir(t, 'rd-first-');
  const other = await tempDir(t, 'rd-other-');
  await write(root, { 'inner/a.md': 'x' });
  await write(other, { 'repo/a.go': 'x', 'repo/sub/b.go': 'x', 'plugin/x.js': '', 'f.txt': 'x' });
  const roots = new Roots(root);
  roots.fence(path.join(other, 'plugin'));
  await assert.rejects(roots.add(path.join(root, 'inner')), /contain each other/);
  await assert.rejects(roots.add(path.dirname(root)), /contain each other/);
  await roots.add(path.join(other, 'repo'));
  await assert.rejects(roots.add(path.join(other, 'repo', 'sub')), /contain each other/);
  await assert.rejects(roots.add(other), /contain each other/);
  await assert.rejects(roots.add(path.join(other, 'plugin')), /contain each other/);
  await assert.rejects(roots.add(path.join(other, 'f.txt')), /not a folder/);
  await assert.rejects(roots.add('relative/dir'), /absolute/);
});

test('a plugin with roots.write serves another folder: tree, document, search and comments reach it, and its roots go with it', async (t) => {
  const root = await tempDir(t, 'rd-first-');
  const repo = await tempDir(t, 'rd-repo-');
  await write(root, { 'notes.md': '# Notes\n' });
  await write(repo, { 'src/main.go': 'package main\n\nfunc needle() {}\n', 'node_modules/x/y.go': 'package y\n' });
  const { dir, name } = await rooter(t);
  const plain = await rooter(t, []);
  const { plugins, get, port } = await start(t, { root, specs: [{ dir }, { dir: plain.dir }] });
  const api = globalThis.__rootApi[name];
  assert.equal(globalThis.__rootApi[plain.name].roots, undefined);

  const label = await api.roots.add(repo);
  const tree = await (await get('/api/tree')).json();
  const mount = tree.children.find((c) => c.mount);
  assert.equal(mount.path, label);
  assert.deepEqual(mount.children.map((c) => c.path), [`${label}/src`]);
  assert.equal((await (await get(`/api/file?path=${encodeURIComponent(`${label}/src/main.go`)}`)).json()).path, `${label}/src/main.go`);
  const hits = await (await get('/api/search?q=needle')).json();
  assert.deepEqual(hits.results.map((r) => r.path), [`${label}/src/main.go`]);

  const file = await (await get(`/api/file?path=${encodeURIComponent(`${label}/src/main.go`)}`)).json();
  assert.equal(await post(port, '/api/comments', { path: `${label}/src/main.go`, line: 3, quote: 'needle', version: file.version, text: 'why?' }), 201);
  assert.deepEqual((await fs.readdir(repo)).sort(), ['node_modules', 'src']);
  assert.match(await fs.readFile(path.join(root, '.reviewdesk', 'comments.md'), 'utf8'), new RegExp(`## ${label}/src/main.go`));

  await plugins.deactivate();
  clearTreeCache();
  assert.equal((await get(`/api/file?path=${encodeURIComponent(`${label}/src/main.go`)}`)).status, 404);
});

test('a move stays within its root, and a write naming the root itself opens nothing', async (t) => {
  const root = await tempDir(t, 'rd-first-');
  const repo = await tempDir(t, 'rd-repo-');
  await write(root, { 'docs/a.md': 'x' });
  await write(repo, { 'a.go': 'package a\n', 'pkg/b.go': 'package b\n' });
  const { dir, name } = await rooter(t);
  const { port, get } = await start(t, { root, specs: [{ dir }] });
  const label = await globalThis.__rootApi[name].roots.add(repo);
  const { version } = await (await get(`/api/file?path=${label}%2Fa.go`)).json();

  assert.equal(await post(port, '/api/move', { from: `${label}/a.go`, to: 'docs/a.go', version }), 400);
  assert.equal(await post(port, '/api/move', { from: `${label}/a.go`, to: `${label}/pkg/a.go`, version }), 200);
  assert.equal(await post(port, '/api/rename', { from: label, to: 'gone', version }), 400);
  assert.ok(await fs.stat(repo));
});
