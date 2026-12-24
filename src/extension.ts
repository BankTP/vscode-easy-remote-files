import * as vscode from 'vscode';
import { currentFolder, deleteHost, deleteTarget, duplicateHost, duplicateTarget, listHosts, migrateSettings, readProject, saveProject, SecretStore, SECTION, settings, type Host } from './config.ts';
import { CancelledError, type Session } from './connection.ts';
import { Connector } from './connector.ts';
import { TransferHistory, type TransferRecord } from './history.ts';
import { excludeFilter, PathMapper } from './mapping.ts';
import { ConfigPanel, type Focus } from './panel.ts';
import { Sidebar, type ItemRef } from './sidebar.ts';
import { DefaultTargetItem } from './statusBar.ts';
import { defaultTarget, listTargets, ProjectState, serverAddress, type TargetNode } from './targets.ts';
import { download, formatBytes, planDownload, planUpload, upload, type Plan, type Result } from './transfer.ts';

type Direction = 'upload' | 'download';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Easy Remote Files', { log: true });
  try {
    await migrateSettings();
  } catch (e) {
    log.error(`Could not move the settings from the old name: ${(e as Error).message}`);
  }
  const secrets = new SecretStore(context.secrets);
  const connector = new Connector(context, log);
  const configure = (focus: Focus) => ConfigPanel.show(context, connector, secrets, focus);
  // Sidebar commands name their item; from the command palette they ask for one.
  const chooseServer = async (item: ItemRef | undefined, placeHolder: string) => {
    if (!item?.id) return pickServer(placeHolder, await listHosts(currentFolder()));
    return found((await listHosts(folderOf(item))).find((s) => s.id === item.id));
  };
  const chooseTarget = async (item: ItemRef | undefined, placeHolder: string) => {
    const targets = await listTargets(folderOf(item) ?? openFolder());
    return item?.id ? found(targets.find((t) => t.target.name === item.id)) : pickTarget(placeHolder, targets);
  };
  const state = new ProjectState();
  const history = new TransferHistory();
  const transfers = new Transfers(connector, secrets, history, configure);

  const command = (name: string, run: (...args: any[]) => unknown) =>
    vscode.commands.registerCommand(`${SECTION}.${name}`, async (...args) => {
      try {
        await run(...args);
      } catch (e) {
        if (e instanceof CancelledError) return;
        log.error((e as Error).message);
        void vscode.window.showErrorMessage(`Easy Remote Files: ${(e as Error).message}`);
      }
    });
  context.subscriptions.push(
    log,
    history,
    state,
    new DefaultTargetItem(state),
    new Sidebar(context.extensionUri, state, history),
    command('configure', () => configure({})),
    command('showLog', () => log.show(true)),
    command('clearTransfers', () => history.clear()),

    command('addServer', (item?: ItemRef) => {
      const folder = folderOf(item);
      configure({ page: 'servers', serverId: '', folder, scope: folder ? 'project' : 'shared' });
    }),
    command('editServer', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Edit…');
      if (server) configure({ page: 'servers', serverId: server.id, folder: server.folder });
    }),
    command('testConnection', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Test the connection to…');
      if (server) configure({ page: 'servers', serverId: server.id, folder: server.folder, test: true });
    }),
    command('duplicateServer', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Duplicate…');
      const copy = server && (await duplicateHost(server, currentFolder(), secrets));
      if (copy) configure({ page: 'servers', serverId: copy.id, folder: copy.folder, rename: true });
    }),
    command('deleteServer', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Delete…');
      if (server && (await deleteHost(server, secrets, currentFolder()))) await ConfigPanel.refresh();
    }),
    command('useServer', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Use in this project…');
      if (server) configure({ page: 'project', targetName: '', targetServer: server.id, folder: server.folder ?? openFolder() });
    }),

    command('addTarget', (item?: ItemRef) => configure({ page: 'project', targetName: '', folder: folderOf(item) ?? openFolder() })),
    command('editTarget', async (item?: ItemRef) => {
      const node = await chooseTarget(item, 'Edit…');
      if (node) configure({ page: 'project', targetName: node.target.name, folder: node.folder });
    }),
    command('setDefaultTarget', async (item?: ItemRef) => {
      const node = await chooseTarget(item, 'Use as the default target…');
      if (!node) return;
      await saveProject(node.folder, { ...(await readProject(node.folder)), defaultTarget: node.target.name });
      await ConfigPanel.refresh();
    }),
    command('duplicateTarget', async (item?: ItemRef) => {
      const node = await chooseTarget(item, 'Duplicate…');
      if (node) configure({ page: 'project', targetName: await duplicateTarget(node.folder, node.target.name), folder: node.folder, rename: true });
    }),
    command('deleteTarget', async (item?: ItemRef) => {
      const node = await chooseTarget(item, 'Delete…');
      if (node && (await deleteTarget(node.folder, node.target.name))) await ConfigPanel.refresh();
    }),

    command('upload', (uri?: vscode.Uri, all?: vscode.Uri[]) => transfers.start('upload', false, uri, all)),
    command('uploadTo', (uri?: vscode.Uri, all?: vscode.Uri[]) => transfers.start('upload', true, uri, all)),
    command('download', (uri?: vscode.Uri, all?: vscode.Uri[]) => transfers.start('download', false, uri, all)),
    command('downloadFrom', (uri?: vscode.Uri, all?: vscode.Uri[]) => transfers.start('download', true, uri, all)),
  );
}

