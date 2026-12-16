import { randomBytes, randomUUID, timingSafeEqual } from 'crypto'
import { mkdirSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { getDb } from '../db.js'
import { ClaudeCliSession } from '../session/claudeCli.js'
import * as inbox from '../inbox/inboxService.js'
import * as tasks from '../tasks/taskService.js'
import * as cards from '../cards/cardService.js'
import * as templates from '../tasks/templates.js'
import { startTask, notifyClients } from '../agents.js'
import { steer } from '../inbox/reports.js'
import { whoseTurnFor, latestRun } from '../inbox/turnFacts.js'
import { reportApiBase } from '../mcp/config.js'
import { setOrchestratorWake } from '../inbox/ladder.js'
import { TOOLS, MOVE_TOOLS, SERVER_NAME, toolName } from './tools.js'

/**
 * The orchestrator ("first mate", docs/concepts/04): one persistent Claude
 * session that takes the captain's messages and moves the crew through typed
 * tools only. It is opt-in and off by default, because each message costs a
 * Claude turn on the captain's account.
 *
 * - Jail: no built-in tools (--tools "" plus --disallowedTools), only the
 *   firstmate MCP server (--strict-mcp-config): list_tasks, get_task,
 *   spawn_worker, steer_worker, emit_card, answer. Reading code is a worker's job.
 * - Input is a durable inbox lane ('orchestrator'): the captain's messages,
 *   answers to its cards and wakes from the idle ladder. Rows are delivered
 *   together when the session is idle, as one turn, and acknowledged when
 *   that turn completes (otherwise, and after a restart, they go back).
 * - Each delivery gets exactly one move (a tool marked move in tools.js);
 *   a second move in the same turn is refused.
 * - Its context is a compact index of tasks (no logs); details are read with tools.
 * - The session id is kept in app_settings, so the conversation survives restarts.
 * - A quiet feed (orchestrator_feed) records messages, moves and replies.
 */

export const LANE = 'orchestrator'
export const SERVER_PATH = fileURLToPath(new URL('../mcp/orchestratorServer.mjs', import.meta.url))

// Built-in tools refused even if a newer CLI ignores --tools ""
export const BUILTIN_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite']

export const ORCHESTRATOR_PROMPT = [
  'You are the first mate of Agent Taskboard. You work for the captain (the human) and run a crew of workers:',
  'Claude Code agents, one per task, each in its own git worktree.',
  `You have no file, shell or web tools; you act only through the ${SERVER_NAME} tools. Reading code is a worker's job:`,
  'ask a worker with steer_worker, or start one with spawn_worker.',
  'Each message you get (from the captain, a card answer, or a wake from the host) gets exactly one move:',
  'answer (reply to the captain), emit_card (ask the captain or tell them something on a card), steer_worker',
  '(message a worker) or spawn_worker (start new work). Read with list_tasks and get_task first as much as you need.',
  'A second move in the same turn is refused.',
  'When you spawn a worker for something the captain asked, copy their words verbatim into captain_words.',
  'Never invent task ids or folders: use the ones in your context or from list_tasks.',
  'Keep what you write short. End your turn with one short plain sentence saying what you did.'
].join(' ')

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })
const db = () => getDb()

// --- settings ---

export function getSetting(key) {
  return db().prepare('SELECT value FROM app_settings WHERE key = ?').get(key)?.value ?? null
}

