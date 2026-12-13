import { useState } from 'react'
import { StatusBadge } from './StatusBadge'
import { RunLog } from './RunLog'
import { api } from '../api'
import { useWsEvent } from '../useWebSocket'

export function TaskCard({ task, onEdit, onDelete, onRefresh }) {
  const [running, setRunning] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [activeRun, setActiveRun] = useState(() => {
    const runs = task.runs || []
    return runs.find(r => r.status === 'running') || runs[0] || null
  })
  const [showLog, setShowLog] = useState(false)
  const [expanded, setExpanded] = useState(false)

  // Update active run status from WS
  useWsEvent('run_update', (msg) => {
    if (activeRun && msg.runId === activeRun.id) {
      setActiveRun(r => r ? { ...r, status: msg.status } : r)
    }
  })

  const [cleaningUp, setCleaningUp] = useState(null)

  const handleCleanup = async (run) => {
    if (!confirm(`Delete branch ${run.branch} and its worktree? Any work on it that is not merged elsewhere will be lost, and the run can no longer be continued.`)) return
    setCleaningUp(run.id)
    try {
      await api.cleanupRun(run.id)
      onRefresh()
    } catch (err) {
      alert(`Failed to clean up: ${err.message}`)
    } finally {
      setCleaningUp(null)
    }
  }

  const latestStatus = activeRun?.status || 'idle'
  const isRunning = activeRun?.status === 'running'

  const handleRun = async () => {
    setRunning(true)
    try {
      const run = await api.runTask(task.id)
      setActiveRun(run)
      setShowLog(true)
      onRefresh()
    } catch (err) {
      alert(`Failed to start: ${err.message}`)
    } finally {
      setRunning(false)
    }
  }

  const handleStop = async () => {
    if (!activeRun) return
    setStopping(true)
    try {
      await api.stopRun(activeRun.id)
    } catch (err) {
      alert(`Failed to stop: ${err.message}`)
    } finally {
      setStopping(false)
    }
  }

  return (
    <div className="bg-gray-900 border border-gray-800 rounded-lg overflow-hidden hover:border-gray-700 transition-colors">
      {/* Header */}
      <div className="flex items-start gap-3 p-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-mono font-semibold text-sm text-white truncate">{task.title}</h3>
            <StatusBadge status={latestStatus} />
          </div>
          <p className="text-xs text-gray-500 font-mono mt-1 truncate">{task.work_dir}</p>
          {task.git_repo && (
            <p className="text-xs text-blue-500/60 font-mono truncate">{task.git_repo}</p>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {isRunning ? (
            <button
              onClick={handleStop}
              disabled={stopping}
              className="px-3 py-1.5 bg-red-600/20 text-red-400 border border-red-600/30 hover:bg-red-600/30 rounded text-xs font-mono disabled:opacity-50 transition-colors"
            >
              {stopping ? 'Stopping...' : 'Stop'}
            </button>
          ) : (
            <button
              onClick={handleRun}
              disabled={running}
              className="px-3 py-1.5 bg-blue-600/20 text-blue-400 border border-blue-600/30 hover:bg-blue-600/30 rounded text-xs font-mono disabled:opacity-50 transition-colors"
            >
              {running ? 'Starting...' : 'Run'}
            </button>
          )}

          {activeRun && (
            <button
              onClick={() => setShowLog(l => !l)}
              className={`px-3 py-1.5 rounded text-xs font-mono border transition-colors ${
                showLog
                  ? 'bg-gray-700 text-gray-200 border-gray-600'
                  : 'bg-gray-800 text-gray-400 border-gray-700 hover:border-gray-600'
              }`}
            >
              Logs
            </button>
          )}

          <button
            onClick={() => setExpanded(e => !e)}
            className="px-2 py-1.5 bg-gray-800 text-gray-500 border border-gray-700 hover:border-gray-600 rounded text-xs font-mono"
          >
            {expanded ? '▲' : '▼'}
          </button>

          <button
            onClick={() => onEdit(task)}
            className="px-2 py-1.5 bg-gray-800 text-gray-500 border border-gray-700 hover:text-gray-300 hover:border-gray-600 rounded text-xs font-mono"
          >
            Edit
          </button>

          <button
            onClick={() => { if (confirm(`Delete "${task.title}"?`)) onDelete(task.id) }}
            className="px-2 py-1.5 bg-gray-800 text-red-500/50 border border-gray-700 hover:text-red-400 hover:border-red-800 rounded text-xs font-mono"
          >
            ✕
          </button>
        </div>
      </div>

      {/* Prompt preview */}
      {expanded && (
        <div className="px-4 pb-3 border-t border-gray-800/50">
          <p className="text-xs text-gray-600 font-mono mt-3 mb-1">PROMPT</p>
          <pre className="text-xs text-gray-300 font-mono whitespace-pre-wrap bg-gray-950 rounded p-3 max-h-32 overflow-y-auto border border-gray-800">
            {task.prompt}
          </pre>

          {task.runs && task.runs.length > 0 && (
            <>
              <p className="text-xs text-gray-600 font-mono mt-3 mb-1">RUN HISTORY</p>
              <div className="space-y-1">
                {task.runs.slice(0, 5).map(r => {
                  const canCleanup = r.branch && !r.branch_deleted_at && r.status !== 'running' && r.status !== 'pending'
                  return (
                    <div
                      key={r.id}
                      className={`flex items-center gap-2 text-xs font-mono px-2 py-1 rounded transition-colors ${
                        activeRun?.id === r.id ? 'bg-gray-800' : 'hover:bg-gray-800/50'
                      }`}
                    >
                      <button
                        onClick={() => { setActiveRun(r); setShowLog(true) }}
                        className="flex-1 min-w-0 flex items-center gap-2 text-left"
                      >
                        <StatusBadge status={r.status} />
                        <span className="text-gray-500">{r.id.slice(0, 8)}</span>
                        <span className="text-gray-600">{r.started_at?.slice(0, 16) || r.created_at?.slice(0, 16)}</span>
                        {r.branch && (
                          <span
                            className={`truncate ${r.branch_deleted_at ? 'text-gray-700 line-through' : 'text-purple-400/70'}`}
                            title={r.branch_deleted_at ? 'Branch deleted' : 'Branch with this run\'s work'}
                          >
                            {r.branch}
                          </span>
                        )}
                      </button>
                      {canCleanup && (
                        <button
                          onClick={() => handleCleanup(r)}
                          disabled={cleaningUp === r.id}
                          className="shrink-0 px-2 py-0.5 bg-gray-800 text-gray-400 border border-gray-700 hover:text-red-400 hover:border-red-800 rounded disabled:opacity-50"
                        >
                          {cleaningUp === r.id ? 'Cleaning...' : 'Clean up branch'}
                        </button>
                      )}
                    </div>
                  )
                })}
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* Log viewer */}
      {showLog && activeRun && (
        <div className="border-t border-gray-800 h-80">
          <RunLog run={activeRun} />
        </div>
      )}
    </div>
  )
}
