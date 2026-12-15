import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createGitRunner, openUserRepo } from '@interlock/core';
import type { GitRunner } from '@interlock/core';
import { InterlockError, configPath, loadConfig, parseConfigFile } from '@interlock/shared';
import type { Logger } from '@interlock/shared';
import { ensureDataDir, refuseDataDirInRepos } from './data-dir.js';

/**
 * Adding a repository to the daemon's watch list: the `repos` key of the data
 * dir's `config.json`.
 *
 * The file is the user's own and may hold anything else they set, so it is
 * read, extended and replaced whole rather than rewritten from the resolved
 * config — which would write every default back into it and turn a file that
 * said one thing into one that pins every value of this release.
 */

/** What adding a repository did. */
export interface WatchOutcome {
  /** The repository's main worktree, as git resolves it: the path the daemon watches. */
  readonly root: string;
  /** False when the repository was watched already and nothing was written. */
  readonly added: boolean;
  /** The config file that holds it. */
  readonly configPath: string;
}

/** Owner-only, like everything else under the data dir, for a file this creates. */
const CONFIG_FILE_MODE = 0o600;

/**
 * Add the repository holding `path` to the watch list.
 *
 * A path in any worktree names the repository's main one, which is the
 * identity every worktree shares; watching a linked worktree on its own would
 * be a second repository with a second shadow for the same work. A running
 * daemon reads the list at start, so the change takes effect on its next one.
 *
 * Nothing is written when anything is refused: a path in no repository, a
 * config file that does not parse or validate, or a data dir inside the
 * repository, which the daemon would refuse to start with.
 *
 * @throws InterlockError `REPO_NOT_FOUND`, `REPO_NOT_GIT` or `REPO_BARE` for a
 *         path that is no working tree; `CONFIG_INVALID` for a config file the
 *         daemon would refuse, or a data dir inside the repository.
 */
export async function watchRepository(
  dataDir: string,
  path: string,
  logger: Logger,
  runner: GitRunner = createGitRunner(),
): Promise<WatchOutcome> {
  const root = (await openUserRepo(path, { runner })).rootPath;
  const file = configPath(dataDir);
  // Read through the loader first: a file the daemon would refuse is refused
  // here too, before anything is added to it.
  const current = loadConfig(dataDir);
  if (current.repos.some((repo) => sameDirectory(repo, root))) {
    return { root, added: false, configPath: file };
  }
  await refuseDataDirInRepos(dataDir, [root], runner);

  const existing = readExisting(file);
  const raw = existing === null ? {} : (JSON.parse(existing.source) as Record<string, unknown>);
  const repos = Array.isArray(raw.repos) ? (raw.repos as unknown[]) : [];
  const source = `${JSON.stringify({ ...raw, repos: [...repos, root] }, null, 2)}\n`;
  // Checked as the daemon will read it, so what is written is never a file
  // that stops the next start.
  parseConfigFile(source, file);

  ensureDataDir(dataDir, logger);
  const staging = `${file}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(staging, source, { mode: existing?.mode ?? CONFIG_FILE_MODE });
    renameSync(staging, file);
  } catch (error) {
    rmSync(staging, { force: true });
    throw new InterlockError('CONFIG_INVALID', 'The config file could not be written', {
      cause: error,
      details: { path: file },
      remedy: `Check that ${dataDir} is a directory this user can write.`,
    });
  }
  return { root, added: true, configPath: file };
}

/** The file as it stands and its mode, or null when there is none yet. */
function readExisting(file: string): { source: string; mode: number } | null {
  try {
    return { source: readFileSync(file, 'utf8'), mode: statSync(file).mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Whether a configured path is the repository's root.
 *
 * Resolved first: a list written by hand may name the repository through a
 * symlink, and git answers with the canonical path.
 */
function sameDirectory(configured: string, root: string): boolean {
  try {
    return realpathSync(configured) === root;
  } catch {
    return configured === root;
  }
}
