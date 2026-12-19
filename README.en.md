# OpenCode Native Sessions

[中文](README.md)

**dsh-opencode-native** adopts existing OpenCode sessions as native DeepSeek Harness (DSH) Sessions, while OpenCode remains the sole owner and execution engine.

> OpenCode runs the session; DSH provides native discovery, presentation, integration and live mirroring.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module layout, data flows and ownership boundaries. Historical discussion drafts are archived under [docs/archive](docs/archive/acp-main-window-design.md) and do not describe the current implementation.

## Features

- **Adopt existing sessions.** Discover local OpenCode root sessions, keep their original `ses_*` IDs and create a stable native DSH Session for each. No blank copy is created.
- **Natively discoverable.** Each session has real DSH workspace membership, original title, history, search, projections and events, so other plugins can discover it like an ordinary Session. The sidebar uses a small dedicated teal/purple two-card badge; it does not prefix titles with text.
- **DSH → OpenCode.** User messages sent from DSH go directly to the same OpenCode session. OpenCode remains responsible for the model, tools, permissions, context and compaction. Model changes are written back to that same session too.
- **OpenCode → DSH.** New turns produced by the TUI or mobile client are mirrored into native DSH turns and steps. Long external turns open immediately, then append assistant text, reasoning and tool steps as they arrive without duplicates or premature completion.
- **Background task notices.** Running and completed OpenCode background shell jobs are recognized from tool metadata and synthetic completion messages. DSH shows running/completion notices and continues mirroring the automatic wake-up turn after a job finishes.
- **Real-time lifecycle.** Native OpenCode events drive automatic import of new root sessions and synchronized removal of deleted sessions, with no DSH restart.
- **Concurrent-write avoidance.** The mirror does not write alongside an active DSH Agent turn or ACP turn. It re-checks Agent state after network waits and immediately before writing, preventing native turn-number collisions.

## How It Works

The plugin is based on the MIT-licensed `dsh-acp-agents` project and keeps its ACP model routes and native shell. Actual OpenCode prompts do not use a separate ACP child process.

1. Enumerate root sessions and history through the original OpenCode service HTTP API.
2. Translate history into valid native DSH events and materialize it. Persist the mapping `ses_*` ↔ DSH Session UUID ↔ ACP session record.
3. When DSH sends a message, `src/opencode/execution.js` posts the prompt to the original service used by the TUI. If the model changes, it first updates that same OpenCode session. It then polls messages and forwards incremental updates as ACP-style stream events to DSH.
4. `src/opencode/mirror-worker.js` reads external OpenCode messages every ~1.5 seconds using a durable cursor. Settled turns are committed at complete turn boundaries; long live turns open a native DSH turn early and append steps in real time.
5. A global SSE subscription to `/api/event` watches `session.created` and `session.deleted`. Startup, reconnect and a 60-second reconciliation also cover events that may be missed while a stream is disconnected.

DSH auxiliary requests such as title generation, timeline summaries and compaction are answered locally on the DSH side. They do not consume OpenCode context or trigger local compaction of an OpenCode session.

## Live Import and Deletion

### New sessions

- A new root-session creation event enters the pending-import queue. OpenCode child sessions are not imported as top-level DSH sessions.
- Empty sessions and sessions still generating their first turn are deferred. Once the first complete turn exists, the session is materialized automatically, attached to its matching workspace, given an ACP resume record and published as a native Session — typically within seconds.
- No DSH restart is needed. SSE reconnect, startup and the once-per-minute reconciliation also discover any new root sessions missed by the event stream.

### Deleted sessions

- An authoritative OpenCode `session.deleted` event triggers a confirmation request. The session is considered deleted only when `GET /api/session/{ses_*}` returns **HTTP 404**. Network failures, timeouts, 5xx responses and empty responses never delete anything.
- After confirmation the plugin cancels and evicts the DSH Agent, flushes and detaches the native Session, removes workspace/archive membership, the native log directory, projection cache, ACP record and mapping, then emits `api-session/removed` so desktop and mobile lists drop it too.
- Only derived DSH data is cleaned. OpenCode has already deleted its source session; nothing in this plugin deletes an OpenCode session because of a DSH-side action.

## Data Locations

| Data | Location |
|---|---|
| Mapping, mirror cursor, background-job tracking state | `$DSH_HOME/opencode-native/sessions.json` |
| ACP configuration and resume records | `$DSH_HOME/acp-agents/` |
| DSH native mirror log | `$DSH_HOME/sessions/.../<dshSessionId>/session.v4.jsonl.zstd` |
| DSH projection cache | `$DSH_HOME/storages/session_projcache/sessions/<dshSessionId>.json` |
| Mirror diagnostic errors | `$DSH_HOME/opencode-native/mirror-errors.log` |

Original OpenCode data is never rewritten by this plugin. Sending messages still follows OpenCode's own permissions and model quotas. The original local OpenCode service owns the model catalog and authentication; the plugin does not duplicate your OpenCode login.

## Interface

The browser client `client.js` only registers a small trailing badge on sidebar session rows. It reads the same-origin `/plugin/dsh-opencode-native/sessions` endpoint, which returns only DSH Session IDs, and shows the dedicated icon for OpenCode native sessions. The current version has no separate settings page or input-box model picker, and does not add an `OC · ` title prefix.

## Optional Environment Variables

| Variable | Effect |
|---|---|
| `DSH_OPENCODE_COMMAND` | Override the OpenCode executable path (used for ACP model-catalog/shell discovery) |
| `DSH_OPENCODE_NATIVE_ONLY` | Comma-separated `ses_*` list limiting the first startup bootstrap pass; later SSE events still discover new root sessions |
| `DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT` | Maximum number of sessions materialized in the first startup pass; `0` or unset means unlimited |

## Repository Layout

```text
index.js              thin DSH Host entry -> src/index.js
client.js             browser sidebar badge entry
src/acp/              inherited ACP routes, model catalog and native shell
src/opencode/         OpenCode service protocol, import, live mirror, background notices, lifecycle sync
test/opencode/        tests for the new plugin modules
test/                 inherited ACP tests and helpers
docs/ARCHITECTURE.md  current architecture and data flows
docs/archive/         historical upstream design drafts only
```

## Development and Tests

```sh
npm test              # tests for this project's new modules
npm run test:upstream # inherited ACP route/manager/client tests
```

The desktop profile installs the plugin as a `file:` copy. After editing source, reinstall the bundle to load the new code. Runtime data belongs to the user environment; do not replace the real `$DSH_HOME` with a test fixture.

## License

MIT. Based on the MIT-licensed ACP routing and session-client implementation in `lilinfangrelax/dsh-acp-agents`.