function folderOf(item: ItemRef | undefined): vscode.WorkspaceFolder | undefined {
  return item?.folder ? found(vscode.workspace.workspaceFolders?.find((f) => f.uri.toString() === item.folder)) : undefined;
}

function found<T>(item: T | undefined): T {
  if (!item) throw new Error('This item no longer exists');
  return item;
}

function openFolder(): vscode.WorkspaceFolder {
  const folder = currentFolder();
  if (!folder) throw new Error('Open a folder first');
  return folder;
}

async function pickServer(placeHolder: string, servers: Host[]): Promise<Host | undefined> {
  if (!servers.length) {
    const choice = await vscode.window.showInformationMessage('No server is configured yet.', 'Add Server…');
    if (choice) await vscode.commands.executeCommand(`${SECTION}.addServer`);
    return undefined;
  }
  const items = servers.map((server) => ({
    label: `$(server) ${server.name}`,
    description: `${serverAddress(server)} · ${server.folder ? 'only in this project' : 'all projects'}`,
    server,
  }));
  return (await vscode.window.showQuickPick(items, { placeHolder, matchOnDescription: true }))?.server;
}

async function pickTarget(placeHolder: string, targets: TargetNode[]): Promise<TargetNode | undefined> {
  if (!targets.length) {
    const choice = await vscode.window.showInformationMessage('This project has no target yet. A target says which server and folder the project goes to.', 'Add Target…');
    if (choice) await vscode.commands.executeCommand(`${SECTION}.addTarget`);
    return undefined;
  }
  const items = targets.map((node) => ({
    label: `$(target) ${node.target.name}`,
    description: node.isDefault ? 'default' : '',
    detail: `${node.server ? `${node.server.name} (${serverAddress(node.server)})` : 'server not found'} · ${node.target.remoteRoot}`,
    node,
  }));
  return (await vscode.window.showQuickPick(items, { placeHolder, matchOnDetail: true }))?.node;
}

class Transfers {
  private readonly connector: Connector;
  private readonly secrets: SecretStore;
  private readonly history: TransferHistory;
  private readonly configure: (focus: Focus) => void;

  constructor(connector: Connector, secrets: SecretStore, history: TransferHistory, configure: (focus: Focus) => void) {
    this.connector = connector;
    this.secrets = secrets;
    this.history = history;
    this.configure = configure;
  }

