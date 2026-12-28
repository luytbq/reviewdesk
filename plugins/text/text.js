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
 * One block per source line, so a selection over several lines names its first
 * and last line, and a comment's card goes under the line it ends on. The line
 * number is drawn by css from data-n and is never part of the text.
 */
export function renderText(source, relPosix, maxHighlight = MAX_HIGHLIGHT) {
  const text = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const language = languageOf(relPosix);
  const page = { headings: [], title: posix.basename(relPosix), hasMermaid: false };
  if (text === '') return { ...page, html: '<p>This file is empty.</p>' };

  const highlighted =
    language && body.length <= maxHighlight ? hljs.highlight(body, { language, ignoreIllegals: true }).value : escapeHtml(body);
  const rows = splitLines(highlighted).map(
    (html, i) => `<span class="text-line" data-line="${i}" data-line-end="${i + 1}" data-n="${i + 1}">${html}</span>`,
  );
  const note =
    language && body.length > maxHighlight ? '<p class="text-note">Too large to highlight: shown as plain text.</p>' : '';
  return { ...page, html: `<div class="text-view">${note}<pre class="text-source"><code class="hljs">${rows.join('')}</code></pre></div>` };
}
