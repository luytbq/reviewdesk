# Reviewdesk plugins: design

Design document for the Reviewdesk plugin mechanism, version 1. Once this document is finalised, plugin-proposal.md is deleted from docs/: the threat model and the locks from that proposal have moved to section 13, and the interface has been redesigned starting from users and use cases.

Conventions in this document: "version 1" is the scope built now. A "placeholder" is a part that already has a name and a shape in the interface but is not built yet; a plugin can detect whether it is available (section 12). The "main loop" of Claude Code is the turn that answers the user, as opposed to turns of subagents and background agents.

## 1. What plugins solve, and what they do not

Reviewdesk is a tool for reading and commenting on markdown. Some jobs are tied to a particular workflow and do not belong in Reviewdesk, yet users want to do them right on the Reviewdesk page: control a running Claude Code session, see which files have unsent comments, send the passage being read to another tool. Plugins let whoever runs Reviewdesk attach those jobs without changing Reviewdesk code.

Goals:

1. A plugin can build any UI it likes inside the area it is given, and has a server half to do work the page cannot do.
2. The interface is stable enough that a plugin written today still runs when Reviewdesk adds new areas.
3. An error in one plugin does not break the page or other plugins.

Non-goals:

1. Isolating plugins from Reviewdesk. A plugin is trusted as much as the reviewdesk command itself (section 13 explains why).
2. Installing plugins from the browser, a plugin marketplace, automatic updates. Plugins come only from the user's global plugin file, which only the rdk plugin command writes (docs/adr/plugins.md).
3. Letting plugins replace Reviewdesk's built-in UI at will. Plugins add to the areas they are given and decorate through named hooks; modifying Reviewdesk's DOM is outside the commitment.

## 2. Who uses it and for what

### Roles

1. Reader: the person who opens the Reviewdesk page. They see plugins through tabs and badges and do not need to know what a plugin is.
2. Plugin author: writes a directory containing a manifest, a server half and a page half. The first plugin is the Claude plugin of the dock mod; later there may be others.
3. Host: the program that starts reviewdesk, names the plugin it depends on with --require-plugin, passes its options with --plugin-opt, and reads its stdout. For the Claude plugin, the host is the dock mod of Claude Code.

### Use cases version 1 must serve

| Code | Use case | What it needs from the interface |
|---|---|---|
| U1 | See the Claude session status (running, waiting for approval in the CLI, done and waiting for me) right on the page, even when the dock is collapsed | A view in the dock container, a tab badge with a summary and a status level, server events pushed to the page that are still correct when the page is opened later |
| U2 | Type a prompt on the page and send it into the Claude session, knowing for sure whether the prompt went in or was rejected | A view with an input box, a route that receives content, a channel from the plugin to the host, a result returned for each send |
| U3 | Stop the running Claude turn | A route that receives an intent, a channel as in U2 |
| U4 | Send the comments written in Reviewdesk back to Claude, even when the open buffer is unsaved | The document's dirty and comment-composing state, a save operation, a route that receives an intent |
| U5 | Open Claude's new answer when the turn finishes | Open a file in the page |

### Use cases version 1 only needs to leave room for

| Code | Use case | Placeholder |
|---|---|---|
| F1 | Label each file in the tree: has unsent comments, git status | Decorator for the file tree |
| F2 | A right-hand panel next to Outline and Comments, for example backlinks to the document being read | right-pane container |
| F3 | A block in the explorer, for example a task list | left-pane container |
| F4 | Select a passage and choose "Ask Claude about this passage" | Menu on the selection, referencing a command |
| F5 | Invoke a plugin action with a keyboard shortcut or a command palette | Command, keybinding, command palette |

An interface that serves U1 to U5 with no room for F1 to F5 would have to break when F1 is built. So section 5 builds a conceptual model sufficient for both groups, and only then does section 15 cut the scope of version 1.

## 3. How earlier plugin systems do it

| System | Approach | Lesson for Reviewdesk |
|---|---|---|
| VS Code | package.json declares statically in contributes: views, viewsContainers, commands, menus, keybindings. An extension runs only when one of its activationEvents fires. activate(context) receives context.subscriptions to push Disposables into, and when the extension shuts down everything is removed automatically. Webview views are built lazily through resolveWebviewView the first time they are shown. engines.vscode declares a version range. Unstable APIs sit behind enabledApiProposals | Static declaration lets the app build the frame (tabs, menus) before plugin code runs. Every registration returns something removable. Build views lazily. Experimental APIs must be declared before they can be used |
| Obsidian | A plugin is a class with onload and onunload, registering through registerView, addCommand, addRibbonIcon, registerEvent (removed automatically on unload). manifest.json has minAppVersion. Many plugins modify the app's DOM directly | Automatic removal on unload is right. Plugins that modify raw DOM break whenever the app changes its UI, and the app gets tied to its old DOM: the commitment should cover only named APIs |
| Claude Code mod engine (dock) | Each band tab has a badge made of a name, a short summary and one of three levels: ok, attention, critical | Users read status from the badge without opening the tab. Reviewdesk uses the same three levels so the two docks speak the same language |
| Figma | Plugin code runs in a sandbox, plugin UI runs in an iframe, and the two sides talk through postMessage | Strong isolation, but every interaction becomes an asynchronous message and the theme has to be passed by hand. Reviewdesk does not need this level of isolation (section 13) |

## 4. Design principles

1. Commit only to things that have a name. Everything a plugin relies on must be part of the manifest, api or ctx. Reviewdesk's DOM, class names and internal CSS variables may change in any version.
2. Declare first, run later. A plugin declares in its manifest what it contributes. Reviewdesk builds the frame and checks conditions from the manifest without running plugin code.
3. Every registration is removable. Each registration returns a Disposable. When a plugin shuts down, Reviewdesk removes everything in reverse order, and the plugin leaves no listeners or DOM behind.
4. Detect capabilities, do not guess versions. A plugin asks Reviewdesk whether it supports a named feature. Something not yet available returns null or false and does not throw.
5. Contained errors. A plugin's error affects only that plugin, and a view's error affects only that view.
6. Capability-based permissions. Dangerous capabilities (a route whose content goes straight into an agent) have their own conditions that Reviewdesk enforces, independent of whether the plugin remembers them.
7. Every request with an effect has a result. The page knows whether a send was accepted, rejected or reached no one, and never treats "the request returned 2xx" as "the thing happened".
8. Consistent UI through tokens. Plugins take colours, fonts and spacing from Reviewdesk's stable token set, so they follow the light and dark theme without needing to know the theme.
9. Adding new areas does not break old plugins. Adding a container, a decorator or a ctx member is an additive change and does not change apiVersion.

## 5. Conceptual model

```mermaid
flowchart LR
  M[Plugin manifest<br/>declares contributions] --> C1[View<br/>a tab in a container]
  M --> C2[Command<br/>an action with an id]
  M --> C3[Decorator - placeholder<br/>badge on a file tree row]
  C1 --> K1[dock container - version 1]
  C1 --> K2[right-pane container - placeholder]
  C1 --> K3[left-pane container - placeholder]
  C2 --> S1[Menu, keyboard shortcut, command palette - placeholder<br/>reference a command by id]
  P[Plugin page half] -->|registers a provider that builds the view| C1
  P -->|registers a handler| C2
  P -->|calls routes, listens for events| SV[Plugin server half]
  SV -->|prints a reviewdesk-plugin line to stdout| H[Host<br/>for example the dock mod]
  H -->|writes a status file that the plugin reads| SV
```

