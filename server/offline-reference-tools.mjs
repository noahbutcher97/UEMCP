// offline-reference-tools.mjs — saved package dependencies read offline, in
// both directions: list_asset_imports (what one package imports) and
// find_asset_referencers (which saved packages in the project depend on a
// package or on anything under a folder). Contract and fidelity limits:
// docs/specs/offline-asset-references.md.
//
// Both read only the package header: summary, name table, import table, soft
// package reference list and the asset-registry block. Export data is never
// read, which is what keeps a whole-project reverse lookup cheap: an animation
// sequence is megabytes of bulk data behind a header of a few kilobytes.
//
// The dependency rule mirrors the editor's own derivation in
// FPackageDependencyData::LoadDependenciesFromPackageHeader
// (AssetRegistry/Private/PackageDependencyData.cpp): one hard dependency per
// import package, one soft dependency per saved soft package reference, plus
// the saved build dependencies, each flagged used-in-game from the bits the
// editor saves next to the asset-registry block.

import { open, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import {
  Cursor,
  formatFName,
  parseSummary,
  readNameTable,
  readImportTable,
  readAssetRegistryData,
  MAX_HEADER_WINDOW_BYTES,
} from './uasset-parser.mjs';
import { buildMountTable } from './content-mounts.mjs';
import {
  assetCache,
  resolveAssetDiskPath,
  savedAssetReadError,
  shouldRescan,
} from './offline-core.mjs';

const FIRST_WINDOW_BYTES = 64 * 1024;
const PACKAGE_EXTENSIONS = ['.uasset', '.umap'];
// EUnrealEngineObjectUE5Version::ASSETREGISTRY_PACKAGEBUILDDEPENDENCIES
// (Core/Public/UObject/ObjectVersion.h): the dependency section gains the
// ExtraPackageDependencies array.
const UE5_ASSETREGISTRY_PACKAGEBUILDDEPENDENCIES = 1013;
// Files read at once during a scan. Cold scans wait on the disk, not the parser.
const SCAN_CONCURRENCY = 16;

// ── Header read ─────────────────────────────────────────────

async function readWindow(handle, size, limit) {
  const length = Math.min(size, limit);
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  return offset === length ? buf : buf.subarray(0, offset);
}

/** Bytes of header needed to reach the name, import and soft reference tables. */
function tableBytesNeeded(summary) {
  return Math.max(
    summary.totalHeaderSize || 0,
    summary.importOffset + summary.importCount * 40,
    summary.softPackageReferencesOffset + summary.softPackageReferencesCount * 8,
  );
}

function readFNamePair(cur, names, what) {
  const index = cur.readInt32();
  const number = cur.readInt32();
  if (index < 0 || index >= names.length) {
    throw new Error(`${what} names index ${index} outside a ${names.length}-entry name table`);
  }
  return formatFName(names[index], number);
}

/**
 * The saved SoftPackageReferenceList: one FName per soft-referenced package
 * (SavePackage2.cpp writes it unless the package is filtered editor-only).
 */
function readSoftPackageReferences(cur, summary, names) {
  const { softPackageReferencesCount: count, softPackageReferencesOffset: offset } = summary;
  if (!count || !offset) return [];
  cur.seek(offset);
  const out = [];
  for (let i = 0; i < count; i++) out.push(readFNamePair(cur, names, `soft package reference ${i}`));
  return out;
}

/** TBitArray<> as serialized: int32 NumBits, then ceil(NumBits / 32) uint32 words. */
function readBitArray(cur) {
  const numBits = cur.readInt32();
  if (numBits < 0) throw new Error(`negative bit count ${numBits}`);
  const words = Math.ceil(numBits / 32);
  cur.ensure(words * 4);
  const bits = new Array(numBits);
  for (let i = 0; i < numBits; i++) {
    bits[i] = ((cur.buf.readUInt32LE(cur.pos + (i >> 5) * 4) >>> (i & 31)) & 1) === 1;
  }
  cur.skip(words * 4);
  return bits;
}

/**
 * The asset-registry dependency section (SavePackageUtilities.cpp, read back
 * by UE::AssetRegistry::ReadPackageDataDependencies): used-in-game bits per
 * import and per soft reference, then the build dependencies.
 * Returns null when the package saved none, which the editor reads as "all used in game".
 */
function readDependencySection(cur, summary, names, offset, importCount, softCount) {
  if (!(offset > 0)) return null;
  cur.seek(offset);
  const importUsedInGame = readBitArray(cur);
  const softUsedInGame = readBitArray(cur);
  if (importUsedInGame.length !== importCount || softUsedInGame.length !== softCount) {
    throw new Error(`dependency flags cover ${importUsedInGame.length}/${softUsedInGame.length} entries for ${importCount} imports and ${softCount} soft references`);
  }
  const build = [];
  if (summary.fileVersionUE5 >= UE5_ASSETREGISTRY_PACKAGEBUILDDEPENDENCIES) {
    const count = cur.readInt32();
    if (count < 0) throw new Error(`negative build dependency count ${count}`);
    for (let i = 0; i < count; i++) {
      build.push(readFNamePair(cur, names, `build dependency ${i}`));
      cur.readUInt32(); // EExtraDependencyFlags
    }
  }
  return { importUsedInGame, softUsedInGame, build };
}

function readAssetRegistryBlock(cur, summary) {
  if (!summary.assetRegistryDataOffset) return { assetClass: null, dependencyDataOffset: 0 };
  const block = readAssetRegistryData(cur, summary);
  return { assetClass: block.objects[0]?.objectClassName ?? null, dependencyDataOffset: block.dependencyDataOffset };
}

/**
 * Decode one header buffer. The asset-registry block only labels rows and adds
 * flags, so a failure there is recorded rather than failing the dependency read.
 */
function decodeHeader(buf) {
  const cur = new Cursor(buf);
  const summary = parseSummary(cur);
  const names = readNameTable(cur, summary);
  const imports = readImportTable(cur, summary, names);
  const softPackages = readSoftPackageReferences(cur, summary, names);
  let registry = { assetClass: null, dependencyDataOffset: 0 };
  let flags = null;
  let flagsError = null;
  try {
    registry = readAssetRegistryBlock(cur, summary);
    flags = readDependencySection(cur, summary, names, registry.dependencyDataOffset, imports.length, softPackages.length);
  } catch (error) {
    flagsError = error.message;
  }
  return { summary, names, imports, softPackages, assetClass: registry.assetClass, flags, flagsError, dependencyDataOffset: registry.dependencyDataOffset };
}

/**
 * Read one package's header tables from disk. Reads a small first window and
 * widens to the header size the summary declares, then once more if the
 * dependency section lies past it.
 */
export async function readPackageHeaderTables(diskPath) {
  const handle = await open(diskPath, 'r');
  try {
    const { size } = await handle.stat();
    let buf = await readWindow(handle, size, FIRST_WINDOW_BYTES);
    const summary = parseSummary(new Cursor(buf));
    const needed = Math.min(size, tableBytesNeeded(summary));
    if (needed > MAX_HEADER_WINDOW_BYTES) {
      throw new Error(`package header declares ${needed} bytes, over the ${MAX_HEADER_WINDOW_BYTES}-byte header limit`);
    }
    if (needed > buf.length) buf = await readWindow(handle, size, needed);
    let header = decodeHeader(buf);
    const sectionStart = header.dependencyDataOffset;
    if (header.flagsError && sectionStart >= buf.length && sectionStart < size) {
      buf = await readWindow(handle, size, Math.min(MAX_HEADER_WINDOW_BYTES, sectionStart + FIRST_WINDOW_BYTES));
      header = decodeHeader(buf);
    }
    return header;
  } finally {
    await handle.close();
  }
}

// ── Package dependencies ────────────────────────────────────

function isNoneName(value) {
  return value === null || value === undefined || value === '' || value === 'None';
}

/**
 * The package an import lives in, as FPackageDependencyData::GetImportPackageName
 * finds it: a set PackageName wins, otherwise follow import outers to the root,
 * which is the package. An outer in this package's exports names no dependency.
 */
export function importPackage(imports, index) {
  let current = imports[index];
  for (let guard = 0; current && guard <= imports.length; guard++) {
    if (!isNoneName(current.packageName)) return current.packageName;
    if (current.outerIndex === 0) return current.objectName;
    if (current.outerIndex > 0) return null;
    current = imports[-current.outerIndex - 1];
  }
  return null;
}

/**
 * Package names are FNames, which compare case-insensitively, and a saved
 * name keeps whatever case its FName was first created with. Every
 * package-name comparison goes through this key.
 */
function packageKey(name) {
  return name.toLowerCase();
}

/** The name as the package saved it when it names the same package as the path, else the path's. */
function savedPackageName(pathName, savedName) {
  return savedName && packageKey(savedName) === packageKey(pathName) ? savedName : pathName;
}

/** One row per package; the first spelling seen names it. */
function addDependency(map, pkg, usedInGame) {
  const key = packageKey(pkg);
  const known = map.get(key);
  if (known === undefined) map.set(key, { package: pkg, used_in_game: usedInGame });
  else if (known.used_in_game !== true && usedInGame !== false) known.used_in_game = usedInGame === true ? true : known.used_in_game;
}

function sortedRows(map) {
  return [...map.values()].sort((a, b) => a.package.localeCompare(b.package));
}

/**
 * Distinct packages one header depends on. used_in_game is null when the
 * package saved no dependency flags; the editor then treats every reference as used.
 */
export function packageDependencies({ summary, imports, softPackages, flags }) {
  const self = summary.packageName ? packageKey(summary.packageName) : null;
  const other = pkg => pkg && packageKey(pkg) !== self;
  const hard = new Map();
  imports.forEach((_, i) => {
    const pkg = importPackage(imports, i);
    if (other(pkg)) addDependency(hard, pkg, flags ? flags.importUsedInGame[i] : null);
  });
  const soft = new Map();
  softPackages.forEach((pkg, i) => {
    if (other(pkg)) addDependency(soft, pkg, flags ? flags.softUsedInGame[i] : null);
  });
  const build = new Map();
  for (const pkg of flags?.build ?? []) if (other(pkg)) addDependency(build, pkg, false);
  return { hard: sortedRows(hard), soft: sortedRows(soft), build: sortedRows(build) };
}

function normalizeIntegerParam(value, name, { defaultValue, min, cap }) {
  const n = Number(value ?? defaultValue);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  if (n < min) throw new Error(`${name} must be >= ${min}`);
  return Math.min(n, cap);
}

// ── list_asset_imports ──────────────────────────────────────

function formatImportRow(imports, entry, index, flags) {
  const outer = entry.outerIndex < 0 ? imports[-entry.outerIndex - 1] : null;
  return {
    import_index: index + 1,
    class_package: entry.classPackage,
    class_name: entry.className,
    object_name: entry.objectName,
    outer_import_index: outer ? -entry.outerIndex : null,
    outer_name: outer?.objectName ?? null,
    package: importPackage(imports, index),
    optional: entry.bImportOptional,
    used_in_game: flags ? flags.importUsedInGame[index] : null,
  };
}

/** list_asset_imports — import-table rows and the packages a saved package depends on. */
export async function listAssetImports(projectRoot, params) {
  const assetPath = params.asset_path;
  const limit = normalizeIntegerParam(params.limit, 'limit', { defaultValue: 200, min: 1, cap: 2000 });
  const offset = normalizeIntegerParam(params.offset, 'offset', { defaultValue: 0, min: 0, cap: Number.MAX_SAFE_INTEGER });
  const diskPath = resolveAssetDiskPath(projectRoot, assetPath);

  let header;
  try {
    if (!diskPath) throw Object.assign(new Error('unresolved mount'), { code: 'ENOENT' });
    header = await readPackageHeaderTables(diskPath);
  } catch (error) {
    throw savedAssetReadError(error, assetPath);
  }

  const deps = packageDependencies(header);
  const rows = header.imports.map((entry, index) => formatImportRow(header.imports, entry, index, header.flags));
  return {
    path: assetPath,
    package_name: header.summary.packageName || null,
    class_name: header.assetClass,
    dependency_flags: header.flags ? 'saved' : (header.flagsError ? 'unreadable' : 'not_saved'),
    ...(header.flagsError ? { dependency_flags_error: header.flagsError } : {}),
    dependencies: {
      hard: deps.hard.filter(row => !row.package.startsWith('/Script/')),
      soft: deps.soft,
      build: deps.build.map(row => row.package),
      script: deps.hard.filter(row => row.package.startsWith('/Script/')).map(row => row.package),
    },
    total_imports: rows.length,
    offset,
    limit,
    truncated: offset + limit < rows.length,
    imports: rows.slice(offset, offset + limit),
  };
}

// ── find_asset_referencers ──────────────────────────────────

async function cachedDependencies(diskPath) {
  const stats = await stat(diskPath);
  const cached = assetCache.dependencyEntries.get(diskPath);
  if (!shouldRescan(cached, stats.mtimeMs, stats.size, assetCache)) return { entry: cached, reparsed: false };
  const header = await readPackageHeaderTables(diskPath);
  const entry = {
    mtimeMs: stats.mtimeMs,
    sizeBytes: stats.size,
    packageName: header.summary.packageName || null,
    assetClass: header.assetClass,
    deps: packageDependencies(header),
  };
  assetCache.dependencyEntries.set(diskPath, entry);
  return { entry, reparsed: true };
}

async function walkPackages(dir, out) {
  let items;
  try { items = await readdir(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const item of items) {
    const full = join(dir, item.name);
    if (item.isDirectory()) await walkPackages(full, out);
    else if (PACKAGE_EXTENSIONS.some(ext => item.name.endsWith(ext))) out.push(full);
  }
}

function mountedPackageName(mountName, contentDir, diskPath) {
  const rel = relative(contentDir, diskPath).split(sep).join('/');
  return `/${mountName}/${rel.replace(/\.(uasset|umap)$/i, '')}`;
}

function mountedFolderName(mountName, contentDir, dir) {
  const rel = relative(contentDir, dir).split(sep).join('/');
  return rel ? `/${mountName}/${rel}/` : `/${mountName}/`;
}

function splitMountedPath(path) {
  const match = /^\/([^/]+)(?:\/(.*))?$/.exec(path);
  return match ? { mount: match[1], rest: match[2] ?? '' } : null;
}

function assertMountedPath(value, name) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\\')
      || value.split('/').some(part => part === '..' || part === '.')) {
    throw new Error(`${name} must be a mounted package path such as /Game/Folder/Asset, or a folder ending in "/" such as /Game/Folder/ (got: ${value})`);
  }
}

