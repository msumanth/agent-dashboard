# <Primitive name>

<One sentence: what it is, in terms no feature name appears in.>

## Intended use

<What it is for. Which typed shapes it owns. What every caller can rely on.>

## When to use it, and when not

- Use it when …
- Do not use it for … (name the primitive that owns that instead).
- Do not build … beside it (the parallel system this replaces).

## Owner and entry points

- **One writer:** `<Service>` in `<path>` over tables `<…>`; every write commits with its timeline event.
- **Agent entry:** `<tool names>`.
- **UI / other surfaces:** `<live read names>`, `<app action catalog lines>`.

## Operations and lifecycle

<States, transitions, what triggers each, what is recorded.>

## Authority

<Who may do what. Which effects need consent and where it is clicked. Which holds apply (soft/fixed).>

## Compositions

- With [Tasks](tasks.md): …
- With [Cards and consent](cards-and-consent.md): …

## Failure and recovery

<What happens on crash, restart, provider failure, unreachable peer. What the refusal says and its way out.>

## Uses

- <Feature A> composes it by …
- <Feature B> …
- Possible: <a future composition>.

## Checks

- `<test file>`: <what it holds>.

## Where the detail lives

- `<docs/manual.md>`: implementation detail and procedures.
