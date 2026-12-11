import { watch } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export function ignoredWatchPath(filename, output) {
  if (filename == null) return false;
  const value = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  const parts = value.split(/[\\/]+/).filter(Boolean);
  if (parts.some(part => part === '.git' || part === 'node_modules' || part === '.DS_Store')) return true;
  if (output && (value === output || parts[0] === output)) return true;
  return false;
}

async function signature(root, output) {
  const rows = [];
  async function walk(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
      const full = join(directory, entry.name);
      const path = relative(root, full).split(sep).join('/');
      if (output && (path === output || path.startsWith(output + '/'))) continue;
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const info = await stat(full).catch(() => null);
        if (info) rows.push(path + ':' + info.mtimeMs + ':' + info.size);
      }
    }
  }
  await walk(root);
  return rows.sort().join('|');
}

export function createWatcherManager({
  debounceMs = 1500,
  pollMs = 3000,
  onChange,
  logError = () => {},
} = {}) {
  const entries = new Map();

  function schedule(id, entry) {
    if (entry.closed) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      Promise.resolve(onChange(id)).catch(error => {
        logError('Watch callback failed for session ' + id + ': ' + (error.message || error));
      });
    }, debounceMs);
  }

  function fallback(id, entry, path, output) {
    if (entry.poll || entry.closed) return;
    entry.poll = setInterval(async () => {
      try {
        const next = await signature(path, output);
        if (entry.signature !== undefined && next !== entry.signature) schedule(id, entry);
        entry.signature = next;
      } catch {
        schedule(id, entry);
      }
    }, pollMs);
    entry.poll.unref?.();
  }

  function start({ id, path, output }) {
    if (entries.has(id)) return;
    const entry = { timer: null, watcher: null, poll: null, signature: undefined, closed: false };
    entries.set(id, entry);
    try {
      entry.watcher = watch(path, { recursive: true }, (_event, filename) => {
        if (ignoredWatchPath(filename, output)) return;
        schedule(id, entry);
      });
      entry.watcher.on('error', error => {
        logError('Worktree watch failed for session ' + id + ': ' + (error.message || error));
        try {
          entry.watcher.close();
        } catch {}
        entry.watcher = null;
        fallback(id, entry, path, output);
      });
    } catch (error) {
      logError('Worktree watch failed for session ' + id + ': ' + (error.message || error));
      fallback(id, entry, path, output);
    }
  }

  function stop(id) {
    const entry = entries.get(id);
    if (!entry) return;
    entry.closed = true;
    clearTimeout(entry.timer);
    clearInterval(entry.poll);
    try {
      entry.watcher?.close();
    } catch {}
    entries.delete(id);
  }

  function stopAll() {
    for (const id of [...entries.keys()]) stop(id);
  }

  return { start, stop, stopAll };
}
