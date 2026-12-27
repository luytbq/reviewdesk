# Code layout

## One repo, one package

Status: Accepted

The core, the page and the shipped plugins share one repo and one npm package. No npm workspaces until a second package needs publishing. Branches: main plus short-lived feature branches; each release gets a tag.

Why: there is one user, and the core API still changes often. One repo per plugin would make every API change cross several repos.

## The code is split by stage of the product

Status: Accepted

```
reviewdesk/
├── bin/reviewdesk.js    flags, port choice, browser launch
├── src/
│   ├── server/          routing, write locks, token, password, CSP, headers, update check
│   ├── workspace/       the served root: path guard, file tree, watcher, file writes, search
│   ├── documents/       file type registry, secret block list
│   ├── comments/        comment store: storage, anchoring, lifecycle, snapshots
│   ├── plugins/         plugin loading, manifest, capabilities, the server-half api
│   └── shared/          DOM-free modules used by both server and page: comment file parser, slug, fold
├── web/                 the page: explorer, document pane, comment pane, dock, plugin ctx
├── plugins/
│   ├── markdown/        file type plugin: markdown, mermaid
│   ├── csv/             file type plugin: CSV as a table
│   ├── text/            file type plugin: code and text
│   ├── diff/            file type plugin: diffs
│   ├── media/           file type plugin: images and PDF
│   └── claude/          the Claude plugin
├── docs/
├── test/
└── e2e/
```

Why: split by technical layer (routes, services, models), a change to one stage such as comments would cross several directories.

Consequences: adding a stage (a review session, say) means adding a directory under src and registering it with the server. Adding a file type means adding a directory under plugins, with no change under src.

## Imports go one way

Status: Accepted

server may use workspace, documents, comments and plugins. comments uses only workspace and shared. src/plugins only receives the api the core builds. Nothing under src imports from plugins/: the loader finds those directories through their manifests. Nothing imports server. A test reading the import lines keeps this rule, without a new dependency.

Why: this is what "the core controls the flow" looks like in code.

## No build step

Status: Accepted

Everything under web/ is served exactly as it sits on disk. The server serves src/shared under /static/, the area the page's CSP allows. package.json exports the comment file parser so the dock mod can import it.

## The Claude plugin lives in the repo; its host side stays in the dock mod

Status: Accepted

The server and page halves of the Claude plugin live in plugins/claude. The host side of the tab in the dock mod (TypeScript running inside Claude Code) stays in the dotfiles repo.

Why: the core and the plugin have to change in the same commit and run the same tests, because the core API may change without backward compatibility. The host side is Claude Code's code, not Reviewdesk's.
