import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { realpathSync, statSync, lstatSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { run } from './builds.mjs';
import { normalizeRepository } from './projects.mjs';

const MAX_DEPTH = 3;
const MAX_RESULTS = 200;

export async function resolveWorktreeRoot(value) {
  if (typeof value !== 'string' || !value || !isAbsolute(value)) return null;
  try {
    const resolved = await realpath(value);
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function normalizeWorktreeId(id) {
  if (typeof id !== 'string' || !id || id.includes('\0') || isAbsolute(id)) return null;
  const parts = id.split(/[\\/]+/).filter(Boolean);
  if (!parts.length || parts.length > MAX_DEPTH) return null;
  if (parts.some(part => part === '.' || part === '..')) return null;
  return parts.join('/');
}

export function resolveWorktreePath(root, id) {
  const normalized = normalizeWorktreeId(id);
  if (!normalized) return null;
  try {
    const rootReal = realpathSync(root);
    const real = realpathSync(join(rootReal, ...normalized.split('/')));
    if (!real.startsWith(rootReal + sep)) return null;
    if (!statSync(real).isDirectory()) return null;
    lstatSync(join(real, '.git'));
    return real;
  } catch {
    return null;
  }
}

async function git(path, args) {
  try {
    return await run('git', ['-C', path, ...args], {
      timeout: 5000,
      limit: 64_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch {
    return '';
  }
}

export async function readWorktree(root, id) {
  const normalized = normalizeWorktreeId(id);
  const path = resolveWorktreePath(root, id);
  if (!normalized || !path) return null;
  const [remote, branch, sha, status] = await Promise.all([
    git(path, ['remote', 'get-url', 'origin']),
    git(path, ['rev-parse', '--abbrev-ref', 'HEAD']),
    git(path, ['rev-parse', 'HEAD']),
    git(path, ['status', '--porcelain', '--untracked-files=normal']),
  ]);
  let repository = null;
  try {
    repository = normalizeRepository(remote.trim());
  } catch {}
  return {
    id: normalized,
    name: basename(path),
    path,
    repository,
    branch: branch.trim() || 'HEAD',
    sha: sha.trim(),
    dirty: status.trim().length > 0,
  };
}

export async function scanWorktrees(root) {
  const results = [];

  async function walk(directory, depth) {
    if (depth >= MAX_DEPTH || results.length >= MAX_RESULTS) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= MAX_RESULTS) return;
      if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = join(directory, entry.name);
      const gitEntry = await lstat(join(full, '.git')).catch(() => null);
      if (gitEntry) {
        const info = await readWorktree(root, relative(root, full).split(sep).join('/'));
        if (info) results.push(info);
      } else {
        await walk(full, depth + 1);
      }
    }
  }

  await walk(root, 0);
  return results.sort((a, b) => a.id.localeCompare(b.id));
}

export function projectForRepository(projects, repository) {
  if (!repository) return null;
  const matches = Object.entries(projects).filter(([, project]) =>
    project.repository.toLowerCase() === repository.toLowerCase());
  return matches.length === 1 ? matches[0][0] : null;
}
