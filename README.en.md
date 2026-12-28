# OpenCode Native Sessions

[中文](README.md)

**dsh-opencode-native** adopts existing OpenCode sessions as native DeepSeek Harness (DSH) Sessions, while OpenCode remains the sole owner and execution engine.

> OpenCode runs the session; DSH provides native discovery, presentation, integration and live mirroring.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the module layout, data flows and ownership boundaries. Historical discussion drafts are archived under [docs/archive](docs/archive/acp-main-window-design.md) and do not describe the current implementation.

Changelog: [CHANGELOG.md](./CHANGELOG.md)

## Features

- **Adopt existing sessions.** Discover local OpenCode root sessions, keep their original `ses_*` IDs and create a stable native DSH Session for each. No blank copy is created.
- **Natively discoverable.** Each session has real DSH workspace membership, original title, history, search, projections and events, so other plugins can discover it like an ordinary Session. The sidebar uses a small dedicated teal/purple two-card badge; it does not prefix titles with text.
- **DSH → OpenCode.** User messages sent from DSH go directly to the same OpenCode session. OpenCode remains responsible for the model, tools, permissions, context and compaction. Model changes are written back to that same session too.
- **OpenCode → DSH.** New turns produced by the TUI or mobile client are mirrored into native DSH turns and steps. Long external turns open immediately, then append assistant text, reasoning and tool steps as they arrive without duplicates or premature completion.
- **Reasoning effort sync.** Models whose OpenCode catalog entry declares thinking variants surface them as reasoning-effort options in the DSH model picker, synced in both directions in real time: an effort chosen in DSH is written back to the same OpenCode session as a variant, and a variant change on the OpenCode side is projected onto DSH immediately. Only positively declared variants are ever honored; models without them show no effort options. Already-imported sessions backfill their current effort during reconnect reconciliation.
- **Native background jobs.** OpenCode background shells are discovered per session working directory through `/api/shell` and mirrored into the plugin's own **OpenCode background tasks** panel, shown only in the owning DSH session and never registered as global unowned DSH jobs. User stop is forwarded to OpenCode. The parent's automatic wake-up continuation is still mirrored after completion; background `subagent` children keep their native subagent/auto-continuation path.
- **Native subagents.** OpenCode child sessions carrying `parentID` are materialized as native one-shot DSH subagents (`origin: "subagent"` plus a parent-log `subagent/catalog` entry). Expand the parent's right-side **Subagents** panel and click a row to read that child's own messages, tool steps and results. The mirror is read-only; DSH never posts follow-ups into an OpenCode child. Catalog events are written only to a parent that is already open: cold parents accumulate `catalogPending` child mappings and flush them in one batch when opened, so the parent is never repeatedly announced/disposed and the sidebar does not flicker.
- **OpenCode questions (Form / Questions).** Pending OpenCode 2.6 forms are discovered per session working directory, reconciled through the form list API and streamed via `form.created/replied/cancelled`. Plain text/choice/multiselect/custom/boolean/number questions are mapped to **DSH's native `userQuestions` cards** on the target DSH Session's live Agent, so the official desktop and mobile clients share the same native channel. Forms that need conditional `when` fields or OpenCode external components fall back to the plugin's desktop overlay. Answers are sent to the original service through `POST .../form/{id}/reply`; a native skip or desktop cancel cancels the original form.
- **Real-time lifecycle.** Native OpenCode events drive automatic import of new root sessions and synchronized removal of deleted sessions, with no DSH restart.
- **Create an OpenCode session from DSH.** A compact `OpenCode 会话` option appears in the host-managed, right-aligned options group on the **workspace and mode row** of a blank new DSH session. Selecting it only records the intent and switches to an OpenCode model route. The actual OpenCode root session is created in the original service and bound to the current DSH draft when the first message is sent.
- **Provider failures stay visible.** Model quota, authentication and upstream errors reported by OpenCode are rendered as a normal visible assistant notice, as in its TUI — not misreported as a DSH protocol failure such as `ACP_PROMPT_FAILED`.
- **Concurrent-write avoidance.** The mirror does not write alongside an active DSH Agent turn or ACP turn. It re-checks Agent state after network waits and immediately before writing, preventing native turn-number collisions.

## Installation

Install the latest version from npm:

```sh
npm install dsh-opencode-native@latest
```

