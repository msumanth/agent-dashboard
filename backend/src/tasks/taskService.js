import { randomUUID } from 'crypto'
import { getDb } from '../db.js'
import { whoseTurnFor } from '../inbox/turnFacts.js'

/**
 * The only writer of tasks, task_events and task_links. Every change commits
 * together with the timeline event that explains it.
 *
 * A task is one unit of work: open (not started) -> active (an agent holds
 * it; running or idle) -> done | dropped. Whether it is running right now is
 * not stored; reads derive it from the task's run.
 */

export const TASK_STATUSES = ['open', 'active', 'done', 'dropped']
export const START_POLICIES = ['on-request', 'when-ready']
export const LINK_KINDS = ['retry-of']

const SPEC_FIELDS = ['title', 'prompt', 'work_dir', 'git_repo', 'allowed_tools', 'max_turns', 'permission_mode', 'test_command']

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

function transaction(fn) {
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn(db)
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function insertEvent(db, taskId, actor, type, payload) {
  db.prepare('INSERT INTO task_events (task_id, actor, type, payload_json) VALUES (?, ?, ?, ?)')
    .run(taskId, actor, type, payload === undefined ? null : JSON.stringify(payload))
}

function row(db, taskId) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId)
}

function mustGet(db, taskId) {
  const task = row(db, taskId)
  if (!task) throw fail(404, 'Task not found')
  return task
}

/**
 * Create an open task. spec: the template-shaped settings (allowed_tools as an
 * array). opts: { templateId, parentId, startPolicy, branchFrom, retryOf, actor }.
 */
export function createTask(spec, opts = {}) {
  const { templateId = null, parentId = null, startPolicy = 'on-request', branchFrom = null, retryOf = null, actor = 'user' } = opts
  if (!spec.title || !spec.prompt || !spec.work_dir) throw fail(400, 'title, prompt, work_dir are required')
  if (!START_POLICIES.includes(startPolicy)) throw fail(400, `start_policy must be one of ${START_POLICIES.join(', ')}`)

  return transaction(db => {
    if (parentId && !row(db, parentId)) throw fail(400, `parent_id ${parentId} does not exist`)
    const id = randomUUID()
    db.prepare(`
      INSERT INTO tasks (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode,
                         test_command, template_id, status, parent_id, start_policy, branch_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
    `).run(id, spec.title, spec.prompt, spec.work_dir, spec.git_repo || null,
      JSON.stringify(spec.allowed_tools || []), spec.max_turns ?? 20, spec.permission_mode || 'default',
      spec.test_command?.trim() || null, templateId, parentId, startPolicy, branchFrom)
    if (retryOf) {
      db.prepare(`INSERT INTO task_links (src, dst, kind) VALUES (?, ?, 'retry-of')`).run(id, retryOf)
      insertEvent(db, retryOf, actor, 'retried', { by: id })
    }
    insertEvent(db, id, actor, 'created', {
      template_id: templateId, parent_id: parentId, start_policy: startPolicy, retry_of: retryOf, branch_from: branchFrom
    })
    return row(db, id)
  })
}

/** The spec of an existing task, for copying into a retry. */
export function specOf(task) {
  const spec = Object.fromEntries(SPEC_FIELDS.map(f => [f, task[f]]))
  spec.allowed_tools = task.allowed_tools ? JSON.parse(task.allowed_tools) : []
  return spec
}

/** open -> active, when its agent starts. */
export function markStarted(taskId, { runId, branch }) {
  return transaction(db => {
    const task = mustGet(db, taskId)
    if (task.status !== 'open') throw fail(409, `Task is ${task.status}; only an open task can start`)
    db.prepare(`UPDATE tasks SET status='active', updated_at=datetime('now') WHERE id=?`).run(taskId)
    insertEvent(db, taskId, 'host', 'started', { run_id: runId, branch })
    return row(db, taskId)
  })
}

/** Close an open or active task as done or dropped. */
export function closeTask(taskId, status, { reason = null, actor = 'user' } = {}) {
  if (!['done', 'dropped'].includes(status)) throw fail(400, 'status must be done or dropped')
  return transaction(db => {
    const task = mustGet(db, taskId)
    if (task.status === 'done' || task.status === 'dropped') throw fail(409, `Task is already ${task.status}`)
    const running = db.prepare(`SELECT 1 FROM runs WHERE task_id=? AND status IN ('running','pending')`).get(taskId)
    if (running) throw fail(409, 'Task has a turn running; stop it first')
    db.prepare(`UPDATE tasks SET status=?, closed_reason=?, closed_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
      .run(status, reason, taskId)
    insertEvent(db, taskId, actor, 'status_changed', { from: task.status, to: status, reason })
    return row(db, taskId)
  })
}

/** Append a timeline event (turns, stops, cleanups...). */
export function recordEvent(taskId, actor, type, payload) {
  const db = getDb()
  if (!row(db, taskId)) return
  insertEvent(db, taskId, actor, type, payload)
}

export function deleteTask(taskId) {
  getDb().prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
}

// --- reads ---

function activityOf(task, run) {
  if (task.status === 'open') return 'not started'
  if (!run) return null
  if (run.status === 'running' || run.status === 'pending') return 'running'
  if (task.status === 'active') return run.status === 'completed' ? 'idle' : `idle (${run.status})`
  return run.status
}

function decorate(db, task, { withEvents = false } = {}) {
  const latest = db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(task.id)
  const run = latest ? { ...latest } : null
  const retryOf = db.prepare(`
    SELECT t.id, t.title FROM task_links l JOIN tasks t ON t.id = l.dst WHERE l.src = ? AND l.kind = 'retry-of'`).get(task.id) || null
  const retriedBy = db.prepare(`
    SELECT t.id, t.title FROM task_links l JOIN tasks t ON t.id = l.src WHERE l.dst = ? AND l.kind = 'retry-of'`).all(task.id)
  const out = {
    ...task,
    allowed_tools: task.allowed_tools ? JSON.parse(task.allowed_tools) : [],
    run,
    activity: activityOf(task, run),
    retry_of: retryOf && { ...retryOf },
    retried_by: retriedBy.map(r => ({ ...r }))
  }
  // Derived on every read, never stored on the task
  const turn = whoseTurnFor(task, latest)
  out.whose_turn = { whose: turn.whose, rule: turn.rule }
  out.pending_steers = turn.facts.pendingSteers
  if (withEvents) out.events = getEvents(task.id)
  return out
}

export function getTask(taskId, opts) {
  const db = getDb()
  const task = row(db, taskId)
  return task ? decorate(db, task, opts) : null
}

export function getTaskRow(taskId) {
  return row(getDb(), taskId)
}

/** List tasks, newest first. statuses: optional array filter. */
export function listTasks({ statuses } = {}) {
  const db = getDb()
  const all = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC').all()
  return all.filter(t => !statuses?.length || statuses.includes(t.status)).map(t => decorate(db, t))
}

export function getEvents(taskId) {
  return getDb().prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY seq').all(taskId)
    .map(e => ({ ...e, payload: e.payload_json ? JSON.parse(e.payload_json) : null, payload_json: undefined }))
}
