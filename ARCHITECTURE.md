# dsh-opencode-native

## Frozen goal

OpenCode is the only owner and executor of an imported session. DeepSeek Harness
(DSH) is the native presentation and integration shell.

Each existing OpenCode session appears as an ordinary DSH native Session:
sidebar/workspace placement, title, cwd, model, history, search, projections and
events must remain readable through the public DSH APIs so other plugins discover
it without knowing this plugin exists.

For those sessions:

- turns, user messages, model calls, tool calls, approvals and context
  compaction are performed by OpenCode;
- DSH must not run its own ReactLoopAgent turn, tools, model requests or local
  compaction for them;
- a message from DSH is sent to the same existing OpenCode session;
- a model switch from DSH is applied to that same OpenCode session;
- activity started from OpenCode TUI/mobile is mirrored into the DSH native
  Session without duplicates, gaps or premature completion.

## Explicit non-goals

- no custom chat UI and no iframe-only surface;
- no history-only import that continues in the DSH agent loop;
- no tool/subagent-only integration;
- no new blank ACP session per DSH session;
- no DSH `llm/stream` proxy that lets DSH own transcript turns and compaction.

## Runtime boundary

This repository starts from the MIT-licensed `dsh-acp-agents` ACP route base.
The ACP base already provides the native DSH model-route shell, native chat
rendering, permission bridging, process/resume lifecycle and local handling of
DSH auxiliary requests (title/timeline/compaction never call OpenCode context).

The new plugin adds:

1. `opencode-source`: enumerate existing OpenCode roots through the OpenCode v2
   HTTP API and subscribe to session events;
2. `session-map`: persistent durable map
   `openCodeSessionId <-> dshSessionId <-> acpSessionId` (the existing OpenCode
   `ses_*` id is the ACP session id; verified with `session/load`);
3. `native-materialize`: materialize one canonical DSH native Session per
   existing OpenCode session through DSH persistence (single writer); import
   completed history, title/cwd/model and link the route to ACP;
4. `mirror`: project OpenCode events for active TUI/mobile turns into the DSH
   native Session transcript without involving a DSH Agent;
5. `route-bind`: bind the DSH model route to the mapped `ses_*` id and make
   model selection call ACP config options rather than spawning a new session.

## Ownership invariants

- OpenCode persistence/API is authoritative for conversation content and status.
- The DSH native transcript is a derived, read-only mirror. Only the mirror
  writer appends events to it.
- DSH auxiliary calls are answered locally on the DSH side; they never consume
  OpenCode context and never trigger DSH compaction of an OpenCode session.
- A failed projection must not mutate OpenCode or mark the OpenCode turn failed.
- Uninstall removes plugin code/config only. OpenCode sessions are never deleted.
