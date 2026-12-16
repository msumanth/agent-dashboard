import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const skip = process.platform === 'win32' ? 'fake claude script needs a POSIX shebang' : false

process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.TASKBOARD_DB = ':memory:'
process.env.CLAUDE_BIN = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
process.env.FAKE_CLAUDE_MODE = 'edit'

const { buildApp } = await import('../src/app.js')
const { whoseTurn, RULES } = await import('../src/inbox/whoseTurn.js')
const inbox = await import('../src/inbox/inboxService.js')
const tasks = await import('../src/tasks/taskService.js')
const { setReportApiBase, REPORT_TOOL, REPORT_SERVER_PATH } = await import('../src/mcp/config.js')
const { getDb } = await import('../src/db.js')

let app, tmp, port, argsFile

const freePort = () => new Promise(resolve => {
  const srv = createServer().listen(0, '127.0.0.1', () => {
    const { port } = srv.address()
    srv.close(() => resolve(port))
  })
})

const inject = opts => app.inject({ ...opts, headers: { host: `127.0.0.1:${port}`, ...opts.headers } })
const post = (url, payload, headers) => inject({ method: 'POST', url, payload, headers })
const get = url => inject({ method: 'GET', url })

async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error(`timed out waiting for ${what}`)
}

const runOf = async id => (await get(`/api/runs/${id}`)).json()
const taskOf = async id => (await get(`/api/tasks/${id}`)).json()
const idle = async runId => waitFor(async () => {
  const r = await runOf(runId)
  return !['running', 'pending'].includes(r.status) && r
}, `run ${runId} to end`)
const lastArgs = () => JSON.parse(readFileSync(argsFile, 'utf8'))
const promptOf = args => args[args.indexOf('-p') + 1]

function makeRepo() {
  const repo = mkdtempSync(join(tmp, 'repo-'))
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
  return repo
}

async function startTask(extra = {}) {
  const res = await post('/api/tasks', { title: 'Steer me', prompt: 'write hello.txt', work_dir: makeRepo(), start: true, ...extra })
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'taskboard-inbox-'))
  argsFile = join(tmp, 'args.json')
  process.env.FAKE_CLAUDE_ARGS_FILE = argsFile
  port = await freePort()
  app = await buildApp({ logger: false, port })
  await app.listen({ port, host: '127.0.0.1' })
  setReportApiBase(`http://127.0.0.1:${port}`)
})

