// Pushes, for every file a repo under the root has changed, its diff against
// HEAD and against the merge-base with the base branch. It finds the repos at
// the root and one and two levels under it, so a task spanning several repos
// is reviewed from their parent folder.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const POLL_MS = 3000;
const MAX_BUFFER = 16 * 1024 * 1024;
const MAX_FILES = 300;
const SKIP_DIRS = new Set(['node_modules', 'target', 'build', 'dist', 'vendor']);

/** git with fixed arguments in `cwd`; `ok` lists the exit codes that are answers, not failures. */
function git(cwd, args, ok = [0]) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args],
      { cwd, maxBuffer: MAX_BUFFER, encoding: 'utf8', windowsHide: true },
      (err, stdout) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        if (ok.includes(code)) resolve(stdout);
        else reject(err);
      },
    );
  });
}

const isRepo = async (dir) => fs.stat(path.join(dir, '.git')).then(() => true, () => false);

/** The repos at the root and up to two levels under it, skipping dot folders and build output. */
export async function findRepos(root) {
  const found = [];
  const walk = async (dir, depth) => {
    if (await isRepo(dir)) return found.push(dir);
    if (depth === 2) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) await walk(path.join(dir, e.name), depth + 1);
    }
  };
  await walk(root, 0);
  return found;
}

const split0 = (out) => out.split('\0').filter(Boolean);

/** The branch a feature branch is measured from: the option, origin/HEAD, main, master. */
async function baseBranch(repo, option) {
  if (option) return option;
  const remote = (await git(repo, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], [0, 1]).catch(() => '')).trim();
  if (remote) return remote;
  for (const name of ['main', 'master']) {
    if ((await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], [0, 1]).catch(() => '')).trim()) return name;
  }
  return null;
}

/** What one repo looks like now: HEAD, the merge-base, and the files changed against each. */
export async function readRepo(repo, baseOption) {
  const head = (await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1])).trim() || null;
  const untracked = split0(await git(repo, ['ls-files', '--others', '--exclude-standard', '-z']));
  const changedSince = async (rev) => (rev ? split0(await git(repo, ['diff', '--name-only', '-z', rev, '--'])) : []);
  const base = head ? await baseBranch(repo, baseOption) : null;
  const mergeBase = base ? (await git(repo, ['merge-base', 'HEAD', base], [0, 1]).catch(() => '')).trim() || null : null;
  return {
    head,
    base,
    mergeBase: mergeBase === head ? null : mergeBase,
    untracked,
    sinceHead: [...(await changedSince(head)), ...untracked],
    sinceBase: mergeBase && mergeBase !== head ? [...(await changedSince(mergeBase)), ...untracked] : [],
  };
}

/** One file's diff against `rev`, or against nothing when git does not track it. */
export async function diffOf(repo, file, rev, untracked) {
  if (untracked) return git(repo, ['diff', '--no-index', '--no-ext-diff', '--', '/dev/null', file], [0, 1]);
  return git(repo, ['diff', '--no-ext-diff', rev, '--', file]);
}

export async function activate(api) {
  const root = api.app.root;
  const repos = await findRepos(root);
  if (repos.length === 0) api.log.info('no git repo at the root or two levels under it');
  // rel --> Set(baseline) this plugin has pushed, so what is no longer changed is cleared
  const pushed = new Map();
  const signatures = new Map();
  let queue = Promise.resolve();
  const serial = (job) => (queue = queue.then(job, job).catch((err) => api.log.warn(err.message)));

  const relOf = (repo, file) => path.relative(root, path.join(repo, file)).split(path.sep).join('/');

  async function pushFile(repo, state, file) {
    const rel = relOf(repo, file);
    const untracked = state.untracked.includes(file);
    const done = [];
    const wants = [
      ['head', state.head, state.sinceHead, 'Since last commit', `HEAD ${state.head?.slice(0, 7) ?? '(no commit)'}`],
      [`base:${state.base}`, state.mergeBase, state.sinceBase, `Since ${state.base}`, `merge-base ${state.mergeBase?.slice(0, 7)}`],
    ];
    for (const [baseline, rev, list, label, note] of wants) {
      if (!list.includes(file) || (!rev && !untracked)) continue;
      const diff = await diffOf(repo, file, rev, untracked);
      if (!diff.includes('\n@@ ')) continue; // binary, or a mode change only
      try {
        await api.diffs.set(rel, baseline, diff, { label, note });
        done.push(baseline);
      } catch (err) {
        api.log.warn(`${rel}: ${err.message}`);
      }
    }
    return done.map((b) => [rel, b]);
  }

  async function refreshRepo(repo) {
    const state = await readRepo(repo, api.options.base);
    const files = [...new Set([...state.sinceHead, ...state.sinceBase])];
    if (files.length > MAX_FILES) api.log.warn(`${repo}: ${files.length} changed files, showing the first ${MAX_FILES}`);
    const now = new Map();
    for (const file of files.slice(0, MAX_FILES)) {
      for (const [rel, baseline] of await pushFile(repo, state, file)) now.set(rel, new Set([...(now.get(rel) ?? []), baseline]));
    }
    const prefix = path.relative(root, repo).split(path.sep).join('/');
    for (const [rel, baselines] of pushed) {
      const inRepo = prefix === '' || rel.startsWith(`${prefix}/`);
      if (!inRepo) continue;
      for (const b of baselines) if (!now.get(rel)?.has(b)) api.diffs.clear(rel, b);
      if (now.has(rel)) pushed.set(rel, now.get(rel));
      else pushed.delete(rel);
    }
    for (const [rel, baselines] of now) pushed.set(rel, baselines);
  }

  const signatureOf = async (repo) =>
    (await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], [0, 1])) + (await git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));

  async function poll() {
    for (const repo of repos) {
      const sig = await signatureOf(repo).catch(() => null);
      if (sig === null || sig === signatures.get(repo)) continue;
      signatures.set(repo, sig);
      await refreshRepo(repo);
    }
  }

  await serial(poll);
  const timer = setInterval(() => void serial(poll), POLL_MS);
  timer.unref?.();
  api.subscriptions.push({ dispose: () => clearInterval(timer) });
  // A file edited again changes no status line, so the core's watch is what says so.
  api.diffs.onFileChange((rel) => {
    const repo = repos.find((r) => {
      const prefix = path.relative(root, r).split(path.sep).join('/');
      return prefix === '' || rel.startsWith(`${prefix}/`);
    });
    if (repo) void serial(() => refreshRepo(repo));
  });
}
