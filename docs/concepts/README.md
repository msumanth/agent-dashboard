# Agent Harness Concepts

Reusable concepts distilled from **Infinitary** (`infinitary-labs/infinitary-apps`, MIT), Kun Chen's agent harness:
a desktop app where one person (the **captain**) talks to one orchestrating agent (the **first mate**), which plans the work and hands each task to a **crewmate** agent working in its own isolated copy. Results come back as **cards**: a decision to make, or a result to see.

These files describe the *ideas*, not the Electron code, so you can apply them to any agent product: a coding harness, an operations assistant, a domain-specific agent app.

## The one-paragraph model

One persistent orchestrator session, with **no direct reach into files or shells**, turns each human message into one of four moves: answer, ask, steer a running worker, or spawn a new worker. Workers are full-toolset agent sessions, each bound to one **task** row in a durable **task graph** and one isolated working copy. Everything workers and the host have to say to the orchestrator goes through a **durable inbox**, and a typed **whose-turn rule** decides whether a report should wake anyone. The human only sees **cards** (decisions with 2–3 options and one default, or one-fact notes), and nothing with an effect (merge, spend, send, submit) happens without their click on host-drawn chrome. The host hard-codes only **typed facts, consent and physical limits**; every judgment lives in **instructions** the agent follows and the human can rewrite.

## Reading order

| # | File | What it covers |
|---|------|----------------|
| 01 | [Mental model](01-mental-model.md) | Captain, first mate, crew; the orchestrator loop; what the human sees |
| 02 | [Design principles](02-design-principles.md) | The rules that make the architecture hold together |
| 03 | [Primitives](03-primitives.md) | The catalog of reusable building blocks, with "use it / don't" rules |
| 04 | [Sessions and the orchestrator](04-sessions-and-orchestrator.md) | One session contract for every role; typed tools; context discipline |
| 05 | [Task graph](05-task-graph.md) | Tasks as records, gates, links, ready query, multi-step work without a workflow engine |
| 06 | [Cards and consent](06-cards-and-consent.md) | The single UI channel from agents to the human; effects and consent |
| 07 | [Whose turn, inbox and idle ladder](07-whose-turn-inbox-idle-ladder.md) | How reports are routed and how stalled work is recovered |
| 08 | [Delivery rigor, evidence and holds](08-delivery-rigor-evidence-holds.md) | Care levels, the evidence contract, reviews, the action gate, holds |
| 09 | [Routing and models](09-routing-and-models.md) | Intelligence buckets, routing, decision questions, provider-neutrality |
| 10 | [Instructions, runbooks and memory](10-instructions-runbooks-memory.md) | Prompt architecture, on-demand guides, runbooks, directions, knowledge |
| 11 | [Security and isolation](11-security-and-isolation.md) | Orchestrator jail, worker isolation, sandboxed card bodies, secrets |
| 12 | [Applying it to your project](12-applying-to-your-project.md) | Build order, minimal data model, tool lists, a worked domain example |
| — | [Glossary](glossary.md) | Vocabulary used across these files |
| — | [templates/](templates/) | Drop-in files: AGENTS.md, primitive page, runbook folder, report, card schema, spawn-intent schema (the SQL data model is in file 12) |

## How to use these files in another project

1. Copy this `concepts/` folder into the new repo (e.g. `docs/concepts/`).
2. Point your project's `AGENTS.md` / `CLAUDE.md` at it (start from [`templates/AGENTS.template.md`](templates/AGENTS.template.md)).
3. Decide which primitives you need (file 03) and write one page per primitive using [`templates/primitive-page.template.md`](templates/primitive-page.template.md).
4. Follow the build order in file 12. Build the **task record + inbox + card channel** first; everything else composes on them.

## Where things live in the original repo

| Concept | Original source |
|---|---|
| Vision and tests for a change | `STRATEGY.md` |
| Agent rules for contributors | `AGENTS.md` |
| Principles (full wording) | `docs/principles.md` |
| Primitive catalog | `primitives/README.md` and `primitives/*.md` |
| Architecture and decision record | `docs/architecture.md` (§2 loop, §4 security, §14 decisions) |
| Orchestrator prompt and tools | `docs/orchestrator-contract.md`, `src/core/session/tools.ts`, `src/core/prompts/` |
| Session contract | `src/core/session/session.ts` |
| Whose-turn rule | `docs/report-sort.md`, `src/core/orchestrator/reportSort.ts` |
| Durable inbox | `docs/inbox.md` |
| Cards | `docs/card-authoring.md`, `docs/card-threads.md`, `src/shared/cards.ts` |
| Rigor, evidence, holds | `docs/delivery-rigor.md`, `src/shared/holds.ts`, `docs/agents-reach.md` |
| Action gate | `docs/action-gate.md`, `src/core/policy/` |
| Sequences (multi-step without an engine) | `docs/sequences.md`, `resources/runbooks/sequences/guide.md` |
| Runbooks | `docs/runbooks.md`, `resources/runbooks/` |

Distilled December 2026 from the repo's `main` branch (app version 0.1.30). The original is MIT licensed; these notes paraphrase its design.
