import { getDb } from './db.js'
import { buildApp, DEFAULT_API_PORT } from './app.js'
import { createWsServer, DEFAULT_WS_PORT } from './ws.js'
import { sweepStaleWorktrees, reconcileAfterRestart } from './agents.js'
import { returnUnacked } from './inbox/inboxService.js'
import { setReportApiBase } from './mcp/config.js'
import { requestTick, startTicker } from './tasks/dispatcher.js'
import { deliver as deliverToOrchestrator, isEnabled as orchestratorOn } from './orchestrator/orchestrator.js'

const PORT = Number(process.env.PORT) || DEFAULT_API_PORT
const WS_PORT = Number(process.env.WS_PORT) || DEFAULT_WS_PORT

// Initialize DB on startup, then settle runs a previous process left behind
getDb()
// (interrupted runs that can resume are resumed by the idle ladder on the first tick)
const stale = reconcileAfterRestart()
const resumable = stale.filter(r => r.status === 'interrupted').length
if (stale.length) console.log(`Runs cut off by the restart: ${resumable} to resume, ${stale.length - resumable} marked failed`)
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
// Messages to the first mate that a restart cut off go out again (it resumes its session)
if (orchestratorOn()) deliverToOrchestrator().catch(err => console.error(`first mate: ${err.message}`))
console.log(`API  → http://127.0.0.1:${PORT}`)
console.log(`WS   → ws://127.0.0.1:${WS_PORT}`)
