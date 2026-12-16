import { useState, useEffect } from 'react'

const COMMON_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch']

const PERMISSION_MODES = [
  { value: 'default',           label: 'default — tools needing approval are denied' },
  { value: 'acceptEdits',       label: 'acceptEdits — file edits allowed automatically' },
  { value: 'bypassPermissions', label: 'bypassPermissions — every tool allowed (use with care)' },
  { value: 'plan',              label: 'plan — read-only planning, no changes' },
]

const EMPTY = {
  title: '',
  prompt: '',
  work_dir: '',
  git_repo: '',
  allowed_tools: [],
  max_turns: 20,
  permission_mode: 'default',
  test_command: ''
}

// How a one-off task starts: now, by itself once its blockers are done, or only when you press Start
const START_CHOICES = [
  { value: 'now',        label: 'Start now' },
  { value: 'when-ready', label: 'Start by itself when ready' },
  { value: 'on-request', label: 'Wait until I start it' }
]

const GRAPH_EMPTY = { parent_id: '', blocked_by: [], start: 'now' }

/** Where a new one-off task sits in the task graph: parent, blockers, start policy. */
function GraphFields({ graph, setGraph, tasks }) {
  const live = tasks.filter(t => t.status === 'open' || t.status === 'active')
  const candidates = tasks.filter(t => t.status !== 'dropped')
  const setG = (k, v) => setGraph(g => ({ ...g, [k]: v }))
  const notDone = ids => ids.some(id => tasks.find(t => t.id === id)?.status !== 'done')
  // Picking a blocker that isn't done rules out starting now, so switch to starting when ready
  const toggleBlocker = id => setGraph(g => {
    const blocked_by = g.blocked_by.includes(id) ? g.blocked_by.filter(x => x !== id) : [...g.blocked_by, id]
    return { ...g, blocked_by, start: g.start === 'now' && notDone(blocked_by) ? 'when-ready' : g.start }
  })
  const waiting = notDone(graph.blocked_by)

  return (
    <fieldset className="border border-gray-800 rounded p-3 space-y-3">
      <legend className="text-xs text-gray-400 px-1">Task graph (for Run once)</legend>
      <div>
        <label className="block text-xs text-gray-400 mb-1">Parent</label>
        <select
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={graph.parent_id}
          onChange={e => setG('parent_id', e.target.value)}
        >
          <option value="">none</option>
          {live.map(t => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
      </div>
      <div>
        <label className="block text-xs text-gray-400 mb-1">Blocked by (starts only after these are done)</label>
        {candidates.length === 0 ? (
          <p className="text-xs text-gray-600">No other tasks.</p>
        ) : (
          <div className="flex flex-wrap gap-2 max-h-28 overflow-y-auto">
            {candidates.map(t => (
              <button
                key={t.id}
                type="button"
                onClick={() => toggleBlocker(t.id)}
                className={`text-xs px-2 py-1 rounded border font-mono transition-colors ${
                  graph.blocked_by.includes(t.id)
                    ? 'bg-amber-600/20 border-amber-500 text-amber-300'
                    : 'border-gray-700 text-gray-500 hover:border-gray-500'
                }`}
              >
                {t.title} <span className="text-gray-600">· {t.status}</span>
              </button>
            ))}
          </div>
        )}
      </div>
      <div>
        <label className="block text-xs text-gray-400 mb-1">Start</label>
        <div className="flex flex-wrap gap-3">
          {START_CHOICES.map(c => {
            const disabled = c.value === 'now' && waiting
            return (
              <label key={c.value} className={`text-xs flex items-center gap-1 ${disabled ? 'text-gray-600' : 'text-gray-300'}`}>
                <input type="radio" name="start" value={c.value} disabled={disabled}
                  checked={graph.start === c.value} onChange={() => setG('start', c.value)} />
                {c.label}
              </label>
            )
          })}
        </div>
        {waiting && <p className="text-xs text-gray-600 mt-1">A blocker isn't done yet, so it can't start now.</p>}
      </div>
    </fieldset>
  )
}

/** The fields createTask gets for a one-off task from the graph choices. */
export function graphPayload(graph) {
  return {
    parent_id: graph.parent_id || null,
    blocked_by: graph.blocked_by,
    start: graph.start === 'now',
    start_policy: graph.start === 'when-ready' ? 'when-ready' : 'on-request'
  }
}

export function TaskForm({ task, onSave, onRunOnce, onCancel, tasks = [], parentId = '' }) {
  const [form, setForm] = useState(EMPTY)
  const [saving, setSaving] = useState(false)
  const [graph, setGraph] = useState({ ...GRAPH_EMPTY, parent_id: parentId })

  useEffect(() => {
    if (task) {
      setForm({
        title: task.title || '',
        prompt: task.prompt || '',
        work_dir: task.work_dir || '',
        git_repo: task.git_repo || '',
        allowed_tools: task.allowed_tools || [],
        max_turns: task.max_turns ?? 20,
        permission_mode: task.permission_mode || 'default',
        test_command: task.test_command || ''
      })
    } else {
      setForm(EMPTY)
    }
  }, [task])

  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  const toggleTool = (tool) => {
    set('allowed_tools', form.allowed_tools.includes(tool)
      ? form.allowed_tools.filter(t => t !== tool)
      : [...form.allowed_tools, tool]
    )
  }

  const submitWith = (fn) => async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      await fn(form)
    } finally {
      setSaving(false)
    }
  }
  const handleSubmit = submitWith(onSave)
  // Blockers can finish (or be deleted) while the form is open; never send start now with one still live
  const graphNow = graph.start === 'now' && graph.blocked_by.some(id => tasks.find(t => t.id === id)?.status !== 'done')
    ? { ...graph, start: 'when-ready' } : graph
  const runOnceLabel = graphNow.start === 'now' ? 'Run once (don\'t save)' : 'Create task (don\'t save)'

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div>
        <label className="block text-xs text-gray-400 mb-1">Task Title</label>
        <input
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.title}
          onChange={e => set('title', e.target.value)}
          placeholder="e.g. Implement auth module"
          required
        />
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Working Directory</label>
        <input
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.work_dir}
          onChange={e => set('work_dir', e.target.value)}
          placeholder="C:\Source\Repos\MyProject"
          required
        />
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Git Repo (optional — for display)</label>
        <input
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.git_repo}
          onChange={e => set('git_repo', e.target.value)}
          placeholder="https://github.com/org/repo"
        />
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Test command (optional — runs in the agent's worktree before a merge)</label>
        <input
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.test_command}
          onChange={e => set('test_command', e.target.value)}
          placeholder="npm test"
        />
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Prompt</label>
        <textarea
          className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500 resize-y min-h-32"
          value={form.prompt}
          onChange={e => set('prompt', e.target.value)}
          placeholder="Describe what the agent should do..."
          required
        />
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-2">Allowed Tools</label>
        <div className="flex flex-wrap gap-2">
          {COMMON_TOOLS.map(tool => (
            <button
              key={tool}
              type="button"
              onClick={() => toggleTool(tool)}
              className={`text-xs font-mono px-2 py-1 rounded border transition-colors ${
                form.allowed_tools.includes(tool)
                  ? 'bg-blue-500/20 text-blue-400 border-blue-500/40'
                  : 'bg-gray-800 text-gray-500 border-gray-700 hover:border-gray-500'
              }`}
            >
              {tool}
            </button>
          ))}
          <span className="text-xs text-gray-600 self-center ml-1">
            {form.allowed_tools.length === 0 ? '(none pre-approved)' : `${form.allowed_tools.length} pre-approved`}
          </span>
        </div>
        <p className="text-xs text-gray-600 mt-1">
          Runs are headless, so nobody can approve a tool mid-run. Tools that need permission
          (Bash, Edit, Write, web) are denied unless selected here or allowed by the permission mode.
        </p>
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Permission Mode</label>
        <select
          className="bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.permission_mode}
          onChange={e => set('permission_mode', e.target.value)}
        >
          {PERMISSION_MODES.map(m => (
            <option key={m.value} value={m.value}>{m.label}</option>
          ))}
        </select>
      </div>

      <div>
        <label className="block text-xs text-gray-400 mb-1">Max Turns</label>
        <input
          type="number"
          min={1}
          max={200}
          className="w-24 bg-gray-900 border border-gray-700 rounded px-3 py-2 text-sm font-mono focus:outline-none focus:border-blue-500"
          value={form.max_turns}
          onChange={e => set('max_turns', parseInt(e.target.value) || 20)}
        />
      </div>

      {!task && onRunOnce && <GraphFields graph={graph} setGraph={setGraph} tasks={tasks} />}

      <div className="flex gap-2 pt-2">
        <button
          type="submit"
          disabled={saving}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded text-sm font-mono transition-colors"
        >
          {saving ? 'Saving...' : task ? 'Update Template' : 'Save Template'}
        </button>
        {!task && onRunOnce && (
          <button
            type="button"
            disabled={saving}
            onClick={e => {
              if (e.currentTarget.form.reportValidity()) submitWith(f => onRunOnce({ ...f, ...graphPayload(graphNow) }))(e)
            }}
            className="px-4 py-2 bg-purple-600/20 text-purple-300 border border-purple-600/30 hover:bg-purple-600/30 disabled:opacity-50 rounded text-sm font-mono transition-colors"
          >
            {runOnceLabel}
          </button>
        )}
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 bg-gray-800 hover:bg-gray-700 rounded text-sm font-mono transition-colors"
        >
          Cancel
        </button>
      </div>
    </form>
  )
}
