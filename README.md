# Agent Taskboard

A developer dashboard for running and monitoring multiple Claude Code CLI agents concurrently. Save templates with prompts and repo paths, run them as tasks in isolated git worktrees, and watch live output stream in real time.

## Features

- Save reusable templates (prompt, working directory, git repo, tool permissions, turn limits), or run a task once without saving
- Every run is a task with a status you close yourself: open, active, done or dropped, plus a timeline of what happened
- Run up to 5–10 concurrent Claude Code agents
- Each run gets an isolated git worktree — no file conflicts between agents
- Live streaming output via WebSocket (tool calls, results, errors)
- Stop any running agent (Windows: `taskkill /T /F`)
- Run history with per-run log viewer
- Retry a task as a new one on a fresh branch, linked to the original
- Decision cards: when a turn leaves commits on the agent's branch, a card asks whether to merge it, keep working or discard it; merging can run your test command first
- Filter tasks by status (open / active / done / dropped)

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
    agents.js      run lifecycle (start / retry / continue, events -> DB/WebSocket, stop, cleanup)
    cards/
      cardService.js  the only writer of cards (decision / note / attention)
      settle.js       merge and discard effects run on a card click; raises the merge card
      testCommand.js  runs a task's test command before a merge
    tasks/
      taskService.js  the only writer of tasks, task_events and task_links
      templates.js    template CRUD
      policy.js       retry base and migrated-task status (easy to flip)
    session/
      claudeCli.js   ClaudeCliSession: runs the claude CLI, normalized events, resume
    streamParser.js  stream-json -> log entries
    worktree.js    git worktree create / finalize / branch cleanup per run
    routes/
      templates.js REST endpoints for templates
      cards.js     REST endpoints for cards
      tasks.js     REST endpoints for tasks and runs
```

### Data model

```
Template — title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode, test_command
Task     — the same settings, template_id, status (open/active/done/dropped), closed_reason, closed_at, parent_id, start_policy, branch_from
TaskEvent — task_id, seq, at, actor (user/host), type, payload   (the task's timeline, append-only)
TaskLink — src, dst, kind (retry_of)
Card     — task_id, key, kind (decision/note/attention), title, body_md, actions, status (open/answered/dismissed), answer, outcome
Run    — task_id, pid, status, worktree_path, branch, branch_deleted_at, claude_session_id, started_at, ended_at
Log    — run_id, type (prompt/system/text/thinking/tool_use/tool_result/tool_error/error/result/raw), content, ts
```

### Templates and tasks

A **template** is a saved recipe; it never runs itself. **Run** on a template creates a new task from it and starts it. **+ New** can also save a template or *Run once* without saving one. Deleting a template keeps the tasks made from it.

A **task** is one piece of work with one run (one conversation, which you can continue). Its status is a record you control, not a copy of the process state:

- `open` — created, not started (`POST /api/tasks` without `start`); **Start** begins it.
- `active` — started. The card also shows a derived activity: running, idle, idle (failed), and so on.
- `done` — you marked it finished. Refused while its agent is running.
- `dropped` — you gave up on it, or cleaned up its branch while it was open or active.

Done and dropped tasks can't be continued. **Retry** makes a new task with the same settings on a fresh branch from `HEAD`, linked to the original (`retry_of`); the original keeps its status and branch. Every step (created, started, turns, stop, close, retry, cleanup) is added to the task's timeline, shown under ▼.

### Cards: merge or discard with a click

Cards are how the dashboard asks you something. The buttons on a card are drawn by the dashboard from the card's actions, and a click on one is the only way to answer it (the ✕ in the corner just puts the card away). Open cards stack at the top of the Tasks view; each links to its task.

- When a turn ends successfully and the agent's branch has commits that the checkout in the task's working directory does not, a **decision card** asks *Merge `agent/…` into `main`?* with **Merge** (default), **Keep working** and **Discard branch**. **Merge…** on a task asks the same on demand. Starting another turn puts an open merge card away; the next finished turn asks again.
- **Merge** first runs the task's **test command**, if one is set, in the agent's worktree. Then it makes a `git merge --no-ff` commit into the branch checked out in the working directory, but only if that checkout has no uncommitted changes to tracked files. Afterwards the task is done and the merged branch and worktree are removed. If anything stops it (a dirty checkout, failing tests, a conflict, which is aborted), nothing changes and an **attention card** says why, with **Try merge again**.
- **Clean up branch** no longer uses a browser dialog: it raises a card asking to discard the branch. **Discard** deletes the branch and worktree and drops an unfinished task.
- Each card raised, answered or put away, and each test run, merge or refusal, is on the task's timeline.

### Upgrading an existing database

The first start after this change converts the old tables once (guarded by `PRAGMA user_version`): each old task becomes a template with the same id, and each of its runs becomes its own task, `active`, or `dropped` if its branch was already cleaned up. Before converting a database that has tasks, the backend copies it to `backend/data/backups/taskboard-v0-before-migration-<time>.db`. Both choices, and the retry base, are in `backend/src/tasks/policy.js`.

### Worktree isolation

Each run creates a branch `agent/<task-name>-<runId>` and a worktree at `<work_dir>/.worktrees/<runId>/`. At the end of each turn, any uncommitted changes are committed to the branch (`agent run <runId>`). The branch and worktree are kept so you can **Continue** the run: the box under a finished run's log resumes the same Claude session (`claude --resume`) in the same worktree as a new turn on that run (`POST /api/runs/:runId/continue`). **Clean up branch** in the run history deletes both the branch and the worktree (`POST /api/runs/:runId/cleanup`). At startup the backend removes worktree folders whose run was deleted or cleaned up, committing any leftover changes to their branch first. Falls back to the original directory for non-git folders.

### Stopping agents

On Windows, stop sends `taskkill /PID <pid> /T /F` to kill the full process tree. Pause is not supported on Windows (no SIGSTOP).

## API

```
GET    /api/templates              List templates
GET    /api/templates/:id          Get one template
POST   /api/templates              Create template
PUT    /api/templates/:id          Update template
DELETE /api/templates/:id          Delete template (its tasks are kept)
POST   /api/templates/:id/run      Create a task from the template and start it -> { task, run }

GET    /api/tasks?status=open,active  List tasks with their latest run and derived activity
GET    /api/tasks/:id              Get one task with its timeline
GET    /api/tasks/:id/events       The task's timeline
POST   /api/tasks                  Create an ad-hoc task; { ..., "start": true } also starts it -> { task, run }
POST   /api/tasks/:id/start        Start an open task
POST   /api/tasks/:id/retry        New task, same settings, fresh branch, linked as retry_of
POST   /api/tasks/:id/done         Close as done (refused while running)
POST   /api/tasks/:id/drop         Close as dropped: { "reason": "..." } optional
DELETE /api/tasks/:id              Delete a task, its runs and logs
POST   /api/tasks/:id/cards/merge  Ask on a card whether to merge the task's branch
POST   /api/tasks/:id/cards/discard  Ask on a card whether to discard the task's branch

GET    /api/cards?status=open&task_id=  Cards, open first, then newest
GET    /api/cards/:id              One card
POST   /api/cards/:id/answer       Click an action: { "action": "<id>" }; runs its effect -> { card, outcome }
POST   /api/cards/:id/dismiss      Put a card away without choosing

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
{ "type": "run_update", "runId": "...", "status": "..." }   (sent to every connected client)
{ "type": "card_update", "cardId": "...", "taskId": "...", "status": "open|answered|dismissed", "change": "raised|revised|answered|dismissed|outcome" }   (every client)
{ "type": "active_runs", "runs": ["runId", ...] }
```
