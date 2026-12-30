// Level 2 struct handlers for UE 5.6 serialized .uasset/.umap property values.
//
// Each handler reads the value bytes of a StructProperty<StructName> according
// to the named struct's known layout. Two serialization paths are possible:
//
//   Tagged sub-stream (outer flag bit 0x08 = 0):
//     The struct's value is itself a stream of FPropertyTag entries
//     terminated by "None". We recurse into readTaggedPropertyStream.
//
//   Native binary (outer flag bit 0x08 = 1 — HasBinaryOrNativeSerialize):
//     The struct uses a per-type binary format (FVector: 3 doubles;
//     FGameplayTagContainer: int32 count + N × FName; etc.).
//
// A handler may support either or both; unsupported flag combinations return
// a `{__unsupported__, reason}` marker so the top-level reader emits a
// {unsupported, reason} entry for the property without crashing.
//
// References (verified 2026-04-16 against a production UE 5.6 project corpus + CUE4Parse master):
//   - FVector/FRotator/FQuat: 3/3/4 × double (UE5 switched from float to double)
//   - FTransform: FQuat(32) + FVector(24) Translation + FVector(24) Scale3D = 80
//   - FLinearColor: 4 × float32 = 16
//   - FColor: 4 × uint8 in BGRA order = 4
//   - FGuid: 4 × uint32 = 16
//   - FGameplayTag: FName (UE 5.6+) or FString (<5.6) — we only target 5.6+
//   - FGameplayTagContainer: int32 count + N × FName (native binary, flag 0x08)
//   - FSoftObjectPath: FName (UE 5.1+ asset path) + FString (sub-path)

import {
  Cursor, PKG_UNVERSIONED_PROPERTIES, PKG_FILTER_EDITOR_ONLY,
  readFNameAtCursor, readLegacyPropertyTag, readTaggedPropertyStream, readTextPropertyValue,
  readEdGraphPinType, serializedStructPath, SOFT_REFERENCE_PROPERTY_TYPES, UE4_INNER_ARRAY_TAG_INFO, UE5_LARGE_WORLD_COORDINATES,
} from './uasset-parser.mjs';
import { PROPERTY_READ_REASON_GROUPS, PropertyReadError } from './property-read-contract.mjs';

const HAS_BINARY_NATIVE = 0x08;
const CONTAINER_REASONS = PROPERTY_READ_REASON_GROUPS.containers;
const STRUCT_LAYOUT_REASONS = PROPERTY_READ_REASON_GROUPS.structLayouts;
const TAGGED_STREAM_STATE = Symbol('taggedStreamState');
const INSTANCE_VERSION = 'aa1c1ee25e4247afd46abf89bba8444c';
export function supportsInstancedStructLayout(summary) {
  return summary?.fileVersionUE5 === 1018 && summary.customVersions?.some(row =>
    row.key === INSTANCE_VERSION && row.version === 0) && !(summary.packageFlags & (0x200 | PKG_UNVERSIONED_PROPERTIES | PKG_FILTER_EDITOR_ONLY));
}
const INSTANCE_TAGGED_TYPES = new Set([
  '/Script/CoreUObject.DirectoryPath', '/Script/CoreUObject.FilePath',
  '/Script/Chooser.ChooserNameColumn', '/Script/Chooser.NameContextProperty',
  '/Script/Chooser.EnumColumn', '/Script/Chooser.EnumContextProperty',
  '/Script/Chooser.FloatRangeColumn', '/Script/Chooser.FloatContextProperty',
  '/Script/Chooser.BoolColumn', '/Script/Chooser.BoolContextProperty',
  '/Script/Chooser.AssetChooser', '/Script/Chooser.SoftAssetChooser',
  '/Script/Chooser.NestedChooser', '/Script/Chooser.EvaluateChooser',
  '/Script/GameplayCameras.CameraRigAssetReference',
]);

const INSTANCE_BINARY_READERS = new Map([
  ['/Script/CoreUObject.Vector', payload => {
    if (payload.remaining() !== 24) return null;
    const vector = readFVectorBinary(payload);
    return Object.values(vector).every(Number.isFinite) ? vector : null;
  }],
]);

// FInstancedStruct v0 stores the concrete UScriptStruct import and the exact
// serialized byte count. The concrete type chooses how to serialize its body.
function readInstance(cur, names, opts) {
  if (!supportsInstancedStructLayout(opts.summary)) throw new Error('Unsupported instanced struct layout');
  function invalidSpan(declaredSize) {
    return new PropertyReadError({ reason: STRUCT_LAYOUT_REASONS.invalidInstanceSpan, field_path: opts.fieldPath,
      declared_size_bytes: declaredSize, remaining_bytes: cur.remaining() });
  }
  if (cur.remaining() < 8) throw invalidSpan(null);
  const index = cur.readInt32();
  const size = cur.readInt32();
  if (size < 0 || size > cur.remaining()) throw invalidSpan(size);
  const start = cur.tell();
  const payload = new Cursor(cur.buf.subarray(start, start + size));
  cur.seek(start + size);
  if (index === 0 && size === 0) return { type: null, value: null };
  const ref = opts.resolve?.(index);
  const type = ref?.packagePath ?? null;
  const unresolved = reason => {
    const detail = { reason, instance_type: type, size_bytes: size, field_path: opts.fieldPath };
    opts.instanceIssues?.push({ name: opts.rootProperty, ...detail });
    return { type, unsupported: true, ...detail };
  };
  const imp = opts.imports?.[-index - 1];
  const binaryReader = INSTANCE_BINARY_READERS.get(type);
  if (!imp || imp.classPackage !== '/Script/CoreUObject' || imp.className !== 'ScriptStruct') {
    return unresolved('unsupported_instance_type');
  }
  if ((opts.instanceDepth ?? 0) >= 16 || size > 1024 * 1024) return unresolved('instance_limit');
  if (binaryReader) {
    const value = binaryReader(payload);
    if (value === null || payload.remaining()) return unresolved('invalid_instance_payload');
    return { type, value };
  }
  const value = readTaggedPropertyStream(payload, size, names, { ...opts, instanceDepth: (opts.instanceDepth ?? 0) + 1 });
  if (value.truncated) return unresolved('instance_limit');
  // A struct outside the known set may write its own binary. A stream with at
  // least one tag that ends on the last byte shows it is an ordinary one.
  const known = INSTANCE_TAGGED_TYPES.has(type);
  if (!value.terminated || payload.remaining() !== 0 || (!known && value.propertyCount === 0)) {
    return unresolved(known ? 'invalid_instance_payload' : 'unsupported_instance_type');
  }
  return { type, value: value.properties, ...(value.unsupported.length ? { issues: value.unsupported } : {}) };
}

function isInstanceType(type) {
  return serializedStructPath(type) === '/Script/CoreUObject.InstancedStruct';
}

function handleInstancedStruct(cur, tag, names, opts) {
  if (!isInstanceType(tag.typeParams?.[0]) || !supportsInstancedStructLayout(opts.summary)) {
    return { __unsupported__: true, reason: 'unsupported_instance_layout' };
  }
  return withBoundedContainerCursor(cur, tag, bounded => {
    const value = readInstance(bounded, names, opts);
    if (bounded.remaining()) throw new Error('Trailing instanced struct bytes');
    return value;
  });
}

