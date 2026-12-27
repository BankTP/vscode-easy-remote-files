import * as vscode from 'vscode';
import { listHosts, PROJECT_FILE, readProject, SECTION, type Host, type ProjectTarget } from './config.ts';
import { isFtp, type ServerConfig } from './connection.ts';

/** Tells when the servers or targets on disk may have changed. */
export class ProjectState implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: vscode.Disposable[];

  constructor() {
    const refresh = () => this.changed.fire();
    const watcher = vscode.workspace.createFileSystemWatcher(`**/${PROJECT_FILE.replace(/\\/g, '/')}`);
    this.disposables = [
      this.changed,
      watcher,
      watcher.onDidCreate(refresh),
      watcher.onDidChange(refresh),
      watcher.onDidDelete(refresh),
      vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration(`${SECTION}.servers`) && refresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    ];
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

/** A target of one workspace folder, with its server when that still exists. */
export interface TargetNode {
  folder: vscode.WorkspaceFolder;
  target: ProjectTarget;
  server?: Host;
  isDefault: boolean;
}

export async function listTargets(folder: vscode.WorkspaceFolder): Promise<TargetNode[]> {
  const project = await readProject(folder);
  const servers = await listHosts(folder);
  return project.targets.map((target) => ({
    folder,
    target,
    server: servers.find((s) => s.id === target.server),
    isDefault: target.name === project.defaultTarget,
  }));
}

/** The target used when none is chosen: the one marked as default, or the only one. */
export function defaultTarget(targets: TargetNode[]): TargetNode | undefined {
  return targets.find((t) => t.isDefault) ?? (targets.length === 1 ? targets[0] : undefined);
}

export function serverAddress(server: ServerConfig): string {
  if (isFtp(server)) return `${server.type === 'ftp' ? 'ftp' : 'ftps'}://${server.username}@${server.host}:${server.port}`;
  return server.auth === 'sshConfig' ? `ssh ${server.sshHost}` : `${server.username}@${server.host}:${server.port}`;
}
