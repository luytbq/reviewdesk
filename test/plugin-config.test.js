import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PLUGIN_FILE, configDir, readPluginFile, writePluginFile } from '../src/plugins/config.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { planRun, runPluginCommand, syncPluginFile } from '../src/plugins/manage.js';
import { APP_VERSION } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';

const posix = process.platform !== 'win32';

async function tempDir(t, prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/** rdk plugin, in process, against a configuration directory of its own. */
function cli(dir) {
  return async (...args) => {
    let out = '';
    let err = '';
    const code = await runPluginCommand(args, {
      dir,
      appVersion: APP_VERSION,
      stdout: (l) => (out += l),
      stderr: (l) => (err += l),
    });
    return { code, out, err };
  };
}

async function makePlugin(t, manifest = {}) {
  const dir = await tempDir(t, 'rd-plugin-');
  await fs.writeFile(path.join(dir, 'reviewdesk-plugin.json'), JSON.stringify({ name: 'demo', version: '1.0.0', apiVersion: 1, ...manifest }));
  if (posix) {
    await fs.chmod(dir, 0o755);
    await fs.chmod(path.join(dir, 'reviewdesk-plugin.json'), 0o644);
  }
  return dir;
}

test('the configuration directory follows each platform, and REVIEWDESK_CONFIG_DIR wins everywhere', () => {
  assert.equal(configDir({ env: {}, platform: 'linux', home: '/home/me' }), '/home/me/.config/reviewdesk');
  assert.equal(configDir({ env: { XDG_CONFIG_HOME: '/x' }, platform: 'linux', home: '/home/me' }), '/x/reviewdesk');
  assert.equal(configDir({ env: { XDG_CONFIG_HOME: 'rel' }, platform: 'linux', home: '/home/me' }), '/home/me/.config/reviewdesk');
  assert.equal(configDir({ env: {}, platform: 'darwin', home: '/Users/me' }), '/Users/me/Library/Application Support/reviewdesk');
  assert.equal(configDir({ env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, platform: 'win32', home: 'C:\\Users\\me' }), 'C:\\Users\\me\\AppData\\Roaming\\reviewdesk');
  assert.equal(configDir({ env: { REVIEWDESK_CONFIG_DIR: '/etc/rd' }, platform: 'darwin', home: '/Users/me' }), '/etc/rd');
});

const SHIPPED = [
  { name: 'claude', source: 'builtin:claude', enabled: false, options: {} },
  { name: 'csv', source: 'builtin:csv', enabled: true, options: {} },
  { name: 'diff', source: 'builtin:diff', enabled: true, options: {} },
  { name: 'git', source: 'builtin:git', enabled: false, options: {} },
  { name: 'go', source: 'builtin:go', enabled: true, options: {} },
  { name: 'java', source: 'builtin:java', enabled: true, options: {} },
  { name: 'markdown', source: 'builtin:markdown', enabled: true, options: {} },
  { name: 'media', source: 'builtin:media', enabled: true, options: {} },
  { name: 'text', source: 'builtin:text', enabled: true, options: {} },
];

test('the first rdk command writes the file with every plugin of the package, as it ships', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const listed = await cli(config)('list');
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.err, /Wrote .*plugins\.json, listing the plugins shipped with reviewdesk/);
  assert.deepEqual(await readPluginFile(config), SHIPPED);
  if (posix) assert.equal((await fs.stat(path.join(config, PLUGIN_FILE))).mode & 0o777, 0o600);
  assert.equal((await cli(config)('list')).err, '', 'nothing to add the second time');
});

test('a plugin a newer package ships is added first, so a plugin the user listed keeps its files', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const mine = { name: 'mine', source: '/opt/mine', enabled: true, options: {} };
  await writePluginFile(config, [SHIPPED[1], mine]);
  const notes = [];
  await syncPluginFile(config, { stderr: (l) => notes.push(l) });
  assert.deepEqual(await readPluginFile(config), [SHIPPED[0], ...SHIPPED.slice(2), SHIPPED[1], mine]);
  assert.match(notes.join(''), /added claude, diff, git, go, java, markdown, media, text, shipped with this reviewdesk/);
});