// UE 5.8 PropertyBag.cpp, FInstancedPropertyBag::Serialize. The native tag
// wraps an archive bool (uint32), descriptor array and int32-sized tagged
// UPropertyBag, with no struct import. Only pre-v1 saves prefix a byte
// (0 omits the size, 1 includes it). No serialization flags byte follows.
// OverridablePropertyBag.cpp: before FixSerializer the entire body is tagged.
// From v1 the base is followed by TArray<FGuid>, even when bHasData is false.
// Custom version keys use the parser's on-disk little-endian words. Property IDs
// are returned as Unreal prints them.
const MAX_BAG_BYTES = 1024 * 1024;
const MAX_BAG_DEPTH = 16;
const BAG_VERSION = '7e154a13a349e2d53c844e8d319efe98';
const CAMERA_VERSION = '27c22654b245314b1fed9b9b26b17f32';
const BAG_TYPES = new Map([
  ['InstancedPropertyBag', null],
  ['/Script/CoreUObject.InstancedPropertyBag', null],
  ['/Script/StructUtils.InstancedPropertyBag', null],
  ['/Script/GameplayCameras.InstancedOverridablePropertyBag', CAMERA_VERSION],
]);
const BAG_VALUES = ['None', 'Bool', 'Byte', 'Int32', 'Int64', 'Float', 'Double', 'Name',
  'String', 'Text', 'Enum', 'Struct', 'Object', 'SoftObject', 'Class', 'SoftClass',
  'Int8', 'Int16', 'UInt16', 'UInt32', 'UInt64'];
const BAG_CONTAINERS = ['None', 'Array', 'Set', 'Map'];

function bagCheck(valid, reason = STRUCT_LAYOUT_REASONS.invalidPropertyBag) {
  if (!valid) throw new PropertyReadError({ reason });
}

function bagCount(cur) {
  const count = cur.readInt32();
  bagCheck(count >= 0 && count <= INT_MAX_ELEMENTS);
  return count;
}

function bagBool(cur) {
  const word = cur.readUInt32();
  bagCheck(word <= 1);
  return word === 1;
}

function readBagDescriptor(cur, names, opts, version) {
  const reference = () => {
    const index = cur.readInt32();
    if (!index) return null;
    const ref = opts.resolve?.(index);
    const entry = index < 0 ? opts.imports?.[-index - 1] : opts.exports?.[index - 1];
    bagCheck(entry);
    if (ref?.packagePath) return ref.packagePath;
    const name = ref?.objectName ?? entry.objectName;
    return index > 0 && opts.summary.packageName && name ? `${opts.summary.packageName}.${name}` : name ?? null;
  };
  const valueTypeObject = reference();
  const id = printedGuid(readFGuidBinary(cur));
  const name = readKnownFName(cur, names);
  const valueType = BAG_VALUES[cur.readUInt8()];
  bagCheck(valueType && valueType !== 'None' && name !== 'None');
  // v1 used one enum. v2 uses a uint8 count and at most two container
  // enums. v3 adds MetaClass inside the optional metadata block (UE 5.6).
  // v4 appends uint64 flags and v5 appends the map key type and import.
  const containerTypes = [];
  const depth = version >= 2 ? cur.readUInt8() : Number(version === 1);
  bagCheck(depth <= 2);
  for (let i = 0; i < depth; i++) {
    const type = BAG_CONTAINERS[cur.readUInt8()];
    if (version === 1 && type === 'None') continue;
    bagCheck(type && type !== 'None' && (type !== 'Map' || version >= 5));
    containerTypes.push(type);
  }
  const desc = { name, id, value_type: valueType, container_types: containerTypes, value_type_object: valueTypeObject };
  if (bagBool(cur)) {
    const count = bagCount(cur);
    desc.metadata = [];
    for (let i = 0; i < count; i++) {
      desc.metadata.push({ key: readKnownFName(cur, names), value: cur.readFString() });
    }
    if (version >= 3) desc.meta_class = reference();
  }
  if (version >= 4) desc.property_flags = cur.readBytes(8).readBigUInt64LE().toString();
  if (version >= 5) {
    desc.key_type = BAG_VALUES[cur.readUInt8()];
    bagCheck(desc.key_type);
    desc.key_type_object = reference();
  }
  return desc;
}

function readBagFields(cur, names, opts, descriptors) {
  const result = readTaggedPropertyStream(cur, cur.buf.length, names, opts);
  bagCheck(result.terminated);
  bagCheck(!result.truncated, PROPERTY_READ_REASON_GROUPS.parserCore.sizeBudgetExceeded);
  // Delta serialization may omit defaults. A saved field still needs a
  // descriptor, and each generated property has a single static slot.
  if (descriptors) {
    const keys = new Set(descriptors.map(desc => desc.name));
    const saved = Object.keys(result.properties);
    bagCheck(keys.size === descriptors.length && saved.length === result.propertyCount &&
      saved.every(name => keys.has(name)));
  }
  return { values: result.properties, ...(result.unsupported.length ? { issues: result.unsupported } : {}) };
}

function readPropertyBag(cur, path, names, opts, native) {
  try {
    return readBagBody(cur, path, names, opts, native);
  } catch (err) {
    if (err instanceof PropertyReadError) {
      err.issue.field_path ??= opts.fieldPath;
      throw err;
    }
    throw new PropertyReadError({ reason: STRUCT_LAYOUT_REASONS.invalidPropertyBag, field_path: opts.fieldPath });
  }
}

function readBagBody(cur, path, names, opts, native) {
  const depth = opts.bagDepth ?? 0;
  bagCheck(depth < MAX_BAG_DEPTH, STRUCT_LAYOUT_REASONS.propertyBagLimit);
  const nested = { ...opts, bagDepth: depth + 1 };
  const versionOf = key => {
    const entries = opts.summary?.customVersions?.filter(row => row.key === key) ?? [];
    bagCheck(entries.length <= 1 && entries.every(row => Number.isInteger(row.version) && row.version >= 0),
      STRUCT_LAYOUT_REASONS.unsupportedPropertyBagLayout);
    return entries[0]?.version ?? -1;
  };
  const overrideKey = BAG_TYPES.get(path);
  const override = overrideKey ? versionOf(overrideKey) : -1;
  const layout = STRUCT_LAYOUT_REASONS.unsupportedPropertyBagLayout;
  const excluded = 0x200 | PKG_UNVERSIONED_PROPERTIES | PKG_FILTER_EDITOR_ONLY;
  bagCheck(Boolean(opts.summary) && BAG_TYPES.has(path) && !opts.legacyPropertyTags &&
    !(opts.summary.packageFlags & excluded) && override <= 2, layout);
  const version = versionOf(BAG_VERSION);
  bagCheck(version <= 5, layout);
  if (overrideKey && override < 1) {
    const tagged = readBagFields(cur, names, nested);
    const ids = tagged.values.OverridenPropertyIDs ?? [];
    bagCheck(Array.isArray(ids) && ids.every(id => /^[0-9a-f]{32}$/i.test(id)));
    return withBagOverrides(tagged, ids.map(printedGuid));
  }
  bagCheck(native, layout);
  const format = version < 1 ? cur.readUInt8() : 1;
  bagCheck(format <= 1, layout);
  const descriptors = [];
  let fields = { values: {} };
  if (bagBool(cur)) {
    const count = bagCount(cur);
    const start = cur.tell();
    for (let i = 0; i < count; i++) {
      descriptors.push(readBagDescriptor(cur, names, opts, version));
      bagCheck(cur.tell() - start <= MAX_BAG_BYTES, STRUCT_LAYOUT_REASONS.propertyBagLimit);
    }
    if (format === 1) {
      const size = cur.readInt32();
      bagCheck(size >= 0 && size <= cur.remaining());
      bagCheck(size <= MAX_BAG_BYTES, STRUCT_LAYOUT_REASONS.propertyBagLimit);
      const payload = new Cursor(cur.readBytes(size));
      if (size || count) fields = readBagFields(payload, names, nested, descriptors);
      bagCheck(!payload.remaining());
    } else {
      fields = readBagFields(cur, names, nested, descriptors);
    }
  }
  const bag = { descriptors, ...fields };
  if (overrideKey) {
    const count = bagCount(cur);
    bagCheck(count * 16 <= cur.remaining());
    const ids = Array.from({ length: count }, () => printedGuid(readFGuidBinary(cur)));
    return withBagOverrides(bag, ids);
  }
  return bag;
}

