# Roots

Which folders Reviewdesk serves.

## The served folder is the first root, and a plugin may add more while it runs

Status: Accepted

The folder given on the command line is the first root, as it always was: its paths have no prefix, and the comment file and the configuration checks live there. A plugin with the roots.write capability calls api.roots.add(folder, { label }) to serve another folder next to it, and api.roots.remove(label) to stop; its roots go when the plugin is disposed.

1. An added root appears in the explorer as a top-level folder named by its label, and every path in it is label/path. The label is the folder's name made of letters, digits, dot, dash and underscore, with -2, -3 appended when a root or an entry of the first root already has it. A folder already served returns the label it has.
2. The folder must exist, be a directory, and neither contain nor sit inside the first root, another root, the configuration directory or a loaded plugin's folder.
3. Every path from the network still passes one resolver, which picks the root by the first segment and runs safeResolve against it; a route never reasons about a path before it. A path that names an added root itself is a folder and opens nothing.
4. A move stays within its root. Comments on files of every root are kept in the first root's comment file, so a reviewed repo gets no file of Reviewdesk's.
5. Roots live in memory: a plugin adds them again when it activates. Tree, search and the watcher cover every root; a change to the roots refreshes the explorer of every open page.

Why: the dock's rdk serves the session's folder, while the code under review sits in repos elsewhere, often several of 236 under one parent. Serving the parent would walk all of them; adding the repos under review serves exactly those. Security: security.md, Roots.
