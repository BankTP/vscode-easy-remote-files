import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import SSHConfig from 'ssh-config';

export interface ResolvedHost {
  alias: string;
  host: string;
  port: number;
  username: string;
  identityFiles: string[];
  identitiesOnly: boolean;
  /** Undefined: use the default agent. "none": no agent. */
  identityAgent?: string;
  hostKeyAlias?: string;
  proxyJump: string[];
  proxyCommand?: string;
}

const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa'];

export function expandHome(p: string): string {
  return p === '~' || /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Reads a config file and inlines its Include directives. A missing file reads as empty. */
export function readSshConfig(file: string, depth = 0): string {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
  const out: string[] = [];
  let section = 'Host *';
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(Host|Match)[\s=]/i.test(line)) section = line;
    const include = /^\s*Include[\s=]+(.+?)\s*$/i.exec(line);
    if (!include) {
      out.push(line);
      continue;
    }
    if (depth >= 16) continue;
    for (const arg of include[1].match(/"[^"]*"|\S+/g) ?? []) {
      const pattern = path.resolve(path.join(os.homedir(), '.ssh'), expandHome(arg.replace(/^"|"$/g, '')));
      for (const included of glob(pattern)) out.push(readSshConfig(included, depth + 1));
    }
    // Later lines belong to the section that held the Include, not to the last included Host.
    out.push(section);
  }
  return out.join('\n');
}

function glob(pattern: string): string[] {
  const { root } = path.parse(pattern);
  let found = [root];
  for (const segment of pattern.slice(root.length).split(path.sep)) {
    if (!/[*?]/.test(segment)) {
      found = found.map((dir) => path.join(dir, segment));
      continue;
    }
    const test = wildcard(segment);
    found = found.flatMap((dir) => {
      try {
        return fs.readdirSync(dir).filter((n) => test.test(n) && (segment.startsWith('.') || !n.startsWith('.')))
          .sort().map((n) => path.join(dir, n));
      } catch {
        return [];
      }
    });
  }
  return found.filter((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile());
}

export function wildcard(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${source}$`, 'i');
}

/** Host aliases that can be offered in a list (no wildcards or negations). */
export function listAliases(configText: string): string[] {
  const hosts = new Set<string>();
  for (const line of configText.split('\n')) {
    const match = /^\s*Host[\s=]+(.+?)\s*$/i.exec(line);
    for (const name of match?.[1].match(/"[^"]*"|\S+/g) ?? []) {
      const alias = name.replace(/^"|"$/g, '');
      if (alias.startsWith('#')) break;
      if (!/[*?!]/.test(alias)) hosts.add(alias);
    }
  }
  return [...hosts];
}

/** Resolves `[user@]alias[:port]` the way the ssh command would. */
export function resolveHost(configText: string, spec: string): ResolvedHost {
  const match = /^(?:ssh:\/\/)?(?:([^@]+)@)?(\[[^\]]+\]|[^:]+|[^:]*:[^:]*:.*?)(?::(\d+))?\/?$/.exec(spec.trim());
  if (!match) throw new Error(`Invalid SSH host "${spec}"`);
  const alias = match[2].replace(/^\[|\]$/g, '');
  // These end up in ProxyCommand, which runs in a shell, and may come from a project file.
  if ([alias, match[1] ?? ''].some((s) => /^-|[\s'"`$\\;&<>|(){}*?!]/.test(s))) throw new Error(`Invalid SSH host "${spec}"`);
  const raw = SSHConfig.parse(configText).compute(alias, { ignoreCase: true }) as Record<string, string | string[]>;
  const one = (key: string): string | undefined => {
    const value = raw[key];
    return Array.isArray(value) ? value.join(' ') : value;
  };

  const host = (one('hostname') ?? alias).replace(/%h/g, alias).replace(/%%/g, '%');
  const port = Number(match[3] ?? one('port') ?? 22);
  // ssh-config fills in the OS user when the file has none, which is also what ssh does.
  const username = match[1] ?? one('user') ?? os.userInfo().username;
  const expand = (value: string) =>
    expandHome(value.replace(/%([%hprudn])/g, (_, token: string) => ({
      '%': '%', h: host, p: String(port), r: username, u: os.userInfo().username, d: os.homedir(), n: alias,
    })[token]!));

  const configured = raw.identityfile === undefined ? [] : [raw.identityfile].flat();
  const identityFiles = configured.length
    ? configured.filter((f) => f.toLowerCase() !== 'none').map(expand)
    : DEFAULT_KEYS.map((name) => path.join(os.homedir(), '.ssh', name));
  const jump = one('proxyjump');
  const command = one('proxycommand');
  const agent = one('identityagent');
  return {
    alias,
    host,
    port,
    username,
    identityFiles,
    identitiesOnly: one('identitiesonly')?.toLowerCase() === 'yes',
    identityAgent: agent && agent !== 'SSH_AUTH_SOCK'
      ? (agent.startsWith('$') ? process.env[agent.slice(1).replace(/[{}]/g, '')] : expand(agent))
      : undefined,
    hostKeyAlias: one('hostkeyalias'),
    proxyJump: jump && jump.toLowerCase() !== 'none' ? jump.split(',').map((s) => s.trim()) : [],
    proxyCommand: command && command.toLowerCase() !== 'none' ? expand(command) : undefined,
  };
}
