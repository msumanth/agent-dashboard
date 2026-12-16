import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const skip = process.platform === 'win32' ? 'fake claude script needs a POSIX shebang' : false

// Hermetic git: no user/global config, so the fallback identity is used for merges too
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.TASKBOARD_DB = ':memory:'
process.env.CLAUDE_BIN = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))
process.env.FAKE_CLAUDE_MODE = 'edit'

const { buildApp } = await import('../src/app.js')
const cards = await import('../src/cards/cardService.js')
const tasks = await import('../src/tasks/taskService.js')

let app, tmp
let repoCount = 0

const inject = opts => app.inject({ ...opts, headers: { host: '127.0.0.1:3001', ...opts.headers } })
const post = (url, payload) => inject({ method: 'POST', url, payload })
const get = url => inject({ method: 'GET', url })

const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const commitAll = (cwd, msg) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-am', msg], { cwd })
const branchExists = (cwd, branch) => {
  try { gitIn(cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`); return true } catch { return false }
}

/** A fresh repo on main with one tracked file. */
function makeRepo() {
  const repo = join(tmp, `repo-${++repoCount}`)
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'README.md'), 'readme\n')
  gitIn(repo, 'add', 'README.md')
  commitAll(repo, 'init')
  return repo
}

async function waitFor(check, what, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error(`timed out waiting for ${what}`)
}

/** Start an ad-hoc task in repo, wait for its turn and its merge card. */
async function finishedTaskWithMergeCard(repo, extra = {}) {
  const res = await post('/api/tasks', { title: 'Add hello', prompt: 'write hello.txt', work_dir: repo, start: true, ...extra })
  assert.equal(res.statusCode, 200, res.body)
  const { task, run } = res.json()
  await waitFor(async () => !['running', 'pending'].includes((await get(`/api/runs/${run.id}`)).json().status), 'run to end')
  const card = await waitFor(async () => (await get(`/api/cards?status=open&task_id=${task.id}`)).json()[0], 'merge card')
  return { task, run, card }
}

const taskOf = async id => (await get(`/api/tasks/${id}`)).json()

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'taskboard-cards-'))
  app = await buildApp({ logger: false, port: 3001 })
})

after(async () => {
  await app?.close()
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

// --- CardService ---

test('card shape: a decision has 2-3 actions and one default; a note has none', () => {
  const a = (id, more) => ({ id, label: id, ...more })
  assert.throws(() => cards.validateCard({ kind: 'decision', title: 't', actions: [a('x', { default: true })] }), /2 or 3/)
  assert.throws(() => cards.validateCard({ kind: 'decision', title: 't', actions: [a('x'), a('y')] }), /exactly one default/)
  assert.throws(() => cards.validateCard({ kind: 'decision', title: 't', actions: [a('x', { default: true }), a('y', { default: true })] }), /exactly one default/)
  assert.throws(() => cards.validateCard({ kind: 'decision', title: 't', actions: [a('x', { default: true }), a('x')] }), /duplicate/)
  assert.throws(() => cards.validateCard({ kind: 'note', title: 't', actions: [a('x')] }), /no actions/)
  assert.throws(() => cards.validateCard({ kind: 'poll', title: 't' }), /kind/)
  assert.throws(() => cards.validateCard({ kind: 'decision', title: 't', actions: [a('x', { default: true, effect: { kind: 'shell' } }), a('y')] }), /unknown effect/)
  // A discard effect is always drawn as dangerous
  const ok = cards.validateCard({ kind: 'decision', title: 't', actions: [a('x', { default: true }), a('y', { effect: { kind: 'settle', mode: 'discard' } })] })
  assert.equal(ok[1].danger, true)
})

test('raise, revise by key, answer once and dismiss, each on the timeline and announced', () => {
  const task = tasks.createTask({ title: 'T', prompt: 'p', work_dir: '/nowhere' })
  const seen = []
  const off = cards.onChange(({ card, change }) => seen.push(`${change}:${card.status}`))
  const actions = [{ id: 'yes', label: 'Yes', default: true }, { id: 'no', label: 'No' }]

  const first = cards.raiseCard({ taskId: task.id, key: 'k1', kind: 'decision', title: 'Q?', body_md: 'v1', actions })
  const revised = cards.raiseCard({ taskId: task.id, key: 'k1', kind: 'decision', title: 'Q2?', body_md: 'v2', actions })
  assert.equal(revised.id, first.id, 'same key and still open: revised in place')
  assert.equal(revised.title, 'Q2?')
  assert.equal(cards.listCards({ statuses: ['open'], taskId: task.id }).length, 1)

  assert.throws(() => cards.answerCard(first.id, 'maybe'), /no action maybe/)
  const { card, action } = cards.answerCard(first.id, 'no')
  assert.equal(card.status, 'answered')
  assert.equal(card.answer, 'no')
  assert.equal(action.label, 'No')
  assert.throws(() => cards.answerCard(first.id, 'yes'), err => err.statusCode === 409)

  const note = cards.raiseCard({ taskId: task.id, kind: 'note', title: 'FYI' })
  assert.equal(cards.dismissCard(note.id).status, 'dismissed')
  assert.throws(() => cards.dismissCard(note.id), err => err.statusCode === 409)
  off()

  assert.deepEqual(seen, ['raised:open', 'revised:open', 'answered:answered', 'raised:open', 'dismissed:dismissed'])
  const types = tasks.getEvents(task.id).map(e => e.type)
  assert.deepEqual(types.filter(t => t.startsWith('card_')), ['card_raised', 'card_revised', 'card_answered', 'card_raised', 'card_dismissed'])
})

// --- the merge card and its effects ---

test('a finished turn with commits raises a merge card; Merge lands it with a merge commit', { skip }, async () => {
  const repo = makeRepo()
  const { task, run, card } = await finishedTaskWithMergeCard(repo)

  assert.equal(card.kind, 'decision')
  assert.equal(card.title, `Merge ${run.branch} into main?`)
  assert.deepEqual(card.actions.map(a => [a.id, !!a.default, a.effect?.mode || null]),
    [['merge', true, 'merge'], ['keep', false, null], ['discard', false, 'discard']])
  assert.match(card.body_md, /1 commit/)

  const res = await post(`/api/cards/${card.id}/answer`, { action: 'merge' })
  assert.equal(res.statusCode, 200, res.body)
  const { card: answered, outcome } = res.json()
  assert.equal(answered.status, 'answered')
  assert.equal(outcome.ok, true)
  assert.equal(outcome.into, 'main')
  assert.deepEqual(answered.outcome, outcome)

  // A merge commit on main brings the agent's file
  assert.equal(readFileSync(join(repo, 'hello.txt'), 'utf8'), 'hello from the agent\n')
  assert.equal(gitIn(repo, 'log', '-1', '--format=%P').split(' ').length, 2, 'merge commit has two parents')
  assert.match(gitIn(repo, 'log', '-1', '--format=%s'), new RegExp(`^Merge ${run.branch}`))
  // Task done, branch and worktree gone
  const after = await taskOf(task.id)
  assert.equal(after.status, 'done')
  assert.equal(after.closed_reason, 'merged')
  assert.equal(branchExists(repo, run.branch), false)
  assert.equal(existsSync(run.worktree_path), false)
  const types = after.events.map(e => e.type)
  for (const t of ['card_raised', 'card_answered', 'merged', 'status_changed', 'branch_cleaned']) assert.ok(types.includes(t), t)

  // Answering again is refused
  assert.equal((await post(`/api/cards/${card.id}/answer`, { action: 'merge' })).statusCode, 409)
})

test('Merge refuses a checkout with uncommitted tracked changes and says why on an attention card', { skip }, async () => {
  const repo = makeRepo()
  const { task, run, card } = await finishedTaskWithMergeCard(repo)
  writeFileSync(join(repo, 'README.md'), 'edited by the human\n')

  const { outcome } = (await post(`/api/cards/${card.id}/answer`, { action: 'merge' })).json()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.stage, 'checkout')

  const open = (await get(`/api/cards?status=open&task_id=${task.id}`)).json()
  assert.equal(open.length, 1)
  assert.equal(open[0].kind, 'attention')
  assert.match(open[0].body_md, /uncommitted changes/)
  assert.match(open[0].body_md, /README\.md/)
  assert.equal(open[0].actions.find(a => a.default).effect.mode, 'merge', 'the way out is to try again')

  // Nothing changed: no merge, task still active, branch kept, human's edit intact
  assert.equal(existsSync(join(repo, 'hello.txt')), false)
  assert.equal((await taskOf(task.id)).status, 'active')
  assert.ok(branchExists(repo, run.branch))
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'edited by the human\n')

  // After committing the edit, "Try merge again" lands it
  commitAll(repo, 'human edit')
  const retry = (await post(`/api/cards/${open[0].id}/answer`, { action: 'retry' })).json()
  assert.equal(retry.outcome.ok, true, JSON.stringify(retry))
  assert.equal(existsSync(join(repo, 'hello.txt')), true)
})

test('Merge runs the test command in the worktree first and stops when it fails', { skip }, async () => {
  const repo = makeRepo()
  const { task, card } = await finishedTaskWithMergeCard(repo, {
    test_command: `node -e "console.log('checking'); process.exit(require('fs').existsSync('nope.txt') ? 0 : 3)"`
  })
  assert.match(card.body_md, /runs `node -e/)

  const { outcome } = (await post(`/api/cards/${card.id}/answer`, { action: 'merge' })).json()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.stage, 'tests')
  const [attention] = (await get(`/api/cards?status=open&task_id=${task.id}`)).json()
  assert.match(attention.body_md, /exited with code 3/)
  assert.match(attention.body_md, /checking/, 'command output is shown')
  assert.equal(existsSync(join(repo, 'hello.txt')), false, 'nothing merged')
  const types = (await taskOf(task.id)).events.map(e => e.type)
  assert.ok(types.includes('tests_finished') && types.includes('merge_refused'))
})

