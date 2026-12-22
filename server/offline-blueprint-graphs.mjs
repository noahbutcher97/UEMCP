// offline-blueprint-graphs.mjs — which graphs a saved Blueprint holds, which
// nodes each one owns, and how a caller names one. Graph names repeat: every
// state-machine transition owns a graph called "Transition". The export index
// is the identity here; graph_path and graph_name are ways to reach it.

import {
  resolvePackageIndex,
  readExportProperties,
  parsePinBlock,
  pinBlockLayoutForPackage,
  propertyTagLayoutForPackage,
  isGraphNodeExportClass,
  graphExportPath,
} from './uasset-parser.mjs';

const MAX_LISTED_GRAPHS = 64;

// RigVMGraph is the runtime model behind a Control Rig graph, not an editor graph.
const isEditorGraphClass = cls => typeof cls === 'string' && cls.endsWith('Graph') && cls !== 'RigVMGraph';

const GRAPH_TYPE_BY_CLASS = {
  AnimationGraph: 'anim_graph',
  AnimationStateMachineGraph: 'state_machine',
  AnimationStateGraph: 'anim_state',
  AnimationTransitionGraph: 'transition_rule',
  AnimationCustomTransitionGraph: 'custom_transition',
  AnimationBlendStackGraph: 'blend_stack',
  ControlRigGraph: 'control_rig',
  RigVMEdGraph: 'control_rig',
};

/** Name-based fallback for a graph the Blueprint export doesn't list. */
function classifyGraphByName(name) {
  if (name === 'EventGraph' || name.startsWith('Ubergraph')) return 'ubergraph';
  if (name === 'UserConstructionScript' || name === 'ConstructionScript') return 'construction_script';
  if (name.endsWith('_DelegateSignature')) return 'delegate_signature';
  if (name.startsWith('Macro_') || name.endsWith('_Macro')) return 'macro';
  if (name === 'Timeline' || name.endsWith('_Timeline')) return 'timeline';
  return 'function';
}

const GRAPH_LIST_TYPES = {
  UbergraphPages: 'ubergraph',
  FunctionGraphs: 'function',
  MacroGraphs: 'macro',
  DelegateSignatureGraphs: 'delegate_signature',
};

/** Graph types the Blueprint export records in its own graph lists. */
function savedGraphTypes(ctx, blueprintExport) {
  const types = new Map();
  if (!blueprintExport) return types;
  let properties = {};
  try {
    ({ properties } = readExportProperties(ctx.buf, blueprintExport, ctx.names,
      { ...ctx, propertyFilter: new Set(Object.keys(GRAPH_LIST_TYPES)) }));
  } catch { /* the name-based types still apply */ }
  for (const [list, type] of Object.entries(GRAPH_LIST_TYPES)) {
    if (!Array.isArray(properties[list])) continue;
    for (const ref of properties[list]) if (ref?.packageIndex > 0) types.set(ref.packageIndex, type);
  }
  return types;
}

/**
 * Index every editor graph and bucket graph-node exports by owning graph.
 * Returns { graphs, ubpPackageIndex }. A record is `nested` when a node or
 * another graph owns it rather than the Blueprint.
 */
export function indexBlueprintGraphs(ctx) {
  const { exports, imports } = ctx;
  const classes = exports.map(e => resolvePackageIndex(e.classIndex, exports, imports, 'objectName'));
  const ubpIdx = classes.findIndex(cls => cls?.endsWith('Blueprint'));
  const ubpPackageIndex = ubpIdx >= 0 ? ubpIdx + 1 : null;
  const savedTypes = savedGraphTypes(ctx, exports[ubpIdx]);

  const byIndex = new Map();
  for (const [i, entry] of exports.entries()) {
    if (!isEditorGraphClass(classes[i])) continue;
    const nested = isEditorGraphClass(classes[entry.outerIndex - 1])
      || isGraphNodeExportClass(classes[entry.outerIndex - 1]);
    const name = entry.objectName;
    let graphType = GRAPH_TYPE_BY_CLASS[classes[i]];
    if (!graphType && classes[entry.outerIndex - 1] === 'K2Node_Composite') graphType = 'collapsed';
    if (!graphType) {
      const saved = savedTypes.get(i + 1);
      graphType = !saved || saved === 'function' ? classifyGraphByName(name) : saved;
      if (saved === 'function' && graphType !== 'construction_script') graphType = 'function';
    }
    byIndex.set(i + 1, {
      name, graph_type: graphType, export_index: i + 1, node_count: 0, comment_count: 0, nested,
      graph_path: graphExportPath(exports, i + 1),
      owner_index: nested ? entry.outerIndex : null,
      _nodes: [], _comments: [], _unsupported: new Map(),
    });
  }

  for (const [i, entry] of exports.entries()) {
    const rec = byIndex.get(entry.outerIndex);
    const className = classes[i];
    if (!rec || !className || isEditorGraphClass(className)) continue;
    const row = { export_index: i + 1, export: entry, className };
    if (className === 'EdGraphNode_Comment') {
      rec._comments.push(row);
      rec.comment_count += 1;
    } else if (isGraphNodeExportClass(className)) {
      rec._nodes.push(row);
      rec.node_count += 1;
    } else {
      rec._unsupported.set(className, (rec._unsupported.get(className) ?? 0) + 1);
    }
  }
  return { graphs: [...byIndex.values()], ubpPackageIndex };
}

