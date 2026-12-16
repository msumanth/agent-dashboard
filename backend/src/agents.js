import { getDb, reconcileStaleRuns } from './db.js'
import { createWorktree, saveWorktree, ensureWorktree, sweepWorktrees, deleteBranch } from './worktree.js'
import { ClaudeCliSession, PERMISSION_MODES } from './session/claudeCli.js'
import { randomUUID, randomBytes } from 'crypto'
import * as tasks from './tasks/taskService.js'
import { RETRY_BASE } from './tasks/policy.js'
import * as cards from './cards/cardService.js'
import { reportSessionOptions } from './mcp/config.js'

export { PERMISSION_MODES }

// runId -> { session, taskId, workDir, worktreePath, branch }
const activeRuns = new Map()

// WebSocket broadcast subscribers: runId -> Set<ws>
const subscribers = new Map()

export function subscribeToRun(runId, ws) {
  if (!subscribers.has(runId)) subscribers.set(runId, new Set())
  subscribers.get(runId).add(ws)
}

export function unsubscribeFromRun(runId, ws) {
  subscribers.get(runId)?.delete(ws)
}

function broadcast(runId, message) {
  const subs = subscribers.get(runId)
  if (!subs) return
  const payload = JSON.stringify(message)
  for (const ws of subs) {
    if (ws.readyState === 1) ws.send(payload)
  }
}

// Every connected client, for list-wide updates (run_update)
const clients = new Set()

export function addClient(ws) {
  clients.add(ws)
}

export function removeClient(ws) {
  clients.delete(ws)
}

export function notifyClients(message) {
  broadcastAll(message)
}

function broadcastAll(message) {
  const payload = JSON.stringify(message)
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(payload)
  }
}

// Every card change reaches every client, so the card stack stays current
cards.onChange(({ card, change }) => {
  broadcastAll({ type: 'card_update', cardId: card.id, taskId: card.task_id, status: card.status, change })
})

/** Session options for a task row (and its run, for the report tool). */
export function sessionOptionsForTask(task, run = null) {
  return {
    maxTurns: task.max_turns || null,
    allowedTools: task.allowed_tools ? JSON.parse(task.allowed_tools) : [],
    permissionMode: task.permission_mode || 'default',
    ...reportSessionOptions(run)
  }
}

const newReportToken = () => randomBytes(24).toString('hex')

export function isStarting(taskId) {
  return starting.has(taskId)
}

export function isRunActive(runId) {
  return activeRuns.has(runId)
}

export function getActiveRuns() {
  return [...activeRuns.keys()]
}

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

// Turn listeners: fn({ phase, taskId, runId, turn, branch, status }).
//   start  a turn began
//   end    the turn's process ended and its work is committed; the run still
//          reads as running (awaited, e.g. to raise the merge card first)
//   idle   the run reads as finished and may take another turn
const turnListeners = new Set()

export function onTurn(fn) {
  turnListeners.add(fn)
  return () => turnListeners.delete(fn)
}

async function notifyTurn(event) {
  for (const fn of turnListeners) {
    try { await fn(event) } catch (err) { console.error(`turn listener failed: ${err.message}`) }
  }
}

// Tasks whose branch is being merged or discarded: no new turn may start meanwhile
const settling = new Set()

/** Run fn while holding the task against new turns. Refuses if already held. */
export async function whileSettling(taskId, fn) {
  if (settling.has(taskId)) throw fail(409, 'A merge or discard is already in progress for this task')
  settling.add(taskId)
  try {
    return await fn()
  } finally {
    settling.delete(taskId)
  }
}

/**
 * Start an open task: create its run, worktree and a new Claude session.
 * Returns { task, run }. Throws errors with a statusCode for the HTTP layer.
 */
// Tasks between the open check and markStarted; claimed synchronously so two
// callers (a click and the dispatcher) can never both start one task
const starting = new Set()

