import { getDb } from '../db.js'

/**
 * The only writer of the inbox: one durable lane per recipient
 * (docs/concepts/07-whose-turn-inbox-idle-ladder.md).
 *
 *   captain         the human: worker reports, host notices
 *   worker:<runId>  one task's agent: the human's messages (steers)
 *
 * A row is pending (not delivered), delivered (handed to a turn, with
 * delivery_ref naming it) or acked (the recipient has it for good). Every row
 * has a unique key, so sending the same thing twice stores it once.
 */

export const CAPTAIN = 'captain'
export const workerLane = runId => `worker:${runId}`

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

function decode(row) {
  if (!row) return null
  const { body_json, ...rest } = row
  return { ...rest, body: JSON.parse(body_json) }
}

/**
 * Add a row unless one with the same key exists.
 * Returns { row, created }: created is false when the key was already there.
 */
export function enqueue({ lane, key, taskId = null, runId = null, turn = null, kind, sender, body }) {
  if (!lane || !key || !kind || !sender) throw fail(400, 'lane, key, kind and sender are required')
  const db = getDb()
  const res = db.prepare(`INSERT OR IGNORE INTO inbox (lane, key, task_id, run_id, turn, kind, sender, body_json)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(lane, key, taskId, runId, turn, kind, sender, JSON.stringify(body ?? {}))
  const row = decode(db.prepare('SELECT * FROM inbox WHERE key = ?').get(key))
  if (row.lane !== lane) throw fail(409, `key ${key} is already used in another lane`)
  return { row, created: res.changes === 1 }
}

/** Rows not yet delivered in a lane, oldest first. */
export function pending(lane) {
  return getDb().prepare('SELECT * FROM inbox WHERE lane = ? AND delivered_at IS NULL ORDER BY seq').all(lane).map(decode)
}

/** Hand rows to a delivery (e.g. turn:3). Only pending rows change; returns how many did. */
export function markDelivered(seqs, ref) {
  if (!seqs.length) return 0
  const db = getDb()
  const stmt = db.prepare(`UPDATE inbox SET delivered_at = datetime('now'), delivery_ref = ? WHERE seq = ? AND delivered_at IS NULL`)
  let n = 0
  for (const seq of seqs) n += stmt.run(ref, seq).changes
  return n
}

/** The delivery took: rows handed to ref in lane are acknowledged. Returns their seqs. */
export function ackDelivery(lane, ref) {
  const db = getDb()
  const rows = db.prepare(`SELECT seq FROM inbox WHERE lane = ? AND delivery_ref = ? AND acked_at IS NULL`).all(lane, ref)
  db.prepare(`UPDATE inbox SET acked_at = datetime('now') WHERE lane = ? AND delivery_ref = ? AND acked_at IS NULL`).run(lane, ref)
  return rows.map(r => r.seq)
}

/** The delivery did not take: its rows go back to pending, to be delivered again. Returns their seqs. */
export function returnDelivery(lane, ref) {
  const db = getDb()
  const rows = db.prepare(`SELECT seq FROM inbox WHERE lane = ? AND delivery_ref = ? AND acked_at IS NULL`).all(lane, ref)
  db.prepare(`UPDATE inbox SET delivered_at = NULL, delivery_ref = NULL WHERE lane = ? AND delivery_ref = ? AND acked_at IS NULL`).run(lane, ref)
  return rows.map(r => r.seq)
}

/** Acknowledge rows by seq (the captain has read them). Returns how many changed. */
export function ack(seqs, lane = CAPTAIN) {
  const db = getDb()
  const stmt = db.prepare(`UPDATE inbox SET delivered_at = COALESCE(delivered_at, datetime('now')), acked_at = datetime('now')
                           WHERE seq = ? AND lane = ? AND acked_at IS NULL`)
  let n = 0
  for (const seq of seqs) n += stmt.run(seq, lane).changes
  return n
}

/**
 * After a restart no turn is running, so rows handed to a turn that never
 * acknowledged them go back to pending. Returns how many.
 */
export function returnUnacked() {
  return getDb().prepare(`UPDATE inbox SET delivered_at = NULL, delivery_ref = NULL
                          WHERE delivered_at IS NOT NULL AND acked_at IS NULL AND lane != ?`).run(CAPTAIN).changes
}

// --- reads ---

export function get(seq) {
  return decode(getDb().prepare('SELECT * FROM inbox WHERE seq = ?').get(seq))
}

/** Rows of a lane, newest first. unacked: only those not acknowledged. */
export function list({ lane = CAPTAIN, taskId, unacked = false, limit = 100 } = {}) {
  const where = ['lane = ?']
  const params = [lane]
  if (taskId) { where.push('task_id = ?'); params.push(taskId) }
  if (unacked) where.push('acked_at IS NULL')
  return getDb().prepare(`SELECT * FROM inbox WHERE ${where.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
    .all(...params, limit).map(decode)
}

export function countUnacked(lane = CAPTAIN) {
  return getDb().prepare('SELECT COUNT(*) AS n FROM inbox WHERE lane = ? AND acked_at IS NULL').get(lane).n
}