  async start(direction: Direction, choose: boolean, uri?: vscode.Uri, all?: vscode.Uri[]): Promise<void> {
    // The editor menus pass other values as a second argument, so only a list of URIs counts.
    const several = Array.isArray(all) && all.length > 0 && all.every((u) => u instanceof vscode.Uri);
    const active = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri;
    const uris = several ? all : active ? [active] : [];
    if (!uris.length) throw new Error('Select a file or folder first');

    const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
    if (!folder || uris.some((u) => u.scheme !== 'file' || vscode.workspace.getWorkspaceFolder(u) !== folder)) {
      throw new Error('Files must be on disk and belong to one workspace folder');
    }
    const targets = await listTargets(folder);
    const preset = defaultTarget(targets);
    const node = !choose && preset ? preset : await pickTarget(direction === 'upload' ? 'Upload to…' : 'Download from…', targets);
    if (!node) return;
    if (!node.server) {
      const choice = await vscode.window.showWarningMessage(`The server of "${node.target.name}" was deleted. Choose another one.`, 'Configure…');
      if (choice) this.configure({ page: 'project', targetName: node.target.name, folder });
      return;
    }
    const mapper = new PathMapper(folder.uri.fsPath, node.target);
    const { exclude } = await readProject(folder);
    await this.run(direction, node, node.server, uris.map((u) => u.fsPath), mapper, excludeFilter(exclude));
  }

  private async run(direction: Direction, node: TargetNode, server: Host, paths: string[], mapper: PathMapper, excluded: (p: string) => boolean): Promise<void> {
    const { log } = this.connector;
    const showLog = settings().get<string>('showLog', 'always');
    const title = direction === 'upload' ? `Upload to ${node.target.name}` : `Download from ${node.target.name}`;
    if (showLog === 'always') log.show(true);
    log.info(`── ${title}: started`);

    const started = Date.now();
    const record = this.history.start(title, direction);
    let session: Session | undefined;
    try {
      if (direction === 'upload') await saveOpenFiles(paths);
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (progress, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => {
            abort.abort();
            session?.close();
          });
          progress.report({ message: 'connecting…' });
          session = await this.connector.open(server, await this.secrets.get(server));
          if (abort.signal.aborted) throw new CancelledError();
          const { fs } = session;
          progress.report({ message: 'listing files…' });
          const plan = direction === 'upload'
            ? await planUpload(paths, mapper, excluded, abort.signal)
            : await planDownload(paths, mapper, excluded, fs, abort.signal);
          if (abort.signal.aborted) throw new CancelledError();
          for (const { path, reason } of plan.skipped) log.info(`Skipped ${path} (${reason})`);
          if (direction === 'download') {
            protectUnsaved(plan);
            await confirmOverwrite(plan, node.target.name);
          }
          for (const { path, reason } of plan.failed) record.problem(path, reason);

          let reported = 0;
          const result = await (direction === 'upload' ? upload : download)(plan, fs, {
            log,
            signal: abort.signal,
            onFile: (job, error) => record.file(job, error),
            onProgress: (done, total, job) => {
              progress.report({
                message: `${done + 1}/${total} ${vscode.workspace.asRelativePath(job.local)}`,
                increment: ((done - reported) / total) * 100,
              });
              reported = done;
            },
          });
          return { plan, result };
        },
      );
      this.report(title, record, outcome.plan, outcome.result, Date.now() - started, showLog);
    } catch (e) {
      if (e instanceof CancelledError) {
        record.finish('cancelled', 'cancelled');
        log.warn(`── ${title}: cancelled`);
        return;
      }
      record.problem(server.name, (e as Error).message);
      record.finish('failed', 'failed');
      log.error(`── ${title}: FAILED. ${(e as Error).message}`);
      if (showLog === 'onError') log.show(true);
      const choice = await vscode.window.showErrorMessage(`${title} failed: ${(e as Error).message}`, 'Show Log', 'Configure…');
      if (choice === 'Show Log') log.show(true);
      if (choice === 'Configure…') this.configure({ page: 'servers', serverId: server.id, folder: node.folder });
    } finally {
      session?.close();
    }
  }

  private report(title: string, record: TransferRecord, plan: Plan, result: Result, ms: number, showLog: string): void {
    const { log } = this.connector;
    const counts = [
      result.ok || !result.failed ? `${result.ok} file(s) transferred` : '',
      result.failed ? `${result.failed} failed` : '',
      plan.skipped.length ? `${plan.skipped.length} skipped` : '',
    ].filter(Boolean).join(', ');
    const summary = `${counts} (${formatBytes(result.bytes)} in ${(ms / 1000).toFixed(1)} s)`;
    record.finish(result.cancelled ? 'cancelled' : result.failed ? 'failed' : 'succeeded', result.cancelled ? `cancelled, ${counts}` : counts);
    const show = (choice?: string) => void (choice && log.show(true));
    if (result.cancelled) {
      log.warn(`── ${title}: cancelled. ${summary}`);
      vscode.window.showWarningMessage(`${title} cancelled: ${counts}`, 'Show Log').then(show);
    } else if (result.failed) {
      log.error(`── ${title}: finished with errors. ${summary}`);
      if (showLog === 'onError') log.show(true);
      vscode.window.showErrorMessage(`${title}: ${counts}`, 'Show Log').then(show);
    } else if (!result.ok && !plan.dirs.length) {
      log.warn(`── ${title}: nothing to transfer. ${summary}`);
      vscode.window.showWarningMessage(`${title}: nothing to transfer, ${counts}`, 'Show Log').then(show);
    } else {
      log.info(`── ${title}: succeeded. ${summary}`);
      vscode.window.showInformationMessage(`${title}: ${counts}`, 'Show Log').then(show);
    }
  }
}

