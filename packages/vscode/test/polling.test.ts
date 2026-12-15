import type * as VSCode from 'vscode';
import type { DaemonClient } from '@interlock/cli/client';
import type {
  BranchRef,
  BranchRefId,
  Finding,
  FindingId,
  Repo,
  RepoId,
  SpeculativeRunId,
} from '@interlock/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activate } from '../src/extension.js';
import { fakeVscode, lines } from './support/fake-vscode.js';
import type { Fake } from './support/fake-vscode.js';

/**
 * The poll loop and the commands around it, against a daemon client the test
 * scripts: the orderings a real daemon is too quick to show — a command landing
 * mid-poll, the window closing mid-poll — and the failures it never gives.
 */

const AT = '2026-12-15T10:00:00.000Z';
const ROOT = '/nonexistent/interlock-polling/repo';
const A = 'a' as BranchRefId;
const B = 'b' as BranchRefId;

const repo = { id: 'repo' as RepoId, rootPath: ROOT, defaultBranch: 'main' } as unknown as Repo;
const branch = (id: BranchRefId, name: string): BranchRef =>
  ({
    id,
    repoId: repo.id,
    name,
    headSha: 'a'.repeat(40),
    worktreePath: `${ROOT}-${name}`,
    dirty: null,
  }) as unknown as BranchRef;

const finding = (id: string): Finding => ({
  id: id as FindingId,
  runId: 'run' as SpeculativeRunId,
  kind: 'textual',
  rule: 'overlapping-edit',
  severity: 'high',
  confidence: 1,
  status: 'open',
  title: 'Both branches changed the same lines',
  description: '',
  attribution: { branchA: A, branchB: B, originBranch: null, rationale: '' },
  evidence: [],
  firstSeenAt: AT,
  updatedAt: AT,
  resolvedAt: null,
});

describe('the poll loop', () => {
  let fake: Fake;
  let running: VSCode.Disposable | null;
  let findings: Finding[];
  /** While set, every read of the findings waits on it. */
  let gate: Promise<void> | null;
  let reads: number;
  let dismissError: Error | null;

  const client = {
    repos: () => Promise.resolve([repo]),
    branches: () => Promise.resolve([branch(A, 'alice'), branch(B, 'bob')]),
    sessions: () => Promise.resolve([]),
    analysis: () => Promise.resolve({ checking: false, failing: null, unplanned: null }),
    findings: async () => {
      reads += 1;
      const answer = findings;
      if (gate !== null) await gate;
      return answer;
    },
    dismiss: (id: FindingId) => {
      if (dismissError !== null) return Promise.reject(dismissError);
      findings = findings.filter((f) => f.id !== id);
      return Promise.resolve();
    },
  } as unknown as DaemonClient;

  const open = async (): Promise<void> => {
    fake = fakeVscode();
    fake.folders = [ROOT];
    fake.settings.refreshSeconds = 3_600;
    running = await activate(fake.context, fake.api, {
      connect: () => Promise.resolve(client),
      cli: () => () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
    });
  };
  const conflicts = async (): Promise<string[]> => lines(await fake.tree('interlock.conflicts'));

  beforeEach(() => {
    findings = [];
    gate = null;
    reads = 0;
    dismissError = null;
    running = null;
  });

  afterEach(() => {
    running?.dispose();
  });

  it('reads again after a command that lands while a poll is out, rather than draw the old answer', async () => {
    findings = [finding('f1')];
    await open();
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));

    const background = fake.run('interlock.refresh');
    // The daemon has answered this poll with f1 but not finished; f1 goes now.
    findings = [];
    const asked = fake.run('interlock.refresh');
    gate = null;
    release();
    await Promise.all([background, asked]);

    expect(reads).toBe(3);
    expect((await conflicts())[0]).toMatch(/^No conflicts/u);
  });

  it('draws nothing once closed, even for a poll already out', async () => {
    await open();
    let release!: () => void;
    gate = new Promise((resolve) => (release = resolve));
    findings = [finding('f1')];
    const out = fake.run('interlock.refresh');

    running!.dispose();
    running = null;
    release();
    await out;
    await fake.run('interlock.refresh');

    expect((await conflicts())[0]).toMatch(/^No conflicts/u);
    expect(fake.warnings).toEqual([]);
  });

  it('shows the conflicts on a click of the notification', async () => {
    await open();
    fake.choice = 'Show';
    findings = [finding('f1')];

    await fake.run('interlock.refresh');
    await new Promise((resolve) => setImmediate(resolve));

    expect(fake.warnings).toHaveLength(1);
    expect(fake.executed).toContain('interlock.conflicts.focus');
  });

  it('dismisses only a conflict, and says why one could not be', async () => {
    findings = [finding('f1')];
    await open();
    const [node] = await fake.tree('interlock.conflicts');

    await fake.run('interlock.dismissWrong', undefined);
    expect(findings).toHaveLength(1);

    dismissError = new Error('The daemon refused');
    await fake.run('interlock.dismissWrong', node!.node);
    expect(fake.errors).toEqual(['Interlock: The daemon refused']);

    dismissError = null;
    await fake.run('interlock.dismissWrong', node!.node);
    expect(findings).toEqual([]);
    expect((await conflicts())[0]).toMatch(/^No conflicts/u);
  });
});
