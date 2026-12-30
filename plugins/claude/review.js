// The diffs Claude puts up for review: it runs git diff itself, writes the patch
// to a file and asks, through the dock, for it to be shown. This half adds the
// repo as a root, pushes each file's diff, and keeps a copy of every patch in
// the session folder, so a restart of rdk shows the review again.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { splitPatch } from '../../src/shared/unified-diff.js';

const MAX_PATCH_BYTES = 16 * 1024 * 1024;
const INDEX = 'index.json';

/**
 * @param {object} api  the plugin's api, with diffs and roots
 * @param {string} folder  the session folder, the dock's, never served
 */
export function createReview(api, folder) {
  const dir = path.join(folder, 'diffs');
  // one entry per repo and baseline: { repo, baseline, label, note, copy, paths, done }
  // done: the page paths the reader is done reviewing, left out of a restore
  let entries = [];
  let queue = Promise.resolve();
  const serial = (job) => {
    const run = queue.then(job, job);
    queue = run.catch(() => {});
    return run;
  };

  const save = async () => {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(dir, `${INDEX}.tmp`), JSON.stringify(entries.map(({ paths, ...kept }) => kept)));
    await fs.rename(path.join(dir, `${INDEX}.tmp`), path.join(dir, INDEX));
  };

  /** Push every file of `text` under its root; resolves to the pushed paths and the skipped ones. */
  async function push(repo, baseline, text, { label, note, done = [] }) {
    const root = await api.roots.add(repo);
    const pushed = [];
    const skipped = [];
    for (const part of splitPatch(text)) {
      const rel = `${root}/${part.path}`;
      if (done.includes(part.path)) continue;
      try {
        await api.diffs.set(rel, baseline, part.diff, { label, note });
        pushed.push(rel);
      } catch (err) {
        skipped.push(`${part.path}: ${err.message}`);
      }
    }
    return { root, pushed, skipped };
  }

  /** Drop what an entry pushed, its copy, and the roots no entry still needs. */
  async function drop(gone) {
    for (const entry of gone) {
      for (const rel of entry.paths ?? []) api.diffs.clear(rel, entry.baseline);
      await fs.rm(path.join(dir, entry.copy), { force: true });
    }
    entries = entries.filter((e) => !gone.includes(e));
    const needed = new Set(entries.map((e) => e.root));
    for (const { label } of api.roots.list()) if (!needed.has(label)) api.roots.remove(label);
  }

  return {
    show: (call) =>
      serial(async () => {
        const repo = typeof call.repo === 'string' ? call.repo : '';
        const patchFile = typeof call.patch === 'string' ? call.patch : '';
        const baseline = typeof call.baseline === 'string' ? call.baseline : '';
        if (!path.isAbsolute(repo) || !path.isAbsolute(patchFile)) throw new Error('repo and patch must be absolute paths');
        const stat = await fs.stat(patchFile).catch(() => null);
        if (!stat?.isFile()) throw new Error(`no patch file at ${patchFile}`);
        if (stat.size > MAX_PATCH_BYTES) throw new Error('a patch is at most 16 MiB');
        const text = await fs.readFile(patchFile, 'utf8');
        const label = typeof call.label === 'string' ? call.label : baseline;
        const note = typeof call.note === 'string' ? call.note : '';

        const before = entries.filter((e) => e.repo === repo && e.baseline === baseline);
        const { root, pushed, skipped } = await push(repo, baseline, text, { label, note });
        // what the earlier patch showed and this one does not
        for (const entry of before) for (const rel of entry.paths ?? []) if (!pushed.includes(rel)) api.diffs.clear(rel, baseline);
        for (const entry of before) await fs.rm(path.join(dir, entry.copy), { force: true });
        entries = entries.filter((e) => !before.includes(e));

        const copy = `${crypto.createHash('sha256').update(`${repo}\0${baseline}`).digest('hex').slice(0, 16)}.patch`;
        await fs.mkdir(dir, { recursive: true, mode: 0o700 });
        await fs.writeFile(path.join(dir, copy), text, { mode: 0o600 });
        entries.push({ repo, root, baseline, label, note, copy, paths: pushed });
        await save();
        if (pushed.length === 0) await drop(entries.filter((e) => e.copy === copy));
        return { root, pushed, skipped };
      }),

    clear: (call) =>
      serial(async () => {
        const repo = typeof call.repo === 'string' && call.repo !== '' ? call.repo : null;
        const baseline = typeof call.baseline === 'string' && call.baseline !== '' ? call.baseline : null;
        const gone = entries.filter((e) => (repo === null || e.repo === repo) && (baseline === null || e.baseline === baseline));
        const paths = gone.flatMap((e) => e.paths ?? []);
        await drop(gone);
        await save();
        return { cleared: paths };
      }),

    /** On activate: the roots and diffs the session had, from the copies. */
    restore: () =>
      serial(async () => {
        let kept = [];
        try {
          kept = JSON.parse(await fs.readFile(path.join(dir, INDEX), 'utf8'));
        } catch {
          return;
        }
        for (const entry of Array.isArray(kept) ? kept : []) {
          try {
            const text = await fs.readFile(path.join(dir, path.basename(String(entry.copy))), 'utf8');
            const { root, pushed } = await push(entry.repo, entry.baseline, text, entry);
            entries.push({ ...entry, root, paths: pushed });
          } catch (err) {
            api.log.warn(`cannot show the review of ${entry?.repo} again: ${err.message}`);
          }
        }
        await save();
      }),

    /** "Done reviewing" from the page: hide those files; a push with none left goes like rdk_clear_diff. */
    done: ({ baseline, paths }) =>
      serial(async () => {
        for (const entry of entries.filter((e) => e.baseline === baseline)) {
          const mine = (entry.paths ?? []).filter((rel) => paths.includes(rel));
          if (mine.length === 0) continue;
          for (const rel of mine) api.diffs.clear(rel, baseline);
          entry.paths = entry.paths.filter((rel) => !mine.includes(rel));
          entry.done = [...(entry.done ?? []), ...mine.map((rel) => rel.slice(entry.root.length + 1))];
        }
        await drop(entries.filter((e) => e.baseline === baseline && e.paths.length === 0));
        await save();
      }),

    /** The absolute path of a page path under a root this review added, or null. */
    fileOf(rel) {
      const root = api.roots.list().find((r) => rel.startsWith(`${r.label}/`));
      return root ? path.join(root.path, ...rel.slice(root.label.length + 1).split('/')) : null;
    },
  };
}
