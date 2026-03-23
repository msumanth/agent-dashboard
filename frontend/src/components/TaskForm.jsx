import { useState, useEffect } from 'react'

const COMMON_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'WebFetch']

const EMPTY = {
  title: '',
  prompt: '',
  work_dir: '',
  git_repo: '',
  allowed_tools: [],
  max_turns: 20
}

export function TaskForm({ task, onSave, onCancel }) {
  const [form, setForm] = useState(EMPTY)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (task) {
      setForm({
        title: task.title || '',
        prompt: task.prompt || '',
        work_dir: task.work_dir || '',
        git_repo: task.git_repo || '',
        allowed_tools: task.allowed_tools || [],
        max_turns: task.max_turns ?? 20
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

  const handleSubmit = async (e) => {
    e.preventDefault()
    setSaving(true)
    try {
      await onSave(form)
    } finally {
      setSaving(false)
    }
  }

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
            {form.allowed_tools.length === 0 ? '(all tools allowed)' : `${form.allowed_tools.length} selected`}
          </span>
        </div>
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

      <div className="flex gap-2 pt-2">
        <button
          type="submit"
          disabled={saving}
          className="px-4 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded text-sm font-mono transition-colors"
        >
          {saving ? 'Saving...' : task ? 'Update Task' : 'Create Task'}
        </button>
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