function setSetting(key, value) {
  if (value === null) db().prepare('DELETE FROM app_settings WHERE key = ?').run(key)
  else db().prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`).run(key, String(value))
}

const envDefault = () => process.env.TASKBOARD_ORCHESTRATOR === '1'

/** On when the captain turned it on in the UI, or by default when TASKBOARD_ORCHESTRATOR=1. */
export function isEnabled() {
  const saved = getSetting('orchestrator.enabled')
  return saved === null ? envDefault() : saved === '1'
}

export function setEnabled(on) {
  setSetting('orchestrator.enabled', on ? '1' : '0')
  feed('note', on ? 'The first mate is on.' : 'The first mate is off. Messages wait until it is on again.')
  if (on) deliver().catch(() => {})
  return status()
}

const model = () => process.env.TASKBOARD_ORCHESTRATOR_MODEL || null
const workDir = () => resolve(process.env.TASKBOARD_ORCHESTRATOR_DIR || join(process.cwd(), 'data', 'orchestrator'))

// --- the feed ---

function feed(kind, text, { taskId = null, cardId = null } = {}) {
  db().prepare('INSERT INTO orchestrator_feed (kind, text, task_id, card_id) VALUES (?, ?, ?, ?)')
    .run(kind, String(text).slice(0, 4000), taskId, cardId)
  notifyClients({ type: 'orchestrator_update' })
}

export function getFeed(limit = 50) {
  return db().prepare('SELECT * FROM orchestrator_feed ORDER BY seq DESC LIMIT ?').all(limit).map(r => ({ ...r })).reverse()
}

// --- the session ---

const token = randomBytes(24).toString('hex')
const bootId = randomBytes(3).toString('hex')
let session = null
let busy = false
let turnSeq = 0
// The turn in progress: { ref, moves: [tool names] }
let current = null

export function isRunning() {
  return busy
}

export function status() {
  return {
    enabled: isEnabled(),
    env_default: envDefault(),
    model: model(),
    running: busy,
    has_session: !!getSetting('orchestrator.session_id'),
    queued: inbox.pending(LANE).length,
    feed: getFeed()
  }
}

/** Forget the conversation: the next message starts a new one. */
export function resetConversation() {
  if (busy) throw fail(409, 'The first mate is in the middle of a turn')
  setSetting('orchestrator.session_id', null)
  feed('note', 'Started a new conversation.')
  return status()
}

/** Session options for the orchestrator's turns: its tools only. */
export function sessionOptions(apiBase = reportApiBase()) {
  const config = {
    mcpServers: {
      [SERVER_NAME]: {
        type: 'stdio',
        command: process.execPath,
        args: [SERVER_PATH],
        env: { TASKBOARD_ORCH_URL: `${apiBase}/api/orchestrator/tool`, TASKBOARD_ORCH_TOKEN: token }
      }
    }
  }
  return {
    mcpConfig: JSON.stringify(config),
    strictMcpConfig: true,
    builtinTools: [],
    disallowedTools: BUILTIN_TOOLS,
    allowedTools: TOOLS.map(t => toolName(t.name)),
    appendSystemPrompt: ORCHESTRATOR_PROMPT,
    model: model(),
    maxTurns: 12
  }
}

/**
 * Deliver what waits in the lane as one turn, if the orchestrator is on and
 * idle. Resolves when the turn has started (not when it ends).
 */
export async function deliver() {
  if (busy || !isEnabled()) return { delivered: 0 }
  const apiBase = reportApiBase()
  if (!apiBase) return { delivered: 0, reason: 'the API is not listening yet' }
  const rows = inbox.pending(LANE)
  if (!rows.length) return { delivered: 0 }

  busy = true
  const ref = `orch:${bootId}:${++turnSeq}`
  inbox.markDelivered(rows.map(r => r.seq), ref)
  current = { ref, moves: [] }
  try {
    const dir = workDir()
    mkdirSync(dir, { recursive: true })
    const sessionId = getSetting('orchestrator.session_id')
    session = new ClaudeCliSession({ cwd: dir, options: sessionOptions(apiBase), sessionId })
    let lastText = ''
    const errors = []
    session.subscribe(event => {
      if (event.type === 'session') setSetting('orchestrator.session_id', event.sessionId)
      else if (event.type === 'entry' && event.entry.type === 'text') lastText = event.entry.content
      else if (event.type === 'entry' && event.entry.type === 'error') errors.push(event.entry.content)
      else if (event.type === 'exited') finishTurn({ ref, ok: event.code === 0 && !event.error, lastText, errors, spawnError: event.error })
    })
    const prompt = promptFor(rows)
    if (sessionId) session.resume(prompt)
    else session.start(prompt)
    notifyClients({ type: 'orchestrator_update' })
    return { delivered: rows.length }
  } catch (err) {
    inbox.returnDelivery(LANE, ref)
    busy = false
    current = null
    feed('error', `Could not start the first mate: ${err.message}`)
    return { delivered: 0, reason: err.message }
  }
}

function finishTurn({ ref, ok, lastText, errors, spawnError }) {
  const moves = current?.moves || []
  if (ok) {
    inbox.ackDelivery(LANE, ref)
    if (!moves.length) feed('note', lastText ? `No move: ${lastText}` : 'The first mate ended its turn without a move.')
    else if (lastText) feed('summary', lastText)
  } else {
    inbox.returnDelivery(LANE, ref)
    const why = spawnError?.message || errors.join(' ').trim().slice(0, 500) || 'the turn failed'
    feed('error', `The first mate's turn failed: ${why}. Your message is kept and goes out with the next one.`)
  }
  busy = false
  current = null
  session = null
  notifyClients({ type: 'orchestrator_update' })
  // Anything that came in during the turn goes out now (not after a failure: that waits for the next message)
  if (ok && inbox.pending(LANE).length) deliver().catch(() => {})
}

