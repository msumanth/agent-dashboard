import { useState } from 'react'
import { StatusBadge } from './StatusBadge'
import { RunLog } from './RunLog'
import { api } from '../api'

const EVENT_LABELS = {
  created: 'created',
  started: 'agent started',
  turn_started: 'turn started',
  turn_ended: 'turn ended',
  stop_requested: 'stop requested',
  status_changed: 'status changed',
  retried: 'retried',
  branch_cleaned: 'branch cleaned up',
  migrated: 'migrated from the old task list',
  card_raised: 'card raised',
  card_revised: 'card revised',
  card_answered: 'card answered',
  card_dismissed: 'card put away',
  tests_started: 'tests started',
  tests_finished: 'tests finished',
  merged: 'merged',
  merge_refused: 'merge refused',
  discard_failed: 'discard failed',
  reported: 'agent reported',
  whose_turn: 'whose turn',
  message_queued: 'message queued',
  messages_delivered: 'messages delivered',
  delivery_failed: 'delivery failed',
}

// Whose move it is on the task, from the backend's whose-turn rule
const WHOSE_STYLE = {
  captain: ['waiting on you', 'text-amber-300 bg-amber-500/10 border-amber-500/30'],
  worker:  ['agent working',  'text-blue-300 bg-blue-500/10 border-blue-500/30'],
  host:    ['sending your message', 'text-purple-300 bg-purple-500/10 border-purple-500/30'],
  nobody:  ['nobody',         'text-gray-500 bg-gray-800/50 border-gray-700'],
}

const REPORT_LABELS = { finished: 'finished', needs_captain: 'needs you', check_back: 'will check back', stop: 'stopped' }

function eventDetail(e) {
  const p = e.payload || {}
  switch (e.type) {
    case 'started': return p.branch ? `on ${p.branch}` : ''
    case 'turn_started': return p.prompt ? `“${p.prompt.length > 80 ? p.prompt.slice(0, 80) + '…' : p.prompt}”` : ''
    case 'turn_ended': return [p.status, p.reason].filter(Boolean).join(' · ')
    case 'status_changed': return `${p.from} → ${p.to}${p.reason ? ` (${p.reason})` : ''}`
    case 'branch_cleaned': return p.branch || ''
    case 'created': return p.retry_of ? 'as a retry' : p.template_id ? 'from a template' : ''
    case 'migrated': return p.status || ''
    case 'card_raised': case 'card_revised': return p.title || ''
    case 'card_answered': return p.label ? `“${p.label}”` : ''
    case 'card_dismissed': return p.reason || ''
    case 'tests_started': return p.command || ''
    case 'tests_finished': return p.ok ? 'passed' : p.timed_out ? 'timed out' : `failed (exit ${p.code})`
    case 'merged': return `${p.branch} → ${p.into} (${p.commit})`
    case 'merge_refused': return `${p.stage}: ${p.reason}`
    case 'discard_failed': return p.reason || ''
    case 'reported': return `${REPORT_LABELS[p.kind] || p.kind}: ${p.summary || ''}`
    case 'whose_turn': return `${WHOSE_STYLE[p.whose]?.[0] || p.whose} (${p.rule})`
    case 'message_queued': return p.text ? `“${p.text}”` : ''
    case 'messages_delivered': return `${p.seqs?.length || 0} as ${p.turn}`
    case 'delivery_failed': return p.reason || ''
    default: return ''
  }
}

function Timeline({ taskId }) {
  const [events, setEvents] = useState(null)
  if (events === null) {
    api.getTask(taskId).then(t => setEvents(t.events || [])).catch(() => setEvents([]))
    return <div className="text-xs text-gray-600 font-mono">Loading…</div>
  }
  return (
    <ol className="space-y-0.5">
      {events.map(e => (
        <li key={e.seq} className="text-xs font-mono flex gap-2">
          <span className="text-gray-600 shrink-0">{e.at?.slice(5, 16)}</span>
          <span className="text-gray-500 shrink-0 w-10">{e.actor}</span>
          <span className="text-gray-300">{EVENT_LABELS[e.type] || e.type}</span>
          <span className="text-gray-500 truncate">{eventDetail(e)}</span>
        </li>
      ))}
    </ol>
  )
}

