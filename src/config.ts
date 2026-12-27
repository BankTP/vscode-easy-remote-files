import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DEFAULT_PORTS, isFtp, type Secrets, type ServerConfig } from './connection.ts';
import { PathMapper, type Target } from './mapping.ts';

export const SECTION = 'easyRemoteFiles';
export const PROJECT_FILE = path.join('.vscode', 'easy-remote-files.json');
// Names used up to version 0.5; their contents are moved to the names above.
const LEGACY_SECTION = 'sftpDeployment';
const LEGACY_PROJECT_FILE = path.join('.vscode', 'sftp-deployment.json');
const DEFAULT_EXCLUDE = ['.git', '.svn', '.hg', '.DS_Store', '.vscode', 'node_modules'];

/** Ids of project hosts carry this prefix, so a project file can never stand in for a shared host. */
const PROJECT_PREFIX = 'project:';

export type Scope = 'shared' | 'project';

/** A server and where it is defined: in a project when `folder` is set, else in the user settings. */
export interface Host extends ServerConfig {
  folder?: vscode.WorkspaceFolder;
}

/** Where a project goes on a server. Several targets, in one project or many, can use the same server. */
export interface ProjectTarget extends Target {
  /** Unique in the project. */
  name: string;
  /** Id of the server. */
  server: string;
}

/** Per-project settings, stored in .vscode/easy-remote-files.json. */
export interface ProjectConfig {
  /** Name of the target used when none is chosen. */
  defaultTarget?: string;
  exclude: string[];
  /** Servers that exist only in this project. */
  servers: ServerConfig[];
  targets: ProjectTarget[];
}

export function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration(SECTION);
}

/** Moves user settings saved under the old section name. */
export async function migrateSettings(): Promise<void> {
  const legacy = vscode.workspace.getConfiguration(LEGACY_SECTION);
  for (const key of ['servers', 'sshConfigPath', 'showLog', 'confirmOverwrite']) {
    const value = legacy.inspect(key)?.globalValue;
    if (value === undefined) continue;
    if (settings().inspect(key)?.globalValue === undefined) await settings().update(key, value, vscode.ConfigurationTarget.Global);
    await legacy.update(key, undefined, vscode.ConfigurationTarget.Global);
  }
}

export function getSharedServers(): ServerConfig[] {
  return settings().get<ServerConfig[]>('servers', []).filter((s) => s && typeof s.id === 'string');
}

async function saveSharedServers(servers: ServerConfig[]): Promise<void> {
  await settings().update('servers', servers, vscode.ConfigurationTarget.Global);
}

/** Shared hosts followed by those of the given project. */
export async function listHosts(folder: vscode.WorkspaceFolder | undefined): Promise<Host[]> {
  const own = folder ? (await readProject(folder)).servers : [];
  return [...getSharedServers(), ...own.map((s) => ({ ...s, folder }))];
}

/** Workspace folder of the active file, or the first one. */
export function currentFolder(): vscode.WorkspaceFolder | undefined {
  const active = vscode.window.activeTextEditor?.document.uri;
  return (active && vscode.workspace.getWorkspaceFolder(active)) ?? vscode.workspace.workspaceFolders?.[0];
}

