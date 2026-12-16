import { randomUUID } from 'crypto'
import { getDb } from '../db.js'
import * as tasks from '../tasks/taskService.js'

/**
 * The only writer of cards: what the host asks or tells the human
 * (docs/concepts/06-cards-and-consent.md). Each change commits together with
 * the task timeline event that records it.
 *
 * kind:     decision (2-3 actions, exactly one default) | note (no actions)
 *           | attention (host-authored: something went wrong; may offer actions)
 * status:   open -> answered (an action was clicked) | dismissed (put away)
 * key:      optional; raising a card whose key matches an open card revises
 *           that card in place instead of stacking a second one.
 *
 * An action is { id, label, default?, danger?, effect? }. The id is only a
 * name: what happens on a click is decided by `effect`, run by the host.
 */

export const CARD_KINDS = ['decision', 'note', 'attention']
export const CARD_STATUSES = ['open', 'answered', 'dismissed']
export const EFFECT_KINDS = ['settle', 'recover']
// recover: what the idle ladder and failed-turn cards offer (inbox/ladder.js)
export const RECOVER_MODES = ['nudge', 'park', 'drop', 'retry', 'continue']
export const SETTLE_MODES = ['merge', 'discard']

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

const listeners = new Set()

/** Be told about every card change: fn({ card, change }). Returns an unsubscribe. */
export function onChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function notify(card, change) {
  for (const fn of listeners) {
    try { fn({ card, change }) } catch (err) { console.error(`card listener failed: ${err.message}`) }
  }
}

