import { test, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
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
process.env.TASKBOARD_IDLE_NUDGE_MS = '60000'
process.env.TASKBOARD_STALL_CARD_MS = '120000'
delete process.env.TASKBOARD_ORCHESTRATOR
delete process.env.TASKBOARD_ORCHESTRATOR_MODEL

const tmp = mkdtempSync(join(tmpdir(), 'taskboard-orch-'))
process.env.TASKBOARD_ORCHESTRATOR_DIR = join(tmp, 'orchestrator')
const orchArgsFile = join(tmp, 'orch-args.json')
const workerArgsFile = join(tmp, 'worker-args.json')
process.env.FAKE_CLAUDE_ORCH_ARGS_FILE = orchArgsFile
process.env.FAKE_CLAUDE_ARGS_FILE = workerArgsFile

const { buildApp } = await import('../src/app.js')
const ladder = await import('../src/inbox/ladder.js')
const tasks = await import('../src/tasks/taskService.js')
const { setReportApiBase } = await import('../src/mcp/config.js')
const { getDb } = await import('../src/db.js')
const { getActiveRuns } = await import('../src/agents.js')

let app, port, project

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

const state = async () => (await get('/api/orchestrator')).json()
const argsOf = file => JSON.parse(readFileSync(file, 'utf8'))
const flag = (args, name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const promptOf = args => flag(args, '-p')

let msgN = 0
/** Send the captain's message with the orchestrator's scripted tool calls; wait for its turn to end. */
async function say(text, calls = []) {
  process.env.FAKE_CLAUDE_TOOLS = JSON.stringify(calls)
  const before = (await state()).feed.length
  const res = await post('/api/orchestrator/messages', { text, key: `m${++msgN}` })
  assert.equal(res.statusCode, 200, res.body)
  await waitFor(async () => { const s = await state(); return !s.running && s.queued === 0 && s.feed.length > before + 1 }, 'the first mate\'s turn')
  return state()
}

const runOf = id => ({ ...getDb().prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(id) })

before(async () => {
  project = mkdtempSync(join(tmp, 'project-'))
  port = await freePort()
  app = await buildApp({ logger: false, port })
  await app.listen({ port, host: '127.0.0.1' })
  setReportApiBase(`http://127.0.0.1:${port}`)
  // A template makes the project folder known to the first mate
  await post('/api/templates', { title: 'Project', prompt: 'p', work_dir: project })
})

afterEach(async () => {
  await waitFor(() => getActiveRuns().length === 0 && !getDb().prepare(`SELECT 1 FROM inbox WHERE lane = 'orchestrator' AND acked_at IS NULL`).get(), 'quiet')
  for (const t of tasks.listTasks({ statuses: ['active', 'open'] })) tasks.closeTask(t.id, 'done')
})

after(async () => {
  setReportApiBase(null)
  await app?.close()
  rmSync(tmp, { recursive: true, force: true })
})

test('off by default: messages are refused and nothing runs', { skip }, async () => {
  const s = await state()
  assert.equal(s.enabled, false)
  assert.equal(s.env_default, false)
  const res = await post('/api/orchestrator/messages', { text: 'hello' })
  assert.equal(res.statusCode, 409)
  assert.match(res.json().error, /off/)
  assert.equal((await post('/api/orchestrator/settings', { enabled: 'yes' })).statusCode, 400)
  // Its tool endpoint needs the token
  assert.equal((await post('/api/orchestrator/tool', { name: 'answer', arguments: { text: 'x' } })).statusCode, 403)
})

test('one jailed session: only firstmate tools, resumed across messages, model only when set', { skip }, async () => {
  assert.equal((await post('/api/orchestrator/settings', { enabled: true })).json().enabled, true)

  let s = await say('what is going on?', [{ name: 'list_tasks', arguments: {} }, { name: 'answer', arguments: { text: 'Nothing yet.' } }])
  assert.ok(s.feed.some(f => f.kind === 'message' && f.text === 'what is going on?'))
  assert.equal(s.feed.filter(f => f.kind === 'answer').at(-1).text, 'Nothing yet.')

  const args = argsOf(orchArgsFile)
  assert.ok(args.includes('--strict-mcp-config'))
  assert.equal(flag(args, '--tools'), '', 'no built-in tools')
  for (const t of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch']) assert.ok(flag(args, '--disallowedTools').split(',').includes(t), t)
  assert.deepEqual(flag(args, '--allowedTools').split(','),
    ['list_tasks', 'get_task', 'spawn_worker', 'steer_worker', 'emit_card', 'answer'].map(n => `mcp__firstmate__${n}`))
  assert.deepEqual(Object.keys(JSON.parse(flag(args, '--mcp-config')).mcpServers), ['firstmate'])
  assert.ok(!args.includes('--model'))
  assert.ok(!args.includes('--resume'), 'the first message starts the conversation')
  assert.match(flag(args, '--append-system-prompt'), /exactly one move/)
  const prompt = promptOf(args)
  assert.match(prompt, /<context>[\s\S]*Project folders: .*project-/)
  assert.match(prompt, /The captain says:\n> what is going on\?/)
  assert.match(prompt, /Make exactly one move/)

  // The next message resumes the same session; a model is passed when configured
  process.env.TASKBOARD_ORCHESTRATOR_MODEL = 'some-model'
  try {
    await say('and now?', [{ name: 'answer', arguments: { text: 'Still nothing.' } }])
  } finally {
    delete process.env.TASKBOARD_ORCHESTRATOR_MODEL
  }
  const again = argsOf(orchArgsFile)
  assert.equal(flag(again, '--resume'), 'fake-session-1')
  assert.equal(flag(again, '--model'), 'some-model')
  assert.equal((await state()).has_session, true)
})

test('one move per message: a second move is refused, reads are free', { skip }, async () => {
  const s = await say('two things', [
    { name: 'list_tasks', arguments: {} },
    { name: 'answer', arguments: { text: 'First.' } },
    { name: 'answer', arguments: { text: 'Second.' } }
  ])
  const answers = s.feed.filter(f => f.kind === 'answer').map(f => f.text)
  assert.equal(answers.at(-1), 'First.')
  assert.ok(!answers.includes('Second.'))
})

test('spawn_worker: the captain\'s words come first in the brief; steer_worker messages the worker', { skip }, async () => {
  let s = await say('please add a hello file', [{
    name: 'spawn_worker',
    arguments: { captain_words: 'please add a hello file', title: 'Hello file', goal: 'hello.txt exists', work_dir: project }
  }])
  const move = s.feed.filter(f => f.kind === 'move').at(-1)
  assert.match(move.text, /Started a worker: Hello file \(started\)/)
  const task = (await get(`/api/tasks/${move.task_id}`)).json()
  assert.match(task.prompt, /^The captain's words \(they outrank everything below\):\n> please add a hello file\n\nGoal: hello.txt exists/)
  assert.ok(task.events.some(e => e.type === 'created' && e.actor === 'orchestrator'))
  assert.equal(task.events.find(e => e.type === 'turn_started').actor, 'orchestrator')
  await waitFor(() => runOf(task.id).status === 'completed', 'the worker\'s turn')

  // A folder that is not a known project is refused
  s = await say('work in /etc', [{ name: 'spawn_worker', arguments: { title: 'Nope', goal: 'x', work_dir: '/etc' } }])
  assert.equal(s.feed.filter(f => f.kind === 'move').length, 1, 'no second worker')
  assert.match(s.feed.at(-1).text, /No move|without a move/)

  await say('tell it to add a date', [{ name: 'steer_worker', arguments: { task_id: task.id.slice(0, 8), text: 'Add today\'s date too.' } }])
  await waitFor(() => runOf(task.id).turns === 2 && runOf(task.id).status === 'completed', 'the steered turn')
  assert.equal(promptOf(argsOf(workerArgsFile)), 'The first mate says: Add today\'s date too.')
  const t2 = (await get(`/api/tasks/${task.id}`)).json()
  assert.equal(t2.events.filter(e => e.type === 'turn_started').at(-1).actor, 'orchestrator')
})

test('emit_card: a decision with the host\'s buttons; the captain\'s click goes back to the first mate', { skip }, async () => {
  const s = await say('should we ship?', [{
    name: 'emit_card', arguments: { kind: 'decision', title: 'Ship it?', body: 'Tests pass.', options: ['Ship', 'Wait'] }
  }])
  const card = (await get('/api/cards')).json().find(c => c.id === s.feed.at(-2).card_id || c.title === 'Ship it?')
  assert.equal(card.kind, 'decision')
  assert.equal(card.author, 'orchestrator')
  assert.deepEqual(card.actions.map(a => [a.id, a.label, !!a.default]), [['option-1', 'Ship', true], ['option-2', 'Wait', false]])

  process.env.FAKE_CLAUDE_TOOLS = JSON.stringify([{ name: 'answer', arguments: { text: 'Shipping.' } }])
  await post(`/api/cards/${card.id}/answer`, { action: 'option-2' })
  await waitFor(async () => (await state()).feed.some(f => f.kind === 'answer' && f.text === 'Shipping.'), 'the card answer turn')
  assert.match(promptOf(argsOf(orchArgsFile)), /The captain answered your card "Ship it\?": Wait/)
})

test('a failed turn keeps the message; it goes out again with the next one', { skip }, async () => {
  process.env.FAKE_CLAUDE_TOOLS = JSON.stringify([{ name: 'no_such_tool', arguments: {} }])
  await post('/api/orchestrator/messages', { text: 'first try', key: 'fail-1' })
  await waitFor(async () => (await state()).feed.some(f => f.kind === 'error'), 'the failure')
  assert.equal((await state()).queued, 1)

  await say('second try', [{ name: 'answer', arguments: { text: 'Got both.' } }])
  const prompt = promptOf(argsOf(orchArgsFile))
  assert.match(prompt, /Several things came in, oldest first:[\s\S]*first try[\s\S]*second try/)
})

test('ladder rung 2: a stalled worker wakes the first mate before the stall card', { skip }, async () => {
  const { task } = (await post('/api/tasks', { title: 'Quiet', prompt: 'p', work_dir: mkdtempSync(join(tmp, 'plain-')), start: true })).json()
  await waitFor(() => runOf(task.id).idle_since_ms, 'first turn')
  const later = () => { const r = runOf(task.id); return Math.max(r.idle_since_ms, r.ladder_at_ms || 0) + 10 * 60_000 }

  assert.deepEqual((await ladder.reconcile({ now: later() })).filter(s => s.taskId === task.id).map(s => s.action), ['nudged'])
  await waitFor(() => runOf(task.id).turns === 2 && runOf(task.id).idle_since_ms, 'nudge turn')

  process.env.FAKE_CLAUDE_TOOLS = JSON.stringify([{ name: 'emit_card', arguments: { kind: 'note', title: 'Quiet is stuck', task_id: task.id } }])
  assert.deepEqual((await ladder.reconcile({ now: later() })).filter(s => s.taskId === task.id).map(s => s.action), ['woke'])
  await waitFor(async () => (await state()).feed.some(f => f.kind === 'move' && /Quiet is stuck/.test(f.text)), 'the wake turn')
  assert.match(promptOf(argsOf(orchArgsFile)), /Wake from the host's idle ladder: task .{8} "Quiet" ended its turn without reporting/)
  assert.equal(runOf(task.id).ladder_rung, 2)

  // The first mate's note is the captain's card now; once it is put away, the stall card follows
  const note = (await get(`/api/cards?task_id=${task.id}`)).json().find(c => c.title === 'Quiet is stuck')
  await post(`/api/cards/${note.id}/dismiss`)
  assert.deepEqual((await ladder.reconcile({ now: later() })).filter(s => s.taskId === task.id).map(s => s.action), ['stall-card'])
  const types = (await get(`/api/tasks/${task.id}`)).json().events.filter(e => e.type === 'ladder_climbed').map(e => e.payload.rule)
  assert.deepEqual(types, ['ladder:nudge', 'ladder:wake', 'ladder:stall-card'])
})

test('turned off: the ladder goes from the nudge straight to the card', { skip }, async () => {
  await post('/api/orchestrator/settings', { enabled: false })
  const { task } = (await post('/api/tasks', { title: 'Quiet 2', prompt: 'p', work_dir: mkdtempSync(join(tmp, 'plain-')), start: true })).json()
  await waitFor(() => runOf(task.id).idle_since_ms, 'first turn')
  const later = () => { const r = runOf(task.id); return Math.max(r.idle_since_ms, r.ladder_at_ms || 0) + 10 * 60_000 }
  await ladder.reconcile({ now: later() })
  await waitFor(() => runOf(task.id).turns === 2 && runOf(task.id).idle_since_ms, 'nudge turn')
  assert.deepEqual((await ladder.reconcile({ now: later() })).filter(s => s.taskId === task.id).map(s => s.action), ['stall-card'])
})
