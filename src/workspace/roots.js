import fs from 'node:fs/promises';
import path from 'node:path';

import { PathError, isContained, resolveRoot, safeResolve, toNative, toPosix } from './paths.js';

const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The folders Reviewdesk serves: the first root, whose paths have no prefix,
 * and the roots plugins add, whose paths start with their label. Every path
 * from the network is resolved here, against the root its first segment names.
 */
export class Roots {
  #mounts = new Map(); // label --> { label, abs, owner }
  #listeners = new Set();
  #fences = new Set();

  /** @param {string} root  the first root, already a realpath */
  constructor(root) {
    this.root = root;
  }

  /** Folders an added root may neither contain nor sit inside. */
  fence(...dirs) {
    for (const dir of dirs) this.#fences.add(dir);
  }

  /** The added roots, in the order they were added. */
  get mounts() {
    return [...this.#mounts.values()];
  }

  /** Serve `dir` as a root, under its own name unless `label` is given. Resolves to the label. */
  async add(dir, { label, owner = null } = {}) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('a root is an absolute folder path');
    const abs = await resolveRoot(dir).catch(() => null);
    if (abs === null || !(await fs.stat(abs)).isDirectory()) throw new Error(`${dir} is not a folder`);
    for (const m of this.#mounts.values()) if (m.abs === abs) return m.label;
    const taken = [this.root, ...this.mounts.map((m) => m.abs)];
    for (const other of taken) {
      if (isContained(path, other, abs) || isContained(path, abs, other)) throw new Error(`${dir} and a served folder contain each other`);
    }
    for (const fence of this.#fences) {
      const real = await fs.realpath(fence).catch(() => path.resolve(fence));
      if (isContained(path, real, abs) || isContained(path, abs, real)) throw new Error(`${dir} and ${fence} contain each other`);
    }

    const wanted = (label ?? path.basename(abs)).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 60) || 'root';
    let name = wanted;
    for (let n = 2; this.#mounts.has(name) || (await exists(path.join(this.root, name))); n++) name = `${wanted}-${n}`;
    if (!LABEL_RE.test(name)) throw new Error(`cannot name a root ${name}`);
    this.#mounts.set(name, { label: name, abs, owner });
    this.#changed();
    return name;
  }

  remove(label) {
    if (this.#mounts.delete(label)) this.#changed();
  }

  removeOwner(owner) {
    let isChanged = false;
    for (const [label, m] of this.#mounts) {
      if (m.owner !== owner) continue;
      this.#mounts.delete(label);
      isChanged = true;
    }
    if (isChanged) this.#changed();
  }

  /** The root a posix path falls under, and the path inside it. */
  split(relPosix) {
    const slash = relPosix.indexOf('/');
    const first = slash === -1 ? relPosix : relPosix.slice(0, slash);
    const mount = this.#mounts.get(first);
    if (!mount) return { base: this.root, rest: relPosix, label: null };
    return { base: mount.abs, rest: slash === -1 ? '' : relPosix.slice(slash + 1), label: mount.label };
  }

  /** safeResolve against the root the path names. */
  async resolve(relPosix) {
    if (typeof relPosix !== 'string') throw new PathError('path must be a string');
    const { base, rest } = this.split(relPosix);
    return safeResolve(base, rest);
  }

  /** The page's path for an absolute path inside some root. */
  relOf(abs) {
    for (const m of this.#mounts.values()) {
      if (isContained(path, m.abs, abs)) {
        const inner = toPosix(path.relative(m.abs, abs));
        return inner === '' ? m.label : `${m.label}/${inner}`;
      }
    }
    return toPosix(path.relative(this.root, abs));
  }

  /** The absolute path of a page path, joined without resolving; for paths the tree already vetted. */
  absOf(relPosix) {
    const { base, rest } = this.split(relPosix);
    return path.join(base, toNative(rest));
  }

  /** Which root an absolute path is in: the label, or null for the first root. */
  labelOf(abs) {
    for (const m of this.#mounts.values()) if (isContained(path, m.abs, abs)) return m.label;
    return null;
  }

  isMountRoot(abs) {
    return this.mounts.some((m) => m.abs === abs);
  }

  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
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
}

const exists = (p) => fs.lstat(p).then(() => true, () => false);
