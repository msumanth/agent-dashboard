# 12 · Applying it to your project

A blueprint for building an Infinitary-style harness in another product — a coding assistant, an operations agent, or a domain app. Start small; every piece below composes on the first three.

## Build order

| Phase | Build | You can now… |
|---|---|---|
| **0** | Session contract (`SessionSpec` → `SessionFactory` → `ModelSession`) over one backend (e.g. Claude Agent SDK) with normalized events | open any role on one seam |
| **1** | **Task record** (one writer, timeline) + **durable inbox** (lane per recipient) + **card channel** (`emit_card`, decision/note, host-drawn actions) | record work, deliver wakes, ask the human |
| **2** | Orchestrator seat: typed tools only (`emit_card`, `spawn_worker`, `steer_worker`, `tasks`, `worker_status`, `create_task`, `update_task`, `settle_task`), structured brief, compact context | turn messages into the four moves |
| **3** | Worker preset: isolated working copy (git worktree / sandbox / scratch tenant), project instructions read first, `report` with typed fields, `file_followup` | delegate real work |
| **4** | Whose-turn rule as an ordered table + idle ladder on a tick | run many workers without babysitting |
| **5** | Effects + consent: `settle` (merge/apply/discard), holds registry, evidence contract | ship results safely |
| **6** | Ready query + gates + links (`blocks`, `basis`, `discovered-from`) | multi-step work without an engine |
| **7** | Runbooks + guides + standing directions + knowledge | change behaviour with words, not releases |
| **8** | Routing (buckets + computed tier) + decision questions | right model per task, cheap typed judgments |
| **9** | Action gate, integrations (one door), automation rules, live reads, panels | reach the outside world safely |
| **10** | Replay harness, contract stamps, limits ledger | change prompts with evidence |

Resist adding phase-9 features before phase 4 works: the whose-turn rule is what makes the rest calm.

## Minimal data model (SQLite)

```sql
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT REFERENCES tasks(id),
  title TEXT NOT NULL CHECK (length(title) <= 64),
  status TEXT NOT NULL CHECK (status IN ('open','active','done','dropped')),
  activity TEXT, closed_reason TEXT,
  gate TEXT,                         -- 'captain' | 'at-time:<iso>' | 'quota-reset' | NULL
  start_policy TEXT NOT NULL DEFAULT 'on-request',  -- 'when-ready' | 'on-request'
  idle_since TEXT, recovery_rung INTEGER DEFAULT 0, recovery_count INTEGER DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE task_specifications (    -- immutable revisions
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, goal TEXT, user_words TEXT,
  constraints_json TEXT, shape_json TEXT, created_at TEXT
);
CREATE TABLE task_links (src TEXT, dst TEXT, kind TEXT CHECK (kind IN
  ('blocks','related','discovered-from','replaced-by','retry-of')), PRIMARY KEY (src,dst,kind));
CREATE TABLE task_references (task_id TEXT, kind TEXT CHECK (kind IN ('basis','branch-source')), target TEXT);
CREATE TABLE task_events (            -- the timeline: every write commits with one
  seq INTEGER PRIMARY KEY, task_id TEXT, at TEXT, actor TEXT, type TEXT, payload_json TEXT
);
CREATE TABLE task_sessions (task_id TEXT, backend TEXT, resume_json TEXT, record_path TEXT, contract_json TEXT);

CREATE TABLE cards (
  id TEXT PRIMARY KEY, task_id TEXT, author TEXT, title TEXT, body_html TEXT,
  actions_json TEXT, status TEXT CHECK (status IN ('open','closed')), awaiting TEXT, revision INTEGER
);
CREATE TABLE card_revisions (card_id TEXT, revision INTEGER, body_html TEXT, actions_json TEXT, at TEXT);
CREATE TABLE card_messages (card_id TEXT, at TEXT, writer TEXT, text TEXT, answers_message TEXT);
CREATE TABLE card_observations (card_id TEXT, at TEXT, kind TEXT, payload_json TEXT);  -- offers, clicks, sightings

CREATE TABLE inbox (
  id TEXT PRIMARY KEY, lane TEXT NOT NULL,      -- 'orchestrator' | 'task:<id>' | 'service:<name>'
  kind TEXT, body TEXT, enqueued_at TEXT, delivered_order TEXT, acked_at TEXT
);
CREATE TABLE routing_decisions (task_id TEXT, at TEXT, rule TEXT, tier TEXT, served TEXT, kind_source TEXT, reasons_json TEXT);
CREATE TABLE directions (id TEXT PRIMARY KEY, scope TEXT, project_id TEXT, text TEXT, from_words TEXT, retired_at TEXT);
CREATE TABLE knowledge (id TEXT PRIMARY KEY, concept TEXT, finding TEXT, evidence_json TEXT, saved_at TEXT);
CREATE TABLE automation_rules (id TEXT PRIMARY KEY, name TEXT, state TEXT, schedule TEXT, event TEXT, prompt TEXT, project_id TEXT);
```

