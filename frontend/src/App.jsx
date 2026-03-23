import { useState, useEffect, useCallback } from 'react'
import { api } from './api'
import { TaskCard } from './components/TaskCard'
import { TaskForm } from './components/TaskForm'
import { StatusBadge } from './components/StatusBadge'
import { useWsEvent } from './useWebSocket'

export default function App() {
  const [tasks, setTasks] = useState([])
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState(null) // null | { mode: 'create' | 'edit', task? }
  const [filter, setFilter] = useState('all') // all | running | completed | failed
  const [search, setSearch] = useState('')
  const [activeCount, setActiveCount] = useState(0)

  const loadTasks = useCallback(async () => {
    try {
      const data = await api.getTasks()
      setTasks(data)
      setActiveCount(data.filter(t => t.runs?.some(r => r.status === 'running')).length)
    } catch (err) {
      console.error('Failed to load tasks:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { loadTasks() }, [loadTasks])

  // Refresh task list on run status changes
  useWsEvent('run_update', () => {
    setTasks(prev => {
      // Trigger lightweight re-render; full refresh handled below
      return [...prev]
    })
    loadTasks()
  })

  const handleSave = async (form) => {
    if (modal?.mode === 'edit') {
      await api.updateTask(modal.task.id, form)
    } else {
      await api.createTask(form)
    }
    setModal(null)
    loadTasks()
  }

  const handleDelete = async (id) => {
    await api.deleteTask(id)
    loadTasks()
  }

  const filtered = tasks.filter(t => {
    if (search && !t.title.toLowerCase().includes(search.toLowerCase()) &&
        !t.work_dir.toLowerCase().includes(search.toLowerCase())) return false
    if (filter === 'running') return t.runs?.some(r => r.status === 'running')
    if (filter === 'completed') return t.runs?.[0]?.status === 'completed'
    if (filter === 'failed') return t.runs?.[0]?.status === 'failed'
    return true
  })

  return (
    <div className="min-h-screen bg-gray-950 font-mono">
      {/* Topbar */}
      <header className="border-b border-gray-800 px-6 py-3 flex items-center gap-4">
        <div className="flex items-center gap-3">
          <span className="text-white font-semibold text-sm">Agent Taskboard</span>
          {activeCount > 0 && (
            <span className="text-xs bg-blue-500/20 text-blue-400 border border-blue-500/30 px-2 py-0.5 rounded animate-pulse">
              {activeCount} running
            </span>
          )}
        </div>

        <div className="flex-1 flex items-center gap-2">
          <input
            className="bg-gray-900 border border-gray-800 rounded px-3 py-1.5 text-xs w-64 focus:outline-none focus:border-gray-600"
            placeholder="Search tasks..."
            value={search}
            onChange={e => setSearch(e.target.value)}
          />

          <div className="flex gap-1">
            {['all', 'running', 'completed', 'failed'].map(f => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`text-xs px-2 py-1 rounded transition-colors ${
                  filter === f
                    ? 'bg-gray-700 text-gray-200'
                    : 'text-gray-500 hover:text-gray-300'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        <button
          onClick={() => setModal({ mode: 'create' })}
          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 rounded text-xs font-mono transition-colors"
        >
          + New Task
        </button>
      </header>

      {/* Content */}
      <main className="p-6">
        {loading ? (
          <div className="text-gray-600 text-sm">Loading...</div>
        ) : filtered.length === 0 ? (
          <div className="text-center py-24">
            <p className="text-gray-600 text-sm mb-4">
              {tasks.length === 0 ? 'No tasks yet.' : 'No tasks match the filter.'}
            </p>
            {tasks.length === 0 && (
              <button
                onClick={() => setModal({ mode: 'create' })}
                className="text-xs text-blue-500 hover:text-blue-400 border border-blue-500/30 px-4 py-2 rounded"
              >
                Create your first task
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3 max-w-4xl mx-auto">
            {filtered.map(task => (
              <TaskCard
                key={task.id}
                task={task}
                onEdit={t => setModal({ mode: 'edit', task: t })}
                onDelete={handleDelete}
                onRefresh={loadTasks}
              />
            ))}
          </div>
        )}
      </main>

      {/* Modal */}
      {modal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4">
          <div className="bg-gray-900 border border-gray-700 rounded-lg w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-800">
              <h2 className="font-semibold text-sm">
                {modal.mode === 'edit' ? 'Edit Task' : 'New Task'}
              </h2>
              <button onClick={() => setModal(null)} className="text-gray-500 hover:text-gray-300 text-lg">✕</button>
            </div>
            <div className="p-6">
              <TaskForm
                task={modal.task}
                onSave={handleSave}
                onCancel={() => setModal(null)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
