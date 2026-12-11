# Session Retention and Worktree Watch Sessions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add per-session retention and stable OpenCode-worktree sessions that rebuild and redeploy automatically when the worktree changes.

**Architecture:** Keep session status separate from preview availability by adding a `built` timestamp. A new `worktrees.mjs` discovers and validates worktrees, `workspace.mjs` syncs a worktree into the existing per-session build workspace, and `watchers.mjs` turns debounced file events into rebuild requests. The existing Docker build and sidecar flow is reused; publishing swaps the new release in without blanking the last good preview.

**Tech Stack:** Node.js 24 ESM, `node:sqlite`, `node:fs/promises`, `node:fs.watch`, Node test runner, existing Docker build containers, vanilla HTML/CSS/JS dashboard.

**Spec:** `docs/superpowers/specs/2026-12-11-session-retention-worktree-watch-design.md`

## Global Constraints

- Node.js `>=24`; ESM only; no new npm dependencies.
- Preview lifetime is exactly `7 * 24 * 60 * 60 * 1000` ms.
- Worktree event debounce is `1500` ms.
- Worktree discovery scans at most three directory levels below `VIBECHECK_WORKTREE_ROOT`.
- Worktree sync limits: `20_000` files and `1 GiB` total source bytes.
- Existing publish limits stay: `20_000` files and `512 MiB` output.
- Never send absolute host paths to the browser; worktree ids are relative.
- Worktree and workspace mounts are read-only; builds copy source into `data/work-<id>`.
- Worktree sessions use the existing project configuration matched by repository.
- Retain defaults to off for every session, including watch sessions.
- The demo must keep working with neither Docker nor a worktree root.
- SQLite changes must migrate existing databases in place and be idempotent.

## Review Focus

- Uncommitted and untracked worktree files must deploy, not only `HEAD`.
- Rapid edits during a running build must collapse into one follow-up build, not queue forever.
- Deleting or expiring a session during a build or watch must stop its watcher and must not overwrite a replacement session.
- A failed rebuild must keep serving the last good preview; a restart during a build must not delete it.
- Traversal, symlink escapes, and unreadable git metadata must fail safely without exposing host paths.

## File Structure

- `sessions.mjs` — SQLite schema/migration, `previewLifetime`, preview availability, expiry predicate.
- `worktrees.mjs` — worktree root resolution, safe path validation, git metadata, discovery, project matching.
- `workspace.mjs` — recursive worktree-to-workspace sync with ignore rules and limits.
- `watchers.mjs` — recursive `fs.watch`, debounce, ignored paths, polling fallback, start/stop.
- `builds.mjs` — existing Docker build flow, `prepareWorkspace`, atomic `publish`, cleanup.
- `server.mjs` — HTTP routes, session creation, build queue, watcher lifecycle, retention and expiry.
- `public/index.html` / `public/app.js` / `public/style.css` — source picker, worktree list, retain controls, versioned preview reloads.
- `sessions.test.mjs`, `worktrees.test.mjs`, `workspace.test.mjs`, `watchers.test.mjs`, `builds.test.mjs` — unit coverage for the new modules.
- `Dockerfile`, `README.md` — image contents and operator documentation.
- `/workspace/homelab/support/compose.yaml`, `.env.example` — read-only worktree/workspace mounts for production.

---

### Task 1: Session schema, migration, preview availability, and expiry

**Files:**
- Create: `sessions.mjs`
- Create: `sessions.test.mjs`
- Modify: `server.mjs` (schema block, `previewLifetime`, `expire()`, `publicSession()`, preview route, upgrade route)
- Modify: `package.json` (test script)

**Interfaces:**
- Produces: `previewLifetime: number`
- Produces: `initializeSessions(db: DatabaseSync): void`
- Produces: `previewAvailable(session: object, now?: number): boolean`
- Produces: `shouldExpire(session: object, now?: number): boolean`

- [ ] **Step 1: Write the failing tests**

Create `sessions.test.mjs`:

