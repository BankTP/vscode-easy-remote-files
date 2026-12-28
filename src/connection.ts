import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { Duplex } from 'node:stream';
import ssh2 from 'ssh2';
import type { AnyAuthMethod, BaseAgent as Agent, Client as SshClient, ConnectConfig, KnownPublicKeys, ParsedKey, SFTPWrapper, ServerHostKeyAlgorithm } from 'ssh2';
import { fingerprint, keyType, type HostKeyStore } from './hostKeys.ts';
import { SftpFs, type RemoteFs } from './remoteFs.ts';
import { expandHome, readSshConfig, resolveHost, type ResolvedHost } from './sshConfig.ts';

// ssh2 is CommonJS without detectable named exports.
const { BaseAgent, Client, createAgent, utils } = ssh2;

/** "ftps" switches to TLS after connecting; "ftps-implicit" uses TLS from the start. */
export type Protocol = 'sftp' | 'ftp' | 'ftps' | 'ftps-implicit';

export const DEFAULT_PORTS: Record<Protocol, number> = { sftp: 22, ftp: 21, ftps: 21, 'ftps-implicit': 990 };

export interface ServerConfig {
  id: string;
  name: string;
  type: Protocol;
  /** Always "password" for FTP. */
  auth: 'password' | 'key' | 'sshConfig';
  host: string;
  port: number;
  username: string;
  keyPath?: string;
  /** Alias in the SSH config, when auth is "sshConfig". */
  sshHost?: string;
}

export function isFtp({ type }: Pick<ServerConfig, 'type'>): boolean {
  return type !== undefined && type !== 'sftp';
}

export interface Secrets {
  password?: string;
  passphrase?: string;
}

export interface HostKeyQuestion {
  host: string;
  port: number;
  type: string;
  fingerprint: string;
  changed: boolean;
}

/** Questions that may come up while connecting. Returning undefined cancels. */
export interface ConnectUi {
  ask(prompt: string, options: { secret: boolean }): Promise<string | undefined>;
  confirmHostKey(question: HostKeyQuestion): Promise<boolean>;
}

export interface ConnectOptions {
  secrets: Secrets;
  sshConfigPath: string;
  hostKeys: HostKeyStore;
  ui: ConnectUi;
  log(message: string): void;
  timeoutMs?: number;
}

export interface Session {
  fs: RemoteFs;
  /** user@host:port that was actually connected to. */
  address: string;
  close(): void;
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled');
  }
}

interface Endpoint {
  host: string;
  port: number;
  username: string;
  hostKeyName: string;
  identityFiles: string[];
  /** Report identity files that cannot be read instead of skipping them. */
  strictIdentity: boolean;
  passphrase?: string;
  agent?: Agent;
  /** Offer only agent keys that match an identity file. */
  identitiesOnly: boolean;
  password?: string;
  askPassword: boolean;
  proxyJump: string[];
  proxyCommand?: string;
}

/** Connects over SFTP. For the other protocols see connectFtp. */
export async function connect(server: ServerConfig, options: ConnectOptions): Promise<Session> {
  const endpoint = endpointFor(server, options);
  const clients: SshClient[] = [];
  const close = () => clients.reverse().forEach((c) => c.end());
  try {
    const client = await open(endpoint, options, clients, 0);
    const sftp = await new Promise<SFTPWrapper>((resolve, reject) =>
      client.sftp((err, s) => (err ? reject(new Error(`The server refused the SFTP subsystem: ${err.message}`)) : resolve(s))));
    return { fs: new SftpFs(client, sftp), address: address(endpoint), close };
  } catch (e) {
    close();
    throw e;
  }
}

function address(e: Endpoint): string {
  return `${e.username}@${e.host}:${e.port}`;
}

function endpointFor(server: ServerConfig, options: ConnectOptions): Endpoint {
  if (server.auth === 'sshConfig') {
    return fromSshConfig(resolveHost(readSshConfig(expandHome(options.sshConfigPath)), server.sshHost ?? ''));
  }
  const base = {
    host: server.host,
    port: server.port,
    username: server.username,
    hostKeyName: server.host,
    identitiesOnly: false,
    proxyJump: [],
  };
  return server.auth === 'key'
    ? { ...base, identityFiles: [expandHome(server.keyPath ?? '')], strictIdentity: true, passphrase: options.secrets.passphrase, askPassword: false }
    : { ...base, identityFiles: [], strictIdentity: false, password: options.secrets.password, askPassword: true };
}

function fromSshConfig(host: ResolvedHost): Endpoint {
  return {
    host: host.host,
    port: host.port,
    username: host.username,
    hostKeyName: host.hostKeyAlias ?? host.host,
    identityFiles: host.identityFiles,
    strictIdentity: false,
    agent: findAgent(host.identityAgent),
    identitiesOnly: host.identitiesOnly,
    askPassword: true,
    proxyJump: host.proxyJump,
    proxyCommand: host.proxyCommand,
  };
}

