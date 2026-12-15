import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as VSCode from 'vscode';
import { runInit } from '@interlock/cli';
import { createDaemon } from '@interlock/daemon';
import type { Daemon } from '@interlock/daemon';
import { createLogger, loadConfig, resolveConfig } from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it, onTestFailed } from 'vitest';
import type { CliResult } from '../src/cli.js';
import { activate } from '../src/extension.js';
import type { Location } from '../src/view.js';
import { fakeVscode, lines } from './support/fake-vscode.js';
import type { DrawnItem, Fake } from './support/fake-vscode.js';

/**
 * The sidebar against a real daemon, watching a real repository with two
 * worktrees, with only the editor faked: what a person sees appear, change
 * colour and clear while two branches are edited, and nothing run by hand.
 *
 * The daemon runs at its defaults, with its own filesystem watch, so a
 * conflict reaches the sidebar the way it would on a developer's machine.
 */

const lines_ = (...content: string[]): string => `${content.join('\n')}\n`;
const PROJECT: Readonly<Record<string, string>> = {
  'package.json': '{\n  "name": "fixture",\n  "private": true,\n  "type": "module"\n}\n',
  'tsconfig.json': `${JSON.stringify(
    {
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'es2022',
        module: 'esnext',
        moduleResolution: 'bundler',
      },
      include: ['src'],
    },
    null,
    2,
  )}\n`,
  'src/config.ts': lines_(
    'export const retries = 3;',
    'export const backoffMs = 100;',
    'export const timeoutMs = 5000;',
  ),
  'src/payments.ts': lines_(
    'export function processRefund(orderId: string): string {',
    '  return `refund:${orderId}`;',
    '}',
  ),
  'src/checkout.ts': lines_(
    'import { processRefund } from "./payments";',
    '',
    'export function cancel(orderId: string): string {',
    '  return processRefund(orderId);',
    '}',
  ),
};

/** Edit to sidebar, at the scheduler's defaults: the textual budget, and the type-check one. */
const TEXTUAL_MS = 60_000;
const TYPECHECK_MS = 3 * 60_000;

