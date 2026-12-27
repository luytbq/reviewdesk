# Plugins

The version 1 plugin mechanism (dock, views, commands, routes, events, lifecycle) is described in full in docs/plugin-design.md. This file records the decisions that frame it and change it.

## Plugins plug into the review loop through contribution kinds

Status: Accepted

The core owns the review loop: bring documents in, have them shown, comment, hand the comments off, follow them until done. Plugins plug into that loop through nine contribution kinds:

1. Source: brings in documents that are not in the directory, such as Claude's replies, a merge request, a file on Drive, a range of git commits.
2. File type: makes a type of file visible in the Explorer, and shows and edits it, such as markdown, code, CSV, drawio, docx, xlsx. It can also add another view of a type that is already supported, such as a JSON config as a tree or a log as a timeline. The full contract is in document-types.md.
3. Comment kind: a suggested edit with accept and reject, a question, approval per section, a region marked on an image or diagram.
4. Sink: hands comments to a Claude session, another agent, a merge request, Drive, a todo file.
5. Automated reviewer: an agent or tool that comments by itself for the user to accept or dismiss, such as an AI first pass, a style check, broken links, secrets.
6. Context: information beside the document, such as backlinks, the git history of the passage being read, glossary definitions, the schema of a table that is mentioned.
7. Control: drives the program that runs Reviewdesk, such as sending a prompt or stopping a Claude turn.
8. Review session: wraps one round of review as a unit with its list of files, read and approved state, and a comparison of this round with the last.
9. Arrangement: builds the Explorer tree some other way than the directory tree, such as Claude's replies, working files and code in separate groups. It only rearranges documents that exist; it cannot add or hide any. The directory arrangement is always there, and is the fallback when a plugin fails.

This list shapes the ideas; apart from file types, which every document depends on, it is not a commitment to build them now.

Why: sorting plugins by trust level does not say what a plugin does for the user. Trust stays as a separate axis, recorded in security.md.

Consequences:
1. The shared comment model needs an id, an author, a kind, an anchor and a status.
2. A document is not necessarily a file on disk, so that source plugins can work.
3. An anchor defined by a file type plugin always carries a text quote, so Claude can read it without knowing the plugin.

## One plugin can declare many contribution kinds

Status: Accepted

The manifest lists contributions under contributes and capabilities under capabilities. For example, the Claude plugin:

```json
{
  "name": "claude",
  "capabilities": ["comments.resolve", "explorer.arrange", "documents.provide"],
  "contributes": {
    "views":        [{ "id": "claude.session", "container": "dock", "title": "Claude" }],
    "sources":      [{ "id": "claude.replies", "title": "Claude's replies" }],
    "arrangements": [{ "id": "claude.byRole", "title": "Claude session" }],
    "sinks":        [{ "id": "claude.send", "title": "Send to Claude" }],
    "commands":     [{ "id": "claude.stop", "title": "Stop the running Claude turn" }]
  }
}
```

A contribution that needs a capability the plugin did not declare is skipped, with a warning.

Why: contribution kinds are the core's extension points, not kinds of plugin. The Claude plugin needs a dock tab, a source of replies, an Explorer arrangement and a comment sink at the same time.

## Plugins read and write everything through the core's API

Status: Accepted

Plugins read and write documents, comments and review state only through the core's API. The core puts into api and ctx only the functions matching the capabilities the plugin declared.

Why: one point of control for every plugin, so the core sets locks, checks paths and stamps authors in one place.

Security: whether a capability is a barrier or only a contract depends on the plugin's trust level; see security.md, Plugins.

## File type plugins shipped in the package are enabled by default

Status: Accepted

The markdown, csv, text, diff and media plugins ship in the package and load without an entry in the plugin file. The loader finds them by scanning plugins/ for manifests that declare fileTypes. They use the same manifest and the same file type contribution as an outside plugin, and an outside plugin cannot take their names. The user can disable any of them, once the plugin file below exists.

Why: without them a fresh install shows an empty Explorer.

Consequences:
1. A shipped plugin that is not a file type plugin, such as claude, still has to be enabled by the user.
2. Markdown and highlighting code lives in these plugins, not in the core.

