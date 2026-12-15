import {
  chmodSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

/** Held only while the config file is read, extended and replaced. */
const CONFIG_LOCK_FILENAME = 'config.lock';

/**
 * How long a second `init` waits for the first. The read-modify-write it waits
 * on is one small file, so a holder past this is stuck rather than busy.
 */
const CONFIG_LOCK_TIMEOUT_MS = 10_000;

/** SQLite's code for a lock another connection holds. */
const SQLITE_BUSY = 5;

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
 *         daemon would refuse, or a data dir inside a watched repository;
 *         `CONFIG_WRITE_FAILED` when the file could not be written now.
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
  // Every repository the daemon would watch, not only this one: a list it
  // would refuse to start with is refused here even when nothing is added.
  await refuseDataDirInRepos(dataDir, [...current.repos, root], runner);
  if (listed(current.repos, root)) return { root, added: false, configPath: file };

  // Created only now, once nothing is refused: a data dir inside a repository
  // must not be made there by the command that refuses it.
  ensureDataDir(dataDir, logger);
  return withConfigLock(dataDir, () => {
    // Read again under the lock, so two `init`s at once both land rather than
    // the second replacing the file with a list that lacks the first's repo.
    const existing = readExisting(file);
    const raw =
      existing === null ? {} : (JSON.parse(withoutBom(existing.source)) as Record<string, unknown>);
    const repos = Array.isArray(raw.repos) ? (raw.repos as unknown[]) : [];
    if (
      listed(
        repos.filter((repo) => typeof repo === 'string'),
        root,
      )
    ) {
      return { root, added: false, configPath: file };
    }
    const source = `${JSON.stringify({ ...raw, repos: [...repos, root] }, null, 2)}\n`;
    // Checked as the daemon will read it, so what is written is never a file
    // that stops the next start.
    parseConfigFile(source, file);

    // Random rather than the pid: a crash leaves the staging file behind.
    const staging = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(staging, source, { mode: CONFIG_FILE_MODE });
      // Set after the write: a create is filtered through the umask, which
      // would narrow a file the user had opened up.
      chmodSync(staging, existing?.mode ?? CONFIG_FILE_MODE);
      renameSync(staging, file);
    } catch (error) {
      rmSync(staging, { force: true });
      throw unwritable(dataDir, file, error);
    }
    return { root, added: true, configPath: file };
  });
}

/**
 * Run `body` holding the data dir's config lock.
 *
 * An exclusive SQLite transaction on a file of its own, as the data dir's own
 * hold is: the kernel releases it however the holder exits, so a crashed
 * `init` never leaves a lock someone has to delete. Separate from the data
 * dir's hold, which a running daemon keeps for its whole life.
 */
function withConfigLock<T>(dataDir: string, body: () => T): T {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(dataDir, CONFIG_LOCK_FILENAME), {
      timeout: CONFIG_LOCK_TIMEOUT_MS,
    });
    db.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) {
      throw new InterlockError(
        'CONFIG_WRITE_FAILED',
        'The config file is being changed elsewhere',
        {
          cause: error,
          details: { dataDir },
          remedy: 'Wait for the other `interlock init` to finish, then run this one again.',
        },
      );
    }
    throw unwritable(dataDir, configPath(dataDir), error);
  }
  try {
    return body();
  } finally {
    db.close();
  }
}

function unwritable(dataDir: string, file: string, cause: unknown): InterlockError {
  return new InterlockError('CONFIG_WRITE_FAILED', 'The config file could not be written', {
    cause,
    details: { path: file },
    remedy: `Check that ${dataDir} is a directory this user can write.`,
  });
}

/** The leading byte-order mark the config loader also accepts. */
function withoutBom(source: string): string {
  return source.startsWith('\uFEFF') ? source.slice(1) : source;
}

function listed(repos: readonly string[], root: string): boolean {
  return repos.some((repo) => sameDirectory(repo, root));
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
