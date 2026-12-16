import { getDb } from '../db.js'
import * as cards from './cardService.js'
import * as tasks from '../tasks/taskService.js'
import { onTurn, whileSettling, cleanupRun, isRunActive } from '../agents.js'
import {
  isGitRepo, currentBranch, trackedChanges, commitsAhead, diffSummary, branchExists, mergeNoFf, ensureWorktree
} from '../worktree.js'
import { runTestCommand } from './testCommand.js'

/**
 * Settle effects: what the host does when the human clicks Merge or Discard
 * on a card. Consent is that click and nothing else; the host dispatches on
 * the action's effect, never on its id.
 *
 * Merge: re-run the task's test command (if set) at the branch head, then
 * `git merge --no-ff` into the branch checked out in work_dir, only if that
 * checkout has no changes to tracked files. Then the task is done and the
 * merged branch and its worktree are removed. Any refusal raises an
 * attention card saying why, and changes nothing.
 *
 * Discard: delete the branch and worktree; an unfinished task is dropped.
 */

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

const mergeKey = taskId => `merge:${taskId}`
const discardKey = taskId => `discard:${taskId}`

const MERGE_EFFECT = { kind: 'settle', mode: 'merge' }
const DISCARD_EFFECT = { kind: 'settle', mode: 'discard' }

