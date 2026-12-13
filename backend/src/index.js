import { getDb, reconcileStaleRuns } from './db.js'
import { buildApp, DEFAULT_API_PORT } from './app.js'
import { createWsServer, DEFAULT_WS_PORT } from './ws.js'

const PORT = Number(process.env.PORT) || DEFAULT_API_PORT
const WS_PORT = Number(process.env.WS_PORT) || DEFAULT_WS_PORT

// Initialize DB on startup, then fail any runs a previous process left behind
getDb()
const stale = reconcileStaleRuns()
if (stale.length) console.log(`Marked ${stale.length} stale run(s) as failed`)

const app = await buildApp({ port: PORT })
await createWsServer({ port: WS_PORT })

await app.listen({ port: PORT, host: '127.0.0.1' })
console.log(`API  → http://127.0.0.1:${PORT}`)
console.log(`WS   → ws://127.0.0.1:${WS_PORT}`)
