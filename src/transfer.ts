import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { PathMapper } from './mapping.ts';
import type { RemoteFs } from './remoteFs.ts';

export interface Job {
  local: string;
  remote: string;
}

export interface Plan {
  files: Job[];
  /** Folders to create at the destination, so empty folders are kept. */
  dirs: string[];
  /** Paths left out, with the reason. */
  skipped: { path: string; reason: string }[];
  /** Selected paths that could not be read. */
  failed: { path: string; reason: string }[];
}

export interface Result {
  ok: number;
  failed: number;
  bytes: number;
  cancelled: boolean;
}

export interface TransferLog {
  info(message: string): void;
  error(message: string): void;
}

export interface RunOptions {
  log: TransferLog;
  signal: AbortSignal;
  onProgress(done: number, total: number, job: Job): void;
  /** Called once per finished file; `error` is set when it failed. */
  onFile?(job: Job, error?: string): void;
}

const PARALLEL_FILES = 4;

type Excluded = (relative: string) => boolean;

class Planner {
  readonly plan: Plan = { files: [], dirs: [], skipped: [], failed: [] };
  private readonly seen = new Set<string>();
  private readonly mapper: PathMapper;
  private readonly excluded: Excluded;

  constructor(mapper: PathMapper, excluded: Excluded) {
    this.mapper = mapper;
    this.excluded = excluded;
  }

  /** True the first time a path is met, unless it is excluded. */
  accept(local: string): boolean {
    if (this.seen.has(local)) return false;
    this.seen.add(local);
    if (!this.excluded(this.mapper.relative(local))) return true;
    this.skip(local, 'excluded');
    return false;
  }

  skip(target: string, reason: string): void {
    this.plan.skipped.push({ path: target, reason });
  }

  fail(target: string, error: unknown): void {
    this.plan.failed.push({ path: target, reason: (error as Error).message });
  }
}

/** Why a selected file that no longer exists on disk is skipped. */
export const DELETED = 'deleted locally';

export async function planUpload(selected: string[], mapper: PathMapper, excluded: Excluded, signal: AbortSignal): Promise<Plan> {
  const planner = new Planner(mapper, excluded);
  const { plan } = planner;

  const visit = async (local: string, isSelected: boolean): Promise<void> => {
    if (signal.aborted || !planner.accept(local)) return;
    try {
      const link = (await fs.lstat(local)).isSymbolicLink();
      const stats = await fs.stat(local);
      const remote = mapper.toRemote(local);
      if (stats.isDirectory()) {
        // Links to folders can loop, so they are followed only when picked directly.
        if (link && !isSelected) return planner.skip(local, 'link to a folder');
        if (remote) plan.dirs.push(remote);
        for (const name of (await fs.readdir(local)).sort()) await visit(path.join(local, name), false);
      } else if (!stats.isFile()) {
        planner.skip(local, 'not a regular file');
      } else if (remote) {
        plan.files.push({ local, remote });
      } else {
        planner.skip(local, 'no mapping');
      }
    } catch (e) {
      planner.fail(local, e);
    }
  };
  for (const local of selected) {
    // Source Control also lists deleted files. Nothing is ever deleted on the server.
    if (await isMissing(local)) planner.skip(local, DELETED);
    else await visit(local, true);
  }
  return plan;
}

async function isMissing(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export async function planDownload(selected: string[], mapper: PathMapper, excluded: Excluded, remoteFs: RemoteFs, signal: AbortSignal): Promise<Plan> {
  const planner = new Planner(mapper, excluded);
  const { plan } = planner;

  const visit = async (local: string, remote: string, type: string | undefined, isSelected: boolean): Promise<void> => {
    if (signal.aborted) return;
    // A folder nested in another mapping belongs to that mapping, which is walked on its own.
    if (mapper.toRemote(local) !== remote || !planner.accept(local)) return;
    const owner = isSelected ? undefined : mapper.pairs.find((p) => p.remote === remote && p.local !== local);
    if (owner) return planner.skip(remote, `mapped to ${owner.local}`);
    try {
      const actual = type === undefined || type === 'symlink' ? (await remoteFs.stat(remote))?.type : type;
      if (!actual) {
        if (type === 'symlink') return planner.skip(remote, 'broken link');
        throw new Error('No such file or directory on the server');
      }
      if (actual === 'file') {
        plan.files.push({ local, remote });
      } else if (actual === 'dir') {
        if (type === 'symlink' && !isSelected) return planner.skip(remote, 'link to a folder');
        plan.dirs.push(local);
        for (const entry of (await remoteFs.list(remote)).sort((a, b) => (a.name < b.name ? -1 : 1))) {
          if (!isSafeName(entry.name)) planner.skip(`${remote}/${entry.name}`, 'name is not valid on this computer');
          else await visit(path.join(local, entry.name), path.posix.join(remote, entry.name), entry.type, false);
        }
      } else {
        planner.skip(remote, 'not a regular file');
      }
    } catch (e) {
      planner.fail(remote, e);
    }
  };
  for (const local of selected) {
    const roots = mapper.downloadRoots(local);
    if (!roots.length) planner.skip(local, 'no mapping');
    for (const root of roots) await visit(root.local, root.remote, undefined, true);
  }
  return plan;
}

/** Rejects names from the server that would leave the destination folder. */
export function isSafeName(name: string, platform = process.platform): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) return false;
  return platform !== 'win32' || !/[\\:*?"<>|]/.test(name);
}

