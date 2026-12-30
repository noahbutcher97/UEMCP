// .uasset / .umap package header parser for UE 5.6
//
// Parses FPackageFileSummary and related structures from the package header.
// Scope: read enough to support offline asset-registry / blueprint / level
// introspection tools. Does NOT parse exports bodies, imports bodies, or any
// cooked-only content.
//
// Format references (UE 5.6 source, read 2026-04-15):
//   Engine/Source/Runtime/CoreUObject/Private/UObject/PackageFileSummary.cpp
//     → operator<<(FStructuredArchive::FSlot, FPackageFileSummary&)
//   Engine/Source/Runtime/Core/Public/UObject/ObjectVersion.h
//     → EUnrealEngineObjectUE5Version
//   Also cross-referenced: uasset-reader-js (MIT, trumank/uasset-reader-js)
//     for serialization conventions we don't want to re-derive.
//
// Key conventions:
//   - All multi-byte ints are little-endian.
//   - FString: int32 length. Positive = ANSI (len bytes incl. trailing null).
//     Negative = UTF-16 LE (|len| chars incl. trailing null → |len|*2 bytes).
//     Length 0 = empty string.
//   - FIoHash = 20 bytes (SHA-1). FGuid = 16 bytes (4 × uint32).
//   - Arrays (TArray<T>): int32 count then count × T.
//
// UE 5.6 PackageFileSummary layout (LegacyFileVersion=-9, UE5 ver ≥ 1016):
//   See parseSummary() for the authoritative field order with offsets.
//
// Cache integration: consumers pass file mtime+size; the assetCache /
// shouldRescan helpers in offline-tools.mjs decide re-parse vs hit.

import { open } from 'node:fs/promises';
import {
  GENERIC_CONTAINER_FALLBACK_REASON,
  PROPERTY_READ_REASON_GROUPS,
  PropertyReadError,
} from './property-read-contract.mjs';

// ── Constants ────────────────────────────────────────────────

export const PACKAGE_FILE_TAG = 0x9E2A83C1;
export const PACKAGE_FILE_TAG_SWAPPED = 0xC1832A9E;
export { GENERIC_CONTAINER_FALLBACK_REASON };

const PARSER_REASONS = PROPERTY_READ_REASON_GROUPS.parserCore;

// EUnrealEngineObjectUE5Version values we branch on.
// Derived from Engine/Source/Runtime/Core/Public/UObject/ObjectVersion.h.
export const UE5_INITIAL_VERSION = 1000;
export const UE5_NAMES_REFERENCED_FROM_EXPORT_DATA = 1001;
export const UE5_PAYLOAD_TOC = 1002;
export const UE5_ADD_SOFTOBJECTPATH_LIST = 1008;
export const UE5_DATA_RESOURCES = 1009;
export const UE5_METADATA_SERIALIZATION_OFFSET = 1014;
export const UE5_VERSE_CELLS = 1015;
export const UE5_PACKAGE_SAVED_HASH = 1016;
// UE 5.7 additions (source: UE_5.7 ObjectVersion.h). 1017 is export/subobject
// serialization (no summary field); 1018 adds an import-type-hierarchies table
// descriptor to FPackageFileSummary (the only summary-layout delta in 5.7).
export const UE5_OS_SUB_OBJECT_SHADOW_SERIALIZATION = 1017;
export const UE5_IMPORT_TYPE_HIERARCHIES = 1018;

// Additional EUnrealEngineObjectUE5Version values that gate FObjectExport fields.
export const UE5_OPTIONAL_RESOURCES = 1003;
export const UE5_REMOVE_OBJECT_EXPORT_PACKAGE_GUID = 1005;
export const UE5_TRACK_OBJECT_EXPORT_IS_INHERITED = 1006;
export const UE5_SCRIPT_SERIALIZATION_OFFSET = 1010;

// EUnrealEngineObjectUEVersion (UE4-era) values that gate FObjectExport fields.
// Ordinals computed from the implicit enum numbering rooted at
// VER_UE4_OLDEST_LOADABLE_PACKAGE = 214.
export const UE5_LARGE_WORLD_COORDINATES = 1004;
export const UE5_PROPERTY_TAG_EXTENSION = 1011;
export const UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME = 1012;
export const UE4_ARRAY_PROPERTY_INNER_TAGS = 282;
export const UE4_STRUCT_GUID_IN_PROPERTY_TAG = 441;
export const UE4_PROPERTY_GUID_IN_PROPERTY_TAG = 503;
export const UE4_PROPERTY_TAG_SET_MAP_SUPPORT = 509;
export const UE4_INNER_ARRAY_TAG_INFO = 500;
export const UE4_NAME_HASHES_SERIALIZED = 504;
export const UE4_ADDED_SEARCHABLE_NAMES = 510;
export const UE4_ADDED_PACKAGE_SUMMARY_LOCALIZATION_ID = 516;
export const UE4_ADDED_PACKAGE_OWNER = 518;
export const UE4_ASSETREGISTRY_DEPENDENCYFLAGS = 521;
export const UE4_LOAD_FOR_EDITOR_GAME = 365;
export const UE4_COOKED_ASSETS_IN_EDITOR_SUPPORT = 485;
export const UE4_PRELOAD_DEPENDENCIES_IN_COOKED_EXPORTS = 507;
export const UE4_TEMPLATE_INDEX_IN_COOKED_EXPORTS = 508;
export const UE4_64BIT_EXPORTMAP_SERIALSIZES = 511;
export const UE4_NON_OUTER_PACKAGE_IMPORT = 520;

// EPackageFlags. Cooked packages using unversioned property serialization omit
// the script-serialization offsets even at/after SCRIPT_SERIALIZATION_OFFSET.
export const PKG_UNVERSIONED_PROPERTIES = 0x00002000;
// Cooked packages strip editor-only data; UE omits FObjectImport.PackageName
// for them even at/after NON_OUTER_PACKAGE_IMPORT.
export const PKG_FILTER_EDITOR_ONLY = 0x80000000;

// Minimum LegacyFileVersion we support. UE5.6 writes -9.
// -8 is also valid (no SavedHash block), but we treat anything newer than -9
// as an early-exit "too new to parse" case, matching engine behavior.
export const SUPPORTED_LEGACY_FILE_VERSION_MIN = -9;

// Header read windows. The first pass covers essentially every asset; the
// ceiling exists for outliers whose summary alone exceeds the fast path.
export const DEFAULT_HEADER_WINDOW_BYTES = 1_048_576;
export const MAX_HEADER_WINDOW_BYTES = 64 * 1_048_576;

// VER_UE4_OLDEST_LOADABLE_PACKAGE (engine refuses older).
export const UE4_MIN_VERSION = 214;

// Oldest UE4 package version whose whole layout this reader has been checked
// against. The engine still loads older files, but their summary, name table
// and property tags differ in ways no available package exercises, so they are
// refused by name instead of being misread.
export const UE4_OLDEST_SUPPORTED_VERSION = UE4_NAME_HASHES_SERIALIZED;

// ── Cursor ───────────────────────────────────────────────────

/** Little-endian byte reader with an advancing position. */
class Cursor {
  /** @param {Buffer} buf */
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  remaining() { return this.buf.length - this.pos; }
  ensure(n) {
    if (this.pos + n > this.buf.length) {
      throw new Error(`truncated read: need ${n} bytes at offset ${this.pos}, only ${this.remaining()} remain`);
    }
  }
  readInt32() { this.ensure(4); const v = this.buf.readInt32LE(this.pos); this.pos += 4; return v; }
  readUInt32() { this.ensure(4); const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; }
  readInt64AsNumber() {
    this.ensure(8);
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    // Package offsets never exceed 2^53 in practice; throw if we're wrong.
    if (v > Number.MAX_SAFE_INTEGER || v < -Number.MAX_SAFE_INTEGER) {
      throw new Error(`int64 value ${v} overflows JS safe integer at offset ${this.pos - 8}`);
    }
    return Number(v);
  }
  /**
   * Lenient int64 read: returns null on overflow instead of throwing. The
   * 8 bytes are consumed either way so cursor stride stays aligned. Callers
   * record the overflow and substitute a sentinel (typically -1).
   * Used by `readExportTable` to salvage large VFX meshes whose export rows
   * carry `serialSize`/`serialOffset` > 2^53.
   * @returns {number|null}
   */
  readInt64AsNumberOrNull() {
    this.ensure(8);
    const v = this.buf.readBigInt64LE(this.pos);
    this.pos += 8;
    if (v > Number.MAX_SAFE_INTEGER || v < -Number.MAX_SAFE_INTEGER) {
      return null;
    }
    return Number(v);
  }
  readUInt64AsNumber() {
    this.ensure(8);
    const value = this.buf.readBigUInt64LE(this.pos);
    this.pos += 8;
    if (value > Number.MAX_SAFE_INTEGER) {
      throw new Error(`uint64 value ${value} overflows JS safe integer at offset ${this.pos - 8}`);
    }
    return Number(value);
  }
  readInt16()  { this.ensure(2); const v = this.buf.readInt16LE(this.pos); this.pos += 2; return v; }
  readUInt16() { this.ensure(2); const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
  readUInt8() { this.ensure(1); const v = this.buf.readUInt8(this.pos); this.pos += 1; return v; }
  readInt8() { this.ensure(1); const v = this.buf.readInt8(this.pos); this.pos += 1; return v; }
  readFloat() { this.ensure(4); const v = this.buf.readFloatLE(this.pos); this.pos += 4; return v; }
  readDouble() { this.ensure(8); const v = this.buf.readDoubleLE(this.pos); this.pos += 8; return v; }
  readBytes(n) { this.ensure(n); const v = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return v; }
  skip(n) { this.ensure(n); this.pos += n; }
  seek(n) {
    if (n < 0 || n > this.buf.length) throw new Error(`seek out of range: ${n}`);
    this.pos = n;
  }
  tell() { return this.pos; }

  /** @returns {string} */
  readFString() {
    const len = this.readInt32();
    if (len === 0) return '';
    if (len > 0) {
      const bytes = this.readBytes(len);
      // Strip trailing null byte.
      const end = bytes[len - 1] === 0 ? len - 1 : len;
      return bytes.toString('latin1', 0, end);
    }
    // Negative → UTF-16 LE. |len| = char count including trailing null.
    const charCount = -len;
    const bytes = this.readBytes(charCount * 2);
    const endChars = charCount > 0 && bytes.readUInt16LE((charCount - 1) * 2) === 0
      ? charCount - 1 : charCount;
    return bytes.toString('utf16le', 0, endChars * 2);
  }

  /** FIoHash = 20 raw bytes. */
  readIoHash() {
    const bytes = this.readBytes(20);
    return bytes.toString('hex');
  }

  /** FGuid = 16 bytes (4 × uint32). */
  readGuid() {
    const bytes = this.readBytes(16);
    return bytes.toString('hex');
  }

  /** Skip a TArray<T> where T has a known fixed size in bytes. */
  skipFixedArray(elemSize) {
    const count = this.readInt32();
    this.skip(count * elemSize);
    return count;
  }

  /** Skip a TArray<FString>. */
  skipStringArray() {
    const count = this.readInt32();
    for (let i = 0; i < count; i++) this.readFString();
    return count;
  }
}

// ── Parse entry point ────────────────────────────────────────

/**
 * Parse a .uasset or .umap file header.
 *
 * @param {string} filePath
 * @param {object} [opts]
 * @param {number} [opts.maxHeaderBytes=1_048_576] cap on bytes read; most
 *        headers are <10KB but we pad for safety.
 * @returns {Promise<ParsedPackage>}
 */
export async function parsePackage(filePath, opts = {}) {
  // Most headers are well under 1 MiB, so read that much first and only widen
  // on truncation. A few assets (large Control Rigs, 12k+ name tables) carry
  // summaries that run past the fast-path window; a fixed larger default would
  // tax every file in a bulk scan to accommodate those outliers.
  const firstPass = opts.maxHeaderBytes ?? DEFAULT_HEADER_WINDOW_BYTES;
  const ceiling = opts.maxHeaderBytes ?? MAX_HEADER_WINDOW_BYTES;
  const fh = await open(filePath, 'r');
  try {
    const stat = await fh.stat();
    const readWindow = async (limit) => {
      const toRead = Math.min(stat.size, limit);
      const buf = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, 0);
      return bytesRead === buf.length ? buf : buf.subarray(0, bytesRead);
    };
    try {
      return parseBuffer(await readWindow(firstPass));
    } catch (err) {
      // Only a truncated read is worth retrying; malformed data fails the same
      // way at any window size.
      const truncated = /truncated read/i.test(String(err?.message));
      if (!truncated || ceiling <= firstPass || stat.size <= firstPass) throw err;
      return parseBuffer(await readWindow(ceiling));
    }
  } finally {
    await fh.close();
  }
}

/**
 * Parse from an in-memory buffer (useful for testing with fixtures).
 * @param {Buffer} buf
 * @returns {ParsedPackage}
 */
export function parseBuffer(buf) {
  const cur = new Cursor(buf);
  const summary = parseSummary(cur);
  return { summary };
}

// ── FPackageFileSummary ──────────────────────────────────────

