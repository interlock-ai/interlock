# @interlock/vscode

A VS Code sidebar for Interlock. It shows what the daemon finds while you work, with no command run: the conflicts between in-flight branches, what each branch is changing, and what changed since.

## Running it

It runs from this source tree; it is not published.

```bash
pnpm install && pnpm build
alias interlock="node $PWD/packages/cli/dist/main.js"

interlock init /path/to/your/repo     # watch the repository
interlock daemon start

code --extensionDevelopmentPath="$PWD/packages/vscode" /path/to/your/repo
```

`code` opens a window with the sidebar loaded, on your repository. The sidebar runs only once the folder is trusted, since it can start the daemon. Opening `packages/vscode` in VS Code and pressing F5 (**Run Interlock sidebar**) does the same in a new window, where you open the repository yourself. A folder that is any worktree of the repository works.

The sidebar can also start and stop the daemon and watch the open folder itself, from the buttons in its title bar and the text it shows when there is nothing to list. Those run the `interlock` command on `interlock.nodePath`.

## What it shows

| Where         | What                                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Conflicts** | Each conflict, coloured by severity: red for high, orange for medium, yellow for low; grey while a branch moved and it is being checked again. Under it, each branch's half, which opens that branch's file at the line. With none, _Checking branches…_ until every changed pair is checked, then _No conflicts_, or a yellow warning when a pair could not be checked.        |
| **Branches**  | Each branch the daemon watches: red when it is in a conflict, yellow with uncommitted changes, green when clean, and the files it is changing.                                                                                                                                                                                                                                  |
| **Activity**  | What changed between two looks at the daemon, newest first: edits, commits, conflicts found and gone.                                                                                                                                                                                                                                                                           |
| Status bar    | `Interlock: checking…` while a branch that changed is being merged and checked, then `Interlock: no conflicts`, or `Interlock: 2 conflicts` on a red background. `Interlock: could not check`, on yellow, when a check failed, so nothing is called clean; `Interlock: off` when the daemon is not running. Click it to open the sidebar, or to start Interlock when it is off. |
| Editor        | The lines of an open file that are one side of a conflict are highlighted, with the other branch named on hover.                                                                                                                                                                                                                                                                |
| Notification  | A new conflict raises one, with a button to show it.                                                                                                                                                                                                                                                                                                                            |

A conflict's menu dismisses it, as `interlock dismiss` does: **Not a Real Conflict** counts it as a false positive, **Known** only stops it showing.

## Settings

| Setting                    | Default | Meaning                                                                                  |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `interlock.nodePath`       | `node`  | The Node.js, 24 or later, that runs the `interlock` command. The editor's own is older.  |
| `interlock.dataDir`        | empty   | Where the daemon keeps its state. Empty means `INTERLOCK_DATA_DIR`, then `~/.interlock`. |
| `interlock.refreshSeconds` | `2`     | How often it asks the daemon what it has found.                                          |
| `interlock.notifications`  | `true`  | Whether a new conflict raises a notification.                                            |

`interlock.nodePath` and `interlock.dataDir` are machine settings: a repository's `.vscode/settings.json` cannot set them, so a repository cannot choose what program the sidebar runs or which daemon's state it reads.

## Constraints

- A client of the daemon's localhost API, with the same token the CLI reads, and nothing else. It never reads the store, never writes to a watched repository, and binds nothing.
- Branch content reaches the editor as text: tree labels are plain, and hover text is built from text and code blocks, never trusted Markdown, so an excerpt cannot become a link or a command.
- VS Code loads extensions with `require` and serves its API only that way, so `main.cjs` is a CommonJS entry that passes the API to the ES modules in `src/`.