export async function startTask(taskId, { actor = 'user' } = {}) {
  const db = getDb()
  const task = tasks.getTaskRow(taskId)
  if (!task) throw fail(404, 'Task not found')
  if (task.status !== 'open' || starting.has(taskId)) {
    throw fail(409, `Task is ${starting.has(taskId) ? 'already starting' : task.status}; only an open task can start`)
  }
  starting.add(taskId)
  try {
    return await startClaimedTask(task, actor)
  } finally {
    starting.delete(taskId)
  }
}

async function startClaimedTask(task, actor = 'user') {
  const db = getDb()

  const runId = randomUUID()
  db.prepare(`INSERT INTO runs (id, task_id, status, report_token) VALUES (?, ?, 'pending', ?)`).run(runId, task.id, newReportToken())

  // The branch a retry builds on (policy RETRY_BASE), if it still exists
  let baseRef = 'HEAD'
  if (task.branch_from) {
    const from = db.prepare(`SELECT branch FROM runs WHERE task_id = ? AND branch IS NOT NULL AND branch_deleted_at IS NULL
                             ORDER BY created_at DESC LIMIT 1`).get(task.branch_from)
    if (from) baseRef = from.branch
  }

  let worktreePath, branch
  try {
    ;({ worktreePath, branch } = await createWorktree(task.work_dir, runId, task.title, baseRef))
  } catch (err) {
    db.prepare(`UPDATE runs SET status='failed', ended_at=datetime('now') WHERE id=?`).run(runId)
    addLog(runId, 'error', `Worktree creation failed: ${err.message}`)
    tasks.markStarted(task.id, { runId, branch: null })
    tasks.recordEvent(task.id, 'host', 'turn_ended', { run_id: runId, status: 'failed', error: err.message })
    throw fail(500, err.message)
  }

  db.prepare(
    `UPDATE runs SET status='running', pid=NULL, worktree_path=?, branch=?, started_at=datetime('now') WHERE id=?`
  ).run(worktreePath, branch, runId)
  tasks.markStarted(task.id, { runId, branch })

  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  const session = new ClaudeCliSession({ cwd: worktreePath, options: sessionOptionsForTask(task, run) })
  runTurn({ runId, task, worktreePath, branch, session, prompt: task.prompt, resume: false, actor })
  return { task: tasks.getTask(task.id), run: db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) }
}

/**
 * Retry a task as a new task with the same settings, linked retry-of, and
 * start it. Where its working copy starts is RETRY_BASE (see tasks/policy.js).
 */
export async function retryTask(taskId) {
  const old = tasks.getTaskRow(taskId)
  if (!old) throw fail(404, 'Task not found')
  if (old.status === 'open') throw fail(409, 'Task has not started; start it instead')
  const created = tasks.createTask(tasks.specOf(old), {
    templateId: old.template_id,
    parentId: old.parent_id,
    retryOf: old.id,
    branchFrom: RETRY_BASE === 'previous-branch' ? old.id : null
  })
  return startTask(created.id)
}

/**
 * Continue a finished run: resume its Claude session in the same worktree as
 * a new turn on the same run, so one run keeps one branch, session and log.
 * Throws errors with a statusCode for the HTTP layer.
 */
export async function continueRun(runId, prompt, { actor = 'user' } = {}) {
  const db = getDb()
  if (typeof prompt !== 'string' || !prompt.trim()) throw fail(400, 'prompt is required')

  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  if (!run) throw fail(404, 'Run not found')
  if (activeRuns.has(runId) || run.status === 'running' || run.status === 'pending') {
    throw fail(409, 'Run is still active')
  }
  if (run.branch_deleted_at) throw fail(409, 'Run was cleaned up; its branch and worktree are gone')
  if (!run.claude_session_id) throw fail(400, 'Run has no Claude session to continue')

  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(run.task_id)
  if (!task) throw fail(404, 'Task not found')
  if (task.status !== 'active') throw fail(409, `Task is ${task.status}; only an active task can be continued`)
  if (settling.has(task.id)) throw fail(409, 'A merge or discard is in progress for this task')

  const worktreePath = run.worktree_path || task.work_dir
  try {
    await ensureWorktree(task.work_dir, worktreePath, run.branch)
  } catch (err) {
    throw fail(500, err.message)
  }

  db.prepare(`UPDATE runs SET status='running', pid=NULL, ended_at=NULL, report_token=COALESCE(report_token, ?) WHERE id=?`)
    .run(newReportToken(), runId)

  const session = new ClaudeCliSession({
    cwd: worktreePath,
    options: sessionOptionsForTask(task, db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)),
    sessionId: run.claude_session_id
  })
  return runTurn({ runId, task, worktreePath, branch: run.branch, session, prompt: prompt.trim(), resume: true, actor })
}