/** Node classes in a graph that have no offline decoder, as [{node_class, count}]. */
export function unsupportedNodes(graph) {
  return [...graph._unsupported].map(([node_class, count]) => ({ node_class, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Find a graph by graph_path, export index or name. A name shared by several
 * graphs resolves only when exactly one of them belongs to the Blueprint itself.
 */
export function selectGraph(graphs, ref) {
  const wanted = String(ref);
  const exact = graphs.find(g => g.graph_path === wanted || String(g.export_index) === wanted);
  if (exact) return { graph: exact };
  const named = graphs.filter(g => g.name === wanted);
  const top = named.filter(g => !g.nested);
  if (top.length === 1) return { graph: top[0] };
  if (named.length === 1) return { graph: named[0] };
  return { candidates: named };
}

function readNode(ctx, index) {
  const entry = ctx.exports[index - 1];
  const layout = { ...ctx, ...propertyTagLayoutForPackage(ctx.summary), ...pinBlockLayoutForPackage(ctx.summary) };
  try {
    return { ...readExportProperties(ctx.buf, entry, ctx.names, ctx),
      pins: parsePinBlock(ctx.buf, entry, ctx.names, layout).pins };
  } catch {
    return { properties: {}, pins: [] };
  }
}

function stateLabel(ctx, index) {
  if (!ctx.exports[index - 1]) return null;
  const { properties } = readNode(ctx, index);
  return properties.StateAliasName || properties.BoundGraph?.objectName || ctx.exports[index - 1].objectName;
}

/**
 * Identify a nested graph by its owner: the node, and for a transition the
 * states it connects, read from the transition node's saved links.
 */
export function describeNestedGraph(ctx, graph) {
  const row = { graph_name: graph.name, graph_path: graph.graph_path, graph_type: graph.graph_type,
    export_index: graph.export_index, node_count: graph.node_count };
  const owner = ctx.exports[graph.owner_index - 1];
  if (!owner) return row;
  row.owner_node = { node_id: graph.owner_index, node_name: owner.objectName,
    class_name: resolvePackageIndex(owner.classIndex, ctx.exports, ctx.imports, 'objectName') };
  if (row.owner_node.class_name === 'AnimStateTransitionNode') {
    const { pins } = readNode(ctx, graph.owner_index);
    const linked = direction => pins.find(p => p.direction === direction)?.linked_to_raw[0]?.owning_node_package_index;
    const from = linked('EGPD_Input');
    const to = linked('EGPD_Output');
    if (from && to) row.transition = { from_state: stateLabel(ctx, from), to_state: stateLabel(ctx, to) };
  }
  return row;
}

/** Candidate rows for a name several nested graphs share, bounded. */
export function ambiguousGraphDetails(ctx, candidates) {
  return {
    candidate_count: candidates.length,
    candidates: candidates.slice(0, MAX_LISTED_GRAPHS).map(g => describeNestedGraph(ctx, g)),
    message: 'Several graphs share this name. Repeat the call with graph_name set to one candidate\'s graph_path or export_index.',
  };
}

/** What a caller can ask for instead when a graph lookup finds nothing. */
export function availableGraphs(graphs) {
  const nested = graphs.filter(g => g.nested).length;
  return {
    available_graphs: graphs.filter(g => !g.nested).map(g => g.name),
    ...(nested ? { nested_graph_count: nested, nested_graphs_hint: 'bp_list_graphs with include_nested=true lists state, transition, collapsed and other nested graphs.' } : {}),
  };
}

/** The selected graph, or a thrown error that names the choices. */
export function requireGraph(ctx, graphs, ref) {
  const { graph, candidates } = selectGraph(graphs, ref);
  if (graph) return graph;
  if (candidates.length) {
    const listed = candidates.slice(0, MAX_LISTED_GRAPHS).map(g => {
      const { transition } = describeNestedGraph(ctx, g);
      return `${g.graph_path} (export index ${g.export_index}${transition ? `, ${transition.from_state} to ${transition.to_state}` : ''})`;
    });
    throw new Error(`Ambiguous graph name "${ref}": ${candidates.length} graphs share it. Pass one graph_path or export index as graph_name: ${listed.join(', ')}`);
  }
  const { available_graphs: names, nested_graphs_hint: hint } = availableGraphs(graphs);
  throw new Error(`Graph not found: ${ref}. Available: ${names.join(', ')}${hint ? `. ${hint}` : ''}`);
}
