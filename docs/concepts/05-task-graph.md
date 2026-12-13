# 05 · The task graph

## A task is a record, never a handle

A task is the durable record of one piece of work: who owns it, what it waits on, what it is part of, how it was handed on and closed. Code reads and writes its facts through the **one writer** (`TaskService`) and never holds a task as a live object that "does work". Every write commits **with the timeline event that explains it**. Settling closes a row; nothing deletes it.

## Fields that matter

| Field | Values / meaning |
|---|---|
| `status` | `open` (not started) · `active` (a worker holds it) · `done` · `dropped` |
| `activity`, `closed_reason` | beside status, e.g. `done/answered`, `done/finished`, `dropped/discarded` |
| `gate` | what an open/active row waits on: `quota-reset`, `at-time`, `captain` |
| `start_policy` | `when-ready` (host starts it once nothing blocks it) or on-request (only an explicit start) |
| `specification` | immutable revisions of goal, the human's verbatim words, constraints |
| `shape` | typed work facts: `kind`, `internal_step`, `skipped_plan_because`, `result_schema`, `branch_from`, `merge_from`, `side_effect`, `override_model_id`, requested intelligence… |
| `parent_id` | containment (one per task; a child inherits project + repo; cycles refused) |
| links | `blocks`, `related`, `discovered-from`, `replaced-by`, `retry-of` |
| `basis` | the task whose answer this one builds on (derived "holds?" at every read, never stored) |
| timeline | every change as an event; reports, card offers and clicks, steers |

## Relations — and the only one that holds a start

| Relation | Means | Affects readiness? |
|---|---|---|
| `parent` | containment | no (but a parent closes only when every child is closed) |
| `blocks` | target is not ready until source is `done` | **yes** — the only one |
| `related` | informational | no |
| `discovered-from` | provenance of a follow-up found during work | no |
| `replaced-by` | work moved to another task; closing through it reads "done, carried on by…" | no |
| `basis` | builds on that task's answer | no (it's data, not a wait) |
| `branch_from` | working copy starts at that task's last commit | no — the only relation that moves **code** |
| `result_schema` | the report's `result` must be a JSON object matching it; delivered to the orchestrator and to any task whose basis names it | no |

A dropped blocker never clears readiness; it becomes a **dead wait** the orchestrator must resolve.

## The ready query is the dispatcher

```
ready = status = open
     AND no gate
     AND start_policy = when-ready
     AND every `blocks` source is done
```

It runs on a shared tick, after any close, after any graph change, on quota refresh and at boot. There is **no second queue, timer or scheduler** — gates and `start_policy` already decide when a task starts. Delayed work = an `at-time` gate or an automation rule.

## Gates are witnesses

- Every card with actions places the `captain` gate on its task; a choice or explicit ending releases it. Putting the card away keeps it.
- An `at-time` gate is a timed wait written by a worker's `check_back` or the orchestrator's `hold`, cleared when any turn starts.
- On active rows, one writer owns the `captain` gate.

## Close rules (soft holds the human can override)

- A parent closes only when every child is closed.
- A task does not close while a blocker is still live work.
- An answer task closes `done/answered` on the human's choice on its card (unless the card is marked `continues`), or through `settle_task` when it was declared an internal step and something builds on it.
- An **operation** (a named effect, not code or an answer) closes `done/finished` with the orchestrator's explicit evidence.
- Host closes (a failed turn, a cancel) are unguarded so the record can always record what happened.

## Multi-step work without a workflow engine ("sequences")

The captain's rule: *"avoid special-casing this concept… it should look just like a regular parent task with some child tasks. All the special knowledge should exist in natural language instructions."*

```
Parent: "Add CSV export to reports"           (on request — no worker ever starts on it)
 ├─ 1 plan       (spawned now, read-only, ends with a plan card for the human)
 ├─ 2 implement  (filed on request, basis = 1, starts when the human picks the plan)
 │    └─ review  (child of 2 at Careful rigor; a different-provider model)
 └─ 3 implement piece B  (blocked_by = [2] only if it really needs 2)
```

How it runs:

1. One-step asks are **one spawn, no parent**.
2. Multi-step asks: `create_task` the parent (on request); `spawn_crewmate` the step that runs now with `parent`; `create_task` the next step on request with `parent` + `basis`.
3. Each step is one **kind**: `plan`, `retrieval`, `research`, `reproduce`, `implement`, `fix` (plus `review`, `chore`, operation). The kind decides the routed tier and which runbook sections the worker is served.
4. **Validation is not a step** — it lives inside implement/fix at the project's rigor.
5. Every hand-off is a decision the orchestrator makes on a wake it already receives. Nothing in the host advances a sequence; the words "sequence" and "step" never reach the host or the UI.
6. Steps with no dependency run in parallel; a step that builds on another names it as `basis`.
7. Skip the plan only when: one nameable place changes, no rule/state/meaning changes, and the outcome can be checked by looking. The orchestrator declares `skipped_plan_because`; the host stores and shows it without judging it.
8. Plan first for: a symptom with no reproduction, a wording/look choice, trust, what a click or setting means, motion, several screens. *In doubt, plan.*

The per-step instructions live in a runbook guide (see file 10). The orchestrator copies a step's line **verbatim** into that step's `constraints`, so the worker sees it under the human's words.

### Internal step vs. answer the human asked for

- A step the orchestrator added itself is an **internal step** (`internal_step: true`): its report is its answer *to the orchestrator*; once the next step has started, it's closed as answered.
- An answer the human asked for ("show me the repro first") is never internal: it shows as a card, the human closes it, the next step starts on their choice.
- Automation-origin work with none of the human's words defaults to internal; the orchestrator can override.

## Programs: when a script should decide the steps

A worker calls `start_program({ script, args?, bound })` with plain JavaScript. The script's two globals are:

- `task(prompt, { label, schema, from, after, intelligence, model })` → files one child part; resolves to its checked result (if `schema`), its report text (if not), or `null` if dropped.
- `ask(prompt, schema)` → one tool-less typed model read; JSON checked against the schema, retried once with the reason, else `null`.

```js
// "Migrate every module off the old logger"
const files = await ask("List modules that still import the old logger",
  { type: "object", properties: { files: { type: "array", items: { type: "string" } } } });
const results = await Promise.all(files.files.map(f =>
  task(`Migrate ${f} to the new logger`, {
    label: f, intelligence: "medium",
    schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } })));
return results.filter(r => !r || !r.ok);
```

Each `task()` becomes an ordinary child task (own worker, own worktree); `from` names parts whose code this one continues, `after` names parts it waits for. The **bound** (max `task()` calls) is the human's consent: the worker proposes it, asks on a card when it's large, and a call past it is held (`program-bound` soft hold). Shapes served to workers as a skill: workflow, loop, audit (parallel finders → per-finding verifiers), deep research (parallel researchers → one writer after them), migration, gather. Levels in those shapes are recommendations the worker writes into each call, never rules the host applies by name.

## Where tasks come from

- Every human ask lands in a task (**task capture**), including quick questions — so the record shows the ask verbatim and what came back.
- A worker files follow-ups (`file_followup`, `discovered-from`), which wait on request until the orchestrator judges them; a *next-move check* makes sure nothing begun is left unseen.
- Automation runs deliver a prompt; the orchestrator's turn decides whether it becomes a task.

## Retention

Nothing prunes a session or a task automatically. Timelines are compacted (folding old events) but the record and the human's words stay until the human deletes them. Export and import keep revision order.