// FGuid::ToString writes each 32-bit word most significant byte first.
function printedGuid(fileOrderHex) {
  return Buffer.from(fileOrderHex, 'hex').swap32().toString('hex').toUpperCase();
}

function withBagOverrides(bag, ids) {
  const overridden = new Set(ids);
  const names = (bag.descriptors ?? []).filter(desc => overridden.has(desc.id)).map(desc => desc.name);
  return { ...bag, overridden_property_ids: ids, overridden_property_names: names };
}

function handlePropertyBag(cur, tag, names, opts) {
  const path = serializedStructPath(tag.typeParams[0]);
  return withBoundedContainerCursor(cur, tag, bounded => {
    const bag = readPropertyBag(bounded, path, names, opts, Boolean(tag.flags & HAS_BINARY_NATIVE));
    bagCheck(!bounded.remaining());
    return bag;
  });
}

// ── Level 2.5 — simple-element containers (D46) ───────────────────────
//
// TArray / TSet of a single simple element type. Layout varies by inner type:
//
//   SCALAR inner (IntProperty, FloatProperty, ObjectProperty, ...):
//     int32 Count followed by Count × raw value bytes inline.
//
//   STRUCT inner with outer flag 0x08 (HasBinaryOrNativeSerialize):
//     int32 Count followed by Count × struct-native-binary bytes
//     (e.g., FVector = 24B, FLinearColor = 16B, FTransform = 80B).
//
//   STRUCT inner with outer flag 0x00 (tagged sub-stream):
//     int32 Count followed by Count × tagged property sub-streams, each
//     terminated by "None". Handled via readTaggedPropertyStream.
//
//   TSet additionally writes an int32 NumRemovedItems (typically 0) before
//   the array-shape body.
//
// Element types not covered by this module (arrays of custom UserDefinedStruct,
// TMap<K,V>, TArray<FMyCustomStruct> when the struct isn't a Level 2 engine
// struct) emit {unsupported, reason: "complex_element_container"} markers.

const INT_MAX_ELEMENTS = 65_536;

/** Readers for inner types that serialize inline raw bytes per element. */
const SCALAR_ELEMENT_READERS = new Map([
  ['IntProperty',        (cur) => cur.readInt32()],
  ['Int8Property',       (cur) => cur.readInt8()],
  ['Int16Property',      (cur) => cur.readInt16()],
  ['Int64Property',      (cur) => cur.readInt64AsNumber()],
  ['UInt16Property',     (cur) => cur.readUInt16()],
  ['UInt32Property',     (cur) => cur.readUInt32()],
  ['UInt64Property',     (cur) => cur.readUInt64AsNumber()],
  ['FloatProperty',      (cur) => cur.readFloat()],
  ['DoubleProperty',     (cur) => cur.readDouble()],
  ['BoolProperty',       (cur) => cur.readUInt8() !== 0],
  ['ByteProperty',       (cur) => cur.readUInt8()],
  ['NameProperty',       (cur, names) => readFNameAtCursor(cur, names)],
  ['StrProperty',        (cur) => cur.readFString()],
  ['EnumProperty',       (cur, names) => readFNameAtCursor(cur, names)],
  ['ObjectProperty',     (cur, _names, opts) => {
    const idx = cur.readInt32();
    return opts?.resolve ? opts.resolve(idx) : { packageIndex: idx };
  }],
  ['ClassProperty',      (cur, _names, opts) => {
    const idx = cur.readInt32();
    return opts?.resolve ? opts.resolve(idx) : { packageIndex: idx };
  }],
  ['InterfaceProperty',  (cur, _names, opts) => {
    const idx = cur.readInt32();
    return opts?.resolve ? opts.resolve(idx) : { packageIndex: idx };
  }],
]);

/**
 * Try to read one struct element from the cursor. Dispatch via the struct
 * registry. Respects the flag propagated from the outer array (0x08 = native
 * binary; 0 = tagged sub-stream).
 *
 * Agent 10.5 tier 2 (D46): when no handler is registered for the struct and
 * the outer element stream is tagged (flag 0x00), fall through to a tagged
 * sub-stream read terminated by "None". This covers TArray<FMyCustomStruct>
 * where FMyCustomStruct is a UserDefinedStruct or an engine struct without a
 * registered handler — the inner tagged stream is self-describing just like
 * the top-level tier-3 fallback in dispatchPropertyValue.
 */
function readStructElement(cur, structType, outerFlags, names, opts) {
  const structName = serializedStructPath(structType);
  const handler = opts?.structHandlers?.get(structName);
  // Native binary requires a known layout. No handler + native = surrender.
  if (outerFlags & HAS_BINARY_NATIVE) {
    if (!handler) return { __unsupported__: true, reason: CONTAINER_REASONS.complexElementContainer, inner_type: structName };
    const pseudoTag = { flags: outerFlags, size: 0, type: 'StructProperty', typeParams: [structType] };
    return handler(cur, pseudoTag, names, opts);
  }
  // Tagged path — element is a sub-stream terminated by "None". We can walk
  // it without a handler because each inner FPropertyTag carries its own
  // type + size.
  if (handler) {
    const taggedStreamState = { result: null };
    const pseudoTag = {
      flags: outerFlags,
      size: cur.buf.length - cur.tell(),
      type: 'StructProperty',
      typeParams: [structType],
    };
    const value = handler(cur, pseudoTag, names, {
      ...opts,
      [TAGGED_STREAM_STATE]: taggedStreamState,
    });
    if (taggedStreamState.result?.terminated !== true) {
      return {
        __unsupported__: true,
        reason: CONTAINER_REASONS.taggedStructTerminatorMissing,
        inner_type: structName,
      };
    }
    return value;
  }
  const virtualEnd = cur.buf.length;
  const sub = readTaggedPropertyStream(cur, virtualEnd, names, opts);
  if (!structName && sub.propertyCount === 0) {
    // Without a name or a single tag, nothing shows these bytes are a stream.
    return { __unsupported__: true, reason: CONTAINER_REASONS.mapValueStructNameMissing };
  }
  if (!sub.terminated) {
    return {
      __unsupported__: true,
      reason: CONTAINER_REASONS.taggedStructTerminatorMissing,
      inner_type: structName,
    };
  }
  // Match a lone struct inside an instance: a dropped field would read as its default.
  if (opts?.instanceDepth && (sub.unsupported.length || sub.truncated)) {
    return { __unsupported__: true, reason: 'incomplete_instance_field', inner_type: structName };
  }
  if (opts?.resolvedUnknownStructs && structName) opts.resolvedUnknownStructs.add(structType.name);
  return extractKnownStructFields(structName, sub.properties);
}

