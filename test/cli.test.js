import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { syncPluginFile } from '../src/plugins/manage.js';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'reviewdesk.js');

// No run reads or writes the real plugin list: one configuration directory
// holding the plugin file as the package ships it, written here so no run
// prints the note about writing it. A test that installs a plugin uses its own.
const CONFIG = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-config-'));
await syncPluginFile(CONFIG, { stderr: () => {} });

function run(args, { waitFor, timeout = 8000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Make sure a stray BROWSER never launches anything during tests, and that
      // no run reaches out to the npm registry.
      env: { ...process.env, BROWSER: '', REVIEWDESK_NO_UPDATE_CHECK: '1', REVIEWDESK_CONFIG_DIR: CONFIG, ...env },
    });

    let stdout = '';
    let stderr = '';
    const done = (result) => {
      clearTimeout(timer);
      child.kill('SIGKILL');
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, timeout);

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (waitFor && waitFor.test(stdout)) done({ stdout, stderr, code: null });
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (waitFor && !waitFor.test(stdout)) return done({ stdout, stderr, code });
      done({ stdout, stderr, code });
    });
  });
}

test('--version and -v print the package version and exit without serving', async () => {
  const { version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const flag of ['--version', '-v']) {
    const { stdout, code } = await run([flag]);
    assert.equal(code, 0);
    assert.equal(stdout.trim(), version);
  }
});

test('--help exits cleanly and documents the flags', async () => {
  const { stdout, code } = await run(['--help']);
  assert.equal(code, 0);
  for (const flag of ['--port', '--host', '--allow-host', '--prefix', '--serve-all', '--password', '--no-token', '--no-open', '--require-plugin', '--no-plugins', '--plugin-opt', '--plugin-api', 'rdk plugin']) {
    assert.ok(stdout.includes(flag), `help should mention ${flag}`);
  }
});

// parseArgs has no built-in --no-<flag> handling, so this once crashed on startup.
test('--no-open starts the server instead of erroring', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const { stdout, stderr } = await run([dir, '--no-open', '--port', '0'], {
    waitFor: /http:\/\/127\.0\.0\.1:\d+\//,
  });
  assert.match(stdout, /http:\/\/127\.0\.0\.1:\d+\//);
  assert.equal(stderr, '');
});

test('every documented flag is actually accepted', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // Wait for the *last* line the process prints, not the first: waiting on the
  // url and killing there races the serve-all notice that follows it.
  const { stdout } = await run(
    [dir, '--no-open', '--port', '0', '--host', '127.0.0.1', '--allow-host', 'dev.local', '--serve-all'],
    { waitFor: /serve-all/ },
  );
  assert.match(stdout, /http:\/\/127\.0\.0\.1:\d+\//);
});

// The url it prints has to be one a reader can paste: the mount point, and the
// trailing slash the bare mount point would only redirect to.
test('--prefix moves the url it prints and opens', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const { stdout } = await run([dir, '--no-open', '--port', '0', '--prefix', 'docs/site/'], {
    waitFor: /--prefix/,
  });
  assert.match(stdout, /http:\/\/127\.0\.0\.1:\d+\/docs\/site\/\?token=[\w-]{32}$/m);
});

test('--password announces itself, and an empty one is refused before anything starts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const { stdout } = await run([dir, '--no-open', '--port', '0', '--password', 'hunter2'], { waitFor: /--password/ });
  assert.ok(!stdout.includes('hunter2'), 'the password must not be printed');

  const { code, stderr } = await run([dir, '--no-open', '--port', '0', '--password', '']);
  assert.equal(code, 2);
  assert.match(stderr, /--password must not be empty/);
});

test('a password shorter than 12 characters is warned about, one of 12 is not', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const short = await run([dir, '--no-open', '--port', '0', '--password', 'hunter2'], { waitFor: /--password/ });
  assert.match(short.stderr, /Warning: --password is shorter than 12 characters/);

  const long = await run([dir, '--no-open', '--port', '0', '--password', 'twelve chars'], { waitFor: /--password/ });
  assert.equal(long.stderr, '');
});

test('an empty --title is refused before anything starts', async () => {
  const { code, stderr } = await run(['--no-open', '--port', '0', '--title', '  ']);
  assert.equal(code, 2);
  assert.match(stderr, /--title must not be empty/);
});

// A mount point that cannot be routed to must fail at the command line, not as a
// 404 the reader has no way to explain.
test('a bad prefix is rejected before anything starts', async () => {
  const { code, stderr } = await run(['--prefix', 'a b']);
  assert.equal(code, 2);
  assert.match(stderr, /Invalid --prefix/);
});

