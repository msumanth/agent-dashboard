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
}

const TYPE_PREFIX = {
  tool_use:    '⚡ tool: ',
  tool_result: '✓ result: ',
  error:       '✗ error: ',
  result:      '→ ',
  tool_error:  '✗ tool error: ',
  system:      '⚙ ',
  thinking:    '… ',
  text:        '',
  raw:         '',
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

export function RunLog({ run, autoScroll = true }) {
  const [entries, setEntries] = useState([])
  const [status, setStatus] = useState(run?.status)
  const bottomRef = useRef(null)

  useEffect(() => {
    if (!run?.id) return
    // Load existing logs
    api.getLogs(run.id).then(logs => setEntries(logs)).catch(() => {})
    setStatus(run.status)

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
  })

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
        {entries.map((e, i) => <LogLine key={e.id || i} entry={e} />)}
        <div ref={bottomRef} />
      </div>
    </div>
  )
}
