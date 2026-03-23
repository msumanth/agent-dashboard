import Fastify from 'fastify'
import { WebSocketServer } from 'ws'
import { createServer } from 'http'
import { getDb } from './db.js'
import taskRoutes from './routes/tasks.js'
import { subscribeToRun, unsubscribeFromRun, getActiveRuns } from './agents.js'

const PORT = process.env.PORT || 3001

const app = Fastify({ logger: { level: 'warn' } })

// CORS for local dev
app.addHook('onRequest', (req, reply, done) => {
  reply.header('Access-Control-Allow-Origin', 'http://localhost:5173')
  reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
  reply.header('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') {
    reply.code(204).send()
    return
  }
  done()
})

app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  try { done(null, JSON.parse(body)) } catch (e) { done(e) }
})

await app.register(taskRoutes)

// Initialize DB on startup
getDb()

// HTTP server shared with WebSocket
const server = createServer(app.server ? undefined : (req, res) => app.routing(req, res))

const wss = new WebSocketServer({ port: 3002 })

wss.on('connection', (ws) => {
  const watched = new Set()

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString())

      if (msg.type === 'subscribe' && msg.runId) {
        watched.add(msg.runId)
        subscribeToRun(msg.runId, ws)
        ws.send(JSON.stringify({ type: 'subscribed', runId: msg.runId }))
      }

      if (msg.type === 'unsubscribe' && msg.runId) {
        watched.delete(msg.runId)
        unsubscribeFromRun(msg.runId, ws)
      }

      if (msg.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }))
      }
    } catch {}
  })

  ws.on('close', () => {
    for (const runId of watched) {
      unsubscribeFromRun(runId, ws)
    }
  })

  // Send currently active runs on connect
  ws.send(JSON.stringify({ type: 'active_runs', runs: getActiveRuns() }))
})

await app.listen({ port: PORT, host: '127.0.0.1' })
console.log(`API  → http://127.0.0.1:${PORT}`)
console.log(`WS   → ws://127.0.0.1:3002`)
