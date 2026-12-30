# Security

Every security decision in Reviewdesk, by area. The code-level invariants (the order of locks, which test pins what) are in .claude/CLAUDE.md; the plugin threat model is in docs/plugin-design.md, section 13.

## Baseline

### Listen on loopback only and refuse unknown Host headers

Status: Accepted

By default Reviewdesk binds 127.0.0.1 and refuses any request whose Host is not a loopback name. Opening it up takes an explicit --host and --allow-host.

Why: it stops DNS rebinding from a web page the user has open.

### Every request needs a token or a signed-in session

Status: Accepted

Without --password, each run makes a token (or takes REVIEWDESK_TOKEN), prints it in the link, and the page trades it for an HttpOnly cookie. With --password, every route except sign-in requires a session. --no-token turns the token off.

Why: every user on the machine can reach a loopback port, and a non-browser client sets Origin to whatever it likes.

### Every write goes through the same locks, in the same order

Status: Accepted

The order: --read-only, an Origin that is the page's own, Content-Type application/json, then the path check. Saving never creates a file.

Why: the Host check does not stop CSRF; Origin plus Content-Type forces a foreign page into a preflight nobody answers.

### Document content never runs on the page

Status: Accepted

The Content-Security-Policy allows scripts only from /static/ and the page's own inline scripts by hash. Tags that act on the whole page and attributes that lift an element into the top layer are shown as text. The document pane has contain: paint. Files served from /files carry a sandbox CSP.

Why: a document's HTML is kept so it renders, so the barrier is the page's policy, not an HTML filter.

### Only one request leaves the machine

Status: Accepted

The check for a newer version on npm, at most once a day, silent on failure, and off through an environment variable.

## Document types

### HTML and SVG are shown only as source

Status: Accepted

For code and text types, content is always escaped. HTML and SVG never become live DOM. An SVG viewed as an image goes through /files with its sandbox CSP.

Built so far: the media plugin does not claim .svg, so an SVG always opens as source. A PDF is served from /files without the sandbox, because Chrome refuses to show a PDF under one, and its viewer runs a PDF's scripts apart from the page; it is opened in a new tab, never framed.

Built so far: the text plugin opens .html and .svg and escapes every byte that highlight.js does not wrap in its own spans, so the html it returns holds no tag of the document's; test/text.test.js and e2e/text.spec.js pin it.

### Secret files are blocked by default

Status: Accepted

The default block list, by base name with case folded: .env and .env.<anything>, *.pem, *.key, the ssh private keys id_rsa, id_dsa, id_ecdsa and id_ed25519, and credentials and credentials.json (src/workspace/secrets.js). Serving them takes --serve-secrets. The core applies the list before it asks which plugin claims a file (FileTypeRegistry.match), so a plugin declaring .env does not unblock it, and guardPath refuses such a path with 403 on every route, /files included, judging the file a symlink lands on as well as the name asked for. A symlink to a secret file is left out of the tree and search too.

Why: once files beyond markdown can be viewed, Reviewdesk could leak secrets easily, above all through a tunnel.

## Comments

### Only the core writes the comment file, and the core stamps the author

Status: Accepted

