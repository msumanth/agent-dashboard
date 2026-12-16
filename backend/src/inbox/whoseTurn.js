/**
 * Whose turn is it on a task? Decided from typed facts only, never from the
 * words of a report (docs/concepts/07). The order of RULES is the rule: the
 * first row whose test holds wins, and its name is recorded with the outcome.
 *
 * Facts:
 *   taskStatus     open | active | done | dropped
 *   running        a turn is running (or about to)
 *   lastTurn       how the latest turn ended: completed | failed | stopped | null
 *   report         the latest turn's report: { kind, answered } or null
 *                  kind: finished | needs_captain | check_back | stop;
 *                  answered: the human answered it (card answered or a message sent since)
 *   openCards      open cards about the task
 *   pendingSteers  the human's messages waiting for the agent to be idle
 *   startPolicy    on-request | when-ready (open tasks)
 *   gate           what the task waits on besides blockers ('captain' = held by the human) or null
 *   blockersOpen   blockers not done yet (open or active)
 *   deadWaits      blockers that were dropped: they will never be done
 *
 * Whose: captain (the human) | worker (the task's agent) | host (the app
 * must act: deliver queued messages) | nobody.
 */

export const WHOSE = ['captain', 'worker', 'host', 'nobody']

export const RULES = [
  { name: 'rule:closed',        whose: 'nobody',  test: f => f.taskStatus === 'done' || f.taskStatus === 'dropped' },
  { name: 'rule:held',          whose: 'captain', test: f => f.taskStatus === 'open' && !!f.gate },
  { name: 'rule:dead-wait',     whose: 'captain', test: f => f.taskStatus === 'open' && f.deadWaits > 0 },
  { name: 'rule:waiting-on-blockers', whose: 'nobody', test: f => f.taskStatus === 'open' && f.startPolicy === 'when-ready' && f.blockersOpen > 0 },
  { name: 'rule:ready-to-start', whose: 'host',  test: f => f.taskStatus === 'open' && f.startPolicy === 'when-ready' },
  { name: 'rule:not-started',   whose: 'captain', test: f => f.taskStatus === 'open' },
  { name: 'rule:worker-running', whose: 'worker', test: f => f.running },
  { name: 'rule:needs-captain', whose: 'captain', test: f => f.report?.kind === 'needs_captain' && !f.report.answered },
  // Delivered on its own only after a turn that completed; after a failed or
  // stopped turn queued messages wait for the human (Deliver, or another message)
  { name: 'rule:steer-queued',  whose: 'host',    test: f => f.pendingSteers > 0 && (f.lastTurn === 'completed' || f.lastTurn === null) },
  { name: 'rule:captain-card',  whose: 'captain', test: f => f.openCards > 0 },
  { name: 'rule:finished',      whose: 'captain', test: f => f.report?.kind === 'finished' },
  { name: 'rule:worker-stop',   whose: 'captain', test: f => f.report?.kind === 'stop' },
  { name: 'rule:check-back',    whose: 'nobody',  test: f => f.report?.kind === 'check_back' },
  { name: 'rule:turn-failed',   whose: 'captain', test: f => f.lastTurn === 'failed' },
  { name: 'rule:stopped',       whose: 'captain', test: f => f.lastTurn === 'stopped' },
  { name: 'rule:no-report',     whose: 'captain', test: () => true },
]

const DEFAULTS = {
  taskStatus: 'active', running: false, lastTurn: null, report: null, openCards: 0, pendingSteers: 0,
  startPolicy: 'on-request', gate: null, blockersOpen: 0, deadWaits: 0
}

/** Returns { whose, rule }. */
export function whoseTurn(facts) {
  const f = { ...DEFAULTS, ...facts }
  const row = RULES.find(r => r.test(f))
  return { whose: row.whose, rule: row.name }
}
