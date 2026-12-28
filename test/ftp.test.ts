// Runs against a real vsftpd started for the test. Skipped where it is not installed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { after, before, describe, test } from 'node:test';
import { CertificateStore } from '../src/certificates.ts';
import type { Protocol, ServerConfig } from '../src/connection.ts';
import { connectFtp, type CertificateQuestion, type FtpOptions } from '../src/ftp.ts';
import { PathMapper } from '../src/mapping.ts';
import { exists, listFolder, readRemote, remove, writeRemote } from '../src/remoteFiles.ts';
import { download, planDownload, planUpload, upload } from '../src/transfer.ts';

const VSFTPD = '/usr/sbin/vsftpd';

describe('with vsftpd', { skip: !fs.existsSync(VSFTPD) }, () => {
  let dir: string;
  const servers: ChildProcess[] = [];
  const ports = {} as Record<'ftp' | 'ftps' | 'ftps-implicit' | 'single', number>;
  let asked: string[] = [];
  let questions: CertificateQuestion[] = [];
  const at = (...p: string[]) => path.join(dir, ...p);
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), content);
  };
  const server = (type: Protocol, port = ports[type as 'ftp']): ServerConfig =>
    ({ id: 't', name: 'T', type, auth: 'password', host: '127.0.0.1', port, username: 'anonymous' });
  const options = (over: Partial<FtpOptions> = {}): FtpOptions => ({
    secrets: { password: 'x' },
    certificates: new CertificateStore(at('certificates.json')),
    log: () => {},
    timeoutMs: 5000,
    ui: {
      ask: async (prompt) => (asked.push(prompt), undefined),
      confirmCertificate: async (q) => (questions.push(q), true),
    },
    ...over,
  });
  const run = (lines: string[] = [], onProgress: (done: number) => void = () => {}) => ({
    log: { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
    signal: new AbortController().signal,
    onProgress,
  });

  const start = async (name: keyof typeof ports, extra: string[]) => {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = s.address() as net.AddressInfo;
        s.close(() => resolve(free));
      });
    });
    ports[name] = port;
    write(`${name}.conf`, [
      'listen=YES', 'listen_address=127.0.0.1', `listen_port=${port}`, 'background=NO', 'run_as_launching_user=YES',
      'anonymous_enable=YES', 'local_enable=NO', 'write_enable=YES', 'anon_upload_enable=YES', 'anon_mkdir_write_enable=YES',
      'anon_other_write_enable=YES', 'anon_world_readable_only=NO', `anon_root=${at('srv')}`, 'anon_umask=022',
      'seccomp_sandbox=NO', `vsftpd_log_file=${at('log')}`, ...extra, '',
    ].join('\n'));
    servers.push(spawn(VSFTPD, [at(`${name}.conf`)], { stdio: 'ignore' }));
    for (let i = 0; i < 50; i++) {
      const up = await new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1', () => (s.destroy(), resolve(true))).on('error', () => resolve(false));
      });
      if (up) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('vsftpd did not start');
  };

  before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erf-ftp-')));
    fs.mkdirSync(at('srv'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ftp.test', '-keyout', at('key.pem'), '-out', at('cert.pem')], { stdio: 'ignore' });
    // Requires that data connections resume the TLS session, as many servers do.
    const tls = ['ssl_enable=YES', 'allow_anon_ssl=YES', 'force_anon_logins_ssl=YES', 'force_anon_data_ssl=YES', 'require_ssl_reuse=YES', `rsa_cert_file=${at('cert.pem')}`, `rsa_private_key_file=${at('key.pem')}`];
    await start('ftp', []);
    await start('ftps', tls);
    await start('ftps-implicit', [...tls, 'implicit_ssl=YES']);
    await start('single', ['max_per_ip=1']);
  });
  after(() => {
    for (const s of servers) s.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const type of ['ftp', 'ftps', 'ftps-implicit'] as const) {
    test(`${type}: browses, edits, renames and deletes`, async () => {
      const base = `srv/${type}-browse`;
      write(`${base}/keep/precious`, 'x');
      write(`${base}/www/a ไทย [1].txt`, '12345');
      write(`${base}/www/sub dir/deep/.hidden`, '');
      fs.symlinkSync(at(base, 'keep'), at(base, 'www/dirlink'));
      const s = await connectFtp(server(type), options());
      const www = at(base, 'www');
      const listed = await listFolder(s.fs, www);
      assert.deepEqual(listed.map((e) => [e.name, e.type, e.link, e.type === 'file' ? e.size : 0]), [
        ['dirlink', 'dir', true, 0], ['sub dir', 'dir', false, 0], ['a ไทย [1].txt', 'file', false, 5],
      ]);
      const stat = await s.fs.stat(`${www}/a ไทย [1].txt`);
      assert.ok(Math.abs(stat!.modified! - Date.now()) < 60_000);

      await writeRemote(s.fs, `${www}/a ไทย [1].txt`, Buffer.from('new'));
      assert.equal((await readRemote(s.fs, `${www}/a ไทย [1].txt`)).toString(), 'new');
      await writeRemote(s.fs, `${www}/empty`, Buffer.alloc(0));
      await s.fs.rename(`${www}/empty`, `${www}/re named`);
      assert.deepEqual([await exists(s.fs, `${www}/empty`), await exists(s.fs, `${www}/re named`)], [false, true]);

      const { signal } = new AbortController();
      await assert.rejects(remove(s.fs, `${www}/sub dir`, signal, false));
      // Even when the server lists the link as a folder.
      await remove(s.fs, `${www}/dirlink`, signal, true);
      fs.symlinkSync(at(base, 'keep'), at(base, 'www/dirlink'));
      await remove(s.fs, www, signal);
      assert.ok(!fs.existsSync(www));
      assert.equal(fs.readFileSync(at(base, 'keep/precious'), 'utf8'), 'x');
      s.close();
    });

    test(`${type}: uploads and downloads trees`, async () => {
      const big = Buffer.alloc(3_000_000, 'abc123');
      write(`${type}/a ไทย [1].txt`, 'one');
      write(`${type}/sub dir/big.bin`, big);
      write(`${type}/sub dir/.hidden`, 'dot');
      write(`${type}/sub dir/empty`, '');
      fs.mkdirSync(at(type, 'emptydir'));
      const remote = at('srv', type, 'deep');
      const target = { localRoot: '', remoteRoot: remote, mappings: [] };
      const s = await connectFtp(server(type), options());
      assert.equal(s.address, `anonymous@127.0.0.1:${ports[type]}`);
      assert.ok((await s.fs.home()).startsWith('/'));

      const plan = await planUpload([at(type)], new PathMapper(at(type), target), () => false, run().signal);
      const sent: string[] = [];
      const up = await upload(plan, s.fs, run(sent));
      assert.deepEqual(up, { ok: 4, failed: 0, bytes: big.length + 6, cancelled: false }, sent.join('\n'));
      assert.ok(fs.readFileSync(path.join(remote, 'sub dir/big.bin')).equals(big));
      assert.equal(fs.readFileSync(path.join(remote, 'a ไทย [1].txt'), 'utf8'), 'one');
      assert.ok(fs.statSync(path.join(remote, 'emptydir')).isDirectory());

      fs.symlinkSync('sub dir', path.join(remote, 'dirlink'));
      fs.symlinkSync('sub dir/.hidden', path.join(remote, 'filelink'));
      fs.symlinkSync('nowhere', path.join(remote, 'broken'));
      const copy = new PathMapper(at(`${type}-copy`), target);
      const down = await planDownload([at(`${type}-copy`)], copy, () => false, s.fs, run().signal);
      assert.deepEqual(down.skipped.map((x) => x.reason).sort(), ['broken link', 'link to a folder']);
      assert.equal((await download(down, s.fs, run())).ok, 5);
      assert.ok(fs.readFileSync(at(`${type}-copy/sub dir/big.bin`)).equals(big));
      assert.equal(fs.readFileSync(at(`${type}-copy/filelink`), 'utf8'), 'dot');

      const lines: string[] = [];
      const missing = await planDownload([at(`${type}-copy/nope`)], copy, () => false, s.fs, run().signal);
      assert.equal((await download(missing, s.fs, run(lines))).failed, 1);
      assert.match(lines[0], /No such file/);
      s.close();
      assert.ok(s.fs.closed);
    });
  }

  test('an untrusted certificate is confirmed once, and again when it changes', async () => {
    const certificates = new CertificateStore(at('fresh.json'));
    questions = [];
    for (let i = 0; i < 2; i++) (await connectFtp(server('ftps'), options({ certificates }))).close();
    assert.equal(questions.length, 1);
    assert.equal(questions[0].problem, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    assert.equal(questions[0].subject, 'CN=ftp.test');
    assert.equal(questions[0].changed, false);

    certificates.trust('127.0.0.1', ports.ftps, 'AA:BB');
    const refuse = options({ certificates });
    refuse.ui.confirmCertificate = async (q) => (questions.push(q), false);
    await assert.rejects(connectFtp(server('ftps'), refuse), /certificate of 127\.0\.0\.1 was not accepted/);
    assert.equal(questions[1].changed, true);
  });

  test('a data connection answered with another certificate gets no data', async () => {
    const pem = (name: string) => fs.readFileSync(at(`${name}.pem`));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=ftp.test', '-keyout', at('key2.pem'), '-out', at('cert2.pem')], { stdio: 'ignore' });
    let received = 0;
    const data = tls.createServer({ key: pem('key2'), cert: pem('cert2') }, (socket) => {
      socket.on('data', (d) => (received += d.length)).on('error', () => {});
    }).listen(0, '127.0.0.1');
    const replies: Record<string, string> = {
      PWD: '257 "/"', PASS: '230 ok', USER: '331 password', FEAT: '211 none', STOR: '150 go',
    };
    const control = tls.createServer({ key: pem('key'), cert: pem('cert') }, (socket) => {
      socket.write('220 hi\r\n');
      socket.on('error', () => {}).on('data', (d) => {
        const command = d.toString().split(/[ \r]/)[0];
        socket.write(`${command === 'EPSV' ? `229 ok (|||${(data.address() as net.AddressInfo).port}|)` : replies[command] ?? '200 ok'}\r\n`);
      });
    }).listen(0, '127.0.0.1');
    await new Promise((r) => setTimeout(r, 100));
    try {
      write('secret', 'secret');
      const s = await connectFtp(server('ftps-implicit', (control.address() as net.AddressInfo).port), options());
      await assert.rejects(s.fs.put(at('secret'), '/secret'), /another certificate/);
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(received, 0);
    } finally {
      control.close();
      data.close();
    }
  });

  test('clear errors for a login, a server without TLS and a closed port', async () => {
    await assert.rejects(connectFtp({ ...server('ftp'), username: 'someone' }, options()), /refused the login of someone: 530/);
    await assert.rejects(connectFtp(server('ftps', ports.ftp), options()), /does not support FTP over TLS/);
    await assert.rejects(connectFtp(server('ftp', 1), options()), /ECONNREFUSED/);
    await assert.rejects(connectFtp({ ...server('ftp'), username: 'someone' }, options({ secrets: {} })), /Cancelled/);
    assert.deepEqual(asked, [`Password for someone@127.0.0.1:${ports.ftp}`]);
  });

  const many = async (port: number, onProgress?: (done: number) => void, lines?: string[]) => {
    for (let i = 0; i < 12; i++) write(`many/${i}`, Buffer.alloc(500_000, i));
    const s = await connectFtp(server('ftp', port), options());
    const mapper = new PathMapper(at('many'), { localRoot: '', remoteRoot: at('srv/many'), mappings: [] });
    const plan = await planUpload([at('many')], mapper, () => false, run().signal);
    const result = await upload(plan, s.fs, run(lines, (done) => onProgress?.(done)));
    s.close();
    return result;
  };

  test('works with a server that allows one connection', async () => {
    assert.deepEqual(await many(ports.single), { ok: 12, failed: 0, bytes: 6_000_000, cancelled: false });
  });

  test('a lost connection fails the transfer instead of hanging', async () => {
    const s = await connectFtp(server('ftp'), options());
    const mapper = new PathMapper(at('many'), { localRoot: '', remoteRoot: at('srv/lost'), mappings: [] });
    const plan = await planUpload([at('many')], mapper, () => false, run().signal);
    const result = await upload(plan, s.fs, run([], (done) => { if (done === 2) s.close(); }));
    assert.equal(result.ok + result.failed, 12);
    assert.ok(result.failed > 5);
    await assert.rejects(s.fs.list('/'), /lost/);
  });

  test('a session dropped by the server is reported as closed', async () => {
    const s = await connectFtp(server('ftp'), options());
    await s.fs.list('/');
    // Each connection has its own process, a child of the server.
    execFileSync('pkill', ['-P', String(servers[0].pid)]);
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(s.fs.closed);
  });
});
