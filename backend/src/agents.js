import { getDb } from './db.js'
import { createWorktree, saveWorktree, ensureWorktree, sweepWorktrees, deleteBranch } from './worktree.js'
import { ClaudeCliSession, PERMISSION_MODES } from './session/claudeCli.js'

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

function broadcastAll(message) {
  const payload = JSON.stringify(message)
  for (const subs of subscribers.values()) {
    for (const ws of subs) {
      if (ws.readyState === 1) ws.send(payload)
    }
  }
}

/** Session options for a task row. */
export function sessionOptionsForTask(task) {
  return {
    maxTurns: task.max_turns || null,
    allowedTools: task.allowed_tools ? JSON.parse(task.allowed_tools) : [],
    permissionMode: task.permission_mode || 'default'
  }
}

export function isRunActive(runId) {
  return activeRuns.has(runId)
}

export function getActiveRuns() {
  return [...activeRuns.keys()]
}

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

/** Start a run's first turn: create its worktree and a new Claude session. */
export async function startRun(runId) {
  const db = getDb()

  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  if (!run) throw new Error(`Run ${runId} not found`)
  if (run.status === 'running') throw new Error(`Run ${runId} already running`)

  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(run.task_id)
  if (!task) throw new Error(`Task not found`)

  // Create isolated worktree
  let worktreePath, branch
  try {
    ;({ worktreePath, branch } = await createWorktree(task.work_dir, runId, task.title))
  } catch (err) {
    db.prepare(`UPDATE runs SET status='failed', ended_at=datetime('now') WHERE id=?`).run(runId)
    addLog(runId, 'error', `Worktree creation failed: ${err.message}`)
    throw err
  }

  db.prepare(
    `UPDATE runs SET status='running', pid=NULL, worktree_path=?, branch=?, started_at=datetime('now') WHERE id=?`
  ).run(worktreePath, branch, runId)

  const session = new ClaudeCliSession({ cwd: worktreePath, options: sessionOptionsForTask(task) })
  return runTurn({ runId, task, worktreePath, branch, session, prompt: task.prompt, resume: false })
}

/**
 * Continue a finished run: resume its Claude session in the same worktree as
 * a new turn on the same run, so one run keeps one branch, session and log.
 * Throws errors with a statusCode for the HTTP layer.
 */
export async function continueRun(runId, prompt) {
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

  const worktreePath = run.worktree_path || task.work_dir
  try {
    await ensureWorktree(task.work_dir, worktreePath, run.branch)
  } catch (err) {
    throw fail(500, err.message)
  }

  db.prepare(`UPDATE runs SET status='running', pid=NULL, ended_at=NULL WHERE id=?`).run(runId)

  const session = new ClaudeCliSession({
    cwd: worktreePath,
    options: sessionOptionsForTask(task),
    sessionId: run.claude_session_id
  })
  return runTurn({ runId, task, worktreePath, branch: run.branch, session, prompt: prompt.trim(), resume: true })
}

/** Run one turn of a session and keep the run row, log and clients in step. */
function runTurn({ runId, task, worktreePath, branch, session, prompt, resume }) {
  const db = getDb()
  activeRuns.set(runId, { session, taskId: task.id, workDir: task.work_dir, worktreePath, branch })
  emit(runId, { type: 'prompt', content: prompt })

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

    db.prepare(`UPDATE runs SET status=?, ended_at=datetime('now'), pid=NULL WHERE id=?`).run(finalStatus, runId)
    activeRuns.delete(runId)

    broadcast(runId, { type: 'status', runId, status: finalStatus })
    broadcastAll({ type: 'run_update', runId, status: finalStatus })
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
  broadcastAll({ type: 'run_update', runId, status: run.status, branch_deleted: true })
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
}

export function getRunLogs(runId, offset = 0) {
  const db = getDb()
  return db.prepare('SELECT * FROM log_entries WHERE run_id = ? ORDER BY id LIMIT 1000 OFFSET ?').all(runId, offset)
}