```js
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  initializeSessions, previewAvailable, previewLifetime, shouldExpire,
} from './sessions.mjs';

test('creates the session schema and is idempotent', () => {
  const db = new DatabaseSync(':memory:');
  initializeSessions(db);
  initializeSessions(db);
  const columns = db.prepare('PRAGMA table_info(sessions)').all().map(column => column.name);
  for (const name of ['source', 'worktree', 'watch', 'retain', 'built']) {
    assert.ok(columns.includes(name), name);
  }
  db.close();
});

test('migrates a legacy session table and backfills built from expires', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, project TEXT NOT NULL, repository TEXT NOT NULL, branch TEXT NOT NULL,
    sha TEXT NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL,
    expires INTEGER, error TEXT, pr_url TEXT, description TEXT, note TEXT NOT NULL DEFAULT ''
  )`);
  db.prepare(`INSERT INTO sessions (id, project, repository, branch, sha, author, created, status, expires)
    VALUES ('a', 'p', 'acme/p', 'main', 'sha', 'tester', 1, 'ready', ?)`).run(previewLifetime + 1);
  db.prepare(`INSERT INTO sessions (id, project, repository, branch, sha, author, created, status, expires)
    VALUES ('b', 'p', 'acme/p', 'main', 'sha', 'tester', 1, 'failed', NULL)`).run();
  initializeSessions(db);
  assert.equal(db.prepare("SELECT built FROM sessions WHERE id = 'a'").get().built, 1);
  assert.equal(db.prepare("SELECT built FROM sessions WHERE id = 'b'").get().built, null);
  db.close();
});

test('preview availability requires a build and honors retain', () => {
  const now = 10_000;
  const base = { status: 'ready', built: 1, expires: 9_000, retain: 0 };
  assert.equal(previewAvailable(base, now), false);
  assert.equal(previewAvailable({ ...base, retain: 1 }, now), true);
  assert.equal(previewAvailable({ ...base, built: null }, now), false);
  assert.equal(previewAvailable({ ...base, status: 'expired', retain: 1 }, now), false);
  assert.equal(previewAvailable({ ...base, status: 'building', built: 1, retain: 1 }, now), true);
});

test('expiry ignores retained, unbuilt, and unexpired sessions', () => {
  const now = 10_000;
  const base = { status: 'failed', built: 1, expires: 9_000, retain: 0 };
  assert.equal(shouldExpire(base, now), true);
  assert.equal(shouldExpire({ ...base, retain: 1 }, now), false);
  assert.equal(shouldExpire({ ...base, built: null }, now), false);
  assert.equal(shouldExpire({ ...base, expires: 11_000 }, now), false);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test sessions.test.mjs`
Expected: FAIL because `./sessions.mjs` does not exist.

- [ ] **Step 3: Implement `sessions.mjs`**

Create `sessions.mjs` with:

```js
export const previewLifetime = 7 * 24 * 60 * 60 * 1000;

export function initializeSessions(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, repository TEXT NOT NULL, branch TEXT NOT NULL,
      sha TEXT NOT NULL, author TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL,
      expires INTEGER, error TEXT, pr_url TEXT, description TEXT, note TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'git', worktree TEXT, watch INTEGER NOT NULL DEFAULT 0,
      retain INTEGER NOT NULL DEFAULT 0, built INTEGER
    );
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id),
      author TEXT NOT NULL, category TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL
    );
  `);

  const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(column => column.name));
  const additions = [
    ['source', "TEXT NOT NULL DEFAULT 'git'"],
    ['worktree', 'TEXT'],
    ['watch', 'INTEGER NOT NULL DEFAULT 0'],
    ['retain', 'INTEGER NOT NULL DEFAULT 0'],
    ['built', 'INTEGER'],
  ];
  for (const [name, definition] of additions) {
    if (!columns.has(name)) db.exec('ALTER TABLE sessions ADD COLUMN ' + name + ' ' + definition);
  }
  db.prepare('UPDATE sessions SET built = expires - ? WHERE built IS NULL AND expires IS NOT NULL')
    .run(previewLifetime);
}

export function previewAvailable(session, now = Date.now()) {
  return session.built != null && session.status !== 'expired'
    && (Boolean(session.retain) || session.expires > now);
}

export function shouldExpire(session, now = Date.now()) {
  return session.built != null && session.expires != null && !session.retain && session.expires <= now;
}
```

- [ ] **Step 4: Run the session tests to verify they pass**

Run: `node --test sessions.test.mjs`
Expected: PASS.

- [ ] **Step 5: Refactor `server.mjs` to use the new module**

- Import `initializeSessions`, `previewAvailable`, and `previewLifetime` from `./sessions.mjs`.
- Replace the inline `db.exec` schema block with `initializeSessions(db)`.
- Delete the local `const previewLifetime = ...`.
- In `publicSession`, compute the preview URL only when `previewAvailable(session)` is true.
- In `expire()`, select sessions where `built IS NOT NULL`, `retain = 0`, and `expires <= Date.now()`, and update them with `WHERE id = ? AND status != 'expired'`.
- In the preview route and `handleUpgrade`, replace `session?.status !== 'ready' || session.expires <= Date.now()` with `!previewAvailable(session)`.
- In the startup interrupted-build block, only delete `preview-<id>` when `built IS NULL`; keep the last good release for a session that had already built successfully.

