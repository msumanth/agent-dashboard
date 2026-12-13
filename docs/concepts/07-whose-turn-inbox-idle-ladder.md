# 07 · Whose turn, the durable inbox and the idle ladder

With many workers running, the hard problem is not starting work — it's **knowing who has to act next** without a model reading every report, and **never letting work silently strand**. Infinitary solves it with three pieces.

## 1. The durable inbox

Every steer and wake the host delivers rides **one durable, lane-per-recipient inbox** (SQLite):

- One lane per recipient: the orchestrator, each task's worker, and declared service lanes.
- Rows are delivered **when the recipient session is idle** (or as a steer into a running turn where that's the contract) and survive app quits and crashes.
- A delivery carries the rows' durable ids as its `order`, so redelivery after a crash starts the turn once.
- **Wake diet:** the first pending wake is held a short window so a burst of reports drains as *one* orchestrator turn; a human turn carries pending wakes along with it.
- **The honest retry:** a delivery attempt is a model turn; a provider failure spends no attempt; back off forever rather than drop.
- Steers accepted that no turn took in are taken back (`takeUndeliveredSteers`) and redelivered, never lost.
- Pictures ride the row by reference, not inline bytes.
- A human can *take back* a message mid-turn: the running turn is told and tools refuse what that message would have caused.

## 2. The whose-turn rule (report sort)

When a worker reports, **code decides whose turn it is from typed facts the host already holds — with no word of the report read**. The order of the table *is* the rule. A simplified version:

| # | Facts | Whose turn | Wake orchestrator? |
|---|---|---|---|
| 0 | An open card waits for its author's answer (human replied under it) | worker's | no |
| 0a | Report declared `needs_firstmate` (a decision only the orchestrator can carry out) | orchestrator's | **yes**, with what it must do |
| 0b | Started work waits on this task (`blocks` from it) | orchestrator's | yes, naming the waiting work |
| 0c–0e | Review found issues / proof awaits a reader / Careful commits unreviewed | orchestrator's | yes, naming the step to start |
| 1 | A decision card for the task is up (or put aside) | **human's** | no |
| 1a | Report declared work `finished` | orchestrator's (to close) | yes |
| 2 | Report filed follow-ups | orchestrator's | yes |
| 2a | Task waits on work nobody started | orchestrator's | yes |
| 2b | Task is a running program's part and carries its answer | the program's | no |
| 3 | Something still moves: job in bound, checks running, merge queued, timed wait… | nobody yet | no |
| 4 | Gate holds it for the human but no card is up | orchestrator's (owes the card) | yes |
| 4a | Account cut off / its computer unreachable | worker's, later | no |
| 4b | Orchestrator declared it an internal step | orchestrator's | yes |
| 5/6 | None of the above | nobody's | **yes, now**, with the report's own words |

Every outcome is recorded with its rule name (`rule:captain-card`, `rule:finished`, …) so behaviour is auditable and replayable.

**Why this works:** the worker *declares* typed facts in its report (`finished`, `needs_firstmate`, `waiting_on_captain`, `check_back`, `stop`, `result`, filed follow-ups), the host knows typed facts (cards up, gates, links, CI watches), and judgment stays with the agents. No second model summarises reports; no regex reads prose.

## 3. The idle ladder

The report sort answers "whose turn" at the moment a worker *reports*. The idle ladder asks the same question of **every idle worker on every tick**, whatever made it idle (report, failed turn, restart, a job that never ended) — so the host never has to name the situation. **The only trigger anywhere is the absence of a witness.**

- One durable clock per task: `idle_since`, plus `recovery_rung` (0 none · 1 nudged · 2 woken · 3 card raised), `recovery_count`, `recovery_at`.
- A new turn resets the episode (except the ladder's own nudge turn).
- One reconciler, called by the tick, every idle boundary and the boot sweep, walks the same ordered witnesses as the report sort (card up → human's turn, no timer; something moving → wait; `needs_firstmate` unanswered → re-raise to orchestrator; …).
- If nothing witnesses progress: **nudge** the worker → **wake** the orchestrator → after two ignored wakes, raise **one stall card** to the human.

## 4. The next-move check

Begun work with a part still waiting on request is never left unseen: unless the human stopped it, deferred it, or a card asks them about it, the orchestrator is told once, and if it does nothing the human gets one card.

## Design takeaways

1. **Durable lanes, not callbacks.** Anything an agent must hear goes through a persisted lane with idempotent delivery.
2. **Typed declarations at the edges.** Make the reporter declare the few facts routing needs, as typed fields.
3. **An ordered witness table.** One function, one order, recorded rule name. Test it as a table.
4. **Recover by absence, not by situation.** A ladder keyed on "no witness of progress" catches failure modes you didn't predict.
5. **Escalate to the human last, and once.** Nudge → wake → one card.
