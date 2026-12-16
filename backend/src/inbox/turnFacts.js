import { getDb } from '../db.js'
import { whoseTurn } from './whoseTurn.js'

/**
 * Read the typed facts the whose-turn rule needs for a task, straight from
 * the stores (tasks, runs, cards, inbox). Reads only.
 */
export function turnFacts(task, run = latestRun(task.id)) {
  const db = getDb()
  const facts = {
    taskStatus: task.status,
    running: !!run && (run.status === 'running' || run.status === 'pending'),
    lastTurn: run && ['completed', 'failed', 'stopped', 'interrupted'].includes(run.status) ? run.status : null,
    report: null,
    openCards: db.prepare(`SELECT COUNT(*) AS n FROM cards WHERE task_id = ? AND status = 'open'`).get(task.id).n,
    pendingSteers: run
      ? db.prepare(`SELECT COUNT(*) AS n FROM inbox WHERE lane = ? AND delivered_at IS NULL`).get(`worker:${run.id}`).n
      : 0,
    startPolicy: task.start_policy || 'on-request',
    gate: task.gate || null,
    ...blockerCounts(db, task.id)
  }
  if (run?.turns) {
    const report = db.prepare(`SELECT seq, body_json FROM inbox WHERE lane = 'captain' AND kind = 'report'
                               AND run_id = ? AND turn = ? ORDER BY seq DESC LIMIT 1`).get(run.id, run.turns)
    if (report) {
      const { kind } = JSON.parse(report.body_json)
      const askClosed = db.prepare(`SELECT 1 FROM cards WHERE key = ? AND status != 'open'`).get(`ask:${report.seq}`)
      const messagedSince = db.prepare(`SELECT 1 FROM inbox WHERE lane = ? AND seq > ?`).get(`worker:${run.id}`, report.seq)
      facts.report = { kind, seq: report.seq, answered: !!(askClosed || messagedSince) }
    }
  }
  return facts
}

function blockerCounts(db, taskId) {
  const rows = db.prepare(`SELECT t.status FROM task_links l JOIN tasks t ON t.id = l.src
                           WHERE l.dst = ? AND l.kind = 'blocks'`).all(taskId)
  return {
    blockersOpen: rows.filter(r => r.status === 'open' || r.status === 'active').length,
    deadWaits: rows.filter(r => r.status === 'dropped').length
  }
}

export function latestRun(taskId) {
  return getDb().prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(taskId)
}

/** { whose, rule, facts } for a task row. */
export function whoseTurnFor(task, run) {
  const facts = turnFacts(task, run)
  return { ...whoseTurn(facts), facts }
}
