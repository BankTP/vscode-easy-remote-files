import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RemoteEntry, RemoteFs } from './remoteFs.ts';

/** Links looked up in one folder. The rest are treated as files. */
const MAX_LINKS = 100;

export interface ListedEntry extends RemoteEntry {
  /** A link; `type` tells what it leads to, "other" when that does not exist. */
  link: boolean;
}

/** Content of a folder as shown to the user: folders first, and links resolved. */
export async function listFolder(remote: RemoteFs, dir: string): Promise<ListedEntry[]> {
  const entries = await remote.list(dir);
  const links = new Set(entries.filter((e) => e.type === 'symlink').slice(0, MAX_LINKS));
  const listed = await Promise.all(entries.map(async (entry): Promise<ListedEntry> => {
    if (entry.type !== 'symlink') return { ...entry, link: false };
    if (!links.has(entry)) return { ...entry, type: 'file', size: undefined, link: true };
    const stat = await remote.stat(path.posix.join(dir, entry.name)).catch(() => undefined);
    return { ...entry, type: stat?.type ?? 'other', size: stat?.size, modified: stat?.modified, link: true };
  }));
  const order = new Intl.Collator(undefined, { numeric: true });
  return listed.sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || order.compare(a.name, b.name));
}

/** Also true for links that lead nowhere, which `stat` does not find. */
export async function exists(remote: RemoteFs, target: string): Promise<boolean> {
  if (target === '/') return true;
  if (await remote.stat(target)) return true;
  return (await remote.list(path.posix.dirname(target))).some((e) => e.name === path.posix.basename(target));
}

/** Deletes a file, a link, or a folder with everything in it. Links are never followed. */
export async function remove(remote: RemoteFs, target: string, signal: AbortSignal, isDir = true): Promise<void> {
  signal.throwIfAborted();
  // Some FTP servers list a link to a folder as a folder. Trying this first deletes the link,
  // and not the content of the folder it leads to.
  const failure = await remote.unlink(target).then(() => undefined, (e: Error) => e);
  if (!failure) return;
  if (!isDir || remote.closed) throw failure;
  for (const entry of await remote.list(target)) {
    await remove(remote, path.posix.join(target, entry.name), signal, entry.type === 'dir');
  }
  signal.throwIfAborted();
  await remote.rmdir(target);
}

export function readRemote(remote: RemoteFs, file: string): Promise<Buffer> {
  return withTemp(async (temp) => {
    await remote.get(file, temp);
    return fs.readFile(temp);
  });
}

export function writeRemote(remote: RemoteFs, file: string, content: Uint8Array): Promise<void> {
  return withTemp(async (temp) => {
    await fs.writeFile(temp, content);
    await remote.put(temp, file);
  });
}

/** Transfers go through files, so content in memory passes through one that only this user can read. */
async function withTemp<T>(action: (file: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-remote-files-'));
  try {
    return await action(path.join(dir, 'content'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Why a name cannot be given to a file on the server, or undefined when it can. */
export function invalidName(name: string): string | undefined {
  if (!name.trim()) return 'Enter a name';
  if (name === '.' || name === '..' || /[/\0\r\n]/.test(name)) return 'A name cannot contain "/" and cannot be "." or ".."';
  return undefined;
}
