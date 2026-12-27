/**
 * The text of .reviewdesk/comments.md. Its syntax is in docs/adr/comments.md.
 *
 * A document is { path, comments }, a comment { id, location, author, time,
 * version, status, quote, text }. Whatever does not fit the syntax is an error
 * rather than skipped: the file is written back whole, and a line nobody
 * understood would be lost.
 */
export class CommentFileError extends Error {}

const TITLE = '# Comments';
const MARKER_RE = /^<!-- reviewdesk-comments (\d+) -->$/;
const VERSION = 1;
const COMMENT_RE =
  /^### (c_[0-9a-f]{4,16}) · (.+?) · ([^·]+) · (\d{4}-\d\d-\d\d \d\d:\d\d)(?: · v([0-9a-f]{8}))?(?: · (fixed|answered|declined))?$/;

export function parseCommentFile(source) {
  const lines = source.replace(/^\uFEFF/, '').split(/\r?\n/);
  const fail = (i, message) => {
    throw new CommentFileError(`line ${i + 1}: ${message}`);
  };

  if (lines[0] !== TITLE) fail(0, `expected "${TITLE}"`);
  const marker = MARKER_RE.exec(lines[1] ?? '');
  if (!marker) fail(1, 'expected the format version');
  if (Number(marker[1]) !== VERSION) fail(1, `format version ${marker[1]} is not supported`);

  const docs = [];
  const ids = new Set();
  let i = 2;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
    } else if (line.startsWith('## ')) {
      docs.push({ path: line.slice(3), comments: [] });
      i++;
    } else if (line.startsWith('### ')) {
      const m = COMMENT_RE.exec(line);
      if (!m) fail(i, 'malformed comment heading');
      if (docs.length === 0) fail(i, 'a comment before any document');
      if (ids.has(m[1])) fail(i, `the id ${m[1]} is used twice`);
      ids.add(m[1]);
      i++;
      const quote = [];
      while (lines[i]?.startsWith('>')) quote.push(lines[i++].replace(/^> ?/, ''));
      const text = [];
      while (i < lines.length && !/^##?#? /.test(lines[i])) text.push(lines[i++].replace(/^\\(\\*#)/, '$1'));
      docs.at(-1).comments.push({
        id: m[1],
        location: m[2],
        author: m[3],
        time: m[4],
        version: m[5] ?? null,
        status: m[6] ?? null,
        quote: quote.join('\n'),
        text: text.join('\n').trim(),
      });
    } else {
      fail(i, 'text outside a comment');
    }
  }
  return docs;
}

const isField = (value) => typeof value === 'string' && value !== '' && !/[\x00-\x1f\x7f\u2028\u2029]/.test(value);

export function formatCommentFile(docs) {
  const out = [TITLE, `<!-- reviewdesk-comments ${VERSION} -->`];
  for (const { path, comments } of docs) {
    if (comments.length === 0) continue;
    // A line break in a path would let a file name forge a comment.
    if (!isField(path)) throw new CommentFileError('the document path holds a control character');
    out.push('', `## ${path}`);
    for (const c of comments) {
      const fields = [c.id, c.location, c.author, c.time];
      if (c.version) fields.push(`v${c.version}`);
      if (c.status) fields.push(c.status);
      if (!fields.every(isField)) throw new CommentFileError('a comment field holds a control character');
      out.push('', `### ${fields.join(' · ')}`);
      if (c.quote) out.push(...c.quote.split('\n').map((line) => `> ${line}`));
      out.push('', ...c.text.split('\n').map((line) => line.replace(/^(\\*#)/, '\\$1')));
    }
  }
  return `${out.join('\n')}\n`;
}
