#!/usr/bin/env node
// Stand-in for the `claude` CLI in tests. Behaviour is chosen by FAKE_CLAUDE_MODE:
//   edit (default) - prints a short stream-json session and leaves an uncommitted file
//   fail           - prints an error on stderr and exits 1
import { writeFileSync } from 'node:fs'

if (process.env.FAKE_CLAUDE_ARGS_FILE) {
  writeFileSync(process.env.FAKE_CLAUDE_ARGS_FILE, JSON.stringify(process.argv.slice(2)))
}

const out = obj => process.stdout.write(JSON.stringify(obj) + '\n')
const mode = process.env.FAKE_CLAUDE_MODE || 'edit'

if (mode === 'fail') {
  process.stderr.write('boom\n')
  process.exit(1)
}

out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'fake-model', tools: ['Write'], permissionMode: 'acceptEdits' })
out({ type: 'assistant', message: { content: [
  { type: 'text', text: 'Writing a file.' },
  { type: 'tool_use', id: 'toolu_1', name: 'Write', input: { file_path: 'hello.txt' } }
] } })
writeFileSync('hello.txt', 'hello from the agent\n')
out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'File created' }] } })
// Split one line across two writes to exercise line buffering
const last = JSON.stringify({ type: 'result', subtype: 'success', result: 'All done', num_turns: 2 })
process.stdout.write(last.slice(0, 10))
setTimeout(() => process.stdout.write(last.slice(10) + '\n'), 20)