const btn = 'px-2.5 py-1.5 rounded text-xs font-mono border transition-colors disabled:opacity-50'
const plain = `${btn} bg-gray-800 text-gray-400 border-gray-700 hover:border-gray-500`

// One unit of work: its status, its agent run, and what can be done next.
export function TaskCard({ task, depth = 0, onRefresh, onOpenTask, openCards = 0, onShowCards }) {
  const [busy, setBusy] = useState(null)
  const [showLog, setShowLog] = useState(false)
  const [expanded, setExpanded] = useState(false)

  const run = task.run
  const running = task.activity === 'running'
  const open = task.status === 'open'
  const active = task.status === 'active'
  const closed = task.status === 'done' || task.status === 'dropped'
  const canCleanup = run?.branch && !run.branch_deleted_at && !running

  const act = (name, fn, confirmText) => async () => {
    if (confirmText && !confirm(confirmText)) return
    setBusy(name)
    try {
      await fn()
      if (name === 'start' || name === 'retry') setShowLog(true)
      if (name === 'merge' || name === 'cleanup') onShowCards?.()
      onRefresh()
    } catch (err) {
      alert(`${name} failed: ${err.message}`)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div
      className="bg-gray-900 border border-gray-800 rounded-lg overflow-hidden hover:border-gray-700 transition-colors"
      style={depth ? { marginLeft: depth * 24 } : undefined}
    >
      <div className="flex items-start gap-3 p-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className={`font-mono font-semibold text-sm truncate ${closed ? 'text-gray-400' : 'text-white'}`}>{task.title}</h3>
            <StatusBadge status={task.status} />
            {task.activity && task.status === 'active' && <StatusBadge status={running ? 'running' : 'idle'} />}
            {run && !running && run.status !== 'completed' && <span className="text-xs text-gray-500 font-mono">last turn {run.status}</span>}
            {task.whose_turn && task.status !== 'done' && task.status !== 'dropped' && (
              <span title={task.whose_turn.rule}
                className={`text-xs font-mono border rounded px-1.5 py-0.5 ${WHOSE_STYLE[task.whose_turn.whose]?.[1] || ''}`}>
                {WHOSE_STYLE[task.whose_turn.whose]?.[0] || task.whose_turn.whose}
              </span>
            )}
            {task.pending_steers > 0 && (
              <span className="text-xs font-mono text-purple-300/80">
                ✉ {task.pending_steers} queued
                {!running && ['rule:stopped', 'rule:turn-failed'].includes(task.whose_turn?.rule) && (
                  <button onClick={act('deliver', () => api.deliverMessages(task.id))} disabled={!!busy}
                    className="ml-1 underline hover:text-purple-200">deliver now</button>
                )}
              </span>
            )}
            {openCards > 0 && (
              <button onClick={onShowCards} className="text-xs font-mono text-blue-300 bg-blue-500/10 border border-blue-500/30 rounded px-1.5 py-0.5 hover:bg-blue-500/20">
                ⚑ {openCards} card{openCards === 1 ? '' : 's'} waiting
              </button>
            )}
          </div>
          <p className="text-xs text-gray-500 font-mono mt-1 truncate">{task.work_dir}</p>
          {run?.branch && (
            <p className={`text-xs font-mono truncate ${run.branch_deleted_at ? 'text-gray-700 line-through' : 'text-purple-400/70'}`}>
              {run.branch}
            </p>
          )}
          {task.retry_of && (
            <button onClick={() => onOpenTask?.(task.retry_of.id)} className="text-xs text-gray-500 font-mono hover:text-gray-300">
              ↻ retry of {task.retry_of.title} ({task.retry_of.id.slice(0, 8)})
            </button>
          )}
          {task.retried_by?.length > 0 && (
            <p className="text-xs text-gray-600 font-mono">retried as {task.retried_by.map(r => r.id.slice(0, 8)).join(', ')}</p>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap justify-end max-w-sm">
          {open && (
            <button onClick={act('start', () => api.startTask(task.id))} disabled={!!busy}
              className={`${btn} bg-blue-600/20 text-blue-400 border-blue-600/30 hover:bg-blue-600/30`}>
              {busy === 'start' ? 'Starting...' : 'Start'}
            </button>
          )}
          {running && (
            <button onClick={act('stop', () => api.stopRun(run.id))} disabled={!!busy}
              className={`${btn} bg-red-600/20 text-red-400 border-red-600/30 hover:bg-red-600/30`}>
              {busy === 'stop' ? 'Stopping...' : 'Stop'}
            </button>
          )}
          {run && (
            <button onClick={() => setShowLog(l => !l)}
              className={`${btn} ${showLog ? 'bg-gray-700 text-gray-200 border-gray-600' : 'bg-gray-800 text-gray-400 border-gray-700 hover:border-gray-600'}`}>
              Logs
            </button>
          )}
          {active && !running && (
            <button onClick={act('done', () => api.doneTask(task.id))} disabled={!!busy}
              className={`${btn} bg-green-600/20 text-green-400 border-green-600/30 hover:bg-green-600/30`}>
              Done
            </button>
          )}
          {(open || (active && !running)) && (
            <button onClick={act('drop', () => api.dropTask(task.id), `Drop "${task.title}"? Its branch is kept until you clean it up.`)} disabled={!!busy} className={plain}>
              Drop
            </button>
          )}
          {!open && !running && (
            <button onClick={act('retry', () => api.retryTask(task.id))} disabled={!!busy} className={plain}
              title="New task with the same settings, on a fresh branch">
              {busy === 'retry' ? 'Retrying...' : 'Retry'}
            </button>
          )}
          {canCleanup && task.status !== 'dropped' && (
            <button onClick={act('merge', () => api.askMerge(task.id))} disabled={!!busy} className={plain}
              title="Ask on a card whether to merge this branch">
              Merge…
            </button>
          )}
          {canCleanup && (
            <button
              onClick={act('cleanup', () => api.askDiscard(task.id))}
              title="Ask on a card before deleting the branch and its worktree"
              disabled={!!busy}
              className={`${btn} bg-gray-800 text-gray-500 border-gray-700 hover:text-red-400 hover:border-red-800`}>
              Clean up branch
            </button>
          )}
          <button onClick={() => setExpanded(e => !e)} className={plain} title="Prompt and timeline">
            {expanded ? '▲' : '▼'}
          </button>
          {!running && (
            <button
              onClick={act('delete', () => api.deleteTask(task.id), `Delete the record of "${task.title}" and its logs? Its branch is not deleted.`)}
              className={`${btn} bg-gray-800 text-red-500/50 border-gray-700 hover:text-red-400 hover:border-red-800`}>
              ✕
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="px-4 pb-3 border-t border-gray-800/50 grid gap-3">
          <div>
            <p className="text-xs text-gray-600 font-mono mt-3 mb-1">PROMPT</p>
            <pre className="text-xs text-gray-300 font-mono whitespace-pre-wrap bg-gray-950 rounded p-3 max-h-32 overflow-y-auto border border-gray-800">
              {task.prompt}
            </pre>
          </div>
          <div>
            <p className="text-xs text-gray-600 font-mono mb-1">TIMELINE</p>
            <Timeline key={`${task.id}-${task.updated_at}-${run?.status}`} taskId={task.id} />
          </div>
        </div>
      )}

      {showLog && run && (
        <div className="border-t border-gray-800 h-80">
          <RunLog run={run} taskActive={active} />
        </div>
      )}
    </div>
  )
}