/** Run one turn of a session and keep the run row, log and clients in step. */
// actor: who began the turn on the timeline (user, or host for the dispatcher and the idle ladder)
function runTurn({ runId, task, worktreePath, branch, session, prompt, resume, actor = 'user' }) {
  const db = getDb()
  db.prepare('UPDATE runs SET turns = COALESCE(turns, 0) + 1 WHERE id = ?').run(runId)
  const turn = db.prepare('SELECT turns FROM runs WHERE id = ?').get(runId).turns
  activeRuns.set(runId, { session, taskId: task.id, workDir: task.work_dir, worktreePath, branch, turn })
  emit(runId, { type: 'prompt', content: prompt })
  tasks.recordEvent(task.id, actor, 'turn_started', { run_id: runId, prompt, resume, turn })
  notifyTurn({ phase: 'start', taskId: task.id, runId, turn, branch })

  const finish = async ({ code, error: spawnError }) => {
    if (spawnError) {
      emit(runId, { type: 'error', content: `Failed to start ${session.bin}: ${spawnError.message}` })
    }

    // Save the agent's work on its branch before reporting the turn as done.
    // The worktree stays so the run can be continued; cleanup removes it.
    const { committed, error } = await saveWorktree(task.work_dir, worktreePath, branch, runId)
    if (committed) emit(runId, { type: 'system', content: `Committed uncommitted changes to ${branch}` })
    if (error) emit(runId, { type: 'error', content: `Could not commit changes to ${branch}; they are still in ${worktreePath}: ${error.message}` })

    const finalStatus = activeRuns.get(runId)?.stopRequested
      ? 'stopped'
      : (code === 0 && !spawnError ? 'completed' : 'failed')

    tasks.recordEvent(task.id, 'host', 'turn_ended', { run_id: runId, status: finalStatus, committed })
    // e.g. raise the merge card, so it is up by the time the run reads as finished
    await notifyTurn({ phase: 'end', taskId: task.id, runId, turn, branch, status: finalStatus })

    db.prepare(`UPDATE runs SET status=?, ended_at=datetime('now'), pid=NULL WHERE id=?`).run(finalStatus, runId)
    activeRuns.delete(runId)

    broadcast(runId, { type: 'status', runId, status: finalStatus })
    broadcastAll({ type: 'run_update', runId, status: finalStatus })
    // e.g. deliver messages the human sent during the turn
    await notifyTurn({ phase: 'idle', taskId: task.id, runId, turn, branch, status: finalStatus })
  }

  session.subscribe(event => {
    switch (event.type) {
      case 'started':
        db.prepare('UPDATE runs SET pid=? WHERE id=?').run(event.pid ?? null, runId)
        broadcast(runId, { type: 'status', runId, status: 'running', pid: event.pid })
        broadcastAll({ type: 'run_update', runId, status: 'running' })
        break
      case 'session':
        db.prepare('UPDATE runs SET claude_session_id=? WHERE id=?').run(event.sessionId, runId)
        break
      case 'entry':
        emit(runId, event.entry)
        break
      case 'exited':
        finish(event)
        break
    }
  })

  const { pid } = resume ? session.resume(prompt) : session.start(prompt)
  return { runId, pid }
}

