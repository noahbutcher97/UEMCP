// Tests for Phase 2 TCP tools — blueprints-write only (widgets moved to
// test-m3-widgets.mjs when the widgets layer flipped to TCP:55558 per D23).
//
// (M3 actors  moved to test-m3-actors.mjs  when the actors  layer flipped.)
// (M3 widgets moved to test-m3-widgets.mjs when the widgets layer flipped.)
//
// Exercises:
//   1. Name translation via wire_type (tools.yaml → C++ type string)
//   2. Error normalization (all 3 formats: Bridge, CommonUtils, UMG ad-hoc)
//   3. Read-op caching vs write-op skip-cache
//   4. Tool registration completeness (blueprints-write)
//   5. Port routing (blueprints-write → tcp-55558 post M3-bpw, D97)
//
// Run: cd /d D:\DevTools\UEMCP\server && node test-tcp-tools.mjs

import { ConnectionManager } from './connection-manager.mjs';
import {
  FakeTcpResponder,
  ErrorTcpResponder,
  TestRunner,
  createAnimGraphTopologyFixture,
  createTestConfig,
} from './test-helpers.mjs';
import { validateAnimGraphPinTopology } from './anim-graph-topology-validation.mjs';
import {
  initBlueprintsWriteTools,
  executeBlueprintsWriteTool, getBlueprintsWriteToolDefs, BLUEPRINTS_WRITE_SCHEMAS,
} from './blueprints-write-tcp-tools.mjs';

// ── Initialize wire_type maps from fake YAML structure ──────────
// Must be called before any execute*Tool() that relies on wire_type translation.
// Actors moved to test-m3-actors.mjs when the layer flipped to TCP:55558 (M3, D23).
const fakeToolsYaml = {
  toolsets: {
    'blueprints-write': {
      tools: {
        create_blueprint: {},
        add_component: { wire_type: 'add_component_to_blueprint' },
        set_component_property: {}, compile_blueprint: {}, compile_and_save_blueprint: {}, set_blueprint_property: {},
        set_static_mesh_props: { wire_type: 'set_static_mesh_properties' },
        set_physics_props: { wire_type: 'set_physics_properties' },
        set_pawn_props: { wire_type: 'set_pawn_properties' },
        add_event_node: { wire_type: 'add_blueprint_event_node' },
        add_function_node: { wire_type: 'add_blueprint_function_node' },
        add_variable: { wire_type: 'add_blueprint_variable' },
        add_function_graph: { wire_type: 'add_blueprint_function_graph' },
        add_variable_get: { wire_type: 'add_blueprint_variable_get_node' },
        add_variable_set: { wire_type: 'add_blueprint_variable_set_node' },
        set_variable_default: { wire_type: 'set_blueprint_variable_default' },
        add_timer: { wire_type: 'add_blueprint_timer' },
        add_control_node: { wire_type: 'add_blueprint_control_node' },
        add_math_node: { wire_type: 'add_blueprint_math_node' },
        add_self_reference: { wire_type: 'add_blueprint_self_reference' },
        add_component_reference: { wire_type: 'add_blueprint_get_self_component_reference' },
        connect_nodes: { wire_type: 'connect_blueprint_nodes' },
        show_pin_links: { wire_type: 'show_blueprint_pin_links' },
        disconnect_pin: { wire_type: 'disconnect_blueprint_pin' },
        delete_nodes: { wire_type: 'delete_blueprint_nodes' },
        find_nodes: { wire_type: 'find_blueprint_nodes' },
      }
    },
    // widgets toolset moved to widgets-tcp-tools.mjs (M3, D23) — see test-m3-widgets.mjs.
  }
};
initBlueprintsWriteTools(fakeToolsYaml);

const t = new TestRunner('Phase 2 — TCP Tools (blueprints-write)');

// ═══════════════════════════════════════════════════════════════
// Group 12: Blueprints-write — tool definitions
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 12: Blueprints-write Tool Definitions ──');

{
  const defs = getBlueprintsWriteToolDefs();
  const expectedBpTools = [
    'create_blueprint', 'add_component', 'set_component_property',
    'compile_blueprint', 'compile_and_save_blueprint', 'set_blueprint_property', 'set_static_mesh_props',
    'set_physics_props', 'set_pawn_props', 'add_event_node',
    'add_function_node', 'add_variable', 'add_function_graph',
    'add_variable_get', 'add_variable_set', 'set_variable_default', 'add_variable_assignment',
    'add_timer', 'add_control_node', 'add_math_node', 'add_self_reference',
    'add_anim_state_machine', 'add_anim_state', 'add_anim_transition',
    'add_component_reference', 'place_graph_action', 'place_anim_graph_node', 'insert_anim_slot', 'edit_anim_cached_pose', 'connect_nodes', 'show_pin_links', 'disconnect_pin', 'delete_nodes', 'find_nodes',
    'add_cast_node', 'add_parent_function_call', 'override_parent_member',
  ];

  t.assert(Object.keys(defs).length === expectedBpTools.length,
    `${expectedBpTools.length} blueprints-write tools defined`);

  for (const name of expectedBpTools) {
    t.assert(defs[name] !== undefined, `BP tool "${name}" is defined`);
    t.assert(typeof defs[name].description === 'string' && defs[name].description.length > 0,
      `BP tool "${name}" has a non-empty description`);
    t.assert(typeof defs[name].schema === 'object', `BP tool "${name}" has a schema object`);
    t.assert(typeof defs[name].isReadOp === 'boolean', `BP tool "${name}" has isReadOp flag`);
  }

  // Read/write classification — find_nodes and show_pin_links are read ops
  t.assert(defs.find_nodes.isReadOp === true, 'find_nodes is a read op');
  t.assert(defs.show_pin_links.isReadOp === true, 'show_pin_links is a read op');
  t.assert(defs.create_blueprint.isReadOp === false, 'create_blueprint is a write op');
  t.assert(defs.add_component.isReadOp === false, 'add_component is a write op');
  t.assert(defs.compile_blueprint.isReadOp === false, 'compile_blueprint is a write op');
  t.assert(defs.compile_and_save_blueprint.isReadOp === false, 'compile_and_save_blueprint is a write op');
  t.assert(defs.connect_nodes.isReadOp === false, 'connect_nodes is a write op');
  t.assert(defs.show_pin_links.schema.target_node_id !== undefined, 'show_pin_links exposes target_node_id filter');
  t.assert(defs.add_variable.isReadOp === false, 'add_variable is a write op');
  t.assert(defs.set_variable_default.isReadOp === false, 'set_variable_default is a write op');
  t.assert(defs.add_timer.isReadOp === false, 'add_timer is a write op');
  t.assert(defs.disconnect_pin.isReadOp === false, 'disconnect_pin is a write op');
  t.assert(defs.delete_nodes.isReadOp === false, 'delete_nodes is a write op');
}

