/** No file type may ask for more: a document is read whole into memory. */
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

import { isSecretName } from '../workspace/secrets.js';
import { defusePageTags } from './defuse.js';

const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

const claimsOf = (type) => [...type.extensions, ...type.names];
const claimed = (type, name) => type.names.includes(name) || type.extensions.some((ext) => name.toLowerCase().endsWith(ext));

/**
 * The file types the loaded plugins declare, and the only thing that decides
 * whether Reviewdesk shows, searches, opens or writes a file. It reasons about
 * names, not places: a path from the network goes through safeResolve first.
 */
export class FileTypeRegistry {
  #types = [];
  #renderers = new Map();
  /** False only under --serve-secrets: a secret file is no document, whoever claims it. */
  blockSecrets = true;

  /**
   * Types are added in plugin list order, and the last to claim a file opens
   * it: a plugin added after a shipped one takes its files, without the
   * shipped one having to be disabled.
   */
  add(type) {
    this.#types.push(type);
  }

  setRenderer(id, render) {
    this.#renderers.set(id, render);
  }

  removeRenderer(id) {
    this.#renderers.delete(id);
  }

  hasRenderer(id) {
    return this.#renderers.has(id);
  }

  /** The type that opens this file, or null when no plugin claims it. */
  /** True when `name` is a secret file this registry must not hand to any type. */
  isBlocked(name) {
    return this.blockSecrets && isSecretName(name);
  }

  match(rel) {
    const name = baseName(rel);
    if (this.isBlocked(name)) return null;
    return this.#types.findLast((t) => claimed(t, name)) ?? null;
  }

  /** Each extension or name of `type` some earlier type already claims: { id, claim }. */
  overlaps(type) {
    const out = [];
    for (const claim of claimsOf(type)) {
      const sample = claim.startsWith('.') ? `x${claim}` : claim;
      const earlier = this.#types.findLast((t) => claimed(t, sample));
      if (earlier) out.push({ id: earlier.id, claim });
    }
    return out;
  }

  async render(type, doc) {
    const out = await this.#renderers.get(type.id)(doc);
    return { ...out, html: defusePageTags(String(out?.html ?? '')) };
  }

  /** What /api/config tells the page. */
  describe() {
    return this.#types.map(({ id, title, extensions, names, editable, style }) => ({ id, title, extensions, names, editable, style: style ?? null }));
  }
}
