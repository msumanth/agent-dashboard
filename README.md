# Agent Taskboard

A developer dashboard for running and monitoring multiple Claude Code CLI agents concurrently. Define tasks with prompts and repo paths, launch agents in isolated git worktrees, and watch live output stream in real time.

## Features

- Create and manage tasks (prompt, working directory, git repo, tool permissions, turn limits)
- Run up to 5–10 concurrent Claude Code agents
- Each run gets an isolated git worktree — no file conflicts between agents
- Live streaming output via WebSocket (tool calls, results, errors)
- Stop any running agent (Windows: `taskkill /T /F`)
- Run history with per-run log viewer
- Filter tasks by status (running / completed / failed)

## Requirements

- Node.js 22+ (uses built-in `node:sqlite`)
- Git (for worktree isolation)
- Claude Code CLI installed and on PATH (`claude --version`)

## Setup

```bash
npm install
```

## Testing

```bash
npm test                              # backend node:test suite
npm run build --workspace=frontend    # UI build check
```

## Running

Start both backend and frontend together:

```bash
npm run dev
```

Or separately:

```bash
# Terminal 1 — API + WebSocket server
cd backend && npm run dev

# Terminal 2 — React UI
cd frontend && npm run dev
```

| Service   | URL                      |
|-----------|--------------------------|
| UI        | http://localhost:5310    |
| API       | http://127.0.0.1:3001    |
| WebSocket | ws://127.0.0.1:3002      |

## Architecture

```
frontend/          React + Vite + Tailwind
backend/
  src/
    index.js       starts the API and WebSocket servers
    app.js         Fastify app (Host/Origin checks + routes)
    ws.js          WebSocket server (loopback, Host/Origin checks)
    security.js    allowed Host / Origin rules
    db.js          SQLite schema via node:sqlite, migrations, stale-run recovery
    agents.js      run lifecycle (worktree, events -> DB/WebSocket, stop, cleanup)
    session/
      claudeCli.js   ClaudeCliSession: runs the claude CLI, normalized events, resume
    streamParser.js  stream-json -> log entries
    worktree.js    git worktree create / finalize / branch cleanup per run
    routes/
      tasks.js     REST endpoints (tasks CRUD + run/stop)
```

### Data model

```
Task   — title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode
Run    — task_id, pid, status, worktree_path, branch, branch_deleted_at, claude_session_id, started_at, ended_at
Log    — run_id, type (prompt/system/text/thinking/tool_use/tool_result/tool_error/error/result/raw), content, ts
```

### Worktree isolation

Each run creates a branch `agent/<task-name>-<runId>` and a worktree at `<work_dir>/.worktrees/<runId>/`. At the end of each turn, any uncommitted changes are committed to the branch (`agent run <runId>`). The branch and worktree are kept so you can **Continue** the run: the box under a finished run's log resumes the same Claude session (`claude --resume`) in the same worktree as a new turn on that run (`POST /api/runs/:runId/continue`). **Clean up branch** in the run history deletes both the branch and the worktree (`POST /api/runs/:runId/cleanup`). At startup the backend removes worktree folders whose run was deleted or cleaned up, committing any leftover changes to their branch first. Falls back to the original directory for non-git folders.

### Stopping agents

On Windows, stop sends `taskkill /PID <pid> /T /F` to kill the full process tree. Pause is not supported on Windows (no SIGSTOP).

## API

```
GET    /api/tasks                  List all tasks with latest runs
POST   /api/tasks                  Create task
PUT    /api/tasks/:id              Update task
DELETE /api/tasks/:id              Delete task

POST   /api/tasks/:id/runs         Start a new run
POST   /api/runs/:runId/stop       Stop a running agent
POST   /api/runs/:runId/continue   Resume a finished run's session: { "prompt": "..." }
POST   /api/runs/:runId/cleanup    Delete a finished run's branch and worktree
GET    /api/runs/:runId            Get one run
GET    /api/runs/:runId/logs       Fetch log entries (supports ?offset=N)
```

The UI port is 5310 (not Vite's usual 5173, which other projects often hold); set `TASKBOARD_UI_PORT` to change it for both the UI and the backend's allowed origins. Vite uses `strictPort`, so a taken port fails loudly instead of moving.

Both servers listen on 127.0.0.1 only and refuse requests whose `Host` is not `localhost`/`127.0.0.1` on their port, or whose `Origin` is not the UI (`TASKBOARD_UI_ORIGINS`). WebSocket connections must come from the UI origin.

### WebSocket messages (ws://127.0.0.1:3002)

**Client → Server**
```json
{ "type": "subscribe",   "runId": "..." }
{ "type": "unsubscribe", "runId": "..." }
```

**Server → Client**
```json
{ "type": "log",        "runId": "...", "entry": { "type": "prompt|system|text|thinking|tool_use|tool_result|tool_error|error|result|raw", "content": "..." } }
{ "type": "status",     "runId": "...", "status": "running|completed|failed|stopped" }
{ "type": "run_update", "runId": "...", "status": "..." }
{ "type": "active_runs", "runs": ["runId", ...] }
```
