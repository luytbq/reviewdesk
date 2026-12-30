/**
 * The text of .reviewdesk/comments.md. Its syntax is in docs/adr/comments.md.
 *
 * A document is { path, comments }, a comment { id, location, author, time,
 * version, removed, status, quote, text, replies }, a reply { author, time, version,
 * text }. Whatever does not fit the syntax is an error rather than skipped: the
 * file is written back whole, and a line nobody understood would be lost.
 *
 * A body line that would read as a heading or as a reply's opening is written
 * with one more backslash in front, and read back without it.
 */
export class CommentFileError extends Error {}

const TITLE = '# Comments';
const MARKER_RE = /^<!-- reviewdesk-comments (\d+) -->$/;
const VERSION = 1;
const COMMENT_RE =
  /^### (c_[0-9a-f]{4,16}) · (.+?) · ([^·]+) · (\d{4}-\d\d-\d\d \d\d:\d\d)(?: · v([0-9a-f]{8}))?( · removed)?(?: · (fixed|answered|declined))?$/;

const REPLY_RE = /^\*\*([^·*\s][^·*]*?) · (\d{4}-\d\d-\d\d \d\d:\d\d) · v([0-9a-f]{8}):\*\*(?: (.*))?$/;
const ESCAPED_RE = /^(\\*(?:#|\*\*))/;
const unescape = (line) => line.replace(/^\\(\\*(?:#|\*\*))/, '$1');

/** A comment's body: its own text, then each reply, in order. */
function splitBody(lines) {
  const text = [];
  const replies = [];
  for (const line of lines) {
    const m = REPLY_RE.exec(line);
    if (m) replies.push({ author: m[1], time: m[2], version: m[3], lines: [m[4] ?? ''] });
    else (replies.at(-1)?.lines ?? text).push(unescape(line));
  }
  return {
    text: text.join('\n').trim(),
    replies: replies.map(({ lines: body, ...reply }) => ({ ...reply, text: body.join('\n').trim() })),
  };
}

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
      const body = [];
      while (i < lines.length && !/^##?#? /.test(lines[i])) body.push(lines[i++]);
      const { text, replies } = splitBody(body);
      docs.at(-1).comments.push({
        id: m[1],
        location: m[2],
        author: m[3],
        time: m[4],
        version: m[5] ?? null,
        removed: m[6] !== undefined,
        status: m[7] ?? null,
        quote: quote.join('\n'),
        text,
        replies,
      });
    } else {
      fail(i, 'text outside a comment');
    }
  }
  return docs;
}

const escapeBody = (text) => text.split('\n').map((line) => line.replace(ESCAPED_RE, '\\$1'));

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
      if (c.removed) fields.push('removed');
      if (c.status) fields.push(c.status);
      if (!fields.every(isField)) throw new CommentFileError('a comment field holds a control character');
      out.push('', `### ${fields.join(' · ')}`);
      if (c.quote) out.push(...c.quote.split('\n').map((line) => `> ${line}`));
      out.push('', ...escapeBody(c.text));
      for (const reply of c.replies ?? []) {
        if (![reply.author, reply.time, reply.version].every(isField) || /[·*]/.test(reply.author)) {
          throw new CommentFileError('a reply field holds a control character');
        }
        // The first line shares the reply's opening, so nothing in it can read as a line of its own.
        const [first, ...rest] = reply.text.split('\n');
        out.push('', `**${reply.author} · ${reply.time} · v${reply.version}:**${first ? ` ${first}` : ''}`, ...escapeBody(rest.join('\n')));
      }
    }
  }
  return `${out.join('\n')}\n`;
}