test('a passing test command lets the merge through', { skip }, async () => {
  const repo = makeRepo()
  const { card } = await finishedTaskWithMergeCard(repo, {
    test_command: `node -e "process.exit(require('fs').existsSync('hello.txt') ? 0 : 1)"`
  })
  const { outcome } = (await post(`/api/cards/${card.id}/answer`, { action: 'merge' })).json()
  assert.equal(outcome.ok, true, JSON.stringify(outcome))
  assert.equal(existsSync(join(repo, 'hello.txt')), true)
})

test('Discard deletes the branch and drops the task; Keep working changes nothing', { skip }, async () => {
  const repo = makeRepo()
  const first = await finishedTaskWithMergeCard(repo)
  const kept = (await post(`/api/cards/${first.card.id}/answer`, { action: 'keep' })).json()
  assert.equal(kept.outcome, null)
  assert.equal(kept.card.answer, 'keep')
  assert.equal((await taskOf(first.task.id)).status, 'active')
  assert.ok(branchExists(repo, first.run.branch))

  const second = await finishedTaskWithMergeCard(repo)
  const { outcome } = (await post(`/api/cards/${second.card.id}/answer`, { action: 'discard' })).json()
  assert.equal(outcome.ok, true)
  const after = await taskOf(second.task.id)
  assert.equal(after.status, 'dropped')
  assert.equal(branchExists(repo, second.run.branch), false)
  assert.equal(existsSync(join(repo, 'hello.txt')), false)
})

