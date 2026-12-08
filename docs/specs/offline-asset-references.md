# Offline asset references

Two offline tools read saved package dependencies with the editor closed:

- `list_asset_imports` lists what one package depends on (backlog EN-37).
- `find_asset_referencers` lists which saved packages in the project depend on a
  package, or on each package under a folder (backlog EN-8 P3, reverse references).

Both are in the always-on `offline` toolset. Implementation:
`server/offline-reference-tools.mjs`. Test suite: `server/test-offline-references.mjs`.
The editor-connected `get_asset_references` (asset-registry toolset, TCP) remains
the way to see unsaved editor state.

## Dependency rule

A package's dependencies come from its header, the same way the editor's asset
registry builds them in `FPackageDependencyData::LoadDependenciesFromPackageHeader`
(`AssetRegistry/Private/PackageDependencyData.cpp`, UE 5.8.4, read in source):

| Kind | Source in the package | Editor equivalent |
|---|---|---|
| `hard` | One dependency per import-table package. An import's package is its `PackageName` when set, otherwise the root of its outer chain (`GetImportPackageName`). | Hard package dependency |
| `soft` | The saved soft package reference list (`SoftPackageReferencesOffset`): packages named by saved soft object paths. | Soft package dependency |
| `build` | `ExtraPackageDependencies` in the asset-registry dependency section (UE5 package version 1013 and later). | Dependency with the Build property only. The editor's dependency query counts it as soft (not hard). |

Each `hard` and `soft` dependency carries `used_in_game`, read from the
`ImportUsedInGame` and `SoftPackageUsedInGame` bit arrays the editor saves next to
the asset-registry block (`SavePackageUtilities.cpp`, read back by
`ReadPackageDataDependencies`). `false` marks an editor-only reference, such as a
preview asset. A package that saved no flags reports `null`, which the editor
treats as used in game; `find_asset_referencers` counts it as an in-game use.

`list_asset_imports` reports `/Script/...` packages separately under
`dependencies.script`. The editor's registry drops hard dependencies on
`/Script/CoreUObject`, `/Script/Engine`, `/Script/BlueprintGraph` and
`/Script/UnrealEd` because every package depends on them (`ScriptPackagesToSkip`,
`AssetRegistry.cpp`). The offline list keeps them.

## Tools

### `list_asset_imports`

Parameters: `asset_path` (required; `/Game/...` or another mounted path, with or
without extension), `limit` (default 200, cap 2000), `offset`.

Returns `package_name`, `class_name` (the primary asset's class from the saved
asset-registry block), `dependency_flags` (`saved`, `not_saved` or `unreadable`),
`dependencies` (`hard`, `soft`, `build`, `script`), and paginated `imports` rows:
`import_index` (one-based), `class_package`, `class_name`, `object_name`,
`outer_import_index`, `outer_name`, `package` and `used_in_game`.

### `find_asset_referencers`

| Parameter | Meaning |
|---|---|
| `asset_path` (required) | One package (`/Game/Folder/Asset`; an object path or extension is accepted), or a folder ending in `/` (`/Game/Folder/`) to report every package under it. |
| `scan_prefix` | Look for referencers only under this mounted folder, which must exist. Default: `/Game/` and every project plugin with content. |
| `class_name` | Report only targets of this class, short or full name, as `query_asset_registry` matches classes. |
| `only_unreferenced` | List only targets with no referencers. |
| `include_soft` | Count soft references (default true). |
| `limit`, `offset` | Page the target rows (default 200, cap 5000). |
| `max_scan` | Packages read at most (default 100,000, cap 500,000). |

Each target row has `package`, `class_name`, `referencer_count`,
`in_game_referencer_count` and `referencers` (`package`, `kind`, `used_in_game`).
A package that references a target in two ways is listed once, with the
strongest kind (`hard`, then `soft`, then `build`).

Package names match without regard to case, as Unreal compares them (they are
FNames). A target or `scan_prefix` spelled in another case finds the same
packages where the file system does (Windows), and a reference saved in another
case than the file on disk still counts. Rows name each package as its own header
saved it.

The response also reports `unreferenced_count`, `unreferenced_in_game_count`,
`total_scanned`, `reparsed` (packages read from disk rather than the cache),
`scan_complete`, `unreadable` (up to 50, with the parse error) and `elapsed_ms`.
`scan_complete` is false when `max_scan` stopped the scan or any package could not
be read. The response then carries a `warning`: a target shown with no referencers
may be referenced by a package that was not read.

Both tools declare `strict_arguments`, so a misspelled parameter (for example
`path_prefix` for `scan_prefix`) is refused instead of silently widening the scan.

### Errors

A path that names no saved package or folder is a tool error (`Asset not found:
<path>`), never an empty result. A path outside the project's mounts, a relative
path or one containing `..` is refused with the accepted form. A `scan_prefix`
that is not an existing folder is a tool error too: scanning nothing would report
"no referencers" from a scan that read no packages. An
unreadable package found during a scan is reported in `unreadable` and does not
fail the call.

`read_package_inspection` reads only Control Rig graphs and Chooser tables. When
it is pointed at an ordinary asset, or called without `kind`, its error names
`list_asset_imports`.

## Design

### Per-query scan with a header cache

A reverse lookup has to read every package that might refer to the target. Two
options were weighed:

