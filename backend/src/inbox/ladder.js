import { getDb } from '../db.js'
import * as tasks from '../tasks/taskService.js'
import * as cards from '../cards/cardService.js'
import * as inbox from './inboxService.js'
import { onTurn, isRunActive, stopRun, retryTask } from '../agents.js'
import { registerEffect } from '../cards/settle.js'
import { onTick } from '../tasks/dispatcher.js'
import { whoseTurnFor, latestRun } from './turnFacts.js'
import { deliverPending, steer, noteWhoseTurn } from './reports.js'
import { limit } from '../limits.js'

/**
 * The idle ladder (docs/concepts/07, part 3). On every tick, and at boot,
 * it asks of each active task whose agent is idle: whose turn is it? When the
 * whose-turn rule says the worker owes a move (it ended a turn without
 * reporting, said it would check back, or was cut off by a restart) and
 * nothing has happened for longer than a limit in limits.js, it climbs:
 *
 *   rung 1  nudge: one short host message to the agent, delivered through its
 *           inbox lane as the next turn of the same session
 *   rung 2  wake the orchestrator with the stall's facts, when it is on
 *           (orchestrator/orchestrator.js); when it is off this rung is skipped
 *   rung 3  one stall card to the human: Nudge again / Stop nudging / Drop
 *
 * It never acts on the captain's turn (a card is up, a question waits, the
 * last turn failed or was stopped). The trigger is only the absence of a
 * witness of progress; it never reads what the agent said. Any real activity
 * (a turn the ladder did not start, a report) starts the episode over.
 *
 * Also here: a failed turn raises an attention card (Retry / Continue / Drop)
 * instead of leaving the task quietly failed.
 *
 * Ladder state lives on the run: idle_since_ms, ladder_rung, ladder_at_ms,
 * ladder_count. Each climb is a timeline event naming its rung and rule.
 */

export const RUNG = { none: 0, nudged: 1, woken: 2, card: 3 }

// The orchestrator to wake at rung 2: { enabled(): boolean, wake(facts) }. While it
// is missing or off, the ladder goes from the nudge straight to the card.
let orchestrator = null
export function setOrchestratorWake(target) {
  orchestrator = target
}

const NUDGES = {
  'rule:no-report': 'Your last turn ended without a call to the report tool, so nobody knows where this task stands. ' +
    'Call report now (finished, needs_captain, check_back or stop) with a short summary.',
  'rule:check-back': 'You said you would check back. Check now, carry on if you can, and call report before you end this turn.',
  'rule:turn-interrupted': 'The taskboard restarted while you were working, which cut your last turn off. ' +
    'Pick up where you left off, and call report before you end this turn.'
}
const NUDGE_DEFAULT = 'Nothing has happened on this task for a while. Carry on if you can, and call report with where it stands.'

const WHY = {
  'rule:no-report': 'ended its turn without reporting',
  'rule:check-back': 'said it would check back',
  'rule:turn-interrupted': 'was cut off by a restart'
}

const RECOVER = mode => ({ kind: 'recover', mode })

