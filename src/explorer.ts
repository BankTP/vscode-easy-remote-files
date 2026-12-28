import * as path from 'node:path';
import * as vscode from 'vscode';
import { listHosts, type Host } from './config.ts';
import { CancelledError } from './connection.ts';
import { PathMapper } from './mapping.ts';
import { remoteUri, type RemoteDocs } from './remoteDocs.ts';
import { exists, invalidName, listFolder, writeRemote, type ListedEntry } from './remoteFiles.ts';
import { connectionKey, type ServerSessions } from './sessions.ts';
import type { ItemRef, Row } from './sidebar.ts';
import { listTargets, serverAddress, type ProjectState, type TargetNode } from './targets.ts';
import { formatBytes } from './transfer.ts';

/** Rows shown at first, and added by each click on "more", so that huge folders stay usable. */
const PAGE = 500;

/** Names a file or folder on a server. The fields of ItemRef name the target or server it is shown under. */
export interface RemoteRef extends ItemRef {
  webviewSection: 'remoteRoot' | 'remoteFolder' | 'remoteFile';
  under: 'target' | 'server';
  path: string;
  /** Belongs to a local path of the project. */
  mapped: boolean;
}

/** Where browsing starts: the server root of a target, or everything on a server. */
interface Place {
  ref: RemoteRef;
  server: Host;
  node?: TargetNode;
  mapper?: PathMapper;
}

export interface RemoteItem extends Place {
  /** Local path of the project it belongs to. */
  local?: string;
}

interface Listing {
  entries?: ListedEntry[];
  error?: string;
  /** Tells the latest request apart from older ones that are still running. */
  request: number;
  loading: boolean;
}

const rowKey = ({ under, folder, id, path: p }: RemoteRef) => JSON.stringify([under, folder, id, p]);