function dirtyDocuments(): vscode.TextDocument[] {
  return vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file');
}

/** Saves edited files that are about to be uploaded, so the server gets what the editor shows. */
async function saveOpenFiles(paths: string[]): Promise<void> {
  for (const doc of dirtyDocuments()) {
    const file = doc.uri.fsPath;
    if (!paths.some((p) => file === p || file.startsWith(p + (p.includes('\\') ? '\\' : '/')))) continue;
    if (!(await doc.save())) throw new Error(`Could not save ${file} before uploading`);
  }
}

/** Unsaved edits would conflict with the downloaded content, so those files are left alone. */
function protectUnsaved(plan: Plan): void {
  const dirty = new Set(dirtyDocuments().map((d) => d.uri.fsPath));
  plan.files = plan.files.filter(({ local }) => {
    if (!dirty.has(local)) return true;
    plan.failed.push({ path: local, reason: 'has unsaved changes; save or revert it first' });
    return false;
  });
}

async function confirmOverwrite(plan: Plan, serverName: string): Promise<void> {
  if (!settings().get<boolean>('confirmOverwrite', true)) return;
  const existing: string[] = [];
  for (const { local } of plan.files) {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(local));
      existing.push(vscode.workspace.asRelativePath(local));
    } catch {
      // Not there yet, so nothing is overwritten.
    }
  }
  if (!existing.length) return;
  const listed = existing.slice(0, 10).join('\n') + (existing.length > 10 ? `\n… and ${existing.length - 10} more` : '');
  const choice = await vscode.window.showWarningMessage(
    `Overwrite ${existing.length} local file(s) with the version from ${serverName}?`,
    { modal: true, detail: listed },
    'Overwrite',
    "Overwrite, Don't Ask Again",
  );
  if (!choice) throw new CancelledError();
  if (choice !== 'Overwrite') await settings().update('confirmOverwrite', false, vscode.ConfigurationTarget.Global);
}