// ═══════════════════════════════════════════════════════════════
// Group 13: Blueprints-write — name translation
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 13: Blueprints-write Name Translation ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });

  const wireNames = {
    'add_component_to_blueprint': { status: 'success', result: { success: true } },
    'set_static_mesh_properties': { status: 'success', result: { success: true } },
    'set_physics_properties': { status: 'success', result: { success: true } },
    'set_pawn_properties': { status: 'success', result: { success: true } },
    'add_blueprint_event_node': { status: 'success', result: { node_id: 'abc-123' } },
    'add_blueprint_function_node': { status: 'success', result: { node_id: 'def-456' } },
    'add_blueprint_variable': { status: 'success', result: { success: true } },
    'add_blueprint_function_graph': { status: 'success', result: { node_id: 'entry-001', graph_name: 'MoveStep', pins: [] } },
    'add_blueprint_variable_get_node': { status: 'success', result: { node_id: 'get-001', graph_name: 'MoveStep', pins: [] } },
    'add_blueprint_variable_set_node': { status: 'success', result: { node_id: 'set-001', graph_name: 'MoveStep', pins: [] } },
    'set_blueprint_variable_default': { status: 'success', result: { variable_name: 'Speed', default_value: 350, dirty: true, requires_compile: true } },
    'add_blueprint_variable_assignment': { status: 'success', result: { node_id: 'assign-001', graph_name: 'MoveStep', pins: [] } },
    'add_blueprint_timer': { status: 'success', result: { timer_node_id: 'timer-001', callback_function: 'MoveStep', links: [] } },
    'add_blueprint_control_node': { status: 'success', result: { node_id: 'branch-001', graph_name: 'MoveStep', pins: [] } },
    'add_blueprint_math_node': { status: 'success', result: { node_id: 'math-001', graph_name: 'MoveStep', pins: [] } },
    'add_blueprint_self_reference': { status: 'success', result: { node_id: 'ghi-789' } },
    'add_blueprint_get_self_component_reference': { status: 'success', result: { node_id: 'jkl-012' } },
    'connect_blueprint_nodes': { status: 'success', result: { success: true } },
    'show_blueprint_pin_links': { status: 'success', result: { link_count: 1, links: [] } },
    'disconnect_blueprint_pin': { status: 'success', result: { node_id: 'a', pin: 'then', links_broken: 1 } },
    'delete_blueprint_nodes': { status: 'success', result: { deleted_count: 1, deleted: [{ node_id: 'a' }], skipped: [], not_found: [] } },
    'find_blueprint_nodes': { status: 'success', result: { nodes: [] } },
    'create_blueprint': { status: 'success', result: { path: '/Game/Blueprints/MyBP' } },
    'set_component_property': { status: 'success', result: { success: true } },
    'compile_blueprint': { status: 'success', result: { success: true } },
    'compile_and_save_blueprint': { status: 'success', result: { compiled_ok: true, saved: true, compile: { compiled_ok: true }, save: { saved: true } } },
    'set_blueprint_property': { status: 'success', result: { success: true } },
  };

  for (const [name, resp] of Object.entries(wireNames)) {
    fake.on(name, resp);
  }

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await executeBlueprintsWriteTool('add_component', { blueprint_name: 'BP', component_type: 'StaticMesh', component_name: 'Mesh' }, cm);
  t.assert(fake.lastCall('add_component_to_blueprint') !== undefined, 'add_component -> add_component_to_blueprint');

  await executeBlueprintsWriteTool('set_static_mesh_props', { blueprint_name: 'BP', component_name: 'Mesh' }, cm);
  t.assert(fake.lastCall('set_static_mesh_properties') !== undefined, 'set_static_mesh_props -> set_static_mesh_properties');

  await executeBlueprintsWriteTool('set_physics_props', { blueprint_name: 'BP', component_name: 'Mesh' }, cm);
  t.assert(fake.lastCall('set_physics_properties') !== undefined, 'set_physics_props -> set_physics_properties');

  await executeBlueprintsWriteTool('set_pawn_props', { blueprint_name: 'BP' }, cm);
  t.assert(fake.lastCall('set_pawn_properties') !== undefined, 'set_pawn_props -> set_pawn_properties');

  await executeBlueprintsWriteTool('add_event_node', { blueprint_name: 'BP', event_name: 'ReceiveBeginPlay' }, cm);
  t.assert(fake.lastCall('add_blueprint_event_node') !== undefined, 'add_event_node -> add_blueprint_event_node');

  await executeBlueprintsWriteTool('add_function_node', { blueprint_name: 'BP', function_name: 'PrintString' }, cm);
  t.assert(fake.lastCall('add_blueprint_function_node') !== undefined, 'add_function_node -> add_blueprint_function_node');

  await executeBlueprintsWriteTool('add_variable', { blueprint_name: 'BP', variable_name: 'Speed', variable_type: 'Float' }, cm);
  t.assert(fake.lastCall('add_blueprint_variable') !== undefined, 'add_variable -> add_blueprint_variable');

  await executeBlueprintsWriteTool('add_function_graph', { blueprint_name: 'BP', function_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_function_graph') !== undefined, 'add_function_graph -> add_blueprint_function_graph');

  await executeBlueprintsWriteTool('add_variable_get', { blueprint_name: 'BP', variable_name: 'Direction', graph_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_variable_get_node') !== undefined, 'add_variable_get -> add_blueprint_variable_get_node');

  await executeBlueprintsWriteTool('add_variable_set', { blueprint_name: 'BP', variable_name: 'Direction', graph_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_variable_set_node') !== undefined, 'add_variable_set -> add_blueprint_variable_set_node');

  await executeBlueprintsWriteTool('set_variable_default', { blueprint_name: 'BP', variable_name: 'Speed', value: 350 }, cm);
  t.assert(fake.lastCall('set_blueprint_variable_default') !== undefined, 'set_variable_default -> set_blueprint_variable_default');

  await executeBlueprintsWriteTool('add_variable_assignment', { blueprint_name: 'BP', target_variable: 'Direction', assignment: { kind: 'literal', value: 1 }, graph_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_variable_assignment') !== undefined, 'add_variable_assignment -> add_blueprint_variable_assignment');

  await executeBlueprintsWriteTool('add_timer', { blueprint_name: 'BP', callback_function: 'MoveStep', interval: 0.05 }, cm);
  t.assert(fake.lastCall('add_blueprint_timer') !== undefined, 'add_timer -> add_blueprint_timer');

  await executeBlueprintsWriteTool('add_control_node', { blueprint_name: 'BP', node_kind: 'Branch', graph_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_control_node') !== undefined, 'add_control_node -> add_blueprint_control_node');

  await executeBlueprintsWriteTool('add_math_node', { blueprint_name: 'BP', operation: 'Add', value_type: 'Vector', graph_name: 'MoveStep' }, cm);
  t.assert(fake.lastCall('add_blueprint_math_node') !== undefined, 'add_math_node -> add_blueprint_math_node');

  await executeBlueprintsWriteTool('add_self_reference', { blueprint_name: 'BP' }, cm);
  t.assert(fake.lastCall('add_blueprint_self_reference') !== undefined, 'add_self_reference -> add_blueprint_self_reference');

  await executeBlueprintsWriteTool('add_component_reference', { blueprint_name: 'BP', component_name: 'Mesh' }, cm);
  t.assert(fake.lastCall('add_blueprint_get_self_component_reference') !== undefined, 'add_component_reference -> add_blueprint_get_self_component_reference');

  await executeBlueprintsWriteTool('connect_nodes', { blueprint_name: 'BP', source_node_id: 'a', target_node_id: 'b', source_pin: 'then', target_pin: 'execute' }, cm);
  t.assert(fake.lastCall('connect_blueprint_nodes') !== undefined, 'connect_nodes -> connect_blueprint_nodes');

  await executeBlueprintsWriteTool('show_pin_links', { blueprint_name: 'BP', node_id: 'a', pin: 'then', direction: 'output' }, cm);
  t.assert(fake.lastCall('show_blueprint_pin_links') !== undefined, 'show_pin_links -> show_blueprint_pin_links');

  await executeBlueprintsWriteTool('disconnect_pin', { blueprint_name: 'BP', node_id: 'a', pin: 'then', direction: 'output' }, cm);
  t.assert(fake.lastCall('disconnect_blueprint_pin') !== undefined, 'disconnect_pin -> disconnect_blueprint_pin');

  await executeBlueprintsWriteTool('delete_nodes', { blueprint_name: 'BP', node_ids: ['a'] }, cm);
  t.assert(fake.lastCall('delete_blueprint_nodes') !== undefined, 'delete_nodes -> delete_blueprint_nodes');

  await executeBlueprintsWriteTool('find_nodes', { blueprint_name: 'BP', node_type: 'Event' }, cm);
  t.assert(fake.lastCall('find_blueprint_nodes') !== undefined, 'find_nodes -> find_blueprint_nodes');

  await executeBlueprintsWriteTool('create_blueprint', { name: 'MyBP' }, cm);
  t.assert(fake.lastCall('create_blueprint') !== undefined, 'create_blueprint is identity-mapped');

  await executeBlueprintsWriteTool('set_component_property', { blueprint_name: 'BP', component_name: 'Mesh', property_name: 'Mobility', property_value: 'Movable' }, cm);
  t.assert(fake.lastCall('set_component_property') !== undefined, 'set_component_property is identity-mapped');

  await executeBlueprintsWriteTool('compile_blueprint', { blueprint_name: 'BP' }, cm);
  t.assert(fake.lastCall('compile_blueprint') !== undefined, 'compile_blueprint is identity-mapped');

  await executeBlueprintsWriteTool('compile_and_save_blueprint', { blueprint_name: 'BP' }, cm);
  t.assert(fake.lastCall('compile_and_save_blueprint') !== undefined, 'compile_and_save_blueprint is identity-mapped');

  await executeBlueprintsWriteTool('set_blueprint_property', { blueprint_name: 'BP', property_name: 'bCanBeDamaged', property_value: false }, cm);
  t.assert(fake.lastCall('set_blueprint_property') !== undefined, 'set_blueprint_property is identity-mapped');
}

// ═══════════════════════════════════════════════════════════════
// Group 14: Blueprints-write — param pass-through
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 14: Blueprints-write Param Pass-through ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('add_component_to_blueprint', { status: 'success', result: { success: true } });
  fake.on('add_blueprint_function_node', { status: 'success', result: { node_id: 'n1' } });
  fake.on('add_blueprint_variable_get_node', { status: 'success', result: { node_id: 'n2', graph_name: 'MoveStep', pins: [] } });
  fake.on('add_blueprint_variable_set_node', { status: 'success', result: { node_id: 'n3', graph_name: 'MoveStep', pins: [] } });
  fake.on('set_blueprint_variable_default', { status: 'success', result: { variable_name: 'Speed' } });
  fake.on('add_blueprint_timer', { status: 'success', result: { timer_node_id: 'timer-001', links: [] } });
  fake.on('add_blueprint_math_node', { status: 'success', result: { node_id: 'n4', graph_name: 'MoveStep', pins: [] } });
  fake.on('connect_blueprint_nodes', { status: 'success', result: { success: true } });
  fake.on('show_blueprint_pin_links', { status: 'success', result: { link_count: 1, links: [] } });
  fake.on('disconnect_blueprint_pin', { status: 'success', result: { links_broken: 1 } });
  fake.on('delete_blueprint_nodes', { status: 'success', result: { deleted_count: 2 } });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await executeBlueprintsWriteTool('add_component', {
    blueprint_name: 'BP_Car', component_type: 'StaticMeshComponent',
    component_name: 'Body', location: [0, 0, 50], scale: [2, 2, 2],
  }, cm);
  const addCompCall = fake.lastCall('add_component_to_blueprint');
  t.assert(addCompCall.params.blueprint_name === 'BP_Car', 'add_component: blueprint_name passed');
  t.assert(addCompCall.params.component_type === 'StaticMeshComponent', 'add_component: component_type passed');
  t.assert(addCompCall.params.component_name === 'Body', 'add_component: component_name passed');
  t.assert(JSON.stringify(addCompCall.params.location) === '[0,0,50]', 'add_component: location vector passed');
  t.assert(JSON.stringify(addCompCall.params.scale) === '[2,2,2]', 'add_component: scale vector passed');

  await executeBlueprintsWriteTool('add_function_node', {
    blueprint_name: 'BP_Test', function_name: 'PrintString',
    target: 'KismetSystemLibrary', graph_name: 'MoveStep', params: { InString: 'Hello' },
  }, cm);
  const fnCall = fake.lastCall('add_blueprint_function_node');
  t.assert(fnCall.params.target === 'KismetSystemLibrary', 'add_function_node: target passed');
  t.assert(fnCall.params.graph_name === 'MoveStep', 'add_function_node: graph_name passed');
  t.assert(fnCall.params.params.InString === 'Hello', 'add_function_node: nested params object passed');

  await executeBlueprintsWriteTool('add_variable_get', {
    blueprint_name: 'BP_Test', variable_name: 'Direction', graph_name: 'MoveStep',
  }, cm);
  t.assert(fake.lastCall('add_blueprint_variable_get_node').params.graph_name === 'MoveStep',
    'add_variable_get: graph_name passed');

  await executeBlueprintsWriteTool('add_variable_set', {
    blueprint_name: 'BP_Test', variable_name: 'Direction', graph_name: 'MoveStep', params: { Direction: -1 },
  }, cm);
  const setCall = fake.lastCall('add_blueprint_variable_set_node');
  t.assert(setCall.params.graph_name === 'MoveStep', 'add_variable_set: graph_name passed');
  t.assert(setCall.params.params.Direction === -1, 'add_variable_set: pin default params passed');

  await executeBlueprintsWriteTool('set_variable_default', {
    blueprint_name: 'BP_Test', variable_name: 'Speed', value: 350, compile: true,
  }, cm);
  const defaultCall = fake.lastCall('set_blueprint_variable_default');
  t.assert(defaultCall.params.value === 350, 'set_variable_default: value passed');
  t.assert(defaultCall.params.compile === true, 'set_variable_default: compile flag passed');

  await executeBlueprintsWriteTool('add_timer', {
    blueprint_name: 'BP_Test', callback_function: 'MoveStep', interval: 0.05,
  }, cm);
  const timerCall = fake.lastCall('add_blueprint_timer');
  t.assert(timerCall.params.looping === true, 'add_timer: looping default passed');
  t.assert(timerCall.params.create_callback_graph === true, 'add_timer: create_callback_graph default passed');
  t.assert(timerCall.params.insert_on_begin_play === true, 'add_timer: insert_on_begin_play default passed');
  t.assert(timerCall.params.compile === false, 'add_timer: compile default passed');

  await executeBlueprintsWriteTool('add_math_node', {
    blueprint_name: 'BP_Test', operation: 'ScaleVector', value_type: 'Vector', graph_name: 'MoveStep',
    params: { B: 2 },
  }, cm);
  let mathCall = fake.lastCall('add_blueprint_math_node');
  t.assert(mathCall.params.operation === 'ScaleVector', 'add_math_node: operation passed');
  t.assert(mathCall.params.params.B === 2, 'add_math_node: pin default params passed');

  await executeBlueprintsWriteTool('add_math_node', {
    blueprint_name: 'BP_Test', operation: 'Distance', value_type: 'Vector', graph_name: 'MoveStep',
  }, cm);
  mathCall = fake.lastCall('add_blueprint_math_node');
  t.assert(mathCall.params.operation === 'Distance', 'add_math_node: Distance operation passed');
  t.assert(mathCall.params.value_type === 'Vector', 'add_math_node: Distance uses vector value_type');

  await executeBlueprintsWriteTool('connect_nodes', {
    blueprint_name: 'BP_Test', source_node_id: 'guid-1', target_node_id: 'guid-2',
    source_pin: 'then', target_pin: 'execute', graph_name: 'MoveStep',
  }, cm);
  const connCall = fake.lastCall('connect_blueprint_nodes');
  t.assert(connCall.params.source_node_id === 'guid-1', 'connect_nodes: source_node_id passed');
  t.assert(connCall.params.target_pin === 'execute', 'connect_nodes: target_pin passed');
  t.assert(connCall.params.graph_name === 'MoveStep', 'connect_nodes: graph_name passed');

  await executeBlueprintsWriteTool('show_pin_links', {
    blueprint_name: 'BP_Test', node_id: 'guid-1', pin: 'then', direction: 'output',
    target_node_id: 'guid-2', target_pin: 'execute', graph_name: 'MoveStep',
  }, cm);
  const showLinksCall = fake.lastCall('show_blueprint_pin_links');
  t.assert(showLinksCall.params.node_id === 'guid-1', 'show_pin_links: node_id passed');
  t.assert(showLinksCall.params.target_pin === 'execute', 'show_pin_links: target_pin filter passed');
  t.assert(showLinksCall.params.graph_name === 'MoveStep', 'show_pin_links: graph_name passed');
  await executeBlueprintsWriteTool('show_pin_links', {
    blueprint_name: 'BP_Test', graph_name: 'MoveStep', node_name: 'K2Node_CallFunction_0',
  }, cm);
  const listedNode = fake.lastCall('show_blueprint_pin_links').params;
  t.assert(listedNode.node_name === 'K2Node_CallFunction_0' && listedNode.graph_name === 'MoveStep'
    && listedNode.pin === undefined && listedNode.node_id === undefined,
  'show_pin_links: exact graph/object lookup lists pins without inventing a pin or GUID');

  await executeBlueprintsWriteTool('disconnect_pin', {
    blueprint_name: 'BP_Test', node_id: 'guid-1', pin: 'then', direction: 'output',
    target_node_id: 'guid-2', target_pin: 'execute', graph_name: 'MoveStep',
  }, cm);
  const disconnectCall = fake.lastCall('disconnect_blueprint_pin');
  t.assert(disconnectCall.params.node_id === 'guid-1', 'disconnect_pin: node_id passed');
  t.assert(disconnectCall.params.direction === 'output', 'disconnect_pin: direction passed');
  t.assert(disconnectCall.params.target_node_id === 'guid-2', 'disconnect_pin: target_node_id passed');
  t.assert(disconnectCall.params.dry_run === false, 'disconnect_pin: dry_run default passed');
  t.assert(disconnectCall.params.compile === false, 'disconnect_pin: compile default passed');

  await executeBlueprintsWriteTool('delete_nodes', {
    blueprint_name: 'BP_Test', node_ids: ['guid-1', 'guid-2'], graph_name: 'MoveStep',
  }, cm);
  const deleteCall = fake.lastCall('delete_blueprint_nodes');
  t.assert(JSON.stringify(deleteCall.params.node_ids) === '["guid-1","guid-2"]', 'delete_nodes: node_ids passed');
  t.assert(deleteCall.params.force === false, 'delete_nodes: force default passed');
  t.assert(deleteCall.params.dry_run === false, 'delete_nodes: dry_run default passed');
  t.assert(deleteCall.params.compile === false, 'delete_nodes: compile default passed');
}

// ═══════════════════════════════════════════════════════════════
// Group 15: Blueprints-write — caching (find_nodes = read, others = write)
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 15: Blueprints-write Caching ──');

{
  let callCount = 0;
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('find_blueprint_nodes', () => { callCount++; return { status: 'success', result: { nodes: [] } }; });
  fake.on('show_blueprint_pin_links', () => { callCount++; return { status: 'success', result: { link_count: 0, links: [] } }; });
  fake.on('create_blueprint', () => { callCount++; return { status: 'success', result: { path: '/Game/Blueprints/BP' } }; });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  callCount = 0;
  await executeBlueprintsWriteTool('find_nodes', { blueprint_name: 'BP', node_type: 'Event' }, cm);
  await executeBlueprintsWriteTool('find_nodes', { blueprint_name: 'BP', node_type: 'Event' }, cm);
  t.assert(callCount === 1, 'find_nodes (read op) is cached — second call skips TCP');

  callCount = 0;
  await executeBlueprintsWriteTool('show_pin_links', { blueprint_name: 'BP', node_id: 'A', pin: 'Then' }, cm);
  await executeBlueprintsWriteTool('show_pin_links', { blueprint_name: 'BP', node_id: 'A', pin: 'Then' }, cm);
  t.assert(callCount === 2, 'show_pin_links returns fresh pin identities after external edits');

  callCount = 0;
  await executeBlueprintsWriteTool('create_blueprint', { name: 'BP1' }, cm);
  await executeBlueprintsWriteTool('create_blueprint', { name: 'BP1' }, cm);
  t.assert(callCount === 2, 'create_blueprint (write op) skips cache — both calls hit TCP');
}

// ═══════════════════════════════════════════════════════════════
// Group 16: Blueprints-write — port routing
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 16: Blueprints-write Port Routing ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('add_component_to_blueprint', { status: 'success', result: { success: true } });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await executeBlueprintsWriteTool('add_component', { blueprint_name: 'BP', component_type: 'SM', component_name: 'M' }, cm);
  const call = fake.lastCall('add_component_to_blueprint');
  t.assert(call.port === 55558, 'Blueprints-write tools route to port 55558 (post M3-bpw, D97)');
}

// Groups 17-20 (Widgets) moved to test-m3-widgets.mjs when the widgets layer
// flipped to TCP:55558 per D23 oracle retirement.

// ═══════════════════════════════════════════════════════════════
// Group 21: initBlueprintsWriteTools — wire_type map building
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 21: initBlueprintsWriteTools Wire Map Building ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('add_component', { status: 'success', result: { success: true } });

  initBlueprintsWriteTools({ toolsets: {} });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await executeBlueprintsWriteTool('add_component', { blueprint_name: 'BP', component_type: 'SM', component_name: 'M' }, cm);
  t.assert(fake.lastCall('add_component') !== undefined,
    'With empty wire map, tool name is used as-is (identity fallback)');

  initBlueprintsWriteTools(fakeToolsYaml);
}

// ═══════════════════════════════════════════════════════════════
// Group 22: P0-1 expanded — additional wire-error shapes
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 22: P0-1 Expanded Error Coverage ──');

{
  // Format 1 using "message" (not "error") field — direct cm.send so this stays
  // a ConnectionManager-level test independent of any specific tool wrapper.
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('some_cmd', { status: 'error', message: 'Level not loaded' });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await t.assertRejects(
    () => cm.send('tcp-55558', 'some_cmd', {}, { skipCache: true }),
    'Level not loaded',
    'Format 1 (status:error) with message field throws correctly'
  );
}

{
  // Raw ad-hoc single-key escape — {error:"msg"} with no envelope flags
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('some_umg_command', { error: 'Raw ad-hoc escape' });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await t.assertRejects(
    () => cm.send('tcp-55558', 'some_umg_command', {}, { skipCache: true }),
    'Raw ad-hoc escape',
    'Raw single-key {error} (no envelope) detected as wire error'
  );
}

{
  // Sibling error on success envelope — {status:"success", error:"msg"}
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('some_cmd', { status: 'success', error: 'Sibling-error leak' });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  await t.assertRejects(
    () => cm.send('tcp-55558', 'some_cmd', {}, { skipCache: true }),
    'Sibling-error leak',
    'Success envelope with sibling error field detected as wire error'
  );
}

{
  // False-positive guard: {result:{error:"msg", ...more fields}} is NOT an error
  // (only single-key {error:"..."} inside result triggers ad-hoc detection)
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('some_cmd', {
    status: 'success',
    result: { error: 'validation note', widget: 'OK', ok: true }
  });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  const r = await cm.send('tcp-55558', 'some_cmd', {}, { skipCache: true });
  t.assert(r.status === 'success',
    'Multi-key result with error field is not treated as ad-hoc error');
}

// Group 23 (Widgets P0-7 path suffix) moved to test-m3-widgets.mjs (M3, D23).

// ═══════════════════════════════════════════════════════════════
// Group 24: P0-9 — required-param rejection at Zod layer
// ═══════════════════════════════════════════════════════════════
// Actors-side P0-9 / P0-10 lives in test-m3-actors.mjs (M3 D23).
// Widgets-side P0-9 / P0-10 lives in test-m3-widgets.mjs (M3 D23).
// The blueprints-write coverage stays here.

console.log('\n── Group 24: P0-9 Required Param Validation ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  // create_blueprint requires `name`
  await t.assertRejects(
    () => executeBlueprintsWriteTool('create_blueprint', {}, cm),
    /name/i,
    'create_blueprint rejects when required `name` is missing'
  );
}

// ═══════════════════════════════════════════════════════════════
// Group 25: P0-10 — vector/rotator shape validation (BP + widgets)
// ═══════════════════════════════════════════════════════════════

console.log('\n── Group 25: P0-10 Vector Shape Validation ──');

{
  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('add_component_to_blueprint', { status: 'success', result: { success: true } });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  // Vec3 length 4 should reject for add_component location
  await t.assertRejects(
    () => executeBlueprintsWriteTool('add_component',
      { blueprint_name: 'BP', component_type: 'SM', component_name: 'M', location: [1, 2, 3, 4] }, cm),
    /array/i,
    'add_component rejects 4-element location vector'
  );

  // Happy path: valid Vec3 passes
  await executeBlueprintsWriteTool('add_component',
    { blueprint_name: 'BP', component_type: 'SM', component_name: 'M', location: [1, 2, 3] }, cm);
  const call = fake.lastCall('add_component_to_blueprint');
  t.assert(Array.isArray(call.params.location) && call.params.location.length === 3,
    'Valid Vec3 passes through to wire unmodified');
}

// ═══════════════════════════════════════════════════════════════
// M-enhance CP4 — FULL-TCP subset (10 tools against CP3 plugin handlers)
// ═══════════════════════════════════════════════════════════════

{
  console.log('\n═══ M-enhance CP4: TCP dispatch (FULL-TCP subset) ═══\n');

  const { readFileSync } = await import('node:fs');
  const yaml = (await import('js-yaml')).default;
  const { fileURLToPath } = await import('node:url');
  const { dirname, join } = await import('node:path');
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const toolsData = yaml.load(readFileSync(join(__dirname, '..', 'tools.yaml'), 'utf-8'));

  const {
    initMenhanceTools,
    executeMenhanceTool,
    getMenhanceToolDefs,
    MENHANCE_SCHEMAS,
  } = await import('./menhance-tcp-tools.mjs');

  initMenhanceTools(toolsData);

  // ── Schema surface matches the 10 tools we intend to ship ─────
  const expected = [
    'bp_compile_and_report',
    'get_blueprint_event_dispatchers',
    'get_widget_blueprint',
    'get_material_graph',
    'get_editor_state',
    'start_pie', 'stop_pie', 'is_pie_running',
    'get_pie_session_state', 'get_pie_actor_state', 'sample_pie_actor_state',
    'execute_console_command',
    'get_asset_references',
  ];
  for (const name of expected) {
    t.assert(MENHANCE_SCHEMAS[name] !== undefined, `MENHANCE_SCHEMAS has ${name}`);
  }

  // ── Dispatch: verify each tool hits tcp-55558 with correct wire type ──
  {
    const fake = new FakeTcpResponder();
    fake.on('ping',                     { status: 'success' });
    fake.on('bp_compile_and_report',    { status: 'success', result: { compiled_ok: true, num_errors: 0 } });
    fake.on('get_event_dispatchers',    { status: 'success', result: { dispatchers: [] } });
    fake.on('get_widget_blueprint',     { status: 'success', result: { asset_path: '/Game/X' } });
    fake.on('get_material_graph',       { status: 'success', result: { nodes: [] } });
    fake.on('get_editor_state',         { status: 'success', result: { pie_running: false } });
    fake.on('start_pie',                { status: 'success', result: { requested: true } });
    fake.on('stop_pie',                 { status: 'success', result: { was_running: false } });
    fake.on('is_pie_running',           { status: 'success', result: { running: false } });
    fake.on('get_pie_session_state',    { status: 'success', result: { pie_running: false, contexts: [] } });
    fake.on('get_pie_actor_state',      { status: 'success', result: { resolved: { name: 'A' }, transform: { location: [0, 0, 0] } } });
    fake.on('execute_console_command',  { status: 'success', result: { executed: true } });
    fake.on('get_asset_references',     { status: 'success', result: { num_referencers: 0 } });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // bp_compile_and_report
    await executeMenhanceTool('bp_compile_and_report', { asset_path: '/Game/X' }, cm);
    {
      const call = fake.lastCall('bp_compile_and_report');
      t.assert(call && call.port === 55558, 'bp_compile_and_report routed to tcp-55558');
      t.assert(call.params.asset_path === '/Game/X', 'bp_compile_and_report forwards asset_path');
    }

    // get_blueprint_event_dispatchers → wire_type get_event_dispatchers
    await executeMenhanceTool('get_blueprint_event_dispatchers', { asset_path: '/Game/X' }, cm);
    {
      const call = fake.lastCall('get_event_dispatchers');
      t.assert(call && call.port === 55558,
        'get_blueprint_event_dispatchers translates to wire_type get_event_dispatchers');
      t.assert(fake.lastCall('get_blueprint_event_dispatchers') === undefined,
        'original tool name NOT used as wire type');
    }

    // Simple round-trip for the rest (dispatch + response shape)
    for (const [tool, params] of [
      ['get_widget_blueprint',    { asset_path: '/Game/X' }],
      ['get_material_graph',      { asset_path: '/Game/X' }],
      ['get_editor_state',        {}],
      ['start_pie',               { mode: 'viewport' }],
      ['stop_pie',                {}],
      ['is_pie_running',          {}],
      ['get_pie_session_state',   {}],
      ['get_pie_actor_state',     { actor_ref: { name: 'A' } }],
      ['sample_pie_actor_state',  { actor_ref: { name: 'A' }, duration_ms: 0 }],
      ['execute_console_command', { command: 'stat fps' }],
      ['get_asset_references',    { asset_path: '/Game/X' }],
    ]) {
      const r = await executeMenhanceTool(tool, params, cm);
      t.assert(r && typeof r === 'object', `${tool} returns object`);
    }
  }

  // ── isReadOp → skipCache contract ─────────────────────────────
  {
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('get_asset_references', { status: 'success', result: { num_referencers: 1 } });
    fake.on('bp_compile_and_report', { status: 'success', result: { compiled_ok: true } });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // get_asset_references is a read — second call hits cache
    await executeMenhanceTool('get_asset_references', { asset_path: '/Game/X' }, cm);
    await executeMenhanceTool('get_asset_references', { asset_path: '/Game/X' }, cm);
    t.assert(fake.callsFor('get_asset_references').length === 1,
      'get_asset_references (read) caches — second call served from cache');

    // bp_compile_and_report is write — both calls hit wire
    await executeMenhanceTool('bp_compile_and_report', { asset_path: '/Game/X' }, cm);
    await executeMenhanceTool('bp_compile_and_report', { asset_path: '/Game/X' }, cm);
    t.assert(fake.callsFor('bp_compile_and_report').length === 2,
      'bp_compile_and_report (write) bypasses cache');

    const creation = { name: 'DA_Config', path: '/Game/Evaluation', subclass: '/Script/Fixture.EvaluationConfig' };
    fake.on('create_data_asset', { status: 'success', result: { dirty: true } });
    await executeMenhanceTool('create_data_asset', creation, cm);
    await executeMenhanceTool('create_data_asset', creation, cm);
    t.assert(fake.callsFor('create_data_asset').length === 2,
      'create_data_asset retries reach the editor so it can check for an existing package');
    const field = { asset_path: '/Game/DA_Config', property_name: 'Settings.Threshold' };
    const chooser = { asset_path: '/Game/ChooserFixture/CT_Selection' };
    fake.on('get_chooser_table', { status: 'success', result: {
      asset_path: chooser.asset_path, rows: [], fallback: null, issues: [], complete: true,
    } });
    await executeMenhanceTool('get_chooser_table', chooser, cm);
    await executeMenhanceTool('get_chooser_table', chooser, cm);
    t.assert(fake.callsFor('get_chooser_table').length === 2, 'live Chooser reads can observe unsaved row swaps');

    fake.on('get_data_asset_property', { status: 'success', result: { value: 0.5 } });
    await executeMenhanceTool('get_data_asset_property', field, cm);
    fake.on('get_data_asset_property', { status: 'success', result: { value: 0.25 } });
    const current = await executeMenhanceTool('get_data_asset_property', field, cm);
    t.assert(fake.callsFor('get_data_asset_property').length === 2 && current.result.value === 0.25,
      'live DataAsset reads observe intervening editor changes');
    const offset = { ...field, property_name: 'Settings.Offset' };
    fake.on('set_data_asset_property', { status: 'success', result: { changed: true } });
    await executeMenhanceTool('set_data_asset_property', { ...offset, value: [11, -22, 33] }, cm);
    for (const value of [[1, 2], [1, '2', 3], [1, 2, 3, 4], [1, Infinity, 3]]) {
      await t.assertRejects(() => executeMenhanceTool('set_data_asset_property', { ...offset, value }, cm),
        /value/i, 'invalid vector is rejected before dispatch');
    }
    t.assert(fake.callsFor('set_data_asset_property').length === 1, 'only the complete numeric vector reaches the editor');

    const indexed = { ...field, property_name: 'Settings.Weights[1]', value: 8.5 };
    await executeMenhanceTool('set_data_asset_property', indexed, cm);
    t.assert(fake.lastCall('set_data_asset_property').params.property_name === indexed.property_name,
      'the indexed path reaches the editor unchanged');

    const reference = { ...field, property_name: 'Reference' };
    for (const value of ['/Game/Evaluation/DA_Control', null]) {
      await executeMenhanceTool('set_data_asset_property', { ...reference, value }, cm);
    }
    await t.assertRejects(() => executeMenhanceTool('set_data_asset_property', { ...reference, value: true }, cm),
      /value/i, 'ambiguous reference input is rejected before dispatch');
    t.assert(fake.callsFor('set_data_asset_property').length === 4, 'asset paths and explicit null reach the native validator');

    fake.on('open_map', { status: 'success', result: { changed: false } });
    for (let attempt = 0; attempt < 2; attempt++) {
      await executeMenhanceTool('open_map', { map_path: '/Game/Maps/Evaluation' }, cm);
    }
    t.assert(fake.callsFor('open_map').length === 2, 'repeated map requests check the actual editor world');
  }

  // ── Zod validation + unknown-tool rejection ───────────────────
  {
    const { config } = createTestConfig('D:/FakeProject');
    const cm = new ConnectionManager(config);

    await t.assertRejects(
      () => executeMenhanceTool('bp_compile_and_report', {}, cm),
      /asset_path/,
      'bp_compile_and_report rejects missing asset_path'
    );

    await t.assertRejects(
      () => executeMenhanceTool('execute_console_command', {}, cm),
      /command/,
      'execute_console_command rejects missing command'
    );

    await t.assertRejects(
      () => executeMenhanceTool('unknown_tool', {}, cm),
      /unknown tool/,
      'executeMenhanceTool rejects unknown tool name'
    );

    // W-B (D142): start_pie.mode is now z.enum(['viewport','standalone','new_window']).
    // Pre-W-B it was z.string().optional() so typos silently fell through to viewport
    // (Gauntlet Findings 4.3 + 4.7).
    await t.assertRejects(
      () => executeMenhanceTool('start_pie', { mode: 'spectator' }, cm),
      /Invalid|enum/i,
      'W-B: start_pie rejects unknown mode at Zod layer (no silent fallthrough to viewport)'
    );
    await t.assertRejects(
      () => executeMenhanceTool('get_anim_graph', {
        asset_path: '/Game/Anim/ABP_Test',
        include_pin_defaults: true,
      }, cm),
      /include_pin_defaults.*include_pin_topology/i,
      'get_anim_graph rejects include_pin_defaults without include_pin_topology'
    );
  }

  // ── Wire-type map identity fallback ───────────────────────────
  {
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('get_material_graph', { status: 'success', result: { nodes: [] } });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // get_material_graph has no wire_type override → identity
    await executeMenhanceTool('get_material_graph', { asset_path: '/Game/M' }, cm);
    const call = fake.lastCall('get_material_graph');
    t.assert(call && call.port === 55558,
      'get_material_graph falls back to identity wire type when no override');
  }

  // ── PARTIAL-RC schema completeness ────────────────────────────
  {
    const expectedPartial = [
      'get_blueprint_info', 'get_blueprint_variables', 'get_blueprint_functions',
      'get_blueprint_components', 'get_niagara_system_info',
      'get_blend_space', 'get_anim_curve_data', 'get_struct_definition',
      'get_datatable_contents', 'get_string_table', 'list_data_asset_types',
    ];
    for (const name of expectedPartial) {
      const def = MENHANCE_SCHEMAS[name];
      t.assert(def !== undefined, `MENHANCE_SCHEMAS has ${name}`);
      t.assert(def?.partialRc !== undefined,
        `${name} declares partialRc dispatch config`);
    }
    for (const name of ['get_montage_full', 'get_anim_sequence_info', 'get_anim_graph']) {
      const def = MENHANCE_SCHEMAS[name];
      t.assert(def !== undefined, `MENHANCE_SCHEMAS has ${name}`);
      t.assert(def !== undefined && def.partialRc === undefined,
        `${name} dispatches to its asset-instance TCP handler, not reflection_walk`);
    }
  }

  // ── PARTIAL-RC: reflection_walk-backed tools dispatch correctly ──
  {
    const fakeReflectionResponse = {
      status: 'success',
      result: {
        name: 'BP_Player_C',
        path: '/Game/Blueprints/BP_Player.BP_Player_C',
        super_class: '/Script/Engine.Character',
        interfaces: ['/Script/Engine.IHittable'],
        class_flags: ['Blueprintable'],
        properties: [
          { name: 'Health', cpp_type: 'float', class: 'FloatProperty',
            flags: ['BlueprintReadWrite', 'Replicated'], metadata: { Category: 'Stats' } },
          { name: 'MeshComp', cpp_type: 'UStaticMeshComponent*', class: 'ObjectProperty',
            property_class: '/Script/Engine.StaticMeshComponent', flags: [], metadata: {} },
          { name: 'InventoryVar_GEN_VARIABLE', cpp_type: 'UObject*', class: 'ObjectProperty',
            flags: [], metadata: {} },
        ],
        functions: [
          { name: 'Jump', flags: ['BlueprintCallable'], parameters: [] },
          { name: 'TakeDamage', flags: ['BlueprintCallable'], parameters: [] },
        ],
      },
    };

    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('reflection_walk', fakeReflectionResponse);

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // get_blueprint_info — summary transform
    const info = await executeMenhanceTool('get_blueprint_info', { asset_path: '/Game/BP' }, cm);
    t.assert(info.name === 'BP_Player_C', 'blueprint_info transform extracts name');
    t.assert(info.super_class === '/Script/Engine.Character', 'blueprint_info emits super_class');
    t.assert(info.property_count === 3, `blueprint_info counts properties (got ${info.property_count})`);
    t.assert(info.function_count === 2, 'blueprint_info counts functions');
    t.assert(Array.isArray(info.interfaces), 'blueprint_info includes interfaces');

    // Wire check — went to reflection_walk, not to get_blueprint_info
    t.assert(fake.lastCall('reflection_walk') !== undefined,
      'get_blueprint_info dispatches to reflection_walk wire type');
    t.assert(fake.lastCall('get_blueprint_info') === undefined,
      'get_blueprint_info does NOT use identity wire type');

    // get_blueprint_variables — extract properties[]
    fake.resetCalls();
    const vars = await executeMenhanceTool('get_blueprint_variables', { asset_path: '/Game/BP' }, cm);
    // Cache is shared: reflection_walk was just called above, same args → cached.
    // Use unique arg to bypass cache.
    // Actually above used same asset_path; second call will cache-hit. Accept that.
    t.assert(Array.isArray(vars.variables), 'blueprint_variables returns array');
    t.assert(vars.count === 3, 'blueprint_variables counts correctly');
    t.assert(vars.variables[0].name === 'Health', 'blueprint_variables preserves property shape');

    // get_blueprint_functions — extract functions[]
    const fns = await executeMenhanceTool('get_blueprint_functions', { asset_path: '/Game/BP' }, cm);
    t.assert(fns.count === 2, 'blueprint_functions counts correctly');
    t.assert(fns.functions[0].name === 'Jump', 'blueprint_functions preserves function shape');

    // get_blueprint_components — filter for component-like properties
    const comps = await executeMenhanceTool('get_blueprint_components', { asset_path: '/Game/BP' }, cm);
    t.assert(comps.count === 2,
      `blueprint_components filters correctly (MeshComp + _GEN_VARIABLE, got ${comps.count})`);
    t.assert(comps.components.some(c => c.name === 'MeshComp'),
      'blueprint_components identifies MeshComp via property_class');
    t.assert(comps.components.some(c => c.name === 'InventoryVar_GEN_VARIABLE'),
      'blueprint_components catches SCS _GEN_VARIABLE suffix');
    t.assert(!comps.components.some(c => c.name === 'Health'),
      'blueprint_components excludes non-component Health');
  }

  // ── PARTIAL-RC: identity transforms pass through plugin response ──
  {
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('reflection_walk', {
      status: 'success',
      result: { name: 'UNiagaraSystem', properties: [], functions: [] },
    });
    fake.on('get_struct_reflection', {
      status: 'success',
      result: { name: 'FMyStruct', properties: [{ name: 'Field1' }] },
    });
    fake.on('get_datatable_contents', {
      status: 'success',
      result: { asset_path: '/Game/DT', num_rows: 5, csv: 'a,b\n1,2' },
    });
    fake.on('get_string_table_contents', {
      status: 'success',
      result: { namespace: 'UI', entries: [{ key: 'hello', source: 'Hello' }] },
    });
    fake.on('list_data_asset_types', {
      status: 'success',
      result: { num_classes: 42, classes: [] },
    });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // Niagara — identity pass-through
    const niagara = await executeMenhanceTool('get_niagara_system_info', { asset_path: '/Game/N' }, cm);
    t.assert(niagara.name === 'UNiagaraSystem', 'get_niagara_system_info pass-through');

    // Struct — dispatches to get_struct_reflection
    const struct = await executeMenhanceTool('get_struct_definition', { asset_path: '/Game/S' }, cm);
    t.assert(struct.name === 'FMyStruct', 'get_struct_definition pass-through');
    t.assert(fake.lastCall('get_struct_reflection'),
      'get_struct_definition dispatches to get_struct_reflection wire type');

    // DataTable — dedicated wire type
    const dt = await executeMenhanceTool('get_datatable_contents', { asset_path: '/Game/DT' }, cm);
    t.assert(dt.num_rows === 5, 'get_datatable_contents pass-through');
    t.assert(dt.csv.includes('a,b'), 'CSV content preserved');

    // StringTable — dedicated wire type (note: tool name is get_string_table but wire is get_string_table_contents)
    const st = await executeMenhanceTool('get_string_table', { asset_path: '/Game/ST' }, cm);
    t.assert(st.namespace === 'UI', 'get_string_table pass-through');
    t.assert(fake.lastCall('get_string_table_contents'),
      'get_string_table translates to get_string_table_contents');

    // list_data_asset_types — no params
    const types = await executeMenhanceTool('list_data_asset_types', {}, cm);
    t.assert(types.num_classes === 42, 'list_data_asset_types pass-through');

    // Animation asset-instance reads use dedicated TCP handlers. Routing them
    // through reflection_walk would ask the plugin for a UClass at a montage or
    // sequence asset path and fail with "Could not resolve class".
    fake.resetCalls();
    fake.on('get_montage_full', {
      status: 'success',
      result: { asset_path: '/Game/Anim/M', sections: [], slot_tracks: [] },
    });
    fake.on('get_anim_sequence_info', {
      status: 'success',
      result: { asset_path: '/Game/Anim/S', duration_seconds: 1.0 },
    });
    const expectedPinTopology = createAnimGraphTopologyFixture();
    fake.on('get_anim_graph', (_port, _type, params) => ({
      status: 'success',
      result: {
        asset_path: '/Game/Anim/ABP_Test',
        graphs: [{ name: 'AnimGraph', graph_type: 'anim_graph', node_count: 3 }],
        state_machines: [{ name: 'Locomotion', states: [], transitions: [] }],
        slot_nodes: [{ graph_name: 'AnimGraph', slot_name: 'DefaultSlot' }],
        layered_blend_nodes: [],
        pin_topology: createAnimGraphTopologyFixture({
          includePinDefaults: params.include_pin_defaults === true,
        }),
      },
    }));
    const montage = await executeMenhanceTool('get_montage_full', { asset_path: '/Game/Anim/M' }, cm);
    const seq = await executeMenhanceTool('get_anim_sequence_info', { asset_path: '/Game/Anim/S' }, cm);
    t.assert(Array.isArray(montage.result?.sections), 'get_montage_full pass-through from dedicated handler');
    t.assert(seq.result?.duration_seconds === 1.0, 'get_anim_sequence_info pass-through from dedicated handler');
    t.assert(fake.lastCall('get_montage_full')?.params?.asset_path === '/Game/Anim/M',
      'get_montage_full dispatches to get_montage_full wire type');
    t.assert(fake.lastCall('get_anim_sequence_info')?.params?.asset_path === '/Game/Anim/S',
      'get_anim_sequence_info dispatches to get_anim_sequence_info wire type');
    if (MENHANCE_SCHEMAS.get_anim_graph) {
      const graph = await executeMenhanceTool('get_anim_graph', {
        asset_path: '/Game/Anim/ABP_Test',
        include_transitions: true,
        include_node_properties: true,
        include_pin_topology: true,
        unknown_sentinel: 'strip-me',
      }, cm);
      t.assert(graph.result?.state_machines?.[0]?.name === 'Locomotion',
        'get_anim_graph pass-through from dedicated handler');
      const topology = graph.result?.pin_topology;
      const topologySummary = validateAnimGraphPinTopology(topology, {
        requireComplete: true,
        requireNonEmpty: true,
        expectedIncludesPinDefaults: false,
      });
      t.assert(topologySummary.pin_count === 4 && topologySummary.edge_count === 1,
        'get_anim_graph topology passes the shared structural and edge validator');
      t.assert(JSON.stringify(topology) === JSON.stringify(expectedPinTopology),
        'get_anim_graph pin_topology round-trips unchanged through TCP dispatch');
      t.assert(fake.lastCall('get_anim_graph')?.params?.asset_path === '/Game/Anim/ABP_Test',
        'get_anim_graph dispatches to get_anim_graph wire type');
      t.assert(fake.lastCall('get_anim_graph')?.params?.include_transitions === true,
        'get_anim_graph forwards include_transitions');
      t.assert(fake.lastCall('get_anim_graph')?.params?.include_node_properties === true,
        'get_anim_graph forwards include_node_properties');
      t.assert(fake.lastCall('get_anim_graph')?.params?.include_pin_topology === true,
        'get_anim_graph forwards include_pin_topology');
      t.assert(!('unknown_sentinel' in fake.lastCall('get_anim_graph')?.params),
        'get_anim_graph strips unknown schema parameters before TCP dispatch');
      const graphWithDefaults = await executeMenhanceTool('get_anim_graph', {
        asset_path: '/Game/Anim/ABP_Test',
        include_pin_topology: true,
        include_pin_defaults: true,
      }, cm);
      t.assert(fake.lastCall('get_anim_graph')?.params?.include_pin_defaults === true,
        'get_anim_graph forwards include_pin_defaults');
      const defaultsSummary = validateAnimGraphPinTopology(graphWithDefaults.result?.pin_topology, {
        requireComplete: true,
        expectedIncludesPinDefaults: true,
      });
      t.assert(defaultsSummary.includes_pin_defaults === true,
        'get_anim_graph round-trips and validates requested pin defaults');
    } else {
      t.assert(false, 'get_anim_graph pass-through from dedicated handler', 'schema missing');
      t.assert(false, 'get_anim_graph dispatches to get_anim_graph wire type', 'schema missing');
      t.assert(false, 'get_anim_graph forwards include_transitions', 'schema missing');
      t.assert(false, 'get_anim_graph forwards include_node_properties', 'schema missing');
    }

    // Remaining generic animation reflection tools still use reflection_walk.
    for (const tool of ['get_blend_space', 'get_anim_curve_data']) {
      await executeMenhanceTool(tool, { asset_path: '/Game/Anim/Uniq' + tool }, cm);
    }
    const reflectionCalls = fake.callsFor('reflection_walk');
    t.assert(reflectionCalls.length === 2,
      `only 2 generic animation tools dispatch to reflection_walk (got ${reflectionCalls.length})`);
  }

  // ── S4: get_asset_preview_render dispatches to tcp-55558 ─────
  // D99 finding #8 (CLEANUP-M3-FIXES §5): UE's FObjectThumbnail::CompressImageData
  // produces JPEG (bytes start with FFD8 FFE0 SOI+JFIF), not PNG. Plugin response
  // mime field corrected from "image/png" to "image/jpeg"; bytes are unchanged.
  {
    const defs = getMenhanceToolDefs();
    t.assert(/JPEG/.test(defs.get_asset_preview_render.description),
      'get_asset_preview_render tool description labels JPEG output');

    // /9j/4AAQSkZJRg... is canonical base64 for the JPEG SOI + JFIF header.
    const fakeJpegBase64 = '/9j/4AAQSkZJRgABAQEAAAAAAAAA';
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('get_asset_preview_render', {
      status: 'success',
      result: {
        asset_path: '/Game/Meshes/SM_Cube.SM_Cube',
        asset_class: 'StaticMesh',
        width: 256, height: 256,
        mime: 'image/jpeg',
        byte_length: 4096,
        base64: fakeJpegBase64,
      },
    });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    const res = await executeMenhanceTool('get_asset_preview_render',
      { asset_path: '/Game/Meshes/SM_Cube.SM_Cube' }, cm);
    t.assert(res && res.result && res.result.base64 === fakeJpegBase64,
      'get_asset_preview_render returns inline base64 thumbnail');
    t.assert(res.result.width === 256 && res.result.height === 256,
      'dimensions round-trip through wire');
    t.assert(res.result.mime === 'image/jpeg',
      'MIME type honestly labels JPEG bytes (D99 #8 — CompressImageData produces JPEG, not PNG)');
    t.assert(res.result.base64.startsWith('/9j/'),
      'base64 carries JPEG SOI marker (FFD8 → /9j/ in base64)');

    // The first render of a session compiles shaders, so it gets more than the default budget.
    t.assert(fake.lastCall('get_asset_preview_render').timeoutMs === 60_000, 'a preview render gets a 60 s timeout');
    const saves = { asset_path: '/Game/Meshes/SM_Cube.SM_Cube', output_path: 'preview.jpg' };
    const sent = () => fake.calls.filter(c => c.type === 'get_asset_preview_render').length;
    const already = sent();
    await executeMenhanceTool('get_asset_preview_render', saves, cm);
    await executeMenhanceTool('get_asset_preview_render', saves, cm);
    t.assert(sent() === already + 2, 'a preview saved to disk is rendered every time, not answered from the cache');

    const call = fake.lastCall('get_asset_preview_render');
    t.assert(call && call.port === 55558,
      'get_asset_preview_render routed to tcp-55558');

    // Width/height/return_base64 passthrough
    fake.resetCalls();
    await executeMenhanceTool('get_asset_preview_render',
      { asset_path: '/Game/X', width: 512, height: 512, return_base64: false }, cm);
    const call2 = fake.lastCall('get_asset_preview_render');
    t.assert(call2.params.width === 512 && call2.params.height === 512,
      'width/height forwarded to wire');
    t.assert(call2.params.return_base64 === false,
      'return_base64 flag forwarded');

    // Zod validation
    await t.assertRejects(
      () => executeMenhanceTool('get_asset_preview_render', {}, cm),
      /asset_path/,
      'get_asset_preview_render rejects missing asset_path'
    );
  }

  // get_viewport_screenshot dispatches to tcp-55558 and preserves inline PNG metadata.
  {
    const fakePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('get_viewport_screenshot', {
      status: 'success',
      result: {
        source_width: 1920,
        source_height: 1080,
        width: 768,
        height: 432,
        mime: 'image/png',
        byte_length: 1024,
        base64: fakePngBase64,
      },
    });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);
    const defs = getMenhanceToolDefs();

    t.assert(defs.get_viewport_screenshot !== undefined,
      'get_viewport_screenshot is registered in M-enhance defs');
    t.assert(defs.get_viewport_screenshot.isReadOp === false,
      'get_viewport_screenshot bypasses cache because viewport state is volatile');
    t.assert(/PNG/.test(defs.get_viewport_screenshot.description),
      'get_viewport_screenshot description labels PNG output');

    const res = await executeMenhanceTool('get_viewport_screenshot',
      { width: 768, height: 432, return_base64: true }, cm);
    t.assert(res.result.mime === 'image/png',
      'get_viewport_screenshot labels PNG output');
    t.assert(res.result.base64 === fakePngBase64,
      'get_viewport_screenshot returns inline base64 payload');
    t.assert(res.result.width === 768 && res.result.height === 432,
      'output dimensions round-trip');

    const call = fake.lastCall('get_viewport_screenshot');
    t.assert(call && call.port === 55558,
      'get_viewport_screenshot routed to tcp-55558');
    t.assert(call.params.width === 768 && call.params.height === 432,
      'width/height forwarded');
    t.assert(call.params.return_base64 === true,
      'return_base64 forwarded');

    fake.resetCalls();
    await executeMenhanceTool('get_viewport_screenshot',
      { return_base64: false, output_path: 'UEMCP/viewport.png' }, cm);
    const fileCall = fake.lastCall('get_viewport_screenshot');
    t.assert(fileCall.params.return_base64 === false,
      'return_base64=false forwarded');
    t.assert(fileCall.params.output_path === 'UEMCP/viewport.png',
      'output_path forwarded');

    await t.assertRejects(
      () => executeMenhanceTool('get_viewport_screenshot', { width: 0 }, cm),
      /Number must be greater than or equal to 1/,
      'get_viewport_screenshot rejects width below 1'
    );
    await t.assertRejects(
      () => executeMenhanceTool('get_viewport_screenshot', { width: 1921 }, cm),
      /Number must be less than or equal to 1920/,
      'get_viewport_screenshot rejects width above 1920'
    );
  }

  // ── CP5: regenerate_sidecar dispatches to tcp-55558 as mutation ──
  {
    const fake = new FakeTcpResponder();
    fake.on('ping', { status: 'success' });
    fake.on('regenerate_sidecar', {
      status: 'success',
      result: {
        written: true,
        asset_path: '/Game/BP/BP_X',
        sidecar_path: 'D:/Proj/Saved/UEMCP/Game/BP/BP_X.sidecar.json',
      },
    });

    const { config } = createTestConfig('D:/FakeProject', fake);
    const cm = new ConnectionManager(config);

    // First call — hits wire. FULL-TCP path returns the raw envelope
    // ({status, result}); partialRc transforms unwrap but FULL-TCP does not.
    const res = await executeMenhanceTool('regenerate_sidecar', { asset_path: '/Game/BP/BP_X' }, cm);
    t.assert(res && res.result && res.result.written === true, 'regenerate_sidecar returns {written: true}');
    t.assert(res.result.sidecar_path.includes('Saved/UEMCP'), 'response includes sidecar_path under Saved/UEMCP');

    const call = fake.lastCall('regenerate_sidecar');
    t.assert(call && call.port === 55558, 'regenerate_sidecar routed to tcp-55558');
    t.assert(call.params.asset_path === '/Game/BP/BP_X', 'asset_path forwarded');

    // Second call with same args — writes should NOT cache (isReadOp: false)
    await executeMenhanceTool('regenerate_sidecar', { asset_path: '/Game/BP/BP_X' }, cm);
    t.assert(fake.callsFor('regenerate_sidecar').length === 2,
      'regenerate_sidecar (mutation) bypasses cache — both calls hit wire');

    // Missing asset_path → Zod rejects
    await t.assertRejects(
      () => executeMenhanceTool('regenerate_sidecar', {}, cm),
      /asset_path/,
      'regenerate_sidecar rejects missing asset_path'
    );
  }

  // ── PARTIAL-RC: Zod validation still bites ───────────────────
  {
    const { config } = createTestConfig('D:/FakeProject');
    const cm = new ConnectionManager(config);

    await t.assertRejects(
      () => executeMenhanceTool('get_blueprint_variables', {}, cm),
      /asset_path/,
      'get_blueprint_variables rejects missing asset_path'
    );
    await t.assertRejects(
      () => executeMenhanceTool('get_struct_definition', {}, cm),
      /asset_path/,
      'get_struct_definition rejects missing asset_path'
    );
  }
}

// ═══════════════════════════════════════════════════════════════
// EN-24/EN-25: asset-editor, details-panel and PIE capture tools.
//
// The wire contract fixed here is what the plugin handlers must satisfy:
// param names on the request, field names on the result, and the error codes.
// Every tool skips the cache, so each sub-case can re-register a responder
// for the same command and get the new answer.
// ═══════════════════════════════════════════════════════════════
{
  // The M-enhance bindings are block-scoped in the get_viewport_screenshot
  // block above, so this block does its own setup: the real tools.yaml, so
  // wire_type translation is the shipped one rather than the fake structure
  // the blueprints-write tests use.
  const { readFileSync } = await import('node:fs');
  const yaml = (await import('js-yaml')).default;
  const { fileURLToPath } = await import('node:url');
  const { dirname, join } = await import('node:path');
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const toolsData = yaml.load(readFileSync(join(__dirname, '..', 'tools.yaml'), 'utf-8'));
  const { initMenhanceTools, executeMenhanceTool, getMenhanceToolDefs } =
    await import('./menhance-tcp-tools.mjs');
  initMenhanceTools(toolsData);

  const captureTools = [
    'list_asset_editor_tabs',
    'capture_asset_editor',
    'details_panel_expand_all',
    'details_panel_scroll',
    'capture_pie_viewport',
  ];
  const defs = getMenhanceToolDefs();
  for (const name of captureTools) {
    t.assert(defs[name] !== undefined, `${name} is registered in M-enhance defs`);
    t.assert(defs[name]?.isReadOp === false,
      `${name} bypasses cache because editor UI state is volatile`);
  }

  const fake = new FakeTcpResponder();
  fake.on('ping', { status: 'success' });
  fake.on('list_asset_editor_tabs', {
    status: 'success',
    result: {
      asset_path: '/Game/Probe/BP_Probe.BP_Probe',
      editor_class: 'BlueprintEditor',
      tabs: [
        { tab_id: 'Details', display_name: 'Details', is_active: true, has_viewport: false },
        { tab_id: 'GraphEditor', display_name: 'Event Graph', is_active: false, has_viewport: false },
      ],
    },
  });
  fake.on('capture_asset_editor', (port, type, params) => ({
    status: 'success',
    result: {
      asset_path: params.asset_path,
      tab_id: params.tab_id || 'Details',
      width: 1280,
      height: 720,
      byte_length: 4096,
      mime: 'image/png',
      png_path: 'Saved/UEMCP/Captures/BP_Probe_Details_20260913-120000-001.png',
      ...(params.inline === true ? { png_base64: 'iVBORw0KGgo=' } : {}),
    },
  }));
  fake.on('details_panel_expand_all', {
    status: 'success',
    result: { expanded: true, rows_before: 12, rows_after: 48 },
  });
  fake.on('details_panel_scroll', (port, type, params) => ({
    status: 'success',
    result: { row_offset: params.row_offset, requested_row_offset: params.row_offset, max_row_offset: 47 },
  }));
  fake.on('capture_pie_viewport', {
    status: 'success',
    result: {
      width: 1920,
      height: 1080,
      byte_length: 8192,
      mime: 'image/png',
      png_path: 'Saved/UEMCP/Captures/PIE_20260913-120001-002.png',
    },
  });

  const { config } = createTestConfig('D:/FakeProject', fake);
  const cm = new ConnectionManager(config);

  // ---- list_asset_editor_tabs ----
  const tabs = await executeMenhanceTool('list_asset_editor_tabs',
    { asset_path: '/Game/Probe/BP_Probe' }, cm);
  t.assert(tabs.result.tabs.length === 2, 'list_asset_editor_tabs returns the tab array');
  t.assert(tabs.result.tabs[0].tab_id === 'Details',
    'list_asset_editor_tabs surfaces tab_id for addressing');
  t.assert(tabs.result.editor_class === 'BlueprintEditor',
    'list_asset_editor_tabs names the toolkit class');
  const tabsCall = fake.lastCall('list_asset_editor_tabs');
  t.assert(tabsCall.port === 55558, 'list_asset_editor_tabs routed to tcp-55558');
  t.assert(tabsCall.params.asset_path === '/Game/Probe/BP_Probe',
    'list_asset_editor_tabs forwards asset_path unchanged');

  // ---- capture_asset_editor: default (file only) ----
  const capture = await executeMenhanceTool('capture_asset_editor',
    { asset_path: '/Game/Probe/BP_Probe', tab_id: 'Details' }, cm);
  t.assert(typeof capture.result.png_path === 'string' && capture.result.png_path.endsWith('.png'),
    'capture_asset_editor always reports a written PNG path');
  t.assert(capture.result.png_base64 === undefined,
    'capture_asset_editor omits base64 unless inline was requested');
  t.assert(capture.result.width === 1280 && capture.result.height === 720,
    'capture_asset_editor reports captured pixel dimensions');
  t.assert(typeof capture.result.byte_length === 'number',
    'capture_asset_editor reports byte_length as a number');
  t.assert(capture.result.mime === 'image/png',
    'capture_asset_editor reports mime as image/png');
  const defaultCall = fake.lastCall('capture_asset_editor');
  t.assert(defaultCall.port === 55558, 'capture_asset_editor routed to tcp-55558');
  t.assert(defaultCall.params.tab_id === 'Details', 'capture_asset_editor forwards tab_id');
  t.assert(!('inline' in defaultCall.params),
    'omitted inline stays off the wire so the plugin owns the default');
  t.assert(!('out_png' in defaultCall.params),
    'omitted out_png stays off the wire so the plugin picks the default path');

  // ---- capture_asset_editor: inline ----
  const inlineCapture = await executeMenhanceTool('capture_asset_editor',
    { asset_path: '/Game/Probe/BP_Probe', inline: true }, cm);
  t.assert(typeof inlineCapture.result.png_base64 === 'string',
    'capture_asset_editor returns base64 when inline is requested');
  t.assert(fake.lastCall('capture_asset_editor').params.inline === true,
    'inline flag forwarded to the wire');
  t.assert(inlineCapture.result.tab_id === 'Details',
    'capture_asset_editor reports the tab it actually captured');

  // ---- capture_asset_editor: inline above the 8 MiB cap ----
  // The plugin drops the payload and says so; the path is the fallback, which
  // is why the file is always written rather than written on request.
  fake.on('capture_asset_editor', {
    status: 'success',
    result: {
      asset_path: '/Game/Probe/BP_Probe',
      tab_id: 'Viewport',
      width: 3840,
      height: 2160,
      byte_length: 9_000_000,
      mime: 'image/png',
      png_path: 'Saved/UEMCP/Captures/BP_Probe_Viewport_20260913-120002-003.png',
      inline_omitted: 'too_large',
    },
  });
  const oversized = await executeMenhanceTool('capture_asset_editor',
    { asset_path: '/Game/Probe/BP_Probe', inline: true }, cm);
  t.assert(oversized.result.inline_omitted === 'too_large',
    'oversized inline capture reports inline_omitted');
  t.assert(oversized.result.png_base64 === undefined,
    'oversized inline capture carries no base64');
  t.assert(typeof oversized.result.png_path === 'string',
    'oversized inline capture still reports the written path');

  // ---- details panel ----
  const expanded = await executeMenhanceTool('details_panel_expand_all',
    { asset_path: '/Game/Probe/BP_Probe', tab_id: 'Details' }, cm);
  t.assert(expanded.result.expanded === true, 'details_panel_expand_all reports expanded');
  t.assert(expanded.result.rows_after > expanded.result.rows_before,
    'details_panel_expand_all reports the row count it changed');
  const scrolled = await executeMenhanceTool('details_panel_scroll',
    { asset_path: '/Game/Probe/BP_Probe', tab_id: 'Details', row_offset: 24 }, cm);
  t.assert(scrolled.result.row_offset === 24, 'details_panel_scroll reports the row reached');
  t.assert(scrolled.result.max_row_offset === 47,
    'details_panel_scroll reports the paging ceiling');
  t.assert(scrolled.result.requested_row_offset === 24,
    'details_panel_scroll reports the row_offset that was requested');
  t.assert(fake.lastCall('details_panel_scroll').params.row_offset === 24,
    'row_offset forwarded to the wire');

  // ---- PIE viewport ----
  const pie = await executeMenhanceTool('capture_pie_viewport', {}, cm);
  t.assert(pie.result.width === 1920 && pie.result.height === 1080,
    'capture_pie_viewport reports the PIE viewport dimensions');
  t.assert(typeof pie.result.png_path === 'string',
    'capture_pie_viewport always reports a written PNG path');
  t.assert(typeof pie.result.byte_length === 'number',
    'capture_pie_viewport reports byte_length as a number');
  t.assert(pie.result.mime === 'image/png',
    'capture_pie_viewport reports mime as image/png');
  t.assert(fake.lastCall('capture_pie_viewport').port === 55558,
    'capture_pie_viewport routed to tcp-55558');

  // ---- Zod rejects malformed calls before any wire dispatch ----
  await t.assertRejects(
    () => executeMenhanceTool('capture_asset_editor', {}, cm),
    /asset_path/,
    'capture_asset_editor rejects missing asset_path'
  );
  await t.assertRejects(
    () => executeMenhanceTool('list_asset_editor_tabs', {}, cm),
    /asset_path/,
    'list_asset_editor_tabs rejects missing asset_path'
  );
  await t.assertRejects(
    () => executeMenhanceTool('details_panel_expand_all', { asset_path: '/Game/X' }, cm),
    /tab_id/,
    'details_panel_expand_all rejects missing tab_id'
  );
  await t.assertRejects(
    () => executeMenhanceTool('details_panel_scroll', { asset_path: '/Game/X', tab_id: 'Details' }, cm),
    /row_offset/,
    'details_panel_scroll rejects missing row_offset'
  );
  await t.assertRejects(
    () => executeMenhanceTool('details_panel_scroll',
      { asset_path: '/Game/X', tab_id: 'Details', row_offset: -1 }, cm),
    /row_offset/,
    'details_panel_scroll rejects a negative row_offset'
  );

  // ---- typed plugin error codes survive the transport ----
  // ConnectionManager.makeLayerWireError copies the envelope's `code` onto the
  // thrown Error, so a caller can branch on the code rather than on prose.
  async function capturedCode(toolName, args, manager) {
    try {
      await executeMenhanceTool(toolName, args, manager);
      return null;
    } catch (err) {
      return err.code || null;
    }
  }

  const errFake = new FakeTcpResponder();
  errFake.on('ping', { status: 'success' });
  errFake.on('capture_asset_editor',
    { status: 'error', error: 'No asset editor is open for /Game/X', code: 'EDITOR_NOT_OPEN' });
  errFake.on('list_asset_editor_tabs',
    { status: 'error', error: 'Could not load asset at /Game/X', code: 'ASSET_NOT_FOUND' });
  errFake.on('details_panel_expand_all',
    { status: 'error', error: "Tab 'Viewport' contains no SDetailsView", code: 'NOT_A_DETAILS_PANEL' });
  errFake.on('details_panel_scroll',
    { status: 'error', error: "No live tab 'Nope'", code: 'TAB_NOT_FOUND' });
  errFake.on('capture_pie_viewport',
    { status: 'error', error: 'No PIE session is running', code: 'PIE_NOT_RUNNING' });
  const { config: errConfig } = createTestConfig('D:/FakeProject', errFake);
  const errCm = new ConnectionManager(errConfig);

  t.assert(await capturedCode('capture_asset_editor', { asset_path: '/Game/X' }, errCm) === 'EDITOR_NOT_OPEN',
    'capture_asset_editor surfaces EDITOR_NOT_OPEN');
  t.assert(await capturedCode('list_asset_editor_tabs', { asset_path: '/Game/X' }, errCm) === 'ASSET_NOT_FOUND',
    'list_asset_editor_tabs surfaces ASSET_NOT_FOUND');
  t.assert(await capturedCode('details_panel_expand_all', { asset_path: '/Game/X', tab_id: 'Viewport' }, errCm) === 'NOT_A_DETAILS_PANEL',
    'details_panel_expand_all surfaces NOT_A_DETAILS_PANEL');
  t.assert(await capturedCode('details_panel_scroll', { asset_path: '/Game/X', tab_id: 'Nope', row_offset: 0 }, errCm) === 'TAB_NOT_FOUND',
    'details_panel_scroll surfaces TAB_NOT_FOUND');
  t.assert(await capturedCode('capture_pie_viewport', {}, errCm) === 'PIE_NOT_RUNNING',
    'capture_pie_viewport surfaces PIE_NOT_RUNNING');

  errFake.on('capture_asset_editor',
    { status: 'error', error: 'No Slate renderer is available', code: 'CAPTURE_UNSUPPORTED' });
  t.assert(await capturedCode('capture_asset_editor', { asset_path: '/Game/X' }, errCm) === 'CAPTURE_UNSUPPORTED',
    'capture_asset_editor surfaces CAPTURE_UNSUPPORTED when there is no renderer');

  errFake.on('capture_asset_editor',
    { status: 'error', error: 'TakeScreenshot returned no pixels', code: 'CAPTURE_FAILED' });
  t.assert(await capturedCode('capture_asset_editor', { asset_path: '/Game/X' }, errCm) === 'CAPTURE_FAILED',
    'capture_asset_editor surfaces CAPTURE_FAILED');
  errFake.on('capture_pie_viewport',
    { status: 'error', error: 'Could not write PNG to disk', code: 'FILE_WRITE_FAILED' });
  t.assert(await capturedCode('capture_pie_viewport', {}, errCm) === 'FILE_WRITE_FAILED',
    'capture_pie_viewport surfaces FILE_WRITE_FAILED');
}

// ═══════════════════════════════════════════════════════════════
// Summary
// ═══════════════════════════════════════════════════════════════

const exitCode = t.summary();
process.exit(exitCode);