The repository root also contains a plugin market `index.json`. Users can add this Git source to their plugin market and install from Discover:

```text
git+https://github.com/wait-more/dsh-opencode-native.git
```

### Requirements

- **OpenCode 2.6.x**: mirroring relies on the EventV2 event stream and the Form API for questions (verified against 2.6.7); GlobalEvent v1 is not supported.
- **DeepSeek Harness 0.3.0-rc.5 or 0.4.x** (`engines.dsh: >=0.3.0-rc.5 <0.5.0-0`, verified against 0.4.0-rc.1).
- **Node.js ≥ 22**.

## Temporary disable and uninstall

> **Uninstall notice**
>
> Uninstalling this plugin removes all OpenCode session mirrors and related records, cache entries, the plugin's own agent registration, and the entire plugin state directory created by the plugin in DSH. Those sessions will no longer appear in DSH.
>
> This **does not delete the original sessions or messages in OpenCode**; you can continue using them in OpenCode.
>
> If you only need to pause the integration, disable the plugin instead of uninstalling it.

- **Temporarily disable the plugin:** native DSH logs, mappings and ACP records are kept. The plugin releases live DSH Agents/Sessions and archives/hides only mapped DSH sessions that were **not already archived by the user**. Sessions the user had archived are never marked as plugin-hidden and stay archived on re-enable; only sessions hidden by the temporary disable are restored.
- **Uninstall the plugin:** all plugin-derived DSH native mirror sessions, mappings, workspace/archive membership, projection cache entries, ACP resume records and new-draft intent state are removed; the plugin's own `opencode` agent registration is withdrawn from the shared ACP config (a dangling `defaultAgent` falls back automatically), and the whole `$DSH_HOME/opencode-native` state directory (map, journal, traces, error logs, temp files) is deleted, so nothing is left behind. A `pending-uninstall` marker is persisted so a cleanup interrupted by host exit stays diagnosable.
- Neither operation deletes the original OpenCode sessions; OpenCode remains the source of truth.
- To temporarily disable the plugin while keeping the mirrored rows visible and mapped, start DSH with `DSH_OPENCODE_NATIVE_KEEP_MIRRORS=1`.

## How It Works

The plugin is based on the MIT-licensed `dsh-acp-agents` project and keeps its ACP model routes and native shell. Actual OpenCode prompts do not use a separate ACP child process.

1. On startup the plugin first enumerates OpenCode roots quickly through the original HTTP API. Sessions without a native mirror become `hydrating` and are listed immediately with title and workspace in the floating “Importing OpenCode” panel; a background queue then fetches full history and materializes one session at a time, removing its pending row and publishing it as a native DSH Session.
2. Clicking a pending session promotes it to the front of the queue and, when possible, aborts the current history fetch. Once ready, the corresponding native Session opens automatically. History is still fetched completely per session because the DSH native log is an append-only timeline and must not be polluted with fake placeholder turns.
3. Translate history into valid native DSH events and materialize it. Persist the mapping `ses_*` ↔ DSH Session UUID ↔ ACP session record. After all root sessions finish lazy import, the worker calls `listSessions` to discover OpenCode children and materializes them one at a time as low-priority native one-shot DSH subagent sessions. It appends `subagent/catalog` to the parent's native log and republishes parent/child summaries so the client projection and activity panel refresh.
4. When DSH sends a message, `src/opencode/execution.js` posts the prompt to the original service used by the TUI. If the model changes, it first updates that same OpenCode session. It then polls messages and forwards incremental updates as ACP-style stream events to DSH.
5. `src/opencode/mirror-worker.js` reads external OpenCode messages every ~1.5 seconds using a durable cursor. Settled turns are committed at complete turn boundaries; long live turns open a native DSH turn early and append steps in real time.
6. A global SSE subscription to `/api/event` watches `session.created` and `session.deleted`. Startup, reconnect and a 60-second reconciliation also cover events that may be missed while a stream is disconnected.

DSH auxiliary requests such as title generation, timeline summaries and compaction are answered locally on the DSH side. They do not consume OpenCode context or trigger local compaction of an OpenCode session.

## Live Import and Deletion

### New sessions

