import { resolve } from 'node:path';
import { InterlockError, createLogger, dataDirFrom, isInterlockError } from '@interlock/shared';
import { connectDaemon } from '../client/daemon-client.js';
import { safeText } from '../render.js';
import type { Command } from './command.js';
import { describeError } from './describe.js';

/**
 * `interlock init [<path>]` — watch a repository.
 *
 * Adds the repository holding the path to the data dir's `config.json`, which
 * is all the daemon needs to watch it from its next start. The daemon package
 * is loaded only here and by `interlock daemon`, as the others never need it.
 */

/** Exit codes: the other commands', so one binary has one convention. */
const EXIT_OK = 0;
const EXIT_USAGE = 64;
const EXIT_SOFTWARE = 70;

const USAGE = [
  'Usage: interlock init [<path>] [options]',
  '',
  'Watch the repository holding <path>, the current directory by default. Any',
  'worktree of it names the same repository. The daemon starts watching it on',
  'its next start.',
  '',
  'Options:',
  '  --data-dir <path>   Where the daemon keeps its state',
  '  -h, --help          Show this message',
  '',
  'Exit codes: 0 watched, 64 bad arguments, a path in no repository or a config',
  'file the daemon would refuse, 70 failed, including a config file that could',
  'not be written now.',
].join('\n');

interface Options {
  readonly path: string;
  readonly dataDir: string;
  /** Whether `--data-dir` chose it, which every later command then has to be told. */
  readonly dataDirGiven: boolean;
  readonly help: boolean;
}

export interface InitIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly env: Record<string, string | undefined>;
  readonly cwd: () => string;
}

const processIo: InitIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  env: process.env,
  cwd: () => process.cwd(),
};

function usage(message: string): InterlockError {
  return new InterlockError('CONFIG_INVALID', message, {
    remedy: 'Run `interlock init --help` for the arguments this command takes.',
  });
}

function parseArgs(args: readonly string[], io: InitIo): Options {
  if (args.includes('--help') || args.includes('-h')) {
    return { path: '', dataDir: '', dataDirGiven: false, help: true };
  }
  let given: string | null = null;
  const paths: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--data-dir') {
      const next = args[++index];
      if (next === undefined || next.startsWith('--')) throw usage('--data-dir needs a value');
      given = next;
    } else if (arg.startsWith('--data-dir=')) given = arg.slice('--data-dir='.length);
    else if (arg.startsWith('-')) throw usage(`Unknown option: ${safeText(arg)}`);
    else paths.push(arg);
  }
  if (paths.length > 1) throw usage('Name one repository at a time');
  if (given === '') throw usage('--data-dir needs a path');
  const path = resolve(io.cwd(), paths[0] ?? '.');
  // The environment is read only when nothing overrides it, so a bad
  // INTERLOCK_DATA_DIR does not refuse a command that never uses it.
  if (given !== null) {
    return { path, dataDir: resolve(io.cwd(), given), dataDirGiven: true, help: false };
  }
  return { path, dataDir: dataDirFrom(io.env), dataDirGiven: false, help: false };
}

/**
 * A command to print for the user to run next. The daemon finds its data dir
 * only in the environment, so one chosen by `--data-dir` is carried there.
 */
function nextCommand(command: string, options: Options): string {
  if (!options.dataDirGiven) return `\`${command}\``;
  return `\`INTERLOCK_DATA_DIR=${shellQuoted(options.dataDir)} ${command}\``;
}

/**
 * A path quoted for a POSIX shell, and safe to print as it is.
 *
 * Single quotes keep everything literal, which is what most paths need. A path
 * holding a character the terminal must not see raw — a control, a bidi mark —
 * cannot be printed inside them, since the escape that makes it safe would be
 * taken literally; it is written as `$'…'` instead, where the shell turns the
 * escape back into the character, so the command still names the same path.
 */
function shellQuoted(path: string): string {
  if (safeText(path) === path) return `'${path.replaceAll("'", "'\\''")}'`;
  let out = '';
  for (const character of path) {
    if (character === '\\' || character === "'") out += `\\${character}`;
    else if (safeText(character) === character) out += character;
    // Byte by byte, as the file system names it: a `\u` escape is decoded
    // through the shell's locale, which need not be UTF-8.
    else {
      for (const byte of Buffer.from(character, 'utf8')) {
        out += `\\x${byte.toString(16).padStart(2, '0')}`;
      }
    }
  }
  return `$'${out}'`;
}

/**
 * A refusal is the argument or the file being wrong, and is fixed by changing
 * one of them rather than by trying again.
 */
function exitFor(error: unknown): number {
  if (!isInterlockError(error)) return EXIT_SOFTWARE;
  switch (error.code) {
    case 'CONFIG_INVALID':
    case 'REPO_NOT_FOUND':
    case 'REPO_NOT_GIT':
    case 'REPO_BARE':
      return EXIT_USAGE;
    default:
      return EXIT_SOFTWARE;
  }
}

/** An error, every line escaped: it echoes the path it was given. */
function describeSafely(error: unknown): string {
  return describeError(error)
    .split('\n')
    .map((line) => safeText(line))
    .join('\n');
}

/** Whether a daemon answers for the data dir, which then needs a restart to read the list. */
async function daemonRunning(dataDir: string): Promise<boolean> {
  try {
    await connectDaemon(dataDir);
    return true;
  } catch {
    return false;
  }
}

/** Exported for tests, which drive it with their own streams and environment. */
export async function runInit(args: readonly string[], io: InitIo = processIo): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(args, io);
  } catch (error) {
    io.err(`${describeSafely(error)}\n`);
    return EXIT_USAGE;
  }
  if (options.help) {
    io.out(`${USAGE}\n`);
    return EXIT_OK;
  }

  try {
    const { watchRepository } = await import('@interlock/daemon');
    // A loose data dir is worth a line on the terminal; nothing else here logs.
    const logger = createLogger('init', {
      level: 'warn',
      sink: (record) => io.err(`${safeText(record.msg)}: ${safeText(options.dataDir)}\n`),
    });
    const outcome = await watchRepository(options.dataDir, options.path, logger);
    const root = safeText(outcome.root);
    if (!outcome.added) {
      io.out(`${root} is watched already.\n`);
      return EXIT_OK;
    }
    io.out(`Watching ${root}, listed in ${safeText(outcome.configPath)}.\n`);
    const stop = safeText(nextCommand('interlock daemon stop', options));
    const start = safeText(nextCommand('interlock daemon start', options));
    io.out(
      (await daemonRunning(options.dataDir))
        ? `The daemon is running: restart it to start watching, with ${stop} and then ${start}.\n`
        : `Start the daemon to begin: ${start}.\n`,
    );
    return EXIT_OK;
  } catch (error) {
    io.err(`${describeSafely(error)}\n`);
    return exitFor(error);
  }
}

export const initCommand: Command = {
  name: 'init',
  summary: 'Watch a repository: init [<path>]',
  run: (args) => runInit(args),
};
