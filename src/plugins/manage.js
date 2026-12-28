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
 * What a run loads. Each enabled entry becomes a spec; a shipped file type
 * plugin is loaded by the loader unless the file disables it. --plugin-opt
 * applies to an enabled plugin and overrides the option kept in the file.
 * Never throws for a bad file: the run goes on with the shipped file types and
 * says why, unless a required plugin is then missing.
 */
export async function planRun({ dir = configDir(), noPlugins = false, require = [], cliOptions = {}, checkPermissions, stderr = (line) => process.stderr.write(line) }) {
  const plan = { specs: [], disabledShipped: [], fatal: null };
  if (noPlugins) {
    if (require.length > 0) plan.fatal = '--require-plugin and --no-plugins cannot go together';
    return plan;
  }
  let entries = [];
  try {
    entries = await readPluginFile(dir, { checkPermissions });
  } catch (err) {
    stderr(`${err.message}\n`);
  }
  const shipped = await listShipped();
  const fileTypes = new Set(shipped.filter((s) => s.isFileType).map((s) => s.name));
  for (const entry of entries) {
    if (fileTypes.has(builtinName(entry.source))) {
      if (!entry.enabled) plan.disabledShipped.push(entry.name);
      continue;
    }
    if (!entry.enabled) continue;
    plan.specs.push({
      dir: entryDir(entry),
      options: { ...entry.options, ...(cliOptions[entry.name] ?? {}) },
      required: require.includes(entry.name),
      packaged: Boolean(builtinName(entry.source)),
    });
  }
  const enabled = new Set([...entries.filter((e) => e.enabled).map((e) => e.name), ...[...fileTypes].filter((n) => !plan.disabledShipped.includes(n))]);
  for (const name of Object.keys(cliOptions)) {
    if (!enabled.has(name)) stderr(`--plugin-opt ${name}.*: plugin ${name} is not enabled, ignored\n`);
  }
  for (const name of require) {
    if (enabled.has(name)) continue;
    const isKnown = entries.some((e) => e.name === name) || shipped.some((s) => s.name === name);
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

/** The file's entry for a name and the shipped plugin of that name, either of which may be missing. */
async function lookup(ctx, name) {
  const entries = await readPluginFile(ctx.dir, { checkPermissions: ctx.checkPermissions });
  const shipped = (await listShipped()).find((s) => s.name === name) ?? null;
  return { entries, entry: entries.find((e) => e.name === name) ?? null, shipped };
}

const notFound = (name) => new CommandError(`no plugin named ${name}; install one with rdk plugin add <its folder>`);

const inspect = (ctx, dir, isShipped) =>
  inspectPlugin(dir, { appVersion: ctx.appVersion, checkPermissions: ctx.checkPermissions, isShipped, warn: (n, m) => ctx.stderr(`plugin ${n}: warning: ${m}\n`) });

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

async function list(ctx, rest) {
  const json = rest.includes('--json');
  if (rest.some((a) => a !== '--json')) throw new UsageError('rdk plugin list takes only --json');
  const entries = await readPluginFile(ctx.dir, { checkPermissions: ctx.checkPermissions });
  const shipped = await listShipped();
  const rows = [];
  const seen = new Set();
  const row = async (name, source, enabled, isShipped, isFileType, options) => {
    seen.add(name);
    const r = { name, version: null, source, enabled, shipped: isShipped, fileType: isFileType, status: 'ok', missingOptions: [], error: null };
    try {
      const found = await inspect({ ...ctx, stderr: () => {} }, isShipped ? path.join(SHIPPED_DIR, name) : source, isShipped);
      r.version = found.manifest.version;
      if (found.manifest.name !== name) throw new PluginLoadError(name, `its manifest now names it ${found.manifest.name}`);
      r.missingOptions = missingOptions(found.manifest, options);
      if (r.missingOptions.length > 0) r.status = 'needs-options';
    } catch (err) {
      r.status = 'error';
      r.error = err.message;
    }
    rows.push(r);
  };
  for (const e of entries) {
    const s = shipped.find((x) => x.name === builtinName(e.source));
    await row(e.name, e.source, e.enabled, Boolean(s), Boolean(s?.isFileType), e.options);
  }
  for (const s of shipped) if (!seen.has(s.name)) await row(s.name, `${BUILTIN}${s.name}`, s.isFileType, true, s.isFileType, {});
  rows.sort((a, b) => (a.name < b.name ? -1 : 1));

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
    ctx.say(`${r.name.padEnd(width)}  ${(r.version ?? '?').padEnd(7)}  ${(r.enabled ? 'enabled' : 'disabled').padEnd(8)}  ${r.source.padEnd(sourceWidth)}  ${state}`);
  }
  const file = path.join(ctx.dir, PLUGIN_FILE);
  // Until the first add, enable, disable or set, every plugin is as it ships and there is no file.
  ctx.say(`\n${file}${fs.existsSync(file) ? '' : ' (not written yet: every plugin is as it ships)'}`);
  return 0;
}

async function add(ctx, target) {
  const found = await inspect(ctx, target, false);
  const { name } = found.manifest;
  const { entries, entry, shipped } = await lookup(ctx, name);
  if (shipped) {
    if (found.realDir === path.join(SHIPPED_DIR, name) || path.dirname(found.realDir) === SHIPPED_DIR) {
      throw new CommandError(`plugin ${name} ships with reviewdesk; run rdk plugin enable ${name}`);
    }
    throw new CommandError(`plugin ${name}: this name belongs to a plugin shipped with reviewdesk`);
  }
  if (entry) throw new CommandError(`plugin ${name} is already installed from ${entry.source}; remove it first`);
  describe(ctx, found, found.realDir);
  entries.push({ name, source: found.realDir, enabled: true, options: {} });
  await writePluginFile(ctx.dir, entries, { checkPermissions: ctx.checkPermissions });
  ctx.say(`\nInstalled and enabled ${name}.`);
  return 0;
}

async function remove(ctx, name) {
  const { entries, entry, shipped } = await lookup(ctx, name);
  if (!entry) {
    if (shipped) throw new CommandError(`plugin ${name} ships with reviewdesk and cannot be removed; run rdk plugin disable ${name}`);
    throw notFound(name);
  }
  await writePluginFile(ctx.dir, entries.filter((e) => e !== entry), { checkPermissions: ctx.checkPermissions });
  ctx.say(shipped ? `Removed ${name}'s entry; it is back to how reviewdesk ships it.` : `Removed ${name}. Its folder ${entry.source} is left as it is.`);
  return 0;
}

async function setEnabled(ctx, name, enabled) {
  const { entries, entry, shipped } = await lookup(ctx, name);
  if (!entry && !shipped) throw notFound(name);
  const source = entry?.source ?? `${BUILTIN}${name}`;
  const isOn = entry ? entry.enabled : Boolean(shipped?.isFileType);
  if (enabled) {
    // shown before it is written, so the user sees what code they just allowed to run
    const found = await inspect(ctx, entry ? entryDir(entry) : shipped.dir, Boolean(shipped));
    describe(ctx, found, source);
    ctx.say();
  }
  if (isOn === enabled) {
    ctx.say(`${name} is already ${enabled ? 'enabled' : 'disabled'}.`);
    return 0;
  }
  if (entry) entry.enabled = enabled;
  else entries.push({ name, source, enabled, options: {} });
  await writePluginFile(ctx.dir, entries, { checkPermissions: ctx.checkPermissions });
  ctx.say(`${enabled ? 'Enabled' : 'Disabled'} ${name}.`);
  return 0;
}

async function info(ctx, name) {
  const { entry, shipped } = await lookup(ctx, name);
  if (!entry && !shipped) throw notFound(name);
  const found = await inspect(ctx, entry ? entryDir(entry) : shipped.dir, Boolean(shipped));
  describe(ctx, found, entry?.source ?? `${BUILTIN}${name}`);
  const enabled = entry ? entry.enabled : Boolean(shipped?.isFileType);
  ctx.say(`  ${enabled ? 'enabled' : 'disabled'}`);
  for (const [key, value] of Object.entries(entry?.options ?? {})) ctx.say(`  option ${key}=${value}`);
  return 0;
}

/** The entry a kept option goes into; a shipped plugin gets one, in the state it ships in. */
async function entryFor(ctx, name) {
  const found = await lookup(ctx, name);
  if (found.entry) return found;
  if (!found.shipped) throw notFound(name);
  const entry = { name, source: `${BUILTIN}${name}`, enabled: found.shipped.isFileType, options: {} };
  found.entries.push(entry);
  return { ...found, entry };
}

async function setOption(ctx, rest) {
  if (rest.length !== 2) throw new UsageError('expected rdk plugin set <name> <key>=<value>');
  const [name, pair] = rest;
  const at = pair.indexOf('=');
  const key = at === -1 ? '' : pair.slice(0, at);
  if (!OPTION_KEY_RE.test(key)) throw new UsageError(`expected <key>=<value>, the key 1 to 64 of A-Z a-z 0-9 _ . -: ${pair}`);
  const { entries, entry } = await entryFor(ctx, name);
  entry.options[key] = pair.slice(at + 1);
  await writePluginFile(ctx.dir, entries, { checkPermissions: ctx.checkPermissions });
  ctx.say(`Set ${name}.${key}.`);
  return 0;
}

async function unsetOption(ctx, rest) {
  if (rest.length !== 2) throw new UsageError('expected rdk plugin unset <name> <key>');
  const [name, key] = rest;
  const { entries, entry, shipped } = await lookup(ctx, name);
  if (!entry && !shipped) throw notFound(name);
  if (!entry || !Object.hasOwn(entry.options, key)) {
    ctx.say(`${name} has no option ${key}.`);
    return 0;
  }
  delete entry.options[key];
  await writePluginFile(ctx.dir, entries, { checkPermissions: ctx.checkPermissions });
  ctx.say(`Unset ${name}.${key}.`);
  return 0;
}
