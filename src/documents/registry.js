/** No file type may ask for more: a document is read whole into memory. */
export const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

const baseName = (rel) => rel.slice(rel.lastIndexOf('/') + 1);

/**
 * The file types the loaded plugins declare, and the only thing that decides
 * whether Reviewdesk shows, searches, opens or writes a file. It reasons about
 * names, not places: a path from the network goes through safeResolve first.
 */
export class FileTypeRegistry {
  #types = [];
  #renderers = new Map();

  /** The first type to claim a file keeps it. */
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
  match(rel) {
    const name = baseName(rel);
    const lower = name.toLowerCase();
    return this.#types.find((t) => t.names.includes(name) || t.extensions.some((ext) => lower.endsWith(ext))) ?? null;
  }

  render(type, doc) {
    return this.#renderers.get(type.id)(doc);
  }

  /** What /api/config tells the page. */
  describe() {
    return this.#types.map(({ id, title, extensions, names, editable }) => ({ id, title, extensions, names, editable }));
  }
}
