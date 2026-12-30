import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAuth, createTokenAuth } from './auth.js';
import { anchorLine } from '../comments/anchor.js';
import { followLine, passageChange } from '../comments/change.js';
import { CommentConflict, CommentStore, OUTCOMES } from '../comments/store.js';
import { CommentFileError } from '../shared/comment-file.js';
import { marksOf } from '../shared/unified-diff.js';
import { DiffStore } from '../diffs/store.js';
import { PathError, isContained, safeResolve, toNative, toPosix } from '../workspace/paths.js';
import { configDir } from '../plugins/config.js';
import { ROUTE_BODY_LIMIT } from '../plugins/loader.js';
import { isSecretName } from '../workspace/secrets.js';
import { FileTypeRegistry } from '../documents/registry.js';
import { searchContents } from '../workspace/search.js';
import { clearTreeCache, getTree } from '../workspace/tree.js';
import { Watcher } from '../workspace/watcher.js';
import { Roots } from '../workspace/roots.js';
import { applyEol, atomicWrite, detectEol, fileVersion, streamVersion, versionOf } from '../workspace/write.js';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');

// Named appVersion, not version: version is the content hash a save locks against.
export const APP_VERSION = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'),
).version;

const MAX_LOGIN_BYTES = 4096;
const MAX_COMMENT_BYTES = 64 * 1024;
const COMMENT_ROUTE_RE = /^\/api\/comments\/(c_[0-9a-f]{4,16})(?:\/(resolve|accept|reopen|change))?$/;
const COMMENT_ACTIONS = new Set(['resolve', 'accept', 'reopen']);
const WHOLE_FILE = 'whole file';
const PASSAGE_GONE = 'That passage has changed on disk since. Copy your comment, close this, and select it again.';

/** The document a comment is on cannot be read, so its state cannot be recorded against it. */
class CommentGone extends Error {}
const UNCLAIMED = 'No plugin opens this file type';

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.bmp']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};
const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

const PLUGIN_ROUTE_RE = /^\/api\/plugin\/([a-z][a-z0-9-]{0,31})\/([a-z0-9-]{1,32})$/;
const PLUGIN_FILE_RE = /^\/plugin\/([a-z][a-z0-9-]{0,31})\/(.+)$/;
// .mjs is not in MIME, and a module script refuses anything but a JavaScript type.
const pluginFileType = (file) => (/\.m?js$/i.test(file) ? {} : { 'Content-Type': mimeFor(file) });

/**
 * Rendered markdown keeps its raw html (plugins/markdown), so a document can carry
 * <script>, onerror= or a javascript: link, and the page runs it with every
 * right the page has: saving, deleting, shutting the server down. The policy
 * is what stops that, not a sanitiser, so real documents keep rendering.
 *
 * script-src names the app's own script folder, not 'self'. 'self' trusts
 * every url on the origin, /files included, and an iframe srcdoc in a document
 * inherits the page's policy while frame-src does not stop it: under 'self' it
 * could load a .js out of the served directory and run it here. The page's
 * inline scripts are listed by hash, computed from the bytes on disk, so
 * editing one cannot leave the policy stale. login.html cannot move its
 * scripts into /static: it is served in place of every page to a reader
 * without a session, and /static sits behind the sign-in.
 *
 * frame-src and object-src are 'none' so a document cannot pull an svg or a
 * page from /files into a frame, where its scripts would run on this origin.
 * frame-ancestors 'none' keeps another site from framing the app and steering
 * the reader's clicks.
 */
function inlineScriptHashes(file) {
  const html = fs.readFileSync(path.join(WEB_DIR, file), 'utf8');
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, body]) => `'sha256-${crypto.createHash('sha256').update(body, 'utf8').digest('base64')}'`,
  );
}

const PAGE_SCRIPT_HASHES = { 'index.html': inlineScriptHashes('index.html'), 'login.html': inlineScriptHashes('login.html') };

/**
 * The origin in the source list comes from the request's Host, which
 * hostAllowed has vetted by then. A source with the http scheme also matches
 * https, so a page behind a TLS-terminating proxy still loads its scripts.
 */
