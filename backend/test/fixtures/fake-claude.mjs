#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. Behaviour is chosen by FAKE_CLAUDE_MODE:
//   edit (default) - prints a short stream-json session and leaves an uncommitted file
//   fail           - prints an error on stderr and exits 1
//   hang           - prints the init line, then waits until killed
// The init line reports session_id: the id given with --resume, else 'fake-session-1'.
// FAKE_CLAUDE_REPORT (edit mode, with --mcp-config): call the report tool of the
// MCP server named in the config, like a real agent would. Its value is the
// tool's arguments as JSON, or just a kind ("finished").
import { writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

if (process.env.FAKE_CLAUDE_ARGS_FILE) {
  writeFileSync(process.env.FAKE_CLAUDE_ARGS_FILE, JSON.stringify(process.argv.slice(2)))
}

const out = obj => process.stdout.write(JSON.stringify(obj) + '\n')
const mode = process.env.FAKE_CLAUDE_MODE || 'edit'
const argv = process.argv.slice(2)
const resumeAt = argv.indexOf('--resume')
const sessionId = resumeAt >= 0 ? argv[resumeAt + 1] : 'fake-session-1'
const init = { type: 'system', subtype: 'init', session_id: sessionId, cwd: process.cwd(), model: 'fake-model', tools: ['Write'], permissionMode: 'acceptEdits' }

if (mode === 'fail') {
  process.stderr.write('boom\n')
  process.exit(1)
}

if (mode === 'hang') {
  out(init)
  setInterval(() => {}, 1000)
} else {
  // FAKE_CLAUDE_DELAY_MS: work this long first, so a test can act mid-turn
  setTimeout(run, Number(process.env.FAKE_CLAUDE_DELAY_MS) || 0)
}

function run() {
  out(init)
  out({ type: 'assistant', message: { content: [
    { type: 'text', text: 'Writing a file.' },
    { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: 'hello.txt' } }
  ] } })
  writeFileSync('hello.txt', 'hello from the agent\n')
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'File created' }] } })
  if (process.env.FAKE_CLAUDE_REPORT && argv.includes('--mcp-config')) {
    report().then(finish, err => { process.stderr.write(`report failed: ${err.message}\n`); process.exit(1) })
  } else {
    finish()
  }
}

/** Speak MCP to the configured server: initialize, list tools, call report. */
async function report() {
  const config = JSON.parse(argv[argv.indexOf('--mcp-config') + 1])
  const [name, server] = Object.entries(config.mcpServers)[0]
  const raw = process.env.FAKE_CLAUDE_REPORT
  const args = raw.startsWith('{') ? JSON.parse(raw) : { kind: raw, summary: `Fake report: ${raw}` }
  const child = spawn(server.command, server.args || [], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const waiting = new Map()
  lines.on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id) })
  let id = 0
  const rpc = (method, params) => new Promise(resolve => {
    const msgId = ++id
    waiting.set(msgId, resolve)
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msgId, method, params }) + '\n')
  })
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake-claude', version: '0' } })
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  const { result: { tools } } = await rpc('tools/list', {})
  if (!tools.some(t => t.name === 'report')) throw new Error('no report tool')
  const tool = `mcp__${name}__report`
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_2', name: tool, input: args }] } })
  const res = await rpc('tools/call', { name: 'report', arguments: args })
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: res.result.content[0].text, is_error: !!res.result.isError }] } })
  child.stdin.end()
}

function finish() {
  // Split one line across two writes to exercise line buffering
  const last = JSON.stringify({ type: 'result', subtype: 'success', result: 'All done', num_turns: 2 })
  process.stdout.write(last.slice(0, 10))
  setTimeout(() => process.stdout.write(last.slice(10) + '\n'), 20)
}
