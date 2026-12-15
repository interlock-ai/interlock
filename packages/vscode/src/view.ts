import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { BranchRef, BranchRefId, Evidence, Finding } from '@interlock/shared';
import type { Snapshot, Watching } from './snapshot.js';
import {
  KIND_LABELS,
  KIND_SHORT,
  SEVERITY_COLORS,
  SEVERITY_ICONS,
  clock,
  codeText,
  oneLine,
  plural,
} from './text.js';

/**
 * What the sidebar shows, worked out from a snapshot with no editor in sight.
 *
 * Everything here is a plain value, so the whole of what a person sees is
 * tested without an editor; the extension only turns these into tree items,
 * a status-bar item and decorations.
 */

/** A file and a 1-based line in it, on disk. */
export interface Location {
  readonly path: string;
  readonly line: number;
  /** The worktree it is in, which the file must still be inside once links are followed. */
  readonly root: string;
}

/** Hover text: plain words, then optionally a block of code. Never markup. */
export interface Tooltip {
  readonly text: string;
  readonly code?: string;
}

export interface Icon {
  /** A codicon id. */
  readonly id: string;
  /** A theme colour id; the editor's default when absent. */
  readonly color?: string;
}

export interface Node {
  /** Stable across polls, so the tree keeps what was expanded. */
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: Tooltip;
  readonly icon?: Icon;
  /** What the item's context menu offers: `finding` for a Finding. */
  readonly contextValue?: string;
  /** Opened on click. */
  readonly open?: Location;
  readonly children?: readonly Node[];
  readonly expanded?: boolean;
}

const GREEN = 'charts.green';
const YELLOW = 'charts.yellow';
const RED = 'charts.red';
const BLUE = 'charts.blue';
const GREY = 'disabledForeground';

/** At most this many spans per Finding: a conflict across a hundred regions is still one conflict. */
const MAX_SPANS = 10;

// --- Conflicts -------------------------------------------------------------------

/** The Conflicts view. Empty unless the folder is watched, so the editor shows its welcome text. */
export function conflictNodes(snapshot: Snapshot): Node[] {
  if (snapshot.state === 'error') {
    return [
      {
        id: 'error',
        label: 'Interlock answered with an error',
        description: oneLine(snapshot.message),
        tooltip: { text: snapshot.message },
        icon: { id: 'warning', color: YELLOW },
      },
    ];
  }
  if (snapshot.state !== 'watching') return [];

  const names = branchNames(snapshot);
  const nodes: Node[] = [];
  const failing = snapshot.analysis.failing;
  if (failing !== null) {
    nodes.push({
      id: 'analysis-failing',
      label: `Could not check ${plural(failing.pairs, 'pair')} of branches`,
      description: oneLine(failing.reason),
      tooltip: {
        text: `${failing.component} failed ${plural(failing.failures, 'time')} in a row. It tries again at ${clock(new Date(failing.retryAt))}. A pair that could not be checked is not clean.`,
        code: failing.reason,
      },
      icon: { id: 'warning', color: YELLOW },
    });
  }
  const unplanned = snapshot.analysis.unplanned;
  if (unplanned !== null) {
    nodes.push({
      id: 'analysis-unplanned',
      label: `Could not work out what to check for ${plural(unplanned.branches, 'branch', 'branches')}`,
      description: oneLine(unplanned.reason),
      tooltip: {
        text: `Which pairs to merge could not be worked out, so none of them was checked. They are tried again when the ${unplanned.branches === 1 ? 'branch' : 'branches'} next change.`,
        code: unplanned.reason,
      },
      icon: { id: 'warning', color: YELLOW },
    });
  }
  if (snapshot.findings.length === 0) {
    // Clean only once something was judged and nothing is left to judge: an
    // empty list before then is "not looked yet", and beside a failure it is
    // "could not look".
    if (failing !== null || unplanned !== null) return nodes;
    if (snapshot.analysis.checking) {
      nodes.push({
        id: 'checking',
        label: 'Checking branches…',
        description: `${plural(snapshot.branches.length, 'branch', 'branches')} watched`,
        tooltip: {
          text: 'A branch changed, or the daemon has just started: the pairs it affects are being merged and checked.',
        },
        icon: { id: 'sync~spin', color: BLUE },
      });
      return nodes;
    }
    const count = snapshot.branches.length;
    nodes.push({
      id: 'clear',
      label: 'No conflicts',
      description: `${plural(count, 'branch', 'branches')} watched`,
      tooltip: {
        text: 'Every pair of branches that was checked merges cleanly and, where Interlock can tell, still works merged.',
      },
      icon: { id: 'pass-filled', color: GREEN },
    });
    return nodes;
  }
  for (const finding of snapshot.findings) nodes.push(findingNode(finding, names));
  return nodes;
}