/** The Server Files tab: browses servers and changes files on them. */
export class RemoteExplorer implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly sessions: ServerSessions;
  private readonly docs: RemoteDocs;
  private readonly log: vscode.LogOutputChannel;
  private readonly open = new Map<string, RemoteRef>();
  /** By server and path, so that a target and its server show the same content. */
  private readonly listings = new Map<string, Listing>();
  private readonly shown = new Map<string, number>();
  private requests = 0;
  /** Row of the target or server that was chosen in the sidebar. It is listed first. */
  private chosen: string | undefined;
  private readonly disposables: vscode.Disposable[];

  constructor(sessions: ServerSessions, docs: RemoteDocs, state: ProjectState, log: vscode.LogOutputChannel) {
    this.sessions = sessions;
    this.docs = docs;
    this.log = log;
    this.disposables = [this.changed, state.onDidChange(() => void this.reopen())];
  }

  async rows(): Promise<Row[]> {
    const isChosen = ({ ref }: Place) => Number(rowKey(ref) === this.chosen);
    return (await places()).sort((a, b) => isChosen(b) - isChosen(a)).map((place) => {
      const { ref, server, node } = place;
      const several = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
      const project = several ? (node?.folder ?? server.folder)?.name : undefined;
      return this.folderRow(place, ref, {
        label: node?.target.name ?? server.name,
        note: [project, node && server.name, node ? ref.path : serverAddress(server)].filter(Boolean).join(' · '),
        tooltip: node
          ? `Target ${node.target.name}\n${server.name}: ${serverAddress(server)}\nServer root: ${ref.path}`
          : `Everything on ${server.name}\n${serverAddress(server)}`,
        icon: node ? 'target' : 'server',
      });
    });
  }

  private folderRow(place: Place, ref: RemoteRef, look: Pick<Row, 'label' | 'note' | 'tooltip' | 'icon' | 'tone' | 'details'>): Row {
    const key = rowKey(ref);
    const isOpen = this.open.has(key);
    const listing = isOpen ? this.listings.get(listingKey(place.server, ref.path)) : undefined;
    return {
      key,
      ...look,
      ...(listing?.loading && { icon: 'loading codicon-modifier-spin', tone: undefined }),
      item: ref,
      click: 'toggleRemote',
      expanded: isOpen,
      actions: [{ command: 'refreshRemote', title: 'Refresh', icon: 'refresh' }],
      children: listing ? this.contentRows(place, ref, listing) : undefined,
    };
  }

  private contentRows(place: Place, ref: RemoteRef, { entries, error, loading }: Listing): Row[] {
    const key = rowKey(ref);
    const failure: Row[] = error
      ? [{ key: `${key} error`, label: error, tooltip: `${error}\nClick to try again`, icon: 'error', tone: 'bad', item: { webviewSection: 'none' }, click: 'refreshRemote', argument: ref }]
      : [];
    if (!entries) return failure;
    if (!entries.length && !loading) return [...failure, { key: `${key} empty`, label: 'Empty folder', icon: 'blank', item: { webviewSection: 'none' } }];
    const limit = this.shown.get(key) ?? PAGE;
    const rows = entries.slice(0, limit).map((entry): Row => {
      const isDir = entry.type === 'dir';
      const child = childRef(place, ref, entry.name, isDir);
      const broken = entry.type === 'other' && entry.link;
      const note = entry.link ? (broken ? 'broken link' : 'link') : undefined;
      const details: Row['details'] = [
        isDir || entry.size === undefined ? '' : formatBytes(entry.size),
        entry.modified ? new Date(entry.modified).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '',
      ];
      const tooltip = [child.path, note, ...details].filter(Boolean).join('\n');
      if (isDir) return this.folderRow(place, child, { label: entry.name, note, details, tooltip, icon: entry.link ? 'file-symlink-directory' : 'folder' });
      return {
        key: rowKey(child),
        label: entry.name,
        note,
        details,
        tooltip,
        icon: entry.link ? 'file-symlink-file' : 'file',
        item: child,
        click: 'openRemote',
        actions: child.mapped ? [{ command: 'downloadRemote', title: 'Download to Project', icon: 'cloud-download' }] : [],
      };
    });
    if (entries.length > limit) {
      rows.push({ key: `${key} more`, label: `Show more (${entries.length - limit} left)`, icon: 'ellipsis', item: { webviewSection: 'none' }, click: 'showMoreRemote', argument: ref });
    }
    return [...failure, ...rows];
  }

  async toggle(ref: RemoteRef): Promise<void> {
    if (this.open.delete(rowKey(ref))) return this.changed.fire();
    await this.expand(ref);
  }

  /** Opens a folder. Its content is read once, and again on a refresh. */
  private async expand(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    this.open.set(rowKey(ref), ref);
    const listing = this.listings.get(listingKey(server, ref.path));
    if (listing && !listing.error) this.changed.fire();
    else await this.load(server, ref.path);
    // Folders in it that were left open.
    await this.loadOpen(await places());
  }

  showMore(ref: RemoteRef): void {
    const key = rowKey(ref);
    this.shown.set(key, (this.shown.get(key) ?? PAGE) + PAGE);
    this.changed.fire();
  }

  collapseAll(): void {
    this.open.clear();
    this.changed.fire();
  }

  /** Forgets what was read, so that the tab starts fresh the next time. */
  reset(): void {
    this.open.clear();
    this.listings.clear();
    this.shown.clear();
    this.chosen = undefined;
  }

  /** Reads a folder again, with the open folders in it. Without a folder, everything that is open. */
  async refresh(ref?: RemoteRef): Promise<void> {
    if (ref) {
      const { server } = await resolve(ref);
      this.open.set(rowKey(ref), ref);
      return this.reload(server, ref.path);
    }
    const known = await places();
    this.listings.clear();
    await this.loadOpen(known);
  }

  /** Shows the files of a target or server, chosen in the sidebar, above everything else. */
  async browse(under: RemoteRef['under'], id: string, folder: vscode.WorkspaceFolder | undefined): Promise<void> {
    const uri = folder?.uri.toString();
    const place = (await places()).find(({ ref }) => ref.under === under && ref.id === id && ref.folder === uri);
    if (!place) throw new Error('The server of this target no longer exists');
    this.chosen = rowKey(place.ref);
    // Not awaited: the tab shows the progress.
    void this.expand(place.ref).catch((e) => this.log.error((e as Error).message));
  }

  private async reload(server: Host, dir: string): Promise<void> {
    const inside = dir === '/' ? '/' : `${dir}/`;
    for (const key of [...this.listings.keys()]) {
      const [connection, p] = JSON.parse(key) as [string, string];
      if (connection === connectionKey(server) && p !== dir && p.startsWith(inside)) this.listings.delete(key);
    }
    await this.load(server, dir);
    await this.loadOpen(await places());
  }

  /** Reads the open folders that have no content yet, as long as they are visible. */
  private async loadOpen(known: Place[]): Promise<void> {
    const byDepth = [...this.open.values()].sort((a, b) => a.path.length - b.path.length);
    // One after another: the first may ask for a password, and FTP runs one command at a time.
    for (const ref of byDepth) {
      const place = placeOf(ref, known);
      if (!place) {
        this.open.delete(rowKey(ref));
        continue;
      }
      if (this.listings.has(listingKey(place.server, ref.path)) || !this.isVisible(ref, place)) continue;
      await this.load(place.server, ref.path, ref.webviewSection !== 'remoteRoot');
    }
    this.changed.fire();
  }

  /** False when a folder above is closed or could not be read. */
  private isVisible(ref: RemoteRef, place: Place): boolean {
    for (let dir = ref.path; dir !== place.ref.path && dir !== '/';) {
      dir = path.posix.dirname(dir);
      if (!this.open.has(rowKey({ ...ref, path: dir })) || !this.listings.get(listingKey(place.server, dir))?.entries) return false;
    }
    return this.open.has(rowKey(ref));
  }

  /** The servers or targets changed: folders of a changed server are read again. */
  private async reopen(): Promise<void> {
    // A project file that cannot be read is reported in the sidebar.
    const known = await places().catch(() => undefined);
    if (!known) return;
    const servers = new Set(known.map((p) => connectionKey(p.server)));
    for (const key of [...this.listings.keys()]) {
      if (!servers.has((JSON.parse(key) as string[])[0])) this.listings.delete(key);
    }
    // Reading them again right away could ask for a password unexpectedly, so they are closed.
    for (const [key, ref] of [...this.open]) {
      const place = placeOf(ref, known);
      if (!place || !this.listings.has(listingKey(place.server, ref.path))) this.open.delete(key);
    }
    this.changed.fire();
  }

  private async load(server: Host, dir: string, mayBeGone = false): Promise<void> {
    const key = listingKey(server, dir);
    const request = ++this.requests;
    this.listings.set(key, { entries: this.listings.get(key)?.entries, request, loading: true });
    this.changed.fire();
    let result: Pick<Listing, 'entries' | 'error'> | undefined;
    try {
      result = { entries: await this.sessions.use(server, (fs) => listFolder(fs, dir)) };
    } catch (e) {
      if (!(e instanceof CancelledError)) {
        this.log.error(`Could not list ${dir} on ${server.name}: ${(e as Error).message}`);
        // A folder that was open before a refresh can be gone, which is no error.
        if (!mayBeGone) result = { error: (e as Error).message };
      }
    }
    if (this.listings.get(key)?.request !== request) return;
    if (result) {
      this.listings.set(key, { ...result, request, loading: false });
    } else {
      this.listings.delete(key);
      for (const [row, ref] of [...this.open]) {
        const owner = ref.path === dir && (await resolve(ref).catch(() => undefined));
        if (owner && listingKey(owner.server, dir) === key) this.open.delete(row);
      }
    }
    this.changed.fire();
  }

  async openFile(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    await vscode.commands.executeCommand('vscode.open', remoteUri(server, ref.path), { preview: false });
  }

  async compare(ref: RemoteRef): Promise<void> {
    const { server, local } = await resolve(ref);
    if (!local) throw new Error(`${ref.path} does not belong to a folder of the project`);
    const file = vscode.Uri.file(local);
    try {
      await vscode.workspace.fs.stat(file);
    } catch {
      throw new Error(`${vscode.workspace.asRelativePath(file)} does not exist in the project`);
    }
    await vscode.commands.executeCommand('vscode.diff', remoteUri(server, ref.path), file, `${path.basename(local)} (${server.name} ↔ Project)`, { preview: false });
  }

  async newFile(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    const name = await askName(`New file in ${ref.path}`);
    if (!name) return;
    const file = path.posix.join(ref.path, name);
    await this.sessions.use(server, async (fs) => {
      if (await exists(fs, file)) throw new Error(`${file} already exists on ${server.name}`);
      await writeRemote(fs, file, new Uint8Array());
    });
    this.log.info(`OK created ${file} on ${server.name}`);
    await this.refresh(ref);
    await vscode.commands.executeCommand('vscode.open', remoteUri(server, file), { preview: false });
  }

  async newFolder(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    const name = await askName(`New folder in ${ref.path}`);
    if (!name) return;
    const dir = path.posix.join(ref.path, name);
    await this.sessions.use(server, async (fs) => {
      if (await exists(fs, dir)) throw new Error(`${dir} already exists on ${server.name}`);
      await fs.mkdir(dir);
    });
    this.log.info(`OK created folder ${dir} on ${server.name}`);
    await this.refresh(ref);
  }

  async rename(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    const old = path.posix.basename(ref.path);
    const from = remoteUri(server, ref.path);
    if (hasUnsaved(from)) throw new Error(`${old} has unsaved changes; save or revert it first`);
    const name = await askName(`Rename ${ref.path}`, old);
    if (!name || name === old) return;
    const dir = path.posix.dirname(ref.path);
    const to = path.posix.join(dir, name);
    // Checked here for a clear message; the file system checks too.
    if (await this.sessions.use(server, (fs) => exists(fs, to))) throw new Error(`${to} already exists on ${server.name}`);
    await this.docs.rename(from, remoteUri(server, to), { overwrite: false });
    await this.reload(server, dir);
  }

  async delete(ref: RemoteRef): Promise<void> {
    const { server } = await resolve(ref);
    const isDir = ref.webviewSection === 'remoteFolder';
    const choice = await vscode.window.showWarningMessage(
      `Easy Remote Files: Delete ${path.posix.basename(ref.path)} from ${server.name}?`,
      { modal: true, detail: `${ref.path}\n\n${isDir ? 'The folder and everything in it are' : 'The file is'} deleted on the server. This cannot be undone.` },
      'Delete',
    );
    if (!choice) return;
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Easy Remote Files: Deleting ${ref.path}`, cancellable: true },
        async (_, token) => {
          const abort = new AbortController();
          token.onCancellationRequested(() => abort.abort(new Error(`Deleting ${ref.path} was cancelled; part of it may be deleted already`)));
          await this.docs.delete(remoteUri(server, ref.path), { recursive: isDir }, abort.signal);
        },
      );
    } finally {
      // Also after a failure, which can leave a part.
      await this.reload(server, path.posix.dirname(ref.path));
    }
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

const listingKey = (server: Host, dir: string) => JSON.stringify([connectionKey(server), dir]);

function childRef({ mapper }: Place, parent: RemoteRef, name: string, isDir: boolean): RemoteRef {
  const child = path.posix.join(parent.path, name);
  return { ...parent, webviewSection: isDir ? 'remoteFolder' : 'remoteFile', path: child, mapped: mapper?.toLocal(child) !== undefined };
}

/** Targets of the project, followed by the servers it can use. */
async function places(): Promise<Place[]> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  // A project file that cannot be read is reported in the sidebar.
  const targets = (await Promise.all(folders.map((f) => listTargets(f).catch(() => [])))).flat();
  const own = (await Promise.all(folders.map((f) => listHosts(f).catch(() => [])))).flat().filter((s) => s.folder);
  const servers = [...(await listHosts(undefined)), ...own];
  return [
    ...targets.flatMap((node): Place[] => {
      if (!node.server) return [];
      let mapper: PathMapper;
      try {
        mapper = new PathMapper(node.folder.uri.fsPath, node.target);
      } catch {
        // An invalid target is reported when it is used for a transfer.
        return [];
      }
      const root = path.posix.join(node.target.remoteRoot, '.').replace(/(.)\/+$/, '$1');
      const ref: RemoteRef = { webviewSection: 'remoteRoot', under: 'target', folder: node.folder.uri.toString(), id: node.target.name, path: root, mapped: mapper.toLocal(root) !== undefined };
      return [{ ref, server: node.server, node, mapper }];
    }),
    ...servers.map((server): Place => ({
      ref: { webviewSection: 'remoteRoot', under: 'server', folder: server.folder?.uri.toString(), id: server.id, path: '/', mapped: false },
      server,
    })),
  ];
}

function placeOf(ref: RemoteRef, known: Place[]): Place | undefined {
  return known.find((p) => p.ref.under === ref.under && p.ref.folder === ref.folder && p.ref.id === ref.id && (ref.webviewSection !== 'remoteRoot' || p.ref.path === ref.path));
}

/** The server and local path of an item in the Server Files tab. */
export async function resolve(ref: RemoteRef | undefined): Promise<RemoteItem> {
  if (!ref?.under) throw new Error('Select a file or folder in the Server Files tab first');
  const place = placeOf(ref, await places());
  if (!place) throw new Error('This item no longer exists');
  return { ...place, ref, local: place.mapper?.toLocal(ref.path) };
}

async function askName(title: string, value = ''): Promise<string | undefined> {
  const dot = value.lastIndexOf('.');
  return vscode.window.showInputBox({
    title: 'Easy Remote Files',
    prompt: title,
    value,
    valueSelection: [0, dot > 0 ? dot : value.length],
    ignoreFocusOut: true,
    validateInput: invalidName,
  });
}

/** An open file that is not saved would come back under its old name on the next save. */
function hasUnsaved(uri: vscode.Uri): boolean {
  return vscode.workspace.textDocuments.some((d) => d.isDirty && d.uri.scheme === uri.scheme && d.uri.authority === uri.authority
    && (d.uri.path === uri.path || d.uri.path.startsWith(`${uri.path}/`)));
}

