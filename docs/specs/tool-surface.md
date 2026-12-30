# Tool Surface

> **This section is fully defined in [tools.yaml](../../tools.yaml).**
> All tool names, descriptions, toolset membership, layer assignments, and parameter stubs live there.
> The YAML is the single source of truth — do not duplicate tool tables in markdown.

## Quick Reference

See `tools.yaml` for the complete registry. Summary:

| Category | Toolsets | Layer |
|----------|---------|-------|
| Always loaded | Management tools | All |
| Offline | `offline` | Offline |
| UEMCP Plugin | `actors`, `blueprints-write`, `widgets`, `gas`, `blueprint-read`, `asset-registry`, `animation`, `data-assets`, `input-and-pie`, `geometry`, `materials`, `editor-utility`, `visual-capture`, `sidecar` | TCP:55558 |
| Remote Control | `remote-control` | HTTP:30010 |

Tool counts are derived from `tools.yaml` — never hardcode them in documentation.

## `read_asset_properties` Parser Contract

This is a durable parser reference, not additional tool-wire metadata. The bounded wire description remains in `tools.yaml`; this section preserves the parser semantics required to interpret its response.

### Supported Values And Boundaries

The parser supports scalar values, enums, object and soft references, gameplay tags and tag containers, `FFieldPath`, and simple-element `TArray` and `TSet`.

Normalized map capabilities:

- Map keys: `scalar`, `StructProperty`, `SoftObjectProperty`, `SoftClassProperty`, `TextProperty`.
- Map values: `scalar`, `StructProperty`, `SoftObjectProperty`, `SoftClassProperty`, `TextProperty`.
- Unsupported map value reason: `map_value_type_unsupported`.

`StructProperty` map keys and values use a configured engine-struct handler or tagged self-describing decoding. A map's one native flag covers both sides, so the reader keeps the combination that consumes the payload exactly and refuses two that fit with different answers (`container_layout_ambiguous`). A byte key or value over an enum is read as the enum entry's name.

Configured engine structs:

- Engine structs: `FVector`, `FRotator`, `FQuat`, `FTransform`, `FLinearColor`, `FColor`, `FVector2D`, `FVector4`, `FGuid`, `FBox`, `FIntPoint`, `FBodyInstance`, `FSoftObjectPath`, `FSoftClassPath`, `FGameplayTag`, `FGameplayTagContainer`, `FExpressionInput`, `FColorMaterialInput`, `FScalarMaterialInput`, `FShadingModelMaterialInput`, `FSubstrateMaterialInput`, `FVectorMaterialInput`, `FVector2MaterialInput`, `FMaterialAttributesInput`, `FInstancedPropertyBag`, `FInstancedOverridablePropertyBag`, `FInstancedStruct`, `FIntVector`, `FIntVector2`, `FIntVector4`, `FVector2f`, `FVector3f`, `FVector4f`, `FRichCurveKey`, `FMovieSceneFrameRange`, `FMovieSceneFloatChannel`, `FMovieSceneDoubleChannel`, `FPerPlatformInt`, `FPerPlatformFloat`, `FPerPlatformBool`, `FPerPlatformFrameRate`, `FEdGraphPinType`.

Every struct value must consume its declared size exactly, or it is refused (`struct_payload_size_mismatch`). Unknown structs, including ones flagged native, use tagged self-describing decoding when the stream ends on the last declared byte; unhandled layouts return markers rather than being silently skipped. Text returns its source string, or `{stringTable, key}`; formatted text stays `localized_text`. A static array property returns `{__staticArray: {index: value}}` when more than one element is serialized.

Packages from UE4 file version 504 onward open. Older ones return an unsupported-version error. Packages below UE5 version 1012 use the older property tag, which has no native flag, so the declared size selects the struct layout; vectors saved before version 1004 are single precision.

For versioned editor packages with UE5 package version 1018 and instanced-struct custom version 0, the reader decodes standalone instances and supported array, set and map-value elements. Known payloads use their fully qualified script struct identity. The current layouts cover CoreUObject file and directory paths and vectors, Chooser name and bool filters and bindings, hard and soft asset results, and nested and external table references. Any other struct is read from its own tags when they end on the last byte of the instance; one that writes its own binary retains its type, size and field path. Its serialized size determines where the next element begins. An invalid size makes the containing value unreadable. Native authoring and raw comparison used independently saved UE 5.8.4 and 5.9 Preview 2 packages.