function findingNode(finding: Finding, names: Names): Node {
  const a = names.of(finding.attribution.branchA);
  const b = names.of(finding.attribution.branchB);
  const stale = finding.status === 'stale';
  const origin =
    finding.attribution.originBranch === null ? null : names.of(finding.attribution.originBranch);

  const children: Node[] = [
    {
      id: `${finding.id}:kind`,
      label: KIND_LABELS[finding.kind],
      ...(origin === null ? {} : { description: `started by ${origin}'s change` }),
      icon: { id: 'info' },
      ...(finding.attribution.rationale === ''
        ? {}
        : { tooltip: { text: finding.attribution.rationale } }),
    },
  ];
  let spans = 0;
  for (const [index, evidence] of finding.evidence.entries()) {
    if (evidence.type === 'span' && ++spans > MAX_SPANS) continue;
    children.push(evidenceNode(`${finding.id}:${String(index)}`, evidence, names));
  }
  if (spans > MAX_SPANS) {
    children.push({
      id: `${finding.id}:more`,
      label: `${plural(spans - MAX_SPANS, 'more place')} not shown`,
      icon: { id: 'ellipsis' },
    });
  }

  const description = [`${a} ↔ ${b}`, KIND_SHORT[finding.kind]];
  if (stale) description.push('re-checking');
  return {
    id: finding.id,
    label: oneLine(finding.title),
    description: description.join(' · '),
    tooltip: {
      text: [
        `${KIND_LABELS[finding.kind]}, between ${a} and ${b}.`,
        stale
          ? 'One of the branches changed since this was found; it is being checked again.'
          : `Severity ${finding.severity}. Found ${clock(new Date(finding.firstSeenAt))}.`,
        finding.description,
      ]
        .filter((line) => line !== '')
        .join('\n\n'),
    },
    icon: stale
      ? { id: 'history', color: GREY }
      : { id: SEVERITY_ICONS[finding.severity], color: SEVERITY_COLORS[finding.severity] },
    contextValue: 'finding',
    children,
    expanded: true,
  };
}

