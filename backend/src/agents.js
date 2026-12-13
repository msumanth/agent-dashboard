import { getDb } from './db.js'
import { createWorktree, finalizeWorktree, deleteBranch } from './worktree.js'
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
  activeRuns.set(runId, { session, taskId: task.id, workDir: task.work_dir, worktreePath, branch })

  const finish = async ({ code, error: spawnError }) => {
    if (spawnError) {
      emit(runId, { type: 'error', content: `Failed to start ${session.bin}: ${spawnError.message}` })
    }

    // Save the agent's work on its branch before reporting the run as done,
    // so the branch is complete by the time the UI offers to clean it up.
    const { committed, error } = await finalizeWorktree(task.work_dir, worktreePath, branch, runId)
      .catch(err => ({ committed: false, error: err }))
    if (committed) emit(runId, { type: 'system', content: `Committed uncommitted changes to ${branch}` })
    if (error) emit(runId, { type: 'error', content: `Could not save changes to ${branch}; worktree kept at ${worktreePath}: ${error.message}` })
    else if (branch) emit(runId, { type: 'system', content: `Work kept on branch ${branch}` })

    const current = db.prepare('SELECT status FROM runs WHERE id=?').get(runId)
    const finalStatus = current?.status === 'stopped'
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

  const { pid } = session.start(task.prompt)
  return { runId, pid }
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

  const db = getDb()
  db.prepare(`UPDATE runs SET status='stopped' WHERE id=?`).run(runId)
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
  const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })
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
