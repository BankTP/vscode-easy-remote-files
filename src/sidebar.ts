import * as vscode from 'vscode';
import { getSharedServers, PROJECT_FILE, readProject, SECTION, type Host } from './config.ts';
import type { RemoteExplorer } from './explorer.ts';
import type { TransferHistory, TransferRecord } from './history.ts';
import type { OnSaveRules } from './onSave.ts';
import { listTargets, serverAddress, type TargetNode } from './targets.ts';
import type { Selection } from './selection.ts';
import { page } from './webview.ts';

/**
 * Names the item a sidebar command was used on. VS Code passes the same object to
 * commands in the right-click menu, whose `when` clauses can test its fields.
 */
export interface ItemRef {
  webviewSection: 'folder' | 'target' | 'group' | 'server' | 'remoteRoot' | 'remoteFolder' | 'remoteFile' | 'none';
  /** Workspace folder the item belongs to. */
  folder?: string;
  /** Name of a target, or id of a server. */
  id?: string;
  isDefault?: boolean;
}

interface Action {
  command: string;
  title: string;
  icon: string;
}

/** One line of a list. Lines with children can be opened and closed. */
export interface Row {
  /** Unique in its tab. */
  key: string;
  label: string;
  note?: string;
  tooltip?: string;
  icon?: string;
  tone?: 'good' | 'bad' | 'warn';
  item?: ItemRef;
  /** Runs on a click. */
  click?: string;
  /** Passed to `click` instead of the item, for lines without a menu. */
  argument?: ItemRef;
  /** File opened on a click. */
  file?: string;
  /** Buttons at the end of the line. */
  actions?: Action[];
  children?: Row[];
  /** Open until the user closes it. */
  open?: boolean;
  /** Set for lines that `click` opens and closes, because their children are read on demand. */
  expanded?: boolean;
}

interface Tab {
  rows: Row[];
  /** Indents by level, without a limit. */
  tree?: boolean;
  /** Shown instead of an empty list. */
  empty: { text: string; action?: { command: string; title: string } };
}

type Message =
  | { type: 'ready' }
  | { type: 'tab'; tab: string }
  | { type: 'run'; command: string; item?: ItemRef }
  | { type: 'open'; file: string };

const VIEW = `${SECTION}.sidebar`;

