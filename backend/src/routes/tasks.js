import { getDb } from '../db.js'
import * as tasks from '../tasks/taskService.js'
import * as cards from '../cards/cardService.js'
import { requestTick } from '../tasks/dispatcher.js'
import { ledger } from '../limits.js'
import { PERMISSION_MODES } from '../session/claudeCli.js'
import { startTask, retryTask, stopRun, continueRun, cleanupRun, getRunLogs, getActiveRuns } from '../agents.js'

function handle(fn) {
  return async (req, reply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  }
}

export default async function taskRoutes(app) {

  // --- Tasks: units of work ---

  // List tasks; ?status=open,active filters
  app.get('/api/tasks', async (req) => {
    const statuses = req.query.status ? String(req.query.status).split(',').filter(Boolean) : undefined
    return tasks.listTasks({ statuses })
  })

  // One task with its run, links and timeline
  app.get('/api/tasks/:id', handle(async (req, reply) => {
    const task = tasks.getTask(req.params.id, { withEvents: true })
    return task || reply.code(404).send({ error: 'Not found' })
  }))

  app.get('/api/tasks/:id/events', handle(async (req, reply) => {
    if (!tasks.getTaskRow(req.params.id)) return reply.code(404).send({ error: 'Not found' })
    return tasks.getEvents(req.params.id)
  }))

  // An ad-hoc task (no template). { start: true } starts it at once.
  app.post('/api/tasks', handle(async (req) => {
    const { title, prompt, work_dir, git_repo, allowed_tools = [], max_turns = 20, permission_mode = 'default',
      test_command = null, parent_id = null, start_policy = 'on-request', start = false,
      blocked_by = [], related = [], basis = null, gate = null } = req.body || {}
    if (permission_mode && !PERMISSION_MODES.includes(permission_mode)) {
      const err = new Error(`permission_mode must be one of ${PERMISSION_MODES.join(', ')}`)
      err.statusCode = 400
      throw err
    }
    if (start && blocked_by.length) {
      const live = blocked_by.map(id => tasks.getTaskRow(id)).filter(t => t && t.status !== 'done')
      if (live.length) {
        const err = new Error(`blocked by ${live.map(t => t.title).join(', ')}; create it to start when ready instead`)
        err.statusCode = 409
        throw err
      }
    }
    const task = tasks.createTask(
      { title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode, test_command },
      { parentId: parent_id, startPolicy: start_policy, blockedBy: blocked_by, related, basis, gate }
    )
    if (start) return startTask(task.id)
    return { task: tasks.getTask(task.id), run: null }
  }))

  app.post('/api/tasks/:id/start', handle(async (req) => startTask(req.params.id)))

  // --- The task graph ---

  // Link two tasks: { src, dst, kind: blocks | related | basis }. src blocks dst.
  app.post('/api/links', handle(async (req) => {
    const { src, dst, kind } = req.body || {}
    return tasks.addLink(src, dst, kind)
  }))

  app.post('/api/links/remove', handle(async (req) => {
    const { src, dst, kind } = req.body || {}
    return tasks.removeLink(src, dst, kind)
  }))

  // Hold an open task back from starting ({ gate: "captain" }) or release it ({ gate: null })
  app.post('/api/tasks/:id/gate', handle(async (req) => {
    tasks.setGate(req.params.id, req.body?.gate ?? null)
    return tasks.getTask(req.params.id)
  }))

  app.post('/api/tasks/:id/start-policy', handle(async (req) => {
    tasks.setStartPolicy(req.params.id, req.body?.start_policy)
    return tasks.getTask(req.params.id)
  }))

  // Open tasks the dispatcher would start now, and the limits it works under
  app.get('/api/ready', async () => ({
    ready: tasks.readyTasks().map(t => ({ id: t.id, title: t.title })),
    running: getActiveRuns().length,
    limits: ledger()
  }))

  // Run the ready query now; returns the ids it started
  app.post('/api/ready/tick', async () => ({ started: await requestTick('requested') }))

  app.post('/api/tasks/:id/retry', handle(async (req) => retryTask(req.params.id)))

  app.post('/api/tasks/:id/done', handle(async (req) => {
    tasks.closeTask(req.params.id, 'done', { reason: 'finished' })
    return tasks.getTask(req.params.id)
  }))

  app.post('/api/tasks/:id/drop', handle(async (req) => {
    tasks.closeTask(req.params.id, 'dropped', { reason: req.body?.reason || 'dropped' })
    cards.dismissOpenForTask(req.params.id, { reason: 'task dropped' })
    return tasks.getTask(req.params.id)
  }))

  // Deletes the record (runs and logs too); branches and worktrees stay until swept/cleaned
  app.delete('/api/tasks/:id', handle(async (req) => {
    tasks.deleteTask(req.params.id)
    return { ok: true }
  }))

  // --- Runs: the agent's conversation for a task ---

  app.post('/api/runs/:runId/stop', async (req, reply) => {
    const stopped = stopRun(req.params.runId)
    if (!stopped) return reply.code(404).send({ error: 'Run not active' })
    return { ok: true }
  })

  // Continue a finished run: resume its Claude session as a new turn
  app.post('/api/runs/:runId/continue', handle(async (req) => {
    await continueRun(req.params.runId, req.body?.prompt)
    return getDb().prepare('SELECT * FROM runs WHERE id = ?').get(req.params.runId)
  }))

  // Delete a finished run's branch and worktree (drops an unfinished task)
  app.post('/api/runs/:runId/cleanup', handle(async (req) => cleanupRun(req.params.runId)))

  app.get('/api/runs/:runId/logs', async (req) => {
    const offset = parseInt(req.query.offset || '0', 10)
    return getRunLogs(req.params.runId, offset)
  })

  app.get('/api/runs/:runId', async (req, reply) => {
    const run = getDb().prepare('SELECT * FROM runs WHERE id = ?').get(req.params.runId)
    if (!run) return reply.code(404).send({ error: 'Not found' })
    return run
  })
}
