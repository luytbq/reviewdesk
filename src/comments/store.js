import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { CommentFileError, formatCommentFile, parseCommentFile } from '../shared/comment-file.js';
import { safeResolve } from '../workspace/paths.js';
import { atomicWrite } from '../workspace/write.js';

const DIR = '.reviewdesk';
const FILE = `${DIR}/comments.md`;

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

  /** One change at a time. change returns undefined when there is nothing to write. */
  #update(change) {
    const run = async () => {
      const { abs, source } = await this.#read();
      const docs = source === null ? [] : parseCommentFile(source);
      const result = change(docs);
      if (result === undefined) return result;
      const text = formatCommentFile(docs);

      if (source === null) await this.#makeDir();
      if ((await this.#read()).source !== source) throw new CommentConflict();
      await atomicWrite(abs, text);
      return result;
    };
    const done = this.#queue.then(run);
    this.#queue = done.catch(() => {});
    return done;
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

  add(rel, { line, quote, text, version, author }) {
    return this.#update((docs) => {
      let doc = docs.find((d) => d.path === rel);
      if (!doc) docs.push((doc = { path: rel, comments: [] }));
      const taken = new Set(docs.flatMap((d) => d.comments.map((c) => c.id)));
      let id;
      do id = `c_${randomBytes(4).toString('hex')}`;
      while (taken.has(id));
      const comment = {
        id,
        location: `line ${line}`,
        author,
        time: stamp(new Date()),
        version: version.slice(0, 8),
        status: null,
        quote: clean(quote),
        text: clean(text),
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

  remove(id) {
    return this.#update((docs) => {
      for (const doc of docs) {
        const at = doc.comments.findIndex((c) => c.id === id);
        if (at !== -1) return doc.comments.splice(at, 1)[0];
      }
      return undefined;
    });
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
