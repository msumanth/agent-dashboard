# 09 · Routing, models and decision questions

## Provider-neutral by construction

- The human brings their **own subscriptions and keys** (Claude, Codex/ChatGPT, Grok, Copilot, Kimi, OpenRouter, Bedrock, custom endpoints). The app never sits between them and the provider, meters or resells.
- Models run through an embedded agent runtime (**Pi**, `@earendil-works/pi-coding-agent`) or a vendor's own client the human installed (Claude Code, Antigravity). All are hidden behind the one session contract (file 04).
- One auth store **per account**, each with its own runtime; credentials never cross IPC, never land in logs or transcripts. The app's runtime never reads the user's own `~/.pi` or global agent config.
- An **offering** = one model as one provider serves it. The same model id on two providers is two offerings; never deduplicate across providers.

## Intelligence buckets

Four ranked slots: **`premium` › `high` › `medium` › `low`**. The human places each offering into zero or more slots (off = in no slot, still pinnable). Slots are seeded from a starter map on first activation; newly listed models arrive *off* and are announced once.

## The tier is computed, never judged

The work's **shape** computes its tier through a small policy table (data, not code paths):

| Rule (examples) | Shape fact | Tier |
|---|---|---|
| R0 | human named a model (`override_model_id`) | that model |
| R1a | human asked for premium (`premium_ask`) | premium |
| R1b | escalation rung (`escalate_from`) | next rung up |
| R2 | teaching / lessons | high |
| R4 | `implement` from a **verified** basis (a finished plan) | medium |
| R8 | kind `unclear` (classifier failed or abstained) | high |
| R10 | quick fact retrieval | low |
| R12 | operation | its own rule |

Where does the **kind** come from? The orchestrator may *declare* it on spawn; if undeclared, the **kind classifier** (a decision question on the cheapest slotted model) answers once per task, choosing only among the kinds of the declared deliverable branch:

- answer → `retrieval`, `research`, `plan`, `reproduce`
- change → `implement`, `fix`, `chore`

## The router

```
named model → eligible pins (saved order) → review's preferred model
   → models ranked by the task's tier and available allowance
```

Boundaries around that ladder, each with one home:

- **Capability** — a candidate that cannot carry the turn (images, context size) is skipped *with a recorded reason*; an unknown model is "unknown", not "incapable".
- **Premium** — crew automatic selection **never** picks premium. Only a human ask, the escalation rung, or a review preference the human set as a standing direction reaches it.
- **Allowance** — same-tier order reads remaining quota; a near-empty account yields to others; a spent allowance holds the start with a `bucket:<tier>` gate rather than silently downgrading.
- **Reviewer diversity** — an independent review ranks *other providers'* models at its level first, so a second model family reads the change.

**Escalation** is the ladder's one automatic rung and the *human* opens it: a stronger-model retry of a failed/blocked task is allowed only on a human turn, at most 2 rungs per lineage, and the fresh worker is briefed anew with the previous attempt's PR/branch named.

**Every skip and every rung is recorded** in `routing_decisions` / `account_decisions` with typed columns; the task's "why this model" line reads those columns, never prose. There is deliberately *no* incident/failure ledger that tries to second-guess providers.

## The orchestrator's own model

One user-visible setting with a subscription-derived default — never dynamic per-turn routing. Its Auto mode has its own ladder (high → medium → premium → low).

## Reasoning effort

A fresh worker inherits the served slot's reasoning level (premium/high → extra-high, medium/low → medium), clamped to what the runtime offers; overridable per offering or per task. Orchestrator: medium on human turns, low when draining wakes.

## Decision questions (the "System One")

Small bounded judgments the host needs as a typed value — the task's kind, which model should review, whether an integration request fits a job already allowed — are **decision questions**, not workers:

- A question = `{type: "choice", instructions, criteria, abstain?, version}`; an answer = `{value, outcome: answered | abstained | failed, reason?}`.
- Answered by an adapter over the human's cheapest slotted chat model (byte-stable instruction + one message → parse one word), or by a **native decision model** the human explicitly enabled (typed decision APIs), with an approval screen listing which uses may send what.
- Each **use** has its own switch; a use that is off asks nothing and the human's models do not silently answer in its place.
- Each answer's `version` = consumer contract number + hash of the served bytes, so recorded verdicts are attributable. Labelled fixtures + a `score:` script measure each consumer.

## Program `ask()` is different

A program's `ask(prompt, schema)` wants JSON of a shape it chooses, so it is answered by the human's own cheapest slotted model with schema checking (retry once, then `null`) — not by a decision model, which only answers from closed option sets.

## Design takeaways

1. Describe work by its **shape** (kind, basis, asks), never by a model name.
2. Keep the tier table as **data** so it can be overridden without code changes.
3. Make premium **unreachable automatically**; let only the human open it.
4. **Record why** each model was chosen, in typed columns.
5. Use **decision questions** for cheap closed judgments; never a regex, never a full worker.
