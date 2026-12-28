/**
 * The quote a review comment carries: the passage selected on the page, made
 * fit for one line of the comment file. No DOM in here, so node can test it.
 */

const QUOTE_HEAD = 120;
const QUOTE_TAIL = 60;
export const ELLIPSIS = ' … ';

/** One line, and short enough to read: a long passage keeps its two ends. */
export function shortenQuote(text) {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  if (chars.length <= QUOTE_HEAD + QUOTE_TAIL) return chars.join('');
  return chars.slice(0, QUOTE_HEAD).join('').trimEnd() + ELLIPSIS + chars.slice(-QUOTE_TAIL).join('').trimStart();
}
