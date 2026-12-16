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
// Links run src -> dst:
//   blocks    src blocks dst: dst is not ready until src is done (the only one that holds a start)
//   related   informational
//   basis     dst builds on src's answer (at most one per task; data, not a wait)
//   retry-of  src is a retry of dst
export const LINK_KINDS = ['blocks', 'related', 'basis', 'retry-of']
export const GATES = ['captain']

// Told after every committed change: fn({ type, taskId }). Used by the dispatcher.
const listeners = new Set()
export function onChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
function changed(type, taskId) {
  for (const fn of listeners) {
    try { fn({ type, taskId }) } catch (err) { console.error(`task listener failed: ${err.message}`) }
  }
}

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
 * array). opts: { templateId, parentId, startPolicy, branchFrom, retryOf,
 * blockedBy: [taskId], related: [taskId], basis: taskId, gate, actor }.
 */
export function createTask(spec, opts = {}) {
  const { templateId = null, parentId = null, startPolicy = 'on-request', branchFrom = null, retryOf = null, actor = 'user',
    blockedBy = [], related = [], basis = null, gate = null } = opts
  if (!spec.title || !spec.prompt || !spec.work_dir) throw fail(400, 'title, prompt, work_dir are required')
  if (!START_POLICIES.includes(startPolicy)) throw fail(400, `start_policy must be one of ${START_POLICIES.join(', ')}`)
  if (gate !== null && !GATES.includes(gate)) throw fail(400, `gate must be one of ${GATES.join(', ')}`)
  if (!Array.isArray(blockedBy) || !Array.isArray(related)) throw fail(400, 'blocked_by and related must be arrays of task ids')

  const created = transaction(db => {
    if (parentId && !row(db, parentId)) throw fail(400, `parent_id ${parentId} does not exist`)
    for (const id of [...blockedBy, ...related, ...(basis ? [basis] : [])]) {
      if (!row(db, id)) throw fail(400, `task ${id} does not exist`)
    }
    const id = randomUUID()
    db.prepare(`
      INSERT INTO tasks (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode,
                         test_command, template_id, status, parent_id, start_policy, branch_from)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
    `).run(id, spec.title, spec.prompt, spec.work_dir, spec.git_repo || null,
      JSON.stringify(spec.allowed_tools || []), spec.max_turns ?? 20, spec.permission_mode || 'default',
      spec.test_command?.trim() || null, templateId, parentId, startPolicy, branchFrom)
    if (gate) db.prepare('UPDATE tasks SET gate = ? WHERE id = ?').run(gate, id)
    if (retryOf) {
      db.prepare(`INSERT INTO task_links (src, dst, kind) VALUES (?, ?, 'retry-of')`).run(id, retryOf)
      insertEvent(db, retryOf, actor, 'retried', { by: id })
    }
    insertEvent(db, id, actor, 'created', {
      template_id: templateId, parent_id: parentId, start_policy: startPolicy, retry_of: retryOf, branch_from: branchFrom,
      gate, blocked_by: blockedBy, related, basis
    })
    // A new task has no links yet, so these cannot make a cycle
    for (const src of new Set(blockedBy)) insertLink(db, src, id, 'blocks', actor)
    for (const other of new Set(related)) insertLink(db, other, id, 'related', actor)
    if (basis) insertLink(db, basis, id, 'basis', actor)
    return row(db, id)
  })
  changed('created', created.id)
  return created
}

function insertLink(db, src, dst, kind, actor) {
  if (src === dst) throw fail(400, 'a task cannot link to itself')
  const res = db.prepare('INSERT OR IGNORE INTO task_links (src, dst, kind) VALUES (?, ?, ?)').run(src, dst, kind)
  if (res.changes) {
    insertEvent(db, dst, actor, 'link_added', { kind, from: src })
    insertEvent(db, src, actor, 'link_added', { kind, to: dst })
  }
  return res.changes === 1
}

