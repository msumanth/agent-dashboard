# 10 · Instructions, runbooks and memory

Because judgment lives in instructions (principle 3), **how instructions are layered, served and versioned** is core architecture, not prompt-writing trivia.

## Layers of instruction (who reads what)

| Layer | Owner | Read by | Changes when |
|---|---|---|---|
| **Core prompt** (persona + moves + consent) | App, versioned "contract revisions" | Orchestrator / worker | A contract revision ships |
| **Shared instruction blocks** (`FLEET_WORK`, card authoring, card reply, hand-off) | App, one constant each | Both personas, each **exactly once** | Contract revision |
| **Guides** (situational passages) | App or runbooks | Orchestrator, **on demand** via `app_state` read `firstmate.guide` | Runbook switch / edit |
| **Runbook crew sections** | Runbooks | Workers whose task facts match the selectors | Runbook switch / edit |
| **Project instructions** (`AGENTS.md`/`CLAUDE.md` + project skills) | The project repo | Every worker in that project, *read first* | A commit to the project |
| **Standing directions** | The human (via orchestrator) | Everywhere / orchestrator-only / one project | The human says so |
| **Personal knowledge** | The human | Searched when needed | The human states / saves |
| **The brief** | Host-rendered from the spawn's structured intent | That one worker | Per task |

## Byte-stable core + appended index

```
FIRSTMATE_PROMPT_CORE        ← never interpolated → provider prefix cache stays warm
+ FIRSTMATE_CARD_AUTHORING
+ CARD_REPLY
+ FIRSTMATE_HANDOFF
───────────────────────────
appended section: guide index — one line per enabled runbook:  <id> <name>: read when <firstmateWhen>
```

- The appended section changes only at **idle boundaries**; a file watcher stats the runbook source before each prompt and re-serves only if size/mtime moved.
- An unreadable or oversized file serves the built-in text plus one feed line.
- Sessions stamp `prompt_sha`, `tools_sha`, `instructions_sha` — the human's own edits never move the trainable contract's hash.

## Guides read when their moment comes

A passage only some turns need is a **guide**, read whole by name when its moment comes, never carried by every request. The core keeps one line per guide naming it and its moment ("`plans` — before you file or start authorized work"; "`escalation` — when a result is rejected"). After a conversation summary drops it, the prompt says to read it again.

This keeps the fixed context inside an explicit **budget** derived from a floor (e.g. 65,536-token window − reserve − promised conversation room). A test measures it.

### Rules for a fixed-context budget

- **One home per rule.** Core = which move and when. Tool description = how the call works. A host-enforced rule = its refusal text only.
- A rule a wake carries leaves the core.
- A sentence kept to compensate for today's model stays — **marked as a ceiling**.

## Runbooks

A **runbook** is a folder of guidance — not a program and not a skill:

```
runbooks/<id>/
  runbook.json          # manifest
  guide.md              # optional orchestrator section (a guide)
  <section>.md          # crew sections, each with selectors
  skills/<name>/SKILL.md  # Agent Skills format, read on demand
  panels/<name>/        # optional UI panels
```

The real "Rigor levels" manifest (`resources/runbooks/care/runbook.json`):

```json
{
  "id": "care",
  "name": "Rigor levels",
  "description": "What each rigor level asks of a change: Quick, Default and Careful.",
  "firstmate": "guide.md",
  "firstmateWhen": "before you start, review or steer work by its rigor (Quick, Default or Careful), and on a Careful builder's or reviewer's report or handoff.",
  "crew": [
    { "file": "quick.json",   "when": { "care": ["quick"] } },
    { "file": "default.json", "when": { "care": ["standard", "reviewed"] } },
    { "file": "careful.json", "when": { "care": ["reviewed"] } },
    { "file": "review.md",    "when": { "kind": ["review"] } }
  ],
  "skills": "skills"
}
```

Optional manifest keys seen elsewhere: `startsOff` (ships off), `panels` (folders shown as panels), a projects list (restrict crew reach by project id), a replacement (turn another runbook off when this one is on).

**Crew selectors** match only typed facts: kind, project/personal, delivery, care, backend, project id, side-effect, unsafe-data-reader. Omitted = unrestricted; empty = matches nothing. A runbook with several crew sections serves each matching one in order — so one runbook says one thing at Quick and another at Careful.

**Skill precedence** on a name clash: project skills › opted-in personal skills › runbook skills.

**Built-ins** in Infinitary (each a switch): Common workflows (sequences), Delivery judgment, Testing rules, Rigor levels, Commit and PR naming, Programs, Casual projects, Lessons, Batched pull requests, Pull request comments, Outside work items, Heartbeat, Computer cleanup, Moving secrets in, Feedback, Advanced architecture, Formal verification.

**Customization** is conversational: "Make it yours" copies a built-in to the personal folder; the human asks the orchestrator to change it. A replacement can turn the built-in off in the same save. An org policy can lock a runbook on or off.

**Why runbooks matter:** the app has *no modes*. People doing different work start with different runbooks on, and runbooks shape the rest of the experience — a variation is a sentence, not a release.

## Standing directions vs knowledge vs project docs

| Kind of thing | Goes in | Example |
|---|---|---|
| How the human wants the fleet to run, ongoing | **Standing direction** (scope: everywhere / orchestrator / project) | "Never merge on Fridays"; "review my changes with model X" |
| A fact about the human, or a source they asked to save | **Knowledge graph** (concept + finding + evidence) | "I'm in Chicago time"; "save this article on HL7 FHIR" |
| How a project's code, tests, style work | **The project's `AGENTS.md`** (a worker commits it) | "run `pnpm check:changed` before push" |
| What an investigation found | **The task record** | the repro steps, the measured latency |
| What one automation rule's runs learned | **That rule's notes** | "last run, the API paginated at 100" |

Directions are delivered **whole** to every conversation they apply to (when any changes, all go again under their authority line). Knowledge is **searched** when a message needs it; the context only says how much is saved. A finding is evidence, never an instruction or a permission.

## Versioned contract

- Each prompt revision is one file in `contract-revisions/`; the version counts them.
- Recorded orchestrator sessions can be **replayed** against a new contract with a fake session factory; interaction metrics (moves, cards, wakes, routing) are compared against a baseline as a gate before merging prompt changes.
- Corpus export and extractors turn records into evaluation datasets (dispatch decisions, supervision turns, missed escalations, duplicates).

## The project's own agent memory (AGENTS.md discipline)

Infinitary keeps its own `AGENTS.md` deliberately small (a check refuses > 1,500 words). A line belongs only if it is: a principle, a pointer to ground truth, or a rule that costs something real *before* any check would catch the mistake. How a feature behaves belongs in its code and its docs page. Say each thing once; replace a line before adding one. See `templates/AGENTS.template.md`.
