import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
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

// A template (saved prompt); running it makes a new task with one run
async function createTemplate(body) {
  const res = await inject({ method: 'POST', url: '/api/templates', payload: { title: 'Add hello', prompt: 'write hello.txt', work_dir: repo, ...body } })
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

/** Run a template: returns the new task's run. */
async function startRun(templateId) {
  const res = await inject({ method: 'POST', url: `/api/templates/${templateId}/run` })
  assert.equal(res.statusCode, 200, res.body)
  return res.json().run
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
  const task = await createTemplate({ permission_mode: 'acceptEdits', allowed_tools: ['Write'], max_turns: 5 })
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

  // Branch kept, leftover change committed, worktree kept for continuing
  assert.ok(branchExists(run.branch), 'branch still exists')
  assert.equal(git('log', '-1', '--format=%s', run.branch), `agent run ${run.id}`)
  assert.equal(git('show', `${run.branch}:hello.txt`), 'hello from the agent')
  assert.equal(existsSync(run.worktree_path), true, 'worktree kept')

  // Logs are parsed entries, not raw JSON
  const logs = (await inject({ method: 'GET', url: `/api/runs/${run.id}/logs` })).json()
  const types = logs.map(l => l.type)
  for (const t of ['system', 'text', 'tool_use', 'tool_result', 'result']) assert.ok(types.includes(t), `has ${t}: ${types}`)
  assert.ok(logs.some(l => l.type === 'result' && l.content.startsWith('All done')))
  assert.ok(logs.some(l => l.content === `Committed uncommitted changes to ${run.branch}`))

  // The task prompt opens the log
  assert.deepEqual({ type: logs[0].type, content: logs[0].content }, { type: 'prompt', content: 'write hello.txt' })

  // Cleanup deletes the branch and the kept worktree, and is idempotent
  const cleaned = await inject({ method: 'POST', url: `/api/runs/${run.id}/cleanup` })
  assert.equal(cleaned.statusCode, 200, cleaned.body)
  assert.ok(cleaned.json().branch_deleted_at)
  assert.equal(branchExists(run.branch), false)
  assert.equal(existsSync(run.worktree_path), false, 'worktree removed by cleanup')
  const again = await inject({ method: 'POST', url: `/api/runs/${run.id}/cleanup` })
  assert.equal(again.statusCode, 200)
})

test('default permission mode passes no --permission-mode flag', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const task = await createTemplate({ title: 'Defaults' })
  assert.equal(task.permission_mode, 'default')
  await waitForRun((await startRun(task.id)).id)
  const args = JSON.parse(readFileSync(argsFile, 'utf8'))
  assert.equal(args.includes('--permission-mode'), false)
  assert.equal(args.includes('--allowedTools'), false)
})

test('a failing CLI marks the run failed and keeps stderr in the log', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'fail'
  const task = await createTemplate({ title: 'Will fail' })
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
    const task = await createTemplate({ title: 'No binary' })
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
  const task = await createTemplate({ title: 'Long run' })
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

async function continueRun(runId, prompt) {
  return inject({ method: 'POST', url: `/api/runs/${runId}/continue`, payload: { prompt } })
}

test('continue resumes the same session in the same worktree as a new turn', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const task = await createTemplate({ title: 'Steer me', permission_mode: 'acceptEdits' })
  const first = await waitForRun((await startRun(task.id)).id)
  assert.equal(first.status, 'completed')

  // The agent's next turn changes the file again
  writeFileSync(join(first.worktree_path, 'extra.txt'), 'from turn 2\n')
  const res = await continueRun(first.id, '  now add tests  ')
  assert.equal(res.statusCode, 200, res.body)
  assert.equal(res.json().status, 'running')
  const run = await waitForRun(first.id)

  assert.equal(run.status, 'completed')
  assert.equal(run.id, first.id, 'same run')
  assert.equal(run.worktree_path, first.worktree_path, 'same worktree')
  assert.equal(run.claude_session_id, 'fake-session-1', 'same session')

  const args = JSON.parse(readFileSync(argsFile, 'utf8'))
  assert.deepEqual(args.slice(0, 2), ['-p', 'now add tests'])
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'fake-session-1'])
  assert.ok(args.includes('--permission-mode'), 'task options carry over')

  // One log, two turns, each opened by its prompt
  const logs = (await inject({ method: 'GET', url: `/api/runs/${run.id}/logs` })).json()
  assert.deepEqual(logs.filter(l => l.type === 'prompt').map(l => l.content), ['write hello.txt', 'now add tests'])
  assert.equal(logs.filter(l => l.type === 'result').length, 2)

  // Turn 2's leftover change is committed to the same branch
  assert.equal(git('show', `${run.branch}:extra.txt`), 'from turn 2')
})

