import { spawn, exec } from 'child_process'
import { parseStreamEvent } from '../streamParser.js'

/**
 * One Claude Code conversation driven through the `claude` CLI in headless
 * mode (`-p --output-format stream-json`). This is the only module that knows
 * the CLI's flags and raw output; callers see normalized events:
 *
 *   { type: 'started', pid }                  process spawned
 *   { type: 'session', sessionId, model }     CLI reported its session id (init)
 *   { type: 'entry', entry: { type, content }} one log entry (see streamParser)
 *   { type: 'exited', code, signal, error }   process ended; error = spawn failure
 *
 * Each start()/resume() is one turn (one process). After it exits the session
 * keeps its sessionId, so resume() can continue the same conversation.
 */

export const PERMISSION_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'plan']

/** Name or path of the Claude Code binary; override with CLAUDE_BIN (used by tests). */
export function claudeBin() {
  return process.env.CLAUDE_BIN || 'claude'
}

/**
 * The environment for a turn. When the app itself was started from inside a
 * Claude Code session, that session's markers (CLAUDECODE, CLAUDE_CODE_CHILD_*,
 * CLAUDE_CODE_BRIDGE_*, ...) are in process.env; a `claude -p` that inherits
 * them believes it is that session's child and ignores --permission-mode.
 * Each turn is its own top-level session, so they are dropped. Settings,
 * credentials and the API endpoint (ANTHROPIC_*, CLAUDE_CONFIG_DIR, ...) stay.
 */
const PARENT_SESSION_VARS = [
  /^CLAUDECODE$/, /^CLAUDE_PID$/, /^CLAUDE_CODE_ENTRYPOINT$/,
  /^CLAUDE_CODE_(CHILD|BRIDGE|SESSION|HOST|MESSAGING)_/
]
export function childEnv(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env)) {
    if (!PARENT_SESSION_VARS.some(re => re.test(k))) out[k] = v
  }
  return out
}

/**
 * CLI arguments for one turn.
 * options: { maxTurns, allowedTools: string[], permissionMode, resumeSessionId,
 *            mcpConfig: JSON string, appendSystemPrompt, extraAllowedTools: string[],
 *            strictMcpConfig: only the servers in mcpConfig, not the user's own,
 *            builtinTools: string[] (the built-in tools to offer; [] = none),
 *            disallowedTools: string[], model: passed as --model only when set }
 */
export function buildArgs(prompt, options = {}) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
  if (options.resumeSessionId) args.push('--resume', options.resumeSessionId)
  if (options.maxTurns) args.push('--max-turns', String(options.maxTurns))
  // --mcp-config takes several values: keep another flag right after it
  if (options.mcpConfig) args.push('--mcp-config', options.mcpConfig)
  if (options.strictMcpConfig) args.push('--strict-mcp-config')
  if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt)
  if (options.model) args.push('--model', options.model)
  // --tools and --disallowedTools take several values; each is followed by another flag
  if (Array.isArray(options.builtinTools)) args.push('--tools', options.builtinTools.join(','))
  if (options.disallowedTools?.length) args.push('--disallowedTools', options.disallowedTools.join(','))
  const allowed = [...(options.allowedTools || []), ...(options.extraAllowedTools || [])]
  if (allowed.length) args.push('--allowedTools', allowed.join(','))
  const mode = options.permissionMode
  if (mode && mode !== 'default' && PERMISSION_MODES.includes(mode)) {
    args.push('--permission-mode', mode)
  }
  return args
}

export class ClaudeCliSession {
  /**
   * @param {object} opts
   * @param {string} opts.cwd            working directory for the agent
   * @param {object} [opts.options]      maxTurns, allowedTools, permissionMode
   * @param {string} [opts.sessionId]    existing CLI session to resume later
   * @param {string} [opts.bin]          binary; defaults to claudeBin()
   */
  constructor({ cwd, options = {}, sessionId = null, bin = claudeBin() }) {
    this.cwd = cwd
    this.options = options
    this.sessionId = sessionId
    this.bin = bin
    this.process = null
    this.listeners = new Set()
  }

  get pid() {
    return this.process?.pid
  }

  isRunning() {
    return this.process !== null
  }

  /** Listen to normalized events. Returns an unsubscribe function. */
  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Start a new conversation with this prompt. */
  start(prompt) {
    return this.#spawnTurn(prompt, {})
  }

  /** Continue the conversation this session already has (needs a sessionId). */
  resume(prompt) {
    if (!this.sessionId) throw new Error('Cannot resume: no Claude session id yet')
    return this.#spawnTurn(prompt, { resumeSessionId: this.sessionId })
  }

  /** Stop the running turn. Returns false if nothing is running. */
  abort() {
    const proc = this.process
    if (!proc) return false
    if (process.platform === 'win32') {
      // taskkill /T ends the whole process tree
      exec(`taskkill /PID ${proc.pid} /T /F`, () => {})
    } else {
      proc.kill('SIGTERM')
    }
    return true
  }

  #emit(event) {
    for (const listener of this.listeners) {
      try { listener(event) } catch (err) { console.error('session listener failed:', err) }
    }
  }

  #handleLine(line) {
    if (!line.trim()) return
    let event
    try {
      event = JSON.parse(line)
    } catch {
      this.#emit({ type: 'entry', entry: { type: 'raw', content: line } })
      return
    }
    if (event?.type === 'system' && event.subtype === 'init' && event.session_id) {
      this.sessionId = event.session_id
      this.#emit({ type: 'session', sessionId: event.session_id, model: event.model ?? null })
    }
    for (const entry of parseStreamEvent(event)) this.#emit({ type: 'entry', entry })
  }

  #spawnTurn(prompt, extra) {
    if (this.process) throw new Error('Session is already running a turn')

    const proc = spawn(this.bin, buildArgs(prompt, { ...this.options, ...extra }), {
      cwd: this.cwd,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false
    })
    this.process = proc
    this.#emit({ type: 'started', pid: proc.pid })

    let buffer = ''
    proc.stdout.on('data', chunk => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) this.#handleLine(line)
    })

    proc.stderr.on('data', chunk => {
      this.#emit({ type: 'entry', entry: { type: 'error', content: chunk.toString() } })
    })

    let spawnError = null
    let exited = false
    const exit = (code, signal) => {
      if (exited) return
      exited = true
      if (buffer.trim()) this.#handleLine(buffer)
      buffer = ''
      this.process = null
      this.#emit({ type: 'exited', code, signal: signal ?? null, error: spawnError })
    }

    proc.on('error', err => {
      spawnError = err
      // 'close' normally follows; this covers the case where it does not
      setTimeout(() => exit(null, null), 100)
    })
    proc.on('close', (code, signal) => exit(code, signal))

    return { pid: proc.pid }
  }
}
