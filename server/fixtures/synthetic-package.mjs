// UE 5.8 editor package header for dependency readers. An optional asset
// writes one export, with the first import as its class and body(fname)
// supplying the serialized bytes. Custom version keys are on-disk GUIDs.
// Legacy file version -9, UE4 522, UE5 1018 (IMPORT_TYPE_HIERARCHIES).

import { PACKAGE_FILE_TAG } from '../uasset-parser.mjs';

const UE4_VERSION = 522;
const UE5_VERSION = 1018;

class Writer {
  constructor() { this.chunks = []; this.length = 0; }
  push(buf) { this.chunks.push(buf); this.length += buf.length; return this; }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32LE(v); return this.push(b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return this.push(b); }
  i64(v) { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return this.push(b); }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v); return this.push(b); }
  zeros(n) { return this.push(Buffer.alloc(n)); }
  fstring(text) {
    if (!text) return this.i32(0);
    const bytes = Buffer.from(text + '\0', 'latin1');
    return this.i32(bytes.length).push(bytes);
  }
  toBuffer() { return Buffer.concat(this.chunks); }
}

/** TBitArray<> layout: int32 NumBits then ceil(NumBits / 32) uint32 words. */
function bitArray(writer, bits) {
  writer.i32(bits.length);
  const words = new Array(Math.ceil(bits.length / 32)).fill(0);
  bits.forEach((bit, i) => { if (bit) words[i >> 5] |= 1 << (i & 31); });
  for (const word of words) writer.u32(word);
}

function summaryBytes(fields) {
  const w = new Writer();
  const engineVersion = () => { w.u16(5).u16(fields.engineMinor).u16(0).u32(0).fstring(''); };
  w.u32(PACKAGE_FILE_TAG).i32(-9).i32(0).i32(UE4_VERSION).i32(fields.ue5Version).i32(0);
  w.zeros(20).i32(fields.totalHeaderSize);               // SavedHash, TotalHeaderSize
  w.i32(fields.customVersions.length);
  for (const [key, version] of fields.customVersions) w.push(key).i32(version);
  w.fstring(fields.packageName).u32(0);                   // PackageName, PackageFlags
  w.i32(fields.nameCount).i32(fields.nameOffset);
  w.i32(0).i32(0);                                        // soft object paths
  w.fstring('');                                          // LocalizationId
  w.i32(0).i32(0);                                        // gatherable text
  w.i32(fields.exportCount).i32(fields.exportOffset);              // exports
  w.i32(fields.importCount).i32(fields.importOffset);
  w.i32(0).i32(0).i32(0).i32(0);                          // cells
  w.i32(0).i32(0);                                        // MetaDataOffset, DependsOffset
  w.i32(fields.softCount).i32(fields.softOffset);
  w.i32(0).i32(0);                                        // searchable names, thumbnails
  if (fields.ue5Version >= UE5_VERSION) w.i32(0).i32(0);    // import type hierarchies
  w.zeros(16).i32(0);                                     // PersistentGuid, generations
  engineVersion(); engineVersion();
  w.u32(0).i32(0).u32(0).i32(0);                          // compression, chunks, source, cook list
  w.i32(fields.assetRegistryDataOffset).i64(0).i32(0);    // AR offset, bulk data, world tile
  w.i32(0).i32(0).i32(0);                                 // chunk IDs, preload dependencies
  w.i32(fields.nameCount).i64(0).i32(0);                  // names from exports, payload TOC, data resources
  return w.toBuffer();
}

/**
 * Build a package. `imports` rows use names and zero-based outer import
 * indexes: { classPackage, className, objectName, outer?, usedInGame? }.
 * Use packageImports() for the usual package/class/object triple.
 *
 * @param {{ packageName: string, assetClass?: string, imports?: object[],
 *           softPackages?: { package: string, usedInGame?: boolean }[],
 *           build?: string[], dependencyFlags?: boolean }} spec
 */
