export function sourceModeState(mode) {
  const gitMode = mode === 'git';
  return {
    projectDisabled: !gitMode,
    branchDisabled: !gitMode,
    worktreeDisabled: gitMode,
    projectRequired: gitMode,
    branchRequired: gitMode,
    worktreeRequired: !gitMode,
    buttonLabel: gitMode ? 'Build preview' : 'Watch worktree',
  };
}

export function manualRebuildVisible(session) {
  if (!session) return false;
  if (['expired', 'failed'].includes(session.status)) return true;
  return session.source === 'worktree' && Boolean(session.watch)
    && !['queued', 'building'].includes(session.status);
}
