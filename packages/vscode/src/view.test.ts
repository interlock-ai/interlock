import type {
  AgentSessionId,
  BranchRef,
  BranchRefId,
  Evidence,
  Finding,
  FindingId,
  Repo,
  RepoId,
  SnapshotId,
  SpeculativeRunId,
} from '@interlock/shared';
import { describe, expect, it } from 'vitest';
import type { Snapshot, Watching } from './snapshot.js';
import {
  activityBetween,
  activityNode,
  branchNodes,
  conflictNodes,
  lineMarks,
  locate,
  noticeOf,
  statusOf,
} from './view.js';
import type { Node } from './view.js';

/** What a person sees for each state the daemon can be in, worked out with no editor. */

const AT = '2026-12-15T10:00:00.000Z';
const TAKEN = new Date(AT);
const A = 'branch-a' as BranchRefId;
const B = 'branch-b' as BranchRefId;
const C = 'branch-c' as BranchRefId;
const GONE = 'branch-gone' as BranchRefId;

const repo: Repo = {
  id: 'repo' as RepoId,
  rootPath: '/w/main',
  defaultBranch: 'main',
  shadowPath: '/data/shadows/repo',
  config: {},
  discoveredAt: AT,
  lastSeenAt: AT,
};

const branch = (id: BranchRefId, name: string, overrides: Partial<BranchRef> = {}): BranchRef => ({
  id,
  repoId: repo.id,
  ref: `refs/heads/${name}`,
  name,
  headSha: 'a'.repeat(40),
  worktreePath: `/w/${name}`,
  dirty: {
    isDirty: false,
    snapshotId: null,
    stagedFiles: [],
    unstagedFiles: [],
    untrackedFiles: [],
    capturedAt: AT,
  },
  sessionId: null,
  firstSeenAt: AT,
  updatedAt: AT,
  ...overrides,
});

const dirty = (
  files: { staged?: string[]; unstaged?: string[]; untracked?: string[] },
  id = 's1',
) => ({
  isDirty: true,
  snapshotId: id as SnapshotId,
  stagedFiles: files.staged ?? [],
  unstagedFiles: files.unstaged ?? [],
  untrackedFiles: files.untracked ?? [],
  capturedAt: AT,
});

const span = (
  on: BranchRefId,
  line: number,
  excerpt: string,
  path = 'src/config.ts',
): Evidence => ({
  type: 'span',
  branchRefId: on,
  path,
  startLine: line,
  endLine: line,
  excerpt,
});

const finding = (overrides: Partial<Finding> = {}): Finding => ({
  id: 'f1' as FindingId,
  runId: 'run' as SpeculativeRunId,
  kind: 'textual',
  rule: 'overlapping-edit',
  severity: 'high',
  confidence: 1,
  status: 'open',
  title: 'Both branches changed the same lines',
  description: 'Lines 1–1 on both sides.',
  attribution: { branchA: A, branchB: B, originBranch: null, rationale: '' },
  evidence: [span(A, 1, 'retries = 4;'), span(B, 1, 'retries = 5;')],
  firstSeenAt: AT,
  updatedAt: AT,
  resolvedAt: null,
  ...overrides,
});

const watching = (overrides: Partial<Watching> = {}): Watching => ({
  state: 'watching',
  repo,
  branches: [branch(A, 'alice'), branch(B, 'bob')],
  sessions: [],
  findings: [],
  analysis: { checking: false, failing: null, unplanned: null },
  takenAt: TAKEN,
  ...overrides,
});

const summary = (nodes: readonly Node[], depth = 0): string[] =>
  nodes.flatMap((node) => [
    `${'  '.repeat(depth)}${node.label}${node.description === undefined ? '' : ` — ${node.description}`}`,
    ...summary(node.children ?? [], depth + 1),
  ]);

