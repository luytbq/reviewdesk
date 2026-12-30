# Comments

## Every comment lives in one file, never inside the document

Status: Accepted

Every comment on every document type, markdown included, lives in .reviewdesk/comments.md under the root Reviewdesk serves. .reviewdesk holds a .gitignore containing the single line "*", so running Reviewdesk on a repo does not dirty it. Snapshots of a document's content at comment time and at resolve time live in .reviewdesk/snapshots, named by content hash. markdown-explorer's inline comments (an HTML comment line inside the file) are not read.

Built so far: every type, markdown included, uses the comment file (src/comments/store.js), with creating, editing, deleting, handling, accepting and reopening. A snapshot is written when a comment is made and when it is handled, named by the full sha256 of the content and looked up by the 8-character version the comment carries. A snapshot no comment names any more is deleted on the next change that drops one.

Why: inline comments do not work for other file types (JSON has no comment syntax, inserting into code changes the code, a binary file has nowhere to insert), and cannot hold a comment's state. Keeping inline for markdown and a sidecar for the rest means two read and write paths, two formats and two test suites. One JSONL file per document in a tree mirroring the documents is hard to operate (many files, empty directories, orphans when a document is renamed from outside) and hard for a person to read.

Consequences:
1. Source files stay clean; md-to-docx no longer has to strip comments.
2. Comments no longer travel with the file: sending a .md file to someone does not send its comments.
3. Comments have to be re-anchored when a document changes, since they no longer move with the text.
4. Every add or resolve rewrites the whole file, which is negligible at a few hundred comments.
5. A remark on the whole file (location "whole file", no quote) is taken by every type through POST /api/comments with whole: true. It is never anchored, shows at the top of the document labelled "On the whole file", and its Show change compares versions only.

Security: comments planted in a cloned repo; see security.md, Comments.

## The comment file is markdown with a fixed syntax

Status: Accepted

1. Each document is a level-2 heading holding its relative path. Each comment is a level-3 heading.
2. A comment's heading line holds fields separated by a middle dot: id, location, author, time, version, the word removed when the comment is on removed lines of a diff (diffs.md), and the status once the comment is no longer open.
   1. Location: "line N", "whole file", or for a diff "<file in the diff> new|old side line N". The file type decides (document-types.md, A file type names the places its comments are on).
   2. Author: "user" for the user, "claude", or a plugin's name. Never an account name.
   3. Version: the first 8 characters of the sha256 of the document's content at comment time, after the letter v.
3. The consecutive "> " lines right under the heading are the quote. The rest, up to the next heading, is the body. A body line starting with # is written as \#.
4. Every reply is a paragraph starting with "**<author> · <time> · v<version>:**", its first line on the same line. The handler's note is one; a reopen is another, written by user, holding the reason or "Reopened". A body or reply line that would start with # or ** is written with a backslash in front. An author holds no middle dot and no asterisk.
5. The second line of the file is the format version, as the HTML comment "reviewdesk-comments 1". On an unknown version the core refuses to write.
6. When a hand-edited file breaks the syntax, the core reports the error and does not overwrite it.

```markdown
# Comments
<!-- reviewdesk-comments 1 -->

## docs/plan.md

### c_7f3a · line 42 · user · 2026-12-26 10:42 · v9b1e4c2 · fixed
> Run mdv with --plugin

What if an older mdv has no --plugin?

**claude · 2026-12-26 10:51 · v3c7d9e10:** Added a probe for --plugin-api; without it, run with no plugin.

### c_81d0 · whole file · user · 2026-12-26 10:45

Split section 6 into its own document

## changes/fix-origin.diff

### c_b7e2 · src/server.js new side line 336 · user · 2026-12-26 11:20 · vd1aa07e
> const expected = opts.origin ?? derive(req);

opts.origin needs validating as a URL at startup
```

Why: the file has three readers (the user, Claude, the core), so it must read well for a person and still parse line by line, without a new dependency. JSONL is hard for a person to read. YAML and TOML need a parser dependency.

Consequences: the parser is line based, touches no DOM, and is shared by the server, the page and the dock mod.

## A comment is anchored by its quote plus a line hint

Status: Accepted

When the quote occurs more than once, the occurrence nearest the line hint wins. When the quote is not found, the comment is unanchored and never deleted: its card stands at the line that took the passage's place, showing the quote it had. That line comes from following the passage through the line diff between the comment-time snapshot and the document now; the line hint, which stopped following the document when the quote was last found, is used only when the snapshot is gone. An open comment is labelled "This passage changed", since somebody else's edit took its passage; a handled one is not, since the edit that handled it is what took the passage, and its quote reads "Was: ...". While running, the core updates the line hint to where the comment re-anchored. The version tells whether the document changed since the comment was made, in which case the line hint is no longer trusted.

Built so far: the server anchors (src/comments/anchor.js) every time it serves a document's comments, and moves the line hint without telling the open pages, since they are being served that document at that moment; under --read-only it moves nothing. The quote is the rendered text, so the search ignores whitespace and the marks * _ ` ~, and a long quote shortened to its two ends around " … " is found by its first end. A new comment is anchored the same way, so a document that changed since the page rendered it still takes a comment whose quote is in it; one whose quote is gone is a 409.