test('Clean up asks on a discard card instead of a confirm dialog', { skip }, async () => {
  const repo = makeRepo()
  const { task, run, card: mergeCard } = await finishedTaskWithMergeCard(repo)
  const res = await post(`/api/tasks/${task.id}/cards/discard`)
  assert.equal(res.statusCode, 200, res.body)
  const card = res.json()
  assert.equal(card.title, `Discard ${run.branch}?`)
  assert.match(card.body_md, /1 commit that `main` does not have/)
  assert.deepEqual(card.actions.map(a => [a.id, !!a.default, !!a.danger]), [['discard', true, true], ['keep', false, false]])
  assert.equal((await post(`/api/tasks/${task.id}/cards/discard`)).json().id, card.id, 'asking twice revises the same card')

  await post(`/api/cards/${card.id}/answer`, { action: 'discard' })
  assert.equal(branchExists(repo, run.branch), false)
  // The merge card can no longer be acted on, so it was put away
  assert.equal((await get(`/api/cards/${mergeCard.id}`)).json().status, 'dismissed')
})

test('a new turn puts the open merge card away; the next finished turn asks again', { skip }, async () => {
  const repo = makeRepo()
  const { task, run, card } = await finishedTaskWithMergeCard(repo)
  const res = await post(`/api/runs/${run.id}/continue`, { prompt: 'more' })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal((await get(`/api/cards/${card.id}`)).json().status, 'dismissed')
  await waitFor(async () => (await get(`/api/runs/${run.id}`)).json().status === 'completed', 'second turn')
  const next = await waitFor(async () => (await get(`/api/cards?status=open&task_id=${task.id}`)).json()[0], 'new merge card')
  assert.notEqual(next.id, card.id)
})

