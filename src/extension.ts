import * as path from 'node:path';
import * as vscode from 'vscode';
import { currentFolder, deleteHost, deleteTarget, duplicateHost, duplicateTarget, listHosts, migrateSettings, readProject, saveProject, SecretStore, SECTION, settings, type Host } from './config.ts';
import { CancelledError, type Session } from './connection.ts';
import { Connector } from './connector.ts';
import { RemoteExplorer, resolve, type RemoteRef } from './explorer.ts';
import { ExplorerPanel } from './explorerPanel.ts';
import { TransferHistory, type TransferRecord } from './history.ts';
import { excludeFilter, PathMapper } from './mapping.ts';
import { activeFile, OnSaveMarks, OnSaveRules, OnSaveUploads } from './onSave.ts';
import { ConfigPanel, type Focus } from './panel.ts';
import { RemoteDocs } from './remoteDocs.ts';
import { listFolder } from './remoteFiles.ts';
import type { RemoteFs } from './remoteFs.ts';
import { ServerSessions } from './sessions.ts';
import { Sidebar, type ItemRef } from './sidebar.ts';
import { DefaultTargetItem } from './statusBar.ts';
import { defaultTarget, listTargets, ProjectState, serverAddress, type TargetNode } from './targets.ts';
import { download, formatBytes, isSafeName, planDownload, planUpload, upload, type Plan, type Result } from './transfer.ts';

type Direction = 'upload' | 'download';

