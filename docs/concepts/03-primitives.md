# 03 · Primitives

A **primitive** is a feature-independent contract with **one owner** and a clear composition boundary. Several unrelated features use it, and its owner never learns their names. A screen, a provider, a table or a transport alone is not a primitive — it *implements* one. "Lessons", "a mail feature", "a booking flow" are **features**: they compose primitives.

## Before adding behaviour

1. Find the primitives the feature needs below.
2. Use each through its owner and entry points — never a second store, runner or writer beside it.
3. Put the feature's own judgment in agent instructions or data, not a host rule that knows the feature's name.
4. If none fits, add a generic one, give it a page (use `templates/primitive-page.template.md`), add it to your catalog.

Every primitive page has the same sections: **intended use · when to use / when not · owner and entry points · operations and lifecycle · authority · compositions · failure and recovery · uses · checks · where the detail lives.**

---

## The catalog

### Tasks and their relationships
**Use it to** record every piece of work, its ownership, dependencies and hand-offs — one row with a timeline explaining every change.
**Shape:** status `open | active | done | dropped`; gates (`quota-reset`, `at-time`, `captain`); `start_policy` (`when-ready` vs on-request); links (`parent`, `blocks`, `related`, `discovered-from`, `replaced-by`); `basis` (the answer this builds on); `branch_from` (the only relation that moves code); typed `result_schema`.
**Don't:** build a workflow engine, step runner, stage column, second queue or scheduler. A follow-up found during work is `discovered-from`, not a child.
→ file 05.

### Programs
**Use it to** compose loops, parallel fan-outs, retries and typed answers when *a script can decide the steps*. A worker writes plain JavaScript; the host runs it and files each `task()` call as an ordinary child task, handing back each child's checked result. `ask()` gets a typed JSON answer from a model.
**Don't:** use it when steps need judgment between them (that's a parent + children + instructions), or for a single piece of work.

### Decision questions
**Use it to** ask a model one bounded question and get a closed answer (one option from a declared set), e.g. classifying a task's kind or choosing a reviewer model.
**Shape:** `{type: "choice", instructions, criteria, abstain?, version}` → `{value, outcome: answered|abstained|failed, reason?, version}`. Version = contract number + hash of the bytes served, so a recorded verdict says which question was asked.
**Don't:** add a confidence field; add it as another routing tier; write a keyword parser instead.

### Cards and consent
**Use it to** show the human an answer, gather a decision, or request one exact effect run by a click on host chrome.
**Shape:** title + HTML body + declared actions. With actions = decision (2–3 actions, exactly one `default`). Without = note (one fact). Host-authored = attention.
**Don't:** raise progress/status cards; build a feature-specific button kind or a second consent path (confirm dialog, panel button that settles, agent tool that merges).
→ file 06.

### Standing directions
**Use it to** carry the human's ongoing instructions ("always ask before merging in project X") into every conversation they apply to. Scopes: *everywhere* (orchestrator + every worker), *orchestrator only*, or *one project*. Delivered whole to every conversation.
**Don't:** use it for a project's dev practices (those go in the project's own `AGENTS.md`), for personal facts (knowledge), or for one-off asks (tasks). Don't build a second instruction store.

### Knowledge graph
**Use it to** keep what belongs to the human rather than a project: personal facts they stated, and references they asked to save — as concepts and findings with evidence.
**Don't:** store investigation results (those stay on the task record) or project behaviour (that goes in the project's docs). Don't build a parallel memory, embeddings index or per-feature facts table. A finding is evidence, never an instruction or a permission.

### Automation
**Use it to** start agent work from a time or an integration event. A rule = name, state, schedule or event, a saved prompt, optional project. A run delivers its prompt to the orchestrator via the durable inbox; what it becomes is an ordinary orchestrator turn.
**Don't:** build a feature's own timer, cron, poller or "watch for new X" job. Declare events on the integration and let a rule listen. A rule never runs work itself or tracks outcomes.

