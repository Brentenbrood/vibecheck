import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './builds.mjs';
import {
  projectForRepository, readWorktree, resolveWorktreePath, resolveWorktreeRoot, scanWorktrees,
} from './worktrees.mjs';

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-worktrees-'));
  const repo = join(base, 'repo');
  const root = join(base, 'worktrees');
  await mkdir(repo);
  await mkdir(root);
  await mkdir(join(root, 'hash'));
  await run('git', ['-C', repo, 'init', '--quiet']);
  await run('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  await run('git', ['-C', repo, 'config', 'user.name', 'Test']);
  await run('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/widget.git']);
  await writeFile(join(repo, 'a.txt'), 'hello');
  await run('git', ['-C', repo, 'add', '.']);
  await run('git', ['-C', repo, 'commit', '--quiet', '-m', 'init']);
  await run('git', [
    '-C', repo, 'worktree', 'add', '--quiet', join(root, 'hash', 'clever-lagoon'), '-b', 'feature/demo',
  ]);
  return { base, repo, root };
}

test('discovers and reads worktree metadata', async () => {
  const { base, root } = await fixture();
  try {
    const list = await scanWorktrees(root);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, 'hash/clever-lagoon');
    assert.equal(list[0].name, 'clever-lagoon');
    assert.equal(list[0].repository, 'acme/widget');
    assert.equal(list[0].branch, 'feature/demo');
    assert.match(list[0].sha, /^[a-f0-9]{40}$/);
    assert.equal(list[0].dirty, false);
    await writeFile(join(list[0].path, 'b.txt'), 'dirty');
    assert.equal((await readWorktree(root, list[0].id)).dirty, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('rejects traversal, absolute paths, and symlink escapes', async () => {
  const { base, repo, root } = await fixture();
  try {
    assert.equal(resolveWorktreePath(root, '../repo'), null);
    assert.equal(resolveWorktreePath(root, '/etc'), null);
    await symlink(repo, join(root, 'escape'));
    assert.equal(resolveWorktreePath(root, 'escape'), null);
    await mkdir(join(root, 'hash', 'clever-lagoon', 'src'));
    assert.equal(resolveWorktreePath(root, 'hash/clever-lagoon/src'), null);
    assert.equal(await readWorktree(root, 'missing'), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('resolves the configured root and matches a unique project', async () => {
  const { base, root } = await fixture();
  try {
    assert.equal(await resolveWorktreeRoot(root), root);
    assert.equal(await resolveWorktreeRoot(join(base, 'missing')), null);
    assert.equal(projectForRepository({ one: { repository: 'acme/widget' } }, 'acme/widget'), 'one');
    assert.equal(projectForRepository({ one: { repository: 'Acme/Widget' } }, 'acme/widget'), 'one');
    assert.equal(projectForRepository({
      one: { repository: 'acme/widget' }, two: { repository: 'acme/widget' },
    }, 'acme/widget'), null);
    assert.equal(projectForRepository({}, 'acme/widget'), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