Direct Chooser inspection additionally checks the saved FortniteMain version used by soft paths (268 or 273), the table migration version if present (through 3 or 4 respectively) and the absence of legacy interface rows needing Unreal conversion. Cooked, stripped and unversioned-property inputs return an unsupported-layout error. Name and bool filters preserve their context binding, authored row order, disabled status and fallback.

### Reason-Code Taxonomy

- Parser core: `unknown_struct`, `unknown_property_type`, `unexpected_preamble`, `serial_range_out_of_bounds`, `value_overruns_serial`, `tag_header_read_failed`, `property_tag_extensions`, `value_read_failed`, `delegate_not_serialized`, `localized_text`, `struct_payload_size_mismatch`, `struct_stream_incomplete`, and `size_budget_exceeded`.
- Containers: `complex_element_container`, `container_count_unreasonable`, `container_payload_size_mismatch`, `container_layout_ambiguous`, `set_with_removed_items`, `map_with_removed_items`, `map_type_params_missing`, `map_key_type_unsupported`, `map_value_type_unsupported`, `map_value_struct_name_missing`, and `tagged_struct_terminator_missing`.
- Struct layouts: `body_instance_native_layout_unknown`, `invalid_instance_span`, `invalid_property_bag`, `unsupported_property_bag_layout`, `property_bag_limit`.
- Bounded subobject output: `subobject_budget_exhausted`.

`unknown_struct` identifies a struct outside the engine registry; `unexpected_preamble` identifies a non-zero export-body preamble, including non-CDO subclass exports and AssetImportData; and `property_tag_extensions` identifies an unhandled UE 5.6 `FPropertyTagExtensions` field. `body_instance_native_layout_unknown` means a `FBodyInstance` native binary layout was not known, although tagged fallback can expose partial overrides.

### Export And Property Selection

The `export_selection_reason` response field reports `blueprint_cdo`, `package_root_name_match`, `root_asset_export`, `first_asset_export`, or `first_export_fallback` for default selection and `explicit_export_name` or `explicit_export_index` for explicit selection. `export_name` and `export_index` are mutually exclusive; `export_index` is one-based and is the durable disambiguator for duplicate export names.

`property_names` leaves `properties` as the decoded-value map and adds exactly one `requested_properties` row per requested name. Row statuses are `serialized`, `unsupported`, `not_serialized_default`, `unread`, and `unknown_due_to_truncation`. `unread` means the export could not be read to its end, with the reason; it says nothing about the value. The name filter applies before `max_bytes`, so unrequested values cost none of the budget. Filtered `unsupported[]` markers are scoped to requested properties, except `__stream__` markers, which apply to the whole parse. A missing property proves only that no serialized value was found; it does not prove inherited native or Blueprint defaults.

### Subobjects, Collision, And Budgets

With `include_subobjects=true`, traversal stays in the selected package and discovers component or subobject exports through outer links, serialized object references, and Blueprint generated-class children. Traversal honors `subobject_depth` (default 1, cap 3) and `subobject_limit` (default 50, cap 200). Each subobject row reports `decode_status` as `serialized`, `empty_or_default`, or `present_but_undecoded`. Ordinary subobject rows also include decoded `properties` and `unsupported` markers.

`max_bytes` bounds decoded output and sets `truncated`; `size_budget_exceeded` markers are capped at 20. Subobjects share the aggregate `subobject_payload_max_bytes` budget, equal to `max_bytes`, with `subobject_payload_bytes_remaining` tracking what remains. A row that would exceed the remaining aggregate budget is returned as `present_but_undecoded` with `subobject_budget_exhausted`, and the response sets `subobjects_truncated` instead of expanding without bound.

Collision summaries are emitted only when collision/profile/`BodyInstance` fields are serialized. An absent collision field means `not_serialized_default`; it does not prove that the component has no collision configuration.

## Toolset Notes

Active toolset membership and layer assignment come from `tools.yaml`.

> **Note**: `blueprints-write` now includes graph-targeted node authoring plus `add_variable_assignment`, bringing the toolset to 21 tools. If selection quality degrades, split the graph-authoring subset into a narrower Blueprint graph toolset rather than exposing all Blueprint writes by default.

**`widgets` toolset (7)** — UMG widget creation and binding:

| Tool | Description |
|------|-------------|
| `create_widget` | Create UMG Widget Blueprint |
| `add_text_block` | Add text block to widget |
| `add_button` | Add button to widget |
| `bind_widget_event` | Bind widget event to function |
| `set_text_block_binding` | Set text block data binding |
| `add_widget_to_viewport` | Show widget in game viewport |
| `add_input_action_node` | Add input action event node (shared with blueprint editing) |

