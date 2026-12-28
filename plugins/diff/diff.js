import { posix } from 'node:path';

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const LOCATION_RE = /^(.+) (new|old) side line (\d+)$/;

/** A path as git writes it after --- or +++, without its a/ or b/. */
const pathOf = (raw) => {
  const name = raw.replace(/\t.*$/, '').trim();
  if (name === '/dev/null') return null;
  return name.replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '');
};

/**
 * One entry per source line of a unified diff, git's or diff -u's:
 * { kind, text, file, old, new }. kind is file (the lines that name a file),
 * hunk (an @@ line), ctx, add, del, note (\ No newline at end of file), or
 * meta (anything else: a commit message, a stat). old and new are the line
 * numbers in the file the diff changes, on each side.
 *
 * A hunk's counts, not the look of a line, say where it ends, so a deleted
 * line that reads "-- x" is not taken for a file header.
 */
export function parseDiff(source) {
  const lines = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const rows = [];
  const files = [];
  let file = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldAt = 0;
  let newAt = 0;

  const startFile = () => {
    file = { oldPath: null, newPath: null, path: null, start: rows.length, end: rows.length, hunks: 0 };
    files.push(file);
  };

  for (const text of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = text[0] ?? ' ';
      if (mark === '\\') {
        rows.push({ kind: 'note', text, file: file.path, old: null, new: null });
        continue;
      }
      if (mark === '-' && oldLeft > 0) {
        rows.push({ kind: 'del', text, file: file.path, old: oldAt++, new: null });
        oldLeft--;
        continue;
      }
      if (mark === '+' && newLeft > 0) {
        rows.push({ kind: 'add', text, file: file.path, old: null, new: newAt++ });
        newLeft--;
        continue;
      }
      if ((mark === ' ' || text === '') && oldLeft > 0 && newLeft > 0) {
        rows.push({ kind: 'ctx', text, file: file.path, old: oldAt++, new: newAt++ });
        oldLeft--;
        newLeft--;
        continue;
      }
      oldLeft = newLeft = 0; // a hunk shorter than it said: read on as headers
    }
    if (text === '\\ No newline at end of file' && rows.at(-1)) {
      rows.push({ kind: 'note', text, file: file?.path ?? null, old: null, new: null });
      continue;
    }

    const hunk = HUNK_RE.exec(text);
    if (hunk && file) {
      [oldAt, oldLeft, newAt, newLeft] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3]), Number(hunk[4] ?? 1)];
      file.hunks++;
      rows.push({ kind: 'hunk', text, file: file.path, old: null, new: null, section: hunk[5].trim() });
      continue;
    }
    if (text.startsWith('diff ')) {
      startFile();
      const git = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(text);
      if (git) file.path = git[2];
      rows.push({ kind: 'file', text, file: file.path, old: null, new: null });
      continue;
    }
    // diff -u writes no diff line, so its --- starts the file
    if (text.startsWith('--- ') && (!file || file.hunks > 0)) startFile();
    if (file && file.hunks === 0 && (text.startsWith('--- ') || text.startsWith('+++ '))) {
      const name = pathOf(text.slice(4));
      if (text.startsWith('--- ')) file.oldPath = name;
      else file.newPath = name;
      file.path = file.newPath ?? file.oldPath ?? file.path;
      for (let i = file.start; i < rows.length; i++) rows[i].file = file.path;
      rows.push({ kind: 'file', text, file: file.path, old: null, new: null });
      continue;
    }
    if (file && file.hunks === 0 && /^(index |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to|copy from|copy to|Binary files)/.test(text)) {
      rows.push({ kind: 'file', text, file: file.path, old: null, new: null });
      continue;
    }
    rows.push({ kind: 'meta', text, file: null, old: null, new: null });
  }
  for (const f of files) f.end = rows.findLastIndex((r, i) => i >= f.start && r.file === f.path && r.kind !== 'meta') + 1;
  return { rows, files };
}

/**
 * The place a comment on 1-based line `line` of the diff records: the line of
 * the file the diff changes, on the side the diff line belongs to. A context
 * line is on both sides and is named by the new one. A header line has no such
 * place, and keeps the line of the diff itself.
 */
export function locationOf(source, line) {
  const row = parseDiff(source).rows[line - 1];
  if (!row?.file || /[·\p{Cc}]/u.test(row.file)) return `line ${line}`;
  if (row.kind === 'add' || row.kind === 'ctx') return `${row.file} new side line ${row.new}`;
  if (row.kind === 'del') return `${row.file} old side line ${row.old}`;
  return `line ${line}`;
}

/** The 1-based diff line a location names, or null when this diff has no such line. */
export function lineOf(source, location) {
  const plain = /^line (\d+)$/.exec(location);
  if (plain) return Number(plain[1]);
  const m = LOCATION_RE.exec(location);
  if (!m) return null;
  const [, file, side, n] = m;
  const at = parseDiff(source).rows.findIndex((r) =>
    r.file === file && (side === 'new' ? (r.kind === 'add' || r.kind === 'ctx') && r.new === Number(n) : r.kind === 'del' && r.old === Number(n)),
  );
  return at === -1 ? null : at + 1;
}

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const slug = (s, taken) => {
  const base = `diff-${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'file'}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
};

/**
 * One section per file, headed by its path, then each hunk. Every source line
 * is one block carrying its line, so a selection names the line a comment is
 * on; the line numbers on each side are drawn by css from data attributes and
 * never copied. The + and - stay in the text, so a selection over several
 * lines copies as a piece of the diff and its quote is found in the source.
 */
export function renderDiff(source, relPosix) {
  const { rows, files } = parseDiff(source);
  const page = { title: posix.basename(relPosix), hasMermaid: false };
  if (rows.length === 0 || (rows.length === 1 && rows[0].text === '')) return { ...page, headings: [], html: '<p>This file is empty.</p>' };

  const taken = new Set();
  const headings = [];
  const out = [];
  let open = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const file = files.find((f) => f.start === i);
    if (file) {
      if (open) out.push('</section>');
      const id = slug(file.path ?? 'file', taken);
      const what = file.oldPath === null && file.newPath !== null ? 'added' : file.newPath === null && file.oldPath !== null ? 'deleted' : file.oldPath && file.newPath && file.oldPath !== file.newPath ? `renamed from ${file.oldPath}` : '';
      const label = file.path ?? 'unnamed file';
      headings.push({ level: 2, text: label, id, line: i });
      out.push(`<section class="diff-file"><h2 id="${id}" class="diff-path">${escapeHtml(label)}${what ? ` <span class="diff-what">${escapeHtml(what)}</span>` : ''}</h2>`);
      open = true;
    }
    const lineAttrs = `data-line="${i}" data-line-end="${i + 1}"`;
    if (row.kind === 'file') {
      out.push(`<div class="diff-row diff-head" ${lineAttrs}>${escapeHtml(row.text)}</div>`);
    } else if (row.kind === 'hunk') {
      out.push(`<div class="diff-row diff-hunk" ${lineAttrs}>${escapeHtml(row.text)}</div>`);
    } else if (row.kind === 'meta') {
      out.push(`<div class="diff-row diff-meta" ${lineAttrs}>${escapeHtml(row.text)}</div>`);
    } else {
      const numbers = `data-old="${row.old ?? ''}" data-new="${row.new ?? ''}"`;
      out.push(`<div class="diff-row diff-${row.kind}" ${lineAttrs} ${numbers}><span class="diff-code">${escapeHtml(row.text) || ' '}</span></div>`);
    }
  }
  if (open) out.push('</section>');
  return { ...page, headings, html: `<div class="diff-view">${out.join('')}</div>` };
}
