import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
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
const tasks = await import('../src/tasks/taskService.js')
const dispatcher = await import('../src/tasks/dispatcher.js')
const { getDb } = await import('../src/db.js')

let app, tmp

const inject = opts => app.inject({ ...opts, headers: { host: '127.0.0.1:3001', ...opts.headers } })
const post = (url, payload) => inject({ method: 'POST', url, payload })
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

function makeRepo() {
  const repo = mkdtempSync(join(tmp, 'repo-'))
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
  return repo
}

const spec = (title, work_dir = '/nowhere') => ({ title, prompt: `do ${title}`, work_dir })
const taskOf = async id => (await get(`/api/tasks/${id}`)).json()
const runsOf = id => getDb().prepare('SELECT * FROM runs WHERE task_id = ?').all(id)
const eventTypes = async id => (await taskOf(id)).events.map(e => e.type)

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'taskboard-graph-'))
  app = await buildApp({ logger: false, port: 3001 })
})

after(async () => {
  dispatcher.setEnabled(true)
  await app?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

// --- the ready query, without starting anything ---

test('ready query: when-ready, no gate, every blocker done; a dropped blocker is a dead wait', () => {
  dispatcher.setEnabled(false)
  try {
    const ids = () => new Set(tasks.readyTasks().map(t => t.id))
    const plain = tasks.createTask(spec('plain'), { startPolicy: 'when-ready' })
    const onRequest = tasks.createTask(spec('on request'))
    const held = tasks.createTask(spec('held'), { startPolicy: 'when-ready', gate: 'captain' })
    const a = tasks.createTask(spec('a'))
    const b = tasks.createTask(spec('b'))
    const waits = tasks.createTask(spec('waits on a and b'), { startPolicy: 'when-ready', blockedBy: [a.id, b.id] })
    const c = tasks.createTask(spec('c'))
    const dead = tasks.createTask(spec('waits on c'), { startPolicy: 'when-ready', blockedBy: [c.id] })

    let ready = ids()
    assert.ok(ready.has(plain.id))
    for (const t of [onRequest, held, a, b, waits, c, dead]) assert.ok(!ready.has(t.id), t.title)

    tasks.closeTask(a.id, 'done')
    assert.ok(!ids().has(waits.id), 'one blocker still open')
    assert.deepEqual(tasks.getTask(waits.id).readiness, { ready: false, waiting_on: [b.id], dead_waits: [] })
    tasks.closeTask(b.id, 'done')
    assert.ok(ids().has(waits.id), 'every blocker done')
    assert.equal(tasks.getTask(waits.id).readiness.ready, true)

    tasks.closeTask(c.id, 'dropped')
    assert.ok(!ids().has(dead.id), 'a dropped blocker never clears readiness')
    assert.deepEqual(tasks.getTask(dead.id).readiness.dead_waits, [c.id])
    assert.deepEqual(tasks.getTask(dead.id).whose_turn, { whose: 'captain', rule: 'rule:dead-wait' })

    tasks.setGate(held.id, null)
    assert.ok(ids().has(held.id), 'released')
    tasks.setStartPolicy(onRequest.id, 'when-ready')
    assert.ok(ids().has(onRequest.id))

    // Started or closed tasks are never ready; older first
    tasks.closeTask(plain.id, 'dropped')
    const order = tasks.readyTasks().map(t => t.id)
    assert.ok(!order.includes(plain.id))
    assert.ok(order.indexOf(onRequest.id) < order.indexOf(held.id), 'created first, listed first')
  } finally {
    // Leave nothing ready behind for the tests that start agents
    for (const t of tasks.readyTasks()) tasks.closeTask(t.id, 'dropped')
    dispatcher.setEnabled(true)
  }
})

test('links: no cycles in blocks, no self-links, blocks only hold open tasks, one basis; each on both timelines', async () => {
  dispatcher.setEnabled(false)
  try {
    const a = tasks.createTask(spec('A'))
    const b = tasks.createTask(spec('B'))
    const c = tasks.createTask(spec('C'))
    assert.equal(tasks.addLink(a.id, b.id, 'blocks').added, true)
    assert.equal(tasks.addLink(a.id, b.id, 'blocks').added, false, 'already there')
    tasks.addLink(b.id, c.id, 'blocks')
    assert.throws(() => tasks.addLink(c.id, a.id, 'blocks'), err => err.statusCode === 409 && /cycle/.test(err.message))
    assert.throws(() => tasks.addLink(b.id, a.id, 'blocks'), /cycle/)
    assert.throws(() => tasks.addLink(a.id, a.id, 'blocks'), /itself/)
    assert.throws(() => tasks.addLink(a.id, b.id, 'parent'), /kind must be/)
    // related both ways is fine: it holds nothing
    tasks.addLink(c.id, a.id, 'related')

    const res = await post('/api/links', { src: c.id, dst: a.id, kind: 'blocks' })
    assert.equal(res.statusCode, 409)

    tasks.addLink(a.id, c.id, 'basis')
    assert.throws(() => tasks.addLink(b.id, c.id, 'basis'), /already builds on/)

    tasks.closeTask(c.id, 'done')
    assert.throws(() => tasks.addLink(a.id, c.id, 'blocks'), /already started|blocker only holds an open task/)

    const view = tasks.getTask(b.id)
    assert.deepEqual(view.blocked_by.map(t => t.id), [a.id])
    assert.deepEqual(view.blocks.map(t => t.id), [c.id])
    assert.equal(tasks.getTask(c.id).basis.id, a.id)
    assert.deepEqual(tasks.getTask(a.id).related.map(t => t.id), [c.id])

    assert.equal((await post('/api/links/remove', { src: a.id, dst: b.id, kind: 'blocks' })).json().removed, true)
    assert.deepEqual(tasks.getTask(b.id).blocked_by, [])
    const bTypes = tasks.getEvents(b.id).map(e => e.type)
    assert.ok(bTypes.includes('link_added') && bTypes.includes('link_removed'))
    assert.ok(tasks.getEvents(a.id).some(e => e.type === 'link_removed' && e.payload.to === b.id))

    // A task with unfinished blockers cannot be created to start now
    const refused = await post('/api/tasks', { ...spec('now', '/nowhere'), start: true, blocked_by: [b.id] })
    assert.equal(refused.statusCode, 409)
  } finally {
    dispatcher.setEnabled(true)
  }
})

// --- the dispatcher, with agents ---

test('a parent with children: the ready child starts, its sibling waits for it, then starts once', { skip }, async () => {
  const repo = makeRepo()
  const parent = (await post('/api/tasks', { ...spec('Parent', repo) })).json().task
  const first = (await post('/api/tasks', { ...spec('First', repo), parent_id: parent.id, start_policy: 'when-ready' })).json().task
  const second = (await post('/api/tasks', {
    ...spec('Second', repo), parent_id: parent.id, start_policy: 'when-ready', blocked_by: [first.id]
  })).json().task

  // The first child starts by itself; the parent (on request) and the blocked sibling do not
  await waitFor(async () => (await taskOf(first.id)).status === 'active', 'first child to start')
  await dispatcher.settled()
  assert.equal((await taskOf(parent.id)).status, 'open')
  const waiting = await taskOf(second.id)
  assert.equal(waiting.status, 'open')
  assert.deepEqual(waiting.whose_turn, { whose: 'nobody', rule: 'rule:waiting-on-blockers' })
  assert.deepEqual(waiting.readiness.waiting_on, [first.id])

  const auto = (await taskOf(first.id)).events.find(e => e.type === 'auto_started')
  assert.equal(auto.actor, 'host')
  assert.equal(auto.payload.rule, 'rule:ready')

  // The parent's view lists its children; the first's blocks the second
  assert.equal((await taskOf(parent.id)).children, 2)
  assert.deepEqual((await taskOf(first.id)).blocks.map(t => t.id), [second.id])

  // Finishing the first starts the second, exactly once, however many ticks race
  await waitFor(async () => (await taskOf(first.id)).activity === 'idle', 'first child turn to end')
  assert.equal((await post(`/api/tasks/${first.id}/done`)).statusCode, 200)
  const racing = await Promise.all([
    dispatcher.requestTick('test'), dispatcher.requestTick('test'),
    post('/api/ready/tick'), post(`/api/tasks/${second.id}/start`)
  ])
  await dispatcher.settled()
  await waitFor(async () => (await taskOf(second.id)).status === 'active', 'second child to start')
  assert.equal(runsOf(second.id).length, 1, 'one run')
  const startedEvents = (await eventTypes(second.id)).filter(t => t === 'started')
  assert.equal(startedEvents.length, 1)
  // Either the click or the dispatcher won; the other was refused
  const autoCount = (await eventTypes(second.id)).filter(t => t === 'auto_started').length
  assert.ok(autoCount <= 1)
  assert.ok([200, 409].includes(racing[3].statusCode))
  await waitFor(async () => (await taskOf(second.id)).activity === 'idle', 'second child turn to end')
})

test('held tasks wait for release; the running-agents limit holds automatic starts until a slot frees', { skip }, async () => {
  const repo = makeRepo()
  // Held: created ready but gated
  const held = (await post('/api/tasks', { ...spec('Held', repo), start_policy: 'when-ready', gate: 'captain' })).json().task
  await dispatcher.settled()
  assert.equal((await taskOf(held.id)).status, 'open')
  assert.deepEqual((await taskOf(held.id)).whose_turn, { whose: 'captain', rule: 'rule:held' })
  const released = (await post(`/api/tasks/${held.id}/gate`, { gate: null })).json()
  assert.equal(released.gate, null)
  await waitFor(async () => (await taskOf(held.id)).status === 'active', 'released task to start')
  await waitFor(async () => (await taskOf(held.id)).activity === 'idle', 'its turn to end')

  // Limit: one agent at a time; agents that hang until stopped
  process.env.TASKBOARD_MAX_AGENTS = '1'
  process.env.FAKE_CLAUDE_MODE = 'hang'
  try {
    const ids = []
    for (const name of ['L1', 'L2', 'L3']) {
      ids.push((await post('/api/tasks', { ...spec(name, repo), start_policy: 'when-ready' })).json().task.id)
    }
    await waitFor(async () => (await taskOf(ids[0])).status === 'active', 'first to start')
    await dispatcher.requestTick('test')
    assert.deepEqual(await Promise.all(ids.map(async id => (await taskOf(id)).status)), ['active', 'open', 'open'])
    const { running, limits, ready } = (await get('/api/ready')).json()
    assert.equal(running, 1)
    assert.equal(limits.maxRunningAgents.value, 1)
    assert.ok(limits.maxRunningAgents.reason.length > 20)
    assert.deepEqual(ready.map(t => t.id), [ids[1], ids[2]])

    // Stopping the first frees the slot: the second starts, the third still waits
    const run1 = runsOf(ids[0])[0]
    await waitFor(() => getDb().prepare('SELECT claude_session_id FROM runs WHERE id = ?').get(run1.id).claude_session_id, 'session')
    await post(`/api/runs/${run1.id}/stop`)
    await waitFor(async () => (await taskOf(ids[1])).status === 'active', 'second to start')
    assert.equal((await taskOf(ids[2])).status, 'open')

    // A start the human asks for is never held by the limit
    assert.equal((await post(`/api/tasks/${ids[2]}/start`)).statusCode, 200)
    for (const id of [ids[1], ids[2]]) {
      const run = runsOf(id)[0]
      await waitFor(() => getDb().prepare('SELECT claude_session_id FROM runs WHERE id = ?').get(run.id).claude_session_id, 'session')
      await post(`/api/runs/${run.id}/stop`)
      await waitFor(async () => (await taskOf(id)).activity !== 'running', 'stop')
    }
  } finally {
    delete process.env.TASKBOARD_MAX_AGENTS
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
})