/** Extract known field shapes from a decoded tagged sub-stream. */
function extractKnownStructFields(structName, p) {
  switch (structName) {
    case 'Vector':      return { x: p.X ?? 0, y: p.Y ?? 0, z: p.Z ?? 0 };
    case 'Vector2D':    return { x: p.X ?? 0, y: p.Y ?? 0 };
    case 'Vector4':     return { x: p.X ?? 0, y: p.Y ?? 0, z: p.Z ?? 0, w: p.W ?? 0 };
    case 'Rotator':     return { pitch: p.Pitch ?? 0, yaw: p.Yaw ?? 0, roll: p.Roll ?? 0 };
    case 'Quat':        return { x: p.X ?? 0, y: p.Y ?? 0, z: p.Z ?? 0, w: p.W ?? 0 };
    case 'LinearColor': return { r: p.R ?? 0, g: p.G ?? 0, b: p.B ?? 0, a: p.A ?? 1 };
    case 'Color':       return { r: p.R ?? 0, g: p.G ?? 0, b: p.B ?? 0, a: p.A ?? 255 };
    case 'IntPoint':    return { x: p.X ?? 0, y: p.Y ?? 0 };
    case 'Box':         return { min: p.Min ?? null, max: p.Max ?? null, isValid: p.IsValid ?? false };
    case 'GameplayTag': return { tagName: p.TagName ?? null };
    case 'SoftObjectPath': return { assetPath: p.AssetPath ?? null, subPath: p.SubPathString ?? '' };
    default: return p;
  }
}

/** Two decodings agree when their JSON forms do. */
function sameValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * How may one element of this type be laid out?
 *
 * Most types have one layout. Two do not say which they use:
 *   - A byte property over an enum stores the enum entry's FName. A modern tag
 *     names the enum; a legacy tag inside a container does not.
 *   - A struct is native or tagged, and the container's one native flag covers
 *     a map's key and value together.
 * Each choice is a reader, best guess first; the caller keeps the one that
 * consumes the declared size exactly.
 */
function elementReaders(typeNode, tag, names, opts) {
  const type = typeNode?.name ?? null;
  const asName = cur => readKnownFName(cur, names);
  if (type === 'ByteProperty') {
    const asByte = cur => cur.readUInt8();
    if (typeNode.params?.length) return [asName, asByte];
    return opts.legacyPropertyTags ? [asByte, asName] : [asByte];
  }
  const scalar = SCALAR_ELEMENT_READERS.get(type);
  if (scalar) return [cur => scalar(cur, names, opts)];
  if (SOFT_REFERENCE_PROPERTY_TYPES.has(type)) return [cur => readSoftReference(cur, names, opts)];
  if (type === 'TextProperty') {
    return [cur => {
      const text = readTextPropertyValue(cur, names, opts);
      return text === null
        ? { __unsupported__: true, reason: PROPERTY_READ_REASON_GROUPS.parserCore.localizedText } : text;
    }];
  }
  if (type !== 'StructProperty') return [];
  const structType = typeNode.params?.[0];
  const path = serializedStructPath(structType);
  if (BAG_TYPES.has(path)) {
    // Container tags describe the collection. Native bag elements delimit themselves.
    return [(cur, suffix) => readPropertyBag(cur, path, names, { ...opts, fieldPath: opts.fieldPath + suffix }, true)];
  }
  if (isInstanceType(structType)) {
    if (!supportsInstancedStructLayout(opts.summary)) {
      return [() => ({ __unsupported__: true, reason: 'unsupported_instance_layout' })];
    }
    return [(cur, path) => readInstance(cur, names, { ...opts, fieldPath: opts.fieldPath + path })];
  }
  const native = cur => readStructElement(cur, structType, tag.flags | HAS_BINARY_NATIVE, names, opts);
  const tagged = cur => readStructElement(cur, structType, tag.flags & ~HAS_BINARY_NATIVE, names, opts);
  if (!opts.legacyPropertyTags && !(tag.flags & HAS_BINARY_NATIVE)) return [tagged];
  return opts.structHandlers?.get(serializedStructPath(structType)) ? [native, tagged] : [tagged];
}

/** An enum entry's FName. A bad index means these bytes are not a name. */
function readKnownFName(cur, names) {
  const name = readFNameAtCursor(cur, names);
  if (name.startsWith('[bad-fname-idx=')) throw new Error('name index out of range');
  return name;
}

/**
 * Try each layout from the same position and keep the one that consumes the
 * payload exactly. Two exact fits with different answers are ambiguous, and
 * an ambiguous read is refused rather than guessed.
 */
function readExactLayout(cur, attempts, opts) {
  const start = cur.tell();
  let match = null;
  let refusal = null;
  for (const attempt of attempts) {
    cur.seek(start);
    const reported = opts.instanceIssues?.length;
    // What a rejected layout reported was read from the wrong bytes.
    const reject = marker => {
      if (opts.instanceIssues) opts.instanceIssues.length = reported;
      refusal ??= marker;
    };
    let value;
    try {
      value = attempt();
    } catch (err) {
      if (attempts.length === 1) throw err;
      reject({ __unsupported__: true, reason: CONTAINER_REASONS.containerPayloadSizeMismatch });
      continue;
    }
    if (value?.__unsupported__) { reject(value); continue; }
    if (cur.remaining()) {
      reject({ __unsupported__: true, reason: CONTAINER_REASONS.containerPayloadSizeMismatch });
      continue;
    }
    if (match && !sameValue(match.value, value)) {
      return { __unsupported__: true, reason: CONTAINER_REASONS.containerLayoutAmbiguous };
    }
    if (match && opts.instanceIssues) opts.instanceIssues.length = reported;
    match ??= { value };
  }
  if (!match) return refusal;
  cur.seek(cur.buf.length);
  return match.value;
}

/** Read `count` elements of `innerTypeParams` from cur. Returns array or marker. */
function readArrayElements(cur, outerTag, count, innerTypeParams, names, opts) {
  let typeNode = innerTypeParams?.[0];
  if (typeNode?.name === 'StructProperty' && !typeNode.params?.[0]?.name) {
    // A legacy array of structs repeats a full tag ahead of its elements, and
    // that tag names the struct. A legacy set of structs names it nowhere.
    if (outerTag.type === 'ArrayProperty' && opts.legacyPropertyTags && opts.ue4Version >= UE4_INNER_ARRAY_TAG_INFO) {
      const inner = readLegacyPropertyTag(cur, names, opts.ue4Version, opts.ue5Version ?? 0);
      if (inner.terminator || inner.type !== 'StructProperty' || inner.unsupportedExtensions) {
        return { __unsupported__: true, reason: CONTAINER_REASONS.complexElementContainer, inner_type: '<null>' };
      }
      typeNode = { name: 'StructProperty', params: inner.typeParams };
    }
    if (count > 0 && !typeNode.params?.[0]?.name) {
      return { __unsupported__: true, reason: CONTAINER_REASONS.complexElementContainer, inner_type: '<null>' };
    }
  }
  const readers = elementReaders(typeNode, outerTag, names, opts);
  if (!readers.length) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.complexElementContainer, inner_type: typeNode?.name ?? '<null>' };
  }
  if (count === 0) return [];
  const structName = typeNode.name === 'StructProperty' ? serializedStructPath(typeNode.params?.[0]) : undefined;
  const value = readExactLayout(cur, readers.map(read => () => {
    const elements = [];
    for (let i = 0; i < count; i++) {
      const el = read(cur, '[' + i + ']');
      // Abort on the first unsupported element: the cursor is likely desynced.
      if (el?.__unsupported__) return el;
      elements.push(el);
    }
    return elements;
  }), opts);
  if (value?.reason === CONTAINER_REASONS.taggedStructTerminatorMissing && (outerTag.flags & HAS_BINARY_NATIVE)) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.complexElementContainer, inner_type: structName };
  }
  return value;
}

