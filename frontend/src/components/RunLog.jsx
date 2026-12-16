import { useEffect, useRef, useState } from 'react'
import { useWsEvent, subscribeRun, unsubscribeRun } from '../useWebSocket'
import { api } from '../api'

const TYPE_STYLES = {
  text:        'text-gray-200',
  tool_use:    'text-yellow-400',
  tool_result: 'text-green-400',
  error:       'text-red-400',
  result:      'text-cyan-400 font-semibold',
  raw:         'text-gray-500',
  system:      'text-blue-400',
  thinking:    'text-gray-500 italic',
  tool_error:  'text-orange-400',
  prompt:      'text-purple-300 font-semibold',
}

const TYPE_PREFIX = {
  tool_use:    '⚡ tool: ',
  tool_result: '✓ result: ',
  error:       '✗ error: ',
  result:      '→ ',
  tool_error:  '✗ tool error: ',
  system:      '⚙ ',
  prompt:      '▶ you: ',
  thinking:    '… ',
  text:        '',
  raw:         '',
}

// Statuses after which a run's session can take another turn
const IDLE_STATUSES = ['completed', 'stopped', 'failed']

// A message to the task's agent. It goes into the agent's inbox lane and is
// delivered when the agent is idle: now, or when the running turn ends.
function MessageBox({ taskId, running, onSent }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)

  const send = async (e) => {
    e.preventDefault()
    if (!text.trim()) return
    setSending(true)
    setError(null)
    setNotice(null)
    try {
      const res = await api.sendMessage(taskId, text, crypto.randomUUID())
      setText('')
      if (res.delivered) onSent?.()
      else setNotice(running ? 'Queued: the agent gets it when this turn ends.' : `Queued${res.reason ? ` (${res.reason})` : ''}.`)
    } catch (err) {
      setError(err.message)
    } finally {
      setSending(false)
    }
  }

  return (
    <form onSubmit={send} className="border-t border-gray-800 p-2 flex gap-2 items-start">
      <textarea
        value={text}
        onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e) }}
        placeholder={running
          ? 'Message the agent: delivered when this turn ends (⌘/Ctrl+Enter)'
          : 'Message the agent: tell it what to do next (⌘/Ctrl+Enter)'}
        rows={2}
        className="flex-1 bg-gray-950 border border-gray-700 rounded px-2 py-1 text-xs font-mono resize-y focus:outline-none focus:border-purple-500"
      />
      <div className="flex flex-col gap-1 items-end">
        <button
          type="submit"
          disabled={sending || !text.trim()}
          className="px-3 py-1.5 bg-purple-600/20 text-purple-300 border border-purple-600/30 hover:bg-purple-600/30 rounded text-xs font-mono disabled:opacity-50"
        >
          {sending ? 'Sending...' : 'Send'}
        </button>
        {error && <span className="text-xs text-red-400 font-mono max-w-48 text-right">{error}</span>}
        {notice && <span className="text-xs text-amber-300/80 font-mono max-w-48 text-right">{notice}</span>}
      </div>
    </form>
  )
}

function LogLine({ entry }) {
  const style = TYPE_STYLES[entry.type] || 'text-gray-400'
  const prefix = TYPE_PREFIX[entry.type] ?? `[${entry.type}] `
  let content = entry.content

  // Pretty-print tool_use JSON
  if (entry.type === 'tool_use') {
    try {
      const obj = JSON.parse(content)
      content = `${obj.name}(${JSON.stringify(obj.input, null, 0)})`
    } catch {}
  }

  return (
    <div className={`font-mono text-xs leading-5 whitespace-pre-wrap break-all ${style}`}>
      <span className="text-gray-600 select-none mr-2">{entry.ts?.slice(11, 19) || ''}</span>
      <span className="opacity-60">{prefix}</span>
      {content}
    </div>
  )
}

export function RunLog({ run, taskActive = true, autoScroll = true }) {
  const [entries, setEntries] = useState([])
  const [status, setStatus] = useState(run?.status)
  // Fresh copy of the run row: the session id arrives after the list was loaded
  const [runInfo, setRunInfo] = useState(run)
  const bottomRef = useRef(null)

  const refreshRun = () => {
    if (run?.id) api.getRun(run.id).then(setRunInfo).catch(() => {})
  }

  useEffect(() => {
    if (!run?.id) return
    // Load existing logs
    api.getLogs(run.id).then(logs => setEntries(logs)).catch(() => {})
    setStatus(run.status)
    setRunInfo(run)
    refreshRun()

    // Subscribe to live events
    subscribeRun(run.id)
    return () => unsubscribeRun(run.id)
  }, [run?.id])

  useWsEvent('log', (msg) => {
    if (msg.runId !== run?.id) return
    setEntries(prev => [...prev, { ...msg.entry, ts: new Date().toISOString() }])
  })

  useWsEvent('status', (msg) => {
    if (msg.runId !== run?.id) return
    setStatus(msg.status)
    if (msg.status !== 'running') refreshRun()
  })

  useWsEvent('run_update', (msg) => {
    if (msg.runId === run?.id && msg.branch_deleted) refreshRun()
  })

  const running = status === 'running' || status === 'pending'
  const canMessage = taskActive && !runInfo?.branch_deleted_at &&
    (running || (IDLE_STATUSES.includes(status) && runInfo?.claude_session_id))

  useEffect(() => {
    if (autoScroll) bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [entries, autoScroll])

  if (!run) return null

  return (
    <div className="flex flex-col h-full">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-800 text-xs font-mono text-gray-500">
        <span>run/{run.id.slice(0, 8)}</span>
        <span className="text-gray-700">·</span>
        <span className={status === 'running' ? 'text-blue-400' : status === 'completed' ? 'text-green-400' : 'text-gray-400'}>
          {status}
        </span>
        <span className="text-gray-700">·</span>
        <span>{entries.length} events</span>
      </div>
      <div className="flex-1 overflow-y-auto p-3 space-y-0.5">
        {entries.length === 0 && (
          <div className="text-gray-600 text-xs font-mono">Waiting for output...</div>
        )}
        {entries.map((e, i) => <LogLine key={e.id != null ? `db-${e.id}` : `live-${i}`} entry={e} />)}
        <div ref={bottomRef} />
      </div>
      {canMessage && <MessageBox taskId={run.task_id} running={running} onSent={() => setStatus('running')} />}
    </div>
  )
}
