/**
 * The lines two texts differ in, as hunks { oldStart, oldLines, newStart,
 * newLines } counted from 1, as a unified diff counts them. Myers' O(ND)
 * algorithm on the lines left once the common head and tail are taken off.
 *
 * Past maxEdits differing lines the work is not worth it: the whole middle is
 * one hunk, which is still true, only coarse.
 */
export function diffLines(a, b, { maxEdits = 2000 } = {}) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  if (x.length === 0 && y.length === 0) return [];

  const pairs = myers(x, y, maxEdits) ?? [];
  // Matching pairs, with a sentinel at the end, become the gaps between them.
  const hunks = [];
  let i = 0;
  let j = 0;
  for (const [mi, mj] of [...pairs, [x.length, y.length]]) {
    if (mi > i || mj > j) hunks.push({ oldStart: head + i + 1, oldLines: mi - i, newStart: head + j + 1, newLines: mj - j });
    i = mi + 1;
    j = mj + 1;
  }
  return hunks;
}

/** The matching line pairs [i, j] in order, or null past maxEdits. */
function myers(x, y, maxEdits) {
  const n = x.length;
  const m = y.length;
  const max = Math.min(n + m, maxEdits);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let px = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) {
        px++;
        py++;
      }
      v[offset + k] = px;
      if (px >= n && py >= m) return backtrack(trace, x, y, d, offset);
    }
  }
  return null;
}

function backtrack(trace, x, y, depth, offset) {
  const pairs = [];
  let px = x.length;
  let py = y.length;
  for (let d = depth; d > 0; d--) {
    const v = trace[d];
    const k = px - py;
    const prevK = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (px > prevX && py > prevY) pairs.push([--px, --py]);
    px = prevX;
    py = prevY;
  }
  while (px > 0 && py > 0) pairs.push([--px, --py]);
  return pairs.reverse();
}
