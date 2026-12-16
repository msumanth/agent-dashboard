const STYLES = {
  running:   'bg-blue-500/20 text-blue-400 border-blue-500/30 animate-pulse',
  completed: 'bg-green-500/20 text-green-400 border-green-500/30',
  failed:    'bg-red-500/20 text-red-400 border-red-500/30',
  stopped:   'bg-yellow-500/20 text-yellow-400 border-yellow-500/30',
  interrupted: 'bg-orange-500/20 text-orange-300 border-orange-500/30',
  pending:   'bg-gray-500/20 text-gray-400 border-gray-500/30',
  idle:      'bg-gray-700/30 text-gray-500 border-gray-700/30',
  // task lifecycle
  open:      'bg-gray-500/20 text-gray-300 border-gray-500/30',
  active:    'bg-purple-500/20 text-purple-300 border-purple-500/30',
  done:      'bg-green-500/20 text-green-400 border-green-500/30',
  dropped:   'bg-gray-700/30 text-gray-500 border-gray-700/30 line-through',
}

export function StatusBadge({ status }) {
  const s = status || 'idle'
  return (
    <span className={`text-xs font-mono px-2 py-0.5 rounded border ${STYLES[s] || STYLES.idle}`}>
      {s}
    </span>
  )
}
