import { fileURLToPath } from 'url'

/**
 * The app's MCP server, given to every agent turn with --mcp-config, gives
 * the agent one tool: report. Its typed fields are how a worker tells the
 * host it finished, needs the human, will check back, or stopped.
 */

export const REPORT_SERVER_PATH = fileURLToPath(new URL('./reportServer.mjs', import.meta.url))
export const REPORT_SERVER_NAME = 'taskboard'
export const REPORT_TOOL = `mcp__${REPORT_SERVER_NAME}__report`
export const REPORT_KINDS = ['finished', 'needs_captain', 'check_back', 'stop']

export const REPORT_PROMPT = [
  'You are working on one task for a human (the captain) through Agent Taskboard.',
  `Before you end your turn, call the ${REPORT_TOOL} tool exactly once with kind:`,
  '"finished" when the task is done; "needs_captain" when you need the captain to decide or answer something',
  '(give 2-3 short options when the answer is a choice); "check_back" when you are waiting on something and will',
  'look again later; "stop" when you cannot go on. Put what the captain needs to know in summary.'
].join(' ')

// Where the report tool sends reports: the API's own address, set at startup.
// Unset (as in tests that never listen) means turns run without the tool.
let apiBase = null

export function setReportApiBase(url) {
  apiBase = url ? url.replace(/\/$/, '') : null
}

export function reportApiBase() {
  return apiBase
}

/** Session options that give a run's turns the report tool. */
export function reportSessionOptions(run) {
  if (!apiBase || !run?.report_token) return {}
  const config = {
    mcpServers: {
      [REPORT_SERVER_NAME]: {
        type: 'stdio',
        command: process.execPath,
        args: [REPORT_SERVER_PATH],
        env: {
          TASKBOARD_REPORT_URL: `${apiBase}/api/runs/${run.id}/report`,
          TASKBOARD_REPORT_TOKEN: run.report_token
        }
      }
    }
  }
  return { mcpConfig: JSON.stringify(config), appendSystemPrompt: REPORT_PROMPT, extraAllowedTools: [REPORT_TOOL] }
}
