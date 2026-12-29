import { test } from 'node:test';
import assert from 'node:assert/strict';

import { marksOf, parseUnifiedDiff } from '../src/shared/unified-diff.js';

const BEFORE = 'a\nb\nc\nd\ne\n';
const AFTER = 'a\nB\nc\nnew\nd\n';
const DIFF = `diff --git a/x.txt b/x.txt
index 1111111..2222222 100644
--- a/x.txt
+++ b/x.txt
@@ -1,5 +1,5 @@
 a
-b
+B
 c
+new
 d
-e
`;

test('a hunk becomes marks on the new side: a replaced line is changed, an inserted one added, removed ones sit before the next line', () => {
  const marks = marksOf(parseUnifiedDiff(DIFF), AFTER);
  assert.deepEqual(marks, {
    stale: false,
    added: [4],
    changed: [2],
    removed: [{ before: 2, lines: ['b'] }, { before: 6, lines: ['e'] }],
  });
});

test('a diff whose new side does not read as the file is stale and marks nothing', () => {
  assert.deepEqual(marksOf(parseUnifiedDiff(DIFF), BEFORE), { stale: true, added: [], changed: [], removed: [] });
  // line endings are not a difference
  assert.equal(marksOf(parseUnifiedDiff(DIFF), AFTER.replace(/\n/g, '\r\n')).stale, false);
});

test('a new file diffed against nothing marks every line added; a hunk of no new lines starts after the line it names', () => {
  const created = '--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n';
  assert.deepEqual(marksOf(parseUnifiedDiff(created), 'one\ntwo\n').added, [1, 2]);
  const cut = '--- a/x\n+++ b/x\n@@ -2,2 +1,0 @@\n-b\n-c\n';
  assert.deepEqual(marksOf(parseUnifiedDiff(cut), 'a\nd\n').removed, [{ before: 2, lines: ['b', 'c'] }]);
  assert.deepEqual(parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file\n')[0].lines.map((l) => l.kind), ['-', '+']);
});

test('a diff naming two files, or a hunk its counts do not match, is refused', () => {
  assert.throws(() => parseUnifiedDiff(`${DIFF}--- a/y\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n`), /more than one file/);
  assert.throws(() => parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@\n a\n'), /ends inside a hunk/);
  assert.throws(() => parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n a\n?b\n'), /ends before/);
});
