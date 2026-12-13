import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'fs'
import { dirname, join } from 'path'

let db

/**
 * Path of the SQLite file. TASKBOARD_DB overrides it (use ':memory:' in tests).
 */
function dbPath() {
  return process.env.TASKBOARD_DB || join(process.cwd(), 'data', 'taskboard.db')
}

export function getDb() {
  if (db) return db

  const path = dbPath()
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  db = new DatabaseSync(path)

  if (path !== ':memory:') db.exec(`PRAGMA journal_mode = WAL`)
  db.exec(`PRAGMA foreign_keys = ON`)

  migrate(db)
  return db
}

/** Close and forget the cached connection (tests only). */
export function closeDb() {
  db?.close()
  db = undefined
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)
}

/** Add a column only if it is missing, so the migration can run on every startup. */
function addColumn(db, table, column, definition) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }
}

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id            TEXT PRIMARY KEY,
      title         TEXT NOT NULL,
      prompt        TEXT NOT NULL,
      work_dir      TEXT NOT NULL,
      git_repo      TEXT,
      allowed_tools TEXT,
      max_turns     INTEGER DEFAULT 20,
      created_at    TEXT DEFAULT (datetime('now')),
      updated_at    TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS runs (
      id            TEXT PRIMARY KEY,
      task_id       TEXT NOT NULL,
      pid           INTEGER,
      status        TEXT DEFAULT 'pending',
      worktree_path TEXT,
      branch        TEXT,
      started_at    TEXT,
      ended_at      TEXT,
      created_at    TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS log_entries (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id  TEXT NOT NULL,
      type    TEXT,
      content TEXT,
      ts      TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runs_task_id ON runs(task_id);
    CREATE INDEX IF NOT EXISTS idx_logs_run_id  ON log_entries(run_id);
  `)

  // Additive migrations (safe to re-run on existing databases)
  addColumn(db, 'tasks', 'permission_mode', `TEXT DEFAULT 'default'`)
  addColumn(db, 'runs', 'branch_deleted_at', 'TEXT')
  addColumn(db, 'runs', 'claude_session_id', 'TEXT')
}

/**
 * Runs left in 'running' or 'pending' when the backend starts belong to a
 * previous process that is gone, so nothing will ever finish them. Mark them
 * failed. Returns the ids of the runs it changed.
 */
export function reconcileStaleRuns(database = getDb()) {
  const stale = database.prepare(`SELECT id FROM runs WHERE status IN ('running', 'pending')`).all()
  if (stale.length === 0) return []

  const update = database.prepare(
    `UPDATE runs SET status='failed', pid=NULL, ended_at=COALESCE(ended_at, datetime('now')) WHERE id=?`
  )
  const log = database.prepare(`INSERT INTO log_entries (run_id, type, content) VALUES (?, 'error', ?)`)
  for (const { id } of stale) {
    update.run(id)
    log.run(id, 'Run marked failed: the backend restarted while this run was active.')
  }
  return stale.map(r => r.id)
}
