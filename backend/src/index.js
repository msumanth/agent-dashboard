import { getDb } from './db.js'
import { buildApp, DEFAULT_API_PORT } from './app.js'
import { createWsServer, DEFAULT_WS_PORT } from './ws.js'
import { sweepStaleWorktrees, reconcileAfterRestart } from './agents.js'
import { returnUnacked } from './inbox/inboxService.js'
import { setReportApiBase } from './mcp/config.js'
import { requestTick, startTicker } from './tasks/dispatcher.js'

const PORT = Number(process.env.PORT) || DEFAULT_API_PORT
const WS_PORT = Number(process.env.WS_PORT) || DEFAULT_WS_PORT

// Initialize DB on startup, then fail any runs a previous process left behind
getDb()
const stale = reconcileAfterRestart()
if (stale.length) console.log(`Marked ${stale.length} stale run(s) as failed`)
// Messages handed to a turn that never finished go back to pending
const returned = returnUnacked()
if (returned) console.log(`Returned ${returned} undelivered message(s) to their queue`)
const swept = await sweepStaleWorktrees()
if (swept.length) console.log(`Removed ${swept.length} unused worktree(s)`)

const app = await buildApp({ port: PORT })
await createWsServer({ port: WS_PORT })

await app.listen({ port: PORT, host: '127.0.0.1' })
// Agents' report tool posts back to this address
setReportApiBase(`http://127.0.0.1:${PORT}`)
// Start tasks that became ready while the backend was down, then keep checking
const autoStarted = await requestTick('boot')
if (autoStarted.length) console.log(`Started ${autoStarted.length} ready task(s)`)
startTicker()
console.log(`API  → http://127.0.0.1:${PORT}`)
console.log(`WS   → ws://127.0.0.1:${WS_PORT}`)
