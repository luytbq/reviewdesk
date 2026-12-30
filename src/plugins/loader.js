import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CommentStore } from '../comments/store.js';
import { DiffStore } from '../diffs/store.js';
import { FileTypeRegistry, MAX_DOCUMENT_BYTES } from '../documents/registry.js';
import { isContained, safeResolve } from '../workspace/paths.js';
import { Roots } from '../workspace/roots.js';
import { streamVersion } from '../workspace/write.js';

/**
 * Plugins: a folder with reviewdesk-plugin.json, an optional server module that runs
 * in this process and an optional client module the page imports. A plugin is
 * trusted like reviewdesk itself; what this file enforces is who decides to load one,
 * that nobody else can swap its files, and that the routes it adds wear the
 * same locks as reviewdesk's own writes. docs/plugin-design.md is the full contract.
 */

export const API_VERSIONS = [1];

/** Answered true by supports(). Named here, so a plugin probes instead of guessing versions. */
export const FEATURES = [
  'container:dock',
  'document.save',
  'document.open',
  'document.selection',
  'document.isComposing',
  'ui.toast',
];

/** Features that may change in any release; a plugin must name one in its manifest to get it. */
const EXPERIMENTAL = [];

const CONTAINERS = new Set(['dock']);

export const MANIFEST = 'reviewdesk-plugin.json';
export const BUILTIN = 'builtin:';

const NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const ROUTE_RE = /^[a-z0-9-]{1,32}$/;
const EVENT_TYPE_RE = /^[a-z][a-z0-9.-]{0,63}$/;
const MODULE_EXT = new Set(['.js', '.mjs']);
const KNOWN_KEYS = new Set([
  'name', 'displayName', 'version', 'apiVersion', 'reviewdesk', 'server', 'client', 'exposure', 'experimental', 'options', 'contributes', 'capabilities',
]);
export const OPTION_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const KNOWN_CONTRIBUTES = new Set(['views', 'commands', 'fileTypes']);
const MAX_STYLE_BYTES = 64 * 1024;
/** What a server half may do beyond its own routes; api holds only what the manifest asks for. */
const CAPABILITIES = new Set(['comments.read', 'comments.resolve', 'diffs.write', 'roots.write']);
const EXTENSION_RE = /^(\.[a-z0-9_-]+)+$/;

/** The plugins that come with the package. */
export const SHIPPED_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugins');

export const ROUTE_BODY_LIMIT = 64 * 1024;
const ACTIVATE_MS = 10_000;
const DEACTIVATE_MS = 3_000;
const KEEPALIVE_MS = 25_000;
const MAX_TREE_ENTRIES = 10_000;

/** Files a plugin folder may serve to the page; anything else is a 404. */
export const PLUGIN_FILE_EXT = new Set(['.js', '.mjs', '.css', '.json', '.svg', '.png', '.webp']);

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/** Every refusal to load names its plugin first, so a host can tell it from reviewdesk's own errors. */
export class PluginLoadError extends Error {
  constructor(name, message) {
    super(`plugin ${name}: ${message}`);
    this.name = 'PluginLoadError';
  }
}

// Kept from before any plugin is imported, so stdout stays reviewdesk's and the
// host's: a plugin that logs is pointed at stderr by the cli, and this
// reference is what still reaches the real pipe.
const stdoutWrite = process.stdout.write.bind(process.stdout);
process.stdout.on('error', () => {}); // a host that stopped reading must not crash reviewdesk

const withTimeout = (promise, ms, message) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const compareVersions = (a, b) => {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};

/** One or two clauses, each >=X.Y.Z or <X.Y.Z. Returns null when the range itself is malformed. */
export function satisfiesRange(version, range) {
  const clauses = range.trim().split(/\s+/);
  if (clauses.length === 0 || clauses.length > 2) return null;
  for (const clause of clauses) {
    const m = /^(>=|<)(\d+\.\d+\.\d+)$/.exec(clause);
    if (!m) return null;
    const cmp = compareVersions(version, m[2]);
    if (m[1] === '>=' ? cmp < 0 : cmp >= 0) return false;
  }
  return true;
}

/**
 * Unknown keys and containers are warnings, not refusals: a plugin written for
 * a later reviewdesk that adds a contribution must still load on this one, which is
 * what "additive changes keep the apiVersion" promises.
 */
