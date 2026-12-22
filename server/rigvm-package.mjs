import { supportsSavedRigModel } from './native-export-decoders.mjs';
import { readExportProperties } from './uasset-parser.mjs';

const modelModule = '/Script/RigVMDeveloper.';
const graphClass = modelModule + 'RigVMGraph';
const libraryClass = modelModule + 'RigVMFunctionLibrary';
const pinClass = modelModule + 'RigVMPin';
const linkClass = modelModule + 'RigVMLink';
const directions = new Set(['Input', 'Output', 'IO', 'Visible', 'Hidden', 'Invalid']);
// A package import identifies its exact class, but usually lacks a usable
// superclass hierarchy. These native node classes are defined by RigVMDeveloper.
const nodeClasses = new Set([
  'RigVMNode', 'RigVMAggregateNode', 'RigVMCollapseNode', 'RigVMCommentNode',
  'RigVMDispatchNode', 'RigVMEnumNode', 'RigVMFunctionEntryNode', 'RigVMFunctionInterfaceNode',
  'RigVMFunctionReferenceNode', 'RigVMFunctionReturnNode', 'RigVMInvokeEntryNode',
  'RigVMLibraryNode', 'RigVMParameterNode', 'RigVMRerouteNode', 'RigVMTemplateNode',
  'RigVMUnitNode', 'RigVMVariableNode',
].map(name => modelModule + name));

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

// Response budgets. A rig past them is still inventoried graph by graph; only
// the node, pin and link detail stops.
const MAX_NODES = 1024, MAX_LINKS = 4096, MAX_TEXT_UNITS = 256 * 1024;
// Bounds the call stack, far above any nesting a person authors.
const MAX_GRAPH_DEPTH = 256;

/** Thrown inside one node's or link's read when it no longer fits; never leaves this file. */
class DetailBudgetReached extends Error {}

/**
 * Read a saved RigVM model. Within budget the result holds every graph in full.
 * Past it, `truncated` is set and `graph_summaries` lists every graph with its
 * saved and returned counts; pass a path from it as `graph_path` to read that graph alone.
 */