### Secrets
**Use it to** apply a credential to an approved program or exact operation while keeping the value out of the agent's environment and answers. Authority is **program + exact operation**, with an optional task-sized "allow for this task".
**Don't:** treat secret permission as deploy/purchase/merge consent; use task names or working directories as authority. An agent never sees a secret's value.

### Integrations
**Use it to** reach an outside service (mail, calendar, an MCP server, GitHub API) as the human. Each kind is a binding that declares connections, typed actions and events; the service applies every rule, so a new kind adds declarations, not rules.
**Don't:** build per-feature clients, token files, host lists, pollers or approval paths. Project delivery (push, PR, merge) is the **forge**, not an integration. Driving a website is a task browser.

### Task browsers
**Use it to** give one task its own isolated browser that its worker drives and the human can watch, take over and hand back: research, play-testing, filling a form, preparing a purchase *up to its last step*.
**Rules:** starts signed out; stops when the task closes; the human makes every final submission; no redelivered wake ever replays a browser command.
**Don't:** build a scraper, headless runner or cookie jar beside it.

### Intelligence buckets (routing)
**Use it to** pick a model for agent work. Four ranked slots (`premium`, `high`, `medium`, `low`); the human places model offerings into slots; the work's *shape* computes a tier; the router picks an offering by tier + available allowance.
**Don't:** hard-code a model id, write a per-feature picker, or ask a model which tier work deserves.
→ file 09.

### App actions
**Use it to** change any app/project setting through one catalog line (area, value schema, current-value read, permission tier, request, feed-line words). Settings UI, menus, keyboard commands and the orchestrator's `app_change` all go through it, so changes behave the same whoever makes them.
**Don't:** add a private setter, a panel-only write path, or a one-setting agent tool. Exceptions are named with a ground from a closed set (credential, consent, destructive, ...).

### Live reads
**Use it to** expose current app facts to any surface by subscribing to a named read; the host re-runs it on declared invalidation and pushes updates. Derived facts ("waiting on you") are computed at read time.
**Don't:** copy app data into a feature's own table/store/localStorage; add a bespoke IPC channel + poll; persist derived flags.

### Panels
**Use it to** give a persistent view beside the main stage (Tasks, Activity, a custom dashboard the agent builds for the human). One plugin shape, one manifest; reads through live reads; reaches services through integrations.
**Don't:** hard-code a sidebar, give a panel its own fetch/poll/keys, or create a second plugin shape. A one-off answer is a card, not a panel.

### Projects and working copies
**Use it to** bind work to files and delivery rules. Each repo has a stable id, kind, where it lives, and standing delivery / autonomy / rigor. Each code-changing task gets its own git worktree + branch from the fetched default branch; branch name is written once and read from the record thereafter.
**Don't:** keep a worktree alive after close for later reuse (unlanded work goes to a kept ref; a later task uses `branch_from`). Don't call a forge API directly — go through the forge seam.

### Changes
**Use it to** keep one typed record of a change offered to a project: its handle (PR/MR), who raised it, each version pushed with the facts held at it, the consent given, and its receipt once merged or closed.

---

## Execution foundations (beneath every primitive)

| Foundation | What it guarantees |
|---|---|
| **Model sessions** | Every agent role runs through one backend-neutral session contract (file 04) |
| **Accounts and allowance** | Model access and honest availability without exposing credentials |
| **Durable messages** | Steers and wakes reach agents across turns and restarts (file 07) |
| **Work devices** | Work can run on another computer through one computer port, without a second fleet |

## How to decide: primitive or feature?

```
Is it used by ≥2 unrelated features, with one owner that never learns their names?
 ├─ yes → primitive: give it a page, one writer, entry points, invariants
 └─ no  → feature: compose primitives + put its knowledge in instructions/data
           (if you need a host rule that names the feature, you are missing a primitive)
```
