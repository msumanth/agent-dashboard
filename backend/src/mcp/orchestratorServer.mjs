#!/usr/bin/env node
// The orchestrator's MCP server (stdio, newline-delimited JSON-RPC 2.0). The
// claude CLI starts it for each orchestrator turn (--mcp-config, with
// --strict-mcp-config). It lists the tools in orchestrator/tools.js and
// forwards each call to the dashboard, which runs it:
//   TASKBOARD_ORCH_URL    http://127.0.0.1:<port>/api/orchestrator/tool
//   TASKBOARD_ORCH_TOKEN  the orchestrator's secret
import { request } from 'node:http'
import { createInterface } from 'node:readline'
import { TOOLS, SERVER_NAME } from '../orchestrator/tools.js'

const listed = TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const replyError = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

function post(url, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), 'X-Taskboard-Orchestrator-Token': token }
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
    req.setTimeout(30_000, () => req.destroy(new Error('the dashboard did not answer')))
    req.end(data)
  })
}

async function call(name, args = {}) {
  const url = process.env.TASKBOARD_ORCH_URL
  const token = process.env.TASKBOARD_ORCH_TOKEN
  if (!url || !token) return { isError: true, content: [{ type: 'text', text: 'The orchestrator tools are not configured.' }] }
  try {
    const res = await post(url, token, { name, arguments: args })
    return { content: [{ type: 'text', text: typeof res.text === 'string' ? res.text : JSON.stringify(res) }] }
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err.message }] }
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
        serverInfo: { name: SERVER_NAME, version: '1.0.0' }
      })
    case 'ping':
      return reply(id, {})
    case 'tools/list':
      return reply(id, { tools: listed })
    case 'tools/call':
      if (!TOOLS.some(t => t.name === params?.name)) return replyError(id, -32602, `Unknown tool ${params?.name}`)
      return reply(id, await call(params.name, params.arguments))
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