/**
 * @typedef {object} PackageSummary
 * @property {number} tag
 * @property {number} legacyFileVersion
 * @property {number} legacyUE3Version
 * @property {number} fileVersionUE4
 * @property {number} fileVersionUE5
 * @property {number} fileVersionLicenseeUE
 * @property {string} savedHash - hex-encoded 20-byte FIoHash
 * @property {number} totalHeaderSize
 * @property {Array<{ key: string, version: number }>} customVersions
 * @property {string} packageName
 * @property {number} packageFlags
 * @property {number} nameCount
 * @property {number} nameOffset
 * @property {number} softObjectPathsCount
 * @property {number} softObjectPathsOffset
 * @property {string} localizationId
 * @property {number} gatherableTextDataCount
 * @property {number} gatherableTextDataOffset
 * @property {number} exportCount
 * @property {number} exportOffset
 * @property {number} importCount
 * @property {number} importOffset
 * @property {number} cellExportCount
 * @property {number} cellExportOffset
 * @property {number} cellImportCount
 * @property {number} cellImportOffset
 * @property {number} metaDataOffset
 * @property {number} dependsOffset
 * @property {number} softPackageReferencesCount
 * @property {number} softPackageReferencesOffset
 * @property {number} searchableNamesOffset
 * @property {number} thumbnailTableOffset
 * @property {string} persistentGuid
 * @property {number} assetRegistryDataOffset
 * @property {number} bulkDataStartOffset
 * @property {number} preloadDependencyCount
 * @property {number} preloadDependencyOffset
 * @property {number} namesReferencedFromExportDataCount
 * @property {number} payloadTocOffset
 * @property {number} dataResourceOffset
 */

/**
 * @typedef {object} ParsedPackage
 * @property {PackageSummary} summary
 */

/**
 * Read FPackageFileSummary from cursor. Advances cursor to end of summary.
 * Mirrors operator<<(FStructuredArchive::FSlot, FPackageFileSummary&).
 * @param {Cursor} cur
 * @returns {PackageSummary}
 */
export function parseSummary(cur) {
  const tag = cur.readUInt32();
  if (tag !== PACKAGE_FILE_TAG) {
    throw new Error(`bad magic 0x${tag.toString(16).padStart(8, '0')}; expected 0x9E2A83C1`);
  }

  const legacyFileVersion = cur.readInt32();
  if (legacyFileVersion >= 0) {
    throw new Error(`positive LegacyFileVersion ${legacyFileVersion} — ancient UE3 file, unsupported`);
  }
  if (legacyFileVersion < SUPPORTED_LEGACY_FILE_VERSION_MIN) {
    throw new Error(`LegacyFileVersion ${legacyFileVersion} is newer than supported min ${SUPPORTED_LEGACY_FILE_VERSION_MIN}`);
  }

  // LegacyUE3Version present unless legacyFileVersion == -4.
  const legacyUE3Version = (legacyFileVersion !== -4) ? cur.readInt32() : 0;

  const fileVersionUE4 = cur.readInt32();

  // FileVersionUE5 present only when LegacyFileVersion ≤ -8.
  const fileVersionUE5 = (legacyFileVersion <= -8) ? cur.readInt32() : 0;

  const fileVersionLicenseeUE = cur.readInt32();

  const versions = resolveEffectiveVersions({ fileVersionUE4, fileVersionUE5, fileVersionLicenseeUE });
  if (versions.ue4 < UE4_OLDEST_SUPPORTED_VERSION) {
    throw new Error(`unsupported package version ${fileVersionUE4} (legacy file version ${legacyFileVersion}): `
      + `the oldest supported UE4 package version is ${UE4_OLDEST_SUPPORTED_VERSION}`);
  }

  // SavedHash + TotalHeaderSize moved here in PACKAGE_SAVED_HASH (1016).
  // For older files the legacy FGuid + TotalHeaderSize appear later.
  let savedHash = '';
  let totalHeaderSize = 0;
  const hasSavedHash = fileVersionUE5 >= UE5_PACKAGE_SAVED_HASH;
  if (hasSavedHash) {
    savedHash = cur.readIoHash();
    totalHeaderSize = cur.readInt32();
  }

  // CustomVersionContainer. For LegacyFileVersion < -5 the format is Optimized:
  // int32 count; then count × (FGuid + int32 version).
  const customVersions = readCustomVersions(cur, legacyFileVersion);

  // TotalHeaderSize for pre-PACKAGE_SAVED_HASH files comes after CustomVersions.
  if (!hasSavedHash) {
    totalHeaderSize = cur.readInt32();
  }

  const packageName = cur.readFString();
  const packageFlags = cur.readUInt32();

  const nameCount = cur.readInt32();
  const nameOffset = cur.readInt32();

  let softObjectPathsCount = 0;
  let softObjectPathsOffset = 0;
  if (fileVersionUE5 >= UE5_ADD_SOFTOBJECTPATH_LIST) {
    softObjectPathsCount = cur.readInt32();
    softObjectPathsOffset = cur.readInt32();
  }

  // Several fields below exist only from a given UE4 package version on, and
  // some only while editor-only data is kept. Reading one that is absent shifts
  // every later offset, usually without an error.
  const hasEditorOnlyData = (packageFlags & PKG_FILTER_EDITOR_ONLY) === 0;
  const localizationId = hasEditorOnlyData && versions.ue4 >= UE4_ADDED_PACKAGE_SUMMARY_LOCALIZATION_ID
    ? cur.readFString() : '';

  // GatherableTextData.
  const gatherableTextDataCount = cur.readInt32();
  const gatherableTextDataOffset = cur.readInt32();

  const exportCount = cur.readInt32();
  const exportOffset = cur.readInt32();
  const importCount = cur.readInt32();
  const importOffset = cur.readInt32();

  let cellExportCount = 0, cellExportOffset = 0, cellImportCount = 0, cellImportOffset = 0;
  if (fileVersionUE5 >= UE5_VERSE_CELLS) {
    cellExportCount = cur.readInt32();
    cellExportOffset = cur.readInt32();
    cellImportCount = cur.readInt32();
    cellImportOffset = cur.readInt32();
  }

  let metaDataOffset = -1;
  if (fileVersionUE5 >= UE5_METADATA_SERIALIZATION_OFFSET) {
    metaDataOffset = cur.readInt32();
  }

  const dependsOffset = cur.readInt32();

  const softPackageReferencesCount = cur.readInt32();
  const softPackageReferencesOffset = cur.readInt32();

  const searchableNamesOffset = versions.ue4 >= UE4_ADDED_SEARCHABLE_NAMES ? cur.readInt32() : 0;
  const thumbnailTableOffset = cur.readInt32();

  // UE 5.7 (UE5 version ≥ IMPORT_TYPE_HIERARCHIES, 1018) inserts an import-type-
  // hierarchies table descriptor here — 8 bytes immediately after ThumbnailTableOffset,
  // before the SavedHash/Guid block (source: PackageFileSummary.cpp Serialize, 5.7).
  // Unread, these 8 bytes drift every subsequent offset, producing garbage length
  // reads on every 5.7 asset. We don't need the values yet — consume to realign.
  if (fileVersionUE5 >= UE5_IMPORT_TYPE_HIERARCHIES) {
    cur.readInt32(); // ImportTypeHierarchiesCount
    cur.readInt32(); // ImportTypeHierarchiesOffset
  }

  // Pre-PACKAGE_SAVED_HASH files write an FGuid here.
  const legacyGuid = hasSavedHash ? '' : cur.readGuid();

  // Before ADDED_PACKAGE_OWNER the engine uses the package GUID as the
  // persistent one. Versions 518 and 519 also store the owner's GUID.
  let persistentGuid = legacyGuid;
  if (hasEditorOnlyData && versions.ue4 >= UE4_ADDED_PACKAGE_OWNER) {
    persistentGuid = cur.readGuid();
    if (versions.ue4 < UE4_NON_OUTER_PACKAGE_IMPORT) cur.skip(16);
  }

  // Generations: int32 count then count × { int32 ExportCount, int32 NameCount }.
  const generationCount = cur.readInt32();
  cur.skip(generationCount * 8);

  skipEngineVersion(cur);
  skipEngineVersion(cur);

  const compressionFlags = cur.readUInt32();

  const compressedChunkCount = cur.readInt32();
  if (compressedChunkCount !== 0) {
    throw new Error(`package has ${compressedChunkCount} compressed chunks — engine refuses these`);
  }

  const packageSource = cur.readUInt32();

  // AdditionalPackagesToCook.
  cur.skipStringArray();

  if (legacyFileVersion > -7) {
    cur.readInt32(); // NumTextureAllocations
  }

  const assetRegistryDataOffset = cur.readInt32();
  const bulkDataStartOffset = cur.readInt64AsNumber();

  const worldTileInfoDataOffset = cur.readInt32();

  // ChunkIDs: TArray<int32>.
  cur.skipFixedArray(4);

  const hasPreloadDependencies = versions.ue4 >= UE4_PRELOAD_DEPENDENCIES_IN_COOKED_EXPORTS;
  const preloadDependencyCount = hasPreloadDependencies ? cur.readInt32() : -1;
  const preloadDependencyOffset = hasPreloadDependencies ? cur.readInt32() : 0;

  let namesReferencedFromExportDataCount = nameCount;
  if (fileVersionUE5 >= UE5_NAMES_REFERENCED_FROM_EXPORT_DATA) {
    namesReferencedFromExportDataCount = cur.readInt32();
  }

  let payloadTocOffset = -1;
  if (fileVersionUE5 >= UE5_PAYLOAD_TOC) {
    payloadTocOffset = cur.readInt64AsNumber();
  }

  let dataResourceOffset = -1;
  if (fileVersionUE5 >= UE5_DATA_RESOURCES) {
    dataResourceOffset = cur.readInt32();
  }

  return {
    tag, legacyFileVersion, legacyUE3Version, fileVersionUE4, fileVersionUE5,
    fileVersionLicenseeUE, savedHash, totalHeaderSize, customVersions,
    packageName, packageFlags, nameCount, nameOffset,
    softObjectPathsCount, softObjectPathsOffset, localizationId,
    gatherableTextDataCount, gatherableTextDataOffset,
    exportCount, exportOffset, importCount, importOffset,
    cellExportCount, cellExportOffset, cellImportCount, cellImportOffset,
    metaDataOffset, dependsOffset,
    softPackageReferencesCount, softPackageReferencesOffset,
    searchableNamesOffset, thumbnailTableOffset, persistentGuid,
    compressionFlags, packageSource,
    assetRegistryDataOffset, bulkDataStartOffset, worldTileInfoDataOffset,
    preloadDependencyCount, preloadDependencyOffset,
    namesReferencedFromExportDataCount, payloadTocOffset, dataResourceOffset,
  };
}

/**
 * Read CustomVersionContainer (Optimized format, LegacyFileVersion <= -2).
 */
function readCustomVersions(cur, legacyFileVersion) {
  if (legacyFileVersion > -2) return [];
  const count = cur.readInt32();
  const out = new Array(count);
  for (let i = 0; i < count; i++) {
    const key = cur.readGuid();
    const version = cur.readInt32();
    out[i] = { key, version };
  }
  return out;
}

/**
 * Skip FEngineVersion: uint16 Major + uint16 Minor + uint16 Patch + uint32 Changelist + FString Branch.
 */
function skipEngineVersion(cur) {
  cur.skip(2 + 2 + 2 + 4);
  cur.readFString();
}

export { Cursor };

/**
 * Walk the name table at summary.nameOffset.
 * FNameEntrySerialized layout (UE 5.6 uncooked):
 *   FString Name
 *   uint16  NonCasePreservingHash
 *   uint16  CasePreservingHash
 * @param {Cursor} cur  cursor positioned anywhere (we seek internally)
 * @param {{ nameOffset: number, nameCount: number }} summary
 * @returns {string[]}
 */
export function readNameTable(cur, summary) {
  const { nameOffset, nameCount } = summary;
  if (!nameCount) return [];
  cur.seek(nameOffset);
  const names = new Array(nameCount);
  for (let i = 0; i < nameCount; i++) {
    const name = cur.readFString();
    cur.skip(4); // two uint16 hashes
    names[i] = name;
  }
  return names;
}

/**
 * Walk the import table at summary.importOffset.
 * FObjectImport layout for UE 5.6 (40 bytes, since OPTIONAL_RESOURCES bump):
 *   FName ClassPackage  (int32 idx + int32 number)    [8]
 *   FName ClassName     (int32 idx + int32 number)    [8]
 *   int32 OuterIndex    (FPackageIndex)               [4]
 *   FName ObjectName    (int32 idx + int32 number)    [8]
 *   FName PackageName   (int32 idx + int32 number)    [8]   — UE 5.0+
 *   int32 bImportOptional                              [4]
 * @param {Cursor} cur
 * @param {{ importOffset: number, importCount: number }} summary
 * @param {string[]} [names]
 */
/**
 * Resolve the version pair the table readers should gate on.
 *
 * A package that reports 0/0/0 is UNVERSIONED, not ancient: UE substitutes the
 * running engine's version rather than treating it as the oldest format. Taking
 * the literal zeros would select the oldest branch of every gate and desync the
 * tables. The newest layout this parser knows is the closest safe analogue.
 *
 * @param {{fileVersionUE4?: number, fileVersionUE5?: number, fileVersionLicenseeUE?: number}} summary
 * @returns {{ue4: number, ue5: number}}
 */
export function resolveEffectiveVersions(summary) {
  const ue4 = summary?.fileVersionUE4 ?? 0;
  const ue5 = summary?.fileVersionUE5 ?? 0;
  const licensee = summary?.fileVersionLicenseeUE ?? 0;
  if (ue4 === 0 && ue5 === 0 && licensee === 0) {
    return { ue4: UE4_NON_OUTER_PACKAGE_IMPORT, ue5: UE5_IMPORT_TYPE_HIERARCHIES };
  }
  return { ue4, ue5 };
}