- [ ] **Step 6: Update the test script**

In `package.json`, change `"test": "node --test projects.test.mjs"` to `"test": "node --test"` so every `*.test.mjs` file runs.

- [ ] **Step 7: Verify server syntax and all tests**

Run: `node --check server.mjs`
Expected: no output.

Run: `npm test`
Expected: all tests pass.

- [ ] **Step 8: Commit**

```bash
git add sessions.mjs sessions.test.mjs server.mjs package.json
git commit -m "feat: add session retention and last-good preview model"
```

---

### Task 2: Worktree discovery, metadata, and path validation

**Files:**
- Create: `worktrees.mjs`
- Create: `worktrees.test.mjs`

**Interfaces:**
- Consumes: `run` from `./builds.mjs`, `normalizeRepository` from `./projects.mjs`.
- Produces: `resolveWorktreeRoot(value: string | undefined): Promise<string | null>`
- Produces: `resolveWorktreePath(root: string, id: string): string | null`
- Produces: `readWorktree(root: string, id: string): Promise<{ id, name, path, repository, branch, sha, dirty } | null>`
- Produces: `scanWorktrees(root: string): Promise<Array<{ id, name, path, repository, branch, sha, dirty }>>`
- Produces: `projectForRepository(projects: object, repository: string | null): string | null`

- [ ] **Step 1: Write the failing tests**

Create `worktrees.test.mjs` that builds a temporary repository and worktree:

```js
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
  await run('git', ['-C', repo, 'init', '--quiet']);
  await run('git', ['-C', repo, 'config', 'user.email', 'test@example.com']);
  await run('git', ['-C', repo, 'config', 'user.name', 'Test']);
  await run('git', ['-C', repo, 'remote', 'add', 'origin', 'git@github.com:acme/widget.git']);
  await writeFile(join(repo, 'a.txt'), 'hello');
  await run('git', ['-C', repo, 'add', '.']);
  await run('git', ['-C', repo, 'commit', '--quiet', '-m', 'init']);
  await run('git', ['-C', repo, 'worktree', 'add', '--quiet', join(root, 'hash', 'clever-lagoon'), '-b', 'feature/demo']);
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
    assert.equal(projectForRepository({
      one: { repository: 'acme/widget' }, two: { repository: 'acme/widget' },
    }, 'acme/widget'), null);
    assert.equal(projectForRepository({}, 'acme/widget'), null);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test worktrees.test.mjs`
Expected: FAIL because `./worktrees.mjs` does not exist.

- [ ] **Step 3: Implement `worktrees.mjs`**

Implement:
- `resolveWorktreeRoot` with `realpath` and `stat`; return `null` when unset, not absolute, missing, or not a directory.
- `normalizeWorktreeId` rejecting empty ids, NUL, absolute paths, `..` segments, and more than three segments.
- `resolveWorktreePath` with `realpathSync`, `statSync`, and a prefix check against the resolved root. Return `null` on any failure.
- `readWorktree`: resolve the path, then run `git remote get-url origin`, `git rev-parse --abbrev-ref HEAD`, `git rev-parse HEAD`, and `git status --porcelain --untracked-files=normal` with `timeout: 5000` and `limit: 64_000`. Normalize the remote through `normalizeRepository`, catch non-GitHub remotes, default branch to `HEAD`, and return `dirty` from non-empty status.
- `scanWorktrees`: recursive `readdir` up to depth 3, skipping `.git` and `node_modules`, treating any directory containing a `.git` entry as a worktree, resolving its id with POSIX separators, and capping results at 200.
- `projectForRepository`: return the id only when exactly one project matches the normalized repository.

- [ ] **Step 4: Run the worktree tests to verify they pass**

Run: `node --test worktrees.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add worktrees.mjs worktrees.test.mjs
git commit -m "feat: discover and validate opencode worktrees"
```

---

### Task 3: Sync a worktree into a build workspace

**Files:**
- Create: `workspace.mjs`
- Create: `workspace.test.mjs`

**Interfaces:**
- Produces: `syncWorktree(source: string, destination: string, options?: { maxFiles?: number, maxBytes?: number }): Promise<{ files: number, bytes: number }>`

- [ ] **Step 1: Write the failing tests**

Create `workspace.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test workspace.test.mjs`
Expected: FAIL because `./workspace.mjs` does not exist.

- [ ] **Step 3: Implement `syncWorktree`**

Implementation requirements:
- Create the destination directory.
- Recursively compare source and destination entries.
- Remove destination entries that no longer exist in the source, except `node_modules`.
- Skip `.git` and `node_modules` in the source.
- Copy regular files, recreate symlinks with `readlink`/`symlink`, and reject other file types.
- Count files and bytes across the whole walk; throw `Worktree has too many files.` or `Worktree source exceeds 1 GiB.` when limits are crossed.
- Default limits are `20_000` files and `1024 * 1024 * 1024` bytes.
- Return `{ files, bytes }`.