const db = () => getDb()
const runRow = runId => db().prepare('SELECT * FROM runs WHERE id = ?').get(runId)
const minutes = ms => ms < 90_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`

/** Real activity on a run: the episode starts over. */
export function resetLadder(runId, because) {
  const run = runRow(runId)
  if (!run || !run.ladder_rung) return
  db().prepare('UPDATE runs SET ladder_rung = 0, ladder_at_ms = NULL WHERE id = ?').run(runId)
  tasks.recordEvent(run.task_id, 'host', 'ladder_reset', { from_rung: run.ladder_rung, because })
}

// Tasks being climbed right now, so overlapping calls never climb one twice
const climbing = new Set()

/**
 * Walk every active task once. Returns [{ taskId, action, rule }] for what it
 * did. `now` is injectable for tests.
 */
export async function reconcile({ now = Date.now() } = {}) {
  const ids = db().prepare(`SELECT id FROM tasks WHERE status = 'active'`).all().map(r => r.id)
  const done = []
  for (const taskId of ids) {
    if (climbing.has(taskId)) continue
    climbing.add(taskId)
    try {
      const step = await reconcileTask(taskId, now)
      if (step) done.push({ taskId, ...step })
    } catch (err) {
      console.error(`idle ladder failed on ${taskId}: ${err.message}`)
    } finally {
      climbing.delete(taskId)
    }
  }
  return done
}

async function reconcileTask(taskId, now) {
  const task = tasks.getTaskRow(taskId)
  const run = latestRun(taskId)
  if (!task || task.status !== 'active' || !run) return null
  // Something is moving
  if (isRunActive(run.id) || run.status === 'running' || run.status === 'pending') return null

  const { whose, rule } = whoseTurnFor(task, run)
  // The host's own move: messages that should have gone out
  if (whose === 'host' && rule === 'rule:steer-queued') {
    const r = await deliverPending(taskId)
    return r.delivered ? { action: 'delivered', rule } : null
  }
  // The captain's turn, or nobody's: no timer runs
  if (whose !== 'worker' || run.idle_since_ms == null) return null

  const rung = run.ladder_rung || RUNG.none
  if (rung >= RUNG.card) return null // asked once; waits for activity or the card's answer
  const since = Math.max(run.idle_since_ms, run.ladder_at_ms || 0)
  const wait = rung === RUNG.none
    ? (rule === 'rule:turn-interrupted' ? 0 : limit('idleNudgeMs'))
    : limit('stallCardMs')
  if (now - since < wait) return null

  if (rung === RUNG.none && canContinue(run)) return nudge(task, run, rule, now)
  if (rung < RUNG.woken && orchestrator?.enabled()) {
    db().prepare('UPDATE runs SET ladder_rung = ?, ladder_at_ms = ? WHERE id = ?').run(RUNG.woken, now, run.id)
    tasks.recordEvent(taskId, 'host', 'ladder_climbed', { rung: RUNG.woken, rule: 'ladder:wake', because: rule })
    await orchestrator.wake({
      taskId, runId: run.id, rule, why: WHY[rule] || 'owes the next move',
      idleMs: now - run.idle_since_ms, count: run.ladder_count || 0
    })
    return { action: 'woke', rule }
  }
  return raiseStall(task, run, rule, now)
}

const canContinue = run => !!run.claude_session_id && !run.branch_deleted_at

async function nudge(task, run, rule, now, { actor = 'host' } = {}) {
  const count = (run.ladder_count || 0) + 1
  db().prepare('UPDATE runs SET ladder_rung = ?, ladder_at_ms = ?, ladder_count = ? WHERE id = ?')
    .run(RUNG.nudged, now, count, run.id)
  tasks.recordEvent(task.id, actor, 'ladder_climbed', {
    rung: RUNG.nudged, rule: 'ladder:nudge', because: rule, idle_ms: now - run.idle_since_ms, count
  })
  inbox.enqueue({
    lane: inbox.workerLane(run.id), key: `nudge:${run.id}:${count}`, taskId: task.id, runId: run.id,
    kind: 'nudge', sender: 'host', body: { text: NUDGES[rule] || NUDGE_DEFAULT }
  })
  const r = await deliverPending(task.id)
  return { action: 'nudged', rule, delivered: r.delivered }
}

function raiseStall(task, run, rule, now) {
  db().prepare('UPDATE runs SET ladder_rung = ?, ladder_at_ms = ? WHERE id = ?').run(RUNG.card, now, run.id)
  const resumable = canContinue(run)
  const nudged = run.ladder_count || 0
  cards.raiseCard({
    taskId: task.id,
    key: `stall:${run.id}:${nudged}`,
    kind: 'attention',
    title: `${task.title} has stalled`,
    body_md: [
      `The agent ${WHY[rule] || 'owes the next move'}, and nothing has happened for ${minutes(now - run.idle_since_ms)}.`,
      resumable ? `A nudge brought no sign of progress (${nudged === 1 ? 'one nudge' : `${nudged} nudges`} on this run in all).`
        : 'It cannot be nudged: its session or branch is gone.',
      resumable ? '**Nudge again** sends it one more short message.' : '**Retry** starts the task again as a new task on a fresh branch.',
      '**Stop nudging** leaves it idle; nothing more happens until you or the agent act.',
      '**Drop task** closes it as dropped. Its branch is kept until you clean it up.'
    ].join('\n\n'),
    actions: [
      resumable
        ? { id: 'nudge', label: 'Nudge again', default: true, effect: RECOVER('nudge') }
        : { id: 'retry', label: 'Retry', default: true, effect: RECOVER('retry') },
      { id: 'park', label: 'Stop nudging', effect: RECOVER('park') },
      { id: 'drop', label: 'Drop task', effect: RECOVER('drop') }
    ]
  })
  tasks.recordEvent(task.id, 'host', 'ladder_climbed', { rung: RUNG.card, rule: 'ladder:stall-card', because: rule, count: nudged })
  noteWhoseTurn(task.id)
  return { action: 'stall-card', rule }
}

/** The attention card for a turn that failed. */
function raiseFailedCard(taskId, runId, turn) {
  const task = tasks.getTaskRow(taskId)
  const run = runRow(runId)
  if (!task || task.status !== 'active' || !run) return
  const errors = db().prepare(`SELECT content FROM log_entries WHERE run_id = ? AND type IN ('error', 'tool_error')
                               ORDER BY id DESC LIMIT 3`).all(runId).map(r => r.content).reverse()
  const resumable = canContinue(run)
  const quote = text => '> ' + String(text).slice(0, 400).split('\n').join('\n> ')
  cards.raiseCard({
    taskId,
    key: `failed:${runId}:${turn}`,
    kind: 'attention',
    title: `${task.title}: the agent's turn failed`,
    body_md: [
      `Turn ${turn} ended with an error.`,
      ...errors.map(quote),
      '**Retry** starts the task again as a new task on a fresh branch.',
      resumable ? '**Continue** tells this agent its turn failed and lets it carry on in the same session.' : null,
      '**Drop task** closes it as dropped. Its branch is kept until you clean it up.'
    ].filter(l => l !== null).join('\n\n'),
    actions: [
      { id: 'retry', label: 'Retry', default: true, effect: RECOVER('retry') },
      ...(resumable ? [{ id: 'continue', label: 'Continue', effect: RECOVER('continue') }] : []),
      { id: 'drop', label: 'Drop task', effect: RECOVER('drop') }
    ]
  })
}

