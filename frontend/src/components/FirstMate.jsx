import { useState } from 'react'
import { api } from '../api'

// How each feed entry reads: quiet by default, the first mate's answers stand out
const KIND = {
  message:     ['you',        'text-gray-300'],
  answer:      ['first mate', 'text-emerald-300'],
  move:        ['did',        'text-gray-400'],
  wake:        ['host',       'text-gray-500'],
  answer_card: ['you',        'text-gray-400'],
  summary:     ['',           'text-gray-600'],
  note:        ['',           'text-gray-600'],
  error:       ['error',      'text-red-400'],
}

const time = at => at ? at.slice(11, 16) : ''

/**
 * The captain's line to the first mate (the orchestrator), and a quiet feed of
 * what it did. Cards stay the main surface: its questions arrive as cards.
 */
export function FirstMate({ state, onChanged, onOpenTask }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState(null)

  if (!state?.enabled) return null
  const feed = state.feed || []
  const shown = open ? feed : feed.slice(-4)

  const send = async (e) => {
    e.preventDefault()
    if (!text.trim()) return
    setSending(true)
    setError(null)
    try {
      await api.sendToOrchestrator(text, crypto.randomUUID())
      setText('')
      onChanged()
    } catch (err) {
      setError(err.message)
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="max-w-4xl mx-auto mb-4 border border-gray-800 rounded-lg bg-gray-900/40">
      <form onSubmit={send} className="flex items-center gap-2 p-2">
        <span className="text-xs text-emerald-400/80 font-mono shrink-0 pl-1">first mate</span>
        <input
          className="flex-1 bg-gray-950 border border-gray-800 rounded px-3 py-1.5 text-sm font-mono focus:outline-none focus:border-gray-600"
          placeholder="Ask for work, or ask what is going on…"
          value={text}
          onChange={e => setText(e.target.value)}
        />
        <button type="submit" disabled={sending || !text.trim()}
          className="text-xs font-mono px-3 py-1.5 rounded border bg-emerald-600/20 text-emerald-300 border-emerald-600/30 hover:bg-emerald-600/30 disabled:opacity-40">
          {sending ? 'Sending…' : 'Send'}
        </button>
      </form>
      {(state.running || state.queued > 0 || error) && (
        <p className="px-3 pb-1 text-xs font-mono">
          {state.running && <span className="text-emerald-400/70 animate-pulse">thinking… </span>}
          {state.queued > 0 && <span className="text-gray-500">{state.queued} waiting </span>}
          {error && <span className="text-red-400">{error}</span>}
        </p>
      )}
      {feed.length > 0 && (
        <div className="border-t border-gray-800/60 px-3 py-2 space-y-0.5">
          {shown.map(f => {
            const [who, style] = KIND[f.kind] || ['', 'text-gray-500']
            return (
              <p key={f.seq} className={`text-xs font-mono ${style} whitespace-pre-wrap`}>
                <span className="text-gray-700">{time(f.at)} </span>
                {who && <span className="text-gray-600">{who}: </span>}
                {f.text}
                {f.task_id && (
                  <button onClick={() => onOpenTask?.(f.task_id)} className="ml-1 text-gray-600 hover:text-gray-300">→</button>
                )}
              </p>
            )
          })}
          <div className="flex gap-3 pt-1">
            {feed.length > 4 && (
              <button onClick={() => setOpen(o => !o)} className="text-xs font-mono text-gray-600 hover:text-gray-400">
                {open ? 'show less' : `show all ${feed.length}`}
              </button>
            )}
            {state.has_session && !state.running && (
              <button onClick={async () => { await api.resetOrchestrator(); onChanged() }}
                className="text-xs font-mono text-gray-700 hover:text-gray-400" title="Forget the conversation; the next message starts a new one">
                new conversation
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
