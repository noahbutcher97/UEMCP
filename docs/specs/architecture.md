# Architecture & Auto-Detection

> Source of truth for tool definitions: [tools.yaml](../../tools.yaml)

## Problem Statement (unchanged from v1)

Two identical copies of a third-party Unreal MCP server exist across the two target projects (Project A and Project B). The current system:
1. Crashes if editor isn't running (no Cowork support)
2. Duplicated code with one-line difference (5s vs 30s timeout)
3. Limited to 35 TCP commands — no Remote Control API, no offline tools
4. No auto-detection of which project is open
5. No asset creation beyond Blueprints and UMG widgets
6. Fragile connection with no graceful degradation

### Constraints
- **One editor at a time**: Typical usage. Auto-detection handles rare simultaneous case.

---

## Architecture Overview

```
┌───────────────────────────────────────────────────────────────────────────┐
│                   Centralized MCP Server (Node.js)                        │
│              UEMCP/server/server.mjs  (D:/DevTools/UEMCP/server/)         │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │                     Dynamic Toolset Manager                         │  │
│  │  Always-loaded: connection_info, detect_project, find_tools,        │  │
│  │                 list_toolsets, enable_toolset, disable_toolset,      │  │
│  │                 list_project_targets, attach_project,                │  │
│  │                 detach_project, refresh_project_context              │  │
│  │                                                                     │  │
│  │  16 toolsets (138 toolset tools) loaded on demand via find_tools    │  │
│  │  or enable_toolset. tools/list only returns active toolset tools.   │  │
│  │  ToolIndex: keyword search + alias expansion + stemming.            │  │
│  │  Auto-enable: find_tools enables matching toolsets automatically.   │  │
│  └────────────────────────────┬────────────────────────────────────────┘  │
│                               │                                           │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐                   │
│  │ TCP Layer    │  │ HTTP Layer   │  │ Offline      │                   │
│  │ (port 55558) │  │ (port 30010) │  │ Layer        │                   │
│  │              │  │              │  │              │                   │
│  │ UEMCP plugin │  │ Remote Ctrl  │  │ No editor    │                   │
│  │              │  │ API proxy    │  │ needed       │                   │
│  │ actors       │  │ remote-      │  │ offline      │                   │
│  │ blueprints-  │  │ control      │  │              │                   │
│  │   write      │  │              │  │              │                   │
│  │ widgets      │  │              │  │              │                   │
│  │ gas/material │  │              │  │              │                   │
│  │ + 10 more    │  │              │  │              │                   │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘                   │
│         │                 │                  │                         │
│  ┌──────┴─────────────────┴──────────────────┴────────────────────────┐  │
│  │                    ProjectContext + Connection Manager            │   │
│  │  - ProjectContext owns session-local .uproject attachment         │   │
│  │  - ConnectionManager owns transport/cache health for attachment   │   │
│  │  - Lazy connect (don't connect until first tool call)             │   │
│  │  - Graceful fallback (TCP55558 → HTTP → offline)                 │   │
│  │  - Health check caching with 30s TTL                              │   │
│  │  - Layer status feeds into list_toolsets availability              │   │
│  └───────────────────────────────────────────────────────────────────┘   │
└───────────────────────────────────────────────────────────────────────────┘
         │ stdio                              ▲
         ▼                                    │
┌─────────────────┐          ┌────────────────┴────────────────────────┐
│ Claude Code     │          │ Unreal Editor (when running)            │
│ or Cowork       │          │                                         │
│                 │          │ ┌────────────────────┐                  │
│ .mcp.json or    │          │ │ UEMCP Plugin       │                  │
│ desktop config  │          │ │ TCP:55558          │                  │
│                 │          │ └────────────────────┘                  │
│                 │          │ ┌─────────────┐  ┌────────────────────┐ │
│                 │          │ │ Remote Ctrl │  │ RC Components      │ │
│                 │          │ │ API :30010  │  │ (presets)          │ │
│                 │          │ └─────────────┘  └────────────────────┘ │
└─────────────────┘          └─────────────────────────────────────────┘
```

### Key Design Decisions

**D1: Node.js with `zod/v3`** — Matches jira-bridge, perforce, miro servers. Same SDK. Avoids Zod 4 crash.

**D2: Connection layers with lazy initialization**
- **TCP:55558** (UEMCP plugin): editor-backed live reads/writes, Blueprint/widget/actor tools, GAS assets, materials, animations, PIE, data assets
- **HTTP:30010** (Remote Control API): Reflection-based property/function access on any UObject
- **Offline**: Project file analysis — always works, no editor needed

**D3: Session-local project attachment** — ProjectContext attaches from MCP workspace roots only when the workspace topology is unambiguous. Ambiguous workspaces start management-only and require `attach_project`. Process inspection and plugin handshake are readiness checks, not attachment authority.

