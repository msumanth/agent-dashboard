import { WebSocketServer } from 'ws'
import { subscribeToRun, unsubscribeFromRun, getActiveRuns, addClient, removeClient } from './agents.js'
import { isAllowedHost, isAllowedOrigin, uiOrigins } from './security.js'

export const DEFAULT_WS_PORT = 3002

/**
 * Start the WebSocket server on loopback only. Upgrades are refused unless the
 * Host header names loopback on this port and the Origin is the UI's.
 * Resolves once listening; pass port 0 to pick a free port (tests).
 */
export function createWsServer({ port = DEFAULT_WS_PORT, host = '127.0.0.1', origins = uiOrigins() } = {}) {
  const wss = new WebSocketServer({
    port,
    host,
    verifyClient: (info, cb) => {
      const actualPort = wss.address().port
      if (!isAllowedHost(info.req.headers.host, actualPort)) return cb(false, 403, 'Host not allowed')
      if (!isAllowedOrigin(info.origin, origins)) return cb(false, 403, 'Origin not allowed')
      cb(true)
    }
  })

  wss.on('connection', (ws) => {
    const watched = new Set()
    addClient(ws)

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
      removeClient(ws)
      for (const runId of watched) {
        unsubscribeFromRun(runId, ws)
      }
    })

    // Send currently active runs on connect
    ws.send(JSON.stringify({ type: 'active_runs', runs: getActiveRuns() }))
  })

  return new Promise((resolve, reject) => {
    wss.once('listening', () => resolve(wss))
    wss.once('error', reject)
  })
}
