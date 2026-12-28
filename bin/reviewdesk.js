#!/usr/bin/env node
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { TOKEN_RE } from '../src/server/auth.js';
import { resolveRoot } from '../src/workspace/paths.js';
import { API_VERSIONS, FEATURES, PluginLoadError, loadPlugins, parsePluginOpts } from '../src/plugins/loader.js';
import { planRun, runPluginCommand } from '../src/plugins/manage.js';
import { APP_VERSION, createApp, listen, normalizePrefix } from '../src/server/server.js';
import { createUpdateCheck, updateCheckDisabled } from '../src/server/update.js';

const MIN_PASSWORD_LENGTH = 12;

// stdout carries the printed link and the lines plugins send their host, and a
// host parses both. Everything else, a plugin's stray console.log included,
// goes to stderr, so this is the only way onto stdout.
const stdoutWrite = process.stdout.write.bind(process.stdout);
const say = (line = '') => stdoutWrite(`${line}\n`);

const USAGE = `
  rdk [directory] [options]
  rdk plugin <command>      install, enable and configure plugins (rdk plugin help)

  Read and review the markdown and CSV files under a directory in your browser.
  A directory named plugin is served as rdk ./plugin.

  Options
    --port <n>        port to listen on (default 4321; only the default falls back if taken)
    --host <addr>     address to bind (default 127.0.0.1)
    --allow-host <h>  accept requests with this Host header (repeatable)
    --prefix <p>      mount the app under a url path, e.g. --prefix docs
    --serve-all       serve every file under the root, not only images
    --serve-secrets   show and serve .env, *.pem, *.key, ssh keys and credentials files, hidden by default
    --read-only       browse only; disable saving from the editor
    --password <p>    require this password to sign in
    --no-token        serve without the access token in the printed link
    --title <t>       name shown in the browser tab (default reviewdesk)
    --require-plugin <name>  refuse to start unless this enabled plugin loads (repeatable)
    --no-plugins      load only the shipped file types, ignoring the plugin list
    --plugin-opt <name.key=value>  an option for an enabled plugin, this run only (repeatable)
    --plugin-api      print the plugin API versions and features as JSON
    --no-open         do not launch a browser
    -v, --version     print the version
    -h, --help        show this
`;

const isWsl = () => {
  if (process.platform !== 'linux') return false;
  try {
    return fs.readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
};

function openBrowser(url) {
  const [command, args] = (() => {
    if (process.env.BROWSER) return [process.env.BROWSER, [url]];
    if (isWsl()) return ['wslview', [url]];
    if (process.platform === 'darwin') return ['open', [url]];
    if (process.platform === 'win32') return ['cmd', ['/c', 'start', '""', url]];
    return ['xdg-open', [url]];
  })();

  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {
    console.error(`Could not open a browser. Visit ${url}`);
  });
  child.unref();
}