/** "/Game/A/B", "/Game/A/B.uasset" and the object path "/Game/A/B.B" name one package. */
function packageNameFromPath(path) {
  const slash = path.lastIndexOf('/');
  const leaf = path.slice(slash + 1);
  const dot = leaf.indexOf('.');
  return dot < 0 ? path : path.slice(0, slash + 1) + leaf.slice(0, dot);
}

async function isDirectory(path) {
  try { return (await stat(path)).isDirectory(); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function packageFile(contentDir, rest) {
  const base = join(contentDir, ...rest.split('/'));
  for (const ext of PACKAGE_EXTENSIONS) {
    try { if ((await stat(base + ext)).isFile()) return base + ext; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return null;
}

/**
 * Resolve the target to one package, or every package under a folder when
 * the path ends in "/". A missing target throws ENOENT, a tool error.
 */
async function resolveTargets(mounts, assetPath) {
  assertMountedPath(assetPath, 'asset_path');
  const notFound = () => Object.assign(new Error(
    `Asset not found: ${assetPath}. Pass a saved package such as /Game/Folder/Asset, or a folder ending in "/". `
    + `Project mounts: ${[...mounts.keys()].map(m => `/${m}/`).join(', ')}. Use query_asset_registry to find package names.`,
  ), { code: 'ENOENT' });
  const parts = splitMountedPath(assetPath);
  const contentDir = parts && mounts.get(parts.mount);
  if (!contentDir) throw notFound();

  if (assetPath.endsWith('/')) {
    const rest = parts.rest.replace(/\/+$/, '');
    const folder = rest ? join(contentDir, ...rest.split('/')) : contentDir;
    if (!(await isDirectory(folder))) throw notFound();
    const files = [];
    await walkPackages(folder, files);
    return { folder: true, targets: files.sort().map(file => ({ package: mountedPackageName(parts.mount, contentDir, file), file })) };
  }

  const packageName = packageNameFromPath(assetPath);
  const file = await packageFile(contentDir, splitMountedPath(packageName).rest);
  if (!file) throw notFound();
  return { folder: false, targets: [{ package: packageName, file }] };
}

/**
 * The folders to scan for referencers. A scan_prefix that is not an existing
 * folder throws ENOENT: scanning nothing would report "no referencers" from a
 * scan that read no packages.
 */
async function resolveScanRoots(mounts, scanPrefix) {
  if (scanPrefix === undefined || scanPrefix === null) {
    return [...mounts].map(([mount, contentDir]) => ({ mount, contentDir, root: contentDir }));
  }
  assertMountedPath(scanPrefix, 'scan_prefix');
  const parts = splitMountedPath(scanPrefix);
  const contentDir = parts && mounts.get(parts.mount);
  if (!contentDir) {
    throw new Error(`scan_prefix ${scanPrefix} is not under a project mount. Project mounts: ${[...mounts.keys()].map(m => `/${m}/`).join(', ')}`);
  }
  const rest = parts.rest.replace(/\/+$/, '');
  const root = rest ? join(contentDir, ...rest.split('/')) : contentDir;
  if (!(await isDirectory(root))) {
    throw Object.assign(new Error(
      `scan_prefix ${scanPrefix} is not a folder in the project. Pass an existing folder such as /${parts.mount}/Folder/, or leave scan_prefix out to scan every project mount.`,
    ), { code: 'ENOENT' });
  }
  return [{ mount: parts.mount, contentDir, root }];
}

/** Short names match the segment after the last dot, as query_asset_registry does. */
function classMatches(assetClass, wanted) {
  if (!wanted) return true;
  if (!assetClass) return false;
  return wanted.startsWith('/') ? assetClass === wanted : assetClass.split('.').pop() === wanted;
}

async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const KIND_ORDER = { hard: 0, soft: 1, build: 2 };

function addReferencer(byTarget, targetKey, referencer, kind, usedInGame) {
  const rows = byTarget.get(targetKey);
  const known = rows.get(packageKey(referencer));
  if (!known) { rows.set(packageKey(referencer), { package: referencer, kind, used_in_game: usedInGame }); return; }
  if (KIND_ORDER[kind] < KIND_ORDER[known.kind]) known.kind = kind;
  if (known.used_in_game !== true && usedInGame !== false) known.used_in_game = usedInGame === true ? true : known.used_in_game;
}

function targetRow(target, assetClass, referencerMap) {
  const referencers = [...referencerMap.values()].sort((a, b) => a.package.localeCompare(b.package));
  return {
    package: target,
    class_name: assetClass ?? null,
    referencer_count: referencers.length,
    // Unknown (flags not saved) counts as used, as the editor treats it.
    in_game_referencer_count: referencers.filter(row => row.used_in_game !== false).length,
    referencers,
  };
}

/**
 * find_asset_referencers — which saved packages in the project depend on the
 * target package, or on any package under a target folder.
 */
export async function findAssetReferencers(projectRoot, params) {
  const started = performance.now();
  const includeSoft = params.include_soft ?? true;
  const limit = normalizeIntegerParam(params.limit, 'limit', { defaultValue: 200, min: 1, cap: 5000 });
  const offset = normalizeIntegerParam(params.offset, 'offset', { defaultValue: 0, min: 0, cap: Number.MAX_SAFE_INTEGER });
  const maxScan = normalizeIntegerParam(params.max_scan, 'max_scan', { defaultValue: 100000, min: 1, cap: 500000 });

  // The project's own mounts: /Game and each project plugin with content.
  // Engine content cannot depend on project content, so it is never scanned.
  const mounts = buildMountTable({ projectRoot });
  const { folder, targets } = await resolveTargets(mounts, params.asset_path);
  const scanRoots = await resolveScanRoots(mounts, params.scan_prefix);

  const found = [];
  for (const scanRoot of scanRoots) {
    const files = [];
    await walkPackages(scanRoot.root, files);
    for (const file of files.sort()) found.push({ file, referencer: mountedPackageName(scanRoot.mount, scanRoot.contentDir, file) });
  }
  const scanned = found.slice(0, maxScan);

  // Targets and referencers are matched by packageKey, so a name spelled in
  // another case (in asset_path, scan_prefix or a saved reference) is the same package.
  const byTarget = new Map(targets.map(({ package: pkg }) => [packageKey(pkg), new Map()]));
  const unreadable = [];
  const outcomes = await mapConcurrent(scanned, SCAN_CONCURRENCY, async ({ file, referencer }) => {
    try { return { referencer, ...(await cachedDependencies(file)) }; }
    catch (error) { return { referencer, error: error.message }; }
  });
  let reparsed = 0;
  const targetEntries = new Map();
  for (const outcome of outcomes) {
    if (outcome.error) { unreadable.push({ package: outcome.referencer, error: outcome.error }); continue; }
    if (outcome.reparsed) reparsed++;
    const { entry } = outcome;
    const referencer = savedPackageName(outcome.referencer, entry.packageName);
    const referencerKey = packageKey(referencer);
    if (byTarget.has(referencerKey)) targetEntries.set(referencerKey, entry);
    const kinds = includeSoft ? ['hard', 'soft', 'build'] : ['hard', 'build'];
    for (const kind of kinds) {
      for (const dep of entry.deps[kind]) {
        const depKey = packageKey(dep.package);
        if (depKey !== referencerKey && byTarget.has(depKey)) addReferencer(byTarget, depKey, referencer, kind, dep.used_in_game);
      }
    }
  }

  // Targets the scan did not cover (outside scan_prefix) still need a class label.
  for (const { package: pkg, file } of targets) {
    if (targetEntries.has(packageKey(pkg))) continue;
    try { targetEntries.set(packageKey(pkg), (await cachedDependencies(file)).entry); }
    catch { targetEntries.set(packageKey(pkg), null); }
  }

  const rows = targets
    .map(({ package: pkg }) => ({ key: packageKey(pkg), entry: targetEntries.get(packageKey(pkg)), pkg }))
    .filter(({ entry }) => classMatches(entry?.assetClass, params.class_name))
    .map(({ key, entry, pkg }) => targetRow(savedPackageName(pkg, entry?.packageName), entry?.assetClass, byTarget.get(key)));
  const listed = params.only_unreferenced ? rows.filter(row => row.referencer_count === 0) : rows;
  const scanComplete = scanned.length === found.length && unreadable.length === 0;

  return {
    asset_path: params.asset_path,
    mode: folder ? 'folder' : 'package',
    class_name: params.class_name ?? null,
    include_soft: includeSoft,
    scan_roots: scanRoots.map(root => mountedFolderName(root.mount, root.contentDir, root.root)),
    total_found: found.length,
    total_scanned: scanned.length,
    reparsed,
    scan_complete: scanComplete,
    unreadable_count: unreadable.length,
    unreadable: unreadable.slice(0, 50),
    total_targets: rows.length,
    unreferenced_count: rows.filter(row => row.referencer_count === 0).length,
    unreferenced_in_game_count: rows.filter(row => row.in_game_referencer_count === 0).length,
    only_unreferenced: params.only_unreferenced === true,
    total_listed: listed.length,
    offset,
    limit,
    truncated: offset + limit < listed.length,
    targets: listed.slice(offset, offset + limit),
    elapsed_ms: Math.round(performance.now() - started),
    ...(scanComplete ? {} : {
      warning: 'Not every package was read (max_scan reached, or packages listed in unreadable failed to parse). A target shown with no referencers may still be referenced by a package that was not read.',
    }),
  };
}