// --- what goes in: the captain's messages, card answers, wakes ---

/** The captain writes to the first mate. Returns { seq, created, delivered }. */
export async function postMessage(text, { key } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw fail(400, 'text is required')
  if (text.length > 20_000) throw fail(400, 'text is longer than 20000 characters')
  if (!isEnabled()) throw fail(409, 'The first mate is off. Turn it on first (each message costs a Claude turn).')
  const { row, created } = inbox.enqueue({
    lane: LANE, key: `captain:${key || randomUUID()}`, kind: 'captain', sender: 'user', body: { text: text.trim() }
  })
  if (created) feed('message', text.trim())
  const res = await deliver()
  return { seq: row.seq, created, delivered: !!inbox.get(row.seq).delivered_at, reason: res.reason || null }
}

function enqueueAndDeliver(entry) {
  const { created } = inbox.enqueue({ lane: LANE, sender: 'host', ...entry })
  if (created) deliver().catch(() => {})
  return created
}

// The idle ladder's rung 2: tell the first mate about a stalled worker
setOrchestratorWake({
  enabled: () => isEnabled() && !!reportApiBase(),
  wake: async ({ taskId, runId, rule, why, idleMs, count }) => {
    const task = tasks.getTaskRow(taskId)
    if (!task) return
    feed('wake', `Woke the first mate: ${task.title} ${why}.`, { taskId })
    enqueueAndDeliver({
      key: `wake:${runId}:${count}`, taskId, runId, kind: 'wake',
      body: { task_id: taskId, title: task.title, rule, why, idle_minutes: Math.round(idleMs / 60_000) }
    })
  }
})

// A choice on the first mate's own decision card goes back to it
cards.onChange(({ card, change }) => {
  if (change !== 'answered' || !card.key?.startsWith('orch:card:')) return
  const action = card.actions.find(a => a.id === card.answer)
  if (!action) return
  feed('answer_card', `You chose "${action.label}" on "${card.title}".`, { cardId: card.id, taskId: card.task_id })
  enqueueAndDeliver({
    key: `card:${card.id}`, taskId: card.task_id, kind: 'card_answer', sender: 'user',
    body: { card_id: card.id, title: card.title, label: action.label }
  })
})

// --- the prompt: a compact index, then what came in ---