export function readImportTable(cur, summary, names) {
  const { importOffset, importCount } = summary;
  if (!importCount) return [];
  // FObjectImport is version-gated exactly like FObjectExport: PackageName
  // arrives at NON_OUTER_PACKAGE_IMPORT and bImportOptional at
  // OPTIONAL_RESOURCES. Reading a fixed stride over-reads 4 bytes per import
  // below 1003 and 12 below ue4 520, which silently corrupts every className
  // an export resolves through this table. Mirrors
  // operator<<(FSlot, FObjectImport&) in ObjectResource.cpp.
  const { ue4, ue5 } = resolveEffectiveVersions(summary);
  const filterEditorOnly = ((summary.packageFlags ?? 0) & PKG_FILTER_EDITOR_ONLY) !== 0;
  const hasPackageName = ue4 >= UE4_NON_OUTER_PACKAGE_IMPORT && !filterEditorOnly;
  cur.seek(importOffset);
  const imports = new Array(importCount);
  for (let i = 0; i < importCount; i++) {
    // Each of these is a full FName: index THEN Number. The Number was
    // previously skipped, which is what collapsed numbered references.
    const classPackageIdx = cur.readInt32(); const classPackageNum = cur.readInt32();
    const classNameIdx = cur.readInt32(); const classNameNum = cur.readInt32();
    const outerIndex = cur.readInt32();
    const objectNameIdx = cur.readInt32(); const objectNameNumber = cur.readInt32();
    let packageNameIdx = -1;
    let packageNameNumber = 0;
    if (hasPackageName) { packageNameIdx = cur.readInt32(); packageNameNumber = cur.readInt32(); }
    const bImportOptional = ue5 >= UE5_OPTIONAL_RESOURCES ? cur.readInt32() : 0;
    const objectNameBase = names?.[objectNameIdx] ?? `[name ${objectNameIdx}]`;
    const packageNameBase = packageNameIdx >= 0 ? (names?.[packageNameIdx] ?? null) : null;
    imports[i] = {
      classPackage: formatFName(names?.[classPackageIdx] ?? `[name ${classPackageIdx}]`, classPackageNum),
      className: formatFName(names?.[classNameIdx] ?? `[name ${classNameIdx}]`, classNameNum),
      outerIndex,
      objectName: formatFName(objectNameBase, objectNameNumber),
      packageName: packageNameBase === null ? null : formatFName(packageNameBase, packageNameNumber),
      // Raw halves kept additively: callers matching on the unsuffixed base
      // keep working, and nothing has to re-derive the Number.
      objectNameBase,
      objectNameNumber,
      packageNameBase,
      packageNameNumber,
      bImportOptional: !!bImportOptional,
    };
  }
  return imports;
}

/**
 * Resolve an FPackageIndex (int32) against the export and import tables.
 * Positive N → exports[N-1]. Negative N → imports[-N-1]. Zero → null.
 * Returns the resolved entry's objectName or className (best effort).
 * @param {number} idx
 * @param {object[]} exports
 * @param {object[]} imports
 * @param {'objectName'|'className'} field
 */
export function resolvePackageIndex(idx, exports, imports, field = 'objectName') {
  if (idx === 0) return null;
  if (idx > 0) return exports[idx - 1]?.[field] ?? null;
  return imports[-idx - 1]?.[field] ?? null;
}

/**
 * Walk the export table at summary.exportOffset.
 * FObjectExport layout for UE 5.6 uncooked packages (112 bytes each):
 *   int32 ClassIndex, SuperIndex, TemplateIndex, OuterIndex (FPackageIndex each)
 *   int32 ObjectName.ComparisonIndex, int32 ObjectName.Number  (FName)
 *   uint32 ObjectFlags
 *   int64 SerialSize, int64 SerialOffset
 *   int32 bForcedExport, bNotForClient, bNotForServer
 *   uint32 PackageFlags
 *   int32 bNotAlwaysLoadedForEditorGame, bIsAsset, bGeneratePublicHash
 *   int32 FirstExportDependency
 *   int32 SerializationBeforeSerializationDependencies
 *   int32 CreateBeforeSerializationDependencies
 *   int32 SerializationBeforeCreateDependencies
 *   int32 CreateBeforeCreateDependencies
 *   int64 ScriptSerializationStartOffset, int64 ScriptSerializationEndOffset
 * Verified byte-for-byte against AN_OSAnimNotify_Footstep.uasset on 2026-04-15.
 * @param {Cursor} cur
 * @param {{ exportOffset: number, exportCount: number }} summary
 * @param {string[]} [names]  optional resolved name table for ObjectName resolution
 */
export function readExportTable(cur, summary, names) {
  const { exportOffset, exportCount } = summary;
  if (!exportCount) return [];
  // FObjectExport is positionally serialized with version-gated fields, so the
  // stride differs by package version. Mirrors UE's operator<<(FSlot, FObjectExport&)
  // in CoreUObject/Private/UObject/ObjectResource.cpp field-for-field; any gate
  // that drifts from that function desynchronizes every export after the first.
  const { ue4, ue5 } = resolveEffectiveVersions(summary);
  const unversionedProperties = ((summary.packageFlags ?? 0) & PKG_UNVERSIONED_PROPERTIES) !== 0;
  cur.seek(exportOffset);
  const exports = new Array(exportCount);
  for (let i = 0; i < exportCount; i++) {
    const classIndex = cur.readInt32();
    const superIndex = cur.readInt32();
    const templateIndex = ue4 >= UE4_TEMPLATE_INDEX_IN_COOKED_EXPORTS ? cur.readInt32() : 0;
    const outerIndex = cur.readInt32();
    const objectNameIdx = cur.readInt32();
    const objectNameNumber = cur.readInt32();
    const objectFlags = cur.readUInt32();

    // The int64 fields below can exceed 2^53 on large VFX meshes. Use the
    // lenient reader + per-entry marker so one rogue export doesn't abort
    // the whole table parse.
    const overflowFields = [];
    const readLenient = (fieldName) => {
      const v = cur.readInt64AsNumberOrNull();
      if (v === null) { overflowFields.push(fieldName); return -1; }
      return v;
    };

    let serialSize;
    let serialOffset;
    if (ue4 < UE4_64BIT_EXPORTMAP_SERIALSIZES) {
      serialSize = cur.readInt32();
      serialOffset = cur.readInt32();
    } else {
      serialSize = readLenient('serialSize');
      serialOffset = readLenient('serialOffset');
    }

    const bForcedExport = cur.readInt32();
    const bNotForClient = cur.readInt32();
    const bNotForServer = cur.readInt32();

    // A 16-byte FGuid lived here until REMOVE_OBJECT_EXPORT_PACKAGE_GUID.
    if (ue5 < UE5_REMOVE_OBJECT_EXPORT_PACKAGE_GUID) cur.skip(16);

    const bIsInheritedInstance = ue5 >= UE5_TRACK_OBJECT_EXPORT_IS_INHERITED ? cur.readInt32() : 0;
    const packageFlags = cur.readUInt32();
    const bNotAlwaysLoadedForEditorGame = ue4 >= UE4_LOAD_FOR_EDITOR_GAME ? cur.readInt32() : 0;
    const bIsAsset = ue4 >= UE4_COOKED_ASSETS_IN_EDITOR_SUPPORT ? cur.readInt32() : 0;
    // NOTE: UE serializes a BOOL here (bGeneratePublicHash), not the 64-bit hash
    // the field name in earlier revisions of this parser implied.
    const bGeneratePublicHash = ue5 >= UE5_OPTIONAL_RESOURCES ? cur.readInt32() : 0;

    let firstExportDependency = -1;
    let serBeforeSerDeps = 0;
    let createBeforeSerDeps = 0;
    let serBeforeCreateDeps = 0;
    let createBeforeCreateDeps = 0;
    if (ue4 >= UE4_PRELOAD_DEPENDENCIES_IN_COOKED_EXPORTS) {
      firstExportDependency = cur.readInt32();
      serBeforeSerDeps = cur.readInt32();
      createBeforeSerDeps = cur.readInt32();
      serBeforeCreateDeps = cur.readInt32();
      createBeforeCreateDeps = cur.readInt32();
    }

    let scriptSerializationStartOffset = 0;
    let scriptSerializationEndOffset = 0;
    if (!unversionedProperties && ue5 >= UE5_SCRIPT_SERIALIZATION_OFFSET) {
      scriptSerializationStartOffset = readLenient('scriptSerializationStartOffset');
      scriptSerializationEndOffset = readLenient('scriptSerializationEndOffset');
    }

    const entry = {
      classIndex, superIndex, templateIndex, outerIndex,
      objectName: formatFName(names?.[objectNameIdx] ?? `[name ${objectNameIdx}]`, objectNameNumber),
      objectNameBase: names?.[objectNameIdx] ?? `[name ${objectNameIdx}]`,
      objectNameNumber, objectFlags,
      serialSize, serialOffset,
      bForcedExport: !!bForcedExport,
      bNotForClient: !!bNotForClient,
      bNotForServer: !!bNotForServer,
      bIsInheritedInstance: !!bIsInheritedInstance,
      packageFlags,
      bNotAlwaysLoadedForEditorGame: !!bNotAlwaysLoadedForEditorGame,
      bIsAsset: !!bIsAsset,
      bGeneratePublicHash: !!bGeneratePublicHash,
      firstExportDependency, serBeforeSerDeps, createBeforeSerDeps,
      serBeforeCreateDeps, createBeforeCreateDeps,
      scriptSerializationStartOffset, scriptSerializationEndOffset,
    };
    if (overflowFields.length > 0) {
      entry.int64Overflow = true;
      entry.int64OverflowFields = overflowFields;
    }
    exports[i] = entry;
  }
  return exports;
}

// ── FAssetRegistryData tag block ─────────────────────────────

/**
 * @typedef {object} AssetRegistryObject
 * @property {string} objectPath       e.g. "AN_OSAnimNotify_Footstep"
 * @property {string} objectClassName  e.g. "/Script/Engine.Blueprint"
 * @property {Record<string, string>} tags
 */

/**
 * Read the FAssetRegistryData block at summary.assetRegistryDataOffset.
 * Layout (uncooked):
 *   int64 DependencyDataOffset   only from ASSETREGISTRY_DEPENDENCYFLAGS (521)
 *                                on, and never in cooked packages
 *   int32 ObjectCount
 *   per object: ObjectPath FString, ObjectClassName FString,
 *               int32 TagCount, TagCount × (Key FString, Value FString)
 *
 * The dependency-data region after the tag block is not parsed here (YAGNI).
 *
 * @param {Cursor} cur
 * @param {{ assetRegistryDataOffset: number }} summary
 * @returns {{ dependencyDataOffset: number, objects: AssetRegistryObject[] }}
 */
export function readAssetRegistryData(cur, summary) {
  const { assetRegistryDataOffset } = summary;
  if (!assetRegistryDataOffset) return { dependencyDataOffset: 0, objects: [] };
  cur.seek(assetRegistryDataOffset);
  const { ue4 } = resolveEffectiveVersions(summary);
  const hasDependencyData = ue4 >= UE4_ASSETREGISTRY_DEPENDENCYFLAGS
    && ((summary.packageFlags ?? 0) & PKG_FILTER_EDITOR_ONLY) === 0;
  const dependencyDataOffset = hasDependencyData ? cur.readInt64AsNumber() : -1;
  const objectCount = cur.readInt32();
  const objects = new Array(objectCount);
  for (let i = 0; i < objectCount; i++) {
    const objectPath = cur.readFString();
    const objectClassName = cur.readFString();
    const tagCount = cur.readInt32();
    const tags = {};
    for (let j = 0; j < tagCount; j++) {
      const key = cur.readFString();
      const value = cur.readFString();
      tags[key] = value;
    }
    objects[i] = { objectPath, objectClassName, tags };
  }
  return { dependencyDataOffset, objects };
}

// ── FPropertyTag / tagged property stream (UE 5.6) ──────────────
//
// Extends the parser to walk the serialized property tag stream within a
// FObjectExport's body. Supports the UE 5.4+ layout:
//
//   [export body start]
//   uint8 preamble                                 (observed 0x00 on all fixtures)
//   [loop until "None" FName]
//     FName PropertyName                           (8 bytes)
//     FPropertyTypeName TypeName                   (recursive; see readPropertyTypeName)
//     int32 Size                                   (value byte count)
//     uint8 Flags                                  (EPropertyTagFlags)
//     [if flags & HAS_ARRAY_INDEX] int32 ArrayIndex
//     [if flags & HAS_PROPERTY_GUID] FGuid PropertyGuid (16 bytes)
//     [if flags & HAS_PROPERTY_EXTENSIONS] FPropertyTagExtensions (unsupported — emits marker)
//     [value bytes, length Size]
//   FName "None"                                   (terminates stream; 4-byte trailer not consumed)
//
// Empirically verified against a production UE 5.6 Blueprint corpus
// (GameplayAbility + Character BPs) on 2026-04-16 (fileVersionUE5=1017).
//
// References:
//   Engine/Source/Runtime/CoreUObject/Public/UObject/PropertyTag.h (EPropertyTagFlags)
//   CUE4Parse master branch (post-5.4 FPropertyTypeName encoding)

// EPropertyTagFlags bitfield values.
export const PTAG_HAS_ARRAY_INDEX       = 0x01;
export const PTAG_HAS_PROPERTY_GUID     = 0x02;
export const PTAG_HAS_PROPERTY_EXTS     = 0x04;
export const PTAG_BINARY_OR_NATIVE_SER  = 0x08;
export const PTAG_BOOL_TRUE             = 0x10;
export const PTAG_SKIPPED_SERIALIZE     = 0x20;

/**
 * Read an FName (int32 nameIdx + int32 number) from the cursor.
 * @param {Cursor} cur
 * @param {string[]} names
 * @returns {string}  resolved name (with `_N-1` suffix when number > 0)
 */
/**
 * Render an FName the way Unreal does.
 *
 * An FName is (name-table index, Number). Number 0 means the bare base;
 * Number N>0 renders as `Base_<N-1>`. Dropping the Number collapses
 * `Thing_1` and `Thing_2` onto `Thing`, which makes valid numbered assets
 * look like repeated references to an asset that does not exist.
 *
 * Single home for the convention so the import, export and tagged-property
 * paths cannot drift apart.
 *
 * @param {string} base name-table entry
 * @param {number} number raw serialized Number field
 * @returns {string}
 */