async function main() {
  // Before parseArgs: the subcommand has flags of its own, such as list --json.
  if (process.argv[2] === 'plugin') {
    process.exitCode = await runPluginCommand(process.argv.slice(3), { appVersion: APP_VERSION, stdout: stdoutWrite });
    return;
  }

  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        port: { type: 'string' },
        host: { type: 'string' },
        'allow-host': { type: 'string', multiple: true, default: [] },
        prefix: { type: 'string' },
        'serve-all': { type: 'boolean', default: false },
        'serve-secrets': { type: 'boolean', default: false },
        'read-only': { type: 'boolean', default: false },
        password: { type: 'string' },
        'no-token': { type: 'boolean', default: false },
        title: { type: 'string' },
        'require-plugin': { type: 'string', multiple: true, default: [] },
        'no-plugins': { type: 'boolean', default: false },
        'plugin-opt': { type: 'string', multiple: true, default: [] },
        'plugin-api': { type: 'boolean', default: false },
        // parseArgs has no --no-<flag> support, so the negation is its own option.
        'no-open': { type: 'boolean', default: false },
        version: { type: 'boolean', short: 'v', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    console.error(err.message);
    if (/'--plugin'/.test(err.message)) {
      console.error('Plugins are installed once now: rdk plugin add <folder>, or rdk plugin enable <name> for a shipped one.');
    } else console.error(USAGE);
    process.exit(2);
  }

  const { values, positionals } = parsed;
  if (values.help) {
    say(USAGE);
    return;
  }
  if (values.version) {
    say(APP_VERSION);
    return;
  }
  if (values['plugin-api']) {
    say(JSON.stringify({ apiVersions: API_VERSIONS, features: FEATURES }));
    return;
  }

  let pluginOptions;
  try {
    pluginOptions = parsePluginOpts(values['plugin-opt']);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const port = values.port === undefined ? 4321 : Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid port: ${values.port}`);
    process.exit(2);
  }

  // Normalise before anything is started, so a bad mount point fails at the
  // command line rather than as a 404 nobody can explain.
  let prefix;
  try {
    prefix = normalizePrefix(values.prefix);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (values.password === '') {
    console.error('--password must not be empty');
    process.exit(2);
  }
  // A guess limit cannot make up for a short password: 30 an hour still gets
  // through a list of common ones in days.
  if (values.password !== undefined && values.password.length < MIN_PASSWORD_LENGTH) {
    console.error(
      `Warning: --password is shorter than ${MIN_PASSWORD_LENGTH} characters. ` +
        'Sign-in allows 30 guesses an hour, so a short or common password can be guessed. Use a long passphrase.',
    );
  }

  // Without a password, the printed link carries a token that every request
  // must have, so another user on this machine cannot use the loopback port.
  // A host that restarts reviewdesk sets REVIEWDESK_TOKEN to keep one token, and so the tabs
  // it opened, across restarts.
  let token = null;
  if (values.password === undefined && !values['no-token']) {
    token = process.env.REVIEWDESK_TOKEN || crypto.randomBytes(24).toString('base64url');
    if (!TOKEN_RE.test(token)) {
      console.error('REVIEWDESK_TOKEN must be 16 to 256 of A-Z a-z 0-9 _ -');
      process.exit(2);
    }
  }

  const title = values.title?.trim();
  if (title === '') {
    console.error('--title must not be empty');
    process.exit(2);
  }

  const host = values.host ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== 'localhost') {
    console.error(`Warning: binding ${host} exposes the contents of this directory to your network.`);
  }

  let root;
  try {
    root = await resolveRoot(positionals[0] ?? process.cwd());
  } catch {
    console.error(`No such directory: ${positionals[0]}`);
    process.exit(1);
  }

  const plan = await planRun({ noPlugins: values['no-plugins'], require: values['require-plugin'], cliOptions: pluginOptions });
  if (plan.fatal) {
    console.error(plan.fatal);
    process.exit(2);
  }

  console.log = console.info = console.debug = (...args) => console.error(...args);
  let plugins;
  try {
    plugins = await loadPlugins(plan.specs, {
      root,
      appVersion: APP_VERSION,
      host,
      allowHosts: values['allow-host'],
      password: values.password ?? null,
      readOnly: values['read-only'],
      mount: prefix,
      includeShipped: plan.includeShipped,
    });
  } catch (err) {
    console.error(err instanceof PluginLoadError ? err.message : `plugin: ${err?.message ?? err}`);
    process.exit(2);
  }
  plugins.args = [
    ...values['require-plugin'].flatMap((name) => ['--require-plugin', name]),
    ...(values['no-plugins'] ? ['--no-plugins'] : []),
    ...values['plugin-opt'].flatMap((opt) => ['--plugin-opt', opt]),
  ];

  const updates = updateCheckDisabled() ? null : createUpdateCheck({ name: 'reviewdesk', current: APP_VERSION });

  const server = createApp({
    root,
    serveAll: values['serve-all'],
    serveSecrets: values['serve-secrets'],
    allowHosts: values['allow-host'],
    readOnly: values['read-only'],
    prefix,
    password: values.password,
    token,
    title,
    latestVersion: () => updates?.latest() ?? null,
    onShutdown: () => {
      say('  Stopped from the browser.');
      shutdown();
    },
    plugins,
  });
  let address;
  try {
    address = await listen(server, { port, host, fallback: values.port === undefined });
  } catch (err) {
    if (err.code === 'EADDRINUSE') console.error(`Port ${port} on ${host} is already in use.`);
    else if (err.code === 'EACCES') console.error(`No permission to listen on port ${port} on ${host}.`);
    else console.error(`Cannot listen on ${host}:${port}: ${err.message}`);
    process.exit(1);
  }

  const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  const url = `http://${shown}:${address.port}${prefix}/${token ? `?token=${token}` : ''}`;

  say(`reviewdesk serving ${root}`);
  say(`  ${url}`);
  if (prefix) say(`  --prefix: mounted under ${prefix}/, nothing is served outside it`);
  if (values['serve-all']) say('  --serve-all: every file under the root is readable over HTTP');
  if (values['serve-secrets']) say('  --serve-secrets: .env, key and credentials files are shown and served');
  if (values['read-only']) say('  --read-only: the editor cannot save');
  if (values.password !== undefined) say('  --password: every request needs a signed-in session');
  if (values['no-token'] && values.password === undefined) {
    say('  --no-token: anyone who can reach this port, including other users on this machine, can read and write');
  }
  for (const p of plugins.plugins) say(`  plugin: ${p.manifest.name} ${p.manifest.version} from ${p.realDir}`);

  if (!values['no-open']) openBrowser(url);

  // A pipe or a log file gets no notice; the browser footer still shows it.
  updates?.refresh().then((latest) => {
    if (latest && process.stdout.isTTY) {
      say(`\n  reviewdesk ${latest} is available (running ${APP_VERSION}).`);
      say('  Update with: npm i -g reviewdesk');
    }
  });

  // Open event streams never end on their own, so server.close alone would wait
  // for the timeout below every time a page is still connected. Plugins get
  // their 3 seconds to deactivate before the process is forced out.
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    Promise.all([closed, plugins.deactivate()]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), plugins.plugins.length > 0 ? 4000 : 1000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
