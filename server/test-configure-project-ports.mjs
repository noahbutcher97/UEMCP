import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import net from 'node:net';
import { AUTO_PORT_MIN, AUTO_PORT_MAX, configureProjectPorts as configure, setIniPort } from './configure-project-ports.mjs';
import { readProjectTransport, iniPort } from './project-transport.mjs';
import { TestRunner, createCanonicalScratchRoot, cleanupCanonicalScratchRoot } from './test-helpers.mjs';
function configureProjectPorts(options, dependencies) {
  return configure(options, { netsh: null, ...dependencies });
}

async function bindFreePort(start, end) {
  for (let port = start; port <= end; port++) {
    const server = net.createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      return server;
    } catch (error) {
      if (!['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('No free loopback port for test');
}

function checkAutomatic(ports) {
  for (const port of Object.values(ports)) {
    assert(port >= 41000 && port <= 46999);
    assert(port < 49152);
    assert(![55558, 30010].includes(port));
  }
}

const t = new TestRunner('Project port setup');
const prefix = 'uemcp-port-setup-'; const scratch = createCanonicalScratchRoot(prefix);
let seq = 0;
function fixture() {
  const root = join(scratch, String(seq++)); mkdirSync(root);
  const targetsPath = join(root, '.uemcp-targets.json');
  writeFileSync(targetsPath, JSON.stringify({ version: 1, profiles: { curated: [] }, targets: {}, retained: true }));
  const projects = ['A', 'B'].map(name => {
    const projectRoot = join(root, name); mkdirSync(join(projectRoot, 'Config'), { recursive: true });
    const uprojectPath = join(projectRoot, `${name}.uproject`); writeFileSync(uprojectPath, '{}');
    writeFileSync(join(projectRoot, 'Config/DefaultRemoteControl.ini'), '; retain this comment\r\n[Other]\r\nValue=keep\r\n');
    return { uprojectPath, projectRoot };
  });
  return { root, targetsPath, projects };
}
async function check(name, fn) { try { await fn(); t.assert(true, name); } catch (e) { t.assert(false, name, e.stack); } }
try {
  await check('BOM config updates replace the existing key and preserve other sections', () => {
    const result = setIniPort('\uFEFF[UEMCP]\r\nTcpPort=12345\r\n[Other]\r\nValue=keep\r\n', 'UEMCP', 'TcpPort', 12346);
    assert.equal(iniPort(result, 'UEMCP', 'TcpPort'), 12346);
    assert(result.startsWith('\uFEFF')); assert(result.includes('Value=keep'));
  });
  await check('normal setup assigns persistent distinct ports and preserves unrelated config', async () => {
    const f = fixture(); const a = f.projects[0];
    const result = await configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath });
    assert.deepEqual(readProjectTransport(a.projectRoot).ports, result.ports);
    checkAutomatic(result.ports);
    assert.notEqual(result.ports.tcpPortCustom, result.ports.rcPort);
    assert.match(readFileSync(join(a.projectRoot, 'Config/DefaultRemoteControl.ini'), 'utf8'), /Value=keep/);
    const registry = JSON.parse(readFileSync(f.targetsPath)); assert.equal(registry.retained, true); assert.deepEqual(registry.profiles.curated, []);
  });
  await check('both Windows families contribute dynamic and excluded ranges across wraparound', async () => {
    const { projects: [a], targetsPath } = fixture();
    const outputs = {
      'int ipv4 show dynamicport tcp': 'Start Port : 46998\r\nNumber of Ports : 2\r\n',
      'int ipv4 show excludedportrange protocol=tcp': ' 41000   41001 *\r\n',
      'int ipv6 show dynamicport tcp': 'Start Port : 41002\nNumber of Ports : 2',
      'int ipv6 show excludedportrange protocol=tcp': ' 41004   41005',
    };
    const queries = [];
    const result = await configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath }, {
      randomOffset: size => size - 2,
      netsh(args) {
        queries.push(args.join(' '));
        return outputs[args.join(' ')];
      },
    });
    assert.deepEqual(queries.sort(), Object.keys(outputs).sort());
    checkAutomatic(result.ports);
    assert(Object.values(result.ports).every(port => port >= 41006 && port < 46998));
  });
  await check('a fully excluded range fails before writing settings', async () => {
    const { projects: [a], targetsPath } = fixture();
    await assert.rejects(configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath }, {
      netsh: args => args.includes('excludedportrange') ? '41000 46999 *' : '',
    }), /No unassigned transport port available/);
    assert.equal(existsSync(join(a.projectRoot, 'Config/DefaultUEMCP.ini')), false);
  });
  await check('failed Windows queries fall back and skip an occupied first candidate', async () => {
    const { projects: [a], targetsPath } = fixture();
    const occupied = await bindFreePort(AUTO_PORT_MIN, AUTO_PORT_MAX);
    try {
      const first = occupied.address().port;
      const result = await configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath }, {
        randomOffset: () => first - AUTO_PORT_MIN,
        netsh: () => { throw new Error('query failed'); },
      });
      checkAutomatic(result.ports);
      assert(!Object.values(result.ports).includes(first));
    } finally {
      occupied.close();
    }
  });
  await check('explicit ports outside the automatic range persist on repeat setup', async () => {
    const { projects: [a], targetsPath } = fixture();
    const opts = { uprojectPath: a.uprojectPath, targetsPath };
    const tcp = await bindFreePort(39001, 39999);
    const tcpPort = tcp.address().port;
    await new Promise(resolve => tcp.close(resolve));
    const http = await bindFreePort(40000, 40999);
    const pair = { tcpPort, httpPort: http.address().port };
    await new Promise(resolve => http.close(resolve));
    const result = await configureProjectPorts({ ...opts, ...pair });
    assert.deepEqual(result.ports, { tcpPortCustom: pair.tcpPort, rcPort: pair.httpPort });
    assert.deepEqual((await configureProjectPorts(opts)).ports, result.ports);
  });
  await check('repeated setup preserves ports and file bytes', async () => {
    const f = fixture(), a = f.projects[0]; const opts = { uprojectPath: a.uprojectPath, targetsPath: f.targetsPath };
    const first = await configureProjectPorts(opts); const bytes = readFileSync(join(a.projectRoot, 'Config/DefaultRemoteControl.ini'));
    const second = await configureProjectPorts(opts); assert.deepEqual(first.ports, second.ports);
    assert.deepEqual(bytes, readFileSync(join(a.projectRoot, 'Config/DefaultRemoteControl.ini')));
  });
  await check('concurrent setup serializes allocation and retains both registrations', async () => {
    const f = fixture(); const results = await Promise.all(f.projects.map(p => configureProjectPorts({ uprojectPath: p.uprojectPath, targetsPath: f.targetsPath })));
    assert.equal(new Set(results.flatMap(r => Object.values(r.ports))).size, 4);
    assert.equal(Object.keys(JSON.parse(readFileSync(f.targetsPath)).targets).length, 2);
  });
  await check('registration failure rolls back only the setup config changes', async () => {
    const f = fixture(), a = f.projects[0]; const path = join(a.projectRoot, 'Config/DefaultRemoteControl.ini'); const original = readFileSync(path);
    await assert.rejects(configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath }, { register: () => { throw new Error('registration failed'); } }), /registration failed/);
    assert.deepEqual(readFileSync(path), original); assert.equal(existsSync(join(a.projectRoot, 'Config/DefaultUEMCP.ini')), false);
  });
  await check('invalid explicit port pairs are rejected without writes', async () => {
    const f = fixture(), a = f.projects[0];
    await assert.rejects(configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath, tcpPort: 0, httpPort: 0 }), /Invalid explicit transport port pair/);
    assert.equal(existsSync(join(a.projectRoot, 'Config/DefaultUEMCP.ini')), false);
  });
  await check('copied config receives a new pair and explicit managed collisions fail closed', async () => {
    const f = fixture(), [a, b] = f.projects;
    const first = await configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath });
    for (const name of ['DefaultUEMCP.ini', 'DefaultRemoteControl.ini']) writeFileSync(join(b.projectRoot, 'Config', name), readFileSync(join(a.projectRoot, 'Config', name)));
    await assert.rejects(configureProjectPorts({ uprojectPath: b.uprojectPath, targetsPath: f.targetsPath,
      tcpPort: first.ports.tcpPortCustom, httpPort: first.ports.rcPort }), /already assigned/);
    const second = await configureProjectPorts({ uprojectPath: b.uprojectPath, targetsPath: f.targetsPath });
    assert.equal(new Set([...Object.values(first.ports), ...Object.values(second.ports)]).size, 4);
  });
  await check('saved HTTP override follows persistent setup settings', async () => {
    const f = fixture(), a = f.projects[0];
    mkdirSync(join(a.projectRoot, 'Saved/Config/WindowsEditor'), { recursive: true });
    const path = join(a.projectRoot, 'Saved/Config/WindowsEditor/RemoteControl.ini');
    writeFileSync(path, '[/Script/RemoteControlCommon.RemoteControlSettings]\nRemoteControlHttpServerPort=30010\n');
    const result = await configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath });
    assert.deepEqual(readProjectTransport(a.projectRoot).ports, result.ports);
    assert(readFileSync(path, 'utf8').includes(`RemoteControlHttpServerPort=${result.ports.rcPort}`));
  });
  await check('saved config junction escape is rejected and outside bytes are preserved', async () => {
    const f = fixture(), [a, b] = f.projects;
    mkdirSync(join(a.projectRoot, 'Saved/Config'), { recursive: true });
    symlinkSync(join(b.projectRoot, 'Config'), join(a.projectRoot, 'Saved/Config/WindowsEditor'), process.platform === 'win32' ? 'junction' : 'dir');
    const path = join(b.projectRoot, 'Config/RemoteControl.ini');
    writeFileSync(path, '[Other]\nValue=keep\n'); const original = readFileSync(path);
    await assert.rejects(configureProjectPorts({ uprojectPath: a.uprojectPath, targetsPath: f.targetsPath }), /escapes/);
    assert.deepEqual(readFileSync(path), original);
    assert.equal(existsSync(join(a.projectRoot, 'Config/DefaultUEMCP.ini')), false);
  });
} finally { cleanupCanonicalScratchRoot(scratch, prefix); }
process.exit(t.summary());