interface Transfer {
  direction: Direction;
  title: string;
  server: Host;
  /** Unset for a server that is used without a target. */
  node?: TargetNode;
  /** Lists what to transfer, once the server is connected. */
  plan(fs: RemoteFs, signal: AbortSignal): Promise<Plan>;
  /** Open files to save first. */
  save?: string[];
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel('Easy Remote Files', { log: true });
  try {
    await migrateSettings();
  } catch (e) {
    log.error(`Could not move the settings from the old name: ${(e as Error).message}`);
  }
  const secrets = new SecretStore(context.secrets);
  const connector = new Connector(context, log);
  const state = new ProjectState();
  const onSave = new OnSaveRules(context.workspaceState, state);
  const configure = (focus: Focus) => ConfigPanel.show(context, { connector, secrets, onSave }, focus);
  // Sidebar commands name their item; from the command palette they ask for one.
  const chooseServer = async (item: ItemRef | undefined, placeHolder: string) => {
    if (!item?.id) return pickServer(placeHolder, await listHosts(currentFolder()));
    return found((await listHosts(folderOf(item))).find((s) => s.id === item.id));
  };
  const chooseTarget = async (item: ItemRef | undefined, placeHolder: string) => {
    const targets = await listTargets(folderOf(item) ?? openFolder());
    return item?.id ? found(targets.find((t) => t.target.name === item.id)) : pickTarget(placeHolder, targets);
  };
  const history = new TransferHistory();
  const uploads = new OnSaveUploads(onSave, connector, secrets, history);
  const marks = new OnSaveMarks(onSave, uploads);
  const transfers = new Transfers(connector, secrets, history, uploads, configure);
  const sessions = new ServerSessions(connector, secrets);
  const docs = new RemoteDocs(sessions, log);
  const explorer = new RemoteExplorer(sessions, docs, state, log);
  const files = new ExplorerPanel(context.extensionUri, explorer, sessions);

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
  const turnOn = async (uri?: vscode.Uri, all?: vscode.Uri[]) => {
    const { folder, uris } = selectedFiles(uri, all);
    const targets = await listTargets(folder);
    const node = defaultTarget(targets) ?? (await pickTarget('Upload on save to…', targets));
    if (!node) return;
    const { name } = node.target;
    const before = onSave.selection(folder, name).mode;
    const { on } = await onSave.turnOn(node, uris);
    await ConfigPanel.refresh();
    if (before !== 'off') return;
    const others = on.length - uris.length;
    void vscode.window.showInformationMessage(
      `Easy Remote Files: Upload on save is now on for ${name}: ${uris.map((u) => vscode.workspace.asRelativePath(u)).join(', ')}${others > 0 ? ` and ${others} selected before` : ''}.`,
    );
  };
  const turnOff = async (uri?: vscode.Uri, all?: vscode.Uri[]) => {
    const { folder, uris } = selectedFiles(uri, all);
    await onSave.turnOff(folder, uris);
    await ConfigPanel.refresh();
  };
  context.subscriptions.push(
    log,
    history,
    state,
    new DefaultTargetItem(state),
    onSave,
    uploads,
    marks,
    sessions,
    docs,
    explorer,
    files,
    new Sidebar(context.extensionUri, onSave, history),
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
      if (!node || !(await deleteTarget(node.folder, node.target.name))) return;
      await onSave.removeTarget(node.folder, node.target.name);
      await ConfigPanel.refresh();
    }),

    command('showFiles', () => files.show()),
    command('browseServer', async (item?: ItemRef) => {
      const server = await chooseServer(item, 'Show the files of…');
      if (!server) return;
      await explorer.browse('server', server.id, server.folder);
      await files.show();
    }),
    command('browseTarget', async (item?: ItemRef) => {
      const node = await chooseTarget(item, 'Show the files of…');
      if (!node) return;
      await explorer.browse('target', node.target.name, node.folder);
      await files.show();
    }),
    command('toggleRemote', (ref: RemoteRef) => explorer.toggle(ref)),
    command('showMoreRemote', (ref: RemoteRef) => explorer.showMore(ref)),
    command('refreshRemote', (ref?: RemoteRef) => explorer.refresh(ref?.under ? ref : undefined)),
    command('collapseRemote', () => explorer.collapseAll()),
    command('openRemote', (ref: RemoteRef) => explorer.openFile(ref)),
    command('compareRemote', (ref: RemoteRef) => explorer.compare(ref)),
    command('newRemoteFile', (ref: RemoteRef) => explorer.newFile(ref)),
    command('newRemoteFolder', (ref: RemoteRef) => explorer.newFolder(ref)),
    command('renameRemote', (ref: RemoteRef) => explorer.rename(ref)),
    command('deleteRemote', (ref: RemoteRef) => explorer.delete(ref)),
    command('copyRemotePath', async (ref: RemoteRef) => vscode.env.clipboard.writeText((await resolve(ref)).ref.path)),
    command('downloadRemote', (ref: RemoteRef) => transfers.downloadRemote(ref)),
    command('downloadRemoteTo', (ref: RemoteRef) => transfers.downloadRemoteTo(ref)),
    command('uploadRemote', async (ref: RemoteRef) => {
      if (await transfers.uploadRemote(ref)) await explorer.refresh(ref);
    }),

    command('turnOnUploadOnSave', turnOn),
    command('turnOffUploadOnSave', turnOff),
    // The buttons above the editor: the same commands, with a hint that names the extension.
    command('turnOnUploadOnSaveButton', turnOn),
    command('turnOffUploadOnSaveButton', turnOff),
    command('turnOffUploadOnSaveUploaded', turnOff),
    command('uploadOnSaveFailed', async (uri?: vscode.Uri) => {
      const { uris: [file] } = selectedFiles(uri);
      const failure = marks.failure(file);
      if (!failure) return;
      const choice = await vscode.window.showErrorMessage(
        `Easy Remote Files: ${vscode.workspace.asRelativePath(file)} was not uploaded to ${failure.target}: ${failure.reason}`,
        'Try Again',
        'Show Log',
        'Turn Off Upload on Save',
      );
      if (choice === 'Try Again') await uploads.retry(file);
      if (choice === 'Show Log') log.show(true);
      if (choice === 'Turn Off Upload on Save') await turnOff(file);
    }),

    command('upload', (...args) => transfers.start('upload', false, ...menuFiles(args))),
    command('uploadTo', (...args) => transfers.start('upload', true, ...menuFiles(args))),
    command('download', (...args) => transfers.start('download', false, ...menuFiles(args))),
    command('downloadFrom', (...args) => transfers.start('download', true, ...menuFiles(args))),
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

