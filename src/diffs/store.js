import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { parseUnifiedDiff } from '../shared/unified-diff.js';

export const BASELINE_RE = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
export const MAX_DIFF_BYTES = 1024 * 1024;
const LABEL_MAX = 60;
const NOTE_MAX = 500;
const DEBOUNCE_MS = 100;

const clean = (s, max) => String(s ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, max);

/**
 * The diffs plugins pushed, in memory: path --> baseline --> { label, note,
 * plugin, hunks }. It never computes a diff and never keeps a base version.
 * Every file holding a diff is watched (its folder, since an atomic save
 * renames over the file), so a plugin hears when to push again.
 */
export class DiffStore {
  #byPath = new Map();
  #listeners = new Set();
  #fileListeners = new Set();
  #doneListeners = new Map(); // plugin --> listener({ baseline, paths })
  #dirs = new Map(); // absolute dir --> { watcher, timer, files: Map(abs --> { rel, stamp }) }

  /**
   * resolve(rel) gives the absolute path, refusing a path outside the root or
   * not a file; shows(rel) says whether the page may see a diff of rel.
   */
  constructor({ resolve, shows = () => true }) {
    this.resolve = resolve;
    this.shows = shows;
  }

  async set(rel, baseline, diff, { label, note, plugin = null } = {}) {
    // One spelling per document, the one the page asks for, so a diff is never
    // filed under a path no page opens.
    if (typeof rel !== 'string' || rel === '' || rel !== path.posix.normalize(rel) || rel.startsWith('/') || rel.startsWith('../') || rel.includes('\\')) {
      throw new Error('a diff needs the root-relative posix path of a document');
    }
    if (typeof baseline !== 'string' || !BASELINE_RE.test(baseline)) throw new Error('baseline must match ^[a-z0-9][a-z0-9:._-]{0,63}$');
    if (typeof diff !== 'string') throw new Error('a diff is the text of a unified diff');
    if (Buffer.byteLength(diff) > MAX_DIFF_BYTES) throw new Error('a diff is at most 1 MiB');
    const abs = await this.resolve(rel);
    const hunks = parseUnifiedDiff(diff);
    const entry = { label: clean(label, LABEL_MAX) || baseline, note: clean(note, NOTE_MAX), plugin, hunks };
    let baselines = this.#byPath.get(rel);
    if (!baselines) {
      baselines = new Map();
      this.#byPath.set(rel, baselines);
    }
    baselines.set(baseline, entry);
    await this.#watch(rel, abs);
    this.#changed();
  }

  clear(rel, baseline) {
    const baselines = this.#byPath.get(rel);
    if (!baselines) return;
    if (baseline === undefined) baselines.clear();
    else baselines.delete(baseline);
    if (baselines.size === 0) {
      this.#byPath.delete(rel);
      this.#unwatch(rel);
    }
    this.#changed();
  }

