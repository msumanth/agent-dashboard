import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeCliSession, buildArgs, childEnv } from '../src/session/claudeCli.js'

const skip = process.platform === 'win32' ? 'fake claude script needs a POSIX shebang' : false
const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url))

let dir, argsFile
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'taskboard-session-'))
  argsFile = join(dir, 'args.json')
  process.env.FAKE_CLAUDE_ARGS_FILE = argsFile
})
after(() => rmSync(dir, { recursive: true, force: true }))

/** Collect every event of one turn; resolves at 'exited'. */
function record(session) {
  const events = []
  const done = new Promise(resolve => {
    session.subscribe(e => {
      events.push(e)
      if (e.type === 'exited') resolve(events)
    })
  })
  return done
}

const lastArgs = () => JSON.parse(readFileSync(argsFile, 'utf8'))

test('childEnv drops a parent Claude Code session\'s markers, keeps the rest', () => {
  // Inherited, these make `claude -p` act as that session's child and ignore --permission-mode
  const env = childEnv({
    PATH: '/bin', HOME: '/h', ANTHROPIC_BASE_URL: 'u', CLAUDE_CONFIG_DIR: 'c', CLAUDE_BIN: 'b',
    CLAUDECODE: '1', CLAUDE_PID: '9', CLAUDE_CODE_ENTRYPOINT: 'e',
    CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_BRIDGE_CHILD_HELD_TO_AUTO: '1',
    CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_HOST_SESSION_ID: 'h', CLAUDE_CODE_MESSAGING_TOKEN: 't'
  })
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_BASE_URL', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'HOME', 'PATH'])
})

test('buildArgs maps options to CLI flags', () => {
  assert.deepEqual(buildArgs('hi'), ['-p', 'hi', '--output-format', 'stream-json', '--verbose'])
  assert.deepEqual(
    buildArgs('hi', { resumeSessionId: 's1', maxTurns: 5, allowedTools: ['Read', 'Edit'], permissionMode: 'plan' }),
    ['-p', 'hi', '--output-format', 'stream-json', '--verbose', '--resume', 's1', '--max-turns', '5',
      '--allowedTools', 'Read,Edit', '--permission-mode', 'plan']
  )
  assert.equal(buildArgs('hi', { permissionMode: 'default' }).includes('--permission-mode'), false)
  assert.equal(buildArgs('hi', { permissionMode: 'yolo' }).includes('--permission-mode'), false)
  assert.equal(buildArgs('hi', { allowedTools: [] }).includes('--allowedTools'), false)
})

test('start() emits started, session, entries in order, then exited', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE, options: { maxTurns: 3 } })
  const turn = record(session)
  const { pid } = session.start('do it')
  assert.ok(pid > 0)
  assert.equal(session.isRunning(), true)

  const events = await turn
  assert.equal(events[0].type, 'started')
  assert.equal(events[0].pid, pid)
  assert.deepEqual(events[1], { type: 'session', sessionId: 'fake-session-1', model: 'fake-model' })
  const entries = events.filter(e => e.type === 'entry').map(e => e.entry.type)
  assert.deepEqual(entries, ['system', 'text', 'tool_use', 'tool_result', 'result'])
  assert.deepEqual(events.at(-1), { type: 'exited', code: 0, signal: null, error: null })

  assert.equal(session.sessionId, 'fake-session-1')
  assert.equal(session.isRunning(), false)
  assert.ok(existsSync(join(dir, 'hello.txt')), 'ran in cwd')
  assert.deepEqual(lastArgs().slice(0, 2), ['-p', 'do it'])
  assert.ok(lastArgs().includes('--max-turns'))
})

test('resume() continues the same session id with --resume', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE, sessionId: 'abc-123' })
  const turn = record(session)
  session.resume('keep going')
  const events = await turn
  const args = lastArgs()
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'abc-123'])
  assert.equal(events.find(e => e.type === 'session').sessionId, 'abc-123')
  assert.equal(events.at(-1).code, 0)
})

test('resume() without a session id throws', () => {
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE })
  assert.throws(() => session.resume('x'), /no Claude session id/)
})

test('a second turn cannot start while one is running; abort() stops it', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'hang'
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE })
  const turn = record(session)
  const sawSession = new Promise(r => session.subscribe(e => e.type === 'session' && r()))
  session.start('wait')
  await sawSession
  assert.throws(() => session.start('again'), /already running/)

  assert.equal(session.abort(), true)
  const events = await turn
  const exited = events.at(-1)
  assert.equal(exited.type, 'exited')
  assert.equal(exited.signal, 'SIGTERM')
  assert.equal(session.isRunning(), false)
  assert.equal(session.abort(), false, 'nothing left to abort')
})

test('stderr becomes error entries and a non-zero exit is reported', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'fail'
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE })
  const turn = record(session)
  session.start('x')
  const events = await turn
  assert.ok(events.some(e => e.type === 'entry' && e.entry.type === 'error' && e.entry.content.includes('boom')))
  assert.equal(events.at(-1).code, 1)
  assert.equal(session.sessionId, null)
})

test('a missing binary reports exited with the spawn error, once', async () => {
  const session = new ClaudeCliSession({ cwd: dir, bin: join(dir, 'no-such-claude') })
  const events = []
  session.subscribe(e => events.push(e))
  session.start('x')
  await new Promise(r => setTimeout(r, 300))
  const exits = events.filter(e => e.type === 'exited')
  assert.equal(exits.length, 1)
  assert.equal(exits[0].error.code, 'ENOENT')
  assert.equal(session.isRunning(), false)
})

test('a throwing listener does not break other listeners', { skip }, async () => {
  process.env.FAKE_CLAUDE_MODE = 'edit'
  const session = new ClaudeCliSession({ cwd: dir, bin: FAKE })
  const origError = console.error
  console.error = () => {}
  try {
    session.subscribe(() => { throw new Error('bad listener') })
    const turn = record(session)
    session.start('x')
    assert.equal((await turn).at(-1).code, 0)
  } finally {
    console.error = origError
  }
})
