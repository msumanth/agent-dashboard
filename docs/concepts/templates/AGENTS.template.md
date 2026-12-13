# Project agent memory

<!-- Keep this file under ~1,200 words. A line belongs here only if it is a principle,
     a pointer to ground truth, or a rule that costs something real before any check
     would catch the mistake. How a feature behaves lives in its code and its docs page.
     Say each thing once; replace a line before adding one. -->

## What this project is

<One or two sentences: what it is, who it serves, where it runs.>
Design concepts: `docs/concepts/README.md`.

## Principles

- **Hide the machinery.** The user meets one agent and a few settings.
- **Reuse the primitives you already have**: read `docs/primitives/README.md` before adding behaviour.
- **Put ambiguous judgments in agent instructions.** Code is for closed, typed facts; never parse what a person meant.
- **Build the agent's reach, never its verdicts.** The host hard-codes only a typed fact, consent for an effect, or a physical limit; its refusal carries what passes.
- **The user decides, the fleet does the work.** Ask only for choices, consent, sign-ins or a device.
- **Evidence is not consent.** Nothing merges, spends, sends or submits without the user's click.
- **One writer per store.** Find the owner before writing to its tables or files.
- <project-specific principle>

## Rules no check will stop you from breaking

- **Tests.** Weakening, skipping or deleting a test that existed before the change waits for approval.
- **Pictures.** Capture each changed view before the first edit and after it.
- **Architecture.** Decided in `docs/architecture.md`; if reality contradicts a recorded decision, escalate instead of improvising.
- **Secrets.** <where credentials live; agents never read values>.
- **Docs.** `docs/` holds how the project works now, in the present tense. Records of what happened go in the change report, not in docs.
- <project-specific rule>

## Every change

1. Run `<the one check command>` after the final file change and before every push.
2. A user-visible change adds a release note and names the docs page it updated.
3. Regenerate generated files with their script; never hand-edit them.
4. Commit subjects are `type(scope): summary`.
5. Final reports carry **Intent, What changed, Verified, Risk, Not done**.

## Where the ground truth lives

| When the work touches | Read first |
| --- | --- |
| Tests, CI | `docs/testing.md` |
| Tasks, cards, the orchestrator | `docs/concepts/05-task-graph.md`, `06-cards-and-consent.md` |
| Prompts and tools | `docs/orchestrator-contract.md` |
| Security, egress | `docs/concepts/11-security-and-isolation.md` |
| <area> | <doc> |