test('an unknown flag fails loudly', async () => {
  const { code, stderr } = await run(['--nonsense']);
  assert.equal(code, 2);
  assert.match(stderr, /nonsense/);
});

test('a bad port is rejected', async () => {
  const { code, stderr } = await run(['--port', 'abc']);
  assert.equal(code, 2);
  assert.match(stderr, /Invalid port/);
});

// A named port is one something else is about to connect to; quietly serving on
// another one leaves that client talking to whatever holds the port.
test('a taken --port fails instead of moving to another port', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => blocker.close(resolve));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const { port } = blocker.address();
  const { code, stdout, stderr } = await run([dir, '--no-open', '--port', String(port)]);
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, new RegExp(`Port ${port} .*already in use`));
});

test('a missing directory is reported', async () => {
  const { code, stderr } = await run([path.join(os.tmpdir(), 'rd-does-not-exist-12345')]);
  assert.equal(code, 1);
  assert.match(stderr, /No such directory/);
});

test('binding a non-loopback host warns', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const { stderr } = await run([dir, '--no-open', '--port', '0', '--host', '0.0.0.0'], {
    waitFor: /http:\/\/0\.0\.0\.0:\d+\//,
  });
  assert.match(stderr, /exposes the contents of this directory/);
});

test('the printed link carries a fresh token, REVIEWDESK_TOKEN keeps one, and --password or --no-token drop it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  await fs.writeFile(path.join(dir, 'a.md'), '# a\n');
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const url = /http:\/\/127\.0\.0\.1:\d+\/\S*/;

  const first = (await run([dir, '--no-open', '--port', '0'], { waitFor: url })).stdout.match(url)[0];
  const second = (await run([dir, '--no-open', '--port', '0'], { waitFor: url })).stdout.match(url)[0];
  assert.match(first, /\/\?token=[\w-]{32}$/);
  assert.notEqual(first.split('token=')[1], second.split('token=')[1]);

  const kept = (await run([dir, '--no-open', '--port', '0'], { waitFor: url, env: { REVIEWDESK_TOKEN: 'k'.repeat(20) } })).stdout;
  assert.match(kept, /\/\?token=k{20}$/m);

  const signed = await run([dir, '--no-open', '--port', '0', '--password', 'a long passphrase'], { waitFor: /--password/ });
  assert.doesNotMatch(signed.stdout, /token=/);
  const open = await run([dir, '--no-open', '--port', '0', '--no-token'], { waitFor: /--no-token/ });
  assert.doesNotMatch(open.stdout, /token=/);
  assert.match(open.stdout, /other users on this machine/);
});

test('a malformed REVIEWDESK_TOKEN is refused before anything starts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { code, stderr } = await run([dir, '--no-open', '--port', '0'], { env: { REVIEWDESK_TOKEN: 'short' } });
  assert.equal(code, 2);
  assert.match(stderr, /REVIEWDESK_TOKEN/);
});

test('--plugin-api prints the API versions and features as one JSON line', async () => {
  const { stdout, code } = await run(['--plugin-api']);
  assert.equal(code, 0);
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1);
  const answer = JSON.parse(lines[0]);
  assert.deepEqual(answer.apiVersions, [1]);
  assert.ok(answer.features.includes('container:dock'));
});

async function pluginFolder(t, server) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-plugin-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(dir, 'reviewdesk-plugin.json'),
    JSON.stringify({ name: 'demo', version: '1.0.0', apiVersion: 1, server: './server.js' }),
  );
  await fs.writeFile(path.join(dir, 'server.js'), server);
  if (process.platform !== 'win32') {
    await fs.chmod(dir, 0o755);
    await fs.chmod(path.join(dir, 'reviewdesk-plugin.json'), 0o644);
    await fs.chmod(path.join(dir, 'server.js'), 0o644);
  }
  return dir;
}

/** A configuration directory of its own, with the plugin in `dir` installed through rdk plugin add. */
async function installed(t, dir) {
  const config = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-config-'));
  t.after(() => fs.rm(config, { recursive: true, force: true }));
  const env = { REVIEWDESK_CONFIG_DIR: config };
  const { code, stderr } = await run(['plugin', 'add', dir], { env });
  assert.equal(code, 0, stderr);
  return env;
}

test('a required plugin that cannot load stops reviewdesk with exit code 2 and a line naming it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = await installed(t, await pluginFolder(t, 'export async function activate() { throw new Error("no status file"); }'));
  const { code, stderr, stdout } = await run([dir, '--no-open', '--port', '0', '--require-plugin', 'demo'], { env });
  assert.equal(code, 2);
  assert.match(stderr, /^plugin demo: activate failed: no status file$/m);
  assert.doesNotMatch(stdout, /http:/);
});

