import type * as vscode from 'vscode';
import type { Host, SecretStore } from './config.ts';
import type { Session } from './connection.ts';
import type { Connector } from './connector.ts';
import type { RemoteFs } from './remoteFs.ts';

/** How long an unused connection stays open while the Server Files tab is open. */
const IDLE_MS = 2 * 60_000;
/** The same without the tab. Saving a file takes several requests, which should share a connection. */
const LINGER_MS = 3_000;

interface Shared {
  name: string;
  session: Promise<Session>;
  users: number;
  idle?: NodeJS.Timeout;
  /** Close as soon as the requests that are running have finished. */
  leaving?: boolean;
}

/** Identifies the connection of a server, so that a changed server gets a new one. */
export function connectionKey({ folder, name: _, ...config }: Host): string {
  return JSON.stringify([folder?.uri.toString() ?? '', config]);
}

/** Connections for browsing and editing on servers, kept open between requests. */
export class ServerSessions implements vscode.Disposable {
  private readonly connector: Connector;
  private readonly secrets: SecretStore;
  private readonly open = new Map<string, Shared>();
  private browsing = false;

  constructor(connector: Connector, secrets: SecretStore) {
    this.connector = connector;
    this.secrets = secrets;
  }

  /** Called when the Server Files tab opens or closes. Closing it disconnects from the servers. */
  setBrowsing(browsing: boolean): void {
    this.browsing = browsing;
    if (browsing) return;
    for (const [key, shared] of [...this.open]) {
      if (shared.users) shared.leaving = true;
      else this.forget(key, shared);
    }
  }

  async use<T>(server: Host, action: (fs: RemoteFs) => Promise<T>): Promise<T> {
    const key = connectionKey(server);
    for (;;) {
      const reused = this.open.has(key);
      const shared = this.open.get(key) ?? this.connect(key, server);
      shared.users++;
      if (this.browsing) shared.leaving = false;
      clearTimeout(shared.idle);
      let session: Session | undefined;
      try {
        session = await shared.session;
        return await action(session.fs);
      } catch (e) {
        // An open connection can be dropped at any time, for example while the computer sleeps.
        if (!session?.fs.closed || !reused) throw e;
        this.connector.log.info(`The connection to ${server.name} was closed. Trying once more.`);
      } finally {
        shared.users--;
        if (!session || session.fs.closed || (shared.leaving && !shared.users)) this.forget(key, shared);
        else if (!shared.users) shared.idle = setTimeout(() => this.forget(key, shared), this.browsing ? IDLE_MS : LINGER_MS);
      }
    }
  }

  private connect(key: string, server: Host): Shared {
    const shared: Shared = { name: server.name, users: 0, session: this.secrets.get(server).then((secrets) => this.connector.open(server, secrets)) };
    this.open.set(key, shared);
    return shared;
  }

  private forget(key: string, shared: Shared): void {
    clearTimeout(shared.idle);
    if (this.open.get(key) !== shared) return;
    this.open.delete(key);
    shared.session.then((session) => {
      session.close();
      this.connector.log.info(`Disconnected from ${shared.name}`);
    }, () => {});
  }

  dispose(): void {
    for (const [key, shared] of [...this.open]) this.forget(key, shared);
  }
}