- [ ] **Step 4: Run the workspace tests to verify they pass**

Run: `node --test workspace.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add workspace.mjs workspace.test.mjs
git commit -m "feat: sync worktree sources into build workspaces"
```

---

### Task 4: Debounced worktree watcher manager

**Files:**
- Create: `watchers.mjs`
- Create: `watchers.test.mjs`

**Interfaces:**
- Produces: `ignoredWatchPath(filename: string | Buffer | null, output?: string): boolean`
- Produces: `createWatcherManager(options?: { debounceMs?: number, pollMs?: number, onChange: (id: string) => void, logError?: (message: string) => void }): { start(entry: { id: string, path: string, output?: string }): void, stop(id: string): void, stopAll(): void }`

- [ ] **Step 1: Write the failing tests**

Create `watchers.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test watchers.test.mjs`
Expected: FAIL because `./watchers.mjs` does not exist.

- [ ] **Step 3: Implement `watchers.mjs`**

Implementation requirements:
- `ignoredWatchPath` converts a Buffer to a string, splits on `/` and `\`, returns true for `.git`, `node_modules`, `.DS_Store`, or a first segment equal to `output`.
- `createWatcherManager` keeps a `Map` keyed by session id.
- `start` is idempotent, calls `watch(path, { recursive: true }, callback)`, ignores filtered filenames, clears and resets a `setTimeout` on every accepted event, and calls `onChange(id)` after `debounceMs`. Wrap the call as `Promise.resolve(onChange(id)).catch(logError)` so an async handler cannot produce an unhandled rejection.
- `start` catches `fs.watch` errors and falls back to a `setInterval` every `pollMs` that recursively stats non-ignored files and calls `onChange(id)` when the mtime/size signature changes.
- `stop` closes the watcher, clears the debounce timer and fallback interval, and removes the map entry.
- `stopAll` stops every entry.
- `logError` receives watcher setup failures; it defaults to a no-op.

- [ ] **Step 4: Run the watcher tests to verify they pass**

Run: `node --test watchers.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add watchers.mjs watchers.test.mjs
git commit -m "feat: watch worktrees with debounced change events"
```

---

### Task 5: Worktree build source and atomic last-good publish

**Files:**
- Modify: `builds.mjs`
- Create: `builds.test.mjs`

**Interfaces:**
- Consumes: `syncWorktree` from `./workspace.mjs`.
- Produces: `prepareWorkspace(options: { session: object, data: string, git: Function, worktreePath?: string }): Promise<string>`
- Produces: `publish(source: string, staging: string, release: string): Promise<void>`
- Produces: `buildSession(options: { session: object, project: object, data: string, git: Function, worktreePath?: string }): Promise<void>`

- [ ] **Step 1: Write the failing tests**

Create `builds.test.mjs`:

```js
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
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test builds.test.mjs`
Expected: FAIL because `prepareWorkspace` is not exported.

- [ ] **Step 3: Implement `prepareWorkspace` and export `publish`**

- Move the git init/fetch/checkout block from `buildSession` into `prepareWorkspace`.
- For `session.source === 'worktree'`, require `worktreePath`, call `syncWorktree(worktreePath, workspace)`, and return the workspace path.
- For git sessions, `mkdir(workspace)` and run the existing three git commands; keep the existing "Could not retrieve the pinned commit" error message.
- Change `publish` from a local function to an exported function.
- In `publish`, before renaming staging to release:
  1. remove `release + '.old'`;
  2. if `release` exists, rename it to `release + '.old'`;
  3. rename staging to release;
  4. remove `release + '.old'`.
  If step 3 fails, rename the old release back before throwing.
- In `buildSession`, remove the initial `rm(release, ...)`, remove `release + '.old'` instead, call `prepareWorkspace`, and pass `worktreePath` through.
- Add `preview-<id>.old` cleanup to `stopBuildContainer`.
- In `clearBuilds`, also remove `preview-*.old` entries under the data directory.

- [ ] **Step 4: Run the build tests to verify they pass**

Run: `node --test builds.test.mjs`
Expected: PASS.

- [ ] **Step 5: Verify syntax and the full suite**

Run: `node --check builds.mjs && npm test`
Expected: no syntax output; all tests pass.

- [ ] **Step 6: Commit**

```bash
git add builds.mjs builds.test.mjs
git commit -m "feat: build from worktrees and preserve last good preview"
```

---

### Task 6: Worktree API, session creation, and build source

**Files:**
- Modify: `server.mjs`

**Interfaces:**
- Consumes: `resolveWorktreeRoot`, `resolveWorktreePath`, `readWorktree`, `scanWorktrees`, `projectForRepository` from `./worktrees.mjs`.
- Consumes: `prepareWorkspace` and `worktreePath` from Task 5.
- Produces: `GET /api/worktrees`
- Produces: worktree branch of `POST /api/sessions`

- [ ] **Step 1: Add worktree root resolution at startup**

After the data directory is created and before the database opens, add:

```js
const worktreeRootValue = env('WORKTREE_ROOT');
const worktreeRoot = await resolveWorktreeRoot(worktreeRootValue);
if (worktreeRootValue && !worktreeRoot) {
  logError('Worktree root is unavailable: ' + worktreeRootValue);
}
```

- [ ] **Step 2: Add `GET /api/worktrees`**

Before the projects routes in `handle`, add:

```js
if (method === 'GET' && pathname === '/api/worktrees') {
  if (!worktreeRoot) return json(response, 200, { configured: false, worktrees: [] });
  const list = await scanWorktrees(worktreeRoot);
  return json(response, 200, {
    configured: true,
    worktrees: list.map(info => {
      const project = projectForRepository(projects, info.repository);
      return {
        id: info.id, name: info.name, branch: info.branch, sha: info.sha,
        repository: info.repository, dirty: info.dirty, project,
        projectName: project ? projects[project].name : null,
      };
    }),
  });
}
```

- [ ] **Step 3: Include watch fields in the session list**

In `GET /api/sessions`, add `source`, `worktree`, `watch`, `retain`, and `built` to the selected columns so history can label watch sessions.

- [ ] **Step 4: Accept worktree sessions in `POST /api/sessions`**

In the create route:
- require `typeof input.retain === 'boolean'` when `retain` is present, defaulting to `0`;
- reject requests that mix `worktree` with `project` or `branch`;
- for a worktree request:
  - return `409` with `OpenCode worktrees are not configured.` when `worktreeRoot` is null;
  - require a string id and call `readWorktree`;
  - return `404` when the worktree is missing or invalid;
  - match the project with `projectForRepository`; return `409` when there is no unique match;
  - query for an existing non-expired session with the same `source='worktree'` and `worktree`; return `200 { id, existing: true }` if found;
  - insert a session with `source='worktree'`, `watch=1`, `worktree=info.id`, `retain`, `branch=info.branch`, `sha=info.sha`, and `repository=info.repository`;
  - call `pump()` and return `201 { id }`.
- for a git request, keep the existing behavior and add `retain` to the insert.

- [ ] **Step 5: Pass the worktree path through `pump`**

- Before calling `buildSession`, for `session.source === 'worktree'`, resolve the path with `resolveWorktreePath`. If it is null, mark the session failed with `The watched worktree is no longer available.` and continue the queue loop. Task 7 adds the watcher stop to this path.
- Pass `worktreePath` into `buildSession`.
- In the success handler, re-read the session with `sessionById.get(session.id)`. If it is missing or already `expired`, remove the newly published preview and server workspace and return without updating the row.
- For worktree sessions, call `readWorktree` to refresh `sha` and `branch`, then update `status='ready'`, `expires=Date.now() + previewLifetime`, `built=Date.now()`, `sha`, and `branch`.
- In the success handler for git sessions, set `built=Date.now()` as well.
- In the failure handler, only write the error when the session still exists and is not expired.

- [ ] **Step 6: Verify server syntax and tests**

Run: `node --check server.mjs && npm test`
Expected: no syntax output; all tests pass.

- [ ] **Step 7: Manual API smoke test**

Create a temporary git repo with an `acme/widget`-style remote and a worktree under a temp root. Start the server with `VIBECHECK_WORKTREE_ROOT` pointed at that root and a temporary data dir. Then verify:

```bash
curl -s -H 'Host: vibecheck.localhost' http://127.0.0.1:8080/api/worktrees
```

Expected: `configured: true` and one entry with `repository`, `branch`, `sha`, and either `project` or `projectName`.

- [ ] **Step 8: Commit**

```bash
git add server.mjs
git commit -m "feat: serve worktree sessions from the dashboard API"
```

---

### Task 7: Watch lifecycle, retain route, rebuild rules, and startup recovery

**Files:**
- Modify: `server.mjs`

**Interfaces:**
- Consumes: `createWatcherManager` from `./watchers.mjs`, `shouldExpire` from `./sessions.mjs`.
- Produces: `POST /api/sessions/:id/retain`
- Produces: watcher start/stop and pending rebuild behavior.

- [ ] **Step 1: Create the watcher manager and pending set**

Near the `active` counter, add:

```js
const pendingWatches = new Set();
const watchers = createWatcherManager({
  onChange: id => requestWatchBuild(id),
  logError: message => logError(message),
});
```

Define `async function requestWatchBuild(id)`:
- load the session; stop the watcher and return if missing, not watched, or expired;
- add the id to `pendingWatches` and return if status is `queued` or `building`;
- if the matching project has a server sidecar, stop it with `stopSidecar(id, data, { keepWorkspace: false })` and log failures, so the new build can replace the retained workspace; re-read the session afterward and return if it was deleted or expired while the sidecar stopped;
- otherwise set `status='queued'`, clear `error`, log `Watched change detected for <session>.`, and call `pump()`.

- [ ] **Step 2: Re-queue pending watches after a build**

In `pump()`'s `.finally`, after `active--`, delete the id from `pendingWatches`. If it was pending and the current session still exists, is not expired, and still has `watch=1`, set its status to `queued`. Then call `pump()`.

- [ ] **Step 3: Start watchers after successful worktree builds and on startup**

- In the success handler, after the session update, call `watchers.start({ id, path: worktreePath, output: project.output })` for worktree sessions. `start` is idempotent.
- In the `pump()` branch added by Task 6 that marks a missing worktree failed, call `watchers.stop(session.id)` before continuing.
- After the startup `await expire();`, query `SELECT * FROM sessions WHERE source='worktree' AND watch=1 AND status != 'expired'`, resolve each path, and start its watcher. Log and skip sessions whose path is unavailable.

- [ ] **Step 4: Stop watchers on delete and expiry**

- In `deleteSession`, call `watchers.stop(session.id)` before deleting rows.
- Extract the existing expiry body into `async function expireSession(session)`, which stops the watcher, stops the sidecar, removes `preview-<id>`, removes `preview-<id>.old`, updates `status='expired'` with `WHERE id = ? AND status != 'expired'`, and logs.
- After stopping the sidecar, re-read the session and skip removal if it was deleted or is no longer `shouldExpire` (for example, a rebuild finished while the sidecar was stopping).
- Make `expire()` call `expireSession` for each selected session.
- In `discardSessionArtifacts`, also remove `preview-<id>.old`.

- [ ] **Step 5: Add the retain endpoint**

Extend the session route regex with `retain`. In the POST action branch:

```js
} else if (action === 'retain') {
  if (typeof input.retain !== 'boolean') throw new HttpError(400, 'Choose whether to retain the session.');
  db.prepare('UPDATE sessions SET retain = ? WHERE id = ?').run(input.retain ? 1 : 0, id);
  const updated = sessionById.get(id);
  if (!input.retain && shouldExpire(updated)) await expireSession(updated);
  return json(response, 200, { id, retain: input.retain });
}
```

- [ ] **Step 6: Allow manual rebuilds of ready watch sessions**

Replace the rebuild guard with:

```js
const watchRebuild = session.source === 'worktree' && session.watch
  && !['queued', 'building'].includes(session.status);