export function formatFName(base, number) {
  return Number(number) > 0 ? `${base}_${Number(number) - 1}` : base;
}

export function readFNameAtCursor(cur, names) {
  const idx = cur.readInt32();
  const num = cur.readInt32();
  if (idx < 0 || idx >= names.length) return `[bad-fname-idx=${idx}]`;
  return formatFName(names[idx], num);
}

/**
 * Read a recursive FPropertyTypeName. Format:
 *   FName Name + int32 ParamCount + ParamCount × FPropertyTypeName
 * @param {Cursor} cur
 * @param {string[]} names
 * @returns {{name: string, params: object[]}}
 */
function readPropertyTypeName(cur, names) {
  const name = readFNameAtCursor(cur, names);
  const paramCount = cur.readInt32();
  // Bound recursion defensively — real UE type trees never exceed ~4 levels.
  if (paramCount < 0 || paramCount > 8) {
    throw new Error(`unreasonable paramCount=${paramCount} at offset ${cur.tell() - 4}`);
  }
  const params = [];
  for (let i = 0; i < paramCount; i++) {
    params.push(readPropertyTypeName(cur, names));
  }
  return { name, params };
}

/**
 * Read one FPropertyTag header from cursor. Consumes the header only —
 * the caller reads or skips the `size`-byte value.
 *
 * @param {Cursor} cur
 * @param {string[]} names
 * @returns {{terminator: true} | {
 *   terminator: false, name: string, type: string, typeParams: object[],
 *   size: number, flags: number, arrayIndex: number, propertyGuid: string | null,
 *   unsupportedExtensions: boolean
 * }}
 */
/**
 * Legacy FPropertyTag, for packages below `PROPERTY_TAG_COMPLETE_TYPE_NAME`.
 *
 * `operator<<(FSlot, FPropertyTag&)` dispatches to `LoadPropertyTagNoFullType`
 * below that version, and the two layouts share nothing after the name: legacy
 * writes an FName Type, int32 Size, int32 ArrayIndex, a type-specific payload,
 * then a has-guid byte. Reading it with the modern layout desyncs on the first
 * property, which is why such packages produced no properties at all.
 *
 * The type-specific block only applies when the Type FName has no number
 * suffix — the engine guards it on `Tag.Type.GetNumber() == NAME_NO_NUMBER_INTERNAL`.
 */
export function readLegacyPropertyTag(cur, names, ue4Version, ue5Version = 0) {
  const nameIdx = cur.readInt32();
  const nameNum = cur.readInt32();
  if (names[nameIdx] === undefined) throw new Error(`property name index ${nameIdx} is out of range`);
  const name = formatFName(names[nameIdx], nameNum);
  if (names[nameIdx] === 'None' && nameNum === 0) return { terminator: true };

  const typeIdx = cur.readInt32();
  const typeNum = cur.readInt32();
  const type = names[typeIdx];
  const size = cur.readInt32();
  const arrayIndex = cur.readInt32();

  const typeParams = [];
  let flags = 0;
  const readParam = () => typeParams.push({ name: readFNameAtCursor(cur, names), params: [] });
  if (typeNum === 0) {
    if (type === 'StructProperty') {
      readParam();
      if (ue4Version >= UE4_STRUCT_GUID_IN_PROPERTY_TAG) cur.skip(16); // StructGuid
    } else if (type === 'BoolProperty') {
      if (cur.readUInt8()) flags |= PTAG_BOOL_TRUE;
    } else if (type === 'ByteProperty' || type === 'EnumProperty') {
      readParam(); // EnumName
    } else if (type === 'ArrayProperty') {
      if (ue4Version >= UE4_ARRAY_PROPERTY_INNER_TAGS) readParam();
    } else if (type === 'OptionalProperty') {
      readParam();
    } else if (ue4Version >= UE4_PROPERTY_TAG_SET_MAP_SUPPORT) {
      if (type === 'SetProperty' || type === 'MapProperty') readParam();
      if (type === 'MapProperty') readParam();
    }
  }

  let propertyGuid = null;
  if (ue4Version >= UE4_PROPERTY_GUID_IN_PROPERTY_TAG) {
    if (cur.readUInt8() !== 0) propertyGuid = cur.readGuid();
  }
  const unsupportedExtensions = ue5Version >= UE5_PROPERTY_TAG_EXTENSION && !skipPropertyTagExtensions(cur);

  return {
    terminator: false,
    name,
    type: type ?? null,
    typeParams,
    size,
    flags,
    arrayIndex,
    propertyGuid,
    unsupportedExtensions,
  };
}

/**
 * Consume the extension block of a property tag: a flags byte, then an
 * override operation (uint8) and a bool (int32) when bit 0x02 is set. Returns
 * false for a flag this reader doesn't know, whose payload size is unknown.
 */
function skipPropertyTagExtensions(cur) {
  const extensions = cur.readUInt8();
  if (extensions & ~0x02) return false;
  if (extensions & 0x02) cur.skip(1 + 4);
  return true;
}

export function readPropertyTag(cur, names, opts = {}) {
  if (opts.legacyPropertyTags) {
    return readLegacyPropertyTag(cur, names, opts.ue4Version ?? 0, opts.ue5Version ?? 0);
  }
  const name = readFNameAtCursor(cur, names);
  if (name === 'None') return { terminator: true };
  const typeName = readPropertyTypeName(cur, names);
  const size = cur.readInt32();
  const flags = cur.readUInt8();
  let arrayIndex = 0;
  if (flags & PTAG_HAS_ARRAY_INDEX) arrayIndex = cur.readInt32();
  let propertyGuid = null;
  if (flags & PTAG_HAS_PROPERTY_GUID) propertyGuid = cur.readGuid();
  const unsupportedExtensions = Boolean(flags & PTAG_HAS_PROPERTY_EXTS) && !skipPropertyTagExtensions(cur);
  return {
    terminator: false,
    name,
    type: typeName.name,
    typeParams: typeName.params,
    size,
    flags,
    arrayIndex,
    propertyGuid,
    unsupportedExtensions,
  };
}

/**
 * Read scalar/reference property values. Returns the decoded value or throws
 * if it doesn't know the type. Struct/Array/Set/Map are NOT handled here —
 * they're dispatched by readExportProperties via the structHandlers /
 * container handlers registries (wired in commits 2 + 3).
 *
 * The caller is responsible for ensuring the cursor lands at valueStart+size
 * whether or not this reader consumes exactly `size` bytes.
 */
function readScalarPropertyValue(cur, tag, names, opts) {
  const { type, size, flags } = tag;
  switch (type) {
    case 'IntProperty':    return size === 4 ? cur.readInt32() : null;
    case 'Int8Property':   return cur.readInt8();
    case 'Int16Property':  return size === 2 ? cur.readInt16() : null;
    case 'Int64Property':  return cur.readInt64AsNumber();
    case 'UInt16Property': return cur.readUInt16();
    case 'UInt32Property': return cur.readUInt32();
    case 'UInt64Property': return size === 8 ? cur.readUInt64AsNumber() : null;
    case 'FloatProperty':  return cur.readFloat();
    case 'DoubleProperty': return cur.readDouble();
    case 'BoolProperty':
      // For BoolProperty, size is typically 0 and value comes from BoolTrue flag bit.
      return Boolean(flags & PTAG_BOOL_TRUE);
    case 'ByteProperty':
      // Size=1 → raw uint8; size=8 → FName (enum value).
      if (size === 1) return cur.readUInt8();
      if (size === 8) return readFNameAtCursor(cur, names);
      return null;
    case 'EnumProperty':
      // Value is an FName (the enum entry name).
      return readFNameAtCursor(cur, names);
    case 'NameProperty':
      return readFNameAtCursor(cur, names);
    case 'StrProperty':
      return cur.readFString();
    case 'ObjectProperty':
    case 'ClassProperty':
    case 'WeakObjectProperty':
    case 'LazyObjectProperty':
    case 'InterfaceProperty': {
      // FPackageIndex: 0 = null ref, positive = export, negative = import.
      // A null ref is a legitimate value (common for optional object defaults);
      // return an explicit marker object so callers don't confuse it with a
      // "type not handled" unsupported marker.
      const idx = cur.readInt32();
      if (idx === 0) return { objectName: null, packageIndex: 0, kind: 'null' };
      if (!opts.resolve) return { packageIndex: idx };
      const resolved = opts.resolve(idx);
      return resolved ?? { packageIndex: idx };
    }
    case 'FieldPathProperty': {
      // FFieldPath serialization (UE 5.x):
      //   int32 PathCount
      //   PathCount × FName                             (8 bytes each)
      //   FPackageIndex ResolvedOwner (int32, 4 bytes)  [post-4.25; always present in UE 5.6]
      // References:
      //   Engine/Source/Runtime/CoreUObject/Private/UObject/FieldPath.cpp
      //     → FArchive& operator<<(FArchive& Ar, FFieldPath& InOutFieldPath)
      //   CUE4Parse master: CUE4Parse/UE4/Objects/UObject/FFieldPath.cs
      // Common occurrence in GAS-using projects: FGameplayAttribute.Attribute (TFieldPath<FProperty>)
      // encountered inside tagged custom-resource / FAttributeBasedFloat structs.
      const pathCount = cur.readInt32();
      if (pathCount < 0 || pathCount > 64) return null;  // defensive: real paths are 1-3 entries
      const path = [];
      for (let i = 0; i < pathCount; i++) path.push(readFNameAtCursor(cur, names));
      // Bound ResolvedOwner read by declared `size` — files serialized against
      // pre-FFieldPathOwnerSerialization versions omit it. UE 5.6 always has it.
      const consumed = 4 + pathCount * 8;
      let owner = null;
      if (size - consumed >= 4) {
        const ownerIdx = cur.readInt32();
        owner = opts.resolve
          ? (opts.resolve(ownerIdx) ?? { packageIndex: ownerIdx })
          : (ownerIdx === 0 ? null : { packageIndex: ownerIdx });
      }
      return { path, owner };
    }
    default:
      return null; // dispatcher throws → caller emits unsupported marker
  }
}

// Script ranges are relative to the export. Incomplete or zero ranges use
// the export base for the property reader and everything following its tags.
function propertyStreamPrefix(exportEntry) {
  const { scriptSerializationStartOffset: start, scriptSerializationEndOffset: end } = exportEntry;
  return start > 0 && end > start ? start : 0;
}

/**
 * UAssetImportData::Serialize writes its source files as one JSON FString
 * ahead of the tagged properties. Packages that predate the recorded script
 * range (1010) give no other hint, so step over the string only when it is
 * the JSON array that class writes.
 */
function skipImportSourceJson(cur, exportEntry, end, opts) {
  const classRef = exportEntry.classIndex < 0 ? opts.resolve?.(exportEntry.classIndex) : null;
  if (!classRef?.objectName?.endsWith('ImportData')) return;
  const start = cur.tell();
  try {
    const json = cur.readFString();
    if (cur.tell() <= end && json.startsWith('[') && json.trimEnd().endsWith(']')) return;
  } catch { /* no JSON string here */ }
  cur.seek(start);
}

/**
 * Walk the FPropertyTag stream of an export and return a map of property
 * name → decoded value (or `{unsupported, reason, ...}` marker).
 *
 * Contract: never silently skip. Unknown types, unreadable bytes, or flag
 * bits we don't understand emit a marker entry preserving the property name.
 * Callers can use the marker to decide whether to fall back to TCP / RC.
 *
 * @param {Buffer} buf  full .uasset / .umap buffer
 * @param {object} exportEntry  FObjectExport row (from readExportTable)
 * @param {string[]} names  resolved name table
 * @param {object} [opts]
 * @param {(idx: number) => any} [opts.resolve]  FPackageIndex resolver for Object refs
 * @param {Map<string, (cur, size, names, ctx) => any>} [opts.structHandlers]  struct dispatch (commit 2)
 * @param {Map<string, (cur, size, names, ctx) => any>} [opts.containerHandlers] container dispatch (commit 3)
 * @param {number} [opts.maxBytes]  response budget; truncates property list when exceeded
 * @returns {{
 *   properties: Record<string, any>,
 *   unsupported: Array<{name: string, reason: string, type?: string, size_bytes?: number}>,
 *   propertyCount: number,
 *   truncated: boolean,
 *   terminated: boolean,
 *   bytesConsumed: number
 * }}
 */