| Concept | Definition |
|---|---|
| Plugin | A directory with a manifest, optionally with a server half and a page half. Has a unique name |
| Contribution | Something a plugin declares in its manifest so that Reviewdesk can build the frame: view, command, later decorator, menu, keybinding |
| Container | An area of the page holding several views as tabs. Version 1 has dock. right-pane and left-pane are already named |
| View | A tab in a container. Reviewdesk builds the tab from the manifest, and the plugin builds the content in its own shadow root |
| Command | An action with an id of the form \<plugin\>.\<local-name\>. The plugin registers a handler; menus, keyboard shortcuts and the command palette later only reference the id |
| Decorator | Placeholder. A provider returns a badge for each element of an existing area (starting with file tree rows) |
| Payload route | A route whose request content goes straight to an agent or a command, for example a prompt. Reviewdesk enforces separate conditions for this kind of route (section 13) |
| Retained event | A server event of which Reviewdesk keeps the last copy per type, so that a page opened later or a listener registered later still receives the current state |
| Host | The program that runs reviewdesk and reads its stdout |
| Disposable | An object with dispose(), returned from every registration |

## 6. How the dock and containers look and behave

### Dock

1. Position: a floating block stuck to the bottom of the window, centred on the content column of the middle frame (same maximum width as the document). Present in both View and Edit mode.
2. If no view is declared there is no dock. The page is unchanged compared with Reviewdesk without plugins.
3. Two states:
   - Collapsed: only the tab bar. Each tab shows its title, summary and status level marker.
   - Open: the tab bar plus the panel of the selected tab. Default height 240px, drag the top edge to change it, minimum 120px, maximum 60% of the window height.