export function validateManifest(raw, { appVersion, warn = () => {} }) {
  if (!isPlainObject(raw)) throw new Error('manifest must be a JSON object');
  const label = typeof raw.name === 'string' ? raw.name : '?';
  const fail = (message) => {
    throw new PluginLoadError(label, message);
  };

  if (typeof raw.name !== 'string' || !NAME_RE.test(raw.name)) fail('name must match ^[a-z][a-z0-9-]{0,31}$');
  if (raw.name === 'reviewdesk') fail('the name "reviewdesk" is reserved');
  const { name } = raw;
  for (const key of Object.keys(raw)) if (!KNOWN_KEYS.has(key)) warn(`unknown manifest key "${key}" ignored`);

  if (typeof raw.version !== 'string' || !VERSION_RE.test(raw.version)) fail('version must be X.Y.Z');
  if (!API_VERSIONS.includes(raw.apiVersion)) {
    fail(`apiVersion ${JSON.stringify(raw.apiVersion)} is not supported (this reviewdesk supports ${API_VERSIONS.join(', ')})`);
  }
  if (raw.reviewdesk !== undefined) {
    if (typeof raw.reviewdesk !== 'string') fail('reviewdesk must be a version range string');
    const ok = satisfiesRange(appVersion, raw.reviewdesk);
    if (ok === null) fail(`reviewdesk range "${raw.reviewdesk}" is malformed: use >=X.Y.Z and/or <X.Y.Z`);
    if (!ok) fail(`needs reviewdesk ${raw.reviewdesk}, this is ${appVersion}`);
  }
  for (const key of ['server', 'client']) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== 'string' || !MODULE_EXT.has(path.extname(raw[key]).toLowerCase())) {
      fail(`${key} must be the relative path of a .js or .mjs module`);
    }
  }
  const exposure = raw.exposure ?? 'local';
  if (exposure !== 'local' && exposure !== 'network') fail('exposure must be "local" or "network"');
  const experimental = raw.experimental ?? [];
  if (!Array.isArray(experimental) || experimental.some((f) => typeof f !== 'string' || !f.startsWith('experimental.'))) {
    fail('experimental must be a list of names starting with "experimental."');
  }
  if (raw.displayName !== undefined && (typeof raw.displayName !== 'string' || raw.displayName.trim() === '')) {
    fail('displayName must be a non-empty string');
  }

  const capabilities = [];
  if (raw.capabilities !== undefined && !Array.isArray(raw.capabilities)) fail('capabilities must be a list');
  for (const capability of raw.capabilities ?? []) {
    if (CAPABILITIES.has(capability)) capabilities.push(capability);
    else warn(`unknown capability ${JSON.stringify(capability)} ignored`);
  }

  const options = [];
  if (raw.options !== undefined && !isPlainObject(raw.options)) fail('options must be an object of option names');
  for (const [key, spec] of Object.entries(raw.options ?? {})) {
    if (!OPTION_KEY_RE.test(key)) fail(`option ${JSON.stringify(key)} must be 1 to 64 of A-Z a-z 0-9 _ . -`);
    if (!isPlainObject(spec)) fail(`option ${key} must be an object`);
    if (spec.required !== undefined && typeof spec.required !== 'boolean') fail(`option ${key}: required must be true or false`);
    if (spec.description !== undefined && typeof spec.description !== 'string') fail(`option ${key}: description must be a string`);
    options.push({ key, required: spec.required === true, description: spec.description ?? '' });
  }

  const contributes = raw.contributes ?? {};
  if (!isPlainObject(contributes)) fail('contributes must be an object');
  for (const key of Object.keys(contributes)) {
    if (!KNOWN_CONTRIBUTES.has(key)) warn(`unknown contribution "${key}" ignored`);
  }
  const ids = new Set();
  const ownId = (id, what) => {
    if (typeof id !== 'string' || !id.startsWith(`${name}.`) || !/^[A-Za-z0-9.-]{1,64}$/.test(id.slice(name.length + 1))) {
      fail(`${what} id ${JSON.stringify(id)} must be "${name}." followed by letters, digits, . or -`);
    }
    if (ids.has(id)) fail(`id ${id} is declared twice`);
    ids.add(id);
  };

  const views = [];
  for (const view of contributes.views ?? []) {
    if (!isPlainObject(view)) fail('every view must be an object');
    ownId(view.id, 'view');
    if (typeof view.container !== 'string' || !NAME_RE.test(view.container)) fail(`view ${view.id}: container must be a name`);
    if (typeof view.title !== 'string' || view.title.trim() === '' || view.title.length > 40) {
      fail(`view ${view.id}: title must be 1 to 40 characters`);
    }
    if (view.order !== undefined && !Number.isFinite(view.order)) fail(`view ${view.id}: order must be a number`);
    // A container this reviewdesk does not have yet is a placeholder: hidden, not an error.
    if (!CONTAINERS.has(view.container)) warn(`view ${view.id}: container "${view.container}" is not available in this reviewdesk, the view is hidden`);
    views.push({ id: view.id, container: view.container, title: view.title, order: view.order ?? 100 });
  }
  const commands = [];
  for (const command of contributes.commands ?? []) {
    if (!isPlainObject(command)) fail('every command must be an object');
    ownId(command.id, 'command');
    if (typeof command.title !== 'string' || command.title.trim() === '') fail(`command ${command.id}: title is required`);
    commands.push({ id: command.id, title: command.title });
  }
  const fileTypes = [];
  for (const type of contributes.fileTypes ?? []) {
    if (!isPlainObject(type)) fail('every file type must be an object');
    ownId(type.id, 'file type');
    if (typeof type.title !== 'string' || type.title.trim() === '') fail(`file type ${type.id}: title is required`);
    const { extensions = [], names = [] } = type;
    if (!Array.isArray(extensions) || extensions.some((e) => typeof e !== 'string' || !EXTENSION_RE.test(e))) {
      fail(`file type ${type.id}: extensions must be a list of lower case extensions such as ".csv"`);
    }
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !/^[^/\\*]+$/.test(n))) {
      fail(`file type ${type.id}: names must be a list of file names`);
    }
    if (extensions.length + names.length === 0) fail(`file type ${type.id}: needs an extension or a name`);
    if (type.binary !== undefined && typeof type.binary !== 'boolean') fail(`file type ${type.id}: binary must be true or false`);
    if (type.binary === true && type.editable === true) fail(`file type ${type.id}: a binary file type cannot be editable`);
    if (type.comments !== undefined && type.comments !== 'text' && type.comments !== 'file') {
      fail(`file type ${type.id}: comments must be "text" or "file"`);
    }
    if (type.style !== undefined && (typeof type.style !== 'string' || !/^(\.\/)?[^\\]+\.css$/.test(type.style))) {
      fail(`file type ${type.id}: style must be the path of a .css file in the plugin folder`);
    }
    const maxBytes = type.maxBytes ?? MAX_DOCUMENT_BYTES;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_DOCUMENT_BYTES) {
      fail(`file type ${type.id}: maxBytes must be 1 to ${MAX_DOCUMENT_BYTES}`);
    }
    fileTypes.push({
      id: type.id,
      title: type.title,
      extensions,
      names,
      editable: type.editable === true,
      maxBytes,
      style: type.style ?? null,
      binary: type.binary === true,
      comments: type.comments ?? 'text',
    });
  }

  return {
    name,
    displayName: raw.displayName ?? name,
    version: raw.version,
    apiVersion: raw.apiVersion,
    reviewdesk: raw.reviewdesk ?? null,
    server: raw.server ?? null,
    client: raw.client ?? null,
    exposure,
    experimental,
    options,
    capabilities,
    contributes: { views, commands, fileTypes },
  };
}