/**
 * The Explorer and editor menus pass a URI and the list of selected URIs. Source Control passes each
 * selected change, or each group of changes, as an argument of its own; this turns them into the same form.
 */
function menuFiles(args: any[]): [uri?: vscode.Uri, all?: vscode.Uri[]] {
  if (!args[0] || args[0] instanceof vscode.Uri) return [args[0], args[1]];
  const changes: (vscode.SourceControlResourceState | undefined)[] = args.flatMap((arg) => arg?.resourceStates ?? [arg]);
  // A file with both staged and unstaged changes is listed twice.
  const files = new Map(changes.flatMap((c) => (c?.resourceUri instanceof vscode.Uri ? [[c.resourceUri.toString(), c.resourceUri]] : [])));
  // Without this check the command would fall back to the open file.
  if (!files.size) throw new Error('There are no changed files here');
  const uris = [...files.values()];
  return [uris[0], uris];
}

/** The files a menu command was used on, or the open file. */
function selectedFiles(uri?: vscode.Uri, all?: vscode.Uri[]): { folder: vscode.WorkspaceFolder; uris: vscode.Uri[] } {
  // The editor menus pass other values as a second argument, so only a list of URIs counts.
  const several = Array.isArray(all) && all.length > 0 && all.every((u) => u instanceof vscode.Uri);
  const active = uri instanceof vscode.Uri ? uri : activeFile();
  const uris = several ? all : active ? [active] : [];
  if (!uris.length) throw new Error('Select a file or folder first');

  const folder = vscode.workspace.getWorkspaceFolder(uris[0]);
  if (!folder || uris.some((u) => u.scheme !== 'file' || vscode.workspace.getWorkspaceFolder(u) !== folder)) {
    throw new Error('Files must be on disk and belong to one workspace folder');
  }
  return { folder, uris };
}

async function pickServer(placeHolder: string, servers: Host[]): Promise<Host | undefined> {
  if (!servers.length) {
    const choice = await vscode.window.showInformationMessage('Easy Remote Files: No server is configured yet.', 'Add Server…');
    if (choice) await vscode.commands.executeCommand(`${SECTION}.addServer`);
    return undefined;
  }
  const items = servers.map((server) => ({
    label: `$(server) ${server.name}`,
    description: `${serverAddress(server)} · ${server.folder ? 'only in this project' : 'all projects'}`,
    server,
  }));
  return (await vscode.window.showQuickPick(items, { title: 'Easy Remote Files', placeHolder, matchOnDescription: true }))?.server;
}

async function pickTarget(placeHolder: string, targets: TargetNode[]): Promise<TargetNode | undefined> {
  if (!targets.length) {
    const choice = await vscode.window.showInformationMessage('Easy Remote Files: This project has no target yet. A target says which server and folder the project goes to.', 'Add Target…');
    if (choice) await vscode.commands.executeCommand(`${SECTION}.addTarget`);
    return undefined;
  }
  const items = targets.map((node) => ({
    label: `$(target) ${node.target.name}`,
    description: node.isDefault ? 'default' : '',
    detail: `${node.server ? `${node.server.name} (${serverAddress(node.server)})` : 'server not found'} · ${node.target.remoteRoot}`,
    node,
  }));
  return (await vscode.window.showQuickPick(items, { title: 'Easy Remote Files', placeHolder, matchOnDetail: true }))?.node;
}

class Transfers {
  private readonly connector: Connector;
  private readonly secrets: SecretStore;
  private readonly history: TransferHistory;
  private readonly onSave: OnSaveUploads;
  private readonly configure: (focus: Focus) => void;

  constructor(connector: Connector, secrets: SecretStore, history: TransferHistory, onSave: OnSaveUploads, configure: (focus: Focus) => void) {
    this.connector = connector;
    this.secrets = secrets;
    this.history = history;
    this.onSave = onSave;
    this.configure = configure;
  }

