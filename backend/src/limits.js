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
  idleNudgeMs: {
    env: 'TASKBOARD_IDLE_NUDGE_MS',
    default: 10 * 60_000,
    reason: 'How long an idle agent may owe a move (it ended a turn without reporting, said it would check back, ' +
      'or was cut off) before the host nudges it with one short message. Shorter wastes turns on agents ' +
      'that were about to be answered; a run cut off by a restart is resumed at once.'
  },
  stallCardMs: {
    env: 'TASKBOARD_STALL_CARD_MS',
    default: 15 * 60_000,
    reason: 'How long after a nudge, with still no sign of progress, before one stall card asks you what to do. ' +
      'The card is raised once per stall; you are never asked twice about the same one.'
  },
  readyTickMs: {
    env: 'TASKBOARD_TICK_MS',
    default: 5000,
    reason: 'How often the shared tick runs as a safety net: the ready query, then the idle ladder. Changes ' +
      '(a task closing, a link, a gate, a turn ending) already run it at once, so this bounds how late a missed ' +
      'event can make a start, and how far past its limit a nudge or stall card can come.'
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
