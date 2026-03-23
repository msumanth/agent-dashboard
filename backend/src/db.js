import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'fs'
import { join } from 'path'

const DATA_DIR = join(process.cwd(), 'data')
const DB_PATH  = join(DATA_DIR, 'taskboard.db')

let db

export function getDb() {
  if (db) return db

  mkdirSync(DATA_DIR, { recursive: true })
  db = new DatabaseSync(DB_PATH)

  db.exec(`PRAGMA journal_mode = WAL`)
  db.exec(`PRAGMA foreign_keys = ON`)

  migrate(db)
  return db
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
}