describe('the Conflicts view', () => {
  it('is empty while not watching, so the editor shows what to do instead', () => {
    for (const state of ['stopped', 'noFolder', 'unwatched'] as const) {
      expect(conflictNodes({ state, takenAt: TAKEN })).toEqual([]);
    }
  });

  it('says the daemon answered with an error, in its words', () => {
    const [node] = conflictNodes({
      state: 'error',
      message: 'The daemon refused this token',
      takenAt: TAKEN,
    });
    expect(node).toMatchObject({
      label: 'Interlock answered with an error',
      description: 'The daemon refused this token',
      icon: { id: 'warning', color: 'charts.yellow' },
    });
  });

  it('says no conflicts, in green, and how many branches are watched', () => {
    expect(conflictNodes(watching())).toEqual([
      expect.objectContaining({
        label: 'No conflicts',
        description: '2 branches watched',
        icon: { id: 'pass-filled', color: 'charts.green' },
      }),
    ]);
  });

  it('says which branches could not be planned, never as clean silence', () => {
    const unplanned = { branches: 2, since: AT, reason: 'git merge-base failed' };
    const nodes = conflictNodes(
      watching({ analysis: { checking: false, failing: null, unplanned } }),
    );
    expect(summary(nodes)).toEqual([
      'Could not work out what to check for 2 branches — git merge-base failed',
    ]);
    expect(nodes[0]!.icon).toEqual({ id: 'warning', color: 'charts.yellow' });
    expect(
      statusOf(watching({ analysis: { checking: false, failing: null, unplanned } })),
    ).toMatchObject({ text: '$(warning) Interlock: could not check' });
  });

  it('says it is checking, not clean, while anything is left to judge', () => {
    expect(
      conflictNodes(watching({ analysis: { checking: true, failing: null, unplanned: null } })),
    ).toEqual([
      expect.objectContaining({
        label: 'Checking branches…',
        description: '2 branches watched',
        icon: { id: 'sync~spin', color: 'charts.blue' },
      }),
    ]);
  });

  it('shows a pair that could not be checked, never as clean silence', () => {
    const nodes = conflictNodes(
      watching({
        analysis: {
          checking: false,
          unplanned: null,
          failing: {
            pairs: 1,
            failures: 3,
            since: AT,
            retryAt: AT,
            component: 'typecheck',
            reason: 'Docker is not running',
          },
        },
      }),
    );
    // The warning alone: beside it, "no conflicts" would be a guess.
    expect(nodes).toHaveLength(1);
    const [node] = nodes;
    expect(node).toMatchObject({
      label: 'Could not check 1 pair of branches',
      description: 'Docker is not running',
      icon: { id: 'warning', color: 'charts.yellow' },
    });
    expect(node!.tooltip!.text).toContain('typecheck failed 3 times in a row');
  });

  it('shows each conflict by severity colour, with each side one click from its line', () => {
    const nodes = conflictNodes(
      watching({
        findings: [
          finding({
            evidence: [
              span(A, 1, 'retries = 4;'),
              span(B, 1, 'retries = 5;'),
              {
                type: 'merge-conflict',
                mergeBaseSha: 'b'.repeat(40),
                commitA: 'c'.repeat(40),
                commitB: 'd'.repeat(40),
                path: 'src/config.ts',
                conflictTypes: ['CONFLICT (contents)'],
                base: null,
                sideA: null,
                sideB: null,
              },
            ],
          }),
        ],
      }),
    );

    expect(summary(nodes)).toEqual([
      'Both branches changed the same lines — alice ↔ bob · edit conflict',
      '  Both branches edited the same code',
      '  alice: src/config.ts — line 1 · retries = 4;',
      '  bob: src/config.ts — line 1 · retries = 5;',
      '  git: CONFLICT (contents) — src/config.ts',
    ]);
    const [node] = nodes;
    expect(node).toMatchObject({
      icon: { id: 'error', color: 'charts.red' },
      contextValue: 'finding',
      expanded: true,
    });
    expect(node!.children![1]!.open).toEqual({
      path: '/w/alice/src/config.ts',
      line: 1,
      root: '/w/alice',
    });
    expect(node!.children![1]!.tooltip).toEqual({
      text: 'What alice has at src/config.ts, line 1.',
      code: 'retries = 4;',
    });
  });

  it.each([
    ['medium', 'warning', 'charts.orange'],
    ['low', 'warning', 'charts.yellow'],
    ['info', 'info', 'charts.blue'],
  ] as const)('colours a %s conflict %s', (severity, id, color) => {
    expect(conflictNodes(watching({ findings: [finding({ severity })] }))[0]!.icon).toEqual({
      id,
      color,
    });
  });

  it('greys a stale conflict and says it is being checked again', () => {
    const [node] = conflictNodes(watching({ findings: [finding({ status: 'stale' })] }));
    expect(node).toMatchObject({
      description: 'alice ↔ bob · edit conflict · re-checking',
      icon: { id: 'history', color: 'disabledForeground' },
    });
    expect(node!.tooltip!.text).toContain('it is being checked again');
  });

  it('names the branch that started a semantic conflict, and shows what the compiler said and the symbol trail', () => {
    const [node] = conflictNodes(
      watching({
        findings: [
          finding({
            kind: 'typecheck',
            rule: 'rename-vs-callsite',
            title: 'processRefund was renamed on alice and is still called on bob',
            attribution: {
              branchA: A,
              branchB: B,
              originBranch: A,
              rationale: 'alice renamed it.',
            },
            evidence: [
              {
                type: 'process-output',
                tool: 'tsc',
                exitCode: 2,
                output: '\nsrc/support.ts(1,10): error TS2305\nmore',
                locations: [],
              },
              {
                type: 'symbol-trail',
                steps: [
                  {
                    branchRefId: A,
                    symbol: 'processRefund',
                    action: 'renamed',
                    location: { path: 'src/payments.ts', line: 1, column: 17 },
                  },
                  {
                    branchRefId: B,
                    symbol: 'processRefund',
                    action: 'referenced',
                    location: { path: 'src/support.ts', line: 4, column: 10 },
                  },
                ],
              },
              {
                type: 'test',
                testId: 'refund works',
                status: 'failed',
                message: 'expected 1',
                location: null,
              },
            ],
          }),
        ],
      }),
    );
    expect(summary([node!])).toEqual([
      'processRefund was renamed on alice and is still called on bob — alice ↔ bob · type error',
      "  Merged, the code no longer type-checks — started by alice's change",
      '  tsc says — src/support.ts(1,10): error TS2305',
      '  How the two changes meet — alice renamed processRefund (src/payments.ts:1) → bob referenced processRefund (src/support.ts:4)',
      '  Test failed: refund works — expected 1',
    ]);
    expect(node!.children![0]!.tooltip).toEqual({ text: 'alice renamed it.' });
  });

  it('caps the places shown, says how many more, and shows a removal as one', () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      span(A, index + 1, `line ${String(index)}`),
    );
    const removed: Evidence = {
      type: 'span',
      branchRefId: B,
      path: 'src/x.ts',
      startLine: 5,
      endLine: 4,
      excerpt: '',
    };
    const [node] = conflictNodes(
      watching({ findings: [finding({ evidence: [removed, ...many] })] }),
    );
    const labels = summary(node!.children!);
    expect(labels).toHaveLength(1 + 10 + 1);
    expect(labels[1]).toBe('bob: src/x.ts — removed at line 5');
    expect(labels.at(-1)).toBe('3 more places not shown');
    expect(node!.children![1]!.tooltip).toEqual({ text: 'What bob has at src/x.ts, line 5.' });
  });

  it('shows a span over several lines as a range', () => {
    const wide: Evidence = {
      type: 'span',
      branchRefId: A,
      path: 'a.ts',
      startLine: 2,
      endLine: 4,
      excerpt: 'x',
    };
    const [node] = conflictNodes(watching({ findings: [finding({ evidence: [wide] })] }));
    expect(node!.children![1]!.description).toBe('lines 2–4 · x');
  });

  it('names a branch since removed rather than an id, and opens nothing for it', () => {
    const [node] = conflictNodes(
      watching({
        findings: [
          finding({
            attribution: { branchA: A, branchB: GONE, originBranch: null, rationale: '' },
            evidence: [span(GONE, 1, 'x')],
          }),
        ],
      }),
    );
    expect(node!.description).toBe('alice ↔ a branch since removed · edit conflict');
    expect(node!.children![1]!.open).toBeUndefined();
  });
});