  async start(direction: Direction, choose: boolean, uri?: vscode.Uri, all?: vscode.Uri[]): Promise<void> {
    const { folder, uris } = selectedFiles(uri, all);
    const targets = await listTargets(folder);
    const preset = defaultTarget(targets);
    const node = !choose && preset ? preset : await pickTarget(direction === 'upload' ? 'Upload to…' : 'Download from…', targets);
    const server = node && (await this.serverOf(node));
    if (!node || !server) return;
    await this.run(await this.projectTransfer(direction, node, server, uris.map((u) => u.fsPath)));
  }

  /** Transfers local paths of a project, where its mappings say. */
  private async projectTransfer(direction: Direction, node: TargetNode, server: Host, paths: string[]): Promise<Transfer> {
    const mapper = new PathMapper(node.folder.uri.fsPath, node.target);
    const excluded = excludeFilter((await readProject(node.folder)).exclude);
    return direction === 'upload'
      ? { direction, node, server, title: `Upload to ${node.target.name}`, save: paths, plan: (_, signal) => planUpload(paths, mapper, excluded, signal) }
      : { direction, node, server, title: `Download from ${node.target.name}`, plan: (remote, signal) => planDownload(paths, mapper, excluded, remote, signal) };
  }

  private async serverOf(node: TargetNode): Promise<Host | undefined> {
    if (node.server) return node.server;
    const choice = await vscode.window.showWarningMessage(`Easy Remote Files: The server of "${node.target.name}" was deleted. Choose another one.`, 'Configure…');
    if (choice) this.configure({ page: 'project', targetName: node.target.name, folder: node.folder });
    return undefined;
  }

  /** Downloads a file or folder of the Server Files tab to where it belongs in the project. */
  async downloadRemote(ref: RemoteRef): Promise<void> {
    const { node, server, local } = await resolve(ref);
    if (!node || !local) throw new Error(`${ref.path} does not belong to a folder of the project. Use Download to…`);
    await this.run(await this.projectTransfer('download', node, server, [local]));
  }

