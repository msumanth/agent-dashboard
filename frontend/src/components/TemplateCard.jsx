import { useState } from 'react'

// A saved prompt. "Run" makes a new task from it.
export function TemplateCard({ template, onRun, onEdit, onDelete }) {
  const [expanded, setExpanded] = useState(false)
  const [starting, setStarting] = useState(false)

  const run = async () => {
    setStarting(true)
    try { await onRun(template) } finally { setStarting(false) }
  }

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg hover:border-gray-700 transition-colors">
      <div className="flex items-start gap-3 p-4">
        <div className="flex-1 min-w-0">
          <h3 className="font-mono font-semibold text-sm text-white truncate">{template.title}</h3>
          <p className="text-xs text-gray-500 font-mono mt-1 truncate">{template.work_dir}</p>
          <p className="text-xs text-gray-600 font-mono">
            {template.permission_mode} · {template.max_turns} turns
            {template.allowed_tools?.length ? ` · ${template.allowed_tools.join(', ')}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            onClick={run}
            disabled={starting}
            className="px-3 py-1.5 bg-blue-600/20 text-blue-400 border border-blue-600/30 hover:bg-blue-600/30 rounded text-xs font-mono disabled:opacity-50"
            title="Create a new task from this template and start it"
          >
            {starting ? 'Starting...' : 'Run'}
          </button>
          <button
            onClick={() => setExpanded(e => !e)}
            className="px-2 py-1.5 bg-gray-800 text-gray-500 border border-gray-700 hover:border-gray-600 rounded text-xs font-mono"
          >
            {expanded ? '▲' : '▼'}
          </button>
          <button
            onClick={() => onEdit(template)}
            className="px-2 py-1.5 bg-gray-800 text-gray-500 border border-gray-700 hover:text-gray-300 hover:border-gray-600 rounded text-xs font-mono"
          >
            Edit
          </button>
          <button
            onClick={() => { if (confirm(`Delete template "${template.title}"? Tasks made from it are kept.`)) onDelete(template.id) }}
            className="px-2 py-1.5 bg-gray-800 text-red-500/50 border border-gray-700 hover:text-red-400 hover:border-red-800 rounded text-xs font-mono"
          >
            ✕
          </button>
        </div>
      </div>
      {expanded && (
        <div className="px-4 pb-3 border-t border-gray-800/50">
          <p className="text-xs text-gray-600 font-mono mt-3 mb-1">PROMPT</p>
          <pre className="text-xs text-gray-300 font-mono whitespace-pre-wrap bg-gray-950 rounded p-3 max-h-40 overflow-y-auto border border-gray-800">
            {template.prompt}
          </pre>
        </div>
      )}
    </div>
  )
}
