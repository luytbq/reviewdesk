import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BUILTIN, OPTION_KEY_RE, checkOwnershipUp } from './loader.js';

/**
 * The user's global plugin file, plugins.json in Reviewdesk's configuration
 * directory: the one place that decides which plugins load. Only the rdk plugin
 * command writes it. docs/adr/plugins.md has the format.
 */

export const PLUGIN_FILE = 'plugins.json';
export const FORMAT_VERSION = 1;

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

export class PluginFileError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PluginFileError';
  }
}

/** Where the configuration lives on this platform; REVIEWDESK_CONFIG_DIR overrides it. */
export function configDir({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  if (env.REVIEWDESK_CONFIG_DIR) return P.resolve(env.REVIEWDESK_CONFIG_DIR);
  if (platform === 'win32') return P.join(env.APPDATA || P.join(home, 'AppData', 'Roaming'), 'reviewdesk');
  if (platform === 'darwin') return P.join(home, 'Library', 'Application Support', 'reviewdesk');
  // The XDG spec says a relative XDG_CONFIG_HOME is invalid and must be ignored.
  const xdg = env.XDG_CONFIG_HOME && P.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : P.join(home, '.config');
  return P.join(xdg, 'reviewdesk');
}

const fail = (file, message) => {
  throw new PluginFileError(`${file}: ${message}`);
};

function validate(data, file) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail(file, 'must be a JSON object');
  if (data.version !== FORMAT_VERSION) {
    fail(file, `format version ${JSON.stringify(data.version)} is not one this reviewdesk reads (it reads ${FORMAT_VERSION}); no plugin is loaded from it`);
  }
  if (!Array.isArray(data.plugins)) fail(file, 'plugins must be a list');
  const names = new Set();
  return data.plugins.map((entry, i) => {
    const where = `plugins[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) fail(file, `${where} must be an object`);
    const { name, source, enabled, options = {} } = entry;
    if (typeof name !== 'string' || !NAME_RE.test(name)) fail(file, `${where}: name must match ^[a-z][a-z0-9-]{0,31}$`);
    if (names.has(name)) fail(file, `${where}: ${name} is listed twice`);
    names.add(name);
    if (typeof source !== 'string') fail(file, `${name}: source must be a string`);
    if (source.startsWith(BUILTIN)) {
      if (source !== `${BUILTIN}${name}`) fail(file, `${name}: a shipped plugin's source is ${BUILTIN}${name}`);
    } else if (!path.isAbsolute(source)) {
      fail(file, `${name}: source must be ${BUILTIN}<name> or an absolute path`);
    }
    if (typeof enabled !== 'boolean') fail(file, `${name}: enabled must be true or false`);
    if (options === null || typeof options !== 'object' || Array.isArray(options)) fail(file, `${name}: options must be an object`);
    for (const [key, value] of Object.entries(options)) {
      if (!OPTION_KEY_RE.test(key)) fail(file, `${name}: option ${JSON.stringify(key)} is not a valid option name`);
      if (typeof value !== 'string') fail(file, `${name}: option ${key} must be a string`);
    }
    return { name, source, enabled, options: { ...options } };
  });
}

/**
 * The plugin entries, in file order; none when the file does not exist yet.
 * The file and every folder above it must be the user's and writable by no one
 * else, the rule plugin folders follow, since whoever can write it chooses the
 * code reviewdesk runs.
 */
export async function readPluginFile(dir, { checkPermissions = process.platform !== 'win32' } = {}) {
  const file = path.join(dir, PLUGIN_FILE);
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    fail(file, err.message);
  }
  if (checkPermissions) {
    try {
      await checkOwnershipUp(await fsp.realpath(file));
    } catch (err) {
      fail(file, `${err.message}; no plugin is loaded from it`);
    }
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail(file, 'is not valid JSON');
  }
  return validate(data, file);
}

/** Replaces the file in one rename, owner-only, creating the folder owner-only when it is missing. */
export async function writePluginFile(dir, entries, { checkPermissions = process.platform !== 'win32' } = {}) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (checkPermissions) {
    try {
      await checkOwnershipUp(await fsp.realpath(dir));
    } catch (err) {
      fail(dir, err.message);
    }
  }
  const file = path.join(dir, PLUGIN_FILE);
  const tmp = path.join(dir, `.${PLUGIN_FILE}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const body = `${JSON.stringify({ version: FORMAT_VERSION, plugins: entries }, null, 2)}\n`;
  try {
    await fsp.writeFile(tmp, body, { mode: 0o600, flag: 'wx' });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}
