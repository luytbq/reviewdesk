import { posix } from 'node:path';

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

export const formatSize = (bytes) => {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let n = bytes / 1024;
  let unit = 0;
  while (n >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[unit]}`;
};

/**
 * An image is shown from /files, which serves it under a sandbox. A pdf
 * cannot be framed in the page, whose policy forbids frames and objects, so
 * it opens in the browser's own viewer in a tab of its own. Neither has lines,
 * so a comment is a remark on the whole file.
 *
 * @param {string} mount  the url mount point, '' or '/docs'
 */
export function renderMedia(relPosix, size, mount = '') {
  const name = posix.basename(relPosix);
  const url = `${mount}/files/${encodePath(relPosix)}`;
  const facts = `<p class="media-facts">${escapeHtml(name)} · ${formatSize(size)}</p>`;
  const page = { title: name, headings: [], hasMermaid: false };
  if (posix.extname(name).toLowerCase() === '.pdf') {
    return {
      ...page,
      html: `<div class="media-view media-pdf">${facts}<p><a class="media-open" href="${escapeHtml(url)}" target="_blank" rel="noopener">Open the PDF in a new tab</a></p></div>`,
    };
  }
  return { ...page, html: `<figure class="media-view media-image"><img src="${escapeHtml(url)}" alt="${escapeHtml(name)}">${facts}</figure>` };
}