export function buildSyntheticPackage(spec) {
  const imports = spec.imports ?? [];
  const soft = spec.softPackages ?? [];
  const build = spec.build ?? [];
  const names = ['None'];
  const nameIndex = text => {
    let i = names.indexOf(text);
    if (i < 0) { i = names.length; names.push(text); }
    return i;
  };
  for (const row of imports) { nameIndex(row.classPackage); nameIndex(row.className); nameIndex(row.objectName); }
  for (const row of soft) nameIndex(row.package);
  for (const pkg of build) nameIndex(pkg);

  const fnameBytes = name => new Writer().i32(nameIndex(name)).i32(0).toBuffer();
  const asset = spec.asset;
  const payload = asset?.body(fnameBytes);
  if (asset) nameIndex(asset.name);

  const body = (offsets) => {
    const w = new Writer();
    const fname = text => w.i32(nameIndex(text)).i32(0);
    const at = () => offsets.summarySize + w.length;
    const out = {};
    out.nameOffset = at();
    for (const name of names) { w.fstring(name); w.u32(0); }
    out.importOffset = at();
    for (const row of imports) {
      fname(row.classPackage); fname(row.className);
      w.i32(row.outer === undefined || row.outer === null ? 0 : -(row.outer + 1));
      fname(row.objectName); fname('None'); w.i32(0);
    }
    out.softOffset = soft.length ? at() : 0;
    for (const row of soft) fname(row.package);
    out.assetRegistryDataOffset = at();
    w.i64(offsets.dependencyDataOffset);
    w.i32(1).fstring(`${spec.packageName}.${spec.packageName.split('/').pop()}`)
      .fstring(spec.assetClass ?? '/Script/Engine.DataAsset').i32(0);
    out.dependencyDataOffset = spec.dependencyFlags === false ? -1 : at();
    if (spec.dependencyFlags !== false) {
      bitArray(w, imports.map(row => row.usedInGame !== false));
      bitArray(w, soft.map(row => row.usedInGame !== false));
      w.i32(build.length);
      for (const pkg of build) { fname(pkg); w.u32(3); }
    }
    out.exportOffset = at();
    if (asset) {
      w.i32(-1).zeros(12).push(fnameBytes(asset.name)).i32(0).i64(payload.length).i64(offsets.end ?? 0);
      w.zeros(24).i32(1).i32(0).i32(-1).zeros(16).i64(0).i64(payload.length);
    }
    out.end = at();
    return { bytes: w.toBuffer(), ...out };
  };

  // Probe the summary before fixing up table and export offsets.
  const probe = { engineMinor: spec.engineMinor ?? 8, ue5Version: spec.engineMinor === 6 ? 1017 : UE5_VERSION,
    customVersions: spec.customVersions ?? [], exportCount: asset ? 1 : 0,
    totalHeaderSize: 0, packageName: spec.packageName, nameCount: names.length, nameOffset: 0,
    exportOffset: 0, importCount: imports.length, importOffset: 0, softCount: soft.length, softOffset: 0,
    assetRegistryDataOffset: 0 };
  const summarySize = summaryBytes(probe).length;
  let layout = body({ summarySize, dependencyDataOffset: 0 });
  layout = body({ summarySize, dependencyDataOffset: layout.dependencyDataOffset, end: layout.end });
  const summary = summaryBytes({ ...probe, totalHeaderSize: layout.end, nameOffset: layout.nameOffset,
    exportOffset: layout.exportOffset, importOffset: layout.importOffset, softOffset: layout.softOffset,
    assetRegistryDataOffset: layout.assetRegistryDataOffset });
  if (summary.length !== summarySize) throw new Error('summary size changed between passes');
  return Buffer.concat([summary, layout.bytes, ...(asset ? [payload] : [])]);
}

/**
 * The imports a reference to one object adds: its package (outer null), its
 * class in a /Script package, and the object itself. Appends to `rows`.
 */
export function packageImports(rows, { packageName, objectName, className, classPackage = '/Script/Engine', usedInGame = true }) {
  const find = (pred) => rows.findIndex(pred);
  let pkg = find(r => r.className === 'Package' && r.objectName === packageName);
  if (pkg < 0) { pkg = rows.length; rows.push({ classPackage: '/Script/CoreUObject', className: 'Package', objectName: packageName, usedInGame }); }
  let script = find(r => r.className === 'Package' && r.objectName === classPackage);
  if (script < 0) { script = rows.length; rows.push({ classPackage: '/Script/CoreUObject', className: 'Package', objectName: classPackage }); }
  if (find(r => r.className === 'Class' && r.objectName === className) < 0) {
    rows.push({ classPackage: '/Script/CoreUObject', className: 'Class', objectName: className, outer: script });
  }
  rows.push({ classPackage, className, objectName: objectName ?? packageName.split('/').pop(), outer: pkg, usedInGame });
  return rows;
}
