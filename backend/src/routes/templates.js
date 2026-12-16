import * as templates from '../tasks/templates.js'
import * as tasks from '../tasks/taskService.js'
import { startTask } from '../agents.js'

/** Send a service error as JSON with its status code. */
function handle(fn) {
  return async (req, reply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  }
}

export default async function templateRoutes(app) {
  app.get('/api/templates', async () => templates.listTemplates())

  app.get('/api/templates/:id', handle(async (req, reply) => {
    const t = templates.getTemplate(req.params.id)
    return t || reply.code(404).send({ error: 'Not found' })
  }))

  app.post('/api/templates', handle(async (req) => templates.createTemplate(req.body)))

  app.put('/api/templates/:id', handle(async (req) => templates.updateTemplate(req.params.id, req.body)))

  // Tasks made from the template are kept
  app.delete('/api/templates/:id', handle(async (req) => {
    templates.deleteTemplate(req.params.id)
    return { ok: true }
  }))

  // Make a new task from the template and start it. Returns { task, run }.
  app.post('/api/templates/:id/run', handle(async (req, reply) => {
    const t = templates.getTemplate(req.params.id)
    if (!t) return reply.code(404).send({ error: 'Template not found' })
    const task = tasks.createTask(templates.specFromTemplate(t), { templateId: t.id })
    return startTask(task.id)
  }))
}
