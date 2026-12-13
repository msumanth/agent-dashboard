const BASE = '/api'

async function req(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }))
    throw new Error(err.error || res.statusText)
  }
  return res.json()
}

export const api = {
  getTasks: ()                   => req('GET',    '/tasks'),
  getTask:  (id)                 => req('GET',    `/tasks/${id}`),
  createTask: (data)             => req('POST',   '/tasks', data),
  updateTask: (id, data)         => req('PUT',    `/tasks/${id}`, data),
  deleteTask: (id)               => req('DELETE', `/tasks/${id}`),

  runTask:  (taskId)             => req('POST',   `/tasks/${taskId}/runs`),
  stopRun:  (runId)              => req('POST',   `/runs/${runId}/stop`),
  cleanupRun: (runId)            => req('POST',   `/runs/${runId}/cleanup`),
  continueRun: (runId, prompt)   => req('POST',   `/runs/${runId}/continue`, { prompt }),
  getRun:   (runId)              => req('GET',    `/runs/${runId}`),
  getLogs:  (runId, offset = 0)  => req('GET',    `/runs/${runId}/logs?offset=${offset}`)
}
