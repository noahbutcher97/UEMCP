# Owned PIE lifecycle qualification

## Live stop and next-operation check (2026-11-19)

With plugin source tree `5ace74b4808b`, the UEMCP-owned UE 5.8.4 Win64 fixture completed two
ordinary viewport PIE cycles through the MCP stdio server. The editor ran
offscreen with D3D11. Deployment reported `ALL-SYNC`. The editor process,
project path and loaded map `/Game/OwnedPIE/U2a` matched the MCP identity.

The probe spawned a camera on the empty owned map, moved it through MCP and
read its transform back. During each cycle it verified the camera by name,
class, transform and time dilation in the single standalone PIE world. It then
called `stop_pie` and immediately issued `get_pie_session_state` over the same
MCP session, with no intervening request, delay or retry.

| Cycle | First query sent after stop reply | First query returned after stop reply | First observed state | Following editor write and readback (XYZ) |
|---|---:|---:|---|---|
| 1 | 0.046 ms | 154.0 ms | Stopped, zero PIE contexts | `[144, 272, 528]` |
| 2 | 0.039 ms | 70.1 ms | Stopped, zero PIE contexts | `[160, 288, 544]` |

Both stop replies carried `was_running=true` and `requested_stop=true`.
Both subsequent state replies carried `default_pie_instance=-1` and an empty
context list. The probe restored the camera's original position, deleted it,
confirmed its absence and observed the final stopped state. The editor log
records two world creations and teardowns. The editor exited with code 0.
The first setup run stopped before PIE because the probe read the outer MCP
envelope. The corrected run read its `result` field.

The timings measure client calls. They establish the first externally observed
state in these two runs. The exact instant of teardown relative to the stop
reply and the late-callback scenario remain unqualified.

### UE 5.3.2 and 5.6.1 qualification

Both Win64 hosts ran the same two-cycle MCP probe on the BUG-3 plugin. All 102
staged plugin files matched the checkout of the same plugin tree. The disposable
hosts used the matching retained UEMCP fixture module, checked against its
manifest, with current isolation settings. The probe verified the editor PID,
project path and map over TCP. Each cycle verified the camera in its PIE world
and read back the editor write after stop. Each editor exited with code 0.

| Engine | First state reply after stop acknowledgement, cycles 1 / 2 | First observed state in both cycles | Following editor write and readback, cycles 1 / 2 |
|---|---|---|---|
| UE 5.3.2, CL 29314046 | 26.4 / 26.5 ms | Stopped, zero PIE contexts | `[144, 272, 528]` / `[160, 288, 544]` |
| UE 5.6.1, CL 44394996 | 187.9 / 66.8 ms | Stopped, zero PIE contexts | `[144, 272, 528]` / `[160, 288, 544]` |

The separate `native-blueprint` run passed all 15 cases on each engine with
zero skips. UE 5.3.2 logged one warning during `TimerFailures` when it looked
for `/Script/PCG.PCGSettings`. The initial 5.3.2 live setup stopped before PIE
because `LevelEditorSubsystem.new_level` accepts a single argument on that
version. The one-argument fixture setup completed both cycles with the same DLL.

### Start that times out (2026-12-22)

`UEMCP.PIEOwnership.TimedOutStart` holds the editor's game thread until a guarded
start gives up waiting, then frees it. If the stop ran first, the late start is
refused with `PIE_SESSION_RELEASED`. If the late start ran first, the stop that
followed it cancels the queued request before play begins. Plugin 1.0.28 passed
on Win64 with the rest of the native suite: UE 5.6.1 (74 passed, 3 labelled skips)
and UE 5.8.4 (76 passed, 3 labelled skips). UE 5.3.2 was not run. The case waits on the plugin's own game-thread hand-off, not on a TCP client.

### Win64 plugin packaging

The first UE 5.3.2 `BuildPlugin` run stopped in UnrealHeaderTool because two
installed Marketplace plugins supplied duplicate headers. A separate copy of
the same engine build with `Engine/Plugins/Marketplace` excluded reached UEMCP
compilation and exposed a missing declaration for `MD_Surface`. Including
`MaterialDomain.h` directly in `MaterialGraphAuthoring.cpp` fixed that error.

The stock `test-plugin-build-matrix.ps1` then packaged plugin tree `f71e84bc2cef`
on UE 5.3.2, 5.6.1 and 5.8.4 for Win64. All three packages contained
`UnrealEditor-UEMCP.dll` and `Resources/Tests/tcp-transport-cases.json`.
The fixture matched the repository SHA-256 on each engine
(`28d405cb631090087c86f71ac4819a91494d9bc00290e64c42e242b7e2a00710`).

