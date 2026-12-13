import { spawn } from 'child_process'
import { exec } from 'child_process'
import { promisify } from 'util'
import { getDb } from './db.js'
import { createWorktree, finalizeWorktree, deleteBranch } from './worktree.js'
import { parseStreamLine } from './streamParser.js'

const execAsync = promisify(exec)

// runId -> { process, taskId, workDir, worktreePath, branch }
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

export const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan']

/** Name or path of the Claude Code binary; override with CLAUDE_BIN (used by tests). */
function claudeBin() {
  return process.env.CLAUDE_BIN || 'claude'
}

/** Build the `claude` CLI arguments for a task. */
export function buildClaudeArgs(task) {
  const args = ['-p', task.prompt, '--output-format', 'stream-json', '--verbose']
  if (task.max_turns) args.push('--max-turns', String(task.max_turns))
  if (task.allowed_tools) {
    const tools = JSON.parse(task.allowed_tools)
    if (tools.length > 0) args.push('--allowedTools', tools.join(','))
  }
  const mode = task.permission_mode
  if (mode && mode !== 'default' && PERMISSION_MODES.includes(mode)) {
    args.push('--permission-mode', mode)
  }
  return args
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

  const proc = spawn(claudeBin(), buildClaudeArgs(task), {
    cwd: worktreePath,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false
  })

  db.prepare('UPDATE runs SET pid=? WHERE id=?').run(proc.pid ?? null, runId)
  activeRuns.set(runId, { process: proc, taskId: task.id, workDir: task.work_dir, worktreePath, branch })

  broadcast(runId, { type: 'status', runId, status: 'running', pid: proc.pid })
  broadcastAll({ type: 'run_update', runId, status: 'running' })

  // Stream stdout (stream-json lines)
  let buffer = ''
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString()
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) logLine(runId, line)
  })

  proc.stderr.on('data', chunk => {
    emit(runId, { type: 'error', content: chunk.toString() })
  })

  let spawnError = null
  let finished = false

  const finish = async code => {
    if (finished) return
    finished = true

    if (buffer.trim()) logLine(runId, buffer)
    buffer = ''

    if (spawnError) {
      emit(runId, { type: 'error', content: `Failed to start ${claudeBin()}: ${spawnError.message}` })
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

  proc.on('error', err => {
    spawnError = err
    // 'close' normally follows; this covers the case where it does not
    setTimeout(() => finish(null), 100)
  })
  proc.on('close', code => finish(code))

  return { runId, pid: proc.pid }
}

function emit(runId, entry) {
  addLog(runId, entry.type, entry.content)
  broadcast(runId, { type: 'log', runId, entry })
}

function logLine(runId, line) {
  for (const entry of parseStreamLine(line)) emit(runId, entry)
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

  // Windows: taskkill force-kills the process tree
  if (process.platform === 'win32') {
    execAsync(`taskkill /PID ${run.process.pid} /T /F`).catch(() => {})
  } else {
    run.process.kill('SIGTERM')
  }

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