describe('the sidebar, against a real daemon', () => {
  let base: string;
  let root: string;
  let dataDir: string;
  let daemon: Daemon | null;
  let fake: Fake;
  let running: VSCode.Disposable | null;
  /** Every `interlock` command the sidebar ran. */
  let ran: string[][];
  let cliAnswer: CliResult | null;

  const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' });
  const write = (where: string, files: Readonly<Record<string, string>>): void => {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(where, path)), { recursive: true });
      writeFileSync(join(where, path), content);
    }
  };
  const worktree = (name: string): string => join(base, name);

  const startDaemon = async (): Promise<void> => {
    daemon = createDaemon({
      config: resolveConfig({ dataDir, repos: loadConfig(dataDir).repos, daemon: { port: 0 } }),
      logger: createLogger('test', { level: 'error', sink: () => undefined }),
    });
    await daemon.start();
  };

  /**
   * The CLI, standing in for the one the sidebar would spawn: the same command
   * functions, run here against the in-process daemon, so a start or a watch
   * from the sidebar changes what the next poll sees.
   */
  const cli = async (args: readonly string[]): Promise<CliResult> => {
    ran.push([...args]);
    if (cliAnswer !== null) return cliAnswer;
    const [command, sub] = args;
    if (command === 'daemon' && sub === 'start') await startDaemon();
    else if (command === 'daemon' && sub === 'stop') {
      await daemon?.stop();
      daemon = null;
    } else if (command === 'init') {
      const out: string[] = [];
      const code = await runInit(args.slice(1), {
        out: (text) => out.push(text),
        err: (text) => out.push(text),
        env: { INTERLOCK_DATA_DIR: dataDir },
        cwd: () => root,
      });
      return { code, stdout: out.join(''), stderr: code === 0 ? '' : out.join('') };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  const openSidebar = async (): Promise<void> => {
    fake = fakeVscode();
    fake.folders = [root];
    fake.settings.dataDir = dataDir;
    fake.settings.refreshSeconds = 1;
    running = await activate(fake.context, fake.api, { cli: () => cli });
  };

  const until = async (
    probe: () => Promise<boolean> | boolean,
    what: string,
    ms = TEXTUAL_MS,
  ): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!(await probe())) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  };
  const screen = async (view: string): Promise<string[]> => lines(await fake.tree(view));
  const conflicts = (): Promise<DrawnItem[]> => fake.tree('interlock.conflicts');

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'interlock-sidebar-')));
    root = join(base, 'repo');
    dataDir = join(base, 'data');
    daemon = null;
    running = null;
    ran = [];
    cliAnswer = null;
    execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'pipe' });
    git(root, 'config', 'user.name', 'Interlock Test');
    git(root, 'config', 'user.email', 'test@example.invalid');
    git(root, 'config', 'maintenance.auto', 'false');
    git(root, 'config', 'gc.auto', '0');
    write(root, PROJECT);
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'base');
    for (const name of ['alice', 'bob'])
      git(root, 'worktree', 'add', '-q', '-b', name, worktree(name));
    mkdirSync(dataDir, { mode: 0o700 });
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ repos: [root] }));
  });

  afterEach(async () => {
    running?.dispose();
    await daemon?.stop();
    rmSync(base, { recursive: true, force: true });
  });

  /** On failure, what the sidebar showed: a timeout alone says nothing about where it got to. */
  const showOnFailure = (): void => {
    onTestFailed(async () => {
      const shown = [
        `status: ${fake.status.text}`,
        ...(await screen('interlock.conflicts')),
        ...(await screen('interlock.branches')),
        ...(await screen('interlock.activity')),
      ];
      process.stderr.write(`sidebar:\n${shown.join('\n')}\n`);
    });
  };

  it('says Interlock is off, starts it through the CLI, and shows it watching', async () => {
    await openSidebar();

    expect(fake.contexts.get('interlock.state')).toBe('stopped');
    expect(fake.status).toMatchObject({
      text: '$(circle-slash) Interlock: off',
      command: 'interlock.start',
    });
    expect(await conflicts()).toEqual([]);

    expect(await fake.run('interlock.start')).toBe(true);

    expect(ran).toEqual([['daemon', 'start']]);
    expect(fake.contexts.get('interlock.state')).toBe('watching');
    // A daemon just started is still checking its branches; clean only after.
    await until(
      async () => (await screen('interlock.conflicts'))[0] === 'No conflicts — 3 branches watched',
      'the first check to finish',
    );
    expect(fake.status).toMatchObject({ text: '$(pass-filled) Interlock: no conflicts' });
    expect((await screen('interlock.activity'))[0]).toMatch(
      new RegExp(`^Watching ${root} — \\d\\d:\\d\\d:\\d\\d$`, 'u'),
    );
  });

  it(
    'shows a conflict found in the background, red, with nothing run, and clears it when a side backs out',
    async () => {
      await startDaemon();
      await openSidebar();
      showOnFailure();
      const aliceConfig = join(worktree('alice'), 'src/config.ts');
      const editor = fake.editor(aliceConfig);
      fake.editors = [editor];
      await until(
        () => fake.status.text === '$(pass-filled) Interlock: no conflicts',
        'the first check to finish',
      );

      write(worktree('alice'), {
        'src/config.ts': PROJECT['src/config.ts']!.replace('= 3', '= 4'),
      });
      write(worktree('bob'), { 'src/config.ts': PROJECT['src/config.ts']!.replace('= 3', '= 5') });

      await until(
        async () => (await conflicts())[0]?.contextValue === 'finding',
        'a conflict in the sidebar',
      );
      expect(ran).toEqual([]);

      const [finding] = await conflicts();
      expect(finding).toMatchObject({
        icon: 'error',
        color: 'charts.red',
        description: 'alice ↔ bob · edit conflict',
      });
      const children = lines(finding!.children);
      expect(children[0]).toBe(`${'Both branches edited the same code'}`);
      expect(children).toContain('alice: src/config.ts — line 1 · export const retries = 4;');
      expect(children).toContain('bob: src/config.ts — line 1 · export const retries = 5;');
      const alice = finding!.children.find((child) => child.label === 'alice: src/config.ts')!;
      expect(alice.command?.arguments).toEqual([
        { path: aliceConfig, line: 1, root: worktree('alice') } satisfies Location,
      ]);

      expect(fake.status).toMatchObject({
        text: '$(error) Interlock: 1 conflict',
        background: 'statusBarItem.errorBackground',
      });
      expect(fake.badge()?.value).toBe(1);
      expect(fake.warnings).toEqual([`Interlock: alice and bob conflict. ${finding!.label}`]);
      expect(editor.highlighted).toEqual([
        { start: 1, end: 1, hover: `Interlock: conflicts with bob. ${finding!.label}` },
      ]);

      const branches = await fake.tree('interlock.branches');
      expect(lines(branches).slice(0, 2)).toEqual([
        'alice — 1 file changed, not committed · in conflict',
        '  src/config.ts — modified',
      ]);
      expect(branches[0]!.color).toBe('charts.red');
      const activity = await screen('interlock.activity');
      expect(
        activity.some((line) => line.startsWith(`Conflict found: ${finding!.label} (alice ↔ bob)`)),
      ).toBe(true);

      await fake.run('interlock.open', alice.command!.arguments![0]);
      expect(fake.opened).toEqual([{ path: aliceConfig, line: 1 }]);

      // A restart is not news: the conflict it finds again is not announced twice.
      expect(await fake.run('interlock.stop')).toBe(true);
      expect(fake.status.text).toBe('$(circle-slash) Interlock: off');
      expect(await fake.run('interlock.start')).toBe(true);
      await until(
        async () => (await conflicts())[0]?.contextValue === 'finding',
        'the conflict after a restart',
      );
      expect(fake.warnings).toHaveLength(1);

      // Bob backs out: the conflict goes, and the sidebar says so.
      git(worktree('bob'), 'checkout', '--', 'src/config.ts');
      await until(
        async () => (await conflicts())[0]?.label === 'No conflicts',
        'the conflict to clear',
      );
      expect(fake.status).toMatchObject({
        text: '$(pass-filled) Interlock: no conflicts',
        background: undefined,
      });
      expect(fake.badge()).toBeUndefined();
      expect(editor.highlighted).toEqual([]);
      expect(
        (await screen('interlock.activity')).some((line) => line.startsWith('Conflict gone: ')),
      ).toBe(true);
    },
    TEXTUAL_MS * 2,
  );

  it(
    'shows a semantic conflict: a rename on one branch, a call to the old name on the other',
    async () => {
      await startDaemon();
      await openSidebar();
      showOnFailure();

      // Alice renames and updates her own caller, committed; Bob adds a call
      // to the old name, uncommitted. Each type-checks alone; merged, they do not.
      write(worktree('alice'), {
        'src/payments.ts': PROJECT['src/payments.ts']!.replace('processRefund', 'refundPayment'),
        'src/checkout.ts': PROJECT['src/checkout.ts']!.replaceAll('processRefund', 'refundPayment'),
      });
      git(worktree('alice'), 'commit', '-qam', 'rename processRefund');
      write(worktree('bob'), {
        'src/support.ts': lines_(
          'import { processRefund } from "./payments";',
          '',
          'export function escalate(orderId: string): string {',
          '  return processRefund(orderId);',
          '}',
        ),
      });

      const semantic = async (): Promise<DrawnItem | undefined> =>
        (await conflicts()).find((item) => item.description?.endsWith('type error'));
      await until(
        async () => (await semantic()) !== undefined,
        'a type error in the sidebar',
        TYPECHECK_MS,
      );

      const finding = (await semantic())!;
      expect(finding).toMatchObject({
        icon: 'error',
        color: 'charts.red',
        description: 'alice ↔ bob · type error',
      });
      expect(lines(finding.children)[0]).toBe(
        "Merged, the code no longer type-checks — started by alice's change",
      );
      expect(lines(finding.children)).toContain(
        'bob: src/support.ts — line 1 · import { processRefund } from "./payments";',
      );
      expect(fake.status.text).toBe('$(error) Interlock: 1 conflict');
    },
    TYPECHECK_MS + 30_000,
  );

  it(
    'dismisses a conflict from its menu, and it leaves the sidebar',
    async () => {
      await startDaemon();
      await openSidebar();
      showOnFailure();
      write(worktree('alice'), {
        'src/config.ts': PROJECT['src/config.ts']!.replace('= 3', '= 4'),
      });
      write(worktree('bob'), { 'src/config.ts': PROJECT['src/config.ts']!.replace('= 3', '= 5') });
      await until(
        async () => (await conflicts())[0]?.contextValue === 'finding',
        'a conflict in the sidebar',
      );

      await fake.run('interlock.dismissKnown', (await conflicts())[0]!.node);

      expect(await screen('interlock.conflicts')).toEqual(['No conflicts — 3 branches watched']);
      expect(fake.errors).toEqual([]);
    },
    TEXTUAL_MS * 2,
  );

  it('offers to watch a folder it is not watching, and watches it through init and a restart', async () => {
    writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ repos: [] }));
    await startDaemon();
    await openSidebar();

    expect(fake.contexts.get('interlock.state')).toBe('unwatched');
    expect(fake.status.text).toBe('$(eye-closed) Interlock: not watching');

    expect(await fake.run('interlock.watchFolder')).toBe(true);

    expect(ran).toEqual([
      ['init', root],
      ['daemon', 'stop'],
      ['daemon', 'start'],
    ]);
    expect(loadConfig(dataDir).repos).toEqual([root]);
    expect(fake.contexts.get('interlock.state')).toBe('watching');
  });

  it('says what the CLI said when a command fails, and stays as it was', async () => {
    await openSidebar();
    cliAnswer = {
      code: 69,
      stdout: '',
      stderr: 'DAEMON_UNREACHABLE: the daemon exited at start\n',
    };

    expect(await fake.run('interlock.start')).toBe(false);

    expect(fake.errors).toEqual(['Interlock: DAEMON_UNREACHABLE: the daemon exited at start']);
    expect(fake.contexts.get('interlock.state')).toBe('stopped');
  });

  it('stops Interlock through the CLI, and shows it off', async () => {
    await startDaemon();
    await openSidebar();

    expect(await fake.run('interlock.stop')).toBe(true);

    expect(ran).toEqual([['daemon', 'stop']]);
    expect(fake.status.text).toBe('$(circle-slash) Interlock: off');
    expect((await screen('interlock.activity'))[0]).toMatch(/^Interlock stopped — /u);
  });

  it('opens nothing a link in a worktree points outside it', async () => {
    await openSidebar();
    const outside = join(base, 'outside.txt');
    writeFileSync(outside, 'not the branch’s\n');
    const link = join(worktree('alice'), 'link.ts');
    symlinkSync(outside, link);

    await fake.run('interlock.open', { path: link, line: 1, root: worktree('alice') });

    expect(fake.opened).toEqual([]);
    expect(fake.errors).toEqual([
      'Interlock: that file leads outside the branch’s worktree, so it was not opened.',
    ]);
  });

  it('asks for a folder when none is open', async () => {
    await startDaemon();
    fake = fakeVscode();
    fake.settings.dataDir = dataDir;
    running = await activate(fake.context, fake.api, { cli: () => cli });

    expect(fake.contexts.get('interlock.state')).toBe('noFolder');
    expect(await fake.run('interlock.watchFolder')).toBe(false);
    expect(fake.warnings).toEqual(['Interlock: open a folder first.']);
    expect(ran).toEqual([]);
  });
});
