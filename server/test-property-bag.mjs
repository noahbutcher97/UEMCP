import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { buildSyntheticPackage } from './fixtures/synthetic-package.mjs';
import { executeOfflineTool } from './offline-tools.mjs';
import { parsePropertyReadBuffer } from './offline-core.mjs';
import { readExportProperties } from './uasset-parser.mjs';
import { TestRunner, createCanonicalScratchRoot, cleanupCanonicalScratchRoot } from './test-helpers.mjs';

const t = new TestRunner('Saved property bags');
const cat = (...parts) => Buffer.concat(parts);
const byte = n => Buffer.from([n]);
const int = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const str = s => cat(int(s.length + 1), Buffer.from(s + '\0'));
const versionKey = (...words) => cat(...words.map(n => int(n | 0)));
const base = versionKey(0x134a157e, 0xd5e249a3, 0x8d4e843c, 0x98fe9e31);
const camera = versionKey(0x5426c227, 0x4b3145b2, 0x9b9bed1f, 0x327fb126);
const guidWords = n => [n, 0xab12cd34, 0x3, 0xfe98dc76];
const guid = n => versionKey(...guidWords(n));
// The same ID as Unreal's FGuid::ToString prints it.
const shownGuid = n => guidWords(n).map(word => word.toString(16).toUpperCase().padStart(8, '0')).join('');
const empty = int(0);
const sized = bytes => cat(int(bytes.length), bytes);
const core = '/Script/CoreUObject';
const cameras = '/Script/GameplayCameras';
const standard = ['InstancedPropertyBag', core];
const overridable = ['InstancedOverridablePropertyBag', cameras];

function asset(make, { version = 5, override = 2, kind = standard, flags = 8, array = false } = {}) {
  return buildSyntheticPackage({
    packageName: '/Game/DA_TestBag',
    imports: [{ className: 'Class', classPackage: core, objectName: 'DataAsset' }],
    engineMinor: version === 3 ? 6 : 8,
    customVersions: [[base, version], [camera, override]],
    asset: { name: 'DA_TestBag', body: name => {
      const type = (text, ...params) => cat(name(text), int(params.length), ...params);
      const struct = ([leaf, module]) => type('StructProperty', module ? type(leaf, type(module)) : type(leaf));
      const tag = (key, tree, data, bits = 0, id) => cat(name(key), tree, int(data.length), byte(bits),
        ...(bits & 0x02 ? [guid(id)] : []), data);
      const stream = (...fields) => cat(...fields, name('None'));
      const desc = (key, id, value, containers = [], ref = 0) => cat(int(ref), guid(id), name(key), byte(value),
        byte(containers.length), Buffer.from(containers), int(0), ...(version >= 4 ? [Buffer.alloc(8)] : []),
        ...(version >= 5 ? [byte(0), int(0)] : []));
      const bag = (descs, ...fields) => cat(int(1), int(descs.length), ...descs, sized(stream(...fields)));
      const data = make({ name, type, struct, tag, stream, desc, bag });
      const tree = array ? type('ArrayProperty', struct(kind)) : struct(kind);
      return cat(byte(0), stream(tag('Settings', tree, data, flags), tag('After', type('IntProperty'), int(37))), int(0));
    } },
  });
}

function read(bytes) {
  const ctx = parsePropertyReadBuffer(bytes);
  const result = readExportProperties(bytes, ctx.exports[0], ctx.names, ctx);
  if (result.properties.After !== 37) throw new Error(JSON.stringify(result));
  return result.properties.Settings;
}

