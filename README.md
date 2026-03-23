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
| UI        | http://localhost:5173    |
| API       | http://127.0.0.1:3001    |
| WebSocket | ws://127.0.0.1:3002      |

## Architecture

```
frontend/          React + Vite + Tailwind
backend/
  src/
    index.js       Fastify API + WebSocket server
    db.js          SQLite schema via node:sqlite
    agents.js      claude CLI process management + stream-json parsing
    worktree.js    git worktree create / cleanup per run
    routes/
      tasks.js     REST endpoints (tasks CRUD + run/stop)
```

### Data model

```
Task   — title, prompt, work_dir, git_repo, allowed_tools, max_turns
Run    — task_id, pid, status, worktree_path, branch, started_at, ended_at
Log    — run_id, type (text/tool_use/tool_result/error/result), content, ts
```

### Worktree isolation

Each run creates a branch `agent/<task-name>-<runId>` and a worktree at `<work_dir>/.worktrees/<runId>/`. The worktree and branch are removed automatically when the run completes or is stopped. Falls back to the original directory for non-git folders.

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
GET    /api/runs/:runId/logs       Fetch log entries (supports ?offset=N)
```

### WebSocket messages (ws://127.0.0.1:3002)

**Client → Server**
```json
{ "type": "subscribe",   "runId": "..." }
{ "type": "unsubscribe", "runId": "..." }
```

**Server → Client**
```json
{ "type": "log",        "runId": "...", "entry": { "type": "text|tool_use|tool_result|error|result", "content": "..." } }
{ "type": "status",     "runId": "...", "status": "running|completed|failed|stopped" }
{ "type": "run_update", "runId": "...", "status": "..." }
{ "type": "active_runs", "runs": ["runId", ...] }
```
