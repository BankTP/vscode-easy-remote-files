import * as path from 'node:path';
import * as vscode from 'vscode';
import { currentFolder, deleteHost, deleteTarget, listHosts, readProject, saveHost, saveTarget, type Host, type ProjectTarget, type Scope, type SecretStore } from './config.ts';
import { CancelledError, DEFAULT_PORTS, isFtp, type Secrets, type ServerConfig } from './connection.ts';
import { sshConfigPath, type Connector } from './connector.ts';
import type { OnSaveRules } from './onSave.ts';
import type { RemoteFs } from './remoteFs.ts';
import type { Selection } from './selection.ts';
import { expandHome, listAliases, readSshConfig, resolveHost } from './sshConfig.ts';
import { page } from './webview.ts';

/** What the server form holds; an empty id means it was never saved. */
interface ServerDraft {
  server: ServerConfig;
  scope: Scope;
  /** Undefined keeps the stored value. */
  password?: string;
  passphrase?: string;
  savePassword: boolean;
}

/** What the project form holds. */
interface TargetDraft {
  /** Undefined for a new target. */
  previousName?: string;
  target: ProjectTarget;
  isDefault: boolean;
  exclude: string[];
  /** Undefined when it was not edited, so that a change made from a menu meanwhile is kept. */
  onSave?: Selection;
}

type Message =
  | { type: 'ready' }
  | { type: 'close' }
  | { type: 'saveServer' | 'testServer'; draft: ServerDraft }
  | { type: 'deleteServer'; id: string }
  | { type: 'saveTarget'; draft: TargetDraft }
  | { type: 'testTarget' | 'browseRemote' | 'detectRemote'; target: ProjectTarget }
  | { type: 'deleteTarget'; name: string }
  | { type: 'browseKey' }
  | { type: 'browseLocal'; field: string; base: string }
  | { type: 'browseOnSave'; kind: 'files' | 'folder' }
  | { type: 'resolveSsh'; host: string };

/** What to show when the panel opens. Without a page, an open panel stays as it is. */
export interface Focus {
  page?: 'servers' | 'project';
  folder?: vscode.WorkspaceFolder;
  /** An empty id opens the form for a new server. */
  serverId?: string;
  /** Preselected for a new server. */
  scope?: Scope;
  /** Tests the server once the form is loaded. */
  test?: boolean;
  /** The form was just saved, so its contents are replaced by what was stored. */
  saved?: boolean;
  /** Selects the name, so that a copy can be renamed at once. */
  rename?: boolean;
  /** An empty name opens the form for a new target. */
  targetName?: string;
  /** Server preselected for a new target. */
  targetServer?: string;
}

interface Services {
  connector: Connector;
  secrets: SecretStore;
  onSave: OnSaveRules;
}

export class ConfigPanel {
  private static current: ConfigPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly connector: Connector;
  private readonly secrets: SecretStore;
  private readonly onSave: OnSaveRules;
  private folder: vscode.WorkspaceFolder | undefined;
  /** Sent when the page has loaded. */
  private focus: Focus | undefined;

  static show(context: vscode.ExtensionContext, services: Services, focus: Focus): void {
    const existing = ConfigPanel.current;
    if (!existing) {
      ConfigPanel.current = new ConfigPanel(context, services, focus);
      return;
    }
    existing.panel.reveal();
    if (!focus.page) return;
    existing.folder = focus.folder ?? existing.folder;
    // A page that is still loading picks the focus up when it is ready.
    if (existing.focus) existing.focus = focus;
    else void existing.sendState(focus);
  }

  private constructor(context: vscode.ExtensionContext, { connector, secrets, onSave }: Services, focus: Focus) {
    this.connector = connector;
    this.secrets = secrets;
    this.onSave = onSave;
    this.focus = focus;
    this.folder = focus.folder ?? currentFolder();
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel('easyRemoteFiles.config', 'Easy Remote Files', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'icon.png');
    this.panel.onDidDispose(() => (ConfigPanel.current = undefined));
    this.panel.webview.onDidReceiveMessage((m: Message) => this.receive(m));
    this.panel.webview.html = page(this.panel.webview, context.extensionUri, { styles: ['media/panel.css'], script: 'media/panel.js' }, FORM);
  }

  /** Reloads an open form after a change made elsewhere. */
  static async refresh(): Promise<void> {
    await ConfigPanel.current?.sendState();
  }

