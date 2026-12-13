# 02 · Design principles

These are the rules that keep the harness coherent as it grows. Each is stated generically, then how Infinitary applies it. They are the most portable part of the design.

---

## 1. Hide the machinery

The human meets one agent and a few settings. Harnesses, transports, routing, sessions and retries are machinery; the UI speaks of providers, accounts and allowances, nothing lower. The fewer concepts exposed, the better. A capability is first *something to ask the agent for*, and becomes a control only where the human's standing choice is the point.

*Test for a change:* does it add a concept, mode or screen the human must learn? Resist it.

## 2. Build the agent's reach, never its verdicts

Models improve every release; code that decides *for* them is frozen at today's model. So the host hard-codes only what is **closed**:

| The host may hard-code | Example |
|---|---|
| A **typed fact** it holds | task status, a link, a stamp the emitter wrote, CI result |
| **Consent** for an effect | merge only after the human's click |
| A **physical limit** of the process | context window, disk, a protocol constraint |

Everything else is a **verdict** (what a person meant, what should happen next, how much is enough). A verdict goes to the agent: give it the fact, the primitive and the evidence, state the goal in its instructions, and *record what it declared*. A number the host made up is a verdict. Code that compensates for a weak model is a **ceiling** — mark it, and remove it when no model needs it.

When a rule breaks on a case, generalize the primitive or the goal; never add the case.

## 3. Put ambiguous judgments in agent instructions

Never write a parser, keyword list or regex that tries to understand natural language. Deterministic code is for closed typed facts. The agent *declares* its judgment through a typed field (e.g. `internal_step: true`, `kind: "fix"`, `skipped_plan_because: "..."`), and the host stores and honours the declaration without re-judging it.

Instructions follow the same rule: say goals and boundaries once, not a list of cases; measure them by replay, never enforce them with a word list.

## 4. A refusal carries what passes

When the host refuses a tool call, the refusal contains everything the next call needs, so **one corrected call passes with no read in between**:

- name each faulty argument by the tool's own parameter name, and *every* fault found, not just the first;
- for a measure, say what came (length, count, type) and what passes (the limit, current value, or expected shape with one example);
- for a reference into a list, name the allowed values (long lists: count + first few + the read that lists the rest);
- type the way out beside it;
- print only what the caller may already read — never a secret.

One translator words every schema refusal; no raw validator output reaches an agent.

## 5. The captain decides, the fleet does the work

Whatever reaches the human (a question, an option, a step) leaves them only what the fleet cannot do: **choose what they want, give consent, sign in / enter a secret, or reach a device**. Everything else is done or checked first. Ask for their part as one click. Every option offered must be one they would seriously consider: it gets something the others do not and gives something up. A cost they should weigh is a yes they give, never work they do.

**Evidence is not consent.** Passing checks, a review or a recommendation authorize nothing.

## 6. Grants are named, never general

A standing yes (autonomy for a project, an action always allowed) is a grant the human makes. It names the action it allows, is never a default, and never widens by itself. Nothing grants "trust in this agent" in general, because that would be trust in whichever model runs there.

## 7. Reuse the primitives you already have

Build a new feature by arranging existing primitives (file 03). A different feature is not a reason for a second store, runner, scheduler or approval path. A feature's special knowledge belongs in instructions or data an existing reader already consumes, so the human can rewrite words to get a variation instead of waiting for a release. When a primitive is truly missing, add one generic enough that later features use it **without the host learning the feature's name**.

Canonical example: a "guided workflow" is *a parent task with child tasks* plus instructions — not a workflow engine, not a step column, not a special card kind.

## 8. One writer per store

Each store (tasks, cards, inbox, settings, knowledge) has exactly one owning service that writes it, and every write commits together with the timeline event that explains it. Everything else reads through that owner or through **live reads** (projections recomputed on invalidation). Never persist a derived flag ("ready", "needs you") beside the facts it derives from.

## 9. One door for every surface

Every surface — the orchestrator, a worker, an automation, a UI panel — reaches an outside service through the same integration with the same connections, rules and approval card. Every setting is changed through one action catalog, whether by the human's control or the agent's `app_change`. No surface brings its own sign-in, key or approval path.

## 10. Shown and recorded

Each result arrives with its evidence: what changed, a before/after picture of each changed view, and the checks that ran. A claim that was not checked says so; a failed read never shows as an empty or passing one. Every task keeps a record — the human's words verbatim, the plan, each report, each card and what was pressed — and only the human's own act deletes it.

## 11. Works in every setup

A feature works in every deployment permutation (where the orchestrator lives, where work runs, where the human answers, what each machine has). A setup stays out only for a **named reason** from a closed list (owns its secrets, only one record, link can fail, older version, nobody there, platform lacks it, human chose it), and the change report lists it.

## 12. Keep the prompt honest and small

- One home per rule: the core prompt says *which move and when*; a tool's description says *how the call works*; a rule the host enforces is said once — as its refusal text.
- Situational passages are **guides read on demand**, not text every request carries.
- Prompts are versioned; every session records hashes of the prompt, tools and served instructions it ran with.

---

## A checklist for any proposed change

Align when it: gives more finished, proven work for the same attention · removes a concept, click or word · makes a decision clearer or a result more visible · keeps the human's data theirs · reaches every surface at once.

Resist when it: adds a concept or mode · puts on the surface what needs no action · asks the human to arrange work by hand · makes a stream the default · decides, starts or spends without a grant · grants trust in general · shows a result without evidence · gives one surface a feature others lack · builds a second way to do what a primitive does.
