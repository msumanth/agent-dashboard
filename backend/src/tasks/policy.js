// Choices the owner may want to flip, kept in one place.

/**
 * Where a retry's working copy starts:
 *   'head'            - a fresh branch from the repo's current HEAD (a new attempt)
 *   'previous-branch' - from the retried task's branch, continuing its work
 */
export const RETRY_BASE = 'head'

/**
 * Status for a task created from a run that existed before tasks had a
 * lifecycle (the step-4 data migration). A run whose branch was cleaned up
 * can no longer be continued, so it is dropped; any other run stays active
 * (idle and continuable) until the owner marks it done.
 */
export function migratedTaskStatus(run) {
  if (run.branch_deleted_at) return { status: 'dropped', closed_reason: 'discarded' }
  return { status: 'active', closed_reason: null }
}