  /** Every baseline a plugin pushed, as ids it may clear: only its own. */
  clearPlugin(plugin) {
    for (const [rel, baselines] of [...this.#byPath]) {
      for (const [id, entry] of [...baselines]) if (entry.plugin === plugin) baselines.delete(id);
      if (baselines.size === 0) {
        this.#byPath.delete(rel);
        this.#unwatch(rel);
      }
    }
    this.#changed();
  }

  /** The baselines of one path in push order: [{ id, label, note, hunks }]. */
  of(rel) {
    return [...(this.#byPath.get(rel) ?? [])].map(([id, e]) => ({ id, label: e.label, note: e.note, hunks: e.hunks }));
  }

  /** Which plugin pushed a baseline, or undefined. */
  ownerOf(rel, baseline) {
    return this.#byPath.get(rel)?.get(baseline)?.plugin;
  }

  /** Every path with a diff, sorted, with its baselines' ids and labels. */
  list() {
    return [...this.#byPath]
      .filter(([rel]) => this.shows(rel))
      .map(([rel, baselines]) => ({ path: rel, baselines: [...baselines].map(([id, e]) => ({ id, label: e.label })) }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /**
   * What was pushed together, for the Changes block: one group per plugin,
   * baseline and label, with done true when that plugin takes "Done reviewing".
   */
  groups() {
    const byKey = new Map();
    for (const [rel, baselines] of this.#byPath) {
      if (!this.shows(rel)) continue;
      for (const [id, e] of baselines) {
        const key = JSON.stringify([e.plugin, id, e.label]);
        if (!byKey.has(key)) byKey.set(key, { plugin: e.plugin, baseline: id, label: e.label, done: this.#doneListeners.has(e.plugin), paths: [] });
        byKey.get(key).paths.push(rel);
      }
    }
    const groups = [...byKey.values()];
    for (const g of groups) g.paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return groups;
  }

  /** A plugin's listener for "Done reviewing" on its diffs. */
  setDone(plugin, listener) {
    this.#doneListeners.set(plugin, listener);
    this.#changed();
    return () => {
      if (this.#doneListeners.get(plugin) !== listener) return;
      this.#doneListeners.delete(plugin);
      this.#changed();
    };
  }

  /** Hand each plugin its own [{ path, baseline }]; resolves to how many went to a listener. */
  async done(items) {
    const byOwner = new Map(); // plugin --> baseline --> paths
    for (const { path: rel, baseline } of items) {
      const owner = this.ownerOf(rel, baseline);
      if (owner === undefined || !this.#doneListeners.has(owner)) continue;
      const mine = byOwner.get(owner) ?? new Map();
      byOwner.set(owner, mine);
      mine.set(baseline, [...(mine.get(baseline) ?? []), rel]);
    }
    let count = 0;
    for (const [owner, baselines] of byOwner) {
      for (const [baseline, paths] of baselines) {
        await this.#doneListeners.get(owner)({ baseline, paths });
        count += paths.length;
      }
    }
    return count;
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** listener(rel) when a file holding a diff changes on disk. */
  onFileChange(listener) {
    this.#fileListeners.add(listener);
    return () => this.#fileListeners.delete(listener);
  }

  close() {
    for (const entry of this.#dirs.values()) {
      clearTimeout(entry.timer);
      entry.watcher?.close();
    }
    this.#dirs.clear();
  }

  #changed() {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // one listener failing must not keep the others from hearing
      }
    }
  }

  async #watch(rel, abs) {
    const dir = path.dirname(abs);
    let entry = this.#dirs.get(dir);
    if (!entry) {
      entry = { watcher: null, timer: null, files: new Map() };
      try {
        entry.watcher = fs.watch(dir, () => this.#schedule(dir));
        entry.watcher.on('error', () => entry.watcher?.close());
      } catch {
        // no watch: the diff is still checked against the file whenever it is served
      }
      this.#dirs.set(dir, entry);
    }
    if (!entry.files.has(abs)) entry.files.set(abs, { rel, stamp: await stampOf(abs) });
  }

  #unwatch(rel) {
    for (const [dir, entry] of this.#dirs) {
      for (const [abs, file] of entry.files) if (file.rel === rel) entry.files.delete(abs);
      if (entry.files.size === 0) {
        clearTimeout(entry.timer);
        entry.watcher?.close();
        this.#dirs.delete(dir);
      }
    }
  }

  #schedule(dir) {
    const entry = this.#dirs.get(dir);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(async () => {
      for (const [abs, file] of entry.files) {
        const stamp = await stampOf(abs);
        if (stamp === file.stamp) continue;
        file.stamp = stamp;
        for (const listener of this.#fileListeners) {
          try {
            listener(file.rel);
          } catch {
            // as above
          }
        }
      }
    }, DEBOUNCE_MS);
    entry.timer.unref?.();
  }
}

async function stampOf(abs) {
  try {
    const stat = await fsp.stat(abs);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}