// ── Container handlers (ArrayProperty / SetProperty) ──────────────────

function withBoundedContainerCursor(cur, tag, reader) {
  const start = cur.tell();
  if (!Number.isInteger(tag.size) || tag.size < 0 || tag.size > cur.remaining()) {
    throw new Error(`container serial range out of bounds: size=${tag.size}, remaining=${cur.remaining()}`);
  }
  const bounded = new Cursor(cur.buf.subarray(start, start + tag.size));
  try {
    const result = reader(bounded);
    if (Array.isArray(result) && bounded.remaining() !== 0) {
      return { __unsupported__: true, reason: CONTAINER_REASONS.containerPayloadSizeMismatch };
    }
    return result;
  } finally {
    cur.seek(start + bounded.tell());
  }
}

function readArrayPropertyBody(cur, tag, names, opts) {
  const count = cur.readInt32();
  if (count < 0 || count > INT_MAX_ELEMENTS) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.containerCountUnreasonable, inner_type: tag.typeParams?.[0]?.name };
  }
  return readArrayElements(cur, tag, count, tag.typeParams, names, opts);
}

export function handleArrayProperty(cur, tag, names, opts) {
  return withBoundedContainerCursor(
    cur,
    tag,
    bounded => readArrayPropertyBody(bounded, tag, names, opts),
  );
}

// Agent 10.5 tier 2 (D46): TMap<K, V> handler.
//
// Wire format:
//   int32 NumRemovedKeys  (typically 0 outside save-game deltas)
//   int32 NumElements
//   per element: key_bytes value_bytes (both raw, no per-entry tag header)
//
// Key type dispatch reads tag.typeParams[0]; value type reads tag.typeParams[1].
// elementReaders() lists the layouts each side may use, and the combination
// that consumes the payload exactly is kept.
function readMapPropertyBody(cur, tag, names, opts) {
  const numRemoved = cur.readInt32();
  if (numRemoved < 0 || numRemoved > INT_MAX_ELEMENTS) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.containerCountUnreasonable };
  }
  if (numRemoved > 0) {
    // TMap save-game deltas serialize removed keys before new entries.
    return { __unsupported__: true, reason: CONTAINER_REASONS.mapWithRemovedItems };
  }
  const count = cur.readInt32();
  if (count < 0 || count > INT_MAX_ELEMENTS) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.containerCountUnreasonable };
  }
  const [keyNode, valueNode] = tag.typeParams ?? [];
  if (!keyNode?.name || !valueNode?.name) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.mapTypeParamsMissing };
  }
  const keyReaders = elementReaders(keyNode, tag, names, opts);
  if (!keyReaders.length) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.mapKeyTypeUnsupported, detail: keyNode.name };
  }
  const valueReaders = elementReaders(valueNode, tag, names, opts);
  if (!valueReaders.length) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.mapValueTypeUnsupported, detail: valueNode.name };
  }
  if (count === 0) return [];
  const attempts = keyReaders.flatMap(readKey => valueReaders.map(readValue => () => {
    const entries = [];
    for (let i = 0; i < count; i++) {
      const key = readKey(cur, '[' + i + '].key');
      if (key?.__unsupported__) return key;
      const value = readValue(cur, '[' + i + '].value');
      if (value?.__unsupported__) return value;
      entries.push({ key, value });
    }
    return entries;
  }));
  return readExactLayout(cur, attempts, opts);
}

export function handleMapProperty(cur, tag, names, opts) {
  return withBoundedContainerCursor(
    cur,
    tag,
    bounded => readMapPropertyBody(bounded, tag, names, opts),
  );
}

function readSetPropertyBody(cur, tag, names, opts) {
  // TSet: int32 NumRemovedItems (typically 0 outside save-game deltas) + Count + elements.
  const numRemoved = cur.readInt32();
  if (numRemoved < 0 || numRemoved > INT_MAX_ELEMENTS) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.containerCountUnreasonable };
  }
  // Skip any RemovedItem entries (rare; emit marker if present so we don't silently eat bytes).
  if (numRemoved > 0) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.setWithRemovedItems, inner_type: tag.typeParams?.[0]?.name };
  }
  const count = cur.readInt32();
  if (count < 0 || count > INT_MAX_ELEMENTS) {
    return { __unsupported__: true, reason: CONTAINER_REASONS.containerCountUnreasonable };
  }
  return readArrayElements(cur, tag, count, tag.typeParams, names, opts);
}

export function handleSetProperty(cur, tag, names, opts) {
  return withBoundedContainerCursor(
    cur,
    tag,
    bounded => readSetPropertyBody(bounded, tag, names, opts),
  );
}

/**
 * Build the container handler registry for opts.containerHandlers.
 * @returns {Map<string, (cur, tag, names, opts) => any>}
 */
export function buildContainerHandlers() {
  return new Map([
    ['ArrayProperty', handleArrayProperty],
    ['SetProperty',   handleSetProperty],
    ['MapProperty',   handleMapProperty],
  ]);
}

// ── Primitive math structs (native binary; size is fixed) ───────────

// The FVector family widened to double at LARGE_WORLD_COORDINATES (UE 5.0).
function readReal(cur, opts) {
  return opts?.legacyPropertyTags && opts.ue5Version < UE5_LARGE_WORLD_COORDINATES ? cur.readFloat() : cur.readDouble();
}

export function readFVectorBinary(cur, opts) {
  return { x: readReal(cur, opts), y: readReal(cur, opts), z: readReal(cur, opts) };
}

export function readFRotatorBinary(cur, opts) {
  // UE stores Rotator as pitch, yaw, roll in the binary layout.
  return { pitch: readReal(cur, opts), yaw: readReal(cur, opts), roll: readReal(cur, opts) };
}

export function readFQuatBinary(cur, opts) {
  return { x: readReal(cur, opts), y: readReal(cur, opts), z: readReal(cur, opts), w: readReal(cur, opts) };
}

export function readFTransformBinary(cur, opts) {
  return {
    rotation: readFQuatBinary(cur, opts),
    translation: readFVectorBinary(cur, opts),
    scale3D: readFVectorBinary(cur, opts),
  };
}

export function readFLinearColorBinary(cur) {
  return { r: cur.readFloat(), g: cur.readFloat(), b: cur.readFloat(), a: cur.readFloat() };
}

export function readFColorBinary(cur) {
  // UE stores FColor in BGRA order on little-endian platforms. Return an RGBA
  // object for readability so callers don't have to remember the wire order.
  const b = cur.readUInt8();
  const g = cur.readUInt8();
  const r = cur.readUInt8();
  const a = cur.readUInt8();
  return { r, g, b, a };
}

export function readFGuidBinary(cur) {
  const bytes = cur.readBytes(16);
  return bytes.toString('hex');
}

// FVector2D: 2 × double
export function readFVector2DBinary(cur, opts) {
  return { x: readReal(cur, opts), y: readReal(cur, opts) };
}

// FVector4: 4 × double (UE5 LWC — UE4 was 4 × float32).
export function readFVector4Binary(cur, opts) {
  return { x: readReal(cur, opts), y: readReal(cur, opts), z: readReal(cur, opts), w: readReal(cur, opts) };
}

// FIntPoint: 2 × int32.
export function readFIntPointBinary(cur) {
  return { x: cur.readInt32(), y: cur.readInt32() };
}

