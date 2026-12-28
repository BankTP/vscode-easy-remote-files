import { stat } from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { TLSSocket, type ConnectionOptions } from 'node:tls';
import { Client, enterPassiveModeIPv6, FileType, FTPError, type FTPContext } from 'basic-ftp';
import { connectForPassiveTransfer, parsePasvResponse } from 'basic-ftp/dist/transfer.js';
import type { CertificateStore } from './certificates.ts';
import { CancelledError, type ConnectOptions, type ServerConfig, type Session } from './connection.ts';
import type { RemoteEntry, RemoteFs, RemoteStat } from './remoteFs.ts';

/** FTP runs one command at a time, so files are transferred in parallel over this many connections. */
const MAX_CONNECTIONS = 3;

export interface CertificateQuestion {
  host: string;
  port: number;
  fingerprint: string;
  subject: string;
  issuer: string;
  validTo: string;
  /** Why the certificate is not trusted. */
  problem: string;
  changed: boolean;
}

export interface FtpOptions extends Pick<ConnectOptions, 'secrets' | 'log' | 'timeoutMs'> {
  certificates: CertificateStore;
  ui: Pick<ConnectOptions['ui'], 'ask'> & {
    confirmCertificate(question: CertificateQuestion): Promise<boolean>;
  };
}

export async function connectFtp(server: ServerConfig, options: FtpOptions): Promise<Session> {
  const address = `${server.username}@${server.host}:${server.port}`;
  let { password } = options.secrets;
  if (password === undefined && server.username !== 'anonymous') {
    password = await options.ui.ask(`Password for ${address}`, { secret: true });
    if (password === undefined) throw new CancelledError();
  }
  const open = () => openClient(server, password, options);
  const first = await open();
  try {
    const fs = new FtpFs(first, await first.pwd(), open, options.log);
    return { fs, address, close: () => fs.close() };
  } catch (e) {
    first.close();
    throw e;
  }
}

async function openClient(server: ServerConfig, password: string | undefined, options: FtpOptions): Promise<Client> {
  const { type, host, port, username } = server;
  const client = new Client(options.timeoutMs ?? 30_000);
  // The certificate is checked below, where the user can accept one the system does not trust.
  const tls: ConnectionOptions = { host, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false };
  try {
    try {
      if (type === 'ftps-implicit') await client.connectImplicitTLS(host, port, tls);
      else await client.connect(host, port);
    } catch (e) {
      throw /^Timeout/.test((e as Error).message) ? new Error(`Timed out connecting to ${host}:${port}`) : e;
    }
    if (type === 'ftps') {
      await client.useTLS(tls).catch((e: Error) => {
        throw e instanceof FTPError ? new Error(`${host} does not support FTP over TLS: ${e.message}`) : e;
      });
    }
    // Nothing secret is sent before this check.
    const certificate = type === 'ftp' ? undefined : await checkCertificate(client.ftp.socket, server, options);
    client.prepareTransfer = passiveMode(certificate);
    // Before the login, for names and passwords that are not ASCII.
    await client.sendIgnoringError('OPTS UTF8 ON');
    await client.login(username, password).catch((e: Error) => {
      throw e instanceof FTPError ? new Error(`${host} refused the login of ${username}: ${e.message}`) : e;
    });
    await client.useDefaultSettings();
    return client;
  } catch (e) {
    client.close();
    throw e;
  }
}

/** Returns the fingerprint of the server's certificate once the system or the user trusts it. */
async function checkCertificate(socket: net.Socket, { host, port }: ServerConfig, { certificates, ui, log }: FtpOptions): Promise<string> {
  const certificate = socket instanceof TLSSocket ? socket.getPeerX509Certificate() : undefined;
  if (!certificate) throw new Error(`${host} sent no certificate`);
  const fingerprint = certificate.fingerprint256;
  if ((socket as TLSSocket).authorized) return fingerprint;
  const status = certificates.check(host, port, fingerprint);
  if (status === 'match') return fingerprint;
  const accepted = await ui.confirmCertificate({
    host,
    port,
    fingerprint,
    subject: oneLine(certificate.subject),
    issuer: oneLine(certificate.issuer),
    validTo: certificate.validTo,
    // An error code, in spite of its type.
    problem: String((socket as TLSSocket).authorizationError),
    changed: status === 'changed',
  });
  if (!accepted) throw new Error(`The certificate of ${host} was not accepted`);
  certificates.trust(host, port, fingerprint);
  log(`Trusted certificate ${fingerprint} for ${host}:${port}`);
  return fingerprint;
}