Why: adding a prefix and suffix around the quote, as the W3C Web Annotation model does, makes the file heavier, and the line hint already tells duplicate quotes apart.

## Cards stand in a column right of the document when there is room

Status: Accepted

In a document pane at least 900px wide, the comment cards stand in a 300px column on the right of the document, inside the same scroller, each level with its passage. Cards that would overlap are pushed down in passage order. In a narrower pane, a phone included, each card is a block under its passage. The column takes width only from a document that has comments, and when it comes or goes the passage being read stays where it was on screen.

Why: cards between the paragraphs break up the text being reviewed, more so after a round in which every comment has a reply. A column always reserved would cost width in every document without comments. Below 900px the text needs the width more than the cards do.

Consequences: a card pushed down by the ones above it is no longer level with its passage; picking it in the Comments tab scrolls to the card itself when it is more than half a pane away.

## A comment goes through open, handled, closed and reopened

Status: Accepted

1. Open: just created.
2. Handled, with one of three outcomes: fixed, answered, declined (with a reason).
3. Closed: the user accepts the outcome. The comment leaves the comment file.
4. Reopened: the user disagrees. The comment returns to open and keeps its reply history.

The core records the document's version at resolve time and keeps a snapshot, so it can build the diff of the commented passage between comment time and resolve time. A "fixed" outcome whose passage did not change is flagged for the user to look at.

Built so far: a handled comment's card on the page says who handled it and how, lists the replies, and offers Accept, Reopen (with an optional reason) and Show change. Show change asks GET /api/comments/<id>/change for the lines around the passage, 3 lines of context, as they read in the comment-time and resolve-time snapshots (src/comments/change.js on src/shared/line-diff.js). The same comparison sets the "Marked fixed, but the passage reads the same" flag. Every change to the comment file, from whichever writer, reaches every open page as a comments-changed event on /api/events, so a comment Claude handles through its plugin shows without a reload.

Why: in markdown-explorer, resolving deletes the comment line, so once comments are sent there is no way to know how each one was handled.

Consequences: the review session plugin (plugins.md) builds on this lifecycle.

## Only the core writes the comment file; everyone else goes through its API

Status: Accepted

The ways to add and resolve comments:

1. The route POST /api/comments/<id>/resolve, taking the outcome and a note.
2. api.comments.resolve() for a plugin that declares the comments.resolve capability.
3. The reviewdesk_resolve_comment tool for Claude, registered by the dock mod and passed to the core through the Claude plugin.
4. The Accept and Reopen buttons on the page, for the user only.

Concurrent writes: an atomic write plus a version check on the comment file; the later writer gets a 409 and reads again.

Built so far:
1. Routes: POST /api/comments adds, PUT and DELETE /api/comments/<id> edit and delete, POST /api/comments/<id>/resolve takes {outcome, note}, POST /api/comments/<id>/accept closes, POST /api/comments/<id>/reopen takes {note}. All wear every lock of a write.
2. Inside one server the loader and the routes share one CommentStore, so every writer goes through one queue. The store reads the file again just before it writes and refuses the write if it changed meanwhile, which is how an edit by hand in between is kept.
3. A plugin's resolve is stamped with the plugin's name as handler; the route's with user.
4. The Claude plugin keeps a ledger, comments.json beside its status file, of the comments it sent and how many replies each had then. A comment is due when it is the user's, open, made in this session (see security.md, Comments), and its reply count differs from the ledger's. A send writes the due comments to batch-<id>.json beside the status file and asks the dock with a send-comments line; the ledger records them once the dock reports the request accepted, so a dropped prompt leaves them due. A reopen adds a reply, so a reopened comment is due again.
5. The dock reaches the plugin through a calls list in the status file: send, which starts a send as the page's button does, and resolve {comment, outcome, note}, which the plugin refuses unless it sent that comment. The plugin answers each call with a reply line carrying its id, and reports the due count with a pending line.

Why: if Claude or a plugin edited the comment file themselves, nothing would guarantee the author and the syntax, and one party could delete another's comment by accident.

Consequences: the resolve-md-comments skill is dropped; its guidance moves into the description of the reviewdesk_resolve_comment tool.

Security: the route's locks and author stamping; see security.md, Comments.

## There is no CLI to read and resolve comments

Status: Accepted

Claude reads .reviewdesk/comments.md directly and resolves through the tool. The dock mod and plugins use the DOM-free parser module the package exports. The user opens the comment file or reads the Comments pane.

Why: the markdown format is already readable by eye, and resolving already has its own path through the core. A CLI would add commands, flags, output formats, tests on three operating systems, and a second contract to keep in step with the file format. The one thing a CLI could do that the file cannot is re-anchor comments while the core is not running, and Claude finds the passage from the quote anyway.

Consequences: revisit when something needs comments without being able to read the file directly, such as another machine.
