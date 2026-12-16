import * as cards from '../cards/cardService.js'
import { answer, raiseMergeCard, raiseDiscardCard } from '../cards/settle.js'

function handle(fn) {
  return async (req, reply) => {
    try {
      return await fn(req, reply)
    } catch (err) {
      return reply.code(err.statusCode || 500).send({ error: err.message })
    }
  }
}

export default async function cardRoutes(app) {
  // ?status=open,answered  ?task_id=...  ?limit=50 — open cards first, then newest
  app.get('/api/cards', async (req) => {
    const statuses = req.query.status ? String(req.query.status).split(',').filter(Boolean) : undefined
    const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 500)
    return cards.listCards({ statuses, taskId: req.query.task_id, limit })
  })

  app.get('/api/cards/:id', handle(async (req, reply) => {
    const card = cards.getCard(req.params.id)
    return card || reply.code(404).send({ error: 'Not found' })
  }))

  // The human's click on a host-drawn action: { action: "<action id>" }.
  // Closes the card and runs the action's effect. Returns { card, outcome }.
  app.post('/api/cards/:id/answer', handle(async (req) => {
    const actionId = req.body?.action
    if (typeof actionId !== 'string' || !actionId) {
      throw Object.assign(new Error('action is required'), { statusCode: 400 })
    }
    return answer(req.params.id, actionId)
  }))

  // Put a card away without choosing anything
  app.post('/api/cards/:id/dismiss', handle(async (req) => cards.dismissCard(req.params.id)))

  // Ask on a card whether to merge / discard a task's branch
  app.post('/api/tasks/:id/cards/merge', handle(async (req) => raiseMergeCard(req.params.id)))
  app.post('/api/tasks/:id/cards/discard', handle(async (req) => raiseDiscardCard(req.params.id)))
}