Each packaged DLL then ran the same 15 Blueprint automation tests in an owned
project on its matching engine. All 45 cases passed with zero skips. UE 5.3.2
logged the `TimerFailures` PCG warning described above. An initial 5.3.2 host
configuration disabled the engine's default plugins and exited before automation
when `WorldPartitionHLODUtilities` could not load. The passing runs used the
engine's default built-in plugins.

## Offline runner

`owned-pie-lifecycle-offline` is an additive engine-free profile. It exercises a
two-cycle runner through the real `ProjectContext` and `ConnectionManager` using
an injected responder. It does not prove that Unreal started, stopped, or returned
the actor state. All existing profiles and native/consumer obligations remain.
The historical cloud patch and its reported counts are not inputs to this work.

```powershell
cd server
node run-rotation.mjs --test-profile owned-pie-lifecycle-offline --json
npm test
```

The runner verifies idle PIE and the typed `PIE_NOT_RUNNING` response. Each
cycle uses a fresh session UUID and records the ownership epoch returned by the
editor. It requests viewport PIE, observes one standalone runtime world, and
repeats start with the same UUID to verify that the editor keeps the first
session. It checks a known actor and the `ACTOR_NOT_FOUND` response for an
independently absent name, requests a guarded stop, and verifies release and
zero runtime contexts. It repeats the complete cycle twice.
Actor name, full class path, location, rotation, scale and `InputPriority`
must match the supplied oracle exactly. World package path, preserved UWorld
object name, default instance and standalone net mode are also checked.
`InputPriority` is saved per actor and survives a construction rerun. Time dilation
resets to 1 there, so it cannot identify an authored actor.

The native source contract is `EdgeCaseHandlers.cpp` (PIE handlers and actor
serialization) and `MCPResponseBuilder.cpp` (success/result and typed top-level
error envelopes). Unreal's `World.cpp::DuplicateWorldForPIE` retains the source
UWorld name; `PlayLevel.cpp` prefixes its package through
`ConvertToPIEPackageName`. For `/Game/OwnedPIE/Lifecycle`, instance zero therefore
has `world_name: Lifecycle` and
`world_path: /Game/OwnedPIE/UEDPIE_0_Lifecycle.Lifecycle`.

## Adapter contract

Construct `createOwnedPieTransport` with a dedicated `ConnectionManager`, attached
`ProjectContext`, `verifyOwnedHost`, and `reconcileOwnedSession`. Use a single owner and do not
share this manager with unrelated command dispatch. Project generation and
canonical project identity are captured at construction. Live mutation readiness
is required for every call in this owned lifecycle, including observations.
The owner must establish real editor/transport identity and deploy freshness;
the offline helper's fake handshake is not native proof.

Each call requires an absolute Unix-millisecond `deadlineAt`. All commands bypass
the result cache. The manager's optional synchronous `beforeDispatch` hook runs
after queue waiting; `deadlineAt` reduces the wire budget by queue residence and
prevents an expired queued command from dispatching. Readiness is checked both at
dispatch and after a successful response. Original transport errors survive
readiness loss. Calls on the adapter cannot overlap.

Start each cycle with `get_pie_ownership({session_id})` and record the returned
`ownership_epoch`. Automated start and stop calls carry both `session_id` and
`expected_ownership_epoch`. The adapter uses the distinct native verbs
`start_pie_owned` and `stop_pie_owned` and verifies the echoed ID, ownership
state and epoch. Unsupported plugins fail during preflight. A different epoch
identifies a new editor ownership registry and ends the operation.

A start or stop timeout can leave an editor operation pending. Transport
failures, malformed acknowledgements, post-dispatch readiness loss and unknown
server errors lock the adapter and retain its ProjectContext mutation guard.
The adapter recognizes typed pre-mutation rejections for missing editor,
invalid arguments, an occupied editor and a retired token. Late replies leave
the adapter locked.

Both owner callbacks receive `{deadlineAt, timeoutMs, signal, identity,
generation}`. Verification also receives `oracle`. Reconciliation receives
the original `reason`, `ambiguity`, and the `session_id` and
`ownership_epoch` for any attempted PIE start. Callbacks must honor the deadline
and signal. A locally expired wait can leave a remote command in flight.