after(async () => {
  setReportApiBase(null)
  await app?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

// --- the rule, as a table ---

test('whose turn: the first matching row of the table decides, and names its rule', () => {
  const report = (kind, answered = false) => ({ kind, answered })
  const table = [
    [{ taskStatus: 'done', running: true }, 'nobody', 'rule:closed'],
    [{ taskStatus: 'dropped' }, 'nobody', 'rule:closed'],
    [{ taskStatus: 'open' }, 'captain', 'rule:not-started'],
    [{ taskStatus: 'open', startPolicy: 'when-ready', gate: 'captain' }, 'captain', 'rule:held'],
    [{ taskStatus: 'open', startPolicy: 'when-ready', blockersOpen: 1, deadWaits: 1 }, 'captain', 'rule:dead-wait'],
    [{ taskStatus: 'open', startPolicy: 'when-ready', blockersOpen: 2 }, 'nobody', 'rule:waiting-on-blockers'],
    [{ taskStatus: 'open', startPolicy: 'on-request', blockersOpen: 2 }, 'captain', 'rule:not-started'],
    [{ taskStatus: 'open', startPolicy: 'when-ready' }, 'host', 'rule:ready-to-start'],
    [{ taskStatus: 'active', gate: 'captain', running: true }, 'worker', 'rule:worker-running'],
    [{ running: true, openCards: 2, report: report('needs_captain') }, 'worker', 'rule:worker-running'],
    [{ lastTurn: 'completed', report: report('needs_captain'), openCards: 1 }, 'captain', 'rule:needs-captain'],
    [{ lastTurn: 'completed', report: report('needs_captain', true), pendingSteers: 1 }, 'host', 'rule:steer-queued'],
    [{ lastTurn: 'completed', pendingSteers: 1, openCards: 1 }, 'host', 'rule:steer-queued'],
    [{ lastTurn: 'failed', pendingSteers: 1 }, 'captain', 'rule:turn-failed'],
    [{ lastTurn: 'stopped', pendingSteers: 1 }, 'captain', 'rule:stopped'],
    [{ lastTurn: 'completed', openCards: 1, report: report('finished') }, 'captain', 'rule:captain-card'],
    [{ lastTurn: 'completed', report: report('finished') }, 'captain', 'rule:finished'],
    [{ lastTurn: 'completed', report: report('stop') }, 'captain', 'rule:worker-stop'],
    [{ lastTurn: 'completed', report: report('check_back') }, 'worker', 'rule:check-back'],
    [{ lastTurn: 'interrupted', pendingSteers: 2 }, 'worker', 'rule:turn-interrupted'],
    [{ lastTurn: 'interrupted', openCards: 1 }, 'captain', 'rule:captain-card'],
    [{ lastTurn: 'failed' }, 'captain', 'rule:turn-failed'],
    [{ lastTurn: 'stopped' }, 'captain', 'rule:stopped'],
    [{ lastTurn: 'completed' }, 'worker', 'rule:no-report'],
    [{}, 'captain', 'rule:idle'],
  ]
  for (const [facts, whose, rule] of table) {
    assert.deepEqual(whoseTurn(facts), { whose, rule }, JSON.stringify(facts))
  }
  // Every rule is reachable from the table above
  assert.deepEqual(new Set(table.map(r => r[2])), new Set(RULES.map(r => r.name)))
})

// --- the inbox ---

test('inbox: one row per key, delivered then acked or returned, unacked rows return after a restart', () => {
  const task = tasks.createTask({ title: 'I', prompt: 'p', work_dir: '/nowhere' })
  const lane = inbox.workerLane('run-x')
  const a = inbox.enqueue({ lane, key: 'k-a', taskId: task.id, kind: 'steer', sender: 'user', body: { text: 'one' } })
  const again = inbox.enqueue({ lane, key: 'k-a', taskId: task.id, kind: 'steer', sender: 'user', body: { text: 'changed' } })
  assert.equal(a.created, true)
  assert.equal(again.created, false)
  assert.equal(again.row.seq, a.row.seq)
  assert.equal(again.row.body.text, 'one', 'the first copy is kept')
  assert.throws(() => inbox.enqueue({ lane: 'other', key: 'k-a', kind: 'steer', sender: 'user' }), /another lane/)
  const b = inbox.enqueue({ lane, key: 'k-b', kind: 'steer', sender: 'user', body: { text: 'two' } })

  assert.deepEqual(inbox.pending(lane).map(r => r.seq), [a.row.seq, b.row.seq])
  assert.equal(inbox.markDelivered([a.row.seq, b.row.seq], 'turn:1'), 2)
  assert.equal(inbox.markDelivered([a.row.seq], 'turn:2'), 0, 'a delivered row is not handed out twice')
  assert.deepEqual(inbox.pending(lane), [])
  assert.deepEqual(inbox.returnDelivery(lane, 'turn:1'), [a.row.seq, b.row.seq])
  assert.equal(inbox.pending(lane).length, 2)

  inbox.markDelivered([a.row.seq], 'turn:3')
  assert.deepEqual(inbox.ackDelivery(lane, 'turn:3'), [a.row.seq])
  inbox.markDelivered([b.row.seq], 'turn:4')
  assert.equal(inbox.returnUnacked(), 1, 'b was handed to a turn that never finished')
  assert.deepEqual(inbox.pending(lane).map(r => r.seq), [b.row.seq])
  assert.ok(inbox.get(a.row.seq).acked_at)
})

// --- the report tool ---

test('report server speaks MCP: lists the typed report tool and forwards calls with the run token', { skip }, async () => {
  // A run to report on, with a token (no agent needed)
  const task = tasks.createTask({ title: 'R', prompt: 'p', work_dir: '/nowhere' })
  getDb().prepare(`INSERT INTO runs (id, task_id, status, report_token, turns) VALUES ('run-mcp', ?, 'completed', 'secret', 1)`).run(task.id)

  const child = spawn(process.execPath, [REPORT_SERVER_PATH], {
    env: { ...process.env, TASKBOARD_REPORT_URL: `http://127.0.0.1:${port}/api/runs/run-mcp/report`, TASKBOARD_REPORT_TOKEN: 'secret' },
    stdio: ['pipe', 'pipe', 'inherit']
  })
  const replies = new Map()
  createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); replies.get(m.id)?.(m) })
  let id = 0
  const rpc = (method, params) => new Promise(resolve => {
    const n = ++id
    replies.set(n, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
  })
  try {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } })
    assert.equal(init.result.serverInfo.name, 'taskboard')
    const { result: { tools } } = await rpc('tools/list', {})
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'report')
    assert.deepEqual(tools[0].inputSchema.properties.kind.enum, ['finished', 'needs_captain', 'check_back', 'stop'])

    const ok = await rpc('tools/call', { name: 'report', arguments: { kind: 'finished', summary: 'All tests pass.' } })
    assert.equal(ok.result.isError, undefined, JSON.stringify(ok))
    const bad = await rpc('tools/call', { name: 'report', arguments: { kind: 'done-ish', summary: 'x' } })
    assert.equal(bad.result.isError, true)
    assert.match(bad.result.content[0].text, /kind must be one of/)
    assert.equal((await rpc('nope/method', {})).error.code, -32601)
  } finally {
    child.stdin.end()
  }

  const { items } = (await get(`/api/inbox?task_id=${task.id}`)).json()
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].body, { kind: 'finished', summary: 'All tests pass.', options: null })
  assert.equal(items[0].turn, 1)
  assert.equal((await taskOf(task.id)).events.find(e => e.type === 'reported').payload.kind, 'finished')
})

