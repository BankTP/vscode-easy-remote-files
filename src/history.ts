import * as vscode from 'vscode';
import type { Job } from './transfer.ts';

const MAX_RUNS = 50;
const MAX_FILES = 500;

type Status = 'running' | 'succeeded' | 'failed' | 'cancelled';

interface TransferredFile {
  label: string;
  detail: string;
  local?: string;
  error?: string;
}

/** One upload or download, updated while it runs. */
export class TransferRecord {
  status: Status = 'running';
  summary = '';
  readonly files: TransferredFile[] = [];
  hidden = 0;
  readonly startedAt = new Date();
  readonly id: number;
  readonly title: string;
  readonly direction: 'upload' | 'download';
  private readonly changed: () => void;

  constructor(id: number, title: string, direction: 'upload' | 'download', changed: () => void) {
    this.id = id;
    this.title = title;
    this.direction = direction;
    this.changed = changed;
  }

  file(job: Job, error?: string): void {
    this.add({ label: vscode.workspace.asRelativePath(job.local), detail: job.remote, local: job.local, error });
  }

  problem(path: string, error: string): void {
    this.add({ label: path, detail: path, error });
  }

  finish(status: Status, summary: string): void {
    this.status = status;
    this.summary = summary;
    this.changed();
  }

  private add(file: TransferredFile): void {
    // Failures are always listed, and come first.
    if (file.error) this.files.unshift(file);
    else if (this.files.length < MAX_FILES) this.files.push(file);
    else this.hidden++;
  }
}

/** The transfers of this window, newest first. The complete text stays in the output channel. */
export class TransferHistory implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  records: TransferRecord[] = [];
  private count = 0;

  start(title: string, direction: 'upload' | 'download'): TransferRecord {
    const record = new TransferRecord(++this.count, title, direction, () => this.changed.fire());
    this.records = [record, ...this.records].slice(0, MAX_RUNS);
    this.changed.fire();
    return record;
  }

  clear(): void {
    this.records = this.records.filter((r) => r.status === 'running');
    this.changed.fire();
  }

  dispose(): void {
    this.changed.dispose();
  }
}