// FBox: FVector Min + FVector Max + uint8 bIsValid (49 bytes in UE5).
export function readFBoxBinary(cur, opts) {
  return {
    min: readFVectorBinary(cur, opts),
    max: readFVectorBinary(cur, opts),
    isValid: cur.readUInt8() !== 0,
  };
}

// ── Tagged-stream helper — extract named fields ─────────────────────

function readTaggedStructFields(cur, tag, names, opts) {
  const end = cur.tell() + tag.size;
  const result = readTaggedPropertyStream(cur, end, names, opts);
  const state = opts?.[TAGGED_STREAM_STATE];
  if (state) state.result = result;
  return result;
}

// Helper: prefer a field from a tagged sub-stream, coercing common conventions.
// UE tagged FVector writes X/Y/Z property names (or FloatProperty X, Y, Z).
function takeXYZ(fields) {
  const p = fields.properties || {};
  return { x: p.X ?? 0, y: p.Y ?? 0, z: p.Z ?? 0 };
}

// ── Struct handlers — dispatch on native-binary flag then fall back ───

function handleFVector(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFVectorBinary(cur, opts);
  const fields = readTaggedStructFields(cur, tag, names, opts);
  return takeXYZ(fields);
}

function handleFRotator(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFRotatorBinary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { pitch: f.Pitch ?? 0, yaw: f.Yaw ?? 0, roll: f.Roll ?? 0 };
}

function handleFQuat(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFQuatBinary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { x: f.X ?? 0, y: f.Y ?? 0, z: f.Z ?? 0, w: f.W ?? 0 };
}

function handleFTransform(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFTransformBinary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return {
    rotation: f.Rotation ?? null,
    translation: f.Translation ?? null,
    scale3D: f.Scale3D ?? null,
  };
}

function handleFLinearColor(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFLinearColorBinary(cur);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { r: f.R ?? 0, g: f.G ?? 0, b: f.B ?? 0, a: f.A ?? 1 };
}

function handleFColor(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFColorBinary(cur);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { r: f.R ?? 0, g: f.G ?? 0, b: f.B ?? 0, a: f.A ?? 255 };
}

function handleFGuid(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFGuidBinary(cur);
  // Very rare — FGuid is almost always native-serialized. Fall back to
  // tagged stream with A/B/C/D uint32 fields.
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  const a = (f.A ?? 0) >>> 0;
  const b = (f.B ?? 0) >>> 0;
  const c = (f.C ?? 0) >>> 0;
  const d = (f.D ?? 0) >>> 0;
  return [a, b, c, d].map(n => n.toString(16).padStart(8, '0')).join('');
}

function handleFVector2D(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFVector2DBinary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { x: f.X ?? 0, y: f.Y ?? 0 };
}

function handleFVector4(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFVector4Binary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { x: f.X ?? 0, y: f.Y ?? 0, z: f.Z ?? 0, w: f.W ?? 0 };
}

function handleFIntPoint(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFIntPointBinary(cur);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { x: f.X ?? 0, y: f.Y ?? 0 };
}

function handleFBox(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) return readFBoxBinary(cur, opts);
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { min: f.Min ?? null, max: f.Max ?? null, isValid: f.IsValid ?? false };
}

// FExpressionInput — material graph pin connector.
//
// UE 5.6 binary layout (36 bytes, flag 0x08 HAS_BINARY_NATIVE):
//   int32 Expression       FPackageIndex (4)
//   int32 OutputIndex              (4)
//   FName InputName                (8 — 2 × int32 idx+number)
//   int32 Mask                     (4)
//   int32 MaskR, MaskG, MaskB, MaskA (4 × 4)
//
// Verified against UE 5.6 SerializeExpressionInput (MaterialShared.cpp:408).
// Observed 99.8% native / 0.2% tagged in production-corpus bulk validation.
// Cross-referenced CUE4Parse FExpressionInput.cs (master) — matches.
function readFExpressionInputBinary(cur, names, opts) {
  const exprIdx = cur.readInt32();
  const outputIndex = cur.readInt32();
  const inputName = readFNameAtCursor(cur, names);
  const mask = cur.readInt32();
  const maskR = cur.readInt32();
  const maskG = cur.readInt32();
  const maskB = cur.readInt32();
  const maskA = cur.readInt32();
  let expression;
  if (exprIdx === 0) {
    expression = null;
  } else if (opts?.resolve) {
    expression = opts.resolve(exprIdx) ?? { packageIndex: exprIdx };
  } else {
    expression = { packageIndex: exprIdx };
  }
  return { expression, outputIndex, inputName, mask, maskR, maskG, maskB, maskA };
}

function handleFExpressionInput(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) {
    return readFExpressionInputBinary(cur, names, opts);
  }
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return {
    expression: f.Expression ?? null,
    outputIndex: f.OutputIndex ?? 0,
    inputName: f.InputName ?? null,
    expressionName: f.ExpressionName ?? null,
    mask: f.Mask ?? 0,
    maskR: f.MaskR ?? 0,
    maskG: f.MaskG ?? 0,
    maskB: f.MaskB ?? 0,
    maskA: f.MaskA ?? 0,
  };
}

// ── FMaterialInput<T> native variants ──
//
// SerializeMaterialInput<T>(Ar, Input) = SerializeExpressionInput(Ar, *this)
//   then: Ar << bUseConstantValue  (UE FArchive bool = uint32, 4 bytes)
//         Ar << Input.Constant     (sizeof(T) bytes)
//
// Types per UE 5.6 MaterialExpressionIO.h:
//   FColorMaterialInput       FMaterialInput<FLinearColor>  = 36 + 4 + 16 = 56
//   FScalarMaterialInput      FMaterialInput<float>         = 36 + 4 + 4  = 44
//   FShadingModelMaterialInput FMaterialInput<uint32>       = 36 + 4 + 4  = 44
//   FSubstrateMaterialInput   FMaterialInput<uint32>        = 36 + 4 + 4  = 44
//   FVectorMaterialInput      FMaterialInput<FVector3f>     = 36 + 4 + 12 = 52
//   FVector2MaterialInput     FMaterialInput<FVector2f>     = 36 + 4 + 8  = 48
//
// Note the *float32* element sizes in FVector3f / FVector2f / FLinearColor —
// material inputs keep render-thread precision, unlike UE5 LWC FVector
// (double-precision scene math).

function makeMaterialInputHandler(readConstant, fallbackConstant) {
  return function (cur, tag, names, opts) {
    if (!(tag.flags & HAS_BINARY_NATIVE)) {
      // Tagged fallback — inherit base FExpressionInput fields then accept
      // UseConstant / Constant if present. These structs are effectively never
      // tagged in practice (hand-trace on M_StylizedBasic: 0 / 38 instances).
      const base = handleFExpressionInput(cur, tag, names, opts);
      return { ...base, useConstant: false, constant: fallbackConstant() };
    }
    const base = readFExpressionInputBinary(cur, names, opts);
    const useConstant = cur.readInt32() !== 0;
    const constant = readConstant(cur, tag.size);
    return { ...base, useConstant, constant };
  };
}

