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

test('nullish and inactive sessions are neither previewable nor expirable', () => {
  const now = 10_000;
  assert.equal(previewAvailable(undefined, now), false);
  assert.equal(previewAvailable(null, now), false);
  assert.equal(shouldExpire(undefined, now), false);
  assert.equal(shouldExpire(null, now), false);

  const base = { built: 1, expires: 9_000, retain: 0 };
  for (const status of ['expired', 'queued', 'building']) {
    assert.equal(shouldExpire({ ...base, status }, now), false);
  }
  assert.equal(previewAvailable({ status: 'expired', built: 1, expires: 9_000, retain: 1 }, now), false);
  assert.equal(previewAvailable({ status: 'queued', built: 1, expires: 11_000, retain: 0 }, now), true);
  assert.equal(previewAvailable({ status: 'building', built: 1, expires: 11_000, retain: 0 }, now), true);
});
