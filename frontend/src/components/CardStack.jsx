import { useState } from 'react'
import { api } from '../api'
import { Markdown } from './Markdown'

const KIND_STYLE = {
  decision:  { label: 'Decision',  chip: 'bg-blue-500/15 text-blue-300 border-blue-500/30',   border: 'border-blue-500/40' },
  attention: { label: 'Attention', chip: 'bg-amber-500/15 text-amber-300 border-amber-500/30', border: 'border-amber-500/50' },
  note:      { label: 'Note',      chip: 'bg-gray-700/40 text-gray-300 border-gray-600',       border: 'border-gray-700' },
}

function outcomeText(card) {
  const o = card.outcome
  const chosen = card.actions.find(a => a.id === card.answer)
  if (card.status === 'dismissed') return 'put away'
  if (!o) return chosen ? `chose “${chosen.label}”` : 'answered'
  if (o.effect === 'merge' && o.ok) return `merged into ${o.into} (${o.commit})${o.cleanup_error ? ` · cleanup failed: ${o.cleanup_error}` : ''}`
  if (o.effect === 'discard' && o.ok) return `discarded ${o.branch}`
  return `${chosen?.label || 'action'} did not happen: ${o.reason}`
}

/**
 * One card. The buttons are drawn by the host from the card's actions; a
 * click on one is the only way to answer it. The corner ✕ only puts it away.
 */
function Card({ card, task, onOpenTask, onChanged }) {
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const style = KIND_STYLE[card.kind] || KIND_STYLE.note
  const open = card.status === 'open'

  const run = (name, fn) => async () => {
    setBusy(name)
    setError(null)
    try {
      await fn()
      onChanged()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusy(null)
    }
  }

  const buttonClass = a => {
    const base = 'px-3 py-1.5 rounded text-xs font-mono border transition-colors disabled:opacity-50'
    if (a.danger) return `${base} bg-gray-800 text-red-400 border-red-900/60 hover:bg-red-950/50 hover:border-red-700`
    if (a.default) return `${base} bg-blue-600 text-white border-blue-500 hover:bg-blue-500`
    return `${base} bg-gray-800 text-gray-300 border-gray-700 hover:border-gray-500`
  }

  return (
    <div className={`bg-gray-900 border rounded-lg ${open ? style.border : 'border-gray-800 opacity-70'}`}>
      <div className="flex items-start gap-3 px-4 pt-3">
        <span className={`text-[10px] uppercase tracking-wide border rounded px-1.5 py-0.5 shrink-0 mt-0.5 ${style.chip}`}>{style.label}</span>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold text-white break-words">{card.title}</h3>
          {card.task_id && (
            <button onClick={() => onOpenTask(card.task_id)} className="text-xs text-gray-500 hover:text-gray-300">
              task: {task?.title || card.task_id.slice(0, 8)} →
            </button>
          )}
        </div>
        {open && (
          <button onClick={run('dismiss', () => api.dismissCard(card.id))} disabled={!!busy}
            title="Put away without choosing" className="text-gray-600 hover:text-gray-300 text-sm leading-none">✕</button>
        )}
      </div>

      {open ? (
        <>
          <div className="px-4 py-3"><Markdown source={card.body_md} /></div>
          {card.actions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
              {card.actions.map(a => (
                <button key={a.id} onClick={run(a.id, () => api.answerCard(card.id, a.id))} disabled={!!busy} className={buttonClass(a)}>
                  {busy === a.id ? (a.effect ? 'Working…' : '…') : a.label}
                </button>
              ))}
            </div>
          )}
          {error && <p className="px-4 pb-3 text-xs text-red-400">{error}</p>}
        </>
      ) : (
        <div className="px-4 pb-3 pt-1"><Markdown source={outcomeText(card)} className="text-gray-500" /></div>
      )}
    </div>
  )
}

/** Open cards first; recently closed ones behind a toggle. */
export function CardStack({ cards, tasksById, onOpenTask, onChanged }) {
  const [showClosed, setShowClosed] = useState(false)
  const open = cards.filter(c => c.status === 'open')
  const closed = cards.filter(c => c.status !== 'open').slice(0, 10)
  if (!open.length && !closed.length) return null

  return (
    <section className="max-w-4xl mx-auto mb-6 space-y-3">
      {open.map(c => (
        <Card key={c.id} card={c} task={tasksById.get(c.task_id)} onOpenTask={onOpenTask} onChanged={onChanged} />
      ))}
      {closed.length > 0 && (
        <button onClick={() => setShowClosed(s => !s)} className="text-xs text-gray-600 hover:text-gray-400">
          {showClosed ? '▲ hide' : '▼ show'} {closed.length} recent answered card{closed.length === 1 ? '' : 's'}
        </button>
      )}
      {showClosed && closed.map(c => (
        <Card key={c.id} card={c} task={tasksById.get(c.task_id)} onOpenTask={onOpenTask} onChanged={onChanged} />
      ))}
    </section>
  )
}