/** The subject is undefined for certificates that only name their hosts in an extension. */
function oneLine(name: string | undefined): string {
  return name?.split('\n').join(', ') ?? '';
}

/**
 * Opens data connections in passive mode, always to the host of the control connection: servers
 * behind NAT often announce an address that cannot be reached.
 */
function passiveMode(certificate: string | undefined): Client['prepareTransfer'] {
  let extended = true;
  return async (ftp) => {
    let response;
    if (extended) {
      try {
        response = await enterPassiveModeIPv6(ftp);
      } catch (e) {
        if (ftp.closed) throw e;
        extended = false;
      }
    }
    if (!response) {
      response = await ftp.request('PASV');
      const { port } = parsePasvResponse(response.message);
      await connectForPassiveTransfer(ftp.socket.remoteAddress!, port, ftp);
    }
    if (certificate) checkDataConnection(ftp, certificate);
    return response;
  };
}

/** Data connections must lead to the server whose certificate was accepted for the control connection. */
function checkDataConnection(ftp: FTPContext, certificate: string): void {
  const socket = ftp.dataSocket as TLSSocket;
  // basic-ftp takes a cipher as the sign that it can send. A session to resume has one before the
  // handshake, which breaks uploads of empty files and would send data before the check below.
  socket.getCipher = () => undefined as unknown as ReturnType<TLSSocket['getCipher']>;
  socket.prependOnceListener('secureConnect', () => {
    delete (socket as Partial<TLSSocket>).getCipher;
    // A resumed session proves that it is the same server.
    if (socket.isSessionReused() || socket.getPeerX509Certificate()?.fingerprint256 === certificate) return;
    // Reaches the transfer through the error handler of basic-ftp.
    socket.destroy(new Error('The data connection was answered with another certificate'));
  });
}

export class FtpFs implements RemoteFs {
  private disposed = false;
  private readonly homeDir: string;
  private readonly open: () => Promise<Client>;
  private readonly log: (message: string) => void;
  private readonly clients: Set<Client>;
  private readonly idle: Client[];
  private opening = 0;
  private limit = MAX_CONNECTIONS;
  private waiting: (() => void)[] = [];

  constructor(client: Client, homeDir: string, open: () => Promise<Client>, log: (message: string) => void) {
    this.homeDir = homeDir;
    this.open = open;
    this.log = log;
    this.clients = new Set([client]);
    this.idle = [client];
  }

  get closed(): boolean {
    return this.disposed || ![...this.clients].some((c) => !c.closed);
  }

  close(): void {
    this.disposed = true;
    for (const client of this.clients) client.close();
    this.wake();
  }

  private wake(): void {
    for (const resume of this.waiting.splice(0)) resume();
  }

