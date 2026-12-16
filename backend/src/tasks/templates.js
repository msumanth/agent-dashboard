import { randomUUID } from 'crypto'
import { getDb } from '../db.js'
import { PERMISSION_MODES } from '../session/claudeCli.js'

/** The only writer of templates: saved prompts that tasks are made from. */

const fail = (statusCode, message) => Object.assign(new Error(message), { statusCode })

function decode(t) {
  return t && { ...t, allowed_tools: t.allowed_tools ? JSON.parse(t.allowed_tools) : [] }
}

function checkPermissionMode(mode) {
  if (mode !== undefined && mode !== null && !PERMISSION_MODES.includes(mode)) {
    throw fail(400, `permission_mode must be one of ${PERMISSION_MODES.join(', ')}`)
  }
}

export function listTemplates() {
  return getDb().prepare('SELECT * FROM templates ORDER BY created_at DESC, rowid DESC').all().map(decode)
}

export function getTemplate(id) {
  return decode(getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id))
}

export function createTemplate({ title, prompt, work_dir, git_repo, allowed_tools = [], max_turns = 20, permission_mode = 'default', test_command = null } = {}) {
  if (!title || !prompt || !work_dir) throw fail(400, 'title, prompt, work_dir are required')
  checkPermissionMode(permission_mode)
  const id = randomUUID()
  getDb().prepare(`
    INSERT INTO templates (id, title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode, test_command)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, title, prompt, work_dir, git_repo || null, JSON.stringify(allowed_tools), max_turns, permission_mode || 'default',
    test_command?.trim() || null)
  return getTemplate(id)
}

export function updateTemplate(id, changes = {}) {
  const t = getDb().prepare('SELECT * FROM templates WHERE id = ?').get(id)
  if (!t) throw fail(404, 'Not found')
  checkPermissionMode(changes.permission_mode)
  getDb().prepare(`
    UPDATE templates SET title=?, prompt=?, work_dir=?, git_repo=?, allowed_tools=?, max_turns=?, permission_mode=?,
      test_command=?, updated_at=datetime('now') WHERE id=?
  `).run(
    changes.title ?? t.title,
    changes.prompt ?? t.prompt,
    changes.work_dir ?? t.work_dir,
    changes.git_repo ?? t.git_repo,
    changes.allowed_tools !== undefined ? JSON.stringify(changes.allowed_tools) : t.allowed_tools,
    changes.max_turns ?? t.max_turns,
    changes.permission_mode ?? t.permission_mode ?? 'default',
    changes.test_command !== undefined ? (changes.test_command?.trim() || null) : t.test_command,
    id
  )
  return getTemplate(id)
}

/** Delete a template. Tasks made from it are kept (their settings are a snapshot). */
export function deleteTemplate(id) {
  const db = getDb()
  db.prepare('UPDATE tasks SET template_id = NULL WHERE template_id = ?').run(id)
  db.prepare('DELETE FROM templates WHERE id = ?').run(id)
}

/** The settings a task copies from a template. */
export function specFromTemplate(t) {
  return {
    title: t.title, prompt: t.prompt, work_dir: t.work_dir, git_repo: t.git_repo,
    allowed_tools: t.allowed_tools, max_turns: t.max_turns, permission_mode: t.permission_mode,
    test_command: t.test_command
  }
}
