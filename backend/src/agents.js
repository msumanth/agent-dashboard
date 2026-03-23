import { spawn } from 'child_process'
import { exec } from 'child_process'
import { promisify } from 'util'
import { getDb } from './db.js'
import { createWorktree, removeWorktree } from './worktree.js'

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

  // Build claude CLI args
  const args = ['-p', task.prompt, '--output-format', 'stream-json', '--verbose']
  if (task.max_turns) args.push('--max-turns', String(task.max_turns))
  if (task.allowed_tools) {
    const tools = JSON.parse(task.allowed_tools)
    if (tools.length > 0) args.push('--allowedTools', tools.join(','))
  }

  const proc = spawn('claude', args, {
    cwd: worktreePath,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    shell: false
  })

  db.prepare('UPDATE runs SET pid=? WHERE id=?').run(proc.pid, runId)
  activeRuns.set(runId, { process: proc, taskId: task.id, workDir: task.work_dir, worktreePath, branch })

  broadcast(runId, { type: 'status', runId, status: 'running', pid: proc.pid })
  broadcastAll({ type: 'run_update', runId, status: 'running' })

  // Stream stdout (stream-json lines)
  let buffer = ''
  proc.stdout.on('data', chunk => {
    buffer += chunk.toString()
    const lines = buffer.split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line)
        handleClaudeEvent(runId, event)
      } catch {
        addLog(runId, 'raw', line)
        broadcast(runId, { type: 'log', runId, entry: { type: 'raw', content: line } })
      }
    }
  })

  proc.stderr.on('data', chunk => {
    const text = chunk.toString()
    addLog(runId, 'error', text)
    broadcast(runId, { type: 'log', runId, entry: { type: 'error', content: text } })
  })

  proc.on('close', async code => {
    if (buffer.trim()) {
      try {
        const event = JSON.parse(buffer)
        handleClaudeEvent(runId, event)
      } catch {
        addLog(runId, 'raw', buffer)
      }
    }

    const current = db.prepare('SELECT status FROM runs WHERE id=?').get(runId)
    const finalStatus = current?.status === 'stopped' ? 'stopped' : (code === 0 ? 'completed' : 'failed')

    db.prepare(`UPDATE runs SET status=?, ended_at=datetime('now'), pid=NULL WHERE id=?`).run(finalStatus, runId)
    activeRuns.delete(runId)

    await removeWorktree(task.work_dir, worktreePath, branch).catch(() => {})

    broadcast(runId, { type: 'status', runId, status: finalStatus })
    broadcastAll({ type: 'run_update', runId, status: finalStatus })
  })

  return { runId, pid: proc.pid }
}

function handleClaudeEvent(runId, event) {
  const db = getDb()
  // stream-json event types: message_start, content_block_start, content_block_delta,
  // content_block_stop, message_delta, message_stop, tool_use, tool_result
  let type = event.type || 'unknown'
  let content = ''

  if (event.type === 'assistant' && event.message?.content) {
    for (const block of event.message.content) {
      if (block.type === 'text') {
        type = 'text'
        content = block.text
      } else if (block.type === 'tool_use') {
        type = 'tool_use'
        content = JSON.stringify({ name: block.name, input: block.input })
      }
    }
  } else if (event.type === 'tool_result') {
    type = 'tool_result'
    content = typeof event.content === 'string' ? event.content : JSON.stringify(event.content)
  } else if (event.type === 'result') {
    type = 'result'
    content = event.result || ''
  } else {
    content = JSON.stringify(event)
  }

  if (!content) return

  const entry = { type, content }
  addLog(runId, type, content)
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

  // Windows: taskkill force-kills the process tree
  if (process.platform === 'win32') {
    execAsync(`taskkill /PID ${run.process.pid} /T /F`).catch(() => {})
  } else {
    run.process.kill('SIGTERM')
  }

  return true
}

export function getRunLogs(runId, offset = 0) {
  const db = getDb()
  return db.prepare('SELECT * FROM log_entries WHERE run_id = ? ORDER BY id LIMIT 1000 OFFSET ?').all(runId, offset)
}