test('continue recreates a missing worktree at the same path from the branch', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const task = await createTemplate({ title: 'Recreate' })
  const first = await waitForRun((await startRun(task.id)).id)
  git('worktree', 'remove', '--force', first.worktree_path)
  assert.equal(existsSync(first.worktree_path), false)

  assert.equal((await continueRun(first.id, 'again')).statusCode, 200)
  const run = await waitForRun(first.id)
  assert.equal(run.status, 'completed')
  assert.equal(readFileSync(join(run.worktree_path, 'hello.txt'), 'utf8'), 'hello from the agent\n', 'checked out the branch')
})

test('continue is refused while running, without a session, after cleanup, or without a prompt', { skip }, async () => {
  // No session (the CLI failed before reporting one)
  process.env.FAKE_CLAUDE_MODE = 'fail'
  const failed = await waitForRun((await startRun((await createTemplate({ title: 'No session' })).id)).id)
  const noSession = await continueRun(failed.id, 'x')
  assert.equal(noSession.statusCode, 400)
  assert.match(noSession.json().error, /no Claude session/)

  // Running
  process.env.FAKE_CLAUDE_MODE = 'hang'
  const running = await startRun((await createTemplate({ title: 'Busy' })).id)
  for (let i = 0; i < 100; i++) {
    if ((await inject({ method: 'GET', url: `/api/runs/${running.id}` })).json().claude_session_id) break
    await new Promise(r => setTimeout(r, 20))
  }
  assert.equal((await continueRun(running.id, 'x')).statusCode, 409)
  await inject({ method: 'POST', url: `/api/runs/${running.id}/stop` })
  const stopped = await waitForRun(running.id)
  assert.equal(stopped.status, 'stopped')

  // Missing prompt
  assert.equal((await continueRun(stopped.id, '   ')).statusCode, 400)

  // Cleaned up
  await inject({ method: 'POST', url: `/api/runs/${stopped.id}/cleanup` })
  const cleaned = await continueRun(stopped.id, 'x')
  assert.equal(cleaned.statusCode, 409)
  assert.match(cleaned.json().error, /cleaned up/)

  assert.equal((await continueRun('nope', 'x')).statusCode, 404)
})

test('a stopped run can be continued', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang'
  const started = await startRun((await createTemplate({ title: 'Stop then go' })).id)
  for (let i = 0; i < 100; i++) {
    if ((await inject({ method: 'GET', url: `/api/runs/${started.id}` })).json().claude_session_id) break
    await new Promise(r => setTimeout(r, 20))
  }
  await inject({ method: 'POST', url: `/api/runs/${started.id}/stop` })
  assert.equal((await waitForRun(started.id)).status, 'stopped')

  process.env.FAKE_CLAUDE_MODE = 'edit'
  assert.equal((await continueRun(started.id, 'finish up')).statusCode, 200)
  assert.equal((await waitForRun(started.id)).status, 'completed', 'stopped status does not stick to the next turn')
})

