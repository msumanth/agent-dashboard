# Agent notes for agent-taskboard

A local web dashboard that runs Claude Code CLI agents (`claude -p`) on saved tasks, each run in its own git worktree, and streams their output to the browser. Single user, local machine only.

## Design direction

`docs/concepts/` describes where this app is heading (an orchestrator, cards for decisions and consent, a task graph, a durable inbox). Start at `docs/concepts/README.md`. The current app implements only a small part of it: read the concept page for the area you are changing before adding behaviour, and prefer the shapes it describes over new ad-hoc ones.

## Layout

```
backend/src/
  index.js         starts the API (127.0.0.1:3001) and WebSocket server (127.0.0.1:3002)
  app.js           buildApp(): Fastify app with Host/Origin checks and routes (no listen; tests inject)
  ws.js            createWsServer(): loopback WebSocket with Host/Origin checks
  security.js      the allowed Host / Origin rules shared by both servers
  db.js            node:sqlite schema, additive migrations, the one-time v0 -> v1 data
                   migration (PRAGMA user_version, backup first), reconcileStaleRuns()
  agents.js        run lifecycle: start / retry / continue (resume) turns, stop, cleanup,
                   boot reconcile and worktree sweep; WebSocket broadcast
  tasks/taskService.js  the only writer of tasks, task_events, task_links; status transitions; the ready query
  tasks/dispatcher.js   starts what the ready query returns, on a tick; no queue of its own
  limits.js        the limits ledger: every cap the host enforces, with its reason
  tasks/templates.js    template CRUD
  inbox/inboxService.js the only writer of the inbox (durable lanes, idempotent keys)
  inbox/reports.js reports in, the human's messages out (delivered when idle), whose-turn notes
  inbox/whoseTurn.js pure, ordered rule table: typed facts -> { whose, rule }
  orchestrator/    the first mate: tools.js (one tool spec), orchestrator.js (session, lane, tools)
  inbox/ladder.js  idle ladder on the shared tick: nudge, then one stall card; failed-turn cards
  mcp/reportServer.mjs the agent's `report` tool (stdio MCP server, no dependencies)
  cards/cardService.js  the only writer of cards; validates their shape (a decision has 2-3
                   actions, exactly one default)
  cards/settle.js  merge / discard effects, run on a card click; raises the merge card at turn end
  tasks/policy.js  RETRY_BASE and migratedTaskStatus(): product choices kept in one place
  session/claudeCli.js  ClaudeCliSession: the only code that knows `claude` CLI flags and output;
                   start / resume / abort / subscribe to normalized events
  streamParser.js  pure: stream-json event -> [{ type, content }] log entries
  worktree.js      git worktree create / save (commit leftovers) / recreate / sweep / delete branch
  routes/          REST endpoints (templates.js, tasks.js, cards.js, inbox.js)
backend/test/      node:test suites; fixtures/ holds stream-json samples and a fake claude
                   (FAKE_CLAUDE_MODE edit|fail|hang, FAKE_CLAUDE_DELAY_MS, FAKE_CLAUDE_REPORT to call
                   the report tool through --mcp-config; FAKE_CLAUDE_TOOLS for the first mate's tools)
frontend/src/      React + Vite + Tailwind UI
```

## Run and check

- `npm install` at the root (npm workspaces: `backend`, `frontend`).
- `npm run dev` starts both; UI at http://localhost:5310 (Vite proxies `/api` to the backend; `strictPort`, so a taken port fails instead of moving).
- `npm test` runs the backend suite. Use it, not a bare `node --test`, which would also execute `test/fixtures/fake-claude.mjs`.
- `npm run build --workspace=frontend` must pass before a PR.

## Rules that no check enforces

- **Local only.** Both servers bind 127.0.0.1 and refuse foreign `Host` headers and non-UI `Origin`s (`backend/src/security.js`). Do not loosen this; change the UI port with `TASKBOARD_UI_PORT`, or list other origins in `TASKBOARD_UI_ORIGINS`.
- **Agents' work is kept.** A run's changes stay on its `agent/...` branch and its worktree stays so the run can be continued; only an explicit cleanup deletes them. A run is one conversation: a continue is a new turn on the same run, never a new run.
- **Templates don't run; tasks do.** A task has one run. Its `status` (open/active/done/dropped) is set only by `taskService` and only by explicit actions; anything about the process (running, idle, failed) is derived for display, never stored on the task.
- **One writer per store.** Write tasks, task_events and task_links only through `tasks/taskService.js`, and add an event for every change to a task.
- **Consent is a click on a card.** Anything that lands or throws away an agent's work (merge, discard) runs only as the effect of an action the human clicked on a host-drawn card; the host dispatches on `action.effect`, never on the action id. Don't add `confirm()` dialogs or other ways to approve. Card bodies are a Markdown subset rendered as text, never HTML.
- **Whose turn is decided from typed facts.** Add a fact or a row to `whoseTurn.js` (and its table test) rather than reading report text; the order of `RULES` is the rule. Anything an agent must hear goes through an inbox lane with an idempotency key, never a direct `continueRun` from new code.
- **The first mate is jailed and opt-in.** It has no built-in tools and only the tools in `orchestrator/tools.js`; add a capability there (with its rule in the tool's own description), never by giving it files or a shell. It stays off unless the captain turns it on, and it sees task summaries, never logs.
- **Recover by absence.** The idle ladder acts only when the whose-turn rule says the worker owes a move and nothing has happened past a limit in `limits.js`; never on the captain's turn, never by reading what an agent wrote. It escalates to the human once per stall. It runs on the dispatcher's tick (`onTick`), not a timer of its own.
- **The ready query is the dispatcher.** Only `readyTasks()` decides what starts by itself; don't add another queue, timer or scheduler. `blocks` is the only link that holds a start. Any cap on work is a named entry in `limits.js` with the physical reason for it.
- **Schema changes are additive** (`addColumn` in `db.js`), so existing `backend/data/taskboard.db` files keep working. A change that must rewrite data bumps `SCHEMA_VERSION` in `db.js`, runs once in a transaction and backs the file up first (`backupBeforeDataMigration`).
- **Never interpret natural language with code.** Parse typed fields (stream-json, API payloads) only.
- **Talk to Claude through the session.** Spawning `claude` or reading its raw output belongs in `session/claudeCli.js` only; the rest of the backend consumes its normalized events.
- **Tests use the fake CLI.** Set `CLAUDE_BIN` and `TASKBOARD_DB=:memory:`; never start a real `claude` from a test.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3001 | API port |
| `WS_PORT` | 3002 | WebSocket port |
| `TASKBOARD_DB` | `backend/data/taskboard.db` | SQLite path (`:memory:` in tests) |
| `TASKBOARD_UI_PORT` | 5310 | UI dev server port; also sets the default allowed origins |
| `TASKBOARD_UI_ORIGINS` | `http://localhost:<UI port>,http://127.0.0.1:<UI port>` | Replaces the allowed origins list |
| `CLAUDE_BIN` | `claude` | Claude Code binary to run |
| `TASKBOARD_TEST_TIMEOUT_MS` | 600000 | How long a task's test command may run before a merge is refused |
