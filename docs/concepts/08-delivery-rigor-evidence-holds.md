# 08 · Delivery rigor, evidence, the action gate and holds

## Three care levels — typed facts, executed by instructions

| UI name | Stored | What its guidance asks | Default when |
|---|---|---|---|
| **Quick** | `quick` | green checks; nothing more required | only when asked |
| **Default** | `standard` | pre-PR procedure, evidence-first validation, the evidence contract, test-quality rule | every project's standing value |
| **Careful** | `reviewed` | Default + an independent review of committed code, then live proof read by a reviewer, all *before* push / PR / merge card | only when asked, or project set to it |

The host knows the three names only as **typed facts**: it selects which runbook section each worker is served, shows the level, and holds (almost) nothing by it. *How* to execute each level lives in the **Rigor levels runbook**, which a human can read and change. Rigor derives from the human's words and the repo's configured value — never from the model tier.

## Instruction first

Every worker's session receives the working copy's own `AGENTS.md` (else `CLAUDE.md`) and its skills (`.claude/skills`, `.agents/skills`). The worker prompt says: read the project's instructions before anything else and follow the project's gate. Machine-wide personal config is **not** read unless an opt-in switch says so.

## Before the first edit: confirm you can deliver

Every worker names what delivery and evidence will take (push, open PR, read checks, a test runner, a device, an account) and confirms each with the cheapest call that changes nothing. Gaps only someone else can close (a sign-in) surface **before** the build, in the report — not after the work is done.

## When the goal's premise is untrue

The human's words define the authorized change, not a mistaken premise. The worker builds only what the words ask for and, before any extra work the goal would require, asks on a card naming the mismatch.

## The default rule on tests ("six words")

A test meets: **intent · fixture · failure · layer · owner · gate**.

- Write a test only for a stated intent (the ask, a standing ruling, a bug being fixed).
- Three tests that cannot fail: one whose expected value the code under test computes; one asserting what a stub was set to return; one with no assertion.
- A failure is a bug report first. An intermittent failure is fixed at its owner — no retry, no sleep.
- Before the merge card: run each test the change adds/edits **against code it should reject**, see it fail, restore. Then run those tests 10× in a row with no retries.
- Deleting or weakening a test that existed before the change needs the human's approval.

## The evidence contract (worker report)

| Heading | Holds |
|---|---|
| **Intent** | what the human asked for, 1–2 sentences, against the self-brief |
| **What changed** | the change at the level a reviewer reads first |
| **Verified** | exact commands/tests run + product-level artifacts per user-visible behaviour: pictures before/after (demo recording for behaviour), kept in the task's evidence folder, never committed |
| **Risk** | low / medium / high + one sentence naming *the single fact that makes it safe* and how far it was proven (pointed at, reasoned, ran) |
| **Not done** | what the words asked for that's left out, and why; each setup left out, with its reason |

The merge card is not a third copy; it uses **Why · What changed · Before · After**, and the host appends CI, review, PR link, rigor.

## The review

- An independent read of a change at a specific version, commissioned on request at any care; ordered **before the PR** at Careful so fix rounds are local commits, not CI cycles.
- The reviewer is **another worker** (a child task of the builder), preferably on **a different provider's model** at the same level, so a second model family reads the change.
- Findings carry a verdict; info-only findings derive a pass; declined findings converge through a review history written into each later hand-off.
- Every hand-off is preceded by a **stop check**: the project's instructions, a check that asks for a person, and the human's words come first; if one says pause, the worker reports `stop` and the change waits.

## The action gate (every worker tool call)

One function decides every call from typed facts, on every backend:

1. An **administrator's typed rule** refuses → refused, whatever any yes says.
2. A **hook** (org's, then the person's own Claude-Code-style hooks) stops it, or holds it for the human's yes on this exact call.
3. A **read**, an **edit inside the working copy** (all paths resolve inside, outside `.git`), or one of the **app's own CLI tools** (single bare command, no operators) → runs.
4. The **mode** decides: *Full access* runs · *Automatic review* asks a reviewer model · *Ask first* stops unless the human's yes covers this exact call, once.

A call the gate cannot decide (no gate, failed ask, unparsable answer) **does not run**. The order is tested over every combination of its facts.

## Holds — one registry, two levels

Every hold the app places on work is one entry in a registry (`HOLDS`), each with a level:

- **fixed** — rests on a physical limit or a fact outside the app; no one's words pass it.
- **soft** — rests on a recorded fact, the human's consent, or a number the app made up; the human's words (a recorded *override*) pass it.

| Kind | Level | Holds | Passed by |
|---|---|---|---|
| `asks-first` | soft | orchestrator merge while autonomy off | human's click on merge card |
| `decisions` | soft | merge/close while another decision is open | override / human's words |
| `waits`, `parts`, `start-waits` | soft | close/start while waits or planned parts are open | override / human's words |
| `checks` | soft | merge while checks fail or run | "Merge anyway" |
| `proof` | soft | close as done without report / proof | override |
| `cost-limit` | soft | task past its cost limit | human's click |
| `program-bound` | soft | program `task()` past its bound | raise bound on human's words |
| `escalation` | soft | stronger model past the ladder top | human names the model |
| `kept-write` | soft | a write on the forge the task keeps for a click | human's click |
| `host-rules` | fixed | branch protection where the project lives | no one |
| `sign-in` | fixed | work where the app isn't signed in | no one |
| `sent-once` | fixed | a write or merge sent a second time | no one |
| `recorded-path` | fixed | a merge outside the merge card; a wait that closes a cycle | no one |

Every refusal ends with its hold's sentence and names the way past it. A check keeps the registry, the code sites and the docs table in sync.

## Keeping the agent's reach (meta-guardrails)

Three cheap nets keep "reach, not verdicts" from eroding:

1. **Typed, every push:** the hold registry + a **limits ledger** — every named constant in host code is classified as resting on a fact / outside fact / consent / physical limit (`LIMITS`) or on a made-up number (`BASELINE`). The baseline **only shrinks**. The physical test: *with unlimited memory, context and always-answering peers, would this limit still exist?*
2. **Measured, per change:** a **replay gate** re-runs recorded orchestrator sessions against the new prompt/tools and compares interaction metrics; override counts are tracked.
3. **Judged, weekly:** an agent audits the week's changes for hidden made-up numbers.
