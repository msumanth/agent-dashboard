/**
 * Turn one parsed line of `claude -p --output-format stream-json --verbose`
 * output into zero or more log entries of the form { type, content }.
 *
 * Pure: no I/O, no DB access, so it can be unit tested with fixture lines.
 */

// Tool output can be huge (file dumps, build logs); keep the log readable.
export const MAX_CONTENT_LENGTH = 20_000

function truncate(text) {
  if (text.length <= MAX_CONTENT_LENGTH) return text
  const extra = text.length - MAX_CONTENT_LENGTH
  return `${text.slice(0, MAX_CONTENT_LENGTH)}\n… [truncated ${extra} chars]`
}

/** Flatten tool_result content (string, or array of text/image blocks) to text. */
function toolResultText(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part
        if (part?.type === 'text') return part.text ?? ''
        if (part?.type === 'image') return '[image]'
        return JSON.stringify(part)
      })
      .filter(Boolean)
      .join('\n')
  }
  return JSON.stringify(content)
}

function assistantEntries(message) {
  const entries = []
  for (const block of message?.content ?? []) {
    if (block.type === 'text') {
      if (block.text?.trim()) entries.push({ type: 'text', content: block.text })
    } else if (block.type === 'tool_use') {
      entries.push({ type: 'tool_use', content: JSON.stringify({ name: block.name, input: block.input ?? {} }) })
    } else if (block.type === 'thinking') {
      if (block.thinking?.trim()) entries.push({ type: 'thinking', content: block.thinking })
    }
  }
  return entries
}

function userEntries(message) {
  const content = message?.content
  if (!Array.isArray(content)) return []
  const entries = []
  for (const block of content) {
    if (block.type !== 'tool_result') continue
    const text = truncate(toolResultText(block.content))
    entries.push({
      type: block.is_error ? 'tool_error' : 'tool_result',
      content: text || '(no output)'
    })
  }
  return entries
}

function systemEntries(event) {
  if (event.subtype === 'init') {
    const parts = ['session started']
    if (event.model) parts.push(`model ${event.model}`)
    if (event.permissionMode) parts.push(`permissions ${event.permissionMode}`)
    if (Array.isArray(event.tools)) parts.push(`${event.tools.length} tools`)
    if (event.cwd) parts.push(`cwd ${event.cwd}`)
    return [{ type: 'system', content: parts.join(' · ') }]
  }
  return [{ type: 'system', content: event.subtype ? `system: ${event.subtype}` : 'system event' }]
}

function resultEntries(event) {
  const stats = []
  if (event.num_turns != null) stats.push(`${event.num_turns} turns`)
  if (event.duration_ms != null) stats.push(`${(event.duration_ms / 1000).toFixed(1)}s`)
  if (event.total_cost_usd != null) stats.push(`$${event.total_cost_usd.toFixed(4)}`)
  const suffix = stats.length ? ` (${stats.join(', ')})` : ''

  if (event.is_error || (event.subtype && event.subtype !== 'success')) {
    const reason = event.result || event.subtype || 'error'
    return [{ type: 'error', content: `Run ended: ${reason}${suffix}` }]
  }
  return [{ type: 'result', content: `${event.result ?? ''}${suffix}`.trim() || 'done' }]
}

export function parseStreamEvent(event) {
  if (!event || typeof event !== 'object') {
    return [{ type: 'raw', content: String(event) }]
  }

  switch (event.type) {
    case 'assistant':
      return assistantEntries(event.message)
    case 'user':
      return userEntries(event.message)
    case 'system':
      return systemEntries(event)
    case 'result':
      return resultEntries(event)
    case 'rate_limit_event': {
      // Sent around each model call; only worth a line when the limit bites
      const info = event.rate_limit_info || {}
      if (!info.status || info.status === 'allowed') return []
      const until = info.resetsAt ? ` until ${new Date(info.resetsAt * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''
      return [{ type: 'system', content: `rate limit: ${info.status}${info.rateLimitType ? ` (${info.rateLimitType})` : ''}${until}` }]
    }
    case 'tool_result': // older CLI versions emitted these at top level
      return [{ type: 'tool_result', content: truncate(toolResultText(event.content)) || '(no output)' }]
    default:
      return [{ type: event.type || 'unknown', content: truncate(JSON.stringify(event)) }]
  }
}

/** Parse one raw stdout line. Non-JSON lines become a single 'raw' entry. */
export function parseStreamLine(line) {
  if (!line.trim()) return []
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return [{ type: 'raw', content: line }]
  }
  return parseStreamEvent(event)
}
