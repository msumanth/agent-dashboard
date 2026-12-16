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
  // Templates: saved prompts
  getTemplates:   ()             => req('GET',    '/templates'),
  createTemplate: (data)         => req('POST',   '/templates', data),
  updateTemplate: (id, data)     => req('PUT',    `/templates/${id}`, data),
  deleteTemplate: (id)           => req('DELETE', `/templates/${id}`),
  runTemplate:    (id)           => req('POST',   `/templates/${id}/run`),

  // The first mate (orchestrator): opt-in
  getOrchestrator:    ()          => req('GET',  '/orchestrator'),
  setOrchestrator:    (enabled)   => req('POST', '/orchestrator/settings', { enabled }),
  sendToOrchestrator: (text, key) => req('POST', '/orchestrator/messages', { text, key }),
  resetOrchestrator:  ()          => req('POST', '/orchestrator/reset'),

  // Tasks: units of work
  getTasks:   (statuses)         => req('GET',    `/tasks${statuses ? `?status=${statuses.join(',')}` : ''}`),
  getTask:    (id)               => req('GET',    `/tasks/${id}`),
  createTask: (data)             => req('POST',   '/tasks', data),
  addLink:    (src, dst, kind)   => req('POST',   '/links', { src, dst, kind }),
  removeLink: (src, dst, kind)   => req('POST',   '/links/remove', { src, dst, kind }),
  setGate:    (id, gate)         => req('POST',   `/tasks/${id}/gate`, { gate }),
  setStartPolicy: (id, policy)   => req('POST',   `/tasks/${id}/start-policy`, { start_policy: policy }),
  getReady:   ()                 => req('GET',    '/ready'),
  startTask:  (id)               => req('POST',   `/tasks/${id}/start`),
  retryTask:  (id)               => req('POST',   `/tasks/${id}/retry`),
  doneTask:   (id)               => req('POST',   `/tasks/${id}/done`),
  dropTask:   (id)               => req('POST',   `/tasks/${id}/drop`),
  deleteTask: (id)               => req('DELETE', `/tasks/${id}`),

  // Runs: the agent's conversation for a task
  stopRun:  (runId)              => req('POST',   `/runs/${runId}/stop`),
  cleanupRun: (runId)            => req('POST',   `/runs/${runId}/cleanup`),
  continueRun: (runId, prompt)   => req('POST',   `/runs/${runId}/continue`, { prompt }),
  getRun:   (runId)              => req('GET',    `/runs/${runId}`),
  getLogs:  (runId, offset = 0)  => req('GET',    `/runs/${runId}/logs?offset=${offset}`),

  // Cards: what the host asks or tells you; a click on an action is the answer
  getCards:    (limit = 50)      => req('GET',    `/cards?limit=${limit}`),
  answerCard:  (id, action)      => req('POST',   `/cards/${id}/answer`, { action }),
  dismissCard: (id)              => req('POST',   `/cards/${id}/dismiss`),
  askMerge:    (taskId)          => req('POST',   `/tasks/${taskId}/cards/merge`),
  askDiscard:  (taskId)          => req('POST',   `/tasks/${taskId}/cards/discard`),

  // Messages to a task's agent: delivered when it is idle
  sendMessage:     (taskId, text, key) => req('POST', `/tasks/${taskId}/messages`, { text, key }),
  deliverMessages: (taskId)        => req('POST',   `/tasks/${taskId}/messages/deliver`),
  getMessages:     (taskId)        => req('GET',    `/tasks/${taskId}/messages`),

  // The captain's inbox: the agents' reports
  getInbox:    ()                => req('GET',    '/inbox?limit=100'),
  ackInbox:    (seqs)            => req('POST',   '/inbox/ack', seqs === 'all' ? { all: true } : { seqs })
}
