# Agent Taskboard

A developer dashboard for running and monitoring multiple Claude Code CLI agents concurrently. Save templates with prompts and repo paths, run them as tasks in isolated git worktrees, and watch live output stream in real time.

## Features

- Save reusable templates (prompt, working directory, git repo, tool permissions, turn limits), or run a task once without saving
- Every run is a task with a status you close yourself: open, active, done or dropped, plus a timeline of what happened
- Run several Claude Code agents at once
- A task graph: subtasks under a parent, `blocks` / `related` / `basis` links (no cycles), and a start policy. A task set to start when ready starts by itself once every blocker is done; you can hold it back or start it yourself
- Each run gets an isolated git worktree — no file conflicts between agents
- Live streaming output via WebSocket (tool calls, results, errors)
- Stop any running agent (Windows: `taskkill /T /F`)
- Run history with per-run log viewer
- Retry a task as a new one on a fresh branch, linked to the original
- Agents report through a `report` tool (finished / needs you / will check back / stopped); reports land in your **Inbox**, and a question with options becomes a card whose answer goes back to the agent
- Message a task's agent at any time: messages wait in its inbox lane and are delivered when it is idle, as the next turn of the same session
- Every task shows whose move it is (waiting on you / agent working / sending your message / nobody), decided by a rule table from typed facts
- An optional **first mate** (orchestrator, off by default): one Claude session you can ask for work in plain words. It answers, asks you on a card, messages a worker, or starts one, through typed tools only
- An idle ladder: an agent that owes a move (ended a turn without reporting, said it would check back, or was cut off by a restart) is nudged once, then you get one stall card. A failed turn raises a card with Retry / Continue / Drop. Turns cut off by a backend restart are resumed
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
    limits.js      the limits ledger: every cap the host enforces, with its reason and env variable
    agents.js      run lifecycle (start / retry / continue, events -> DB/WebSocket, stop, cleanup)
    inbox/
      inboxService.js the only writer of the inbox (durable lanes: captain, worker:<runId>)
      reports.js      worker reports, the human's messages (steering) and their delivery
      whoseTurn.js    the whose-turn rule: a pure, ordered table of typed facts
      turnFacts.js    reads those facts for a task
      ladder.js       the idle ladder (nudge, then one stall card), failed-turn cards, resuming cut-off runs
    mcp/
      reportServer.mjs  the app's MCP server (stdio): the agent's `report` tool
      orchestratorServer.mjs  the first mate's MCP server: its tools from orchestrator/tools.js
      config.js         the --mcp-config each turn gets
    orchestrator/
      tools.js        the first mate's tool spec (names, descriptions, schemas, which are moves)
      orchestrator.js its session, inbox lane, context, tools, feed and ladder wake
    cards/
      cardService.js  the only writer of cards (decision / note / attention)
      settle.js       merge and discard effects run on a card click; raises the merge card
      testCommand.js  runs a task's test command before a merge
    tasks/
      taskService.js  the only writer of tasks, task_events and task_links; the ready query
      dispatcher.js   starts ready tasks on a tick (after changes, when a turn ends, at boot, on a timer)
      templates.js    template CRUD
      policy.js       retry base and migrated-task status (easy to flip)
    session/
      claudeCli.js   ClaudeCliSession: runs the claude CLI, normalized events, resume
    streamParser.js  stream-json -> log entries
    worktree.js    git worktree create / finalize / branch cleanup per run
    routes/
      templates.js REST endpoints for templates
      cards.js     REST endpoints for cards
      inbox.js     REST endpoints for the inbox, reports and messages
      orchestrator.js  REST endpoints for the first mate
      tasks.js     REST endpoints for tasks and runs
