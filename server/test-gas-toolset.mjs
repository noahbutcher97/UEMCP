// Planned-only toolsets remain visible as unavailable, never as callable tools.
// The gas toolset is callable except for its one planned tool.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createUemcpServer } from './create-uemcp-server.mjs';
import { ToolsetManager } from './toolset-manager.mjs';
import { ToolIndex } from './tool-index.mjs';
import { createCanonicalScratchRoot, cleanupCanonicalScratchRoot, TestRunner } from './test-helpers.mjs';

const t = new TestRunner('GAS Toolset Official Client Tests');
// Definition fixtures use the real loader, then replace only in-memory data.
// Empty configuration/defaults must not be mistaken for a planned-only toolset.
for (const fixture of [{}, { toolsets: {} }]) {
  const index = new ToolIndex();
  const manager = new ToolsetManager({ isLayerAvailable: async () => true }, index);
  await manager.load();
  const data = manager.getToolsData();
  for (const key of Object.keys(data)) delete data[key];
  Object.assign(data, fixture);
  index.build(data);
  t.assert((await manager.listToolsets()).length === 0, `empty definitions ${JSON.stringify(fixture)} list no unavailable phantom toolsets`);
  const enabled = await manager.enable([]);
  t.assert(enabled.enabled.length === 0 && enabled.blocked.length === 0, `empty definitions ${JSON.stringify(fixture)} accept an empty enable request`);
}
for (const emptyTools of [undefined, {}]) {
  const index = new ToolIndex();
  const manager = new ToolsetManager({ isLayerAvailable: async () => true }, index);
  await manager.load();
  const data = manager.getToolsData();
  data.toolsets.actors = { layer: 'tcp-55558', ...(emptyTools && { tools: emptyTools }) };
  index.build(data);
  const enabled = await manager.enable(['actors'], { source: 'project_context' });
  t.assert(enabled.enabled.includes('actors') && enabled.blocked.length === 0, `empty tool definitions ${JSON.stringify(emptyTools) || 'omitted'} preserve successful enabling`);
  const row = (await manager.listToolsets()).find(toolset => toolset.name === 'actors');
  t.assert(row.toolCount === 0 && row.available && row.enabled, `empty tool definitions ${JSON.stringify(emptyTools) || 'omitted'} remain valid on an available layer`);
}
{
  const index = new ToolIndex();
  const manager = new ToolsetManager({ isLayerAvailable: async () => true }, index);
  await manager.load();
  const data = manager.getToolsData();
  data.toolsets.geometry = { layer: 'tcp-55558', description: 'Planned only', tools: { planned_thing: { status: 'planned', description: 'Not built' } } };
  index.build(data);
  const row = (await manager.listToolsets()).find(toolset => toolset.name === 'geometry');
  t.assert(row?.toolCount === 0 && row.available === false && row.enabled === false && /planned|not implemented/i.test(row.reason || ''),
    'a planned-only toolset is listed as unavailable with its implementation status');
  const result = await manager.enable(['geometry', 'actors'], { source: 'project_context' });
  t.assert(result.enabled.includes('actors') && !result.enabled.includes('geometry') && result.unavailable.includes('geometry')
    && result.blocked.some(entry => entry.toolset === 'geometry' && entry.code === 'TOOLSET_NOT_IMPLEMENTED'),
  'a healthy transport cannot enable a planned-only toolset');
  t.assert(index.search('planned_thing').every(entry => entry.toolset !== 'geometry'), 'planned tools stay excluded from search');
}
const prefix = 'uemcp-gas-toolset-';
const scratch = createCanonicalScratchRoot(prefix);
const workspace = join(scratch, 'empty');
const root = join(scratch, 'project');
mkdirSync(workspace);
mkdirSync(root);
const uprojectPath = join(root, 'GasFixture.uproject');
writeFileSync(uprojectPath, '{"FileVersion":3}\n');
const gasTools = ['get_gameplay_asset', 'create_gameplay_ability', 'create_gameplay_effect', 'modify_gameplay_ability', 'modify_gameplay_effect'];
const planned = 'create_attribute_set';
const calls = [];
const app = await createUemcpServer({
  env: {}, cwd: workspace, workspaceRoots: [], writeProjectCodenames: false,
  stderr: { write() {} }, processInspector: () => [],
  tcpCommandFn: async (_port, type) => {
    calls.push(type);
    return { status: 'success', result: type === 'get_editor_state'
      ? { project_root: root, uproject_path: uprojectPath, project_name: 'GasFixture', deploy_marker_present: false }
      : {} };
  },
  httpCommandFn: async () => ({ status: 'success', result: {} }),
});
const client = new Client({ name: 'gas-toolset-regression', version: '1.0.0' });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const call = (name, args = {}) => client.callTool({ name, arguments: args });
try {
  await app.start(serverTransport);
  await client.connect(clientTransport);
  // Official listTools loads output validators before any callTool invocation.
  const initialTools = await client.listTools();
  t.assert([...gasTools, planned].every(name => !initialTools.tools.some(tool => tool.name === name)), 'GAS tools are absent before the toolset is enabled');
  const initialGas = (await call('list_toolsets')).structuredContent.toolsets.find(row => row.name === 'gas');
  t.assert(initialGas?.toolCount === gasTools.length && initialGas.enabled === false, 'GAS lists its callable tools and stays off by default');
  await call('attach_project', { uproject_path: uprojectPath, allow_outside_client_roots: true });
  const attached = (await call('list_toolsets')).structuredContent;
  const offline = attached.toolsets.find(row => row.name === 'offline');
  t.assert(offline?.enabled && offline.available && offline.toolCount > 0, 'empty runtime configuration preserves automatic offline defaults after attachment');
  const noOpEnable = (await call('enable_toolset', { toolsets: [] })).structuredContent;
  t.assert(noOpEnable.enabled.length === 0 && noOpEnable.unavailable.length === 0 && noOpEnable.blocked.length === 0, 'empty toolset enable request stays a successful no-op');
  await call('connection_info', { force_reconnect: true });
  const result = (await call('enable_toolset', { toolsets: ['gas'] })).structuredContent;
  t.assert(result.enabled.includes('gas') && result.blocked.length === 0, 'GAS enables on a healthy transport');
  const tools = await client.listTools();
  t.assert(gasTools.every(name => tools.tools.some(tool => tool.name === name)) && !tools.tools.some(tool => tool.name === planned), 'enabling publishes the callable tools only');
  const effect = { asset_path: '/Game/Test/GE_Burn', settings: { duration_policy: 'HasDuration', duration: 5, granted_tags: ['Fixture.State.Stunned'] } };
  t.assert(!(await call('create_gameplay_effect', effect)).isError && calls.includes('create_gameplay_effect'), 'a create call reaches the editor transport');
  const before = calls.length;
  t.assert((await call('modify_gameplay_effect', { asset_path: '/Game/Test/GE_Burn', settings: { cooldown_effect: null } })).isError === true && calls.length === before,
    'an ability setting on an effect is refused before the transport');
  t.assert((await call('call_tool', { tool: 'create_gameplay_ability', arguments: { asset_path: '/Game/Test/GA_X' } })).isError === true && calls.length === before,
    'the read dispatcher refuses a create call');
  t.assert((await call('describe_tool', { tool: planned })).isError === true, 'the planned tool has no dispatcher entry');
} catch (error) {
  t.assert(false, 'official SDK GAS lifecycle', error.stack);
} finally {
  await client.close();
  await app.server.close();
  cleanupCanonicalScratchRoot(scratch, prefix);
}
t.summary();
process.exit(t.failed > 0 ? 1 : 0);
