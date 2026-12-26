import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { changedClaudeSections, readClaudeUserStateGuard } from './claude-user-state-guard.mjs';
import { TestRunner } from './test-helpers.mjs';

const t = new TestRunner('Claude User State Guard Tests');
const root = mkdtempSync(join(tmpdir(), 'uemcp-claude-guard-'));
const path = join(root, '.claude.json');
const marker = 'uemcp-installed-contract-1234';
const base = () => ({
  pluginUsage: { example: 1 },
  mcpServers: { uemcp: { command: 'node', args: ['server.mjs'] } },
  projects: { 'C:/work': { mcpServers: {}, enabledMcpjsonServers: ['a'], lastCost: 1 } },
});
const read = async (document) => {
  writeFileSync(path, typeof document === 'string' ? document : JSON.stringify(document));
  return readClaudeUserStateGuard(path, marker);
};

try {
  const before = await read(base());

  const live = base();
  live.pluginUsage.example = 2;
  live.projects['C:/work'].lastCost = 2;
  live.projects['C:/new'] = { mcpServers: {}, enabledMcpjsonServers: [], hasTrustDialogAccepted: false };
  const afterLive = await read(live);
  t.assert(afterLive.digest === before.digest, 'counters and a newly opened folder leave the protected digest unchanged');
  t.assert(JSON.stringify(changedClaudeSections(before, afterLive)) === JSON.stringify(['pluginUsage', 'projects']), 'changed sections are named');

  const mutations = {
    'an edited user server': d => { d.mcpServers.uemcp.args = ['other.mjs']; },
    'an added user server': d => { d.mcpServers.extra = { command: 'x' }; },
    'a removed user server': d => { delete d.mcpServers.uemcp; },
    'an added project server': d => { d.projects['C:/work'].mcpServers.uemcp = { command: 'x' }; },
    'a new project with a server': d => { d.projects['C:/new'] = { mcpServers: { uemcp: { command: 'x' } } }; },
    'a changed project approval': d => { d.projects['C:/work'].enabledMcpjsonServers = []; },
    'a denied project server': d => { d.projects['C:/work'].disabledMcpjsonServers = ['uemcp']; },
    'the isolated root in a project entry': d => { d.projects[`C:/Temp/${marker.toUpperCase()}/workspace`] = {}; },
    'the isolated root in an unprotected section': d => { d.pluginUsage.path = `C:/Temp/${marker}`; },
  };
  for (const [label, mutate] of Object.entries(mutations)) {
    const document = base();
    mutate(document);
    t.assert((await read(document)).digest !== before.digest, `${label} changes the protected digest`);
  }

  const broken = await read('{"mcpServers":');
  t.assert(broken.digest.startsWith('unparsed:'), 'an unreadable document is hashed whole');
  t.assert((await read('{"mcpServers": ')).digest !== broken.digest, 'any change to an unreadable document is seen');

  writeFileSync(path, '{"half');
  const pending = readClaudeUserStateGuard(path, marker);
  setTimeout(() => writeFileSync(path, JSON.stringify(base())), 120);
  t.assert((await pending).digest === before.digest, 'a half-written file is read again');

  rmSync(path);
  t.assert((await readClaudeUserStateGuard(path, marker)).digest === 'absent', 'a missing file is reported as absent');
  let rejected = false;
  try { await readClaudeUserStateGuard(path, ''); } catch { rejected = true; }
  t.assert(rejected, 'an empty isolation marker is refused, because it would match every file');
} finally {
  rmSync(root, { recursive: true, force: true });
}

process.exitCode = t.summary();
