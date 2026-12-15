import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPath, createLogger, loadConfig } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchRepository } from '../src/watch-list.js';
import { rejection } from './support/rejection.js';

/**
 * Adding a repository to the watch list against real repositories and a real
 * data dir: what is written, what is kept, and everything refused before a
 * byte reaches the file.
 */
describe('watching a repository', () => {
  let base: string;
  let dataDir: string;
  let root: string;
  let linked: string;
  const logger = createLogger('test', { level: 'error', sink: () => undefined });

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' });

  /** What a write to the repository would change: its status, refs, config and files. */
  const fingerprint = (): string =>
    [
      git(root, 'status', '--porcelain', '--ignored', '--untracked-files=all'),
      git(root, 'for-each-ref'),
      readFileSync(join(root, '.git', 'config'), 'utf8'),
      readdirSync(root).sort().join(','),
      readdirSync(join(root, '.git')).sort().join(','),
    ].join('\n');

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-watch-')));
    dataDir = join(base, 'data');
    root = join(base, 'repo');
    linked = join(base, 'linked');
    execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'pipe' });
    git(root, 'config', 'user.name', 'Interlock Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'maintenance.auto', 'false');
    git(root, 'config', 'gc.auto', '0');
    writeFileSync(join(root, 'a.ts'), 'export const a = 1;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
    git(root, 'worktree', 'add', '-q', '-b', 'feature', linked);
  });

  afterEach(() => {
    chmodSync(base, 0o700);
    if (existsSync(dataDir)) chmodSync(dataDir, 0o700);
    rmSync(base, { recursive: true, force: true });
  });

  it('adds the main worktree, owner-only, and leaves the repository as it was', async () => {
    const before = fingerprint();

    const outcome = await watchRepository(dataDir, join(root, '.'), logger);

    expect(outcome).toEqual({ root, added: true, configPath: configPath(dataDir) });
    expect(loadConfig(dataDir).repos).toEqual([root]);
    expect(statSync(configPath(dataDir)).mode & 0o777).toBe(0o600);
    expect(readdirSync(dataDir).sort()).toEqual(['config.json', 'config.lock']);
    expect(fingerprint()).toBe(before);
  });

  it('names the main worktree when given a linked one, or a directory inside one', async () => {
    mkdirSync(join(linked, 'src'));

    expect((await watchRepository(dataDir, join(linked, 'src'), logger)).root).toBe(root);
    expect(loadConfig(dataDir).repos).toEqual([root]);
  });

  it('does nothing the second time, and says so', async () => {
    await watchRepository(dataDir, root, logger);
    const written = readFileSync(configPath(dataDir), 'utf8');

    const again = await watchRepository(dataDir, linked, logger);

    expect(again.added).toBe(false);
    expect(readFileSync(configPath(dataDir), 'utf8')).toBe(written);
  });

  it('counts a repository already listed through a symlink as watched', async () => {
    const alias = join(base, 'alias');
    symlinkSync(root, alias);
    mkdirSync(dataDir);
    writeFileSync(configPath(dataDir), JSON.stringify({ repos: [alias] }));

    expect((await watchRepository(dataDir, root, logger)).added).toBe(false);
    expect(loadConfig(dataDir).repos).toEqual([alias]);
  });

  it('keeps every other key, the repositories already listed, and the file mode', async () => {
    const other = join(base, 'other');
    mkdirSync(dataDir);
    writeFileSync(
      configPath(dataDir),
      JSON.stringify({ repos: [other], scheduler: { debounceMs: 1500 } }),
      { mode: 0o640 },
    );
    chmodSync(configPath(dataDir), 0o640);

    await watchRepository(dataDir, root, logger);

    const written = JSON.parse(readFileSync(configPath(dataDir), 'utf8')) as unknown;
    expect(written).toEqual({ repos: [other, root], scheduler: { debounceMs: 1500 } });
    expect(statSync(configPath(dataDir)).mode & 0o777).toBe(0o640);
  });

  it('keeps the file mode under a umask that would narrow it', async () => {
    mkdirSync(dataDir);
    writeFileSync(configPath(dataDir), JSON.stringify({ repos: [] }));
    chmodSync(configPath(dataDir), 0o640);
    const umask = process.umask(0o077);
    try {
      await watchRepository(dataDir, root, logger);
    } finally {
      process.umask(umask);
    }

    expect(statSync(configPath(dataDir)).mode & 0o777).toBe(0o640);
  });

  it('reads a file that starts with a byte-order mark, as the daemon does', async () => {
    mkdirSync(dataDir);
    writeFileSync(configPath(dataDir), `\uFEFF${JSON.stringify({ repos: [] })}`);

    expect((await watchRepository(dataDir, root, logger)).added).toBe(true);
    expect(loadConfig(dataDir).repos).toEqual([root]);
  });

  it('keeps both of two repositories added at once', async () => {
    const other = join(base, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other], { stdio: 'pipe' });

    await Promise.all([
      watchRepository(dataDir, root, logger),
      watchRepository(dataDir, other, logger),
    ]);

    expect([...loadConfig(dataDir).repos].sort()).toEqual([other, root].sort());
  });

  it('refuses a data directory inside a repository already listed, even with nothing to add', async () => {
    const inside = join(root, '.interlock-data');
    mkdirSync(inside);
    writeFileSync(configPath(inside), JSON.stringify({ repos: [root] }));
    const other = join(base, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other], { stdio: 'pipe' });

    for (const path of [root, other]) {
      const error = await rejection(watchRepository(inside, path, logger));
      expect(error.message).toBe('The data directory is inside a watched repository');
    }
    expect(loadConfig(inside).repos).toEqual([root]);
    expect(readdirSync(inside)).toEqual(['config.json']);
  });

  it.each([
    ['a path that does not exist', (): string => join(base, 'nope'), 'REPO_NOT_FOUND'],
    ['a directory in no repository', (): string => dataDir, 'REPO_NOT_GIT'],
  ])('refuses %s and writes nothing', async (_name, path, code) => {
    mkdirSync(dataDir);

    expect((await rejection(watchRepository(dataDir, path(), logger))).code).toBe(code);
    expect(readdirSync(dataDir)).toEqual([]);
  });

  it.each([
    ['is not JSON', '{ repos: '],
    ['names a key the daemon does not know', JSON.stringify({ repo: ['/x'] })],
    ['holds a value the daemon refuses', JSON.stringify({ repos: ['relative/path'] })],
  ])('refuses a config file that %s, and leaves it as it was', async (_name, source) => {
    mkdirSync(dataDir);
    writeFileSync(configPath(dataDir), source);

    expect((await rejection(watchRepository(dataDir, root, logger))).code).toBe('CONFIG_INVALID');
    expect(readFileSync(configPath(dataDir), 'utf8')).toBe(source);
    expect(readdirSync(dataDir)).toEqual(['config.json']);
  });

  it('refuses a data directory inside the repository, which the daemon would not start with', async () => {
    const inside = join(root, '.interlock-data');
    const before = fingerprint();

    const error = await rejection(watchRepository(inside, root, logger));

    expect(error.code).toBe('CONFIG_INVALID');
    expect(error.message).toBe('The data directory is inside a watched repository');
    expect(existsSync(inside)).toBe(false);
    expect(fingerprint()).toBe(before);
  });

  it('says the file could not be written, and leaves no staging file behind', async () => {
    mkdirSync(dataDir);
    chmodSync(dataDir, 0o500);

    const error = await rejection(watchRepository(dataDir, root, logger));

    expect(error.code).toBe('CONFIG_WRITE_FAILED');
    expect(error.message).toBe('The config file could not be written');
    chmodSync(dataDir, 0o700);
    expect(readdirSync(dataDir)).toEqual([]);
  });
});
