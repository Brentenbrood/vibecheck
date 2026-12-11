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
  return Boolean(session) && session.built != null && session.status !== 'expired'
    && (Boolean(session.retain) || session.expires > now);
}

export function shouldExpire(session, now = Date.now()) {
  return Boolean(session) && session.built != null && session.expires != null
    && !['expired', 'queued', 'building'].includes(session.status)
    && !session.retain && session.expires <= now;
}
