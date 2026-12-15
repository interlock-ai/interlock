import { realpathSync } from 'node:fs';
import type * as VSCode from 'vscode';
import { DEFAULT_DATA_DIR } from '@interlock/shared';
import type { DaemonClient } from '@interlock/cli/client';
import { createCli } from './cli.js';
import type { RunCli } from './cli.js';
import { readSnapshot, within } from './snapshot.js';
import type { Snapshot } from './snapshot.js';
import { oneLine } from './text.js';
import {
  activityBetween,
  activityNode,
  branchNodes,
  conflictNodes,
  lineMarks,
  noticeOf,
  statusOf,
} from './view.js';
import type { Activity, LineMark, Location, Node, Tooltip } from './view.js';

/**
 * The editor side: tree views, a status-bar item, line highlights and
 * notifications, redrawn from each poll of the daemon.
 *
 * The API is passed in rather than imported, because `vscode` is served to
 * CommonJS only (see `main.cjs`), and because a test then drives the whole of
 * this against a real daemon with an editor of its own.
 */

type Api = typeof VSCode;

/** What a test stands in for. Everything defaults to the real thing. */
export interface Dependencies {
  /** Reaches the daemon for a data dir. */
  readonly connect?: (dataDir: string) => Promise<DaemonClient>;
  /** Runs the `interlock` command. */
  readonly cli?: (options: { nodePath: string; dataDir: string }) => RunCli;
}

/** The most entries the Activity view keeps. */
const MAX_ACTIVITY = 100;

