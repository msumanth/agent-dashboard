# 04 · Sessions and the orchestrator

## One session contract for every role

Every model conversation the app opens — the orchestrator's seat, each worker, each decision question — is the **same backend-neutral `ModelSession`**, opened by a `SessionFactory` from a `SessionSpec`. Backends (Pi, Claude Code client, Antigravity) are implementations, each behind its own fence. **A factory never sees a role name.**

```
            ┌──────────────── role presets (small pure functions) ───────────────┐
            │ seatSessionSpec()      crewmateSessionSpec()    questionSessionSpec() │
            └──────────────┬─────────────────┬────────────────────┬────────────────┘
                           ▼                 ▼                    ▼
                      SessionSpec  ──►  SessionBinder (account → binding)
                                             │
                     SessionFactories { pi, claude, antigravity }
                                             │
                                        ModelSession
```

**Roles are presets, not modes.** What a role owns stays with its owner (the seat's account and pause ladder; the worker's routing and worktree; the question's model walk). What is shared is neutral: account binding, admission, runaway time bounds on one clock, and one tool spec.

### The essential `ModelSession` surface (simplified)

```ts
type ModelSession = {
  sessionId: string;
  resume(): SessionResume | undefined;          // what the owner persists to reattach
  recordPath(): string | undefined;             // app-owned transcript
  modelRef(): { provider: string; id: string } | undefined;
  isStreaming(): boolean;
  subscribe(listener: (e: SessionEvent) => void): () => void;  // normalized events only
  prompt(text: string, images?: Image[], order?: string): Promise<void>;
  steer(text: string, images?: Image[], order?: string): Promise<void>; // into running turn
  takeUndeliveredSteers(): string[];            // steers no turn took in
  setThinkingLevel(level: "low" | "medium" | "high" | "xhigh" | "max"): void;
  serveInstructions(i: ServedInstructions): void; // swapped at next idle boundary, never mid-turn
  abort(failure?: string): Promise<void>;
  safeStop?(opts): Promise<"stopped" | "withdrawn">; // finish running tool, then stop (for updates)
};
```

Key ideas worth copying:

- **Normalized events.** Each backend translates its raw events to the app's own union (`turn_closed`, `request_started`, `model_served`, tool events…) *inside its fence*. Nothing above the seam reads a vendor's event shape. Raw events never cross IPC.
- **`order` ids make delivery idempotent.** A prompt carries the durable id of the inbox rows it delivers, so a session on another machine starts it once however often it is asked.
- **Instructions change only at idle boundaries.** Swapping served instructions mid-turn is never allowed.
- **One behavioural test suite** runs every role's cases with identical assertions against each backend (real, scripted, and boxed-against-a-stub).

## The orchestrator ("first mate")

### Jail: typed tools only

The seat is opened with **no built-in tools** (`builtins: "none"`): no bash, no read, no grep, no ls. Every capability is an app-owned typed tool from one tool spec:

| Group | Tools |
|---|---|
| Cards | `emit_card`, `close_card` |
| Crew | `spawn_crewmate`, `steer_crewmate`, `interrupt_crewmate`, `settle_task`, `move_task`, `crew_status` |
| Task graph | `create_task`, `update_task`, `link_tasks`, `tasks`, `open_work` |
| Scheduling | `schedule_prompt`, `cancel_schedule` |
| Lookup | `locate_project`, `read_more`, `app_state` (incl. named reads and on-demand guides) |
| App | `app_change`, `personalize`, `install_plugin` |
| Memory | `knowledge`, `record_knowledge` |
| Outside world | `integrations`, `use_integration`, `ask_secret` |
| Self-supervision | `supervision_log`, `flag_missed_escalation`, `flag_duplicate`, `correction_case` |

**Reading is a worker's job.** This is the single most important structural decision: it forces delegation, keeps the orchestrator's context clean, and means the orchestrator can never accidentally mutate a project.

### One tool spec, many runtimes

Each tool is defined once (name, label, description, JSON-Schema parameters, `run`) in a runtime-neutral module, bound to the host, then *generated* per backend (`piToolOf`, `claudeToolsOf`). A new tool is one entry both runtimes pick up. Rules for tool text:

- A rule a model must see goes in the **tool description or a top-level parameter's description**, never a nested one (some clients drop nested descriptions; some truncate descriptions at ~2 KB — test for it).
- A fixed choice is one string with an enum, not a union of literals.
- Validation constraints the model doesn't act on (max length, closed-object flags) stay out of the schema; the tool's parser refuses and the refusal names the limit.

### The structured brief

`spawn_crewmate` takes a **structured intent**, not free prose:

```jsonc
{
  "goal": "…",
  "user_words": "the captain's words, verbatim",   // omitted when the orchestrator started it on its own
  "constraints": [{ "kind": "free", "text": "…" }, { "kind": "tests-required" }],
  "delivery_note": "…",
  "shape": { "kind": "fix", "internal_step": false, "result_schema": {…}, "branch_from": "T-123" },
  "start_after": ["T-120"],
  "parent": "T-100",
  "repo_id": "…"
}
```

The **host renders a fixed brief template** from it. The human's verbatim words go *before* the goal, and the brief says they outrank everything below. If there are no human words for this task, the brief says so plainly rather than borrowing another task's words. The brief also says when the task was filed, in the human's time zone.

### Context discipline

The orchestrator's context is a **compact index**, not a replay of everything:

- The first context of a conversation is **complete** (every section: repos, crew rows, backlog count, open cards, open asks, schedules, directions, quota one-liner, models by bucket…). Every later context carries **only changed rows** (`changed` / `removed`).
- What the model "holds" moves only when the backend reports the input was **read** — an unread steer re-sends its changes next time.
- A compaction, restart or new session resets the view → next context is complete again.
- Rows carry the time a fact runs *from*, never an elapsed time, so they don't change with the clock.
- Details are **queried**, not pushed: `crew_status`, `tasks`, `open_work`, `app_state` reads.

### Prompt structure

```
[byte-stable core prompt]  + [card authoring rules] + [card reply rules] + [hand-off/consent rules]
   └─ never interpolated → provider prefix cache holds it
[appended section]: guide index (one line per enabled runbook: name + when to read it)
[per turn]: context block (complete or changes) + the message / wakes
```

Thinking effort: medium for human turns, low for draining inbox wakes. Each turn ends with one ~40-char plain sentence of what took effect (not the answer — the answer is the card).

## Workers ("crewmates")

- Multi-turn sessions opened from the worker preset on the same factories, **only when the orchestrator commissions work**.
- Full coding toolset (`builtins: "coding"`), `cwd` = the task's git worktree. Isolation is **social + git**, not a filesystem jail: the prompt says "nothing outside the worktree is your concern" (a deliberate choice not to over-rigidify workers).
- The worker reads the **project's own `AGENTS.md` / `CLAUDE.md` and skills first** — never the user's global config unless an opt-in switch says so.
- Worker tools: `emit_card`, `reply(card_id, text)`, `report` (typed fields such as `needs_firstmate`, `finished`, `check_back`, `stop`), `file_followup`, `note_progress`, `start_program`, `revise_required_action`, read-only `tasks`, plus app CLI commands in its shell.
- A completed turn leaves the task **idle and steerable**. Done on the task card decommissions it.
- Before the first edit, a worker **confirms it can deliver and prove its work** with the cheapest no-change calls (`git push --dry-run`, the test runner's `--version`), and surfaces gaps only someone else can close *before* building.

## Decision questions

A one-shot session (`questionSessionSpec`): a byte-stable instruction + one user message, parse one word back. Walks the routable pool low-first, never premium. Or a native typed-decision API if the human enabled one. Usage is recorded under the caller's task.

## Provenance on every session

Each session records a **contract stamp**: contract version, `prompt_sha`, `tools_sha` (name + description + schema of every tool), `instructions_sha` (the served appended text). Any change to tool wording therefore shows up in the record, and a replay harness can compare behaviour across prompt revisions.