const fields = ({ name, type, struct, tag, stream, desc, bag }) => bag([
  desc('CameraDistance', 1, 3), desc('EnableTracking', 2, 1), desc('RigLabel', 3, 8),
  desc('PivotOffset', 4, 11, [], -1), desc('Steps', 5, 3, [1]), desc('Mode', 6, 10, [], -1),
  desc('Target', 7, 12, [], -1), desc('Rig', 8, 11, [], -1), desc('TargetName', 9, 7),
  desc('Ticks', 10, 4), desc('Speed', 11, 5), desc('Scale', 12, 6), desc('Caption', 13, 9),
  desc('Facing', 14, 11, [], -1), desc('Tint', 15, 11, [], -1),
],
  tag('CameraDistance', type('IntProperty'), int(420), 0x02, 1),
  tag('EnableTracking', type('BoolProperty'), Buffer.alloc(0), 16),
  tag('RigLabel', type('StrProperty'), str('Wide')),
  tag('PivotOffset', struct(['Vector', core]), Buffer.from(new Float64Array([1, 2, 3]).buffer), 8),
  tag('Steps', type('ArrayProperty', type('IntProperty')), cat(int(2), int(4), int(6))),
  tag('Mode', type('EnumProperty', type('EMode'), type('ByteProperty')), name('Wide')),
  tag('Target', type('ObjectProperty'), int(1)),
  tag('Rig', struct(['TestRig', '/Script/Engine']), stream(tag('Offset', type('IntProperty'), int(7)))),
  tag('TargetName', type('NameProperty'), name('Pivot')),
  tag('Ticks', type('Int64Property'), cat(int(3), int(1))),
  tag('Speed', type('FloatProperty'), Buffer.from(new Float32Array([1.5]).buffer)),
  tag('Scale', type('DoubleProperty'), Buffer.from(new Float64Array([2.5]).buffer)),
  tag('Caption', type('TextProperty'), cat(int(0), byte(255), int(1), str('Wide'))),
  tag('Facing', struct(['Rotator', core]), Buffer.from(new Float64Array([10, 20, 30]).buffer), 8),
  tag('Tint', struct(['LinearColor', core]), Buffer.from(new Float32Array([1, 0, 0, 1]).buffer), 8));

const bytes = asset(fields);
const ctx = parsePropertyReadBuffer(bytes);
t.assert(ctx.exports[0].bIsAsset === true && ctx.exports[0].scriptSerializationEndOffset === ctx.exports[0].serialSize,
  'asset flag and script end align in the export row');
const limited = readExportProperties(bytes, ctx.exports[0], ctx.names, { ...ctx, maxBytes: 4 });
t.assert(limited.properties.Settings?.reason === 'size_budget_exceeded', 'inner field budget', JSON.stringify(limited));
const missing = readExportProperties(bytes, ctx.exports[0], ctx.names, { ...ctx, summary: undefined });
t.assert(missing.properties.Settings?.reason === 'unsupported_property_bag_layout', 'missing package summary');
t.assert(read(asset(fields, { kind: ['InstancedPropertyBag'] })).values?.CameraDistance === 420,
  'unqualified bag uses the shared handler');
const local = read(asset(({ desc, bag }) => bag([desc('Local', 1, 12, [], 1)])));
t.assert(local.descriptors?.[0].value_type_object === '/Game/DA_TestBag.DA_TestBag', 'local export reference');
const decoded = read(bytes);
const v = decoded.values;
t.assert(v?.CameraDistance === 420 && v.EnableTracking && v.RigLabel === 'Wide', 'int, bool and string', JSON.stringify(decoded));
t.assert(v?.Ticks === 4294967299 && v.Speed === 1.5 && v.Scale === 2.5, 'int64, float and double');
t.assert(v?.Caption === 'Wide' && v.TargetName === 'Pivot', 'text and name', JSON.stringify(v));
t.assert(v?.PivotOffset.z === 3 && v.Facing.yaw === 20 && v.Tint.r === 1 && v.Rig.Offset === 7, 'native and tagged structs');
t.assert(v?.Target.objectName === 'DA_TestBag' && v.Mode === 'Wide', 'object and enum');
t.assert(isDeepStrictEqual(v?.Steps, [4, 6]) && decoded.descriptors[4].container_types[0] === 'Array', 'array and descriptor');
t.assert(decoded.descriptors?.[3].value_type_object && !decoded.issues, 'descriptor reference and complete stream');
t.assert(decoded.descriptors?.[0].id === shownGuid(1), 'property IDs print as Unreal prints them', decoded.descriptors?.[0].id);
t.assert(read(asset(() => empty)).descriptors?.length === 0, 'uninitialized');
t.assert(read(asset(({ bag }) => bag([]))).descriptors?.length === 0, 'initialized empty');
t.assert(read(asset(() => cat(empty, int(0)), { kind: overridable })).overridden_property_ids?.length === 0, 'empty camera bag');
for (const override of [1, 2]) {
  const result = read(asset(api => cat(fields(api), int(2), guid(2), guid(5)), { kind: overridable, override }));
  t.assert(result.values?.CameraDistance === 420 && isDeepStrictEqual(result.overridden_property_ids,
    [shownGuid(2), shownGuid(5)]) &&
    isDeepStrictEqual(result.overridden_property_names, ['EnableTracking', 'Steps']), 'override subset v' + override);
}
const old = read(asset(({ stream, tag, type }) => stream(tag('Distance', type('IntProperty'), int(8))),
  { kind: overridable, override: 0, flags: 0 }));
