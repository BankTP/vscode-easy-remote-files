import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkHostKey, HostKeyStore } from '../src/hostKeys.ts';
import { listAliases, readSshConfig, resolveHost } from '../src/sshConfig.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-deployment-'));

test('ssh config: aliases, wildcards, tokens and Include', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'conf.d'));
  fs.writeFileSync(path.join(dir, 'conf.d', 'a.conf'), 'Host inc\n  HostName inc.example.com\n  Port 2200\n');
  fs.writeFileSync(path.join(dir, 'config'), `Include ${dir}/conf.d/*.conf
ServerAliveInterval 5
Host web web2
  HostName %h.example.com
  User=deploy
  IdentityFile "~/.ssh/my key"
  IdentitiesOnly yes
  ProxyJump admin@bastion:2222,inner
Host *
  User fallback
`);
  const text = readSshConfig(path.join(dir, 'config'));
  assert.deepEqual(listAliases(text), ['inc', 'web', 'web2']);

  const web = resolveHost(text, 'web');
  assert.equal(web.host, 'web.example.com');
  assert.equal(web.username, 'deploy');
  assert.equal(web.port, 22);
  assert.deepEqual(web.identityFiles, [path.join(os.homedir(), '.ssh', 'my key')]);
  assert.equal(web.identitiesOnly, true);
  assert.deepEqual(web.proxyJump, ['admin@bastion:2222', 'inner']);

  const inc = resolveHost(text, 'inc');
  assert.deepEqual([inc.host, inc.port, inc.username], ['inc.example.com', 2200, 'fallback']);
  const hop = resolveHost(text, 'admin@bastion:2222');
  assert.deepEqual([hop.host, hop.port, hop.username], ['bastion', 2222, 'admin']);
  assert.equal(readSshConfig(path.join(dir, 'missing')), '');
});

test('ssh config: rejects hosts that could inject into ProxyCommand', () => {
  for (const spec of ['a;id', '$(id)', '`id`', '-oProxyCommand=x', 'a b', '$x@host', 'a|b']) {
    assert.throws(() => resolveHost('', spec), /Invalid SSH host/, spec);
  }
  assert.equal(resolveHost('', 'me@[::1]:2222').host, '::1');
});

const key = (type: string, body: string) => {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(type.length);
  return Buffer.concat([length, Buffer.from(type + body)]);
};

test('known_hosts matching', () => {
  const good = key('ssh-ed25519', 'good');
  const bad = key('ssh-ed25519', 'bad');
  const line = (host: string) => `${host} ssh-ed25519 ${good.toString('base64')}\n`;
  assert.equal(checkHostKey(line('a.com,b.com'), 'b.com', 22, good), 'match');
  assert.equal(checkHostKey(line('b.com'), 'b.com', 22, bad), 'changed');
  assert.equal(checkHostKey(line('b.com'), 'b.com', 2222, good), 'unknown');
  assert.equal(checkHostKey(line('[b.com]:2222'), 'b.com', 2222, good), 'match');
  assert.equal(checkHostKey(line('b.com'), 'b.com', 22, key('ssh-rsa', 'x')), 'unknown');
  assert.equal(checkHostKey(line('*.com,!b.com'), 'b.com', 22, good), 'unknown');
  assert.equal(checkHostKey(`@revoked ${line('b.com')}`, 'b.com', 22, good), 'changed');
  const salt = Buffer.from('0123456789');
  const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update('b.com').digest('base64')}`;
  assert.equal(checkHostKey(line(hashed), 'b.com', 22, good), 'match');
});

test('an accepted key overrides a stale known_hosts line', () => {
  const dir = tmp();
  const system = path.join(dir, 'system');
  const old = key('ssh-ed25519', 'old');
  const fresh = key('ssh-ed25519', 'new');
  fs.writeFileSync(system, `h ssh-ed25519 ${old.toString('base64')}\n`);
  const store = new HostKeyStore(path.join(dir, 'x', 'own'), system);
  assert.equal(store.check('h', 22, fresh), 'changed');
  store.trust('h', 22, fresh);
  assert.equal(store.check('h', 22, fresh), 'match');
  assert.equal(store.check('h', 22, old), 'changed');
});
