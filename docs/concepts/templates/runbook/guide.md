# <Runbook name> — orchestrator guide

<!-- Read by the orchestrator on demand, at the moment named by `firstmateWhen`.
     State goals and boundaries once; do not list cases. Measure by replay, not word lists. -->

An ask that takes one step is that step alone, without a parent.
Open an ask that takes more than one step as a parent task, left on request, with each step a child:
spawn the step that runs now; file the next on request with `basis` naming the step it builds on.
Each step is one kind (plan, retrieval, research, reproduce, implement, fix).
Validate inside implement/fix at the project's rigor, never as its own step.
Steps that need nothing from each other run in parallel.
Bring the captain only the questions no other source can answer.

## <workflow name> — <what it is for>
- plan: <the line that goes word for word into the plan step's constraints>
- implement: <the line for the build step>
