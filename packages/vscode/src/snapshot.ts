import { sep } from 'node:path';
import type { AnalysisState, DaemonClient } from '@interlock/cli/client';
import { isInterlockError } from '@interlock/shared';
import type { AgentSession, BranchRef, Finding, Repo } from '@interlock/shared';

/**
 * What the daemon said on one poll, for the folders open in the editor.
 *
 * Read whole on every poll and never patched: the daemon is the only source of
 * truth, and a view assembled from deltas drifts from it the first time a poll
 * is missed.
 */
export type Snapshot =
  | { readonly state: 'stopped'; readonly takenAt: Date }
  | { readonly state: 'noFolder'; readonly takenAt: Date }
  | { readonly state: 'unwatched'; readonly takenAt: Date }
  /** A daemon that answered with something this build cannot use: a refused token, another protocol. */
  | { readonly state: 'error'; readonly message: string; readonly takenAt: Date }
  | Watching;

export interface Watching {
  readonly state: 'watching';
  readonly repo: Repo;
  readonly branches: readonly BranchRef[];
  readonly sessions: readonly AgentSession[];
  /** Open ones first, most severe first, then stale ones: the daemon's order. */
  readonly findings: readonly Finding[];
  readonly analysis: AnalysisState;
  readonly takenAt: Date;
}

/**
 * Ask the daemon about the repository the open folders belong to.
 *
 * A folder belongs to a repository when it is the repository's root, any of
 * its worktrees, or a directory inside one of them. Folders are tried in the
 * editor's order, so an editor with folders from two repositories shows the
 * one its first folder is in.
 *
 * @param folders The editor's folders, resolved through symlinks: the daemon's
 *        paths are git's, which are.
 */
export async function readSnapshot(
  connect: () => Promise<DaemonClient>,
  folders: readonly string[],
  now: () => Date = () => new Date(),
): Promise<Snapshot> {
  try {
    const client = await connect();
    if (folders.length === 0) return { state: 'noFolder', takenAt: now() };
    const repos = await Promise.all(
      (await client.repos()).map(async (repo) => {
        const branches = await client.branches(repo.id);
        const roots = [repo.rootPath, ...branches.flatMap((b) => b.worktreePath ?? [])];
        return { repo, branches, roots };
      }),
    );
    // The editor's first folder decides, not the daemon's order: Watch This
    // Folder acts on that folder, and the sidebar must show the same one.
    for (const folder of folders) {
      const match = repos.find(({ roots }) => roots.some((root) => within(folder, root)));
      if (match === undefined) continue;
      const { repo, branches } = match;
      // The analysis first, then the Findings: a run's Findings are stored
      // before it stops counting as checking, so whatever the analysis calls
      // done is in a list read after it. Read the other way round, a run
      // landing between the two reads as finished with nothing found.
      const analysis = await client.analysis(repo.id);
      const [sessions, findings] = await Promise.all([
        client.sessions(repo.id),
        client.findings(repo.id),
      ]);
      return { state: 'watching', repo, branches, sessions, findings, analysis, takenAt: now() };
    }
    return { state: 'unwatched', takenAt: now() };
  } catch (error) {
    if (isInterlockError(error) && error.code === 'DAEMON_UNREACHABLE') {
      return { state: 'stopped', takenAt: now() };
    }
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'error', message, takenAt: now() };
  }
}

/** Whether `path` is `root` or inside it, by whole path segments. */
export function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}