export function readExportProperties(buf, exportEntry, names, opts = {}) {
  if (opts.nativeExportDecoders && exportEntry.classIndex < 0) {
    const classImport = opts.imports[-exportEntry.classIndex - 1];
    if (classImport?.className === 'Class' && classImport.classPackage === '/Script/CoreUObject') {
      const path = opts.resolve(exportEntry.classIndex)?.packagePath;
      const decoder = opts.nativeExportDecoders.get(path);
      if (decoder) {
        const { serialOffset, serialSize } = exportEntry;
        const failure = (reason, detail) => ({
          properties: {}, unsupported: [{ name: '__stream__', reason, detail, type: path }],
          propertyCount: 0, truncated: reason === PARSER_REASONS.sizeBudgetExceeded,
          terminated: false, bytesConsumed: 0,
        });
        if (!Number.isSafeInteger(serialOffset) || !Number.isSafeInteger(serialSize) ||
            serialOffset < 0 || serialSize < 0 || serialSize > buf.length - serialOffset) {
          return failure(PARSER_REASONS.serialRangeOutOfBounds, 'Invalid native export span');
        }
        if (serialSize > (opts.maxBytes ?? Infinity)) {
          return failure(PARSER_REASONS.sizeBudgetExceeded, 'Native export exceeds requested byte budget');
        }
        const payload = new Cursor(buf.subarray(serialOffset, serialOffset + serialSize));
        try {
          const properties = decoder(payload, opts);
          if (payload.remaining()) throw new Error('Unconsumed native export bytes');
          return { properties, unsupported: [], propertyCount: Object.keys(properties).length,
            truncated: false, terminated: true, bytesConsumed: payload.tell() };
        } catch (err) {
          return failure(PARSER_REASONS.valueReadFailed, err.message);
        }
      }
    }
  }
  const cur = new Cursor(buf);
  // UE records the tagged-property region's bounds in the export entry from
  // SCRIPT_SERIALIZATION_OFFSET (1010) onward, RELATIVE to serialOffset. When
  // present they are authoritative: some classes serialize their own data ahead
  // of the property stream, so assuming properties begin at serialOffset is
  // wrong for them. A recorded 0 means "not tracked", not "starts at zero" —
  // the overwhelming majority of exports — so fall back to the whole serial
  // range there. Measured on a real project: of 84,113 exports, 2,422 carry a
  // non-zero start and ALL of them decode with these bounds while none decode
  // without.
  const prefix = propertyStreamPrefix(exportEntry);
  const start = exportEntry.serialOffset + prefix;
  const serialEnd = exportEntry.serialOffset + exportEntry.serialSize;
  const end = prefix
    ? Math.min(exportEntry.serialOffset + exportEntry.scriptSerializationEndOffset, serialEnd)
    : serialEnd;
  if (end > buf.length || start + 1 > buf.length) {
    return {
      properties: {},
      unsupported: [{ name: '__stream__', reason: PARSER_REASONS.serialRangeOutOfBounds }],
      propertyCount: 0,
      truncated: false,
      terminated: false,
      bytesConsumed: 0,
    };
  }
  cur.seek(start);
  if (!prefix) skipImportSourceJson(cur, exportEntry, end, opts);
  // Packages below PROPERTY_TAG_EXTENSION have NO leading
  // byte — the stream opens directly on a property FName. Consuming one there
  // desyncs immediately, which is why every such export was rejected below as
  // having an unexpected preamble.
  const preamble = opts.hasStreamPreamble === false ? 0x00 : cur.readUInt8();
  // We only tolerate preamble=0x00 empirically. Non-zero → likely a different
  // export format (UClass subclass preamble, etc.) — bail out with a marker.
  if (preamble !== 0x00) {
    return {
      properties: {},
      unsupported: [{ name: '__stream__', reason: PARSER_REASONS.unexpectedPreamble, size_bytes: preamble }],
      propertyCount: 0, truncated: false, terminated: false, bytesConsumed: 1,
    };
  }
  const res = readTaggedPropertyStream(cur, end, names, opts);
  return { ...res, bytesConsumed: cur.tell() - start };
}

/**
 * Core tagged-property loop. Reads from cursor's current position until
 * either the `None` terminator or `endOffset` is reached. No preamble —
 * for exports' top-level stream, the 1-byte preamble is consumed before
 * calling this (see readExportProperties).
 *
 * Exported so struct handlers (uasset-structs.mjs) can parse nested tagged
 * sub-streams using the same dispatch logic.
 */
export function readTaggedPropertyStream(cur, endOffset, names, opts = {}) {
  const maxBytes = opts.maxBytes ?? Infinity;
  const properties = {};
  const unsupported = [];
  let propertyCount = 0;
  let responseBytes = 0;
  let nodeGuid = null;
  let truncated = false;
  let terminated = false;
  // A nested stream that hit the budget reports it here, so its container is
  // marked rather than returned as if it were whole.
  const truncation = opts.truncation ?? { nested: 0 };
  const firstArrayIndex = new Map();
  const staticArrays = new Set();

  while (cur.tell() < endOffset) {
    let tag;
    try {
      tag = readPropertyTag(cur, names, opts);
    } catch (err) {
      unsupported.push({ name: '__stream__', reason: PARSER_REASONS.tagHeaderReadFailed, size_bytes: endOffset - cur.tell() });
      break;
    }
    if (tag.terminator) {
      terminated = true;
      break;
    }

    const valueStart = cur.tell();
    const valueEnd = valueStart + tag.size;
    if (tag.size < 0 || valueEnd > endOffset) {
      unsupported.push({ name: tag.name, reason: PARSER_REASONS.valueOverrunsSerial, type: tag.type, size_bytes: tag.size });
      break;
    }

    // A name filter applies before the budget, so an unrequested property
    // can't spend the bytes a requested one needs. Nested streams read whole.
    if (opts.propertyFilter && !opts.propertyFilter.has(tag.name)) {
      cur.seek(valueEnd);
      propertyCount += 1;
      continue;
    }

    if (responseBytes >= maxBytes) {
      truncated = true;
      if (unsupported.filter(u => u.reason === 'size_budget_exceeded').length < 20) {
        unsupported.push({ name: tag.name, reason: PARSER_REASONS.sizeBudgetExceeded });
      }
      cur.seek(valueEnd);
      propertyCount += 1;
      continue;
    }

    let value;
    let isUnsupported = false;
    let unsupportedMarker = null;
    let valueBytes = 0;

    if (tag.unsupportedExtensions) {
      isUnsupported = true;
      unsupportedMarker = { reason: PARSER_REASONS.propertyTagExtensions };
    } else {
      try {
        const fieldPath = opts.fieldPath ? opts.fieldPath + '.' + tag.name : tag.name;
        truncation.nested = 0;
        value = dispatchPropertyValue(cur, tag, names, {
          ...opts, propertyFilter: null, truncation, fieldPath, rootProperty: opts.rootProperty ?? tag.name,
          instanceIssues: opts.instanceIssues ?? unsupported,
        });
        if (truncation.nested > 0 && !value?.__unsupported__) {
          value = { __unsupported__: true, reason: PARSER_REASONS.sizeBudgetExceeded };
        }
        truncation.nested = 0;
        // Decoded text is often several times its saved size, so the caller's
        // budget counts what the caller receives.
        if (!opts.truncation && maxBytes !== Infinity && !value?.__unsupported__) {
          valueBytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
          if (valueBytes > maxBytes) {
            value = { __unsupported__: true, reason: PARSER_REASONS.sizeBudgetExceeded, decoded_bytes: valueBytes };
            valueBytes = 0;
            truncated = true;
          }
        }
        if (value && value.__unsupported__) {
          isUnsupported = true;
          // Carry forward any detail fields (struct_name, inner_type, detail, etc.)
          const { __unsupported__: _, ...rest } = value;
          unsupportedMarker = rest;
          value = undefined;
        }
      } catch (err) {
        isUnsupported = true;
        unsupportedMarker = err instanceof PropertyReadError ? err.issue : { reason: PARSER_REASONS.valueReadFailed };
      }
    }

    // Always realign cursor to the declared value boundary — defends against
    // handler under- or over-consume bugs.
    cur.seek(valueEnd);

    // Static array elements repeat one name. Keep every element instead of
    // letting the last one replace the others.
    const store = (stored) => {
      // Keep qualified layouts for callers that need to distinguish structurally
      // identical bindings and row types without changing the property JSON.
      if (opts.taggedStructTypes && stored && typeof stored === 'object') {
        const item = tag.type === 'ArrayProperty' ? tag.typeParams?.[0] : null;
        const struct = item?.name === 'StructProperty' ? item.params?.[0] :
          tag.type === 'StructProperty' ? tag.typeParams?.[0] : null;
        if (struct) opts.taggedStructTypes.set(stored, serializedStructPath(struct));
      }
      const existing = properties[tag.name];
      if (existing === undefined || !Object.hasOwn(properties, tag.name)) {
        properties[tag.name] = tag.arrayIndex > 0 && !isUnsupported ? { __arrayIndex: tag.arrayIndex, value: stored } : stored;
        firstArrayIndex.set(tag.name, tag.arrayIndex);
        return;
      }
      if (!staticArrays.has(tag.name)) {
        const first = firstArrayIndex.get(tag.name);
        const value0 = first > 0 && existing?.__arrayIndex === first ? existing.value : existing;
        properties[tag.name] = { __staticArray: { [first]: value0 } };
        staticArrays.add(tag.name);
      }
      properties[tag.name].__staticArray[tag.arrayIndex] = stored;
    };

    if (isUnsupported) {
      const entry = {
        unsupported: true,
        reason: unsupportedMarker.reason,
        type: tag.type,
        size_bytes: tag.size,
        ...unsupportedMarker,
      };
      store(entry);
      unsupported.push({ name: tag.name, ...entry, unsupported: undefined });
    } else {
      store(value);
      // Preserve the raw property value. Blueprint graph identities use FGuid::ToString(Digits).
      if (tag.name === 'NodeGuid' && tag.typeParams?.[0]?.name === 'Guid' && typeof value === 'string' && /^[a-fA-F0-9]{32}$/.test(value)) {
        nodeGuid = opts.legacyPropertyTags || (tag.flags & PTAG_BINARY_OR_NATIVE_SER)
          ? guidBytesToOracleHex(Buffer.from(value, 'hex')) : value.toUpperCase();
      }
    }
    propertyCount += 1;
    responseBytes += Math.max(tag.size, valueBytes);
  }

  if (truncated && opts.truncation) truncation.nested += 1;
  return { properties, unsupported, propertyCount, truncated, terminated, nodeGuid };
}

// AssetObjectProperty and AssetClassProperty are the names packages saved
// before UE 4.18 use for SoftObjectProperty and SoftClassProperty.
export const SOFT_REFERENCE_PROPERTY_TYPES = new Set([
  'SoftObjectProperty', 'SoftClassProperty', 'AssetObjectProperty', 'AssetClassProperty',
]);

// FPropertyTypeNameBuilder::AddPath stores outers from package to nearest owner.
// Older tags can carry only the leaf name.
export function serializedStructPath(type) {
  if (!type?.name) return null;
  return type.params?.length ? [...type.params.map(outer => outer.name), type.name].join('.') : type.name;
}

// Handler refusals that a self-describing tagged stream may still answer.
const UNKNOWN_NATIVE_LAYOUT_REASONS = new Set([
  PROPERTY_READ_REASON_GROUPS.structLayouts.bodyInstanceNativeLayoutUnknown,
]);

/**
 * Read one StructProperty value.
 *
 * A registered handler knows a struct's binary layout. It must consume the
 * declared size exactly: a handler that reads past it has decoded the next
 * property's bytes, and its answer looks valid. Anything else is tried as a
 * tagged sub-stream, which describes itself, needs no asset load for user
 * structs, and proves itself by ending with "None" on the last declared byte.
 *
 * That proof also covers structs flagged HasBinaryOrNativeSerialize without a
 * handler. The flag only says the struct has a custom Serialize(); many of
 * those (FConstraintInstance, FAnimNotifyEvent, FAlphaBlend) return false and
 * leave the engine to write ordinary tags.
 */
function readStructPropertyValue(cur, tag, names, opts) {
  const structName = tag.typeParams?.[0]?.name ?? null;
  const identity = serializedStructPath(tag.typeParams?.[0]);
  const start = cur.tell();
  const end = start + tag.size;
  const handler = identity && opts.structHandlers?.get(identity);
  const native = Boolean(tag.flags & PTAG_BINARY_OR_NATIVE_SER);
  // Legacy tags carry no native flag, so the layout that fits exactly decides.
  const flagChoices = opts.legacyPropertyTags
    ? [tag.flags | PTAG_BINARY_OR_NATIVE_SER, tag.flags & ~PTAG_BINARY_OR_NATIVE_SER] : [tag.flags];
  for (const flags of handler ? flagChoices : []) {
    cur.seek(start);
    let value;
    try {
      value = handler(cur, { ...tag, flags }, names, opts);
    } catch (err) {
      if (opts.legacyPropertyTags) continue;
      throw err;
    }
    if (!value?.__unsupported__ && cur.tell() === end) return value;
    if (opts.legacyPropertyTags) continue;
    if (value?.__unsupported__ && !UNKNOWN_NATIVE_LAYOUT_REASONS.has(value.reason)) return value;
    if (!value?.__unsupported__) {
      return { __unsupported__: true, reason: PARSER_REASONS.structPayloadSizeMismatch, struct_name: identity };
    }
  }
  cur.seek(start);
  if (tag.size > 0) {
    const sub = readTaggedPropertyStream(cur, end, names, opts);
    if (opts.instanceDepth && (!sub.terminated || sub.unsupported.length || sub.truncated)) {
      return { __unsupported__: true, reason: 'incomplete_instance_field', struct_name: structName };
    }
    const complete = sub.terminated && cur.tell() === end;
    if (complete && sub.truncated) {
      return { __unsupported__: true, reason: PARSER_REASONS.sizeBudgetExceeded, struct_name: identity };
    }
    // Eight native bytes can spell an empty stream (an FName member set to
    // None), so a native struct needs at least one tag as evidence.
    if (complete && (!native || sub.propertyCount > 0)) {
      if (opts.resolvedUnknownStructs && structName) opts.resolvedUnknownStructs.add(structName);
      return sub.properties;
    }
    if (!native && !opts.legacyPropertyTags) {
      return { __unsupported__: true, reason: PARSER_REASONS.structStreamIncomplete, struct_name: identity };
    }
  }
  return { __unsupported__: true, reason: PARSER_REASONS.unknownStruct, struct_name: identity };
}

/**
 * Dispatch a property value based on its type. Returns either the decoded
 * value or a sentinel `{__unsupported__: true, reason}` marker. Exceptions
 * bubble to the caller.
 */
