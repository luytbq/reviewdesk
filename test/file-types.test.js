import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { FileTypeRegistry } from '../src/documents/registry.js';
import { loadPlugins, validateManifest } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const COMMENT = '<!-- [markdown-explorer-comment] on "x": y -->';

async function start(t, files, tamper = () => {}) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-types-')));
  for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(root, rel), text);
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  tamper(plugins);
  clearTreeCache();
  const server = createApp({ root, plugins });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });
  const json = async (url) => (await fetch(base + url)).json();
  const put = (rel, body) =>
    fetch(`${base}/api/file?path=${rel}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify(body),
    });
  return { root, base, json, put };
}

test('the shipped plugins open markdown, csv, text, diffs and media without any flag', async (t) => {
  const { json, base } = await start(t, { 'a.md': '# A\n\n[d](d.csv) [t](t.dat)\n', 'd.csv': 'name,qty\nneedle,2\n', 't.dat': 'x' });

  const { children } = await json('/api/tree');
  assert.deepEqual(children.map((c) => c.name), ['a.md', 'd.csv']);

  const csv = await json('/api/file?path=d.csv');
  assert.match(csv.html, /<td>needle<\/td>/);
  assert.deepEqual([csv.title, csv.editable], ['d.csv', true]);

  const { html } = await json('/api/file?path=a.md');
  assert.match(html, /data-md-link="d\.csv"/);
  assert.match(html, /href="\/files\/t\.dat"/);

  assert.equal((await json('/api/search?q=needle')).results[0].path, 'd.csv');
  assert.equal((await fetch(`${base}/api/file?path=t.dat`)).status, 400);
  assert.deepEqual((await json('/api/config')).fileTypes.map((f) => f.id), ['csv.table', 'diff.unified', 'go.source', 'java.source', 'markdown.document', 'media.view', 'text.source']);
});

test('a csv file saves through the same version lock', async (t) => {
  const { root, json, put } = await start(t, { 'd.csv': 'a,b\r\n1,2\r\n' });
  const { version, eol } = await json('/api/raw?path=d.csv');
  assert.equal((await put('d.csv', { source: 'a,b\n1,3\n', version, eol })).status, 200);
  assert.equal(await fs.readFile(path.join(root, 'd.csv'), 'utf8'), 'a,b\r\n1,3\r\n');
  assert.equal((await put('d.csv', { source: 'x', version, eol })).status, 409);
});

test('a file type that is not editable refuses a save', async (t) => {
  const { json, put } = await start(t, { 'd.csv': 'a\n' }, (plugins) => {
    plugins.fileTypes.match('d.csv').editable = false;
  });
  const { version, eol } = await json('/api/raw?path=d.csv');
  assert.equal((await put('d.csv', { source: 'b\n', version, eol })).status, 403);
});

test('a comment line markdown-explorer left inside a document is not read as a comment', async (t) => {
  const { json } = await start(t, { 'a.md': `# A\n\n${COMMENT}\n` });
  assert.equal((await json('/api/tree')).children[0].comments, undefined);
  assert.deepEqual((await json('/api/file?path=a.md')).comments, []);
});

test('the registry matches extensions in any case, names exactly, and the last claim wins', () => {
  const registry = new FileTypeRegistry();
  registry.add({ id: 'a', extensions: ['.csv'], names: ['Makefile'] });
  assert.deepEqual(registry.overlaps({ id: 'b', extensions: ['.csv', '.tsv'], names: [] }), [{ id: 'a', claim: '.csv' }]);
  registry.add({ id: 'b', extensions: ['.csv', '.tsv'], names: [] });
  assert.equal(registry.match('x/DATA.CSV').id, 'b');
  assert.equal(registry.match('x/Makefile').id, 'a');
  assert.equal(registry.match('x/makefile'), null);
  assert.equal(registry.match('x.tsv').id, 'b');
  assert.equal(registry.match('csv/readme'), null);
});

test("a type's locator names places, and one that would split the comment heading or fails falls back to the line", () => {
  const registry = new FileTypeRegistry();
  const type = { id: 'x.y', extensions: ['.x'], names: [] };
  registry.add(type);
  assert.equal(registry.locationOf(type, '', 4), 'line 4');
  assert.equal(registry.lineOf(type, '', 'line 4'), 4);
  const answers = ['f new side line 2', 'a · b', 'two\nlines', '', 7];
  registry.setLocator('x.y', { location: () => answers.shift(), line: ({ location }) => (location === 'f new side line 2' ? 9 : null) });
  assert.equal(registry.locationOf(type, '', 4), 'f new side line 2');
  for (let i = 0; i < 4; i++) assert.equal(registry.locationOf(type, '', 4), 'line 4');
  assert.equal(registry.lineOf(type, '', 'f new side line 2'), 9);
  assert.equal(registry.lineOf(type, '', 'line 3'), 3);
  registry.setLocator('x.y', { location: () => { throw new Error('x'); }, line: () => { throw new Error('x'); } });
  assert.equal(registry.locationOf(type, '', 4), 'line 4');
  assert.equal(registry.lineOf(type, '', 'line 3'), 3);
});