/** The task's run that still has a branch, newest first. */
function branchRun(taskId) {
  return getDb().prepare(`SELECT * FROM runs WHERE task_id = ? AND branch IS NOT NULL AND branch_deleted_at IS NULL
                          ORDER BY created_at DESC LIMIT 1`).get(taskId)
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function fence(text) {
  return '```\n' + String(text).replace(/```/g, "'''") + '\n```'
}

/** Task, run and base of a task that has a branch to settle. Throws 404/409. */
async function settleTarget(taskId, { duringTurnEnd = false } = {}) {
  const task = tasks.getTaskRow(taskId)
  if (!task) throw fail(404, 'Task not found')
  const run = branchRun(taskId)
  if (!run) throw fail(409, 'Task has no branch to merge or discard')
  if (!duringTurnEnd && (isRunActive(run.id) || run.status === 'running' || run.status === 'pending')) {
    throw fail(409, 'The agent is still working on this task; stop it or wait for the turn to end')
  }
  return { task, run }
}

/**
 * Raise (or revise) the decision card "Merge <branch> into <base>?" for a
 * task. quiet: return null instead of throwing when there is nothing to ask.
 */
export async function raiseMergeCard(taskId, { quiet = false, duringTurnEnd = false } = {}) {
  try {
    const { task, run } = await settleTarget(taskId, { duringTurnEnd })
    if (task.status === 'dropped') throw fail(409, 'Task was dropped')
    if (!isGitRepo(task.work_dir)) throw fail(409, `${task.work_dir} is not a git repository`)
    const base = await currentBranch(task.work_dir)
    if (!base) throw fail(409, `${task.work_dir} has no branch checked out (detached HEAD)`)
    const commits = await commitsAhead(task.work_dir, base, run.branch)
    if (!commits.length) throw fail(409, `${run.branch} has no commits that ${base} does not already have`)
    const summary = await diffSummary(task.work_dir, base, run.branch)

    const shown = commits.slice(-10)
    const lines = [
      `**${task.title}**: ${plural(commits.length, 'commit')}${summary ? `, ${summary}` : ''}.`,
      '',
      ...shown.map(c => `- \`${c.sha}\` ${c.subject}`),
      ...(commits.length > shown.length ? [`- …and ${commits.length - shown.length} earlier`] : []),
      '',
      task.test_command
        ? `Merge first runs \`${task.test_command}\` in the agent's worktree and stops if it fails.`
        : 'No test command is set for this task, so nothing is checked before merging.',
      '',
      `Merging needs \`${base}\` in \`${task.work_dir}\` to have no uncommitted changes to tracked files. It makes a merge commit, marks the task done and deletes the branch.`,
      '',
      'Discard deletes the branch and its worktree and drops the task.'
    ]
    return cards.raiseCard({
      taskId,
      key: mergeKey(taskId),
      kind: 'decision',
      title: `Merge ${run.branch} into ${base}?`,
      body_md: lines.join('\n'),
      actions: [
        { id: 'merge', label: `Merge into ${base}`, default: true, effect: MERGE_EFFECT },
        { id: 'keep', label: task.status === 'active' ? 'Keep working' : 'Not now' },
        { id: 'discard', label: 'Discard branch', danger: true, effect: DISCARD_EFFECT }
      ]
    })
  } catch (err) {
    if (quiet) return null
    throw err
  }
}

/** Ask before deleting a task's branch: the card replaces a confirm dialog. */
export async function raiseDiscardCard(taskId) {
  const { task, run } = await settleTarget(taskId)
  let unmerged = ''
  const base = isGitRepo(task.work_dir) && await currentBranch(task.work_dir)
  if (base) {
    const commits = await commitsAhead(task.work_dir, base, run.branch).catch(() => [])
    unmerged = commits.length
      ? `It has ${plural(commits.length, 'commit')} that \`${base}\` does not have; they will be lost.`
      : `Everything on it is already in \`${base}\`.`
  }
  const closes = task.status === 'open' || task.status === 'active'
  return cards.raiseCard({
    taskId,
    key: discardKey(taskId),
    kind: 'decision',
    title: `Discard ${run.branch}?`,
    body_md: [
      `Deletes the branch \`${run.branch}\` and its worktree. ${unmerged}`.trim(),
      '',
      closes ? 'The task is dropped, since its work cannot go on without the branch.' : `The task stays ${task.status}.`,
      'This cannot be undone from the dashboard.'
    ].join('\n'),
    actions: [
      { id: 'discard', label: 'Discard branch', default: true, danger: true, effect: DISCARD_EFFECT },
      { id: 'keep', label: 'Keep it' }
    ]
  })
}

/** Raise the attention card that says why a settle did not happen. */
function raiseSettleFailure(taskId, branch, { title, reason, output }) {
  return cards.raiseCard({
    taskId,
    key: mergeKey(taskId),
    kind: 'attention',
    title,
    body_md: [reason, ...(output ? ['', fence(output)] : []), '', 'Nothing was merged; the branch is unchanged.'].join('\n'),
    actions: [
      { id: 'retry', label: 'Try merge again', default: true, effect: MERGE_EFFECT },
      { id: 'keep', label: 'Keep working' },
      { id: 'discard', label: 'Discard branch', danger: true, effect: DISCARD_EFFECT }
    ]
  })
}

export async function settleMerge(taskId) {
  return whileSettling(taskId, async () => {
    const { task, run } = await settleTarget(taskId)
    const branch = run.branch
    const refuse = (stage, reason, output) => {
      tasks.recordEvent(taskId, 'host', 'merge_refused', { branch, stage, reason })
      raiseSettleFailure(taskId, branch, { title: `Couldn't merge ${branch}`, reason, output })
      return { ok: false, effect: 'merge', stage, reason }
    }

    if (task.status === 'dropped') return refuse('task', 'The task was dropped.')
    if (!isGitRepo(task.work_dir)) return refuse('checkout', `\`${task.work_dir}\` is not a git repository.`)
    const base = await currentBranch(task.work_dir)
    if (!base) return refuse('checkout', `\`${task.work_dir}\` has no branch checked out (detached HEAD).`)
    if (!(await branchExists(task.work_dir, branch))) return refuse('branch', `The branch \`${branch}\` no longer exists.`)
    const dirty = await trackedChanges(task.work_dir)
    if (dirty.length) {
      return refuse('checkout',
        `\`${base}\` in \`${task.work_dir}\` has uncommitted changes to tracked files. Commit or stash them, then try again.`,
        dirty.slice(0, 20).join('\n'))
    }
    const commits = await commitsAhead(task.work_dir, base, branch)
    if (!commits.length) return refuse('branch', `\`${branch}\` has no commits that \`${base}\` does not already have.`)

    if (task.test_command) {
      try {
        await ensureWorktree(task.work_dir, run.worktree_path, branch)
      } catch (err) {
        return refuse('tests', err.message)
      }
      tasks.recordEvent(taskId, 'host', 'tests_started', { command: task.test_command, branch })
      const result = await runTestCommand(task.test_command, run.worktree_path)
      tasks.recordEvent(taskId, 'host', 'tests_finished', { ok: result.ok, code: result.code, timed_out: result.timedOut })
      if (!result.ok) {
        const why = result.timedOut ? 'timed out' : `exited with code ${result.code ?? result.signal}`
        return refuse('tests', `The test command \`${task.test_command}\` ${why} on \`${branch}\`.`, result.output)
      }
    }

    let commit
    try {
      commit = await mergeNoFf(task.work_dir, branch, `Merge ${branch}: ${task.title}`)
    } catch (err) {
      return refuse('merge', `git could not merge \`${branch}\` into \`${base}\`; the merge was aborted.`, err.message)
    }
    tasks.recordEvent(taskId, 'host', 'merged', { branch, into: base, commit, commits: commits.length })

    // The work is in base now: close the task and remove the merged branch
    const outcome = { ok: true, effect: 'merge', branch, into: base, commit, commits: commits.length }
    try {
      const fresh = tasks.getTaskRow(taskId)
      if (fresh.status === 'open' || fresh.status === 'active') tasks.closeTask(taskId, 'done', { reason: 'merged', actor: 'host' })
      await cleanupRun(run.id)
    } catch (err) {
      outcome.cleanup_error = err.message
    }
    return outcome
  })
}

export async function settleDiscard(taskId) {
  return whileSettling(taskId, async () => {
    const { run } = await settleTarget(taskId)
    try {
      await cleanupRun(run.id)
    } catch (err) {
      tasks.recordEvent(taskId, 'host', 'discard_failed', { branch: run.branch, reason: err.message })
      cards.raiseCard({
        taskId, key: discardKey(taskId), kind: 'attention',
        title: `Couldn't discard ${run.branch}`,
        body_md: fence(err.message)
      })
      return { ok: false, effect: 'discard', reason: err.message }
    }
    return { ok: true, effect: 'discard', branch: run.branch }
  })
}

/**
 * The human clicked an action. Cheap checks run first so a click that cannot
 * be carried out leaves the card open; then the card closes (the click is
 * recorded) and its effect runs. Returns { card, outcome }.
 */
// Effects other modules carry out, by effect kind: fn(card, effect) -> outcome
const effectHandlers = new Map()
export function registerEffect(kind, fn) {
  effectHandlers.set(kind, fn)
}

export async function answer(cardId, actionId) {
  const card = cards.getCard(cardId)
  if (!card) throw fail(404, 'Card not found')
  if (card.status !== 'open') throw fail(409, `Card is already ${card.status}`)
  const chosen = card.actions.find(a => a.id === actionId)
  if (!chosen) throw fail(400, `Card has no action ${actionId}`)
  if (chosen.effect?.kind === 'settle') {
    if (!card.task_id) throw fail(409, 'A settle needs a task')
    await settleTarget(card.task_id)
  }

  const { action } = cards.answerCard(cardId, actionId)
  let outcome = null
  if (action.effect?.kind === 'settle') {
    outcome = action.effect.mode === 'merge' ? await settleMerge(card.task_id) : await settleDiscard(card.task_id)
    cards.recordOutcome(cardId, outcome)
  } else if (action.effect && effectHandlers.has(action.effect.kind)) {
    try {
      outcome = await effectHandlers.get(action.effect.kind)(card, action.effect)
    } catch (err) {
      outcome = { ok: false, effect: action.effect.mode, reason: err.message }
    }
    cards.recordOutcome(cardId, outcome)
  }
  return { card: cards.getCard(cardId), outcome }
}

// A new turn makes an open merge card stale; a successful turn with commits
// asks again.
onTurn(async ({ phase, taskId, status, branch }) => {
  if (phase === 'start') {
    cards.dismissOpenForTask(taskId, { reason: 'a new turn started', keyPrefix: 'merge:' })
  } else if (phase === 'end' && status === 'completed' && branch) {
    const task = tasks.getTaskRow(taskId)
    // The run still reads as running here; the card goes up before it reads finished
    if (task?.status === 'active') await raiseMergeCard(taskId, { quiet: true, duringTurnEnd: true })
  }
})
