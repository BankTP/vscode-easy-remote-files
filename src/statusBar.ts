import * as vscode from 'vscode';
import { currentFolder, SECTION } from './config.ts';
import { defaultTarget, listTargets, serverAddress, type ProjectState } from './targets.ts';

/** Shows where "Upload to Default Target" goes. A click switches the default. */
export class DefaultTargetItem implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem(`${SECTION}.defaultTarget`, vscode.StatusBarAlignment.Left, 0);
  private readonly disposables: vscode.Disposable[];
  /** Counts updates, so that a slow one never overwrites a newer one. */
  private latest = 0;

  constructor(state: ProjectState) {
    this.item.name = 'Easy Remote Files: Default Target';
    this.item.command = `${SECTION}.setDefaultTarget`;
    this.disposables = [
      this.item,
      state.onDidChange(() => this.update()),
      // With several workspace folders the target follows the active file.
      vscode.window.onDidChangeActiveTextEditor(() => this.update()),
    ];
    void this.update();
  }

  private async update(): Promise<void> {
    const run = ++this.latest;
    const folder = currentFolder();
    // A project file that cannot be read is reported in the sidebar.
    const targets = folder ? await listTargets(folder).catch(() => []) : [];
    if (run !== this.latest) return;
    if (!targets.length) return this.item.hide();

    const node = defaultTarget(targets);
    if (!node) {
      this.item.text = '$(target) No default target';
      this.item.tooltip = 'Easy Remote Files: click to choose the default target';
    } else {
      this.item.text = `${node.server ? '$(target)' : '$(warning)'} ${node.target.name}`;
      this.item.tooltip = [
        'Easy Remote Files',
        `Default target: ${node.target.name}`,
        node.server ? `${node.server.name} (${serverAddress(node.server)})` : 'Server not found',
        node.target.remoteRoot,
        'Click to switch',
      ].join('\n');
    }
    this.item.show();
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