/** True if following `blocks` links from `from` reaches `to`. */
function blocksPath(db, from, to) {
  const seen = new Set([from])
  const queue = [from]
  const next = db.prepare(`SELECT dst FROM task_links WHERE src = ? AND kind = 'blocks'`)
  while (queue.length) {
    const cur = queue.shift()
    if (cur === to) return true
    for (const { dst } of next.all(cur)) {
      if (!seen.has(dst)) { seen.add(dst); queue.push(dst) }
    }
  }
  return false
}

/**
 * Link two tasks: src -> dst of kind blocks | related | basis.
 * blocks: dst must still be open, and the link may not close a cycle.
 * Returns { added } (false if it was already there).
 */
export function addLink(src, dst, kind, { actor = 'user' } = {}) {
  if (!['blocks', 'related', 'basis'].includes(kind)) throw fail(400, 'kind must be blocks, related or basis')
  const added = transaction(db => {
    const from = mustGet(db, src)
    const to = mustGet(db, dst)
    if (from.id === to.id) throw fail(400, 'a task cannot link to itself')
    if (kind === 'blocks') {
      if (to.status !== 'open') throw fail(409, `${to.title} has already started; a blocker only holds an open task`)
      if (blocksPath(db, dst, src)) throw fail(409, `that would make a cycle: ${to.title} already blocks ${from.title}`)
    }
    if (kind === 'basis') {
      const other = db.prepare(`SELECT src FROM task_links WHERE dst = ? AND kind = 'basis' AND src != ?`).get(dst, src)
      if (other) throw fail(409, `${to.title} already builds on another task`)
    }
    return insertLink(db, src, dst, kind, actor)
  })
  if (added) changed('link_added', dst)
  return { added }
}

/** Remove a link. Returns { removed }. */
export function removeLink(src, dst, kind, { actor = 'user' } = {}) {
  const removed = transaction(db => {
    const res = db.prepare('DELETE FROM task_links WHERE src = ? AND dst = ? AND kind = ?').run(src, dst, kind)
    if (res.changes) {
      insertEvent(db, dst, actor, 'link_removed', { kind, from: src })
      insertEvent(db, src, actor, 'link_removed', { kind, to: dst })
    }
    return res.changes === 1
  })
  if (removed) changed('link_removed', dst)
  return { removed }
}

/** Set (gate) or clear (null) what an open or active task waits on besides its blockers. */
export function setGate(taskId, gate, { actor = 'user' } = {}) {
  if (gate !== null && !GATES.includes(gate)) throw fail(400, `gate must be one of ${GATES.join(', ')} or null`)
  const task = transaction(db => {
    const t = mustGet(db, taskId)
    if (t.status === 'done' || t.status === 'dropped') throw fail(409, `Task is ${t.status}`)
    if ((t.gate || null) === gate) return t
    db.prepare(`UPDATE tasks SET gate = ?, updated_at = datetime('now') WHERE id = ?`).run(gate, taskId)
    insertEvent(db, taskId, actor, gate ? 'gate_set' : 'gate_cleared', { gate: gate || t.gate })
    return row(db, taskId)
  })
  changed('gate', taskId)
  return task
}

/** Change whether an open task starts on request or when ready. */
export function setStartPolicy(taskId, startPolicy, { actor = 'user' } = {}) {
  if (!START_POLICIES.includes(startPolicy)) throw fail(400, `start_policy must be one of ${START_POLICIES.join(', ')}`)
  const task = transaction(db => {
    const t = mustGet(db, taskId)
    if (t.status !== 'open') throw fail(409, `Task is ${t.status}; only an open task has a start policy to change`)
    if (t.start_policy === startPolicy) return t
    db.prepare(`UPDATE tasks SET start_policy = ?, updated_at = datetime('now') WHERE id = ?`).run(startPolicy, taskId)
    insertEvent(db, taskId, actor, 'start_policy_changed', { from: t.start_policy, to: startPolicy })
    return row(db, taskId)
  })
  changed('start_policy', taskId)
  return task
}

/**
 * The ready query, and the only dispatcher input: open tasks that start when
 * ready, with no gate, whose every blocker is done. Oldest first.
 */
