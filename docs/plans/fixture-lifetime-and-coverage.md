# Fixture lifetime, package inspection and headless execution

Implementation plan from `1af891c`, following [Units 10–20 and their qualification](workload-and-inspection-qualification.md). Run **21–24 first**, then **25–29 (DR-2a)**, **30–32 (EN-33)**, **33–36 (DR-3)** and **37 (integration)**. The [execution checklist](../../tasks/todo.md#fixture-lifetime-and-deferred-coverage) records sign-off and the [qualification results](fixture-lifetime-results.md) record the observations and review findings.

## What the crash evidence supports

On UE 5.3.2 the old assignment fixture left two transactions in the editor's Undo history holding the Blueprint, event graph, call node and assignment node. Ordinary teardown also invalidated a Blueprint while another owner held a strong reference. Commit `b5c2715` fixed those behaviors in the Blueprint handler fixture. Two retained crash dumps identify a null object in a validated GC batch during teardown. Neither contains the original slot's memory. The writer is unknown. [Backlog and dump disposition](../tracking/backlog.md#current-work-and-next-qualification)

Track **fixture ownership** and **historical crash attribution** separately. The first has an observable contract for every affected caller. Close it when Unit 24 passes. Close the second only when evidence identifies the responsible write and an independent replay demonstrates the causal repair. If the original crash does not recur, carry that entry forward and start DR-2a after Unit 24. A fresh crash suspends the affected qualification run while its evidence is preserved and assessed.

## How each unit closes

1. The implementer records the starting revision, affected callers, a representative user or fixture action, an expected observation and a negative control. Run the baseline before editing. For new capabilities, record the existing refusal or missing result.
2. The implementer delivers the smallest complete change through the normal caller and supplies the commands, fixture identity and observations. A different reviewer chooses a second case, inspects the implementation and independently runs the challenge named in that unit. Unreal's native/editor/runtime observations supply the comparison for a UEMCP result. Two clients reading the same decoder count as caller coverage.
3. The implementer fixes each finding, adds a regression for any reproduced defect and reruns the original case plus the reviewer's case. The reviewer verifies the **final revision**, records fixed/open findings and signs off. Record a clean review explicitly. A failing required case or an unexercised positive capability stays open. A documented refusal can pass its own negative-control case.

Use UEMCP-owned Win64 fixtures. The installed matrix is **5.3.2, 5.6.1, 5.8.4 and 5.9 Preview 2**. UE 5.7 is excluded by request. Start fixture work and the first RigVM read on 5.3.2, the second RigVM layout on 5.6.1, and the new struct, Chooser, workload and cooked cases on 5.8.4. Record applicability on each installed engine and run the relevant cases on every engine for which support will be advertised. Record build, fixture hash, invocation, actual cases, failures and skips. Use the fixture stdio launcher for real provider sessions. Allocate one coordinator-owned run per qualification campaign, budget cooking and compilation before staging, keep private dumps and concise receipts outside disposable outputs, and start removal with `clear-task-output.ps1`. Consumer deployment freshness is advisory. [Fixture protocol](../fixture-host.md) · [Provider protocol](../agent-workflow-usability.md)

Two reviewers checked this plan against the fixture, reader and workload implementations before execution. The fixture reviewer rechecked the crash-capture, rendered-editor and ownership gates in Units 21–24. The coverage reviewer rechecked the embedded and external Chooser cases, workload timing and frame retrieval, and the cooked-source comparison in Units 25–37. Both accepted the revisions. Each implementation still requires its own review and replay.

## Fixture lifetime

### 21. Inventory owners and prepare crash capture

**Deliver.** Map allocation, publication, retention and release for fixture-created objects, packages and worlds across native tests, fixture modules and orphaned setup paths. Trace Undo buffers, strong references, roots, registry announcements, open editors, delegates and latent work where present. Start with [Blueprint handlers](../../plugin/UEMCP/Source/UEMCP/Private/Tests/UEMCPBlueprintHandlerTests.cpp), [owned components](../../plugin/UEMCP/Source/UEMCP/Private/Tests/UEMCPOwnedComponentEditTests.cpp) and [asset-editor capture](../../plugin/UEMCP/Source/UEMCP/Private/Tests/UEMCPAssetEditorCaptureTests.cpp). Include caller-owned objects and intentional retention such as the opt-in material fixture. Inspect production rollback sites reached by these tests for the same ownership error. Give each family a disposition, a caller test and an owner.

**Accept.** Reproduce a normal ownership failure on an affected checkout or record which control already passes. Before Unit 24, verify the effective UE 5.3 command line includes `-fullcrashdump` for both the packaged-plugin and project-built runs. Exercise first-failure collection when the editor exits before producing an automation index. On a recurrence preserve the local dump, logs, test order, seed if used, package/object identities, CL and matching module and symbol IDs before retrying. Check whether the reference slot and its owner are present. If the write history is missing, trace the owner's writes in a subsequent normal reproduction. A rehearsal on a preserved dump certifies evidence handling only.

**Independent review and fix.** The reviewer traces two callers from creation through early exit, including one without explicit GC. Reconcile missed owners, legitimate retention and capture gaps. Replay the intake and collection procedure. [Native runner](../../server/run-native-tests.mjs)

### 22. Share the lifetime contract and repair component fixtures

**Deliver.** Reuse the Blueprint fixture's tested private Undo and reference-release behavior. Share the smallest lifetime primitives needed by a second family. Preserve each family's registry, package and editor responsibilities. Migrate owned-component editing, including partial setup, nested lifetimes and transaction restoration. Preserve existing public editor Undo/Redo.

**Accept.** Through the real component-edit caller, demonstrate a strong external owner survives teardown and ordinary collection releases the object after the final owner goes away. Verify fixture-owned transactions are retired, the previous buffer is restored, and a seeded, unrelated Undo/Redo still works with the same value. Exercise success and early return, and preserve a caller-owned parent while retiring a child.

**Independent review and fix.** The reviewer repeats the external-owner and early-return cases with a different retained object and an occupied caller history. Inspect cleanup ordering and verify the observed UObject state after collection. Fix and rerun both this family and the existing Blueprint ownership tests.

### 23. Repair remaining fixture families and editor close paths

**Deliver.** Apply the contract to the asset-editor capture fixture and each additional family with a demonstrated violation from Unit 21. Close fixture-owned editor sessions and detach callbacks at the right point. Balance temporary roots and asset registrations on success, failure and interruption. Preserve deliberate live-fixture retention through its declared release point.

**Accept.** Use a rendered owned-editor session for the success and early-exit cases. Verify the fixture toolkit actually opened, run capture or interrupt it, then verify closure and loss of its fixture reference after the next tick. Keep an unrelated toolkit and an independently retained asset alive. Separately use the NullRHI native runner to prove refusal before toolkit creation, retirement of the fixture and preservation of unrelated state. A labelled skip supplies no open/close evidence. For every audited family record the lifetime control, repaired reproducer or remaining defect.

**Independent review and fix.** The reviewer challenges a close followed by another editor tick, plus a fixture that never opened an editor. They compare open editors, registry state and object liveness before and after. Fix stale owners or premature release and rerun both paths.

### 24. Qualify the class-wide repair and guard new fixtures

**Deliver.** Run the shared behavioral ownership contract against every applicable family. Register the tests in the native profiles and owned-host source list where required. Add the ownership cases to the ordinary fixture qualification workflow. Specify how a new fixture family registers its behavioral case, including any borrowed object, editor or asynchronous owner and release point. Check that an omitted family appears as missing when reconciling the inventory against the test manifest. Keep caller tests as the acceptance evidence.

**Accept.** On 5.3.2 run the original nine- and 38-case selections in three fresh processes each with parallel GC at its normal setting. Exercise the repaired families repeatedly in one editor, interleave their order and record it. Include retained/released objects, partial setup, unrelated Undo/Redo and editor-close controls. Recheck the packaged-plugin path that produced the first crash and distinguish it from project-built DLL runs. Run affected native cases on the other three installed engines. Account for every expected case and all retained lifecycle exceptions.

**Independent review and fix.** The reviewer selects a held-out fixture, challenges the shared rules through its ordinary caller and verifies that omitting its case is visible in qualification. Reopen any family whose evidence covers only a helper or skip. Require passing final-revision controls for every demonstrated ownership violation, an owner and release point for every intentional retention, and zero unclassified families. Rerun the corrected matrix. Record the historical writer's evidence status separately at sign-off.

## DR-2a · Direct inspection of saved editor packages

### 25. Decode the first legacy RigVM layout on UE 5.3

**Deliver.** Author and save an owned rig that the current reader refuses. Record the package summary, custom versions, export identities and Unreal's graph, node, pin and directed-link observations. Determine the first difference in the link payload, property tags or model ownership. Reuse the bounded link reader wherever the on-disk source/target representation agrees. [Decoder](../../server/native-export-decoders.mjs) · [Model assembly](../../server/rigvm-package.mjs)

**Accept.** Close Unreal and use `read_package_inspection` on the saved asset without a snapshot. Verify model ownership, pin direction, unconnected defaults, directed links and nested models where serialized. A second save changes one default and reverses or disconnects a link. Require those exact differences and a new digest. Record unavailable fields explicitly.

**Independent review and fix.** The reviewer authors a held-out graph with repeated node names under different model owners. Compare by identity, test the neighboring unsupported layout, fix misreads and repeat both saves.

### 26. Qualify UE 5.6 RigVM and protect newer layouts

**Deliver.** Repeat the refused-read baseline on a 5.6-authored rig. Use the same decoder when the actual layout agrees and a version-specific path when bytes or semantics differ. Keep existing 5.8/5.9 model behavior and the public distinction between saved, snapshot and dirty live state.

**Accept.** Run equivalent graph edits on independently saved 5.3 and 5.6 packages, plus the existing 5.8/5.9 positives. Check exact directed endpoints, duplicate names, output budgets and an unavailable aggregate default. A dirty live edit must leave the saved answer intact until the asset is saved.

**Independent review and fix.** The reviewer uses a held-out 5.6 model and a mismatched version pair. Correct dispatch or partial-result semantics, then replay all four layouts through the shared property reader and the direct inspection surfaces that expose them.

### 27. Extend shared native struct decoding

**Deliver.** Make a type/version coverage table from saved fixtures and installed serializers. Choose at least one additional native struct used outside Chooser and one required by a new Chooser type. Extend the existing `FInstancedStruct` dispatcher for standalone, array and nested containment. The owned DataAsset and `FUEMCPFixturePayload.Nested` already provide these entry points. Key by qualified type and observed wire layout. [Struct registry](../../server/uasset-structs.mjs) · [Owned fixture](../../server/fixtures/uemcp-fixture/Source/UEMCPFixture/ChooserFixtureLibrary.h)

**Accept.** Compare generic property reads with native property text or typed field reads. Cover equal short names from distinct modules, an empty value, and an unknown instance between known values. Verify preserved ordering, the following known value and field-level issues. Stop at a field whose byte boundary cannot be established.

**Independent review and fix.** The reviewer selects a second asset and changes one value without changing its type. Fix wrong dispatch, offset or value attribution and repeat through generic property inspection and the Chooser consumer.

### 28. Extend Chooser columns and results

**Deliver.** Start with the owned table's currently unsupported `FBoolColumn`. Bind it to a real input with different outcomes for true and false. Add its binding type and retain a different unknown column as a partial-read control. Record table/custom versions and reuse the shared decoders. Unit 29 adds the result family beyond hard/soft references. [Fixture author and native evaluator](../../server/fixtures/uemcp-fixture/Source/UEMCPFixture/ChooserFixtureLibrary.cpp) · [Chooser assembler](../../server/raw-chooser-inspection.mjs)

**Accept.** Author rows with different outcomes. Compare offline row data with Unreal's independent selections for matching, nonmatching, disabled, reordered, missing-binding and fallback cases. Change a row in a second save and prove its selection changes. Distinguish a valid empty value from an unavailable column.

**Independent review and fix.** The reviewer changes the input around a selection boundary and supplies a table mixing a supported and an unknown column. Fix any false complete result or wrong row mapping and replay both tables.

### 29. Resolve nested Choosers and qualify DR-2a

**Deliver.** Qualify an embedded child (`FNestedChooser`) and, separately, a result referencing another table (`FEvaluateChooser`) on engines that expose them. Track qualified identities, referenced source digests, repeat visits and bounded traversal. Define the result for missing or cyclic references. Keep the [inspection contract](../specs/tool-surface.md#rigvm-and-chooser-inspections) specific about what can be read and what still needs Unreal.

**Accept.** Save two rows pointing to the same embedded child, then edit that child and verify the parent package digest and selection change. For an external table, edit only the child package and verify a fresh read changes the result while the parent's bytes stay identical. Compare identities, row order and outcomes with Unreal. Through a real provider, recover from a wrong asset and compare direct, snapshot and live answers. Publish the engine × type × caller matrix with explicit unsupported cells.

**Independent review and fix.** The reviewer saves a distinct embedded child under a second root, then tests two parents sharing one external table. Remove that external table in a disposable copy, test a reference cycle and verify lookup stays inside the attached project. Fix incorrect ownership, provenance, fallback or partial results and repeat both comparisons.

## EN-33 · Ticking and rendered workloads

### 30. Run a registered workload in a ticking game world

**Deliver.** Extend registered execution modes and advertised prerequisites in the existing workload catalog. The current native route uses a commandlet and the process launcher supplies `-nullrhi`. Choose the smallest owned execution mode that demonstrably runs a game world's lifecycle, map and actor ticks. Keep project registration, schema validation, the durable supervisor and existing request IDs. [Catalog](../../server/evaluation-workloads.mjs) · [Launcher](../../server/workload-commandlet.mjs) · [Job contract](../specs/evaluation-jobs.md)

**Accept.** In an owned saved map, an actor begins play, ticks a declared number of steps and changes a measurable property. An independent in-world observer records lifecycle, elapsed simulation time and final state. Vary the tick count and verify that a paused or unticked control produces a distinguishable result. Discover and submit through MCP, retrieve after reconnect, and verify the map digest is unchanged.

**Independent review and fix.** The reviewer changes the map's initial state and checks that existing commandlet, CPU and private Chaos workloads retain their original results and prerequisites. Fix any dispatch or world-lifetime leak and rerun.

### 31. Produce a verifiable rendered frame

**Deliver.** Register a rendering workload through the same contract. The launcher currently forces `-nullrhi` and `-NoShaderCompile`. Select RHI and shader prerequisites by mode and exercise the existing commandlet defaults. Use an owned scene with a camera and a visible state change. Extend job result/artifact discovery beyond the existing log and decision file so a fresh client can retrieve the finished frame by job ID. Enforce frame, time and output budgets and return dimensions, frame index, renderer identity and digest.

**Accept.** With the interactive editor closed, submit two distinct scene states. After reconnect, independently decode each image and check the changed region against a predeclared reference/tolerance and an unchanged control region. Verify artifact size, digest and association with that job. An unavailable RHI must report its prerequisite and leave no successful frame.

**Independent review and fix.** The reviewer changes the camera or marker and places an old frame in a different job directory. Fix stale, blank or misidentified frame returns and rerun with a real rendering device and the unavailable-device control.

### 32. Qualify recovery and ownership for both modes

**Deliver.** Exercise the added modes through the existing CLI and MCP job lifecycle. Keep terminal commits, artifact promotion, cancellation, retry identity and descendant-process cleanup consistent with existing workloads. [Queue](../../server/evaluation-jobs.mjs) · [Process ownership](../../server/evaluation-owner.ps1)

**Accept.** Run each mode for longer than ten seconds. Time submission and in-progress polling. Each call must return within ten seconds while the job continues. Disconnect, reconnect from another client and recover the job and its verified result. Race cancellation with completion, terminate an owned worker during execution, retry the same request ID, and try it against an adjacent project. Verify exactly one start for equivalent retries, one terminal decision, no surviving owned child or falsely complete artifact, and continued access to an old terminal record.

**Independent review and fix.** The reviewer chooses interruption points before and after artifact creation and independently counts processes, starts and terminal records. Rerun both modes plus a legacy job after each lifecycle fix.

## DR-3 · Inspection of cooker-produced packages

### 33. Establish real cooked inputs and a cooked-runtime comparison

**Deliver.** Cook an owned Chooser with two distinct enabled results, a disabled row and a fallback. Include an editor graph field to check for stripping. Record engine CL, platform, settings, source hashes, container membership and build identity. Produce loose/split and IoStore variants where supported. Load the cooked artifacts in Unreal and record which selections and result identities survive. Specify how an attached client explicitly selects its cooked build in `read_package_inspection` with `kind: chooser`.

**Accept.** Match each asset and reference to its emitted files or chunks. Change an enabled result in editor Content after cooking. Show that the current public call selects the newer editor value while the packaged runtime still selects the original. Exercise the lower reader's cooked-input behavior separately. Before Unit 34, name a retained field the public Chooser query can return and bind it to an observed cooked selection. Record what happened to the disabled row and its original index. Only report a source index if it survived the cook.

**Independent review and fix.** The reviewer recooks a changed value into a fresh output and challenges the package/build association with an adjacent build of the same asset path. Correct the manifest or observations and repeat before implementing support.

### 34. Read loose and split cooked packages

**Deliver.** Add a bounded package source for actual loose cooked output and split exports. Resolve relevant header, export and bulk companions as a single selected build. Reuse shared property and graph/Chooser code only for layouts actually present. Carry source kind, platform, build ID, participating file hashes and field availability through direct inspection. [Current raw entry](../../server/raw-package-inspection.mjs) · [Package reader](../../server/uasset-parser.mjs)

**Accept.** With the editor closed, explicitly select the cook through the public Chooser query and compare the retained result identity from Unit 33 with the cooked runtime. Cover monolithic and split output where emitted, a missing or mismatched required companion, and stripped versus valid-empty fields. A change confined to a contributing companion must change the recorded identity. Verify existing editor and snapshot reads.

**Independent review and fix.** The reviewer swaps same-named companions between two cooks, checks read limits, then repeats using untouched originals. Fix ambiguous provenance or unsupported-layout handling and replay both forms.

### 35. Qualify unversioned property data

**Deliver.** Separate unversioned property serialization from a package summary with absent version information. Establish the exact build-matched schema needed to interpret the selected cooked types, its source and its fingerprint. Decode only fields justified by that schema and retained by the cooker.

**Accept.** Independently cook versioned and unversioned variants and compare retained fields with cooked-runtime results, including a nondefault value and a legitimate default. Exercise matching, missing and wrong-build schema data. A mismatched schema must give an actionable unavailable result.

**Independent review and fix.** The reviewer changes property layout across two owned package versions and cross-pairs the schemas. Fix any plausible-looking value returned under a mismatched schema, then repeat both correct pairings.

### 36. Read IoStore-backed packages

**Deliver.** Resolve the selected package through the cooked package store, table of contents and container data for the tested build. Account for multiple containers, chunk ranges, compression and a package-store layout distinct from loose exports. Reuse the semantic reader where its input contract holds. Record required tooling explicitly if an engine utility is part of the route.

**Accept.** Read the same owned Chooser from IoStore through the public tool with the editor closed. Compare the retained result identity from Unit 33 against independently loaded cooked content. Verify package, chunk and build identities plus bounded reads. Exercise a wrong container/build, a missing required chunk and an unsupported compression or protected-input configuration. Report available metadata and the specific reason any requested field is unavailable.

**Independent review and fix.** The reviewer uses two containers containing the same logical asset name from different cooked outputs, then selects the correct one. Fix accidental resolution from editor Content, another container or a prior extraction and rerun the original and held-out cooks.

### 37. Verify the published support matrix through normal callers

**Deliver.** Update tool discovery, contracts and backlog dispositions for every exercised mode, type, packaging format and engine. Reconcile baseline, improvements, controlled refusals, unexercised cells and any crash recurrence. Record which combinations require native build, rendering hardware, an exact schema or a local engine tool.

**Accept.** On clean owned inputs, a fresh provider session finds a saved graph or nested table, starts a new workload, reconnects for its result, then explicitly selects a cooked build and reads a verified retained value. Include a wrong asset/build and recover. Compare checkout bytes, native state, frame content and cooked-runtime observations with the relevant prior units. Run the affected native tests and, from `server/`, run `npm test` and `npm run lint`. Verify final checkout, scratch receipts and process ownership.

**Independent review and fix.** A release reviewer picks a second asset, map and cook without using the implementer's expected output file, follows only published help, and audits the support matrix against the receipts. Fix any overclaim or workflow failure and rerun its owning unit and final caller path. Close each backlog item only for the documented scope.
