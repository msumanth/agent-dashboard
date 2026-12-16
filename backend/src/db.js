import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import { migratedTaskStatus } from './tasks/policy.js'

// PRAGMA user_version: 0 = before tasks had a lifecycle, 1 = templates + task lifecycle
const SCHEMA_VERSION = 1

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

  backupBeforeDataMigration(db, path)
  migrate(db)
  return db
}

/**
 * Before the one-time data migration touches a database that holds data,
 * copy it to data/backups/ (VACUUM INTO gives a consistent copy, WAL included).
 */
function backupBeforeDataMigration(db, path) {
  if (path === ':memory:') return
  if (db.prepare('PRAGMA user_version').get().user_version >= SCHEMA_VERSION) return
  const hasTasks = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'`).get()
  if (!hasTasks || !db.prepare('SELECT 1 FROM tasks LIMIT 1').get()) return

  const dir = join(dirname(path), 'backups')
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(dir, `taskboard-v0-before-migration-${stamp}.db`)
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  console.log(`Backed up the database to ${target} before migrating it`)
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

  // --- v1: templates, task lifecycle, timeline, links ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS templates (
      id              TEXT PRIMARY KEY,
      title           TEXT NOT NULL,
      prompt          TEXT NOT NULL,
      work_dir        TEXT NOT NULL,
      git_repo        TEXT,
      allowed_tools   TEXT,
      max_turns       INTEGER DEFAULT 20,
      permission_mode TEXT DEFAULT 'default',
      created_at      TEXT DEFAULT (datetime('now')),
      updated_at      TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS task_events (
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id      TEXT NOT NULL,
      at           TEXT DEFAULT (datetime('now')),
      actor        TEXT NOT NULL,
      type         TEXT NOT NULL,
      payload_json TEXT,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS task_links (
      src  TEXT NOT NULL,
      dst  TEXT NOT NULL,
      kind TEXT NOT NULL,
      PRIMARY KEY (src, dst, kind),
      FOREIGN KEY (src) REFERENCES tasks(id) ON DELETE CASCADE,
      FOREIGN KEY (dst) REFERENCES tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id);
  `)
  // Task rows are now units of work; their settings are a snapshot of the template
  addColumn(db, 'tasks', 'template_id', 'TEXT')
  addColumn(db, 'tasks', 'status', `TEXT DEFAULT 'open'`)
  addColumn(db, 'tasks', 'closed_reason', 'TEXT')
  addColumn(db, 'tasks', 'parent_id', 'TEXT')
  addColumn(db, 'tasks', 'start_policy', `TEXT DEFAULT 'on-request'`)
  addColumn(db, 'tasks', 'branch_from', 'TEXT')
  addColumn(db, 'tasks', 'closed_at', 'TEXT')

  // --- cards: what the host asks or tells the human (see docs/concepts/06) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS cards (
      id           TEXT PRIMARY KEY,
      task_id      TEXT,
      key          TEXT,
      kind         TEXT NOT NULL,
      author       TEXT NOT NULL DEFAULT 'host',
      title        TEXT NOT NULL,
      body_md      TEXT,
      actions_json TEXT NOT NULL DEFAULT '[]',
      status       TEXT NOT NULL DEFAULT 'open',
      answer       TEXT,
      outcome_json TEXT,
      created_at   TEXT DEFAULT (datetime('now')),
      updated_at   TEXT DEFAULT (datetime('now')),
      answered_at  TEXT,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_cards_status ON cards(status);
    CREATE INDEX IF NOT EXISTS idx_cards_task   ON cards(task_id);
  `)
  // --- inbox: durable lanes of messages, one per recipient (docs/concepts/07) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox (
      seq          INTEGER PRIMARY KEY AUTOINCREMENT,
      lane         TEXT NOT NULL,
      key          TEXT NOT NULL UNIQUE,
      task_id      TEXT,
      run_id       TEXT,
      turn         INTEGER,
      kind         TEXT NOT NULL,
      sender       TEXT NOT NULL,
      body_json    TEXT NOT NULL,
      created_at   TEXT DEFAULT (datetime('now')),
      delivered_at TEXT,
      delivery_ref TEXT,
      acked_at     TEXT,
      FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_lane ON inbox(lane, acked_at);
    CREATE INDEX IF NOT EXISTS idx_inbox_task ON inbox(task_id);
  `)
  // --- small app settings (orchestrator on/off, its session id) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS orchestrator_feed (
      seq     INTEGER PRIMARY KEY AUTOINCREMENT,
      at      TEXT DEFAULT (datetime('now')),
      kind    TEXT NOT NULL,
      text    TEXT NOT NULL,
      task_id TEXT,
      card_id TEXT
    );
  `)
  // Turns taken on a run (a report belongs to one), and the secret its report tool presents
  addColumn(db, 'runs', 'turns', 'INTEGER DEFAULT 0')
  addColumn(db, 'runs', 'report_token', 'TEXT')
  // The idle ladder (inbox/ladder.js): when the run went idle (ms since epoch,
  // null while a turn runs), the rung reached (0 none, 1 nudged, 2 woken,
  // 3 stall card), when it last climbed, and how many nudges in all
  addColumn(db, 'runs', 'idle_since_ms', 'INTEGER')
  addColumn(db, 'runs', 'ladder_rung', 'INTEGER DEFAULT 0')
  addColumn(db, 'runs', 'ladder_at_ms', 'INTEGER')
  addColumn(db, 'runs', 'ladder_count', 'INTEGER DEFAULT 0')

  // What an open/active task waits on besides its blockers (e.g. 'captain': held by the human)
  addColumn(db, 'tasks', 'gate', 'TEXT')
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_links_dst ON task_links(dst, kind)`)

  // Optional command run in the agent's worktree before a merge
  addColumn(db, 'templates', 'test_command', 'TEXT')
  addColumn(db, 'tasks', 'test_command', 'TEXT')

  if (db.prepare('PRAGMA user_version').get().user_version < 1) migrateTasksToTemplates(db)
}

/**
 * One-time move (v0 -> v1). Before v1 a task row was a saved prompt that ran
 * many times. Now: every such row becomes a template (same id), every run
 * becomes its own task made from that template, and the old rows go.
 * Runs, logs, branches and worktrees are untouched apart from runs.task_id.
 */
function migrateTasksToTemplates(db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const oldTasks = db.prepare('SELECT * FROM tasks').all()
    const insertTemplate = db.prepare(`
      INSERT INTO templates (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    const insertTask = db.prepare(`
      INSERT INTO tasks (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode,
                         template_id, status, closed_reason, closed_at, start_policy, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'on-request', ?, datetime('now'))`)
    const moveRun = db.prepare('UPDATE runs SET task_id = ? WHERE id = ?')
    const event = db.prepare(`INSERT INTO task_events (task_id, actor, type, payload_json) VALUES (?, 'host', 'migrated', ?)`)
    const runsOf = db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at')
    const removeOld = db.prepare('DELETE FROM tasks WHERE id = ?')

    for (const t of oldTasks) {
      insertTemplate.run(t.id, t.title, t.prompt, t.work_dir, t.git_repo, t.allowed_tools, t.max_turns,
        t.permission_mode || 'default', t.created_at, t.updated_at)
      for (const run of runsOf.all(t.id)) {
        const taskId = randomUUID()
        const { status, closed_reason } = migratedTaskStatus(run)
        insertTask.run(taskId, t.title, t.prompt, t.work_dir, t.git_repo, t.allowed_tools, t.max_turns,
          t.permission_mode || 'default', t.id, status, closed_reason,
          status === 'dropped' ? (run.branch_deleted_at || run.ended_at) : null, run.created_at)
        moveRun.run(taskId, run.id)
        event.run(taskId, JSON.stringify({ from_template: t.id, run_id: run.id, run_status: run.status, status }))
      }
      removeOld.run(t.id)
    }
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

/**
 * Runs left in 'running' or 'pending' when the backend starts belong to a
 * previous process that is gone, so nothing will ever finish them. A run
 * with a Claude session (and its branch) can be resumed: mark it
 * 'interrupted' and put it on the idle ladder, which resumes it. Any other
 * is marked failed. Returns [{ id, status }] for the runs it changed.
 */
export function reconcileStaleRuns(database = getDb(), now = Date.now()) {
  const stale = database.prepare(`SELECT id, claude_session_id, branch_deleted_at FROM runs
                                  WHERE status IN ('running', 'pending')`).all()
  if (stale.length === 0) return []

  const update = database.prepare(
    `UPDATE runs SET status=?, pid=NULL, ended_at=COALESCE(ended_at, datetime('now')),
            idle_since_ms=?, ladder_rung=0, ladder_at_ms=NULL WHERE id=?`
  )
  const log = database.prepare(`INSERT INTO log_entries (run_id, type, content) VALUES (?, 'error', ?)`)
  return stale.map(({ id, claude_session_id, branch_deleted_at }) => {
    const resumable = !!claude_session_id && !branch_deleted_at
    const status = resumable ? 'interrupted' : 'failed'
    update.run(status, resumable ? now : null, id)
    log.run(id, resumable
      ? 'Turn cut off: the backend restarted while this run was active. It will be resumed.'
      : 'Run marked failed: the backend restarted while this run was active.')
    return { id, status }
  })
}
