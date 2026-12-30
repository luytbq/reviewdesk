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

Built so far: four capabilities, comments.read (api.comments.list and api.comments.onDidChange), comments.resolve (api.comments.resolve, stamped with the plugin's name), diffs.write (api.diffs, diffs.md) and roots.write (api.roots, roots.md). The manifest lists them under capabilities; an unknown name is skipped with a warning, and api.comments holds only the functions the declared ones give.

Security: whether a capability is a barrier or only a contract depends on the plugin's trust level; see security.md, Plugins.

## File type plugins shipped in the package are enabled by default

Status: Accepted

The markdown, csv, text, java, go, diff and media plugins ship in the package and are enabled when rdk first writes the plugin file below, which lists every plugin of the package. They use the same manifest and the same file type contribution as an outside plugin, and an outside plugin cannot take their names. The user can disable any of them in the file, or replace one with an outside plugin listed after it.

Why: without them a fresh install shows an empty Explorer.

Consequences:
1. A shipped plugin that is not a file type plugin, such as claude or git, is listed disabled and has to be enabled by the user.
2. Markdown and highlighting code lives in these plugins, not in the core.

## Plugins are installed through a global file and the rdk plugin command; the --plugin flag is gone

Status: Accepted

### The global plugin file

Each user has a plugins.json file in Reviewdesk's configuration directory (src/plugins/config.js):

1. Linux: $XDG_CONFIG_HOME/reviewdesk, by default ~/.config/reviewdesk. A relative XDG_CONFIG_HOME is ignored, as the XDG spec says.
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

The file is explicit: it lists every plugin rdk knows, the ones shipped in the package included, and the order of its entries is the order plugins load and claim files in.

1. source is "builtin:<name>" for a plugin shipped in the package, or an absolute path (resolved with realpath when added) for an outside plugin. A shipped plugin is found by name, so upgrading or reinstalling the package does not break the file.
2. options are the plugin's persistent options, strings only.
3. version is the file format version. On an unknown version Reviewdesk refuses to read the file and says so. So does a hand-edited entry that breaks the format, naming the entry. Either way no plugin loads from the file, the run goes on with the shipped file type plugins as they ship, and nothing writes over a file it cannot read.
4. rdk writes it, atomically: the first run or rdk plugin command writes it with every plugin of the package, each in the state it ships in (file types enabled, the rest disabled), and a plugin a newer package ships is added the same way, first in the list, with a note on stderr. The user may also edit it by hand: switch enabled, reorder entries, change options.
5. When two enabled plugins open the same extension or name, the one listed later opens it, and the loader warns which type it took the files from (document-types.md). rdk plugin add puts a new plugin last, so it takes over the files it declares; to give them back, disable it or move the shipped entry below it.

### The rdk plugin command

| Command | Does |
|---|---|
| rdk plugin list [--json] | Lists every entry in file order: name, version, enabled or not, source, whether it loads (or which required options it still needs, or which error stops it), and the files it opens |
| rdk plugin add <directory> | Reads the manifest, checks it and the file permissions right away, writes it to the file enabled. The name comes from the manifest. A duplicate name, or the name of a shipped plugin, is refused; a shipped plugin's own folder is pointed at enable |
| rdk plugin remove <name> | Removes it from the file. Does not delete the plugin directory. A shipped plugin cannot be removed, only disabled, since the next run would list it again |
| rdk plugin enable <name> | Enables it |
| rdk plugin disable <name> | Disables it, keeping its options |
| rdk plugin info <name> | Prints the checked manifest: source, folder, exposure, server and client modules, contributions, declared options, and whether it is enabled |
| rdk plugin set <name> <key>=<value> | Sets a persistent option |
| rdk plugin unset <name> <key> | Removes a persistent option |

add and enable print the info summary before writing, so the user sees what code they just allowed to run. list, info, add and enable read the manifest and the files without running any of the plugin's code.

The command is rdk plugin, not reviewdesk plugin: rdk is the package's only command (product.md). A directory named plugin is served as rdk ./plugin.

### When rdk runs

1. Reviewdesk loads every plugin the file enables, shipped or not, in file order (planRun in src/plugins/manage.js, loadPlugins in src/plugins/loader.js). A shipped file type plugin that fails stops the start, as it is reviewdesk's own bug.
2. A plugin that fails to load is skipped with its reason on stderr, ending in "; skipped", and Reviewdesk still runs. Anything its activate registered before failing is disposed.
3. The --require-plugin <name> flag (repeatable) requires that plugin to load, or Reviewdesk does not start (exit code 2). A required plugin that is not enabled stops the start with the command that fixes it: "plugin <name>: not enabled; run rdk plugin enable <name>", or "not installed; run rdk plugin add <its folder>".
4. The --no-plugins flag ignores the plugin file and runs with only the shipped file type plugins. Together with --require-plugin it is refused.
5. The --plugin-opt <name>.<key>=<value> flag stays, so a host can pass an option for one run. It overrides the persistent option with the same key, and applies only to a plugin that is installed and enabled; for any other it is ignored with a note on stderr, so a host's fallback run never fails on it.
6. A manifest can declare its options, and which are required: "options": { "status": { "required": true, "description": "..." } }. A plugin missing a required option is not loaded for that run, with a one-line note, and this is not an error. Under --require-plugin it is: the start is refused, naming the option.
7. The --plugin flag is removed. Passing it fails with a line pointing at rdk plugin add and rdk plugin enable.

Why:
1. With --plugin, the user has to remember and type a path every time, worst of all for a plugin shipped deep inside the npm install directory.
2. An explicit file over defaults that live only in code: the user sees every plugin that can load and edits one list, and the order that decides which plugin opens a file is written down where it can be changed.
3. enable and disable instead of toggle: toggle's result depends on the previous state, so a script or host that runs it twice turns the plugin off.
4. A failing plugin is skipped instead of blocking startup: with a global file, one broken plugin would block every run in every directory. A host that needs a plugin uses --require-plugin.
5. Required options: the Claude plugin stays enabled in the file but runs only when the dock mod passes claude.status, and a user who opens Reviewdesk on a directory by hand gets no Claude tab.
6. info does not list the routes that carry a payload: a plugin registers its routes from code at activate, and info runs none of the plugin's code.

Consequences:
1. The dock mod's RDK tab passes --require-plugin claude and --plugin-opt claude.status=<file>, and never --plugin. When the Claude plugin is not enabled, rdk refuses with the line that names rdk plugin enable claude; the tab reruns rdk without the plugin and shows that line. The dock never edits the configuration file itself.
2. The manifest has an options field declaring options and which are required.
3. Tests point REVIEWDESK_CONFIG_DIR at a temporary directory and never touch the real configuration file. loadPlugins still takes plugin folders directly, so server and browser tests load a plugin without a plugin file.

Security: the configuration file's permissions, blocking the configuration directory from being served or written, and the trust given to the package's own plugins; see security.md, Plugins.
