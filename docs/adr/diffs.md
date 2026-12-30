# Diffs in the file

How Reviewdesk shows what changed in a document, so the reader reviews an edit inside the whole file and comments on it like any other passage.

## A change is shown inside the file it changes, never as a separate patch

Status: Accepted

A document that has a diff opens as itself: the file type's own renderer draws it, so Java and Go keep their highlighting, outline and folds. On top of that the page marks each changed line: a line the diff adds is marked added, a line that replaces removed ones is marked changed, and the removed lines are drawn as dimmed rows in front of the line that follows them. A removed row has no number and holds no text node (its words are drawn by css), so a selection or a copy never takes it in and it is never counted as a line. A click on one starts a comment on it (below).

Marks need one block per source line, which is what the text, java and go plugins draw. A type whose blocks cover several lines (markdown, csv) gets the changed marks on every block that holds a changed line, and no removed rows, since there is no line between two blocks to put them on.

Why: the reader wants to judge an edit with the code around it, with the type's own help (outline, folds), and to comment on the real file. A patch shows only hunks, and a comment on a patch is a comment on another file.

## Plugins push diffs, and the core keeps no versions

Status: Accepted

The core is a passive store. A plugin with the diffs.write capability calls api.diffs.set(path, baseline, diff, { label, note }) and api.diffs.clear(path, baseline), where:

1. path is a file under the root, in the root-relative posix spelling the page uses. A diff of a path no file type opens as text (a secret file, an image, an unclaimed extension) is kept but never listed or served. The type is asked when serving, not when pushing, because plugins activate in the plugin file's order and a pusher may come before the type that opens its file.
2. baseline is an id the plugin chooses, ^[a-z0-9][a-z0-9:._-]{0,63}$, for example head or base:main. Two plugins may push the same path under different baselines.
3. diff is a unified diff of that one file, as git diff and diff -u print it: headers are skipped, the hunks are read, and a diff naming more than one file is refused. At most 1 MiB.
4. label (up to 60 characters) is what the page's picker shows, note (up to 500) is shown beside it.

The store lives in memory: a plugin that keeps state pushes again when it activates. The core never computes a diff and never stores a base version.

When the page asks for a document, the core checks every diff against the current text: the context and added lines of each hunk must read the same at their new-side line numbers. A diff that does not match is sent as stale, with no marks, and the page says so. Every file with a diff is watched; when it changes the core tells the plugins through api.diffs.onFileChange(listener(path)), so they push again.

The page offers a picker of the baselines pushed for the open document, plus "no diff". The last choice is remembered in the browser and applies to any document that has that baseline (or to every document, when it was no diff); otherwise the first baseline in push order is shown. The explorer shows a Changes block above the tree, listing every path that has a diff; it refreshes on a diffs-changed event on /api/events.

Why push: only a plugin knows when a change is worth showing (a turn ended, a commit landed, a file was chosen for review). A core that pulled would have to guess when to ask, which is knowing too much. Why unified diff: every tool already writes it, so a plugin never learns a Reviewdesk format. Why no versions in the core: which base a change is measured from is the plugin's business, and keeping bases would make the core a version store.

Consequences: a restart of reviewdesk empties the store until the plugins push again. A diff for a document the page has not reloaded since is checked when it is next served.

## The reader says "Done reviewing", and the plugin that pushed the diffs takes them down

Status: Accepted

The Changes block groups its files by what was pushed together: one group per plugin, baseline and label, headed by the label and the root its files are in. A group whose plugin listens offers a "✓ Done" button on its header; each file offers "Done reviewing" on right-click, and so do the rows picked with ctrl- and shift-click, a selection of its own since a file pushed under two baselines is two rows, and the block's header "Done with all". After a click the page says how many diffs it hid and that the files are unchanged, and asks nothing first, since nothing is lost: the code is untouched and the plugin can push again.

