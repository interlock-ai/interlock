import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliMain, createCli } from './cli.js';

/** The `interlock` command as the sidebar runs it, against a script standing in for it. */
describe('createCli', () => {
  let base: string;
  let main: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'interlock-cli-'));
    main = join(base, 'main.js');
    writeFileSync(
      main,
      [
        'const args = process.argv.slice(2);',
        'process.stdout.write(JSON.stringify({ args, dataDir: process.env.INTERLOCK_DATA_DIR }));',
        "if (args[0] === 'fail') { process.stderr.write('CONFIG_INVALID: no'); process.exit(64); }",
        "if (args[0] === 'quiet') process.exit(69);",
      ].join('\n'),
    );
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it('runs the command on the Node it is given, with the data dir passed on', async () => {
    const run = createCli({ nodePath: process.execPath, dataDir: '/data/here', main });

    const result = await run(['daemon', 'start']);

    expect(result).toEqual({
      code: 0,
      stdout: JSON.stringify({ args: ['daemon', 'start'], dataDir: '/data/here' }),
      stderr: '',
    });
  });

  it('answers a failure with its exit code and what it printed, never by rejecting', async () => {
    const run = createCli({ nodePath: process.execPath, dataDir: '/d', main });

    expect(await run(['fail'])).toMatchObject({ code: 64, stderr: 'CONFIG_INVALID: no' });
    const quiet = await run(['quiet']);
    expect(quiet.code).toBe(69);
    expect(quiet.stderr).not.toBe('');
  });

  it('says a Node that is not there is the setting to change', async () => {
    const run = createCli({ nodePath: join(base, 'no-node'), dataDir: '/d', main });

    expect(await run([])).toMatchObject({
      code: 1,
      stderr: `Could not run ${join(base, 'no-node')}. Set interlock.nodePath to a Node.js 24 or later.`,
    });
  });

  it('finds the CLI the way Node finds the package, at its built entry point', () => {
    // Where it will be, not whether it is there: the suite runs without a build.
    expect(cliMain()).toMatch(/packages\/cli\/dist\/main\.js$/u);
  });
});