test('a manifest cannot claim files by wildcard or raise the size limit', () => {
  const check = (type) => () =>
    validateManifest(
      { name: 'x', version: '1.0.0', apiVersion: 1, contributes: { fileTypes: [{ id: 'x.y', title: 'T', ...type }] } },
      { appVersion: APP_VERSION },
    );
  assert.doesNotThrow(check({ extensions: ['.x'] }));
  assert.throws(check({ extensions: ['.*'] }), /extensions/);
  assert.throws(check({ extensions: [''] }), /extensions/);
  assert.throws(check({ names: ['*'] }), /names/);
  assert.throws(check({}), /needs an extension or a name/);
  assert.throws(check({ extensions: ['.x'], maxBytes: 1e9 }), /maxBytes/);
  assert.throws(check({ extensions: ['.x'], binary: true, editable: true }), /binary file type cannot be editable/);
  assert.throws(check({ extensions: ['.x'], comments: 'lines' }), /comments must be "text" or "file"/);
  assert.doesNotThrow(check({ extensions: ['.x'], binary: true, comments: 'file' }));
});

test('an outside plugin listed after csv opens .csv in its place, with a warning, and its html is defused like any other', async (t) => {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-types-')));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-plugin-'));
  t.after(() => Promise.all([root, dir].map((d) => fs.rm(d, { recursive: true, force: true }))));
  const manifest = (name) => ({ name, version: '1.0.0', apiVersion: 1, server: './server.js', contributes: { fileTypes: [{ id: `${name}.grid`, title: 'Grid', extensions: ['.csv'] }] } });
  await fs.writeFile(
    path.join(dir, 'server.js'),
    `export function activate(api) {
      api.subscriptions.push(api.fileTypes.registerRenderer(api.manifest.name + '.grid', ({ text }) => ({
        html: '<div class="grid" data-line="0" data-line-end="1">' + text + '</div><style>body{display:none}</style><div popover>x</div>',
        title: 'grid',
        headings: [],
      })));
    }`,
  );
  const load = async (name) => {
    await fs.writeFile(path.join(dir, 'reviewdesk-plugin.json'), JSON.stringify(manifest(name)));
    const warnings = [];
    const host = await loadPlugins([{ dir }], { root, appVersion: APP_VERSION, checkPermissions: false, stderr: (l) => warnings.push(l) });
    return { host, warnings };
  };
  const { host, warnings } = await load('grid');
  assert.equal(host.fileTypes.match('d.csv').id, 'grid.grid');
  assert.match(warnings.join(''), /plugin grid: warning: grid\.grid opens \.csv instead of csv\.table, which comes earlier in the plugin list/);
  const { html } = await host.fileTypes.render(host.fileTypes.match('d.csv'), { path: 'd.csv', text: 'a,b' });
  assert.ok(html.startsWith('<div class="grid" data-line="0" data-line-end="1">a,b</div>'), html);
  assert.ok(html.includes('&lt;style&gt;'), html);
  assert.ok(!html.includes('<div popover>'), html);
  await host.deactivate();
  await assert.rejects(load('csv'), /shipped with reviewdesk/);
});

test('a file type brings its stylesheet as a file of its plugin, read once at load and given to the page', async (t) => {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-types-')));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-plugin-'));
  t.after(() => Promise.all([root, dir].map((d) => fs.rm(d, { recursive: true, force: true }))));
  const write = (style) =>
    fs.writeFile(
      path.join(dir, 'reviewdesk-plugin.json'),
      JSON.stringify({ name: 'grid', version: '1.0.0', apiVersion: 1, server: './server.js', contributes: { fileTypes: [{ id: 'grid.grid', title: 'Grid', extensions: ['.grid'], style }] } }),
    );
  await fs.writeFile(path.join(dir, 'server.js'), `export function activate(api) { api.fileTypes.registerRenderer('grid.grid', () => ({ html: '', title: 'g', headings: [] })); }`);
  await fs.writeFile(path.join(dir, 'grid.css'), '.grid { color: red; }');
  const load = () => loadPlugins([{ dir }], { root, appVersion: APP_VERSION, checkPermissions: false, stderr: () => {} });

  await write('./grid.css');
  const host = await load();
  assert.equal(host.fileTypes.describe().find((d) => d.id === 'grid.grid').style, '.grid { color: red; }');
  assert.equal(host.fileTypes.describe().find((d) => d.id === 'csv.table').style.includes('.csv-view .csv-line::before'), true);
  await host.deactivate();

  await write('./missing.css');
  await assert.rejects(load(), /cannot read \.\/missing\.css/);
  await write('../outside.css');
  await assert.rejects(load(), /cannot read/);
  await write('./grid.js');
  await assert.rejects(load(), /style must be the path of a \.css file/);
});

test('the shipped plugins load when the served directory holds the package', async () => {
  const root = await resolveRoot(path.join(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), '..'));
  const host = await loadPlugins([], { root, appVersion: APP_VERSION, host: '0.0.0.0' });
  assert.deepEqual(host.shipped.map((p) => p.manifest.name), ['csv', 'diff', 'go', 'java', 'markdown', 'media', 'text']);
});
