import { copyFile, lstat, mkdir, readdir, readlink, rm, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;

export async function syncWorktree(source, destination, {
  maxFiles = DEFAULT_MAX_FILES,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  let files = 0;
  let bytes = 0;
  await mkdir(destination, { recursive: true });

  async function sync(from, to) {
    const entries = await readdir(from, { withFileTypes: true });
    const names = new Set(entries.map(entry => entry.name));
    const existing = await readdir(to).catch(() => []);
    for (const name of existing) {
      if (name === 'node_modules' || names.has(name)) continue;
      await rm(join(to, name), { recursive: true, force: true });
    }

    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const sourcePath = join(from, entry.name);
      const targetPath = join(to, entry.name);
      const info = await lstat(sourcePath);
      const targetInfo = await lstat(targetPath).catch(() => null);

      if (info.isDirectory()) {
        if (targetInfo && !targetInfo.isDirectory()) {
          await rm(targetPath, { recursive: true, force: true });
        }
        await mkdir(targetPath, { recursive: true });
        await sync(sourcePath, targetPath);
      } else if (info.isSymbolicLink()) {
        const target = await readlink(sourcePath);
        await rm(targetPath, { recursive: true, force: true });
        await symlink(target, targetPath);
      } else if (info.isFile()) {
        files++;
        if (files > maxFiles) throw new Error('Worktree has too many files.');
        bytes += info.size;
        if (bytes > maxBytes) throw new Error('Worktree source exceeds ' + maxBytes + ' bytes.');
        if (targetInfo && !targetInfo.isFile()) {
          await rm(targetPath, { recursive: true, force: true });
        }
        await copyFile(sourcePath, targetPath);
      } else {
        throw new Error('Unsupported file in worktree: ' + (relative(source, sourcePath) || sourcePath));
      }
    }
  }

  await sync(source, destination);
  return { files, bytes };
}