test('report endpoint: refuses a wrong token and bad fields; the same key is stored once', async () => {
  const task = tasks.createTask({ title: 'R2', prompt: 'p', work_dir: '/nowhere' })
  getDb().prepare(`INSERT INTO runs (id, task_id, status, report_token, turns) VALUES ('run-ep', ?, 'completed', 'tok', 1)`).run(task.id)
  const url = '/api/runs/run-ep/report'
  const h = { 'x-taskboard-report-token': 'tok' }
  assert.equal((await post(url, { kind: 'finished', summary: 's' })).statusCode, 403)
  assert.equal((await post(url, { kind: 'finished', summary: 's' }, { 'x-taskboard-report-token': 'tox' })).statusCode, 403)
  assert.equal((await post('/api/runs/nope/report', { kind: 'finished', summary: 's' }, h)).statusCode, 404)
  assert.equal((await post(url, { kind: 'finished' }, h)).statusCode, 400)
  assert.equal((await post(url, { kind: 'finished', summary: 's', options: ['a', 'b'] }, h)).statusCode, 400, 'options only with needs_captain')
  assert.equal((await post(url, { kind: 'needs_captain', summary: 's', options: ['a'] }, h)).statusCode, 400)

  const first = (await post(url, { kind: 'check_back', summary: 'Waiting on CI', key: 'k1' }, h)).json()
  const second = (await post(url, { kind: 'check_back', summary: 'Waiting on CI', key: 'k1' }, h)).json()
  assert.equal(first.created, true)
  assert.equal(second.created, false)
  assert.equal(second.seq, first.seq)
  assert.equal((await get(`/api/inbox?task_id=${task.id}`)).json().items.length, 1)
  // Task never started, so it is open: still the captain's turn to start it
  assert.deepEqual((await taskOf(task.id)).whose_turn, { whose: 'captain', rule: 'rule:not-started' })

  // The captain reads it
  const { unacked } = (await get('/api/inbox')).json()
  assert.ok(unacked >= 1)
  const acked = (await post('/api/inbox/ack', { seqs: [first.seq] })).json()
  assert.equal(acked.acked, 1)
  assert.equal(acked.unacked, unacked - 1)
  assert.equal((await post('/api/inbox/ack', { seqs: ['x'] })).statusCode, 400)
})

test('an agent turn gets the report tool; needs_captain raises a card and the choice goes back as its next turn', { skip }, async () => {
  process.env.FAKE_CLAUDE_REPORT = JSON.stringify({ kind: 'needs_captain', summary: 'Use SQLite or Postgres?', options: ['SQLite', 'Postgres'] })
  try {
    const { task, run } = await startTask({ allowed_tools: ['Write'] })
    await idle(run.id)

    const args = lastArgs()
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1])
    assert.equal(config.mcpServers.taskboard.env.TASKBOARD_REPORT_URL, `http://127.0.0.1:${port}/api/runs/${run.id}/report`)
    assert.ok(config.mcpServers.taskboard.env.TASKBOARD_REPORT_TOKEN.length >= 32)
    assert.equal(args[args.indexOf('--allowedTools') + 1], `Write,${REPORT_TOOL}`)
    assert.match(args[args.indexOf('--append-system-prompt') + 1], /report/)

    // The report is in the captain's lane and on the timeline; a card asks the question
    const { items } = (await get(`/api/inbox?task_id=${task.id}`)).json()
    assert.equal(items[0].body.kind, 'needs_captain')
    const t = await taskOf(task.id)
    assert.deepEqual(t.whose_turn, { whose: 'captain', rule: 'rule:needs-captain' })
    assert.deepEqual(t.events.filter(e => e.type === 'whose_turn').at(-1).payload, { whose: 'captain', rule: 'rule:needs-captain' })
    const cards = (await get(`/api/cards?status=open&task_id=${task.id}`)).json()
    const ask = cards.find(c => c.key === `ask:${items[0].seq}`)
    assert.equal(ask.kind, 'decision')
    assert.equal(ask.title, 'The agent asks: Use SQLite or Postgres?')
    assert.deepEqual(ask.actions.map(a => [a.label, !!a.default]), [['SQLite', true], ['Postgres', false]])

    // Clicking a choice sends it to the agent as the next turn of the same session
    process.env.FAKE_CLAUDE_REPORT = 'finished'
    assert.equal((await post(`/api/cards/${ask.id}/answer`, { action: 'option-2' })).statusCode, 200)
    await waitFor(async () => (await runOf(run.id)).turns === 2, 'second turn')
    await idle(run.id)
    const next = lastArgs()
    assert.equal(next[next.indexOf('--resume') + 1], 'fake-session-1')
    assert.match(promptOf(next), /answered your question \("Use SQLite or Postgres\?"\): Postgres/)
    const after = await taskOf(task.id)
    // The merge card from the first turn is up again after the second
    assert.equal(after.whose_turn.whose, 'captain')
    assert.ok(after.events.some(e => e.type === 'messages_delivered'))
    const lane = (await get(`/api/tasks/${task.id}/messages`)).json()
    assert.equal(lane.length, 1)
    assert.ok(lane[0].acked_at, 'the turn that carried the answer completed, so it is acked')
  } finally {
    delete process.env.FAKE_CLAUDE_REPORT
  }
})