function evidenceNode(id: string, evidence: Evidence, names: Names): Node {
  switch (evidence.type) {
    case 'span': {
      const branch = names.ref(evidence.branchRefId);
      const empty = evidence.endLine < evidence.startLine;
      const lines =
        evidence.endLine > evidence.startLine
          ? `lines ${String(evidence.startLine)}–${String(evidence.endLine)}`
          : `line ${String(evidence.startLine)}`;
      const open = branch === null ? null : locate(branch, evidence.path, evidence.startLine);
      return {
        id,
        label: `${names.of(evidence.branchRefId)}: ${oneLine(evidence.path, 80)}`,
        description: empty ? `removed at ${lines}` : `${lines} · ${oneLine(evidence.excerpt, 60)}`,
        tooltip: {
          text: `What ${names.of(evidence.branchRefId)} has at ${oneLine(evidence.path, 200)}, ${lines}.`,
          ...(evidence.excerpt === '' ? {} : { code: codeText(evidence.excerpt) }),
        },
        icon: { id: 'git-branch', color: RED },
        ...(open === null ? {} : { open }),
      };
    }
    case 'process-output': {
      const first = evidence.output.split('\n').find((line) => line.trim() !== '') ?? '';
      return {
        id,
        label: `${oneLine(evidence.tool, 40)} says`,
        description: oneLine(first, 100),
        tooltip: {
          text: `Output of ${oneLine(evidence.tool, 200)}, merged:`,
          code: codeText(evidence.output),
        },
        icon: { id: 'terminal' },
      };
    }
    case 'symbol-trail': {
      const steps = evidence.steps.map(
        (step) =>
          `${names.of(step.branchRefId)} ${step.action} ${oneLine(step.symbol, 60)} (${oneLine(step.location.path, 80)}:${String(step.location.line)})`,
      );
      return {
        id,
        label: 'How the two changes meet',
        description: oneLine(steps.join(' → '), 120),
        tooltip: { text: steps.join('\n') },
        icon: { id: 'references' },
      };
    }
    case 'merge-conflict':
      return {
        id,
        label: `git: ${oneLine(evidence.conflictTypes.join(', '), 80)}`,
        description: oneLine(evidence.path, 80),
        tooltip: {
          text: `What git reported merging the two branches, from merge base ${evidence.mergeBaseSha.slice(0, 10)}.`,
        },
        icon: { id: 'git-merge' },
      };
    case 'test':
      return {
        id,
        label: `Test ${evidence.status}: ${oneLine(evidence.testId, 80)}`,
        description: oneLine(evidence.message, 100),
        tooltip: {
          text: 'The test that failed once the branches were merged.',
          code: codeText(evidence.message),
        },
        icon: { id: 'beaker', color: RED },
      };
  }
}

/**
 * Where a span is on disk: the file in that branch's own worktree.
 *
 * Null for a branch checked out nowhere, and for a path that would leave the
 * worktree — the path is the repository's, and a click must never open a
 * file somewhere else on the machine.
 */
export function locate(branch: BranchRef, path: string, line: number): Location | null {
  if (branch.worktreePath === null) return null;
  const full = resolve(branch.worktreePath, path);
  const inside = relative(branch.worktreePath, full);
  // A parent segment, not a name: `..config.ts` is a file in the worktree.
  const leaves = inside === '..' || inside.startsWith(`..${sep}`);
  if (inside === '' || leaves || isAbsolute(inside)) return null;
  return { path: full, line: Math.max(1, line), root: branch.worktreePath };
}

// --- Branches --------------------------------------------------------------------

/** The Branches view: what the watcher sees in each branch. */
export function branchNodes(snapshot: Snapshot): Node[] {
  if (snapshot.state !== 'watching') return [];
  const conflicted = new Set<BranchRefId>();
  for (const finding of snapshot.findings) {
    conflicted.add(finding.attribution.branchA);
    conflicted.add(finding.attribution.branchB);
  }
  const agents = new Map(
    snapshot.sessions.flatMap((s) => (s.branchRefId === null ? [] : [[s.branchRefId, s.kind]])),
  );
  const touched = (branch: BranchRef): string[] =>
    branch.dirty === null
      ? []
      : [
          ...new Set([
            ...branch.dirty.stagedFiles,
            ...branch.dirty.unstagedFiles,
            ...branch.dirty.untrackedFiles,
          ]),
        ].sort();

  const ordered = [...snapshot.branches].sort(
    (x, y) =>
      Number(conflicted.has(y.id)) - Number(conflicted.has(x.id)) ||
      touched(y).length - touched(x).length ||
      x.name.localeCompare(y.name),
  );
  return ordered.map((branch) => {
    const files = touched(branch);
    const inConflict = conflicted.has(branch.id);
    const agent = agents.get(branch.id);
    const state =
      branch.dirty === null
        ? 'its worktree cannot be read'
        : files.length === 0
          ? 'no uncommitted changes'
          : `${plural(files.length, 'file')} changed, not committed`;
    const description = [state];
    if (agent !== undefined) description.push(`${agent} agent`);
    if (inConflict) description.push('in conflict');
    const color = inConflict
      ? RED
      : branch.dirty === null
        ? GREY
        : files.length > 0
          ? YELLOW
          : GREEN;
    return {
      id: `branch:${branch.id}`,
      label: oneLine(branch.name, 80),
      description: description.join(' · '),
      tooltip: {
        text: [
          branch.worktreePath === null
            ? 'Not checked out in any worktree.'
            : `Checked out at ${branch.worktreePath}.`,
          `At commit ${branch.headSha.slice(0, 10)}.`,
          `Last seen changing at ${clock(new Date(branch.updatedAt))}.`,
        ].join('\n'),
      },
      icon: { id: 'git-branch', color },
      children: files.map((file) => {
        const open = locate(branch, file, 1);
        return {
          id: `branch:${branch.id}:${file}`,
          label: oneLine(file, 120),
          description: fileState(branch, file),
          icon: { id: 'file' },
          ...(open === null ? {} : { open }),
        };
      }),
      expanded: files.length > 0,
    };
  });
}