if (!['expired', 'failed'].includes(session.status) && !watchRebuild) {
  throw new HttpError(409, 'This session cannot be rebuilt right now.');
}
```

Before requeueing a watch session, require `worktreeRoot` and `resolveWorktreePath(worktreeRoot, session.worktree)`; return `409` if unavailable. Stop the sidecar before requeueing, as the existing code does.

- [ ] **Step 7: Stop watchers on shutdown**

Add:

```js
process.once('SIGTERM', () => watchers.stopAll());
process.once('SIGINT', () => watchers.stopAll());
```

- [ ] **Step 8: Verify syntax and tests**

Run: `node --check server.mjs && npm test`
Expected: no syntax output; all tests pass.

- [ ] **Step 9: Manual watch acceptance test**

With a real worktree and Docker available:
1. Create a worktree session through the API or dashboard.
2. Record the session id and wait for `status: 'ready'`.
3. Edit a file in the worktree.
4. Poll `GET /api/sessions/:id` and confirm one rebuild starts after roughly 1.5 seconds, the session id stays the same, and `built` changes.
5. Edit two files rapidly during a build and confirm only one follow-up build is queued.
6. Toggle `retain` on, set `expires` into the past in SQLite, and confirm the preview still serves.
7. Toggle `retain` off and confirm the session expires immediately.
8. For a project with a server sidecar, confirm the rebuild stops the old sidecar and the next API request starts it from the new workspace.
9. Delete a watch session and confirm no watcher remains (no further rebuilds on edit).

- [ ] **Step 10: Commit**

```bash
git add server.mjs
git commit -m "feat: watch worktrees and retain sessions"
```

---

### Task 8: Dashboard source picker and retain-on-create

**Files:**
- Modify: `public/index.html`
- Modify: `public/app.js`
- Modify: `public/style.css`

**Interfaces:**
- Consumes: `GET /api/worktrees` and `POST /api/sessions` from Tasks 6 and 7.
- Produces: source mode, worktree picker, refresh control, and retain checkbox in the build panel.

- [ ] **Step 1: Add the build-panel controls**

In `public/index.html`, inside the build form:
- Add a `Source` select with id `source` and values `git` (`GitHub branch`) and `worktree` (`OpenCode worktree`).
- Wrap the existing project field and branch label in `<div id="git-source">`.
- Add a hidden `<div id="worktree-source">` containing a `select#worktree`, a `button#worktree-refresh` chip labeled `Refresh`, and `p#worktree-hint` with class `field-hint`.
- Add `<label class="checkbox-field"><input id="retain" type="checkbox"> Keep preview after 7 days</label>` before the build button.

