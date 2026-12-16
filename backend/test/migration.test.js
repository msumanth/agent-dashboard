import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// A database in the pre-v1 format: task rows are saved prompts with many runs
const dir = mkdtempSync(join(tmpdir(), 'taskboard-migrate-'))
const path = join(dir, 'taskboard.db')
after(() => rmSync(dir, { recursive: true, force: true }))

const old = new DatabaseSync(path)
old.exec(`
  CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, work_dir TEXT NOT NULL,
    git_repo TEXT, allowed_tools TEXT, max_turns INTEGER DEFAULT 20, created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')), permission_mode TEXT DEFAULT 'default');
  CREATE TABLE runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, pid INTEGER, status TEXT DEFAULT 'pending',
    worktree_path TEXT, branch TEXT, started_at TEXT, ended_at TEXT, created_at TEXT DEFAULT (datetime('now')),
    branch_deleted_at TEXT, claude_session_id TEXT, FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE);
  CREATE TABLE log_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT, content TEXT,
    ts TEXT DEFAULT (datetime('now')), FOREIGN KEY (run_id) REFERENCES runs(id) ON DELETE CASCADE);
  INSERT INTO tasks (id, title, prompt, work_dir, allowed_tools, max_turns, permission_mode, created_at)
    VALUES ('T1', 'Fix login', 'fix the login bug', '/repo', '["Edit"]', 7, 'acceptEdits', '2026-12-01 10:00:00'),
           ('T2', 'Never ran', 'something', '/repo', '[]', 20, 'default', '2026-12-02 10:00:00');
  INSERT INTO runs (id, task_id, status, branch, worktree_path, ended_at, claude_session_id, created_at, branch_deleted_at) VALUES
    ('R1', 'T1', 'completed', 'agent/Fix-login-R1', '/repo/.worktrees/R1', '2026-12-01 11:00:00', 's-1', '2026-12-01 10:30:00', NULL),
    ('R2', 'T1', 'failed',    'agent/Fix-login-R2', '/repo/.worktrees/R2', '2026-12-01 12:00:00', 's-2', '2026-12-01 11:30:00', '2026-12-01 13:00:00');
  INSERT INTO log_entries (run_id, type, content) VALUES ('R1', 'text', 'hello'), ('R1', 'result', 'done'), ('R2', 'error', 'boom');
`)
old.close()

process.env.TASKBOARD_DB = path
const { getDb, closeDb } = await import('../src/db.js')

test('v0 database: saved prompts become templates, each run becomes its own task', () => {
  const db = getDb()
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1)

  const templates = db.prepare('SELECT * FROM templates ORDER BY id').all()
  assert.deepEqual(templates.map(t => [t.id, t.title, t.max_turns, t.permission_mode, t.allowed_tools]),
    [['T1', 'Fix login', 7, 'acceptEdits', '["Edit"]'], ['T2', 'Never ran', 20, 'default', '[]']])

  const tasks = db.prepare('SELECT * FROM tasks').all()
  assert.equal(tasks.length, 2, 'one task per run; the old rows are gone')
  assert.ok(tasks.every(t => t.template_id === 'T1' && t.title === 'Fix login' && t.max_turns === 7))
  assert.ok(!tasks.some(t => t.id === 'T1' || t.id === 'T2'))

  const byRun = Object.fromEntries(db.prepare(
    'SELECT r.id, t.status, t.closed_reason, t.closed_at FROM runs r JOIN tasks t ON t.id = r.task_id').all().map(r => [r.id, r]))
  assert.equal(byRun.R1.status, 'active', 'kept branch: still continuable')
  assert.equal(byRun.R1.closed_at, null)
  assert.equal(byRun.R2.status, 'dropped', 'cleaned-up branch: dropped')
  assert.equal(byRun.R2.closed_reason, 'discarded')

  // Runs and logs untouched apart from task_id
  const r1 = db.prepare('SELECT * FROM runs WHERE id = ?').get('R1')
  assert.equal(r1.branch, 'agent/Fix-login-R1')
  assert.equal(r1.claude_session_id, 's-1')
  assert.equal(db.prepare('SELECT count(*) c FROM log_entries').get().c, 3)

  const events = db.prepare(`SELECT task_id, type, payload_json FROM task_events`).all()
  assert.equal(events.length, 2)
  assert.ok(events.every(e => e.type === 'migrated' && JSON.parse(e.payload_json).from_template === 'T1'))
})

test('a backup of the v0 database was written first', () => {
  const backups = readdirSync(join(dir, 'backups'))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^taskboard-v0-before-migration-.*\.db$/)
  const copy = new DatabaseSync(join(dir, 'backups', backups[0]))
  assert.equal(copy.prepare('PRAGMA user_version').get().user_version, 0)
  assert.equal(copy.prepare('SELECT count(*) c FROM tasks').get().c, 2, 'old rows intact in the backup')
  assert.equal(copy.prepare('SELECT count(*) c FROM log_entries').get().c, 3)
  copy.close()
})

test('reopening does not migrate or back up again', () => {
  closeDb()
  const db = getDb()
  assert.equal(db.prepare('SELECT count(*) c FROM tasks').get().c, 2)
  assert.equal(db.prepare('SELECT count(*) c FROM templates').get().c, 2)
  assert.equal(db.prepare('SELECT count(*) c FROM task_events').get().c, 2)
  assert.equal(readdirSync(join(dir, 'backups')).length, 1)
  closeDb()
})