- **Started from DSH:** The option on the workspace/mode row is off by default and appears only for blank, unbound DSH drafts that have not sent a message. Workspace selection, drafts and the normal new-session flow are unchanged; no empty OpenCode session is created on click. Enabling it uses OpenCode's most recent/default model and forces one model-catalog refresh; if the catalog only advertises the synthetic `default`, it runs an ACP probe (`testAgent('opencode')`) to discover models before choosing, so no separate settings-page connection test is needed. When the model picker reads ACP models, a cache older than 5 minutes triggers a fresh probe **in the background** (reads immediately return the current cache and never block DSH model resolution or Agent turns), then publishes `models-updated`; a failed refresh keeps the stale catalog usable and retries only after 30 seconds to avoid repeatedly spawning subprocesses. The regular model picker can still select other OpenCode models. Disabling restores the previous DSH model. On the first message, the Host calls `POST /api/session` and lets **OpenCode generate its canonical `ses_*` id** (no custom id: OpenCode accepts them at creation but its provider/free-limit runtime rejects them). Each creation gets a durable one-time `creationId` stored in the session's `metadata.dshOpencodeNative`; if the create response is lost, reconciliation recovers the same root via that marker instead of creating a duplicate. The mapping to the DSH Session, cwd and ACP resume record is persisted before routing the message to the original service. Legacy invalid `ses_dsh…` mappings are rebuilt automatically on next use and the bad root is retired.
- A new root-session creation event enters the pending-import queue. OpenCode child sessions are never imported as top-level sidebar sessions; they appear under their parent's native subagent catalog and open read-only with their full mirrored history.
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
| New-draft OpenCode intent, previous DSH model, idempotent creation claim | `$DSH_HOME/opencode-native/new-sessions.json` |
| ACP configuration and resume records | `$DSH_HOME/acp-agents/` |
| DSH native mirror log | `$DSH_HOME/sessions/.../<dshSessionId>/session.v4.jsonl.zstd` |
| DSH projection cache | `$DSH_HOME/storages/session_projcache/sessions/<dshSessionId>.json` |
| Mirror diagnostic errors | `$DSH_HOME/opencode-native/mirror-errors.log` |

Original OpenCode data is never rewritten by this plugin. Sending messages still follows OpenCode's own permissions and model quotas. The original local OpenCode service owns the model catalog and authentication; the plugin does not duplicate your OpenCode login.

## Interface

The browser client `client.js` registers three surfaces: a small trailing badge on sidebar session rows (showing the dedicated icon for OpenCode native sessions), an `OpenCode 会话` creation option in the official `conversation.hero.options` list on the New Session row, and a floating “Importing OpenCode sessions” pending panel in `shell.overlay`. DSH's sidebar exposes no official slot for inserting placeholder rows into the native workspace list, so pending rows use a separate overlay instead of fake native Sessions. The panel sorts by latest OpenCode update time and shows only the five most recent rows by default; when more exist, an “Expand all” control reveals the full list inside a fixed-height scroll area. Clicking a pending row calls same-origin `/plugin/dsh-opencode-native/import-priority`; once ready, `uiWorkspace.openSession` opens it. The pending panel and badges read same-origin `/plugin/dsh-opencode-native/sessions`; the new-session option calls same-origin `/plugin/dsh-opencode-native/new-session-intent`. The current version has no separate settings page or input-box model picker, and does not add an `OC · ` title prefix. OpenCode children reuse DSH's built-in right-side **Subagents** activity panel with no custom client UI; expanding it and clicking a row opens the native read-only child conversation.

## Optional Environment Variables

| Variable | Effect |
|---|---|
| `DSH_OPENCODE_COMMAND` | Override the OpenCode executable path (used for ACP model-catalog/shell discovery) |
| `DSH_OPENCODE_NATIVE_EAGER` | Set to `1` to disable lazy loading and restore the startup full serial materialization pass |
| `DSH_OPENCODE_NATIVE_ONLY` | Comma-separated `ses_*` list limiting the first startup bootstrap pass; later SSE events still discover new root sessions |
| `DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT` | Maximum number of sessions materialized in the first startup pass; `0` or unset means unlimited |
| `DSH_OPENCODE_NATIVE_KEEP_MIRRORS` | Set to `1` so temporarily disabling the plugin does not hide/archive OpenCode mirror rows |
| `DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY` | Explicit import concurrency override (1–16). Defaults adapt to available logical CPUs and free memory: about half the cores and 1.5GB/15% memory headroom are reserved; roots use a heavier per-task estimate and subagents a lighter one, each capped at 4 slots and falling back to 1 under low memory |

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
