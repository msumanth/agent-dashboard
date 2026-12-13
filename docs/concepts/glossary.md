# Glossary

| Term | Meaning |
|---|---|
| **Captain** | The one human the harness serves |
| **First mate** | The single persistent orchestrator agent; typed tools only, no file access |
| **Crewmate** | A worker agent on one task in its own working copy |
| **Seat** | The first mate's session slot (its binding to an account/backend and resume pointer) |
| **Preset** | A small function that fills a `SessionSpec` for a role (seat, crewmate, question) |
| **Session factory** | Opens a `ModelSession` from a spec for one backend; never sees role names |
| **Move** | One of the orchestrator's four per-message choices: answer, ask, steer, spawn |
| **Brief** | The host-rendered instructions a worker starts from, built from the structured intent |
| **Intent** | Spawn payload: goal, the human's verbatim words, constraints, delivery note, shape |
| **Shape** | Typed work facts on a task (kind, basis, internal_step, result_schema, branch_from…) |
| **Kind** | plan · retrieval · research · reproduce (answers) / implement · fix · chore (changes) / review / operation |
| **Internal step** | A step the orchestrator added itself; its report is its answer to the orchestrator |
| **Basis** | The task whose answer this task builds on |
| **Gate** | What an open task waits on: `captain`, `at-time`, `quota-reset` |
| **Ready query** | The dispatch list: open, ungated, when-ready, all blockers done |
| **Card** | The single human-facing channel; decision (with actions), note (without), attention (host) |
| **Effect** | What the host does on a card click (`settle merge/discard`, `open`, host-only ops) |
| **Settle** | Merge/apply or discard a task's work through the project's delivery posture |
| **Thread** | The conversation under a card between the human and its author |
| **Feed / Activity** | Quiet FYI lines: progress, retries, waits — never cards |
| **Inbox lane** | Durable per-recipient queue for steers and wakes |
| **Wake** | An inbox message that starts an orchestrator turn |
| **Steer** | Text injected into a running or idle agent's next turn |
| **Whose-turn rule** | Ordered typed table that decides who must act after a report |
| **Idle ladder** | Per-task recovery: nudge → wake → one stall card, keyed on absence of a witness |
| **Witness** | A typed fact showing something is moving or someone owes a move |
| **Care / rigor** | Quick · Default · Careful — typed facts selecting guidance |
| **Evidence contract** | Intent · What changed · Verified · Risk · Not done |
| **Hold** | A registered reason the host refuses an action; `soft` (human's words pass) or `fixed` |
| **Override** | The human's recorded words passing a soft hold |
| **Action gate** | The single decision function for every worker tool call |
| **Runbook** | Folder of guidance: an orchestrator guide, crew sections with selectors, skills, panels |
| **Guide** | A situational instruction passage read on demand by name |
| **Standing direction** | The human's ongoing instruction, scoped everywhere / orchestrator / project |
| **Knowledge** | Facts the human stated and sources they asked to save, with evidence |
| **Program** | A task whose steps a worker-written script decides via `task()` and `ask()` |
| **Bound** | The max number of `task()` calls a program may make; the human's consent |
| **Decision question** | A one-shot bounded model judgment returning a closed typed value |
| **Intelligence bucket** | premium / high / medium / low slots holding model offerings |
| **Offering** | One model as served by one provider |
| **Escalation** | Human-opened retry on a stronger model rung |
| **Forge** | The seam to where a project lives (GitHub, GitLab, plain git) |
| **Integration** | Declared connection to an outside service; one door for every surface |
| **Live read** | Named read-only projection pushed to subscribers on invalidation |
| **Panel** | Persistent view beside the stage, one plugin shape |
| **Home** | The computer where the orchestrator and the record live |
| **Contract stamp** | Version + hashes of prompt, tools and served instructions recorded per session |
| **Replay gate** | Re-running recorded sessions against a new contract to compare behaviour |
| **Ceiling** | Code that compensates for today's model; marked for removal |
