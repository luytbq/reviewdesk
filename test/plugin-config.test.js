import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PLUGIN_FILE, configDir, readPluginFile, writePluginFile } from '../src/plugins/config.js';
import { loadPlugins } from '../src/plugins/loader.js';
import { planRun, runPluginCommand } from '../src/plugins/manage.js';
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

test('add installs a plugin enabled, by its manifest name and real folder, after showing what it declares', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  const dir = await makePlugin(t, { options: { greeting: { required: true, description: 'said on start' } } });
  const added = await rdk('add', dir);
  assert.equal(added.code, 0, added.err);
  assert.match(added.out, /^demo 1\.0\.0$/m);
  assert.match(added.out, /options +greeting \(required\): said on start/);
  assert.deepEqual(await readPluginFile(config), [{ name: 'demo', source: await fs.realpath(dir), enabled: true, options: {} }]);
  if (posix) assert.equal((await fs.stat(path.join(config, PLUGIN_FILE))).mode & 0o777, 0o600);

  const again = await rdk('add', await makePlugin(t));
  assert.equal(again.code, 1);
  assert.match(again.err, /already installed/);
  const list = await rdk('list', '--json');
  const demo = JSON.parse(list.out).find((r) => r.name === 'demo');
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

test('enable and disable set a state rather than flip it, and a shipped plugin gets an entry only when it leaves its default', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  assert.match((await rdk('disable', 'claude')).out, /already disabled/);
  assert.deepEqual(await readPluginFile(config), []);
  assert.match((await rdk('list')).out, /plugins\.json \(not written yet: every plugin is as it ships\)$/m);
  assert.equal((await rdk('enable', 'claude')).code, 0);
  assert.equal((await rdk('enable', 'claude')).code, 0);
  assert.deepEqual(await readPluginFile(config), [{ name: 'claude', source: 'builtin:claude', enabled: true, options: {} }]);
  assert.match((await rdk('list')).out, /plugins\.json$/m);
  assert.equal((await rdk('disable', 'csv')).code, 0);
  assert.deepEqual((await readPluginFile(config)).find((e) => e.name === 'csv'), { name: 'csv', source: 'builtin:csv', enabled: false, options: {} });
  const removed = await rdk('remove', 'csv');
  assert.match(removed.out, /back to how reviewdesk ships it/);
  assert.equal((await rdk('remove', 'markdown')).code, 1);
  assert.equal((await rdk('enable', 'nobody')).code, 1);
});

test('remove drops the entry and leaves the plugin folder in place', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  const dir = await makePlugin(t);
  await rdk('add', dir);
  assert.equal((await rdk('remove', 'demo')).code, 0);
  assert.deepEqual(await readPluginFile(config), []);
  await fs.access(path.join(dir, 'reviewdesk-plugin.json'));
});

test('a run loads only enabled plugins, leaves out a shipped file type the file disables, and lets --plugin-opt override a kept option', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  const rdk = cli(config);
  const on = await makePlugin(t);
  const off = await makePlugin(t, { name: 'other' });
  await rdk('add', on);
  await rdk('add', off);
  await rdk('disable', 'other');
  await rdk('disable', 'csv');
  await rdk('set', 'demo', 'mode=kept');
  const notes = [];
  const plan = await planRun({ dir: config, cliOptions: { demo: { mode: 'once' }, other: { a: '1' } }, stderr: (l) => notes.push(l) });
  assert.deepEqual(plan.specs, [{ dir: await fs.realpath(on), options: { mode: 'once' }, required: false, packaged: false }]);
  assert.deepEqual(plan.disabledShipped, ['csv']);
  assert.match(notes.join(''), /plugin other is not enabled, ignored/);

  const root = await resolveRoot(await tempDir(t, 'rd-root-'));
  const host = await loadPlugins(plan.specs, { root, appVersion: APP_VERSION, disabledShipped: plan.disabledShipped, stderr: () => {} });
  assert.deepEqual(host.shipped.map((p) => p.manifest.name), ['markdown']);
  assert.deepEqual(host.plugins.map((p) => p.manifest.name), ['demo']);
  assert.equal(host.fileTypes.match('a.csv'), null);
  await host.deactivate();
});

test('a plugin file of an unknown format version, or one others can write, loads no plugin and says why', async (t) => {
  const config = await tempDir(t, 'rd-config-');
  await fs.writeFile(path.join(config, PLUGIN_FILE), JSON.stringify({ version: 2, plugins: [] }), { mode: 0o600 });
  await assert.rejects(readPluginFile(config), /format version 2 is not one this reviewdesk reads/);
  const notes = [];
  const plan = await planRun({ dir: config, stderr: (l) => notes.push(l) });
  assert.deepEqual(plan, { specs: [], disabledShipped: [], fatal: null });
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