const handleFColorMaterialInput = makeMaterialInputHandler(
  // The constant was an FColor (4 bytes, 44 in all) before it became an FLinearColor.
  (cur, size) => (size === 44 ? readFColorBinary(cur) : readFLinearColorBinary(cur)),
  () => ({ r: 0, g: 0, b: 0, a: 0 }),
);
const handleFScalarMaterialInput = makeMaterialInputHandler(
  (cur) => cur.readFloat(),
  () => 0,
);
const handleFShadingModelMaterialInput = makeMaterialInputHandler(
  (cur) => cur.readUInt32(),
  () => 0,
);
const handleFSubstrateMaterialInput = makeMaterialInputHandler(
  (cur) => cur.readUInt32(),
  () => 0,
);
const handleFVectorMaterialInput = makeMaterialInputHandler(
  (cur) => ({ x: cur.readFloat(), y: cur.readFloat(), z: cur.readFloat() }),
  () => ({ x: 0, y: 0, z: 0 }),
);
const handleFVector2MaterialInput = makeMaterialInputHandler(
  (cur) => ({ x: cur.readFloat(), y: cur.readFloat() }),
  () => ({ x: 0, y: 0 }),
);

// FMaterialAttributesInput — Serialize() delegates to SerializeExpressionInput
// only; the uint64 PropertyConnectedMask member is NOT persisted in the byte
// stream (it's rebuilt at load time from connected pins). So this variant is
// the same 36-byte layout as the base.
function handleFMaterialAttributesInput(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) {
    return readFExpressionInputBinary(cur, names, opts);
  }
  return handleFExpressionInput(cur, tag, names, opts);
}

// FBodyInstance — physics body settings. Dozens of UPROPERTYs; return the
// parsed tagged-stream object so callers see every serialized field verbatim.
// When an actor overrides only a subset of FBodyInstance members (the common
// case), only those overrides appear — the rest live at class default.
function handleFBodyInstance(cur, tag, names, opts) {
  if (tag.flags & HAS_BINARY_NATIVE) {
    return { __unsupported__: true, reason: STRUCT_LAYOUT_REASONS.bodyInstanceNativeLayoutUnknown };
  }
  return readTaggedStructFields(cur, tag, names, opts).properties || {};
}

// ── Gameplay tags ────────────────────────────────────────────────────

function handleFGameplayTag(cur, tag, names, opts) {
  // UE 5.6: FGameplayTag most commonly serializes as a tagged sub-stream
  // with a single TagName FName property (flag 0x00 in BPGA_Block CDO
  // fixtures). For native binary (flag 0x08) it would be an 8-byte FName,
  // though we haven't seen this path in fixtures.
  if (tag.flags & HAS_BINARY_NATIVE) {
    return { tagName: readFNameAtCursor(cur, names) };
  }
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { tagName: f.TagName ?? null };
}

function handleFGameplayTagContainer(cur, tag, names, opts) {
  // UE 5.6 fixtures show this serialized as native binary (flag 0x08):
  //   int32 count
  //   count × FName (8 bytes each)
  // Tagged-stream fallback walks the sub-stream for a `GameplayTags`
  // ArrayProperty, but that path is rare.
  if (tag.flags & HAS_BINARY_NATIVE) {
    const count = cur.readInt32();
    const tags = [];
    for (let i = 0; i < count; i++) {
      tags.push(readFNameAtCursor(cur, names));
    }
    return { tags };
  }
  const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
  return { tags: Array.isArray(f.GameplayTags?.value) ? f.GameplayTags.value : (f.GameplayTags ?? []) };
}

// ── Soft-object paths ────────────────────────────────────────────────

const softPathTables = new WeakMap();

const UE4_ADDED_SOFT_OBJECT_PATH = 514;
const UE5_FSOFTOBJECTPATH_REMOVE_ASSET_PATH_FNAMES = 1007;

function joinTopLevelAssetPath(pkg, asset) {
  if (pkg === 'None') return null;
  return asset === 'None' ? pkg : pkg + '.' + asset;
}

/**
 * A soft path stored in place, for packages without a soft path table: one
 * string before UE 4.18, then a path FName, then package and asset FNames for
 * the single version (1007) before the table.
 */
function readInlineSoftReference(cur, names, opts) {
  const { fileVersionUE4: ue4, fileVersionUE5: ue5 } = opts.summary ?? {};
  if (ue4 > 0 && ue4 < UE4_ADDED_SOFT_OBJECT_PATH) return { assetPath: cur.readFString() || null, subPath: '' };
  const first = readFNameAtCursor(cur, names);
  const assetPath = ue5 >= UE5_FSOFTOBJECTPATH_REMOVE_ASSET_PATH_FNAMES
    ? joinTopLevelAssetPath(first, readFNameAtCursor(cur, names)) : first;
  return { assetPath, subPath: cur.readFString() };
}

function readSoftReference(cur, names, opts) {
  const summary = opts.summary;
  if (!summary?.softObjectPathsCount) return readInlineSoftReference(cur, names, opts);
  const index = cur.readInt32();
  if (!opts.buf || index < 0 || index >= summary.softObjectPathsCount ||
      summary.softObjectPathsCount > INT_MAX_ELEMENTS) throw new Error('Invalid soft reference index');
  let paths = softPathTables.get(opts.buf);
  if (!paths) {
    const start = summary.softObjectPathsOffset;
    const end = Math.min(...Object.entries(summary).filter(([k, v]) =>
      (k.endsWith('Offset') || k === 'totalHeaderSize') && Number.isSafeInteger(v) && v > start
    ).map(([,v]) => v), opts.buf.length);
    if (start < 1 || end <= start || summary.softObjectPathsCount > (end - start) / 20) {
      throw new Error('Invalid soft reference table bounds');
    }
    const entries = new Cursor(opts.buf.subarray(start, end));
    paths = [];
    for (let i = 0; i < summary.softObjectPathsCount; i++) {
      const pkg = readFNameAtCursor(entries, names);
      const asset = readFNameAtCursor(entries, names);
      const subPath = entries.readFString();
      if (pkg.startsWith('[bad-') || asset.startsWith('[bad-') || /[^\x00-\x7f]/u.test(subPath)) {
        throw new Error('Unsupported soft reference table entry');
      }
      paths.push({ assetPath: joinTopLevelAssetPath(pkg, asset), subPath });
    }
    softPathTables.set(opts.buf, paths);
  }
  return { ...paths[index] };
}

function handleFSoftObjectPath(cur, tag, names, opts) {
  // The property is a SoftObjectProperty, or a struct that holds the same
  // path (FSoftObjectPath, FSoftClassPath). Both write the same bytes.
  if (tag.type === 'StructProperty' && !(tag.flags & HAS_BINARY_NATIVE)) {
    const f = readTaggedStructFields(cur, tag, names, opts).properties || {};
    return { assetPath: f.AssetPath ?? null, subPath: f.SubPathString ?? '' };
  }
  return readSoftReference(cur, names, opts);
}

// ── Small native structs ─────────────────────────────────────────────

/** A struct with one native layout and no tagged form worth normalising. */
function nativeOnly(read) {
  return (cur, tag, names, opts) => (tag.flags & HAS_BINARY_NATIVE
    ? read(cur, names, { ...opts, valueEnd: cur.tell() + tag.size }) : readTaggedStructFields(cur, tag, names, opts).properties);
}

const xyzw = 'xyzw';
function vectorOf(count, readComponent) {
  return nativeOnly(cur => Object.fromEntries(
    [...xyzw.slice(0, count)].map(axis => [axis, readComponent(cur)]),
  ));
}

/** TPerPlatformProperty: bool cooked, default value, then platform overrides. */
function perPlatform(readValue) {
  return nativeOnly((cur, names) => {
    const cooked = cur.readInt32() !== 0;
    const value = { default: readValue(cur) };
    if (cooked) return value;
    const count = cur.readInt32();
    if (count < 0 || count > 64) throw new Error('implausible platform override count');
    const overrides = {};
    for (let i = 0; i < count; i++) {
      const platform = readKnownFName(cur, names);
      overrides[platform] = readValue(cur);
    }
    return count ? { ...value, perPlatform: overrides } : value;
  });
}

