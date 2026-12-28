import * as path from 'node:path';
import * as vscode from 'vscode';
import { CertificateStore } from './certificates.ts';
import { settings } from './config.ts';
import { connect, isFtp, type ConnectUi, type Secrets, type ServerConfig, type Session } from './connection.ts';
import { connectFtp, type FtpOptions } from './ftp.ts';
import { HostKeyStore } from './hostKeys.ts';

const ui: ConnectUi & FtpOptions['ui'] = {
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
  async confirmCertificate({ host, port, fingerprint, subject, issuer, validTo, problem, changed }) {
    const accept = changed ? 'Trust New Certificate' : 'Trust and Connect';
    const choice = await vscode.window.showWarningMessage(
      changed ? `Easy Remote Files: the certificate of ${host}:${port} has CHANGED` : `Easy Remote Files: the certificate of ${host}:${port} is not trusted`,
      {
        modal: true,
        detail: `Reason: ${problem}\nIssued to: ${subject || 'not stated'}\nIssued by: ${issuer || 'not stated'}\nValid until: ${validTo}\nSHA-256: ${fingerprint}\n\n${changed
          ? 'Someone may be intercepting the connection, or the certificate was renewed. Continue only if you know why it changed.'
          : 'Many servers use a certificate they made themselves. Compare this fingerprint with the one from your server administrator before you continue.'}`,
      },
      accept,
    );
    return choice === accept;
  },
};

export class Connector {
  readonly log: vscode.LogOutputChannel;
  private readonly hostKeys: HostKeyStore;
  private readonly certificates: CertificateStore;

  constructor(context: vscode.ExtensionContext, log: vscode.LogOutputChannel) {
    this.log = log;
    this.hostKeys = new HostKeyStore(path.join(context.globalStorageUri.fsPath, 'known_hosts'));
    this.certificates = new CertificateStore(path.join(context.globalStorageUri.fsPath, 'known_certificates.json'));
  }

  async open(server: ServerConfig, secrets: Secrets): Promise<Session> {
    this.log.info(`Connecting to ${server.name}…`);
    const common = { secrets, ui, log: (message: string) => this.log.info(message) };
    const session = isFtp(server)
      ? await connectFtp(server, { ...common, certificates: this.certificates })
      : await connect(server, { ...common, sshConfigPath: sshConfigPath(), hostKeys: this.hostKeys });
    this.log.info(`Connected to ${server.name} (${session.address})`);
    return session;
  }
}

export function sshConfigPath(): string {
  return settings().get<string>('sshConfigPath') || '~/.ssh/config';
}