export async function activate(
  context: VSCode.ExtensionContext,
  api: Api,
  dependencies: Dependencies = {},
): Promise<VSCode.Disposable> {
  const settings = (): {
    nodePath: string;
    dataDir: string;
    refreshMs: number;
    notifications: boolean;
  } => {
    const config = api.workspace.getConfiguration('interlock');
    const configured = config.get<string>('dataDir', '');
    const fromEnv = process.env.INTERLOCK_DATA_DIR;
    return {
      nodePath: config.get<string>('nodePath', 'node') || 'node',
      dataDir:
        configured !== ''
          ? configured
          : fromEnv !== undefined && fromEnv !== ''
            ? fromEnv
            : DEFAULT_DATA_DIR,
      refreshMs: Math.max(1, config.get<number>('refreshSeconds', 2)) * 1_000,
      notifications: config.get<boolean>('notifications', true),
    };
  };
  const connect =
    dependencies.connect ??
    (async (dataDir: string): Promise<DaemonClient> => {
      const { connectDaemon } = await import('@interlock/cli/client');
      return connectDaemon(dataDir);
    });
  const cli = (): RunCli =>
    (dependencies.cli ?? createCli)({ nodePath: settings().nodePath, dataDir: settings().dataDir });

  const conflicts = new NodeTree(api);
  const branches = new NodeTree(api);
  const activity = new NodeTree(api);
  const conflictView = api.window.createTreeView('interlock.conflicts', {
    treeDataProvider: conflicts,
    showCollapseAll: true,
  });
  const status = api.window.createStatusBarItem(api.StatusBarAlignment.Left, 100);
  const highlight = api.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new api.ThemeColor('diffEditor.removedLineBackground'),
    overviewRulerColor: new api.ThemeColor('editorOverviewRuler.errorForeground'),
    overviewRulerLane: api.OverviewRulerLane.Right,
  });
  const disposables: VSCode.Disposable[] = [
    conflictView,
    api.window.registerTreeDataProvider('interlock.branches', branches),
    api.window.registerTreeDataProvider('interlock.activity', activity),
    status,
    highlight,
  ];

  let latest: Snapshot | null = null;
  let marks = new Map<string, LineMark[]>();
  let feed: Activity[] = [];
  /**
   * Every Finding seen while watching, kept through a stop or an error: a
   * daemon coming back is not news, only a conflict that was not there before.
   * Null until the first answer, whose conflicts are on screen rather than new.
   */
  let seen: Set<string> | null = null;

  const render = (snapshot: Snapshot): void => {
    const previous = latest;
    latest = snapshot;
    void api.commands.executeCommand('setContext', 'interlock.state', snapshot.state);

    const conflictCount =
      snapshot.state === 'watching'
        ? snapshot.findings.filter((f) => f.status === 'open').length
        : 0;
    conflictView.badge =
      conflictCount === 0
        ? undefined
        : { value: conflictCount, tooltip: `${String(conflictCount)} open conflicts` };
    conflicts.set(conflictNodes(snapshot));
    branches.set(branchNodes(snapshot));

    const happened = activityBetween(previous, snapshot);
    if (happened.length > 0) {
      feed = [...happened.reverse(), ...feed].slice(0, MAX_ACTIVITY);
      activity.set(feed.map(activityNode));
    }

    const shown = statusOf(snapshot);
    status.text = shown.text;
    status.tooltip = shown.tooltip;
    status.command = shown.command;
    status.backgroundColor =
      shown.background === undefined ? undefined : new api.ThemeColor(shown.background);
    status.show();

    marks = lineMarks(snapshot);
    decorate(api.window.visibleTextEditors);

    if (snapshot.state === 'watching') {
      const known = seen;
      seen = new Set([...(known ?? []), ...snapshot.findings.map((f) => f.id)]);
      for (const entry of happened) {
        if (known === null || !settings().notifications) break;
        if (entry.found === undefined || known.has(entry.found.id)) continue;
        void api.window
          .showWarningMessage(noticeOf(entry.found, snapshot), 'Show')
          .then((choice) => {
            if (choice === 'Show') void api.commands.executeCommand('interlock.conflicts.focus');
          });
      }
    }
  };

  const decorate = (editors: readonly VSCode.TextEditor[]): void => {
    for (const editor of editors) {
      const path = canonical(editor.document.uri.fsPath);
      const ranges = (marks.get(path) ?? []).map((mark) => {
        const hover = new api.MarkdownString();
        hover.appendText(mark.message);
        return {
          range: new api.Range(mark.startLine - 1, 0, mark.endLine - 1, 0),
          hoverMessage: hover,
        };
      });
      editor.setDecorations(highlight, ranges);
    }
  };

  // One poll at a time: a daemon slow to answer is not asked again until it
  // has. A command that changed something asks for `fresh`, which a poll
  // already in flight cannot give: it read before the change.
  let timer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  const poll = (fresh = false): Promise<void> => {
    if (stopped) return Promise.resolve();
    if (polling !== null) {
      again ||= fresh;
      return polling;
    }
    polling = (async () => {
      clearTimeout(timer);
      try {
        do {
          again = false;
          const folders = (api.workspace.workspaceFolders ?? []).map((f) =>
            canonical(f.uri.fsPath),
          );
          const dataDir = settings().dataDir;
          const snapshot = await readSnapshot(() => connect(dataDir), folders);
          // Disposed while the daemon answered: nothing is left to draw on.
          if (stopped) return;
          render(snapshot);
        } while (again);
      } finally {
        // Cleared in the same step as the last look at `again`: a refresh
        // arriving after it starts a poll of its own rather than joining one
        // that has already decided to stop.
        polling = null;
        if (!stopped) timer = setTimeout(() => void poll(), settings().refreshMs);
      }
    })();
    return polling;
  };
  const refresh = (): Promise<void> => poll(true);

  /** Run the CLI, say how it went, and look again at once. */
  const run = async (title: string, ...steps: (readonly string[])[]): Promise<boolean> => {
    return api.window.withProgress(
      { location: api.ProgressLocation.Notification, title },
      async () => {
        // One program and data dir for every step, even if a setting changes
        // between them: a watch list written to one and a daemon restarted on
        // another would report success and watch nothing.
        const runner = cli();
        for (const args of steps) {
          const result = await runner(args);
          if (result.code !== 0) {
            void api.window.showErrorMessage(
              `Interlock: ${oneLine(result.stderr || result.stdout, 400)}`,
            );
            await refresh();
            return false;
          }
        }
        await refresh();
        return true;
      },
    );
  };

  const dismiss = async (node: Node | undefined, reason: 'wrong' | 'known'): Promise<void> => {
    if (node?.contextValue !== 'finding') return;
    try {
      const client = await connect(settings().dataDir);
      await client.dismiss(node.id, { reason, note: null });
    } catch (error) {
      void api.window.showErrorMessage(
        `Interlock: ${oneLine(error instanceof Error ? error.message : String(error), 400)}`,
      );
    }
    await refresh();
  };

  disposables.push(
    api.commands.registerCommand('interlock.refresh', () => refresh()),
    api.commands.registerCommand('interlock.start', () =>
      run('Starting Interlock…', ['daemon', 'start']),
    ),
    api.commands.registerCommand('interlock.stop', () =>
      run('Stopping Interlock…', ['daemon', 'stop']),
    ),
    api.commands.registerCommand('interlock.watchFolder', async () => {
      const folder = api.workspace.workspaceFolders?.[0];
      if (folder === undefined) {
        void api.window.showInformationMessage('Interlock: open a folder first.');
        return false;
      }
      // The daemon reads its watch list at start, so it is always restarted:
      // the last poll cannot say whether one was started since, and a stop
      // with no daemon running succeeds.
      return run(
        'Watching this folder…',
        ['init', folder.uri.fsPath],
        ['daemon', 'stop'],
        ['daemon', 'start'],
      );
    }),
    api.commands.registerCommand('interlock.open', async (at: Location) => {
      // The path was checked against the worktree by name; a link inside it
      // can still point anywhere, so the check is made again on disk.
      const file = canonical(at.path);
      if (!within(file, canonical(at.root))) {
        void api.window.showErrorMessage(
          'Interlock: that file leads outside the branch’s worktree, so it was not opened.',
        );
        return;
      }
      const line = new api.Position(at.line - 1, 0);
      await api.window.showTextDocument(api.Uri.file(at.path), {
        selection: new api.Range(line, line),
        preview: true,
      });
    }),
    api.commands.registerCommand('interlock.dismissWrong', (node?: Node) => dismiss(node, 'wrong')),
    api.commands.registerCommand('interlock.dismissKnown', (node?: Node) => dismiss(node, 'known')),
    api.window.onDidChangeVisibleTextEditors((editors) => decorate(editors)),
    api.workspace.onDidChangeWorkspaceFolders(() => void refresh()),
    api.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('interlock')) void refresh();
    }),
  );

  const running: VSCode.Disposable = {
    dispose: () => {
      stopped = true;
      clearTimeout(timer);
      for (const disposable of disposables) disposable.dispose();
    },
  };
  context.subscriptions.push(running);
  status.text = statusOf(null).text;
  status.show();
  await poll();
  return running;
}