const RANGE_BOUND_TYPES = ['exclusive', 'inclusive', 'open'];
function readFrameBound(cur) {
  const type = RANGE_BOUND_TYPES[cur.readUInt8()];
  if (!type) throw new Error('unknown range bound type');
  return { type, frame: cur.readInt32() };
}

function readRichCurveKey(cur) {
  return {
    interpMode: cur.readUInt8(), tangentMode: cur.readUInt8(), tangentWeightMode: cur.readUInt8(),
    time: cur.readFloat(), value: cur.readFloat(),
    arriveTangent: cur.readFloat(), arriveTangentWeight: cur.readFloat(),
    leaveTangent: cur.readFloat(), leaveTangentWeight: cur.readFloat(),
  };
}

/**
 * FMovieSceneFloatChannel / FMovieSceneDoubleChannel::Serialize: extrapolation
 * modes, key times, key values, the default, tick resolution, and an
 * editor-only show-curve flag on newer packages.
 */
function movieSceneChannel(readValue, valueSize, elementSize) {
  return nativeOnly((cur, _names, opts) => {
    const preInfinity = cur.readUInt8();
    const postInfinity = cur.readUInt8();
    const bulkCount = expectedSize => {
      const size = cur.readInt32();
      const count = cur.readInt32();
      if (size !== expectedSize || count < 0 || count * size > cur.remaining()) throw new Error('unexpected channel key array');
      return count;
    };
    const frames = Array.from({ length: bulkCount(4) }, () => cur.readInt32());
    const keyCount = bulkCount(elementSize);
    if (keyCount !== frames.length) throw new Error('channel times and values differ in number');
    const keys = frames.map(frame => {
      const start = cur.tell();
      const key = { frame, value: readValue(cur),
        arriveTangent: cur.readFloat(), leaveTangent: cur.readFloat(),
        arriveTangentWeight: cur.readFloat(), leaveTangentWeight: cur.readFloat(), tangentWeightMode: cur.readUInt8() };
      cur.seek(start + valueSize + 20);
      key.interpMode = cur.readUInt8();
      key.tangentMode = cur.readUInt8();
      cur.seek(start + elementSize);
      return key;
    });
    const channel = { preInfinity, postInfinity, keys, default: readValue(cur) };
    if (cur.readInt32() === 0) channel.default = null;
    channel.tickResolution = readFrameRate(cur);
    if (cur.tell() < opts.valueEnd) channel.showCurve = cur.readInt32() !== 0;
    return channel;
  });
}

const readFrameRate = cur => ({ numerator: cur.readInt32(), denominator: cur.readInt32() });

// ── Registry export ──────────────────────────────────────────────────

/**
 * Build the struct handler registry. Passed to readExportProperties via
 * `opts.structHandlers`.
 *
 * @returns {Map<string, (cur, tag, names, opts) => any>}
 */
export function buildStructHandlers() {
  const handlers = new Map([
    ...Array.from(BAG_TYPES.keys(), path => [path, handlePropertyBag]),
    ['/Script/CoreUObject.InstancedStruct', handleInstancedStruct],
    ['/Script/CoreUObject.Vector', handleFVector],
    ['/Script/CoreUObject.Vector2D', handleFVector2D],
    ['/Script/CoreUObject.Vector4', handleFVector4],
    ['/Script/CoreUObject.Rotator', handleFRotator],
    ['/Script/CoreUObject.Quat', handleFQuat],
    ['/Script/CoreUObject.Transform', handleFTransform],
    ['/Script/CoreUObject.LinearColor', handleFLinearColor],
    ['/Script/CoreUObject.Color', handleFColor],
    ['/Script/CoreUObject.Guid', handleFGuid],
    ['/Script/CoreUObject.IntPoint', handleFIntPoint],
    ['/Script/CoreUObject.Box', handleFBox],
    ['/Script/CoreUObject.SoftObjectPath', handleFSoftObjectPath],
    ['/Script/CoreUObject.SoftClassPath', handleFSoftObjectPath],
    ['/Script/GameplayTags.GameplayTag', handleFGameplayTag],
    ['/Script/GameplayTags.GameplayTagContainer', handleFGameplayTagContainer],
    ['/Script/Engine.ExpressionInput', handleFExpressionInput],
    ['/Script/Engine.ColorMaterialInput', handleFColorMaterialInput],
    ['/Script/Engine.ScalarMaterialInput', handleFScalarMaterialInput],
    ['/Script/Engine.ShadingModelMaterialInput', handleFShadingModelMaterialInput],
    ['/Script/Engine.SubstrateMaterialInput', handleFSubstrateMaterialInput],
    ['/Script/Engine.VectorMaterialInput', handleFVectorMaterialInput],
    ['/Script/Engine.Vector2MaterialInput', handleFVector2MaterialInput],
    ['/Script/Engine.MaterialAttributesInput', handleFMaterialAttributesInput],
    ['/Script/Engine.BodyInstance', handleFBodyInstance],
    ['/Script/CoreUObject.IntVector', vectorOf(3, cur => cur.readInt32())],
    ['/Script/CoreUObject.IntVector2', vectorOf(2, cur => cur.readInt32())],
    ['/Script/CoreUObject.IntVector4', vectorOf(4, cur => cur.readInt32())],
    ['/Script/CoreUObject.Vector2f', vectorOf(2, cur => cur.readFloat())],
    ['/Script/CoreUObject.Vector3f', vectorOf(3, cur => cur.readFloat())],
    ['/Script/CoreUObject.Vector4f', vectorOf(4, cur => cur.readFloat())],
    ['/Script/MovieScene.MovieSceneFrameRange', nativeOnly(cur => ({ lower: readFrameBound(cur), upper: readFrameBound(cur) }))],
    ['/Script/MovieScene.MovieSceneFloatChannel', movieSceneChannel(cur => cur.readFloat(), 4, 28)],
    ['/Script/MovieScene.MovieSceneDoubleChannel', movieSceneChannel(cur => cur.readDouble(), 8, 32)],
    ['/Script/Engine.RichCurveKey', nativeOnly(readRichCurveKey)],
    ['/Script/Engine.EdGraphPinType', nativeOnly((cur, names, opts) => readEdGraphPinType(cur, names, opts))],
  ]);
  for (const [name, read] of [
    ['PerPlatformInt', cur => cur.readInt32()], ['PerPlatformFloat', cur => cur.readFloat()],
    ['PerPlatformBool', cur => cur.readInt32() !== 0], ['PerPlatformFrameRate', readFrameRate],
  ]) {
    // These structs moved from Engine to CoreUObject.
    handlers.set('/Script/CoreUObject.' + name, perPlatform(read));
    handlers.set('/Script/Engine.' + name, perPlatform(read));
  }
  // Unqualified callers and older tags can use a leaf only while it is unique.
  for (const [path, handler] of [...handlers]) {
    const name = path.slice(path.lastIndexOf('.') + 1);
    handlers.set(name, handlers.has(name) && handlers.get(name) !== handler && !name.startsWith('PerPlatform') ? null : handler);
  }
  return handlers;
}

export {
  readFExpressionInputBinary,
  handleFExpressionInput,
  handleFColorMaterialInput,
  handleFScalarMaterialInput,
  handleFVectorMaterialInput,
  handleFVector2MaterialInput,
  handleFMaterialAttributesInput,
};