test('add installs a plugin enabled and last, by its manifest name and real folder, after showing what it declares', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  const dir = await makePlugin(t, { options: { greeting: { required: true, description: 'said on start' } } });
  const added = await rdk('add', dir);
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^demo 1\.0\.0$/m);
  assert.match(added.out, /options +greeting \(required\): said on start/);
  assert.deepEqual(await readPluginFile(config), [...SHIPPED, { name: 'demo', source: await fs.realpath(dir), enabled: true, options: {} }]);

  const again = await rdk('add', await makePlugin(t));
  assert.equal(again.code, 1);
  assert.match(again.err, /already installed/);
  const demo = JSON.parse((await rdk('list', '--json')).out).find((r) => r.name === 'demo');
  assert.equal(demo.status, 'needs-options');
  assert.deepEqual(demo.missingOptions, ['greeting']);
});

test('add refuses the name of a shipped plugin, and points a shipped folder at enable', async (t) => {
  const rdk = cli(await tempDir(t, 'rd-config-'));
  const taken = await rdk('add', await makePlugin(t, { name: 'csv' }));
  assert.equal(taken.code, 1);
  assert.match(taken.err, /belongs to a plugin shipped with reviewdesk/);
  const shipped = await rdk('add', path.join(import.meta.dirname, '..', 'plugins', 'claude'));
  assert.equal(shipped.code, 1);
  assert.match(shipped.err, /run rdk plugin enable claude/);
});

test('enable and disable set a state rather than flip it, and a shipped plugin can be disabled but not removed', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  assert.match((await rdk('disable', 'claude')).out, /already disabled/);
  assert.equal((await rdk('enable', 'claude')).code, 0);
  assert.match((await rdk('enable', 'claude')).out, /already enabled/);
  assert.equal((await rdk('disable', 'csv')).code, 0);
  assert.deepEqual(await readPluginFile(config), [{ ...SHIPPED[0], enabled: true }, { ...SHIPPED[1], enabled: false }, ...SHIPPED.slice(2)]);
  const removed = await rdk('remove', 'markdown');
  assert.equal(removed.code, 1);
  assert.match(removed.err, /cannot be removed; run rdk plugin disable markdown/);
  assert.equal((await rdk('enable', 'nobody')).code, 1);
});

test('remove drops the entry and leaves the plugin folder in place', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  const dir = await makePlugin(t);
  await rdk('add', dir);
  assert.equal((await rdk('remove', 'demo')).code, 0);
  assert.deepEqual(await readPluginFile(config), SHIPPED);
  await fs.access(path.join(dir, 'reviewdesk-plugin.json'));
});

/** A plugin of its own that opens .csv, rendering every file as `label`. */
async function csvPlugin(t, name, label) {
  const dir = await makePlugin(t, { name, server: './server.js', contributes: { fileTypes: [{ id: `${name}.grid`, title: 'Grid', extensions: ['.csv'] }] } });
  await fs.writeFile(
    path.join(dir, 'server.js'),
    `export function activate(api) { api.subscriptions.push(api.fileTypes.registerRenderer('${name}.grid', () => ({ html: '${label}', title: '', headings: [] }))); }`,
  );
  if (posix) await fs.chmod(path.join(dir, 'server.js'), 0o644);
  return dir;
}

async function loadRun(t, config, extra = {}) {
  const plan = await planRun({ dir: config, stderr: () => {}, ...extra });
  const root = await resolveRoot(await tempDir(t, 'rd-root-'));
  const host = await loadPlugins(plan.specs, { root, appVersion: APP_VERSION, includeShipped: plan.includeShipped, stderr: () => {} });
  t.after(() => host.deactivate());
  return { plan, host };
}

