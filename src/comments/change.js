import { diffLines } from '../shared/line-diff.js';

const CONTEXT = 3;

// A final newline ends the last line; it does not start another.
const linesOf = (text) => text.replace(/\r?\n$/, '').split(/\r?\n/);

/**
 * The hunks between two versions of a document that touch the lines a comment
 * was made on, each with CONTEXT lines around it, ready to show:
 * { hunks: [{ lines: [{ kind: ' ' | '-' | '+', text }] }], unchanged }.
 *
 * The passage is `line`, the comment's line in the old version, and as many
 * lines as its quote spans. unchanged is true when no hunk touches it: a comment marked
 * fixed whose passage reads the same is worth a second look.
 */
export function passageChange(before, after, { line, quote }) {
  const a = linesOf(before);
  const b = linesOf(after);
  const first = Math.max(1, line ?? 1);
  const last = first + Math.max(0, quote.split('\n').length - 1);
  const touching = diffLines(a, b).filter((h) => h.oldStart <= last + CONTEXT && h.oldStart + Math.max(h.oldLines, 1) - 1 >= first - CONTEXT);
  const unchanged = !touching.some((h) => h.oldStart <= last && h.oldStart + Math.max(h.oldLines, 1) - 1 >= first);
  const hunks = touching.map((h) => {
    const from = Math.max(1, h.oldStart - CONTEXT);
    const lines = [];
    for (let i = from; i < h.oldStart; i++) lines.push({ kind: ' ', text: a[i - 1] });
    for (let i = 0; i < h.oldLines; i++) lines.push({ kind: '-', text: a[h.oldStart - 1 + i] });
    for (let i = 0; i < h.newLines; i++) lines.push({ kind: '+', text: b[h.newStart - 1 + i] });
    const end = Math.min(a.length, h.oldStart + h.oldLines - 1 + CONTEXT);
    for (let i = h.oldStart + h.oldLines; i <= end; i++) lines.push({ kind: ' ', text: a[i - 1] });
    return { oldStart: from, lines };
  });
  return { hunks, unchanged };
}

/**
 * Where 1-based `line` of `before` stands in `after`. A line that was rewritten
 * maps into what replaced it, as far down as it was; one that was deleted maps
 * to the line above the gap.
 */
export function followLine(before, after, line) {
  let shift = 0;
  for (const h of diffLines(linesOf(before), linesOf(after))) {
    if (h.oldStart > line) break;
    if (line < h.oldStart + h.oldLines) {
      if (h.newLines === 0) return Math.max(1, h.newStart - 1);
      return h.newStart + Math.min(line - h.oldStart, h.newLines - 1);
    }
    shift += h.newLines - h.oldLines;
  }
  return Math.max(1, line + shift);
}
