import { useState, useEffect, useCallback } from 'react'
import { api } from './api'
import { TaskCard } from './components/TaskCard'
import { TemplateCard } from './components/TemplateCard'
import { TaskForm } from './components/TaskForm'
import { CardStack } from './components/CardStack'
import { Inbox } from './components/Inbox'
import { FirstMate } from './components/FirstMate'
import { useWsEvent } from './useWebSocket'

const TASK_FILTERS = ['all', 'open', 'active', 'done', 'dropped']

/** Order tasks so children follow their parent, with their depth. */
function withChildren(tasks) {
  const byParent = new Map()
  const ids = new Set(tasks.map(t => t.id))
  for (const t of tasks) {
    const key = t.parent_id && ids.has(t.parent_id) ? t.parent_id : null
    if (!byParent.has(key)) byParent.set(key, [])
    byParent.get(key).push(t)
  }
  const out = []
  const walk = (parent, depth) => {
    for (const t of byParent.get(parent) || []) {
      out.push({ task: t, depth })
      walk(t.id, depth + 1)
    }
  }
  walk(null, 0)
  return out
}

export default function App() {
  const [view, setView] = useState('tasks') // tasks | inbox | templates
  const [tasks, setTasks] = useState([])
  const [templates, setTemplates] = useState([])
  const [cards, setCards] = useState([])
  const [inbox, setInbox] = useState({ items: [], unacked: 0 })
  const [firstMate, setFirstMate] = useState(null)
  const [loading, setLoading] = useState(true)
  const [modal, setModal] = useState(null) // null | { mode: 'create' | 'edit', template? }
  const [filter, setFilter] = useState('active')
  const [search, setSearch] = useState('')

  const load = useCallback(async () => {
    try {
      const [t, tpl, c, inb] = await Promise.all([api.getTasks(), api.getTemplates(), api.getCards(), api.getInbox()])
      setTasks(t)
      setTemplates(tpl)
      setCards(c)
      setInbox(inb)
    } catch (err) {
      console.error('Failed to load:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  // Refresh on run status changes
  useWsEvent('run_update', () => { load() })
  useWsEvent('card_update', () => { load() })
  useWsEvent('inbox_update', () => { load() })

  const loadFirstMate = useCallback(() => { api.getOrchestrator().then(setFirstMate).catch(() => {}) }, [])
  useEffect(() => { loadFirstMate() }, [loadFirstMate])
  useWsEvent('orchestrator_update', () => { loadFirstMate() })
  const toggleFirstMate = async () => {
    setFirstMate(await api.setOrchestrator(!firstMate?.enabled))
  }

  const tasksById = new Map(tasks.map(t => [t.id, t]))
  const openCardsByTask = new Map()
  for (const c of cards) {
    if (c.status === 'open' && c.task_id) openCardsByTask.set(c.task_id, (openCardsByTask.get(c.task_id) || 0) + 1)
  }
  const showCards = () => {
    setView('tasks')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const runningCount = tasks.filter(t => t.activity === 'running').length

  const handleSaveTemplate = async (form) => {
    if (modal?.mode === 'edit') await api.updateTemplate(modal.template.id, form)
    else await api.createTemplate(form)
    setModal(null)
    setView('templates')
    load()
  }

  // form carries the graph fields: parent_id, blocked_by, start, start_policy
  const handleRunOnce = async (form) => {
    await api.createTask(form)
    setModal(null)
    setView('tasks')
    setFilter(form.start ? 'active' : 'all')
    load()
  }

  const handleRunTemplate = async (template) => {
    try {
      await api.runTemplate(template.id)
      setView('tasks')
      setFilter('active')
      load()
    } catch (err) {
      alert(`Failed to start: ${err.message}`)
    }
  }

  const openTask = (id) => {
    setView('tasks')
    setFilter('all')
    setSearch('')
    setTimeout(() => document.getElementById(`task-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50)
  }

  const q = search.toLowerCase()
  const matches = x => !q || x.title.toLowerCase().includes(q) || x.work_dir.toLowerCase().includes(q)
  const visibleTasks = withChildren(tasks.filter(t => matches(t) && (filter === 'all' || t.status === filter)))
  const visibleTemplates = templates.filter(matches)
  const counts = Object.fromEntries(TASK_FILTERS.map(f => [f, f === 'all' ? tasks.length : tasks.filter(t => t.status === f).length]))

  return (
    <div className="min-h-screen bg-gray-950 font-mono">
      {/* Topbar */}
      <header className="border-b border-gray-800 px-6 py-3 flex items-center gap-4">
        <div className="flex items-center gap-3">
          <span className="text-white font-semibold text-sm">Agent Taskboard</span>
          {runningCount > 0 && (
            <span className="text-xs bg-blue-500/20 text-blue-400 border border-blue-500/30 px-2 py-0.5 rounded animate-pulse">
              {runningCount} running
            </span>
          )}
        </div>

        <nav className="flex gap-1">
          {[['tasks', `Tasks (${tasks.length})`], ['inbox', `Inbox${inbox.unacked ? ` (${inbox.unacked})` : ''}`], ['templates', `Templates (${templates.length})`]].map(([v, label]) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`text-xs px-3 py-1.5 rounded transition-colors ${
                view === v ? 'bg-gray-800 text-white border border-gray-700' : 'text-gray-500 hover:text-gray-300 border border-transparent'
              }`}
            >
              {label}
            </button>
          ))}
        </nav>

        <div className="flex-1 flex items-center gap-2">
          {view !== 'inbox' && (
            <input
              className="bg-gray-900 border border-gray-800 rounded px-3 py-1.5 text-xs w-56 focus:outline-none focus:border-gray-600"
              placeholder={view === 'tasks' ? 'Search tasks...' : 'Search templates...'}
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          )}
          {view === 'tasks' && (
            <div className="flex gap-1">
              {TASK_FILTERS.map(f => (
                <button
                  key={f}
                  onClick={() => setFilter(f)}
                  className={`text-xs px-2 py-1 rounded transition-colors ${
                    filter === f ? 'bg-gray-700 text-gray-200' : 'text-gray-500 hover:text-gray-300'
                  }`}
                >
                  {f} <span className="text-gray-600">{counts[f]}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <button
            onClick={toggleFirstMate}
            title={firstMate?.enabled
              ? 'Turn the first mate off. Messages to it wait until it is on again.'
              : 'Turn on the first mate: an orchestrator agent you can ask for work. Each message costs a Claude turn on your account.'}
            className={`text-xs px-3 py-1.5 rounded border font-mono ${firstMate?.enabled
              ? 'text-emerald-300 border-emerald-600/40 bg-emerald-600/10'
              : 'text-gray-500 border-gray-800 hover:text-gray-300'}`}
          >
            first mate: {firstMate?.enabled ? 'on' : 'off'}
          </button>
          <button
          onClick={() => setModal({ mode: 'create' })}
          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 rounded text-xs font-mono transition-colors"
        >
          + New
        </button>
      </header>

      {/* Content */}
      <main className="p-6">
        {loading ? (
          <div className="text-gray-600 text-sm">Loading...</div>
        ) : view === 'inbox' ? (
          <Inbox items={inbox.items} tasksById={tasksById} onOpenTask={openTask} onChanged={load} />
        ) : view === 'tasks' ? (
          <>
          <FirstMate state={firstMate} onChanged={loadFirstMate} onOpenTask={openTask} />
          <CardStack cards={cards} tasksById={tasksById} onOpenTask={openTask} onChanged={load} />
          {visibleTasks.length === 0 ? (
            <div className="text-center py-24">
              <p className="text-gray-600 text-sm mb-4">
                {tasks.length === 0
                  ? 'No tasks yet. Run a template, or create a new prompt and run it once.'
                  : `No ${filter === 'all' ? '' : filter + ' '}tasks${search ? ' match the search' : ''}.`}
              </p>
              {tasks.length === 0 && (
                <button
                  onClick={() => setModal({ mode: 'create' })}
                  className="text-xs text-blue-500 hover:text-blue-400 border border-blue-500/30 px-4 py-2 rounded"
                >
                  New prompt
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-3 max-w-4xl mx-auto">
              {visibleTasks.map(({ task, depth }) => (
                <div key={task.id} id={`task-${task.id}`}>
                  <TaskCard task={task} depth={depth} onRefresh={load} onOpenTask={openTask}
                    onAddSubtask={id => setModal({ mode: 'create', parentId: id })}
                    openCards={openCardsByTask.get(task.id) || 0} onShowCards={showCards} />
                </div>
              ))}
            </div>
          )}
          </>
        ) : visibleTemplates.length === 0 ? (
          <div className="text-center py-24">
            <p className="text-gray-600 text-sm mb-4">{templates.length === 0 ? 'No templates yet.' : 'No templates match the search.'}</p>
            {templates.length === 0 && (
              <button
                onClick={() => setModal({ mode: 'create' })}
                className="text-xs text-blue-500 hover:text-blue-400 border border-blue-500/30 px-4 py-2 rounded"
              >
                Create your first template
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3 max-w-4xl mx-auto">
            {visibleTemplates.map(t => (
              <TemplateCard
                key={t.id}
                template={t}
                onRun={handleRunTemplate}
                onEdit={tpl => setModal({ mode: 'edit', template: tpl })}
                onDelete={async id => { await api.deleteTemplate(id); load() }}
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
                {modal.mode === 'edit' ? 'Edit Template'
                  : modal.parentId ? `New subtask of ${tasksById.get(modal.parentId)?.title || 'task'}` : 'New Prompt'}
              </h2>
              <button onClick={() => setModal(null)} className="text-gray-500 hover:text-gray-300 text-lg">✕</button>
            </div>
            <div className="p-6">
              <TaskForm
                task={modal.template}
                tasks={tasks}
                parentId={modal.parentId || ''}
                onSave={handleSaveTemplate}
                onRunOnce={modal.mode === 'create' ? handleRunOnce : undefined}
                onCancel={() => setModal(null)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
