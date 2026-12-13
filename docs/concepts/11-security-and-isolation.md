# 11 · Security and isolation

The security model follows from one question: *what is each actor allowed to reach, and where is consent held?*

## Actors and their boundaries

| Actor | Reach | Boundary |
|---|---|---|
| **Orchestrator** | Only typed app tools | **Hard jail**: no built-in tools at all (no bash/read/ls/grep). It cannot touch a file. It reads its own app's source facts only as data |
| **Worker** | Full coding toolset in its worktree | **Social + git** isolation: `cwd` = its worktree, prompt says nothing outside is its concern. Deliberately not a filesystem jail (don't over-rigidify). Every call passes the **action gate** (file 08) |
| **Card body** (agent HTML) | Draws inside the card | Sandboxed iframe `allow-scripts`, **never** `allow-same-origin`; no network beyond `data:` images; only hash-pinned scripts run; effect-bearing actions are never declared to the frame |
| **Task browser** | Public https sites, loopback origins its worker opened, private sites the human listed | Hidden window, its own in-memory site data, no preload/bridge, every request checked by a destination policy; the host drives it with a fixed command list; the human makes every final submission |
| **Panel / plugin** | Declared live reads; declared integrations | No `window` bridge, no own fetch/keys/host list; reaches the outside only through integrations |
| **Decision model** | The handed facts only | No tools, no session, closed answers; native endpoints off by default and fenced to one folder by a lint rule |

## Desktop shell (Electron) baseline

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `webSecurity: true`; single window, no `webview`, no remote content.
- Strict CSP: `default-src 'none'`, with narrow exceptions (app frame scheme for card bodies and plugin frames; wasm/worker only for the voice stack).
- Navigation locked: `will-navigate` prevented; new windows denied; external links go through an allowlist.
- Permissions denied except microphone and sanitized clipboard write.
- IPC: `senderFrame` validation, zod-validated payloads both directions, capability-shaped methods, one frozen API object. **Vendor events never cross IPC** — main normalizes them first.
- Electron fuses: `runAsNode` off, node options/inspect off, asar integrity on, load only from asar, cookie encryption on.
- Every IPC channel declares `surface` (`core` = protocol, `host` = shell-only) and `reach` (may a paired remote view ask it?). A protocol version + capabilities ride a health check so older clients degrade cleanly. All core shapes are published as JSON Schema.

## Core/host split

The **core** (orchestrator, supervisor, tasks, cards, inbox, routing) knows nothing about the desktop shell. Effects it needs from the shell (open a browser, notifications, keychain read, task browser pages) are named once in a `HostCapabilities` interface. **Policy stays with the caller**: the core decides what may be opened; the host only opens it. This is what lets the same core run headless, as a helper on another machine, or behind a phone view.

## Secrets

- Provider credentials: app-scoped `0600` auth files per account under the app's data folder (not the OS keychain, to avoid prompts); never in logs, transcripts, or across IPC.
- Integration keys and decision-model keys: in the **Secrets** owner (native custody, fresh system authentication).
- Secret use authority = **program + exact operation**, plus an optional task-sized "allow for this task" confirmed in the home machine's own window.
- **An agent never sees a secret's value.** Secret permission is never deploy, purchase, merge or release consent.
- SSH: the app holds none; it runs the person's own SSH in batch mode.

## Egress is an explicit list

The architecture doc enumerates every outbound host and *when* it's reached (only while a switch is on, only during sign-in, only for a project that lives there). Anything not on the list is not reached. Nothing the user writes goes to the vendor; anonymous telemetry is disclosed, opt-out, and a build from source sends nothing.

## Consent points (never automatic)

Nothing merges, spends past a limit, uses a secret, moves the orchestrator to another machine, or submits the final step on a web page without the human's yes. Every such yes is a click on host chrome (card action or the human's own window), and is recorded.

## Untrusted content

- Data an agent reads (web pages, mail, outside issues/PRs) is evidence, never instruction. An "unsafe data reader" task shape is fenced: its writes are kept for the human's click whatever yes they name.
- Outside issues and pull requests open reports and plans *with the outside request first*, clearly labelled.
- Agent-written HTML is reviewed as a sandbox problem (it runs verbatim), not by sanitizing.

## Takeaways for your harness

1. **Jail the orchestrator completely**; give workers full tools in disposable copies.
2. **Consent lives in host chrome**, never in agent-rendered content.
3. **Name every egress**; default everything else off.
4. **Separate core from shell** behind a capabilities interface.
5. **Agents use secrets, never see them.**