  private post(message: object): void {
    void this.panel.webview.postMessage(message);
  }

  private async receive(message: Message): Promise<void> {
    try {
      await this.handle(message);
    } catch (e) {
      const cancelled = e instanceof CancelledError;
      if (!cancelled) this.connector.log.error((e as Error).message);
      this.post({ type: 'result', ok: false, text: cancelled ? 'Cancelled' : (e as Error).message });
    }
  }

  private async handle(message: Message): Promise<void> {
    switch (message.type) {
      case 'ready': {
        const focus = this.focus;
        this.focus = undefined;
        return this.sendState(focus);
      }
      case 'close':
        return this.panel.dispose();
      case 'saveServer':
        return this.saveServer(message.draft);
      case 'testServer':
        return this.testServer(message.draft);
      case 'deleteServer': {
        const host = await this.find(message.id);
        if (host && (await deleteHost(host, this.secrets, this.folder))) await this.sendState();
        return;
      }
      case 'saveTarget':
        return this.saveTarget(message.draft);
      case 'testTarget':
        return this.testTarget(message.target);
      case 'deleteTarget':
        if (!this.folder || !(await deleteTarget(this.folder, message.name))) return;
        await this.onSave.removeTarget(this.folder, message.name);
        return this.sendState();
      case 'detectRemote':
        return this.withTargetServer(message.target, async (fs) => this.post({ type: 'remoteRoot', path: await fs.home() }));
      case 'browseRemote':
        return this.withTargetServer(message.target, async (fs) => {
          const chosen = await browseRemote(fs, message.target.remoteRoot);
          this.post(chosen ? { type: 'remoteRoot', path: chosen } : { type: 'result', ok: true, text: '' });
        });
      case 'browseKey': {
        const [file] = (await vscode.window.showOpenDialog({
          title: 'Easy Remote Files: choose the private key',
          defaultUri: vscode.Uri.file(expandHome('~/.ssh')),
        })) ?? [];
        if (file) this.post({ type: 'keyPath', path: collapseHome(file.fsPath) });
        return;
      }
      case 'browseLocal':
        return this.browseLocal(message.field, message.base);
      case 'browseOnSave':
        return this.browseOnSave(message.kind);
      case 'resolveSsh':
        return this.post({ type: 'sshPreview', host: message.host, text: describeSshHost(message.host) });
    }
  }

