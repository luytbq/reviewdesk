// One file's unified diff, as git diff and diff -u print it, read into hunks
// and turned into marks on the lines of the file as it reads now.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The hunks of a one-file unified diff: [{ newStart, lines: [{ kind, text }] }],
 * kind one of ' ', '+', '-'. Headers before the first hunk are skipped. Throws
 * on a diff naming a second file, or a hunk whose line counts do not add up.
 */
export function parseUnifiedDiff(diff) {
  const rows = diff.replace(/\r\n?/g, '\n').split('\n');
  const hunks = [];
  let files = 0;
  let current = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (const row of rows) {
    if (current && (oldLeft > 0 || newLeft > 0)) {
      const kind = row[0] ?? ' ';
      if (row === '\\ No newline at end of file' || row.startsWith('\\ ')) continue;
      if (kind !== ' ' && kind !== '+' && kind !== '-' && row !== '') throw new Error('a hunk ends before its line counts say');
      const text = row.slice(1);
      current.lines.push({ kind: row === '' ? ' ' : kind, text });
      if (kind !== '+') oldLeft--;
      if (kind !== '-') newLeft--;
      if (oldLeft < 0 || newLeft < 0) throw new Error('a hunk runs past its line counts');
      continue;
    }
    if (row.startsWith('\\ ')) continue;
    if (row.startsWith('+++ ')) {
      files++;
      if (files > 1) throw new Error('the diff names more than one file');
      continue;
    }
    const m = HUNK_RE.exec(row);
    if (m) {
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      // a hunk of no new lines starts after the line its start names
      current = { newStart: Number(m[3]) + (newLeft === 0 ? 1 : 0), lines: [] };
      hunks.push(current);
    }
  }
  if (current && (oldLeft > 0 || newLeft > 0)) throw new Error('the diff ends inside a hunk');
  return hunks;
}

/**
 * The marks a diff puts on `text`: { stale, added, changed, removed }, lines
 * 1-based. added and changed list new-side lines; removed is [{ before, lines }],
 * the removed lines' text drawn in front of line `before` (one past the last
 * line when they were at the end). stale is true, with no marks, when the
 * diff's context and added lines do not read the same in `text`.
 */
export function marksOf(hunks, text) {
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const marks = { stale: false, added: [], changed: [], removed: [] };
  for (const hunk of hunks) {
    let at = hunk.newStart;
    let pendingRemoved = [];
    let runHadRemoved = false;
    for (const { kind, text: row } of hunk.lines) {
      if (kind === '-') {
        pendingRemoved.push(row);
        runHadRemoved = true;
        continue;
      }
      if (pendingRemoved.length > 0) {
        marks.removed.push({ before: at, lines: pendingRemoved });
        pendingRemoved = [];
      }
      if (lines[at - 1] !== row) return { stale: true, added: [], changed: [], removed: [] };
      if (kind === '+') (runHadRemoved ? marks.changed : marks.added).push(at);
      else runHadRemoved = false;
      at++;
    }
    if (pendingRemoved.length > 0) marks.removed.push({ before: at, lines: pendingRemoved });
  }
  return marks;
}

/**
 * A patch of many files, as git diff prints it, cut into one unified diff per
 * file: [{ path, diff }], path as the new side names it without git's b/
 * prefix. A file the patch deletes (+++ /dev/null) has no new side and is left
 * out, and so is a part with no hunk (a binary file, a mode change).
 */
export function splitPatch(patch) {
  const rows = patch.replace(/\r\n?/g, '\n').split('\n');
  const starts = [];
  rows.forEach((row, i) => {
    if (row.startsWith('diff --git ')) starts.push(i);
  });
  // diff -u has no "diff --git" line: one file, or a patch this cannot cut safely
  if (starts.length === 0) starts.push(0);
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const chunk = rows.slice(starts[k], starts[k + 1] ?? rows.length);
    const plus = chunk.find((row) => row.startsWith('+++ '));
    if (!plus || !chunk.some((row) => row.startsWith('@@ '))) continue;
    const named = unquote(plus.slice(4).replace(/\t.*$/, ''));
    if (named === '/dev/null') continue;
    parts.push({ path: named.replace(/^b\//, ''), diff: `${chunk.join('\n').replace(/\n*$/, '')}\n` });
  }
  return parts;
}

/** git quotes a path holding unusual characters, C style. */
function unquote(name) {
  if (!name.startsWith('"')) return name;
  try {
    return JSON.parse(name);
  } catch {
    return name.slice(1, -1);
  }
}