function newServerId(name: string, scope: Scope, taken: string[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'server';
  const base = scope === 'project' ? PROJECT_PREFIX + slug : slug;
  let id = base;
  for (let n = 2; taken.includes(id); n++) id = `${base}-${n}`;
  return id;
}

async function readProjectFile(folder: vscode.WorkspaceFolder): Promise<string | undefined> {
  const file = path.join(folder.uri.fsPath, PROJECT_FILE);
  const ignoreMissing = (e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  };
  const text = await fs.readFile(file, 'utf8').catch(ignoreMissing);
  if (text !== undefined) return text;
  await fs.rename(path.join(folder.uri.fsPath, LEGACY_PROJECT_FILE), file).catch(ignoreMissing);
  return fs.readFile(file, 'utf8').catch(ignoreMissing);
}

export async function readProject(folder: vscode.WorkspaceFolder): Promise<ProjectConfig> {
  const text = await readProjectFile(folder);
  if (text === undefined) return { exclude: [...DEFAULT_EXCLUDE], servers: [], targets: [] };
  try {
    const raw = JSON.parse(text) as Partial<ProjectConfig> & LegacyProject;
    const servers = (raw.servers ?? []).map(projectServer);
    const { targets, defaultTarget } = Array.isArray(raw.targets) ? raw as Partial<ProjectConfig> : fromLegacy(raw, servers);
    return {
      defaultTarget,
      exclude: (raw.exclude ?? DEFAULT_EXCLUDE).map(String),
      servers,
      targets: (targets ?? []).map((t) => ({
        name: String(t.name),
        server: String(t.server),
        localRoot: String(t.localRoot ?? ''),
        remoteRoot: String(t.remoteRoot ?? ''),
        mappings: (t.mappings ?? []).map((m) => ({ local: String(m.local), remote: String(m.remote) })),
      })),
    };
  } catch (e) {
    throw new Error(`${PROJECT_FILE} is not valid: ${(e as Error).message}`);
  }
}

/** Up to version 0.6 a project had one unnamed target per server, stored by server id. */
interface LegacyProject {
  defaultServer?: string;
  targets?: Record<string, Target> | ProjectTarget[];
}

function fromLegacy(raw: LegacyProject, servers: ServerConfig[]): Pick<ProjectConfig, 'targets' | 'defaultTarget'> {
  const known = [...getSharedServers(), ...servers];
  const targets = Object.entries((raw.targets ?? {}) as Record<string, Target>)
    .map(([id, target]) => ({ ...target, server: id, name: known.find((s) => s.id === id)?.name ?? id }));
  return { targets, defaultTarget: targets.find((t) => t.server === raw.defaultServer)?.name };
}

function projectServer(raw: Partial<ServerConfig>): ServerConfig {
  const id = String(raw.id ?? raw.name ?? '');
  const type = raw.type && Object.hasOwn(DEFAULT_PORTS, raw.type) ? raw.type : 'sftp';
  const auth = type === 'sftp' && (raw.auth === 'key' || raw.auth === 'sshConfig') ? raw.auth : 'password';
  return {
    id: id.startsWith(PROJECT_PREFIX) ? id : PROJECT_PREFIX + id,
    name: String(raw.name ?? id),
    type,
    auth,
    host: String(raw.host ?? ''),
    port: Number(raw.port) || DEFAULT_PORTS[type],
    username: String(raw.username ?? ''),
    ...(auth === 'key' && { keyPath: String(raw.keyPath ?? '') }),
    ...(auth === 'sshConfig' && { sshHost: String(raw.sshHost ?? '') }),
  };
}

export async function saveProject(folder: vscode.WorkspaceFolder, config: ProjectConfig): Promise<void> {
  const file = path.join(folder.uri.fsPath, PROJECT_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(config, null, 2)}\n`);
}

interface StoredSecrets extends Secrets {
  /** Connection the secret was entered for. */
  for?: string;
}

/** Passwords and passphrases, in the operating system's secret storage. */
export class SecretStore {
  private readonly storage: vscode.SecretStorage;

  constructor(storage: vscode.SecretStorage) {
    this.storage = storage;
  }

  async get(host: Host): Promise<Secrets> {
    const text = await this.storage.get(secretKey(host));
    if (!text) return {};
    const { for: savedFor, ...secrets } = JSON.parse(text) as StoredSecrets;
    // A project file can change with a git pull; its password must not follow to another server.
    return host.folder && savedFor !== connectionOf(host) ? {} : secrets;
  }

  async set(host: Host, secrets: Secrets): Promise<void> {
    if (!secrets.password && !secrets.passphrase) return this.delete(host);
    await this.storage.store(secretKey(host), JSON.stringify({ ...secrets, for: connectionOf(host) } satisfies StoredSecrets));
  }

  async delete(host: Host): Promise<void> {
    await this.storage.delete(secretKey(host));
  }
}

function secretKey({ id, folder }: Host): string {
  return folder ? `project:${folder.uri.toString()}:${id}` : `server:${id}`;
}

function connectionOf(host: Host): string {
  const connection = [host.auth, host.host, host.port, host.username, host.keyPath ?? ''];
  // A password entered for an encrypted connection must not be sent over plain FTP either.
  return JSON.stringify(isFtp(host) ? [...connection, host.type] : connection);
}

/**
 * Creates or updates a server, or moves it between the user settings and the project.
 * Returns undefined when the user cancels.
 */
export async function saveHost(
  edit: { server: ServerConfig; scope: Scope; secrets: Secrets },
  previous: Host | undefined,
  folder: vscode.WorkspaceFolder | undefined,
  store: SecretStore,
): Promise<Host | undefined> {
  const { scope } = edit;
  if (scope === 'project' && !folder) throw new Error('Open a folder to save a server in the project');
  const hosts = await listHosts(folder);
  if (hosts.some((h) => h.name === edit.server.name && h.id !== previous?.id)) {
    throw new Error(`Another server is already named "${edit.server.name}"`);
  }
  const moved = previous && scopeOf(previous) !== scope;
  if (moved && scope === 'project') {
    const choice = await vscode.window.showWarningMessage(
      `Easy Remote Files: Move "${previous.name}" into this project only?`,
      { modal: true, detail: 'Other projects that use this server will no longer see it.' },
      'Move',
    );
    if (!choice) return undefined;
  }

  const server: ServerConfig = {
    ...edit.server,
    id: previous && !moved ? previous.id : newServerId(edit.server.name, scope, hosts.map((h) => h.id)),
  };
  const host: Host = scope === 'project' ? { ...server, folder } : server;
  const shared = withServer(getSharedServers(), previous?.id, scope === 'shared' ? server : undefined);

  // The new copy is written before the old one is removed, so an error never loses the server.
  if (scope === 'shared') await saveSharedServers(shared);
  if (folder && (scope === 'project' || moved)) {
    const project = await readProject(folder);
    project.servers = withServer(project.servers, previous?.id, scope === 'project' ? server : undefined);
    if (moved) for (const target of project.targets) if (target.server === previous.id) target.server = server.id;
    await saveProject(folder, project);
  }
  if (moved && scope === 'project') await saveSharedServers(shared);
  await store.set(host, edit.secrets);
  if (moved) await store.delete(previous);
  return host;
}

/** Copies a server, with its saved password, next to the original. */
export async function duplicateHost(host: Host, folder: vscode.WorkspaceFolder | undefined, store: SecretStore): Promise<Host | undefined> {
  const { folder: own, ...server } = host;
  const where = own ?? folder;
  const name = copyName(host.name, (await listHosts(where)).map((h) => h.name));
  return saveHost({ server: { ...server, name }, scope: scopeOf(host), secrets: await store.get(host) }, undefined, where, store);
}

/** Copies a target below the original and returns the name of the copy. */
export async function duplicateTarget(folder: vscode.WorkspaceFolder, name: string): Promise<string> {
  const project = await readProject(folder);
  const index = project.targets.findIndex((t) => t.name === name);
  if (index < 0) throw new Error(`The target "${name}" no longer exists`);
  const copy = { ...project.targets[index], name: copyName(name, project.targets.map((t) => t.name)) };
  project.targets.splice(index + 1, 0, copy);
  await saveProject(folder, project);
  return copy.name;
}

function copyName(name: string, taken: string[]): string {
  let copy = `${name} copy`;
  for (let n = 2; taken.includes(copy); n++) copy = `${name} copy ${n}`;
  return copy;
}

/** Creates a target, or replaces the one called `previousName`. */
export async function saveTarget(
  folder: vscode.WorkspaceFolder,
  target: ProjectTarget,
  previousName: string | undefined,
  options: { isDefault: boolean; exclude: string[] },
): Promise<void> {
  if (!target.name) throw new Error('Enter a name for the target');
  if (!(await listHosts(folder)).some((h) => h.id === target.server)) throw new Error('Choose a server');
  if (!target.remoteRoot) throw new Error('Enter the server root');
  new PathMapper(folder.uri.fsPath, target);

  const project = await readProject(folder);
  if (target.name !== previousName && project.targets.some((t) => t.name === target.name)) {
    throw new Error(`Another target is already named "${target.name}"`);
  }
  const index = project.targets.findIndex((t) => t.name === previousName);
  project.targets = index < 0 ? [...project.targets, target] : project.targets.with(index, target);
  if (options.isDefault) project.defaultTarget = target.name;
  else if (project.defaultTarget === previousName) delete project.defaultTarget;
  project.exclude = options.exclude;
  await saveProject(folder, project);
}

/** Deletes a target after confirmation. Returns false when the user keeps it. */
export async function deleteTarget(folder: vscode.WorkspaceFolder, name: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `Easy Remote Files: Delete the target "${name}" from this project?`,
    { modal: true, detail: 'Its roots and mappings are deleted. The server stays in the Servers list, and no files are deleted.' },
    'Delete',
  );
  if (!choice) return false;
  const project = await readProject(folder);
  project.targets = project.targets.filter((t) => t.name !== name);
  if (project.defaultTarget === name) delete project.defaultTarget;
  await saveProject(folder, project);
  return true;
}

export function scopeOf(host: Host): Scope {
  return host.folder ? 'project' : 'shared';
}

/** Replaces the server with the given id, or appends; without a replacement it is removed. */
function withServer(servers: ServerConfig[], id: string | undefined, replacement: ServerConfig | undefined): ServerConfig[] {
  const index = servers.findIndex((s) => s.id === id);
  if (!replacement) return servers.filter((s) => s.id !== id);
  return index < 0 ? [...servers, replacement] : servers.with(index, replacement);
}

/** Deletes a server after confirmation. Returns false when the user keeps it. */
export async function deleteHost(host: Host, store: SecretStore, folder: vscode.WorkspaceFolder | undefined): Promise<boolean> {
  const projectFolder = host.folder ?? folder;
  const project = projectFolder && (await readProject(projectFolder));
  const users = project?.targets.filter((t) => t.server === host.id).map((t) => `"${t.name}"`) ?? [];
  const choice = await vscode.window.showWarningMessage(
    `Easy Remote Files: Delete the server "${host.name}"?`,
    {
      modal: true,
      detail: [
        host.folder ? 'It is removed from this project, with its saved password.' : 'It is removed from all projects, with its saved password.',
        users.length ? `These targets in this project will need another server: ${users.join(', ')}.` : '',
        'Nothing changes on the server itself.',
      ].filter(Boolean).join(' '),
    },
    'Delete',
  );
  if (!choice) return false;
  if (host.folder && project) await saveProject(host.folder, { ...project, servers: withServer(project.servers, host.id, undefined) });
  else await saveSharedServers(withServer(getSharedServers(), host.id, undefined));
  await store.delete(host);
  return true;
}