function parseColonFile(text) {
  return text
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.split(':'));
}

/**
 * Who may own and write the files of a plugin. A group bit is only tolerated
 * for a group that holds this user alone: its gid is the user's uid, it bears
 * the user's name, it lists no other member, and no other account has it as
 * its primary group (/etc/group does not list those). Ubuntu gives every user
 * such a group and a umask of 0002, so refusing every group bit would refuse
 * the plugins in the user's own home.
 */
/** The gid of the user's own private group, by the rule above, or null. */
export function privateGroupOf({ uid, gid, passwd, group }) {
  const users = parseColonFile(passwd);
  const groups = parseColonFile(group);
  const me = users.find((p) => Number(p[2]) === uid);
  const own = groups.find((g) => Number(g[2]) === gid);
  if (!me || !own || gid !== uid || own[0] !== me[0]) return null;
  const members = (own[3] ?? '').split(',').map((m) => m.trim()).filter((m) => m !== '');
  if (members.some((m) => m !== me[0])) return null;
  if (users.some((p) => Number(p[3]) === gid && Number(p[2]) !== uid)) return null;
  return gid;
}

async function readIdentity() {
  const uid = process.getuid();
  const gid = process.getgid();
  let privateGid = null;
  try {
    const [passwd, group] = await Promise.all([fsp.readFile('/etc/passwd', 'utf8'), fsp.readFile('/etc/group', 'utf8')]);
    privateGid = privateGroupOf({ uid, gid, passwd, group });
  } catch {
    // no readable account files: no group bit is trusted
  }
  return { uid, privateGid };
}

function checkMode(stat, abs, id) {
  if (stat.uid !== id.uid && stat.uid !== 0) throw new Error(`${abs} belongs to uid ${stat.uid}, not to you or root`);
  // /tmp and its kind: writable by all, but the sticky bit keeps anyone from
  // renaming or removing an entry they do not own.
  const stickyRoot = stat.isDirectory() && (stat.mode & 0o1000) !== 0 && stat.uid === 0;
  if (stickyRoot) return;
  if (stat.mode & 0o002) throw new Error(`${abs} is writable by other users`);
  if (stat.mode & 0o020 && stat.gid !== id.privateGid) throw new Error(`${abs} is writable by group ${stat.gid}`);
}

