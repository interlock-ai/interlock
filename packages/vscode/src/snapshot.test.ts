import type { DaemonClient } from '@interlock/cli/client';
import { InterlockError } from '@interlock/shared';
import type { BranchRef, Repo } from '@interlock/shared';
import { describe, expect, it } from 'vitest';
import { readSnapshot, within } from './snapshot.js';

/** Which repository a window belongs to, and what a poll reads when the daemon is not answering. */

const AT = new Date('2026-12-15T10:00:00.000Z');
const now = (): Date => AT;

const repo = (id: string, rootPath: string): Repo => ({ id, rootPath }) as unknown as Repo;
const worktree = (path: string): BranchRef => ({ worktreePath: path }) as unknown as BranchRef;

/** A daemon watching the repositories given, each with the worktrees given. */
const client = (repos: Record<string, { root: string; worktrees: string[] }>): DaemonClient =>
  ({
    repos: () => Promise.resolve(Object.entries(repos).map(([id, r]) => repo(id, r.root))),
    branches: (id: string) =>
      Promise.resolve([
        worktree(repos[id]!.root),
        ...repos[id]!.worktrees.map(worktree),
        { worktreePath: null },
      ]),
    sessions: () => Promise.resolve([]),
    findings: () => Promise.resolve([]),
    analysis: () => Promise.resolve({ checking: false, failing: null, unplanned: null }),
  }) as unknown as DaemonClient;

describe('readSnapshot', () => {
  const daemon = client({
    one: { root: '/w/one', worktrees: ['/elsewhere/one-feature'] },
    two: { root: '/w/two', worktrees: [] },
  });

  it('finds the repository a folder is the root of, a worktree of, or inside', async () => {
    for (const [folder, id] of [
      ['/w/one', 'one'],
      ['/elsewhere/one-feature', 'one'],
      ['/w/two/src/deep', 'two'],
    ] as const) {
      const snapshot = await readSnapshot(() => Promise.resolve(daemon), [folder], now);
      expect(snapshot.state === 'watching' && snapshot.repo.id).toBe(id);
    }
  });

  it('reads the analysis before the Findings, so a run landing between them is not read as clean', async () => {
    const asked: string[] = [];
    const ordered = {
      ...daemon,
      analysis: () => {
        asked.push('analysis');
        return Promise.resolve({ checking: false, failing: null, unplanned: null });
      },
      findings: () => {
        asked.push('findings');
        return Promise.resolve([]);
      },
    } as unknown as DaemonClient;

    await readSnapshot(() => Promise.resolve(ordered), ['/w/one'], now);

    expect(asked).toEqual(['analysis', 'findings']);
  });

  it('follows the editor’s folder order, not the daemon’s', async () => {
    for (const [folders, id] of [
      [['/w/two', '/w/one'], 'two'],
      [['/w/nowhere', '/w/one/src'], 'one'],
    ] as const) {
      const snapshot = await readSnapshot(() => Promise.resolve(daemon), folders, now);
      expect(snapshot.state === 'watching' && snapshot.repo.id).toBe(id);
    }
  });

  it('is unwatched for a folder in no watched repository, even one sharing a prefix', async () => {
    expect(await readSnapshot(() => Promise.resolve(daemon), ['/w/one-other'], now)).toEqual({
      state: 'unwatched',
      takenAt: AT,
    });
  });

  it('asks for a folder when none is open', async () => {
    expect(await readSnapshot(() => Promise.resolve(daemon), [], now)).toEqual({
      state: 'noFolder',
      takenAt: AT,
    });
  });

  it('reads an unreachable daemon as stopped, and any other failure as an error', async () => {
    const unreachable = new InterlockError('DAEMON_UNREACHABLE', 'No daemon');
    expect(await readSnapshot(() => Promise.reject(unreachable), ['/w/one'], now)).toEqual({
      state: 'stopped',
      takenAt: AT,
    });
    const refused = new InterlockError('UNAUTHORIZED', 'The daemon refused this token');
    expect(await readSnapshot(() => Promise.reject(refused), ['/w/one'], now)).toEqual({
      state: 'error',
      message: 'The daemon refused this token',
      takenAt: AT,
    });
    expect(
      await readSnapshot(() => Promise.reject(new Error('boom')), ['/w/one'], now),
    ).toMatchObject({
      state: 'error',
      message: 'boom',
    });
  });

  it('stamps a snapshot with the time it was taken by default', async () => {
    const snapshot = await readSnapshot(() => Promise.resolve(daemon), []);
    expect(snapshot.takenAt).toBeInstanceOf(Date);
  });
});

describe('within', () => {
  it('matches by whole path segments', () => {
    expect(within('/a/b', '/a/b')).toBe(true);
    expect(within('/a/b/c', '/a/b')).toBe(true);
    expect(within('/a/b/c', '/a/b/')).toBe(true);
    expect(within('/a/bc', '/a/b')).toBe(false);
  });
});
