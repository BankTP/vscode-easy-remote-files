import * as fs from 'node:fs';
import * as path from 'node:path';

/** Certificates of FTPS servers that the system does not trust but the user accepted, by fingerprint. */
export class CertificateStore {
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  check(host: string, port: number, fingerprint: string): 'match' | 'changed' | 'unknown' {
    const known = this.read()[`${host}:${port}`];
    if (!known) return 'unknown';
    return known === fingerprint ? 'match' : 'changed';
  }

  trust(host: string, port: number, fingerprint: string): void {
    const all = { ...this.read(), [`${host}:${port}`]: fingerprint };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  }

  private read(): Record<string, string> {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8')) as Record<string, string>;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
  }
}