function dispatchPropertyValue(cur, tag, names, opts) {
  const { type } = tag;
  if (type === 'StructProperty') return readStructPropertyValue(cur, tag, names, opts);
  if (type === 'ArrayProperty' || type === 'SetProperty' || type === 'MapProperty') {
    const handler = opts.containerHandlers?.get(type);
    if (handler) return handler(cur, tag, names, opts);
    return { __unsupported__: true, reason: GENERIC_CONTAINER_FALLBACK_REASON };
  }
  if (type === 'DelegateProperty' || type === 'MulticastDelegateProperty' ||
      type === 'MulticastInlineDelegateProperty' || type === 'MulticastSparseDelegateProperty') {
    return { __unsupported__: true, reason: PARSER_REASONS.delegateNotSerialized };
  }
  if (type === 'TextProperty') {
    const end = cur.tell() + tag.size;
    try {
      const text = readTextPropertyValue(cur, names, opts);
      if (text !== null && cur.tell() === end) return text;
    } catch { /* an unsupported history keeps the explicit marker below */ }
    return { __unsupported__: true, reason: PARSER_REASONS.localizedText };
  }
  if (SOFT_REFERENCE_PROPERTY_TYPES.has(type)) {
    const handler = opts.structHandlers?.get('SoftObjectPath');
    if (handler) return handler(cur, tag, names, opts);
    return { __unsupported__: true, reason: PARSER_REASONS.unknownPropertyType, detail: type };
  }

  const valueStart = cur.tell();
  const val = readScalarPropertyValue(cur, tag, names, opts);
  if (val !== null && val !== undefined && type !== 'BoolProperty' && cur.tell() !== valueStart + tag.size) {
    return { __unsupported__: true, reason: PARSER_REASONS.valueReadFailed, detail: `${type} payload size mismatch` };
  }
  if (val === null || val === undefined) {
    return { __unsupported__: true, reason: PARSER_REASONS.unknownPropertyType, detail: type };
  }
  return val;
}

// ── UEdGraphNode pin-block parser (S-B-base, M-new) ─────────────────────
//
// UEdGraphNode::Serialize() writes:
//   1. Super::Serialize(Ar)  → UObject tagged UPROPERTY block (terminated by
//      FName "None"), handled above by readExportProperties.
//   2. int32 post-tag sentinel = 0. Empirically required on all K2Node /
//      EdGraphNode_Comment exports (verified across 415 nodes in 6 fixtures,
//      2026-04-21). Not documented in EdGraphNode.cpp but observed from
//      UObject::Serialize's SerializeScriptProperties tail.
//   3. UEdGraphPin::SerializeAsOwningNode(Ar, Pins)  → pin trailer:
//        int32 ArrayNum
//        ArrayNum × FEdGraphPin (via SerializePin, ResolveType=OwningNode):
//          int32 bNullPtr (FArchive serializes bool as int32)
//          if bNullPtr == 0:
//            int32 FPackageIndex OwningNode     ← points back at this export
//            FGuid PinId                         (16 bytes)
//            UEdGraphPin::Serialize(Ar):         ← full pin body (CP2+)
//              int32 OwningNode FPackageIndex   (redundant with above)
//              FGuid PinId                      (redundant with above)
//              FName PinName                    (8 bytes)
//              FText PinFriendlyName            (variable; 5 bytes if empty)
//              int32 SourceIndex                (UE 5.0+ custom version gate)
//              FString PinToolTip
//              uint8 Direction                  (EGPD_Input=0, EGPD_Output=1)
//              FEdGraphPinType PinType
//              FString DefaultValue
//              FString AutogeneratedDefaultValue
//              int32 DefaultObject FPackageIndex
//              FText DefaultTextValue
//              SerializePinArray LinkedTo       ← reference-shaped edges
//              SerializePinArray SubPins        ← reference-shaped
//              SerializePin ParentPin            (reference-shaped)
//              SerializePin ReferencePassThroughConnection
//              FGuid PersistentGuid             (16 bytes)
//              uint32 BitField
// References:
//   Engine/Source/Runtime/Engine/Private/EdGraph/EdGraphNode.cpp::Serialize()
//   Engine/Source/Runtime/Engine/Private/EdGraph/EdGraphPin.cpp
//     ::SerializePinArray, ::SerializePin, ::Serialize

// FUE5MainStreamObjectVersion's GUID, byte-swapped per uint32 the way the
// custom-version table stores it: 697DD581-E64F41AB-AA4A51EC-BEB7B628.
const UE5_MAINSTREAM_VERSION_KEY = '81d57d69ab414fe6ec514aaa28b6b7be';

// FUE5MainStreamObjectVersion::EdGraphPinSourceIndex — the version that added
// int32 SourceIndex to FEdGraphPin. UE5MainStreamObjectVersions.inl:161.
const EDGRAPH_PIN_SOURCE_INDEX_VERSION = 50;

// FUE5ReleaseStreamObjectVersion's GUID, byte-swapped per uint32:
// D89B5E42-24BD4D46-8412ACA8-DF641779.
const UE5_RELEASE_VERSION_KEY = '425e9bd8464dbd24a8ac1284791764df';

// FUE5ReleaseStreamObjectVersion::SerializeFloatPinDefaultValuesAsSinglePrecision
// — the version that added the trailing int32 to FEdGraphPinType.
// UE5ReleaseStreamObjectVersions.inl:118.
const SINGLE_PRECISION_FLOAT_PIN_DEFAULTS_VERSION = 36;

// FFortniteMainBranchObjectVersion's GUID, byte-swapped per uint32:
// 601D1886-AC644F84-AA16D3DE-0DEAC7D6.
const FORTNITE_MAIN_VERSION_KEY = '86181d60844f64acded316aad6c7ea0d';

// FFortniteMainBranchObjectVersion::AddDevNotesToFText — the version that
// added an editor-only FString DevNotes after a Base-history FText's
// SourceString (FTextHistory_Base::Serialize, TextHistory.cpp).
// FortniteMainBranchObjectVersions.inl:794.
const FTEXT_DEV_NOTES_VERSION = 260;

/**
 * Which optional fields does this package's pin layout contain?
 *
 * `UEdGraphPin::Serialize` gates `SourceIndex` on a CUSTOM version, not on the
 * package's UE5 version, so the answer varies per package inside one engine —
 * a 5.8 install ships plenty of content saved long before the gate. UE reads a
 * missing custom version as -1, so a package with no entry for the GUID
 * predates the field and must NOT be given the skip.
 *
 * @param {{customVersions?: Array<{key: string, version: number}>}} summary
 * @returns {{hasSourceIndex: boolean, hasSinglePrecisionFloatPinDefaults: boolean, hasFTextDevNotes: boolean}}
 */
/**
 * How does this package lay out its tagged-property stream?
 *
 * Two gates one version apart. Below `PROPERTY_TAG_COMPLETE_TYPE_NAME` (1012)
 * the tag uses the legacy layout. The 1-byte serialization-control "preamble"
 * of an object's stream, and the extension byte that ends each legacy tag,
 * arrived with `PROPERTY_TAG_EXTENSION` (1011), so a 1011 package has a
 * preamble and legacy tags at once.
 *
 * @param {{fileVersionUE4?: number, fileVersionUE5?: number}} summary
 * @returns {{legacyPropertyTags: boolean, ue4Version: number, ue5Version: number, hasStreamPreamble: boolean}} plus the pin layout flags, which text and pin-type properties share
 */
export function propertyTagLayoutForPackage(summary) {
  const ue5 = Number(summary?.fileVersionUE5) || 0;
  return {
    legacyPropertyTags: ue5 < UE5_PROPERTY_TAG_COMPLETE_TYPE_NAME,
    ue4Version: Number(summary?.fileVersionUE4) || 0,
    ue5Version: ue5,
    hasStreamPreamble: ue5 >= UE5_PROPERTY_TAG_EXTENSION,
    ...pinBlockLayoutForPackage(summary),
  };
}

export function pinBlockLayoutForPackage(summary) {
  const versions = summary?.customVersions ?? [];
  const versionFor = key => {
    const entry = versions.find(v => v.key === key);
    return Number.isFinite(entry?.version) ? entry.version : -1;
  };
  return {
    hasSourceIndex: versionFor(UE5_MAINSTREAM_VERSION_KEY) >= EDGRAPH_PIN_SOURCE_INDEX_VERSION,
    // FEdGraphPinType's trailing bSerializeAsSinglePrecisionFloat. Assuming a
    // fixed-size pin type overshoots by 4 bytes on any package below this,
    // desyncing from pin 0 onward.
    hasSinglePrecisionFloatPinDefaults:
      versionFor(UE5_RELEASE_VERSION_KEY) >= SINGLE_PRECISION_FLOAT_PIN_DEFAULTS_VERSION,
    // A Base-history FText (a pin's FriendlyName or DefaultTextValue) carries
    // a trailing DevNotes FString from this version on. Without it the reader
    // stops 4 bytes early and the rest of the pin array desyncs.
    hasFTextDevNotes: versionFor(FORTNITE_MAIN_VERSION_KEY) >= FTEXT_DEV_NOTES_VERSION,
  };
}

// The anim state-machine node classes. A closed set rather than a prefix,
// because "AnimState" is not a reliable marker on its own and this family is
// small and stable. All derive from UAnimStateNodeBase : UEdGraphNode, except
// UAnimStateEntryNode which derives from UEdGraphNode directly — either way
// they serialize the same pin-block trailer.
const ANIM_STATE_NODE_CLASSES = new Set([
  'AnimStateNode',
  'AnimStateEntryNode',
  'AnimStateTransitionNode',
  'AnimStateConduitNode',
  'AnimStateAliasNode',
]);

/**
 * Class-name predicate for UEdGraphNode exports. Matches all UEdGraphNode
 * subclasses whose bytes carry the pin-block trailer. Uses a broad prefix
 * match rather than a hardcoded K2Node enumeration so uncommon subclasses
 * (K2Node_CallParentFunction, K2Node_AddComponent, K2Node_PromotableOperator
 * etc.) get first-class coverage. Note: UE strips U/A prefixes at
 * serialization (D63), so byte-level class_name is "K2Node_*", never "UK2Node_*".
 *
 * The real question is "does this class derive from UEdGraphNode", which the
 * byte stream cannot answer before UE 5.7's import type hierarchies (D166), so
 * the name is a proxy. Every family below was confirmed by parsing real assets
 * and checking the result is a clean pin block, not by reading names alone.
 *
 * AnimGraph note: UAnimGraphNode_Base derives from UK2Node, so AnimGraph nodes
 * were always readable — the "K2Node_" *name* prefix was the only thing hiding
 * them, and it hid the entire family. The underscore in "AnimGraphNode_" is
 * load-bearing: UAnimGraphNodeBinding_Base shares the bare prefix, is not a
 * node at all, and parses as malformed with a null GUID.
 *
 * @param {string|null|undefined} className
 * @returns {boolean}
 */
export function isGraphNodeExportClass(className) {
  if (!className) return false;
  return className.startsWith('K2Node_')
    || className.startsWith('AnimGraphNode_')
    || className === 'EdGraphNode_Comment'
    || ANIM_STATE_NODE_CLASSES.has(className);
}

/**
 * Read the UEdGraphNode pin-block: header + per-pin bodies.
 *
 * Layout details documented in the block-comment above isGraphNodeExportClass.
 * Each `pins[]` entry has shape:
 *   {
 *     pin_id: '32-hex' | null,           // null when bNullPtr=true (orphan)
 *     name: FName string | null,         // pin display name ('exec', 'Then', param names) — CP2+
 *                                        //   used by Oracle-A-v2 hybrid matching (D68)
 *     direction: 'EGPD_Input' | 'EGPD_Output' | null,
 *     linked_to_raw: [                   // CP3 input — reference-shaped
 *       { owning_node_package_index: int32, pin_id: '32-hex' }
 *     ],
 *     sub_pins_raw: [reference],         // children of a split pin
 *     parent_pin_raw: reference | null,   // parent of a split child
 *     default_is_ignored: bool,           // BitField bit 3
 *     bOrphanedPin: bool,                // BitField bit 5; oracle drops these at load
 *     malformed: bool                    // true → byte stream ran out / unknown FText history
 *   }
 *
 * Caller must have verified the export's class is a graph-node class via
 * isGraphNodeExportClass(). Calling on non-graph-node exports will misread
 * garbage bytes.
 *
 * @param {Buffer} buf              full .uasset / .umap buffer
 * @param {object} exportEntry      FObjectExport row (from readExportTable)
 * @param {string[]} names          resolved name table
 * @param {object} [opts]           passed to readExportProperties
 * @returns {{
 *   postTagOffset: number,
 *   sentinel: number,
 *   pinBlockOffset: number,
 *   arrayCount: number,
 *   pins: Array<object>,
 *   nodeGuid: string | null,
 *   tagBytesConsumed: number,
 *   bytesConsumed: number,
 *   malformed: boolean
 * }}
 */
