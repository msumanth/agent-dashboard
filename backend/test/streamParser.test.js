import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseStreamEvent, parseStreamLine, MAX_CONTENT_LENGTH } from '../src/streamParser.js'

const fixture = name =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean)

test('parses a full successful session into readable entries', () => {
  const entries = fixture('stream-success.jsonl').flatMap(parseStreamLine)
  assert.deepEqual(entries.map(e => e.type), [
    'system', 'text', 'tool_use', 'tool_result', 'tool_use', 'tool_error', 'tool_result', 'text', 'result'
  ])
  // No entry is raw JSON of a whole event
  for (const e of entries) assert.ok(!e.content.startsWith('{"type"'), e.content)
})

test('system init becomes a one-line summary', () => {
  const [entry] = parseStreamLine(fixture('stream-success.jsonl')[0])
  assert.equal(entry.type, 'system')
  assert.match(entry.content, /^session started · model claude-sonnet-4-5 · permissions acceptEdits · 7 tools · cwd /)
})

test('every content block of an assistant message is logged, in order', () => {
  const entries = parseStreamLine(fixture('stream-success.jsonl')[1])
  assert.deepEqual(entries, [
    { type: 'text', content: "I'll look at the files first." },
    { type: 'tool_use', content: JSON.stringify({ name: 'Bash', input: { command: 'ls', description: 'List files' } }) }
  ])
})

test('tool results in user messages are parsed, including errors and block arrays', () => {
  const lines = fixture('stream-success.jsonl')
  assert.deepEqual(parseStreamLine(lines[2]), [{ type: 'tool_result', content: 'README.md\npackage.json' }])
  assert.deepEqual(parseStreamLine(lines[4]), [{ type: 'tool_error', content: '<tool_use_error>File does not exist.</tool_use_error>' }])
  assert.deepEqual(parseStreamLine(lines[5]), [{ type: 'tool_result', content: 'line one\nline two' }])
})

test('result line includes stats', () => {
  const lines = fixture('stream-success.jsonl')
  assert.deepEqual(parseStreamLine(lines.at(-1)), [
    { type: 'result', content: 'Done: the repo has a README and package.json. (4 turns, 8.1s, $0.0123)' }
  ])
})

test('non-success result is reported as an error', () => {
  const [entry] = parseStreamLine(fixture('stream-max-turns.jsonl')[0])
  assert.equal(entry.type, 'error')
  assert.equal(entry.content, 'Run ended: error_max_turns (20 turns, 30.0s, $0.5000)')
})

test('non-JSON lines become raw entries; blank lines are ignored', () => {
  assert.deepEqual(parseStreamLine('not json'), [{ type: 'raw', content: 'not json' }])
  assert.deepEqual(parseStreamLine('   '), [])
})

test('empty text blocks and user text messages produce nothing', () => {
  assert.deepEqual(parseStreamEvent({ type: 'assistant', message: { content: [{ type: 'text', text: '' }] } }), [])
  assert.deepEqual(parseStreamEvent({ type: 'user', message: { content: 'hello' } }), [])
})

test('very long tool output is truncated', () => {
  const big = 'x'.repeat(MAX_CONTENT_LENGTH + 500)
  const [entry] = parseStreamEvent({ type: 'user', message: { content: [{ type: 'tool_result', content: big }] } })
  assert.ok(entry.content.length < big.length)
  assert.match(entry.content, /\[truncated 500 chars\]$/)
})

test('rate limit events are quiet unless the limit bites', () => {
  // Shape as the CLI sends it (2.1.x)
  const ok = { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1797461400, rateLimitType: 'five_hour' } }
  assert.deepEqual(parseStreamEvent(ok), [])
  const [entry] = parseStreamEvent({ ...ok, rate_limit_info: { ...ok.rate_limit_info, status: 'rejected' } })
  assert.equal(entry.type, 'system')
  assert.match(entry.content, /^rate limit: rejected \(five_hour\) until \d{4}-\d\d-\d\d \d\d:\d\d UTC$/)
})

test('unknown events fall back to their JSON', () => {
  assert.deepEqual(parseStreamEvent({ type: 'stream_event', x: 1 }), [{ type: 'stream_event', content: '{"type":"stream_event","x":1}' }])
})
