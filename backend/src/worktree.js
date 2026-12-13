import { execFileSync, execFile } from 'child_process'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync } from 'fs'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

// Arguments are passed as an array (no shell), so titles and paths need no quoting.
function git(args, cwd) {
  return execFileAsync('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })
}

// Used only when the user has no git identity configured.
const FALLBACK_IDENTITY = ['-c', 'user.name=Agent Taskboard', '-c', 'user.email=agent-taskboard@localhost']

export function isGitRepo(dir) {
  try {
    execFileSync('git', ['rev-parse', '--git-dir'], { cwd: dir, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

export function sanitizeBranch(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 50)
}

/**
 * Create an isolated git worktree for a run.
 * Returns { worktreePath, branch }. For a non-git directory the run works in
 * the directory itself and branch is null.
 */
export async function createWorktree(workDir, runId, taskTitle) {
  if (!isGitRepo(workDir)) {
    return { worktreePath: workDir, branch: null }
  }

  const worktreesRoot = join(workDir, '.worktrees')
  mkdirSync(worktreesRoot, { recursive: true })

  const branch = `agent/${sanitizeBranch(taskTitle)}-${runId.slice(0, 8)}`
  const worktreePath = join(worktreesRoot, runId)

  try {
    await git(['worktree', 'add', '-b', branch, worktreePath, 'HEAD'], workDir)
  } catch (err) {
    throw new Error(`Failed to create worktree: ${err.message}`)
  }

  return { worktreePath, branch }
}

/**
 * Commit anything the agent left uncommitted in the worktree to its branch.
 * Returns true if a commit was made.
 */
export async function commitPendingChanges(worktreePath, runId) {
  const { stdout } = await git(['status', '--porcelain'], worktreePath)
  if (!stdout.trim()) return false

  await git(['add', '-A'], worktreePath)
  const message = `agent run ${runId}`
  try {
    await git(['commit', '--no-verify', '-m', message], worktreePath)
  } catch {
    // Most likely no user.name/user.email configured
    await git([...FALLBACK_IDENTITY, 'commit', '--no-verify', '-m', message], worktreePath)
  }
  return true
}

async function removeWorktreeDir(workDir, worktreePath) {
  try {
    await git(['worktree', 'remove', '--force', worktreePath], workDir)
  } catch {
    if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true })
    try { await git(['worktree', 'prune'], workDir) } catch {}
  }
}

/**
 * Called when a run ends. Keeps the agent's branch so its work survives:
 * uncommitted changes are committed to the branch, then only the worktree
 * directory is removed. Returns { committed, error }.
 */
export async function finalizeWorktree(workDir, worktreePath, branch, runId) {
  if (!branch || !worktreePath || worktreePath === workDir) return { committed: false }

  let committed = false
  let error = null
  if (existsSync(worktreePath)) {
    try {
      committed = await commitPendingChanges(worktreePath, runId)
    } catch (err) {
      error = err
    }
  }

  // If saving the changes failed, keep the directory so nothing is lost.
  if (!error) await removeWorktreeDir(workDir, worktreePath)
  return { committed, error }
}

/**
 * Delete a run's branch (and its worktree, if one is still there).
 */
export async function deleteBranch(workDir, branch, worktreePath) {
  if (worktreePath && worktreePath !== workDir && existsSync(worktreePath)) {
    await removeWorktreeDir(workDir, worktreePath)
  }
  try {
    await git(['branch', '-D', branch], workDir)
  } catch (err) {
    // Already gone counts as success
    const exists = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], workDir)
      .then(() => true, () => false)
    if (exists) throw new Error(`Failed to delete branch ${branch}: ${err.message}`)
  }
}

/**
 * List all worktrees for a repo.
 */
export async function listWorktrees(workDir) {
  if (!isGitRepo(workDir)) return []
  try {
    const { stdout } = await git(['worktree', 'list', '--porcelain'], workDir)
    return stdout.trim()
  } catch {
    return []
  }
}