/** realPath and every folder above it, up to /, by the ownership rules of checkMode. */
export async function checkOwnershipUp(realPath) {
  const id = await readIdentity();
  for (let cur = realPath; ; cur = path.dirname(cur)) {
    checkMode(await fsp.stat(cur), cur, id);
    if (path.dirname(cur) === cur) break;
  }
  return id;
}

/**
 * Every folder from the plugin up to /, and everything inside the plugin. The
 * walk up runs on the realpath, so a symlinked folder is judged where it
 * really is; inside, a symlink is refused outright, since what it points at
 * could be anywhere.
 */
export async function checkPluginFiles(realDir) {
  const id = await checkOwnershipUp(realDir);
  let seen = 0;
  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir)) {
      if (++seen > MAX_TREE_ENTRIES) throw new Error(`more than ${MAX_TREE_ENTRIES} files in the plugin folder`);
      const abs = path.join(dir, entry);
      const stat = await fsp.lstat(abs);
      if (stat.isSymbolicLink()) throw new Error(`${abs} is a symlink; a plugin folder holds real files only`);
      checkMode(stat, abs, id);
      if (stat.isDirectory()) await walk(abs);
    }
  };
  await walk(realDir);
}

/**
 * Plugin events ride the page's one /api/events stream, as named "plugin"
 * events, so a tab never opens a second long-lived connection: browsers allow
 * about six per origin, and a second one per tab would stall the third tab.
 * A retained event is kept per (plugin, type) and handed to every stream that
 * connects later, so a page opened now still learns the current state.
 */
class EventHub {
  #clients = new Set();
  #retained = new Map();
  #seq = 0;
  #keepalive;
  // Tells a page which server sent an event, so after a restart it does not
  // mistake a fresh retained event for a replay of one it has seen.
  instance = crypto.randomBytes(6).toString('base64url');