```

### Data model

```
Template — title, prompt, work_dir, git_repo, allowed_tools, max_turns, permission_mode, test_command
Task     — the same settings, template_id, status (open/active/done/dropped), closed_reason, closed_at, parent_id, start_policy (on-request/when-ready), gate (null/captain), branch_from
TaskEvent — task_id, seq, at, actor (user/host), type, payload   (the task's timeline, append-only)
TaskLink — src, dst, kind (blocks: src blocks dst / related / basis: dst builds on src / retry-of)
Inbox    — seq, lane (captain | worker:<runId>), key (unique), task_id, run_id, turn, kind (report/steer/answer), sender, body, delivered_at, delivery_ref, acked_at
Card     — task_id, key, kind (decision/note/attention), title, body_md, actions, status (open/answered/dismissed), answer, outcome
Run    — task_id, pid, status (running/completed/failed/stopped/interrupted), worktree_path, branch, branch_deleted_at, claude_session_id, turns, report_token, idle_since_ms, ladder_rung, ladder_at_ms, ladder_count, started_at, ended_at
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

### The idle ladder

Following the idle-ladder part of `docs/concepts/07`: on every tick (see below) and at boot, `inbox/ladder.js` looks at each active task whose agent is idle and asks the whose-turn rule who owes the next move. Only when it is the agent's (`rule:no-report`: it ended a turn without calling report; `rule:check-back`; `rule:turn-interrupted`) and nothing has happened for longer than a limit does it climb, one rung at a time:

1. **Nudge** (after `TASKBOARD_IDLE_NUDGE_MS`, default 10 min; at once for a turn cut off by a restart): one short message from the host goes to the agent's inbox lane and out as the next turn of the same session.
2. **Wake the first mate** (only when it is on): it gets the stall's facts and makes one move; the stall card follows after another `TASKBOARD_STALL_CARD_MS` if nothing changes. When it is off this rung is skipped.
3. **One stall card** (after `TASKBOARD_STALL_CARD_MS` more, default 15 min): *Nudge again* / *Stop nudging* / *Drop task*. One card per stall; putting it away or choosing *Stop nudging* leaves the task alone.

The ladder never acts on your turn (a card is up, a question waits, the last turn failed or you stopped it). Any real activity starts it over: a turn it did not start, or a report. Each rung is a timeline event naming its rung and rule (`ladder:nudge`, `ladder:stall-card`). The agent's chip reads *agent owes a report*, *agent will check back* or *cut off by a restart* while it waits.

A **failed turn** raises an attention card: *Retry* (a new task on a fresh branch), *Continue* (tell this agent its turn failed and let it carry on in the same session; offered when the session exists) or *Drop task*.

**Restarts.** A run left running by a previous backend process is marked `interrupted` when it has a Claude session and a branch, and the ladder resumes it on the first tick (with any messages that were queued for it); otherwise it is marked `failed` as before. At boot `git worktree prune` also drops worktree registrations whose folders are gone, and unused `.worktrees/` folders are removed as before.

### The first mate (orchestrator)

Following `docs/concepts/04`: an optional orchestrator, **off by default** because every message costs a Claude turn on your account. Turn it on with **first mate: off/on** in the header (or start the backend with `TASKBOARD_ORCHESTRATOR=1` to make on the default). `TASKBOARD_ORCHESTRATOR_MODEL` picks its model; without it no `--model` is passed and the CLI's default is used.

- **One session.** A single Claude session, resumed by id across messages and restarts (kept in `app_settings`; **new conversation** forgets it). It runs in `backend/data/orchestrator/` (`TASKBOARD_ORCHESTRATOR_DIR`).
- **Jailed.** No built-in tools (`--tools ""`, plus `--disallowedTools` for Bash, Read, Write, Edit, …) and only its own MCP server (`--strict-mcp-config`, for this session only). Its tools: `list_tasks`, `get_task` (task summaries, never logs), `spawn_worker`, `steer_worker`, `emit_card`, `answer`. Reading code is a worker's job.
- **One move per message.** Each delivery (your message, your click on one of its cards, or a wake from the idle ladder) gets exactly one of `answer`, `emit_card`, `steer_worker`, `spawn_worker`; a second is refused. Reads are free.
- **Structured brief.** `spawn_worker` takes your words verbatim, a title, a goal, a folder (only project folders the board already knows: those of templates and tasks), an optional template, blockers, parent and start policy. The worker's prompt puts your words first and says they outrank the rest.
- **Durable input.** Messages wait in the `orchestrator` inbox lane and go out together when it is idle; they are acknowledged only when its turn completes, so a failed turn or a restart sends them again.
- **Quiet surface.** Its questions are cards (a decision's buttons are drawn by the host, and your click goes back to it). The box above the cards takes your messages; under it a short feed shows what you said, what it did and its answers.

### The task graph and the ready query

Tasks form a graph (following `docs/concepts/05-task-graph.md`):

- **Parent** (`parent_id`): containment. Subtasks are listed indented under their parent; **+ subtask** on a task card makes one. A parent never starts by itself just because it has children.
- **`blocks`**: the only link that holds a start. A task is not ready until every task that blocks it is `done`. A link that would close a cycle is refused (409), and so is blocking a task that has already started. A dropped blocker never clears: the task shows "a blocker was dropped" and waits for you (remove the link, or start it yourself).
- **`related`** (informational) and **`basis`** (this task builds on that one's answer; one per task) hold nothing.
- **Start policy**: `on-request` (default; only **Start** starts it) or `when-ready` (the host starts it). **Auto / Manual** on an open task switches it.
- **Gate**: **Hold** puts the `captain` gate on an open task so it does not start by itself; **Release** lifts it.

The ready query (`readyTasks()` in `taskService.js`) is the whole dispatcher:

```
ready = status open AND no gate AND start_policy when-ready AND every `blocks` source is done
```

`tasks/dispatcher.js` runs it after any task, link, gate or policy change, when a turn ends, at boot and on a timer (`TASKBOARD_TICK_MS`, default 5 s) as a safety net. It starts ready tasks oldest first and records `auto_started` with the rule (`rule:ready`) on the task's timeline. Ticks never overlap and a task is claimed before it starts, so a tick racing a click starts it once. The only cap is the running-agents limit in the limits ledger (`backend/src/limits.js`): automatic starts wait while `TASKBOARD_MAX_AGENTS` (default 8) agents are running; a start you ask for is never held. Each limit there carries the physical reason it exists.

Open tasks show where they stand: **ready**, **waiting on blockers**, **held by you**, **a blocker was dropped**, or **waiting on you** (on request). Links added or removed are written to both tasks' timelines.

### Cards: merge or discard with a click

Cards are how the dashboard asks you something. The buttons on a card are drawn by the dashboard from the card's actions, and a click on one is the only way to answer it (the ✕ in the corner just puts the card away). Open cards stack at the top of the Tasks view; each links to its task.

- When a turn ends successfully and the agent's branch has commits that the checkout in the task's working directory does not, a **decision card** asks *Merge `agent/…` into `main`?* with **Merge** (default), **Keep working** and **Discard branch**. **Merge…** on a task asks the same on demand. Starting another turn puts an open merge card away; the next finished turn asks again.
- **Merge** first runs the task's **test command**, if one is set, in the agent's worktree. Then it makes a `git merge --no-ff` commit into the branch checked out in the working directory, but only if that checkout has no uncommitted changes to tracked files. Afterwards the task is done and the merged branch and worktree are removed. If anything stops it (a dirty checkout, failing tests, a conflict, which is aborted), nothing changes and an **attention card** says why, with **Try merge again**.
- **Clean up branch** no longer uses a browser dialog: it raises a card asking to discard the branch. **Discard** deletes the branch and worktree and drops an unfinished task.
- Each card raised, answered or put away, and each test run, merge or refusal, is on the task's timeline.

### Reports, messages and whose turn

Each agent turn gets the app's MCP server (`--mcp-config`) with one tool, `report`, and a line of system prompt asking the agent to call it once before ending its turn. The tool's fields are typed: `kind` is `finished`, `needs_captain`, `check_back` or `stop`, plus a `summary` and, for a choice, 2–3 `options`. The tool posts to `POST /api/runs/:runId/report` with a secret made for that run. Reports go to your **Inbox** and the task's timeline; `needs_captain` also raises a card (a decision when there are options; clicking one sends it to the agent as its next message).

Messages you write to a task (the box under its log) go into that agent's lane in the durable `inbox` table. If the agent is idle they go out at once as the next turn of the same Claude session; if it is working they wait, and when the turn completes everything queued goes out together as one turn. After a failed or stopped turn queued messages wait for you (**deliver now**, or send another). A message is acknowledged only when the turn that carried it completes; otherwise, and after a restart, it goes back to the queue.

Whose move it is comes from `whoseTurn()` in `backend/src/inbox/whoseTurn.js`: an ordered table over typed facts (task status, a running turn, the latest report's kind and whether you answered it, open cards, queued messages, how the last turn ended). Nothing reads the words of a report. The first matching row wins; the result and the rule's name (`rule:needs-captain`, `rule:captain-card`, …) are shown on the task card and written to its timeline when they change.

### Upgrading an existing database

The first start after this change converts the old tables once (guarded by `PRAGMA user_version`): each old task becomes a template with the same id, and each of its runs becomes its own task, `active`, or `dropped` if its branch was already cleaned up. Before converting a database that has tasks, the backend copies it to `backend/data/backups/taskboard-v0-before-migration-<time>.db`. Both choices, and the retry base, are in `backend/src/tasks/policy.js`.

### Worktree isolation

Each run creates a branch `agent/<task-name>-<runId>` and a worktree at `<work_dir>/.worktrees/<runId>/`. At the end of each turn, any uncommitted changes are committed to the branch (`agent run <runId>`). The branch and worktree are kept so you can **Continue** the run: the box under a finished run's log resumes the same Claude session (`claude --resume`) in the same worktree as a new turn on that run (`POST /api/runs/:runId/continue`). **Clean up branch** in the run history deletes both the branch and the worktree (`POST /api/runs/:runId/cleanup`). At startup the backend removes worktree folders whose run was deleted or cleaned up, committing any leftover changes to their branch first. Falls back to the original directory for non-git folders.

### Each turn is its own Claude session

Every `claude -p` gets the backend's environment minus a parent Claude Code session's markers (`CLAUDECODE`, `CLAUDE_PID`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_CHILD_*`, `_BRIDGE_*`, `_SESSION_*`, `_HOST_*`, `_MESSAGING_*`). When the backend was started from inside Claude Code, a turn that inherits them acts as that session's child and ignores `--permission-mode`. Credentials, settings and the API endpoint are passed through unchanged.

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
                                   Graph fields: parent_id, start_policy, blocked_by: [ids], related: [ids], basis, gate
POST   /api/tasks/:id/start        Start an open task
POST   /api/tasks/:id/gate         Hold or release an open task: { "gate": "captain" } or { "gate": null }
POST   /api/tasks/:id/start-policy { "start_policy": "on-request" | "when-ready" } (open tasks)
POST   /api/links                  Link tasks: { "src", "dst", "kind": "blocks" | "related" | "basis" } (src blocks dst)
POST   /api/links/remove           Remove a link: same body
GET    /api/ready                  The ready query's tasks, running agents and the limits ledger
POST   /api/ready/tick             Run the ready query now; returns the ids it started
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

GET    /api/inbox?unacked=1&task_id=  The captain's lane (agents' reports), newest first, with the unread count
POST   /api/inbox/ack              Mark read: { "seqs": [..] } or { "all": true }
POST   /api/tasks/:id/messages     Message the task's agent: { "text": "...", "key": "<idempotency key>" }
POST   /api/tasks/:id/messages/deliver  Deliver queued messages now if the agent is idle
GET    /api/tasks/:id/messages     The agent's lane
POST   /api/runs/:runId/report     The report tool's endpoint (needs the run's X-Taskboard-Report-Token)

GET    /api/orchestrator           The first mate: enabled, model, running, queued, feed
POST   /api/orchestrator/settings  { "enabled": true | false }
POST   /api/orchestrator/messages  Write to it: { "text": "...", "key": "<idempotency key>" } (409 while off)
POST   /api/orchestrator/reset     Forget its conversation
POST   /api/orchestrator/tool      Its MCP server's endpoint (needs X-Taskboard-Orchestrator-Token)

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
{ "type": "inbox_update", "taskId": "..." }   (every client)
{ "type": "orchestrator_update" }             (every client)
{ "type": "card_update", "cardId": "...", "taskId": "...", "status": "open|answered|dismissed", "change": "raised|revised|answered|dismissed|outcome" }   (every client)
{ "type": "active_runs", "runs": ["runId", ...] }
```
