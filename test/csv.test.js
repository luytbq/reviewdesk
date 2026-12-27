import { test } from 'node:test';
import assert from 'node:assert/strict';

import { detectDelimiter, parseCsv, renderCsv } from '../plugins/csv/csv.js';

const cells = (source) => parseCsv(source).map((r) => r.cells);

test('quoted fields keep delimiters, doubled quotes and line breaks', () => {
  assert.deepEqual(cells('a,b\n"x, y","say ""hi"""\n"one\ntwo",z\n'), [
    ['a', 'b'],
    ['x, y', 'say "hi"'],
    ['one\ntwo', 'z'],
  ]);
});

test('each record carries the source lines it spans', () => {
  const records = parseCsv('a,b\n"one\ntwo",z\n\nlast,row\n');
  assert.deepEqual(records.map(({ line, lineEnd }) => [line, lineEnd]), [[0, 1], [1, 3], [4, 5]]);
});

test('CRLF, a BOM and empty edge cells are read as data', () => {
  assert.deepEqual(cells('\uFEFFa,b,c\r\n,"x",\r\n1,2,'), [['a', 'b', 'c'], ['', 'x', ''], ['1', '2', '']]);
});

test('a quote inside an unquoted field is text, and an unclosed one ends with the file', () => {
  assert.deepEqual(cells('5" pipe,b\nc,"d\ne'), [['5" pipe', 'b'], ['c', 'd\ne']]);
});

test('the delimiter is the one the first record uses outside quotes', () => {
  assert.equal(detectDelimiter('"a,b,c";d\n'), ';');
  assert.equal(detectDelimiter('a\tb\n'), '\t');
  assert.equal(detectDelimiter('single\n'), ',');
});

test('markup in a cell is shown as text', () => {
  const { html } = renderCsv('a\n<img src=x onerror=alert(1)><!-- x -->\n', 'x.csv');
  assert.doesNotMatch(html, /<img|<!--/);
  assert.match(html, /&lt;img src=x/);
});

test('a table past the cell limit is cut and says so', () => {
  const source = 'a,b\n1,2\n3,4\n5,6\n';
  assert.doesNotMatch(renderCsv(source, 'x.csv', 8).html, /csv-note"/);
  const { html } = renderCsv(source, 'x.csv', 4);
  assert.match(html, /first 2 of 4 rows/);
  assert.equal(html.match(/<tr /g).length, 2);
});
