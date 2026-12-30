# Design decisions

Each file gathers every decision about one feature or one design subject, so that reading one file gives the whole picture without jumping to another.

A file describes the current design, not a log. When a decision changes, edit it in place; when one is dropped, delete it. To see how a decision used to read, look at the file's git log.

Security decisions always live in security.md, even when they belong to a feature. The feature's file only carries a one-line pointer to the matching section.

| File | Covers |
|---|---|
| [product.md](product.md) | What Reviewdesk is next to markdown-explorer, the name |
| [document-types.md](document-types.md) | File type plugins, what they do and what the core does for them, which types ship |
| [comments.md](comments.md) | Where comments live, their format, anchoring, lifecycle, how they are resolved |
| [diffs.md](diffs.md) | Showing a change inside the file, the diff store plugins push to, the git plugin |
| [roots.md](roots.md) | The served folder and the roots a plugin adds next to it |
| [plugins.md](plugins.md) | What plugins are for, installing and enabling them, loading them at run time |
| [security.md](security.md) | Every security decision, by area |
| [code-layout.md](code-layout.md) | The repo, the source layout, the dependency rule |

## How to write a decision

Each decision is a level-2 section in its file:

```markdown
## <The decision, as one sentence>

Status: Proposed | Accepted

<The decision, concrete enough to code from.>

Why: <the reasons, and why the alternatives were not chosen.>

Consequences: <what has to follow, what is gained and what is lost, if any.>
```

A Proposed decision is not coded against yet. It becomes Accepted when the user settles it.
