import { posix } from 'node:path';

import hljs from 'highlight.js/lib/common';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import properties from 'highlight.js/lib/languages/properties';

hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('properties', properties);

// HTML and SVG are xml here on purpose: shown as their source, never as markup.
const BY_EXTENSION = {
  '.java': 'java',
  '.go': 'go',
  '.js': 'javascript',
  '.ts': 'typescript',
  '.py': 'python',
  '.sh': 'bash',
  '.sql': 'sql',
  '.json': 'json',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.xml': 'xml',
  '.html': 'xml',
  '.svg': 'xml',
  '.properties': 'properties',
  '.toml': 'ini',
  '.ini': 'ini',
  '.css': 'css',
};
const BY_NAME = { Dockerfile: 'dockerfile', Makefile: 'makefile' };

/** highlight.js takes seconds on a file this large, and the reader waits on it. */
export const MAX_HIGHLIGHT = 1024 * 1024;

export const languageOf = (relPosix) => {
  const name = posix.basename(relPosix);
  return BY_NAME[name] ?? BY_EXTENSION[posix.extname(name).toLowerCase()] ?? null;
};

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * highlight.js html cut into one string per source line. A span that runs over
 * a line break (a block comment, a template string) is closed at the end of
 * each line and opened again at the start of the next, so every line stands on
 * its own and can carry its own line number.
 */
export function splitLines(html) {
  const lines = [];
  const open = [];
  let line = '';
  for (const [token] of html.matchAll(/<span[^>]*>|<\/span>|[^<]+/g)) {
    if (token.startsWith('<span')) {
      open.push(token);
      line += token;
    } else if (token === '</span>') {
      open.pop();
      line += token;
    } else {
      const parts = token.split('\n');
      line += parts[0];
      for (const part of parts.slice(1)) {
        lines.push(line + '</span>'.repeat(open.length));
        line = open.join('') + part;
      }
    }
  }
  lines.push(line);
  return lines;
}

/**
 * The outline entries and fold ranges a language plugin found, kept only where
 * they fit: one entry per line, folds that nest, and a fold only around at
 * least one line, so a fold of nothing never draws a toggle.
 */
function fitOutline(outline, lineCount) {
  const taken = new Set();
  const entries = [];
  for (const e of outline?.entries ?? []) {
    if (!Number.isInteger(e.line) || e.line < 0 || e.line >= lineCount || taken.has(e.line)) continue;
    taken.add(e.line);
    entries.push(e);
  }
  const candidates = (outline?.folds ?? [])
    .filter((f) => Number.isInteger(f.open) && Number.isInteger(f.close) && f.open >= 0 && f.close < lineCount && f.close - f.open >= 2)
    .sort((a, b) => a.open - b.open || b.close - a.close);
  const folds = [];
  const stack = [];
  for (const f of candidates) {
    while (stack.length > 0 && stack.at(-1).close <= f.open) stack.pop();
    if (stack.length > 0 && f.close > stack.at(-1).close) continue; // crosses its parent
    folds.push(f);
    stack.push(f);
  }
  return { entries, folds };
}

const slugOf = (text, taken) => {
  const base = `code-${text.replace(/[^\p{L}\p{N}_$]+/gu, '-').replace(/^-+|-+$/g, '') || 'entry'}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
};

/**
 * One block per source line, so a selection over several lines names its first
 * and last line, and a comment's card goes under the line it ends on. The line
 * number is drawn by css from data-n and is never part of the text.
 *
 * outline, from a language plugin: { entries: [{ level, text, line }], folds:
 * [{ open, close }] }, lines zero-based. An entry's line becomes a heading, so
 * the outline and scrollspy find it like a markdown heading. A fold hides the
 * lines strictly between its open and close lines in a details element whose
 * summary is only a toggle in the gutter: a click on the code itself selects,
 * it never folds.
 */
export function renderText(source, relPosix, { maxHighlight = MAX_HIGHLIGHT, outline = null } = {}) {
  const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const language = languageOf(relPosix);
  const page = { headings: [], title: posix.basename(relPosix), hasMermaid: false };
  if (text === '') return { ...page, html: '<p>This file is empty.</p>' };

  const highlighted =
    language && body.length <= maxHighlight ? hljs.highlight(body, { language, ignoreIllegals: true }).value : escapeHtml(body);
  const split = splitLines(highlighted);
  const { entries, folds } = fitOutline(outline, split.length);
  const byLine = new Map(entries.map((e) => [e.line, e]));
  const opening = new Map();
  for (const f of folds) opening.set(f.open + 1, [...(opening.get(f.open + 1) ?? []), f]);
  const ids = new Set();
  const headings = [];
  const open = [];
  const out = [];
  split.forEach((html, i) => {
    while (open.length > 0 && open.at(-1).close === i) {
      open.pop();
      out.push('</details>');
    }
    for (const f of opening.get(i) ?? []) {
      open.push(f);
      const hidden = f.close - f.open - 1;
      out.push(
        `<details class="code-fold" open><summary aria-label="Fold lines ${f.open + 2}-${f.close}" data-hidden="${hidden}"></summary>`,
      );
    }
    const attrs = `data-line="${i}" data-line-end="${i + 1}" data-n="${i + 1}"`;
    // An empty block adds nothing to a copied selection, so a blank line would
    // vanish from the copy; a line break keeps it.
    if (html === '') html = '<br>';
    const entry = byLine.get(i);
    if (entry) {
      const level = Math.min(Math.max(Number(entry.level) || 1, 1), 6);
      const id = slugOf(String(entry.text), ids);
      headings.push({ level, text: String(entry.text), id, line: i });
      out.push(`<h${level} id="${id}" class="text-line code-entry" ${attrs}>${html}</h${level}>`);
    } else {
      out.push(`<span class="text-line" ${attrs}>${html}</span>`);
    }
  });
  while (open.pop()) out.push('</details>');
  const note =
    language && body.length > maxHighlight ? '<p class="text-note">Too large to highlight: shown as plain text.</p>' : '';
  return {
    ...page,
    headings,
    html: `<div class="text-view">${note}<pre class="text-source"><code class="hljs">${out.join('')}</code></pre></div>`,
  };
}