test('boot sweep removes worktrees of deleted or cleaned-up runs and keeps the rest', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const kept = await waitForRun((await startRun((await createTemplate({ title: 'Keep' })).id)).id)
  const cleaned = await waitForRun((await startRun((await createTemplate({ title: 'Clean' })).id)).id)
  const orphan = await waitForRun((await startRun((await createTemplate({ title: 'Orphan' })).id)).id)

  // Cleaned-up run whose folder came back (e.g. a failed removal)
  await inject({ method: 'POST', url: `/api/runs/${cleaned.id}/cleanup` })
  git('worktree', 'add', '-b', 'tmp-cleaned', cleaned.worktree_path, 'HEAD')
  // Orphan: its task (and run row) deleted, with an uncommitted change left behind
  writeFileSync(join(orphan.worktree_path, 'unsaved.txt'), 'keep me\n')
  await inject({ method: 'DELETE', url: `/api/tasks/${orphan.task_id}` })
  // A stray non-worktree folder must never be touched
  const stray = join(repo, '.worktrees', 'not-a-worktree')
  mkdirSync(stray, { recursive: true })
  writeFileSync(join(stray, 'note.txt'), 'x')

  const { sweepStaleWorktrees } = await import('../src/agents.js')
  const removed = await sweepStaleWorktrees()

  assert.ok(removed.includes(orphan.worktree_path), 'orphan removed')
  assert.ok(removed.includes(cleaned.worktree_path), 'cleaned-up folder removed')
  assert.equal(existsSync(kept.worktree_path), true, 'live run kept')
  assert.equal(existsSync(stray), true, 'stray folder untouched')
  assert.equal(git('show', `${orphan.branch}:unsaved.txt`), 'keep me', 'orphan changes committed before removal')
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'main checkout untouched')
})

const getTask = async id => (await inject({ method: 'GET', url: `/api/tasks/${id}` })).json()
const post = (url, payload) => inject({ method: 'POST', url, ...(payload ? { payload } : {}) })

async function waitForSession(runId) {
  for (let i = 0; i < 100; i++) {
    if ((await inject({ method: 'GET', url: `/api/runs/${runId}` })).json().claude_session_id) return
    await new Promise(r => setTimeout(r, 20))
  }
}

test('running a template creates an active task with a timeline', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const template = await createTemplate({ title: 'From template', permission_mode: 'acceptEdits' })
  const res = await post(`/api/templates/${template.id}/run`)
  assert.equal(res.statusCode, 200, res.body)
  const { task, run } = res.json()
  assert.equal(task.status, 'active')
  assert.equal(task.template_id, template.id)
  assert.equal(task.permission_mode, 'acceptEdits', 'settings copied from the template')
  await waitForRun(run.id)

  const full = await getTask(task.id)
  assert.equal(full.activity, 'idle')
  assert.equal(full.run.id, run.id)
  // The turn left a commit, so a merge card went up before the run read as finished
  // whose_turn notes are covered in inbox.test.js
  const steps = full.events.filter(e => e.type !== 'whose_turn')
  assert.deepEqual(steps.map(e => e.type), ['created', 'started', 'turn_started', 'turn_ended', 'card_raised'])
  assert.equal(steps[2].payload.prompt, 'write hello.txt')
  assert.equal(steps[3].payload.status, 'completed')

  // Running the template again makes a second, separate task
  const again = (await post(`/api/templates/${template.id}/run`)).json()
  assert.notEqual(again.task.id, task.id)
  await waitForRun(again.run.id)

  // Editing the template does not rewrite tasks made from it
  await inject({ method: 'PUT', url: `/api/templates/${template.id}`, payload: { prompt: 'changed' } })
  assert.equal((await getTask(task.id)).prompt, 'write hello.txt')

  // Deleting the template keeps its tasks
  await inject({ method: 'DELETE', url: `/api/templates/${template.id}` })
  const kept = await getTask(task.id)
  assert.equal(kept.status, 'active')
  assert.equal(kept.template_id, null)
})

test('an ad-hoc task waits open until started', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const created = (await post('/api/tasks', { title: 'Ad hoc', prompt: 'write hello.txt', work_dir: repo })).json()
  assert.equal(created.task.status, 'open')
  assert.equal(created.run, null)
  assert.equal(created.task.activity, 'not started')

  const started = await post(`/api/tasks/${created.task.id}/start`)
  assert.equal(started.statusCode, 200, started.body)
  await waitForRun(started.json().run.id)
  assert.equal((await post(`/api/tasks/${created.task.id}/start`)).statusCode, 409, 'cannot start twice')

  const listed = (await inject({ method: 'GET', url: '/api/tasks?status=active' })).json()
  assert.ok(listed.some(t => t.id === created.task.id))
  assert.ok(listed.every(t => t.status === 'active'))

  const quick = (await post('/api/tasks', { title: 'Run now', prompt: 'p', work_dir: repo, start: true })).json()
  assert.equal(quick.task.status, 'active')
  await waitForRun(quick.run.id)
})

