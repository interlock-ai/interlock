import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { FSWatcher } from 'node:fs';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDaemon } from '@interlock/daemon';
import type { Daemon } from '@interlock/daemon';
import { configPath, createLogger, loadConfig, resolveConfig } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runInit } from '../src/commands/init.js';
import { safeText } from '../src/render.js';

/**
 * `interlock init` against a real repository and data dir: what it writes,
 * what it says next, and every way it is refused. The watch-list logic itself
 * is the daemon package's and is tested there; this is the command around it.
 */
describe('interlock init', () => {
  let base: string;
  let dataDir: string;
  let root: string;
  let cwd: string;
  let daemon: Daemon | null;
  let out: string[];
  let err: string[];

  const git = (dir: string, ...args: string[]): string =>
    execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' });

  const initWith = (
    env: Record<string, string | undefined>,
    ...args: string[]
  ): Promise<number> => {
    out = [];
    err = [];
    return runInit(args, {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      env,
      cwd: () => cwd,
    });
  };
  // The data dir comes from here unless a test passes --data-dir, so a real
  // INTERLOCK_DATA_DIR cannot reach the suite.
  const init = (...args: string[]): Promise<number> =>
    initWith({ INTERLOCK_DATA_DIR: dataDir }, ...args);
  const stdout = (): string => out.join('');
  const stderr = (): string => err.join('');

  /** A watch accepted by the kernel that never reports. */
  const silent = (): FSWatcher =>
    Object.assign(new EventEmitter(), {
      close: (): void => undefined,
      ref() {
        return this;
      },
      unref() {
        return this;
      },
    }) as unknown as FSWatcher;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-init-')));
    dataDir = join(base, 'data');
    root = join(base, 'repo');
    daemon = null;
    execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'pipe' });
    git(root, 'config', 'user.name', 'Interlock Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'maintenance.auto', 'false');
    git(root, 'config', 'gc.auto', '0');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
    cwd = root;
  });

  afterEach(async () => {
    await daemon?.stop();
    rmSync(base, { recursive: true, force: true });
  });

  it('watches the repository the current directory is in, and says to start the daemon', async () => {
    mkdirSync(join(root, 'src'));
    cwd = join(root, 'src');

    expect(await init()).toBe(0);

    expect(loadConfig(dataDir).repos).toEqual([root]);
    expect(stdout()).toBe(
      [
        `Watching ${root}, listed in ${configPath(dataDir)}.`,
        'Start the daemon to begin: `interlock daemon start`.',
        '',
      ].join('\n'),
    );
    expect(stderr()).toBe('');
  });

  it('takes a path, relative to the current directory, and a --data-dir', async () => {
    const elsewhere = join(base, 'elsewhere');
    cwd = base;

    expect(await init('repo', '--data-dir', elsewhere)).toBe(0);
    expect(loadConfig(elsewhere).repos).toEqual([root]);

    expect(await init(`--data-dir=${dataDir}`, root)).toBe(0);
    expect(loadConfig(dataDir).repos).toEqual([root]);
  });

  it('carries a --data-dir into the commands it says to run next', async () => {
    const elsewhere = join(base, "it's here");

    expect(await init('--data-dir', elsewhere)).toBe(0);

    expect(stdout()).toContain(
      "Start the daemon to begin: `INTERLOCK_DATA_DIR='" +
        join(base, "it'\\''s here") +
        "' interlock daemon start`.",
    );
  });

  it('prints a data dir a terminal must not see raw so the shell still reads the same path', async () => {
    for (const name of ['tab\there', 'new\nline', 'bidi\u202Emark', "quote'\\back"]) {
      const elsewhere = join(base, name);

      expect(await init('--data-dir', elsewhere)).toBe(0);

      expect(
        stdout()
          .split('\n')
          .every((line) => safeText(line) === line),
      ).toBe(true);
      const quoted = /INTERLOCK_DATA_DIR=(\$?'.*') interlock daemon start/u.exec(stdout())![1]!;
      const read = execFileSync('bash', ['-c', `printf %s ${quoted}`], { encoding: 'utf8' });
      expect(read).toBe(elsewhere);
    }
  });

  it('reads INTERLOCK_DATA_DIR only when nothing overrides it', async () => {
    const bad = { INTERLOCK_DATA_DIR: 'relative' };

    expect(await initWith(bad, '--help')).toBe(0);
    expect(await initWith(bad, '--data-dir', dataDir)).toBe(0);
    expect(loadConfig(dataDir).repos).toEqual([root]);
    expect(await initWith(bad)).toBe(64);
    expect(stderr()).toContain('INTERLOCK_DATA_DIR must be an absolute path');
  });

  it('says a repository is watched already, and writes nothing', async () => {
    expect(await init()).toBe(0);
    const written = readFileSync(configPath(dataDir), 'utf8');

    expect(await init()).toBe(0);

    expect(stdout()).toBe(`${root} is watched already.\n`);
    expect(readFileSync(configPath(dataDir), 'utf8')).toBe(written);
  });

  it('tells a running daemon to restart, since it reads the list at start', async () => {
    daemon = createDaemon({
      config: resolveConfig({ dataDir, daemon: { port: 0 } }),
      logger: createLogger('test', { level: 'error', sink: () => undefined }),
      sweepIntervalMs: 60 * 60_000,
      watchFactory: silent,
    });
    await daemon.start();

    expect(await init()).toBe(0);

    expect(stdout()).toContain('The daemon is running: restart it to start watching');
  });

  it('refuses a directory in no repository with 64, and writes nothing', async () => {
    cwd = base;

    expect(await init()).toBe(64);

    expect(stderr()).toMatch(/^REPO_NOT_GIT: Not a git repository: /u);
    expect(() => readFileSync(configPath(dataDir))).toThrow();
  });

  it('refuses a config file the daemon would refuse with 64, naming the file', async () => {
    mkdirSync(dataDir);
    writeFileSync(configPath(dataDir), '{ not json');

    expect(await init()).toBe(64);

    expect(stderr()).toContain('CONFIG_INVALID');
    expect(stderr()).toContain(configPath(dataDir));
    expect(readFileSync(configPath(dataDir), 'utf8')).toBe('{ not json');
  });

  it.each([
    [['--nope'], 'Unknown option: --nope'],
    [['a', 'b'], 'Name one repository at a time'],
    [['--data-dir'], '--data-dir needs a value'],
    [['--data-dir='], '--data-dir needs a path'],
  ])('refuses %j with 64', async (args, message) => {
    expect(await init(...args)).toBe(64);
    expect(stderr()).toContain(message);
  });

  it('prints its usage for --help, and does nothing else', async () => {
    expect(await init('--help')).toBe(0);
    expect(stdout()).toMatch(/^Usage: interlock init \[<path>\]/u);
    expect(() => readFileSync(configPath(dataDir))).toThrow();
  });

  it('escapes a path it echoes, which may hold control characters', async () => {
    const odd = join(base, 'odd\u001b[31m');
    mkdirSync(odd);
    cwd = odd;

    expect(await init()).toBe(64);

    expect(stderr()).not.toContain('\u001b');
  });

  it('fails with 70, not 64, when a valid config cannot be written now', async () => {
    mkdirSync(dataDir);
    chmodSync(dataDir, 0o500);
    try {
      expect(await init()).toBe(70);
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect(stderr()).toContain('CONFIG_WRITE_FAILED');
  });

  it('refuses a data dir that is a file, whose config cannot be read, with 64', async () => {
    writeFileSync(dataDir, '');

    expect(await init()).toBe(64);
    expect(stderr()).toContain('CONFIG_INVALID');
  });
});
