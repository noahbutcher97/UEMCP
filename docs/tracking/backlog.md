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
| EN-32 | Deferred capability | Extend scalar material functions with typed vector/texture inputs and nodes, more math, function instances, layer/blend functions and safe interface edits. Choose one workflow-driven slice with its own host oracle, Undo and persistence gate. |
| OPS-3 | Published to `origin/main` on 2026-11-27 at `35ab176` | Both UE 5.6 installs and the UE 5.9 preview install passed deployment verification. The owner excluded the UE 5.7 target from this release. |
| OPS-1 | Verified on one UE 5.9 Preview 2 consumer project, 2026-11-27 | UEMCP 1.0.24 from `bea82ed` loaded on Win64 CL 60738873. Codex CLI 0.172.0 attached to the expected editor. The saved Control Rig Blueprint and Unreal agreed on all four models, 27 nodes and 31 links. A fresh client retrieved a completed 180-step Chaos joint measurement by ID with the matching input package digest. DR-2b records the separate owned runtime asset qualification below. [Owned-host results](../plans/workload-and-inspection-qualification.md) |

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
| OWN-1b | Implemented proposal with offline controls: late-callback injection is explicitly separate from the accepted ordinary PIE run. Its notes require fresh native validation. | Review the serial supervisor, compile the exact integrated source and prove real timeout, receipt-thread fencing, callback exclusion and post-editor drainage in a fresh process. Ordinary PIE success does not discharge this gate. |
| OWN-2 | Engine-specific World reader/authority proposal, with historical evidence references and UE 5.6 package-layout assumptions. | Reconcile the exact source and receipts, review engine compatibility and exact-request discovery, then qualify author/separate-reload behavior. No completion percentage assigned. |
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
| BUG-3 | Fixed and verified locally, 2026-11-19 | On a real compiler error, `add_blueprint_timer` returns `COMPILE_FAILED` with `compiled=false`, `compiled_ok=false` and `requires_compile=true`. A rejected BeginPlay link preserves the ghost and its comment and removes the new timer nodes and callback graph. A successful retry reports `enabled_ghost=true`. `TimerFailures` and `GhostBeginPlayEnabled` reproduced the defects before the fix on UE 5.8.4. All 15 `native-blueprint` cases passed after the fix on the owned UE 5.3.2, 5.6.1 and 5.8.4 Win64 hosts, with zero skips. [Native regressions](../../plugin/UEMCP/Source/UEMCP/Private/Tests/UEMCPBlueprintHandlerTests.cpp) |
| F-14 | Unreproduced in six ordinary live cycles across three engine versions | Every first query after `requested_stop` found zero PIE contexts, and every following editor write read back correctly. Teardown timing at acknowledgement and late callbacks remain open. [Per-engine results](../owned-pie-lifecycle.md#live-stop-and-next-operation-check-2026-11-19) |
| FText histories | Source-confirmed limitation | `uasset-parser.mjs` still rejects unsupported FText HistoryType values beyond the supported cases. Add representative fixtures before extending decoding. |
| EN-28 residual | Needs reproduction | Check output-path confinement for `take_screenshot` and `get_asset_preview_render`; the dedicated editor-capture tools already confine their output. |
| EN-8 P1/P6 | Needs reproduction | Unknown-parameter rejection, ergonomic aliases and bounded asset-registry output. Historical report: a misspelled path filter silently widened the query. |
| EN-8 P3 | Reverse references shipped in [PR #76](https://github.com/noahbutcher97/UEMCP/pull/76) (merged 2026-12-08); call-site search open | `find_asset_referencers` lists the saved packages that depend on a package, or on each package under a folder, with the editor closed: hard, soft or build kind, the editor's saved used-in-game flag, class and unreferenced filters, paging and a `scan_complete` flag that turns false when a package could not be read. It matched UE 5.8.4's asset-registry referencers for 12 of 13 owned and synthetic packages. On a 4,064-package UE 5.8 consumer project a first scan took 1.0 s and a repeat 0.18 s (measured, OS file cache warm). What a header scan cannot see, such as assets loaded by name at runtime, is listed in the [contract](../specs/offline-asset-references.md#offline-fidelity-what-the-scan-cannot-see). Remaining: project-wide call-site search (which Blueprints call a given function) has no design yet. |
| EN-8 P2/P4 | Partly implemented | Subobject traversal exists. Remaining report asks for GameplayEffect cue/component decoding and a runtime spawn/reference summary or documented recipe. |
| EN-8 P5 / EN-4 | Deferred capability | Graduate MakeStruct/BreakStruct and selected math/comparison K2Nodes into supported inspection; demand and fixtures determine the subset. |
| EN-8 P7 | Needs re-triage | Editor-requirement metadata exists. Define and add useful per-tool offline-fidelity hints rather than claiming the old request is wholly absent. |
| EN-37 | Shipped in [PR #76](https://github.com/noahbutcher97/UEMCP/pull/76) (merged 2026-12-08); consumer report 2026-12-07 on `da45bc1` | `list_asset_imports` returns a saved package's import rows (class package, class, object, outer, package, used-in-game flag) with paging, and its hard, soft, build and `/Script` dependencies, with the editor closed. With the editor's script-package skip applied, its dependencies matched UE 5.8.4's asset registry for 12 of 13 owned and synthetic packages ([contract](../specs/offline-asset-references.md)). `read_package_inspection` pointed at an ordinary asset, or called without `kind`, now names `list_asset_imports` in its error. Through MCP both cases were already tool errors (`isError`); the uncaught throw in the report came from a direct `executeOfflineTool` caller. Remaining: no UE 5.3 to 5.7 fixture exercises this tool. |
| EN-38 | Consumer report, 2026-12-07, on `da45bc1`; reported as unsupported, not dropped | `read_asset_properties` on an AnimMontage marks `BlendOut` (`unknown_struct`, `/Script/Engine.AlphaBlend`) and `Notifies` (`complex_element_container`, `AnimNotifyEvent` array) unsupported, so notify windows can't be read offline. `get_montage_full` reads both through the editor. Add decoding when an offline workflow needs it, with an owned-host montage oracle. |
| BUG-12 | Consumer report, 2026-12-07, on `67ee58e`; source-confirmed | The codename registrar files generic folder names as private codenames. `server/project-hygiene.mjs` `registerProjectCodenames` registers the attached project's folder **and its parent**, and `SKIP_LITERALS` lacks common container names. Attaching to a project at `<root>/worktrees/<name>` registered `worktrees`; a parent named `Tests` would register `Tests`. Each then blocks every commit that mentions the word (case-insensitive substring), so unrelated commits are refused and contributors reword around it. Fix the cause: register the parent only when it is itself a project wrapper (for example it holds the `.uproject`'s sibling `Config/`), or skip generic container names (`worktrees`, `tests`, `temp`, `tmp`, `projects`, `samples`), with a test per case. |
| BUG-13 | Consumer report, 2026-12-07, on UEMCP 1.0.24 `6db27cc` | `server/run-native-tests.mjs:204` builds the plugin binary path as `<project>/Plugins/UEMCP/Binaries/...` and ignores the `.uproject`'s `AdditionalPluginDirectories`. A project that loads UEMCP from another plugin directory gets exit 2, "plugin DLL not built", although the DLL is built there. Resolve the plugin through the descriptor's plugin directories. Workaround: the engine's own `-ExecCmds="Automation RunTests ..."`. |
| BUG-14 | Consumer report, 2026-12-08, on 1.0.24 (`6db27cc`); not yet reproduced on `main` | **Saved pin values of ordinary call nodes are unreadable offline (empty, flagged).** In a sample-content character Blueprint, `bp_show_node` on two `K2Node_CallFunction` nodes in function graphs (a `SetBodyModifierGravityMultiplier` call and an `InvokeControlProfile` call) returns `pins: []` with `not_available: ["pin_block", "pin_defaults"]`. `inspect_blueprint_inputs` with `graph_name`, `node_id` and `source: "saved"` on the first returns `saved.status: "pin_data_unavailable"`. Expected: the saved input defaults and links, here the gravity value and the profile name the graph passes. The editor was closed, so the live route wasn't tried. The consumer also saw the node's reported `node_guid` (`BA6FD67E…`) differ from its serialized `NodeGuid` property (`7ed66fba…`). Possible causes (inference, from source at `67ee58e`): `bp_show_node` fills pins only when that GUID keys a topology entry (`server/offline-blueprint-tools.mjs:1028-1035`), and `inspect_blueprint_inputs` reports `pin_data_unavailable` when the pin-block parse is malformed or yields no GUID or no pins (`:880-881`). Acceptance: on an owned fixture with call nodes in a function graph, both tools return the saved input pins with their defaults and links; where the pin block can't be decoded, the reply names the reason (GUID mismatch, malformed block) instead of an empty pin list. |
| EN-39 | Consumer report, 2026-12-01, on server `b615f49`; reported as unsupported, not dropped | A `UserDefinedEnum`'s `DisplayNameMap` (a map with text values) returns `map_value_type_unsupported`, so a sample-content movement-mode enum's display names can't be read offline; the consumer recovered them from a T3D export. Acceptance: map properties with text values decode for a `UserDefinedEnum`, checked against an owned enum fixture. |
| EN-40 | Consumer report, 2026-12-15, UEMCP 1.0.24 at `6db27cc`; reported as unsupported, not dropped | `read_asset_properties` on a PhysicsAsset's `PhysicsConstraintTemplate` export returns `DefaultInstance` as `unknown_struct` (`ConstraintInstance`, 1309 bytes). The named `ProfileHandles` decode, but not the live instance, so an offline read can't tell which bones a constraint joins (`ConstraintBone1`/`ConstraintBone2`) or its `ProfileInstance` settings (`bEnableProjection`, limits, drives). Acceptance: `ConstraintInstance` decodes those fields, checked against an owned physics-asset fixture with a known constraint. |
| BUG-15 | Consumer report, 2026-12-15, UEMCP 1.0.24 at `6db27cc`; source-confirmed unchanged on `main` (`813fec9`) | `query_asset_registry` sets `truncated` for two different reasons: the scan cap (`hitMaxScan = files.length >= maxScan`, `server/offline-asset-tools.mjs:167`) and limit/offset paging (`allMatches.length > offset + limit`, line 253). The response has no field saying which. The docs disagree: the comment at lines 123–125 and `tools.yaml:185` say it means `max_scan` was hit, and the comment at line 129 says "capped by limit". A caller that sees `truncated: true` can't tell whether to page or raise `max_scan`. Acceptance: separate `scan_capped` and `has_more` fields, `truncated` kept as their OR for compatibility, comments and `tools.yaml` aligned, and a fixture test for each case. |
| EN-41 | Consumer report, 2026-12-15, UEMCP 1.0.24 at `6db27cc`; source-confirmed unchanged on `main` (`813fec9`) | `query_asset_registry` has no compact output. The only size control is `verbose=false`, which drops tag values over 1 KB (`offline-asset-tools.mjs:220–231`). Every match still carries its other tags, and `limit` goes up to 2000 (line 143). A consumer query returned about 300 KB, more than the client's output limit. Precedents in other offline tools: `list_level_actors` `summarize_by_class` and `read_asset_properties` `max_bytes`. Acceptance: a count-only mode (counts by class), a tag opt-out or tag-key list, and a `max_bytes` budget that stops early and reports `has_more`, each covered by a fixture test. |
| EN-42 | Consumer report, 2026-12-15, UEMCP 1.0.24 at `6db27cc`; source-confirmed unchanged on `main` (`813fec9`) | Clean plugin builds warn MSVC C4701 (`Vector` may be uninitialized) at `plugin/UEMCP/Source/UEMCP/Private/BlueprintHandlers.cpp:916`. `FVector Vector;` (line 899) is declared with no initializer. On read, every path to line 916 either assigns it through `FDefaultValueHelper::ParseVector` / `InitFromString` or returns, so it is a false positive (inferred from those engine APIs, not read in engine source). Acceptance: initialize to `FVector::ZeroVector` and confirm the warning is gone from a clean Win64 build. |
| Animation/Chooser residual | Product workflow validation / remaining readback design | `get_anim_graph` is shipped with state machines, states, transitions, slot names, layered-blend settings/branch filters and optional visual pin topology/defaults. Validate those existing reads on an owned AnimBP before defining missing fields. Chooser name-filter rows, disabled state, hard/soft asset results and fallback were verified live and from an explicitly exported snapshot on Win64 UE 5.9 Preview 2. Direct package mapping for supported name columns and hard/soft results matched 30 native selections on UE 5.8.4 and 5.9 Preview 2. Additional column/result types and static blend fields remain open. [Layout and workload coverage](../plans/workload-and-inspection-qualification.md) Runtime-evaluated blend output is not static graph readback. |

Sources: [original animation audit](limitations-from-project-a-animation-audit-2026-06-18.md),
[follow-on queue with scope-to-commit correspondence](../superpowers/plans/2026-06-18-live-usage-follow-on-queue.md),
and [decision log](risks-and-decisions.md). Their old unchecked boxes do not
establish that an item is still open.

## Maintenance and enhancements awaiting a trigger

| ID | Remaining work | Trigger |
|---|---|---|
| QA-5 | Qualify registered workloads and direct package inspection on Win64 UE 5.7. Build the plugin on an owned 5.7 host, run the workloads, then compare reads of 5.7-authored RigVM and Chooser assets with Unreal. Record supported layouts and explicit refusals. | A supported project needs 5.7 coverage. The November 27 run had no 5.7 installation. [Engine matrix](../plans/workload-and-inspection-qualification.md#results-by-engine) |
| EN-33 | The registered ticking game world passed on UE 5.9 Preview 2. Units 31–32 remain open for rendered frame retrieval, interruption and recovery across the added modes. | Verify the rendered artifact and its association with the recovered job. [Workload contract](../specs/evaluation-jobs.md) · [Unit plan](../plans/fixture-lifetime-and-coverage.md#31-produce-a-verifiable-rendered-frame) |
| EN-1 | Asset-registry min/max size filtering | Asset-size audit workflow. |
| EN-3 | Compare agent configuration/tool coverage between projects | Recurring infrastructure drift. |
| EN-5 | Automated YAML parameter declarations versus handler reads | Next schema-drift recurrence or focused maintenance slice. |
| EN-30 | DataAsset creation, nested numeric edits, whole FVector edits, indexed array edits and typed hard asset references verified on Win64 UE 5.8.4 and 5.9 Preview 2, including Undo/Redo and save/reopen. GAS authoring remains open. | [Creation](../plans/editor-workflow-gaps.md#1-create-a-dataasset) and [nested field qualification](../plans/editor-workflow-gaps.md#2-edit-nested-dataasset-properties) |
| T-1b/c | Migrate remaining project-dependent tests/oracles to synthetic, engine or owned-host fixtures | CI portability or fixture drift. Existing owned runners are progress, not proof that all legacy dependencies are gone. |
| OWN-1 | Ordinary PIE recovery (OWN-1a) and separate late-callback proposal (OWN-1b) | Follow the readiness and execution gates above; ordinary historical success must not be described as an entirely untested proposal. |
| OWN-2 | Archived World map reader/authority proposals | Review the UE 5.6 package-layout assumptions, engine matrix and exact-request discovery before integrating author/separate-reload coverage. |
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

Older shipped EN/BUG items remain in the historical snapshot and Git history.
Do not carry them forward as active work merely because an old plan has an
unticked checkbox.