/** A path as git would name it, so an editor's path and the daemon's compare equal. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** A tree of plain {@link Node}s, replaced whole on every poll. */
class NodeTree implements VSCode.TreeDataProvider<Node> {
  readonly #api: Api;
  readonly #changed: VSCode.EventEmitter<undefined>;
  readonly onDidChangeTreeData: VSCode.Event<undefined>;
  #nodes: readonly Node[] = [];

  constructor(api: Api) {
    this.#api = api;
    this.#changed = new api.EventEmitter<undefined>();
    this.onDidChangeTreeData = this.#changed.event;
  }

  set(nodes: readonly Node[]): void {
    this.#nodes = nodes;
    this.#changed.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    return [...(node === undefined ? this.#nodes : (node.children ?? []))];
  }

  getTreeItem(node: Node): VSCode.TreeItem {
    const { TreeItem, TreeItemCollapsibleState: State, ThemeIcon, ThemeColor } = this.#api;
    const state =
      node.children === undefined || node.children.length === 0
        ? State.None
        : node.expanded === true
          ? State.Expanded
          : State.Collapsed;
    const item = new TreeItem(node.label, state);
    item.id = node.id;
    if (node.description !== undefined) item.description = node.description;
    if (node.tooltip !== undefined) item.tooltip = this.#tooltip(node.tooltip);
    if (node.icon !== undefined) {
      item.iconPath =
        node.icon.color === undefined
          ? new ThemeIcon(node.icon.id)
          : new ThemeIcon(node.icon.id, new ThemeColor(node.icon.color));
    }
    if (node.contextValue !== undefined) item.contextValue = node.contextValue;
    if (node.open !== undefined) {
      item.command = { command: 'interlock.open', title: 'Open', arguments: [node.open] };
    }
    return item;
  }

  /**
   * Built with `appendText` and `appendCodeblock` and never trusted: the text
   * comes from a branch, and as Markdown it could carry a link or a command.
   */
  #tooltip(tooltip: Tooltip): VSCode.MarkdownString {
    const markdown = new this.#api.MarkdownString();
    markdown.appendText(tooltip.text);
    if (tooltip.code !== undefined) markdown.appendCodeblock(tooltip.code);
    return markdown;
  }
}