function pageCsp(file, req, mount, withPlugins = false) {
  // Plugin clients are served from their own folder under /plugin/, never from
  // the documents, so trusting that path does not trust anything a document brings.
  const scripts = `http://${req.headers.host}${mount}/static/${withPlugins ? ` http://${req.headers.host}${mount}/plugin/` : ''}`;
  return [
    "default-src 'self'",
    `script-src ${scripts} ${PAGE_SCRIPT_HASHES[file].join(' ')}`.trim(),
    // mermaid writes <style> into every diagram it draws.
    "style-src 'self' 'unsafe-inline'",
    // Documents link remote images; refusing them would break real documents.
    "img-src 'self' data: http: https:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}


/** Served under /files, these render inline; anything else is a download. */
const INLINE_EXT = new Set([...IMAGE_EXT, '.pdf', '.txt']);

/**
 * Headers for a file out of the served directory. Opened on its own, an svg or
 * an html page would run its scripts on this origin and reach every endpoint,
 * so it gets a sandbox: an opaque origin with no scripts. PDF is the exception,
 * because Chrome refuses to show a pdf under a sandbox, and the viewer runs a
 * pdf's scripts apart from the page anyway.
 */
function assetHeaders(file) {
  const ext = path.extname(file).toLowerCase();
  const headers = ext === '.pdf' ? {} : { 'Content-Security-Policy': 'sandbox' };
  if (!INLINE_EXT.has(ext)) {
    // A download never needs its real type, and with nosniff a script or a
    // stylesheet tag refuses octet-stream, so a .js or .css under /files can
    // never be pulled into a page as code.
    headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
  }
  return headers;
}

const sendJson = (res, code, body) => {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
};

const sendText = (res, code, message) => {
  res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(message);
};

const PREFIX_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;

/**
 * A mount point, not a path. It is only ever compared against a request's
 * pathname and printed; nothing joins it onto anything on disk, which is why it
 * lives here and not in paths.js. Normalised to a leading slash and no trailing
 * one, the shape the router strips with.
 *
 * Restricted to unreserved url characters, so it needs no escaping wherever it
 * is compared, printed, or put in a Location header. An all-dots segment is
 * refused: harmless, since the prefix never reaches the filesystem, but a mount
 * point that reads like a traversal is only ever a confusion.
 */
export function normalizePrefix(raw) {
  const segments = String(raw ?? '').split('/').filter((s) => s !== '');
  for (const segment of segments) {
    if (/^\.+$/.test(segment)) throw new Error(`Invalid --prefix segment: ${segment}`);
    if (!PREFIX_SEGMENT_RE.test(segment)) {
      throw new Error(`Invalid --prefix segment: ${segment} (use letters, digits, . _ ~ -)`);
    }
  }
  return segments.length === 0 ? '' : `/${segments.join('/')}`;
}

/**
 * Bind to loopback and this is still reachable: a page you visit can point its
 * own hostname at 127.0.0.1 (DNS rebinding) and the browser will treat the
 * response as same-origin. Checking Host is what actually closes that.
 */
function hostAllowed(host, allowHosts) {
  if (!host) return false;
  if (LOOPBACK_HOST_RE.test(host)) return true;
  const bare = host.replace(/:\d+$/, '').toLowerCase();
  return allowHosts.some((h) => h.toLowerCase() === bare || h.toLowerCase() === host.toLowerCase());
}

/**
 * The Host check above does not stop this, and a write endpoint is where that
 * starts to matter. Any page on the web can POST to http://localhost:4321 with
 * a perfectly legitimate Host header; CORS stops it reading the response, but
 * the write still happens. That is plain CSRF, and Origin is what closes it.
 *
 * Host has already been vetted by the time we get here, so deriving the origin
 * we expect from it is safe, and it stays correct under --allow-host for free.
 *
 * A missing Origin is a refusal, not a pass. Browsers always send one on a
 * write; a tool that does not is a tool that can set the header.
 */
const originAllowed = (req) => req.headers.origin === `http://${req.headers.host}`;

const isJson = (req) =>
  (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json';

class BodyTooLarge extends Error {}

/** Buffer the request body, refusing to grow past `limit` bytes. */
async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function serveStatic(res, absFile, status = 200, headers = {}) {
  let stat;
  try {
    stat = await fsp.stat(absFile);
  } catch {
    return sendText(res, 404, 'Not found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not found');

  res.writeHead(status, {
    'Content-Type': mimeFor(absFile),
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
    ...headers,
  });
  fs.createReadStream(absFile).pipe(res);
}

export function createApp({
  root,
  serveAll = false,
  serveSecrets = false,
  allowHosts = [],
  readOnly = false,
  prefix = '',
  password = null,
  // The access token of a server without a password: see createTokenAuth.
  token = null,
  title = null,
  latestVersion = () => null,
  // The process belongs to whoever called createApp, so stopping it is theirs too.
  onShutdown = null,
  // A PluginHost from loadPlugins: plugins activate before the server exists.
  plugins = null,
  // Never read or written over HTTP, even under a root that holds them.
  blockedDirs = [configDir()],
}) {
  // The shipped file type plugins do not count: they serve no file and no route.
  const hasPlugins = plugins !== null && plugins.plugins.length > 0;
  // Without a PluginHost nothing claims a file, and the explorer is empty.
  const fileTypes = plugins?.fileTypes ?? new FileTypeRegistry();
  fileTypes.blockSecrets = !serveSecrets;
  // A change reported to the page makes it refresh the explorer, which marks the
  // files holding comments; inside the cached second it would get the old answer.
  const watcher = new Watcher({ onChange: clearTreeCache });
  const mount = normalizePrefix(prefix);
  // The plugins' store when there are plugins: one queue for every writer of the comment file.
  const comments = plugins?.comments ?? new CommentStore(root);
  const roots = plugins?.roots ?? new Roots(root);
  roots.fence(...blockedDirs);
  // Every page's event stream: a comment handled by Claude through a plugin
  // changes no document, so no watcher would tell the page.
  const streams = new Set();
  const stopComments = comments.onChange(() => {
    clearTreeCache();
    for (const res of streams) res.write(`data: ${JSON.stringify({ type: 'comments-changed' })}\n\n`);
  });
  // Diffs are pushed by plugins; without any, the store stays empty.
  const diffs = plugins?.diffs ?? new DiffStore({ resolve: () => Promise.reject(new Error('no plugins')) });
  const stopDiffs = diffs.onChange(() => {
    for (const res of streams) res.write(`data: ${JSON.stringify({ type: 'diffs-changed' })}\n\n`);
  });
  const stopRoots = roots.onChange(() => {
    clearTreeCache();
    for (const res of streams) res.write(`data: ${JSON.stringify({ type: 'tree-changed' })}\n\n`);
  });
  /** The open document's diffs, each checked against the text being served. */
  const diffsOf = (rel, text) =>
    diffs.of(rel).map(({ id, label, note, hunks }) => ({ id, label, note, ...marksOf(hunks, text) }));
  const relOf = (abs) => roots.relOf(abs);

  // The configuration directory holds the plugin list: a page that could write
  // it would choose the code reviewdesk runs next time. Checked on both the
  // spelling given and the realpath, since the folder may not exist yet, and
  // without case where the filesystem usually ignores it.
  const foldCase = process.platform === 'darwin' || process.platform === 'win32';
  const norm = (p) => (foldCase ? p.toLowerCase() : p);
  async function guardPath(relPosix) {
    const abs = await roots.resolve(relPosix);
    for (const dir of blockedDirs) {
      const real = await fsp.realpath(dir).catch(() => dir);
      for (const d of new Set([path.resolve(dir), real])) {
        if (isContained(path, norm(d), norm(abs))) throw new PathError('path is in the configuration directory');
      }
    }
    // The name asked for and the file a link lands on: notes.md linked to .env is still .env.
    if (!serveSecrets && (isSecretName(path.posix.basename(relPosix)) || isSecretName(path.basename(abs)))) {
      throw new PathError('secret file; restart with --serve-secrets to allow it');
    }
    return abs;
  }
  const auth = password === null || password === undefined ? null : createAuth({ password, mount });
  const tokenAuth = auth || token === null || token === undefined ? null : createTokenAuth({ token, mount });

  /** "Done reviewing": each plugin takes its own diffs down. No file is touched, but it wears a write's locks. */
  async function handleDiffsDone(req, res) {
    if (readOnly) return sendText(res, 403, 'Read-only.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');
    let body;
    try {
      body = JSON.parse(await readBody(req, 256 * 1024));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'Body too large');
      return req.resume();
    }
    const items = Array.isArray(body?.items) ? body.items.filter((i) => typeof i?.path === 'string' && typeof i?.baseline === 'string') : null;
    if (!items) return sendText(res, 400, 'Expected { items: [{ path, baseline }] }');
    sendJson(res, 200, { hidden: await diffs.done(items) });
  }

  async function handleTree(req, res) {
    const { json, etag } = await getTree(root, fileTypes, () => comments.counts(), roots.mounts);
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(json),
      ETag: etag,
      'Cache-Control': 'no-cache',
    });
    res.end(json);
  }

  /** Content search over the files the tree shows. A read, so no Origin lock. */
  async function handleSearch(res, query) {
    sendJson(res, 200, await searchContents(root, query, fileTypes, roots));
  }

  async function handleFile(res, relPosix) {
    // Containment first, always. Anything that reasons about the path before
    // vetting it is a rule the guard has to be reached through.
    const abs = await guardPath(relPosix);
    const type = fileTypes.match(relPosix);
    if (!type) return sendText(res, 400, UNCLAIMED);

    let stat;
    try {
      stat = await fsp.stat(abs);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    if (!stat.isFile()) return sendText(res, 404, 'Not found');

    // The page shows an image or a pdf from /files itself, so its size is no
    // concern here and its bytes are never read for the renderer.
    if (type.binary) {
      const { html, headings, title } = await fileTypes.render(type, { path: relPosix, text: null, size: stat.size });
      return sendJson(res, 200, {
        path: relPosix,
        html,
        headings,
        title,
        hasMermaid: false,
        type: type.id,
        editable: false,
        ...(await storedComments(relOf(abs), null, type)),
        mtime: stat.mtimeMs,
        version: await streamVersion(abs),
      });
    }
    if (stat.size > type.maxBytes) return sendText(res, 413, 'File too large');

    // The version is of the bytes rendered here: the line numbers in the html are
    // only good against a source with the same one.
    const buf = await fsp.readFile(abs);
    const { html, headings, title, hasMermaid } = await fileTypes.render(type, { path: relPosix, text: buf.toString('utf8') });
    sendJson(res, 200, {
      path: relPosix,
      html,
      headings,
      title,
      hasMermaid,
      type: type.id,
      editable: type.editable,
      ...(await storedComments(relOf(abs), buf.toString('utf8'), type)),
      diffs: diffsOf(relPosix, buf.toString('utf8')),
      mtime: stat.mtimeMs,
      version: versionOf(buf),
    });
  }

  /**
   * The document's comments, each line hint moved to where its quote now
   * stands in `text` and written back, unless the server is read-only.
   */
  async function storedComments(rel, text, type) {
    try {
      const list = await comments.list(rel);
      for (const comment of list) {
        if (comment.location === WHOLE_FILE || text === null) {
          comment.line = null;
          continue;
        }
        // line is the source line the page starts its own search from.
        const hint = fileTypes.lineOf(type, text, comment.location);
        if (comment.removed) {
          comment.line = (await followedLine(text, comment, hint)) ?? hint;
          continue;
        }
        const line = anchorLine(text, { hint, quote: comment.quote });
        comment.line = line ?? (await lostLine(type, text, comment)) ?? hint;
        if (line === null) continue;
        const location = fileTypes.locationOf(type, text, line);
        if (comment.location === location) continue;
        comment.location = location;
        if (!readOnly) await comments.relocate(comment.id, location).catch(() => {});
      }
      for (const comment of list) {
        if (comment.status !== 'fixed') continue;
        if (comment.location === WHOLE_FILE) {
          comment.unchanged = comment.version === comment.replies.at(-1)?.version;
          continue;
        }
        const before = await comments.readSnapshot(comment.version);
        const after = await comments.readSnapshot(comment.replies.at(-1)?.version);
        if (before !== null && after !== null) comment.unchanged = passageChange(before, after, passageOf(type, before, comment)).unchanged;
      }
      return { comments: list };
    } catch (err) {
      // The document itself is fine, so it still opens.
      return { comments: [], commentsError: commentProblem(err) };
    }
  }

  /**
   * Where a comment's passage stands in `before`, the snapshot it was made
   * against. The location follows the document as it changes, so in the
   * snapshot it is only a hint and the quote has to be looked for.
   */
  function passageOf(type, before, comment) {
    const hint = type ? fileTypes.lineOf(type, before, comment.location) : null;
    return { line: anchorLine(before, { hint: hint ?? 1, quote: comment.quote }) ?? hint, quote: comment.quote };
  }

  /**
   * The line now standing where a passage that is gone used to be, or null
   * without its snapshot. The location cannot say: it stopped following the
   * document when the quote was last found, and lines have moved since.
   */
  async function lostLine(type, text, comment) {
    const before = await comments.readSnapshot(comment.version);
    if (before === null) return null;
    const { line } = passageOf(type, before, comment);
    return line === null ? null : followLine(before, text, line);
  }

  /** Where the line a comment on removed lines stood before has gone since, or null without its snapshot. */
  async function followedLine(text, comment, hint) {
    const before = await comments.readSnapshot(comment.version);
    return before === null || hint === null ? null : followLine(before, text, hint);
  }

  function commentProblem(err) {
    if (err instanceof CommentFileError) return `.reviewdesk/comments.md is broken and was left alone: ${err.message}`;
    if (err instanceof PathError) return '.reviewdesk points outside this directory';
    if (err instanceof CommentConflict) return 'The comments changed on disk just now. Try again.';
    if (err.code === 'EACCES' || err.code === 'EPERM') return 'No permission on .reviewdesk/comments.md';
    throw err;
  }

  /**
   * Every change to a stored comment, under the same locks as a write and in
   * the same order. The author or handler is the channel the request came
   * through, never something the body claims: this route is the page, so it is
   * the user. action: null to add, 'edit', 'delete', 'resolve', 'accept', 'reopen'.
   */
  async function handleComment(req, res, id, action) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to comment.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    let body = {};
    if (req.method !== 'DELETE') {
      try {
        body = JSON.parse((await readBody(req, MAX_COMMENT_BYTES)) || '{}');
      } catch (err) {
        if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
        sendText(res, 413, 'Comment too large');
        return req.resume();
      }
      if (body === null || typeof body !== 'object') return sendText(res, 400, 'Bad request');
    }
    const hasText = typeof body.text === 'string' && body.text.trim() !== '';
    const note = body.note === undefined ? '' : body.note;
    if (typeof note !== 'string') return sendText(res, 400, 'Expected the note as a string');

    let change;
    if (action === null && body.whole === true) {
      const { path: rel } = body;
      if (!hasText || typeof rel !== 'string') return sendText(res, 400, 'Expected { path, whole: true, text }');
      const abs = await guardPath(rel);
      if (!fileTypes.match(rel)) return sendText(res, 400, UNCLAIMED);
      const content = await documentContent(rel);
      if (content === null) return sendText(res, 404, 'Not found');
      change = () => comments.add(relOf(abs), { location: WHOLE_FILE, quote: '', text: body.text, content, author: 'user' });
    } else if (action === null) {
      const { path: rel, line, quote, version } = body;
      if (!hasText || typeof rel !== 'string' || typeof quote !== 'string' || typeof version !== 'string' || !Number.isInteger(line) || line < 1) {
        return sendText(res, 400, 'Expected { path, line, quote, version, text }');
      }
      const abs = await guardPath(rel);
      const type = fileTypes.match(rel);
      if (!type) return sendText(res, 400, UNCLAIMED);
      if (type.comments === 'file') return sendText(res, 400, 'This file type takes remarks on the whole file only');
      const content = await fsp.readFile(abs).catch(() => null);
      if (content === null) return sendText(res, 404, 'Not found');
      // The page knows the block; the line the quote itself starts on is what
      // finds it again. A document that changed since the page rendered it is
      // fine as long as the quote is still in it.
      const text = content.toString('utf8');
      // Removed lines are not in the file, so only the line after them, on the
      // version the page drew, says where they stood.
      const removed = body.removed === true;
      const exact = removed ? null : anchorLine(text, { hint: line, quote });
      if (exact === null && versionOf(content) !== version) {
        return sendJson(res, 409, { error: 'conflict', message: PASSAGE_GONE });
      }
      const location = fileTypes.locationOf(fileTypes.match(rel), text, exact ?? line);
      change = () => comments.add(relOf(abs), { location, quote, text: body.text, content, author: 'user', removed });
    } else if (action === 'edit') {
      if (!hasText) return sendText(res, 400, 'Expected a text');
      change = () => comments.edit(id, body.text);
    } else if (action === 'delete' || action === 'accept') {
      change = () => comments.remove(id);
    } else {
      if (action === 'resolve' && !OUTCOMES.has(body.outcome)) return sendText(res, 400, `Expected an outcome: ${[...OUTCOMES].join(', ')}`);
      change = async () => {
        const found = await comments.find(id);
        if (!found) return undefined;
        const content = await documentContent(found.path);
        if (content === null) throw new CommentGone();
        return action === 'resolve'
          ? comments.resolve(id, { outcome: body.outcome, note, handler: 'user', content })
          : comments.reopen(id, { note, content });
      };
    }

    let comment;
    try {
      comment = await change();
    } catch (err) {
      if (err instanceof CommentGone) return sendText(res, 409, 'The document this comment is on is gone');
      return sendJson(res, 409, { error: 'comments', message: commentProblem(err) });
    }
    if (!comment) return sendText(res, 404, 'No such comment');
    clearTreeCache();
    sendJson(res, action === null ? 201 : 200, comment);
  }

  /**
   * A document's bytes as they are now, or null when it cannot be read; for an
   * image or a pdf only its hash, which is all a comment on it records.
   */
  async function documentContent(rel) {
    try {
      const abs = await guardPath(rel);
      return fileTypes.match(rel)?.binary ? { hash: await streamVersion(abs) } : await fsp.readFile(abs);
    } catch {
      return null;
    }
  }

  /**
   * What became of the passage a comment is on: the lines of the snapshot it
   * was made against and of the one its last reply recorded (or the document
   * now), each hunk that touches the comment's lines with a few around it.
   * unchanged says no line of the passage itself changed.
   */
  async function handleCommentChange(res, id) {
    let found;
    try {
      found = await comments.find(id);
    } catch (err) {
      return sendJson(res, 409, { error: 'comments', message: commentProblem(err) });
    }
    if (!found) return sendText(res, 404, 'No such comment');
    await guardPath(found.path);
    const { comment } = found;
    // A remark on the whole file has no passage: the versions say whether the file changed.
    if (comment.location === WHOLE_FILE) {
      const last = comment.replies.at(-1)?.version;
      return sendJson(res, 200, { available: last !== undefined, hunks: [], unchanged: comment.version === last, whole: true });
    }
    const before = await comments.readSnapshot(comment.version);
    const last = comment.replies.at(-1);
    const after = last ? await comments.readSnapshot(last.version) : (await documentContent(found.path))?.toString('utf8') ?? null;
    if (before === null || after === null) return sendJson(res, 200, { available: false });
    sendJson(res, 200, { available: true, ...passageChange(before, after, passageOf(fileTypes.match(found.path), before, comment)) });
  }

  /** The document exactly as it sits on disk: frontmatter, HTML comments, all of it. */
  async function handleRaw(res, relPosix) {
    const abs = await guardPath(relPosix);
    const type = fileTypes.match(relPosix);
    if (!type) return sendText(res, 400, UNCLAIMED);
    if (type.binary) return sendText(res, 400, 'This file has no text to edit');

    let buf;
    try {
      buf = await fsp.readFile(abs);
    } catch {
      return sendText(res, 404, 'Not found');
    }
    if (buf.length > type.maxBytes) return sendText(res, 413, 'File too large');

    // Hash the same bytes we are about to hand out, rather than re-reading: the
    // source and the version the editor saves against must describe one file.
    const source = buf.toString('utf8');
    sendJson(res, 200, { path: relPosix, source, version: versionOf(buf), eol: detectEol(source) });
  }

  /**
   * Save a document. The order of the checks below is the point of the function.
   *
   * Origin and content type are settled before the path is even looked at, and
   * the path is resolved before anything asks what kind of file it names, which
   * is the same rule the read side follows: containment is not something other
   * rules get to be reached through.
   */
  async function handleWrite(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await guardPath(relPosix);
    const type = fileTypes.match(relPosix);
    if (!type) return sendText(res, 400, UNCLAIMED);
    if (!type.editable) return sendText(res, 403, 'This file type is read-only');

    let body;
    try {
      body = JSON.parse(await readBody(req, type.maxBytes));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'File too large');
      return req.resume(); // drain what is still coming, so the refusal gets out cleanly
    }

    const { source, version, eol } = body ?? {};
    if (typeof source !== 'string' || typeof version !== 'string') {
      return sendText(res, 400, 'Expected { source, version, eol }');
    }
    if (eol !== 'lf' && eol !== 'crlf') return sendText(res, 400, 'eol must be "lf" or "crlf"');

    // Optimistic lock. A file that has gone missing has no version either, so
    // "deleted under the editor" lands here too rather than being recreated.
    const current = await fileVersion(abs);
    if (current !== version) {
      return sendJson(res, 409, { error: current === null ? 'missing' : 'conflict', version: current });
    }

    const text = applyEol(source, eol);
    try {
      await atomicWrite(abs, text);
    } catch (err) {
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write this file');
      throw err;
    }

    clearTreeCache(); // a save can add or resolve a comment, and the explorer marks those
    sendJson(res, 200, { path: relPosix, version: versionOf(Buffer.from(text, 'utf8')) });
  }

  /**
   * Create an empty document. Its own endpoint, because PUT deliberately refuses
   * to bring files into existence: a save that raced a deletion must land as a
   * 409, never as a quiet resurrection. Creation is asked for by name instead.
   *
   * Same locks as handleWrite, same order: read-only, Origin, content type, and
   * only then the path.
   */
  async function handleCreate(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await guardPath(relPosix);
    if (!fileTypes.match(relPosix)) return sendText(res, 400, UNCLAIMED);

    try {
      await readBody(req, 4096); // the body carries nothing yet; drain it anyway
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    try {
      // 'wx' makes existence and creation one syscall, so two racing creates
      // cannot both win: the second gets EEXIST rather than a truncated file.
      await fsp.writeFile(abs, '', { flag: 'wx' });
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write here');
      throw err;
    }

    clearTreeCache(); // the explorer refreshes right after; it must not see the old second
    sendJson(res, 201, { path: relPosix, version: versionOf(Buffer.alloc(0)) });
  }

  /**
   * The shared body of rename and move: both are an fs.rename carrying the same
   * optimistic version lock a save uses, and both must refuse to clobber a file
   * that is not the source under another spelling. The two differ only in how the
   * destination is built (rename keeps the directory, move changes it), so that is
   * the caller's job and this is everything after it.
   *
   * "The target exists" must not block a case-only rename. On APFS and NTFS,
   * stat(README.md) and stat(readme.md) answer for the same file, so the check
   * compares identity, not presence: the same dev+ino is the source itself under
   * its other spelling, and the rename may proceed. On ext4 those are two real
   * files and the 409 stands. bigint, because Windows file ids do not fit safely
   * in a double.
   */
  async function relocate(res, absFrom, absTo, version) {
    const current = await fileVersion(absFrom);
    if (current !== version) {
      return sendJson(res, 409, { error: current === null ? 'missing' : 'conflict', version: current });
    }

    let fromStat;
    try {
      fromStat = await fsp.stat(absFrom, { bigint: true });
    } catch {
      return sendJson(res, 409, { error: 'missing', version: null });
    }
    const toStat = await fsp.stat(absTo, { bigint: true }).catch(() => null);
    if (toStat && !(toStat.dev === fromStat.dev && toStat.ino === fromStat.ino)) {
      return sendJson(res, 409, { error: 'exists' });
    }

    try {
      await fsp.rename(absFrom, absTo);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot move this file');
      throw err;
    }

    // The rename has happened, so comments that cannot follow must not fail it.
    await comments.renameDocument(relOf(absFrom), relOf(absTo)).catch((err) => {
      console.error(`comments did not follow ${relOf(absFrom)}: ${err.message}`);
    });
    clearTreeCache();
    sendJson(res, 200, { path: relOf(absTo), version: current });
  }

  /** Read, guard, and validate a { from, to, version } move/rename body. */
  async function readRelocateBody(req, res) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.'), null;
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin'), null;
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json'), null;

    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request'), null;
      sendText(res, 413, 'Body too large');
      req.resume();
      return null;
    }

    const { from, to, version } = body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string' || typeof version !== 'string') {
      return sendText(res, 400, 'Expected { from, to, version }'), null;
    }
    return { from, to, version };
  }

  /**
   * Rename a document, within its own directory. Both names pass safeResolve and
   * the file type check, and the version is the same optimistic lock a save uses,
   * so a rename cannot land on a file that changed since the reader looked at it.
   */
  async function handleRename(req, res) {
    const body = await readRelocateBody(req, res);
    if (!body) return;
    const { from, to, version } = body;

    // Containment before anything reasons about either name, as always.
    const absFrom = await guardPath(from);
    const vettedTo = await guardPath(to);
    if (!fileTypes.match(from) || !fileTypes.match(to)) return sendText(res, 400, UNCLAIMED);
    if (path.dirname(absFrom) !== path.dirname(vettedTo)) {
      return sendText(res, 400, 'Rename stays within its directory');
    }

    // vettedTo proved the destination is contained, but it cannot be the name we
    // write: safeResolve realpaths, and on a case-insensitive filesystem the
    // realpath of "Readme.md" is the on-disk "README.md", which would quietly
    // turn a case-only rename into a no-op. The destination is rebuilt from the
    // literal final segment instead, joined onto the vetted source directory,
    // and the dirname comparison below pins it to that directory even if the
    // segment smuggled a separator this platform understands and POSIX does not.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(absFrom), toName);
    if (path.dirname(absTo) !== path.dirname(absFrom) || path.basename(absTo) !== toName) {
      return sendText(res, 403, 'Forbidden');
    }

    return relocate(res, absFrom, absTo, version);
  }

  /**
   * Move a document into another directory, keeping its name. It is a rename that
   * crosses directories, so it is its own endpoint: /api/rename deliberately
   * refuses to leave a file's directory, and that refusal is pinned. The
   * destination directory must already exist; relocate turns a rename onto a
   * missing directory into a 404.
   */
  async function handleMove(req, res) {
    const body = await readRelocateBody(req, res);
    if (!body) return;
    const { from, to, version } = body;

    const absFrom = await guardPath(from);
    const vettedTo = await guardPath(to);
    if (!fileTypes.match(from) || !fileTypes.match(to)) return sendText(res, 400, UNCLAIMED);

    // Same realpath caution as rename: rebuild the destination from the literal
    // final segment joined onto the vetted destination directory, then pin the
    // basename so a smuggled separator cannot redirect the write.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(vettedTo), toName);
    if (path.basename(absTo) !== toName) return sendText(res, 403, 'Forbidden');
    if (roots.labelOf(absFrom) !== roots.labelOf(absTo)) return sendText(res, 400, 'Move stays within its root');

    return relocate(res, absFrom, absTo, version);
  }

  /**
   * Delete a document. Files only; the tree offers this on a file row alone.
   *
   * No version lock: unlike a save or a rename, a delete is "make it gone"
   * whatever the current contents are, and the reader has already confirmed it on
   * the client. Same three locks the other writes wear, in the same order.
   */
  /**
   * Stop the server from the page. It touches no file, but it wears the same
   * locks as a write: without Origin, any site the reader visits could end their
   * session with one fetch, and --read-only is how a server is shared with people
   * who should not be able to switch it off.
   */
  function handleShutdown(req, res) {
    if (!onShutdown) return sendText(res, 404, 'Not found');
    if (readOnly) return sendText(res, 403, 'Read-only. Stop the server where it was started.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    // After the response is out, or the page cannot tell a stop from a crash.
    res.once('finish', () => onShutdown());
    sendJson(res, 200, { stopped: true });
  }

  async function handleDelete(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await guardPath(relPosix);
    if (!fileTypes.match(relPosix)) return sendText(res, 400, UNCLAIMED);

    try {
      // A directory would take fs.rm({recursive}); we serve files, so a plain rm
      // that refuses a directory (EISDIR/EPERM) is exactly the fence we want.
      await fsp.rm(abs);
    } catch (err) {
      if (err.code === 'ENOENT') return sendText(res, 404, 'Not found');
      if (err.code === 'EISDIR' || err.code === 'EPERM' || err.code === 'EACCES') {
        return sendText(res, 403, 'Cannot delete this');
      }
      throw err;
    }

    clearTreeCache();
    sendJson(res, 200, { path: relPosix });
  }

  /**
   * Create an empty directory. It has no file type to check; safeResolve is
   * still what keeps the name inside root. Non-recursive on purpose, so it mirrors
   * handleCreate: an existing name is a 409, and a missing parent is a 404 rather
   * than mkdir -p silently building the whole chain.
   */
  async function handleCreateFolder(req, res, relPosix) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    const abs = await guardPath(relPosix);

    try {
      await readBody(req, 4096); // no body yet; drain it anyway
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) throw err;
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    try {
      await fsp.mkdir(abs);
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot create here');
      throw err;
    }

    clearTreeCache();
    sendJson(res, 201, { path: relPosix });
  }

  /**
   * Duplicate a document within its own directory. No version lock: the source is
   * only read, never touched, and the copy is opened with 'wx' so existence and
   * creation are one syscall and an existing target is a 409, never an overwrite.
   * The source's mode is carried onto the copy, the way atomicWrite carries it on
   * a save.
   */
  async function handleDuplicate(req, res) {
    if (readOnly) return sendText(res, 403, 'Read-only. Restart without --read-only to save.');
    if (!originAllowed(req)) return sendText(res, 403, 'Forbidden origin');
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    let body;
    try {
      body = JSON.parse(await readBody(req, 4096));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'Body too large');
      return req.resume();
    }

    const { from, to } = body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string') {
      return sendText(res, 400, 'Expected { from, to }');
    }

    const absFrom = await guardPath(from);
    const vettedTo = await guardPath(to);
    if (!fileTypes.match(from) || !fileTypes.match(to)) return sendText(res, 400, UNCLAIMED);
    if (path.dirname(absFrom) !== path.dirname(vettedTo)) {
      return sendText(res, 400, 'Duplicate stays within its directory');
    }

    // Same realpath caution as rename: the write name is the literal final
    // segment, joined onto the vetted source directory and pinned by basename.
    const toName = toNative(to.slice(to.lastIndexOf('/') + 1));
    const absTo = path.join(path.dirname(absFrom), toName);
    if (path.dirname(absTo) !== path.dirname(absFrom) || path.basename(absTo) !== toName) {
      return sendText(res, 403, 'Forbidden');
    }

    let buf;
    try {
      buf = await fsp.readFile(absFrom);
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Not found');
      throw err;
    }

    try {
      await fsp.writeFile(absTo, buf, { flag: 'wx' });
      const stat = await fsp.stat(absFrom).catch(() => null);
      if (stat) await fsp.chmod(absTo, stat.mode & 0o777);
    } catch (err) {
      if (err.code === 'EEXIST') return sendJson(res, 409, { error: 'exists' });
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return sendText(res, 404, 'No such directory');
      if (err.code === 'EACCES' || err.code === 'EPERM') return sendText(res, 403, 'Cannot write here');
      throw err;
    }

    clearTreeCache();
    sendJson(res, 201, { path: relOf(absTo), version: versionOf(buf) });
  }

  async function handleAsset(res, relPosix) {
    const abs = await guardPath(relPosix);
    // Judged on the file the link lands on as well as the name asked for: a
    // logo.png that is a symlink to a .js would otherwise pass as an image and
    // be served as the script it really is.
    const isImage = IMAGE_EXT.has(path.extname(relPosix).toLowerCase()) && IMAGE_EXT.has(path.extname(abs).toLowerCase());
    // A pdf a plugin shows is served too, judged the same way on both names.
    const isPdf = ['.pdf'].includes(path.extname(relPosix).toLowerCase()) && path.extname(abs).toLowerCase() === '.pdf' && fileTypes.match(relPosix)?.binary === true;
    if (!serveAll && !isImage && !isPdf) {
      return sendText(res, 403, 'Only images and pdfs are served. Restart with --serve-all to allow every file.');
    }
    await serveStatic(res, abs, 200, assetHeaders(abs));
  }

  /**
   * One stream per page. Without a path it only carries plugin events, for a
   * page with no document open; with one it also carries that file's changes.
   */
  async function handleEvents(req, res, relPosix) {
    const abs = relPosix === null ? null : await guardPath(relPosix);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const detach = plugins ? plugins.hub.attach(res) : () => {};
    streams.add(res);
    if (abs === null) {
      return req.on('close', () => {
        detach();
        streams.delete(res);
      });
    }
    const client = await watcher.subscribe(res, { absPath: abs, relPath: relPosix });
    req.on('close', () => {
      detach();
      streams.delete(res);
      watcher.unsubscribe(client);
    });
  }

  /**
   * A plugin's route, under the same locks as a write and in the same order:
   * read-only (unless the route writes nothing of reviewdesk's), Origin, content type,
   * then the body. The session and token gates ran before the router got here.
   * The handler never sees req or res, so every route passes through this one
   * place.
   */
  async function handlePluginRoute(req, res, url, name, routePath) {
    const { route, other, plugin } = plugins.findRoute(name, req.method, routePath);
    if (!route) return other ? sendText(res, 405, 'Method not allowed') : sendText(res, 404, 'Not found');

    let body = {};
    if (req.method === 'POST') {
      if (readOnly && route.writes) return sendJson(res, 403, { error: 'Read-only. Restart without --read-only.' });
      if (!originAllowed(req)) return sendJson(res, 403, { error: 'Forbidden origin' });
      if (!isJson(req)) return sendJson(res, 415, { error: 'Expected application/json' });
      let text;
      try {
        text = await readBody(req, ROUTE_BODY_LIMIT);
      } catch (err) {
        if (!(err instanceof BodyTooLarge)) throw err;
        sendJson(res, 413, { error: 'Body too large' });
        return req.resume();
      }
      if (text.trim() !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          return sendJson(res, 400, { error: 'Bad request' });
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendJson(res, 400, { error: 'The body must be a JSON object' });
        }
      }
    }
    // A repeated key keeps its last value.
    const query = Object.fromEntries(url.searchParams);

    let result;
    try {
      result = await route.handler({ body, query });
    } catch (err) {
      if (Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599) {
        return sendJson(res, err.status, { error: String(err.message ?? '') });
      }
      plugin.log.error(`route ${req.method} ${routePath}: ${err?.stack ?? err}`);
      return sendJson(res, 500, { error: 'Plugin error' });
    }
    if (result === undefined) {
      res.writeHead(204);
      return res.end();
    }
    let payload;
    try {
      payload = JSON.stringify(result);
    } catch {
      payload = undefined;
    }
    if (payload === undefined) {
      plugin.log.error(`route ${req.method} ${routePath}: the handler returned something that is not JSON`);
      return sendJson(res, 500, { error: 'Plugin error' });
    }
    sendJson(res, 200, payload);
  }

  /** A file of a plugin's own folder, which is where its client and assets live. */
  async function handlePluginFile(res, name, rel) {
    const abs = await plugins.resolveFile(name, rel);
    if (!abs) return sendText(res, 404, 'Not found');
    await serveStatic(res, abs, 200, { 'Content-Type': 'text/javascript; charset=utf-8', ...pluginFileType(abs) });
  }

  /**
   * Deliberately outside the Origin lock every write carries. That lock guards a
   * credential the browser attaches on its own, and a sign-in brings its own, so
   * forging one needs the very password it would be guessing. The origin that
   * lock expects is also hard-coded http, which would refuse every sign-in made
   * through an https tunnel. The content type still forces a cross-origin caller
   * into a preflight nobody answers.
   */
  async function handleLogin(req, res) {
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');

    // The limit is asked about only once the body is in hand, by the same call
    // that compares and counts; auth.attempt says what an await in between
    // would give away.
    let body;
    try {
      body = JSON.parse(await readBody(req, MAX_LOGIN_BYTES));
    } catch (err) {
      if (!(err instanceof BodyTooLarge)) return sendText(res, 400, 'Bad request');
      sendText(res, 413, 'Too large');
      return req.resume();
    }
    if (typeof body?.password !== 'string') return sendText(res, 400, 'Expected { password }');

    const result = auth.attempt(req, body.password);
    if (result.retryAfter) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(result.retryAfter) });
      return res.end('Too many attempts');
    }
    if (!result.cookie) return sendText(res, 401, 'Wrong password');
    res.writeHead(204, { 'Set-Cookie': result.cookie, 'Cache-Control': 'no-store' });
    res.end();
  }

  /** The same content-type lock as a sign-in, and for the same reason no Origin. */
  async function handleLogout(req, res) {
    if (!isJson(req)) return sendText(res, 415, 'Expected application/json');
    req.resume();
    res.writeHead(204, { 'Set-Cookie': auth.logout(req), 'Cache-Control': 'no-store' });
    res.end();
  }

  const server = http.createServer(async (req, res) => {
    // Without it a browser may sniff a file from --serve-all into a script or a
    // page, whatever Content-Type said.
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      if (!hostAllowed(req.headers.host, allowHosts)) {
        return sendText(res, 403, 'Forbidden host');
      }
      const url = new URL(req.url, 'http://localhost');
      const requested = decodeURIComponent(url.pathname);

      // The mount point is a url namespace and nothing more: it is taken off here,
      // before any routing, and every rule below sees the same pathname it would
      // see unmounted. It never reaches the filesystem, and the `path` query
      // parameter safeResolve vets is untouched by it.
      let pathname = requested;
      if (mount) {
        if (requested === mount) {
          // index.html reaches its two assets with relative urls, so the trailing
          // slash is the only spelling they resolve from under a mount point.
          // url.search is safe in a header: the url parser drops raw CR and LF,
          // and leaves an encoded one encoded.
          if (req.method === 'GET' || req.method === 'HEAD') {
            res.writeHead(302, { Location: `${mount}/${url.search}` });
            return res.end();
          }
          pathname = '/';
        } else if (requested.startsWith(`${mount}/`)) {
          pathname = requested.slice(mount.length);
        } else {
          return sendText(res, 404, 'Not found');
        }
      }

      if (auth && req.method === 'POST' && pathname === '/api/login') return await handleLogin(req, res);

      // Behind --password, a request without a session is shown the way to get one
      // and nothing else, writes included, so a write is refused here before its
      // Origin is ever looked at. The Host check above still comes first.
      if (auth && !auth.authenticated(req)) {
        if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
          // In place of the page asked for, not a redirect to another url, so the
          // ?path= and anchor the reader arrived with are still there once the
          // sign-in reloads it.
          return await serveStatic(res, path.join(WEB_DIR, 'login.html'), 401, {
            'Content-Security-Policy': pageCsp('login.html', req, mount),
          });
        }
        return sendText(res, 401, 'Sign in required');
      }

      if (tokenAuth && !tokenAuth.authenticated(req)) {
        const candidate = url.searchParams.get('token');
        const isPage = (req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html');
        const cookie = isPage && candidate !== null ? tokenAuth.exchange(req, candidate) : null;
        if (cookie) {
          // Back to the same page without the token, so it never sits in the
          // address bar, in history, or in a Referer the document's links send.
          url.searchParams.delete('token');
          res.writeHead(302, {
            'Set-Cookie': cookie,
            Location: `${mount}${pathname}${url.search}`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          });
          return res.end();
        }
        return sendText(res, 401, 'Open the link reviewdesk printed when it started: it carries the access token.');
      }

      if (auth && req.method === 'POST' && pathname === '/api/logout') return await handleLogout(req, res);

      const commentRoute = COMMENT_ROUTE_RE.exec(pathname);
      if (commentRoute) {
        const [, id, verb = null] = commentRoute;
        if (verb === 'change' && req.method === 'GET') return await handleCommentChange(res, id);
        const action =
          verb === null ? { PUT: 'edit', DELETE: 'delete' }[req.method] : req.method === 'POST' && COMMENT_ACTIONS.has(verb) ? verb : undefined;
        if (action === undefined) return sendText(res, 405, 'Method not allowed');
        return await handleComment(req, res, id, action);
      }
      if (pathname === '/api/comments' && req.method === 'POST') return await handleComment(req, res, null, null);

      // The writes to documents: save, create, delete, folder, duplicate, rename,
      // move. Everything else is read-only.
      if (req.method === 'PUT') {
        if (pathname !== '/api/file') return sendText(res, 405, 'Method not allowed');
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleWrite(req, res, rel);
      }
      if (req.method === 'DELETE') {
        if (pathname !== '/api/file') return sendText(res, 405, 'Method not allowed');
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleDelete(req, res, rel);
      }
      if (req.method === 'POST') {
        if (pathname === '/api/file') {
          const rel = url.searchParams.get('path');
          if (rel === null) return sendText(res, 400, 'Missing path');
          return await handleCreate(req, res, rel);
        }
        if (pathname === '/api/folder') {
          const rel = url.searchParams.get('path');
          if (rel === null) return sendText(res, 400, 'Missing path');
          return await handleCreateFolder(req, res, rel);
        }
        if (pathname === '/api/duplicate') return await handleDuplicate(req, res);
        if (pathname === '/api/rename') return await handleRename(req, res);
        if (pathname === '/api/move') return await handleMove(req, res);
        if (pathname === '/api/shutdown') return handleShutdown(req, res);
        if (pathname === '/api/diffs/done') return await handleDiffsDone(req, res);
        const pluginRoute = hasPlugins && PLUGIN_ROUTE_RE.exec(pathname);
        if (pluginRoute) return await handlePluginRoute(req, res, url, pluginRoute[1], pluginRoute[2]);
        return sendText(res, 405, 'Method not allowed');
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendText(res, 405, 'Method not allowed');
      }

      if (pathname === '/' || pathname === '/index.html') {
        return await serveStatic(res, path.join(WEB_DIR, 'index.html'), 200, {
          'Content-Security-Policy': pageCsp('index.html', req, mount, hasPlugins),
        });
      }

      if (hasPlugins && req.method === 'GET') {
        const pluginRoute = PLUGIN_ROUTE_RE.exec(pathname);
        if (pluginRoute) return await handlePluginRoute(req, res, url, pluginRoute[1], pluginRoute[2]);
        const pluginFile = PLUGIN_FILE_RE.exec(pathname);
        if (pluginFile) return await handlePluginFile(res, pluginFile[1], pluginFile[2]);
      }

      if (pathname.startsWith('/static/')) {
        const rel = pathname.slice('/static/'.length);
        const abs = path.resolve(WEB_DIR, rel);
        // WEB_DIR is ours, but the path still arrives from the network.
        if (abs !== WEB_DIR && !abs.startsWith(WEB_DIR + path.sep)) {
          return sendText(res, 403, 'Forbidden');
        }
        return await serveStatic(res, abs);
      }

      if (pathname === '/api/tree') return await handleTree(req, res);

      if (pathname === '/api/search') return await handleSearch(res, url.searchParams.get('q') ?? '');

      if (pathname === '/api/diffs') return sendJson(res, 200, { files: diffs.list(), groups: diffs.groups(), roots: roots.mounts.map((m) => m.label) });

      if (pathname === '/api/config') return sendJson(res, 200, {
          readOnly,
          auth: auth !== null,
          title: title ?? null,
          appVersion: APP_VERSION,
          latestVersion: latestVersion(),
          shutdown: onShutdown !== null && !readOnly,
          fileTypes: fileTypes.describe(),
          plugins: plugins ? plugins.describe() : [],
          pluginArgs: plugins ? plugins.args : [],
        });

      if (pathname === '/api/file') {
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleFile(res, rel);
      }

      if (pathname === '/api/raw') {
        const rel = url.searchParams.get('path');
        if (rel === null) return sendText(res, 400, 'Missing path');
        return await handleRaw(res, rel);
      }

      if (pathname === '/api/events') return await handleEvents(req, res, url.searchParams.get('path'));

      if (pathname.startsWith('/files/')) {
        return await handleAsset(res, pathname.slice('/files/'.length));
      }

      sendText(res, 404, 'Not found');
    } catch (err) {
      if (err instanceof PathError) return sendText(res, 403, 'Forbidden');
      if (err instanceof URIError) return sendText(res, 400, 'Bad request');
      sendText(res, 500, 'Internal error');
    }
  });

  server.on('close', () => {
    watcher.close();
    stopComments();
    stopDiffs();
    stopRoots();
  });
  return server;
}

/** Listen on `port`, falling back to an ephemeral port if it is taken. */
// fallback: a taken port moves to a random one. Only for a port nobody asked
// for; a port the user named is a promise to whatever will connect to it.
export function listen(server, { port, host, fallback = false }) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (fallback && err.code === 'EADDRINUSE' && port !== 0) {
        server.removeListener('error', onError);
        server.listen(0, host, () => resolve(server.address()));
        return;
      }
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve(server.address());
    });
  });
}

export { toPosix };
