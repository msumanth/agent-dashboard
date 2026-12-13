import { v4 as uuidv4 } from 'uuid'
import { getDb } from '../db.js'
import { startRun, stopRun, continueRun, cleanupRun, getRunLogs, PERMISSION_MODES } from '../agents.js'

function invalidPermissionMode(mode) {
  return mode !== undefined && mode !== null && !PERMISSION_MODES.includes(mode)
}

export default async function taskRoutes(app) {

  // List all tasks
  app.get('/api/tasks', async () => {
    const db = getDb()
    const tasks = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC').all()
    const runs = db.prepare(`
      SELECT r.*, t.work_dir
      FROM runs r JOIN tasks t ON r.task_id = t.id
      ORDER BY r.created_at DESC
    `).all()

    const runsByTask = {}
    for (const r of runs) {
      if (!runsByTask[r.task_id]) runsByTask[r.task_id] = []
      runsByTask[r.task_id].push(r)
    }

    return tasks.map(t => ({
      ...t,
      allowed_tools: t.allowed_tools ? JSON.parse(t.allowed_tools) : [],
      runs: (runsByTask[t.id] || []).slice(0, 10)
    }))
  })

  // Get single task
  app.get('/api/tasks/:id', async (req, reply) => {
    const db = getDb()
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id)
    if (!task) return reply.code(404).send({ error: 'Not found' })
    const runs = db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC').all(task.id)
    return { ...task, allowed_tools: task.allowed_tools ? JSON.parse(task.allowed_tools) : [], runs }
  })

  // Create task
  app.post('/api/tasks', async (req, reply) => {
    const { title, prompt, work_dir, git_repo, allowed_tools = [], max_turns = 20, permission_mode = 'default' } = req.body
    if (!title || !prompt || !work_dir) {
      return reply.code(400).send({ error: 'title, prompt, work_dir are required' })
    }
    if (invalidPermissionMode(permission_mode)) {
      return reply.code(400).send({ error: `permission_mode must be one of ${PERMISSION_MODES.join(', ')}` })
    }
    const db = getDb()
    const id = uuidv4()
    db.prepare(`
      INSERT INTO tasks (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, title, prompt, work_dir, git_repo || null, JSON.stringify(allowed_tools), max_turns, permission_mode || 'default')
    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)
  })

  // Update task
  app.put('/api/tasks/:id', async (req, reply) => {
    const db = getDb()
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id)
    if (!task) return reply.code(404).send({ error: 'Not found' })

    const { title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode } = req.body
    if (invalidPermissionMode(permission_mode)) {
      return reply.code(400).send({ error: `permission_mode must be one of ${PERMISSION_MODES.join(', ')}` })
    }
    db.prepare(`
      UPDATE tasks SET
        title=?, prompt=?, work_dir=?, git_repo=?, allowed_tools=?, max_turns=?, permission_mode=?,
        updated_at=datetime('now')
      WHERE id=?
    `).run(
      title ?? task.title,
      prompt ?? task.prompt,
      work_dir ?? task.work_dir,
      git_repo ?? task.git_repo,
      allowed_tools !== undefined ? JSON.stringify(allowed_tools) : task.allowed_tools,
      max_turns ?? task.max_turns,
      permission_mode ?? task.permission_mode ?? 'default',
      task.id
    )
    return db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)
  })

  // Delete task
  app.delete('/api/tasks/:id', async (req, reply) => {
    const db = getDb()
    db.prepare('DELETE FROM tasks WHERE id = ?').run(req.params.id)
    return { ok: true }
  })

  // --- Run management ---

  // Create a new run for a task (queues it, does not start yet)
  app.post('/api/tasks/:id/runs', async (req, reply) => {
    const db = getDb()
    const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id)
    if (!task) return reply.code(404).send({ error: 'Task not found' })

    const runId = uuidv4()
    db.prepare(`INSERT INTO runs (id, task_id, status) VALUES (?, ?, 'pending')`).run(runId, task.id)

    // Start immediately
    try {
      await startRun(runId)
    } catch (err) {
      return reply.code(500).send({ error: err.message })
    }

    return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  })

  // Stop a run
  app.post('/api/runs/:runId/stop', async (req, reply) => {
    const stopped = stopRun(req.params.runId)
    if (!stopped) return reply.code(404).send({ error: 'Run not active' })
    return { ok: true }
  })

  // Continue a finished run: resume its Claude session as a new turn
  app.post('/api/runs/:runId/continue', async (req, reply) => {
    try {
      await continueRun(req.params.runId, req.body?.prompt)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
    return getDb().prepare('SELECT * FROM runs WHERE id = ?').get(req.params.runId)
  })

  // Delete a finished run's branch (the branch is kept when the run ends)
  app.post('/api/runs/:runId/cleanup', async (req, reply) => {
    try {
      return await cleanupRun(req.params.runId)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  })

  // Get run logs
  app.get('/api/runs/:runId/logs', async (req) => {
    const offset = parseInt(req.query.offset || '0', 10)
    return getRunLogs(req.params.runId, offset)
  })

  // Get single run
  app.get('/api/runs/:runId', async (req, reply) => {
    const db = getDb()
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.runId)
    if (!run) return reply.code(404).send({ error: 'Not found' })
    return run
  })
}