t.assert(old.values?.Distance === 8, 'pre-fix tagged fallback');
t.assert(read(asset(fields, { version: 3, kind: ['InstancedPropertyBag', '/Script/StructUtils'] })).values?.Scale === 2.5,
  '5.6 descriptors omit flags and key fields');
t.assert(read(asset(api => cat(int(2), empty, fields(api)), { array: true, flags: 0 }))[1]?.values.CameraDistance === 420,
  'self-delimiting array elements');
const partial = read(asset(({ desc, bag, tag, type }) => bag([desc('Future', 1, 9), desc('Distance', 2, 3)],
  tag('Future', type('FutureProperty'), int(1)), tag('Distance', type('IntProperty'), int(7)))));
t.assert(partial.issues?.[0]?.name === 'Future' && partial.values.Distance === 7 && partial.values.Future.unsupported, 'unsupported sibling');
for (const [label, data, options = {}, reason = 'invalid_property_bag'] of [
  ['future bag', empty, { version: 6 }, 'unsupported_property_bag_layout'],
  ['future camera', empty, { kind: overridable, override: 3 }, 'unsupported_property_bag_layout'],
  ['legacy byte', byte(2), { version: 0 }, 'unsupported_property_bag_layout'],
  ['wrong tag flags', empty, { flags: 0 }, 'unsupported_property_bag_layout'],
  ['bad bool', int(2)], ['truncated', int(1)], ['trailing', cat(empty, byte(1))],
  ['count', cat(int(1), int(65537))], ['negative ids', cat(empty, int(-1)), { kind: overridable }],
  ['truncated ids', cat(empty, int(2), guid(1)), { kind: overridable }],
  ['excess ids', cat(empty, int(65537)), { kind: overridable }],
  ['missing terminator', cat(int(1), int(0), sized(int(0)))],
  ['extra payload', cat(int(1), int(0), sized(Buffer.alloc(9)))],
]) {
  const bad = read(asset(() => data, options));
  t.assert(bad.unsupported && bad.reason === reason, label, JSON.stringify(bad));
}
const oldIds = read(asset(({ stream, tag, type, struct }) => stream(
  tag('OverridenPropertyIDs', type('ArrayProperty', struct(['Guid', core])), cat(int(1), guid(7)), 8)),
{ kind: overridable, override: 0, flags: 8 }));
t.assert(oldIds.overridden_property_ids?.[0] === shownGuid(7), 'pre-fix saved ID array');
t.assert(oldIds.values?.OverridenPropertyIDs?.[0] === guid(7).toString('hex'), 'ordinary GUID properties keep file byte order');
const legacy = read(asset(({ stream, type, tag, name }) => cat(byte(0), int(1), int(1), int(0), guid(1),
  name('Distance'), byte(3), int(0), stream(tag('Distance', type('IntProperty'), int(21)))), { version: 0 }));
t.assert(legacy.values?.Distance === 21, 'initial unsized format');
const meta = read(asset(({ name, stream }) => cat(int(1), int(1), int(0), guid(2), name('Distance'), byte(3),
  byte(0), int(1), int(1), name('Units'), str('cm'), int(0), Buffer.alloc(8, 255), byte(0), int(0), sized(stream()))));
t.assert(meta.descriptors?.[0].metadata[0].value === 'cm' && meta.descriptors[0].property_flags === '18446744073709551615',
  'editor metadata, class and lossless flags');
