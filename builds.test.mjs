import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareWorkspace, publish } from './builds.mjs';

test('prepares a worktree workspace from local files', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-build-'));
  const data = join(base, 'data');
  const source = join(base, 'worktree');
  try {
    await mkdir(data);
    await mkdir(source);
    await writeFile(join(source, 'index.html'), 'worktree');
    const workspace = await prepareWorkspace({
      session: { id: '11111111-1111-1111-1111-111111111111', source: 'worktree' },
      data,
      worktreePath: source,
    });
    assert.equal(await readFile(join(workspace, 'index.html'), 'utf8'), 'worktree');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('prepares a git workspace with init, fetch, and checkout', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-build-git-'));
  const data = join(base, 'data');
  const calls = [];
  try {
    await mkdir(data);
    await prepareWorkspace({
      session: { id: '22222222-2222-2222-2222-222222222222', source: 'git', sha: 'abc' },
      project: { repository: 'acme/widget', remote: 'https://github.com/acme/widget.git' },
      data,
      git: async args => { calls.push(args); return ''; },
    });
    assert.deepEqual(calls.map(args => args[0]), ['init', 'fetch', '-c']);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('publishes over an existing release without leaving the old one', async () => {
  const base = await mkdtemp(join(tmpdir(), 'vibecheck-publish-'));
  const source = join(base, 'source');
  const staging = join(base, 'staging');
  const release = join(base, 'release');
  try {
    await mkdir(source);
    await mkdir(release);
    await writeFile(join(source, 'index.html'), 'new');
    await writeFile(join(release, 'old.txt'), 'old');
    await publish(source, staging, release);
    assert.equal(await readFile(join(release, 'index.html'), 'utf8'), 'new');
    await assert.rejects(stat(join(release, 'old.txt')));
    await assert.rejects(stat(join(release + '.old')));
    await assert.rejects(stat(staging));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