**Input mapping**: `create_input_mapping` is superseded by `create_input_action` and `create_input_mapping_context`.

## Offline imports and reverse references

`list_asset_imports` and `find_asset_referencers` read saved package dependencies from package headers with the editor closed. Their dependency rule, parameters, scan cost, staleness and fidelity limits are in the [offline asset references contract](offline-asset-references.md). `read_package_inspection` reads only RigVM graphs and Chooser tables; for an ordinary asset's dependencies use `list_asset_imports`.

## RigVM and Chooser inspections

On UE 5.8.4 and 5.9 Preview 2, `read_asset_properties` reads `/Script/CoreUObject.Vector` in standalone, array and nested `FInstancedStruct` values. The generic reader also exposes the saved fields of `/Script/Chooser.BoolColumn` and its `BoolContextProperty` binding. A bounded unknown instance retains its type, array index and byte count. An invalid span marks its containing field unavailable and records the element path and available bytes. Following independent fields remain readable. Chooser inspection returns MatchFalse, MatchTrue and MatchAny with values false, true and null respectively. A missing input passes all rows through that filter. Other filters and the row's disabled flag still apply.

Saved property bags return `descriptors` and `values`. Camera parameter bags saved in the older tagged format have no `descriptors`. Camera parameter bags also return `overridden_property_ids` and `overridden_property_names`. These property IDs use the form Unreal prints, unlike `properties.NodeGuid`, which keeps the file's byte order. An overridden property can still hold its default value, so use the override lists to tell whether it was overridden.

The saved RigVM reader accepts these observed editor package and RigVM custom version pairs. UE 5.3.2 uses 1009/2, UE 5.6.1 uses 1017/18, UE 5.8.4 uses 1018/25 and UE 5.9 Preview 2 uses 1018/27. A mismatched pair returns `UNSUPPORTED_RIGVM_LAYOUT`. Vector pins can expose individual scalar components even when the aggregate default requires Unreal. Such pins have a null default and a graph-qualified entry in `issues`. If the asset name is uncertain, use `query_asset_registry` with its containing `/Game` folder as `path_prefix`.

The live tools `get_rigvm_graph` and `get_chooser_table` return `origin: live_editor`, the running engine version and the package's current dirty state.

Chooser rows can refer to another table through `table_path`. An embedded child has a qualified subobject path under the owning root. An external table has its own `/Game` package. `referenced_tables` contains each resolved table once. Repeated rows carry `traversal: shared`, and a cycle or unavailable package adds an issue at the referring row or fallback. Inspection reads table definitions without evaluating the graph. A soft asset path can be present even when Unreal has yet to load the terminal object.

Traversal follows up to 32 table identities and eight levels. The direct reader limits the combined package input to 64 MiB and the table graph to 1 MiB of JSON. When several saved packages contribute, `source_packages` records each package path and SHA-256. Snapshot export verifies the loaded tables against disk and a subsequent read checks every contributing package for changes.

`get_rigvm_graph` inspects nested graphs and local function libraries on RigVM client assets. Supply the public package path for both Control Rig Blueprints and runtime assets that keep their graphs in an editor-only companion. When the asset exposes no live authoring model, `RIGVM_EDITOR_MODEL_UNAVAILABLE` points to `read_package_inspection` for supported saved data. Use each graph's path together with its node name or pin path to identify an endpoint. The link list is directed from source pin to target pin. Unlinked pins retain their defaults. Orphaned pins and unresolved links appear in `issues` and set `complete` to false. A per-call `max_pins` budget defaults to 4,096. A read that exceeds the topology or text budget returns `RIGVM_INSPECTION_LIMIT`.

Every `get_rigvm_graph` read returns a `revision`. It covers what the read returns: every graph, each node with its type and position, its pins, and its resolved links. Unit nodes report their `struct` and `method`, and nodes made from a template report its notation as `template`. Orphaned pins and unresolved links are outside the revision, and an edit does not refuse a read with `complete: false`, so check `complete` and `issues` before editing.

### Editing a rig graph

