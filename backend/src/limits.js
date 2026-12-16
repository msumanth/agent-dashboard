/**
 * The limits ledger: every cap the host enforces is a named physical limit
 * with the reason it exists and the variable that changes it. Nothing else
 * in the code caps or throttles work.
 */

function fromEnv(name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export const LIMITS = {
  maxRunningAgents: {
    env: 'TASKBOARD_MAX_AGENTS',
    default: 8,
    reason: 'Each running agent is a claude process plus a git worktree on this machine, and they share one ' +
      'API account. Past a handful at once the CPU, memory and rate limits slow every agent down. ' +
      'Only automatic starts wait for a free slot; a start you ask for is never held.'
  },
  readyTickMs: {
    env: 'TASKBOARD_TICK_MS',
    default: 5000,
    reason: 'How often the host re-runs the ready query as a safety net. Changes (a task closing, a link, ' +
      'a gate, a turn ending) already run it at once, so this only bounds how long a missed event can delay a start.'
  }
}

/** The current value of a limit. */
export function limit(name) {
  const l = LIMITS[name]
  return fromEnv(l.env, l.default)
}

/** The ledger with current values, for the API and the UI. */
export function ledger() {
  return Object.fromEntries(Object.entries(LIMITS).map(([name, l]) => [name, { ...l, value: limit(name) }]))
}