function fileState(branch: BranchRef, file: string): string {
  const dirty = branch.dirty!;
  if (dirty.untrackedFiles.includes(file)) return 'new';
  if (dirty.stagedFiles.includes(file)) return 'staged';
  return 'modified';
}

// --- Status bar ------------------------------------------------------------------

export interface Status {
  readonly text: string;
  readonly tooltip: string;
  /** A theme colour id for the background, or none for the editor's own. */
  readonly background?: string;
  readonly command: string;
}

export function statusOf(snapshot: Snapshot | null): Status {
  const focus = 'interlock.conflicts.focus';
  if (snapshot === null) {
    return { text: '$(sync~spin) Interlock', tooltip: 'Connecting to Interlock…', command: focus };
  }
  switch (snapshot.state) {
    case 'stopped':
      return {
        text: '$(circle-slash) Interlock: off',
        tooltip: 'Interlock is not running, so nothing is being checked. Click to start it.',
        command: 'interlock.start',
      };
    case 'noFolder':
    case 'unwatched':
      return {
        text: '$(eye-closed) Interlock: not watching',
        tooltip: 'Interlock is running, and not watching this folder.',
        command: focus,
      };
    case 'error':
      return {
        text: '$(warning) Interlock: error',
        tooltip: snapshot.message,
        background: 'statusBarItem.warningBackground',
        command: focus,
      };
    case 'watching': {
      const open = snapshot.findings.filter((f) => f.status === 'open').length;
      const stale = snapshot.findings.length - open;
      const branches = plural(snapshot.branches.length, 'branch', 'branches');
      if (open > 0) {
        return {
          text: `$(error) Interlock: ${plural(open, 'conflict')}`,
          tooltip: `${plural(open, 'conflict')} between the ${branches} Interlock is watching. Click to see them.`,
          background: 'statusBarItem.errorBackground',
          command: focus,
        };
      }
      if (stale > 0) {
        return {
          text: '$(sync~spin) Interlock: re-checking',
          tooltip: `A branch changed since its conflict was found; checking it again. Watching ${branches}.`,
          command: focus,
        };
      }
      if (snapshot.analysis.failing !== null || snapshot.analysis.unplanned !== null) {
        return {
          text: '$(warning) Interlock: could not check',
          tooltip: `Some pairs of the ${branches} could not be checked, so they are not known to be clean. Click for why.`,
          background: 'statusBarItem.warningBackground',
          command: focus,
        };
      }
      if (snapshot.analysis.checking) {
        return {
          text: '$(sync~spin) Interlock: checking…',
          tooltip: `Merging and checking the ${branches} Interlock is watching.`,
          command: focus,
        };
      }
      return {
        text: '$(pass-filled) Interlock: no conflicts',
        tooltip: `No conflicts between the ${branches} Interlock is watching.`,
        command: focus,
      };
    }
  }
}