test('settle is refused while the agent runs, the card stays open; dropping a task puts its cards away', { skip }, async () => {
  const repo = makeRepo()
  const { task, run, card } = await finishedTaskWithMergeCard(repo)
  process.env.FAKE_CLAUDE_MODE = 'hang'
  try {
    // Raise a discard card first, then start a turn (which only puts merge cards away)
    const discard = (await post(`/api/tasks/${task.id}/cards/discard`)).json()
    assert.equal((await post(`/api/runs/${run.id}/continue`, { prompt: 'wait' })).statusCode, 200)
    const refused = await post(`/api/cards/${discard.id}/answer`, { action: 'discard' })
    assert.equal(refused.statusCode, 409)
    assert.match(refused.json().error, /still working/)
    assert.equal((await get(`/api/cards/${discard.id}`)).json().status, 'open')
    assert.equal((await post(`/api/tasks/${task.id}/cards/merge`)).statusCode, 409)

    await post(`/api/runs/${run.id}/stop`)
    await waitFor(async () => (await get(`/api/runs/${run.id}`)).json().status === 'stopped', 'stop')
    assert.equal((await post(`/api/tasks/${task.id}/drop`)).statusCode, 200)
    assert.equal((await get(`/api/cards/${discard.id}`)).json().status, 'dismissed')
    assert.equal((await get(`/api/cards/${card.id}`)).json().status, 'dismissed')
  } finally {
    process.env.FAKE_CLAUDE_MODE = 'edit'
  }
})

test('routes: list open first, 404s, bad answers, nothing to merge', { skip }, async () => {
  assert.equal((await get('/api/cards/nope')).statusCode, 404)
  assert.equal((await post('/api/cards/nope/answer', { action: 'x' })).statusCode, 404)
  assert.equal((await post('/api/cards/nope/dismiss')).statusCode, 404)

  const repo = makeRepo()
  const { task, card } = await finishedTaskWithMergeCard(repo)
  assert.equal((await post(`/api/cards/${card.id}/answer`, {})).statusCode, 400)
  assert.equal((await post(`/api/cards/${card.id}/answer`, { action: 'nope' })).statusCode, 400)
  const list = (await get('/api/cards')).json()
  const firstClosed = list.findIndex(c => c.status !== 'open')
  assert.ok(firstClosed === -1 || list.slice(firstClosed).every(c => c.status !== 'open'), 'open cards come first')

  assert.equal((await post(`/api/cards/${card.id}/dismiss`)).json().status, 'dismissed')
  // An ad-hoc task whose agent changed nothing has nothing to merge
  const quiet = tasks.createTask({ title: 'Quiet', prompt: 'p', work_dir: repo })
  assert.equal((await post(`/api/tasks/${quiet.id}/cards/merge`)).statusCode, 409)
  // Asking again for the first task works while its branch exists
  assert.equal((await post(`/api/tasks/${task.id}/cards/merge`)).statusCode, 200)
})
