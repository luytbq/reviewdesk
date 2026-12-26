# Reviewdesk principles

Reviewdesk is a review desk that runs on the user's own machine. The user reads text files in the browser, comments on the exact passage that needs it, hands the comments to Claude or the author, and follows each comment until it is done.

## Does

1. Shows every text file so it reads well: markdown rendered, code highlighted, diffs line by line.
2. Comments the same way on every file type, and tracks each comment until it is closed.
3. The core owns the review loop and the comment store. Everyone else, plugins and Claude included, goes through the core's API.
4. Safe by default: loopback only, an access token, a lock on every write, document content never runs on the page, secret files are blocked.
5. Light: no build step, few dependencies, runs on Linux, macOS and Windows.

## Does not

1. Become an IDE or a WYSIWYG editor.
2. Do multi-user collaboration, cloud sync or accounts.
3. Parse binary files in the core. That belongs to plugins running in a sandbox.
4. Run the content of a document.
5. Send anything off the machine, except the check for a newer version, which can be turned off.
6. Act on comments in the user's place.
7. Keep backward compatibility when it makes the design worse, for as long as Reviewdesk has no user besides its author.

The design decisions and their reasons are in docs/adr.