const short = id => id.slice(0, 8)
const clip = (text, n) => {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function latestReport(taskId) {
  const r = db().prepare(`SELECT body_json FROM inbox WHERE lane = 'captain' AND kind = 'report' AND task_id = ?
                          ORDER BY seq DESC LIMIT 1`).get(taskId)
  return r ? JSON.parse(r.body_json) : null
}

function taskRow(t) {
  const view = tasks.getTask(t.id)
  const parts = [`${short(t.id)} · ${clip(t.title, 60)} · ${t.status}${view.activity && t.status === 'active' ? `/${view.activity}` : ''}`]
  if (view.whose_turn) parts.push(`waits on ${view.whose_turn.whose} (${view.whose_turn.rule})`)
  if (view.blocked_by?.length) parts.push(`blocked by ${view.blocked_by.map(b => `${short(b.id)}:${b.status}`).join(',')}`)
  if (t.parent_id) parts.push(`parent ${short(t.parent_id)}`)
  const openCards = db().prepare(`SELECT COUNT(*) AS n FROM cards WHERE task_id = ? AND status = 'open'`).get(t.id).n
  if (openCards) parts.push(`${openCards} open card(s)`)
  const report = latestReport(t.id)
  if (report) parts.push(`last report ${report.kind}: ${clip(report.summary, 100)}`)
  return parts.join(' · ')
}

/** Folders work may run in: those of templates and of tasks so far. */
export function knownProjects() {
  return [...new Set([
    ...templates.listTemplates().map(t => t.work_dir),
    ...db().prepare('SELECT work_dir FROM tasks ORDER BY created_at DESC').all().map(r => r.work_dir)
  ])].slice(0, 20)
}

export function contextBlock() {
  const live = tasks.listTasks({ statuses: ['open', 'active'] }).slice(0, 25)
  const tpls = templates.listTemplates().slice(0, 15)
  const openCards = db().prepare(`SELECT COUNT(*) AS n FROM cards WHERE status = 'open'`).get().n
  return [
    '<context>',
    `Now: ${new Date().toISOString()}`,
    `Project folders: ${knownProjects().join(' | ') || 'none yet'}`,
    `Templates: ${tpls.map(t => `${short(t.id)} ${clip(t.title, 40)} (${t.work_dir})`).join(' | ') || 'none'}`,
    `Open and active tasks (${live.length}${live.length === 25 ? '+' : ''}):`,
    ...(live.length ? live.map(t => `- ${taskRow(t)}`) : ['- none']),
    `Open cards in front of the captain: ${openCards}`,
    '</context>'
  ].join('\n')
}

function describe(row) {
  const b = row.body
  switch (row.kind) {
    case 'captain': return `The captain says:\n> ${b.text.split('\n').join('\n> ')}`
    case 'card_answer': return `The captain answered your card "${b.title}": ${b.label}`
    case 'wake': return `Wake from the host's idle ladder: task ${short(b.task_id)} "${b.title}" ${b.why} ` +
      `(${b.rule}); it was nudged once and has shown no progress for about ${b.idle_minutes} min. ` +
      'Decide what should happen: steer its worker, ask the captain on a card, or answer if nothing should be done.'
    default: return JSON.stringify(b)
  }
}

export function promptFor(rows) {
  return [
    contextBlock(),
    '',
    rows.length === 1 ? describe(rows[0]) : ['Several things came in, oldest first:', ...rows.map((r, i) => `${i + 1}. ${describe(r)}`)].join('\n\n'),
    '',
    'Make exactly one move: answer, emit_card, steer_worker or spawn_worker.'
  ].join('\n')
}

// --- running its tools ---

export function checkToken(given) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

function findTask(id) {
  if (typeof id !== 'string' || id.length < 6) throw fail(400, 'task_id is required (the full id or its first 8 characters)')
  const rows = db().prepare('SELECT id FROM tasks WHERE id = ? OR id LIKE ?').all(id, `${id}%`)
  if (rows.length !== 1) throw fail(404, rows.length ? `task_id ${id} matches several tasks` : `no task ${id}`)
  return tasks.getTaskRow(rows[0].id)
}

const str = (v, name, max) => {
  if (typeof v !== 'string' || !v.trim()) throw fail(400, `${name} is required`)
  if (v.length > max) throw fail(400, `${name} is longer than ${max} characters`)
  return v.trim()
}

/** Run one tool call from the orchestrator. Returns { text }. */
export async function runTool(name, args = {}) {
  const tool = TOOLS.find(t => t.name === name)
  if (!tool) throw fail(400, `unknown tool ${name}`)
  if (!current) throw fail(409, 'No first mate turn is running')
  if (tool.move && current.moves.length) {
    throw fail(409, `One move per message: you already made one this turn (${current.moves[0]}). End your turn.`)
  }
  const text = await TOOL_RUNNERS[name](args || {})
  if (tool.move) current.moves.push(name)
  return { text }
}

const TOOL_RUNNERS = {
  async list_tasks({ status }) {
    const statuses = status === 'all' ? undefined : status ? [status] : ['open', 'active']
    const rows = tasks.listTasks({ statuses }).slice(0, 50)
    return rows.length ? rows.map(taskRow).join('\n') : 'No tasks.'
  },

  async get_task({ task_id }) {
    const t = findTask(task_id)
    const view = tasks.getTask(t.id)
    const reports = db().prepare(`SELECT turn, body_json FROM inbox WHERE lane = 'captain' AND kind = 'report' AND task_id = ?
                                  ORDER BY seq DESC LIMIT 3`).all(t.id)
      .map(r => { const b = JSON.parse(r.body_json); return `turn ${r.turn}: ${b.kind}: ${clip(b.summary, 300)}` })
    const open = db().prepare(`SELECT kind, title FROM cards WHERE task_id = ? AND status = 'open'`).all(t.id)
    const children = db().prepare(`SELECT id, title, status FROM tasks WHERE parent_id = ?`).all(t.id)
    const run = latestRun(t.id)
    return [
      taskRow(t),
      `id: ${t.id}`,
      `folder: ${t.work_dir}${run?.branch ? ` · branch ${run.branch}` : ''}`,
      `prompt: ${clip(t.prompt, 600)}`,
      run ? `turns: ${run.turns || 0}, last turn ${run.status}` : 'not started',
      view.blocks?.length ? `blocks: ${view.blocks.map(b => `${short(b.id)} ${clip(b.title, 40)}`).join(', ')}` : null,
      view.basis ? `builds on: ${short(view.basis.id)} ${clip(view.basis.title, 40)}` : null,
      children.length ? `children: ${children.map(c => `${short(c.id)} ${clip(c.title, 40)} (${c.status})`).join(', ')}` : null,
      open.length ? `open cards: ${open.map(c => `${c.kind} "${clip(c.title, 60)}"`).join('; ')}` : null,
      reports.length ? `reports, newest first:\n${reports.join('\n')}` : 'no reports'
    ].filter(Boolean).join('\n')
  },

  async spawn_worker(args) {
    const title = str(args.title, 'title', 120)
    const goal = str(args.goal, 'goal', 4000)
    const words = typeof args.captain_words === 'string' ? args.captain_words.trim() : ''
    const tpl = args.template_id ? templates.listTemplates().find(t => t.id === args.template_id || t.id.startsWith(args.template_id)) : null
    if (args.template_id && !tpl) throw fail(404, `no template ${args.template_id}`)
    const dir = (args.work_dir || tpl?.work_dir || '').trim()
    if (!dir) throw fail(400, 'work_dir is required (or a template that has one)')
    if (!knownProjects().includes(dir)) {
      throw fail(400, `work_dir must be one of the project folders in your context: ${knownProjects().join(', ') || 'none yet'}`)
    }
    try { if (!statSync(dir).isDirectory()) throw new Error() } catch { throw fail(400, `${dir} is not a folder`) }
    const blockedBy = (args.blocked_by || []).map(id => findTask(id).id)
    const parentId = args.parent_id ? findTask(args.parent_id).id : null
    const live = blockedBy.some(id => tasks.getTaskRow(id).status !== 'done')
    const start = args.start || 'now'
    if (!['now', 'when-ready', 'on-request'].includes(start)) throw fail(400, 'start must be now, when-ready or on-request')

    const prompt = [
      words
        ? `The captain's words (they outrank everything below):\n> ${words.split('\n').join('\n> ')}`
        : 'No words from the captain: the first mate started this task on its own.',
      '',
      `Goal: ${goal}`,
      '',
      `Filed by the first mate on ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC.`
    ].join('\n')
    const base = tpl ? templates.specFromTemplate(tpl) : {
      allowed_tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write'], max_turns: 20, permission_mode: 'default', test_command: null
    }
    const task = tasks.createTask({ ...base, title, prompt, work_dir: dir }, {
      templateId: tpl?.id || null, parentId, blockedBy, actor: 'orchestrator',
      startPolicy: start === 'when-ready' || (start === 'now' && live) ? 'when-ready' : 'on-request'
    })
    let how = start === 'on-request' ? 'waits for the captain to start it' : 'starts by itself when its blockers are done'
    if (start === 'now' && !live) {
      await startTask(task.id, { actor: 'orchestrator' })
      how = 'started'
    }
    feed('move', `Started a worker: ${title} (${how}).`, { taskId: task.id })
    return `Task ${short(task.id)} "${title}" created in ${dir}; ${how}.`
  },

  async steer_worker({ task_id, text }) {
    const t = findTask(task_id)
    const body = str(text, 'text', 20_000)
    const res = await steer(t.id, body, { key: `orch:${current.ref}`, sender: 'orchestrator' })
    feed('move', `Told ${t.title}: ${clip(body, 200)}`, { taskId: t.id })
    return res.delivered ? `Delivered to ${short(t.id)} as its next turn.` : `Queued for ${short(t.id)}: it gets it when its turn ends.`
  },

  async emit_card({ kind, title, body = '', options = [], task_id }) {
    if (!['note', 'decision'].includes(kind)) throw fail(400, 'kind must be note or decision')
    const heading = str(title, 'title', 200)
    const t = task_id ? findTask(task_id) : null
    let actions = []
    if (kind === 'decision') {
      if (!Array.isArray(options) || options.length < 2 || options.length > 3) throw fail(400, 'a decision has 2 or 3 options')
      actions = options.map((label, i) => ({ id: `option-${i + 1}`, label: str(label, 'option', 80), ...(i === 0 ? { default: true } : {}) }))
    }
    const card = cards.raiseCard({
      taskId: t?.id || null, key: `orch:card:${randomUUID()}`, kind, title: heading,
      body_md: String(body).slice(0, 4000), actions, author: 'orchestrator'
    })
    feed('move', `${kind === 'decision' ? 'Asked you' : 'Left you a note'}: ${heading}`, { taskId: t?.id || null, cardId: card.id })
    return kind === 'decision' ? `Card ${short(card.id)} is up; you will be told which option the captain picks.` : `Note ${short(card.id)} is up.`
  },

  async answer({ text }) {
    const body = str(text, 'text', 4000)
    feed('answer', body)
    return 'The captain will see your answer.'
  }
}

export { MOVE_TOOLS }
