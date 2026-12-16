import * as orch from '../orchestrator/orchestrator.js'

function handle(fn) {
  return async (req, reply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  }
}

export default async function orchestratorRoutes(app) {
  // On/off, model, whether a turn is running, queued messages and the feed
  app.get('/api/orchestrator', async () => orch.status())

  // { enabled: true|false }
  app.post('/api/orchestrator/settings', handle(async (req) => {
    if (typeof req.body?.enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { statusCode: 400 })
    return orch.setEnabled(req.body.enabled)
  }))

  // The captain writes to the first mate: { text, key }
  app.post('/api/orchestrator/messages', handle(async (req) => orch.postMessage(req.body?.text, { key: req.body?.key })))

  // Forget the conversation; the next message starts a new session
  app.post('/api/orchestrator/reset', handle(async () => orch.resetConversation()))

  // The orchestrator's MCP server calls its tools here (needs X-Taskboard-Orchestrator-Token)
  app.post('/api/orchestrator/tool', handle(async (req) => {
    if (!orch.checkToken(req.headers['x-taskboard-orchestrator-token'])) {
      throw Object.assign(new Error('bad orchestrator token'), { statusCode: 403 })
    }
    return orch.runTool(req.body?.name, req.body?.arguments)
  }))
}
