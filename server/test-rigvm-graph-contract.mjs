import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { z } from 'zod';
import { TestRunner } from './test-helpers.mjs';
import { executeMenhanceTool, getMenhanceToolDefs, initMenhanceTools } from './menhance-tcp-tools.mjs';
import { getToolRequirement } from './tool-requirements.mjs';

const t = new TestRunner('RigVM graph editing contracts');
const data = yaml.load(readFileSync(new URL('../tools.yaml', import.meta.url), 'utf8'));
initMenhanceTools(data);
const defs = getMenhanceToolDefs();
const revision = 'A'.repeat(40);
const edit = {
  asset_path: '/Game/Test/CR_Test', expected_revision: revision, graph_path: 'Main',
  operations: [
    { op: 'add_node', name: 'Add', struct: '/Script/RigVM.RigVMFunction_MathFloatAdd', position: [10, -20] },
    { op: 'add_node', name: 'Speed', variable: 'Speed', access: 'get' },
    { op: 'set_default', pin: 'Add.B', value: '2.5' },
    { op: 'connect', source: 'Speed.Value', target: 'Add.A', replace: true },
    { op: 'disconnect', source: 'Speed.Value', target: 'Add.A' },
    { op: 'move_node', node: 'Add', position: [0, 0] },
    { op: 'remove_node', node: 'Add' },
  ],
};
for (const [name, args, requirement, timeoutMs] of [
  ['find_rigvm_node_types', { query: 'two bone ik', limit: 5 }, 'live_read', undefined],
  ['edit_rigvm_graph', edit, 'live_mutation', 30_000],
  ['compile_rigvm_asset', { asset_path: '/Game/Test/CR_Test' }, 'live_mutation', 60_000],
]) {
  try {
    const sent = [];
    await executeMenhanceTool(name, args, { send: async (...params) => { sent.push(params); return { ok: true }; } });
    assert.deepEqual(sent[0].slice(0, 3), ['tcp-55558', name, args]);
    assert.equal(sent[0][3]?.timeoutMs, timeoutMs);
    if (requirement === 'live_mutation') assert.equal(sent[0][3].skipCache, true);
    assert.equal(getToolRequirement(name, 'animation', data.toolsets.animation.tools[name]), requirement);
    t.assert(true, `${name} keeps its arguments, transport, timeout and requirement class`);
  } catch (error) { t.assert(false, name, error.stack); }
}
const schema = z.object(defs.edit_rigvm_graph.schema).strict();
const withOp = operation => ({ ...edit, operations: [operation] });
for (const [label, args] of [
  ['an engine asset', { ...edit, asset_path: '/Engine/Rig' }],
  ['a missing revision', { ...edit, expected_revision: undefined }],
  ['no operations', { ...edit, operations: [] }],
  ['more than 64 operations', { ...edit, operations: Array(65).fill({ op: 'remove_node', node: 'A' }) }],
  ['an unknown operation', withOp({ op: 'run_python' })],
  ['an undeclared operation field', withOp({ op: 'remove_node', node: 'A', force: true })],
  ['an unnamed node', withOp({ op: 'add_node', struct: '/Script/X.Y' })],
  ['a non-finite position', withOp({ op: 'move_node', node: 'A', position: [0, Infinity] })],
  ['a numeric default', withOp({ op: 'set_default', pin: 'A.B', value: 1 })],
]) t.assert(!schema.safeParse(args).success, `edit_rigvm_graph refuses ${label}`);
try {
  await assert.rejects(() => executeMenhanceTool('edit_rigvm_graph', edit, {
    send: async () => { throw Object.assign(new Error('The rig changed since it was read'), { code: 'STALE_GRAPH' }); },
  }), error => error.code === 'STALE_GRAPH');
  t.assert(true, 'a native refusal keeps its code');
} catch (error) { t.assert(false, 'a native refusal keeps its code', error.stack); }
process.exit(t.summary());
