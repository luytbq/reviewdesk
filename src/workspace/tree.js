import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { isContained } from './paths.js';

export const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  'vendor',
  '__pycache__',
]);

const MAX_DEPTH = 12;
const MAX_FILES = 5000;
const CACHE_MS = 1000;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a.name, b.name);

async function walk(root, absDir, relDir, depth, state) {
  if (depth > state.maxDepth) return [];

  let entries;
  try {
    entries = await fs.readdir(absDir, { withFileTypes: true });
  } catch {
    return []; // unreadable directory: skip it rather than fail the whole tree
  }

  const dirs = [];
  const files = [];

  for (const entry of entries) {
    if (state.fileCount >= state.maxFiles) {
      state.truncated = true;
      break;
    }

    const abs = path.join(absDir, entry.name);
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const stat = await fs.stat(abs);
        isDir = stat.isDirectory();
        isFile = stat.isFile();
        // notes.md linked to .env is .env: the routes refuse it, so the tree and search must not show it
        if (isFile && state.fileTypes.isBlocked(path.basename(await fs.realpath(abs)))) continue;
      } catch {
        continue; // broken link
      }
    }

    if (isDir) {
      if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;

      let real;
      try {
        real = await fs.realpath(abs);
      } catch {
        continue;
      }
      if (!isContained(path, root, real)) continue; // symlink pointing out of the tree
      if (state.visited.has(real)) continue; // symlink cycle
      state.visited.add(real);

      const children = await walk(root, abs, rel, depth + 1, state);
      if (children.length > 0) {
        dirs.push({ name: entry.name, path: rel, type: 'dir', children });
      }
    } else if (isFile) {
      if (!state.fileTypes.match(entry.name)) continue;
      state.fileCount++;
      files.push({ name: entry.name, path: rel, type: 'file' });
    }
  }

  dirs.sort(byName);
  files.sort(byName);
  return [...dirs, ...files];
}

/**
 * The tree of files some plugin opens. Directories whose whole subtree holds
 * none are pruned, so the explorer never shows a branch that leads nowhere.
 *
 * @param {{ match(rel: string): object | null, isBlocked(name: string): boolean }} fileTypes
 */
export async function buildTree(root, fileTypes, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES, mounts = [] } = {}) {
  const state = {
    fileCount: 0,
    truncated: false,
    visited: new Set([root]),
    fileTypes,
    maxDepth,
    maxFiles,
  };
  const own = await walk(root, root, '', 0, state);
  // An added root stands first, as a folder named by its label; an entry of the
  // first root created later under the same name is hidden behind it.
  const added = [];
  for (const { label, abs } of mounts) {
    state.visited.add(abs);
    added.push({ name: label, path: label, type: 'dir', mount: true, children: await walk(abs, abs, label, 0, state) });
  }
  const labels = new Set(mounts.map((m) => m.label));
  const children = [...added, ...own.filter((c) => !labels.has(c.name))];
  return {
    name: path.basename(root),
    path: '',
    root, // the client keys its per-project ui state off this
    type: 'dir',
    children,
    fileCount: state.fileCount,
    truncated: state.truncated,
  };
}

function addCounts(node, counts) {
  for (const child of node.children) {
    if (child.type === 'dir') addCounts(child, counts);
    else if (counts.get(child.path) > 0) child.comments = counts.get(child.path);
  }
}

let cache = null;

/**
 * storedCounts gives path to number of comments in the comment file.
 *
 * Cached for a second, with an ETag so the client's 10s poll costs a 304.
 */
export async function getTree(root, fileTypes, storedCounts = async () => new Map(), mounts = []) {
  const now = Date.now();
  const key = JSON.stringify(mounts.map((m) => [m.label, m.abs]));
  if (cache && cache.root === root && cache.key === key && cache.fileTypes === fileTypes && now - cache.at < CACHE_MS) return cache.value;

  const tree = await buildTree(root, fileTypes, { mounts });
  addCounts(tree, await storedCounts());
  const json = JSON.stringify(tree);
  const etag = `"${createHash('sha1').update(json).digest('base64url').slice(0, 16)}"`;

  cache = { root, key, fileTypes, at: now, value: { tree, json, etag } };
  return cache.value;
}

export function clearTreeCache() {
  cache = null;
}