export function inspectRawRigVM(ctx, { asset_path: assetPath, max_pins: maxPins = 4096, graph_path: onlyGraph }) {
  if (!Number.isInteger(maxPins) || maxPins < 1 || maxPins > 4096) {
    fail('INVALID_ARGUMENT', 'max_pins must be an integer in [1,4096]');
  }
  if (!supportsSavedRigModel(ctx.summary)) {
    fail('UNSUPPORTED_RIGVM_LAYOUT', 'The package has no supported editor model version');
  }
  // A one-graph read reports that graph's issues only.
  let reporting = onlyGraph === undefined;
  const found = new Set(), issues = { add: issue => { if (reporting) found.add(issue); } };
  const graphs = [], visited = new Set(), fields = new Map();
  let nodeCount = 0, pinCount = 0, linkCount = 0, textUnits = 0, linkText = 0;
  const cls = entry => ctx.resolve(entry?.classIndex)?.packagePath;
  const entryAt = ref => ref?.packageIndex > 0 ? ctx.exports[ref.packageIndex - 1] : null;
  const summaries = [];
  let detailStopped = false;
  function text(value) {
    textUnits += value?.length ?? 0;
    if (textUnits > MAX_TEXT_UNITS) throw new DetailBudgetReached();
    return value;
  }
  /** Run one node's or link's read. If it doesn't fit, undo its use of the budget and stop adding detail. */
  function withinBudget(read) {
    if (detailStopped) return null;
    const used = [nodeCount, pinCount, linkCount, textUnits], reported = found.size;
    try {
      return read();
    } catch (error) {
      if (!(error instanceof DetailBudgetReached)) throw error;
      [nodeCount, pinCount, linkCount, textUnits] = used;
      for (const issue of [...found].slice(reported)) found.delete(issue);
      detailStopped = true;
      return null;
    }
  }
  function properties(entry, label) {
    if (!fields.has(entry)) {
      const result = readExportProperties(ctx.buf, entry, ctx.names, ctx);
      if (!result.terminated || result.truncated) issues.add(label + ': incomplete export payload');
      fields.set(entry, result.properties);
    }
    return fields.get(entry);
  }
  function refs(value, location) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) { issues.add(location + ': unreadable references'); return []; }
    return value;
  }
  function owned(ref, owner, type, label) {
    const entry = entryAt(ref);
    if (!entry || entry.outerIndex !== owner || (type && cls(entry) !== type)) {
      issues.add(label + ': unresolved or misowned export');
      return null;
    }
    return entry;
  }

  function pinsOf(nodeRef, node, nodeFields, graphPath) {
    const label = graphPath + '|' + node.objectName;
    const pins = [], pending = [], seen = new Set();
    function enqueue(list, owner, prefix) {
      for (const ref of refs(list, label + ': Pins')) {
        if (++pinCount > maxPins) throw new DetailBudgetReached();
        const pin = owned(ref, owner, pinClass, label);
        if (!pin) continue;
        const path = text(prefix + '.' + pin.objectName);
        if (seen.has(path)) { issues.add(label + ': duplicate pin ' + path); continue; }
        seen.add(path);
        pending.push({ ref, pin, path });
      }
    }
    enqueue(nodeFields.Pins, nodeRef.packageIndex, node.objectName);
    for (let i = 0; i < pending.length; i++) {
      const { ref, pin, path } = pending[i];
      const pinLabel = graphPath + '|' + path;
      const data = properties(pin, pinLabel);
      const type = typeof data.CPPType === 'string' ? data.CPPType : '';
      const direction = (typeof data.Direction === 'string' ? data.Direction.split('::').pop() : 'Invalid');
      if (!type || !directions.has(direction)) issues.add(pinLabel + ': unknown pin type or direction');
      enqueue(data.SubPins, ref.packageIndex, path);
      // Native getters can build aggregate defaults from subpins, reflected types and traits.
      // An on-disk literal for those cases can differ from the editor's evaluated default.
      const aggregate = data.SubPins?.length > 0 || type.startsWith('TArray<') || data.DefaultValueObject ||
        (data.CPPTypeObject && !['FName', 'FString'].includes(type));
      const literal = data.DefaultValue ?? '';
      if (aggregate || typeof literal !== 'string') issues.add(pinLabel + ': default needs type-specific interpretation');
      pins.push({ path, type: text(type), direction, default: aggregate || typeof literal !== 'string' ? null : text(literal) });
    }
    if (nodeFields.OrphanedPins !== undefined) issues.add(label + ': orphaned pins omitted');
    return pins;
  }

  /** Links get their own allowance: a node that didn't fit must not drop links between nodes that did. */
  function withinLinkBudget(pair) {
    const size = pair.SourcePinPath.length + pair.TargetPinPath.length;
    if (linkCount >= MAX_LINKS || linkText + size > MAX_TEXT_UNITS) { detailStopped = true; return null; }
    linkCount++;
    linkText += size;
    return { source: pair.SourcePinPath, target: pair.TargetPinPath };
  }

  function graph(ref, owner, parentPath, depth = 0) {
    reporting = onlyGraph === undefined || onlyGraph === parentPath;
    const entry = owned(ref, owner, null, parentPath ?? 'RigVMClient');
    if (!entry) return;
    const type = cls(entry);
    if (type !== graphClass && type !== libraryClass) { issues.add(entry.objectName + ': unsupported graph class'); return; }
    if (visited.has(ref.packageIndex)) { issues.add(entry.objectName + ': repeated graph membership'); return; }
    visited.add(ref.packageIndex);
    const path = parentPath ?? (type === libraryClass ? 'FunctionLibrary::' : entry.objectName + '::');
    const wanted = onlyGraph === undefined || onlyGraph === path;
    reporting = wanted;
    const data = properties(entry, path), nodes = [], links = [], nested = [], endpoints = new Set(), members = new Set();
    const nodeRefs = refs(data.Nodes, path + ': Nodes'), linkRefs = refs(data.Links, path + ': Links');
    if (wanted && withinBudget(() => text(path)) !== null) graphs.push({ path, nodes, links });
    const returnedNodes = new Set();
    for (const nodeRef of nodeRefs) {
      const node = owned(nodeRef, ref.packageIndex, null, path);
      if (!node) continue;
      const label = path + '|' + node.objectName;
      const nodeClass = cls(node);
      if (!nodeClasses.has(nodeClass)) { issues.add(label + ': unsupported node class ' + nodeClass); continue; }
      if (members.has(node.objectName)) { issues.add(label + ': repeated node membership'); continue; }
      members.add(node.objectName);
      const nodeFields = properties(node, label);
      const row = wanted ? withinBudget(() => {
        if (++nodeCount > MAX_NODES) throw new DetailBudgetReached();
        const pins = pinsOf(nodeRef, node, nodeFields, path);
        return { name: text(node.objectName), class: text(nodeClass), pins };
      }) : null;
      if (row) {
        for (const pin of row.pins) endpoints.add(pin.path);
        nodes.push(row);
        returnedNodes.add(node.objectName);
      }
      if (nodeFields.ContainedGraph) nested.push([nodeFields.ContainedGraph, nodeRef.packageIndex, label]);
    }
    // With no node returned, a link can only be judged when the budget isn't the reason.
    for (const linkRef of wanted && (returnedNodes.size > 0 || !detailStopped) ? linkRefs : []) {
      const link = owned(linkRef, ref.packageIndex, linkClass, path);
      if (!link) continue;
      const pair = properties(link, path + '|' + link.objectName);
      if (!endpoints.has(pair.SourcePinPath) || !endpoints.has(pair.TargetPinPath)) {
        // A link to a node the budget left out is omitted, not broken.
        const omitted = [pair.SourcePinPath, pair.TargetPinPath].some(pinPath => {
          const nodeName = String(pinPath).split('.')[0];
          return members.has(nodeName) && !returnedNodes.has(nodeName);
        });
        if (!omitted) issues.add(path + '|' + link.objectName + ': unresolved link');
        continue;
      }
      const row = withinLinkBudget(pair);
      if (row) links.push(row);
    }
    summaries.push({ path, node_count: nodeRefs.length, link_count: linkRefs.length,
      returned_nodes: nodes.length, returned_links: links.length });
    if (nested.length > 0 && depth >= MAX_GRAPH_DEPTH) {
      reporting = true;
      issues.add(path + ': graphs nested deeper than ' + MAX_GRAPH_DEPTH + ' levels are omitted');
      return;
    }
    for (const args of nested) graph(...args, depth + 1);
  }

  const leaf = assetPath.split('/').pop();
  const mainIndex = ctx.exports.findIndex(e => e.bIsAsset && e.outerIndex === 0 && e.objectName === leaf);
  if (mainIndex < 0) fail('NOT_RIGVM_ASSET', 'Expected a matching primary asset export');
  let owner = mainIndex + 1;
  let data = properties(ctx.exports[mainIndex], assetPath);
  if (!data.RigVMClient && data.EditorAsset) {
    const editorAsset = entryAt(data.EditorAsset);
    if (editorAsset) { owner = data.EditorAsset.packageIndex; data = properties(editorAsset, editorAsset.objectName); }
  }
  const client = data.RigVMClient;
  if (!client || !Array.isArray(client.Models)) fail('NOT_RIGVM_ASSET', 'The saved asset has no readable RigVM client model list');
  for (const ref of refs(client.Models, assetPath + ': Models')) graph(ref, owner);
  if (client.FunctionLibrary) graph(client.FunctionLibrary, owner);
  if (onlyGraph !== undefined && !summaries.some(row => row.path === onlyGraph)) {
    fail('RIGVM_GRAPH_NOT_FOUND', `No saved graph has the path ${onlyGraph}. Graph paths: ${summaries.map(row => row.path).join(', ')}`);
  }
  const result = { schema_version: 1, asset_path: assetPath, complete: !found.size && !detailStopped, issues: [...found], graphs };
  if (onlyGraph !== undefined) result.graph_path = onlyGraph;
  if (detailStopped) {
    Object.assign(result, { truncated: true, limits: { max_pins: maxPins, max_nodes: MAX_NODES, max_links: MAX_LINKS, max_text_units: MAX_TEXT_UNITS },
      hint: 'Read one graph at a time: pass a graph_summaries path as graph_path.' });
  }
  if (detailStopped || onlyGraph !== undefined) result.graph_summaries = summaries;
  return result;
}
