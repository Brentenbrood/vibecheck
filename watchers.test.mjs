import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createWatcherManager, ignoredWatchPath } from './watchers.mjs';

test('ignores git metadata, dependencies, and project output', () => {
  assert.equal(ignoredWatchPath('.git/index', 'dist'), true);
  assert.equal(ignoredWatchPath('node_modules/pkg/index.js', 'dist'), true);
  assert.equal(ignoredWatchPath('dist/index.html', 'dist'), true);
  assert.equal(ignoredWatchPath('src/index.js', 'dist'), false);
  assert.equal(ignoredWatchPath(null, 'dist'), false);
});

test('coalesces rapid changes and stops cleanly', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-watch-'));
  try {
    await mkdir(join(base, 'src'));
    const calls = [];
    const manager = createWatcherManager({
      debounceMs: 80,
      pollMs: 10_000,
      onChange: id => calls.push(id),
    });
    manager.start({ id: 'session', path: base, output: 'dist' });
    await writeFile(join(base, 'src', 'a.js'), 'a');
    await writeFile(join(base, 'src', 'b.js'), 'b');
    await delay(250);
    assert.equal(calls.filter(id => id === 'session').length, 1);

    manager.stop('session');
    await writeFile(join(base, 'src', 'c.js'), 'c');
    await delay(200);
    assert.equal(calls.length, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ignored paths do not trigger a build', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-watch-ignore-'));
  try {
    await mkdir(join(base, '.git'));
    await mkdir(join(base, 'node_modules'));
    await mkdir(join(base, 'dist'));
    const calls = [];
    const manager = createWatcherManager({ debounceMs: 50, onChange: id => calls.push(id) });
    manager.start({ id: 'session', path: base, output: 'dist' });
    await writeFile(join(base, '.git', 'index'), 'x');
    await writeFile(join(base, 'node_modules', 'x.js'), 'x');
    await writeFile(join(base, 'dist', 'x.js'), 'x');
    await delay(200);
    assert.deepEqual(calls, []);
    manager.stopAll();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