export function parsePinBlock(buf, exportEntry, names, opts = {}) {
  const tagResult = readExportProperties(buf, exportEntry, names, opts);
  const postTagOffset = exportEntry.serialOffset + propertyStreamPrefix(exportEntry) + tagResult.bytesConsumed;
  const exportEnd = exportEntry.serialOffset + exportEntry.serialSize;
  const nodeGuid = tagResult.nodeGuid ?? null;

  if (!tagResult.terminated || postTagOffset + 8 > Math.min(exportEnd, buf.length)) {
    return {
      postTagOffset, sentinel: null, pinBlockOffset: postTagOffset,
      arrayCount: 0, pins: [], nodeGuid,
      tagBytesConsumed: tagResult.bytesConsumed,
      bytesConsumed: postTagOffset - exportEntry.serialOffset,
      malformed: true,
    };
  }

  const sentinel = buf.readInt32LE(postTagOffset);
  const pinBlockOffset = postTagOffset + 4;
  const arrayCount = buf.readInt32LE(pinBlockOffset);

  if (sentinel !== 0 || arrayCount < 0 || arrayCount > 10_000) {
    return {
      postTagOffset, sentinel, pinBlockOffset, arrayCount, pins: [], nodeGuid,
      tagBytesConsumed: tagResult.bytesConsumed,
      bytesConsumed: pinBlockOffset + 4 - exportEntry.serialOffset,
      malformed: true,
    };
  }

  // Walk pin bodies. Cursor starts AFTER the int32 PinCount.
  const cur = new Cursor(buf);
  cur.seek(pinBlockOffset + 4);
  const pins = [];
  let blockMalformed = false;

  for (let i = 0; i < arrayCount; i++) {
    if (cur.tell() >= exportEnd) {
      blockMalformed = true;
      break;
    }
    try {
      pins.push(readPinBody(cur, names, exportEnd, opts));
    } catch (err) {
      blockMalformed = true;
      pins.push({ pin_id: null, direction: null, linked_to_raw: [], malformed: true, error: String(err.message ?? err) });
      break;
    }
  }

  return {
    postTagOffset, sentinel, pinBlockOffset, arrayCount, pins, nodeGuid,
    tagBytesConsumed: tagResult.bytesConsumed,
    bytesConsumed: cur.tell() - exportEntry.serialOffset,
    malformed: blockMalformed,
  };
}

// ── pin-body reader ──────────────────────────────────────────────────
//
// Reads ONE FEdGraphPin from cursor (the SerializePin entry from the owning
// node's Pins array, plus the inner UEdGraphPin::Serialize body when
// bNullPtr=false). Cursor advances exactly to the next pin's bNullPtr.
//
// Returned shape per pins[] entry above. bNullPtr=true entries are kept in
// the returned array (their pin_id/direction are null) so callers can match
// arrayCount; CP3's resolveLinkedToEdges drops them when emitting edges.

/**
 * @param {Cursor} cur
 * @param {string[]} names
 * @param {number} exportEnd  absolute byte offset of last byte in this export
 * @returns {{
 *   pin_id: string | null,
 *   direction: 'EGPD_Input' | 'EGPD_Output' | null,
 *   linked_to_raw: Array<{ owning_node_package_index: number, pin_id: string }>,
 *   sub_pins_raw?: Array<{ owning_node_package_index: number, pin_id: string }>,
 *   parent_pin_raw?: { owning_node_package_index: number, pin_id: string } | null,
 *   default_is_ignored?: boolean,
 *   default_value?: string,
 *   autogenerated_default_value?: string,
 *   default_object?: object,
 *   default_text_value?: string,
 *   malformed?: boolean
 * }}
 */
function readPinBody(cur, names, exportEnd, opts = {}) {
  // Outer SerializePin (ResolveType=OwningNode):
  //   int32 bNullPtr; if !bNullPtr: int32 OwningNode + FGuid PinId + recursive UEdGraphPin::Serialize
  const bNullPtr = cur.readInt32() !== 0;
  if (bNullPtr) {
    return { pin_id: null, name: null, direction: null, linked_to_raw: [], bOrphanedPin: false };
  }
  // Skip outer OwningNode FPackageIndex (4 bytes).
  cur.skip(4);
  // Outer PinId (16 bytes) — this is the canonical PinId.
  const pinIdHex = cur.readBytes(16);
  const pin_id = guidBytesToOracleHex(pinIdHex);

  // Inner UEdGraphPin::Serialize body. Field order verified against
  // EdGraphPin.cpp::Serialize() (UE 5.6, lines 1670-1791).

  // OwningNode (redundant) + PinId (redundant) — skip 20 bytes.
  cur.skip(20);
  // FName PinName. Captured for Oracle-A-v2 hybrid matching (D68): when a
  // pin's disk ID doesn't appear in oracle (K2Node_EditablePinBase /
  // K2Node_PromotableOperator regenerate IDs via FGuid::NewGuid() on load),
  // the (node_guid, pin_name) tuple still matches across the divide.
  const pin_name = readFNameAtCursor(cur, names);
  // FText PinFriendlyName.
  skipFText(cur, opts);
  // int32 SourceIndex — present only when the PACKAGE says so. See
  // pinBlockLayoutForPackage: skipping it unconditionally eats 4 bytes of the
  // next field on any package saved before the gate, and every later pin
  // desyncs.
  if (opts.hasSourceIndex !== false) {
    cur.skip(4);
  }
  // FString PinToolTip.
  skipFString(cur);
  // uint8 Direction.
  const dirByte = cur.readUInt8();
  const direction = dirByte === 0 ? 'EGPD_Input' : dirByte === 1 ? 'EGPD_Output' : null;
  // FEdGraphPinType. Its leading PinCategory tells exec pins from data pins.
  const pinTypeOffset = cur.tell();
  const pin_category = readFNameAtCursor(cur, names);
  cur.seek(pinTypeOffset);
  skipEdGraphPinType(cur, opts);
  // FString DefaultValue.
  const defaultValue = cur.readFString();
  // FString AutogeneratedDefaultValue.
  const autogeneratedDefaultValue = cur.readFString();
  // int32 DefaultObject FPackageIndex.
  const defaultObjectIndex = cur.readInt32();
  let defaultObject = null;
  if (defaultObjectIndex !== 0) {
    defaultObject = opts.resolve?.(defaultObjectIndex) ?? { packageIndex: defaultObjectIndex };
  }
  // FText DefaultTextValue.
  const defaultTextValue = readFText(cur, opts);
  // SerializePinArray LinkedTo (resolveType=LinkedTo) — capture for CP3.
  const linked_to_raw = readPinReferenceArray(cur);
  const sub_pins_raw = readPinReferenceArray(cur);
  const parent_pin_raw = readPinReferenceSingle(cur);
  readPinReferenceSingle(cur); // ReferencePassThroughConnection
  // FGuid PersistentGuid (16 bytes) — only when !IsFilterEditorOnly, which is
  // always true for editor uassets. UE5 .uasset always has it.
  cur.skip(16);
  // uint32 BitField. Layout per EdGraphPin.cpp:1734-1741:
  //   bit 0: bHidden, bit 1: bNotConnectable, bit 2: bDefaultValueIsReadOnly,
  //   bit 3: bDefaultValueIsIgnored, bit 4: bAdvancedView, bit 5: bOrphanedPin.
  // bOrphanedPin pins survive in serialization (bSavePinIfOrphaned + SaveAll
  // orphan mode) but are pruned at load by AreOrphanPinsEnabled() so Oracle
  // never sees them. Filter at edge-emission to match Oracle.
  const bitField = cur.readUInt32();
  const bOrphanedPin = (bitField & (1 << 5)) !== 0;
  const default_is_ignored = (bitField & (1 << 3)) !== 0;

  const out = { pin_id, name: pin_name, direction, pin_category, linked_to_raw, sub_pins_raw, parent_pin_raw, default_is_ignored, bOrphanedPin };
  if (defaultValue !== '') out.default_value = defaultValue;
  if (autogeneratedDefaultValue !== '') out.autogenerated_default_value = autogeneratedDefaultValue;
  if (defaultObject) out.default_object = defaultObject;
  if (defaultTextValue !== '') out.default_text_value = defaultTextValue;
  return out;
}

/**
 * Convert a 16-byte FGuid buffer (LE on disk) to the Oracle-aligned
 * 32-upper-hex string (FGuid::ToString(EGuidFormats::Digits) format).
 * @param {Buffer} bytes
 * @returns {string}
 */