  private async acquire(): Promise<Client> {
    for (;;) {
      if (this.closed) throw new Error('Connection to the server was lost');
      const client = this.idle.pop();
      if (client && !client.closed) return client;
      if (client) this.clients.delete(client);
      else if (this.clients.size + this.opening < this.limit) {
        const extra = await this.openExtra();
        if (extra) return extra;
      } else await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
  }

  /** Servers often limit the connections of a user; the ones that are open are enough then. */
  private async openExtra(): Promise<Client | undefined> {
    this.opening++;
    try {
      const client = await this.open();
      // Not added after everything else was lost: a closed session stays closed.
      if (this.closed) client.close();
      else {
        this.clients.add(client);
        return client;
      }
    } catch (e) {
      this.limit = Math.max(1, this.clients.size);
      this.log(`Continuing with ${this.limit} connection(s), the server did not accept another one: ${(e as Error).message}`);
    } finally {
      this.opening--;
    }
    return undefined;
  }

  private async use<T>(action: (client: Client) => Promise<T>): Promise<T> {
    const client = await this.acquire();
    try {
      return await action(client);
    } finally {
      if (client.closed) {
        this.clients.delete(client);
        // Whatever broke this connection has most likely broken the unused ones too.
        for (const other of this.idle.splice(0)) {
          other.close();
          this.clients.delete(other);
        }
      } else {
        this.idle.push(client);
      }
      this.wake();
    }
  }

  async home(): Promise<string> {
    return this.homeDir;
  }

  /** FTP has no such command, so this combines the ones that every server has. */
  async stat(target: string): Promise<RemoteStat | undefined> {
    if (target === '/') return { type: 'dir', size: 0 };
    return this.use(async (client) => {
      if (await succeeds(client.cd(target))) return { type: 'dir', size: 0 };
      const size = await client.size(target).catch((e: Error) => {
        if (client.closed) throw e;
        return undefined;
      });
      if (size !== undefined) {
        const modified = await client.lastMod(target).catch((e: Error) => {
          if (client.closed) throw e;
          return undefined;
        });
        return { type: 'file', size, modified: modified?.getTime() };
      }
      // Not every server tells sizes, and a folder can exist without being accessible.
      if (!(await succeeds(client.cd(path.posix.dirname(target))))) return undefined;
      const found = (await client.list()).find((f) => f.name === path.posix.basename(target));
      const type = found && typeOf(found.type);
      return !type || type === 'symlink' ? undefined : { type, size: found.size, modified: found.modifiedAt?.getTime() };
    });
  }

  list(dir: string): Promise<RemoteEntry[]> {
    return this.use(async (client) => {
      // Servers disagree on spaces and wildcards in the argument of a listing, so it is not used.
      await client.cd(dir);
      return (await client.list())
        .filter((f) => f.name !== '.' && f.name !== '..')
        .map((f) => ({ name: f.name, type: typeOf(f.type), size: f.size, modified: f.modifiedAt?.getTime() }));
    });
  }

  mkdir(dir: string): Promise<void> {
    return this.use(async (client) => void (await client.send(`MKD ${dir}`)));
  }

  put(local: string, remote: string): Promise<void> {
    return this.use(async (client) => {
      const isEmpty = (await stat(local)).size === 0;
      await client.uploadFrom(isEmpty ? Readable.from(nothing()) : local, remote);
    });
  }

  get(remote: string, local: string): Promise<void> {
    return this.use(async (client) => void (await client.downloadTo(local, remote)));
  }

  rename(from: string, to: string): Promise<void> {
    return this.use(async (client) => void (await client.rename(from, to)));
  }

  unlink(target: string): Promise<void> {
    return this.use(async (client) => void (await client.remove(target)));
  }

  rmdir(dir: string): Promise<void> {
    return this.use(async (client) => {
      // The folder may be the current one, which some servers refuse to delete.
      await client.cd('/');
      await client.send(`RMD ${dir}`);
    });
  }
}

/**
 * Content of an empty file. Node closes a TLS connection improperly when it is ended right after
 * the handshake, and servers report that as a failed upload. So the end comes a moment later.
 */
async function* nothing(): AsyncGenerator<Buffer, void> {
  await setImmediate();
}

/** False when the server refused the command; other errors are thrown. */
async function succeeds(command: Promise<unknown>): Promise<boolean> {
  try {
    await command;
    return true;
  } catch (e) {
    if (e instanceof FTPError) return false;
    throw e;
  }
}

function typeOf(type: FileType): RemoteEntry['type'] {
  switch (type) {
    case FileType.File: return 'file';
    case FileType.Directory: return 'dir';
    case FileType.SymbolicLink: return 'symlink';
    default: return 'other';
  }
}
