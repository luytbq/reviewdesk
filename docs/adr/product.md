# Product

## Reviewdesk is a new tool; markdown-explorer stays as it is and is marked deprecated

Status: Accepted

markdown-explorer (the mdv command) keeps its name, repo and npm package at 0.1.17, and gets no new features. Its README carries a deprecation notice pointing to Reviewdesk, and that notice is pushed only once the Reviewdesk repo and package exist. Reviewdesk is its own repo; its code starts as markdown-explorer's history and is then reorganised as code-layout.md describes.

Why: markdown-explorer is published on npm, and renaming its repo and package would leave the people who installed it without a clear upgrade path. The new scope (every text file, comments tracked until closed, many kinds of plugin) has left the identity of a markdown reader behind, so the old name no longer says what the tool does.

Consequences: the two tools coexist for a while. markdown-explorer's comments are not migrated, since they are stored in a completely different way (comments.md). The MDV tab of the dock mod and the mdv-review skill switch to Reviewdesk once it is good enough to use.

## The name is Reviewdesk

Status: Accepted

Repo luytbq/reviewdesk, npm package reviewdesk, command rdk. The tool's hidden directory is .reviewdesk. Environment variables use the prefix REVIEWDESK_. The CSS prefix is rd-. In the plugin API, the object describing the program is ctx.app and api.app.

Why: a desk, where documents are put down to be read, marked and handed back, is close to what the tool does. Reviewdesk says it plainly, and the name was free on npm. Margin (notes in the margin) is further from the meaning; Copydesk needs knowledge of newsrooms to read; Proofdesk leans towards proofreading; Agentdesk stresses the agent rather than the reviewing; Desk is too generic to search for.

The command is shorter than the package because it is typed often. rd is not usable: it deletes directories in the Windows shell, and oh-my-zsh aliases it to rmdir. The npm package name rdk belongs to someone else, so the package cannot share the command's name.

Consequences: rdk is the package's only command, which is what lets npx reviewdesk run it; a second bin entry would break that unless one is named reviewdesk. The AWS Config Rule Development Kit also installs a command named rdk, and on a machine with both, the first on PATH runs.
