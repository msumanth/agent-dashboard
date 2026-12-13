# 06 · Cards and consent

Cards are the **only** channel from agents to the human that asks for or shows something. The orchestrator's final assistant text is not shown as chat; FYI goes to the feed.

## One card shape, no declared kind

On the wire a card is: `id` (stable, namespaced kebab-case), `title`, `body` (HTML), `actions[]`, optional `task_id`. **Nothing declares a kind**; the host derives the chrome from what the card carries:

| Card carries | Reads as | Body |
|---|---|---|
| actions | **Decision** | one-sentence answer, then evidence — or a working interactive preview |
| no actions | **Note** | one fact (semantic HTML fragment) |
| actions, authored by the host | **Attention** | sign-in needed, out of quota, a refusal, a failed turn, a stuck worker |

**The one rule:** if the answer implies *any* potential next step for the human, even optional, it's a decision with that step marked `default`. Only a pure fact with no next step is a note. A note is never a progress update; emitting zero cards is correct when nothing needs the human.

## Actions

```ts
type CardAction = {
  id: string;          // a name only — never has semantics
  label: string;
  default?: boolean;   // exactly one per decision: the step the author would take
  effect?: CardEffect; // what the HOST does on click; none = the click returns to the author as a choice
  danger?: boolean;    // destructive variant
  declines?: true;     // the author's own "no" option
  until?: PutOffUntil; // "Not until…" — host keeps the card and raises it again then
};
```

Rules the shape lint enforces (by parsing HTML structure, never by banning phrases):

- A decision has **2 or 3 actions** and **exactly one `default`**.
- If the author declares no way to say no, the app adds **Decline** (records "none of these choices"; typed words say why).
- An action whose label reads like merge/land must carry a `settle` effect.
- Agents may not declare `host` effects (those belong to app-authored cards).
- Every declared action **closes** its card. Revisions are requested by *replying under the card*, never by a "Revise" button.
- One minimize corner only puts a card away; it never ends work and never sends a choice.

## Effects: what the host does on a click

| Effect | Host action |
|---|---|
| `{kind: "settle", mode: "merge"}` | re-checks every check at the change's head, then merges by the project's delivery posture (PR merge, fast-forward, or local land). Needs `task_id` |
| `{kind: "settle", mode: "discard"}` | removes the worktree without merging; unlanded work refuses unless `confirm` (always `danger`) |
| `{kind: "open", target: "settings" \| …}` | opens a settings section (e.g. to sign in) |
| `{kind: "open", target: "browser"}` | opens the task's browser with the human in control |
| `host` (app cards only) | retry a turn, re-run sign-in, move the orchestrator… |

**The host dispatches on the effect, never on the action id.** A click on a settle never comes back as a steer: the host runs it and reports the outcome (or a structured refusal with its ways out) to the orchestrator.

### The merge card

Every merge is asked on one card. The worker declares one action with the `merge` effect (`after: close | continue`); **the host writes the buttons** (Merge labelled for the posture, Discard when the merge closes the task, Not now otherwise, Review carefully below Careful rigor) and a line saying whether the click closes the task. With autonomy on, the app authorizes the merge as the card goes up unless the worker declared `asksFirst`.

## Consent model

- A card effect runs through the host on the human's click on **host chrome**.
- Card bodies render agent HTML verbatim in a sandboxed iframe (`allow-scripts`, never `allow-same-origin`); an effect-bearing action is **never** exposed to the body's frame, so a card script cannot merge anything.
- There is exactly one way to grant consent: a click on a card. No confirm dialogs in panels, no frame-side settle buttons, no agent tool that merges.
- A **standing yes** (autonomy for a project, "allow for this task") is a named grant the human made; it never widens by itself.

## Cards are threads

Every card is the head of a thread between the human and the card's **author**:

- The human replies under a card → delivered to the author as a steer marked `via: "thread"`. The author answers once: revise the card in place (same `id`) or `reply(card_id, text)` naming the message it answers.
- A reply decides nothing by itself.
- Revising a card keeps the old version; the host marks what changed since the human looked.
- Any agent may write on someone else's card (as itself, recorded as a contribution); only the author withdraws it.
- An unanswered human reply **outranks** the open card in the whose-turn rule (the author now owes an answer).

## When a card reaches the stage

A worker's card is released at its author's close-out (next report or idle), so the human never sees a half-built card. A new card **never takes the place of the one being read**, and no card goes unseen.

## Evidence on cards

Finished code work → a merge card with a loose outline: **Why · What changed · Before · After**. Before = one sentence + a picture of each changed view taken *before the first edit*; After = result pictures + verification. Demo recordings replace pictures where behaviour changed. The host appends CI state, review result, project, PR link, rigor and change size itself (so the body never repeats them). Picture checks verify referenced images exist.

## The card record (evidence of consent)

Every offer, availability change, admitted action, thread line, exit and stage sighting is appended to an observations table **in the same transaction** as the write it describes. You can always reconstruct what the human was offered and what they chose.

## Questions inside cards

A decision that needs structured input uses named controls in the body (each a question: arrives unpicked, a skippable one marks its default, ends with a "Something else" row). Unnamed controls in a preview just stage settings for the build.

## What is NOT a card

- Progress, CI waits, retries, a quiet worker → feed lines (+ at most one wake).
- A reminder → `schedule_prompt` / automation rule.
- A deferral the host invents → never. Deferrals are actions the author offers ("Not until <task closes | time | event>").
