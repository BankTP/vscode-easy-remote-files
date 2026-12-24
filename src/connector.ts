import * as path from 'node:path';
import * as vscode from 'vscode';
import { settings } from './config.ts';
import { connect, type ConnectUi, type Secrets, type ServerConfig, type Session } from './connection.ts';
import { HostKeyStore } from './hostKeys.ts';

const ui: ConnectUi = {
  async ask(prompt, { secret }) {
    return vscode.window.showInputBox({ prompt, password: secret, ignoreFocusOut: true, title: 'Easy Remote Files' });
  },
  async confirmHostKey({ host, port, type, fingerprint, changed }) {
    const accept = changed ? 'Trust New Key' : 'Trust and Connect';
    const choice = await vscode.window.showWarningMessage(
      changed ? `Easy Remote Files: the host key of ${host}:${port} has CHANGED` : `Easy Remote Files: unknown host ${host}:${port}`,
      {
        modal: true,
        detail: `${type}\n${fingerprint}\n\n${changed
          ? 'Someone may be intercepting the connection, or the server was reinstalled. Continue only if you know why the key changed.'
          : 'Compare this fingerprint with the one from your server administrator before you continue.'}`,
      },
      accept,
    );
    return choice === accept;
  },
};

export class Connector {
  readonly log: vscode.LogOutputChannel;
  private readonly hostKeys: HostKeyStore;

  constructor(context: vscode.ExtensionContext, log: vscode.LogOutputChannel) {
    this.log = log;
    this.hostKeys = new HostKeyStore(path.join(context.globalStorageUri.fsPath, 'known_hosts'));
  }

  async open(server: ServerConfig, secrets: Secrets): Promise<Session> {
    this.log.info(`Connecting to ${server.name}…`);
    const session = await connect(server, {
      secrets,
      sshConfigPath: sshConfigPath(),
      hostKeys: this.hostKeys,
      ui,
      log: (message) => this.log.info(message),
    });
    this.log.info(`Connected to ${server.name} (${session.address})`);
    return session;
  }
}

export function sshConfigPath(): string {
  return settings().get<string>('sshConfigPath') || '~/.ssh/config';
}
