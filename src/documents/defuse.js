/**
 * The core's last word on every renderer's html before it reaches the page.
 * The page's CSP already keeps scripts dead; what remains are the tags that
 * act on the whole page without one: style restyles reviewdesk itself, meta
 * can redirect, link can pull a stylesheet. Any element can also reach the top
 * layer, above every z-index and outside #doc's paint containment: popover,
 * opened without a script by popovertarget, a hover through interestfor, or a
 * dialog's showModal through command and commandfor. Such a tag is shown as
 * written instead of taking effect.
 *
 * The markdown plugin does the same for its own html, where it knows which
 * html came from the document; this pass holds every other renderer, an
 * outside plugin's included, to the rule. Comments are stepped over, and
 * quoted attribute values are matched whole, so a > inside one neither ends
 * the tag early nor hides an attribute after it.
 */
const TAG_RE = /<!--[\s\S]*?-->|<\/?([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const PAGE_TAGS = new Set(['style', 'meta', 'link']);
const TOP_LAYER_ATTR_RE = /[\s"'](?:popover|popovertarget|popovertargetaction|interestfor|commandfor|command)(?=[\s=/>]|$)/i;

const escapeHtml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function defusePageTags(html) {
  return html.replace(TAG_RE, (m, name) => {
    if (m.startsWith('<!--')) return m;
    if (PAGE_TAGS.has(name.toLowerCase())) return escapeHtml(m);
    const attrs = m.replace(/"[^"]*"|'[^']*'/g, '""');
    return TOP_LAYER_ATTR_RE.test(attrs) ? escapeHtml(m) : m;
  });
}