function transaction(fn) {
  const db = getDb()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn(db)
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function decode(row) {
  if (!row) return null
  const { actions_json, outcome_json, ...rest } = row
  return {
    ...rest,
    actions: JSON.parse(actions_json || '[]'),
    outcome: outcome_json ? JSON.parse(outcome_json) : null
  }
}

function rowOf(db, id) {
  return db.prepare('SELECT * FROM cards WHERE id = ?').get(id)
}

/** Check a card's shape; returns the cleaned actions. Throws 400 on a bad card. */
export function validateCard({ kind, title, actions = [] }) {
  if (!CARD_KINDS.includes(kind)) throw fail(400, `kind must be one of ${CARD_KINDS.join(', ')}`)
  if (!title || typeof title !== 'string') throw fail(400, 'title is required')
  if (!Array.isArray(actions)) throw fail(400, 'actions must be an array')

  const ids = new Set()
  const cleaned = actions.map(a => {
    if (!a || typeof a.id !== 'string' || !a.id || typeof a.label !== 'string' || !a.label) {
      throw fail(400, 'each action needs an id and a label')
    }
    if (ids.has(a.id)) throw fail(400, `duplicate action id ${a.id}`)
    ids.add(a.id)
    if (a.effect) {
      if (!EFFECT_KINDS.includes(a.effect.kind)) throw fail(400, `unknown effect ${a.effect.kind}`)
      const modes = a.effect.kind === 'settle' ? SETTLE_MODES : RECOVER_MODES
      if (!modes.includes(a.effect.mode)) throw fail(400, `unknown ${a.effect.kind} mode ${a.effect.mode}`)
    }
    const out = { id: a.id, label: a.label }
    if (a.default) out.default = true
    if (a.danger || a.effect?.mode === 'discard' || a.effect?.mode === 'drop') out.danger = true
    if (a.effect) out.effect = { kind: a.effect.kind, mode: a.effect.mode }
    return out
  })

  const defaults = cleaned.filter(a => a.default).length
  if (kind === 'decision') {
    if (cleaned.length < 2 || cleaned.length > 3) throw fail(400, 'a decision has 2 or 3 actions')
    if (defaults !== 1) throw fail(400, 'a decision has exactly one default action')
  }
  if (kind === 'note' && cleaned.length) throw fail(400, 'a note has no actions')
  if (kind === 'attention' && cleaned.length && defaults !== 1) {
    throw fail(400, 'an attention card with actions has exactly one default')
  }
  return cleaned
}

/**
 * Raise a card, or revise the open card with the same key in place.
 * Returns the card.
 */
export function raiseCard({ taskId = null, key = null, kind, title, body_md = '', actions = [], author = 'host' }) {
  const cleaned = validateCard({ kind, title, actions })
  let change
  const card = transaction(db => {
    if (taskId && !tasks.getTaskRow(taskId)) throw fail(404, 'Task not found')
    const existing = key && db.prepare(`SELECT * FROM cards WHERE key = ? AND status = 'open'`).get(key)
    if (existing) {
      db.prepare(`UPDATE cards SET kind=?, title=?, body_md=?, actions_json=?, updated_at=datetime('now') WHERE id=?`)
        .run(kind, title, body_md, JSON.stringify(cleaned), existing.id)
      if (taskId) tasks.recordEvent(taskId, author, 'card_revised', { card_id: existing.id, kind, title })
      change = 'revised'
      return rowOf(db, existing.id)
    }
    const id = randomUUID()
    db.prepare(`INSERT INTO cards (id, task_id, key, kind, author, title, body_md, actions_json)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, taskId, key, kind, author, title, body_md, JSON.stringify(cleaned))
    if (taskId) tasks.recordEvent(taskId, author, 'card_raised', { card_id: id, kind, title })
    change = 'raised'
    return rowOf(db, id)
  })
  const out = decode(card)
  notify(out, change)
  return out
}

/**
 * Record the human's click on one of the card's actions and close the card.
 * Returns { card, action }; the caller runs action.effect, if any.
 */
export function answerCard(cardId, actionId, { actor = 'user' } = {}) {
  let action
  const card = transaction(db => {
    const row = rowOf(db, cardId)
    if (!row) throw fail(404, 'Card not found')
    if (row.status !== 'open') throw fail(409, `Card is already ${row.status}`)
    action = JSON.parse(row.actions_json).find(a => a.id === actionId)
    if (!action) throw fail(400, `Card has no action ${actionId}`)
    db.prepare(`UPDATE cards SET status='answered', answer=?, answered_at=datetime('now'), updated_at=datetime('now') WHERE id=?`)
      .run(actionId, cardId)
    if (row.task_id) {
      tasks.recordEvent(row.task_id, actor, 'card_answered', { card_id: cardId, action: actionId, label: action.label, effect: action.effect || null })
    }
    return rowOf(db, cardId)
  })
  const out = decode(card)
  notify(out, 'answered')
  return { card: out, action }
}

/** Put a card away without choosing anything. */
export function dismissCard(cardId, { actor = 'user', reason = null } = {}) {
  const card = transaction(db => {
    const row = rowOf(db, cardId)
    if (!row) throw fail(404, 'Card not found')
    if (row.status !== 'open') throw fail(409, `Card is already ${row.status}`)
    db.prepare(`UPDATE cards SET status='dismissed', answered_at=datetime('now'), updated_at=datetime('now') WHERE id=?`).run(cardId)
    if (row.task_id) tasks.recordEvent(row.task_id, actor, 'card_dismissed', { card_id: cardId, reason })
    return rowOf(db, cardId)
  })
  const out = decode(card)
  notify(out, 'dismissed')
  return out
}

/** Dismiss a task's open cards (optionally only those with a key prefix). Returns how many. */
export function dismissOpenForTask(taskId, { reason, actor = 'host', keyPrefix = null } = {}) {
  const open = getDb().prepare(`SELECT id, key FROM cards WHERE task_id = ? AND status = 'open'`).all(taskId)
    .filter(c => !keyPrefix || (c.key || '').startsWith(keyPrefix))
  for (const c of open) dismissCard(c.id, { actor, reason })
  return open.length
}

/** Attach what the host did after a click (merge result, refusal...). */
export function recordOutcome(cardId, outcome) {
  getDb().prepare(`UPDATE cards SET outcome_json=?, updated_at=datetime('now') WHERE id=?`).run(JSON.stringify(outcome), cardId)
  const out = getCard(cardId)
  if (out) notify(out, 'outcome')
  return out
}

// --- reads ---

export function getCard(id) {
  return decode(rowOf(getDb(), id))
}

/** Open cards first, then newest. Filters: statuses (array), taskId, limit. */
export function listCards({ statuses, taskId, limit = 100 } = {}) {
  const where = []
  const params = []
  if (statuses?.length) {
    where.push(`status IN (${statuses.map(() => '?').join(',')})`)
    params.push(...statuses)
  }
  if (taskId) {
    where.push('task_id = ?')
    params.push(taskId)
  }
  const sql = `SELECT * FROM cards ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY (status = 'open') DESC, updated_at DESC, rowid DESC LIMIT ?`
  return getDb().prepare(sql).all(...params, limit).map(decode)
}
