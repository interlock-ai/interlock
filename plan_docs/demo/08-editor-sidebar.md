# Demo 08 — The editor sidebar

**Goal:** show Interlock working with nothing run by hand: two people edit a repository in their own worktrees, and the conflict appears in VS Code — coloured, with each side one click from its line — then clears when one side backs out. Then the harder case, where git merges cleanly and the code no longer type-checks.

## Setup

This repository built (`pnpm install && pnpm build`), Node 24 or later on `PATH`, VS Code with `code` on `PATH`, and git 2.41 or later. No Docker: the type check runs in the daemon.

```bash
scripts/demo/08-editor-sidebar.sh setup /tmp/interlock-sidebar
```

It builds a small TypeScript repository, `shop`, with two worktrees beside it, watches it, and starts the daemon. Everything goes under the one directory, including the daemon's state and a VS Code profile set to read it, so an Interlock already on the machine is left alone:

```
/tmp/interlock-sidebar/shop              main
/tmp/interlock-sidebar/shop-alice        alice
/tmp/interlock-sidebar/shop-bob          bob
/tmp/interlock-sidebar/interlock-data    the daemon's state
/tmp/interlock-sidebar/vscode-profile    the editor profile
```

```
Watching /tmp/interlock-sidebar/shop, listed in /tmp/interlock-sidebar/interlock-data/config.json.
Start the daemon to begin: `interlock daemon start`.
The daemon started: pid 9327, port 47317, data dir /tmp/interlock-sidebar/interlock-data

Open the sidebar on the repository:

  code --user-data-dir="/tmp/interlock-sidebar/vscode-profile" --extensionDevelopmentPath="/path/to/interlock/packages/vscode" "/tmp/interlock-sidebar/shop"
```

Run the `code` line. The profile is new, so VS Code asks whether you trust the folder's authors: choose **Yes, I trust the authors**, since the sidebar stays off in an untrusted window. Click the Interlock icon, two rings, in the activity bar. **Conflicts** says _Checking branches…_ for a moment, then _No conflicts — 3 branches watched_, and the status bar says _Interlock: no conflicts_.

## Part 1 — Both edit the same line

```bash
scripts/demo/08-editor-sidebar.sh textual /tmp/interlock-sidebar
```

Alice sets `retries = 4` and Bob `retries = 5` in `src/config.ts`, neither committed. Within a couple of seconds, with nothing run:

```
Interlock: 1 conflict                                         (status bar, red)

CONFLICTS
  Both branches changed the same lines — alice ↔ bob · edit conflict      (red)
    Both branches edited the same code
    git: CONFLICT (contents) — src/config.ts
    alice: src/config.ts — line 1 · export const retries = 4;
    bob: src/config.ts — line 1 · export const retries = 5;
BRANCHES
  alice — 1 file changed, not committed · in conflict                     (red)
    src/config.ts — modified
  bob — 1 file changed, not committed · in conflict                       (red)
    src/config.ts — modified
  main — no uncommitted changes                                           (green)
ACTIVITY
  Conflict found: Both branches changed the same lines (alice ↔ bob)
  bob edited src/config.ts
  alice edited src/config.ts
```

A notification says _Interlock: alice and bob conflict_. Click `alice: src/config.ts`: Alice's file opens at line 1, highlighted, and hovering it names Bob.

## Part 2 — A rename meets a call

```bash
scripts/demo/08-editor-sidebar.sh reset /tmp/interlock-sidebar      # the conflict clears
scripts/demo/08-editor-sidebar.sh semantic /tmp/interlock-sidebar
```

`reset` puts both branches back; the conflict goes, the status bar turns back to _no conflicts_, and Activity says _Conflict gone_. `semantic` has Alice rename `processRefund` to `refundPayment` and commit, while Bob adds a file calling `processRefund`. git merges the two without a conflict; each branch type-checks alone. About five seconds later:

```
CONFLICTS
  One branch renamed a declaration the other still references — alice ↔ bob · type error
    Merged, the code no longer type-checks — started by alice's change
    alice: src/payments.ts — line 1 · export function refundPayment(orderId: string): string {
    bob: src/support.ts — line 1 · import { processRefund } from "./payments";
    bob: src/support.ts — line 4 · return processRefund(orderId);
    How the two changes meet — alice renamed processRefund (src/payments.ts:1) → bob referenced processRefund (src/support.ts:1)
    typescript 6.0.3 says — src/support.ts(1,10): error TS2305: Module '"./payments"' has no exported member 'processRefund'.
```

It names whose change started it, and shows both halves.

## Turning it off

```bash
scripts/demo/08-editor-sidebar.sh stop /tmp/interlock-sidebar
```

The sidebar says Interlock is not running and offers **Start Interlock**. Removing `/tmp/interlock-sidebar` removes everything the demo made and stored.

Recorded on Linux with git 2.43.0, Node 24.22.3 for the daemon, and the extension loaded through `main.cjs` on Node 22.23.5 against the fake editor host the sidebar's tests use; the trees above are that host's rendering. Timings are from that run.
