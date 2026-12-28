import { test } from 'node:test';
import assert from 'node:assert/strict';

import { anchorLine } from '../src/comments/anchor.js';
import { passageChange } from '../src/comments/change.js';
import { diffLines } from '../src/shared/line-diff.js';
import { shortenQuote } from '../web/comments.js';

test('a long quote keeps both ends and never splits a character', () => {
  const quote = shortenQuote(`start ${'😀'.repeat(300)} end`);
  assert.ok(quote.startsWith('start 😀') && quote.endsWith('😀 end'));
  assert.ok(quote.isWellFormed?.() ?? true);
  assert.ok([...quote].length < 200);
});

test('a quote is found again in the source, past the marks markdown renders away, nearest its line hint', () => {
  const source = '# T\n\nsome **text** here\n\n- x\n- some text here\n';
  assert.equal(anchorLine(source, { location: 'line 3', quote: 'some text here' }), 3);
  assert.equal(anchorLine(source, { location: 'line 6', quote: 'some text here' }), 6);
  assert.equal(anchorLine(source, { location: 'line 1', quote: 'some text here' }), 3);
  assert.equal(anchorLine('new\nlines\nabove\nsome text\n', { location: 'line 1', quote: 'some text … gone' }), 4);
  assert.equal(anchorLine(source, { location: 'line 3', quote: 'not there' }), null);
});

test('a quote that repeats a hundred thousand times is anchored without visiting every one', () => {
  const source = `${'1,1\n'.repeat(100_000)}x\n`;
  const started = performance.now();
  assert.equal(anchorLine(source, { location: 'line 50000', quote: '1' }), 50000);
  assert.ok(performance.now() - started < 2000);
});

test('the line diff is minimal and reproduces the new text', () => {
  const apply = (a, b, hunks) => {
    const out = [];
    let i = 0;
    for (const h of hunks) {
      out.push(...a.slice(i, h.oldStart - 1), ...b.slice(h.newStart - 1, h.newStart - 1 + h.newLines));
      i = h.oldStart - 1 + h.oldLines;
    }
    return [...out, ...a.slice(i)];
  };
  for (let n = 0; n < 500; n++) {
    const random = () => Array.from({ length: (n * 7) % 13 }, (_, i) => 'abc'[(n * 31 + i * i) % 3]);
    const a = random();
    const b = random().reverse();
    assert.deepEqual(apply(a, b, diffLines(a, b)), b);
  }
  const edits = diffLines([...'abcabba'], [...'cbabac']).reduce((sum, h) => sum + h.oldLines + h.newLines, 0);
  assert.equal(edits, 5);
});

test('the change shown for a comment is the hunks around its passage, and says when the passage itself is untouched', () => {
  const before = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven'].join('\n');
  const fixed = before.replace('three', 'THREE').replace('eleven', 'ELEVEN');
  const change = passageChange(before, fixed, { location: 'line 3', quote: 'three' });
  assert.equal(change.unchanged, false);
  assert.deepEqual(change.hunks.map((h) => h.lines.map((l) => l.kind + l.text)), [[' one', ' two', '-three', '+THREE', ' four', ' five', ' six']]);

  const elsewhere = passageChange(before, before.replace('six', 'SIX'), { location: 'line 3', quote: 'three' });
  assert.equal(elsewhere.unchanged, true);
  assert.equal(elsewhere.hunks.length, 1, 'three lines away is still shown');
  assert.equal(passageChange(before, before, { location: 'line 3', quote: 'three' }).unchanged, true);
});
