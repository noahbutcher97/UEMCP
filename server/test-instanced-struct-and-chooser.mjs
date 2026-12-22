import { readFileSync } from 'node:fs';
import { copyFile, mkdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { parsePropertyReadBuffer } from './offline-core.mjs';
import { Cursor, readExportProperties, readPropertyTag } from './uasset-parser.mjs';
import { handleMapProperty } from './uasset-structs.mjs';
import { assembleRawChooser } from './raw-chooser-inspection.mjs';
import { TestRunner, createCanonicalScratchRoot, cleanupCanonicalScratchRoot } from './test-helpers.mjs';
import { readPackageInspection } from './raw-package-inspection.mjs';
import { exportInspection, readSavedInspection } from './saved-inspection-snapshot.mjs';
import { readLiveChooser } from './chooser-table-references.mjs';

// Owned UE 5.9 Preview 2 packages, saved by UChooserFixtureLibrary. The engine
// evaluator separately observed Idle, Run and the fallback on the disabled row.
const t = new TestRunner('Saved instanced structs and Chooser rows');
const load = name => readFileSync(new URL('./fixtures/serialization/ue5.9-chooser-v1/Content/ChooserFixture/' + name + '.uasset', import.meta.url));
const da = load('DA_Instances');
const parseAsset = buf => {
  const ctx = parsePropertyReadBuffer(buf);
  return readExportProperties(buf, ctx.exports.find(e => e.bIsAsset), ctx.names, ctx);
};
const parsed = parseAsset(da);
const fixtureFolder = new URL('./fixtures/serialization/ue5.8-chooser-v1/', import.meta.url);
const observations = JSON.parse(readFileSync(new URL('oracle.json', fixtureFolder), 'utf8'));
const loadFixture = name => readFileSync(new URL('Content/ChooserFixture/' + name + '.uasset', fixtureFolder));
const instanceBytes = loadFixture('DA_Instances'), tableBytes = loadFixture('CT_Selection');
const hash = buf => createHash('sha256').update(buf).digest('hex');
t.assert(hash(instanceBytes) === observations.data_sha256 && hash(tableBytes) === observations.table_sha256, '5.8 fixtures match the packages observed in Unreal');
const instanceResult = parseAsset(instanceBytes);
const { Value: vector, Values: items, Payload: payload } = instanceResult.properties;
function matchesVector(instance, components) {
  if (instance?.type !== '/Script/CoreUObject.Vector' || !instance.value) return false;
  const { x, y, z } = instance.value;
  return isDeepStrictEqual([x, y, z], components);
}
t.assert(matchesVector(vector, observations.value) && matchesVector(items[0], observations.arrayFirst), 'standalone and array vectors match distinct native values');
t.assert(payload.Count === observations.payloadCount && matchesVector(payload.Nested, observations.payloadNested), 'reflected wrapper retains its count and nested native vector');
t.assert(items.length === 5 && isDeepStrictEqual(items[1].value, { Count: 37, Nested: { type: '/Script/UEMCPFixture.UEMCPChooserInput', value: { Key: 'Inside' } } }) && items[2].type === null &&
  items[3].value.FilePath === 'Authoring/After.txt', 'project struct, empty and later instances keep their positions');
const boolColumn = parseAsset(tableBytes).properties.ColumnsStructs[1];
t.assert(boolColumn.type === '/Script/Chooser.BoolColumn' && isDeepStrictEqual(boolColumn.value.InputValue, items[4]) &&
  items[4].type === '/Script/Chooser.BoolContextProperty' && isDeepStrictEqual(items[4].value.Binding.PropertyBindingChain, ['bEnabled']),
  'actual Chooser column and DataAsset use the same native bool binding');
t.assert(parsed.properties.Value.value.FilePath === 'Authoring/Inside.txt', 'standalone FFilePath reads its saved member');
const values = parsed.properties.Values;
t.assert(values[0].value.Path === 'Authoring/Start', 'array decodes a distinct FDirectoryPath');
t.assert(values[1].type === '/Script/UEMCPFixture.UEMCPFixturePayload', 'project struct reports its qualified identity');
t.assert(values[1].value.Count === 37 && parsed.unsupported.length === 0, 'project struct decodes from its own tags');
t.assert(values[2].type === null, 'empty element keeps its slot');
t.assert(values[3].value.FilePath === 'Authoring/After.txt', 'reader resumes at the independently bounded following instance');

const corrupt = Buffer.from(da);
const ctx = parsePropertyReadBuffer(corrupt);
const root = ctx.exports.find(e => e.bIsAsset);
const cur = new Cursor(corrupt);
cur.seek(root.serialOffset + (root.scriptSerializationStartOffset || 0));
cur.readUInt8();
while (cur.remaining()) {
  const tag = readPropertyTag(cur, ctx.names, ctx);
  if (tag.terminator) throw new Error('Missing fixture Values property');
  if (tag.name === 'Values') {
    cur.readInt32(); // element count
    cur.readInt32(); // first type
    cur.skip(cur.readInt32());
    cur.readInt32(); // second type
    corrupt.writeInt32LE(tag.size + 1, cur.tell());
    break;
  }
  cur.skip(tag.size);
}
const broken = parseAsset(corrupt);
t.assert(broken.properties.Values.unsupported === true, 'broken middle size rejects the array');
t.assert(broken.properties.Values.reason === 'invalid_instance_span' && broken.properties.Values.field_path === 'Values[1]' &&
  broken.properties.Values.declared_size_bytes > broken.properties.Values.remaining_bytes, 'bad instance span reports its failing element and available bytes');
t.assert(broken.properties.Value.value.FilePath === 'Authoring/Inside.txt', 'neighboring standalone field survives');
// Overwrite the second instance's body: bytes that are no tagged stream must
// be refused at that element, and the ones after it still read.
const opaque = Buffer.from(da);
opaque.fill(0xff, cur.tell() + 4, cur.tell() + 4 + da.readInt32LE(cur.tell()));
const opaqueResult = parseAsset(opaque);
t.assert(opaqueResult.properties.Values[1].reason === 'unsupported_instance_type' && opaqueResult.properties.Values[1].unsupported === true
  && opaqueResult.properties.Values[3].value.FilePath === 'Authoring/After.txt', 'an opaque instance is refused without losing later elements');
t.assert(opaqueResult.unsupported[0]?.field_path === 'Values[1]', 'the refusal points to the exact element');
// A map key that could be a name or a byte is read both ways. What the wrong
// way made of the value must not be reported against the right one.
const mapBody = Buffer.alloc(24);
[0, 1, 1, 2, 0, 0].forEach((value, at) => mapBody.writeInt32LE(value, at * 4)); // removed, count, key 'Owned_1', empty instance
const instanceIssues = [];
const map = handleMapProperty(new Cursor(mapBody), { type: 'MapProperty', size: 24, flags: 0, typeParams: [
  { name: 'ByteProperty', params: [{ name: 'EOwned' }] },
  { name: 'StructProperty', params: [{ name: 'InstancedStruct', params: [{ name: '/Script/CoreUObject' }] }] },
] }, ['None', 'Owned'], { ...ctx, instanceIssues, rootProperty: 'Values', fieldPath: 'Values' });
t.assert(isDeepStrictEqual(map, [{ key: 'Owned_1', value: { type: null, value: null } }]) && instanceIssues.length === 0,
  'a rejected map layout leaves no refusal behind', JSON.stringify({ map, instanceIssues }));
const shadow = parsePropertyReadBuffer(da);
const fp = shadow.imports.find(i => i.objectName === 'FilePath');
fp.outerIndex = -1 - shadow.imports.findIndex(i => i.objectName === '/Script/UEMCPFixture');
const other = readExportProperties(da, root, shadow.names, shadow);
t.assert(other.properties.Value.type === '/Script/UEMCPFixture.FilePath', 'same short name keeps its module identity');
t.assert(other.properties.Value.value.FilePath === 'Authoring/Inside.txt', 'a namesake struct still reads from its own tags');

const table = parsePropertyReadBuffer(load('CT_Selection'));
const args = { asset_path: '/Game/ChooserFixture/CT_Selection' };
const tableContext = parsePropertyReadBuffer(tableBytes);
const boolTable = assembleRawChooser(tableContext, args);
t.assert(boolTable.complete && isDeepStrictEqual(boolTable.columns[1].property_chain, ['bEnabled']) &&
  isDeepStrictEqual(boolTable.rows.map(row => row.cells[1]), [
    { column_index: 1, value: false, comparison: 'MatchFalse' },
    { column_index: 1, value: true, comparison: 'MatchTrue' },
    { column_index: 1, value: null, comparison: 'MatchAny' },
  ]), 'saved bool rows preserve the predicate and its bound input independently of the name column');
const foreignEnum = { ...tableContext, names: tableContext.names.map(name =>
  name === 'EBoolColumnCellValue::MatchTrue' ? 'EOther::MatchTrue' : name) };
const partial = assembleRawChooser(foreignEnum, args);
t.assert(!partial.complete && partial.issues.some(issue => issue.reason === 'unsupported_cell_layout' &&
  issue.column_index === 1 && issue.row_index === 1) && partial.rows[1].cells.length === 1 &&
  partial.rows[2].cells[1]?.comparison === 'MatchAny', 'foreign enum refuses only the affected cell and preserves neighbors');
const view = assembleRawChooser(table, args);
t.assert(view.complete === true, 'entire supported row mapping decoded');
t.assert(view.columns[0].property_chain[0] === 'Key', 'nested typed context binding decoded');
t.assert(view.columns[0].on_unresolved_input === 'pass_all_rows', 'unresolved context retains engine policy');
t.assert(view.rows[0].result.asset_path === '/Game/ChooserFixture/Idle.Idle', 'hard result path');
t.assert(view.rows[1].result.asset_path === '/Game/ChooserFixture/Run.Run', 'soft result path via header table');
t.assert(view.rows[2].disabled === true, 'disabled row retains its authored index');
t.assert(view.fallback.asset_path === '/Game/ChooserFixture/Fallback.Fallback', 'fallback resolves independently');
for (const flags of [0x200, 0x2000, 0x80000000]) {
  const stripped = { ...table, summary: { ...table.summary, packageFlags: flags } };
  await t.assertRejects(() => assembleRawChooser(stripped, args), /supported editor package/, 'unsupported package flags ' + flags);
}
for (const key of ['86181d60844f64acded316aad6c7ea0d', 'aa1c1ee25e4247afd46abf89bba8444c']) {
  const customVersions = table.summary.customVersions.map(row => row.key === key ? { ...row, version: row.version + 1 } : row);
  const future = { ...table, summary: { ...table.summary, customVersions } };
  await t.assertRejects(() => assembleRawChooser(future, args), /supported editor package/, 'unknown future custom version ' + key);
}
const prefix = 'uemcp-chooser-routes-';
const project = createCanonicalScratchRoot(prefix);
try {
  const routeArgs = { asset_path: '/Game/ChooserFixture/CT_Routes', kind: 'chooser' };
  const native = JSON.parse(readFileSync(new URL('routes-oracle.json', fixtureFolder)));
  const folder = join(project, 'Content', 'ChooserFixture');
  await mkdir(folder, { recursive: true });
  const copy = (file, subdir = 'Content/ChooserFixture') => copyFile(
    new URL(subdir + '/' + file + '.uasset', fixtureFolder), join(folder, file + '.uasset'));
  for (const name of ['CT_Routes', 'CT_Separate', 'CT_CycleLeft', 'CT_CycleRight']) await copy(name);
  for (const state of native.states) {
    if (state.label === 'embedded_edit') await copy('CT_Routes', 'edits');
    if (state.label === 'external_edit') {
      await copy('CT_Separate', 'edits');
      await t.assertRejects(() => readSavedInspection(project, routeArgs), /Stale referenced Chooser/,
        'snapshot expires when only the external table changes');
    }
    const graph = await readPackageInspection(project, routeArgs);
    const targets = graph.rows.map(row => row.result);
    const [inside, outside] = graph.referenced_tables;
    t.assert(graph.complete && targets[0].table_path === native.embedded && targets[1].table_path === native.embedded &&
      targets[1].traversal === 'shared' && targets[2].table_path === native.external && inside.object_path === native.embedded &&
      outside.object_path === native.external, state.label + ' binds both repeated rows and the external result to their native identities');
    t.assert(inside.rows[0].result.asset_path === state.selections.One && state.selections.One === state.selections.Two &&
      outside.rows[0].result.asset_path === state.selections.Outside && graph.fallback.asset_path === state.selections.Missing &&
      graph.source_packages.every(p => p.source_sha256 === state.hashes[p.asset_path + '.' + p.asset_path.split('/').at(-1)]),
      state.label + ' root, child selection, fallback and both contributing file hashes match the saved native observation');
    if (state.label === 'embedded_edit') {
      // Scripted live-shaped responder isolates snapshot invalidation from native parsing.
      const tables = new Map([graph, inside, outside].map(({ referenced_tables, ...table }) => [table.object_path, table]));
      const freeze = value => {
        if (value && typeof value === 'object' && !Object.isFrozen(value)) {
          for (const child of Object.values(value)) freeze(child);
          Object.freeze(value);
        }
        return value;
      };
      const inspect = async (_name, input) => freeze({ status: 'success', result: {
        ...structuredClone(tables.get(input.object_path ?? native.root)), dirty: false, saved_source_verified: true, engine_version: native.engine,
      } });
      const read = await readLiveChooser(params => inspect('get_chooser_table', params), routeArgs);
      t.assert(read.result.referenced_tables.length === 2 && read.result.rows[1].result.traversal === 'shared',
        'live query traverses deeply frozen transport responses for both root and referenced tables');
      await exportInspection(project, routeArgs, inspect, () => {});
      t.assert((await readSavedInspection(project, routeArgs)).source_packages.length === 2, 'snapshot verifies both package identities');
    }
  }
  await rename(join(folder, 'CT_Separate.uasset'), join(folder, 'retired.uasset'));
  const missing = await readPackageInspection(project, routeArgs);
  t.assert(!missing.complete && missing.issues.some(row => row.reason === 'missing_chooser_package' && row.row_index === 2) &&
    missing.referenced_tables.length === 1, 'missing external table preserves the included child and original row');
  const cycle = await readPackageInspection(project, { ...routeArgs, asset_path: '/Game/ChooserFixture/CT_CycleLeft' });
  t.assert(!cycle.complete && cycle.issues.some(row => row.reason === 'chooser_reference_cycle') && cycle.referenced_tables.length === 1,
    'a two-package cycle terminates with both table identities');
} finally {
  cleanupCanonicalScratchRoot(project, prefix);
}
process.exit(t.summary() === 0 ? 0 : 1);
