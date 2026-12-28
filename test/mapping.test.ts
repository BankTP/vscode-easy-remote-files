import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { excludeFilter, PathMapper } from '../src/mapping.ts';

const target = {
  localRoot: 'app',
  remoteRoot: '/srv/site/',
  mappings: [{ local: '/', remote: '/' }, { local: '/public', remote: '/www/html' }, { local: 'cfg/', remote: 'etc/' }],
};

test('maps with the most specific mapping', () => {
  const m = new PathMapper('/work', target, path.posix);
  assert.equal(m.toRemote('/work/app/a/b.txt'), '/srv/site/a/b.txt');
  assert.equal(m.toRemote('/work/app/public/i.html'), '/srv/site/www/html/i.html');
  assert.equal(m.toRemote('/work/app/publicity.txt'), '/srv/site/publicity.txt');
  assert.equal(m.toRemote('/work/app/cfg/x'), '/srv/site/etc/x');
  assert.equal(m.toRemote('/work/app'), '/srv/site');
  assert.equal(m.toRemote('/work/app/..data/x'), '/srv/site/..data/x');
  assert.equal(m.toRemote('/work/other.txt'), undefined);
});

test('download roots include mapped folders nested in the selection', () => {
  const m = new PathMapper('/work', target, path.posix);
  assert.deepEqual(m.downloadRoots('/work/app').map((r) => r.remote), ['/srv/site', '/srv/site/www/html', '/srv/site/etc']);
  assert.deepEqual(m.downloadRoots('/work/app/public/js'), [{ local: '/work/app/public/js', remote: '/srv/site/www/html/js' }]);
});

test('works with Windows paths', () => {
  const m = new PathMapper('C:\\work', { localRoot: '', remoteRoot: '/', mappings: [{ local: '/src/web', remote: '/var/www' }] }, path.win32);
  assert.equal(m.toRemote('c:\\work\\src\\web\\js\\a.js'), '/var/www/js/a.js');
  assert.equal(m.toRemote('D:\\work\\src\\web\\a.js'), undefined);
  assert.equal(m.relative('C:\\work\\src\\a.js'), 'src/a.js');
});

test('rejects roots and mappings that escape', () => {
  assert.throws(() => new PathMapper('/work', { ...target, localRoot: '../x' }, path.posix), /outside/);
  assert.throws(() => new PathMapper('/work', { ...target, mappings: [{ local: '../../x', remote: '/' }] }, path.posix), /outside/);
  assert.throws(() => new PathMapper('/work', { ...target, mappings: [{ local: '/', remote: '../../etc' }] }, path.posix), /outside/);
  assert.throws(() => new PathMapper('/work', { ...target, remoteRoot: 'www' }, path.posix), /absolute/);
});

test('exclude patterns', () => {
  const excluded = excludeFilter(['.git', '*.log', 'build/out', '/dist/']);
  for (const p of ['.git', 'a/.git/config', 'x/y.log', 'build/out/a', 'dist', 'dist/a']) assert.ok(excluded(p), p);
  for (const p of ['', '.gitignore', 'a/build/out', 'a/dist', 'ylog']) assert.ok(!excluded(p), p);
});

test('finds the local path of a server path', () => {
  const mapper = new PathMapper('/work', { localRoot: 'app', remoteRoot: '/srv', mappings: [{ local: '/', remote: '/' }, { local: '/public', remote: '/html' }] });
  assert.equal(mapper.toLocal('/srv'), '/work/app');
  assert.equal(mapper.toLocal('/srv/src/a.php'), '/work/app/src/a.php');
  assert.equal(mapper.toLocal('/srv/html/index.html'), '/work/app/public/index.html');
  // The local folder "public" is uploaded to "html", so nothing local belongs to this one.
  assert.equal(mapper.toLocal('/srv/public/x'), undefined);
  assert.equal(mapper.toLocal('/etc'), undefined);
});
