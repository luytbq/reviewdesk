import { createHash, randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { CommentFileError, formatCommentFile, parseCommentFile } from '../shared/comment-file.js';
import { safeResolve } from '../workspace/paths.js';
import { atomicWrite } from '../workspace/write.js';

const DIR = '.reviewdesk';
const FILE = `${DIR}/comments.md`;
const SNAPSHOTS = `${DIR}/snapshots`;

export const OUTCOMES = new Set(['fixed', 'answered', 'declined']);

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

const clean = (text) => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').trim();

/** The comment file changed on disk between the read and the write of one change. */
export class CommentConflict extends Error {}

/** The comments of the served directory, all in .reviewdesk/comments.md. Nothing else writes that file. */
export class CommentStore {
  #root;
  #queue = Promise.resolve();
  #listeners = new Set();

  constructor(root) {
    this.#root = root;
  }

  async #read() {
    const abs = await safeResolve(this.#root, FILE);
    try {
      return { abs, source: await fsp.readFile(abs, 'utf8') };
    } catch (err) {
      if (err.code === 'ENOENT') return { abs, source: null };
      throw err;
    }
  }

  async #docs() {
    const { source } = await this.#read();
    return source === null ? [] : parseCommentFile(source);
  }

  /** Only a folder made here gets a .gitignore: in one that exists, its absence can be the user's choice. */
  async #makeDir() {
    const dir = path.join(this.#root, DIR);
    try {
      await fsp.mkdir(dir);
    } catch (err) {
      if (err.code === 'EEXIST') return;
      throw err;
    }
    await fsp.writeFile(path.join(dir, '.gitignore'), '*\n');
  }

  /**
   * One change at a time. change returns undefined when there is nothing to
   * write. quiet: the change tells no listener, being one the page that
   * caused it already shows.
   */
  #update(change, { quiet = false } = {}) {
    const run = async () => {
      const { abs, source } = await this.#read();
      const docs = source === null ? [] : parseCommentFile(source);
      const result = change(docs);
      if (result === undefined) return result;
      const text = formatCommentFile(docs);

      if (source === null) await this.#makeDir();
      if ((await this.#read()).source !== source) throw new CommentConflict();
      await atomicWrite(abs, text);
      for (const listener of quiet ? [] : this.#listeners) {
        try {
          listener();
        } catch {
          // a listener's failure is its own; the write has happened
        }
      }
      return result;
    };
    const done = this.#queue.then(run);
    this.#queue = done.catch(() => {});
    return done;
  }

  /** Called after every change this store writes. Returns the function that stops it. */
  onChange(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Every document with its comments. */
  async all() {
    return this.#docs();
  }

  /**
   * Keeps a document's content by its hash, once, so the passage a comment was
   * made on can be compared with what it became. Resolves to the 8 characters
   * a comment or reply records.
   */
  /**
   * content is the document's bytes, or { hash } for an image or a pdf: its
   * version is recorded and its bytes are not copied, since a comment on it is
   * on the whole file and nothing ever diffs it.
   */
  async snapshot(content) {
    if (typeof content?.hash === 'string') return content.hash.slice(0, 8);
    const hash = createHash('sha256').update(content).digest('hex');
    const abs = await safeResolve(this.#root, `${SNAPSHOTS}/${hash}`);
    try {
      await fsp.access(abs);
    } catch {
      await this.#makeDir();
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await atomicWrite(abs, content);
    }
    return hash.slice(0, 8);
  }

  /** The content kept under a version's 8 characters, or null. */
  async readSnapshot(version) {
    if (!/^[0-9a-f]{8}$/.test(version ?? '')) return null;
    const dir = await safeResolve(this.#root, SNAPSHOTS);
    const name = (await fsp.readdir(dir).catch(() => [])).find((n) => n.startsWith(version));
    return name ? fsp.readFile(path.join(dir, name), 'utf8').catch(() => null) : null;
  }

  /** Drops every snapshot no comment or reply names any more. */
  async #collect() {
    const docs = await this.#docs().catch(() => null);
    if (docs === null) return;
    const used = new Set();
    for (const c of docs.flatMap((d) => d.comments)) {
      if (c.version) used.add(c.version);
      for (const reply of c.replies) used.add(reply.version);
    }
    const dir = await safeResolve(this.#root, SNAPSHOTS).catch(() => null);
    if (dir === null) return;
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (!used.has(name.slice(0, 8))) await fsp.rm(path.join(dir, name), { force: true }).catch(() => {});
    }
  }

  async list(rel) {
    return (await this.#docs()).filter((d) => d.path === rel).flatMap((d) => d.comments);
  }

  /** Path to number of comments. An unreadable file counts as none here; opening a document reports it. */
  async counts() {
    const counts = new Map();
    const docs = await this.#docs().catch(() => []);
    for (const { path: rel, comments } of docs) counts.set(rel, (counts.get(rel) ?? 0) + comments.length);
    return counts;
  }

  /** `content` is the document as commented on; it is kept as a snapshot. */
  /** removed: the quote is lines a diff removed, standing before the location's line. */
  async add(rel, { location, quote, text, content, author, removed = false }) {
    const version = await this.snapshot(content);
    return this.#update((docs) => {
      let doc = docs.find((d) => d.path === rel);
      if (!doc) docs.push((doc = { path: rel, comments: [] }));
      const taken = new Set(docs.flatMap((d) => d.comments.map((c) => c.id)));
      let id;
      do id = `c_${randomBytes(4).toString('hex')}`;
      while (taken.has(id));
      const comment = {
        id,
        location,
        author,
        time: stamp(new Date()),
        version,
        removed: removed === true,
        status: null,
        quote: clean(quote),
        text: clean(text),
        replies: [],
      };
      doc.comments.push(comment);
      return comment;
    });
  }

  /** The comment as edited, or undefined when it is gone. */
  edit(id, text) {
    return this.#update((docs) => {
      const comment = docs.flatMap((d) => d.comments).find((c) => c.id === id);
      if (comment) comment.text = clean(text);
      return comment;
    });
  }

  /** Deleting and closing both take the comment out of the file. */
  async remove(id) {
    const removed = await this.#update((docs) => {
      for (const doc of docs) {
        const at = doc.comments.findIndex((c) => c.id === id);
        if (at !== -1) return doc.comments.splice(at, 1)[0];
      }
      return undefined;
    });
    if (removed) await this.#collect();
    return removed;
  }

  /** The comment by id and the path of its document, or null. */
  async find(id) {
    for (const doc of await this.#docs()) {
      const comment = doc.comments.find((c) => c.id === id);
      if (comment) return { path: doc.path, comment };
    }
    return null;
  }

  #change(id, apply) {
    return this.#update((docs) => {
      const comment = docs.flatMap((d) => d.comments).find((c) => c.id === id);
      if (comment) apply(comment);
      return comment;
    });
  }

  /**
   * Handled: an outcome and the handler's note, stamped with who handled it
   * and the document as it stood then. undefined when the comment is gone.
   */
  async resolve(id, { outcome, note, handler, content }) {
    if (!OUTCOMES.has(outcome)) throw new TypeError(`outcome must be one of ${[...OUTCOMES].join(', ')}`);
    const version = await this.snapshot(content);
    return this.#change(id, (c) => {
      c.status = outcome;
      c.replies.push({ author: handler, time: stamp(new Date()), version, text: clean(note ?? '') });
    });
  }

  /** The user disagrees: open again, the history kept and the reason added to it. */
  async reopen(id, { note, content }) {
    const version = await this.snapshot(content);
    return this.#change(id, (c) => {
      c.status = null;
      // Said even without a reason, so whoever reads the file sees why it is open again.
      c.replies.push({ author: 'user', time: stamp(new Date()), version, text: clean(note ?? '') || 'Reopened' });
    });
  }

  /**
   * The line hint follows the passage, so the next search starts where it now
   * is. Made while a document is served, so it is quiet.
   */
  relocate(id, location) {
    return this.#update((docs) => {
      const comment = docs.flatMap((d) => d.comments).find((c) => c.id === id);
      if (!comment || comment.location === location) return undefined;
      comment.location = location;
      return comment;
    }, { quiet: true });
  }

  /** The comments follow a document that Reviewdesk itself renames or moves. */
  renameDocument(from, to) {
    return this.#update((docs) => {
      const moved = docs.filter((d) => d.path === from);
      if (moved.length === 0) return undefined;
      for (const doc of moved) doc.path = to;
      return true;
    });
  }
}