// --- Editor highlights -----------------------------------------------------------

export interface LineMark {
  /** 1-based, inclusive. */
  readonly startLine: number;
  readonly endLine: number;
  readonly message: string;
}

/**
 * The lines to highlight, by absolute path: each branch's half of each open
 * conflict, in that branch's worktree, where the lines are.
 */
export function lineMarks(snapshot: Snapshot): Map<string, LineMark[]> {
  const marks = new Map<string, LineMark[]>();
  if (snapshot.state !== 'watching') return marks;
  const names = branchNames(snapshot);
  for (const finding of snapshot.findings) {
    if (finding.status !== 'open') continue;
    const { branchA, branchB } = finding.attribution;
    for (const evidence of finding.evidence) {
      if (evidence.type !== 'span' || evidence.endLine < evidence.startLine) continue;
      const branch = names.ref(evidence.branchRefId);
      const at = branch === null ? null : locate(branch, evidence.path, evidence.startLine);
      if (at === null) continue;
      const other = names.of(evidence.branchRefId === branchA ? branchB : branchA);
      const list = marks.get(at.path) ?? [];
      list.push({
        startLine: evidence.startLine,
        endLine: evidence.endLine,
        message: `Interlock: conflicts with ${other}. ${oneLine(finding.title)}`,
      });
      marks.set(at.path, list);
    }
  }
  return marks;
}

// --- Activity --------------------------------------------------------------------

export interface Activity {
  readonly id: string;
  readonly at: Date;
  readonly label: string;
  readonly icon: Icon;
  /** Set on a conflict that was just found, which is worth a notification. */
  readonly found?: Finding;
}

/**
 * What changed between two polls, in words, oldest first.
 *
 * The daemon keeps no feed of its own for this; the sidebar notices what moved
 * between two answers, which is enough to show the watcher at work. Something
 * that changed and changed back between two polls is not seen.
 */
