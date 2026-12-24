import { createHash, createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { wildcard } from './sshConfig.ts';

export type HostKeyStatus = 'match' | 'changed' | 'unknown';

interface Entry {
  type: string;
  key: string;
  revoked: boolean;
}

export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

export function keyType(key: Buffer): string {
  return key.toString('latin1', 4, 4 + key.readUInt32BE(0));
}

function lookupName(host: string, port: number): string {
  return port === 22 ? host : `[${host}]:${port}`;
}

function matchesHost(field: string, name: string): boolean {
  if (field.startsWith('|1|')) {
    const [, , salt, hash] = field.split('|');
    return createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64') === hash;
  }
  let matched = false;
  for (const pattern of field.split(',')) {
    const negated = pattern.startsWith('!');
    // Square brackets are literal in known_hosts, and wildcard() escapes them.
    if (!wildcard(negated ? pattern.slice(1) : pattern).test(name)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function entries(text: string, host: string, port: number): Entry[] {
  const found: Entry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (!parts[0] || parts[0].startsWith('#')) continue;
    const marker = parts[0].startsWith('@') ? parts.shift() : undefined;
    if (marker === '@cert-authority' || parts.length < 3) continue;
    if (matchesHost(parts[0], lookupName(host, port))) {
      found.push({ type: parts[1], key: parts[2], revoked: marker === '@revoked' });
    }
  }
  return found;
}

export function checkHostKey(text: string, host: string, port: number, key: Buffer): HostKeyStatus {
  const encoded = key.toString('base64');
  const known = entries(text, host, port);
  if (known.some((e) => e.revoked && e.key === encoded)) return 'changed';
  if (known.some((e) => !e.revoked && e.key === encoded)) return 'match';
  return known.some((e) => !e.revoked && e.type === keyType(key)) ? 'changed' : 'unknown';
}

/** Combines the user's known_hosts (read only) with keys accepted in the extension. */
export class HostKeyStore {
  private readonly file: string;
  private readonly systemFile: string;

  constructor(file: string, systemFile = path.join(os.homedir(), '.ssh', 'known_hosts')) {
    this.file = file;
    this.systemFile = systemFile;
  }

  check(host: string, port: number, key: Buffer): HostKeyStatus {
    // A key accepted here overrides a stale line in known_hosts, which is never edited.
    const own = checkHostKey(read(this.file), host, port, key);
    return own === 'unknown' ? checkHostKey(read(this.systemFile), host, port, key) : own;
  }

  /** Key algorithms already known for a host, so the server is asked for a key that can be compared. */
  knownAlgorithms(host: string, port: number): string[] {
    const known = [...entries(read(this.file), host, port), ...entries(read(this.systemFile), host, port)];
    const types = new Set(known.filter((e) => !e.revoked).map((e) => e.type));
    return [...types].flatMap((t) => (t === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [t]));
  }

  trust(host: string, port: number, key: Buffer): void {
    const name = lookupName(host, port);
    const kept = read(this.file).split('\n').filter((l) => l && l.split(' ')[0] !== name);
    kept.push(`${name} ${keyType(key)} ${key.toString('base64')}`);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${kept.join('\n')}\n`, { mode: 0o600 });
  }
}

function read(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw e;
  }
}
