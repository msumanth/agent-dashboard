import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.TASKBOARD_DB = ':memory:'
const { getDb, reconcileStaleRuns } = await import('../src/db.js')

test('runs left running or pending are marked failed on startup', () => {
  const db = getDb()
  db.prepare(`INSERT INTO tasks (id, title, prompt, work_dir) VALUES ('t1', 'T', 'p', '/tmp')`).run()
  const insert = db.prepare(`INSERT INTO runs (id, task_id, status, pid, ended_at) VALUES (?, 't1', ?, ?, ?)`)
  insert.run('running-1', 'running', 1234, null)
  insert.run('pending-1', 'pending', null, null)
  insert.run('done-1', 'completed', null, '2026-01-01 00:00:00')
  insert.run('stopped-1', 'stopped', null, '2026-01-01 00:00:00')

  const changed = reconcileStaleRuns(db)
  assert.deepEqual(changed.sort(), ['pending-1', 'running-1'])

  const rows = Object.fromEntries(db.prepare('SELECT id, status, pid, ended_at FROM runs').all().map(r => [r.id, r]))
  for (const id of ['running-1', 'pending-1']) {
    assert.equal(rows[id].status, 'failed')
    assert.equal(rows[id].pid, null)
    assert.ok(rows[id].ended_at, `${id} has ended_at`)
  }
  assert.equal(rows['done-1'].status, 'completed')
  assert.equal(rows['done-1'].ended_at, '2026-01-01 00:00:00')
  assert.equal(rows['stopped-1'].status, 'stopped')

  const logs = db.prepare(`SELECT run_id, type FROM log_entries`).all()
  assert.equal(logs.length, 2)
  assert.ok(logs.every(l => l.type === 'error'))

  // Idempotent
  assert.deepEqual(reconcileStaleRuns(db), [])
})

test('migrations add the new columns', () => {
  const db = getDb()
  const cols = table => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
  assert.ok(cols('tasks').includes('permission_mode'))
  assert.ok(cols('runs').includes('branch_deleted_at'))
  assert.ok(cols('runs').includes('claude_session_id'))
})