The routes that add and resolve comments carry every lock a write does. The core stamps the author and the handler from the channel the request came through (the page, which plugin, Claude's tool), never from what the caller claims. A plugin cannot pass itself off as the user.

Built so far: the routes take no author field and write user; api.comments.resolve writes the plugin's manifest name, so Claude's tool, which reaches the core through the Claude plugin, writes claude. Resolve from a plugin is refused under --read-only and for a path no file type plugin opens, the same rules the routes follow. The writer refuses an author holding a middle dot or an asterisk, which would forge a reply line.

### Planted comments are never handed to an agent as the user's words

Status: Accepted

A cloned repo can already contain .reviewdesk/comments.md. Whatever hands comments to an agent (the Claude plugin, say) snapshots the set of comment ids when it starts and passes on only comments created after that.

Built so far: the Claude plugin takes the ids in the file at its first start as planted, and records every id that appears after that as its own in its ledger, which lives beside the status file in the dock's session folder rather than in the served root, so a clone cannot plant a ledger either. Only its own comments are ever due, and the reviewdesk_resolve_comment tool is refused for a comment it did not send.

Why: a comment that reaches Claude is read as the user speaking, and Claude can run shell commands.

### Heading fields hold no line breaks or control characters

Status: Accepted

The core refuses to write a field containing a line break or a control character, the document path included.

Why: a line break in a path would open a forged comment in the file.

### Comment bodies and quotes are untrusted data

Status: Accepted

Whatever puts a comment into a prompt forces it onto one line or marks it clearly as a quotation, never splices it in bare.

Built so far: the dock's prompt puts each quote in double quotes on one line and indents every line of a body and its replies under the comment's id, with control characters replaced.

## Roots

### A root a plugin adds is served like the first one, never more widely

Status: Accepted

An added root passes the same resolver, secret file rule, configuration directory check and write locks as the first. It may not contain or sit inside the configuration directory or a loaded plugin's folder, since a page that can write files there would choose the code Reviewdesk runs next. Only a plugin with roots.write adds one; the page cannot. A path naming the root itself opens nothing, so no write reaches the folder that holds the root.

## Plugins

### Two trust levels, separate from contribution kinds

Status: Accepted

1. A plugin with a server half runs inside the Reviewdesk process and is trusted like the reviewdesk command itself. For it, the capabilities in the manifest are a contract, not a barrier: any bypass is outside the contract and visible in review.
2. A file type plugin, shipped or outside, renders on the server and its html goes into the document pane under the page's CSP. The core passes every renderer's html through defusePageTags first, so style, meta, link and the top-layer attributes are shown as written rather than taking effect.

Why: Node has no real isolation boundary for code sharing a process, and an outside file type plugin enabled in the plugin file is the user's choice, trusted like any other plugin with a server half. What a renderer could still do to the page beyond its own pane, without a script, the core's defusing takes away. A sandboxed cross-origin iframe for outside views would also cut what a parser bug in the plugin can reach, at the cost of the outline, mermaid and scroll memory working only in the page; it stays open for a plugin that renders untrusted formats with a parser of its own.

### A file type plugin never writes a file

Status: Accepted

An editor supplied by a plugin only hands the new text to the core. The core saves it when the user presses the core's own Save button, to the open file only, through every write lock and the version check.

Why: a malicious file that takes over the view parsing it could otherwise rewrite itself without the user knowing.

### A pushed diff never becomes markup

Status: Accepted

A diff comes from a plugin and may quote anything a file ever held. The page puts a removed line's text in a data attribute drawn by css and a label in an option's text, never in innerHTML. The core accepts a diff only for a path that passes safeResolve and that a file type opens as text, so a secret file refused by the registry gets no diff either, and /api/diffs lists only such paths.

### Content taken from a document is untrusted for every plugin

Status: Accepted

File names, titles, quotes and selections can all be written by a stranger. A route that receives an intent sets payload false; a route whose content goes to an agent must declare payload true.

### Plugin exposure

Status: Accepted

exposure local (the default): not loaded when Reviewdesk is open to the network. exposure network: loadable, but requires --password. The shipped file type plugins are exempt from both rules: they add no routes, and without them there is nothing to read. A route that declares a payload registers only when Reviewdesk binds loopback without --allow-host.

### Only the user at the command line decides which plugins load

Status: Accepted

1. The plugin list lives only in the user's global plugin file (plugins.md): no configuration file in the served directory, no environment variable choosing plugins, no route that loads a plugin, no enabling or disabling from the page. REVIEWDESK_CONFIG_DIR moves the whole configuration directory, which is the user's own choice at their own shell; it does not name plugins.
2. plugins.json is written with mode 0600, in a directory created with mode 0700. The file and every directory from it up to the root must meet the same ownership conditions as a plugin directory (owned by the user or root, not writable by others, writable by the group only when it is the user's private group). Otherwise no plugin loads from it, with a clear error, and the run goes on with the shipped file type plugins alone; a --require-plugin run refuses to start.
3. The configuration directory is blocked from being served or written: every path from the network passes safeResolve and then a check against the configuration directory, by its given spelling and its realpath, without case on macOS and Windows. A request inside it gets 403, even when the user serves their home directory. src/server/server.js guardPath; test/fs-ops.test.js pins it.
4. A plugin of the package (source builtin:\<name\>) is trusted as the package is: its folder skips the file permission walk, as the shipped file type plugins do, since reviewdesk already runs from that install. It still may not contain the served directory or sit inside it.

Why: a configuration file in the served directory would let a cloned repo load its own code. Without blocking the configuration directory, a Reviewdesk page allowed to write JSON files could edit the plugin list.
