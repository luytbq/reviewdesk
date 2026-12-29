# Reviewdesk

Review and comment on the text files in a directory, in your browser, and hand the comments to Claude or the author.

Reviewdesk is the successor of [markdown-explorer](https://github.com/luytbq/markdown-explorer) and is being built now: what runs today is markdown-explorer's feature set under the new name.

```bash
npm install -g reviewdesk
rdk <directory>
```

Or without installing: `npx reviewdesk <directory>`. Needs Node 20 or later.

It opens markdown, CSV, and code and text files (.js, .ts, .py, .go, .java, .sql, .json, .yaml, .html, .svg, .txt, .log, Dockerfile and more, highlighted with line numbers; HTML and SVG are shown as their source, never rendered; Java and Go files also get an outline of their types and methods, folding of their bodies, and comments that name the method they are in), patches (.diff, .patch) by file and hunk, where a comment names the line of the file the patch changes, and images and PDFs, which take remarks on the whole file. Each file type is a plugin that ships with the package and is on by default.

Files that hold secrets (.env, *.pem, *.key, ssh private keys, credentials files) are never listed, opened or served, whatever plugin claims them, unless you start it with --serve-secrets.

Every plugin, shipped or installed, is listed in one file, and loads on every run while it is enabled there:

```bash
rdk plugin list               # what is installed and shipped, and whether each loads
rdk plugin add <folder>       # install a plugin from a folder
rdk plugin enable claude      # turn on a plugin that ships with reviewdesk
rdk plugin help               # every command
```

rdk plugin enable git marks, inside each file, what changed since the last commit and since the base branch (the option base, else origin/HEAD, main or master), for every git repo at the served folder or two levels under it; a picker above the document chooses which. Files with changes are listed under Changes in the explorer.

A plugin runs with every right reviewdesk has, so add and enable only code you trust. You can also edit the list by hand: set enabled, or reorder it, since when two plugins open the same kind of file the one listed later wins. To replace the shipped CSV view, add your plugin (it goes last) or set csv's enabled to false. The list is kept in plugins.json in reviewdesk's configuration directory (~/.config/reviewdesk on Linux, ~/Library/Application Support/reviewdesk on macOS, %APPDATA%\reviewdesk on Windows), which reviewdesk never serves.

- What it does and refuses to do: [docs/principles.md](docs/principles.md)
- Design decisions: [docs/adr](docs/adr/README.md)
- Plugin system: [docs/plugin-design.md](docs/plugin-design.md)