export function activityBetween(previous: Snapshot | null, next: Snapshot): Activity[] {
  const at = next.takenAt;
  const entries: Activity[] = [];
  let sequence = 0;
  const add = (label: string, icon: Icon, found?: Finding): void => {
    entries.push({
      id: `${String(at.getTime())}:${String(sequence++)}`,
      at,
      label,
      icon,
      ...(found === undefined ? {} : { found }),
    });
  };

  if (previous?.state !== next.state) {
    const said = STATE_CHANGES[next.state];
    if (said !== null && !(previous === null && next.state !== 'watching')) {
      add(
        next.state === 'watching' ? `${said} ${oneLine(next.repo.rootPath, 100)}` : said,
        next.state === 'watching'
          ? { id: 'eye', color: GREEN }
          : { id: 'circle-slash', color: GREY },
      );
    }
  }
  if (next.state !== 'watching') return entries;
  const before =
    previous?.state === 'watching' && previous.repo.id === next.repo.id ? previous : null;
  if (before === null) {
    for (const finding of next.findings) {
      if (finding.status === 'open') add(foundLabel(finding, next), foundIcon(finding), finding);
    }
    return entries;
  }

  const names = branchNames(next);
  const was = new Map(before.branches.map((b) => [b.id, b]));
  for (const branch of next.branches) {
    const old = was.get(branch.id);
    if (old === undefined) {
      add(`New branch ${oneLine(branch.name, 60)}`, { id: 'git-branch', color: GREEN });
      continue;
    }
    if (old.headSha !== branch.headSha) {
      add(`${oneLine(branch.name, 60)} committed (${branch.headSha.slice(0, 7)})`, {
        id: 'git-commit',
      });
    } else if (old.dirty?.snapshotId !== branch.dirty?.snapshotId) {
      // Unreadable is not clean: whatever was uncommitted may still be there.
      if (branch.dirty === null) {
        add(`${oneLine(branch.name, 60)}: worktree cannot be read`, {
          id: 'question',
          color: GREY,
        });
        continue;
      }
      const files = [
        ...branch.dirty.unstagedFiles,
        ...branch.dirty.stagedFiles,
        ...branch.dirty.untrackedFiles,
      ];
      const label =
        files.length === 0
          ? `${oneLine(branch.name, 60)} has no uncommitted changes now`
          : `${oneLine(branch.name, 60)} edited ${oneLine([...new Set(files)].slice(0, 3).join(', '), 80)}${files.length > 3 ? ' …' : ''}`;
      add(label, { id: 'edit', color: YELLOW });
    }
  }
  const now = new Set(next.branches.map((b) => b.id));
  for (const branch of before.branches) {
    if (!now.has(branch.id))
      add(`Branch ${oneLine(branch.name, 60)} is gone`, { id: 'trash', color: GREY });
  }

  const earlier = new Map(before.findings.map((f) => [f.id, f]));
  for (const finding of next.findings) {
    const old = earlier.get(finding.id);
    if (old === undefined) {
      if (finding.status === 'open') add(foundLabel(finding, next), foundIcon(finding), finding);
      else add(`Re-checking ${oneLine(finding.title, 80)}`, { id: 'history', color: GREY });
    } else if (old.status === 'open' && finding.status === 'stale') {
      add(`A branch moved: re-checking ${oneLine(finding.title, 80)}`, {
        id: 'history',
        color: GREY,
      });
    } else if (old.status === 'stale' && finding.status === 'open') {
      add(`Still conflicting: ${oneLine(finding.title, 80)}`, foundIcon(finding));
    }
  }
  const current = new Set(next.findings.map((f) => f.id));
  for (const finding of before.findings) {
    if (current.has(finding.id)) continue;
    const pair = `${names.of(finding.attribution.branchA)} ↔ ${names.of(finding.attribution.branchB)}`;
    add(`Conflict gone: ${oneLine(finding.title, 80)} (${pair})`, {
      id: 'pass-filled',
      color: GREEN,
    });
  }
  return entries;
}

const STATE_CHANGES: Readonly<Record<Snapshot['state'], string | null>> = {
  watching: 'Watching',
  stopped: 'Interlock stopped',
  unwatched: 'Interlock is not watching this folder',
  noFolder: null,
  error: 'Interlock answered with an error',
};

function foundLabel(finding: Finding, snapshot: Watching): string {
  const names = branchNames(snapshot);
  const pair = `${names.of(finding.attribution.branchA)} ↔ ${names.of(finding.attribution.branchB)}`;
  return `Conflict found: ${oneLine(finding.title, 80)} (${pair})`;
}

function foundIcon(finding: Finding): Icon {
  return { id: SEVERITY_ICONS[finding.severity], color: SEVERITY_COLORS[finding.severity] };
}

/** One activity entry as a node. */
export function activityNode(entry: Activity): Node {
  return {
    id: `activity:${entry.id}`,
    label: entry.label,
    description: clock(entry.at),
    icon: entry.icon,
  };
}

/** The notification a newly found conflict raises. */
export function noticeOf(finding: Finding, snapshot: Watching): string {
  const names = branchNames(snapshot);
  return `Interlock: ${names.of(finding.attribution.branchA)} and ${names.of(finding.attribution.branchB)} conflict. ${oneLine(finding.title, 100)}`;
}

// --- Branch names ----------------------------------------------------------------

interface Names {
  of(id: BranchRefId): string;
  ref(id: BranchRefId): BranchRef | null;
}

/** A Finding names branches by id; a branch gone since is shown as such rather than as an id. */
function branchNames(snapshot: Watching): Names {
  const byId = new Map(snapshot.branches.map((b) => [b.id, b]));
  return {
    of: (id) => {
      const branch = byId.get(id);
      return branch === undefined ? 'a branch since removed' : oneLine(branch.name, 60);
    },
    ref: (id) => byId.get(id) ?? null,
  };
}