export function readyTasks() {
  return getDb().prepare(`
    SELECT t.* FROM tasks t
    WHERE t.status = 'open' AND t.gate IS NULL AND t.start_policy = 'when-ready'
      AND NOT EXISTS (SELECT 1 FROM task_links l JOIN tasks b ON b.id = l.src
                      WHERE l.dst = t.id AND l.kind = 'blocks' AND b.status != 'done')
    ORDER BY t.created_at, t.rowid`).all()
}

/** Blockers of a task with their status. */
export function blockersOf(taskId) {
  return getDb().prepare(`SELECT t.id, t.title, t.status FROM task_links l JOIN tasks t ON t.id = l.src
                          WHERE l.dst = ? AND l.kind = 'blocks' ORDER BY t.created_at`).all(taskId).map(r => ({ ...r }))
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
  const closed = transaction(db => {
    const task = mustGet(db, taskId)
    if (task.status === 'done' || task.status === 'dropped') throw fail(409, `Task is already ${task.status}`)
    const running = db.prepare(`SELECT 1 FROM runs WHERE task_id=? AND status IN ('running','pending')`).get(taskId)
    if (running) throw fail(409, 'Task has a turn running; stop it first')
    db.prepare(`UPDATE tasks SET status=?, closed_reason=?, closed_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
      .run(status, reason, taskId)
    insertEvent(db, taskId, actor, 'status_changed', { from: task.status, to: status, reason })
    return row(db, taskId)
  })
  changed('closed', taskId)
  return closed
}

/** Append a timeline event (turns, stops, cleanups...). */
export function recordEvent(taskId, actor, type, payload) {
  const db = getDb()
  if (!row(db, taskId)) return
  insertEvent(db, taskId, actor, type, payload)
}

export function deleteTask(taskId) {
  getDb().prepare('DELETE FROM tasks WHERE id = ?').run(taskId)
  changed('deleted', taskId)
}

// --- reads ---

function activityOf(task, run) {
  if (task.status === 'open') return 'not started'
  if (!run) return null
  if (run.status === 'running' || run.status === 'pending') return 'running'
  if (task.status === 'active') return run.status === 'completed' ? 'idle' : `idle (${run.status})`
  return run.status
}

/**
 * Where an open task stands against the ready query:
 *   ready        when-ready, no gate, every blocker done
 *   waiting_on   blockers not done yet
 *   dead_waits   dropped blockers: they will never be done, so the human must decide
 */
function readinessOf(task, blockedBy) {
  const waitingOn = blockedBy.filter(b => b.status !== 'done')
  return {
    ready: task.status === 'open' && !task.gate && task.start_policy === 'when-ready' && waitingOn.length === 0,
    waiting_on: waitingOn.map(b => b.id),
    dead_waits: blockedBy.filter(b => b.status === 'dropped').map(b => b.id)
  }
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
  // The graph around it, and whether it is ready to start (derived, never stored)
  const linked = (sql) => db.prepare(sql).all(task.id).map(r => ({ ...r }))
  out.blocked_by = linked(`SELECT t.id, t.title, t.status FROM task_links l JOIN tasks t ON t.id = l.src
                           WHERE l.dst = ? AND l.kind = 'blocks' ORDER BY t.created_at`)
  out.blocks = linked(`SELECT t.id, t.title, t.status FROM task_links l JOIN tasks t ON t.id = l.dst
                       WHERE l.src = ? AND l.kind = 'blocks' ORDER BY t.created_at`)
  out.related = linked(`SELECT t.id, t.title, t.status FROM task_links l JOIN tasks t ON t.id = CASE WHEN l.src = ?1 THEN l.dst ELSE l.src END
                        WHERE (l.src = ?1 OR l.dst = ?1) AND l.kind = 'related'`)
  out.basis = linked(`SELECT t.id, t.title, t.status FROM task_links l JOIN tasks t ON t.id = l.src
                      WHERE l.dst = ? AND l.kind = 'basis'`)[0] || null
  out.children = db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE parent_id = ?`).get(task.id).n
  out.readiness = readinessOf(task, out.blocked_by)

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
