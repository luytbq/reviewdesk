# Reviewdesk

Review and comment on the text files in a directory, in your browser, and hand the comments to Claude or the author.

Reviewdesk is the successor of [markdown-explorer](https://github.com/luytbq/markdown-explorer) and is being built now: what runs today is markdown-explorer's feature set under the new name.

```bash
npm install -g reviewdesk
rdk <directory>
```

Or without installing: `npx reviewdesk <directory>`. Needs Node 20 or later.

It opens markdown files and CSV files. Each file type is a plugin that ships with the package and is on by default.

- What it does and refuses to do: [docs/principles.md](docs/principles.md)
- Design decisions: [docs/adr](docs/adr/README.md)
- Plugin system: [docs/plugin-design.md](docs/plugin-design.md)
