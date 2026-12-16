import { useState } from 'react'
import { api } from '../api'

const KIND_STYLE = {
  finished:      ['finished',        'text-green-300 bg-green-500/10 border-green-500/30'],
  needs_captain: ['needs you',       'text-amber-300 bg-amber-500/10 border-amber-500/30'],
  check_back:    ['will check back', 'text-blue-300 bg-blue-500/10 border-blue-500/30'],
  stop:          ['stopped',         'text-red-300 bg-red-500/10 border-red-500/30'],
}

/** The captain's lane: what agents reported, newest first. */
export function Inbox({ items, tasksById, onOpenTask, onChanged }) {
  const [busy, setBusy] = useState(false)
  const unread = items.filter(i => !i.acked_at)

  const ack = async (seqs) => {
    setBusy(true)
    try {
      await api.ackInbox(seqs)
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  if (!items.length) {
    return <p className="text-center py-24 text-gray-600 text-sm">No reports yet. Agents report here when they finish, need you, or stop.</p>
  }

  return (
    <div className="max-w-4xl mx-auto space-y-2">
      <div className="flex items-center justify-between text-xs text-gray-500">
        <span>{unread.length} unread of {items.length}</span>
        {unread.length > 0 && (
          <button onClick={() => ack('all')} disabled={busy} className="hover:text-gray-300 disabled:opacity-50">Mark all read</button>
        )}
      </div>
      {items.map(item => {
        const [label, style] = KIND_STYLE[item.body.kind] || [item.body.kind, 'text-gray-300 border-gray-700']
        const task = tasksById.get(item.task_id)
        return (
          <div key={item.seq} className={`bg-gray-900 border rounded-lg px-4 py-3 ${item.acked_at ? 'border-gray-800 opacity-60' : 'border-gray-700'}`}>
            <div className="flex items-center gap-2 text-xs">
              <span className={`border rounded px-1.5 py-0.5 ${style}`}>{label}</span>
              {item.task_id && (
                <button onClick={() => onOpenTask(item.task_id)} className="text-gray-400 hover:text-gray-200 truncate">
                  {task?.title || item.task_id.slice(0, 8)} →
                </button>
              )}
              <span className="text-gray-600 ml-auto shrink-0">{item.created_at?.slice(5, 16)} · turn {item.turn}</span>
              {!item.acked_at && (
                <button onClick={() => ack([item.seq])} disabled={busy} className="text-gray-500 hover:text-gray-300 shrink-0">Mark read</button>
              )}
            </div>
            <p className="text-xs text-gray-300 mt-2 whitespace-pre-wrap break-words">{item.body.summary}</p>
            {item.body.options && (
              <p className="text-xs text-gray-500 mt-1">Options: {item.body.options.join(' · ')} (answer on its card)</p>
            )}
          </div>
        )
      })}
    </div>
  )
}
