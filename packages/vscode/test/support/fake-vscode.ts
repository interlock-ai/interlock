import type * as VSCode from 'vscode';

/**
 * The slice of the `vscode` API the extension uses, recording what it is asked
 * to show.
 *
 * Faked rather than run: the editor host needs a display and a download this
 * suite has neither of, and every decision worth asserting — what a tree
 * holds, what the status bar says, which lines are highlighted — is made in
 * the extension, on top of a real daemon. The fake only keeps what it is
 * given, so an assertion reads what a person would see.
 */

type Listener<T> = (value: T) => unknown;

class EventEmitter<T> {
  readonly #listeners = new Set<Listener<T>>();
  readonly event = (listener: Listener<T>): VSCode.Disposable => {
    this.#listeners.add(listener);
    return { dispose: () => this.#listeners.delete(listener) };
  };
  fire(value: T): void {
    for (const listener of this.#listeners) listener(value);
  }
  dispose(): void {
    this.#listeners.clear();
  }
}

class ThemeColor {
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
}

class ThemeIcon {
  readonly id: string;
  readonly color: ThemeColor | undefined;
  constructor(id: string, color?: ThemeColor) {
    this.id = id;
    this.color = color;
  }
}

class MarkdownString {
  value = '';
  isTrusted = false;
  appendText(text: string): this {
    this.value += text;
    return this;
  }
  appendCodeblock(code: string): this {
    this.value += `\n\`\`\`\n${code}\n\`\`\`\n`;
    return this;
  }
}

class Position {
  readonly line: number;
  readonly character: number;
  constructor(line: number, character: number) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(a: Position | number, b: Position | number, c?: number, d?: number) {
    this.start = typeof a === 'number' ? new Position(a, b as number) : a;
    this.end = typeof a === 'number' ? new Position(c!, d!) : (b as Position);
  }
}

class TreeItem {
  id?: string;
  description?: string;
  tooltip?: MarkdownString;
  iconPath?: ThemeIcon;
  contextValue?: string;
  command?: VSCode.Command;
  readonly label: string;
  readonly collapsibleState: number;
  constructor(label: string, collapsibleState: number) {
    this.label = label;
    this.collapsibleState = collapsibleState;
  }
}

/** A tree as the editor would draw it, every level expanded. */
export interface DrawnItem {
  readonly label: string;
  readonly description: string | undefined;
  readonly icon: string | undefined;
  readonly color: string | undefined;
  readonly tooltip: string | undefined;
  readonly command: VSCode.Command | undefined;
  readonly contextValue: string | undefined;
  readonly node: unknown;
  readonly children: DrawnItem[];
}

export interface FakeEditor {
  readonly document: { readonly uri: { readonly fsPath: string } };
  /** What is highlighted, as 1-based line ranges with their hover text. */
  readonly highlighted: { start: number; end: number; hover: string }[];
  setDecorations(type: unknown, options: { range: Range; hoverMessage: MarkdownString }[]): void;
}

export interface Fake {
  readonly api: typeof VSCode;
  readonly context: VSCode.ExtensionContext;
  /** Every tree, drawn. */
  tree(id: string): Promise<DrawnItem[]>;
  readonly status: {
    text: string;
    tooltip: string;
    command: string;
    background: string | undefined;
  };
  readonly badge: () => { value: number; tooltip: string } | undefined;
  readonly contexts: Map<string, unknown>;
  readonly warnings: string[];
  /** What the person picks on the next warning, as if they clicked it. */
  choice: string | undefined;
  /** Every command run other than `setContext`, in order. */
  readonly executed: string[];
  readonly errors: string[];
  readonly opened: { path: string; line: number }[];
  readonly settings: Record<string, unknown>;
  folders: string[];
  editors: FakeEditor[];
  /** Run a registered command as the editor would. */
  run(command: string, ...args: unknown[]): Promise<unknown>;
  editor(path: string): FakeEditor;
}

export function fakeVscode(): Fake {
  const providers = new Map<string, VSCode.TreeDataProvider<unknown>>();
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const visibleEditors = new EventEmitter<readonly FakeEditor[]>();
  const statusItem = {
    text: '',
    tooltip: '',
    command: '',
    backgroundColor: undefined as ThemeColor | undefined,
    show: () => undefined,
    dispose: () => undefined,
  };
  let treeView: { badge: { value: number; tooltip: string } | undefined } = { badge: undefined };

  const fake: Fake = {
    folders: [],
    editors: [],
    settings: {},
    contexts: new Map(),
    warnings: [],
    choice: undefined,
    executed: [],
    errors: [],
    opened: [],
    get status() {
      return {
        text: statusItem.text,
        tooltip: statusItem.tooltip,
        command: statusItem.command,
        background: statusItem.backgroundColor?.id,
      };
    },
    badge: () => treeView.badge,
    async tree(id) {
      const provider = providers.get(id)!;
      const draw = async (element?: unknown): Promise<DrawnItem[]> => {
        const children = (await provider.getChildren(element)) ?? [];
        return Promise.all(
          children.map(async (child) => {
            const item = (await provider.getTreeItem(child)) as unknown as TreeItem;
            return {
              label: item.label,
              description: item.description,
              icon: item.iconPath?.id,
              color: item.iconPath?.color?.id,
              tooltip: item.tooltip?.value,
              command: item.command,
              contextValue: item.contextValue,
              node: child,
              children: item.collapsibleState === 0 ? [] : await draw(child),
            };
          }),
        );
      };
      return draw();
    },
    run(command, ...args) {
      return Promise.resolve(commands.get(command)!(...args));
    },
    editor(path) {
      const editor: FakeEditor = {
        document: { uri: { fsPath: path } },
        highlighted: [],
        setDecorations(_type, options) {
          editor.highlighted.length = 0;
          for (const option of options) {
            editor.highlighted.push({
              start: option.range.start.line + 1,
              end: option.range.end.line + 1,
              hover: option.hoverMessage.value,
            });
          }
        },
      };
      return editor;
    },
    context: { subscriptions: [] } as unknown as VSCode.ExtensionContext,
    api: undefined as unknown as typeof VSCode,
  };

  const disposable = { dispose: () => undefined };
  const api = {
    EventEmitter,
    ThemeColor,
    ThemeIcon,
    MarkdownString,
    Position,
    Range,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    OverviewRulerLane: { Right: 4 },
    ProgressLocation: { Notification: 15 },
    Uri: { file: (path: string) => ({ fsPath: path }) },
    window: {
      createTreeView: (
        id: string,
        options: { treeDataProvider: VSCode.TreeDataProvider<unknown> },
      ) => {
        providers.set(id, options.treeDataProvider);
        treeView = { badge: undefined };
        return Object.assign(treeView, disposable);
      },
      registerTreeDataProvider: (id: string, provider: VSCode.TreeDataProvider<unknown>) => {
        providers.set(id, provider);
        return disposable;
      },
      createStatusBarItem: () => statusItem,
      createTextEditorDecorationType: () => disposable,
      get visibleTextEditors() {
        return fake.editors;
      },
      onDidChangeVisibleTextEditors: visibleEditors.event,
      showWarningMessage: (message: string) => {
        fake.warnings.push(message);
        return Promise.resolve(fake.choice);
      },
      showErrorMessage: (message: string) => {
        fake.errors.push(message);
        return Promise.resolve(undefined);
      },
      showInformationMessage: (message: string) => {
        fake.warnings.push(message);
        return Promise.resolve(undefined);
      },
      withProgress: (_options: unknown, task: () => Promise<unknown>) => task(),
      showTextDocument: (uri: { fsPath: string }, options: { selection: Range }) => {
        fake.opened.push({ path: uri.fsPath, line: options.selection.start.line + 1 });
        return Promise.resolve(undefined);
      },
    },
    workspace: {
      getConfiguration: () => ({
        get: <T>(key: string, fallback: T): T =>
          key in fake.settings ? (fake.settings[key] as T) : fallback,
      }),
      get workspaceFolders() {
        return fake.folders.map((path) => ({ uri: { fsPath: path } }));
      },
      onDidChangeWorkspaceFolders: () => disposable,
      onDidChangeConfiguration: () => disposable,
    },
    commands: {
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        commands.set(id, handler);
        return disposable;
      },
      executeCommand: (id: string, ...args: unknown[]) => {
        if (id === 'setContext') fake.contexts.set(args[0] as string, args[1]);
        else fake.executed.push(id);
        return Promise.resolve(commands.get(id)?.(...args));
      },
    },
  };
  return Object.assign(fake, { api: api as unknown as typeof VSCode });
}

/** A drawn tree, flattened to its labels with descriptions, for an assertion that reads like the screen. */
export function lines(items: readonly DrawnItem[], depth = 0): string[] {
  return items.flatMap((item) => [
    `${'  '.repeat(depth)}${item.label}${item.description === undefined ? '' : ` — ${item.description}`}`,
    ...lines(item.children, depth + 1),
  ]);
}
