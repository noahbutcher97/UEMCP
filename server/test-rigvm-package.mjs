import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parseAssetHeader, parseAssetForPropertyRead, parsePropertyReadBuffer, savedAssetReadError } from './offline-core.mjs';
import { executeOfflineTool } from './offline-tools.mjs';
import { readPackageInspection } from './raw-package-inspection.mjs';
import { inspectRawRigVM } from './rigvm-package.mjs';
import { Cursor, readPropertyTag } from './uasset-parser.mjs';
import { TestRunner } from './test-helpers.mjs';

const t = new TestRunner('Raw package RigVM model and generic export inspection');
const fixture = new URL('./fixtures/serialization/ue5.9-rigvm-v1/', import.meta.url);
const bytes = await readFile(new URL('Content/RigChecks/CR_SavedRig.uasset', fixture));
const args = { asset_path: '/Game/RigChecks/CR_SavedRig' };
const ctx = parsePropertyReadBuffer(bytes);
const byPinPath = (a, b) => a.path.localeCompare(b.path, 'en');
await t.assertRejects(() => readPackageInspection(fileURLToPath(fixture), {
  asset_path: '/Game/RigChecks/CR_Mistyped', kind: 'rigvm',
}), /query_asset_registry with path_prefix "\/Game\/RigChecks"/, 'missing package names lead to an offline folder lookup');
for (const read of [parseAssetHeader, parseAssetForPropertyRead]) {
  let error;
  try { await read(fileURLToPath(fixture), '/Game/RigChecks/CR_Mistyped'); }
  catch (e) { error = e; }
  t.assert(error?.code === 'ENOENT' && error.message.includes('query_asset_registry with path_prefix "/Game/RigChecks"') &&
    !error.message.includes(fileURLToPath(fixture)), read.name + ' explains a missing asset using the public path');
}
const ioError = Object.assign(new Error('Access denied'), { code: 'EACCES' });
t.assert(savedAssetReadError(ioError, args.asset_path) === ioError, 'an I/O failure retains its own cause');
for (const [minor, assetPath] of [
  ['5.3', args.asset_path], ['5.6', '/Game/RigChecks56/CR_Legacy56'],
  ['5.8', '/Game/ReviewFanout/CR_FanoutScopes'], ['5.9', args.asset_path],
]) {
  const root = new URL('./fixtures/serialization/ue' + minor + '-rigvm-v1/', import.meta.url);
  const expected = JSON.parse(await readFile(new URL('oracle.json', root), 'utf8'));
  const actual = await readPackageInspection(fileURLToPath(root), { asset_path: assetPath, kind: 'rigvm' });
  const normalized = actual.graphs.map(({path, nodes, links}) => ({
    path, nodes: nodes.map(({name, pins}) => ({name, pins: pins.map(p => ({...p, direction: p.direction.toUpperCase()})).sort(byPinPath)})), links,
  }));
  t.assert(actual.source_sha256 === expected.source_sha256 && actual.origin === 'raw_package', minor + ' package matches the native oracle digest');
  const expectedIssues = [];
  for (const graph of expected.graphs) {
    for (const node of graph.nodes) {
      for (const pin of node.pins) {
        if (minor === '5.6' && pin.type === 'FVector') {
          expectedIssues.push(`${graph.path}|${pin.path}: default needs type-specific interpretation`);
          pin.default = null;
        }
      }
      node.pins.sort(byPinPath);
    }
  }
  t.assert(actual.complete === (expectedIssues.length === 0) && isDeepStrictEqual(actual.issues, expectedIssues), minor + ' reports exactly the unavailable aggregate defaults');
  t.assert(isDeepStrictEqual(normalized, expected.graphs), minor + ' root, library, nested graph, directed links and supported pin defaults match Unreal');
}
const nested = ctx.exports.find(e => e.objectName === 'Nested_ContainedGraph');
const nestedIndex = ctx.exports.indexOf(nested) + 1;
const linkIndex = ctx.exports.findIndex(e => e.outerIndex === nestedIndex &&
  ctx.resolve(e.classIndex)?.packagePath === '/Script/RigVMDeveloper.RigVMLink') + 1;