- **A persistent index file** would answer from one read, but it must be written
  somewhere (inside the project, or in a cache keyed by project), invalidated
  when any package changes and rebuilt when the format changes. A stale index
  gives confident wrong answers, the failure this tool exists to prevent.
- **A per-query scan** reads the header of every package each time. It is never
  staler than the files on disk and writes nothing.

The tools use the per-query scan with an in-memory cache. Each scan lists the
package files and stats each one, then rereads only packages whose modification
time advanced or whose size changed (`shouldRescan`, shared with the other offline
reads). The cache lives in the server process and is cleared when the project is
re-attached. Reads go 16 files at a time because a cold scan waits on the disk.

Only the header is read: a 64 KiB first window, widened to the
`TotalHeaderSize` the summary declares (capped at 64 MiB). Export data is never
touched, so a multi-megabyte animation costs the same as a small data asset.

### Cost

Measured on a UE 5.8 consumer project with 4,064 packages (6.0 GB of content),
Windows 11, local NVMe SSD, 7 Dec 2026:

| Run | Time | Basis |
|---|---|---|
| First scan in a fresh process, OS file cache warm | 1.0 s | measured (16 concurrent reads) |
| Repeat scan in the same process, nothing changed | 0.18 s | measured (stat only) |
| First scan after boot, OS file cache cold | 27.2 s | measured with sequential reads, before concurrency was added; not remeasured since |

For a project of about 10,000 packages these scale to about 2.5 s for a warm
first scan and about 0.45 s for a repeat [derived: linear in package count from
the rows above]. A cold first scan is bounded by about 67 s [derived: the
sequential cold rate of 6.7 ms per package]; concurrent reads should be faster,
but that has not been measured.

### Staleness

Results describe the files on disk at the time of the call. Unsaved editor changes
are invisible: save first, or use `get_asset_references` while the editor runs.
The cache treats an equal modification time and equal size as unchanged, the same
trade-off documented for the other offline reads in `offline-core.mjs`; two saves
within the same second that keep the file size identical would be missed until the
next change.

## Offline fidelity: what the scan cannot see

- **Runtime loads by name.** A path built from a string at runtime (C++
  `LoadObject` or `ConstructorHelpers` with a literal, Blueprint string variables,
  data in config `.ini` files, CSV or JSON sources, Python) is not saved as a
  package reference. Neither tool sees it, and neither does the editor's registry.
- **String literals in Blueprints** that are not soft object paths.
- **Searchable-name and management references.** The editor also records
  references to user-defined struct and enum names, and Primary Asset Label
  management references. These tools report package dependencies only.
- **Redirects.** The editor applies `CoreRedirects` from config to dependency
  names; the offline read does not. A redirector asset is an ordinary package: a
  referencer that still points at the old path is listed under the redirector, not
  under its target.
- **External actors.** With one file per actor, a placed actor's references belong
  to its package under `__ExternalActors__`, which is listed as the referencer
  instead of the level. The editor also marks an external actor's import of its own
  level as editor-only; the offline read reports the saved flag unchanged.
- **Engine content** is never scanned, because engine packages cannot depend on
  project content. Engine-plugin content mounted into the project is not scanned
  either.
- **Cooked or unversioned packages** may save no soft references or flags.
  `dependency_flags` then reads `not_saved` and `used_in_game` is null.
- **Unreadable packages** (unsupported versions, corrupt files) are listed in
  `unreadable` and make `scan_complete` false.

## Verification

`node server/test-offline-references.mjs` runs project-less in the rotation:

- Synthetic projects (`server/fixtures/synthetic-package.mjs` writes UE 5.8-layout
  headers) cover a montage that plays a sequence (the montage is the sequence's
  referencer), an asset with no importers, a folder prefix with class and
  unreferenced filters, paging, soft and editor-only references, a level, project
  plugin content, a missing package or folder (tool error), a missing
  `scan_prefix` (tool error), package names in another case (in the target, the
  folder, `scan_prefix` and a saved reference), malformed paths, cache
  revalidation after a resave, `max_scan` and an unreadable package.
- **Editor comparison.** UE 5.8.4's asset registry, queried headlessly with
  `server/fixtures/dump-asset-dependencies.py`, recorded the dependencies and
  referencers of the committed Chooser packages
  (`fixtures/serialization/ue5.8-chooser-v1/dependencies-oracle.json`) and of seven
  synthetic packages (`fixtures/synthetic-dependencies-oracle.json`). Each oracle
  pins the SHA-256 of the bytes it describes. With the editor's script-package skip
  applied and build dependencies counted as soft, both tools match the editor for
  12 of 13 packages in every direction (hard and soft dependencies, hard and soft
  referencers). The editor returned no dependency rows at all for
  `DA_Instances` in the host project, which lacks that asset's native class module;
  the cause was not traced and the package is excluded from the comparison.
- Through the real MCP server: both tools are listed and callable, a stringified
  `"false"` means false and a `null` boolean takes its default, a missing path
  returns `isError`, an undeclared argument is refused, and `read_package_inspection`
  without `kind` returns a tool error.

Not verified: packages saved by UE 5.3 to 5.7 (the parser's version gates are
shared with the other offline reads, but these tools have no fixture from those
engines), cooked packages, World Partition external actors, and a cold-cache scan
with concurrent reads.