- [ ] **Step 2: Implement worktree loading and source switching**

In `public/app.js`:
- Add `let worktreesLoaded = false;`.
- `loadWorktrees()` calls `api('worktrees')`.
  - When `configured` is false, show `Worktree access is not configured.` and a hint mentioning `VIBECHECK_WORKTREE_ROOT`.
  - When the list is empty, show `No OpenCode worktrees found under the configured root.`
  - Otherwise create one option per worktree labeled `name · branch · projectName` (or `no matching project`), disable options without a `project`, and show a hint when any are unmatched or dirty.
- `setSourceMode(mode)` toggles `git-source`/`worktree-source`, changes the build button text to `Watch worktree` or `Build preview`, and loads worktrees the first time worktree mode is selected.
- Add listeners for `source`, `worktree`, and `worktree-refresh`.
- Keep the build button disabled when worktree mode has no selection.

- [ ] **Step 3: Send the right create payload**

In the build submit handler:
- worktree mode sends `{ worktree: el('worktree').value, retain: el('retain').checked }`;
- git mode sends `{ project, branch, retain: el('retain').checked }`;
- navigate to `result.id` whether the API created a new session or returned `{ existing: true }`.

- [ ] **Step 4: Label watch sessions in history**

In `loadHistory`, label worktree sessions as `<project> / <worktree> / watch`, and keep the existing label for git sessions.

