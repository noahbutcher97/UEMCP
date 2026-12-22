import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { materialLiveEditorArgs, readMcpJson, requireMaterialLiveAllowlist, runMaterialLive, verifyLiveIdentity, materialMcpEnvelope, waitForListener } from './run-material-live.mjs';
import { openOwnedEditorSession } from './owned-editor-session.mjs';
import { runProjectIsolation } from './run-project-isolation.mjs';
import { TestRunner } from './test-helpers.mjs';
const t = new TestRunner('Material live runner contract');
const args = materialLiveEditorArgs({ project: 'D:/Owned/UEMCPFixture.uproject', runtime: { args: ['-UserDir=D:/Owned/User'] }, port: 43210, tcpPort: 43211, log: 'D:/Owned/live.log' });
t.assert(args.includes('-UEMCPTcpPort=43211') && args.includes('-UEMCPMaterialLive'), 'owned editor uses a dedicated TCP listener for the ownership handshake');
t.assert(args.some(arg => arg.includes('DefaultBindAddress=127.0.0.1')), 'owned HTTP listener binds loopback');
const section = '[/Script/RemoteControlCommon.RemoteControlSettings]:';
const rc = args.find(arg => arg.startsWith('-ini:RemoteControl:'))?.slice('-ini:RemoteControl:'.length).split(',');
t.assert(['RemoteControlHttpServerPort=43210', 'bAutoStartWebSocketServer=False', 'RemoteControlWebsocketServerBindAddress=127.0.0.1',
  'bAllowAnyRemoteFunctionCall=False'].every(setting => rc?.includes(section + setting)),
  'every RC override names its section, including the loopback bind and disabled WebSocket listener');
t.assert(args.includes('-RenderOffscreen') && !args.includes('-nullrhi'), 'HTTP editor renders offscreen because NullRHI disables Remote Control');
t.assert(args.includes('-UserDir=D:/Owned/User'), 'owned runtime paths reach editor launch');
for (const [label, response] of [ ['MCP error', { isError: true, content: [{ type: 'text', text: 'write rejected' }] }], ['malformed JSON', { content: [{ type: 'text', text: '{' }] }], ['missing result', {}] ]) {
  try { assert.throws(() => readMcpJson(response)); t.assert(true, `${label} cannot certify a successful tool call`); }
  catch (error) { t.assert(false, label, error.stack); }
}
t.assert(readMcpJson({ content: [{ type: 'text', text: '{"verified":true}' }] }).verified === true, 'real MCP text results decode');
for (const [label, identity] of [['wrong PID', { pid: 43, project: 'D:/Owned/UEMCPFixture.uproject' }], ['wrong project', { pid: 42, project: 'D:/Other/Other.uproject' }]]) {
  try { assert.throws(() => verifyLiveIdentity(identity, 'D:/Owned/UEMCPFixture.uproject', 42)); t.assert(true, `${label} cannot authorize live mutations`); }
  catch (error) { t.assert(false, label, error.stack); }
}
for (const settings of [{ allowAny: true, pythonEnabled: false }, { allowAny: false, pythonEnabled: true }]) {
  try { assert.throws(() => verifyLiveIdentity({ pid: 42, project: 'D:/Owned/UEMCPFixture.uproject', ...settings }, 'D:/Owned/UEMCPFixture.uproject', 42), /permissions/); t.assert(true, 'unrestricted execution settings cannot authorize the run'); }
  catch (error) { t.assert(false, 'permission assertion', error.stack); }
}
for (const dispatcher of ['call_tool', 'call_mutating_tool']) {
  const request = materialMcpEnvelope('set_material_parameter', { value: .7 }, { ok: true, tool: 'set_material_parameter', dispatcher });
  t.assert(request.name === dispatcher && request.arguments.tool === 'set_material_parameter' && request.arguments.arguments.value === .7, 'MCP request uses the server-described dispatcher and original arguments');
}
for (const descriptor of [{ ok: true, tool: 'wrong', dispatcher: 'call_tool' }, { ok: true, tool: 'set_material_parameter', dispatcher: 'unexpected' }]) {
  try { assert.throws(() => materialMcpEnvelope('set_material_parameter', {}, descriptor)); t.assert(true, 'invalid MCP description cannot redirect the request'); }
  catch (error) { t.assert(false, 'MCP description assertion', error.stack); }
}
const root = mkdtempSync(join(tmpdir(), 'uemcp-material-capability-'));
try {
  const engineRoot = join(root, 'engine');
  const outputRoot = join(root, 'stage');
  for (const run of [runMaterialLive, runProjectIsolation, openOwnedEditorSession]) {
    await assert.rejects(run({ engineRoot, outputRoot }), /requires an engine with the Remote Control function allowlist/);
    t.assert(!existsSync(outputRoot), `${run.name} refuses an unsupported engine before staging or launching`);
  }
  const header = join(engineRoot, 'Engine/Plugins/VirtualProduction/RemoteControl/Source/RemoteControlCommon/Public/RCAllowedRemoteFunctionCall.h');
  mkdirSync(dirname(header), { recursive: true });
  writeFileSync(header, '');
  assert.doesNotThrow(() => requireMaterialLiveAllowlist(engineRoot));
  t.assert(true, 'engine feature preflight recognizes the editor module header');
} finally {
  rmSync(root, { recursive: true });
}
const listener = createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const { port } = listener.address();
await new Promise(resolve => listener.close(resolve));
let checks = 0;
t.assert(await waitForListener(port, () => ++checks > 3, 5) === false && checks === 4, 'startup wait gives up when the editor exits or time runs out');
checks = 0;
const waiting = waitForListener(port, () => ++checks > 400, 5);
await new Promise(resolve => setTimeout(resolve, 50));
await new Promise(resolve => listener.listen(port, '127.0.0.1', resolve));
t.assert(await waiting === true && checks > 1, 'startup wait ends once the editor listens');
await new Promise(resolve => listener.close(resolve));
process.exit(t.summary());