/** The sidebar: targets, servers, files on the servers and transfers as tabs. */
export class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private readonly extension: vscode.Uri;
  private readonly onSave: OnSaveRules;
  private readonly history: TransferHistory;
  private readonly explorer: RemoteExplorer;
  private readonly disposables: vscode.Disposable[];
  private view: vscode.WebviewView | undefined;
  private ready = false;
  /** Counts updates, so that a slow one never overwrites a newer one. */
  private latest = 0;
  /** Tab and line to show, once the page is ready. */
  private wanted: { tab: string; key?: string } | undefined;

  constructor(extension: vscode.Uri, onSave: OnSaveRules, history: TransferHistory, explorer: RemoteExplorer) {
    this.extension = extension;
    this.onSave = onSave;
    this.history = history;
    this.explorer = explorer;
    this.disposables = [
      vscode.window.registerWebviewViewProvider(VIEW, this, { webviewOptions: { retainContextWhenHidden: true } }),
      // Also fires after every change of the servers and targets.
      onSave.onDidChange(() => this.update()),
      history.onDidChange(() => this.update()),
      explorer.onDidChange(() => this.update()),
    ];
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    view.onDidDispose(() => (this.view = undefined));
    view.webview.options = { enableScripts: true, localResourceRoots: ['media', 'dist'].map((dir) => vscode.Uri.joinPath(this.extension, dir)) };
    view.webview.onDidReceiveMessage((message: Message) => this.receive(message));
    view.webview.html = page(view.webview, this.extension, { styles: ['dist/codicon.css', 'media/sidebar.css'], script: 'media/sidebar.js' }, `
<div role="tablist">
  <button type="button" role="tab" data-tab="targets">Target</button>
  <button type="button" role="tab" data-tab="servers">Servers</button>
  <button type="button" role="tab" data-tab="files">Files</button>
  <button type="button" role="tab" data-tab="transfers">Transfers</button>
</div>
<div id="content" role="tabpanel"></div>`);
  }

  /** Brings a tab to the front, and a line of it into view. */
  async show(tab: string, key?: string): Promise<void> {
    this.wanted = { tab, key };
    await vscode.commands.executeCommand(`${VIEW}.focus`);
    await this.update();
  }

  private receive(message: Message): Thenable<unknown> {
    switch (message.type) {
      case 'ready':
        this.ready = true;
        return this.update();
      case 'tab':
        // Selects the buttons in the title bar.
        return vscode.commands.executeCommand('setContext', `${SECTION}.tab`, message.tab);
      case 'run':
        return vscode.commands.executeCommand(`${SECTION}.${message.command}`, message.item);
      case 'open':
        return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(message.file));
    }
  }

  private async update(): Promise<void> {
    if (!this.view) return;
    const run = ++this.latest;
    const tabs = { targets: await targetsTab(this.onSave), servers: await serversTab(), files: await filesTab(this.explorer), transfers: transfersTab(this.history) };
    if (run !== this.latest || !this.view) return;
    void this.view.webview.postMessage({ type: 'tabs', tabs, show: this.wanted });
    // Messages sent before the page is ready are lost.
    if (this.ready) this.wanted = undefined;
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

const problem = (key: string, error: unknown): Row => ({ key, label: (error as Error).message, tooltip: (error as Error).message, icon: 'warning', tone: 'warn' });

async function targetsTab(onSave: OnSaveRules): Promise<Tab> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const lists = await Promise.all(folders.map(async (folder) => {
    const uri = folder.uri.toString();
    const rows = await listTargets(folder).then((targets) => targets.map((node) => targetRow(node, onSave.selection(folder, node.target.name))), (e) => [problem(`error ${uri}`, e)]);
    return { folder, uri, rows };
  }));
  return {
    rows: folders.length === 1
      ? lists[0].rows
      : lists.map(({ folder, uri, rows }) => ({
        key: uri,
        label: folder.name,
        note: rows.length ? undefined : 'no targets',
        icon: 'root-folder',
        item: { webviewSection: 'folder', folder: uri },
        actions: [{ command: 'addTarget', title: 'Add Target…', icon: 'add' }],
        children: rows,
        open: true,
      })),
    empty: folders.length
      ? { text: 'Choose a server and folder for this project.', action: { command: 'addTarget', title: 'Add Target' } }
      : { text: 'Open a folder to choose where it is uploaded.' },
  };
}

function targetRow({ folder, target, server, isDefault }: TargetNode, { mode, on }: Selection): Row {
  const uri = folder.uri.toString();
  const uploads = { off: '', selected: on.length ? `↑ ${on.length} selected` : '', all: '↑ all files' }[mode];
  return {
    key: `${uri} ${target.name}`,
    label: target.name,
    note: [isDefault ? 'default' : '', uploads, server?.name ?? 'server not found', target.remoteRoot].filter(Boolean).join(' · '),
    tooltip: [target.name, server ? `${server.name}: ${serverAddress(server)}` : 'Its server was deleted. Choose another one.', `Server root: ${target.remoteRoot}`, `Upload on save: ${{ off: 'off', selected: 'selected files', all: 'all mapped files' }[mode]}`].join('\n'),
    icon: server ? 'target' : 'warning',
    tone: server ? (isDefault ? 'good' : undefined) : 'warn',
    item: { webviewSection: 'target', folder: uri, id: target.name, isDefault },
    click: 'editTarget',
    actions: [{ command: 'editTarget', title: 'Edit Target…', icon: 'edit' }],
  };
}

