# Document types

## Every file type comes from a plugin

Status: Accepted

The core has no built-in knowledge of any file type, markdown included. A file type exists only because an enabled plugin declares it, through the file type contribution (plugins.md). A file no enabled plugin claims is not in the Explorer, not searched, and cannot be opened or written through a document route.

The declaration is static, in the manifest, so the core knows every type before any plugin code runs:

```json
"contributes": {
  "fileTypes": [
    { "id": "csv.table", "title": "Table", "extensions": [".csv"], "names": [], "editable": true, "maxBytes": 5242880 }
  ]
}
```

1. extensions and names: an allow list, never a wildcard or "everything except".
2. title: the name of this view in the view switcher, for a file that several types claim.
3. editable: whether the file may be edited. Without it the file is read-only, and the core refuses to save it.
4. maxBytes: the size limit, never above the core's 5 MB, which is the default.
5. style: a .css file of the plugin, applied to the document while it shows this type (see below).
6. binary: the file has no text. The core never reads it for the renderer, which gets the path and the size, so maxBytes does not limit viewing; search skips it, the raw route refuses it, and it cannot be editable. Its version is still the sha256 of its bytes, hashed as a stream.
7. comments: "text" (the default) takes comments on a selected passage; "file" takes remarks on the whole file only, from a "Comment on this file" button the page puts above the document, or the c key.

The registry in src/documents merges the declarations of every enabled plugin. The tree, search, the document routes and links between documents all ask the registry, and nothing else tests an extension.

Why: markdown-explorer is bound to markdown at every layer (the server refuses other files, the tree drops branches without markdown, search scans only markdown). One plugin per file type puts everything about a type in one place, and the shipped types go through the same interface an outside plugin uses, so that interface is exercised from the first day.

Consequences:
1. Supporting a new file type means adding a plugin, with no change to the core.
2. With no file type plugin enabled, the Explorer is empty. The types users expect are shipped and enabled by default (plugins.md).

## A file type plugin declares and renders; the core does the file work

Status: Accepted

| Job | File type plugin | Core |
|---|---|---|
| Explorer | Declares extensions and names | Walks the directory once, applies the registry and the secret block list, builds the tree |
| Search | Nothing | Searches the text of every claimed file, skipping binary content |
| Display | Turns the content into a view, and returns the title and the outline if it has one | Checks the path, reads the file, provides the pane, tabs, outline list and scroll memory |
| Editing | Declares editable, and may bring its own editor, which returns the new text | Provides the default text editor, saves, handles version conflicts, creates, renames, moves and deletes |
| Comments | Turns a selection into a quote and a location, and finds a quote in its view | Stores comments, picks the occurrence when there are several, tracks the lifecycle (comments.md) |
| Live reload | Renders again when given new content | Watches files, computes versions |

A file type plugin never walks the directory and never reads or writes a file itself. A type that cannot locate a selection takes remarks on the whole file only.

Why: the path guard, the secret block list, the write locks and the version check each live in one place. If each plugin listed and wrote files itself, each would have to repeat them, and one mistake would open a hole. Several plugins walking the directory would also repeat the same work and let the tree, search and watcher disagree.

Security: where a view runs and what it may reach; see security.md, Plugins.

## A file type plugin renders on the server

Status: Accepted

The server half registers one renderer per declared type, or the plugin does not load:

```js
export function activate(api) {
  api.subscriptions.push(
    api.fileTypes.registerRenderer('csv.table', ({ path, text }) => ({ html, title, headings, hasMermaid })),
  );
}
```

1. html goes into the document pane as it is, so the renderer escapes whatever must not become markup.
2. Every block carries data-line and data-line-end, zero-based and end-exclusive source lines. Search hits and the jump into the editor work from them.
3. api.fileTypes.claims(path) says whether some plugin opens a file, so a link to it can stay in the app.

An outside plugin gets api.fileTypes and renders the same way. The core passes every renderer's html, shipped or not, through defusePageTags (src/documents/defuse.js) before it reaches the page, so no renderer can restyle reviewdesk, redirect it, or cover it from the top layer, and the page's CSP keeps scripts dead.

Why: markdown-it and highlight.js run on the server, and html with source lines on it lets the core handle scrolling and selection for every type alike. An outside file type plugin on the same footing lets a user replace a shipped one (plugins.md).

Security: the trust given to an outside renderer; see security.md, Plugins.

## A file type names the places its comments are on

Status: Accepted

A comment records where it is as a location string (comments.md). By default that is "line N", the source line. A file type may register a locator with api.fileTypes.registerLocator(id, { location({ text, line }), line({ text, location }) }): the first gives the location a comment made on a 1-based source line records, the second the source line a location names in the current text, or null. The core calls the locator when a comment is added, when it re-anchors comments as it serves a document, and when it finds a comment's passage in a snapshot. A location holding a middle dot or a control character, a locator that throws, or one that names no line all fall back to the source line. With every comment the file route sends the source line it was anchored to, so the page starts its own search there whatever the location says.

Why: a diff's own line numbers mean nothing to the reader or to Claude, who needs the line of the file the diff changes; and that line stays the same when the patch gains lines above it, where the diff line does not.

Consequences: the diff plugin writes "<file> new side line N" or "<file> old side line N"; a header or a commit message line keeps "line N".