test('a run loads the enabled plugins in file order, and the later of two that open .csv opens it', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  await rdk('add', await csvPlugin(t, 'grid', 'GRID'));
  const after = await loadRun(t, config);
  assert.deepEqual(after.host.shipped.map((p) => p.manifest.name), ['csv', 'diff', 'go', 'java', 'markdown', 'media', 'text']);
  assert.deepEqual(after.host.plugins.map((p) => p.manifest.name), ['grid']);
  assert.equal(after.host.fileTypes.match('a.csv').id, 'grid.grid');

  // the user moves csv below grid by hand
  const entries = await readPluginFile(config);
  const csv = entries.splice(entries.findIndex((e) => e.name === 'csv'), 1)[0];
  await writePluginFile(config, [...entries, csv]);
  assert.equal((await loadRun(t, config)).host.fileTypes.match('a.csv').id, 'csv.table');

  // and then turns csv off by hand
  await writePluginFile(config, [...entries, { ...csv, enabled: false }]);
  const off = await loadRun(t, config);
  assert.deepEqual(off.host.shipped.map((p) => p.manifest.name), ['diff', 'go', 'java', 'markdown', 'media', 'text']);
  assert.equal(off.host.fileTypes.match('a.csv').id, 'grid.grid');
});

test('--plugin-opt overrides a kept option for one run, and is ignored with a note for a plugin that is not enabled', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  await rdk('add', await makePlugin(t));
  await rdk('add', await makePlugin(t, { name: 'other' }));
  await rdk('disable', 'other');
  await rdk('set', 'demo', 'mode=kept');
  const notes = [];
  const plan = await planRun({ dir: config, cliOptions: { demo: { mode: 'once' }, other: { a: '1' } }, stderr: (l) => notes.push(l) });
  assert.deepEqual(plan.specs.filter((s) => !s.packaged).map((s) => s.options), [{ mode: 'once' }]);
  assert.equal(plan.specs.some((s) => s.options.a), false);
  assert.match(notes.join(''), /plugin other is not enabled, ignored/);
});

test('a plugin file of an unknown format version, or one others can write, loads no plugin and says why', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  await fs.writeFile(path.join(config, PLUGIN_FILE), JSON.stringify({ version: 2, plugins: [] }), { mode: 0o600 });
  await assert.rejects(readPluginFile(config), /format version 2 is not one this reviewdesk reads/);
  const notes = [];
  const plan = await planRun({ dir: config, stderr: (l) => notes.push(l) });
  assert.deepEqual(plan, { specs: [], includeShipped: true, fatal: null });
  assert.match(notes.join(''), /format version 2/);
  assert.equal((await cli(config)('enable', 'claude')).code, 1, 'nothing writes over a file it cannot read');

  if (!posix) return;
  await writePluginFile(config, [{ name: 'claude', source: 'builtin:claude', enabled: true, options: {} }]);
  await fs.chmod(path.join(config, PLUGIN_FILE), 0o666);
  await assert.rejects(readPluginFile(config), /writable by other users; no plugin is loaded from it/);
});

test('a hand-edited entry that breaks the format is refused, naming the entry', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const write = (plugins) => fs.writeFile(path.join(config, PLUGIN_FILE), JSON.stringify({ version: 1, plugins }), { mode: 0o600 });
  await write([{ name: 'demo', source: 'relative/dir', enabled: true }]);
  await assert.rejects(readPluginFile(config), /demo: source must be builtin:<name> or an absolute path/);
  await write([{ name: 'demo', source: 'builtin:other', enabled: true }]);
  await assert.rejects(readPluginFile(config), /a shipped plugin's source is builtin:demo/);
  await write([{ name: 'demo', source: '/x', enabled: 'yes' }]);
  await assert.rejects(readPluginFile(config), /enabled must be true or false/);
  await write([{ name: 'demo', source: '/x', enabled: true, options: { mode: 1 } }]);
  await assert.rejects(readPluginFile(config), /option mode must be a string/);
});
