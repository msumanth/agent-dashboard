import { timingSafeEqual } from 'crypto'
import { getDb } from '../db.js'
import * as inbox from './inboxService.js'
import * as cards from '../cards/cardService.js'
import * as tasks from '../tasks/taskService.js'
import { whoseTurnFor, latestRun } from './turnFacts.js'
import { onTurn, continueRun, isRunActive, notifyClients } from '../agents.js'
import { REPORT_KINDS } from '../mcp/config.js'
import { resetLadder } from './ladder.js'

/**
 * Worker reports in, the human's messages out, and whose turn it is.
 *
 * - A report (from the report tool) lands in the captain lane and on the
 *   timeline; needs_captain raises a card with the worker's summary.
 * - A message the human writes to a task goes into its worker lane and is
 *   delivered when the agent is idle, as the next turn of the same session;
 *   messages written during a turn wait for it to end.
 * - Whose turn is decided by whoseTurn() from typed facts and recorded on the
 *   timeline whenever it changes.
 */

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })
const MAX_SUMMARY = 4000
const MAX_STEER = 20_000

function announce(taskId) {
  notifyClients({ type: 'inbox_update', taskId })
}

/** Record whose turn it is now on the task's timeline, if it changed. Returns { whose, rule }. */
export function noteWhoseTurn(taskId) {
  const task = tasks.getTaskRow(taskId)
  if (!task) return null
  const { whose, rule } = whoseTurnFor(task)
  const last = getDb().prepare(`SELECT payload_json FROM task_events WHERE task_id = ? AND type = 'whose_turn'
                                ORDER BY seq DESC LIMIT 1`).get(taskId)
  const prev = last ? JSON.parse(last.payload_json) : null
  if (!prev || prev.whose !== whose || prev.rule !== rule) {
    tasks.recordEvent(taskId, 'host', 'whose_turn', { whose, rule })
  }
  return { whose, rule }
}

function tokenMatches(expected, given) {
  if (!expected || typeof given !== 'string') return false
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}

function firstLine(text, max = 120) {
  const line = String(text).split('\n').find(l => l.trim()) || ''
  return line.length > max ? line.slice(0, max - 1) + '…' : line
}

/**
 * A worker's report, from the report tool. body: { kind, summary, options?, key }.
 * Idempotent on key. Returns { seq, created, whose_turn }.
 */
export function handleReport(runId, token, body = {}) {
  const db = getDb()
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId)
  if (!run) throw fail(404, 'Run not found')
  if (!tokenMatches(run.report_token, token)) throw fail(403, 'Bad report token')

  const { kind, summary, options, key } = body
  if (!REPORT_KINDS.includes(kind)) throw fail(400, `kind must be one of ${REPORT_KINDS.join(', ')}`)
  if (typeof summary !== 'string' || !summary.trim()) throw fail(400, 'summary is required')
  if (summary.length > MAX_SUMMARY) throw fail(400, `summary is longer than ${MAX_SUMMARY} characters`)
  let opts = null
  if (options !== undefined && options !== null) {
    if (!Array.isArray(options) || options.length < 2 || options.length > 3 ||
        options.some(o => typeof o !== 'string' || !o.trim() || o.length > 80)) {
      throw fail(400, 'options must be 2 or 3 short strings')
    }
    if (kind !== 'needs_captain') throw fail(400, 'options go with needs_captain only')
    opts = options.map(o => o.trim())
  }

  const { row, created } = inbox.enqueue({
    lane: inbox.CAPTAIN,
    key: `report:${typeof key === 'string' && key ? key : `${runId}:${run.turns}:${kind}:${summary}`}`,
    taskId: run.task_id, runId, turn: run.turns,
    kind: 'report', sender: 'worker',
    body: { kind, summary: summary.trim(), options: opts }
  })
  if (created) {
    tasks.recordEvent(run.task_id, 'worker', 'reported', { kind, summary: firstLine(summary, 300), seq: row.seq })
    // A report is progress: the idle ladder starts over
    resetLadder(run.id, 'reported')
    if (kind === 'needs_captain') raiseAskCard(run, row)
    noteWhoseTurn(run.task_id)
    announce(run.task_id)
  }
  return { seq: row.seq, created, note: kind === 'needs_captain' ? 'The captain has been asked; end your turn now.' : '' }
}

/** needs_captain: the question goes on a card. Options make it a decision whose click goes back to the worker. */
function raiseAskCard(run, row) {
  const { summary, options } = row.body
  const base = { taskId: run.task_id, key: `ask:${row.seq}`, author: 'worker' }
  if (options) {
    return cards.raiseCard({
      ...base, kind: 'decision',
      title: `The agent asks: ${firstLine(summary)}`,
      body_md: `${summary}\n\nYour choice is sent to the agent as its next message.`,
      actions: options.map((label, i) => ({ id: `option-${i + 1}`, label, ...(i === 0 ? { default: true } : {}) }))
    })
  }
  return cards.raiseCard({
    ...base, kind: 'note',
    title: `The agent asks: ${firstLine(summary)}`,
    body_md: `${summary}\n\nAnswer with a message to the task; it is delivered when the agent is idle.`
  })
}

// --- steering: the human's messages to a task's agent ---

const delivering = new Set()

/**
 * Queue a message for the task's agent. Delivered now if the agent is idle,
 * else when its turn ends. Idempotent on key. Returns { seq, created, delivered, queued }.
 */