test('done is refused while a turn runs; a done task cannot be continued', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang'
  const { task, run } = (await post(`/api/templates/${(await createTemplate({ title: 'Finish me' })).id}/run`)).json()
  await waitForSession(run.id)
  const early = await post(`/api/tasks/${task.id}/done`)
  assert.equal(early.statusCode, 409)
  assert.match(early.json().error, /stop it first/)

  await post(`/api/runs/${run.id}/stop`)
  await waitForRun(run.id)
  const done = await post(`/api/tasks/${task.id}/done`)
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(done.json().status, 'done')
  assert.equal(done.json().closed_reason, 'finished')

  const cont = await post(`/api/runs/${run.id}/continue`, { prompt: 'more' })
  assert.equal(cont.statusCode, 409)
  assert.match(cont.json().error, /only an active task/)
  assert.equal((await post(`/api/tasks/${task.id}/drop`)).statusCode, 409, 'already closed')

  const types = (await getTask(task.id)).events.map(e => e.type).filter(t => t !== 'whose_turn')
  assert.deepEqual(types, ['created', 'started', 'turn_started', 'stop_requested', 'turn_ended', 'status_changed'])
})

test('retry makes a new linked task on a fresh branch from HEAD', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'fail'
  const { task, run } = (await post(`/api/templates/${(await createTemplate({ title: 'Flaky' })).id}/run`)).json()
  const failed = await waitForRun(run.id)
  assert.equal(failed.status, 'failed')
  // Move main on, so a fresh retry must start from this new HEAD
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-q', '-m', 'main moves on')
  const head = git('rev-parse', 'HEAD')

  process.env.FAKE_CLAUDE_MODE = 'edit'
  const res = await post(`/api/tasks/${task.id}/retry`)
  assert.equal(res.statusCode, 200, res.body)
  const retry = res.json()
  assert.notEqual(retry.task.id, task.id)
  assert.deepEqual(retry.task.retry_of, { id: task.id, title: 'Flaky' })
  const second = await waitForRun(retry.run.id)
  assert.equal(second.status, 'completed')
  assert.notEqual(second.branch, failed.branch)
  assert.equal(git('merge-base', second.branch, 'main'), head, 'branched from the current HEAD')

  const old = await getTask(task.id)
  assert.equal(old.status, 'active', 'the old task is left as it was')
  assert.deepEqual(old.retried_by.map(r => r.id), [retry.task.id])
  assert.ok(old.events.some(e => e.type === 'retried' && e.payload.by === retry.task.id))
})

test('cleaning up a branch drops an unfinished task', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const { task, run } = (await post(`/api/templates/${(await createTemplate({ title: 'Throw away' })).id}/run`)).json()
  await waitForRun(run.id)
  assert.equal((await post(`/api/runs/${run.id}/cleanup`)).statusCode, 200)
  const after = await getTask(task.id)
  assert.equal(after.status, 'dropped')
  assert.equal(after.closed_reason, 'discarded')
  // The completed turn raised a merge card; without the branch it is put away
  assert.deepEqual(after.events.map(e => e.type).filter(t => t !== 'whose_turn').slice(-3), ['branch_cleaned', 'status_changed', 'card_dismissed'])
})

test('a done task keeps its status when its branch is cleaned up', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const { task, run } = (await post(`/api/templates/${(await createTemplate({ title: 'Ship it' })).id}/run`)).json()
  await waitForRun(run.id)
  await post(`/api/tasks/${task.id}/done`)
  await post(`/api/runs/${run.id}/cleanup`)
  assert.equal((await getTask(task.id)).status, 'done')
})

test('invalid permission mode is rejected; cleanup errors are reported', { skip }, async () => {
  const bad = await inject({ method: 'POST', url: '/api/templates', payload: { title: 'x', prompt: 'y', work_dir: repo, permission_mode: 'yolo' } })
  assert.equal(bad.statusCode, 400)
  const missing = await inject({ method: 'POST', url: '/api/runs/nope/cleanup' })
  assert.equal(missing.statusCode, 404)
})
