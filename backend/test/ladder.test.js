import { test, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'

const skip = process.platform === 'win32' ? 'fake claude script needs a POSIX shebang' : false

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.TASKBOARD_DB = ':memory:'
process.env.CLAUDE_BIN = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
process.env.FAKE_CLAUDE_MODE = 'edit'
// Long limits: only reconcile() calls with a `now` in the future climb
process.env.TASKBOARD_IDLE_NUDGE_MS = '60000'
process.env.TASKBOARD_STALL_CARD_MS = '120000'

const { buildApp } = await import('../src/app.js')
const tasks = await import('../src/tasks/taskService.js')
const ladder = await import('../src/inbox/ladder.js')
const { reconcileAfterRestart } = await import('../src/agents.js')
const { setReportApiBase } = await import('../src/mcp/config.js')
const { getDb } = await import('../src/db.js')

let app, tmp, port, argsFile

const freePort = () => new Promise(resolve => {
  const srv = createServer().listen(0, '127.0.0.1', () => {
    const { port } = srv.address()
    srv.close(() => resolve(port))
  })
})

const inject = opts => app.inject({ ...opts, headers: { host: `127.0.0.1:${port}`, ...opts.headers } })
const post = (url, payload) => inject({ method: 'POST', url, payload })
const get = url => inject({ method: 'GET', url })

async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const taskOf = async id => (await get(`/api/tasks/${id}`)).json()
const runOf = id => ({ ...getDb().prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(id) })
const ladderEvents = async id => (await taskOf(id)).events.filter(e => e.type.startsWith('ladder_'))
const cardsOf = async id => (await get(`/api/cards?task_id=${id}`)).json()
const idleAfter = async (id, turns) => waitFor(async () => {
  const run = runOf(id)
  return run.turns >= turns && run.status !== 'running' && run.status !== 'pending' && run.idle_since_ms
}, `turn ${turns} to end`)

/** A task in a plain folder (no git, so no merge card), started; resolves when its first turn is idle. */
async function startPlain(title) {
  const dir = mkdtempSync(join(tmp, 'plain-'))
  const { task } = (await post('/api/tasks', { title, prompt: `do ${title}`, work_dir: dir, start: true })).json()
  await idleAfter(task.id, 1)
  return task
}

// Far enough past every limit to climb one rung
const later = run => Math.max(run.idle_since_ms, run.ladder_at_ms || 0) + 10 * 60_000

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'taskboard-ladder-'))
  argsFile = join(tmp, 'args.json')
  process.env.FAKE_CLAUDE_ARGS_FILE = argsFile
  port = await freePort()
  app = await buildApp({ logger: false, port })
  await app.listen({ port, host: '127.0.0.1' })
  setReportApiBase(`http://127.0.0.1:${port}`)
})

// Each test's tasks would otherwise be climbed by the next test's far-future reconciles
afterEach(async () => {
  const { getActiveRuns } = await import('../src/agents.js')
  await waitFor(() => getActiveRuns().length === 0, 'agents to finish')
  for (const t of tasks.listTasks({ statuses: ['active'] })) tasks.closeTask(t.id, 'done')
})

