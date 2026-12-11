import assert from 'node:assert/strict';
import test from 'node:test';
import { manualRebuildVisible, sourceModeState } from './public/state.mjs';

test('source mode disables and unrequires inactive controls', () => {
  assert.deepEqual(sourceModeState('git'), {
    projectDisabled: false,
    branchDisabled: false,
    worktreeDisabled: true,
    projectRequired: true,
    branchRequired: true,
    worktreeRequired: false,
    buttonLabel: 'Build preview',
  });
  const worktree = sourceModeState('worktree');
  assert.equal(worktree.projectDisabled, true);
  assert.equal(worktree.branchDisabled, true);
  assert.equal(worktree.worktreeDisabled, false);
  assert.equal(worktree.projectRequired, false);
  assert.equal(worktree.branchRequired, false);
  assert.equal(worktree.worktreeRequired, true);
  assert.equal(worktree.buttonLabel, 'Watch worktree');
});

test('manual rebuild is visible for expired, failed, and ready watch sessions', () => {
  assert.equal(manualRebuildVisible({ status: 'expired' }), true);
  assert.equal(manualRebuildVisible({ status: 'failed' }), true);
  assert.equal(manualRebuildVisible({ source: 'worktree', watch: 1, status: 'ready' }), true);
  assert.equal(manualRebuildVisible({ source: 'worktree', watch: 1, status: 'failed' }), true);
  assert.equal(manualRebuildVisible({ source: 'worktree', watch: 1, status: 'building' }), false);
  assert.equal(manualRebuildVisible({ source: 'worktree', watch: 1, status: 'queued' }), false);
  assert.equal(manualRebuildVisible({ source: 'git', watch: 0, status: 'ready' }), false);
  assert.equal(manualRebuildVisible(undefined), false);
});