  /** With a focus, the page it names is reloaded; unsaved edits elsewhere in the form are kept. */
  private async sendState({ folder: _, ...focus }: Focus = {}): Promise<void> {
    const hosts = await listHosts(this.folder);
    const project = this.folder && (await readProject(this.folder));
    let sshHosts: string[] = [];
    try {
      sshHosts = listAliases(readSshConfig(expandHome(sshConfigPath())));
    } catch (e) {
      this.connector.log.warn(`Cannot read the SSH config: ${(e as Error).message}`);
    }
    const stored: Record<string, { password: boolean; passphrase: boolean }> = {};
    for (const host of hosts) {
      const secrets = await this.secrets.get(host);
      stored[host.id] = { password: Boolean(secrets.password), passphrase: Boolean(secrets.passphrase) };
    }
    this.post({
      type: 'state',
      servers: hosts.map(({ folder, ...server }) => ({ ...server, scope: folder ? 'project' : 'shared' })),
      stored,
      focus,
      project,
      onSave: Object.fromEntries(project?.targets.map((t) => [t.name, this.onSave.selection(this.folder!, t.name)]) ?? []),
      sshHosts,
      sshConfigPath: sshConfigPath(),
      folder: this.folder?.uri.toString(),
      folderPath: this.folder?.uri.fsPath,
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({ uri: f.uri.toString(), name: f.name })),
    });
  }

  private async saveServer(draft: ServerDraft): Promise<void> {
    const server = validServer(draft.server);
    if (!server.name) throw new Error('Enter a name for the server');
    const previous = await this.find(server.id);
    const secrets = draft.savePassword ? await this.draftSecrets({ ...draft, server }) : {};
    const host = await saveHost({ server, scope: draft.scope, secrets }, previous, this.folder, this.secrets);
    if (!host) throw new CancelledError();
    await this.sendState({ page: 'servers', serverId: host.id, saved: true });
    this.post({ type: 'result', ok: true, text: 'Saved' });
  }

  private async saveTarget({ previousName, target, isDefault, exclude, onSave }: TargetDraft): Promise<void> {
    if (!this.folder) throw new Error('Open a folder first');
    await saveTarget(this.folder, target, previousName, { isDefault, exclude });
    if (previousName) await this.onSave.renameTarget(this.folder, previousName, target.name);
    if (onSave) await this.onSave.setSelection(this.folder, target.name, onSave);
    const unreachable = await this.onSave.unreachable(this.folder, target.name);
    await this.sendState({ page: 'project', targetName: target.name, saved: true });
    this.post(unreachable.length
      ? { type: 'result', ok: true, warn: true, text: `Saved. These will not upload on save, because they are excluded or not in a mapped folder: ${unreachable.join(', ')}` }
      : { type: 'result', ok: true, text: 'Saved' });
  }

  private async find(id: string): Promise<Host | undefined> {
    return id ? (await listHosts(this.folder)).find((h) => h.id === id) : undefined;
  }

  /** Typed values win; blank ones fall back to what is stored. */
  private async draftSecrets(draft: ServerDraft): Promise<Secrets> {
    const previous = await this.find(draft.server.id);
    const stored: Secrets = previous ? await this.secrets.get({ ...draft.server, folder: previous.folder }) : {};
    if (draft.server.auth === 'password') return { password: draft.password ?? stored.password };
    if (draft.server.auth === 'key') return { passphrase: draft.passphrase ?? stored.passphrase };
    return {};
  }

  private async withRemote(server: ServerConfig, secrets: Secrets, use: (fs: RemoteFs, address: string) => Promise<void>): Promise<void> {
    const session = await this.connector.open(server, secrets);
    try {
      await use(session.fs, session.address);
    } finally {
      session.close();
    }
  }

  /** Connects with the saved server of a target. */
  private async withTargetServer(target: ProjectTarget, use: (fs: RemoteFs, address: string) => Promise<void>): Promise<void> {
    const server = await this.find(target.server);
    if (!server) throw new Error('Choose a server');
    return this.withRemote(server, await this.secrets.get(server), use);
  }

  private async testServer(draft: ServerDraft): Promise<void> {
    const server = validServer(draft.server);
    server.name ||= server.sshHost || server.host;
    return this.withRemote(server, await this.draftSecrets({ ...draft, server }), async (fs, address) => {
      this.reportTest(`Connection to ${address} succeeded. Home folder: ${await fs.home()}`, true);
    });
  }

  private testTarget(target: ProjectTarget): Promise<void> {
    if (!target.remoteRoot) throw new Error('Enter the server root');
    return this.withTargetServer(target, async (fs, address) => {
      const found = (await fs.stat(target.remoteRoot))?.type === 'dir';
      const root = found ? `Server root ${target.remoteRoot} exists.` : `Server root ${target.remoteRoot} was not found. It will be created on the first upload.`;
      this.reportTest(`Connection to ${address} succeeded.\n${root}`, found);
    });
  }

  private reportTest(text: string, ok: boolean): void {
    this.connector.log.info(`Test connection: ${text.replace('\n', ' ')}`);
    this.post({ type: 'result', ok: true, warn: !ok, text });
  }

  private async browseOnSave(kind: 'files' | 'folder'): Promise<void> {
    if (!this.folder) throw new Error('Open a folder first');
    const root = this.folder.uri;
    const chosen = (await vscode.window.showOpenDialog({
      title: kind === 'files' ? 'Easy Remote Files: choose files to upload on save' : 'Easy Remote Files: choose a folder to upload on save',
      canSelectFiles: kind === 'files',
      canSelectFolders: kind === 'folder',
      canSelectMany: true,
      defaultUri: root,
    })) ?? [];
    if (!chosen.length) return;
    this.post({ type: 'onSavePaths', paths: chosen.map((uri) => relativeTo(root.fsPath, uri.fsPath)) });
  }

  private async browseLocal(field: string, base: string): Promise<void> {
    if (!this.folder) throw new Error('Open a folder first');
    const root = path.join(this.folder.uri.fsPath, base || '.');
    const [chosen] = (await vscode.window.showOpenDialog({
      title: 'Easy Remote Files: choose a folder in the project',
      canSelectFiles: false,
      canSelectFolders: true,
      defaultUri: vscode.Uri.file(root),
    })) ?? [];
    if (!chosen) return;
    this.post({ type: 'localPath', field, path: relativeTo(root, chosen.fsPath) });
  }
}

