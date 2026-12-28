import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadPlugins } from '../src/plugins/loader.js';
import { APP_VERSION, createApp, listen } from '../src/server/server.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { isSecretName } from '../src/workspace/secrets.js';
import { clearTreeCache } from '../src/workspace/tree.js';

const posix = process.platform !== 'win32';

/** A root holding secrets, with a type that claims them the way a careless plugin would. */
async function start(t, options = {}) {
  const root = await resolveRoot(await fs.mkdtemp(path.join(os.tmpdir(), 'rd-secrets-')));
  const files = { 'a.md': '# A\n', '.env': 'TOKEN=needle\n', 'server.key': 'needle\n', 'logo.pem': 'needle\n' };
  for (const [rel, text] of Object.entries(files)) await fs.writeFile(path.join(root, rel), text);
  if (posix) await fs.symlink('.env', path.join(root, 'notes.md'));
  const plugins = await loadPlugins([], { root, appVersion: APP_VERSION });
  plugins.fileTypes.add({ id: 'any.text', extensions: ['.env', '.key', '.pem'], names: ['.env'], maxBytes: 1 << 20, editable: true });
  plugins.fileTypes.setRenderer('any.text', ({ text }) => ({ html: `<pre>${text}</pre>`, title: '', headings: [] }));
  clearTreeCache();
  const server = createApp({ root, plugins, serveAll: true, ...options });
  const { port } = await listen(server, { port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  });
  return { base, json: async (url) => (await fetch(base + url)).json() };
}

test('the secret names: .env and its variants, keys, ssh private keys and credentials files', () => {
  for (const name of ['.env', '.ENV', '.env.local', 'cert.pem', 'Server.KEY', 'id_rsa', 'id_ed25519', 'credentials', 'credentials.json']) {
    assert.equal(isSecretName(name), true, name);
  }
  for (const name of ['env.md', 'id_rsa.pub', 'keys.md', 'credentials.md', 'a.env.md', 'monkey']) assert.equal(isSecretName(name), false, name);
});

test('a secret file is not listed, searched, opened or served, even when a plugin claims it', async (t) => {
  const { base, json } = await start(t);
  const names = (await json('/api/tree')).children.map((c) => c.name);
  assert.deepEqual(names, ['a.md']);
  assert.deepEqual((await json('/api/search?q=needle')).results, []);
  for (const rel of ['.env', 'server.key', 'logo.pem']) {
    assert.equal((await fetch(`${base}/api/file?path=${rel}`)).status, 403, rel);
    assert.equal((await fetch(`${base}/api/raw?path=${rel}`)).status, 403, rel);
    assert.equal((await fetch(`${base}/files/${rel}`)).status, 403, rel);
  }
  if (posix) {
    // refused for the file it lands on, not the name it is asked by
    assert.equal((await fetch(`${base}/api/file?path=notes.md`)).status, 403);
    assert.equal((await fetch(`${base}/files/notes.md`)).status, 403);
  }
});

test('--serve-secrets shows them again', async (t) => {
  const { base, json } = await start(t, { serveSecrets: true });
  assert.ok((await json('/api/tree')).children.some((c) => c.name === '.env'));
  assert.equal((await fetch(`${base}/api/file?path=server.key`)).status, 200);
  assert.equal((await fetch(`${base}/files/.env`)).status, 200);
});