test('an enabled plugin that cannot load is skipped with its reason, and reviewdesk still serves', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = await installed(t, await pluginFolder(t, 'export async function activate() { throw new Error("broken"); }'));
  const { stdout, stderr } = await run([dir, '--no-open', '--port', '0'], { env, waitFor: /http:\/\/127\.0\.0\.1:\d+\// });
  assert.match(stderr, /^plugin demo: activate failed: broken; skipped$/m);
  assert.doesNotMatch(stdout, /plugin: demo/);
});

test('a plugin\'s console.log goes to stderr, so stdout holds only the link and the host lines', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = await installed(
    t,
    await pluginFolder(
      t,
      `export async function activate(api) {
        console.log('reviewdesk-plugin: {"plugin":"claude","type":"prompt","data":{}}');
        api.host.notify('ready', { option: api.options.mode });
      }`,
    ),
  );
  const { stdout, stderr } = await run([dir, '--no-open', '--port', '0', '--plugin-opt', 'demo.mode=x'], { env, waitFor: /plugin: demo/ });
  assert.match(stderr, /"plugin":"claude"/);
  const hostLines = stdout.split('\n').filter((l) => l.startsWith('reviewdesk-plugin: '));
  assert.deepEqual(hostLines.map((l) => JSON.parse(l.slice('reviewdesk-plugin: '.length))), [{ plugin: 'demo', type: 'ready', data: { option: 'x' } }]);
});

test('a kept option reaches the plugin, and --plugin-opt overrides it for one run', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = await installed(t, await pluginFolder(t, `export async function activate(api) { api.host.notify('ready', { ...api.options }); }`));
  assert.equal((await run(['plugin', 'set', 'demo', 'mode=kept'], { env })).code, 0);
  assert.equal((await run(['plugin', 'set', 'demo', 'size=2'], { env })).code, 0);
  const options = async (args) => {
    const { stdout } = await run([dir, '--no-open', '--port', '0', ...args], { env, waitFor: /"type":"ready"/ });
    return JSON.parse(stdout.split('\n').find((l) => l.startsWith('reviewdesk-plugin: ')).slice('reviewdesk-plugin: '.length)).data;
  };
  assert.deepEqual(await options([]), { mode: 'kept', size: '2' });
  assert.deepEqual(await options(['--plugin-opt', 'demo.mode=once']), { mode: 'once', size: '2' });
  assert.equal((await run(['plugin', 'unset', 'demo', 'size'], { env })).code, 0);
  assert.deepEqual(await options([]), { mode: 'kept' });
});

test('--require-plugin refuses a plugin that is not enabled or not installed, and names the command that fixes it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const off = await run([dir, '--no-open', '--port', '0', '--require-plugin', 'claude']);
  assert.equal(off.code, 2);
  assert.match(off.stderr, /^plugin claude: not enabled; run rdk plugin enable claude$/m);
  const none = await run([dir, '--no-open', '--port', '0', '--require-plugin', 'nobody']);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /^plugin nobody: not installed; run rdk plugin add <its folder>$/m);
});

test('the Claude plugin stays out of a run without its status file, and a host that requires it without one is refused', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-config-'));
  t.after(() => fs.rm(config, { recursive: true, force: true }));
  const env = { REVIEWDESK_CONFIG_DIR: config };
  assert.equal((await run(['plugin', 'enable', 'claude'], { env })).code, 0);
  const plain = await run([dir, '--no-open', '--port', '0'], { env, waitFor: /http:\/\/127\.0\.0\.1:\d+\// });
  assert.match(plain.stderr, /^plugin claude: not loaded, needs option status/m);
  assert.doesNotMatch(plain.stdout, /plugin: claude/);
  const host = await run([dir, '--no-open', '--port', '0', '--require-plugin', 'claude'], { env });
  assert.equal(host.code, 2);
  assert.match(host.stderr, /^plugin claude: needs option status/m);
  const status = path.join(config, 'status.json');
  await fs.writeFile(status, '{}');
  const ok = await run([dir, '--no-open', '--port', '0', '--require-plugin', 'claude', '--plugin-opt', `claude.status=${status}`], { env, waitFor: /plugin: claude/ });
  assert.match(ok.stdout, /plugin: claude 0\.1\.0 from .*claude/);
});

test('a malformed --plugin-opt, and the --plugin flag that is gone, are refused before anything starts', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rd-cli-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  assert.equal((await run([dir, '--no-open', '--plugin-opt', 'nodot'])).code, 2);
  const gone = await run([dir, '--no-open', '--plugin', dir]);
  assert.equal(gone.code, 2);
  assert.match(gone.stderr, /rdk plugin add <folder>/);
  assert.equal((await run([dir, '--no-open', '--no-plugins', '--require-plugin', 'claude'])).code, 2);
});
