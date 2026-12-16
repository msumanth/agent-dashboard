#!/usr/bin/env node
// Agent Taskboard's MCP server (stdio, newline-delimited JSON-RPC 2.0).
// The claude CLI starts it for each agent turn (--mcp-config). It offers one
// tool, `report`, and forwards each call to the dashboard's API:
//   TASKBOARD_REPORT_URL    http://127.0.0.1:<port>/api/runs/<runId>/report
//   TASKBOARD_REPORT_TOKEN  the run's secret; the API refuses reports without it
import { request } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const KINDS = ['finished', 'needs_captain', 'check_back', 'stop']

const TOOL = {
  name: 'report',
  description:
    'Tell the captain (the human you work for) where this task stands. Call it once before you end your turn. ' +
    'kind: finished = the task is done; needs_captain = you need the captain to decide or answer (give 2-3 options when it is a choice); ' +
    'check_back = you are waiting on something and will look again later; stop = you cannot go on.',
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: KINDS, description: 'Where the task stands' },
      summary: { type: 'string', description: 'What the captain needs to know, in a few sentences' },
      options: {
        type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 3,
        description: 'For needs_captain: the choices, the one you recommend first'
      }
    },
    required: ['kind', 'summary'],
    additionalProperties: false
  }
}

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Taskboard-Report-Token': token }
    }, res => {
      let text = ''
      res.on('data', c => { text += c })
      res.on('end', () => {
        let json = {}
        try { json = JSON.parse(text) } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(json)
        else reject(new Error(json.error || `HTTP ${res.statusCode}`))
      })
    })
    req.on('error', reject)
    req.setTimeout(15_000, () => req.destroy(new Error('the dashboard did not answer')))
    req.end(data)
  })
}

async function callReport(args = {}) {
  const url = process.env.TASKBOARD_REPORT_URL
  const token = process.env.TASKBOARD_REPORT_TOKEN
  if (!url || !token) return { isError: true, content: [{ type: 'text', text: 'The report tool is not configured.' }] }
  try {
    const res = await post(url, token, { ...args, key: randomUUID() })
    return { content: [{ type: 'text', text: `Reported (${args.kind}). ${res.note || ''}`.trim() }] }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: `Report not accepted: ${err.message}` }] }
  }
}

async function handle(msg) {
  const { id, method, params } = msg
  const isRequest = id !== undefined && id !== null
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'taskboard', version: '1.0.0' }
      })
    case 'ping':
      return reply(id, {})
    case 'tools/list':
      return reply(id, { tools: [TOOL] })
    case 'tools/call':
      if (params?.name !== 'report') return replyError(id, -32602, `Unknown tool ${params?.name}`)
      return reply(id, await callReport(params.arguments))
    default:
      if (isRequest) replyError(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin })
let inFlight = Promise.resolve()
rl.on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { return replyError(null, -32700, 'Parse error') }
  inFlight = inFlight.then(() => handle(msg)).catch(err => replyError(msg.id ?? null, -32603, err.message))
})
rl.on('close', () => { inFlight.finally(() => process.exit(0)) })
