import * as path from 'node:path';
import * as vscode from 'vscode';
import { readProject, SECTION, type Host, type SecretStore } from './config.ts';
import { CancelledError, type Session } from './connection.ts';
import type { Connector } from './connector.ts';
import type { TransferHistory } from './history.ts';
import { excludeFilter, PathMapper } from './mapping.ts';
import { isOn, move, NOTHING, turn, type Selection } from './selection.ts';
import { listTargets, type ProjectState, type TargetNode } from './targets.ts';
import { DELETED, planUpload, upload, type Job } from './transfer.ts';

/** A connection stays open this long after an upload, so that the next save does not have to connect again. */
const IDLE_MS = 5 * 60_000;

/** A target with everything needed to tell which files it uploads. */
interface Rule {
  node: TargetNode;
  mapper: PathMapper;
  excluded: (relative: string) => boolean;
  selection: Selection;
}

/** Whether a target can receive a file, or something in a folder. */
function covers({ mapper, excluded }: Rule, file: string): boolean {
  return mapper.downloadRoots(file).length > 0 && !excluded(mapper.relative(file));
}

/** Path as it is kept in a selection. */
function relative(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string {
  return path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
}

function folderOf(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
  return uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
}

/**
 * Which files each target uploads on save. Kept in the workspace's storage on this computer,
 * so a shared project file never makes a teammate upload.
 */
export class OnSaveRules implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly storage: vscode.Memento;
  private readonly disposables: vscode.Disposable[];
  /** By workspace folder. */
  private rules = new Map<string, Rule[]>();
  /** Counts updates, so that a slow one never overwrites a newer one. */
  private latest = 0;

  constructor(storage: vscode.Memento, state: ProjectState) {
    this.storage = storage;
    this.disposables = [
      this.changed,
      state.onDidChange(() => this.reload()),
      vscode.workspace.onDidRenameFiles(({ files }) => this.follow(files)),
    ];
    void this.reload();
  }

  selection(folder: vscode.WorkspaceFolder, target: string): Selection {
    return this.selections(folder)[target] ?? NOTHING;
  }

  async setSelection(folder: vscode.WorkspaceFolder, target: string, selection: Selection): Promise<void> {
    await this.store(folder, { ...this.selections(folder), [target]: selection });
  }

  async renameTarget(folder: vscode.WorkspaceFolder, from: string, to: string): Promise<void> {
    const { [from]: selection, ...others } = this.selections(folder);
    if (selection && from !== to) await this.store(folder, { ...others, [to]: selection });
  }

  /** A target created later under the same name must start turned off. */
  async removeTarget(folder: vscode.WorkspaceFolder, target: string): Promise<void> {
    const { [target]: _, ...others } = this.selections(folder);
    await this.store(folder, others);
  }

  /** Targets that a file, or everything in a folder, goes to on save. */
  targetsOf(uri: vscode.Uri): TargetNode[] {
    const folder = folderOf(uri);
    return folder ? this.matching(this.rules.get(folder.uri.toString()) ?? [], folder, uri).map((r) => r.node) : [];
  }

  /** Like targetsOf, with the settings that are on disk now. */
  async currentRules(uri: vscode.Uri): Promise<Rule[]> {
    const folder = folderOf(uri);
    return folder ? this.matching(await this.load(folder), folder, uri) : [];
  }

  get hasTargets(): boolean {
    return [...this.rules.values()].some((rules) => rules.length > 0);
  }

  /** Paths of a selection that the target cannot receive. */
  async unreachable(folder: vscode.WorkspaceFolder, target: string): Promise<string[]> {
    const rule = (await this.load(folder)).find((r) => r.node.target.name === target);
    if (!rule || rule.selection.mode === 'off') return [];
    return rule.selection.on.filter((p) => !covers(rule, path.join(folder.uri.fsPath, p)));
  }

  /** Turns files on for one target. Returns its selection. */
  async turnOn({ folder, target }: TargetNode, uris: vscode.Uri[]): Promise<Selection> {
    const rule = (await this.load(folder)).find((r) => r.node.target.name === target.name);
    if (!rule) throw new Error(`The target "${target.name}" is not set up completely`);
    const outside = uris.find((uri) => !covers(rule, uri.fsPath));
    if (outside) {
      const name = vscode.workspace.asRelativePath(outside);
      const reason = rule.excluded(rule.mapper.relative(outside.fsPath)) ? 'is on the Exclude list' : `is not in a mapped folder of "${target.name}"`;
      throw new Error(`${name} ${reason}, so it cannot upload on save`);
    }
    const selection = uris.reduce((s, uri) => turn(s, relative(folder, uri), true), rule.selection);
    await this.setSelection(folder, target.name, selection);
    return selection;
  }

  /** Turns files off for every target they go to. */
  async turnOff(folder: vscode.WorkspaceFolder, uris: vscode.Uri[]): Promise<void> {
    const selections = Object.entries(this.selections(folder))
      .map(([name, selection]) => [name, uris.reduce((s, uri) => turn(s, relative(folder, uri), false), selection)]);
    await this.store(folder, Object.fromEntries(selections));
  }

  private matching(rules: Rule[], folder: vscode.WorkspaceFolder, uri: vscode.Uri): Rule[] {
    const file = relative(folder, uri);
    return rules.filter((rule) => rule.node.server && isOn(rule.selection, file) && covers(rule, uri.fsPath));
  }

  private key(folder: vscode.WorkspaceFolder): string {
    return `onSave:${folder.uri.toString()}`;
  }

  private selections(folder: vscode.WorkspaceFolder): Record<string, Selection> {
    return this.storage.get(this.key(folder), {});
  }

  private async store(folder: vscode.WorkspaceFolder, selections: Record<string, Selection>): Promise<void> {
    await this.storage.update(this.key(folder), selections);
    await this.reload();
  }

  private async load(folder: vscode.WorkspaceFolder): Promise<Rule[]> {
    const excluded = excludeFilter((await readProject(folder)).exclude);
    return (await listTargets(folder)).flatMap((node) => {
      try {
        const mapper = new PathMapper(folder.uri.fsPath, node.target);
        return [{ node, mapper, excluded, selection: this.selection(folder, node.target.name) }];
      } catch {
        // A target with invalid folders receives nothing; an upload to it explains why.
        return [];
      }
    });
  }

  private async reload(): Promise<void> {
    const run = ++this.latest;
    const folders = vscode.workspace.workspaceFolders ?? [];
    // A project file that cannot be read is reported in the sidebar.
    const loaded = await Promise.all(folders.map(async (f) => [f.uri.toString(), await this.load(f).catch(() => [])] as const));
    if (run !== this.latest) return;
    this.rules = new Map(loaded);
    this.changed.fire();
  }

  private async follow(files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]): Promise<void> {
    for (const { oldUri, newUri } of files) {
      const folder = folderOf(oldUri);
      if (!folder || folderOf(newUri) !== folder) continue;
      const selections = Object.entries(this.selections(folder));
      if (!selections.length) continue;
      const [from, to] = [relative(folder, oldUri), relative(folder, newUri)];
      await this.store(folder, Object.fromEntries(selections.map(([name, s]) => [name, move(s, from, to)])));
    }
  }

  dispose(): void {
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

export interface SaveResult {
  file: string;
  /** Name of the target. */
  target: string;
  status: 'uploading' | 'uploaded' | 'failed';
  /** Why it failed. */
  reason?: string;
}

/** Uploads of one target, one after another. */
interface Lane {
  /** Settings at the latest save. */
  rule: Rule;
  /** Saved files that still have to be uploaded. A file saved twice meanwhile goes once. */
  waiting: Set<string>;
  running: boolean;
  session?: Session;
  /** Server the session belongs to. */
  connectedTo?: string;
  idle?: NodeJS.Timeout;
}

const laneKey = ({ folder, target }: TargetNode) => `${folder.uri.toString()} ${target.name}`;

/** Uploads files when they are saved in the editor. */
export class OnSaveUploads implements vscode.Disposable {
  private readonly finished = new vscode.EventEmitter<SaveResult>();
  readonly onDidUpdate = this.finished.event;
  private readonly rules: OnSaveRules;
  private readonly connector: Connector;
  private readonly secrets: SecretStore;
  private readonly history: TransferHistory;
  private readonly lanes = new Map<string, Lane>();
  /** Saves that belong to a manual upload, which sends the file itself. */
  private readonly manual = new Set<string>();
  private readonly abort = new AbortController();
  private readonly disposables: vscode.Disposable[];

  constructor(rules: OnSaveRules, connector: Connector, secrets: SecretStore, history: TransferHistory) {
    this.rules = rules;
    this.connector = connector;
    this.secrets = secrets;
    this.history = history;
    this.disposables = [
      this.finished,
      vscode.workspace.onDidSaveTextDocument((doc) => this.saved(doc.uri)),
      vscode.workspace.onDidSaveNotebookDocument((doc) => this.saved(doc.uri)),
    ];
  }

  /** Saves a file that is about to be uploaded to a target, without uploading it there twice. */
  async saveFor(node: TargetNode, doc: vscode.TextDocument): Promise<boolean> {
    const key = `${laneKey(node)} ${doc.uri.fsPath}`;
    this.manual.add(key);
    try {
      return await doc.save();
    } finally {
      this.manual.delete(key);
    }
  }

  /** Uploads a file as it is on disk to its targets, as if it had just been saved. */
  retry(uri: vscode.Uri): Promise<void> {
    return this.saved(uri);
  }

  /** Reports a file that a manual upload has sent, so that an earlier result does not stay. */
  report({ target }: TargetNode, file: string, reason?: string): void {
    this.finished.fire({ file, target: target.name, status: reason ? 'failed' : 'uploaded', reason });
  }

  private async saved(uri: vscode.Uri): Promise<void> {
    const manual = new Set(this.manual);
    try {
      for (const rule of await this.rules.currentRules(uri)) {
        const key = laneKey(rule.node);
        if (manual.has(`${key} ${uri.fsPath}`)) continue;
        let lane = this.lanes.get(key);
        if (!lane) this.lanes.set(key, (lane = { rule, waiting: new Set(), running: false }));
        lane.rule = rule;
        lane.waiting.add(uri.fsPath);
        void this.run(lane);
      }
    } catch (e) {
      this.connector.log.error(`Upload on save: ${(e as Error).message}`);
      void vscode.window.showErrorMessage(`Easy Remote Files: upload on save failed. ${(e as Error).message}`);
    }
  }

  private async run(lane: Lane): Promise<void> {
    if (lane.running) return;
    lane.running = true;
    clearTimeout(lane.idle);
    while (lane.waiting.size && !this.abort.signal.aborted) {
      const files = [...lane.waiting];
      lane.waiting.clear();
      await this.upload(lane, files);
    }
    lane.running = false;
    lane.idle = setTimeout(() => this.disconnect(lane), IDLE_MS);
  }

  private async upload(lane: Lane, files: string[]): Promise<void> {
    const { log } = this.connector;
    const { target } = lane.rule.node;
    const names = files.map((f) => vscode.workspace.asRelativePath(f));
    const record = this.history.start(`${path.basename(files[0])}${files.length > 1 ? ` and ${files.length - 1} more` : ''} → ${target.name}`, 'upload');
    log.info(`── Upload on save to ${target.name}: ${names.join(', ')}`);
    for (const file of files) this.finished.fire({ file, target: target.name, status: 'uploading' });

    const errors = new Map<string, string>();
    try {
      for (const [job, error] of await this.send(lane, files)) {
        record.file(job, error);
        if (error) errors.set(job.local, error);
      }
    } catch (e) {
      const reason = e instanceof CancelledError ? 'The connection was cancelled' : (e as Error).message;
      for (const [i, file] of files.entries()) {
        record.problem(names[i], reason);
        errors.set(file, reason);
      }
      log.error(`FAILED ${names.join(', ')}: ${reason}`);
    }
    if (this.abort.signal.aborted) return;

    for (const file of files) this.report(lane.rule.node, file, errors.get(file));
    record.finish(errors.size ? 'failed' : 'succeeded', errors.size ? `${errors.size} failed on save` : 'uploaded on save');
    if (!errors.size) return;
    const [[first, reason]] = errors;
    const what = errors.size > 1 ? `${errors.size} files were` : `${vscode.workspace.asRelativePath(first)} was`;
    // Not awaited: the next save must not wait for an answer.
    void vscode.window.showErrorMessage(`Easy Remote Files: ${what} saved but not uploaded to ${target.name}: ${reason}`, 'Show Log')
      .then((choice) => choice && log.show(true));
  }

  /** Uploads the files and returns what happened to each. */
  private async send(lane: Lane, files: string[]): Promise<Map<Job, string | undefined>> {
    const { mapper, excluded } = lane.rule;
    const { signal } = this.abort;
    for (;;) {
      const reused = await this.connect(lane);
      const { fs } = lane.session!;
      const plan = await planUpload(files, mapper, excluded, signal);
      const results = new Map<Job, string | undefined>();
      // A saved file that is gone before its upload did not reach the server.
      const missing = plan.skipped.filter((s) => s.reason === DELETED);
      for (const { path: local, reason } of [...plan.failed, ...missing]) results.set({ local, remote: mapper.toRemote(local) ?? '' }, reason);
      await upload(plan, fs, { log: this.connector.log, signal, onProgress: () => {}, onFile: (job, error) => results.set(job, error) });
      if (!fs.closed || signal.aborted) return results;
      this.disconnect(lane);
      if (!reused) throw new Error('Connection to the server was lost');
      // An open connection can be dropped at any time, for example while the computer sleeps.
      this.connector.log.info('The connection was closed. Trying once more.');
    }
  }

  /** Makes sure the lane has a session with its server. Returns true when it already had one. */
  private async connect(lane: Lane): Promise<boolean> {
    const server: Host = lane.rule.node.server!;
    const { folder: _, ...config } = server;
    const wanted = JSON.stringify(config);
    if (lane.session && !lane.session.fs.closed && lane.connectedTo === wanted) return true;
    this.disconnect(lane);
    lane.session = await this.connector.open(server, await this.secrets.get(server));
    lane.connectedTo = wanted;
    if (!this.abort.signal.aborted) return false;
    this.disconnect(lane);
    throw new CancelledError();
  }

  private disconnect(lane: Lane): void {
    lane.session?.close();
    lane.session = undefined;
  }

  dispose(): void {
    this.abort.abort();
    for (const lane of this.lanes.values()) {
      clearTimeout(lane.idle);
      this.disconnect(lane);
    }
    vscode.Disposable.from(...this.disposables).dispose();
  }
}

/** File in the active tab, also when the focus is somewhere else. */
export function activeFile(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
  if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputNotebook || input instanceof vscode.TabInputCustom) return input.uri;
  return undefined;
}