function relativeTo(root: string, chosen: string): string {
  const relative = path.relative(root, chosen).split(path.sep).join('/');
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) throw new Error(`Choose something inside ${root}`);
  return relative;
}

function validServer(input: ServerConfig): ServerConfig {
  const { id, type } = input;
  const auth = isFtp(input) ? 'password' : input.auth;
  const server: ServerConfig = {
    id,
    name: input.name.trim(),
    type,
    auth,
    host: input.host.trim(),
    port: Number(input.port) || DEFAULT_PORTS[type],
    username: input.username.trim(),
  };
  if (auth === 'sshConfig') {
    server.sshHost = input.sshHost?.trim();
    if (!server.sshHost) throw new Error('Choose a host from the SSH config');
    return server;
  }
  if (!server.host) throw new Error('Enter the host');
  if (server.port < 1 || server.port > 65535) throw new Error('The port must be between 1 and 65535');
  if (!server.username) throw new Error('Enter the user name');
  if (auth === 'key') {
    server.keyPath = input.keyPath?.trim();
    if (!server.keyPath) throw new Error('Choose the private key file');
  }
  return server;
}

/** Keeps key paths valid for teammates when a host is saved in the project. */
function collapseHome(file: string): string {
  const relative = path.relative(expandHome('~'), file);
  return relative.startsWith('..') || path.isAbsolute(relative) ? file : `~/${relative.split(path.sep).join('/')}`;
}

function describeSshHost(alias: string): string {
  if (!alias.trim()) return '';
  try {
    const host = resolveHost(readSshConfig(expandHome(sshConfigPath())), alias);
    const via = host.proxyJump.length ? ` via ${host.proxyJump.join(', ')}` : host.proxyCommand ? ' via ProxyCommand' : '';
    return `${host.username}@${host.host}:${host.port}${via}`;
  } catch (e) {
    return (e as Error).message;
  }
}

async function browseRemote(fs: RemoteFs, start: string): Promise<string | undefined> {
  let dir = start && (await fs.stat(start))?.type === 'dir' ? start : await fs.home();
  for (;;) {
    let names: string[] = [];
    let problem = '';
    try {
      const entries = await fs.list(dir);
      names = entries.filter((e) => e.type === 'dir' || e.type === 'symlink').map((e) => e.name).sort();
    } catch (e) {
      problem = (e as Error).message;
    }
    const items: (vscode.QuickPickItem & { go?: string })[] = [
      { label: '$(check) Use this folder', description: dir },
      ...(dir === '/' ? [] : [{ label: '$(arrow-up) ..', go: path.posix.dirname(dir) }]),
      ...names.map((name) => ({ label: `$(folder) ${name}`, go: path.posix.join(dir, name) })),
    ];
    const choice = await vscode.window.showQuickPick(items, {
      title: `Easy Remote Files: server folder ${dir}`,
      placeHolder: problem || 'Open a folder, or use the current one',
      ignoreFocusOut: true,
    });
    if (!choice) return undefined;
    if (!choice.go) return dir;
    dir = choice.go;
  }
}

