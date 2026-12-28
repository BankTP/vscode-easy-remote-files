import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Host, SecretStore } from '../src/config.ts';
import type { Connector } from '../src/connector.ts';
import type { RemoteFs } from '../src/remoteFs.ts';
import { ServerSessions } from '../src/sessions.ts';

const server: Host = { id: 'a', name: 'A', type: 'sftp', auth: 'key', host: 'h', port: 22, username: 'u' };

function setup() {
  const opened: { closed: boolean }[] = [];
  const connector = {
    log: { info() {} },
    open: async () => {
      const fs = { closed: false };
      opened.push(fs);
      return { fs: fs as unknown as RemoteFs, address: '', close: () => void (fs.closed = true) };
    },
  } as unknown as Connector;
  return { opened, sessions: new ServerSessions(connector, { get: async () => ({}) } as unknown as SecretStore) };
}
const settled = () => new Promise((r) => setImmediate(r));

test('closing the tab disconnects, and the next request connects again', async () => {
  const { opened, sessions } = setup();
  sessions.setBrowsing(true);
  await sessions.use(server, async () => {});
  await sessions.use(server, async () => {});
  assert.deepEqual(opened.map((s) => s.closed), [false]);
  sessions.setBrowsing(false);
  await settled();
  assert.deepEqual(opened.map((s) => s.closed), [true]);
  await sessions.use(server, async () => {});
  assert.equal(opened.length, 2);
  sessions.dispose();
});

test('closing the tab lets a running request finish first', async () => {
  const { opened, sessions } = setup();
  sessions.setBrowsing(true);
  let finish = () => {};
  const saving = sessions.use(server, () => new Promise<void>((resolve) => (finish = resolve)));
  await settled();
  sessions.setBrowsing(false);
  await settled();
  assert.equal(opened[0].closed, false);
  finish();
  await saving;
  await settled();
  assert.equal(opened[0].closed, true);
});