**D4: UEMCP owns the editor-side TCP bridge** — Current editor communication uses the UEMCP plugin on TCP:55558; Remote Control remains on HTTP:30010. Historical conformance-oracle documents are archival only and do not describe deploy requirements.

### Current TCP:55558 Contract

This document and `CLAUDE.md` are the current contract sources. [`tcp-protocol.md`](tcp-protocol.md) is an archival design snapshot and is not current runtime guidance.

- **Request path** — Node sends `{ type, params }` as a strict UTF-8 `Content-Length: <bytes>\r\n\r\n<body>` frame. The plugin produces one typed intake result and retains legacy compatibility for unframed JSON requests. Node request preflight and native request intake enforce the same 8 MiB request limit. Framed request intake and framed response decode enforce a 512-byte header limit.
- **Request member names** — The plugin rejects U+0000 in an object key at any depth before dispatch. Framed and legacy callers receive `MALFORMED_REQUEST` and a message identifying the unsupported character. Remove it from the key and retry. String values can contain U+0000. A literal backslash followed by `u0000` in a name is valid.
- When two names in one object differ only by case and the installed engine would store them as one field, the plugin returns `MALFORMED_REQUEST`. Give the fields distinct names before retrying. Repeated names with the same decoded spelling keep the last value. Names in separate objects are independent.
- **Time bounds** — Native intake measures from socket acceptance and applies an independent 2-second idle deadline and 10-second total deadline. Node combines its socket-inactivity timeout with an absolute Node deadline based on the caller's `timeoutMs`; trickling response bytes cannot keep the call alive beyond that absolute bound.
- **Listener health** — The internal wire request `{"type":"liveness","params":{}}` uses normal intake and framing. The listener answers from its port, process ID, monotonic clock and dispatch snapshot. A single worker dispatches all other commands (including `ping`) in arrival order. Up to 16 wait behind the active command. Excess commands receive `SERVER_BUSY`. Probes bypass this queue. A slow request still occupies intake until it completes or reaches its deadline.
- **Timeout diagnosis** — After a connected `RESPONSE_TIMEOUT`, Node opens one direct probe on the same port for up to the smaller of the command timeout and 1500 ms. The original error retains its code and details. Its `liveness.classification` records busy dispatch (command name, elapsed milliseconds and queue depth), closing editor, idle dispatch, unsupported plugin (`UNKNOWN_COMMAND`) or failed probe (error code). This snapshot describes dispatch at probe time. The timed-out command may still finish.
- **Response path** — The plugin sends one strict UTF-8, `Content-Length`-framed JSON response. Node accepts the framed response and retains legacy compatibility for unframed responses during deployment upgrades. There is no response cap in the wire contract; the caller deadline, memory, and framed-send deadline remain the practical bounds.
- **Error and log policy** — Rejected active intake attempts structured `MALFORMED_REQUEST`, `REQUEST_TOO_LARGE`, or `REQUEST_TIMEOUT` responses. Peer close, receive failure, and server shutdown are no-response outcomes. Stable Node `TcpTransportError.code` values are `REQUEST_TOO_LARGE`, `MALFORMED_RESPONSE`, `NO_RESPONSE`, `INCOMPLETE_RESPONSE`, `RESPONSE_TIMEOUT`, and `SOCKET_ERROR`. Native transport logs record only structural event/framing/byte/timing/reason/socket metadata and must not include raw bodies, params, JSON envelopes, or payload previews.
- **Shared proof surface** — Node and native contract tests share `plugin/UEMCP/Resources/Tests/tcp-transport-cases.json`. The descriptor declares Win64, Mac, and Linux, while the present evidence boundary is Win64-only runtime proof. Mac/Linux remain declared-unverified until each platform is built and exercised.

**D5: Dynamic toolsets with progressive disclosure** — `tools.yaml` declares 10 discovery/management tools plus dynamic project-scoped toolsets. Claude discovers tools via `find_tools` or `enable_toolset`; both block project-scoped toolsets until ProjectContext has an attached project. `tools/list` response only includes management tools plus active toolset tools.

---

## Project Attachment And Readiness

### Attachment Chain

```
MCP workspace roots
  ├─ exactly one direct .uproject → auto-attach
  ├─ exactly one immediate child project → auto-attach
  ├─ ambiguous/no project → unresolved management-only startup
  └─ user calls attach_project → session-local manual attachment
```

### Readiness Chain

After attachment, `connection_info(force_reconnect=true)` separates:

1. project attachment and offline file availability;
2. plugin deploy freshness;
3. editor process identity from full `.uproject` command-line paths;
4. TCP:55558 and HTTP:30010 reachability;
5. plugin `get_editor_state` identity proving transport ownership.

Live mutators require the attached project, non-stale deploy freshness, verified editor identity, and verified transport ownership. Raw port reachability alone is never enough; when deploy freshness is known stale, guarded live mutators return `DEPLOY_STALE`.

---