Rule of thumb: **derived flags** (ready, waiting-on-you, blocked) are *never* columns — compute them in reads.

## Tool lists to start with

**Orchestrator (no built-ins):**
`emit_card`, `close_card`, `spawn_worker`, `steer_worker`, `interrupt_worker`, `worker_status`, `create_task`, `update_task`, `link_tasks`, `tasks`, `settle_task`, `schedule_prompt`, `cancel_schedule`, `app_state` (named reads + guides), `app_change`, `knowledge`, `record_knowledge`.

**Worker (plus its sandboxed built-ins):**
`emit_card`, `reply`, `report` (`text`, `summary`, `finished`, `needs_orchestrator`, `waiting_on_human`, `check_back`, `stop`, `result`, `files`), `file_followup`, `note_progress`, `start_program`, read-only `tasks`.

## Prompt skeletons

**Orchestrator core (byte-stable):**
```
You are the first mate: the one agent the captain talks to. You cannot read files or run
commands; reading is a crewmate's job. For every captain message choose one move:
answer (note, or a decision whose default is the next step), ask (one decision card),
steer a running crewmate, or spawn (structured intent; the captain's words verbatim).
The captain decides; the fleet works. [FLEET_WORK block]
Cards: [CARD_AUTHORING] · Replies: [CARD_REPLY] · What a choice authorizes: [HANDOFF]
Guides — read the one named before its moment: <guide index>
End each turn with one short plain sentence saying what took effect.
```

**Worker core:**
```
You are a crewmate on one task, in your own working copy; nothing outside it is your concern.
Read the project's AGENTS.md and skills first and follow its gate.
Before the first edit, confirm you can deliver and prove the work with calls that change nothing.
Build only what the captain's words authorize; if the goal's premise is wrong, ask on a card.
Show the captain decisions and results on your own cards; progress goes in note_progress.
Report under Intent · What changed · Verified · Risk · Not done. [care section by rigor]
```

## Worked example: a radiology operations harness

How the same primitives map onto a non-coding domain (e.g. RIS/EMR operations). Nothing below needs a new primitive.

| Infinitary concept | Radiology-ops equivalent |
|---|---|
| Captain | Operations lead / practice administrator |
| Project | One client site / facility, with its delivery rules (who approves, which systems) |
| Working copy | A per-task **sandbox**: scratch schema or staging tenant, never production |
| Change + merge card | A proposed config change, worklist rule, or data correction; "Apply" is the settle effect |
| Forge | The RIS/EMR admin API or HL7/FHIR interface (one seam, one sign-in) |
| Integrations | Mail, calendar, PACS/RIS APIs, ticketing — declared actions + events |
| Automation | "Every morning, check overnight unsigned reports"; "on new ticket, triage" |
| Task kinds | `retrieval` (look up an order's status), `research` (why TAT rose), `reproduce` (an interface error), `implement` (a routing rule), `operation` (re-send a batch) |
| Evidence contract | Before/after worklist screenshots, query results, interface ACKs |
| Holds | `phi-export` (soft, consent), `prod-write` (soft, consent), `interface-down` (fixed, outside fact) |
| Task browser | Driving a vendor portal up to — never past — the final submit |
| Standing directions | "Never contact a referring physician directly"; "site X needs dual approval" |
| Runbooks | "Onboarding a new site", "Historic data migration", "HL7 interface triage" (per-kind crew sections) |
| Decision questions | Classify a ticket's kind; does this request fit an approved job? |
| Secrets | Interface credentials used by approved operations; agents never see them |

Extra care for regulated data: add a **PHI-aware data-reader shape** (like Infinitary's unsafe-data-reader fence) whose writes always wait for a click; keep egress an explicit list; keep the record durable and exportable for audit.

## Anti-patterns to avoid (each one Infinitary explicitly rejected)

- A chat stream as the main UI.
- A workflow engine / step runner / stage columns.
- A regex or keyword list that interprets what the human meant.
- A second store "just for this feature" (memory table, settings file, cache of app data).
- A feature-specific card kind or button kind.
- An agent tool that merges/applies/spends directly.
- Hard-coded model ids or a per-feature model picker.
- Progress cards; cheerful status; token/cost counters on the main surface.
- A summarizer model reading worker reports to decide routing.
- Made-up numeric limits without a ledger entry and a way out.