function findAgent(configured: string | undefined): Agent | undefined {
  if (configured?.toLowerCase() === 'none') return undefined;
  const socket = configured ?? process.env.SSH_AUTH_SOCK
    ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined);
  return socket ? createAgent(socket) : undefined;
}

async function open(endpoint: Endpoint, options: ConnectOptions, clients: SshClient[], depth: number): Promise<SshClient> {
  if (depth > 8) throw new Error('Too many ProxyJump hops; check the SSH config for a loop');
  let sock: Duplex | undefined;
  if (endpoint.proxyJump.length) {
    const hops = [...endpoint.proxyJump];
    const hop = fromSshConfig(resolveHost(readSshConfig(expandHome(options.sshConfigPath)), hops.pop()!));
    if (hops.length) Object.assign(hop, { proxyJump: hops, proxyCommand: undefined });
    options.log(`Connecting through ${address(hop)}`);
    const via = await open(hop, options, clients, depth + 1);
    sock = await new Promise<Duplex>((resolve, reject) =>
      via.forwardOut('127.0.0.1', 0, endpoint.host, endpoint.port, (err, channel) =>
        (err ? reject(new Error(`${address(hop)} could not reach ${endpoint.host}:${endpoint.port}: ${err.message}`)) : resolve(channel))));
  } else if (endpoint.proxyCommand) {
    options.log(`Connecting through ProxyCommand: ${endpoint.proxyCommand}`);
    const child = spawn(endpoint.proxyCommand, { shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    child.stderr.on('data', (d: Buffer) => options.log(`ProxyCommand: ${d.toString().trim()}`));
    sock = Duplex.from({ readable: child.stdout, writable: child.stdin });
    sock.once('close', () => child.kill());
    child.once('error', (e) => sock?.destroy(e));
  }
  return handshake(endpoint, sock, options, clients);
}

function handshake(endpoint: Endpoint, sock: Duplex | undefined, options: ConnectOptions, clients: SshClient[]): Promise<SshClient> {
  const { hostKeys, ui, log } = options;
  const client = new Client();
  clients.push(client);

  return new Promise<SshClient>((resolve, reject) => {
    // ssh2's own timeout keeps running while a prompt is open, so time is tracked here instead.
    let timer: NodeJS.Timeout | undefined;
    const startTimer = () => {
      timer = setTimeout(() => fail(new Error(`Timed out connecting to ${endpoint.host}:${endpoint.port}`)), options.timeoutMs ?? 20_000);
    };
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
      client.destroy();
    };
    const pausingTimer = async <T>(question: () => Promise<T>): Promise<T> => {
      clearTimeout(timer);
      try {
        return await question();
      } finally {
        startTimer();
      }
    };

    const verifyHost = async (key: Buffer): Promise<boolean> => {
      const { hostKeyName: host, port } = endpoint;
      const status = hostKeys.check(host, port, key);
      if (status === 'match') return true;
      const question = { host, port, type: keyType(key), fingerprint: fingerprint(key), changed: status === 'changed' };
      if (!(await pausingTimer(() => ui.confirmHostKey(question)))) return false;
      hostKeys.trust(host, port, key);
      log(`Trusted ${question.type} host key ${question.fingerprint} for ${host}:${port}`);
      return true;
    };

    const tried: string[] = [];
    const methods = authMethods(endpoint, (prompt, secret) => pausingTimer(() => ui.ask(prompt, { secret })), log);
    let partial = false;
    const nextMethod = async (left: string[] | null): Promise<AnyAuthMethod | false> => {
      for (;;) {
        const { value, done } = await methods.next();
        if (done || !value) return false;
        const { label, onlyAfterPartial, method } = value;
        const wireName = method.type === 'agent' ? 'publickey' : method.type;
        if ((left && !left.includes(wireName)) || (onlyAfterPartial && !partial)) continue;
        tried.push(label);
        return method;
      }
    };

    const known = hostKeys.knownAlgorithms(endpoint.hostKeyName, endpoint.port);
    const config: ConnectConfig = {
      host: endpoint.host,
      port: endpoint.port,
      username: endpoint.username,
      sock: sock as ConnectConfig['sock'],
      readyTimeout: 0,
      keepaliveInterval: 10_000,
      algorithms: known.length
        ? { serverHostKey: { prepend: known.filter(isSupportedHostKey), append: [], remove: [] } }
        : undefined,
      hostVerifier: (key: Buffer, verify: (ok: boolean) => void) => {
        verifyHost(key).then((ok) => {
          if (!ok) fail(new Error(`The host key of ${endpoint.host} was not accepted`));
          else verify(true);
        }, fail);
      },
      authHandler: ((left: string[] | null, isPartial: boolean | null, next: (method: AnyAuthMethod | false) => void) => {
        partial ||= Boolean(isPartial);
        nextMethod(left).then(next, fail);
      }) as unknown as ConnectConfig['authHandler'],
    };

    client.on('ready', () => {
      clearTimeout(timer);
      resolve(client);
    });
    // Stays attached after "ready" so a dropped connection never surfaces as an uncaught error.
    client.on('error', (err: Error & { level?: string }) => {
      fail(err.level === 'client-authentication'
        ? new Error(`Authentication failed for ${address(endpoint)} (tried: ${tried.join(', ') || 'nothing the server accepts'})`)
        : err);
    });
    client.on('close', () => fail(new Error(`${endpoint.host} closed the connection`)));
    startTimer();
    try {
      client.connect(config);
    } catch (e) {
      fail(e as Error);
    }
  });
}

function isSupportedHostKey(name: string): name is ServerHostKeyAlgorithm {
  return /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|rsa-sha2-(256|512)|ssh-rsa)$/.test(name);
}