const RESULT_MS = 5000;

/** Shows which files upload on save: a mark in the file list and on tabs, menu items, and a status bar item. */
export class OnSaveMarks implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri | undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private readonly rules: OnSaveRules;
  private readonly item = vscode.window.createStatusBarItem(`${SECTION}.onSave`, vscode.StatusBarAlignment.Left, -1);
  private readonly disposables: vscode.Disposable[];
  /**
   * Files VS Code has shown so far. Menus can only look a path up in a list, and a
   * file has to be visible before its menu can open.
   */
  private readonly shown = new Map<string, vscode.Uri>();
  private menuUpdate: NodeJS.Timeout | undefined;
  /** The last upload of each file, by target. */
  private readonly results = new Map<string, Map<string, SaveResult>>();
  /** File whose success is spelled out in the status bar for a moment. */
  private justUploaded: string | undefined;
  private justUploadedEnd: NodeJS.Timeout | undefined;

  constructor(rules: OnSaveRules, uploads: OnSaveUploads) {
    this.rules = rules;
    this.item.name = 'Easy Remote Files: Upload on Save';
    this.disposables = [
      this.changed,
      this.item,
      vscode.window.registerFileDecorationProvider(this),
      rules.onDidChange(() => {
        for (const file of this.results.keys()) if (!rules.targetsOf(vscode.Uri.file(file)).length) this.results.delete(file);
        this.changed.fire(undefined);
        this.updateMenus();
        this.updateItem();
      }),
      uploads.onDidUpdate((result) => this.showResult(result)),
      vscode.window.tabGroups.onDidChangeTabs(() => this.updateItem()),
      vscode.window.tabGroups.onDidChangeTabGroups(() => this.updateItem()),
    ];
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') return undefined;
    if (!this.shown.has(uri.fsPath)) {
      this.shown.set(uri.fsPath, uri);
      this.updateMenus();
    }
    const names = this.names(uri);
    if (!names) return undefined;
    const failed = this.failure(uri);
    return failed
      ? new vscode.FileDecoration('!', `Easy Remote Files: not uploaded to ${failed.target}: ${failed.reason}`, new vscode.ThemeColor('list.errorForeground'))
      : new vscode.FileDecoration('↑', `Easy Remote Files: uploads to ${names} on save`);
  }

  /** Results for the targets the file goes to now. */
  private resultsOf(uri: vscode.Uri): SaveResult[] {
    const results = this.results.get(uri.fsPath);
    return results ? this.rules.targetsOf(uri).flatMap((n) => results.get(n.target.name) ?? []) : [];
  }

  /** Why the last upload of a file failed, if it did. */
  failure(uri: vscode.Uri): SaveResult | undefined {
    return this.resultsOf(uri).find((r) => r.status === 'failed');
  }

  private status(uri: vscode.Uri): SaveResult['status'] | undefined {
    const results = this.resultsOf(uri);
    return (['uploading', 'failed', 'uploaded'] as const).find((status) => results.some((r) => r.status === status));
  }

  private names(uri: vscode.Uri): string {
    return this.rules.targetsOf(uri).map((n) => n.target.name).join(', ');
  }

  private updateMenus(): void {
    clearTimeout(this.menuUpdate);
    this.menuUpdate = setTimeout(() => {
      const on = [...this.shown.values()].filter((uri) => this.rules.targetsOf(uri).length);
      const paths = (uris: vscode.Uri[]) => uris.map((uri) => uri.fsPath);
      const having = (status: SaveResult['status']) => paths(on.filter((uri) => this.status(uri) === status));
      void vscode.commands.executeCommand('setContext', `${SECTION}.hasTargets`, this.rules.hasTargets);
      void vscode.commands.executeCommand('setContext', `${SECTION}.onSave`, paths(on));
      void vscode.commands.executeCommand('setContext', `${SECTION}.uploaded`, having('uploaded'));
      void vscode.commands.executeCommand('setContext', `${SECTION}.uploadFailed`, having('failed'));
    }, 30);
  }

  private showResult(result: SaveResult): void {
    const uri = vscode.Uri.file(result.file);
    // A manual upload also sends files that do not upload on save.
    if (!this.rules.targetsOf(uri).length) return;
    const results = this.results.get(result.file) ?? new Map<string, SaveResult>();
    this.results.set(result.file, results.set(result.target, result));
    clearTimeout(this.justUploadedEnd);
    this.justUploaded = result.status === 'uploaded' ? result.file : undefined;
    this.justUploadedEnd = setTimeout(() => {
      this.justUploaded = undefined;
      this.updateItem();
    }, RESULT_MS);
    this.changed.fire(uri);
    this.updateMenus();
    this.updateItem();
  }

  private updateItem(): void {
    const uri = activeFile();
    const nodes = uri ? this.rules.targetsOf(uri) : [];
    if (!uri || !nodes.length) return this.item.hide();
    const names = this.names(uri);
    const file = vscode.workspace.asRelativePath(uri);
    const status = this.status(uri);
    const failed = this.failure(uri);
    this.item.backgroundColor = status === 'failed' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    if (status === 'failed' && failed) {
      this.item.text = '$(error) Upload failed';
      this.item.tooltip = `Easy Remote Files\n${file} was not uploaded to ${failed.target}: ${failed.reason}\nClick to try again.`;
      this.item.command = { command: `${SECTION}.uploadOnSaveFailed`, title: 'Upload Failed…', arguments: [uri] };
      return this.item.show();
    }
    if (status === 'uploading') this.item.text = '$(sync~spin) Uploading…';
    else if (this.justUploaded === uri.fsPath) this.item.text = '$(check) Uploaded';
    else this.item.text = `$(easy-remote-files-on-save) on save: ${names}`;
    this.item.tooltip = `Easy Remote Files\nSaving ${file} uploads it to ${names}.\nClick to change this in the settings of the target.`;
    const [{ folder, target }] = nodes;
    this.item.command = {
      command: `${SECTION}.editTarget`,
      title: 'Edit Target…',
      arguments: [{ webviewSection: 'target', folder: folder.uri.toString(), id: target.name }],
    };
    this.item.show();
  }

  dispose(): void {
    clearTimeout(this.menuUpdate);
    clearTimeout(this.justUploadedEnd);
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
