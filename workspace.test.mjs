import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { syncWorktree } from './workspace.mjs';

test('copies changes, removes stale files, and preserves node_modules', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-sync-'));
  const source = join(base, 'source');
  const destination = join(base, 'destination');
  try {
    await mkdir(join(source, 'nested'), { recursive: true });
    await mkdir(join(source, '.git'), { recursive: true });
    await mkdir(join(source, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(join(source, 'a.txt'), 'new');
    await writeFile(join(source, 'nested', 'b.txt'), 'nested');
    await writeFile(join(source, '.git', 'config'), 'ignored');
    await writeFile(join(source, 'node_modules', 'pkg', 'index.js'), 'ignored');
    await mkdir(join(destination, 'node_modules', 'old'), { recursive: true });
    await writeFile(join(destination, 'stale.txt'), 'stale');
    await writeFile(join(destination, 'node_modules', 'old', 'index.js'), 'keep');

    await syncWorktree(source, destination);

    assert.equal(await readFile(join(destination, 'a.txt'), 'utf8'), 'new');
    assert.equal(await readFile(join(destination, 'nested', 'b.txt'), 'utf8'), 'nested');
    await assert.rejects(stat(join(destination, 'stale.txt')));
    await assert.rejects(stat(join(destination, '.git')));
    assert.equal(await readFile(join(destination, 'node_modules', 'old', 'index.js'), 'utf8'), 'keep');
    await assert.rejects(stat(join(destination, 'node_modules', 'pkg')));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('enforces file limits', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-sync-limit-'));
  const source = join(base, 'source');
  const destination = join(base, 'destination');
  try {
    await mkdir(source);
    await writeFile(join(source, 'a.txt'), 'a');
    await writeFile(join(source, 'b.txt'), 'b');
    await assert.rejects(syncWorktree(source, destination, { maxFiles: 1 }), /too many files/i);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