4. The collapsed state, the selected tab and the height are remembered in localStorage. Each browser tab reads them when the page opens and writes them when the reader changes them; open tabs do not sync with each other.
5. With a single view the tab bar is still shown, so the status badge always has a place.
6. More tabs than the width allows: the tab bar scrolls horizontally, with arrows at both ends.
7. Tab order: by order in the manifest, then by plugin name, then by view id.
8. Status level markers match the Claude Code dock: ok is a faint check mark, attention is a yellow triangle, critical is a red cross, and unset means no marker.
9. The bottom padding of the document frame and the editor frame is the larger of the existing padding (60vh, 40vh on mobile) and the dock height plus 32px (24px on mobile). The dock height is measured with ResizeObserver. The larger value is used rather than the sum, because the existing padding is what lets the last line scroll up to the top of the frame, while summing would change the scroll height every time the dock is dragged and break scroll position restoration.
10. The document frame (#doc) has contain: paint, so fixed elements in markdown do not escape the frame and cannot cover the dock. This is already in the code (section 13).

### Stacking order

Existing z-index values in style.css: pane header 1, drawer backdrop 8, drawer 9, comment composer, comment button and context menu 10, lightbox 20, offline screen 30. The dock is at 7: below the drawer backdrop, so an open mobile drawer sits above the dock; below the comment composer, because the composer is attached to the selection the reader just made. Toasts are at 25, in the right corner, their bottom 16px above the top edge of the dock, because a toast is the only channel that reports the result of a send and must not sit behind an open dock panel. The comment button on touch screens is also pushed above the dock. Banners are in the flow of the middle frame and do not overlap the dock.

### Keyboard and accessibility

1. The backtick key when focus is not in an input: if the dock is collapsed, open it and move focus into the panel; if the dock is open, collapse it. The keys Reviewdesk already uses are [, ], /, e, c, Ctrl+K, Ctrl+S, Esc; backtick is not yet used.
2. Reviewdesk's keyboard handlers (single-letter shortcuts, Esc to leave Edit mode, Ctrl+S, Ctrl+K) must ignore every event fired from inside a view. At window level, shadow DOM retargets event.target to the host element, so the current input exclusion based on event.target is no longer correct: typing e in the prompt box would open the editor. Reviewdesk uses event.composedPath() and ignores events whose path passes through the element containing the view. Ctrl+S fired from a view still has its default action prevented, it just does not save, so the browser does not open its save-page dialog.
3. Esc when focus is on the tab bar or in a panel whose view does not handle it: return focus to the document.
4. The tab bar has role tablist, each tab role tab with aria-selected, and the panel role tabpanel with aria-labelledby. The left and right arrows switch tabs when focus is on the tab bar.
5. The summary part of the badge is in an aria-live polite region; the detail part (for example elapsed time) is outside that region. Screen readers announce only when the status actually changes, not every second.

### Small screens

1. At 760px and below (Reviewdesk's existing mobile breakpoint), the dock becomes a full-width bottom sheet. The collapsed tab bar is 40px tall; open, it is at most 70% of the height. The bottom of the dock gets extra padding equal to the screen's safe area, so the tab bar does not sit under the iPhone home indicator.
2. The left and right drawers, when open, sit above the dock (higher z-index).

### Other situations

1. The offline screen (server stopped) covers the dock too. View content is not cleared, so text being typed is not lost when the server comes back.
2. --read-only mode: the dock is still shown. Plugin POST routes are rejected, except routes declared writes: false (section 8). The plugin reads ctx.app.readOnly to disable the corresponding parts itself.
3. Printing the page: the dock is hidden.

### right-pane and left-pane containers (placeholder)

1. right-pane: views become tabs next to Outline and Comments. That bar is currently two aria-pressed buttons controlling two blocks; when right-pane is built, Reviewdesk turns it into a tablist like the dock, keeps the comment count, and adds room for the level marker. Below 1100px the right pane is a drawer, and views follow the drawer.
2. left-pane: views become a block with a collapsible title in the explorer, placed below the file tree.
3. Both containers use exactly the dock's view interface (section 9). A view declared for a placeholder container is not shown, and the plugin can detect this with ctx.app.supports.

## 7. Manifest

Each plugin is a directory with a reviewdesk-plugin.json file at its top level. The user installs it once, and every later run loads it (docs/adr/plugins.md has the plugin file and every rdk plugin command):

```
rdk plugin add <plugin directory>      # an outside plugin
rdk plugin enable <name>               # a plugin shipped in the package, such as claude
rdk <document directory> [--require-plugin <name> ...] [--plugin-opt <name>.<key>=<value> ...]
```

```json
{
  "name": "claude",
  "displayName": "Claude",
  "version": "0.1.0",
  "apiVersion": 1,
  "reviewdesk": ">=0.2.0",
  "server": "./server.js",
  "client": "./client.js",
  "exposure": "local",
  "options": {
    "status": { "required": true, "description": "the status file the Claude Code dock writes" }
  },
  "contributes": {
    "views": [
      { "id": "claude.session", "container": "dock", "title": "Claude", "order": 10 }
    ],
    "commands": [
      { "id": "claude.sendComments", "title": "Send comments to Claude" },
      { "id": "claude.stop", "title": "Stop the running Claude turn" }
    ]
  }
}
```

| Field | Required | Meaning and rules |
|---|---|---|
| name | yes | ^[a-z][a-z0-9-]{0,31}$, not "reviewdesk", unique within one run. It is the prefix of every id and path of the plugin |
| displayName | no | Name shown to the reader in error messages. Defaults to name |
| version | yes | The plugin's version, in the form X.Y.Z. Only for display and logging |
| apiVersion | yes | The plugin interface version the plugin is written against (section 12) |
| reviewdesk | no | Reviewdesk version condition: one or two clauses separated by a space, each clause being >=X.Y.Z or <X.Y.Z. Reviewdesk compares them itself, with no added dependency. If it does not match, Reviewdesk refuses to load the plugin |
| server | no | ES module of the server half, relative to the plugin directory |
| client | no | ES module of the page half, relative to the plugin directory |
| exposure | no | local (default) or network. See section 13 |
| experimental | no | List of experimental feature names the plugin wants to use (section 12) |
| options | no | The options the plugin reads, by name (1 to 64 of A-Z a-z 0-9 _ . -): each { required, description }. A plugin missing a required option is left out of that run with a one-line note on stderr, which is not an error |
| contributes.views | no | Each element: id (\<name\>.\<local-name\>), container (a name matching ^[a-z][a-z0-9-]{0,31}$), title (1 to 40 characters), order (number, default 100) |
| contributes.commands | no | Each element: id (\<name\>.\<local-name\>), title |

The \<local-name\> part of an id consists of letters, digits, dots and hyphens, at most 64 characters, for example claude.sendComments.

Unknown keys at the top level of the manifest, unknown contributions in contributes, and containers whose name is well formed but which Reviewdesk does not have yet all produce only a warning on stderr: unknown keys and contributions are ignored, and views of an unknown container are hidden like views of a placeholder container. This way a plugin written for a later Reviewdesk that declares an extra contribution or a new container, in the spirit of an additive change, still loads on Reviewdesk version 1. This rule must exist from version 1, because a validator that has been released cannot be changed retroactively. supports() only protects members of api and ctx; for the manifest, the warning is what tells the plugin author they made a typo.

A plugin's options come from two places: the ones kept in the plugin file (rdk plugin set), and --plugin-opt for one run, which wins over a kept option of the same key and applies only to a plugin that is installed and enabled. The server half reads them through api.options. Values are strings. The Claude plugin declares status as a required option and receives through --plugin-opt the path of the status file written by the host (section 14), so a user who opens Reviewdesk by hand gets no Claude tab.

Why the manifest is a separate JSON file rather than an export of the module:

1. Reviewdesk can build the tab bar from the manifest before the plugin's script finishes loading, so tabs do not jump around when the page opens.
2. Reviewdesk checks apiVersion, the version, exposure and file permissions before running any line of plugin code.
3. With contributions as data, menus, keyboard shortcuts and the command palette can later read them without the plugin having run.

## 8. Server half interface

The server module exports two functions:

```js
export async function activate(api) { ... }   // required if the server field is present
export async function deactivate() { ... }    // optional
```

### The api object, version 1

| Member | Meaning |
|---|---|
| api.manifest | The validated manifest, read-only |
| api.options | Object of strings: the options kept for this plugin in the plugin file, overridden by this run's --plugin-opt flags |
| api.app | { version, root, readOnly, mount, supports(feature) }: Reviewdesk version, absolute root, the --read-only flag, --prefix, feature detection |
| api.subscriptions | Array for the plugin to push Disposables into; Reviewdesk removes them in reverse order on shutdown |
| api.routes.register({ method, path, payload, writes, handler }) | Registers a route under \<mount\>/api/plugin/\<name\>/\<path\>. method is GET or POST. path matches ^[a-z0-9-]{1,32}$. payload (default false): the request content goes to an agent or a command (section 13). writes (default true, only meaningful for POST): false declares that the route writes no Reviewdesk file, so it still runs under --read-only. Returns a Disposable |
| api.events.emit(type, data, { retain }) | Pushes an event to every open page of this plugin. With retain: true, Reviewdesk keeps the last copy per (plugin, type) and replays it to a newly connected page and to listeners registered later. type matches ^[a-z][a-z0-9-.]{0,63}$; one starting with "app." is rejected |
| api.host.notify(type, data) | Prints one line on stdout for the host: the prefix "reviewdesk-plugin: " followed by single-line JSON { plugin, type, data }. Reviewdesk fills in plugin itself. If data cannot be serialised, it throws. If stdout is closed, it is ignored. When plugins are present, Reviewdesk redirects console.log, console.info and console.debug to stderr before loading plugins, while Reviewdesk's own lines and host.notify lines are written through a reference to stdout kept aside beforehand. This way a plugin that accidentally logs a file name containing a fake "reviewdesk-plugin:" line cannot inject into the host's channel. A plugin that deliberately writes to process.stdout directly can still do so, because plugins run with full privileges |
| api.diffs.set(rel, baseline, diff, { label, note }), api.diffs.clear(rel, baseline?), api.diffs.onFileChange(listener), api.diffs.onDone(listener) | Only with the diffs.write capability. Pushes a one-file unified diff for a document under the root, under a baseline id the plugin chooses; clear without a baseline drops all of this plugin's diffs of rel. A plugin clears only its own, and they all go when it is disposed. onFileChange calls listener(rel) when a file holding a diff changes on disk. onDone calls listener({ baseline, paths }) when the reader is done reviewing some of this plugin's diffs, and without it the page offers no "Done reviewing" for them. docs/adr/diffs.md |
| api.roots.add(folder, { label }), api.roots.remove(label), api.roots.list() | Only with the roots.write capability. Serves another folder beside the root, as a top-level folder named by the label add resolves to; its paths are label/path. A plugin removes only its own roots, and they all go when it is disposed. docs/adr/roots.md |
| api.files.resolve(rel) | Promise of the absolute path (realpath) of rel inside the root, through safeResolve. Rejects with PathError if it escapes the root |
| api.log.info, warn, error | Print to stderr with the plugin name as prefix. Never print to stdout, so stdout carries only Reviewdesk's lines and host.notify lines |

### Route handler

1. Receives { body, query }. body is always a plain object: a POST with no body gives {}; if body is null, an array, a number or a string, Reviewdesk returns 400 before calling the handler. query is an object of strings; for repeated keys the last value wins.
2. Returning a JSON value makes Reviewdesk send 200; returning undefined sends 204.
3. Throwing an error with a status field between 400 and 599 and a message: Reviewdesk sends exactly that status with body JSON { error: message }. Any other error: 500 with body { error: "Plugin error" }, details printed to stderr. Stack traces never reach the page. Every error caused by Reviewdesk's locks (Origin, content type, size, read-only) also returns body { error }, so ctx.server.call sets Error.message from the error field in every case.
4. A handler cannot choose a 2xx code other than 200 and 204. A route that accepts a request and then processes it asynchronously (like the Claude plugin's routes) returns 200 with the request id.
5. Plugins do not receive raw req and res: Reviewdesk keeps body reading, the size limit (64 KiB), parsing and response writing, so every route passes through the same checkpoint.

## 9. Page half interface

The client module exports:

```js
export async function activate(ctx) { ... }   // required if the client field is present
export function deactivate() { ... }          // optional, not guaranteed to run when the page closes
```

### The ctx object

The "Version" column says 1 for parts built now and "placeholder" for parts that already have a name. Placeholder members are present on ctx, but ctx.app.supports returns false for them, and calling them returns null.

| Member | Version | Meaning |
|---|---|---|
| ctx.subscriptions | 1 | Array of Disposables, removed in reverse order when the plugin shuts down |
| ctx.app | 1 | { version, apiVersion, readOnly, supports(feature) } |
| ctx.views.registerProvider(viewId, provider) | 1 | Registers a provider that builds the view. Returns a Disposable |
| ctx.commands.register(id, handler) | 1 | Registers a handler for a command. Returns a Disposable |
| ctx.commands.execute(id, ...args) | 1 | Runs a command of any plugin, returns a Promise of the result. A command that already has a handler runs immediately, even while its owning plugin is still activating |
| ctx.document | 1 | The open document, see the table below |
| ctx.server.call(path, body, query) | 1 | POST to a route of the plugin itself. Sends {} when body is undefined. Resolves the JSON, resolves undefined on 204, rejects with an Error that has a status field when not 2xx |
| ctx.server.get(path, query) | 1 | GET a route of the plugin itself, same return rules |
| ctx.server.on(type, fn) | 1 | Listens for events this plugin emits. If there is a retained copy of that type, fn is called immediately with it. Returns a Disposable |
| ctx.server.state, onDidChangeState(fn) | 1 | connecting (default, until the event stream opens for the first time), connected, disconnected |
| ctx.ui.toast(text, { level }) | 1 | Short notification in the corner of the page, hidden automatically after 4 seconds. Reviewdesk does not have a toast component yet; version 1 adds it |
| ctx.storage.get(key), set(key, value) | 1 | JSON in localStorage, with keys under a prefix of the plugin's own |
| ctx.theme | 1 | { kind: light or dark, baseSheet, onDidChange(fn) } |
| ctx.decorations.tree.register(provider) | placeholder | provider.decorate(path) returns { badge, tooltip, level } or null for each file tree row |
| ctx.menus | placeholder | No functions: menus are declared in the manifest (contributes.menus) and reference commands |

### Provider and the view object

provider is { resolve(view), resolveEarly }. resolveEarly (default false) asks for the view to be built right after activate instead of the first time the tab is selected, for views that need a status badge from the start. resolve receives:

| Member | Meaning |
|---|---|
| view.id, view.container | The view's id and container |
| view.root | The view's own shadow root (mode open). The plugin builds any DOM it likes here |
| view.visible, view.onDidChangeVisibility(fn) | Whether the view is visible: its tab is selected and the dock is open |
| view.setBadge({ summary, detail, level }) | summary: status text, at most 40 characters, announced by screen readers when it changes. detail: secondary part that changes continuously (running time), not announced. level: ok, attention, critical, or null. Reviewdesk redraws the badge at most once per second |
| view.reveal({ focus }) | Selects this tab, opens the dock if it is collapsed, and moves focus into the panel if focus is true |

### The ctx.document object

| Member | Meaning |
|---|---|
| path | Relative path of the open file, or null |
| mode | view or edit |
| isDirty | The buffer has unsaved changes |
| isComposing | The comment composer is open with unsaved text |
| selection() | { text, startLine, endLine } of the current selection in the document, or null. text leaves out text that the document hides itself, as with comment quotes |
| onDidChange(fn) | Called when path, mode, isDirty or isComposing changes, with all four values. Returns a Disposable |
| open(path, { anchor }) | Opens a file in the page as when clicking it in the tree. anchor is a heading slug as in a Reviewdesk URL. The Promise resolves true once opened, false when the reader cancels in the unsaved-buffer dialog |
| save() | Saves the buffer like Ctrl+S. Resolves immediately if not dirty. Rejects when no file is open, when saving fails (version conflict) or under --read-only |

Everything written to the DOM from plugin data (tab labels, summary, toasts) goes through textContent, not innerHTML.

## 10. Theme and CSS guidelines for plugins

### Tokens

Reviewdesk declares the following CSS variables on :root, with values that change between the light and dark theme. CSS variables pierce shadow DOM, so views use them directly. These are the committed names; the existing internal variables (--bg, --fg, --accent...) remain internal and may change.

| Token | Current mapping or new value |
|---|---|
| --rd-bg, --rd-bg-pane, --rd-bg-code | --bg, --bg-pane, --bg-code |
| --rd-fg, --rd-fg-muted | --fg, --fg-muted |
| --rd-border, --rd-hover | --border, --hover |
| --rd-accent, --rd-accent-bg | --accent, --accent-bg |
| --rd-ok, --rd-attention, --rd-critical | New, used for the three status levels |
| --rd-font-ui, --rd-font-mono | The page's UI font and code font |
| --rd-radius, --rd-space-1 to --rd-space-4 | Corner radius and four spacing steps |

### Base stylesheet

ctx.theme.baseSheet is a prebuilt CSSStyleSheet. A view opts in with view.root.adoptedStyleSheets = [ctx.theme.baseSheet, ownSheet]. It defines the classes rd-button, rd-button--primary, rd-button--danger, rd-input, rd-textarea, rd-row, rd-stack, rd-muted, rd-status--ok, rd-status--attention, rd-status--critical. These classes are also part of the commitment.

### Constraints from the page's Content-Security-Policy

1. Do not use inline event attributes (onclick="...") and do not insert script tags: they do not run. Attach events with addEventListener.
2. Do not use eval, new Function, or setTimeout with a string.
3. Inline styles and style tags inside the shadow root are allowed.
4. Plugin scripts may only be loaded from the plugin directory, through the /plugin/\<name\>/ path that Reviewdesk adds to script-src (section 11). Remote images are allowed, following the page's img-src rule.

Content in a view that renders wrongly, breaks layout or looks bad is the plugin's problem. Reviewdesk only guarantees that the view stays within its area (shadow root, panel size) and that JavaScript errors through ctx are contained (section 11).

## 11. Lifecycle and errors

### Server: loading plugins

Reviewdesk loads every plugin the plugin file enables, the shipped ones included, in file order; when two open the same files, the later one wins. Each goes through the steps below. A plugin that fails one is skipped, with the reason on stderr on a line starting with "plugin \<name\>: " and ending in "; skipped", and Reviewdesk still starts. A plugin named by --require-plugin that fails, or is not enabled, refuses the start instead (exit code 2), with the same line minus "; skipped":

1. Read and validate the manifest against the table in section 7.
2. Check that apiVersion is in the set Reviewdesk supports, and that the Reviewdesk version satisfies the manifest's reviewdesk condition.
3. Check file permissions and the exposure conditions (section 13).
4. Import the server module and call activate(api), waiting at most 10 seconds. During this time the server is not listening yet, so the page never sees a half-loaded plugin.

Without --require-plugin, one broken plugin must not stop every run in every directory, so it is skipped. A host that depends on a plugin names it with --require-plugin, because a Reviewdesk running without that plugin looks normal but has lost functionality without anyone knowing. It is then the host's responsibility to rerun reviewdesk without the plugin if it wants to (section 14 describes how the dock does it).

When the server closes: Reviewdesk stops accepting connections and cuts open connections (the event stream does not end by itself), and at the same time calls each plugin's deactivate() in reverse order (at most 3 seconds per plugin), then removes api.subscriptions in reverse order. The process exits when both are done, at the latest after 4 seconds when plugins are present (1 second when there are none). If a route is removed while the server is still running, new requests get 404.

### Server: serving plugins to the page

1. /api/config gains a plugins field: an array of { name, displayName, version, contributes, client }. client is a path relative to the mount (of the form plugin/\<name\>/client.js), and the page builds the URL the same way app.js builds API URLs, so it works correctly under --prefix. If there is no client field, client is null.
2. /api/config gains a pluginArgs field: the --require-plugin, --no-plugins and --plugin-opt flags of this run, so the offline screen can build the full rerun command.
3. \<mount\>/plugin/\<name\>/\<path\> serves files in the plugin directory, through safeResolve with the plugin directory as the root. Only the extensions .js, .mjs, .css, .json, .svg, .png, .webp; other extensions get 404. .js and .mjs files carry Content-Type text/javascript. A client can import modules next to it with relative paths.
4. The page's script-src gains the source http://\<host\>\<mount\>/plugin/ when plugins are present, next to the existing /static/ source. 'self' is not added.
5. Plugin events share the /api/events connection the page already holds, under the event name plugin, each event carrying { plugin, type, data, seq, instance, retained }. seq increases within one server run, and instance is a random string for that run. No extra connection is opened: HTTP/1.1 limits each origin to about 6 connections, and one extra connection per tab would make requests start hanging from the third tab onwards. /api/events also accepts calls without a path, for a page that has no file open yet or has opened a file that failed. A new connection receives the retained events first.
6. Each time the file changes, the page closes the old connection and opens a new one for the new file, as Reviewdesk already does. For plugins, this is not a lost connection: ctx.server.state only changes to disconnected when the connection fails, not when the page closes it itself to follow another file. The new connection receives the retained events again; the page drops events with the same instance and a seq no greater than the event already delivered for the same (plugin, type), so listeners do not hear old messages again. Non-retained events emitted in the few milliseconds between the two connections may be lost; state that must arrive for certain should be emitted with retain.

### Page: activation

1. app.js reads /api/config and builds the dock and tabs from contributes. At this point tab badges have only the title.
2. For each plugin with a client: import(), call activate(ctx), wait at most 5 seconds. Plugins are activated in parallel, not one after another: if plugin A calls a command of plugin B during activate, it does not have to wait for B's turn, which would only start after A.
3. activate throws or times out: the plugin enters the error state. All its Disposables are removed immediately. Every view of it shows the panel "Plugin \<displayName\> failed to start" with the message, and a critical level badge. If the activate Promise keeps running and registers things afterwards, it receives empty Disposables that have no effect. Other plugins run normally.
4. Views are built lazily: provider.resolve only runs the first time that tab is selected while the dock is open, except for providers that declare resolveEarly. Before resolve, the tab badge has only the title.
5. The page half shuts down when the page closes or when the plugin enters the error state. There is no way to shut a plugin down midway in version 1.

### Edge cases and behaviour

| Situation | Behaviour |
|---|---|
| Two plugins with the same name, or an outside plugin with the name of a shipped one | The later one fails to load: skipped, or the start refused when it is required |
| A view or command whose id does not start with \<name\>. | Refuse to start |
| A container with a well-formed name that Reviewdesk does not have yet | The view is not shown, warning on stderr (section 7) |
| A view declared for a placeholder container | Not shown, no error |
| A view declared but the plugin has no client field | The panel immediately shows "Plugin has no page half", without waiting |
| A tab opened before the provider is registered | The panel shows "Loading"; if there is still none 5 seconds after activate, it shows "Plugin does not build this view" |
| registerProvider or commands.register with an id not in the manifest | Throws |
| Registering the same id a second time while the first has not been disposed | Throws |
| routes.register with a duplicate method and path | Throws |
| routes.register with payload true when the conditions of section 13 are not met | Throws, so activate fails and the plugin fails to load |
| commands.execute with an unregistered id, or one belonging to a plugin in error | Rejects with an Error whose name is CommandNotFound |
| commands.execute when the command already has a handler | Runs immediately, even inside the activate of its own owning plugin. If it waited for activate to finish, a plugin calling its own command in activate would wait for itself until the 5-second timeout |
| commands.execute when the command has no handler yet and its owning plugin has not finished activating | Waits for activate to finish, then looks up the handler again; if there is still none, or that plugin is in error, rejects as in the row above |
| A provider is disposed after the view has been resolved | The shadow root's content is cleared, and the panel shows "Plugin does not build this view" |
| A plugin calls api.events.emit with a type starting with "app." | Throws |

### Page: runtime errors

1. Every callback a plugin hands to ctx (provider, command handler, event listener) is wrapped by Reviewdesk in try/catch, including rejected Promises.
2. Error in resolve: that view's panel shows the error, other views are unaffected.
3. Error in other callbacks: logged to the console with the plugin name; the first time, a toast "Plugin \<displayName\> hit an error" is shown. The plugin is not shut down.
4. Errors from listeners the plugin attached itself with addEventListener on its own DOM cannot be caught by Reviewdesk; those are the plugin's responsibility.

### Page: losing and regaining the connection

1. The event stream breaks: ctx.server.state changes to disconnected. The page reconnects using Reviewdesk's existing mechanism: EventSource retries automatically, and when the server stops entirely, the offline screen polls /api/config every 2 seconds and then reopens the stream. No second reconnection mechanism is added.
2. Reconnected: state changes to connected, and listeners receive the retained events again. The server may have restarted, so the plugin treats retained events as the current state.
3. After reconnecting, the page rereads /api/config. If the plugin list (name and version) differs from last time, the page shows the banner "Reviewdesk plugins have changed, reload the page", because the old client still running may not match the new server.
4. Server stopped entirely: the existing offline screen appears as it does today. The rerun command on that screen includes pluginArgs.

## 12. Version evolution

1. apiVersion is an integer, increased only when the behaviour of an existing member is changed or removed. Adding a member, a container or a decorator is an additive change and keeps apiVersion.
2. Reviewdesk supports a set of apiVersions. When moving to a new apiVersion, Reviewdesk keeps the old one alongside for at least one minor version of Reviewdesk, and prints a deprecation warning to stderr when loading a plugin that uses the old one.
3. Additive features have fixed names and are detected with supports(name) on both api.app and ctx.app. A plugin that uses an additive feature must detect it first; Reviewdesk does not guarantee that members not detected are present. Version 1 returns true for: container:dock, document.save, document.open, document.selection, document.isComposing, ui.toast. Placeholders: container:right-pane, container:left-pane, decorations:tree, menus, keybindings, palette.
4. Experimental features have names starting with "experimental.". A plugin must declare that name in the experimental field of its manifest before it can use it. Experimental features may change in any version without increasing apiVersion.
5. Reserved names: event types starting with "app.", view and command ids without the plugin's \<name\>. prefix, a plugin named "reviewdesk".
6. The host checks before passing --require-plugin with the command rdk --plugin-api, which prints one JSON line { apiVersions, features }. An old reviewdesk without this command exits non-zero, and the host treats it as not supporting plugins. rdk plugin help, and the summary add and enable print, warn that plugins run with the full privileges of reviewdesk.

## 13. Security

### Trust level

A plugin is trusted as much as the reviewdesk command itself. The server half runs in the reviewdesk process with the user's full privileges. The page half runs in the same origin as app.js. Reviewdesk does not isolate plugins: node:vm is not a security boundary, and a sandboxed iframe or an unprivileged worker would cost what it costs Figma (section 3) for a plugin the user chose to run themselves.

The security boundary lies in three places: who decides to load a plugin, who can call a plugin's routes, and whether document content can run scripts or act on the page.

### Attackers and assets

| Attacker | How they reach Reviewdesk |
|---|---|
| A foreign web page open in the same browser | Sends requests to 127.0.0.1:\<port\>, or DNS rebinding |
| Malicious markdown content | Files in the directory Reviewdesk serves: partner documents, downloaded files, Claude answers quoting foreign content |
| Someone on the same network | When Reviewdesk binds a non-loopback address, or sits behind a tunnel with --allow-host |
| Another user on the same machine | Connects to the loopback port, like every user on the machine; writes into the plugin directory or its parent directories when permissions allow; pre-creates shared directories under /tmp |
| Another process of the same user | Cannot be defended against: it already has every privilege Reviewdesk has |

The most valuable asset the Claude plugin adds is the ability to send prompts into Claude Code on the user's behalf. Claude can run shell commands, so whoever can send a prompt can control the machine.

In this document, loopback means --host is 127.0.0.1, ::1 or localhost.

### Loading conditions

1. Plugins are loaded only from the list in the user's global plugin file (docs/adr/plugins.md). There is no config file in the root, no environment variable, no route that loads plugins.
2. The plugin directory and the root must not contain each other, compared segment by segment after realpath, as safeResolve does. If the plugin directory contained the root, the document's .js files would be served under /plugin/, the path that script-src trusts.
3. On Linux and macOS, the manifest, every file the plugin points to, and every directory from the plugin directory up to / must:
   - be owned by the user running reviewdesk or by root;
   - not be writable by others;
   - not be writable by the group, unless that group is the user's private group: the gid equals the process's primary gid and the uid, the group name equals the user name, /etc/group lists no other members, and no other account in /etc/passwd has that gid as its primary group (primary gids live in /etc/passwd, and /etc/group does not list those users). Ubuntu defaults to umask 0002 with a private group per user, so folders in the user's home have mode 775; blocking every group write bit would block every plugin kept there. A group not present in /etc/group (coming from LDAP, sss) is not trusted.
   - A directory owned by root that is world-writable but has the sticky bit (like /tmp) is accepted: the sticky bit prevents others from renaming or deleting entries they do not own.
4. The plugin file itself and every directory above it follow the same ownership rules; otherwise no plugin is loaded from it. A plugin of the package (source builtin:\<name\>) is trusted as the package is, so its folder skips the permission walk, wherever npm put it; it still may not contain the root or sit inside it.
5. The configuration directory is never read or written over HTTP, even when the root holds it.
   - The walk up to / runs on the realpath of the plugin directory, so a symlinked directory is checked where it actually lives. Inside the plugin directory, every file and subdirectory is checked with lstat, and symlinks are rejected, because what they point to could be anywhere.
4. POSIX ACLs are not checked. Anyone granted write access by ACL on a parent directory of the plugin can replace the plugin. This limitation is acknowledged, not hidden.
5. Windows skips condition 3.

### Exposure and payload routes

1. exposure local (default): Reviewdesk refuses to load the plugin when binding a non-loopback address, or when --allow-host is present.
2. exposure network: loads when Reviewdesk is open to the network, but Reviewdesk requires --password.
3. A route declared payload: true can be registered only when Reviewdesk binds loopback and has no --allow-host, regardless of exposure. A plugin cannot opt out of this condition.

These conditions block misconfiguration (for example running Reviewdesk through a tunnel while forgetting that the Claude plugin is loaded). They cannot block a plugin that deliberately lies about its routes, because the plugin already runs with full privileges.

### Locks on plugin routes

POST routes carry every lock of the file-write command, in the same order as handleWrite:

1. Host, blocking DNS rebinding.
2. The login session when --password is present; without --password, the cookie exchanged for the token in the link Reviewdesk prints (already in the code, see below).
3. --read-only: rejected, except routes declared writes: false.
4. Origin must be the page's own; a missing Origin is rejected. Blocks CSRF.
5. Content-Type application/json. HTML forms cannot send this type.
6. Body at most 64 KiB.

GET routes carry the Host and password locks like every Reviewdesk GET, and must not have side effects.

The Origin and Content-Type locks only stop browsers. Another user on the machine can set both headers with curl, so what stops them is the token: without --password, Reviewdesk generates a token on each run and prints it in the link, the page exchanges it for an HttpOnly cookie, and every request without the cookie gets 401. A host that reruns reviewdesk (like the dock) sets REVIEWDESK_TOKEN to keep one token, so open tabs keep working. Plugins do not need their own token: plugin routes sit behind the same cookie check. A script running in the page can use the cookie just like app.js, so what must be closed against it is still preventing foreign scripts from running in the page.

### Documents acting on the page (closed)

Closed in the code, before plugins existed:

1. The page's Content-Security-Policy allows scripts only from \<mount\>/static/ and the page's own inline scripts (by hash). 'self' is not used, because 'self' also trusts /files, and an iframe srcdoc in a document inherits the page's policy without frame-src blocking it. Frames and objects are forbidden, and the page cannot be embedded in a frame.
2. Three tags that act on the whole page are shown as text: style (changes the look of Reviewdesk's buttons), meta (refresh sends the page elsewhere), link.
3. #doc has contain: paint: fixed elements in a document do not escape the frame and cannot cover buttons outside it. Tags carrying attributes that lift an element into the top layer (popover, popovertarget, interestfor, command, commandfor) are also shown as text, because the top layer sits above every z-index and outside contain: paint.
4. Text the document hides itself with style= (zero size, transparent, pushed outside the frame) does not go into comment quotes and does not go into ctx.document.selection().
5. Files from /files carry Content-Security-Policy sandbox, except PDFs. An image name that is a symlink to another file type is rejected without --serve-all. Under --serve-all, files that are not images, PDFs or .txt are sent as downloads with type application/octet-stream. Every response has nosniff.

Remaining risk: a document can still use ordinary HTML and style= within its frame. It can show remote images (revealing that the document was opened), colour text the same as the background (slipping past the hidden-text filter, so the comment composer always shows the quote before saving), and build fake UI elements inside the document frame.

### Consequences for plugin authors

1. Routes that receive an intent (send comments, stop) keep payload false: a caller can only trigger what the user has already prepared.
2. Routes that receive content going to an agent or a command (a prompt) must declare payload true.
3. Content taken from the document (file names, headings, quotes, the selection) is untrusted data. When it goes into a prompt, force it onto one line or mark it clearly as a quotation; never concatenate it raw.

## 14. The dock's Claude plugin

### Where it lives and how the host loads it

1. The dock runs reviewdesk with a REVIEWDESK_TOKEN fixed for the whole session (already in the code), so rerunning reviewdesk does not make the page lose access and does not make the dock lose contact with the page.
2. The plugin ships in the reviewdesk package, in plugins/claude, so it always matches the reviewdesk that loads it. It is not a file type plugin, so the user enables it once with rdk plugin enable claude; the dock never edits the plugin file itself.
3. Before spawning reviewdesk, the dock runs rdk --plugin-api. If apiVersion 1 is in the result, it passes --require-plugin claude --plugin-opt claude.status=\<status file path\>. If not, it runs as it does today, with only the send button in the CLI, and the RDK tab notes that this reviewdesk does not have plugins yet.
4. Reviewdesk stops before printing the link, with a stderr line starting with "plugin claude: ", for instance "plugin claude: not enabled; run rdk plugin enable claude": the dock reruns reviewdesk without --require-plugin and --plugin-opt, on the same port, and shows the reason in the RDK tab. The user loses the buttons on the web but not Reviewdesk. Reloading reviewdesk in the RDK tab rechecks --plugin-api and retries the plugin.

### Session states and the source of each state

The dock computes status from engine events and keeps four flags: the main loop has a running turn (with turnId and start time), the session is waiting for the user, there is an unseen answer, and the dock is processing a request. The status shown to the reader is derived from those four flags, in the priority order of the table.

| State | summary | level | Entered when | Left when |
|---|---|---|---|---|
| Waiting for you in the CLI | Waiting for you in the CLI | attention | session.state has status waiting (permission prompt, question, dialog) | session.state has any status other than waiting |
| Running | Running (detail: 1m20s) | null | turn.start of the main loop (no agentId) | turn.complete of the main loop |
| Done, waiting for you | Done, waiting for you | attention | turn.complete of the main loop with reason answer and a non-empty answer | The page reports that the reader has opened lastReply (seen route); a new prompt is sent, from the CLI or from the page |
| Idle | Ready | ok | Every other case, including turn.complete with reason aborted (a stopped turn leaves nothing new to read) | |
| Lost connection to Claude Code | Lost connection to Claude Code | critical | The plugin's server half finds the status file missing, or updatedAt older than 10 seconds | The status file is updated |
| Lost connection to Reviewdesk | Lost connection to Reviewdesk | critical | ctx.server.state is disconnected | state returns to connected |

1. Background agents do not put the status into "Running": session.state reports busy even when a background agent is running, so the dock uses the main loop's turn.start and turn.complete for the running state, and uses session.state only to know about waiting.
2. When the dock itself calls $.turn.abort, the engine runs the hook chain but skips the hooks of the calling plugin, so the dock does not rely on the turn.abort event. A stopped turn, whether by Esc in the CLI or by the button on the page, always ends with turn.complete with reason aborted.
3. If the dock mod reloads mid-turn it loses the turnId: the engine replays session.state busy to the freshly loaded plugin, but does not replay turn.start. The dock treats the first session.state after loading, if it is not idle, as a running turn without a turnId: the status is Running, the Stop button is hidden, and stop requests from the page are rejected with the reason "stop it in the CLI". This flag clears on turn.complete of the main loop or when session.state returns to idle. Only the first session.state is interpreted this way, so background agents running afterwards do not make Running appear.
4. Busy, used for the send lock: running, waiting in the CLI, or the dock processing another request. Comments are the exception to running: they may be sent into a running turn, because they are about what Claude already wrote, and holding them until the turn ends would hold the review back. A typed prompt may not, since it could start work that collides with the turn's.
5. The plugin's server half compares updatedAt with the clock on every read (every 500ms), not only when the file content changes, and emits status as soon as the connection state changes. If the dock dies, the file stops changing, and that silence is exactly the news to report.

### Panel

1. Status line: a dot coloured by level, summary, detail.
2. A multi-line prompt box. Ctrl+Enter sends, like Reviewdesk's comment composer. Next to the Send button is a hint "@file is not expanded": the engine does not expand @file or pasted images for prompts sent by a plugin, even when sent as the user's words.
3. The Send button is disabled when busy, when the page has not connected to Reviewdesk or to Claude Code, and when this tab still has a request without a result.
4. The Stop button is shown when the main loop has a running turn and the dock knows that turn's turnId, even while the turn is waiting for permission approval in the CLI: that is when the reader most often wants to stop.
5. Comment block:
   - "Send N comments": N is the number of comments the plugin counts as due (comments.md, built so far), plus the files of the session the reader edited directly, which the dock counts on disk.
   - When the open document is dirty: "Save and send comments" (no N, because edits in the unsaved buffer have not been counted). Clicking it calls ctx.document.save() and then sends.
   - When ctx.document.isComposing: the button is disabled, labelled "Composing a comment".
   - N is 0 and not dirty: the block is hidden.
   - Disabled under the same conditions as the Send button except a running turn, so within a tab, comments cannot be sent squeezed in right after a prompt that has no result yet, nor while the CLI waits for the reader.
6. Turn finished: the status line shows a "New answer" link that opens lastReply with ctx.document.open. It does not navigate automatically, because the reader may be reading or editing another file. When the open document is lastReply, the page calls the seen route once for that answer.
7. The result of a send is shown as a toast, only in the browser tab that sent it (matched by id).

### Data flow

```mermaid
sequenceDiagram
  participant P as Page - Claude view
  participant S as reviewdesk - Claude plugin server half
  participant D as Dock mod in Claude Code
  P->>S: POST api/plugin/claude/prompt {text}
  S->>S: status file still has a heartbeat? if not, 503
  S-->>P: 200 {id}
  S->>D: stdout line reviewdesk-plugin {type prompt, data {id, text}}
  D->>D: if busy, reject; if idle, prompt.submit asUser and wait for the result
  D->>S: write status file (temp file then rename), add {id, result, reason} to requests
  S->>S: reread the file every 500ms, emit status retain when the state changes
  S-->>P: status event, the page finds its own id in requests
```

1. Plugin routes:

   | Route | Method | payload | writes | Body | Returns |
   |---|---|---|---|---|---|
   | prompt | POST | true | false | { text }, non-empty, at most 32 KiB | 200 { id } |
   | send-comments | POST | false | false | { text? }, a prompt to send after the comments | 200 { id } |
   | stop | POST | false | false | none | 200 { id } |
   | seen | POST | false | false | { path } of the answer the reader just opened | 200 { id } |
   | status | GET | | | | The current status |

2. The host is alive when the status file exists and updatedAt is within the last 10 seconds. Otherwise the POST routes return 503 "No Claude Code is connected to this reviewdesk", because no one is reading stdout to receive requests.
3. The server assigns an id (a random string) to each request and puts it in the data of the stdout line. The page disables the button from the click until requests in status contains its id, or after 15 seconds shows "No response received from Claude Code".
4. The dock reads reviewdesk's stdout line by line:
   - only chunks whose stream is stdout go into the line buffer; every chunk, stderr included, has its last 4000 characters kept in a diagnostic variable to show the reason when reviewdesk stops;
   - the buffer is a local variable of each spawn, joining chunks (a line may span two chunks, a chunk may contain several lines), and dropping a whole line longer than 64 KiB up to its newline character;
   - only lines that start exactly with "reviewdesk-plugin: ", parse, have plugin equal to claude, and have data.id as a string are processed;
   - requests are processed outside the read loop, through a queue shared with the send-comments button in the CLI. The read loop does not await processing. Each reviewdesk spawn gets a generation number; requests read from an older spawn are dropped.
5. The busy lock lives in the dock: prompt and send-comments are rejected when busy, with result rejected and a reason; send-comments is not rejected for a running turn alone.
6. A prompt goes to prompt.submit with asUser and without wait: false, so even if one slips past the lock, it waits until the session is idle instead of cutting into the running turn. Comments sent while a turn runs go with wait: false, which delivers them into that turn after the tool calls under way; with no turn running they start one as a prompt does. The dock waits for the submit result: if the result has a drop (rejected by a hook, a host limit), result is dropped with the reason.
7. send-comments writes the due comments to batch-<id>.json beside the status file before printing the line, and the dock reads that file once and deletes it. The plugin marks the comments sent only when the status file reports the request accepted; if it is dropped, they stay due. Comments are never removed from comments.md by a send: they stay until the reader accepts or reopens them. The dock moves an edited file's original forward only after the submit is accepted, and keeps it when the file was saved again meanwhile, so the newer edit goes out with the next send. The send button in the CLI writes a send call and comes back through the same path.
8. The dock calls the plugin through calls in the status file: { id, type: send } and { id, type: resolve, comment, outcome, note }, the latter from Claude's reviewdesk_resolve_comment tool. The plugin handles each id once and answers with a reply line { id, ok, error? }. A call already in the file when the plugin starts belongs to the reviewdesk before it and is not run: the dock keeps listing its calls, and a send run again would match that send's accepted request and mark comments sent that Claude never got. It also prints a pending line { id, count } whenever the number of due comments changes.
9. stop calls $.turn.abort({ turnId }) with the turnId taken from the main loop's turn.start.
10. Status file: the path is chosen by the dock and passed through --plugin-opt claude.status. The dock puts it in the session's .orig directory, a directory starting with a dot, so it does not appear in the tree and does not wake the watcher. The session directory sits next to the transcript file and is writable only by the user; it is not placed under /tmp, where another user could pre-create the parent directory and then swap the status file or the .orig originals. Content: { updatedAt, state (idle, running, waiting, done), busy, canStop, turnStartedAt, pendingComments, lastReply, requests, calls }. pendingComments counts only the direct edits; the plugin adds its own due comments before passing it to the page. requests keeps the 20 most recent results { id, type, result, reason }, not just the last one: two requests a few milliseconds apart are written within the same 500ms read cycle, and the page of the first request must still find its id. The dock rewrites the file every 2 seconds even when nothing changed (so updatedAt serves as a heartbeat) and immediately on any change, writing a temp file and then renaming it, because the engine's $.fs.write is not atomic while $.fs.rename is. The dock writes the file for the first time before spawning reviewdesk, so the server half sees a heartbeat as soon as it activates.
11. lastReply is the file name of the latest answer, relative to the session directory, which is also the reviewdesk root.
12. The server half passes to the page only the fields of the table above, with the correct types, whatever else the file contains.

### Conditions already in the dock

The plugin sends only comments made after its first start in this session folder (security.md, Comments) and refuses a resolve for a comment it did not send. The dock sends only edits that differ from the .orig original, and does not send a file without an original. File paths containing control characters are rejected; paths, quotes and the opening sentence are forced onto one line, and comment bodies are indented under their id, when assembling the prompt. This way the send button on the web cannot send planted comments or lines injected through file names.

## 15. Version 1 scope and roadmap

| Part | Version 1 | Later |
|---|---|---|
| Manifest, plugin file and rdk plugin command, --require-plugin, --plugin-opt, --plugin-api, load checks, file permissions, exposure | Yes | |
| Server interface (section 8) | Complete | |
| dock container, UX of section 6, keyboard handler fix for shadow DOM | Yes | |
| ctx: views, commands (register, execute), document, server, ui.toast, storage, theme | Yes | |
| Tokens and base stylesheet | Yes | |
| The dock's Claude plugin | Yes | Model selection, fast mode, usage |
| right-pane, left-pane containers | Placeholder | When a real plugin needs them |
| File tree decorator | Placeholder | Use case F1 |
| Menus, keyboard shortcuts, command palette for commands | Placeholder | Use cases F4, F5 |

Build order for version 1; all three steps already have code and tests:

1. Server core: manifest, --plugin-api, --plugin-opt, load checks, routes, events sharing /api/events, host.notify, serving plugin files, script-src adding /plugin/. After this step the dock can call the plugin with curl.
2. Page: dock container, ctx, toast, tokens, stylesheet, keyboard handler fix, error catching, rereading config on reconnect. Tested with the sample plugin.
3. Claude plugin and the dock side: checking --plugin-api, requiring the plugin, rerunning without it when reviewdesk refuses, reading stdout line by line, the processing queue, a status file with a heartbeat, the busy lock, abort, waiting for the submit result.

## 16. Testing and tools for plugin authors

1. The repo has examples/plugins/hello: a manifest, a server with one route and one retained event, a client with one view in the dock and one command. It is both an example for plugin authors and a test fixture.
2. loadPlugins takes plugin folders directly (an array of { dir, options, required }), and so does the e2e launch helper, so a test loads a plugin without writing a plugin file. The CLI and rdk plugin tests point REVIEWDESK_CONFIG_DIR at a temporary directory and never touch the real plugin file.
3. Server tests (node:test, using http.request for the locks because fetch drops the Origin header):
   - every row of the edge case table in section 11 that has a server side;
   - every invalid loading condition makes Reviewdesk refuse, including file permissions under umask 0002 with a private group (must load) and a group with other members (must refuse);
   - every lock of POST routes, writes: false running under --read-only;
   - payload routes rejected when --allow-host is present or the bind is not loopback;
   - an empty body becomes {}, a null or array body gives 400; handler errors become 500 without exposing the stack;
   - host.notify prints exactly one line when data contains newline characters;
   - retained events are replayed to new connections;
   - serving plugin files does not leave the plugin directory; script-src has /plugin/ and does not have 'self';
   - rdk --plugin-api prints the correct JSON;
   - the plugin file: every rdk plugin command, an unknown format version and a file others can write load no plugin, a broken entry is refused naming it, the configuration directory is never served or written over HTTP.
4. Browser tests (Playwright):
   - no plugins means no dock; tabs appear from the manifest before the client finishes loading;
   - lazy resolve and resolveEarly; the page-side edge case table;
   - ctx.server.on registered after a retained event has arrived still receives it;
   - typing "e[/c" and Esc in a view's input box triggers no Reviewdesk shortcut;
   - the dock's backtick and Esc keys; bottom padding following the dock height;
   - tokens change with the theme; losing and regaining the connection receives status again; a changed plugin list after reconnecting shows the banner;
   - with three browser tabs open at once, requests in the third tab do not hang.
5. Dock tests:
   - a stdout line split across two chunks is still joined; a stderr chunk in between does not corrupt the stdout line; an overly long line is dropped;
   - restarting reviewdesk while a request is being processed does not push the tab into the error state;
   - prompts are rejected when busy, including while waiting; background agents do not make it busy;
   - when the submit is dropped, the comments stay due and the request's result in requests is dropped;
   - reviewdesk_resolve_comment writes a resolve call and answers with the plugin's reply, or says the plugin did not answer;
   - stop calls abort with the correct turnId;
   - when reviewdesk exits with code 2 because of the plugin, the dock reruns it without --require-plugin and --plugin-opt.

## 17. Open questions

1. Should the version 1 interface go into the README, or be marked experimental and documented only in docs/ until Reviewdesk reaches 1.0? reviewdesk is a public npm package, so putting it in the README is a commitment to outsiders, but docs/ is not part of the npm package, so plugin authors can only read it in the repo.
2. Should prompts sent from the page be marked with their source? This version sends them verbatim, as if the user typed them in the CLI. Marking them would let the transcript distinguish words typed in the CLI from those typed in the browser, at the cost of extra text in the prompt.
