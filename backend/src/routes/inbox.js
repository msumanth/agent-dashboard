import * as inbox from '../inbox/inboxService.js'
import { handleReport, steer, deliverPending } from '../inbox/reports.js'
import { latestRun } from '../inbox/turnFacts.js'

function handle(fn) {
  return async (req, reply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  }
}

const bad = message => Object.assign(new Error(message), { statusCode: 400 })

export default async function inboxRoutes(app) {
  // The captain's lane (reports), newest first. ?unacked=1 ?task_id= ?limit=
  app.get('/api/inbox', async (req) => {
    const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500)
    return {
      items: inbox.list({ taskId: req.query.task_id, unacked: req.query.unacked === '1', limit }),
      unacked: inbox.countUnacked()
    }
  })

  // Mark captain-lane rows read: { seqs: [..] } or { all: true }
  app.post('/api/inbox/ack', handle(async (req) => {
    let seqs = req.body?.seqs
    if (req.body?.all) seqs = inbox.list({ unacked: true, limit: 500 }).map(r => r.seq)
    if (!Array.isArray(seqs) || seqs.some(s => !Number.isInteger(s))) throw bad('seqs must be an array of integers')
    return { acked: inbox.ack(seqs), unacked: inbox.countUnacked() }
  }))

  // The worker's report tool (the app's MCP server) posts here with the run's token
  app.post('/api/runs/:runId/report', handle(async (req) =>
    handleReport(req.params.runId, req.headers['x-taskboard-report-token'], req.body || {})))

  // A message from the human to the task's agent: { text, key? }.
  // Delivered now if the agent is idle, else when its turn ends.
  app.post('/api/tasks/:id/messages', handle(async (req) =>
    steer(req.params.id, req.body?.text, { key: typeof req.body?.key === 'string' ? req.body.key : undefined })))

  // Messages waiting for the agent (e.g. after a failed turn): deliver now if it is idle
  app.post('/api/tasks/:id/messages/deliver', handle(async (req) => deliverPending(req.params.id)))

  app.get('/api/tasks/:id/messages', handle(async (req) => {
    const run = latestRun(req.params.id)
    return run ? inbox.list({ lane: inbox.workerLane(run.id), limit: 200 }) : []
  }))
}
