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

The 2026-12-01 consumer reports (BUG-4 to BUG-7, EN-34, EN-35, OPS-4,
OPS-5 and the dated notes on EN-8 and the Animation/Chooser row) come from
two UE 5.8 consumer projects running UEMCP 1.0.24 (`6db27cc`, `b923432`,
`35ab176`, `b615f49`). None was reproduced on an owned host. Source line
references were checked against main at `da45bc1`. Consumer evidence is
held privately by the owner.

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
| EN-8 P1/P6 | Needs reproduction; 2026-12-01 instance source-confirmed | Unknown-parameter rejection, ergonomic aliases and bounded asset-registry output. Historical report: a misspelled path filter silently widened the query. **2026-12-01 consumer report (silent):** `query_asset_registry {"name_contains":"hand","limit":60}` returned 112,912 characters (1,647 lines), over the client's token limit, and `{"name_contains":"fist"}` returned 262,772. `name_contains` is not a declared parameter (`tools.yaml` `query_asset_registry`), and the tool does not set `strict_arguments`, so the schema drops the key without error (`create-uemcp-server.mjs:284`). The calls ran unfiltered. Separately, `limit` caps rows, not bytes: `read_asset_properties` on an IK Rig's root export without `max_bytes` returned 123,062 characters. Acceptance: an undeclared key is refused with the accepted names; registry and property reads have a default response byte budget with an explicit `truncated` field; a compact mode drops tag blobs. **2026-11-30 friction (not silent):** a caller missed that `find_blueprint_nodes` stopped at its default `limit` of 100 and hid four matching calls. `truncated` and `total_matched` were already returned at `6db27cc` (`offline-blueprint-tools.mjs:192-208`). Consider a top-level note when a default limit truncates. |
| EN-8 P3 | Needs reproduction / capability design | Project-wide reverse references and call-site search, with discoverable tools and explicit offline fidelity. |
| EN-8 P2/P4 | Partly implemented | Subobject traversal exists. Remaining report asks for GameplayEffect cue/component decoding and a runtime spawn/reference summary or documented recipe. |
| EN-8 P5 / EN-4 | Deferred capability | Graduate MakeStruct/BreakStruct and selected math/comparison K2Nodes into supported inspection; demand and fixtures determine the subset. |
| EN-8 P7 | Needs re-triage | Editor-requirement metadata exists. Define and add useful per-tool offline-fidelity hints rather than claiming the old request is wholly absent. **2026-12-01 consumer report (misleading):** `read_asset_properties` on a project DataAsset whose ~20 UPROPERTYs are all at their C++ defaults returned `properties: {}`, `property_count_total: 0` and `unsupported: []`. The data is correct, since tagged properties are delta-serialized, but it reads like a decode failure. Acceptance: when an export decodes cleanly with no serialized properties, say so, for example "all values at class defaults; CDO values are not available offline". |
| Animation/Chooser residual | Product workflow validation / remaining readback design | `get_anim_graph` is shipped with state machines, states, transitions, slot names, layered-blend settings/branch filters and optional visual pin topology/defaults. Validate those existing reads on an owned AnimBP before defining missing fields. Chooser name-filter rows, disabled state, hard/soft asset results and fallback were verified live and from an explicitly exported snapshot on Win64 UE 5.9 Preview 2. Direct package mapping for supported name columns and hard/soft results matched 30 native selections on UE 5.8.4 and 5.9 Preview 2. Additional column/result types and static blend fields remain open. [Layout and workload coverage](../plans/workload-and-inspection-qualification.md) Runtime-evaluated blend output is not static graph readback. **2026-12-01 consumer reports:** (a) `find_blueprint_nodes` returns an empty success for AnimGraph nodes: see BUG-7. (b) Live `get_chooser_table` on GASP's `CHT_RotationOffsetCurve` returned all eight rows but marked both enum filter columns unsupported (`b923432`, UE 5.8.4). (c) Offline `read_package_inspection` rejected the GASP Echo Helpers Control Rig's editor model version and the rotation-offset Chooser's saved row format (`35ab176`), so both need a live editor. An earlier offline read of GASP's `CR_Biped_FootPlacement` could not show how it uses `contact_l/r`. Compare with DR-2a's qualified layouts before extending. |
| BUG-4 | Source-confirmed limitation; consumer report 2026-12-01 | **UE4 package summaries (partly silent).** `readPackageSummary` reads `LocalizationId`, `PersistentGuid`, `SearchableNamesOffset` and the preload-dependency fields at every file version (`uasset-parser.mjs:380`, `:409`, `:427`, `:460-461`). The engine writes them only from UE4 516, 518, 510 and 507 on, and 518-519 packages add a 16-byte `OwnerPersistentGuid` after `PersistentGuid` that is not skipped. Marketplace animation packs saved at 513, 516, 517, 518 and 519 (legacy version -7) failed with `truncated read`. One 518 map misread its header without throwing, so some failures are silent. On a 516 pack, `get_asset_info` threw the raw `The value of "offset" is out of range. It must be >= 0 and <= 120736. Received -15_437_135_620` (inferred to be the same misalignment, since version gating fixed that pack). A 504 pack (legacy -6) could not be read at all. A consumer gated the reads in memory: 513/516/517 then reached exactly `nameOffset`, 6,170 packages that already parsed gave identical rows, and all newly parsed imports resolved. `get_asset_info`'s asset-registry tag block still fails for UE4 packages, because `readAssetRegistryData` assumes the UE 5.6 layout (`uasset-parser.mjs:771-803`). Acceptance: owned UE4-format fixtures at 504, 513, 516, 518 and 519 parse to `nameOffset`, with class and tags agreeing with Unreal; an unsupported version fails with "unsupported package version X", not a raw range error. |
| BUG-8 | Consumer report 2026-12-01; needs reproduction in an owned fixture | **A failed package read is reported as class defaults (silent).** When the package summary can't be parsed (the UE4 file-version failures in BUG-4), `read_asset_properties` still lists every requested property with `"status": "not_serialized_default"`, alongside `property_count_total: 0` and an unsupported `__stream__` entry (`unexpected_preamble`). A caller reading the per-property status sees the class default where no value was read. Seen on 1.0.24 by two consumers (2026-12-01, UE4 v516-era animation packages). Caller workaround: treat `property_count_total == 0` together with an unsupported `__stream__` as unknown. Acceptance: when the stream or summary can't be read, the tool returns an error or marks each requested property `unread` (never `not_serialized_default`), with a fixture that exercises an unreadable summary. Independent of fixing BUG-4's parser. |
| BUG-9 | Consumer report 2026-12-01; source-confirmed budgets | **An over-budget RigVM inspection returns nothing.** `read_package_inspection` with `kind: rigvm` on a large sample-content foot-placement Control Rig throws `RIGVM_INSPECTION_LIMIT` at `max_pins` 16 and at the 4096 ceiling. The budgets are fixed per asset (4096 pins, 1024 nodes, 4096 links, 128 graphs, 256K text; `server/rigvm-package.mjs:24-35,52,106,110,125`). Over budget, the call returns no partial graph, no paging and no counts, and the exception escapes the dispatcher. So a supported-version rig that is merely large can't be read offline at all. Seen on 1.0.24 (`b615f49`). Acceptance: an over-budget inspection returns a structured partial result (per-graph summaries and counts, with the first N nodes or pins and a truncation flag) or supports paging by graph, and the error is caught and returned as a tool error rather than escaping. Related to the version rejections in the Animation/Chooser residual row. |
| BUG-10 | Consumer report 2026-12-01; reproduced on unmodified sample content | **Anim-graph nodes have no pins or links offline, so linked layers read as unlinked (silent).** (1) `bp_show_node` on an `AnimGraphNode_LinkedAnimLayer` in a sample-content character AnimBP returns `class_name: "AnimGraphNode_LinkedAnimLayer"` with `pins: []`, on all five linked-layer nodes the unmodified asset ships with. The editor shows each with an input pose pin and an output Pose pin, both linked. (2) As a knock-on, a node wired to a layer node shows `linked_to: []` on that pin. For example, a Slot node whose Source comes from a layer node's Pose reads as unlinked. Plain node-to-node links in the same graph read correctly (Slot.Source → StateMachine.Pose, with node and pin GUIDs). (3) `bp_find_in_graph` returns `nodes: []` with `total_nodes_in_graph: 2` on an anim layer graph, even with no class filter. `bp_neighbors` returns `node_not_found` for anim-graph node export indices. Both appear limited to the K2 node set (`SKELETAL_K2NODE_CLASSES`); related to BUG-7. Likely cause (inference): linked-layer pins are created from the layer's function signature (`CreateCustomPins`), which the offline pin-block parse doesn't decode. (4) A second consumer, with a T3D export as ground truth: in the AnimGraph, `bp_neighbors` on an `AnimGraphNode_OffsetRootBone` returns `outgoing_count: 0` with `not_available: []`, but its Pose output links to an `AnimGraphNode_LinkedAnimLayer`; and `bp_neighbors` on the layer node returns `node_not_found` although `bp_show_node` finds it. (5) The same applies to K2 nodes outside the skeletal set. In a 6-node function graph (enum getter → `K2Node_Select` → `K2Node_CommutativeAssociativeBinaryOperator` → result), `bp_find_in_graph` returns `total_nodes_in_graph: 6`, `total_matched: 4` with `not_available: []`, omitting the Select and AND nodes. The getter's output reads `linked_to: []`; `bp_trace_data` from it returns `sinks: []`; `bp_neighbors` returns 0/0; and `bp_trace_data` from a listed CallFunction node returns `node_not_found`. Mechanism (sourced, `server/offline-blueprint-tools.mjs:39-55`, `:677`, `:460-462`): nodes outside `SKELETAL_K2NODE_CLASSES` are skipped without being listed in `not_available`, so edges to them vanish from their neighbours' replies. Suggested: list skipped node classes and counts in `not_available` (or return them as class-identity-only nodes), and mark any pin whose `LinkedTo` targets a skipped node as `unresolved_link`, not as no link. Version: plugin manifest 1.0.24, server `b615f49`. (6) A third consumer report, 2026-12-08, on 1.0.24 (`6db27cc`): in a project AnimBP, `bp_show_node` on an `AnimGraphNode_LinkedAnimGraph` node returns no pins, and the Slot node it feeds shows no link on its output, so the graph's evaluation order can't be read offline (the consumer inferred it from node positions). This widens (1) from linked-layer nodes to linked-anim-graph nodes. (7) A report of 2026-12-01 on 1.0.24: Slot and layered-blend nodes are readable only live, through `get_anim_graph`; no offline tool returns their settings, so the consumer verified an anim-graph change by a runtime comparison instead. Acceptance: anim-graph nodes, including linked-layer and linked-anim-graph nodes, return their pins and links; or the reply states "pins unsupported for this node class" rather than an empty list that reads as "unlinked". The graph tools count and return non-K2 nodes. The Slot and layered-blend settings that `get_anim_graph` reads live (slot name, blend settings, branch filters) are readable offline, or the offline reply names `get_anim_graph` as the route. |
| BUG-11 | Consumer report 2026-12-01 | **`list_level_actors` returns `transform: null` and the wrong `classPackage` for Blueprint actors (silent).** On a test level with 13 placed actors, three instances of a project Blueprint character return `{"className": "<BP>_C", "classPackage": "/Script/Engine", "transform": null}`. Native actors in the same reply (PlayerStart, a floor mesh) carry transforms. In PIE the same actors stand at known locations. Likely: the root component is inherited from the Blueprint class, so the transform lives on a component template the reader doesn't resolve, and `classPackage` reports a native ancestor's package instead of the Blueprint's (inference). Version 1.0.24. Acceptance: Blueprint actors return their root transform (or `transform_unresolved` with a reason) and their own class package. |
| EN-36 | Consumer request 2026-12-01 | **`list_asset_exports` could return each export's object flags.** The reply has class, outer and serial size but not `ObjectFlags`, so whether an asset carries e.g. `RF_Standalone` (which garbage collection keeps only while the editor is running, a source of bugs that appear only outside the editor) can't be checked offline. Acceptance: a decoded flag list per export (e.g. `["RF_Public","RF_Standalone"]`). |
| BUG-5 | Needs reproduction | **Soft object path name suffix.** A consumer audit reported that offline `read_asset_properties` showed a project Blueprint's PhysicsAsset reference as `<Name>_1` where the asset and the runtime load are `<Name>`. This is the audit's inference: `formatFName` applies the standard Number-1 rule (`uasset-parser.mjs:860-862`), and the soft-path handler was not traced. Reproduce with an owned soft reference to an asset with no numeric suffix, and compare with Unreal. |
| BUG-6 | Labels source-confirmed; stale-port routing reproduced 2026-12-01 | **Which editor is this session talking to? (misleading).** `connection_info` names the layers `tcp-55558` and `http-30010` whatever ports are configured: the layer keys are fixed (`connection-manager.mjs:38`, `:677-678`). On 2026-12-01, a project set to 55560/30012 showed `tcp-55558` and `http-30010`. The tool's own error text said `TCP:55560 SOCKET_ERROR`, and after connecting, the `http-30010` layer reported the owner process of the editor actually listening on 30012 (netstat confirmed 55560/30012). On a machine running two editors, this suggests another session's editor. A second consumer reported that a session started before its project's port change kept 55558/30010, the other editor's ports, until restarted. Reproduced 2026-12-01 13:27 UTC: a session attached since 2026-11-30 15:45 UTC reported ports 55558/30010 with `source: "session"`, configured tcp/http `null` and `identityMismatch: false`, and the tcp-55558 layer "available", while its project was configured for different ports. So the session did not pick up the project's current ports, and the identity check did not flag the mismatch. Attach re-reads the project transport (`connection-manager.mjs:773`) and checks editor identity (`:1093-1105`), so whether a live call reached the wrong editor or was refused is unverified. `configure-project-ports.mjs` does not update `.mcp.json`, so its port variables are set by hand or with `verify-deploy --regenerate-mcp-json`. Acceptance: `connection_info` shows each layer's actual port and its source (session or project); it warns when the session's ports differ from the attached project's config; a test covers non-default ports. Related: EN-31, QA-3. |
| BUG-7 | Source-confirmed limitation; consumer reports 2026-12-01 | **`find_blueprint_nodes` returns an empty success for node classes outside its supported set (silent).** (1) On GASP's Mover sandbox character, the reply counted 8 `K2Node_EnhancedInputAction` and 4 `K2Node_GetInputActionValue` nodes under `nodes_out_of_skeletal` and returned none of them. The count shows the nodes exist, but nothing says the class is unsupported. The consumer answered "which input action does this Blueprint read" with `read_asset_properties` by export name instead. (2) `{"node_class":"AnimGraphNode"}` on a project AnimBP whose anim graph holds a custom C++ anim node returned `total_skeletal: 2`, `total_matched: 0` and `nodes_out_of_skeletal: []`. The reader skips any class not starting with `K2Node_` (`offline-blueprint-tools.mjs:157`), so anim-graph nodes are neither matched nor counted. Unsupported K2Node classes are counted but not returned (`:158-161`), as `tools.yaml` documents. Acceptance: a `node_class` outside the supported set is refused, or the reply says it is unsupported and names the route (`read_asset_properties` by export, or `get_anim_graph`); non-K2 graph nodes are counted. Returning Enhanced Input nodes is demand for EN-8 P5 / EN-4. |
| EN-34 | Needs reproduction; reason strings source-confirmed | **Offline animation data.** These have different causes; don't assume a shared fix. (a) **Skeleton:** `read_asset_properties` on a marketplace pack's UEFN mannequin Skeleton returned `properties: {}` with `unsupported: [{"name":"__stream__","reason":"unexpected_preamble","size_bytes":7}]`, so there is no bone list or ref pose offline. `size_bytes` holds the preamble byte's value, not a size (`uasset-parser.mjs:1173-1179`). (b) **Tracks:** no offline tool decodes bone tracks or root motion (travel, yaw, bone transforms, footfalls). Consumers sample poses headlessly with editor Python instead. (c) **Notifies and curves:** `Notifies`, `AuthoredSyncMarkers`, `AnimNotifyTracks` and `RawCurveData` report `complex_element_container`, so only their presence is known, not names or times. (d) **IK Rig and retargeter:** IKRigDefinition `RefPoseGlobal` and IKRetargeter `RetargetDefinition.BoneChains` are unsupported, so forward axis, units and chain mapping can't be checked offline. (d, addition) A consumer report of 2026-12-01 (needs reproduction; call and response not recorded): an IKRetargeter's `RetargetOps`, an InstancedStruct array, can't be read offline either; the consumer dumped it from a headless editor instead. (e) **Pose search:** a scan of an older project read 302 PoseSearchDatabase assets and failed on 308 (errors not kept). The scan stopped at the 20,000-file `max_scan` cap, which was reported. Acceptance, per asset type: decode against an owned-fixture oracle (for example Skeleton bone names, parents and ref pose matching Unreal), or return a specific unsupported reason naming the asset type and field. |
| EN-35 | Consumer report 2026-12-01 | **Class name forms.** `get_asset_info` returns `objectClassName` only as a script path (`/Script/Engine.AnimSequence`). A consumer script that post-filtered on short names skipped every UE5 asset without error; the silent miss was in the caller. `query_asset_registry` already accepts short names (`offline-asset-tools.mjs:196-203`). Acceptance: also return the short class name, or document the form next to `class_name`. |
| OPS-4 | Needs reproduction | **`verify-deploy` and a missing project.** When the machine-wide `.uemcp-targets.json` lists a project that is no longer on disk, the default run fails as a whole (any non-SYNC verdict exits 1, `verify-deploy.mjs:16-17`). A consumer had to use a one-project targets file. Acceptance: a missing project folder gets its own verdict and does not fail the other targets, or the summary names `--profile` as the way to narrow the run. |
| OPS-5 | Needs reproduction | **Project MCP approval for unattended sessions.** `setup-uemcp.bat` writes `.mcp.json` (`setup-uemcp.bat:7-20`) and does not check Claude Code approval. Remote Control and other unattended sessions cannot show the approval prompt, so a consumer session ran without UEMCP until `enabledMcpjsonServers: ["uemcp"]` was added to local settings. The deployment CLI's Claude adapter already classifies `PENDING_APPROVAL` (`deployment/adapters/claude.mjs:849-864`). Acceptance: setup reports pending approval and the settings line that fixes it, or writes local approval with consent. |
| OPS-6 | Source-confirmed (manifest history); consumer report 2026-12-01 | **The version number does not identify capability.** `manifest.json` reads 1.0.24 at `6db27cc` (2026-11-26, no evaluation jobs) and at `b10baae` through `b615f49` (2026-11-27 to 11-30, with the evaluation jobs from `b10baae`). Two consumers on "1.0.24" were running different capability sets, and a consumer audit wrongly called a downstream doc stale because it compared version numbers. Acceptance: bump the version (or add a build identifier reported by `connection_info` and the deployed plugin) whenever a release adds or removes a tool or capability, and record the change in release notes so consumers can tell releases apart by version alone. |
| OPS-7 | Reproduced on Win64, UE 5.8.4 | The native test runner checks only `Plugins/UEMCP/Binaries/Win64/UnrealEditor-UEMCP.dll`. In a project using `AdditionalPluginDirectories`, the editor loaded UEMCP from the project-level `Binaries/Win64` directory. The runner on `6db27cc` stopped before launching the editor. On `da45bc1`, the same project returned exit code 2 from `--dry-run` at lines 250-251 of the native runner. Acceptance requires a successful preflight for both layouts and a clear failure when the module is genuinely absent. |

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
