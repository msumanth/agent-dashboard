import { WebSocketServer } from 'ws'
import { getDb, reconcileStaleRuns } from './db.js'
import { buildApp } from './app.js'
import { subscribeToRun, unsubscribeFromRun, getActiveRuns } from './agents.js'

const PORT = process.env.PORT || 3001

// Initialize DB on startup, then fail any runs a previous process left behind
getDb()
const stale = reconcileStaleRuns()
if (stale.length) console.log(`Marked ${stale.length} stale run(s) as failed`)

const app = await buildApp()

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
