import fs from 'node:fs';
import path from 'node:path';

import { configDir, readPluginFile, writePluginFile, PLUGIN_FILE } from './config.js';
import { BUILTIN, OPTION_KEY_RE, PluginLoadError, SHIPPED_DIR, inspectPlugin, listShipped, missingOptions } from './loader.js';

/**
 * The rdk plugin command, and the plan a run follows: which plugin folders to
 * load with which options, read from the global plugin file.
 */

export const PLUGIN_USAGE = `
  rdk plugin <command>

  Commands
    list [--json]            installed plugins and the plugins shipped with reviewdesk
    add <directory>          install the plugin in this folder, enabled
    remove <name>            uninstall it; its folder is left alone
    enable <name>            load it on every run
    disable <name>           stop loading it, keeping its options
    info <name>              what the plugin declares
    set <name> <key>=<value> keep an option for every run
    unset <name> <key>       drop a kept option

  A plugin runs with every right reviewdesk has: add and enable only code you trust.
  The list lives in ${PLUGIN_FILE} in the configuration directory (REVIEWDESK_CONFIG_DIR overrides it).
`;

class UsageError extends Error {}
class CommandError extends Error {}

const builtinName = (source) => (source.startsWith(BUILTIN) ? source.slice(BUILTIN.length) : null);

/** The folder an entry names: a shipped plugin by name, so reinstalling the package keeps it. */
export const entryDir = (entry) => (builtinName(entry.source) ? path.join(SHIPPED_DIR, builtinName(entry.source)) : entry.source);

/**
 * The plugin file as rdk reads it, made explicit first: when it is missing,
 * it is written with every plugin of the package, and a plugin a newer
 * package ships is added to it, each in the state it ships in (file types
 * enabled, the rest disabled). A new one goes first, so a plugin the user
 * listed after it keeps opening the files both claim. Throws when the file
 * cannot be read, and then writes nothing over it.
 */
export async function syncPluginFile(dir, { checkPermissions, stderr = (line) => process.stderr.write(line) } = {}) {
  const file = path.join(dir, PLUGIN_FILE);
  const entries = await readPluginFile(dir, { checkPermissions });
  const isNew = !fs.existsSync(file);
  const missing = (await listShipped()).filter((s) => !entries.some((e) => e.name === s.name));
  if (!isNew && missing.length === 0) return entries;
  const added = missing.map((s) => ({ name: s.name, source: `${BUILTIN}${s.name}`, enabled: s.isFileType, options: {} }));
  const all = [...added, ...entries];
  await writePluginFile(dir, all, { checkPermissions });
  stderr(isNew ? `Wrote ${file}, listing the plugins shipped with reviewdesk.\n` : `${file}: added ${added.map((e) => e.name).join(', ')}, shipped with this reviewdesk.\n`);
  return all;
}

/**
 * What a run loads: every enabled entry, in file order, which is the order
 * the plugins claim files in (the later claim wins). --plugin-opt applies to
 * an enabled plugin and overrides the option kept in the file. Never throws
 * for a bad file: the run goes on with the shipped file types as they ship
 * and says why, unless a required plugin is then missing.
 */
export async function planRun({ dir = configDir(), noPlugins = false, require = [], cliOptions = {}, checkPermissions, stderr = (line) => process.stderr.write(line) }) {
  const plan = { specs: [], includeShipped: true, fatal: null };
  if (noPlugins) {
    if (require.length > 0) plan.fatal = '--require-plugin and --no-plugins cannot go together';
    return plan;
  }
  let entries = null;
  try {
    entries = await syncPluginFile(dir, { checkPermissions, stderr });
  } catch (err) {
    stderr(`${err.message}\n`);
  }
  const shipped = await listShipped();
  const fileTypes = new Set(shipped.filter((s) => s.isFileType).map((s) => s.name));
  if (entries !== null) {
    plan.includeShipped = false;
    for (const entry of entries) {
      if (!entry.enabled) continue;
      const builtin = builtinName(entry.source);
      plan.specs.push({
        dir: entryDir(entry),
        options: { ...entry.options, ...(cliOptions[entry.name] ?? {}) },
        // a file type plugin of the package failing is reviewdesk's own bug, not something to skip quietly
        required: require.includes(entry.name) || fileTypes.has(builtin),
        packaged: builtin !== null,
        shipped: fileTypes.has(builtin),
      });
    }
  }
  const enabled = new Set(entries === null ? fileTypes : entries.filter((e) => e.enabled).map((e) => e.name));
  for (const name of Object.keys(cliOptions)) {
    if (!enabled.has(name)) stderr(`--plugin-opt ${name}.*: plugin ${name} is not enabled, ignored\n`);
  }
  for (const name of require) {
    if (enabled.has(name)) continue;
    const isKnown = (entries ?? []).some((e) => e.name === name) || shipped.some((s) => s.name === name);
    plan.fatal = isKnown
      ? `plugin ${name}: not enabled; run rdk plugin enable ${name}`
      : `plugin ${name}: not installed; run rdk plugin add <its folder>`;
    break;
  }
  return plan;
}