1. Read `get_rigvm_graph` and keep its `revision`.
2. Find node types with `find_rigvm_node_types`. It returns struct paths with their pins, and template notations for nodes whose pin types resolve on connection.
3. Call `edit_rigvm_graph` with `expected_revision` and 1 to 64 `operations`: `add_node` (a struct, a template or an existing variable), `remove_node`, `move_node`, `set_default`, `connect` and `disconnect`. You name each new node, so later operations in the same call can connect it.
4. Call `compile_rigvm_asset` and read its `errors` and `warnings`. Save separately once the result is right.

The call applies every operation or none. A refusal names the failing operation by index and leaves the graph and the package's dirty flag as they were. A successful call is one Undo step in the rig editor's own history. `STALE_GRAPH` means the rig changed since the read: read it again. `connect` refuses an input that already has a link unless you pass `replace: true`, and `set_default` refuses a pin whose value comes from a link. `ROLLBACK_INCOMPLETE` means Unreal could not restore the graph exactly; read it before continuing.

These tools need an idle editor (no PIE). They do not create variables, functions, collapsed graphs, bones, controls or new rig assets.

For a saved read, call `export_asset_inspection` with the package path and `kind` set to `rigvm` or `chooser`. Save intentionally first if the asset has unsaved changes. Export checks the loaded package against the engine's hash of its saved header and exports. It writes a versioned snapshot under the attached project's `Saved/UEMCP/Inspections`. It accepts editor packages up to 64 MiB with a supported engine save hash. Older packages with no usable save hash can still be inspected live.

With Unreal closed, call `read_saved_asset_inspection` to read that export. It reports the snapshot origin and source SHA-256 and rejects a changed source package, a mismatched payload digest or an unsupported schema. Unsaved editor changes are visible through the live tool while the saved snapshot continues to describe the disk version. After saving new changes, export again to refresh the snapshot.

For a first-time disk read, call `read_package_inspection` with `asset_path` and `kind` (`rigvm` or `chooser`). It reads a monolithic editor package under the attached project's Content directory, up to 64 MiB. No editor or prior export is required. The response identifies its origin as `raw_package` and records the package version, SHA-256, completeness and issues. Use the graph path to distinguish identical local pin names. Check issues before interpreting a partial table. Requests for stripped, cooked or unsupported layouts can fail. Source selection is explicit. A raw read creates no snapshot. A rig larger than the response budget (4,096 pins, 1,024 nodes, 4,096 links or 256K characters of text) returns the graphs that fit with `truncated: true`, and `graph_summaries` counts the saved and returned nodes and links of every graph. Pass one of its paths as `graph_path` to read that graph alone; the result then reports that graph's issues only.

## Gameplay abilities and effects

The `gas` toolset needs the Gameplay Abilities plugin in the project; without it every call returns `GAMEPLAY_ABILITIES_DISABLED`. UEMCP reaches the plugin by reflection, so projects that leave it off are unaffected.

1. Create with `create_gameplay_ability` or `create_gameplay_effect`, optionally with a `parent_class` and `settings`. `parent_class` takes a `/Script` class, a `/Game` Blueprint path, or the class path that a read returns. A refused setting leaves no asset behind.
2. Read with `get_gameplay_asset`. It decodes the settings below and returns the engine's own `validation_errors`.
3. Change with `modify_gameplay_ability` or `modify_gameplay_effect`. Every setting applies or none do, as one Undo step. Settings you leave out stay as they are.
4. Compile with `compile_blueprint`, then save.

Ability settings cover the tag lists, `instancing_policy`, `net_execution_policy`, `cost_effect` and `cooldown_effect`. Effect settings cover duration, `period`, `modifiers`, `cues`, stacking, the tags the effect has and grants, and its tag requirements. `CONFLICTING_SETTINGS` means Unreal would ignore the setting for that duration policy, such as a period on an Instant effect.

`modifiers`, `cues` and tag lists are replaced whole, so read them first and send every row you want to keep. A modifier takes a plain `magnitude` or a `set_by_caller` tag. The reader returns curves, attribute-based and custom magnitudes as `magnitude_text`; replacing `modifiers` drops them, along with a modifier's own tag requirements, which it returns as `source_requirements` and `target_requirements`. A tag query appears as `query_text`, such as `AnyTagsMatch(State.Stunned, State.Down)`; these tools neither write nor clear it. There is no check for a change made since your read, so read again if someone else is editing the asset. Tags and attributes must already exist in the project. Attribute sets are C++ classes, so `create_attribute_set` stays planned.

To see an effect at runtime, start PIE and use the console command `ShowDebug AbilitySystem`; these tools read and change assets, not running characters.