## A file type brings its look as a stylesheet held to the document

Status: Accepted

A file type may name a .css file of its plugin as style. The loader reads it once at load, at most 64 KiB, and refuses the plugin when it is missing or outside the plugin folder. The page gets the text with the file types from /api/config, and the file route names the type of each document, so the page applies the stylesheet of the type it is showing. The page parses the stylesheet on its own, then nests every rule the parser kept under #doc, so no rule reaches reviewdesk around the document, and a stray brace cannot close the nesting early since the parser's rules are always balanced.

Why: the core defuses every style tag in a renderer's html (A file type plugin renders on the server), because it cannot tell the plugin's own style tag from one a document smuggled through. The plugin's look therefore needs a channel that never carries document content.

Consequences: csv draws its line numbers from csv.css. A plugin that wants to style anything outside the document has no way to.

## When several types claim a file, the plugin listed later opens it

Status: Accepted

Plugins add their types in plugin file order, and the registry gives a file to the last type that claims it. The loader warns, naming the type that took the files and the one it took them from. rdk plugin add puts a new plugin last, so an outside plugin takes the files it declares from the shipped one; the user gives them back by disabling it or moving the shipped entry below it in the file.

There is no view switcher: one type opens a file. A switcher showing the other claimants is left for when a real pair of views needs it.

Why: someone who installs an outside plugin for a type wants its view, and the plugin file is already the one list the user orders and edits.

## The first stable release ships plugins for markdown, CSV, code and text, Java and Go, diffs, images and PDF

Status: Accepted

1. markdown (.md, .markdown): rendering, mermaid, outline, editing, comments on the rendered text.
2. csv (.csv): a table with the first row as header and the source line of each row, editing as text, comments on cells and rows. The delimiter (comma, semicolon, tab or pipe) is detected from the first row. Past 100,000 cells the table is cut, with a note.
3. text, by extension .js, .ts, .py, .sh, .sql, .json, .yaml, .yml, .xml, .properties, .toml, .ini, .html, .css, .mmd, .txt, .log and by name Dockerfile, Makefile: highlighting with highlight.js, line numbers, comments on a line range, editing. No outline.
4. java (.java) and go (.go): everything text does, plus an outline of the file's declarations, folding of their bodies, and a comment location that names the declaration the comment is in.
5. diff (.diff, .patch): shown by file and hunk, comments per line, read-only.
6. media (images and PDF): viewing, with a remark on the whole file only.

Why: these are the files Claude produces most, and they need nothing beyond the two dependencies already in use.

All six are built. media shows an image from /files and a PDF as a link that opens the browser's own viewer in a new tab, since the page's policy forbids frames and objects; /files serves a PDF that a binary type claims without --serve-all, judged on the name asked for and the file it lands on, as it judges images. A comment on an image or a PDF records its version but copies no snapshot of its bytes, and "Marked fixed, but the passage reads the same" compares the versions. text also claims .svg, which security.md keeps to its source like .html. Its lines are one block each, so a selection over several lines names its first and last line and the card goes under the last; the line number is a pseudo-element, never copied with the code. Past 1 MiB a file is shown without highlighting, with a note. diff reads git's patches and diff -u output, a hunk's counts deciding where it ends; each file is a section headed by its path (and in the outline), each source line a row with both sides' numbers drawn by css, and the + and - kept as text so a copied selection is still a piece of the diff. A patch is never editable.

java and go read a file's shape without a compiler: a tokenizer that skips strings, raw strings, text blocks, characters and comments, then brace matching. Java lists its types and, under each, its methods and constructors with their parameter types, past annotations, lambdas, anonymous classes and enum constants with bodies; Go lists its top-level types, functions and methods (Receiver.Name()). Code they cannot follow costs entries, never a wrong fold, since a fold only comes from braces that match. They render through text.js, which takes the outline as entries and folds: an entry's line becomes a heading element styled as code, so the outline and scrollspy treat it like a markdown heading, and a fold is a details element around the lines between the braces, its summary an empty toggle in the gutter, so a click on code selects and never folds; folded, the summary is the row that says how many lines it hides. A comment's location reads Class.method(Type) line N or Receiver.Name() line N, and resolves through its line number, so the name is for the reader and Claude. Their style files are text.css with the code rules appended, the same file twice, since a style must sit in its own plugin's folder; a test keeps the two equal. An empty line holds a br, so a copied selection keeps blank lines.

Why two plugins and not text with options: each language's reading is its own, and one can be disabled, replaced or fixed without touching the other.

Consequences: docx, xlsx and drawio come later, each as its own file type plugin. A diff between two git revisions comes later through a source plugin.

Security: secret files are blocked, HTML and SVG are shown only as source; see security.md, Document types.

## VS Code is not used to view and comment on code

Status: Accepted

Reviewdesk shows and comments on code itself. It does not rely on VS Code desktop, code-server or openvscode-server, and does not fork VS Code.

Why: VS Code's Comments API attaches only to source lines, never to rendered text; it works poorly on a phone; a VS Code server grants shell access, so it cannot be shared safely; and each session takes a few hundred MB of RAM, where one mdv process takes about 10 to 80 MB (measured with ps on the author's machine). A fork would have to be rebased on every monthly release.