describe('where a span opens', () => {
  it('is the file in that branch’s own worktree', () => {
    expect(locate(branch(A, 'alice'), 'src/a.ts', 3)).toEqual({
      path: '/w/alice/src/a.ts',
      line: 3,
      root: '/w/alice',
    });
    expect(locate(branch(A, 'alice'), 'a.ts', 0)).toEqual({
      path: '/w/alice/a.ts',
      line: 1,
      root: '/w/alice',
    });
  });

  it('is a file whose name only starts with two dots', () => {
    expect(locate(branch(A, 'alice'), '..config.ts', 1)).toEqual({
      path: '/w/alice/..config.ts',
      line: 1,
      root: '/w/alice',
    });
  });

  it('is nowhere for a path that would leave the worktree, or a branch checked out nowhere', () => {
    expect(locate(branch(A, 'alice'), '../bob/a.ts', 1)).toBeNull();
    expect(locate(branch(A, 'alice'), '/etc/passwd', 1)).toBeNull();
    expect(locate(branch(A, 'alice'), '.', 1)).toBeNull();
    expect(locate(branch(A, 'alice'), '..', 1)).toBeNull();
    expect(locate(branch(A, 'alice', { worktreePath: null }), 'a.ts', 1)).toBeNull();
  });
});

describe('the Branches view', () => {
  it('puts branches in conflict first, then busy ones, coloured by state', () => {
    const snapshot = watching({
      branches: [
        branch(A, 'alice', {
          dirty: dirty({ unstaged: ['src/b.ts'], staged: ['src/a.ts'], untracked: ['new.ts'] }),
        }),
        branch(B, 'bob'),
        branch(C, 'carol', { dirty: null, worktreePath: null }),
        branch('d' as BranchRefId, 'dave', { dirty: dirty({ unstaged: ['x.ts'] }) }),
      ],
      sessions: [
        {
          id: 'session' as AgentSessionId,
          repoId: repo.id,
          kind: 'claude-code',
          externalSessionId: null,
          branchRefId: B,
          attribution: 'reported',
          cwd: null,
          pid: null,
          startedAt: AT,
          lastActiveAt: AT,
          endedAt: null,
        },
      ],
      findings: [finding()],
    });

    const nodes = branchNodes(snapshot);

    expect(summary(nodes)).toEqual([
      'alice — 3 files changed, not committed · in conflict',
      '  new.ts — new',
      '  src/a.ts — staged',
      '  src/b.ts — modified',
      'bob — no uncommitted changes · claude-code agent · in conflict',
      'dave — 1 file changed, not committed',
      '  x.ts — modified',
      'carol — its worktree cannot be read',
    ]);
    expect(nodes.map((node) => node.icon?.color)).toEqual([
      'charts.red',
      'charts.red',
      'charts.yellow',
      'disabledForeground',
    ]);
    expect(nodes[0]!.expanded).toBe(true);
    expect(nodes[1]!.expanded).toBe(false);
    expect(nodes[0]!.children![0]!.open).toEqual({
      path: '/w/alice/new.ts',
      line: 1,
      root: '/w/alice',
    });
    expect(nodes[3]!.tooltip!.text).toContain('Not checked out in any worktree.');
    expect(nodes[1]!.tooltip!.text).toContain('Checked out at /w/bob.');
  });

  it('shows a clean branch in green, and nothing while not watching', () => {
    expect(branchNodes(watching())[0]!.icon).toEqual({ id: 'git-branch', color: 'charts.green' });
    expect(branchNodes({ state: 'stopped', takenAt: TAKEN })).toEqual([]);
  });
});

