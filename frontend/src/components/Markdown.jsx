// A small Markdown subset for card bodies: paragraphs, "- " lists, ``` code
// blocks, `code` and **bold**. Output is React elements built from text, so
// nothing in a body is ever parsed as HTML.

function inline(text, keyBase) {
  const out = []
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let last = 0
  let m
  let i = 0
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith('`')) {
      out.push(<code key={`${keyBase}-${i++}`} className="bg-gray-950 border border-gray-800 rounded px-1 text-purple-300">{tok.slice(1, -1)}</code>)
    } else {
      out.push(<strong key={`${keyBase}-${i++}`} className="text-gray-100">{tok.slice(2, -2)}</strong>)
    }
    last = m.index + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function blocks(source) {
  const lines = String(source || '').split('\n')
  const out = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.startsWith('```')) {
      const body = []
      i++
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++])
      i++ // closing fence
      out.push({ type: 'code', text: body.join('\n') })
    } else if (line.startsWith('- ')) {
      const items = []
      while (i < lines.length && lines[i].startsWith('- ')) items.push(lines[i++].slice(2))
      out.push({ type: 'list', items })
    } else if (!line.trim()) {
      i++
    } else {
      const para = []
      while (i < lines.length && lines[i].trim() && !lines[i].startsWith('- ') && !lines[i].startsWith('```')) para.push(lines[i++])
      out.push({ type: 'p', text: para.join(' ') })
    }
  }
  return out
}

export function Markdown({ source, className }) {
  return (
    <div className={`space-y-2 text-xs leading-relaxed ${className || 'text-gray-300'}`}>
      {blocks(source).map((b, n) => {
        if (b.type === 'code') {
          return <pre key={n} className="bg-gray-950 border border-gray-800 rounded p-2 overflow-x-auto max-h-48 text-gray-400 whitespace-pre">{b.text}</pre>
        }
        if (b.type === 'list') {
          return <ul key={n} className="list-disc pl-5 space-y-0.5">{b.items.map((it, j) => <li key={j}>{inline(it, `${n}-${j}`)}</li>)}</ul>
        }
        return <p key={n}>{inline(b.text, n)}</p>
      })}
    </div>
  )
}
