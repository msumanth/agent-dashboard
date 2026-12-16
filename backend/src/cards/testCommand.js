import { spawn } from 'child_process'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const KEEP_CHARS = 4000

/**
 * Run a task's test command (the user's own shell command, from the task
 * settings) in a directory. Resolves { ok, code, signal, timedOut, output }
 * where output is the last few thousand characters of stdout and stderr.
 */
export function runTestCommand(command, cwd, { timeoutMs = Number(process.env.TASKBOARD_TEST_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    let output = ''
    const keep = chunk => {
      output = (output + chunk.toString()).slice(-KEEP_CHARS)
    }
    let child
    try {
      child = spawn(command, { cwd, shell: true, env: { ...process.env, CI: '1' }, windowsHide: true })
    } catch (err) {
      resolve({ ok: false, code: null, signal: null, timedOut: false, output: err.message })
      return
    }
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
    }, timeoutMs)
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', err => keep(`\n${err.message}`))
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ ok: code === 0 && !timedOut, code, signal, timedOut, output: output.trimEnd() })
    })
  })
}