const FORM = `
<header><h1 id="title"></h1><span id="kind"></span></header>

<div class="page" id="page-servers">
  <main>
    <div id="noServer"><p>Add a server to get started. Every project can then use it.</p><button type="button" id="addServer">Add Server</button></div>
    <form id="serverForm" hidden autocomplete="off">
      <section>
        <label for="name">Name</label><input id="name" placeholder="Production">
        <label for="scope">Available in</label>
        <div><select id="scope"><option value="shared">All projects</option><option value="project">This project only</option></select><p class="hint" id="scopeHint"></p></div>
        <label for="type">Type</label>
        <div>
          <select id="type">
            <option value="sftp">SFTP (over SSH)</option>
            <option value="ftps">FTPS (FTP over TLS)</option>
            <option value="ftps-implicit">FTPS, implicit TLS (older servers)</option>
            <option value="ftp">FTP (not encrypted)</option>
          </select>
          <p class="hint warn" id="typeHint">Your password and files can be read by others on the network. Choose FTPS if the server supports it.</p>
        </div>
        <label for="auth" data-type="sftp">Authentication</label>
        <select id="auth" data-type="sftp">
          <option value="password">Password</option>
          <option value="key">Key file (OpenSSH or PuTTY)</option>
          <option value="sshConfig">SSH config</option>
        </select>

        <label for="host" data-auth="password key">Host</label>
        <div class="row" data-auth="password key">
          <input id="host" placeholder="example.com"><label for="port">Port</label><input id="port" type="number" min="1" max="65535">
        </div>
        <label for="username" data-auth="password key">User name</label><input id="username" data-auth="password key">
        <label for="password" data-auth="password">Password</label><input id="password" type="password" data-auth="password">
        <label for="keyPath" data-auth="key">Private key</label>
        <div class="row" data-auth="key"><input id="keyPath" placeholder="~/.ssh/id_ed25519"><button type="button" id="browseKey" class="secondary">Browse…</button></div>
        <label for="passphrase" data-auth="key">Passphrase</label><input id="passphrase" type="password" data-auth="key">
        <span data-auth="password key"></span>
        <label class="check" data-auth="password key"><input id="savePassword" type="checkbox"> Save in the system's secret storage</label>

        <label for="sshHost" data-auth="sshConfig">SSH host</label>
        <div data-auth="sshConfig"><input id="sshHost" list="sshHosts" placeholder="Choose or type a Host alias"><datalist id="sshHosts"></datalist><p class="hint" id="sshPreview"></p></div>
      </section>
      <footer>
        <button type="submit">Save</button>
        <button type="button" id="testServer" class="secondary">Test Connection</button>
        <button type="button" id="useServer" class="secondary">Use in This Project…</button>
        <button type="button" id="deleteServer" class="secondary">Delete</button>
        <output></output>
      </footer>
    </form>
  </main>
</div>

<div class="page" id="page-project" hidden>
  <main>
    <div id="noTarget"><p></p><button type="button" id="addTarget">Add Target</button></div>
    <form id="targetForm" hidden autocomplete="off">
      <section>
        <label for="targetServer">Server</label>
        <div class="row"><select id="targetServer"></select><button type="button" id="editServer" class="secondary"></button></div>
        <label for="targetName">Target name</label><input id="targetName">
        <label for="localRoot">Project root</label>
        <div><div class="row"><input id="localRoot" placeholder="Workspace folder"><button type="button" id="browseLocalRoot" class="secondary">Browse…</button></div><p class="hint" id="localRootFull"></p></div>
        <label for="remoteRoot">Server root</label>
        <div class="row"><input id="remoteRoot" placeholder="/var/www/app"><button type="button" id="browseRemote" class="secondary">Browse…</button><button type="button" id="detectRemote" class="secondary" title="Use the home folder on the server">Autodetect</button></div>
        <div class="wide">
          <h3>Folder mappings</h3>
          <table><thead><tr><th>Local path (in project root)</th><th>Server path (in server root)</th><th></th></tr></thead><tbody id="rows"></tbody></table>
          <button type="button" id="addRow" class="secondary">+ Add mapping</button>
          <p class="hint">"/" is the root itself. When several mappings match a file, the most specific one is used.</p>
        </div>
        <label for="exclude">Exclude</label>
        <div><textarea id="exclude" rows="4" spellcheck="false"></textarea><p class="hint">One name or path per line, for all targets of this project. * and ? are wildcards.</p></div>
        <span class="label" id="onSaveLabel">Upload on save</span>
        <div id="onSave" role="radiogroup" aria-labelledby="onSaveLabel">
          <label class="check"><input type="radio" name="onSaveMode" value="off"> Off</label>
          <label class="check"><input type="radio" name="onSaveMode" value="selected"> Selected files</label>
          <label class="check"><input type="radio" name="onSaveMode" value="all"> All mapped files</label>
          <div id="onSaveList">
            <div id="onSavePaths"></div>
            <div class="row" id="onSaveAdd"><button type="button" id="addOnSaveFiles" class="secondary">+ Add Files…</button><button type="button" id="addOnSaveFolder" class="secondary">+ Add Folder…</button></div>
          </div>
          <p class="hint">Saving a file in VS Code replaces the server's copy without asking. This choice stays on this computer and is not written to the project file.</p>
        </div>
        <span></span><label class="check"><input id="isDefault" type="checkbox"> Default target of this project</label>
      </section>
      <footer>
        <button type="submit">Save</button>
        <button type="button" id="testTarget" class="secondary">Test Connection</button>
        <button type="button" id="deleteTarget" class="secondary">Delete</button>
        <output></output>
      </footer>
    </form>
  </main>
</div>`;