export async function steer(taskId, text, { key, sender = 'user', kind = 'steer' } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw fail(400, 'text is required')
  if (text.length > MAX_STEER) throw fail(400, `text is longer than ${MAX_STEER} characters`)
  const task = tasks.getTaskRow(taskId)
  if (!task) throw fail(404, 'Task not found')
  if (task.status !== 'active') throw fail(409, `Task is ${task.status}; only an active task takes messages`)
  const run = latestRun(taskId)
  if (!run) throw fail(409, 'Task has no agent yet')
  if (run.branch_deleted_at) throw fail(409, 'The task\'s branch was cleaned up; its agent cannot go on')
  if (!run.claude_session_id && !isRunActive(run.id)) throw fail(409, 'The agent has no session to continue')

  const { row, created } = inbox.enqueue({
    lane: inbox.workerLane(run.id),
    key: `steer:${key || `${Date.now()}:${Math.random()}`}`,
    taskId, runId: run.id, kind, sender, body: { text: text.trim() }
  })
  if (created) {
    tasks.recordEvent(taskId, sender, 'message_queued', { seq: row.seq, text: firstLine(text, 200) })
  }
  const delivered = await deliverPending(taskId)
  if (created) {
    noteWhoseTurn(taskId)
    announce(taskId)
  }
  const now = inbox.get(row.seq)
  return { seq: row.seq, created, delivered: !!now.delivered_at, queued: !now.delivered_at, reason: delivered.reason || null }
}

function promptFor(rows) {
  const FROM = { host: '(from the taskboard) ', orchestrator: '(from the first mate) ' }
  const from = r => FROM[r.sender] || ''
  if (rows.length === 1) return rows[0].sender === 'orchestrator' ? `The first mate says: ${rows[0].body.text}` : rows[0].body.text
  const header = rows.some(r => r.sender !== 'user') ? 'Messages for you' : 'Messages from the captain'
  return [`${header} while you were working, oldest first:`, '',
    ...rows.map((r, i) => `${i + 1}. ${from(r)}${r.body.text}`)].join('\n')
}

/**
 * If the task's agent is idle and has messages waiting, deliver them all as
 * its next turn. Returns { delivered: number, reason? }.
 */
export async function deliverPending(taskId) {
  if (delivering.has(taskId)) return { delivered: 0, reason: 'delivering' }
  const task = tasks.getTaskRow(taskId)
  const run = task && latestRun(taskId)
  if (!task || !run) return { delivered: 0, reason: 'no run' }
  if (task.status !== 'active') return { delivered: 0, reason: `task is ${task.status}` }
  if (isRunActive(run.id) || run.status === 'running' || run.status === 'pending') return { delivered: 0, reason: 'agent is working' }
  if (run.branch_deleted_at || !run.claude_session_id) return { delivered: 0, reason: 'agent cannot continue' }

  const lane = inbox.workerLane(run.id)
  const rows = inbox.pending(lane)
  if (!rows.length) return { delivered: 0 }

  delivering.add(taskId)
  const ref = `turn:${(run.turns || 0) + 1}`
  try {
    inbox.markDelivered(rows.map(r => r.seq), ref)
    try {
      // A turn that carries only the host's own messages (ladder nudges) is the host's
      const senders = new Set(rows.map(r => r.sender))
      await continueRun(run.id, promptFor(rows), { actor: senders.size === 1 && !senders.has('user') ? [...senders][0] : 'user' })
    } catch (err) {
      inbox.returnDelivery(lane, ref)
      tasks.recordEvent(taskId, 'host', 'delivery_failed', { seqs: rows.map(r => r.seq), reason: err.message })
      return { delivered: 0, reason: err.message }
    }
    tasks.recordEvent(taskId, 'host', 'messages_delivered', { seqs: rows.map(r => r.seq), turn: ref })
    return { delivered: rows.length }
  } finally {
    delivering.delete(taskId)
  }
}

// --- wiring ---

onTurn(async ({ phase, taskId, runId, turn, status }) => {
  if (phase === 'start') {
    // The agent is moving on: a question it asked and nobody answered is stale
    cards.dismissOpenForTask(taskId, { reason: 'a new turn started', keyPrefix: 'ask:' })
    noteWhoseTurn(taskId)
  } else if (phase === 'idle') {
    // The turn that carried messages decides their fate: taken, or back to pending
    const lane = inbox.workerLane(runId)
    if (status === 'completed') inbox.ackDelivery(lane, `turn:${turn}`)
    else inbox.returnDelivery(lane, `turn:${turn}`)
    noteWhoseTurn(taskId)
    announce(taskId)
    // Messages sent during a completed turn go out now. After a failed or
    // stopped turn they wait for the human (another message, or Deliver).
    if (status === 'completed') {
      const res = await deliverPending(taskId)
      if (res.delivered) announce(taskId)
    }
  }
})

cards.onChange(({ card, change }) => {
  if (!card.task_id) return
  // A choice on a worker's question goes back to the worker as a message
  if (change === 'answered' && card.key?.startsWith('ask:')) {
    const action = card.actions.find(a => a.id === card.answer)
    if (action) {
      const question = card.title.replace(/^The agent asks: /, '')
      steer(card.task_id, `The captain answered your question ("${question}"): ${action.label}`,
        { key: `answer:${card.id}`, sender: 'user', kind: 'answer' })
        .catch(err => tasks.recordEvent(card.task_id, 'host', 'delivery_failed', { card_id: card.id, reason: err.message }))
      return
    }
  }
  noteWhoseTurn(card.task_id)
})
