/**
 * Where a comment's quote now stands in its document's source, as the line the
 * comment records. The page finds the passage in what it renders; this finds
 * it in the source, so the line hint in the comment file keeps up with a
 * document edited outside the page.
 *
 * Matching drops whitespace and the inline marks markdown renders away (* _ `
 * ~), since the quote is rendered text. A quote shortened to its two ends is
 * looked for by its head. Of several occurrences, the one nearest the line
 * hint wins; only the nearest after and the nearest before it are looked at,
 * since a short value can occur a hundred thousand times in a table.
 */
const ELLIPSIS = ' … ';
const DROPPED = /[\s*_`~]/;

export function anchorLine(source, comment) {
  const hint = Number(/^line (\d+)$/.exec(comment.location)?.[1] ?? 0);
  const head = comment.quote.split(ELLIPSIS)[0];
  const needle = [...head].filter((ch) => !DROPPED.test(ch)).join('');
  if (needle === '' || hint === 0) return null;

  let squashed = '';
  const lineAt = [];
  let line = 1;
  for (const ch of source) {
    if (ch === '\n') line++;
    if (DROPPED.test(ch)) continue;
    squashed += ch;
    for (let i = 0; i < ch.length; i++) lineAt.push(line);
  }

  const hintAt = lineAt.findIndex((l) => l >= hint);
  const from = hintAt === -1 ? squashed.length : hintAt;
  const after = squashed.indexOf(needle, from);
  const before = from === 0 ? -1 : squashed.lastIndexOf(needle, from - 1);
  const candidates = [after, before].filter((i) => i !== -1);
  if (candidates.length === 0) return null;
  const distance = (i) => Math.abs(lineAt[i] - hint);
  return lineAt[candidates.reduce((best, i) => (distance(i) < distance(best) ? i : best))];
}
