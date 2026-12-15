# ADR-0009: An editor sidebar as a client of the localhost API

- **Status:** accepted
- **Date:** 2026-12-15

## Context

The daemon raises Findings in the background from the moment it watches a
repository, and nothing shows them. `interlock status` lists branches and
counts; `interlock check` runs a pair afresh when asked, so it cannot show that
anything was found unasked. The dashboard that was going to show them is M6's,
behind M4 and M5, and needs a browser tab open beside the work.

The people Interlock warns are working in an editor. A Finding that appears
where they already look, without a command, is the first point at which the
product does what it says without being driven by hand.

Three things bind the shape of it:

- **The API is the only way in.** The daemon owns the store; a second reader of
  the SQLite file would see half-written state and couple the editor to the
  schema, which is a wire format once persisted.
- **The token is the boundary** (ADR-0004). Any process running as this user can
  read the token file, so a client that reads it is no wider than the CLI.
- **The editor host is not the daemon's runtime.** VS Code runs extensions on
  its own bundled Node, which is not the Node 24 the daemon needs for
  `node:sqlite`. The extension can talk to a daemon; it cannot be one.

## Decision

A VS Code extension, `packages/vscode`, that is a thin client of the localhost
API through the CLI's own `DaemonClient`, and drives the daemon's lifecycle by
running the `interlock` command on the user's Node. It polls the API every two
seconds and renders what it gets as native tree views, a status-bar item and
editor line highlights. It runs from the source tree and is not published.

One route is added for it, `GET /api/repos/:id/findings`, with
`GET /api/findings/:id` beside it. Both were already the API's documented shape,
and the MCP server's `get_conflicts_for_my_branch` reads the same list.

## Consequences

**Easier:** a Finding is visible within a poll of being raised, coloured by
severity, with each branch's half one click from the line in that branch's
worktree. The extension holds no state the daemon does not: closing it loses
nothing, and two windows agree because they read the same answer.

**Harder:** polling costs a few loopback requests every two seconds per window,
and a Finding appears up to one interval late. The extension is a second
package that renders repository content: excerpts and titles are written by
whoever writes the branches. VS Code renders tree labels as text, and tooltips
are built with `appendText` and `appendCodeblock` and never marked trusted, so
an excerpt cannot become a link or a command.

The program it runs and the data dir it reads are machine settings, which a
workspace's `.vscode/settings.json` cannot set: otherwise a cloned repository
could name the binary a click on **Start Interlock** runs. Running the CLI makes
the extension's runner a fourth place Interlock starts a process, listed beside
the others in the call-site check.

**Committed to:** the extension never writes to a watched repository, never
reads the store, and binds nothing. It opens files in the user's own worktrees
for the user to read, as any editor does. Lifecycle goes through the CLI, so a
start, a stop and a watch-list change behave the same from the editor and the
terminal.

## Alternatives considered

- **`interlock watch` in a terminal** — smaller, and still planned. It needs the
  same route, and a terminal pane is a place people stop looking; it does not put
  the conflict next to the line.
- **Bring the dashboard forward** — M6's own task, and the larger one: a build
  for React, a browser tab, and the same route underneath. It stays where it is.
- **Push over a WebSocket instead of polling** — the API has no stream yet, and
  adding one is the dashboard's task. Two seconds on loopback is cheap and needs
  no new protocol; the client changes in one place when the stream lands.
- **A webview** — full HTML, but its own content security policy, its own
  theming, and repository text inside a document. Native views theme themselves
  and render text as text.
- **Read the SQLite store from the extension** — no daemon round trip, and it
  makes the schema an API and needs `node:sqlite` in an editor host that does not
  have it.