  constructor() {
    this.#keepalive = setInterval(() => {
      for (const res of this.#clients) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    this.#keepalive.unref?.();
  }

  emit(plugin, type, data, retain) {
    const payload = JSON.stringify({ plugin, type, data, seq: ++this.#seq, instance: this.instance, retained: retain });
    if (payload === undefined) throw new TypeError('event data must be JSON');
    const frame = `event: plugin\ndata: ${payload}\n\n`;
    if (retain) this.#retained.set(`${plugin}\0${type}`, frame);
    for (const res of this.#clients) res.write(frame);
  }

  attach(res) {
    for (const frame of this.#retained.values()) res.write(frame);
    this.#clients.add(res);
    return () => this.#clients.delete(res);
  }

  close() {
    clearInterval(this.#keepalive);
    this.#clients.clear();
  }
}

const disposable = (fn) => {
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      fn();
    },
  };
};

export class PluginHost {
  /** The plugins the user asked for. */
  plugins = [];
  /** The file type plugins that come with the package, loaded on every start. */
  shipped = [];
  /** Plugins that were not required and failed to load: { name, error }. */
  skipped = [];
  fileTypes = new FileTypeRegistry();
  /** The served directory's comment store, shared with the server so every write goes through one queue. */
  comments = null;
  /** The diffs plugins pushed, shared with the server, which marks them on the documents it serves. */
  diffs = null;
  /** The served folders: the root and the ones plugins add. */
  roots = null;
  hub = new EventHub();
  /** The plugin flags of this run, so the offline screen can print the whole command. */
  args = [];

  /** What /api/config tells the page. */
  describe() {
    return this.plugins.map((p) => ({
      name: p.manifest.name,
      displayName: p.manifest.displayName,
      version: p.manifest.version,
      apiVersion: p.manifest.apiVersion,
      contributes: { views: p.manifest.contributes.views, commands: p.manifest.contributes.commands },
      client: p.manifest.client ? `plugin/${p.manifest.name}/${toUrlPath(p.manifest.client)}` : null,
    }));
  }

  findRoute(name, method, routePath) {
    const plugin = this.plugins.find((p) => p.manifest.name === name);
    if (!plugin) return { route: null, other: false };
    const route = plugin.routes.get(`${method} ${routePath}`) ?? null;
    const other = !route && [...plugin.routes.keys()].some((k) => k.endsWith(` ${routePath}`));
    return { route, other, plugin };
  }

  /** The absolute path of a servable file in a plugin's folder, or null. */
  async resolveFile(name, rel) {
    const plugin = this.plugins.find((p) => p.manifest.name === name);
    if (!plugin || !PLUGIN_FILE_EXT.has(path.extname(rel).toLowerCase())) return null;
    const abs = await safeResolve(plugin.realDir, rel);
    return PLUGIN_FILE_EXT.has(path.extname(abs).toLowerCase()) ? abs : null;
  }

  async deactivate() {
    for (const plugin of [...this.shipped, ...this.plugins].reverse()) {
      try {
        if (typeof plugin.module?.deactivate === 'function') {
          await withTimeout(Promise.resolve(plugin.module.deactivate()), DEACTIVATE_MS, 'deactivate took longer than 3 seconds');
        }
      } catch (err) {
        plugin.log.error(`deactivate failed: ${err?.message ?? err}`);
      }
      for (const sub of [...plugin.subscriptions].reverse()) {
        try {
          sub?.dispose?.();
        } catch (err) {
          plugin.log.error(`dispose failed: ${err?.message ?? err}`);
        }
      }
      plugin.subscriptions.length = 0;
    }
    this.diffs?.close();
    this.hub.close();
  }
}

const toUrlPath = (rel) => rel.replace(/^\.\//, '').split(/[\\/]/).map(encodeURIComponent).join('/');

/** Every plugin that comes with the package, in name order: { name, dir, isFileType }. */
export async function listShipped() {
  const found = [];
  for (const entry of (await fsp.readdir(SHIPPED_DIR, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(SHIPPED_DIR, entry.name);
    let raw;
    try {
      raw = JSON.parse(await fsp.readFile(path.join(dir, MANIFEST), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw new PluginLoadError(entry.name, `cannot read ${MANIFEST}: ${err.message}`);
    }
    found.push({ name: typeof raw.name === 'string' ? raw.name : entry.name, dir, isFileType: Boolean(raw.contributes?.fileTypes) });
  }
  return found;
}

/**
 * What can be known about a plugin folder without running any of its code:
 * the folder, the manifest, the file permissions and that its modules exist.
 * Throws PluginLoadError naming the plugin.
 */
export async function inspectPlugin(dir, { appVersion, warn = () => {}, checkPermissions = process.platform !== 'win32', isShipped = false }) {
  let realDir;
  try {
    realDir = await fsp.realpath(path.resolve(dir));
  } catch {
    throw new PluginLoadError(path.basename(dir), `no such folder: ${dir}`);
  }
  const label = path.basename(realDir);
  let raw;
  try {
    raw = JSON.parse(await fsp.readFile(path.join(realDir, MANIFEST), 'utf8'));
  } catch (err) {
    throw new PluginLoadError(label, err.code === 'ENOENT' ? `no ${MANIFEST} in ${realDir}` : `${MANIFEST} is not valid JSON`);
  }
  let manifest;
  try {
    manifest = validateManifest(raw, { appVersion, warn: (message) => warn(typeof raw?.name === 'string' ? raw.name : label, message) });
  } catch (err) {
    if (err instanceof PluginLoadError) throw err;
    throw new PluginLoadError(label, err.message);
  }
  const fail = (message) => {
    throw new PluginLoadError(manifest.name, message);
  };
  if (checkPermissions && !isShipped) {
    try {
      await checkPluginFiles(realDir);
    } catch (err) {
      fail(err.message);
    }
  }
  const modules = {};
  for (const key of ['server', 'client']) {
    if (!manifest[key]) continue;
    try {
      modules[key] = await safeResolve(realDir, manifest[key].replace(/^\.\//, ''));
    } catch {
      fail(`${key} must stay inside the plugin folder`);
    }
    if (!fs.existsSync(modules[key])) fail(`${key} module ${manifest[key]} does not exist`);
  }
  // Read once here: the page gets the text with the file types, so a view's look
  // needs no request of its own and cannot change under a running server.
  for (const type of manifest.contributes.fileTypes) {
    if (type.style === null) continue;
    let text;
    try {
      const abs = await safeResolve(realDir, type.style.replace(/^\.\//, ''));
      if ((await fsp.stat(abs)).size > MAX_STYLE_BYTES) fail(`file type ${type.id}: ${type.style} is larger than 64 KiB`);
      text = await fsp.readFile(abs, 'utf8');
    } catch (err) {
      if (err instanceof PluginLoadError) throw err;
      fail(`file type ${type.id}: cannot read ${type.style}`);
    }
    type.style = text;
  }
  return { realDir, manifest, modules };
}

/** The required options a plugin declares that `given` lacks. */
export const missingOptions = (manifest, given) => manifest.options.filter((o) => o.required && !Object.hasOwn(given, o.key)).map((o) => o.key);

/**
 * Load every spec in order, after the shipped file type plugins unless the
 * caller lists those itself (includeShipped false, as the plugin file does).
 * Activation runs before the server listens, so no page ever sees a plugin
 * half started. When two plugins claim the same file, the later one opens it.
 *
 * A spec marked required refuses the whole start on its first problem: a host
 * relies on its plugin, and a reviewdesk that silently ran without it would
 * look fine and do nothing. Any other spec that fails is skipped with its
 * reason on stderr, so one broken plugin does not stop every run. A spec that
 * lacks a required option is left out with a note, which is no failure: the
 * Claude plugin stays enabled and runs only when its host passes the status file.
 *
 * specs: [{ dir, options, required, packaged, shipped }], required true when
 * not given; packaged marks any plugin of the package, shipped one of its file
 * type plugins, which serves nothing and is kept in host.shipped.
 * options maps plugin name to { key: value }, on top of each spec's own.
 */
export async function loadPlugins(specs, {
  root,
  appVersion,
  host = '127.0.0.1',
  allowHosts = [],
  password = null,
  readOnly = false,
  mount = '',
  options = {},
  includeShipped = true,
  notify = (line) => stdoutWrite(line),
  stderr = (line) => process.stderr.write(line),
  checkPermissions = process.platform !== 'win32',
  activateMs = ACTIVATE_MS,
}) {
  const pluginHost = new PluginHost();
  pluginHost.comments = new CommentStore(root);
  pluginHost.roots = new Roots(root);
  pluginHost.diffs = new DiffStore({
    async resolve(rel) {
      const abs = await pluginHost.roots.resolve(rel);
      if (!(await fsp.stat(abs)).isFile()) throw new Error(`${rel} is not a file`);
      return abs;
    },
    // Asked when serving, not when a diff is pushed: plugins activate in the
    // plugin file's order, so a type listed after the pusher is not there yet.
    // A secret file matches no type, so it is never shown.
    shows(rel) {
      const type = pluginHost.fileTypes.match(rel);
      return type !== null && !type.binary;
    },
  });
  const loopback = LOOPBACK.has(host) && allowHosts.length === 0;
  const hasPassword = password !== null && password !== undefined;
  const shippedNames = new Set((await listShipped()).map((s) => s.name));

  const shippedSpecs = includeShipped
    ? (await listShipped()).filter((s) => s.isFileType).map(({ dir }) => ({ dir, shipped: true, required: true }))
    : [];
  const given = specs.map(({ dir, options: own, required = true, packaged = false, shipped = false }) => ({ dir, options: own, required, packaged, shipped }));
  for (const spec of [...shippedSpecs, ...given]) {
    const plugin = { manifest: null, subscriptions: [] };
    try {
      if (!(await loadOne(spec, plugin))) continue;
    } catch (err) {
      if (spec.required) throw err;
      disposeAll(plugin);
      stderr(`${err.message}; skipped\n`);
      pluginHost.skipped.push({ name: plugin.manifest?.name ?? path.basename(spec.dir), error: err.message });
    }
  }

  const known = new Set(pluginHost.plugins.map((p) => p.manifest.name));
  for (const optName of Object.keys(options)) {
    if (!known.has(optName)) throw new PluginLoadError(optName, '--plugin-opt names a plugin that was not loaded');
  }
  return pluginHost;

  /** Roots a plugin adds go when it is disposed, and it removes only its own. */
  function rootsApi(manifest, plugin) {
    const roots = pluginHost.roots;
    const name = manifest.name;
    plugin.subscriptions.push(disposable(() => roots.removeOwner(name)));
    return Object.freeze({
      add: (dir, { label } = {}) => roots.add(dir, { label, owner: name }),
      remove(label) {
        if (roots.mounts.some((m) => m.label === label && m.owner === name)) roots.remove(label);
      },
      list: () => roots.mounts.map(({ label, abs }) => ({ label, path: abs })),
    });
  }

  /** The diff store as a plugin sees it: it sets and clears only its own diffs. */
  function diffsApi(manifest, plugin) {
    const store = pluginHost.diffs;
    plugin.subscriptions.push(disposable(() => store.clearPlugin(manifest.name)));
    return Object.freeze({
      set: (rel, baseline, diff, { label, note } = {}) => store.set(rel, baseline, diff, { label, note, plugin: manifest.name }),
      clear(rel, baseline) {
        const own = store.of(rel).filter((b) => baseline === undefined || b.id === baseline);
        if (own.length === 0) return;
        for (const b of own) if (store.ownerOf(rel, b.id) === manifest.name) store.clear(rel, b.id);
      },
      onFileChange(listener) {
        if (typeof listener !== 'function') throw new Error('onFileChange takes a function');
        const sub = disposable(store.onFileChange(listener));
        plugin.subscriptions.push(sub);
        return sub;
      },
      /** listener({ baseline, paths }) when the reader is done reviewing some of this plugin's diffs. */
      onDone(listener) {
        if (typeof listener !== 'function') throw new Error('onDone takes a function');
        const sub = disposable(store.setDone(manifest.name, listener));
        plugin.subscriptions.push(sub);
        return sub;
      },
    });
  }

  /**
   * The comment store as a plugin sees it, cut to its capabilities. The
   * handler of a resolve is the plugin's own name, whatever it passes.
   */
  function commentsApi(manifest, plugin) {
    const store = pluginHost.comments;
    const can = (capability) => manifest.capabilities.includes(capability);
    return Object.freeze({
      ...(can('comments.read') && {
        list: () => store.all(),
        onDidChange(listener) {
          if (typeof listener !== 'function') throw new Error('onDidChange takes a function');
          const stop = store.onChange(listener);
          const sub = disposable(stop);
          plugin.subscriptions.push(sub);
          return sub;
        },
      }),
      ...(can('comments.resolve') && {
        async resolve(id, { outcome, note = '' } = {}) {
          if (readOnly) throw new Error('reviewdesk is read-only');
          const found = await store.find(id);
          if (!found) throw new Error(`no comment ${id}`);
          if (!pluginHost.fileTypes.match(found.path)) throw new Error(`no document opens ${found.path}`);
          const abs = await pluginHost.roots.resolve(found.path);
          const content = pluginHost.fileTypes.match(found.path)?.binary ? { hash: await streamVersion(abs) } : await fsp.readFile(abs);
          return store.resolve(id, { outcome, note: String(note), handler: manifest.name, content });
        },
      }),
    });
  }

  /** Fills `plugin` as it goes, so a failure can dispose what activate set up. False: left out for a missing option. */
  async function loadOne({ dir, shipped = false, options: own = {}, required, packaged = false }, plugin) {
    const warn = (name, message) => stderr(`plugin ${name}: warning: ${message}\n`);
    // A plugin of the package is trusted as the package is, wherever npm put it.
    const { realDir, manifest, modules } = await inspectPlugin(dir, { appVersion, warn, checkPermissions, isShipped: shipped || packaged });
    const { name } = manifest;
    plugin.manifest = manifest;
    // A root holding a plugin's folder would let the page rewrite code reviewdesk runs.
    if (!shipped) pluginHost.roots.fence(realDir);
    const fail = (message) => {
      throw new PluginLoadError(name, message);
    };
    // Either way round: a plugin folder holding the served directory would
    // serve the documents' own .js files from /plugin/, which script-src trusts.
    // A shipped file type plugin has nothing served from its folder, and
    // reviewdesk must still open its own repo.
    if (!shipped && (isContained(path, root, realDir) || isContained(path, realDir, root))) {
      fail('the plugin folder and the directory reviewdesk serves must not contain each other');
    }
    if (pluginHost.shipped.some((p) => p.manifest.name === name)) fail('this name belongs to a plugin shipped with reviewdesk');
    if (!shipped && shippedNames.has(name) && path.dirname(realDir) !== (await fsp.realpath(SHIPPED_DIR))) {
      fail('this name belongs to a plugin shipped with reviewdesk');
    }
    if (pluginHost.plugins.some((p) => p.manifest.name === name)) fail('two plugins share this name');
    if (!shipped && manifest.exposure === 'local' && !loopback) {
      fail('exposure is local: reviewdesk must bind 127.0.0.1, ::1 or localhost, without --allow-host');
    }
    if (manifest.exposure === 'network' && !loopback && !hasPassword) fail('exposure is network: start reviewdesk with --password');

    const given = { ...own, ...(options[name] ?? {}) };
    const missing = missingOptions(manifest, given);
    if (missing.length > 0) {
      const flags = missing.map((key) => `--plugin-opt ${name}.${key}=...`).join(' ');
      if (required) fail(`needs option ${missing.join(', ')} (${flags})`);
      stderr(`plugin ${name}: not loaded, needs option ${missing.join(', ')} (${flags})\n`);
      return false;
    }

    Object.assign(plugin, {
      dir,
      realDir,
      routes: new Map(),
      module: null,
      log: {
        info: (...a) => stderr(`plugin ${name}: ${a.join(' ')}\n`),
        warn: (...a) => stderr(`plugin ${name}: warning: ${a.join(' ')}\n`),
        error: (...a) => stderr(`plugin ${name}: error: ${a.join(' ')}\n`),
      },
    });

    const supports = (feature) =>
      feature.startsWith('experimental.')
        ? manifest.experimental.includes(feature) && EXPERIMENTAL.includes(feature)
        : FEATURES.includes(feature);

    const api = Object.freeze({
      manifest: Object.freeze(structuredClone(manifest)),
      options: Object.freeze({ ...given }),
      app: Object.freeze({ version: appVersion, apiVersion: manifest.apiVersion, root, readOnly, mount, supports }),
      subscriptions: plugin.subscriptions,
      routes: Object.freeze({
        register({ method, path: routePath, payload = false, writes = true, handler }) {
          if (method !== 'GET' && method !== 'POST') throw new Error('route method must be GET or POST');
          if (typeof routePath !== 'string' || !ROUTE_RE.test(routePath)) throw new Error('route path must match ^[a-z0-9-]{1,32}$');
          if (typeof handler !== 'function') throw new Error('route handler must be a function');
          const key = `${method} ${routePath}`;
          if (plugin.routes.has(key)) throw new Error(`route ${key} is already registered`);
          // A route whose body goes straight to an agent or a command only
          // exists on a server nobody but this machine reaches.
          if (payload && !loopback) {
            throw new Error(`route ${routePath} carries a payload: reviewdesk must bind loopback without --allow-host`);
          }
          const route = { method, path: routePath, payload: payload === true, writes: writes !== false, handler };
          plugin.routes.set(key, route);
          return disposable(() => {
            if (plugin.routes.get(key) === route) plugin.routes.delete(key);
          });
        },
      }),
      events: Object.freeze({
        emit(type, data, { retain = false } = {}) {
          if (typeof type !== 'string' || !EVENT_TYPE_RE.test(type)) throw new Error('event type must match ^[a-z][a-z0-9.-]{0,63}$');
          if (type.startsWith('app.')) throw new Error('event types starting with "app." are reserved');
          pluginHost.hub.emit(name, type, data, retain === true);
        },
      }),
      host: Object.freeze({
        notify(type, data) {
          if (typeof type !== 'string' || !EVENT_TYPE_RE.test(type)) throw new Error('notify type must match ^[a-z][a-z0-9.-]{0,63}$');
          const line = JSON.stringify({ plugin: name, type, data });
          if (line === undefined) throw new TypeError('notify data must be JSON');
          try {
            notify(`reviewdesk-plugin: ${line}\n`);
          } catch {
            // stdout closed: nobody is listening, which the host's own liveness check reports
          }
        },
      }),
      files: Object.freeze({ resolve: (rel) => pluginHost.roots.resolve(rel) }),
      ...(manifest.capabilities.includes('roots.write') && { roots: rootsApi(manifest, plugin) }),
      fileTypes: Object.freeze({
        registerRenderer(id, render) {
          if (!manifest.contributes.fileTypes.some((t) => t.id === id)) throw new Error(`file type ${id} is not in the manifest`);
          if (typeof render !== 'function') throw new Error('a renderer must be a function');
          pluginHost.fileTypes.setRenderer(id, render);
          return disposable(() => pluginHost.fileTypes.removeRenderer(id));
        },
        claims: (rel) => pluginHost.fileTypes.match(rel) !== null,
        /**
         * How comments name a place in this type's files: location({ text, line })
         * gives the string a comment made on 1-based source line records, and
         * line({ text, location }) the source line it names, or null.
         */
        registerLocator(id, { location, line }) {
          if (!manifest.contributes.fileTypes.some((t) => t.id === id)) throw new Error(`file type ${id} is not in the manifest`);
          if (typeof location !== 'function' || typeof line !== 'function') throw new Error('a locator needs location and line functions');
          pluginHost.fileTypes.setLocator(id, { location, line });
          return disposable(() => pluginHost.fileTypes.removeLocator(id));
        },
      }),
      ...(manifest.capabilities.some((c) => c.startsWith('comments.')) && { comments: commentsApi(manifest, plugin) }),
      ...(manifest.capabilities.includes('diffs.write') && { diffs: diffsApi(manifest, plugin) }),
      log: Object.freeze(plugin.log),
    });

    if (manifest.server) {
      try {
        plugin.module = await import(pathToFileURL(modules.server).href);
      } catch (err) {
        fail(`cannot import ${manifest.server}: ${err.message}`);
      }
      if (typeof plugin.module.activate !== 'function') fail(`${manifest.server} does not export activate`);
      try {
        await withTimeout(Promise.resolve(plugin.module.activate(api)), activateMs, 'activate took longer than 10 seconds');
      } catch (err) {
        fail(`activate failed: ${err?.message ?? err}`);
      }
    }
    for (const type of manifest.contributes.fileTypes) {
      if (!pluginHost.fileTypes.hasRenderer(type.id)) fail(`file type ${type.id} has no renderer`);
    }
    for (const type of manifest.contributes.fileTypes) {
      for (const taken of pluginHost.fileTypes.overlaps(type)) {
        warn(name, `${type.id} opens ${taken.claim} instead of ${taken.id}, which comes earlier in the plugin list`);
      }
      pluginHost.fileTypes.add(type);
    }
    (shipped ? pluginHost.shipped : pluginHost.plugins).push(plugin);
    return true;
  }
}

function disposeAll(plugin) {
  for (const sub of [...plugin.subscriptions].reverse()) {
    try {
      sub?.dispose?.();
    } catch {
      // a plugin being skipped has nothing left to report to
    }
  }
  plugin.subscriptions.length = 0;
}

/** --plugin-opt claude.status=/path: name, key, value. Throws on a malformed one. */
export function parsePluginOpts(list) {
  const options = {};
  for (const item of list) {
    const m = /^([a-z][a-z0-9-]{0,31})\.([A-Za-z0-9_.-]+)=([\s\S]*)$/.exec(item);
    if (!m) throw new Error(`--plugin-opt ${item}: expected <plugin>.<key>=<value>`);
    (options[m[1]] ??= {})[m[2]] = m[3];
  }
  return options;
}