const generic = await executeOfflineTool('read_asset_properties', { ...args, export_index: linkIndex }, fileURLToPath(fixture));
t.assert(generic.properties.SourcePinPath === 'Upstream.Result' && generic.properties.TargetPinPath === 'Inner.A',
  'generic property reader decodes the same nested link from the selected export');

// A link and a node can have the same graph outer. Membership also requires the right class.
const incorrect = Buffer.from(bytes);
const c = new Cursor(incorrect);
c.seek(nested.serialOffset + nested.scriptSerializationStartOffset);
c.readUInt8();
for (;;) {
  const tag = readPropertyTag(c, ctx.names, ctx);
  if (tag.terminator) throw new Error('Fixture is missing Nodes');
  if (tag.name === 'Nodes') {
    if (c.readInt32() <= 0) throw new Error('Fixture has empty Nodes');
    incorrect.writeInt32LE(linkIndex, c.tell());
    break;
  }
  c.skip(tag.size);
}
const bad = inspectRawRigVM(parsePropertyReadBuffer(incorrect), args);
t.assert(!bad.complete && bad.issues.some(issue => issue.includes('unsupported node class /Script/RigVMDeveloper.RigVMLink')),
  'incorrect node member retains a precise partial-result diagnostic');
const unresolved = Buffer.from(bytes);
unresolved[ctx.exports[linkIndex - 1].serialOffset + 4] = 'X'.charCodeAt(0);
const dangling = inspectRawRigVM(parsePropertyReadBuffer(unresolved), args);
t.assert(!dangling.complete && dangling.issues.some(issue => issue.includes('unresolved link')), 'an unresolved endpoint is explicit');
// A node list that can't be read leaves the saved links with nothing to attach to.
const emptied = Buffer.from(incorrect);
emptied.writeInt32LE(0, c.tell() - 4);
const nodeless = inspectRawRigVM(parsePropertyReadBuffer(emptied), args);
t.assert(!nodeless.complete && nodeless.issues.some(issue => issue.includes('unresolved link')), 'a graph without readable nodes still reports its dangling links');
const full = inspectRawRigVM(ctx, args);
t.assert(full.truncated === undefined && full.graph_summaries === undefined, 'a rig within budget has no truncation fields');
const small = inspectRawRigVM(ctx, { ...args, max_pins: 2 });
const total = rows => rows.reduce((sum, row) => sum + row.nodes.length, 0);
t.assert(small.truncated === true && small.complete === false && total(small.graphs) < total(full.graphs),
  'an oversize rig returns a partial result marked truncated');
t.assert(small.graph_summaries.length === full.graphs.length && small.graph_summaries.every(row =>
  full.graphs.find(g => g.path === row.path).nodes.length === row.node_count
  && full.graphs.find(g => g.path === row.path).links.length === row.link_count),
'the partial result still counts every graph');
t.assert(!small.issues.some(issue => issue.includes('unresolved link')), 'a link to an omitted node is not called broken');
for (const graph of full.graphs) {
  const alone = inspectRawRigVM(ctx, { ...args, graph_path: graph.path });
  t.assert(alone.graphs.length === 1 && JSON.stringify(alone.graphs[0]) === JSON.stringify(graph),
    `graph_path reads ${graph.path} alone and in full`);
}
let missing;
try { inspectRawRigVM(ctx, { ...args, graph_path: 'Nope::' }); } catch (err) { missing = err; }
t.assert(missing?.code === 'RIGVM_GRAPH_NOT_FOUND' && missing.message.includes(full.graphs[0].path), 'an unknown graph_path names the real ones');
process.exitCode = t.summary() === 0 ? 0 : 1;