- [ ] **Step 5: Verify in demo and configured modes**

Run `node demo.mjs`, open the dashboard, switch to worktree mode, and confirm the unconfigured hint appears. Switch back and build a normal session with retain checked; confirm the session is created.

With `VIBECHECK_WORKTREE_ROOT` set to a temp root and a test worktree, confirm the picker lists it and disables entries with no matching project.

- [ ] **Step 6: Commit**

```bash
git add public/index.html public/app.js public/style.css
git commit -m "feat: add worktree source picker and retain option"
```

---

### Task 9: Live watch display, retain toggle, and auto-reload

**Files:**
- Modify: `public/index.html`
- Modify: `public/app.js`
- Modify: `public/style.css`

**Interfaces:**
- Consumes: `retain`, `watch`, `source`, `worktree`, and `built` from `publicSession`.
- Produces: session retain checkbox, watch metadata, and versioned iframe reloads.

- [ ] **Step 1: Add the session controls**

In the session inspector, after `p#metadata`, add:
- `<p id="watch-info" class="metadata" hidden></p>`;
- `<label class="checkbox-field"><input id="session-retain" type="checkbox"> Keep preview after 7 days</label>`.

- [ ] **Step 2: Render watch state and retain state**

In `show(session)`:
- set `session-retain.checked` from `session.retain` and disable it when `status === 'expired'`;
- show `watch-info` for worktree sessions as `Watching <worktree> · last deployed <relative time>` while `watch=1` and the session is not expired; show `Watch stopped · last deployed <relative time>` otherwise;
- for git sessions, show `Last deployed <relative time>` when `built` is set;
- keep the existing status badge and error display.

- [ ] **Step 3: Keep the iframe mounted and reload only on a new build**

Add `previewSource(session)` that returns `session.preview` plus `?v=<built>` when `built` is set. In `renderPreview`:
- use `previewSource` for `hasPreview`, `#open`, and the iframe `src`;
- if the same iframe already has the same source, return without recreating it;
- otherwise replace it.
- Update `previewMessage` so a watch session with no previous build says `Building the watched worktree…` and a watch session with an old preview while building is left to the status badge.

- [ ] **Step 4: Poll faster for watch sessions**

