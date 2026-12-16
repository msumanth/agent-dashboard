import { test } from 'node:test'
import assert from 'node:assert/strict'

process.env.TASKBOARD_DB = ':memory:'
const { getDb } = await import('../src/db.js')
const tasks = await import('../src/tasks/taskService.js')
const { migratedTaskStatus, RETRY_BASE } = await import('../src/tasks/policy.js')

const spec = { title: 'T', prompt: 'p', work_dir: '/repo', allowed_tools: ['Read'], max_turns: 3, permission_mode: 'plan' }
const types = id => tasks.getEvents(id).map(e => e.type)
const addRun = (taskId, status) => {
  const id = `run-${Math.random().toString(36).slice(2)}`
  getDb().prepare('INSERT INTO runs (id, task_id, status) VALUES (?, ?, ?)').run(id, taskId, status)
  return id
}

test('a fresh database starts at schema version 1', () => {
  assert.equal(getDb().prepare('PRAGMA user_version').get().user_version, 1)
})

test('createTask makes an open task with a created event', () => {
  const t = tasks.createTask(spec)
  assert.equal(t.status, 'open')
  assert.equal(t.start_policy, 'on-request')
  assert.equal(t.allowed_tools, '["Read"]')
  assert.deepEqual(types(t.id), ['created'])
  assert.equal(tasks.getTask(t.id).activity, 'not started')
})

test('createTask validates spec, start policy and parent', () => {
  assert.throws(() => tasks.createTask({ title: 'x' }), e => e.statusCode === 400)
  assert.throws(() => tasks.createTask(spec, { startPolicy: 'soon' }), /start_policy/)
  assert.throws(() => tasks.createTask(spec, { parentId: 'missing' }), /parent_id/)
  const parent = tasks.createTask(spec)
  assert.equal(tasks.createTask(spec, { parentId: parent.id }).parent_id, parent.id)
})

test('status moves open -> active -> done, each with its event; illegal moves are refused', () => {
  const t = tasks.createTask(spec)
  const runId = addRun(t.id, 'completed')
  assert.equal(tasks.markStarted(t.id, { runId, branch: 'b' }).status, 'active')
  assert.throws(() => tasks.markStarted(t.id, { runId }), e => e.statusCode === 409)
  assert.equal(tasks.getTask(t.id).activity, 'idle')

  const done = tasks.closeTask(t.id, 'done', { reason: 'finished' })
  assert.equal(done.status, 'done')
  assert.ok(done.closed_at)
  assert.throws(() => tasks.closeTask(t.id, 'dropped'), /already done/)
  assert.throws(() => tasks.closeTask(t.id, 'active'), /done or dropped/)
  assert.deepEqual(types(t.id), ['created', 'started', 'status_changed'])
  assert.deepEqual(tasks.getEvents(t.id)[2].payload, { from: 'active', to: 'done', reason: 'finished' })
})

test('a task cannot close while a turn is running', () => {
  const t = tasks.createTask(spec)
  const runId = addRun(t.id, 'running')
  tasks.markStarted(t.id, { runId })
  assert.equal(tasks.getTask(t.id).activity, 'running')
  assert.throws(() => tasks.closeTask(t.id, 'done'), /turn running/)
  getDb().prepare(`UPDATE runs SET status='failed' WHERE id=?`).run(runId)
  assert.equal(tasks.getTask(t.id).activity, 'idle (failed)')
  assert.equal(tasks.closeTask(t.id, 'dropped').status, 'dropped')
})

test('an open task can be dropped without ever starting', () => {
  const t = tasks.createTask(spec)
  assert.equal(tasks.closeTask(t.id, 'dropped').status, 'dropped')
})

test('a retry links retry-of both ways and notes it on the old task', () => {
  const first = tasks.createTask(spec)
  const second = tasks.createTask(tasks.specOf(first), { retryOf: first.id })
  assert.deepEqual(tasks.getTask(second.id).retry_of, { id: first.id, title: 'T' })
  assert.deepEqual(tasks.getTask(first.id).retried_by, [{ id: second.id, title: 'T' }])
  assert.deepEqual(types(first.id), ['created', 'retried'])
  assert.deepEqual(tasks.specOf(first), { ...spec, git_repo: null, test_command: null })
})

test('listTasks filters by status, and recordEvent ignores unknown tasks', () => {
  const statuses = new Set(tasks.listTasks({ statuses: ['done', 'dropped'] }).map(t => t.status))
  assert.ok([...statuses].every(s => s === 'done' || s === 'dropped'))
  assert.ok(tasks.listTasks().length >= tasks.listTasks({ statuses: ['open'] }).length)
  tasks.recordEvent('nope', 'host', 'x')
})

test('policy defaults: fresh retries, migrated runs stay active unless cleaned up', () => {
  assert.equal(RETRY_BASE, 'head')
  assert.deepEqual(migratedTaskStatus({ status: 'completed' }), { status: 'active', closed_reason: null })
  assert.deepEqual(migratedTaskStatus({ status: 'failed', branch_deleted_at: 'x' }), { status: 'dropped', closed_reason: 'discarded' })
})
