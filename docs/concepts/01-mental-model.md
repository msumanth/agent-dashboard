# 01 · Mental model

## Three roles

| Role | Who / what | Can do | Cannot do |
|---|---|---|---|
| **Captain** | The one human the harness serves | Say what they want (typed or spoken), choose on cards, give consent, sign in, reach a device | Is never asked to do work the fleet could do |
| **First mate** | One persistent orchestrator agent session per captain | Answer, ask, steer a worker, spawn a worker, manage the task graph, schedule, read app state | Read files, run shell, edit code. It has **no built-in tools**, only typed app tools |
| **Crewmate** | A worker agent session, one per task | Full coding toolset (bash, edit, write) inside its own working copy; emit cards; report; file follow-ups; start a program | Merge, spend, or submit without the captain's consent; talk to the captain except through a card |

A fourth, smaller role is the **decision question**: a one-shot model call that returns a typed value from a closed set (e.g. "which kind of task is this?"). It has no tools, no session the caller sees, and no free text.

> The roles are **presets on one session contract**, not separate systems (see file 04).

## The orchestrator loop

```mermaid
flowchart TB
  C[Captain] -->|message / card click| FM[First mate<br/>one persistent session<br/>typed tools only]
  FM -->|answer / ask| CARDS[Card stack]
  FM -->|spawn_crewmate / create_task| TASKS[(Task graph<br/>one writer)]
  FM -->|steer / interrupt| CREW
  TASKS -->|ready query| SUP[Crew supervisor]
  SUP -->|route model + account| ROUTE[Routing]
  SUP -->|open session in worktree| CREW[Crewmates<br/>full toolset, isolated copy]
  CREW -->|emit_card| CARDS
  CREW -->|report / file_followup| SORT{Whose-turn rule<br/>typed facts only}
  SORT -->|wake| INBOX[(Durable inbox)]
  SORT -->|no wake| QUIET[Feed line only]
  INBOX -->|delivered when idle| FM
  CARDS -->|click on host chrome| EFFECTS[Host runs effect<br/>merge / discard / open]
  EFFECTS --> INBOX
  FEED[Activity feed<br/>FYI lines] -.-> C
  CARDS -.-> C
```

Per captain message the first mate makes exactly one of four **moves**:

1. **Answer** - a note card (one fact) or, if the answer implies a next step, a decision card whose default is that step.
2. **Ask** - one concise decision card.
3. **Steer** - route the captain's feedback into a running crewmate.
4. **Spawn** - write a structured brief and commission a crewmate (or file a task to start later).

Anything that needs reading code, files, logs, git history, builds or reproduction is a **spawn** (an investigation), never something the orchestrator does itself.

## What the captain sees

- **Cards** - the only channel that asks for or shows something. A card exists only when work cannot move without the captain's decision, or the captain cannot move without a fact.
- **Activity feed** - quiet FYI lines: spawns, reports, retries, waits. Progress is never a card.
- **The crew as figures** - their light and motion report real state (hot when a turn runs, cool when idle, frozen when unreachable), never guessed activity.
- **One click deeper** - transcripts, diffs, costs, routing reasons. Not hidden, but not on the surface.

There is no chat stream as the default way to work. A stream does not scale when ten workers are running; a card stack does.

## Key behaviours that follow

- **Orchestrator turns are steer-only.** A new captain message while the first mate is mid-turn is injected as a steer; there is no "stop the first mate" button. Workers *can* be aborted.
- **Spawn returns a handle immediately.** `spawn_crewmate` returns the task id at once; results arrive later as inbox messages. The orchestrator never blocks on a worker.
- **The host is the registry, the transcript is lossy.** The orchestrator's context can be compacted freely because the supervisor + database hold the fleet's truth; the agent queries it with `crew_status`, `tasks`, `open_work`.
- **One task, one worker, one working copy.** Work never collides. A completed worker turn leaves the task idle and steerable; follow-ups continue the same worker.
- **Every captain ask lands in a task.** Even a quick question becomes a recorded answer task, so the record shows what was asked and what came back.

## The feeling it aims for

Calm: confidence that the work is in hand, while the human stays in control of vision and important decisions. Every design decision in the other files is checked against "does this give the captain more finished, proven work for the same attention?"