// --- card effects ---

registerEffect('recover', async (card, effect) => {
  const taskId = card.task_id
  const task = taskId && tasks.getTaskRow(taskId)
  if (!task) return { ok: false, effect: effect.mode, reason: 'task not found' }
  const run = latestRun(taskId)
  switch (effect.mode) {
    case 'nudge': {
      if (!run || !canContinue(run)) return { ok: false, effect: 'nudge', reason: 'the agent cannot continue' }
      db().prepare('UPDATE runs SET ladder_rung = 0 WHERE id = ?').run(run.id)
      const { rule } = whoseTurnFor(task, runRow(run.id))
      const r = await nudge(task, runRow(run.id), rule, Date.now(), { actor: 'user' })
      return { ok: true, effect: 'nudge', delivered: r.delivered }
    }
    case 'park':
      // The rung stays at the card, so nothing climbs until real activity
      tasks.recordEvent(taskId, 'user', 'ladder_parked', { run_id: run?.id })
      return { ok: true, effect: 'park' }
    case 'drop':
      if (task.status !== 'active' && task.status !== 'open') return { ok: false, effect: 'drop', reason: `task is ${task.status}` }
      if (run && isRunActive(run.id)) stopRun(run.id)
      tasks.closeTask(taskId, 'dropped', { reason: card.key?.startsWith('failed:') ? 'turn failed' : 'stalled' })
      return { ok: true, effect: 'drop' }
    case 'retry': {
      const { task: next } = await retryTask(taskId)
      return { ok: true, effect: 'retry', task_id: next.id }
    }
    case 'continue': {
      const r = await steer(taskId,
        'Your last turn ended with an error. Look at what went wrong, carry on from where you stopped, and call report before you end this turn.',
        { key: `continue:${card.id}`, sender: 'user' })
      return { ok: true, effect: 'continue', delivered: r.delivered }
    }
    default:
      return { ok: false, effect: effect.mode, reason: 'unknown recover mode' }
  }
})

// --- wiring ---

onTurn(async ({ phase, taskId, runId, turn, status }) => {
  if (phase === 'start') {
    db().prepare('UPDATE runs SET idle_since_ms = NULL WHERE id = ?').run(runId)
    cards.dismissOpenForTask(taskId, { reason: 'a new turn started', keyPrefix: 'stall:' })
    cards.dismissOpenForTask(taskId, { reason: 'a new turn started', keyPrefix: 'failed:' })
    // The ladder's own nudge turn keeps the episode; any other turn is activity
    const carried = db().prepare(`SELECT kind FROM inbox WHERE lane = ? AND delivery_ref = ?`)
      .all(inbox.workerLane(runId), `turn:${turn}`)
    const nudgeOnly = carried.length > 0 && carried.every(r => r.kind === 'nudge')
    if (!nudgeOnly) resetLadder(runId, 'a new turn started')
  } else if (phase === 'idle') {
    // Only if no new turn began meanwhile (queued messages go out at once)
    db().prepare(`UPDATE runs SET idle_since_ms = ? WHERE id = ? AND status NOT IN ('running', 'pending')`)
      .run(Date.now(), runId)
    if (status === 'failed') raiseFailedCard(taskId, runId, turn)
  }
})

onTick(async () => { await reconcile() })
