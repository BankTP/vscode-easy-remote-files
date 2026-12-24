import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOn, move, NOTHING, turn, type Selection } from '../src/selection.ts';

test('nothing uploads until something is turned on', () => {
  assert.ok(!isOn(NOTHING, 'a.php'));
  const s = turn(NOTHING, 'src/a.php', true);
  assert.deepEqual(s, { mode: 'selected', on: ['src/a.php'], off: [] });
  assert.ok(isOn(s, 'src/a.php'));
  for (const p of ['src', 'src/a.php5', 'src/b.php', 'a.php']) assert.ok(!isOn(s, p), p);
  assert.deepEqual(turn(s, 'src/a.php', false), { mode: 'selected', on: [], off: [] });
  assert.deepEqual(NOTHING, { mode: 'off', on: [], off: [] });
});

test('the closest file or folder decides', () => {
  let s = turn(NOTHING, 'src', true);
  s = turn(s, 'src/lib', false);
  s = turn(s, 'src/lib/x.php', true);
  assert.ok(isOn(s, 'src/a.php') && isOn(s, 'src/lib/x.php'));
  assert.ok(!isOn(s, 'src/lib') && !isOn(s, 'src/lib/y.php') && !isOn(s, 'srcs'));
  // Turning the whole folder on again forgets what was set inside it.
  assert.deepEqual(turn(s, 'src', true), { mode: 'selected', on: ['src'], off: [] });
  assert.deepEqual(turn(s, 'src', false), { mode: 'selected', on: [], off: [] });
});

test('single files can be turned off when all files upload', () => {
  const all: Selection = { mode: 'all', on: [], off: [] };
  assert.ok(isOn(all, 'x') && isOn(all, ''));
  const s = turn(all, 'config.php', false);
  assert.ok(!isOn(s, 'config.php') && isOn(s, 'index.php'));
  assert.deepEqual(turn(s, 'config.php', true), all);
  assert.deepEqual(turn(NOTHING, 'x', false), NOTHING);
});

test('the workspace folder itself can be turned on', () => {
  const s = turn(NOTHING, '', true);
  assert.ok(isOn(s, 'a/b.php'));
  assert.ok(!isOn(turn(s, 'a', false), 'a/b.php'));
});

test('a selection follows renamed files and folders', () => {
  const s: Selection = { mode: 'selected', on: ['src/a.php', 'srcs'], off: ['src/lib'] };
  assert.deepEqual(move(s, 'src', 'app/src'), { mode: 'selected', on: ['app/src/a.php', 'srcs'], off: ['app/src/lib'] });
});