## Plugins are installed through a global file and the reviewdesk plugin command; the --plugin flag goes away

Status: Proposed

### The global plugin file

Each user has a plugins.json file in Reviewdesk's configuration directory:

1. Linux: $XDG_CONFIG_HOME/reviewdesk, by default ~/.config/reviewdesk.
2. macOS: ~/Library/Application Support/reviewdesk.
3. Windows: %APPDATA%\reviewdesk.
4. The REVIEWDESK_CONFIG_DIR environment variable overrides it, for tests and for anyone who wants a separate configuration.

```json
{
  "version": 1,
  "plugins": [
    { "name": "claude", "source": "builtin:claude", "enabled": true, "options": {} },
    { "name": "hello", "source": "/home/me/my-plugins/hello", "enabled": false, "options": { "greeting": "hi" } }
  ]
}
```

1. source is "builtin:<name>" for a plugin shipped in the package, or an absolute path (resolved with realpath when added) for an outside plugin. A shipped plugin is found by name, so upgrading or reinstalling the package does not break the file.
2. options are the plugin's persistent options.
3. version is the file format version. On an unknown version Reviewdesk refuses to read the file and says so.
4. Only the reviewdesk plugin command writes this file, atomically.
5. A shipped file type plugin is enabled when the file has no entry for it. Disabling it writes an entry with enabled false.

### The reviewdesk plugin command

| Command | Does |
|---|---|
| reviewdesk plugin list [--json] | Lists installed plugins and the plugins shipped in the package: name, version, source, enabled or not, loads or which error |
| reviewdesk plugin add <directory> | Reads the manifest, checks it and the file permissions right away, writes it to the file enabled. The name comes from the manifest. A duplicate name is refused |
| reviewdesk plugin remove <name> | Removes it from the file. Does not delete the plugin directory |
| reviewdesk plugin enable <name> | Enables it. For a shipped plugin, the first enable adds it to the file |
| reviewdesk plugin disable <name> | Disables it, keeping its options |
| reviewdesk plugin info <name> | Prints the checked manifest: contributions, capabilities, exposure, routes that carry a payload |
| reviewdesk plugin set <name> <key>=<value> | Sets a persistent option |
| reviewdesk plugin unset <name> <key> | Removes a persistent option |

add and enable print the info summary before writing, so the user sees what code they just allowed to run.

### When reviewdesk runs

1. Reviewdesk loads every plugin enabled in the file, and every shipped file type plugin the file does not disable.
2. A plugin that fails to load is skipped with a warning on stderr, and Reviewdesk still runs.
3. The --require-plugin <name> flag (repeatable) requires that plugin to load, or Reviewdesk does not start.
4. The --no-plugins flag ignores the plugin file and runs with only the shipped file type plugins.
5. The --plugin-opt <name>.<key>=<value> flag stays, so a host can pass an option for one run. It overrides the persistent option with the same key, and applies only to a plugin that is installed and enabled.
6. A manifest can declare required options. A plugin missing a required option is not loaded for that run, with a one-line note, and this is not an error.
7. The --plugin flag is removed.

Why:
1. With --plugin, the user has to remember and type a path every time, worst of all for a plugin shipped deep inside the npm install directory.
2. enable and disable instead of toggle: toggle's result depends on the previous state, so a script or host that runs it twice turns the plugin off.
3. A failing plugin is skipped instead of blocking startup: with a global file, one broken plugin would block every run in every directory. A host that needs a plugin uses --require-plugin.
4. Required options: the Claude plugin stays enabled in the file but runs only when the dock mod passes claude.status, and a user who opens Reviewdesk on a directory by hand gets no Claude tab.

Consequences:
1. The dock mod drops --plugin and passes --require-plugin claude and --plugin-opt claude.status=<file>. When the Claude plugin is not enabled, the MDV tab shows an error with the command reviewdesk plugin enable claude for the user to run; the dock never edits the configuration file itself.
2. The manifest gains an options field declaring options and which are required.
3. docs/plugin-design.md has to change wherever it mentions the --plugin flag.
4. Tests point REVIEWDESK_CONFIG_DIR at a temporary directory and never touch the real configuration file.

Security: the configuration file's permissions, and blocking the configuration directory from being served; see security.md, Plugins.
