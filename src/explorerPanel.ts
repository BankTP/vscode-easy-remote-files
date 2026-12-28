import * as vscode from 'vscode';
import { SECTION } from './config.ts';
import type { RemoteExplorer } from './explorer.ts';
import type { ServerSessions } from './sessions.ts';
import type { ItemRef, Tab } from './sidebar.ts';
import { page } from './webview.ts';

/** Also in package.json: activation event and menu conditions. */
const PANEL = `${SECTION}.explorer`;

type Message = { type: 'ready' } | { type: 'tab' } | { type: 'run'; command: string; item?: ItemRef };

/** The tab in the editor area that shows the files on the servers. */
export class ExplorerPanel implements vscode.WebviewPanelSerializer, vscode.Disposable {
  private readonly extension: vscode.Uri;
  private readonly explorer: RemoteExplorer;
  private readonly sessions: ServerSessions;
  private readonly disposables: vscode.Disposable[];
  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  /** Counts updates, so that a slow one never overwrites a newer one. */
  private latest = 0;
  /** Line to bring into view, once the page is ready. */
  private wanted: string | undefined;

  constructor(extension: vscode.Uri, explorer: RemoteExplorer, sessions: ServerSessions) {
    this.extension = extension;
    this.explorer = explorer;
    this.sessions = sessions;
    this.disposables = [
      explorer.onDidChange(() => this.update()),
      vscode.window.registerWebviewPanelSerializer(PANEL, this),
    ];
  }

  /** Opens the tab, or brings it to the front, with a line of it in view. */
  async show(key?: string): Promise<void> {
    this.wanted = key;
    if (this.panel) this.panel.reveal();
    else this.use(vscode.window.createWebviewPanel(PANEL, 'Server Files', vscode.ViewColumn.Active, { retainContextWhenHidden: true, enableFindWidget: true }));
    await this.update();
  }

  /** Called when VS Code reopens the tab after a reload. */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    if (this.panel) panel.dispose();
    else this.use(panel);
  }

  private use(panel: vscode.WebviewPanel): void {
    this.panel = panel;
    this.ready = false;
    panel.iconPath = vscode.Uri.joinPath(this.extension, 'media', 'icon.png');
    this.sessions.setBrowsing(true);
    panel.onDidDispose(() => {
      this.panel = undefined;
      this.explorer.reset();
      this.sessions.setBrowsing(false);
    });
    panel.webview.options = { enableScripts: true, localResourceRoots: ['media', 'dist'].map((dir) => vscode.Uri.joinPath(this.extension, dir)) };
    panel.webview.onDidReceiveMessage((message: Message) => this.receive(message));
    panel.webview.html = page(panel.webview, this.extension, { styles: ['dist/codicon.css', 'media/sidebar.css'], script: 'media/sidebar.js' }, `
<div class="columns"><span>Name</span><span>Size</span><span>Modified</span></div>
<div id="content" class="wide" data-tab="files"></div>`);
  }

  private receive(message: Message): Thenable<unknown> | undefined {
    if (message.type === 'run') return vscode.commands.executeCommand(`${SECTION}.${message.command}`, message.item);
    if (message.type !== 'ready') return undefined;
    this.ready = true;
    return this.update();
  }

  private async update(): Promise<void> {
    if (!this.panel) return;
    const run = ++this.latest;
    const files: Tab = {
      rows: await this.explorer.rows(),
      tree: true,
      empty: { text: 'Add a server to see its files here.', action: { command: 'addServer', title: 'Add Server' } },
    };
    if (run !== this.latest || !this.panel) return;
    void this.panel.webview.postMessage({ type: 'tabs', tabs: { files }, show: this.wanted });
    // Messages sent before the page is ready are lost.
    if (this.ready) this.wanted = undefined;
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