interface AuthStep {
  label: string;
  method: AnyAuthMethod;
  onlyAfterPartial?: boolean;
}

type Ask = (prompt: string, secret: boolean) => Promise<string | undefined>;

/** Yields credentials in the order they should be tried, asking for secrets only when reached. */
async function* authMethods(endpoint: Endpoint, ask: Ask, log: (m: string) => void): AsyncGenerator<AuthStep, void> {
  const { username } = endpoint;
  if (endpoint.agent) {
    const agent = endpoint.identitiesOnly ? new FilteredAgent(endpoint.agent, endpoint.identityFiles) : endpoint.agent;
    yield { label: 'SSH agent', method: { type: 'agent', username, agent } };
  }
  for (const file of endpoint.identityFiles) {
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch (e) {
      if (endpoint.strictIdentity) throw new Error(`Cannot read the private key ${file}: ${(e as Error).message}`);
      continue;
    }
    const key = await unlock(file, data, endpoint, ask, log);
    if (key) yield { label: `key ${file}`, method: { type: 'publickey', username, key } };
  }

  let password = endpoint.password;
  if (endpoint.askPassword) {
    password ??= await ask(`Password for ${address(endpoint)}`, true);
    if (password === undefined) throw new CancelledError();
    yield { label: 'password', method: { type: 'password', username, password } };
  }
  yield {
    label: 'keyboard-interactive',
    onlyAfterPartial: !endpoint.askPassword,
    method: {
      type: 'keyboard-interactive',
      username,
      prompt: (_name, instructions, _lang, prompts, finish) => {
        (async () => {
          const answers: string[] = [];
          for (const { prompt, echo } of prompts) {
            const reusable = !echo && /password/i.test(prompt) ? password : undefined;
            const answer = reusable ?? (await ask([instructions, prompt].filter(Boolean).join(' '), !echo));
            // The password is offered once; a repeated prompt means it was rejected.
            if (reusable !== undefined) password = undefined;
            answers.push(answer ?? '');
          }
          finish(answers);
        })().catch(() => finish([]));
      },
    },
  };
}

async function unlock(file: string, data: Buffer, endpoint: Endpoint, ask: Ask, log: (m: string) => void): Promise<ParsedKey | undefined> {
  let passphrase = endpoint.passphrase;
  for (let attempt = 0; attempt < 4; attempt++) {
    const parsed = utils.parseKey(data, passphrase);
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!(key instanceof Error)) {
      if (key.isPrivateKey()) return key;
      throw new Error(`${file} is a public key; choose the private key file`);
    }
    if (!/passphrase|encrypted|decrypt|integrity check|bad key/i.test(key.message)) {
      if (endpoint.strictIdentity) throw new Error(`Cannot use the private key ${file}: ${key.message}`);
      log(`Skipped key ${file}: ${key.message}`);
      return undefined;
    }
    passphrase = await ask(`${attempt || passphrase ? 'Wrong passphrase. ' : ''}Passphrase for ${file}`, true);
    if (passphrase === undefined) {
      if (endpoint.strictIdentity) throw new CancelledError();
      return undefined;
    }
  }
  throw new Error(`Wrong passphrase for ${file}`);
}

/** Implements IdentitiesOnly: exposes only the agent keys that belong to the given files. */
class FilteredAgent extends BaseAgent {
  private readonly inner: Agent;
  private readonly allowed: Set<string>;

  constructor(inner: Agent, identityFiles: string[]) {
    super();
    this.inner = inner;
    this.allowed = new Set(identityFiles.flatMap((file) => {
      for (const candidate of [`${file}.pub`, file]) {
        try {
          const parsed = utils.parseKey(fs.readFileSync(candidate));
          if (!(parsed instanceof Error)) return [parsed].flat().map((k) => k.getPublicSSH().toString('base64'));
        } catch {
          // Not readable: try the next candidate.
        }
      }
      return [];
    }));
  }

  getIdentities(callback: (err: Error | undefined, keys?: KnownPublicKeys) => void): void {
    this.inner.getIdentities((err, keys) => {
      callback(err ?? undefined, keys?.filter((k) => this.allowed.has(publicBlob(k as ParsedKey))));
    });
  }

  sign: Agent['sign'] = (...args: unknown[]) => {
    (this.inner.sign as (...a: unknown[]) => void)(...args);
  };
}

function publicBlob(key: ParsedKey): string {
  return key.getPublicSSH().toString('base64');
}
