import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The `interlock` command, run on the user's Node.
 *
 * Starting, stopping and watching go through the CLI rather than the daemon
 * package, so they behave exactly as they do in a terminal — the same
 * confirmation before a stop signals anything, the same refusals before a
 * watch list is written — and the editor host, whose Node is older than the
 * daemon's, never loads the daemon at all.
 */

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `interlock <args>` and answers with how it ended; never rejects for a non-zero exit. */
export type RunCli = (args: readonly string[]) => Promise<CliResult>;

export interface CliOptions {
  /** The Node to run it on: the setting, `node` on the PATH by default. */
  readonly nodePath: string;
  readonly dataDir: string;
  /** The CLI's entry point. Defaults to the workspace's own build. */
  readonly main?: string;
}

/** Long enough for `daemon start`, which waits for the daemon's first answer. */
const CLI_TIMEOUT_MS = 60_000;

/** The CLI's built entry point, found the way Node finds the package. */
export function cliMain(): string {
  const manifest = fileURLToPath(import.meta.resolve('@interlock/cli/package.json'));
  return join(dirname(manifest), 'dist', 'main.js');
}

export function createCli(options: CliOptions): RunCli {
  const main = options.main ?? cliMain();
  return (args) =>
    new Promise((resolve) => {
      execFile(
        options.nodePath,
        [main, ...args],
        {
          // The data dir is passed on rather than left to the editor's
          // environment, so the command and the sidebar look in one place.
          env: { ...process.env, INTERLOCK_DATA_DIR: options.dataDir },
          timeout: CLI_TIMEOUT_MS,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ code: 0, stdout, stderr });
            return;
          }
          const failure = error as NodeJS.ErrnoException & { code?: number | string };
          // A Node that is not there is the setting being wrong, and says so in
          // the words a person can act on rather than as `ENOENT`.
          const missing = failure.code === 'ENOENT';
          resolve({
            code: typeof failure.code === 'number' ? failure.code : 1,
            stdout,
            stderr: missing
              ? `Could not run ${options.nodePath}. Set interlock.nodePath to a Node.js 24 or later.`
              : stderr === ''
                ? failure.message
                : stderr,
          });
        },
      );
    });
}
