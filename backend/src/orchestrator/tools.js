/**
 * The orchestrator's tools: one spec, used by the MCP server it runs through
 * (mcp/orchestratorServer.mjs, which lists them) and by the host, which runs
 * them (orchestrator.js). Pure data, no imports: the server loads this file
 * on its own.
 *
 * Rules a model must see go in a tool's description or a top-level
 * parameter's description, never a nested one (docs/concepts/04).
 *
 * move: true marks the tools that are the orchestrator's move. Each message
 * gets exactly one; reads are free.
 */

export const SERVER_NAME = 'firstmate'

const TASK_ID = { type: 'string', description: 'A task id from list_tasks (the full id, or its first 8 characters)' }

export const TOOLS = [
  {
    name: 'list_tasks',
    move: false,
    description: 'List tasks as compact rows: id, title, status, what it waits on (whose turn and the rule), blockers, ' +
      'parent, open cards and the last report. No logs. status filters (default: open and active).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'active', 'done', 'dropped', 'all'], description: 'Which tasks; default open and active' }
      }
    }
  },
  {
    name: 'get_task',
    move: false,
    description: 'One task in more detail: its prompt (shortened), links, children, open cards, the latest reports and how ' +
      'its last turns ended. Still no logs: ask the worker (steer_worker) when you need to know what is in its code.',
    inputSchema: { type: 'object', properties: { task_id: TASK_ID }, required: ['task_id'] }
  },
  {
    name: 'spawn_worker',
    move: true,
    description: 'Start a worker (a Claude Code agent in its own git worktree) on new work. captain_words: the captain\'s ' +
      'exact words that asked for it, copied verbatim; the brief puts them first and says they outrank the rest. ' +
      'Leave captain_words empty only when you start work the captain did not ask for. work_dir must be a project folder ' +
      'listed in your context (or the template\'s). start: "now" (default), "when-ready" (starts by itself once every ' +
      'blocker is done) or "on-request" (waits for the captain).',
    inputSchema: {
      type: 'object',
      properties: {
        captain_words: { type: 'string', description: 'The captain\'s words, verbatim' },
        title: { type: 'string', description: 'Short task title' },
        goal: { type: 'string', description: 'What done looks like, in your words' },
        work_dir: { type: 'string', description: 'Project folder (absolute path)' },
        template_id: { type: 'string', description: 'Optional template whose settings (tools, permissions, test command) to use' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must be done first' },
        parent_id: { type: 'string', description: 'Optional parent task id' },
        start: { type: 'string', enum: ['now', 'when-ready', 'on-request'], description: 'When it starts; default now' }
      },
      required: ['title', 'goal']
    }
  },
  {
    name: 'steer_worker',
    move: true,
    description: 'Send a message to a task\'s worker. It is delivered when the worker is idle, as its next turn; ' +
      'a working agent gets it when its turn ends. Use it to pass on the captain\'s words or to ask the worker something.',
    inputSchema: {
      type: 'object',
      properties: { task_id: TASK_ID, text: { type: 'string', description: 'The message' } },
      required: ['task_id', 'text']
    }
  },
  {
    name: 'emit_card',
    move: true,
    description: 'Put a card in front of the captain. kind "note": something to read, no buttons. kind "decision": a question ' +
      'with 2 or 3 options (the one you recommend first); the host draws the buttons and tells you which one the captain ' +
      'clicked. Use a decision to ask the captain anything that needs their choice.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['note', 'decision'], description: 'note or decision' },
        title: { type: 'string', description: 'One line' },
        body: { type: 'string', description: 'A few sentences of Markdown' },
        options: { type: 'array', items: { type: 'string' }, description: 'For a decision: 2 or 3 short labels, recommended first' },
        task_id: { type: 'string', description: 'Optional: the task the card is about' }
      },
      required: ['kind', 'title']
    }
  },
  {
    name: 'answer',
    move: true,
    description: 'Reply to the captain in a few sentences. It shows in their activity feed. Use it for a direct answer ' +
      'or to say what you did not do and why.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'The reply' } },
      required: ['text']
    }
  }
]

export const MOVE_TOOLS = TOOLS.filter(t => t.move).map(t => t.name)
export const toolName = name => `mcp__${SERVER_NAME}__${name}`