  /** Downloads a file or folder of the Server Files tab into a folder the user chooses. */
  async downloadRemoteTo(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    const [folder] = (await vscode.window.showOpenDialog({ title: `Download ${ref.path} to…`, openLabel: 'Download Here', canSelectFiles: false, canSelectFolders: true })) ?? [];
    if (!folder) return;
    const name = path.posix.basename(ref.path) || server.name.replace(/[\\/:*?"<>|]/g, '-');
    if (!isSafeName(name)) throw new Error(`"${name}" is not a valid name on this computer`);
    const local = path.join(folder.fsPath, name);
    const mapper = new PathMapper(local, { localRoot: '', remoteRoot: ref.path, mappings: [] });
    await this.run({
      direction: 'download',
      server,
      title: `Download from ${server.name}`,
      plan: (remote, signal) => planDownload([local], mapper, () => false, remote, signal),
    });
  }

  /** Uploads files the user chooses into a folder of the Server Files tab. Returns false when nothing was sent. */
  async uploadRemote(ref: RemoteRef): Promise<boolean> {
    const { server } = await resolve(ref);
    const chosen = await vscode.window.showOpenDialog({
      title: `Upload to ${ref.path}`,
      openLabel: 'Upload',
      canSelectMany: true,
      canSelectFiles: true,
      // Other systems cannot offer files and folders in one dialog.
      canSelectFolders: process.platform === 'darwin',
    });
    if (!chosen?.length) return false;
    const paths = chosen.map((u) => u.fsPath);
    const mapper = new PathMapper(path.dirname(paths[0]), { localRoot: '', remoteRoot: ref.path, mappings: [] });
    await this.run({
      direction: 'upload',
      server,
      title: `Upload to ${server.name}`,
      save: paths,
      plan: async (remote, signal) => {
        const present = new Set((await listFolder(remote, ref.path)).map((e) => e.name));
        await confirmReplace(paths.map((p) => path.basename(p)).filter((name) => present.has(name)), ref.path, server.name);
        return planUpload(paths, mapper, () => false, signal);
      },
    });
    return true;
  }

  private async run({ direction, title, node, server, plan: makePlan, save }: Transfer): Promise<void> {
    const { log } = this.connector;
    const showLog = settings().get<string>('showLog', 'always');
    if (showLog === 'always') log.show(true);
    log.info(`── ${title}: started`);

    const started = Date.now();
    const record = this.history.start(title, direction);
    let session: Session | undefined;
    try {
      if (save) await saveOpenFiles(save, async (doc) => (node ? this.onSave.saveFor(node, doc) : doc.save()));
      const outcome = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Easy Remote Files: ${title}`, cancellable: true },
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
          const plan = await makePlan(fs, abort.signal);
          if (abort.signal.aborted) throw new CancelledError();
          for (const { path, reason } of plan.skipped) log.info(`Skipped ${path} (${reason})`);
          if (direction === 'download') {
            protectUnsaved(plan);
            await confirmOverwrite(plan, node?.target.name ?? server.name);
          }
          for (const { path, reason } of plan.failed) record.problem(path, reason);

          let reported = 0;
          const result = await (direction === 'upload' ? upload : download)(plan, fs, {
            log,
            signal: abort.signal,
            onFile: (job, error) => {
              record.file(job, error);
              if (direction === 'upload' && node) this.onSave.report(node, job.local, error);
            },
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
      const choice = await vscode.window.showErrorMessage(`Easy Remote Files: ${title} failed: ${(e as Error).message}`, 'Show Log', 'Configure…');
      if (choice === 'Show Log') log.show(true);
      if (choice === 'Configure…') this.configure({ page: 'servers', serverId: server.id, folder: node?.folder ?? server.folder });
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
      vscode.window.showWarningMessage(`Easy Remote Files: ${title} cancelled: ${counts}`, 'Show Log').then(show);
    } else if (result.failed) {
      log.error(`── ${title}: finished with errors. ${summary}`);
      if (showLog === 'onError') log.show(true);
      vscode.window.showErrorMessage(`Easy Remote Files: ${title}: ${counts}`, 'Show Log').then(show);
    } else if (!result.ok && !plan.dirs.length) {
      log.warn(`── ${title}: nothing to transfer. ${summary}`);
      vscode.window.showWarningMessage(`Easy Remote Files: ${title}: nothing to transfer, ${counts}`, 'Show Log').then(show);
    } else {
      log.info(`── ${title}: succeeded. ${summary}`);
      vscode.window.showInformationMessage(`Easy Remote Files: ${title}: ${counts}`, 'Show Log').then(show);
    }
  }
}

function dirtyDocuments(): vscode.TextDocument[] {
  return vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file');
}

/** Saves edited files that are about to be uploaded, so the server gets what the editor shows. */
async function saveOpenFiles(paths: string[], save: (doc: vscode.TextDocument) => Promise<boolean>): Promise<void> {
  for (const doc of dirtyDocuments()) {
    const file = doc.uri.fsPath;
    if (!paths.some((p) => file === p || file.startsWith(p + (p.includes('\\') ? '\\' : '/')))) continue;
    if (!(await save(doc))) throw new Error(`Could not save ${file} before uploading`);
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

/** Files picked in a dialog can meet others on the server that the user does not expect. */
async function confirmReplace(names: string[], dir: string, serverName: string): Promise<void> {
  if (!names.length) return;
  const listed = names.slice(0, 10).join('\n') + (names.length > 10 ? `\n… and ${names.length - 10} more` : '');
  const choice = await vscode.window.showWarningMessage(
    `Easy Remote Files: Replace ${names.length} item(s) in ${dir} on ${serverName}?`,
    { modal: true, detail: `${listed}\n\nFolders are merged: files with the same name are replaced, others are kept.` },
    'Replace',
  );
  if (!choice) throw new CancelledError();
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
    `Easy Remote Files: Overwrite ${existing.length} local file(s) with the version from ${serverName}?`,
    { modal: true, detail: listed },
    'Overwrite',
    "Overwrite, Don't Ask Again",
  );
  if (!choice) throw new CancelledError();
  if (choice !== 'Overwrite') await settings().update('confirmOverwrite', false, vscode.ConfigurationTarget.Global);
}
