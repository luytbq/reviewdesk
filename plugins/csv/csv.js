import { posix } from 'node:path';

const DELIMITERS = [',', ';', '\t', '|'];

/** A browser stalls laying out a table much larger than this. */
export const MAX_CELLS = 100_000;

/** The delimiter seen most in the first record, outside quotes. A comma when there is none. */
export function detectDelimiter(text) {
  const counts = new Map(DELIMITERS.map((d) => [d, 0]));
  let quoted = false;
  let seen = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && c === '\n' && seen) break;
    else if (!quoted && counts.has(c)) counts.set(c, counts.get(c) + 1);
    if (!/\s/.test(c)) seen = true;
  }
  return DELIMITERS.reduce((best, d) => (counts.get(d) > counts.get(best) ? d : best));
}

/**
 * RFC 4180, read leniently: a quote only opens a field at its start, so a stray
 * one (5" pipe) is text. Blank lines hold no record.
 *
 * line and lineEnd are zero-based and end-exclusive source lines, the same units
 * markdown puts on its blocks. A quoted field may span lines, so a record's index
 * says nothing about where it is in the file.
 *
 * @returns {{ cells: string[], line: number, lineEnd: number }[]}
 */
export function parseCsv(source, delimiter = null) {
  const text = source.replace(/^\uFEFF/, '');
  const sep = delimiter ?? detectDelimiter(text);
  const records = [];
  let line = 0;
  let at = 0;

  while (at < text.length) {
    const start = line;
    const cells = [];
    let sawQuote = false;

    for (;;) {
      let cell = '';
      if (text[at] === '"') {
        sawQuote = true;
        at++;
        for (;;) {
          const close = text.indexOf('"', at);
          const end = close === -1 ? text.length : close;
          cell += text.slice(at, end);
          at = end + 1;
          if (close === -1 || text[at] !== '"') break;
          cell += '"';
          at++;
        }
        line += cell.split('\n').length - 1;
      }
      let end = at;
      while (end < text.length && text[end] !== sep && text[end] !== '\n') end++;
      const atLineEnd = text[end] !== sep;
      cell += text.slice(at, atLineEnd && text[end - 1] === '\r' ? Math.max(at, end - 1) : end);
      cells.push(cell);
      at = end + 1;
      if (atLineEnd) break;
    }

    line++;
    if (cells.length > 1 || sawQuote || cells[0].trim() !== '') records.push({ cells, line: start, lineEnd: line });
  }
  return records;
}

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The line number is drawn by css from an attribute, so that selecting rows does
// not copy it along with the data.
const STYLE = `<style>
.csv-view td, .csv-view th { white-space: pre-wrap; vertical-align: top; text-align: left; max-width: 40em; }
.csv-view .csv-line { color: var(--rd-fg-muted); text-align: right; user-select: none; font-weight: normal; }
.csv-view .csv-line::before { content: attr(data-n); }
</style>`;

/** The first record is the header row. */
export function renderCsv(source, relPosix, maxCells = MAX_CELLS) {
  const records = parseCsv(source);
  const page = { headings: [], title: posix.basename(relPosix), hasMermaid: false };
  if (records.length === 0) return { ...page, html: '<p>This file is empty.</p>' };

  // The tab and the newline between cells and rows keep a selection over several
  // of them from running their values together.
  let budget = maxCells;
  const rows = [];
  for (const { cells, line, lineEnd } of records) {
    if (budget <= 0) break;
    const tag = rows.length === 0 ? 'th' : 'td';
    const shown = cells.slice(0, budget);
    budget -= shown.length;
    rows.push(
      `<tr data-line="${line}" data-line-end="${lineEnd}"><${tag} class="csv-line" data-n="${line + 1}"></${tag}>` +
        `${shown.map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join('\t')}</tr>`,
    );
  }

  const total = records.reduce((n, r) => n + r.cells.length, 0);
  const note =
    total > maxCells
      ? `<p class="csv-note">Too large to show whole: this is the first ${rows.length} of ${records.length} rows. Edit shows the full file.</p>`
      : '';
  const [head, ...body] = rows;
  return {
    ...page,
    html: `<div class="csv-view">${STYLE}${note}<table><thead>${head}</thead><tbody>${body.join('\n')}</tbody></table></div>`,
  };
}
