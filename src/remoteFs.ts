import type { Client, SFTPWrapper, Stats } from 'ssh2';

export interface RemoteEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size?: number;
  /** In milliseconds since 1970, when the server tells. */
  modified?: number;
}

export type RemoteStat = Pick<RemoteEntry, 'type' | 'modified'> & { size: number };

/** What the extension needs from a server. Implemented for SFTP below and for FTP in ftp.ts. */
export interface RemoteFs {
  readonly closed: boolean;
  home(): Promise<string>;
  /** Follows symlinks. Undefined when the path does not exist. */
  stat(path: string): Promise<RemoteStat | undefined>;
  list(dir: string): Promise<RemoteEntry[]>;
  mkdir(dir: string): Promise<void>;
  put(local: string, remote: string): Promise<void>;
  get(remote: string, local: string): Promise<void>;
  /** Servers differ in what happens when `to` exists, so check that first. */
  rename(from: string, to: string): Promise<void>;
  /** Deletes a file, or a link without what it leads to. Fails for a folder. */
  unlink(path: string): Promise<void>;
  /** Deletes an empty folder. */
  rmdir(dir: string): Promise<void>;
}

const MESSAGES: Record<number, string> = {
  2: 'No such file or directory on the server',
  3: 'Permission denied by the server',
  4: 'The server reported a failure (disk full, or the path is a folder?)',
};

type Callback<T> = (err: Error | null | undefined, value: T) => void;

export class SftpFs implements RemoteFs {
  closed = false;
  private readonly sftp: SFTPWrapper;
  private readonly lost: Promise<never>;

  constructor(client: Client, sftp: SFTPWrapper) {
    this.sftp = sftp;
    this.lost = new Promise((_, reject) => {
      const onClose = () => {
        this.closed = true;
        reject(new Error('Connection to the server was lost'));
      };
      client.once('close', onClose);
      sftp.once('close', onClose);
    });
    this.lost.catch(() => {});
  }

  /** Runs one request; requests pending when the connection drops fail instead of hanging. */
  private call<T>(start: (callback: Callback<T>) => void): Promise<T> {
    if (this.closed) return this.lost;
    const request = new Promise<T>((resolve, reject) => {
      start((err, value) => {
        if (!err) return resolve(value);
        const code = (err as Error & { code?: number | string }).code;
        const message = typeof code === 'number' ? MESSAGES[code] : undefined;
        reject(message ? Object.assign(new Error(message), { code }) : err);
      });
    });
    return Promise.race([request, this.lost]);
  }

  home(): Promise<string> {
    return this.call((cb: Callback<string>) => this.sftp.realpath('.', cb));
  }

  async stat(path: string): Promise<RemoteStat | undefined> {
    try {
      const stats = await this.call((cb: Callback<Stats>) => this.sftp.stat(path, cb));
      return { type: typeOf(stats), size: stats.size, modified: stats.mtime * 1000 };
    } catch (e) {
      if ((e as { code?: unknown }).code === 2) return undefined;
      throw e;
    }
  }

  async list(dir: string): Promise<RemoteEntry[]> {
    const items = await this.call((cb: Callback<{ filename: string; attrs: Stats }[]>) =>
      this.sftp.readdir(dir, cb as Parameters<SFTPWrapper['readdir']>[1]));
    return items
      .filter((i) => i.filename !== '.' && i.filename !== '..')
      .map((i) => ({ name: i.filename, type: typeOf(i.attrs), size: i.attrs.size, modified: i.attrs.mtime * 1000 }));
  }

  mkdir(dir: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.mkdir(dir, cb as (err?: Error | null) => void));
  }

  put(local: string, remote: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.fastPut(local, remote, cb as (err?: Error | null) => void));
  }

  get(remote: string, local: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.fastGet(remote, local, cb as (err?: Error | null) => void));
  }

  rename(from: string, to: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.rename(from, to, cb as (err?: Error | null) => void));
  }

  unlink(path: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.unlink(path, cb as (err?: Error | null) => void));
  }

  rmdir(dir: string): Promise<void> {
    return this.call((cb: Callback<void>) => this.sftp.rmdir(dir, cb as (err?: Error | null) => void));
  }
}

function typeOf(stats: Stats): RemoteEntry['type'] {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'dir';
  return stats.isSymbolicLink() ? 'symlink' : 'other';
}