export function guidBytesToOracleHex(bytes) {
  // FGuid stores 4 little-endian uint32s. ToString(Digits) prints them as
  // 8-hex BE per uint32. So read each uint32 LE and emit as %08X.
  let out = '';
  for (let g = 0; g < 4; g++) {
    const v = bytes.readUInt32LE(g * 4);
    out += (v >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }
  return out;
}

/**
 * Skip an FString value (length-prefixed; positive=ANSI, negative=UTF-16).
 * @param {Cursor} cur
 */
function skipFString(cur) {
  cur.readFString();
}

/**
 * Read an FText value. Layout (UE 5.6, all custom versions latest):
 *   int32 Flags
 *   int8 HistoryType
 *   if HistoryType == None(-1) or unknown:
 *     int32 bHasCultureInvariantString
 *     if true: FString CultureInvariantString
 *   if HistoryType == Base(0):
 *     FString Namespace + FString Key + FString SourceString
 *     + FString DevNotes when opts.hasFTextDevNotes (FortniteMain >= 260)
 *   other types: throws (unhandled)
 *
 * Pin FriendlyName + DefaultTextValue overwhelmingly use None or Base.
 * @param {Cursor} cur
 * @returns {string}
 */
/**
 * Consume one FFormatArgumentValue.
 *
 * `EFormatArgumentType` is serialized BY INDEX (the engine header says so
 * explicitly), so these ordinals are the wire contract:
 *   0 Int (int64) · 1 UInt (uint64) · 2 Float (4) · 3 Double (8)
 *   4 Text (a nested FText) · 5 Gender (stored as UInt)
 *
 * Per `operator<<(FStructuredArchive::FSlot, FFormatArgumentValue&)`.
 */
function skipFormatArgumentValue(cur, opts) {
  const type = cur.readInt8();
  switch (type) {
    case 0: case 1: case 5: cur.skip(8); return; // Int / UInt / Gender
    case 2: cur.skip(4); return;                 // Float
    case 3: cur.skip(8); return;                 // Double
    case 4: readFText(cur, opts); return;        // Text — recursive
    default:
      throw new Error(`unsupported FFormatArgumentValue type=${type} at offset ${cur.tell() - 1}`);
  }
}

/**
 * Read an FText, returning its source string where one exists.
 *
 * Only the history types actually observed on disk are implemented. An
 * unimplemented one THROWS rather than guessing a length: FText is
 * variable-width, so mis-consuming it desyncs every following pin and turns a
 * loud failure into a silently truncated graph.
 */
export function readFText(cur, opts = {}) {
  cur.skip(4); // Flags
  const historyType = cur.readInt8();
  if (historyType === -1) {
    // None case: bHasCultureInvariantString + optional payload.
    const hasInv = cur.readInt32() !== 0;
    return hasInv ? cur.readFString() : '';
  }
  if (historyType === 0) {
    // Base case: Namespace + Key + SourceString, then the editor-only
    // DevNotes FString when the package is new enough (see
    // pinBlockLayoutForPackage). Editor .uasset files are never saved with
    // editor-only data filtered, so the version alone decides.
    cur.readFString();
    cur.readFString();
    const source = cur.readFString();
    if (opts.hasFTextDevNotes === true) cur.readFString();
    return source;
  }
  if (historyType === 1) {
    // NamedFormat. FTextHistory_Generated::Serialize writes nothing, then a
    // NESTED FText (the format string) and TSortedMap<FString,
    // FFormatArgumentValue> — an int32 count followed by key/value pairs.
    // Per FTextHistory_NamedFormat::Serialize.
    //
    // Unimplemented until now, and it was the single largest cause of
    // mid-array pin desync: every failing node in one 5.6 project (360 of 360)
    // aborted here, plus 60 in UE 5.8's engine plugins.
    readFText(cur, opts);
    const argCount = cur.readInt32();
    if (argCount < 0 || argCount > 100_000) {
      throw new Error(`implausible FText NamedFormat argument count=${argCount} at offset ${cur.tell() - 4}`);
    }
    for (let i = 0; i < argCount; i++) {
      cur.readFString();          // argument name
      skipFormatArgumentValue(cur, opts);
    }
    return '';
  }
  throw new Error(`unsupported FText HistoryType=${historyType} at offset ${cur.tell() - 1}`);
}

/**
 * Read an FText held by a property. Returns its source string, a
 * `{stringTable, key}` reference for a string-table text, or null for a
 * generated text (a formatted number, date or pattern) that has no one source
 * string. The caller checks the bytes consumed.
 */
export function readTextPropertyValue(cur, names, opts = {}) {
  const start = cur.tell();
  cur.skip(4); // Flags
  const historyType = cur.readInt8();
  if (historyType === 11) { // StringTableEntry
    return { stringTable: readFNameAtCursor(cur, names), key: cur.readFString() };
  }
  if (historyType !== 0 && historyType !== -1) return null;
  cur.seek(start);
  return readFText(cur, opts);
}

function skipFText(cur, opts) {
  readFText(cur, opts);
}

/**
 * Skip an FEdGraphPinType (UE 5.6, all custom versions latest).
 * Layout per EdGraphPin.cpp::Serialize():
 *   FName PinCategory                            (8)
 *   FName PinSubCategory                         (8)
 *   FPackageIndex PinSubCategoryObject           (4)
 *   uint8 ContainerType                          (1)
 *   if ContainerType == Map(3):
 *     FEdGraphTerminalType PinValueType          (32)
 *   int32 bIsReference                           (4)
 *   int32 bIsWeakPointer                         (4)
 *   FSimpleMemberReference PinSubCategoryMemberReference:
 *     FPackageIndex MemberParent                 (4)
 *     FName MemberName                           (8)
 *     FGuid MemberGuid                           (16)
 *   int32 bIsConst                               (4)
 *   int32 bIsUObjectWrapper                      (4)
 *   int32 bSerializeAsSinglePrecisionFloat      (4) — UE 5.0+
 * @param {Cursor} cur
 */
function skipEdGraphPinType(cur, opts = {}) {
  cur.skip(8 + 8 + 4); // PinCategory + PinSubCategory + PinSubCategoryObject
  const containerType = cur.readUInt8();
  if (containerType === 3) {
    // Map → nested FEdGraphTerminalType.
    skipEdGraphTerminalType(cur);
  }
  cur.skip(4 + 4); // bIsReference + bIsWeakPointer
  cur.skip(4 + 8 + 16); // FSimpleMemberReference
  cur.skip(4 + 4); // bIsConst + bIsUObjectWrapper
  // bSerializeAsSinglePrecisionFloat is gated on FUE5ReleaseStreamObjectVersion
  // >= SerializeFloatPinDefaultValuesAsSinglePrecision. Skipping it
  // unconditionally overshoots by 4 bytes on older packages, which desyncs the
  // pin array from its very first entry.
  if (opts.hasSinglePrecisionFloatPinDefaults !== false) cur.skip(4);
}

/** Read the FEdGraphPinType that skipEdGraphPinType steps over. */
export function readEdGraphPinType(cur, names, opts = {}) {
  const ref = () => {
    const index = cur.readInt32();
    return index === 0 ? null : opts.resolve?.(index) ?? { packageIndex: index };
  };
  const bool = () => cur.readInt32() !== 0;
  const type = {
    category: readFNameAtCursor(cur, names), subCategory: readFNameAtCursor(cur, names), subCategoryObject: ref(),
    container: ['none', 'array', 'set', 'map'][cur.readUInt8()] ?? 'unknown',
  };
  if (type.container === 'map') {
    type.valueType = {
      category: readFNameAtCursor(cur, names), subCategory: readFNameAtCursor(cur, names), subCategoryObject: ref(),
      isConst: bool(), isWeakPointer: bool(), isUObjectWrapper: bool(),
    };
  }
  Object.assign(type, { isReference: bool(), isWeakPointer: bool() });
  cur.skip(4 + 8 + 16); // FSimpleMemberReference
  Object.assign(type, { isConst: bool(), isUObjectWrapper: bool() });
  if (opts.hasSinglePrecisionFloatPinDefaults !== false) cur.skip(4);
  return type;
}

/**
 * Skip an FEdGraphTerminalType (32 bytes when bools serialized as int32).
 *   FName TerminalCategory                       (8)
 *   FName TerminalSubCategory                    (8)
 *   FPackageIndex TerminalSubCategoryObject      (4)
 *   int32 bTerminalIsConst                       (4)
 *   int32 bTerminalIsWeakPointer                 (4)
 *   int32 bTerminalIsUObjectWrapper              (4)
 * @param {Cursor} cur
 */
function skipEdGraphTerminalType(cur) {
  cur.skip(8 + 8 + 4 + 4 + 4 + 4);
}

/**
 * Read a SerializePinArray with ResolveType ∈ {LinkedTo, SubPins} (i.e.,
 * NOT OwningNode). Each non-null entry is a reference: {OwningNode FPackageIndex,
 * PinId FGuid}. Null entries (bNullPtr=true) are dropped from the result —
 * matches Oracle-A's GetOwningNodeUnchecked() null-check behavior.
 * @param {Cursor} cur
 * @returns {Array<{ owning_node_package_index: number, pin_id: string }>}
 */
function readPinReferenceArray(cur) {
  const count = cur.readInt32();
  const refs = [];
  for (let i = 0; i < count; i++) {
    const ref = readPinReferenceSingle(cur);
    if (ref) refs.push(ref);
  }
  return refs;
}

function readPinReferenceSingle(cur) {
  if (cur.readInt32() !== 0) return null;
  return {
    owning_node_package_index: cur.readInt32(),
    pin_id: guidBytesToOracleHex(cur.readBytes(16)),
  };
}

/** Why a node's pin block could not be read, for replies that must not look unlinked. */
export function pinBlockFailure(block) {
  const failedPin = block.pins.find(pin => pin.malformed);
  if (failedPin) return `pin_block_unreadable: ${failedPin.error}`;
  if (block.sentinel === null) return 'property_stream_unterminated';
  if (block.malformed) return 'pin_block_malformed';
  if (!block.nodeGuid) return 'node_guid_missing';
  return null;
}

/**
 * Object path of a graph export below its asset, such as
 * "AnimGraph.AnimGraphNode_StateMachine_0.Locomotion". Object names are unique
 * within their outer, so the path is unique in the package.
 */
export function graphExportPath(exports, exportIndex) {
  const parts = [];
  const seen = new Set();
  let entry = exports[exportIndex - 1];
  // The asset export itself (no outer) is the root and is left out.
  while (entry && !seen.has(entry) && (entry.outerIndex > 0 || parts.length === 0)) {
    seen.add(entry);
    parts.unshift(entry.objectName);
    entry = exports[entry.outerIndex - 1];
  }
  return parts.join('.');
}

/**
 * Walk every graph-node export's pin block and resolve LinkedTo references
 * into Oracle-A-v2-aligned graphs shape.
 *
 * CP3 (LinkedTo raw → resolved edges) + CP5 (graph-name grouping via
 * one-hop outerIndex walk) fused — they share the same pass through
 * the export table, so keeping them together avoids re-walking.
 *
 * Layout of output matches Oracle-A-v2:
 *   {
 *     schema_version: "sb-base-v1",
 *     graphs: {
 *       "<graph_name>": {
 *         "nodes": {
 *           "<node_guid>": {
 *             "class_name": "K2Node_CallFunction",
 *             "pins": {
 *               "<pin_id>": {
 *                 "name": "execute",              // D68 hybrid-match key
 *                 "direction": "EGPD_Input",
 *                 "linked_to": [
 *                   { "node_guid": "<guid>", "pin_id": "<guid>" }
 *                 ]
 *               }
 *             }
 *           }
 *         }
 *       }
 *     }
 *   }
 *
 * Filtering behavior (mirrors Oracle's GetOwningNodeUnchecked() + orphan
 * drops at line 49 of EdgeOnlyBPSerializer.cpp):
 *   - bNullPtr pin slots are skipped entirely (no entry in pins map).
 *   - bOrphanedPin pins are skipped (oracle doesn't include them).
 *   - linked_to_raw entries whose target resolves to a non-graph-node
 *     export are dropped silently (dangling ref).
 *   - linked_to_raw entries whose target pin_id isn't in the parsed
 *     pin set of the target node are kept as-is (target pin may be
 *     regenerated post-load; hybrid matcher handles this).
 *
 * @param {Buffer} buf
 * @param {Array} exports   FObjectExport rows from readExportTable
 * @param {Array} imports   FObjectImport rows from readImportTable
 * @param {string[]} names
 * @param {object} [opts]   passed to readExportProperties
 * @returns {{
 *   schema_version: string,
 *   graphs: Record<string, { nodes: Record<string, {
 *     class_name: string,
 *     pins: Record<string, {
 *       name: string, direction: string, linked_to: Array<{node_guid: string, pin_id: string}>
 *     }>
 *   }> }>,
 *   stats: {
 *     graphNodeExports: number,
 *     nodesEmitted: number,
 *     pinsEmitted: number,
 *     edgesEmitted: number,
 *     danglingEdges: number,
 *     malformedNodes: number,
 *     orphanedPinsDropped: number,
 *     nullPinsDropped: number,
 *   }
 * }}
 */
export function resolveLinkedToEdges(buf, exports, imports, names, opts = {}) {
  const stats = {
    graphNodeExports: 0, nodesEmitted: 0, pinsEmitted: 0, edgesEmitted: 0,
    danglingEdges: 0, malformedNodes: 0, orphanedPinsDropped: 0, nullPinsDropped: 0,
  };

  const classOf = (exp) => {
    if (exp.classIndex === 0) return null;
    if (exp.classIndex > 0) return exports[exp.classIndex - 1]?.objectName ?? null;
    return imports[-exp.classIndex - 1]?.objectName ?? null;
  };

  // Pass 1: parse each graph-node export's pin block into a working entry.
  // Keyed by 1-based export index to match FPackageIndex semantics.
  const parsedByExportIdx = new Map();
  const unreadable = [];
  for (let i = 0; i < exports.length; i++) {
    const exp = exports[i];
    if (!isGraphNodeExportClass(classOf(exp))) continue;
    stats.graphNodeExports++;
    const pb = parsePinBlock(buf, exp, names, opts);
    if (pb.malformed || !pb.nodeGuid) {
      stats.malformedNodes++;
      unreadable.push({ outerIndex: exp.outerIndex, node_id: i + 1, class_name: classOf(exp), reason: pinBlockFailure(pb) });
      continue;
    }
    parsedByExportIdx.set(i + 1, {
      exportIdx: i + 1,
      outerIndex: exp.outerIndex,
      nodeGuid: pb.nodeGuid,
      className: classOf(exp),
      pins: pb.pins,
    });
  }

  // Helper: 1-based FPackageIndex → parsedNode (or null if target isn't a graph-node).
  const targetNodeByPkgIdx = (idx) => {
    if (idx <= 0) return null; // negative = import (not a node); zero = null ref
    return parsedByExportIdx.get(idx) ?? null;
  };

  // Helper: one-hop outer walk → graph key. Each UEdGraphNode's outerIndex
  // points to its owning UEdGraph export; that export's objectName IS the
  // graph name Oracle uses ('EventGraph', 'UserConstructionScript',
  // function-graph names like 'ApplyVFX_Material_Aura', etc.). Nested graphs
  // repeat names ("Transition"), so a repeated one is keyed by its path.
  const graphKeys = new Map();
  const outersByName = new Map();
  for (const { outerIndex } of [...parsedByExportIdx.values(), ...unreadable]) {
    const name = exports[outerIndex - 1]?.objectName;
    if (name === undefined) continue;
    if (!outersByName.has(name)) outersByName.set(name, new Set());
    outersByName.get(name).add(outerIndex);
  }
  for (const [name, outers] of outersByName) {
    for (const outer of outers) {
      const owner = exports[exports[outer - 1].outerIndex - 1];
      const nested = owner !== undefined && isGraphNodeExportClass(classOf(owner));
      graphKeys.set(outer, outers.size === 1 || !nested ? name : graphExportPath(exports, outer));
    }
  }
  const graphs = {};
  const graphFor = (outerIndex) => {
    // Unknown outer → synthetic key.
    const key = graphKeys.get(outerIndex) ?? '__unknown_graph__';
    return graphs[key] ??= { export_index: outerIndex, nodes: {}, unreadable_nodes: [] };
  };

  // Pass 2: group nodes by graph, emit Oracle-aligned shape, resolve edges.
  for (const { outerIndex, ...row } of unreadable) graphFor(outerIndex).unreadable_nodes.push(row);
  for (const node of parsedByExportIdx.values()) {
    const graph = graphFor(node.outerIndex);
    stats.nodesEmitted++;

    const pinsOut = {};
    for (const p of node.pins) {
      if (p.pin_id === null) { stats.nullPinsDropped++; continue; }
      if (p.bOrphanedPin) { stats.orphanedPinsDropped++; continue; }
      stats.pinsEmitted++;

      const linkedOut = [];
      const unresolved = [];
      for (const ref of p.linked_to_raw) {
        const tgtNode = targetNodeByPkgIdx(ref.owning_node_package_index);
        if (!tgtNode) {
          stats.danglingEdges++;
          const target = exports[ref.owning_node_package_index - 1];
          unresolved.push({ node_id: ref.owning_node_package_index, class_name: target ? classOf(target) : null, pin_id: ref.pin_id });
          continue;
        }
        linkedOut.push({ node_guid: tgtNode.nodeGuid, pin_id: ref.pin_id });
        stats.edgesEmitted++;
      }

      pinsOut[p.pin_id] = {
        name: p.name ?? '',
        direction: p.direction,
        category: p.pin_category,
        linked_to: linkedOut,
      };
      if (unresolved.length) pinsOut[p.pin_id].unresolved_links = unresolved;
      if ('default_value' in p) pinsOut[p.pin_id].default_value = p.default_value;
      if ('autogenerated_default_value' in p) {
        pinsOut[p.pin_id].autogenerated_default_value = p.autogenerated_default_value;
      }
      if ('default_object' in p) pinsOut[p.pin_id].default_object = p.default_object;
      if ('default_text_value' in p) pinsOut[p.pin_id].default_text_value = p.default_text_value;
    }

    graph.nodes[node.nodeGuid] = {
      export_index: node.exportIdx,
      class_name: node.className,
      pins: pinsOut,
    };
  }

  return { schema_version: 'sb-base-v1', graphs, stats };
}

/**
 * Default FPackageIndex resolver — returns a `/Path/Asset.ObjectName` string
 * when resolvable, or `{packageIndex}` when not. Callers can pass their own
 * resolver for richer formats.
 */
export function makePackageIndexResolver(exports, imports) {
  return function resolvePackageIndex(idx) {
    if (idx === 0) return null;
    if (idx > 0) {
      const e = exports[idx - 1];
      return e ? { objectName: e.objectName, packageIndex: idx, kind: 'export' } : { packageIndex: idx };
    }
    const imp = imports[-idx - 1];
    if (!imp) return { packageIndex: idx };
    // Walk the outer chain to build a full /Path.Object qualifier.
    // Imports chain as: package-import (objectName = "/Game/..") ← object-import
    // (outerIndex points back to the package). Bound the walk to 16 hops.
    const chain = [imp.objectName];
    let outerIdx = imp.outerIndex;
    for (let hops = 0; outerIdx < 0 && hops < 16; hops++) {
      const outer = imports[-outerIdx - 1];
      if (!outer) break;
      chain.unshift(outer.objectName);
      outerIdx = outer.outerIndex;
    }
    // Package roots start with '/', so a well-formed path is `/Game/...SomethingName`.
    const pathPrefix = chain.length > 1 && chain[0].startsWith('/') ? chain[0] : null;
    const path = pathPrefix ? `${pathPrefix}.${chain.slice(1).join('.')}` : chain.join('.');
    return {
      objectName: imp.objectName,
      packagePath: path,
      packageIndex: idx,
      kind: 'import',
    };
  };
}