The core does not drop the diffs itself, since the plugin that pushed them owns them and may hold more (the Claude plugin keeps copies of patches and roots it added). POST /api/diffs/done { items: [{ path, baseline }] }, under every lock a write wears, hands each plugin its own items through the listener it gave api.diffs.onDone(listener({ baseline, paths })). A diff whose plugin gives no listener has no button: a plugin that recomputes its diffs, like git, would push it again a moment later. The Claude plugin drops the paths, keeps them out of a restore, and when a push has no file left, drops its copy and the roots no push needs, as rdk_clear_diff does.

Why the words: remove, clear, discard, delete, a trash can or a cross next to a list of changes all read as undoing the code, which this never does. The button names the reader's step, not what happens to the diff.

## A git plugin ships for the bases git knows

Status: Accepted

plugins/git, shipped and off until rdk plugin enable git, finds the repos at the root and one and two levels under it, so a task that spans several repos is reviewed from their parent folder. For every file it finds changed it pushes:

1. head, "Since last commit": the diff against HEAD, an untracked file against nothing.
2. base:<branch>, "Since <branch>": the diff against the merge-base with the base branch, for a feature branch that runs over several commits and days. The branch is the plugin option base, or else the repo's origin/HEAD, or else main or master, whichever exists.

It runs git with execFile and fixed arguments in the repo's folder, recomputes when the repo's status or HEAD changes (checked every 3 seconds) or when the core reports a file change, and clears the diffs of a file that no longer differs.

Why off by default: it starts git processes in whatever folder rdk serves.

## A comment on removed lines stands on them while they are shown, and on the line after them otherwise

Status: Accepted

A click on a removed row opens the composer with that row's text as the quote. The comment is stored like any other, on the real line that follows the removed rows, with the removed marker in its heading (comments.md). The core never looks for its quote in the file, since the file no longer holds it: the line follows the document through the comment-time snapshot, the way a lost comment's does.

On the page the card stands beside the removed rows of that line, marking them, as long as the diff on show still has rows before that line holding the quote. Otherwise (another baseline, no diff, the diff pushed again without those rows, a restart before the plugin pushed again) the card stands at the line itself, labelled "On removed lines" with the quote. A comment on removed lines is never deleted because its rows went away.

Why: a reviewer asks most often about what an edit took out, and the rows are what they see. A removed row lives only as long as a diff, while a comment lives until the reader closes it, so the comment needs a place that outlasts the rows.

## Claude runs the diff, and the Claude plugin hands it to the core

Status: Accepted

The reader asks Claude, mid session, to put the code changes up for review against a baseline ("since prod"). Which repos, which ref, which files, whether uncommitted and untracked files count: Claude decides, by the rdk-code-review skill, and runs git diff itself. The git plugin plays no part in it.

1. Claude writes the patch of one repo to a file and calls the dock's tool rdk_show_diff(repo, patch, baseline, label, note). The diff never passes through Claude's tokens, so a long one costs nothing and cannot be miscopied.
2. The dock hands the call to the Claude plugin through the status file. The plugin adds the repo as a root (roots.md), splits the patch by file, and pushes each file's diff under the baseline. A second call for the same repo and baseline replaces all of the first, so a file no longer in the patch leaves Changes.
3. The plugin copies each patch into the session folder, and on activate adds the roots and pushes the diffs again, so a restart of rdk keeps the review. A file changed since is shown stale until Claude pushes again.
4. After editing a file under review, Claude runs the same diff and calls the tool again; the tool's answer repeats the command it should use.
5. rdk_clear_diff(repo?, baseline?) drops what Claude pushed, the copies with it, and every root left with no diff. Otherwise the diffs stay until the session ends; "No diff" in the picker hides them.

Claude chooses the files but never cuts a hunk out of a file's diff, since a hidden hunk is an edit the reader never sees. A comment the reader sends on such a file reaches Claude with the file's absolute path and the location the file type gives, and with "on the removed lines before" when it is on removed rows.

Why: Claude already knows the task, the repos and what "prod" means for them, and can ask when it does not; a plugin would have to guess. The core stays what it was: it takes a call and shows it.