// --- steering ---

test('messages written during a turn wait for it to end, then go out together as one turn', { skip }, async () => {
  process.env.FAKE_CLAUDE_DELAY_MS = '600'
  const { task, run } = await startTask()
  process.env.FAKE_CLAUDE_DELAY_MS = '0'
  await waitFor(async () => (await runOf(run.id)).status === 'running', 'running')

  const one = (await post(`/api/tasks/${task.id}/messages`, { text: 'also add a README', key: 'm1' })).json()
  assert.equal(one.delivered, false)
  assert.equal(one.queued, true)
  const dup = (await post(`/api/tasks/${task.id}/messages`, { text: 'also add a README', key: 'm1' })).json()
  assert.equal(dup.created, false, 'same key: stored once')
  await post(`/api/tasks/${task.id}/messages`, { text: 'and keep it short', key: 'm2' })
  assert.equal((await taskOf(task.id)).pending_steers, 2)
  assert.deepEqual((await taskOf(task.id)).whose_turn, { whose: 'worker', rule: 'rule:worker-running' })

  // When the first turn ends, both go out as the second turn
  await waitFor(async () => (await runOf(run.id)).turns === 2, 'second turn')
  await idle(run.id)
  const prompt = promptOf(lastArgs())
  assert.match(prompt, /^Messages from the captain while you were working/)
  assert.match(prompt, /1\. also add a README\n2\. and keep it short/)
  const lane = (await get(`/api/tasks/${task.id}/messages`)).json()
  assert.equal(lane.length, 2)
  assert.ok(lane.every(r => r.acked_at && r.delivery_ref === 'turn:2'))

  // Idle now: a new message is delivered at once
  const now = (await post(`/api/tasks/${task.id}/messages`, { text: 'one more thing' })).json()
  assert.equal(now.delivered, true)
  await waitFor(async () => (await runOf(run.id)).turns === 3, 'third turn')
  await idle(run.id)
  assert.equal(promptOf(lastArgs()), 'one more thing')
})

test('after a stopped turn, queued messages wait for the human; messages to a closed task are refused', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang'
  try {
    const { task, run } = await startTask()
    await waitFor(async () => (await runOf(run.id)).claude_session_id, 'the session to start')
    await post(`/api/tasks/${task.id}/messages`, { text: 'when you are done, add tests' })
    await post(`/api/runs/${run.id}/stop`)
    await idle(run.id)
    assert.equal((await runOf(run.id)).turns, 1, 'not delivered after a stop')
    const t = await taskOf(task.id)
    assert.equal(t.pending_steers, 1)
    assert.deepEqual(t.whose_turn, { whose: 'captain', rule: 'rule:stopped' })

    process.env.FAKE_CLAUDE_MODE = 'edit'
    const res = (await post(`/api/tasks/${task.id}/messages/deliver`)).json()
    assert.equal(res.delivered, 1)
    await waitFor(async () => (await runOf(run.id)).turns === 2, 'delivered turn')
    await idle(run.id)
    assert.equal(promptOf(lastArgs()), 'when you are done, add tests')

    await post(`/api/tasks/${task.id}/done`)
    const refused = await post(`/api/tasks/${task.id}/messages`, { text: 'hello?' })
    assert.equal(refused.statusCode, 409)
    assert.equal((await post(`/api/tasks/${task.id}/messages`, { text: '  ' })).statusCode, 400)
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
})
