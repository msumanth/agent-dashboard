import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const skip = process.platform === 'win32' ? 'fake claude script needs a POSIX shebang' : false

// Hermetic git: no user/global config, so the fallback commit identity is exercised too.
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.TASKBOARD_DB = ':memory:'
process.env.CLAUDE_BIN = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))

const { buildApp } = await import('../src/app.js')

let app, tmp, repo, argsFile

// Requests as the UI makes them through the Vite proxy (Host: 127.0.0.1:3001)
const inject = opts => app.inject({ ...opts, headers: { host: '127.0.0.1:3001', ...opts.headers } })

const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const branchExists = branch => {
  try { git('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`); return true } catch { return false }
}

async function waitForRun(runId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const run = (await inject({ method: 'GET', url: `/api/runs/${runId}` })).json()
    if (!['pending', 'running'].includes(run.status)) return run
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error(`run ${runId} did not finish`)
}

async function createTask(body) {
  const res = await inject({ method: 'POST', url: '/api/tasks', payload: { title: 'Add hello', prompt: 'write hello.txt', work_dir: repo, ...body } })
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

async function startRun(taskId) {
  const res = await inject({ method: 'POST', url: `/api/tasks/${taskId}/runs` })
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'taskboard-test-'))
  repo = join(tmp, 'repo')
  argsFile = join(tmp, 'args.json')
  process.env.FAKE_CLAUDE_ARGS_FILE = argsFile
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo })
  app = await buildApp({ logger: false, port: 3001 })
})

after(async () => {
  await app?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

test('a completed run keeps its branch with the agent\'s work committed', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const task = await createTask({ permission_mode: 'acceptEdits', allowed_tools: ['Write'], max_turns: 5 })
  const started = await startRun(task.id)
  const run = await waitForRun(started.id)

  assert.equal(run.status, 'completed')
  assert.ok(run.ended_at)
  assert.match(run.branch, /^agent\/Add-hello-/)
  assert.equal(run.claude_session_id, 'fake-session-1', 'session id from the init event is saved')

  // CLI arguments
  const args = JSON.parse(readFileSync(argsFile, 'utf8'))
  assert.deepEqual(args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 2), ['--permission-mode', 'acceptEdits'])
  assert.ok(args.includes('--allowedTools'))

  // Branch kept, leftover change committed, worktree directory removed
  assert.ok(branchExists(run.branch), 'branch still exists')
  assert.equal(git('log', '-1', '--format=%s', run.branch), `agent run ${run.id}`)
  assert.equal(git('show', `${run.branch}:hello.txt`), 'hello from the agent')
  assert.equal(existsSync(run.worktree_path), false, 'worktree directory removed')

  // Logs are parsed entries, not raw JSON
  const logs = (await inject({ method: 'GET', url: `/api/runs/${run.id}/logs` })).json()
  const types = logs.map(l => l.type)
  for (const t of ['system', 'text', 'tool_use', 'tool_result', 'result']) assert.ok(types.includes(t), `has ${t}: ${types}`)
  assert.ok(logs.some(l => l.type === 'result' && l.content.startsWith('All done')))
  assert.ok(logs.some(l => l.content === `Committed uncommitted changes to ${run.branch}`))

  // Cleanup deletes the branch, and is idempotent
  const cleaned = await inject({ method: 'POST', url: `/api/runs/${run.id}/cleanup` })
  assert.equal(cleaned.statusCode, 200, cleaned.body)
  assert.ok(cleaned.json().branch_deleted_at)
  assert.equal(branchExists(run.branch), false)
  const again = await inject({ method: 'POST', url: `/api/runs/${run.id}/cleanup` })
  assert.equal(again.statusCode, 200)
})

test('default permission mode passes no --permission-mode flag', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const task = await createTask({ title: 'Defaults' })
  assert.equal(task.permission_mode, 'default')
  await waitForRun((await startRun(task.id)).id)
  const args = JSON.parse(readFileSync(argsFile, 'utf8'))
  assert.equal(args.includes('--permission-mode'), false)
  assert.equal(args.includes('--allowedTools'), false)
})

test('a failing CLI marks the run failed and keeps stderr in the log', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'fail'
  const task = await createTask({ title: 'Will fail' })
  const run = await waitForRun((await startRun(task.id)).id)
  assert.equal(run.status, 'failed')
  assert.equal(run.claude_session_id, null)
  assert.ok(branchExists(run.branch), 'branch kept even on failure')
  const logs = (await inject({ method: 'GET', url: `/api/runs/${run.id}/logs` })).json()
  assert.ok(logs.some(l => l.type === 'error' && l.content.includes('boom')))
})

test('a missing claude binary marks the run failed instead of crashing', { skip }, async () => {
  const saved = process.env.CLAUDE_BIN
  process.env.CLAUDE_BIN = join(tmp, 'does-not-exist')
  try {
    const task = await createTask({ title: 'No binary' })
    const run = await waitForRun((await startRun(task.id)).id)
    assert.equal(run.status, 'failed')
    const logs = (await inject({ method: 'GET', url: `/api/runs/${run.id}/logs` })).json()
    assert.ok(logs.some(l => l.type === 'error' && l.content.startsWith('Failed to start')))
  } finally {
    process.env.CLAUDE_BIN = saved
  }
})

test('stopping a run aborts the CLI and marks it stopped', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang'
  const task = await createTask({ title: 'Long run' })
  const started = await startRun(task.id)
  // wait until the CLI reported its session, i.e. it is really running
  for (let i = 0; i < 100; i++) {
    const r = (await inject({ method: 'GET', url: `/api/runs/${started.id}` })).json()
    if (r.claude_session_id) break
    await new Promise(r => setTimeout(r, 20))
  }
  const stop = await inject({ method: 'POST', url: `/api/runs/${started.id}/stop` })
  assert.equal(stop.statusCode, 200)
  const run = await waitForRun(started.id)
  assert.equal(run.status, 'stopped')
  assert.equal(run.claude_session_id, 'fake-session-1')
  assert.ok(branchExists(run.branch), 'branch kept after stop')
})

test('invalid permission mode is rejected; cleanup errors are reported', { skip }, async () => {
  const bad = await inject({ method: 'POST', url: '/api/tasks', payload: { title: 'x', prompt: 'y', work_dir: repo, permission_mode: 'yolo' } })
  assert.equal(bad.statusCode, 400)
  const missing = await inject({ method: 'POST', url: '/api/runs/nope/cleanup' })
  assert.equal(missing.statusCode, 404)
})
