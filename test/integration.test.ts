// Runs against a real OpenSSH server started for the test. Skipped where sshd is not installed.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, type ConnectOptions, type HostKeyQuestion, type ServerConfig } from '../src/connection.ts';
import { HostKeyStore } from '../src/hostKeys.ts';
import { excludeFilter, PathMapper } from '../src/mapping.ts';
import { exists, listFolder, readRemote, remove, writeRemote } from '../src/remoteFiles.ts';
import { download, isSafeName, planDownload, planUpload, upload } from '../src/transfer.ts';

const SSHD = '/usr/sbin/sshd';
const user = os.userInfo().username;

describe('with OpenSSH', { skip: !fs.existsSync(SSHD) }, () => {
  let dir: string;
  let sshd: ChildProcess;
  let port: number;
  let asked: string[];
  let hostQuestions: HostKeyQuestion[];
  const at = (...p: string[]) => path.join(dir, ...p);
  const write = (file: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), content);
  };

  const options = (over: Partial<ConnectOptions> = {}, answer?: string): ConnectOptions => ({
    secrets: {},
    sshConfigPath: at('config'),
    hostKeys: new HostKeyStore(at('own_hosts'), at('no_system_hosts')),
    log: () => {},
    timeoutMs: 8000,
    ui: {
      ask: async (prompt) => (asked.push(prompt), answer),
      confirmHostKey: async (q) => (hostQuestions.push(q), true),
    },
    ...over,
  });
  const byKey = (keyPath: string): ServerConfig =>
    ({ id: 't', name: 'T', type: 'sftp', auth: 'key', host: '127.0.0.1', port, username: user, keyPath: at(keyPath) });
  const byConfig = (sshHost: string): ServerConfig => ({ ...byKey('plain'), auth: 'sshConfig', keyPath: undefined, sshHost });

  before(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-deployment-')));
    const keygen = (name: string, passphrase: string, ...extra: string[]) =>
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', passphrase, '-f', at(name), ...extra]);
    keygen('hostkey', '');
    keygen('plain', '');
    keygen('locked', 'open sesame');
    keygen('stranger', '');
    fs.writeFileSync(at('authorized'), fs.readFileSync(at('plain.pub'), 'utf8') + fs.readFileSync(at('locked.pub'), 'utf8'));
    port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = s.address() as net.AddressInfo;
        s.close(() => resolve(free));
      });
    });
    write('sshd_config', [
      `Port ${port}`, 'ListenAddress 127.0.0.1', `HostKey ${at('hostkey')}`, `AuthorizedKeysFile ${at('authorized')}`,
      'StrictModes no', 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin yes',
      'Subsystem sftp internal-sftp', `PidFile ${at('pid')}`, 'MaxStartups 100', '',
    ].join('\n'));
    write('config', `
Host direct
  HostName 127.0.0.1
  Port ${port}
  User ${user}
  IdentityFile ${at('plain')}
  IdentityAgent none
Host jumped
  HostName localhost
  Port ${port}
  User ${user}
  IdentityFile ${at('plain')}
  IdentityAgent none
  ProxyJump direct
Host proxied
  HostName 127.0.0.1
  Port ${port}
  User ${user}
  IdentityFile ${at('plain')}
  IdentityAgent none
  ProxyCommand ${process.execPath} ${at('pipe.cjs')} %h %p
`);
    write('pipe.cjs', 'const s=require("net").connect(+process.argv[3],process.argv[2]);process.stdin.pipe(s).pipe(process.stdout)');
    fs.mkdirSync('/run/sshd', { recursive: true });
    sshd = spawn(SSHD, ['-D', '-e', '-f', at('sshd_config')], { stdio: 'ignore' });
    for (let i = 0; i < 50; i++) {
      const up = await new Promise((resolve) => {
        const s = net.connect(port, '127.0.0.1', () => (s.destroy(), resolve(true))).on('error', () => resolve(false));
      });
      if (up) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('sshd did not start');
  });
  after(() => {
    sshd?.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const reset = () => {
    asked = [];
    hostQuestions = [];
  };

  test('key file, and the host key is confirmed only once', async () => {
    reset();
    for (let i = 0; i < 2; i++) {
      const s = await connect(byKey('plain'), options());
      assert.ok((await s.fs.home()).startsWith('/'));
      s.close();
    }
    assert.equal(hostQuestions.length, 1);
    assert.match(hostQuestions[0].fingerprint, /^SHA256:/);
    assert.equal(hostQuestions[0].changed, false);
  });

  test('rejecting the host key stops the connection', async () => {
    reset();
    const o = options({ hostKeys: new HostKeyStore(at('other_hosts'), at('none')) });
    o.ui.confirmHostKey = async () => false;
    await assert.rejects(connect(byKey('plain'), o), /host key .* not accepted/);
  });

  test('encrypted key: stored, asked for, and cancelled', async () => {
    reset();
    (await connect(byKey('locked'), options({ secrets: { passphrase: 'open sesame' } }))).close();
    assert.equal(asked.length, 0);
    (await connect(byKey('locked'), options({}, 'open sesame'))).close();
    assert.equal(asked.length, 1);
    await assert.rejects(connect(byKey('locked'), options()), /Cancelled/);
    await assert.rejects(connect(byKey('locked'), options({}, 'nope')), /Wrong passphrase/);
  });

  test('clear errors for a refused key, a public key and a closed port', async () => {
    reset();
    await assert.rejects(connect(byKey('stranger'), options()), /Authentication failed .*stranger/);
    await assert.rejects(connect(byKey('plain.pub'), options()), /public key/);
    await assert.rejects(connect(byKey('missing'), options()), /Cannot read the private key/);
    await assert.rejects(connect({ ...byKey('plain'), port: 1 }, options()), /ECONNREFUSED/);
  });

  test('ssh config: direct, ProxyJump and ProxyCommand', async () => {
    reset();
    for (const host of ['direct', 'jumped', 'proxied']) {
      const s = await connect(byConfig(host), options());
      assert.ok(await s.fs.home(), host);
      s.close();
    }
  });

  test('ssh config with an agent and IdentitiesOnly', async () => {
    reset();
    const out = execFileSync('ssh-agent', ['-s', '-a', at('agent.sock')], { encoding: 'utf8' });
    const pid = Number(/SSH_AGENT_PID=(\d+)/.exec(out)![1]);
    try {
      execFileSync('ssh-add', ['-q', at('stranger'), at('plain')], { env: { ...process.env, SSH_AUTH_SOCK: at('agent.sock') }, stdio: 'ignore' });
      fs.copyFileSync(at('plain.pub'), at('only.pub'));
      write('config_agent', `Host a\n HostName 127.0.0.1\n Port ${port}\n User ${user}\n IdentityAgent ${at('agent.sock')}\n IdentityFile ${at('only')}\n IdentitiesOnly yes\n`);
      (await connect(byConfig('a'), options({ sshConfigPath: at('config_agent') }))).close();
      assert.equal(asked.length, 0);
    } finally {
      process.kill(pid);
    }
  });

  test('uploads and downloads trees through mappings', async () => {
    reset();
    const lines: string[] = [];
    const run = {
      log: { info: (m: string) => lines.push(m), error: (m: string) => lines.push(m) },
      signal: new AbortController().signal,
      onProgress: () => {},
    };
    const big = Buffer.alloc(3_000_000, 'abc123');
    write('p/a ไทย.txt', 'one');
    write('p/public/big.bin', big);
    write('p/public/empty', '');
    write('p/node_modules/x.js', 'no');
    fs.mkdirSync(at('p/emptydir'));
    fs.symlinkSync('..', at('p/public/loop'));
    const target = { localRoot: '', remoteRoot: at('srv/deep'), mappings: [{ local: '/', remote: '/' }, { local: '/public', remote: '/www' }] };
    const excluded = excludeFilter(['node_modules']);
    const s = await connect(byKey('plain'), options());

    const up = await planUpload([at('p')], new PathMapper(at('p'), target), excluded, run.signal);
    assert.deepEqual(await upload(up, s.fs, run), { ok: 3, failed: 0, bytes: big.length + 3, cancelled: false });
    assert.deepEqual(up.skipped.map((x) => x.reason).sort(), ['excluded', 'link to a folder']);
    assert.ok(fs.readFileSync(at('srv/deep/www/big.bin')).equals(big));
    assert.equal(fs.readFileSync(at('srv/deep/a ไทย.txt'), 'utf8'), 'one');
    assert.ok(fs.statSync(at('srv/deep/emptydir')).isDirectory());
    assert.ok(!fs.existsSync(at('srv/deep/public')));

    const copy = new PathMapper(at('q'), target);
    write('q/a ไทย.txt', 'old');
    fs.chmodSync(at('q/a ไทย.txt'), 0o755);
    const down = await planDownload([at('q')], copy, excluded, s.fs, run.signal);
    assert.deepEqual((await download(down, s.fs, run)).ok, 3);
    assert.ok(fs.readFileSync(at('q/public/big.bin')).equals(big));
    assert.equal(fs.readFileSync(at('q/a ไทย.txt'), 'utf8'), 'one');
    assert.equal(fs.statSync(at('q/a ไทย.txt')).mode & 0o777, 0o755);
    assert.ok(!fs.existsSync(at('q/www')));

    const missing = await planDownload([at('q/nope.txt')], copy, excluded, s.fs, run.signal);
    assert.equal((await download(missing, s.fs, run)).failed, 1);
    assert.ok(lines.some((l) => /^FAILED .*nope\.txt: No such file/.test(l)));

    write('p/clash', 'file');
    fs.mkdirSync(at('srv/deep/clash'));
    const clash = await planUpload([at('p/clash')], new PathMapper(at('p'), target), excluded, run.signal);
    assert.equal((await upload(clash, s.fs, run)).failed, 1);
    s.close();
  });

  test('browses, edits, renames and deletes', async () => {
    reset();
    const s = await connect(byKey('plain'), options());
    write('b/keep/precious', 'x');
    write('b/www/file10', '12345');
    write('b/www/file9', '');
    write('b/www/sub/deep/x', '');
    fs.symlinkSync(at('b/keep'), at('b/www/dirlink'));
    fs.symlinkSync('nowhere', at('b/www/broken'));
    fs.symlinkSync('file10', at('b/www/link'));
    const listed = await listFolder(s.fs, at('b/www'));
    assert.deepEqual(listed.map((e) => [e.name, e.type, e.link]), [
      ['dirlink', 'dir', true], ['sub', 'dir', false], ['broken', 'other', true], ['file9', 'file', false], ['file10', 'file', false], ['link', 'file', true],
    ]);
    assert.equal(listed[4].size, 5);
    assert.ok(Math.abs(listed[4].modified! - Date.now()) < 60_000);

    await writeRemote(s.fs, at('b/www/link'), Buffer.from('ไทย'));
    assert.equal(fs.readFileSync(at('b/www/file10'), 'utf8'), 'ไทย');
    assert.equal((await readRemote(s.fs, at('b/www/file10'))).toString(), 'ไทย');
    await writeRemote(s.fs, at('b/www/new'), Buffer.alloc(0));
    assert.equal((await readRemote(s.fs, at('b/www/new'))).length, 0);
    await s.fs.rename(at('b/www/new'), at('b/www/renamed'));
    assert.deepEqual([await exists(s.fs, at('b/www/new')), await exists(s.fs, at('b/www/renamed')), await exists(s.fs, at('b/www/broken'))], [false, true, true]);

    const { signal } = new AbortController();
    await assert.rejects(remove(s.fs, at('b/www/sub'), signal, false));
    await assert.rejects(remove(s.fs, at('b/www'), AbortSignal.abort()));
    assert.ok(fs.existsSync(at('b/www/sub/deep/x')));
    await remove(s.fs, at('b/www'), signal);
    assert.ok(!fs.existsSync(at('b/www')));
    assert.equal(fs.readFileSync(at('b/keep/precious'), 'utf8'), 'x');
    s.close();
  });

  test('a lost connection fails the transfer instead of hanging', async () => {
    reset();
    for (let i = 0; i < 30; i++) write(`many/${i}`, Buffer.alloc(2_000_000, 1));
    const s = await connect(byKey('plain'), options());
    const mapper = new PathMapper(at('many'), { localRoot: '', remoteRoot: at('srv/many'), mappings: [] });
    const signal = new AbortController().signal;
    const plan = await planUpload([at('many')], mapper, () => false, signal);
    const result = await upload(plan, s.fs, {
      log: { info() {}, error() {} }, signal, onProgress: (done) => { if (done === 2) s.close(); },
    });
    assert.equal(result.ok + result.failed, 30);
    assert.ok(result.failed > 20);
  });
});

test('files deleted locally are skipped, not failed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erf-'));
  try {
    fs.writeFileSync(path.join(dir, 'kept'), '1');
    const mapper = new PathMapper(dir, { localRoot: '', remoteRoot: '/srv', mappings: [] });
    const plan = await planUpload([path.join(dir, 'gone'), path.join(dir, 'kept')], mapper, () => false, new AbortController().signal);
    assert.deepEqual(plan.files.map((f) => f.remote), ['/srv/kept']);
    assert.deepEqual(plan.skipped, [{ path: path.join(dir, 'gone'), reason: 'deleted locally' }]);
    assert.deepEqual(plan.failed, []);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});

test('names from the server cannot leave the folder', () => {
  for (const n of ['', '.', '..', 'a/b', 'a\0']) assert.ok(!isSafeName(n, 'linux'), n);
  for (const n of ['..\\x', 'C:x', 'a?']) assert.ok(!isSafeName(n, 'win32'), n);
  assert.ok(isSafeName('a\\b', 'linux') && isSafeName('.env', 'win32'));
});