/**
 * At startup: settle runs a previous process left running (see db.js):
 * interrupted (resumable, the idle ladder resumes them) or failed. Notes it
 * on each task's timeline. Returns [{ id, status }].
 */
export function reconcileAfterRestart() {
  const db = getDb()
  const changed = reconcileStaleRuns(db)
  for (const { id, status } of changed) {
    const run = db.prepare('SELECT task_id FROM runs WHERE id = ?').get(id)
    if (run) tasks.recordEvent(run.task_id, 'host', 'turn_ended', { run_id: id, status, reason: 'backend restarted' })
  }
  return changed
}

/**
 * Boot sweep: remove worktree folders that no run can use any more, i.e.
 * whose run row is gone (task deleted) or whose branch was cleaned up.
 * Returns the removed paths.
 */
export async function sweepStaleWorktrees() {
  const db = getDb()
  const keep = new Set(
    db.prepare(`SELECT id FROM runs WHERE branch IS NOT NULL AND branch_deleted_at IS NULL`).all().map(r => r.id)
  )
  const workDirs = db.prepare(`SELECT DISTINCT work_dir FROM tasks`).all().map(r => r.work_dir)
  const removed = []
  for (const workDir of workDirs) {
    try {
      removed.push(...await sweepWorktrees(workDir, keep))
    } catch (err) {
      console.error(`Worktree sweep failed in ${workDir}: ${err.message}`)
    }
  }
  return removed
}

function emit(runId, entry) {
  addLog(runId, entry.type, entry.content)
  broadcast(runId, { type: 'log', runId, entry })
}

function addLog(runId, type, content) {
  const db = getDb()
  db.prepare('INSERT INTO log_entries (run_id, type, content) VALUES (?, ?, ?)').run(runId, type, content)
}

export function stopRun(runId) {
  const run = activeRuns.get(runId)
  if (!run) return false

  // The run stays 'running' until its process has exited and the turn's
  // work is committed; finish() then records it as 'stopped'.
  run.stopRequested = true
  tasks.recordEvent(run.taskId, 'user', 'stop_requested', { run_id: runId })
  run.session.abort()
  return true
}

/**
 * Delete a finished run's branch (and any worktree left behind).
 * Throws an error with a statusCode for the HTTP layer.
 */
export async function cleanupRun(runId) {
  const db = getDb()
  const run = db.prepare(`SELECT r.*, t.work_dir FROM runs r JOIN tasks t ON r.task_id = t.id WHERE r.id = ?`).get(runId)
  if (!run) throw fail(404, 'Run not found')
  if (activeRuns.has(runId) || run.status === 'running') throw fail(409, 'Run is still active')
  if (!run.branch) throw fail(400, 'Run has no branch')
  if (run.branch_deleted_at) return run

  await deleteBranch(run.work_dir, run.branch, run.worktree_path)
  db.prepare(`UPDATE runs SET branch_deleted_at=datetime('now') WHERE id=?`).run(runId)
  emit(runId, { type: 'system', content: `Deleted branch ${run.branch}` })
  tasks.recordEvent(run.task_id, 'user', 'branch_cleaned', { run_id: runId, branch: run.branch })
  // Without its branch the work cannot go on: an unfinished task is dropped
  const task = tasks.getTaskRow(run.task_id)
  if (task && (task.status === 'open' || task.status === 'active')) {
    tasks.closeTask(task.id, 'dropped', { reason: 'discarded' })
  }
  // Cards about this branch can no longer be acted on
  cards.dismissOpenForTask(run.task_id, { reason: 'branch cleaned up' })
  broadcastAll({ type: 'run_update', runId, status: run.status, branch_deleted: true })
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
}

export function getRunLogs(runId, offset = 0) {
  const db = getDb()
  return db.prepare('SELECT * FROM log_entries WHERE run_id = ? ORDER BY id LIMIT 1000 OFFSET ?').all(runId, offset)
}