/** Runs one rdk plugin command; resolves to the exit code. */
export async function runPluginCommand(args, {
  dir = configDir(),
  appVersion,
  stdout = (line) => process.stdout.write(line),
  stderr = (line) => process.stderr.write(line),
  checkPermissions = process.platform !== 'win32',
} = {}) {
  const say = (line = '') => stdout(`${line}\n`);
  const [command, ...rest] = args;
  const ctx = { dir, appVersion, say, stderr, checkPermissions };
  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        say(PLUGIN_USAGE);
        return 0;
      case 'list':
        return await list(ctx, rest);
      case 'add':
        return await add(ctx, one(rest, '<directory>'));
      case 'remove':
        return await remove(ctx, one(rest, '<name>'));
      case 'enable':
        return await setEnabled(ctx, one(rest, '<name>'), true);
      case 'disable':
        return await setEnabled(ctx, one(rest, '<name>'), false);
      case 'info':
        return await info(ctx, one(rest, '<name>'));
      case 'set':
        return await setOption(ctx, rest);
      case 'unset':
        return await unsetOption(ctx, rest);
      default:
        throw new UsageError(`unknown command: rdk plugin ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      stderr(`${err.message}\n${PLUGIN_USAGE}\n`);
      return 2;
    }
    stderr(`${err.message}\n`);
    return 1;
  }
}

function one(rest, what) {
  if (rest.length !== 1) throw new UsageError(`expected exactly one ${what}`);
  return rest[0];
}

/** The synced file's entries, and the one of this name or null. */
async function lookup(ctx, name) {
  const entries = await syncPluginFile(ctx.dir, { checkPermissions: ctx.checkPermissions, stderr: ctx.stderr });
  return { entries, entry: entries.find((e) => e.name === name) ?? null };
}

async function save(ctx, entries) {
  await writePluginFile(ctx.dir, entries, { checkPermissions: ctx.checkPermissions });
}

const notFound = (name) => new CommandError(`no plugin named ${name}; install one with rdk plugin add <its folder>`);

async function found(ctx, name) {
  const got = await lookup(ctx, name);
  if (!got.entry) throw notFound(name);
  return got;
}

const inspectEntry = (ctx, entry) =>
  inspectPlugin(entryDir(entry), {
    appVersion: ctx.appVersion,
    checkPermissions: ctx.checkPermissions,
    // a plugin of the package is trusted as the package is
    isShipped: builtinName(entry.source) !== null,
    warn: (n, m) => ctx.stderr(`plugin ${n}: warning: ${m}\n`),
  });

function describe(ctx, { manifest, realDir }, source) {
  const { say } = ctx;
  const c = manifest.contributes;
  const list = (items) => (items.length > 0 ? items.join(', ') : '-');
  say(`${manifest.name} ${manifest.version}${manifest.displayName !== manifest.name ? ` (${manifest.displayName})` : ''}`);
  say(`  source      ${source}`);
  say(`  folder      ${realDir}`);
  say(`  exposure    ${manifest.exposure}`);
  say(`  server      ${manifest.server ?? '-'}`);
  say(`  client      ${manifest.client ?? '-'}`);
  say(`  views       ${list(c.views.map((v) => `${v.id} (${v.container})`))}`);
  say(`  commands    ${list(c.commands.map((x) => x.id))}`);
  say(`  file types  ${list(c.fileTypes.map((t) => `${t.id} ${[...t.extensions, ...t.names].join(' ')}`))}`);
  say(`  options     ${list(manifest.options.map((o) => `${o.key}${o.required ? ' (required)' : ''}${o.description ? `: ${o.description}` : ''}`))}`);
  if (manifest.server) say('  Its server module runs inside reviewdesk with every right reviewdesk has.');
}

/** In file order, which is the order plugins claim files in: the later claim wins. */
async function list(ctx, rest) {
  const json = rest.includes('--json');
  if (rest.some((a) => a !== '--json')) throw new UsageError('rdk plugin list takes only --json');
  const { entries } = await lookup(ctx, null);
  const fileTypes = new Set((await listShipped()).filter((s) => s.isFileType).map((s) => s.name));
  const rows = [];
  for (const e of entries) {
    const builtin = builtinName(e.source);
    const r = { name: e.name, version: null, source: e.source, enabled: e.enabled, shipped: builtin !== null, fileType: fileTypes.has(builtin), opens: [], status: 'ok', missingOptions: [], error: null };
    try {
      const { manifest } = await inspectEntry({ ...ctx, stderr: () => {} }, e);
      r.version = manifest.version;
      r.fileType = manifest.contributes.fileTypes.length > 0;
      r.opens = manifest.contributes.fileTypes.flatMap((t) => [...t.extensions, ...t.names]);
      if (manifest.name !== e.name) throw new PluginLoadError(e.name, `its manifest names it ${manifest.name}`);
      r.missingOptions = missingOptions(manifest, e.options);
      if (r.missingOptions.length > 0) r.status = 'needs-options';
    } catch (err) {
      r.status = 'error';
      r.error = err.message;
    }
    rows.push(r);
  }

  if (json) {
    ctx.say(JSON.stringify(rows));
    return 0;
  }
  const width = Math.max(...rows.map((r) => r.name.length), 4);
  const sourceWidth = Math.max(...rows.map((r) => r.source.length));
  for (const r of rows) {
    const state =
      r.status === 'error' ? r.error
        : r.status === 'needs-options' ? `loads when given ${r.missingOptions.join(', ')} (--plugin-opt ${r.name}.${r.missingOptions[0]}=...)`
          : 'loads';
    const opens = r.opens.length > 0 ? `  opens ${r.opens.join(' ')}` : '';
    ctx.say(`${r.name.padEnd(width)}  ${(r.version ?? '?').padEnd(7)}  ${(r.enabled ? 'enabled' : 'disabled').padEnd(8)}  ${r.source.padEnd(sourceWidth)}  ${state}${opens}`);
  }
  ctx.say(`\n${path.join(ctx.dir, PLUGIN_FILE)}: edit enabled there or run rdk plugin enable/disable; when two plugins open the same files, the one listed later wins.`);
  return 0;
}

async function add(ctx, target) {
  const got = await inspectPlugin(target, { appVersion: ctx.appVersion, checkPermissions: ctx.checkPermissions, warn: (n, m) => ctx.stderr(`plugin ${n}: warning: ${m}\n`) });
  const { name } = got.manifest;
  const { entries, entry } = await lookup(ctx, name);
  if ((await listShipped()).some((s) => s.name === name)) {
    if (path.dirname(got.realDir) === SHIPPED_DIR) throw new CommandError(`plugin ${name} ships with reviewdesk; run rdk plugin enable ${name}`);
    throw new CommandError(`plugin ${name}: this name belongs to a plugin shipped with reviewdesk`);
  }
  if (entry) throw new CommandError(`plugin ${name} is already installed from ${entry.source}; remove it first`);
  describe(ctx, got, got.realDir);
  // last, so its file types win over every plugin already listed
  entries.push({ name, source: got.realDir, enabled: true, options: {} });
  await save(ctx, entries);
  ctx.say(`\nInstalled and enabled ${name}.`);
  return 0;
}

async function remove(ctx, name) {
  const { entries, entry } = await found(ctx, name);
  if (builtinName(entry.source) !== null) {
    throw new CommandError(`plugin ${name} ships with reviewdesk and cannot be removed; run rdk plugin disable ${name}`);
  }
  await save(ctx, entries.filter((e) => e !== entry));
  ctx.say(`Removed ${name}. Its folder ${entry.source} is left as it is.`);
  return 0;
}

async function setEnabled(ctx, name, enabled) {
  const { entries, entry } = await found(ctx, name);
  if (enabled) {
    // shown before it is written, so the user sees what code they just allowed to run
    describe(ctx, await inspectEntry(ctx, entry), entry.source);
    ctx.say();
  }
  if (entry.enabled === enabled) {
    ctx.say(`${name} is already ${enabled ? 'enabled' : 'disabled'}.`);
    return 0;
  }
  entry.enabled = enabled;
  await save(ctx, entries);
  ctx.say(`${enabled ? 'Enabled' : 'Disabled'} ${name}.`);
  return 0;
}

async function info(ctx, name) {
  const { entry } = await found(ctx, name);
  describe(ctx, await inspectEntry(ctx, entry), entry.source);
  ctx.say(`  ${entry.enabled ? 'enabled' : 'disabled'}`);
  for (const [key, value] of Object.entries(entry.options)) ctx.say(`  option ${key}=${value}`);
  return 0;
}

async function setOption(ctx, rest) {
  if (rest.length !== 2) throw new UsageError('expected rdk plugin set <name> <key>=<value>');
  const [name, pair] = rest;
  const at = pair.indexOf('=');
  const key = at === -1 ? '' : pair.slice(0, at);
  if (!OPTION_KEY_RE.test(key)) throw new UsageError(`expected <key>=<value>, the key 1 to 64 of A-Z a-z 0-9 _ . -: ${pair}`);
  const { entries, entry } = await found(ctx, name);
  entry.options[key] = pair.slice(at + 1);
  await save(ctx, entries);
  ctx.say(`Set ${name}.${key}.`);
  return 0;
}

async function unsetOption(ctx, rest) {
  if (rest.length !== 2) throw new UsageError('expected rdk plugin unset <name> <key>');
  const [name, key] = rest;
  const { entries, entry } = await found(ctx, name);
  if (!Object.hasOwn(entry.options, key)) {
    ctx.say(`${name} has no option ${key}.`);
    return 0;
  }
  delete entry.options[key];
  await save(ctx, entries);
  ctx.say(`Unset ${name}.${key}.`);
  return 0;
}