export async function upload(plan: Plan, remoteFs: RemoteFs, options: RunOptions): Promise<Result> {
  const made = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    let pending = made.get(dir);
    if (!pending) {
      pending = (async () => {
        const existing = await remoteFs.stat(dir);
        if (existing?.type === 'dir') return;
        if (existing) throw new Error(`${dir} exists on the server and is not a folder`);
        await ensureDir(path.posix.dirname(dir));
        await remoteFs.mkdir(dir);
        options.log.info(`Created folder ${dir}`);
      })();
      made.set(dir, pending);
    }
    return pending;
  };
  return run(plan, remoteFs, options, ensureDir, async ({ local, remote }) => {
    await ensureDir(path.posix.dirname(remote));
    const { size } = await fs.stat(local);
    await remoteFs.put(local, remote);
    return size;
  }, ({ local, remote }) => `${local} → ${remote}`);
}

export async function download(plan: Plan, remoteFs: RemoteFs, options: RunOptions): Promise<Result> {
  const ensureDir = async (dir: string) => void (await fs.mkdir(dir, { recursive: true }));
  return run(plan, remoteFs, options, ensureDir, async ({ local, remote }) => {
    await ensureDir(path.dirname(local));
    // Write through links, and keep the current file until the new one is complete.
    const target = await fs.realpath(local).catch(() => local);
    const current = await fs.stat(target).catch(() => undefined);
    if (current?.isDirectory()) throw new Error('A folder with this name exists locally');
    const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomBytes(4).toString('hex')}.part`);
    try {
      await remoteFs.get(remote, temp);
      if (current) await fs.chmod(temp, current.mode);
      const { size } = await fs.stat(temp);
      await fs.rename(temp, target);
      return size;
    } catch (e) {
      await fs.rm(temp, { force: true });
      throw e;
    }
  }, ({ local, remote }) => `${remote} → ${local}`);
}

async function run(
  plan: Plan,
  remoteFs: RemoteFs,
  { log, signal, onProgress, onFile }: RunOptions,
  ensureDir: (dir: string) => Promise<void>,
  transfer: (job: Job) => Promise<number>,
  describe: (job: Job) => string,
): Promise<Result> {
  const result: Result = { ok: 0, failed: plan.failed.length, bytes: 0, cancelled: false };
  for (const { path: p, reason } of plan.failed) log.error(`FAILED ${p}: ${reason}`);

  const stopped = () => signal.aborted || remoteFs.closed;
  for (const dir of plan.dirs) {
    if (stopped()) break;
    try {
      await ensureDir(dir);
    } catch (e) {
      if (stopped()) break;
      result.failed++;
      log.error(`FAILED to create folder ${dir}: ${(e as Error).message}`);
    }
  }

  let next = 0;
  let finished = 0;
  const worker = async () => {
    while (next < plan.files.length && !stopped()) {
      const job = plan.files[next++];
      onProgress(finished, plan.files.length, job);
      const started = Date.now();
      try {
        const size = await transfer(job);
        result.ok++;
        result.bytes += size;
        onFile?.(job);
        log.info(`OK ${describe(job)} (${formatBytes(size)}, ${Date.now() - started} ms)`);
      } catch (e) {
        if (!signal.aborted) {
          result.failed++;
          onFile?.(job, (e as Error).message);
          log.error(`FAILED ${describe(job)}: ${(e as Error).message}`);
        }
      }
      finished++;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_FILES }, worker));

  if (signal.aborted) {
    result.cancelled = true;
  } else if (next < plan.files.length) {
    const left = plan.files.length - next;
    result.failed += left;
    log.error(`FAILED ${left} more file(s): the connection to the server was lost`);
  }
  return result;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}
