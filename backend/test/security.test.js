import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.TASKBOARD_DB = ':memory:'
delete process.env.TASKBOARD_UI_ORIGINS
delete process.env.TASKBOARD_UI_PORT

const { isAllowedHost, isAllowedOrigin, uiOrigins } = await import('../src/security.js')
const { buildApp } = await import('../src/app.js')
const { createWsServer } = await import('../src/ws.js')

const UI = 'http://localhost:5310'

test('isAllowedHost accepts only loopback names on the expected port', () => {
  for (const h of ['127.0.0.1:3001', 'localhost:3001', 'LOCALHOST:3001', '[::1]:3001']) {
    assert.equal(isAllowedHost(h, 3001), true, h)
  }
  for (const h of [undefined, '', '127.0.0.1', '127.0.0.1:3002', 'evil.example.com:3001', 'localhost.evil.com:3001', '0.0.0.0:3001', '192.168.1.5:3001']) {
    assert.equal(isAllowedHost(h, 3001), false, String(h))
  }
})

test('isAllowedOrigin accepts only the UI origins', () => {
  assert.equal(isAllowedOrigin('http://localhost:5310'), true)
  assert.equal(isAllowedOrigin('http://127.0.0.1:5310'), true)
  // 5173 (Vite's usual port) is often another project's dev server
  for (const o of [undefined, '', 'null', 'http://localhost:5173', 'http://localhost:3000', 'https://localhost:5310', 'http://evil.example.com']) {
    assert.equal(isAllowedOrigin(o), false, String(o))
  }
  assert.equal(isAllowedOrigin('https://ui.test', ['https://ui.test']), true)
})

test('UI origins follow TASKBOARD_UI_PORT, and TASKBOARD_UI_ORIGINS replaces them', () => {
  assert.deepEqual(uiOrigins(), ['http://localhost:5310', 'http://127.0.0.1:5310'])
  process.env.TASKBOARD_UI_PORT = '6000'
  assert.deepEqual(uiOrigins(), ['http://localhost:6000', 'http://127.0.0.1:6000'])
  process.env.TASKBOARD_UI_ORIGINS = 'https://ui.test'
  assert.deepEqual(uiOrigins(), ['https://ui.test'])
  delete process.env.TASKBOARD_UI_PORT
  delete process.env.TASKBOARD_UI_ORIGINS
})

// --- HTTP ---

let app
before(async () => { app = await buildApp({ logger: false, port: 3001 }) })
after(() => app.close())

const get = headers => app.inject({ method: 'GET', url: '/api/tasks', headers })

test('HTTP: loopback Host is served', async () => {
  assert.equal((await get({ host: '127.0.0.1:3001' })).statusCode, 200)
  assert.equal((await get({ host: 'localhost:3001' })).statusCode, 200)
})

test('HTTP: foreign or wrong-port Host is refused (DNS rebinding)', async () => {
  for (const host of ['evil.example.com:3001', 'localhost:5310', '127.0.0.1:80']) {
    const res = await get({ host })
    assert.equal(res.statusCode, 403, host)
    assert.match(res.json().error, /Host not allowed/)
  }
})

test('HTTP: requests from the UI origin are served with CORS headers', async () => {
  const res = await get({ host: '127.0.0.1:3001', origin: UI })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['access-control-allow-origin'], UI)
})

test('HTTP: requests from another origin are refused, including writes and preflights', async () => {
  const evil = { host: '127.0.0.1:3001', origin: 'http://evil.example.com' }
  assert.equal((await get(evil)).statusCode, 403)
  const post = await app.inject({ method: 'POST', url: '/api/tasks', headers: evil, payload: { title: 't', prompt: 'p', work_dir: '/tmp' } })
  assert.equal(post.statusCode, 403)
  const pre = await app.inject({ method: 'OPTIONS', url: '/api/tasks', headers: evil })
  assert.equal(pre.statusCode, 403)
  assert.equal(pre.headers['access-control-allow-origin'], undefined)
})

// --- WebSocket ---

let wss, wsPort
before(async () => {
  wss = await createWsServer({ port: 0 })
  wsPort = wss.address().port
})
after(() => new Promise(r => wss.close(r)))

/** Try to connect; resolves 'open' or the HTTP status of the refusal. */
function connect({ host = `127.0.0.1:${wsPort}`, origin = UI } = {}) {
  return new Promise(resolve => {
    const headers = { host }
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, { headers, ...(origin ? { origin } : {}) })
    ws.once('open', () => { ws.close(); resolve('open') })
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode))
    ws.once('error', () => {})
  })
}

test('WS: listens on loopback only', () => {
  assert.equal(wss.address().address, '127.0.0.1')
})

test('WS: the UI origin on a loopback Host connects', async () => {
  assert.equal(await connect(), 'open')
  assert.equal(await connect({ host: `localhost:${wsPort}`, origin: 'http://127.0.0.1:5310' }), 'open')
})

test('WS: other origins and missing Origin are refused', async () => {
  assert.equal(await connect({ origin: 'http://evil.example.com' }), 403)
  assert.equal(await connect({ origin: null }), 403)
})

test('WS: every connected client gets run_update, once, without subscribing', async () => {
  const { startTask } = await import('../src/agents.js')
  const tasks = await import('../src/tasks/taskService.js')
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, { origin: UI })
  const got = []
  ws.on('message', d => got.push(JSON.parse(d.toString())))
  await new Promise(r => ws.once('open', r))

  // A task in a fresh temp folder (not a git repo, so no worktree) and a
  // binary that does not exist: the run fails at once, which still
  // broadcasts run_update to the list.
  process.env.CLAUDE_BIN = '/nonexistent/claude'
  const workDir = mkdtempSync(join(tmpdir(), 'taskboard-ws-'))
  const t = tasks.createTask({ title: 'x', prompt: 'p', work_dir: workDir })
  const { run } = await startTask(t.id)
  for (let i = 0; i < 50 && !got.some(m => m.type === 'run_update' && m.status === 'failed'); i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  ws.close()
  rmSync(workDir, { recursive: true, force: true })
  const updates = got.filter(m => m.type === 'run_update' && m.runId === run.id)
  assert.deepEqual(updates.map(m => m.status), ['running', 'failed'])
})

test('WS: every connected client hears about card changes', async () => {
  const cards = await import('../src/cards/cardService.js')
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}`, { origin: UI })
  const got = []
  ws.on('message', d => got.push(JSON.parse(d.toString())))
  await new Promise(r => ws.once('open', r))

  const card = cards.raiseCard({ kind: 'note', title: 'hello' })
  cards.dismissCard(card.id)
  for (let i = 0; i < 50 && got.filter(m => m.type === 'card_update').length < 2; i++) {
    await new Promise(r => setTimeout(r, 20))
  }
  ws.close()
  assert.deepEqual(got.filter(m => m.type === 'card_update').map(m => [m.cardId, m.change, m.status]),
    [[card.id, 'raised', 'open'], [card.id, 'dismissed', 'dismissed']])
})

test('WS: foreign Host is refused', async () => {
  assert.equal(await connect({ host: `evil.example.com:${wsPort}` }), 403)
  assert.equal(await connect({ host: 'localhost:9' }), 403)
})