// A struct saved with every field at its default holds only the terminator.
const defaultInstance = objectName => read(buildSyntheticPackage({
  packageName: '/Game/DA_TestBag',
  imports: [
    { className: 'Class', classPackage: core, objectName: 'DataAsset' },
    { className: 'Package', classPackage: core, objectName: cameras },
    { className: 'ScriptStruct', classPackage: core, objectName, outer: 1 },
  ],
  engineMinor: 8,
  customVersions: [[Buffer.from('aa1c1ee25e4247afd46abf89bba8444c', 'hex'), 0]],
  asset: { name: 'DA_TestBag', body: name => {
    const type = (text, ...params) => cat(name(text), int(params.length), ...params);
    const tag = (key, tree, data, bits = 0) => cat(name(key), tree, int(data.length), byte(bits), data);
    return cat(byte(0),
      tag('Settings', type('StructProperty', type('InstancedStruct', type(core))), cat(int(-3), sized(name('None'))), 8),
      tag('After', type('IntProperty'), int(37)), name('None'), int(0));
  } },
}));
const cameraType = cameras + '.CameraRigAssetReference';
const defaultReference = defaultInstance('CameraRigAssetReference');
t.assert(isDeepStrictEqual(defaultReference, { type: cameraType, value: {} }),
  'camera rig reference saved with every field at its default', JSON.stringify(defaultReference));
const unknownInstance = defaultInstance('OtherReference');
t.assert(unknownInstance.reason === 'unsupported_instance_type' && unknownInstance.instance_type === cameras + '.OtherReference',
  'unknown instance without any field stays refused', JSON.stringify(unknownInstance));
const nested = read(asset(({ bag, tag, struct, desc }) => {
  let data = empty;
  for (let i = 0; i < 17; i++) {
    data = bag([desc('Child', 1, 11, [], -1)], tag('Child', struct(standard), data, 8));
  }
  return data;
}));
let child = nested;
for (let i = 0; i < 16; i++) child = child?.values?.Child;
t.assert(child?.reason === 'property_bag_limit', 'nested property bag depth');
const tooLarge = read(asset(() => cat(int(1), int(0), sized(Buffer.alloc(1024 * 1024 + 1)))));
t.assert(tooLarge.reason === 'property_bag_limit', 'bounded payload');
const corruptDepth = read(asset(({ desc }) => cat(int(1), int(1), desc('Steps', 1, 3, [1, 1, 1]))));
t.assert(corruptDepth.reason === 'invalid_property_bag', 'descriptor container depth');
const unlisted = read(asset(({ bag, tag, type }) => bag([], tag('Extra', type('IntProperty'), int(7)))));
t.assert(unlisted.reason === 'invalid_property_bag', 'value outside declared schema');
const badElement = read(asset(() => cat(int(2), empty, byte(1)), { array: true }));
t.assert(badElement.field_path === 'Settings[1]' &&
  read(asset(() => cat(int(2), empty, int(2)), { array: true })).field_path === 'Settings[1]',
  'cursor and validation errors identify the array element');
t.assert(badElement.reason === 'invalid_property_bag', 'truncated final element');
const keyBag = read(asset(({ name, stream }) => cat(int(1), int(1), int(0), guid(9), name('Distances'), byte(3),
  byte(1), byte(3), int(0), Buffer.alloc(8), byte(7), int(0), sized(stream()))));
t.assert(keyBag.descriptors?.[0].key_type === 'Name' && keyBag.descriptors[0].container_types[0] === 'Map',
  'v5 map key descriptor');
const rootPrefix = 'uemcp-property-bag-';
const root = createCanonicalScratchRoot(rootPrefix);
try {
  mkdirSync(join(root, 'Content'));
  writeFileSync(join(root, 'Content', 'DA_TestBag.uasset'), bytes);
  const answer = await executeOfflineTool('read_asset_properties', {
    asset_path: '/Game/DA_TestBag', export_name: 'DA_TestBag', property_names: ['Settings'],
  }, root);
  t.assert(answer.properties?.Settings?.values?.CameraDistance === 420, 'offline filtered read', JSON.stringify(answer).slice(0, 500));
} finally {
  cleanupCanonicalScratchRoot(root, rootPrefix);
}
process.exit(t.summary());
