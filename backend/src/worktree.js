import { execSync, exec } from 'child_process'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync } from 'fs'
import { promisify } from 'util'

const execAsync = promisify(exec)

function isGitRepo(dir) {
  try {
    execSync('git rev-parse --git-dir', { cwd: dir, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

function sanitizeBranch(name) {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 50)
}

/**
 * Create an isolated git worktree for a run.
 * Returns { worktreePath, branch } or throws if not a git repo.
 */
export async function createWorktree(workDir, runId, taskTitle) {
  if (!isGitRepo(workDir)) {
    // Not a git repo — just use a temp copy approach or work directly
    // For non-git dirs, we work in the original dir (no isolation)
    return { worktreePath: workDir, branch: null }
  }

  const worktreesRoot = join(workDir, '.worktrees')
  mkdirSync(worktreesRoot, { recursive: true })

  const branch = `agent/${sanitizeBranch(taskTitle)}-${runId.slice(0, 8)}`
  const worktreePath = join(worktreesRoot, runId)

  // Create a new branch from HEAD and add worktree
  try {
    await execAsync(`git worktree add -b "${branch}" "${worktreePath}" HEAD`, { cwd: workDir })
  } catch (err) {
    throw new Error(`Failed to create worktree: ${err.message}`)
  }

  return { worktreePath, branch }
}

/**
 * Remove a worktree after a run completes/stops.
 */
export async function removeWorktree(workDir, worktreePath, branch) {
  if (!worktreePath || worktreePath === workDir) return

  try {
    await execAsync(`git worktree remove "${worktreePath}" --force`, { cwd: workDir })
  } catch {
    // If remove fails, prune stale refs
    try { await execAsync('git worktree prune', { cwd: workDir }) } catch {}
    if (existsSync(worktreePath)) {
      rmSync(worktreePath, { recursive: true, force: true })
    }
  }

  if (branch) {
    try {
      await execAsync(`git branch -D "${branch}"`, { cwd: workDir })
    } catch {}
  }
}

/**
 * List all worktrees for a repo.
 */
export async function listWorktrees(workDir) {
  if (!isGitRepo(workDir)) return []
  try {
    const { stdout } = await execAsync('git worktree list --porcelain', { cwd: workDir })
    return stdout.trim()
  } catch {
    return []
  }
}
