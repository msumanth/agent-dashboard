import { useEffect, useRef, useCallback } from 'react'

const WS_URL = 'ws://127.0.0.1:3002'

let globalWs = null
let listeners = new Map() // type -> Set<fn>
let reconnectTimer = null

function connect() {
  if (globalWs && globalWs.readyState < 2) return

  globalWs = new WebSocket(WS_URL)

  globalWs.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data)
      const fns = listeners.get(msg.type)
      if (fns) fns.forEach(fn => fn(msg))
      const allFns = listeners.get('*')
      if (allFns) allFns.forEach(fn => fn(msg))
    } catch {}
  }

  globalWs.onclose = () => {
    clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(connect, 2000)
  }

  globalWs.onerror = () => {
    globalWs?.close()
  }
}

connect()

export function sendWs(msg) {
  if (globalWs?.readyState === 1) {
    globalWs.send(JSON.stringify(msg))
  }
}

export function useWsEvent(type, handler) {
  const handlerRef = useRef(handler)
  handlerRef.current = handler

  useEffect(() => {
    const fn = (msg) => handlerRef.current(msg)
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
    return () => listeners.get(type)?.delete(fn)
  }, [type])
}

export function subscribeRun(runId) {
  sendWs({ type: 'subscribe', runId })
}

export function unsubscribeRun(runId) {
  sendWs({ type: 'unsubscribe', runId })
}
