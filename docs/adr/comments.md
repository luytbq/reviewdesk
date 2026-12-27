# Comments

## Every comment lives in one file, never inside the document

Status: Accepted

Every comment on every document type, markdown included, lives in .reviewdesk/comments.md under the root Reviewdesk serves. .reviewdesk holds a .gitignore containing the single line "*", so running Reviewdesk on a repo does not dirty it. Snapshots of a document's content at comment time and at resolve time live in .reviewdesk/snapshots, named by content hash. markdown-explorer's inline comments (an HTML comment line inside the file) are not read.

Built so far: every type except markdown uses the comment file, with creating, editing and deleting from the page. Markdown still writes its comments inline, until handling and closing comments are built. Snapshots are not built.

Why: inline comments do not work for other file types (JSON has no comment syntax, inserting into code changes the code, a binary file has nowhere to insert), and cannot hold a comment's state. Keeping inline for markdown and a sidecar for the rest means two read and write paths, two formats and two test suites. One JSONL file per document in a tree mirroring the documents is hard to operate (many files, empty directories, orphans when a document is renamed from outside) and hard for a person to read.

Consequences:
1. Source files stay clean; md-to-docx no longer has to strip comments.
2. Comments no longer travel with the file: sending a .md file to someone does not send its comments.
3. Comments have to be re-anchored when a document changes, since they no longer move with the text.
4. Every add or resolve rewrites the whole file, which is negligible at a few hundred comments.

Security: comments planted in a cloned repo; see security.md, Comments.

## The comment file is markdown with a fixed syntax

Status: Accepted

1. Each document is a level-2 heading holding its relative path. Each comment is a level-3 heading.
2. A comment's heading line holds fields separated by a middle dot: id, location, author, time, version, and the status once the comment is no longer open.
   1. Location: "line N", "whole file", or for a diff "<file in the diff> new|old side line N".
   2. Author: "user" for the user, "claude", or a plugin's name. Never an account name.
   3. Version: the first 8 characters of the sha256 of the document's content at comment time, after the letter v.
3. The consecutive "> " lines right under the heading are the quote. The rest, up to the next heading, is the body. A body line starting with # is written as \#.
4. The handler's reply is a paragraph starting with "**<handler> · <time> · v<version>:**".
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

When the quote occurs more than once, the occurrence nearest the line hint wins. When the quote is not found, the comment is unanchored and shows in the Comments pane labelled "this passage changed"; it is never deleted. While running, the core updates the line hint to where the comment re-anchored. The version tells whether the document changed since the comment was made, in which case the line hint is no longer trusted.

Why: adding a prefix and suffix around the quote, as the W3C Web Annotation model does, makes the file heavier, and the line hint already tells duplicate quotes apart.

## A comment goes through open, handled, closed and reopened

Status: Accepted

1. Open: just created.
2. Handled, with one of three outcomes: fixed, answered, declined (with a reason).
3. Closed: the user accepts the outcome. The comment leaves the comment file.
4. Reopened: the user disagrees. The comment returns to open and keeps its reply history.

The core records the document's version at resolve time and keeps a snapshot, so it can build the diff of the commented passage between comment time and resolve time. A "fixed" outcome whose passage did not change is flagged for the user to look at.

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

Why: if Claude or a plugin edited the comment file themselves, nothing would guarantee the author and the syntax, and one party could delete another's comment by accident.

Consequences: the resolve-md-comments skill is dropped; its guidance moves into the description of the reviewdesk_resolve_comment tool.

Security: the route's locks and author stamping; see security.md, Comments.

## There is no CLI to read and resolve comments

Status: Accepted

Claude reads .reviewdesk/comments.md directly and resolves through the tool. The dock mod and plugins use the DOM-free parser module the package exports. The user opens the comment file or reads the Comments pane.

Why: the markdown format is already readable by eye, and resolving already has its own path through the core. A CLI would add commands, flags, output formats, tests on three operating systems, and a second contract to keep in step with the file format. The one thing a CLI could do that the file cannot is re-anchor comments while the core is not running, and Claude finds the passage from the quote anyway.

Consequences: revisit when something needs comments without being able to read the file directly, such as another machine.
