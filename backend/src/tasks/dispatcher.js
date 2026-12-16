import * as tasks from './taskService.js'
import { startTask, isStarting, getActiveRuns, onTurn } from '../agents.js'
import { limit } from '../limits.js'

/**
 * The dispatcher is the ready query plus a tick (docs/concepts/05): no queue
 * of its own. Each tick starts the tasks readyTasks() returns, oldest first,
 * while running agents stay under the maxRunningAgents limit (limits.js).
 *
 * Ticks run after any change to tasks, links or gates, when a turn ends (a
 * slot frees), at boot, and on a timer as a safety net. Ticks never overlap:
 * a request during a tick runs one more pass after it. A task is started at
 * most once: startTask claims it before anything awaits.
 */

export const READY_RULE = 'rule:ready'
const READY_WHY = 'start policy when-ready, no gate, every blocker done'

let current = null
let again = false
let timer = null
let enabled = true

// Others that run on the same tick (the idle ladder): fn(reason), awaited in order
const tickHooks = []
export function onTick(fn) {
  tickHooks.push(fn)
}

/** Turn automatic starts off or on (tests that examine the ready query alone). */
export function setEnabled(on) {
  enabled = !!on
}

/** Run the ready query soon. Resolves with the ids of the tasks it started. */
export function requestTick(reason = 'event') {
  if (!enabled) return Promise.resolve([])
  if (current) {
    again = true
    return current
  }
  current = new Promise(resolve => setImmediate(async () => {
    const started = []
    try {
      do {
        again = false
        started.push(...await tickOnce(reason))
        reason = 'follow-up'
      } while (again)
    } catch (err) {
      console.error(`dispatcher tick failed: ${err.message}`)
    } finally {
      current = null
      resolve(started)
    }
  }))
  return current
}

/** Wait for the tick in progress, if any (tests). */
export function settled() {
  return current || Promise.resolve([])
}

async function tickOnce(reason) {
  const started = []
  for (const fn of tickHooks) {
    try { await fn(reason) } catch (err) { console.error(`tick hook failed: ${err.message}`) }
  }
  for (const task of tasks.readyTasks()) {
    if (getActiveRuns().length >= limit('maxRunningAgents')) break
    // Nothing awaits between this check and startTask's claim
    if (isStarting(task.id) || tasks.getTaskRow(task.id)?.status !== 'open') continue
    tasks.recordEvent(task.id, 'host', 'auto_started', { rule: READY_RULE, why: READY_WHY, trigger: reason })
    try {
      await startTask(task.id, { actor: 'host' })
      started.push(task.id)
    } catch (err) {
      tasks.recordEvent(task.id, 'host', 'auto_start_failed', { reason: err.message })
    }
  }
  return started
}

/** The timer safety net (started by index.js; tests drive ticks directly). */
export function startTicker() {
  stopTicker()
  timer = setInterval(() => requestTick('timer'), limit('readyTickMs'))
  timer.unref?.()
}

export function stopTicker() {
  if (timer) clearInterval(timer)
  timer = null
}

// Changes that can make a task ready, and turns ending (a slot frees)
tasks.onChange(({ type }) => { requestTick(type) })
onTurn(({ phase }) => { if (phase === 'idle') requestTick('turn ended') })