describe('the status bar', () => {
  it('says it is connecting before the first answer', () => {
    expect(statusOf(null).text).toBe('$(sync~spin) Interlock');
  });

  it('offers to start Interlock when it is off', () => {
    expect(statusOf({ state: 'stopped', takenAt: TAKEN })).toMatchObject({
      text: '$(circle-slash) Interlock: off',
      command: 'interlock.start',
    });
  });

  it('says not watching for an unwatched folder and for no folder', () => {
    expect(statusOf({ state: 'unwatched', takenAt: TAKEN }).text).toBe(
      '$(eye-closed) Interlock: not watching',
    );
    expect(statusOf({ state: 'noFolder', takenAt: TAKEN }).text).toBe(
      '$(eye-closed) Interlock: not watching',
    );
  });

  it('turns yellow on an error, red on a conflict, and says when it is re-checking', () => {
    expect(statusOf({ state: 'error', message: 'refused', takenAt: TAKEN })).toMatchObject({
      text: '$(warning) Interlock: error',
      tooltip: 'refused',
      background: 'statusBarItem.warningBackground',
    });
    expect(
      statusOf(watching({ findings: [finding(), finding({ id: 'f2' as FindingId })] })),
    ).toMatchObject({
      text: '$(error) Interlock: 2 conflicts',
      background: 'statusBarItem.errorBackground',
    });
    expect(statusOf(watching({ findings: [finding({ status: 'stale' })] })).text).toBe(
      '$(sync~spin) Interlock: re-checking',
    );
    expect(
      statusOf(watching({ analysis: { checking: true, failing: null, unplanned: null } })).text,
    ).toBe('$(sync~spin) Interlock: checking…');
    expect(
      statusOf(
        watching({
          analysis: {
            checking: false,
            unplanned: null,
            failing: {
              pairs: 1,
              failures: 1,
              since: AT,
              retryAt: AT,
              component: 'typecheck',
              reason: 'down',
            },
          },
        }),
      ),
    ).toMatchObject({
      text: '$(warning) Interlock: could not check',
      background: 'statusBarItem.warningBackground',
    });
    expect(statusOf(watching())).toMatchObject({
      text: '$(pass-filled) Interlock: no conflicts',
      tooltip: 'No conflicts between the 2 branches Interlock is watching.',
    });
    expect(statusOf(watching()).background).toBeUndefined();
  });
});