In the polling interval, use `2000` ms for `current.watch`, otherwise keep `1500` ms while building and `4000` ms when ready. The existing `built`-based iframe source change will reload after each deploy.

- [ ] **Step 5: Wire the retain toggle**

Add a change listener for `session-retain`:
- read the checkbox value;
- if unchecking and `current.expires <= Date.now()`, confirm that the session will expire immediately;
- cancel by restoring the checkbox if the user declines;
- call `POST /api/sessions/:id/retain` with `{ retain }`, refresh the session, and show `Session retained.` or `Session retention removed.`.

- [ ] **Step 6: Manual verification**

- Open a ready watch session and confirm the iframe stays visible while a rebuild runs.
- Edit the worktree and confirm the preview reloads after `built` changes.
- Force a failed build and confirm the last good preview stays visible with the failure badge.
- Toggle retain on and off and confirm the checkbox and API state agree.

- [ ] **Step 7: Commit**

```bash
git add public/index.html public/app.js public/style.css
git commit -m "feat: show live worktree sessions and retain controls"
```

---

### Task 10: Packaging, deployment, documentation, and final verification

**Files:**
- Modify: `Dockerfile`
- Modify: `README.md`
- Modify: `/workspace/homelab/support/compose.yaml`
- Modify: `/workspace/homelab/support/.env.example`
- Optionally modify: `/workspace/homelab/support/README.md`

**Interfaces:**
- Produces: production container includes the new modules and mounts `VIBECHECK_WORKTREE_ROOT` and `/workspace`.

- [ ] **Step 1: Copy the new modules into the image**

Update the `COPY` line in `Dockerfile` to include `sessions.mjs`, `worktrees.mjs`, `workspace.mjs`, and `watchers.mjs`.

- [ ] **Step 2: Document worktree sessions**

In `README.md`:
- add a feature bullet for saved retention and auto-rebuilding worktree sessions;
- add `VIBECHECK_WORKTREE_ROOT` to the configuration table;
- add a short **OpenCode worktree sessions** section explaining the read-only mounts, project matching by git remote, 1.5-second debounce, stable session URL, and retain behavior;
- add the new modules to the Layout block.

- [ ] **Step 3: Update the homelab stack**

In `/workspace/homelab/support/compose.yaml`:
- add `VIBECHECK_WORKTREE_ROOT: /worktrees` and `VIBECHECK_WORKSPACE_HOST_DIR: ${VIBECHECK_WORKSPACE_HOST_DIR:-/workspace}` to the environment;
- add the read-only worktree-root mount and the read-only `/workspace` mount.

In `/workspace/homelab/support/.env.example`:
- document `VIBECHECK_WORKTREE_HOST_DIR` with the default OpenCode worktree path;
- document `VIBECHECK_WORKSPACE_HOST_DIR` with the default `/workspace`;
- explain that the app container sees the roots at `/worktrees` and `/workspace`.

- [ ] **Step 4: Validate compose configuration**

Run from `/workspace/homelab/support`:

```bash
docker compose config >/dev/null
```

Expected: exit code 0. Fix any interpolation errors before continuing.

- [ ] **Step 5: Run the full verification suite**

```bash
cd /workspace/vibecheck
npm test
node --check server.mjs
node --check builds.mjs
node --check sessions.mjs
node --check worktrees.mjs
node --check workspace.mjs
node --check watchers.mjs
```

Expected: all tests pass and every syntax check emits no output.

- [ ] **Step 6: Verify demo mode**

Run `node demo.mjs` in the background, load `http://vibecheck.localhost:4170/`, build a demo session, toggle retain, and stop the demo. Expected: the existing demo flow still works and worktree mode reports itself unconfigured.

- [ ] **Step 7: Verify production watch flow**

With the homelab stack or a local configured server and Docker:
1. create a watch session for a real worktree;
2. confirm the preview is served under its stable session URL;
3. edit a file and confirm the preview updates;
4. confirm retain survives a seven-day-overdue timestamp;
5. confirm delete and expiry stop the watcher.

- [ ] **Step 8: Commit the app and the deployment stack separately**

```bash
cd /workspace/vibecheck
git add Dockerfile README.md
git commit -m "docs: document worktree watch sessions and deployment"

cd /workspace/homelab
git add support/compose.yaml support/.env.example support/README.md
git commit -m "feat: mount opencode worktrees for vibecheck"
```

---

## Execution Notes

- Implement tasks in order; Tasks 2–5 are independent of the server and can be reviewed separately.
- Keep `npm test` green after every task. Do not batch test fixes across tasks.
- For manual watch tests, use a disposable git worktree. Never edit a user’s real worktree during verification.
- If Docker is unavailable, still complete the unit tasks and report the production watch flow as unverified.
