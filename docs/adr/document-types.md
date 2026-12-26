# Document types

## The core has a document type registry

Status: Accepted

Each document type declares four things: which files it takes (by an allow list of extensions and file names, never "everything except"), how it renders, how a selection is anchored, and its size limit. The built-in types register through this same interface, and lens plugins will use it later (plugins.md).

Why: markdown-explorer is bound to markdown at every layer (the server refuses other files, the tree drops branches without markdown, search scans only markdown). In work with Claude, most files that need review besides markdown are code, configuration, logs and diffs.

## The first stable release supports markdown, code and text, diffs, images and PDF

Status: Accepted

1. Markdown (.md, .markdown): rendering, mermaid, outline, editing, search, comments on the rendered text.
2. Code and text, by extension .java, .go, .js, .ts, .py, .sh, .sql, .json, .yaml, .yml, .xml, .properties, .toml, .ini, .html, .css, .mmd, .csv, .txt, .log and by name Dockerfile, Makefile: highlighting with highlight.js, line numbers, comments on a line range, editing, search. No outline yet.
3. Diffs (.diff, .patch): shown by file and hunk, comments per line, read-only.
4. Images and PDF: viewing, with a remark on the whole file only.
5. Every type: a 5 MB limit; unknown binary files are hidden from the tree.

Why: these are the files Claude produces most, and they need nothing beyond the two dependencies already in use.

Consequences: a diff between two git revisions, CSV as a table, docx, xlsx and drawio come later, through lens plugins.

Security: secret files are blocked, HTML and SVG are shown only as source; see security.md, Document types.

## VS Code is not used to view and comment on code

Status: Accepted

Reviewdesk shows and comments on code itself. It does not rely on VS Code desktop, code-server or openvscode-server, and does not fork VS Code.

Why: VS Code's Comments API attaches only to source lines, never to rendered text; it works poorly on a phone; a VS Code server grants shell access, so it cannot be shared safely; and each session takes a few hundred MB of RAM, where one mdv process takes about 10 to 80 MB (measured with ps on the author's machine). A fork would have to be rebased on every monthly release.