describe('the lines highlighted in an editor', () => {
  it('marks each side of an open conflict in its own worktree, naming the other branch', () => {
    const marks = lineMarks(
      watching({
        findings: [
          finding({
            evidence: [
              span(A, 1, 'x'),
              span(B, 2, 'y'),
              {
                type: 'span',
                branchRefId: B,
                path: 'gone.ts',
                startLine: 3,
                endLine: 2,
                excerpt: '',
              },
              span(A, 1, 'x', '../escape.ts'),
              span(GONE, 1, 'x'),
            ],
          }),
          finding({ id: 'stale' as FindingId, status: 'stale', evidence: [span(A, 9, 'z')] }),
        ],
      }),
    );
    expect([...marks.entries()]).toEqual([
      [
        '/w/alice/src/config.ts',
        [
          {
            startLine: 1,
            endLine: 1,
            message: 'Interlock: conflicts with bob. Both branches changed the same lines',
          },
        ],
      ],
      [
        '/w/bob/src/config.ts',
        [
          {
            startLine: 2,
            endLine: 2,
            message: 'Interlock: conflicts with alice. Both branches changed the same lines',
          },
        ],
      ],
    ]);
  });

  it('marks nothing while not watching', () => {
    expect(lineMarks({ state: 'stopped', takenAt: TAKEN }).size).toBe(0);
  });
});