after(async () => {
  setReportApiBase(null)
  await app?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const lastPrompt = () => {
  const args = JSON.parse(execFileSync('cat', [argsFile]).toString())
  return args[args.indexOf('-p') + 1]
}

test('the ladder climbs once per rung: nudge after the idle limit, then one stall card; park stops it', { skip }, async () => {
  const task = await startPlain('Quiet agent')
  assert.deepEqual((await taskOf(task.id)).whose_turn, { whose: 'worker', rule: 'rule:no-report' })

  // Inside the limit: nothing
  assert.deepEqual(await ladder.reconcile({ now: runOf(task.id).idle_since_ms + 1000 }), [])

  // Past it: one nudge, however many reconciles race
  const now = later(runOf(task.id))
  const [a, b] = await Promise.all([ladder.reconcile({ now }), ladder.reconcile({ now })])
  const nudges = [...a, ...b].filter(s => s.taskId === task.id)
  assert.equal(nudges.length, 1)
  assert.equal(nudges[0].action, 'nudged')
  await idleAfter(task.id, 2)
  assert.match(lastPrompt(), /without a call to the report tool/)
  const t2 = await taskOf(task.id)
  assert.equal(t2.events.filter(e => e.type === 'turn_started').at(-1).actor, 'host', 'the nudge turn is the host\'s')
  assert.equal(runOf(task.id).ladder_rung, 1, 'the nudge turn does not reset the episode')

  // Still no report: the stall card, once
  assert.deepEqual(await ladder.reconcile({ now: runOf(task.id).idle_since_ms + 1000 }), [], 'stall limit not reached')
  const stall = await ladder.reconcile({ now: later(runOf(task.id)) })
  assert.deepEqual(stall.map(s => s.action), ['stall-card'])
  assert.deepEqual(await ladder.reconcile({ now: later(runOf(task.id)) + 3_600_000 }), [], 'one card only')
  let open = (await cardsOf(task.id)).filter(c => c.status === 'open')
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'attention')
  assert.deepEqual(open[0].actions.map(x => x.id), ['nudge', 'park', 'drop'])
  assert.deepEqual((await taskOf(task.id)).whose_turn, { whose: 'captain', rule: 'rule:captain-card' })
  assert.deepEqual((await ladderEvents(task.id)).map(e => [e.payload.rung, e.payload.rule, e.payload.because]), [
    [1, 'ladder:nudge', 'rule:no-report'],
    [3, 'ladder:stall-card', 'rule:no-report']
  ])

  // Nudge again: one more turn, back on rung 1
  assert.equal((await post(`/api/cards/${open[0].id}/answer`, { action: 'nudge' })).statusCode, 200)
  await idleAfter(task.id, 3)
  assert.equal(runOf(task.id).ladder_rung, 1)
  await ladder.reconcile({ now: later(runOf(task.id)) })
  open = (await cardsOf(task.id)).filter(c => c.status === 'open')
  assert.equal(open.length, 1, 'a second stall is a new card')

  // Stop nudging: nothing more climbs
  await post(`/api/cards/${open[0].id}/answer`, { action: 'park' })
  assert.deepEqual(await ladder.reconcile({ now: later(runOf(task.id)) + 3_600_000 }), [])
  assert.ok((await taskOf(task.id)).events.some(e => e.type === 'ladder_parked'))

  // Real activity (a message from the human) starts the episode over
  await post(`/api/tasks/${task.id}/messages`, { text: 'carry on', key: 'k1' })
  await idleAfter(task.id, 4)
  assert.equal(runOf(task.id).ladder_rung, 0)
  assert.equal((await ladderEvents(task.id)).at(-1).type, 'ladder_reset')
})

test('never on the captain\'s turn: an open card or a stopped turn holds the ladder', { skip }, async () => {
  // A git repo: the turn's commit raises a merge card
  const repo = mkdtempSync(join(tmp, 'repo-'))
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
  const { task } = (await post('/api/tasks', { title: 'With commits', prompt: 'p', work_dir: repo, start: true })).json()
  await idleAfter(task.id, 1)
  assert.equal((await taskOf(task.id)).whose_turn.rule, 'rule:captain-card')
  assert.deepEqual((await ladder.reconcile({ now: later(runOf(task.id)) + 86_400_000 })).filter(s => s.taskId === task.id), [])

  // Stopped by the human
  process.env.FAKE_CLAUDE_MODE = 'hang'
  try {
    const dir = mkdtempSync(join(tmp, 'plain-'))
    const { task: hung } = (await post('/api/tasks', { title: 'Stopped', prompt: 'p', work_dir: dir, start: true })).json()
    const run = await waitFor(() => runOf(hung.id).claude_session_id && runOf(hung.id), 'session')
    await post(`/api/runs/${run.id}/stop`)
    await waitFor(() => runOf(hung.id).idle_since_ms, 'stop')
    assert.equal((await taskOf(hung.id)).whose_turn.rule, 'rule:stopped')
    assert.deepEqual((await ladder.reconcile({ now: later(runOf(hung.id)) + 86_400_000 })).filter(s => s.taskId === hung.id), [])
    assert.deepEqual(await ladderEvents(hung.id), [])
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
})

test('check_back puts the agent on the ladder; its next report resets it', { skip }, async () => {
  process.env.FAKE_CLAUDE_REPORT = 'check_back'
  try {
    const task = await startPlain('Checks back')
    await waitFor(async () => (await taskOf(task.id)).whose_turn.rule === 'rule:check-back', 'check-back report')
    assert.equal((await taskOf(task.id)).whose_turn.whose, 'worker')

    const steps = await ladder.reconcile({ now: later(runOf(task.id)) })
    assert.deepEqual(steps.filter(s => s.taskId === task.id).map(s => s.action), ['nudged'])
    await idleAfter(task.id, 2)
    assert.match(lastPrompt(), /You said you would check back/)
    // The nudge turn reported again: progress, so the ladder is back at the bottom
    await waitFor(() => runOf(task.id).ladder_rung === 0, 'reset by the report')
    const ev = await ladderEvents(task.id)
    assert.deepEqual(ev.map(e => e.type), ['ladder_climbed', 'ladder_reset'])
    assert.equal(ev[1].payload.because, 'reported')
  } finally {
    delete process.env.FAKE_CLAUDE_REPORT
  }
})

test('a failed turn raises one attention card: Retry / Continue / Drop', { skip }, async () => {
  const task = await startPlain('Breaks later')
  process.env.FAKE_CLAUDE_MODE = 'fail'
  try {
    await post(`/api/tasks/${task.id}/messages`, { text: 'now break', key: 'f1' })
    await idleAfter(task.id, 2)
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
  assert.equal(runOf(task.id).status, 'failed')
  const [card] = (await cardsOf(task.id)).filter(c => c.status === 'open')
  assert.equal(card.kind, 'attention')
  assert.match(card.title, /turn failed/)
  assert.deepEqual(card.actions.map(a => a.id), ['retry', 'continue', 'drop'])
  assert.deepEqual((await taskOf(task.id)).whose_turn, { whose: 'captain', rule: 'rule:captain-card' })
  assert.deepEqual((await ladder.reconcile({ now: Date.now() + 86_400_000 })).filter(s => s.taskId === task.id), [])

  // Continue: the same session carries on
  const res = (await post(`/api/cards/${card.id}/answer`, { action: 'continue' })).json()
  assert.equal(res.outcome.ok, true)
  await idleAfter(task.id, 3)
  assert.match(lastPrompt(), /last turn ended with an error/)
  assert.equal(runOf(task.id).status, 'completed')

  // A task that fails on its first turn has no session: Retry or Drop
  process.env.FAKE_CLAUDE_MODE = 'fail'
  let failing
  try {
    const dir = mkdtempSync(join(tmp, 'plain-'))
    failing = (await post('/api/tasks', { title: 'Fails at once', prompt: 'p', work_dir: dir, start: true })).json().task
    await waitFor(async () => (await cardsOf(failing.id)).some(c => c.status === 'open'), 'failed card')
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
  const [first] = (await cardsOf(failing.id)).filter(c => c.status === 'open')
  assert.deepEqual(first.actions.map(a => a.id), ['retry', 'drop'])
  await post(`/api/cards/${first.id}/answer`, { action: 'drop' })
  const dropped = await taskOf(failing.id)
  assert.equal(dropped.status, 'dropped')
  assert.equal(dropped.closed_reason, 'turn failed')
})

test('boot: a run cut off by a restart is resumed through the ladder; one without a session is failed', { skip }, async () => {
  const db = getDb()
  const make = (title, sessionId) => {
    const dir = mkdtempSync(join(tmp, 'plain-'))
    const task = tasks.createTask({ title, prompt: 'p', work_dir: dir })
    const runId = `run-${title.replace(/\W/g, '')}`
    db.prepare(`INSERT INTO runs (id, task_id, status, pid, worktree_path, claude_session_id, turns, report_token)
                VALUES (?, ?, 'running', 4242, ?, ?, 1, 'tok')`).run(runId, task.id, dir, sessionId)
    tasks.markStarted(task.id, { runId, branch: null })
    return { task, runId }
  }
  const resumable = make('Cut off', 'fake-session-9')
  const lost = make('Cut off early', null)

  const changed = reconcileAfterRestart()
  assert.deepEqual(changed.map(c => c.status).sort(), ['failed', 'interrupted'])
  assert.deepEqual((await taskOf(resumable.task.id)).whose_turn, { whose: 'worker', rule: 'rule:turn-interrupted' })
  assert.deepEqual((await taskOf(lost.task.id)).whose_turn, { whose: 'captain', rule: 'rule:turn-failed' })

  // No idle limit for a cut-off run: the next tick resumes it
  const steps = (await ladder.reconcile({ now: Date.now() })).filter(s => s.taskId === resumable.task.id)
  assert.deepEqual(steps.map(s => s.action), ['nudged'])
  await idleAfter(resumable.task.id, 2)
  const args = JSON.parse(execFileSync('cat', [argsFile]).toString())
  assert.equal(args[args.indexOf('--resume') + 1], 'fake-session-9')
  assert.match(lastPrompt(), /restarted while you were working/)
  assert.equal(runOf(resumable.task.id).status, 'completed')

  // The failed one is left to the human
  assert.deepEqual((await ladder.reconcile({ now: Date.now() + 86_400_000 })).filter(s => s.taskId === lost.task.id), [])
})
