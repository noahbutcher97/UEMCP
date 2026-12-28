# UEMCP backlog and triage

Reconciled 2026-11-07 against main through PR #64 (`1c61c24`), current source,
and the archived recovery evidence. This file is the active index; old checklists are not
completion evidence. Preserve IDs when moving work into a handoff or PR, and
replace the row with a completion link when it ships.

Status meanings: **verified** identifies inspected implementation or recorded
runtime evidence; **needs reproduction** preserves an older report without
claiming it was reproduced today; **advanced recovery candidate** means historical
implementation/execution evidence exists but current-main readiness is not yet
established; **deferred** requires the stated trigger.
All new runtime tests use UEMCP-owned hosts. Do not plant fixtures in external
projects. Historical rationale is retained in the [September notes preserved at PR #62](https://github.com/noahbutcher97/UEMCP/blob/15de65d5b04c717309fb4aaff228b0f8385d9791/docs/tracking/backlog.md).

The consumer reports dated 2026-12-01 to 2026-12-18 were rechecked against
source on 2026-12-22. Fixed ones are in the completed table with the limits of
their proof. Rows still in the retained table need a live editor, a native build
or a design. The reports came from UE 5.8 consumer projects running UEMCP 1.0.24
or 1.0.25, and their evidence is held privately by the owner. Their full text is
in this file's history at `32b2326`.

## Current work and next qualification

- [x] **TRANSPORT-53-NUL** — UE 5.3.2 dropped JSON string contents when
  the first decoded code unit was NUL. The repair preserves those contents in
  both framed and legacy requests. All seven native transport tests passed
  on UE 5.3.2, 5.6.1 and 5.8.4 Win64. A fresh installed UE 5.3.2 editor
  passed the original nine tests with the integrated package. Native change
  `651e80e`, integrated plugin at `8672b93`. After the passing run, the
  coordinator verified and removed the retained reproducer. [Qualification record](../../tasks/todo.md#core-correctness-results-2026-11-22)
- [x] **Transport object key identity.** Since `dfaad30`, framed and legacy
  intake refuse keys containing NUL
  and differently spelled sibling keys the engine would collapse. A corrected
  request succeeds. UE 5.3.2, 5.6.1 and 5.8.4 Win64 each passed 18 live wire
  checks and all seven native transport tests.
- [x] **Pawn fixture transaction ownership.** The old UE 5.3.2 fixture added
  four entries to editor Undo and retained the source node. Commit `ee3f848`
  gives the fixture its own history. Normal teardown and early return release the
  Blueprint and preserve an unrelated redo on all three engines. Five fresh UE
  5.3.2 content-only editors passed the original nine-case suite with the same
  project-built DLL.
- [ ] **Identify the writer if the UE 5.3.2 fixture GC crash recurs.** Matching
  Epic symbols and the two worker contexts identified the same failed read.
  During PawnGraphGuidWiring and AssignmentExecFrom, a validated mutable GC
  reference contained a null object when Unreal read its internal index. Both
  minidumps omit the memory at the original reference slot. The owner and
  writer remain unknown. On a recurrence in an owned editor, preserve a local
  full-memory dump (`run-native-tests.mjs --extra-arg -fullcrashdump`), the
  matching binaries and the automation log before retrying. Trace the slot
  back to its owner and compare it with the fixture and its transaction records.
  [Original package evidence](../../tasks/todo.md#core-correctness-results-2026-11-22)
- [x] **Isolate Blueprint handler fixtures from editor Undo.** Immediately
  before the old AssignmentExecFrom teardown, the caller's Undo history held
  the Blueprint, event graph, call node and assignment node in two transactions.
  Shared fixtures now release their own transactions and let ordinary GC
  respect other owners. A strong-owner regression failed on the former teardown
  and passed with the change. The historical dumps do not connect either
  recorded crash to these four objects.

| ID | Status | Work / acceptance |
|---|---|---|
| QA-1 | Owned actor and ordinary PIE slice passed; broader qualification open | Live MCP identity, actor writes/readback and two stop/next-operation cycles per engine passed on UE 5.3.2, 5.6.1 and 5.8.4 Win64. [Execution and limits](../owned-pie-lifecycle.md#live-stop-and-next-operation-check-2026-11-19) |
| QA-2 | Open qualification | Run the supported-engine compilation/runtime matrix for the new material graph surface. UE 5.8.3 Win64 D3D12/SM5 is verified; other versions/platforms and rendered appearance are not. |
| QA-3 | Open qualification | Desktop client/editor UI acceptance remains separate from the completed terminal-client and transport-isolation proof. Shared-directory concurrent asset edits are not made safe by port isolation. See [session isolation](../project-session-isolation.md). |
| QA-4 | Reproduced agent discovery friction | With an owned UE 5.3.2 editor running, Codex CLI 0.171.0 stopped after inspecting the saved Blueprint when only offline tools were enabled. With one hint about live tool discovery it authored, compiled and saved the requested node. Qualify recovery from this starting point without a hint, including editor identity verification and fresh-editor readback. Track whether the client actually sends a malformed input before claiming error recovery. |
| EN-32 | Main slice done; remainder deferred | Typed inputs, textures, parameters, more maths, and changing, disconnecting and deleting nodes are done (below). Remaining: material function instances, and layer/blend functions. Each needs a consumer task first. |

The November 27 release and consumer check are complete. The fixture ownership matrix passed 425 case executions in 28 editors, including the packaged UE 5.3.2 plugin. Units 25–29 qualified the selected saved RigVM and Chooser layouts. Unit 30 qualified a registered ticking-world workload on UE 5.9 Preview 2. The remaining EN-33 units cover rendering and workload recovery, followed by DR-3 cooked-package coverage. The historical UE 5.3.2 crash still has an open attribution item above. [Qualification results](../plans/fixture-lifetime-results.md) · [Unit plan](../plans/fixture-lifetime-and-coverage.md)

PR #62's graph edits/connections have verified Undo/Redo and save/restart
persistence. Function asset allocation is explicitly not undoable, propagation
is not one atomic reversible transaction, and transport timeouts leave unknown
outcomes. These are documented contract boundaries, not unreported passing tests.
See [the material-function contract](../specs/material-function-authoring.md).

## Product use versus test infrastructure

Normal-use priorities are reliable editor attachment, truthful mutation results,
PIE start/stop boundaries, useful asset/graph inspection and screenshots. QA-1,
BUG-3 and the relevant F-14/EN-28 reproductions directly protect those workflows.
Archived OWN fixture work is enabling coverage, not a prerequisite for every
normal session and not automatically more valuable than a requested feature.

For animation work, start by exercising the shipped `get_anim_graph` read on an
owned AnimBP with `include_node_properties`, `include_pin_topology` and
`include_pin_defaults`. The July 8 readback and July 12 pin-serialization plans
have implementations; their unchecked historical items are not proof of absence.
Create/rewire AnimGraph nodes is a separate potential authoring slice, explicitly
outside those read-only plans. Define a concrete user workflow before scheduling
it, with graph identity, schema validation, Undo, compile diagnostics and
save/restart verification. Keep Chooser row/result inspection separate.

## Work units and available paths

Use the [roadmap work-unit map](../../tasks/plan.md) to choose coherent slices
and the [starting-task list](../../tasks/todo.md) to see their completion gates.
The map replaces a single recommended sequence with independent reliability,
animation, authoring, inspection, developer-validation and delivery paths.
This backlog remains the source for status, IDs and evidence boundaries.

Units are not giant PRs or authorization to deploy. Select a bounded workflow,
include its own regression proof, and serialize heavy compilation/live-editor
work in owned hosts. Confirmed unsafe writes or silently widened mutations take
priority; archived fixture recovery is not a gate for unrelated product work.

## Scoped additions

| ID | Status | Work / acceptance |
|---|---|---|
| U5 | Interactive blend, Slot insertion, sequence-backed states and shared cached poses merged in PR #67 | The [animation authoring program](../plans/animation-authoring-program.md) covers AnimBPs, sequences, montages, timeline editing, supporting assets, rig/retarget/bake workflows and authoring feedback. UE 5.3.2, 5.6.1 and 5.8.4 passed the merged interactive workflows. On the local graph placement branch, agents can discover and place the exact pawn Enhanced Input binding and AnimGraph Sequence Player. The [qualification record](../plans/graph-action-placement-qualification.md) covers duplicate prevention, mapped input and sampled motion. The next character milestone connects the pawn state to the AnimInstance and evaluates the layered authored and procedural result. The [inspection and montage decisions](../plans/animation-inspection-and-montage-decisions.md) record the qualified read operation, timeline bounds and explicit section routing. Further rule expressions, procedural node families and layered bone masks require their own implementation and runtime proof. |
| AUD-1 | Recurring organization audit; baseline pending | Reconcile docs, roadmap, tool status, test ownership and retained linked checkouts and artifacts at slice closure and release checkpoints. |
| AUD-2 | Recurring research audit | Refresh decision-driving engine/API assumptions before implementation and after relevant changes; preserve historical evidence and record superseding decisions. |
| AUD-3 | Animation-focused source/revision review recorded 2026-11-19; broader baseline pending | Maintain a bounded primary-source watchlist and adopt/experiment/defer/reject findings. See [U12 audit policy](ecosystem-watch.md); peer runtime/CI and broader activity review remain unverified; no monitoring automation is configured. |

## Archived fixture recovery readiness

The 39 archived states are overlapping iterations, not 39 independent features.
Keep parent IDs OWN-1 through OWN-4; the suffixes below separate different gates.

| ID | Readiness and historical evidence | Remaining work before integration |
|---|---|---|
| OWN-1a | Advanced recovery candidate: archived late-callback notes reference an accepted frozen-v11 ordinary two-cycle PIE receipt. This pass read that reference, not a complete independently verified receipt chain. | Locate and match the exact source/build/live receipt, reconcile current transport and game-thread scheduling, then qualify owned author/fresh verify and two ordinary PIE cycles on the intended engine. |
| OWN-1b | Covered on Win64 UE 5.6.1 and 5.8.4 for guarded sessions: `UEMCP.PIEOwnership.TimedOutStart` lets a start time out while the game thread is held, then proves a stop with the same session ID retires it in either order and play never begins. | The case calls the game-thread marshal directly with a short wait, so a client timing out over TCP, and an unguarded `start_pie`, remain unproven. |
| OWN-2 | Integrated and qualified on Win64 UE 5.6.1: `run-world-fixture.mjs` authors a map, reads it back in a second editor, and checks both refusals. UE 5.3.2 and 5.8.4 build it and refuse both cases by name. | None for the 5.6 layout. Another package layout needs its own review of the reader. UE 5.7 was not run. [Contract](../world-fixture-native.md) |
| OWN-3a | Advanced recovery candidate: the archived data-flow qualification manifest records UE 5.6.1 author and separate-process reload passing with exit 0, source/asset/oracle hashes and cleanup results. | Verify referenced artifact availability and bindings (the manifest contains references outside the archive), reconcile the fixture and runner with main, and rerun on the integrated source. Historical success is stronger than an unexecuted proposal, but is not current-main qualification. |
| OWN-3b | Blueprint persistence fixture iterations retained; this review has not established a complete accepted execution chain for them. | Audit their source and receipts independently, choose the missing save/reload witness, and qualify its multi-process runner. Data-flow or material persistence proof must not be substituted. |
| OWN-4 | Details paging fixture: eight mocked API controls passed; the receipt explicitly says `nativeExecution: false`. | Qualify the Python-enabled owned-host fixture and actual editor/rendered paging behavior before treating it as usable runtime coverage. |

Local recovery index: `docs/audits/worktree-cleanup-2026-11-07/RECONCILIATION.md`.
The ignored `legacy-evidence.zip` contains the data-flow
`actual-byte-corpus/qualification-manifest.json` and Details
`fixture-controls-v2.json`; `retained-source/native-window-late-20261008-v1.zip`
contains `files/docs/owned-pie-late-callback.md`. The verified history bundle and
per-worktree patches preserve source recovery. These are local evidence pointers,
not public links or a substitute for checking the underlying receipts.

## Retained correctness and workflow reports

These entries are not all freshly reproduced. Reproduce the named behavior in
an owned fixture before implementing or declaring closure.

| ID | Status | Remaining scope |
|---|---|---|
| BUG-20 | Consumer observation on `2cf470bb`, UE 5.8.4. Cause unconfirmed | On two isolated editor launches, `connection_info` verified the editor identity and TCP ownership, while the local HTTP layer reported `timeout after 3000ms`. With the editor closed, the same HTTP port refused the connection. An HTTP timeout now names the request that timed out and whether the connection was made, so the next occurrence identifies the failing step. Not reproduced on an owned UE 5.8.4 host with plugin 1.0.26 (22 Dec 2026): both layers answered on the project ports in 141 ms. Remaining: a new occurrence, with the request its message names. |
| F-14 | Unreproduced in six ordinary live cycles across three engine versions | Every first query after `requested_stop` found zero PIE contexts, and every following editor write read back correctly. Teardown timing at acknowledgement and late callbacks remain open. [Per-engine results](../owned-pie-lifecycle.md#live-stop-and-next-operation-check-2026-11-19) |
| FText histories | Source-confirmed limitation; no current need found | `uasset-parser.mjs` still refuses FText HistoryType values beyond the supported cases, with an explicit reason. On 2026-12-22 none of 3,550 graph nodes read from a private UE 5.8 sample hit one. Add representative fixtures before extending decoding. |
| EN-8 P1/P6 | Refusal and bounded replies done; aliases open | Offline and TCP tools refuse undeclared arguments and list the accepted names, and `query_asset_registry` pages by response size. Remaining: ergonomic parameter aliases, if a caller needs them. |
| EN-8 P5 / EN-4 | Deferred capability | `find_blueprint_nodes` and the graph tools now return every node class, with the member reference it saves. Dedicated readers for MakeStruct/BreakStruct and selected math/comparison nodes remain; demand and fixtures determine the subset. |
| EN-8 P7 | Class-default wording done; other hints open | `read_asset_properties` says when an export was read to its end and saves no values. Remaining: per-tool offline-fidelity hints for other tools, where a caller has been misled. |
| Animation/Chooser residual | Product workflow validation / remaining readback design | `get_anim_graph` is shipped with state machines, states, transitions, slot names, layered-blend settings/branch filters and optional visual pin topology/defaults. Validate those existing reads on an owned AnimBP before defining missing fields. Chooser name-filter rows, disabled state, hard/soft asset results and fallback were verified live and from an explicitly exported snapshot on Win64 UE 5.9 Preview 2. Direct package mapping for supported name columns and hard/soft results matched 30 native selections on UE 5.8.4 and 5.9 Preview 2. Additional column/result types and static blend fields remain open. [Layout and workload coverage](../plans/workload-and-inspection-qualification.md) Runtime-evaluated blend output is not static graph readback. **2026-12-01 consumer reports:** (a) `find_blueprint_nodes` returns an empty success for AnimGraph nodes: see BUG-7. (b) Live `get_chooser_table` on the sample content's `CHT_RotationOffsetCurve` returned all eight rows but marked both enum filter columns unsupported (`b923432`, UE 5.8.4). (c) Offline `read_package_inspection` rejected a sample-content helper Control Rig's editor model version and the rotation-offset Chooser's saved row format (`35ab176`), so both need a live editor. An earlier offline read of the sample content's `CR_Biped_FootPlacement` could not show how it uses `contact_l/r`. (d) On UE 5.8 assets the offline reader refused every chooser table tried from the engine's animation sample, including the pose-search database family, with `UNSUPPORTED_CHOOSER_LAYOUT` (`d94f23b`). `raw-chooser-inspection.mjs` accepts only FortniteMain versions 268 and 273, and only Name and Bool columns; these tables also use Enum, FloatRange, PoseSearch and OutputStruct columns. `read_asset_properties` marks `ResultsStructs` and `ColumnsStructs` as `unsupported_instance_layout`, so there is no offline way to read their rows, filters and results. Compare with DR-2a's qualified layouts before extending. |
| OPS-9 | Inspect-only write gates for newer desktop clients | On 2026-12-26 on an owned Windows host at `eb72104`, `node server/deploy-uemcp.mjs plan --operation sync --json` classified Claude Code `2.1.358` (write gate `2.1.210`), Gemini CLI `0.73.0` (write gate `0.41.2`), and VS Code `1.150.0` (write gate `1.128.1`) as `unknown_newer` (`write_supported: false`, action `UNSUPPORTED_VERSION`) while Codex CLI `0.180.0` passed as `release_gated`. Remaining: in an isolated test checkout, first add each newer version to `RELEASE_GATES` (and any matching adapter gate check), because the contract test treats a version outside the gate as inspect-only and skips the adoption and no-op checks. For VS Code, also set `VSCODE_NATIVE_MUTATION_CHARACTERIZATION.version` (`server/deployment/adapters/vscode.mjs`, pinned in `server/test-client-adapters.mjs`) to the version under test, because the contract test compares it with the installed version. There, run the Windows installed-client contract (`UEMCP_INSTALLED_CLIENT_CONTRACT=1`, `server/test-installed-client-contracts.mjs`) against each version and verify settings guards and staged adoption/no-op replans. Release the wider gates only after that passes: update `RELEASE_GATES` in `server/deployment/client-contract.mjs` (and any matching adapter gate checks and the VS Code characterization) per [client adapters](../specs/client-adapters.md). |
| EN-49 | Consumer observation on UE 5.8 (`server/offline-tools.mjs`); source-confirmed unhandled struct | On 2026-12-26, offline `read_asset_properties` on Gameplay Camera rig assets from Epic's Game Animation Sample left `InstancedOverridablePropertyBag` values undecoded, so rig parameters such as camera distance and offsets could not be read without opening Unreal Editor. Source check on `main` (`f1de37b`): `buildStructHandlers()` in `server/uasset-structs.mjs` registers `/Script/CoreUObject.InstancedStruct` (`handleInstancedStruct`) but has no handler for `InstancedOverridablePropertyBag` (or `InstancedPropertyBag`), so the property is left undecoded. The missing handler is confirmed; the reported reason isn't: `server/uasset-parser.mjs` tries a tagged-property stream before it returns `unknown_struct`, and can return `struct_stream_incomplete` instead. Remaining: reproduce on an owned UE 5.8 fixture containing an `FInstancedOverridablePropertyBag` (and base `FInstancedPropertyBag` if shared), document the serialized StructUtils layout, implement bounded offline decoding (or explicit structured unsupported reasons for unhandled inner property types) in `server/uasset-structs.mjs`, and add synthetic package plus owned-host regression coverage. |
| BUG-23 | Consumer observation on UE 5.8 (`1.0.33`); source-confirmed ephemeral-port persistence | On 2026-12-26 on a Windows UE 5.8 host, repeated editor launches failed to bind the persisted UEMCP TCP port `50176` (`plugin/UEMCP/Source/UEMCP/Private/UEMCPModule.cpp:73`: `failed to bind port 50176 (another process may be listening)`) because Windows assigned `50176` inside its default dynamic ephemeral TCP range (`49152–65535`, verified via `netsh int ipv4 show dynamicport tcp` on two Windows hosts) to another local service (`tailscaled.exe`), and Hyper-V/WinNAT also reserves excluded blocks inside `49671–50792`. Source check on `main` (`4a1982c`): `configureProjectPorts()` in `server/configure-project-ports.mjs:75-86` calls `net.createServer().listen(0, '127.0.0.1')` when choosing ports automatically, which asks the OS kernel for an ephemeral port and persists it permanently in `Config/DefaultUEMCP.ini` and `Config/DefaultRemoteControl.ini` (`server/project-transport.mjs:5`). Remaining: allocate automatic persistent project ports from a non-ephemeral static range outside Windows's `49152–65535` dynamic range (and outside Windows excluded TCP ranges and defaults `55558`/`30010`), preserve explicit `--tcp-port`/`--http-port` overrides, and add regression coverage proving automatic selection never persists a port inside `49152–65535`. |
| EN-50 | Consumer observation on UE 5.8 (`1.0.33`); source-confirmed fixed `8 MiB` runner output cap | On 2026-12-26 on a Windows UE 5.8 host, a verbose diagnostic trace run invoked through `server/run-native-tests.mjs` hit the process runner's default `8 MiB` `output_limit` (`9.60 MB` partial editor log written before `taskkill` terminated `UnrealEditor-Cmd`, prior to `-ReportExportPath/index.json` export), and on 2026-12-27 a denser trace run hit even an ad-hoc `64 MiB` programmatic `createProcessRunner` injection (`68.86 MB` partial editor log, requiring `256 MiB`) because the CLI exposes no output-budget override flag. Source check on `main` (`66fada7`): `main()` in `server/run-native-tests.mjs:226` constructs `createProcessRunner({ defaultOutputLimitBytes: 8 * 1024 * 1024 })` (`server/deployment/process-runner.mjs:110-120,193-209`, which kills the descendant process tree once either stream exceeds `outputLimitBytes`), `parseRunnerArgs()` (`server/run-native-tests.mjs:31-58`) exposes `--timeout-ms` and `--extra-arg` but no CLI output-budget option, and `server/run-native-tests.mjs:356-367` passes no `outputLimitBytes` override and falls through to `loadReport()` (`REPORT_MISSING`, exit `4`) instead of reporting `result.status === 'output_limit'` explicitly. Remaining: add an explicit `--output-limit-bytes <n>` CLI option on `server/run-native-tests.mjs` (validated as a positive safe integer, documented in `--help` at `server/run-native-tests.mjs:229`, and forwarded to `runner.run(..., { outputLimitBytes })` while keeping `8 MiB` as the default), handle `result.status === 'output_limit'` with an explicit error message before `loadReport()`, and add unit coverage in `server/test-native-runner.mjs`. |
| BUG-17 | Diagnosis improved; needs reproduction in a live editor | Live `get_editor_state` returned `RESPONSE_TIMEOUT` during two active UE 5.8.4 PIE capture runs. A timeout now says whether the connection was never made, established without a reply, or cut off part-way. The plugin serves one connection at a time and runs every command, including `ping`, on the game thread, so the server alone cannot tell a busy game thread from a stuck listener. On an owned UE 5.8.4 host, 30 reads during an ordinary PIE session all answered, the slowest in 257 ms; recording load was not tested. Remaining: answer a liveness probe from the listener thread in the plugin, and test it under PIE recording load. |

Sources: [original animation audit](limitations-from-project-a-animation-audit-2026-06-18.md),
[follow-on queue with scope-to-commit correspondence](../superpowers/plans/2026-06-18-live-usage-follow-on-queue.md),
and [decision log](risks-and-decisions.md). Their old unchecked boxes do not
establish that an item is still open.

## Maintenance and enhancements awaiting a trigger

| ID | Remaining work | Trigger |
|---|---|---|
| QA-5 | Qualify registered workloads and direct package inspection on Win64 UE 5.7. Build the plugin on an owned 5.7 host, run the workloads, then compare reads of 5.7-authored RigVM and Chooser assets with Unreal. Record supported layouts and explicit refusals. | A supported project needs 5.7 coverage. The November 27 run had no 5.7 installation. [Engine matrix](../plans/workload-and-inspection-qualification.md#results-by-engine) |
| EN-33 | The registered ticking game world passed on UE 5.9 Preview 2. Units 31–32 remain open for rendered frame retrieval, interruption and recovery across the added modes. | Verify the rendered artifact and its association with the recovered job. [Workload contract](../specs/evaluation-jobs.md) · [Unit plan](../plans/fixture-lifetime-and-coverage.md#31-produce-a-verifiable-rendered-frame) |
| EN-3 | Compare agent configuration/tool coverage between projects | Recurring infrastructure drift. |
| EN-30 | DataAsset creation, nested numeric edits, whole FVector edits, indexed array edits and typed hard asset references verified on Win64 UE 5.8.4 and 5.9 Preview 2, including Undo/Redo and save/reopen. Gameplay ability and effect authoring is done (below); creating an attribute set is not, because it is a C++ class. | [Creation](../plans/editor-workflow-gaps.md#1-create-a-dataasset) and [nested field qualification](../plans/editor-workflow-gaps.md#2-edit-nested-dataasset-properties) |
| T-1b/c | Migrate remaining project-dependent tests/oracles to synthetic, engine or owned-host fixtures | CI portability or fixture drift. Existing owned runners are progress, not proof that all legacy dependencies are gone. |
| OWN-1 | Ordinary PIE recovery (OWN-1a) and late-callback proof (OWN-1b) | Follow the readiness and execution gates above; ordinary historical success must not be described as an entirely untested proposal. |
| OWN-2 | World map reader for package layouts other than UE 5.6 | A workflow needs saved-map layout proof on another engine. The UE 5.6 lane is [in place](../world-fixture-native.md). |
| OWN-3 | Advanced data-flow recovery (OWN-3a) and separately audited Blueprint persistence (OWN-3b) | Recover exact evidence first, then qualify the smallest current-source owned author/reload slice. |
| OWN-4 | Archived Python Details-paging fixture | Explicit Python-enabled owned-host workflow and rendered paging acceptance; pure PIE pixel normalization does not qualify it. |
| FX-1 | TMap Blueprint CDO owned-host fixture | A parser regression that synthetic coverage cannot represent. |
| EN-23 | Structured native duration reporting, per-tool cache metrics, connection/error lifecycle metrics, memory/rotation costs and final metric flush | Before a transport/cache performance decision. Wire timings and native hitch-duration logging already exist. |
| EN-22 | Supplemental editor event push over WebSocket | Measured cache/readiness/progress need; no transport rewrite scheduled. |
| DR-1 | Offline pin tracing beyond the current supported reader | Workflow pressure with a reliable sidecar/native oracle. |
| DR-2 | Full-fidelity graph-byte parsing | Architectural change; otherwise explicitly deferred, with editor/sidecar paths preferred. |
| DR-3 | Qualify inspection of cooker-produced packages, including stripped, split or unversioned data and IoStore containers. For the required format, compare fields retained by the cooker with the reader's output and identify any unavailable editor data. | A workflow needs inspection of a cooked artifact. Existing rejection tests use controlled changes to editor packages. [Package coverage](../plans/workload-and-inspection-qualification.md#caller-type-and-source-coverage) |
| Legacy follow-on proposals | Reassess FExpressionInput/FieldPath parsing, int64 VFX report, broad refactor and full 3F scope | Reproduce/define the remaining gap first. A narrow sidecar writer and save hook already exist. |

## Completed items removed from the active queue

| Work | Completion / qualification |
|---|---|
| OPS-8: Codex CLI `0.180.0` write gate | On 2026-12-26 the Windows installed contract passed with Codex CLI `0.180.0`: isolated adoption, native reads, staged creation and both no-op replans, with every real settings guard unchanged. The earlier drift was open Claude sessions writing their own counters to `.claude.json`, so the contract now guards its MCP fields. The contract had also staged under the system temp directory and missed that Codex leaves a `tmp` helper directory, which made a first install fail; that is fixed and covered. Claude Code `2.1.358`, Gemini CLI `0.73.0` and VS Code `1.150.0` were inspected only: their gates are unchanged. See [client adapters](../specs/client-adapters.md). |
| DR-2a · Saved RigVM, Chooser and native struct layouts | Saved RigVM models matched native observations on Win64 UE 5.3.2, 5.6.1, 5.8.4 and 5.9 Preview 2. The two newest engines also qualified Vector and bool bindings, embedded Choosers and external table references. The coverage matrix identifies the tested types and callers. [Qualification](../plans/fixture-lifetime-results.md#unit-29--embedded-and-external-chooser-results) |
| DR-2b: live RigVM runtime asset inspection | On the Win64 UE 5.9 Preview 2 owned host, Codex read both a `ControlRigRuntimeAsset` and a `ControlRigBlueprint` by their public package paths. An independent Unreal read matched their topology and pin defaults, including an unsaved runtime edit. The generic runtime regression also exercised missing editor data. [Qualification](../plans/workload-and-inspection-qualification.md#live-runtime-rig-inspection) |
| HY-1: fixture metadata isolation | Fixture-only stdio launcher; production registration remains enabled. Full rotation preserved both codename ledgers and the target registry byte-for-byte. |
| HY-2: Windows test shell selection | Explicit Git Bash resolution passes with the WSL launcher first on PATH; no environment workaround. |
| HY-3: CRLF hook token lists | Both hooks accept clean content and reject protected names with CRLF token files. See [test hygiene](../specs/test-hygiene.md). |
| OPS-2: historical worktree reconciliation | Four missing fixes recovered; 14 superseded snapshots identified; 39 proposal/evidence states preserved for OWN-1 through OWN-4. Local recovery bundle, per-worktree patches and decisions are in ignored `docs/audits/worktree-cleanup-2026-11-07/`. No existing test lane was removed. |
| Recovered Blueprint parents, PIE pixel alpha, management responses and mutation classification | [PR #64](https://github.com/noahbutcher97/UEMCP/pull/64). UE 5.8.3 build, 2/2 focused native cases and 15/15 Blueprint cases passed; rendered screenshots and consumer deployment remain unverified. |
| Extensionless map paths | [PR #56](https://github.com/noahbutcher97/UEMCP/pull/56). |
| UE material parameter APIs, override verification and FName casing | [PR #57](https://github.com/noahbutcher97/UEMCP/pull/57). |
| Full material parameter identities and layer/blend writes | [PR #58](https://github.com/noahbutcher97/UEMCP/pull/58). Names-only/global-only is not the current limitation. |
| Global parameter Undo and owned lifecycle runner | [PR #59](https://github.com/noahbutcher97/UEMCP/pull/59). |
| Owned MCP/HTTP material verification | [PR #60](https://github.com/noahbutcher97/UEMCP/pull/60). |
| EN-31: project/editor transport isolation | [PR #61](https://github.com/noahbutcher97/UEMCP/pull/61). Project ports and exclusive socket binding exist; the old claim of no configuration surface is retired. |
| Scalar material-function authoring and clean frame-context dispatch | [PR #62](https://github.com/noahbutcher97/UEMCP/pull/62). UE 5.8.3 host: Undo/Redo, positive compiled shaders, independent topology oracle, persistence, clean editor logs. |
| BUG-13: native test runner ignored `AdditionalPluginDirectories` | [PR #83](https://github.com/noahbutcher97/UEMCP/pull/83). `run-native-tests.mjs` now finds `UEMCP.uplugin` under `Plugins/` and each `AdditionalPluginDirectories` entry the way UBT does, and accepts the DLL in the plugin's own `Binaries/Win64` or, for an external plugin, the project's `Binaries/Win64`. Both consumer layouts (a) and (b) pass the preflight; a missing or unbuilt plugin still fails with a specific error. Qualified by server tests with fixture `.uproject` files; no editor run. |
| BUG-12: codename registrar filed generic folder names | [PR #84](https://github.com/noahbutcher97/UEMCP/pull/84). The generic-name filter in `server/project-hygiene.mjs` now skips container folders (worktrees, tests, temp, tmp, projects, samples and similar), compares names ignoring case, spaces, hyphens and underscores, and skips dot folders. The parent folder is still registered, so a named wrapper above a generic project folder stays covered (D124). Names registered before the fix stay in a checkout's ledger until deleted by hand. Qualified by server tests for attach and for setup/sync registration. |
| BUG-4, BUG-8: UE4 package summaries and failed reads | Summary fields are read by file version, from UE4 504. A property that could not be read is `unread`, never reported as a class default. `test-package-versions.mjs`. |
| BUG-5, BUG-15, BUG-16, EN-34, EN-38, EN-39, EN-40, EN-42, EN-44, EN-47: saved property values | Object-path numbers, enum and text maps, instanced structs, animation, retargeting, physics-constraint and sequencer values decode or name an exact unsupported reason. `structs_at_defaults` lists structs that save no field. Checked on private sample packages; tests use generated packages, not an editor oracle. `test-package-versions.mjs`, `test-level-and-export-answers.mjs`. |
| BUG-7, BUG-10, BUG-14, EN-41, EN-43, EN-48: offline Blueprint and animation graphs | Every node class is returned with its owning graph, nested state and transition graphs are addressable, and unreadable nodes or links are reported instead of looking unlinked. BUG-14's nodes already read correctly on `2cf470b`; an old server process is the likely cause of that report (inference). `test-blueprint-graph-coverage.mjs`. |
| BUG-9: over-budget RigVM inspection | Returns the graphs that fit, marks the reply partial, and accepts `graph_path` to read one graph. |
| BUG-11, BUG-18, EN-35, EN-36: level, registry and export listings | Actor transforms come from the saved root component and name what they are relative to; `classPackage` is the package that holds the class; scan limit and paging are reported separately; exports list their object flags; class names match in short and path form. `test-level-and-export-answers.mjs`. |
| BUG-19: command scripts started through a directory link | The entry-point check compares real paths. Tested with links; the test also runs in hosted Windows CI. `test-cli-entry.mjs`. |
| BUG-6, BUG-21: ports and readiness | Layer status names the port in use and where it came from, warns when the project's ports changed, and `wait_for_editor` names the remaining step before live tools. A wait overtaken by an attachment change and a stale plugin build are reported too. Checked live on an owned UE 5.8.4 host with project ports. |
| EN-28 residual: image output paths | `take_screenshot` and `get_asset_preview_render` share the capture tools' path check. Plugin 1.0.26 builds for UE 5.8.4 Win64 and passes its 75 native tests; on that live host an outside path returned `CAPTURE_PATH_OUTSIDE_PROJECT`, a failed write returned `FILE_WRITE_FAILED`, and nothing was written outside the project. Tool errors now show their code. |
| EN-45: compiler warning C4701 | The vector parameter starts at zero. The UE 5.8.4 Win64 build of plugin 1.0.26 has no compiler warning. |
| Two more C4701 warnings on UE 5.3.2 | Two parsed numbers in the data-asset and material-graph handlers start at zero. Plugin 1.0.27 builds without a compiler warning on UE 5.3.2, 5.6.1 and 5.8.4 Win64. |
| Preview render timeout | The first `get_asset_preview_render` of an editor session took 27.9 s on that host and used to fail at 10 s, and so did the call queued behind it. It now gets 60 s, and a render written to disk is never answered from the cache. |
| OPS-4, OPS-5, OPS-6: setup reports | `verify-deploy` reports a missing project as `PROJECT-MISSING` and still checks the others. Setup reports whether Claude Code has approved the project server; it never approves it. `connection_info.server` gives the commit and build digest and says when a restart is needed. |
| EN-8 P3: reverse references and call-site search | `find_asset_referencers` ([PR #76](https://github.com/noahbutcher97/UEMCP/pull/76), [contract](../specs/offline-asset-references.md#offline-fidelity-what-the-scan-cannot-see)) lists referencers. `find_blueprint_nodes_bulk` with `member_name` lists the Blueprints that call a function; it now also covers level Blueprints and accepts `/Game`. `test-blueprint-graph-coverage.mjs`. |
| EN-46: Control Rig graph editing | `find_rigvm_node_types`, `edit_rigvm_graph` and `compile_rigvm_asset` ([contract](../specs/tool-surface.md#editing-a-rig-graph)). A native test covers batch edits, eight refusals with rollback, Undo/Redo, a variable getter and compile on UE 5.8.4 Win64. Creating variables, functions, collapsed graphs, bones, controls or new rig assets stays out of scope until a task needs it. |
| EN-30 and EN-8 P2/P4: gameplay abilities and effects | `get_gameplay_asset` decodes modifiers, cues, tags and components; `create_` and `modify_gameplay_ability` and `_effect` write them ([contract](../specs/tool-surface.md#gameplay-abilities-and-effects)). The same section says how to look at a running effect. |
| EN-32: material graph editing | `create_material_expression` adds 38 kinds with typed settings; `set_material_expression`, `delete_material_expression` and `disconnect_material_input` change a graph, and refuse to break a function pin that has callers ([contract](../specs/material-function-authoring.md#changing-a-graph)). |
| BUG-22: capture of a background asset editor | With several assets open, `capture_asset_editor` failed without saying the tab was hidden, and the Details tools returned the row count of an old layout. They now return `TAB_NOT_VISIBLE`, and `list_asset_editor_tabs` reports `is_visible`. Without a `tab_id`, the capture prefers a visible tab. |
| EN-1: size filtering for registry queries | `query_asset_registry` takes `min_size_bytes`, `max_size_bytes` and `sort_by: size`, over the saved file size. |
| EN-5: declared parameters versus handler reads | `test-tool-parameter-reads.mjs` follows each plugin command's code and fails when a declared parameter is never read. It found `resolution_x` and `resolution_y` on `take_screenshot`, which were accepted and ignored; they are removed, and `get_viewport_screenshot` takes a size. |
| BUG-3: compile errors from `add_blueprint_timer` | Verified locally, 2026-11-19. |
| Editor crash when a request arrives during shutdown | [PR #100](https://github.com/noahbutcher97/UEMCP/pull/100), plugin 1.0.33. A waiting call returns `EDITOR_CLOSING` and its unstarted work is cancelled. On UE 5.8.4 Win64, requests sent while the editor closed crashed 1.0.32 in 4 of 4 launches and 1.0.33 in 0 of 4; closing fell from about 32 s to 3 to 4 s. `UEMCP.ThreadMarshal.StopReleasesWaitingCalls` passes there. |
| EN-37: saved import tables and dependencies | [PR #76](https://github.com/noahbutcher97/UEMCP/pull/76). |
| OPS-1, OPS-3: 1.0.24 release and first UE 5.9 consumer check | Published at `35ab176`, 2026-11-27; the UE 5.7 target was excluded by the owner. |

Older shipped EN/BUG items remain in the historical snapshot and Git history.
Do not carry them forward as active work merely because an old plan has an
unticked checkbox.