describe('the Activity view', () => {
  const later = (snapshot: Watching): Watching => ({
    ...snapshot,
    takenAt: new Date(TAKEN.getTime() + 2_000),
  });
  const said = (previous: Snapshot | null, next: Snapshot): string[] =>
    activityBetween(previous, next).map((entry) => entry.label);

  it('says it is watching on the first answer, and lists the conflicts already there as found', () => {
    const entries = activityBetween(
      null,
      watching({ findings: [finding(), finding({ id: 'f2' as FindingId, status: 'stale' })] }),
    );
    expect(entries.map((entry) => entry.label)).toEqual([
      'Watching /w/main',
      'Conflict found: Both branches changed the same lines (alice ↔ bob)',
    ]);
    expect(entries[1]!.found?.id).toBe('f1');
  });

  it('says nothing on a first answer that is not watching, and says when Interlock stops or errs', () => {
    expect(said(null, { state: 'stopped', takenAt: TAKEN })).toEqual([]);
    expect(said(watching(), { state: 'stopped', takenAt: TAKEN })).toEqual(['Interlock stopped']);
    expect(said(watching(), { state: 'unwatched', takenAt: TAKEN })).toEqual([
      'Interlock is not watching this folder',
    ]);
    expect(said(watching(), { state: 'error', message: 'x', takenAt: TAKEN })).toEqual([
      'Interlock answered with an error',
    ]);
    expect(said(watching(), { state: 'noFolder', takenAt: TAKEN })).toEqual([]);
  });

  it('says what each branch did: appeared, committed, edited, went clean, went away', () => {
    const before = watching({
      branches: [
        branch(A, 'alice'),
        branch(B, 'bob', { dirty: dirty({ unstaged: ['b.ts'] }) }),
        branch(C, 'carol'),
        branch('e' as BranchRefId, 'erin', { dirty: dirty({ unstaged: ['1.ts'] }, 'e1') }),
      ],
    });
    const after = later(
      watching({
        branches: [
          branch(A, 'alice', { headSha: 'f'.repeat(40) }),
          branch(B, 'bob'),
          branch('d' as BranchRefId, 'dave'),
          branch('e' as BranchRefId, 'erin', {
            dirty: dirty(
              { unstaged: ['1.ts', '2.ts'], staged: ['3.ts'], untracked: ['4.ts'] },
              'e2',
            ),
          }),
        ],
      }),
    );
    expect(said(before, after)).toEqual([
      'alice committed (fffffff)',
      'bob has no uncommitted changes now',
      'New branch dave',
      'erin edited 1.ts, 2.ts, 3.ts …',
      'Branch carol is gone',
    ]);
  });

  it('says a worktree cannot be read rather than that it went clean', () => {
    const readable = watching({
      branches: [branch(B, 'bob', { dirty: dirty({ unstaged: ['b.ts'] }) })],
    });
    const unreadable = later(watching({ branches: [branch(B, 'bob', { dirty: null })] }));
    expect(said(readable, unreadable)).toEqual(['bob: worktree cannot be read']);
    expect(said(unreadable, later(readable))).toEqual(['bob edited b.ts']);
  });

  it('says when a conflict is found, goes stale, still stands, and goes', () => {
    const open = finding();
    const stale = finding({ status: 'stale' });
    expect(said(watching(), later(watching({ findings: [open] })))).toEqual([
      'Conflict found: Both branches changed the same lines (alice ↔ bob)',
    ]);
    expect(said(watching(), later(watching({ findings: [stale] })))).toEqual([
      'Re-checking Both branches changed the same lines',
    ]);
    expect(said(watching({ findings: [open] }), later(watching({ findings: [stale] })))).toEqual([
      'A branch moved: re-checking Both branches changed the same lines',
    ]);
    expect(said(watching({ findings: [stale] }), later(watching({ findings: [open] })))).toEqual([
      'Still conflicting: Both branches changed the same lines',
    ]);
    expect(said(watching({ findings: [open] }), later(watching()))).toEqual([
      'Conflict gone: Both branches changed the same lines (alice ↔ bob)',
    ]);
    expect(said(watching({ findings: [open] }), later(watching({ findings: [open] })))).toEqual([]);
  });

  it('starts afresh for another repository', () => {
    const other = watching({ repo: { ...repo, id: 'other' as RepoId, rootPath: '/w/other' } });
    expect(said(watching(), later(other))).toEqual([]);
  });

  it('draws an entry with the time it happened, and words a notification', () => {
    const [entry] = activityBetween(null, watching());
    expect(activityNode(entry!)).toMatchObject({
      label: 'Watching /w/main',
      icon: { id: 'eye', color: 'charts.green' },
    });
    expect(activityNode(entry!).description).toMatch(/^\d\d:\d\d:\d\d$/u);
    expect(noticeOf(finding(), watching())).toBe(
      'Interlock: alice and bob conflict. Both branches changed the same lines',
    );
  });
});