async function serversTab(): Promise<Tab> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const own = await Promise.all(folders.map(async (folder) => {
    const label = folders.length > 1 ? `Only in ${folder.name}` : 'Only in This Project';
    try {
      const { servers } = await readProject(folder);
      return serverGroup(label, servers.map((s) => ({ ...s, folder })), folder);
    } catch (e) {
      const group = serverGroup(label, [], folder);
      return { ...group, note: undefined, children: [problem(`error ${group.key}`, e)] };
    }
  }));
  const groups = [serverGroup('All Projects', getSharedServers()), ...own];
  return {
    rows: groups.some((g) => g.children?.length) ? groups : [],
    empty: { text: 'No server yet. A server added here can be used by every project.', action: { command: 'addServer', title: 'Add Server' } },
  };
}

async function filesTab(explorer: RemoteExplorer): Promise<Tab> {
  return {
    rows: await explorer.rows(),
    tree: true,
    empty: { text: 'Add a server to see its files here.', action: { command: 'addServer', title: 'Add Server' } },
  };
}

function serverGroup(label: string, servers: Host[], folder?: vscode.WorkspaceFolder): Row {
  const uri = folder?.uri.toString();
  return {
    key: `group ${uri ?? ''}`,
    label,
    note: servers.length ? undefined : 'no servers',
    tooltip: folder ? `Saved in ${folder.name}/${PROJECT_FILE}` : 'Saved in your VS Code user settings',
    icon: folder ? 'root-folder' : 'globe',
    item: { webviewSection: 'group', folder: uri },
    actions: [{ command: 'addServer', title: 'Add Server…', icon: 'add' }],
    children: servers.map(serverRow),
    open: true,
  };
}

function serverRow(server: Host): Row {
  const uri = server.folder?.uri.toString();
  return {
    key: `${uri ?? ''} ${server.id}`,
    label: server.name,
    note: serverAddress(server),
    tooltip: `${server.name}\n${serverAddress(server)}\n${server.folder ? `Only in ${server.folder.name}` : 'Available in all projects'}`,
    icon: 'server',
    item: { webviewSection: 'server', folder: uri, id: server.id },
    click: 'editServer',
    actions: [
      ...(vscode.workspace.workspaceFolders?.length ? [{ command: 'useServer', title: 'Use in This Project…', icon: 'target' }] : []),
      { command: 'testConnection', title: 'Test Connection…', icon: 'debug-disconnect' },
      { command: 'editServer', title: 'Edit Server…', icon: 'edit' },
    ],
  };
}

function transfersTab(history: TransferHistory): Tab {
  return {
    rows: history.records.map(transferRow),
    empty: { text: 'Uploads and downloads from this window are listed here.', action: { command: 'showLog', title: 'Open Full Log' } },
  };
}

function transferRow(record: TransferRecord): Row {
  const looks = {
    running: { icon: 'loading codicon-modifier-spin' },
    succeeded: { icon: record.direction === 'upload' ? 'cloud-upload' : 'cloud-download', tone: 'good' },
    failed: { icon: 'error', tone: 'bad' },
    cancelled: { icon: 'circle-slash' },
  } as const;
  const key = `transfer ${record.id}`;
  const files = record.files.map((file, i): Row => ({
    key: `${key} ${i}`,
    label: file.label,
    note: file.error ?? file.detail,
    tooltip: [file.detail, file.error].filter(Boolean).join('\n'),
    ...(file.error ? { icon: 'error', tone: 'bad' } : { icon: 'check' }),
    file: file.local,
  }));
  if (record.hidden) files.push({ key: `${key} more`, label: `… and ${record.hidden} more, see the full log`, click: 'showLog' });
  return {
    key,
    label: record.title,
    note: [record.summary, record.startedAt.toLocaleTimeString()].filter(Boolean).join(' · '),
    tooltip: `${record.title}\n${record.startedAt.toLocaleString()}\n${record.summary || 'Running…'}`,
    ...looks[record.status],
    children: record.status === 'running' || !files.length ? undefined : files,
    open: record.status === 'failed',
  };
}
