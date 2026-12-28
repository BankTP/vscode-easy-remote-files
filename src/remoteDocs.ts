import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { listHosts, type Host } from './config.ts';
import { exists, listFolder, readRemote, remove, writeRemote } from './remoteFiles.ts';
import type { RemoteFs } from './remoteFs.ts';
import type { ServerSessions } from './sessions.ts';

/** Also in package.json: activation event, label format and menu conditions. */
export const SCHEME = 'easy-remote-files';

/** Stands for the server in the address of a file, so that a file stays open after a reload. */
function hostKey(server: Host): string {
  return createHash('sha256').update(JSON.stringify([server.folder?.uri.toString() ?? '', server.id])).digest('hex').slice(0, 16);
}

export function remoteUri(server: Host, path: string): vscode.Uri {
  // VS Code shows the part after "+" and changes it to lower case when it restores a window.
  const label = server.name.toLowerCase().replace(/[\s/\\:@+?#%[\]]+/g, '-');
  return vscode.Uri.from({ scheme: SCHEME, authority: `${hostKey(server)}+${label}`, path });
}

async function serverOf(uri: vscode.Uri): Promise<Host> {
  const key = uri.authority.split('+')[0];
  const folders = [undefined, ...(vscode.workspace.workspaceFolders ?? [])];
  for (const folder of folders) {
    // One project file that cannot be read must not affect files on other servers.
    const server = (await listHosts(folder).catch(() => [])).find((s) => hostKey(s) === key);
    if (server) return server;
  }
  throw vscode.FileSystemError.Unavailable('Easy Remote Files: the server of this file is not set up in this window');
}

/** Lets the editor open files on a server and save them there. */
export class RemoteDocs implements vscode.FileSystemProvider, vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly sessions: ServerSessions;
  private readonly log: vscode.LogOutputChannel;
  private readonly registration: vscode.Disposable;

  constructor(sessions: ServerSessions, log: vscode.LogOutputChannel) {
    this.sessions = sessions;
    this.log = log;
    this.registration = vscode.Disposable.from(
      vscode.workspace.registerFileSystemProvider(SCHEME, this, { isCaseSensitive: true }),
      vscode.window.registerFileDecorationProvider(this),
    );
  }

  /** Marks the tab, which otherwise looks the same as that of the local file. */
  async provideFileDecoration(uri: vscode.Uri): Promise<vscode.FileDecoration | undefined> {
    if (uri.scheme !== SCHEME) return undefined;
    const server = await serverOf(uri).catch(() => undefined);
    return new vscode.FileDecoration('R', `Easy Remote Files: on the server${server ? ` ${server.name}` : ''}`, new vscode.ThemeColor('charts.blue'));
  }

  /** Changes on the server are noticed when a file is opened or saved, not in between. */
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    return this.run(uri, async (fs) => {
      const stat = await fs.stat(uri.path);
      if (!stat) throw vscode.FileSystemError.FileNotFound(uri);
      return { type: fileType(stat.type), size: stat.size, ctime: 0, mtime: stat.modified ?? 0 };
    });
  }

  readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return this.run(uri, async (fs) => (await listFolder(fs, uri.path))
      .map((e) => [e.name, fileType(e.type) | (e.link ? vscode.FileType.SymbolicLink : 0)]));
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.run(uri, (fs) => readRemote(fs, uri.path));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, { create, overwrite }: { create: boolean; overwrite: boolean }): Promise<void> {
    const isNew = await this.run(uri, async (fs, server) => {
      const found = await exists(fs, uri.path);
      if (!found && !create) throw vscode.FileSystemError.FileNotFound(uri);
      if (found && create && !overwrite) throw vscode.FileSystemError.FileExists(uri);
      await writeRemote(fs, uri.path, content);
      this.log.info(`OK saved ${uri.path} on ${server.name}`);
      return !found;
    });
    this.changed.fire([{ uri, type: isNew ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed }]);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.run(uri, async (fs, server) => {
      if (await exists(fs, uri.path)) throw vscode.FileSystemError.FileExists(uri);
      await fs.mkdir(uri.path);
      this.log.info(`OK created folder ${uri.path} on ${server.name}`);
    });
    this.changed.fire([{ uri, type: vscode.FileChangeType.Created }]);
  }

  async delete(uri: vscode.Uri, { recursive }: { recursive: boolean }, signal = new AbortController().signal): Promise<void> {
    if (uri.path === '/') throw vscode.FileSystemError.NoPermissions(uri);
    await this.run(uri, async (fs, server) => {
      if (!(await exists(fs, uri.path))) throw vscode.FileSystemError.FileNotFound(uri);
      await remove(fs, uri.path, signal, recursive);
      this.log.info(`OK deleted ${uri.path} on ${server.name}`);
    });
    this.changed.fire([{ uri, type: vscode.FileChangeType.Deleted }]);
  }

  async rename(from: vscode.Uri, to: vscode.Uri, { overwrite }: { overwrite: boolean }): Promise<void> {
    if (from.authority !== to.authority) throw vscode.FileSystemError.Unavailable('Files cannot be moved between servers');
    await this.run(from, async (fs, server) => {
      if (await exists(fs, to.path)) {
        if (!overwrite) throw vscode.FileSystemError.FileExists(to);
        await fs.unlink(to.path);
      }
      await fs.rename(from.path, to.path);
      this.log.info(`OK renamed ${from.path} to ${to.path} on ${server.name}`);
    });
    this.changed.fire([{ uri: from, type: vscode.FileChangeType.Deleted }, { uri: to, type: vscode.FileChangeType.Created }]);
  }

  private async run<T>(uri: vscode.Uri, action: (fs: RemoteFs, server: Host) => Promise<T>): Promise<T> {
    const server = await serverOf(uri);
    try {
      return await this.sessions.use(server, (fs) => action(fs, server));
    } catch (e) {
      if (e instanceof vscode.FileSystemError) throw e;
      const { code, message } = e as Error & { code?: unknown };
      if (code === 2) throw vscode.FileSystemError.FileNotFound(uri);
      if (code === 3) throw vscode.FileSystemError.NoPermissions(message);
      throw e;
    }
  }

  dispose(): void {
    this.registration.dispose();
    this.changed.dispose();
  }
}

function fileType(type: string): vscode.FileType {
  if (type === 'dir') return vscode.FileType.Directory;
  return type === 'file' ? vscode.FileType.File : vscode.FileType.Unknown;
}
