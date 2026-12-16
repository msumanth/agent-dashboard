import { execFileSync, execFile } from 'child_process'
import { join } from 'path'
import { mkdirSync, rmSync, existsSync, readdirSync, statSync, realpathSync } from 'fs'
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
 * The new branch starts at baseRef (default HEAD).
 * Returns { worktreePath, branch }. For a non-git directory the run works in
 * the directory itself and branch is null.
 */
export async function createWorktree(workDir, runId, taskTitle, baseRef = 'HEAD') {
  if (!isGitRepo(workDir)) {
    return { worktreePath: workDir, branch: null }
  }

  const worktreesRoot = join(workDir, '.worktrees')
  mkdirSync(worktreesRoot, { recursive: true })

  const branch = `agent/${sanitizeBranch(taskTitle)}-${runId.slice(0, 8)}`
  const worktreePath = join(worktreesRoot, runId)

  try {
    await git(['worktree', 'add', '-b', branch, worktreePath, baseRef], workDir)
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
 * Called at the end of each turn. Commits anything the agent left
 * uncommitted to the run's branch and keeps the worktree, so the same
 * session can be continued there. Returns { committed, error }.
 */
export async function saveWorktree(workDir, worktreePath, branch, runId) {
  if (!branch || !worktreePath || worktreePath === workDir || !existsSync(worktreePath)) {
    return { committed: false, error: null }
  }
  try {
    return { committed: await commitPendingChanges(worktreePath, runId), error: null }
  } catch (err) {
    return { committed: false, error: err }
  }
}

/**
 * Make sure a run's worktree exists at its recorded path, recreating it from
 * the run's branch if it was removed (Claude resumes sessions by directory,
 * so the path must stay the same).
 */
export async function ensureWorktree(workDir, worktreePath, branch) {
  if (!branch || !worktreePath || worktreePath === workDir || existsSync(worktreePath)) return
  try { await git(['worktree', 'prune'], workDir) } catch {}
  mkdirSync(join(workDir, '.worktrees'), { recursive: true })
  try {
    await git(['worktree', 'add', worktreePath, branch], workDir)
  } catch (err) {
    throw new Error(`Failed to recreate worktree for ${branch}: ${err.message}`)
  }
}

async function isWorktreeRoot(path) {
  try {
    const { stdout } = await git(['rev-parse', '--show-toplevel'], path)
    return realpathSync(stdout.trim()) === realpathSync(path)
  } catch {
    return false
  }
}

/**
 * Remove worktree folders under <workDir>/.worktrees that no kept run owns.
 * Leftover changes are committed to the folder's branch first; a folder
 * whose changes cannot be saved is left in place. Returns removed paths.
 */
export async function sweepWorktrees(workDir, keepRunIds) {
  const root = join(workDir, '.worktrees')
  if (!isGitRepo(workDir)) return []
  // Forget worktrees whose folders are gone (deleted by hand, or a crash mid-removal),
  // so their branches can be checked out and deleted again
  try { await git(['worktree', 'prune'], workDir) } catch {}
  if (!existsSync(root)) return []
  const removed = []
  for (const name of readdirSync(root)) {
    if (keepRunIds.has(name)) continue
    const path = join(root, name)
    if (!statSync(path).isDirectory()) continue
    // Only touch real worktrees: inside the repo any folder resolves to the
    // main checkout, and committing there would land on the user's branch.
    if (!(await isWorktreeRoot(path))) continue
    try {
      await commitPendingChanges(path, name)
    } catch {
      continue // could not save its changes: keep it
    }
    await removeWorktreeDir(workDir, path)
    removed.push(path)
  }
  return removed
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

/** The branch checked out in workDir, or null when HEAD is detached. */
export async function currentBranch(workDir) {
  try {
    const { stdout } = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], workDir)
    return stdout.trim() || null
  } catch {
    return null
  }
}

/** Tracked files with changes (staged or not) in workDir; untracked files are ignored. */
export async function trackedChanges(workDir) {
  const { stdout } = await git(['status', '--porcelain', '--untracked-files=no'], workDir)
  return stdout.split('\n').filter(Boolean)
}

/** Commits on branch that base does not have, oldest first: [{ sha, subject }]. */
export async function commitsAhead(workDir, base, branch) {
  const { stdout } = await git(['log', '--reverse', '--format=%h%x09%s', `${base}..${branch}`], workDir)
  return stdout.split('\n').filter(Boolean).map(line => {
    const [sha, ...rest] = line.split('\t')
    return { sha, subject: rest.join('\t') }
  })
}

/** One-line summary of what branch changes against base ("3 files changed, ..."). */
export async function diffSummary(workDir, base, branch) {
  const { stdout } = await git(['diff', '--shortstat', `${base}...${branch}`], workDir)
  return stdout.trim()
}

export function branchExists(workDir, branch) {
  return git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], workDir).then(() => true, () => false)
}

/**
 * Merge branch into the branch checked out in workDir with a merge commit.
 * On a conflict the merge is aborted, leaving the checkout as it was.
 * Returns the merge commit's sha. Throws with the reason.
 */
export async function mergeNoFf(workDir, branch, message) {
  // Use the fallback identity only when the user has none configured
  const hasIdentity = await git(['config', 'user.email'], workDir).then(r => !!r.stdout.trim(), () => false)
  const args = [...(hasIdentity ? [] : FALLBACK_IDENTITY), 'merge', '--no-ff', '--no-edit', '-m', message, branch]
  try {
    await git(args, workDir)
  } catch (err) {
    try { await git(['merge', '--abort'], workDir) } catch {}
    const detail = `${err.stdout || ''}${err.stderr || ''}`.trim() || err.message
    throw new Error(`git merge failed: ${detail}`)
  }
  const { stdout } = await git(['rev-parse', '--short', 'HEAD'], workDir)
  return stdout.trim()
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