A deadline failure after verification starts locks the adapter, even if the
verifier ignores cancellation or later settles. Reads, start/stop and another
verification are rejected. A deadline already expired before invocation leaves
an unused adapter open. Verification does not create a mutation guard.
Reconciliation first waits for that verifier to settle, then invokes the owner
callback under the same absolute deadline. Settlement alone is not drainage.
If the wait expires, the adapter remains locked and later settlement cannot
invoke reconciliation; the coordinator must handle remaining work out of band.

`verifyOwnedHost` is read-only. It must hold/validate the coordinator's exclusive
lease, confirm the exact attached project and owned loaded map, validate the
independently authored oracle and absent probe, and confirm one in-process
standalone client with simulation disabled. Return exactly the positive facts:

```js
{ owned: true, mapPath: oracle.mapPath, missingActorAbsent: true, standalone: true }
```

The out-of-band `reconcileOwnedSession` callback drains outstanding transport and game
thread work. When it receives a session UUID, it uses `stop_pie` with that
UUID and the expected ownership epoch. This retires a pending start even
when the editor receives stop first. Read the status again with the same UUID.
Preserve a foreign session, including one with the same PIE instance or world
path. An epoch change or lost ownership evidence requires the coordinator to
handle the old operation. Keep the native receipts with the callback result.

For a session-scoped reconciliation, return the UUID and epoch actually
verified alongside the three positive ownership and drainage facts.

```js
{ owned: true, stopped: true, pendingOperationsDrained: true, session_id, ownership_epoch }
```

Here `stopped` describes the requested session. If verification failed before a
start was attempted, the callback receives no session UUID. It checks the host
lease and drains its outstanding verification work without issuing a PIE stop.
The three positive facts suffice for that case. A wrong UUID, changed epoch,
unverified drainage or callback timeout leaves the adapter locked. Successful
reconciliation releases the mutation guard and closes the adapter.

When the adapter is still open after an attempted start, the runner can issue
a bounded, guarded stop even before the first runtime world appears. It checks
both the ownership registry and runtime state before declaring normal cleanup
complete. Ambiguous dispatch through a locked adapter requires out-of-band
reconciliation. A known replacement survives cleanup. Failure preserves the
original error and completed cycles in `error.cleanup` and `error.events`.
The local wait is bounded by the main budget plus up to two cleanup budgets.

## Native queue handoff

Only the assigned native coordinator may execute this lane. The source worker
does not launch/build/sync the host, load maps, change editor settings, author
assets, or clean native resources. Queue prerequisites:

1. Exclusive coordinator lease for the owned project/editor/transport and exact
   source/deployment receipts. No concurrent host mutation by other workers.
2. An owned saved map already loaded. Supply its exact `/Game/...` package path.
   PIE must initially be stopped, with zero active contexts and default instance
   `-1`. Pending prior starts/stops must already be drained.
3. An independently authored static actor in that map. Record its exact name,
   full class path, location, rotation, scale, and nonzero `InputPriority` in an
   oracle before invoking the runner. Disable movement, physics, gameplay or
   construction behavior that changes these values. Use exactly representable
   transforms where possible. Do not derive expected values from the runtime
   command being tested.
4. A distinct actor name independently confirmed absent from the entire runtime
   map. This is the negative actor probe.
5. One in-process PIE client, net mode `Standalone`, no simulation or extra
   worlds. The runner sends `mode:'viewport'` with its UUID and expected ownership epoch. **Do not use `mode:'standalone'`**:
   the current handler selects `NewProcess`, outside this runtime world lane.
6. Implement the bounded owner callbacks above. If reliable pending-operation
   drainage cannot be established, reconciliation must fail and retain ownership
   for manual coordinator recovery; do not report native qualification passed.

Coordinator integration (library only; no native launch CLI is provided):

```js
import { createOwnedPieTransport } from './server/owned-pie-transport.mjs';
import { runOwnedPieLifecycle } from './server/owned-pie-lifecycle.mjs';

const adapter = createOwnedPieTransport({
  projectContext, connectionManager, verifyOwnedHost, reconcileOwnedSession,
});
const result = await runOwnedPieLifecycle({
  adapter,
  oracle: {
    mapPath, name, class: actorClassPath, location, rotation, scale,
    InputPriority, missingActorName,
  },
  timeoutMs: 30000, cleanupTimeoutMs: 10000, pollMs: 25,
});
```

Retain source SHA/diff identity, engine version, plugin/deployment identity,
project/map/actor authoring receipts, ownership verification, command/response
transcript with deadlines, both cycle results, and final stopped/drained evidence.
Keep fake responder execution and native execution distinctly labelled.
Classification: **retain: partial**. This does not retire any legacy, consumer,
network PIE, native, stability-sampling, or multiworld test obligation.
