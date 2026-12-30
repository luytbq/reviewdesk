---
name: rd-review-comments
description: "reviewdesk: touching review comments - the comment file, its store and routes, anchoring, handled/accepted/reopened comments, snapshots and Show change, cards, the composer, the Comments tab, or how the Claude plugin sends and resolves comments."
user-invocable: false
metadata:
  internal: true
---

### One place a comment lives

Every comment, on every file type, is in .reviewdesk/comments.md (docs/adr/comments.md). src/shared/comment-file.js is the syntax, DOM-free and shared; src/comments/store.js is the only writer; the routes in server.js (handleComment) and api.comments in src/plugins/loader.js are the only ways in. When there are plugins, the loader and the server share one CommentStore, so every writer goes through one queue. Never create a second store over the same root: two queues would each pass the store's read-again check and still write over each other inside one tick.

markdown-explorer's inline comment line inside a document is plain text to reviewdesk: test/file-types.test.js pins that it is neither counted nor shown.

### Anchoring is the server's, every time it serves a document

storedComments in server.js runs anchorLine (src/comments/anchor.js) for each comment and moves the line hint with store.relocate, which is quiet: the pages are being served that document at that moment, and an event would send each of them into a reload loop. Under --read-only nothing moves. The quote is rendered text, so the search squashes whitespace and the marks * _ ` ~, and a long quote shortened to "head … tail" is searched by its head. It must not visit every occurrence: a value like 1 can sit in a table 100,000 times, which test/comments.test.js times.

A lost quote has no line to move to, and its stored location is stale: it stopped following the document when the quote was last found, possibly in a version nobody kept. So lostLine in server.js finds the quote in the comment-time snapshot and follows that line to the document now (followLine in change.js), into comment.line only. For the same reason, never use comment.location as a line of a snapshot: passageOf searches the snapshot for the quote, with the location as the hint.

A new comment is anchored the same way, so a document saved by someone else after the page rendered it still takes the comment when the quote is there. Only a quote that is gone from a changed document is a 409, and the composer keeps the text.

### Locations are the file type's

A comment's location string is "line N" unless its file type registered a locator (api.fileTypes.registerLocator, FileTypeRegistry.locationOf and lineOf): the diff plugin writes "<file> new side line N". The core never parses a location itself; it asks lineOf for the hint, anchors, and asks locationOf for what to write back. Every comment the file route sends carries line, the source line it was anchored to, which is what the page's own search starts from, so app.js needs no knowledge of any type's format.

A comment on removed lines of a diff (heading field removed, POST with removed: true, from a click on a removed row) is never searched for: its quote is not in the file, and a line of the file holding the same text would capture it. storedComments follows its line through the comment-time snapshot (followedLine), and renderStoredComments stands its card after the removed row of that line whose text matches, or at the line itself labelled "On removed lines" when no such row is shown. Diff marks are applied before comments in loadFile for this reason, and the baseline picker reloads the document instead of redrawing marks alone.

A remark on the whole file (location "whole file", empty quote, POST with whole: true) is never anchored: renderStoredComments puts it at the top labelled "On the whole file", and its unchanged flag and Show change compare versions. A type that declares comments: "file" (media) refuses any other comment, and the page gives it a "Comment on this file" button and the c key. A binary type's comments record a version without copying the file into snapshots.

### Handled, accepted, reopened

resolve writes the outcome and the handler's reply, accept removes the comment, reopen clears the status and adds a reply by user ("Reopened" when no reason). A snapshot of the document is written on add and on resolve, named by the full sha256, and looked up by the 8-character version on the comment or reply; one no comment names is deleted after the change that dropped it. GET /api/comments/<id>/change and the comment.unchanged flag both come from passageChange (src/comments/change.js), which diffs the two snapshots with src/shared/line-diff.js and keeps the hunks that touch the comment's lines.

### The page

/api/file carries the comments with the document, so no second request can land after the scroll has settled. renderStoredComments places a card under the block that holds the quote, or, when the quote is lost, under the innermost block that starts at or above comment.line (at the top when none does), labelled "This passage changed" if it is open and "Was: <quote>" if it is handled; commentCard draws the state line, the unchanged flag, the replies and, for a handled comment and a writable server, Accept, Reopen and Show change.

layoutComments then decides where the cards are seen: in a pane of COLUMN_MIN_WIDTH or more it sets rd-comment-column on #doc and gives each card a top and left in the column; otherwise they stay blocks. The cards never leave their place in the DOM, so walkProse, cardAt and the list work the same in both. It runs again from a ResizeObserver on #doc and on each card. The room under the last card is padding on #doc (--rd-column-overrun), never min-height: a min-height would hide the text shrinking from the observer. The browser tests' default 1280px window is below the width, so a test of the column sets a wider viewport.

Every write of the comment file sends comments-changed on /api/events to every page, because a comment Claude handles through its plugin changes no document and no watcher would tell. The page ignores the event while one of its own sends is out (commentSends), since that send reloads the document itself, holding scrollTop. loadFile keeps the event stream when it reloads the same file: a stream opened again would miss an event sent while it was down, which is exactly the resolve that triggered the reload. e2e "Show change" goes red without that guard.

Adding, editing and deleting are the ctx-menu's, opened from #doc, and it only replaces the browser's menu where it has something to offer: on the selection, on a card, or on a marked passage. The selection is read at pointerdown, not at contextmenu, because macOS selects the word under a right click before contextmenu fires.

Touch cannot use any of that: iOS Safari never fires contextmenu, and on Android the long press that does is how text is selected. There a selection raises #comment-button at the foot of the screen, and a tap on a card or marked passage opens the same menu. Which applies follows the last pointer's type, not the screen width. startComment opens the composer without awaiting anything, because iOS raises the keyboard only for a focus() inside the tap.

Cards sit inside #doc and are not prose, so everything that reads the document's text goes through walkProse, which skips them. The Comments tab is built from the same cards, so the list and the page cannot disagree. Which tab is open is deliberately not persisted.

### The Claude plugin

plugins/claude/server.js keeps a ledger, comments.json beside the status file, of the ids it may send and the reply count each had when sent. Ids already in the comment file at its first start are planted (docs/adr/security.md) and never due. A send writes batch-<id>.json beside the status file and prints send-comments; the ledger records the batch only when the status file reports that request accepted, so test/claude-plugin.test.js covers a dropped send staying due and the ledger surviving a restart. The dock's calls list carries send and resolve; resolve is refused for an id the ledger has not sent. The dock side is ~/.claude/mods/dock/hooks/tabs/rdk.tsx in the dotfiles repo; change both in step.

### e2e

e2e/comments.spec.js empties .reviewdesk before each test and plants comments with formatCommentFile. Requests that stand in for Claude or another page go through http.request with an Origin header, since fetch drops Origin.
