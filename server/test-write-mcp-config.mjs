// test-write-mcp-config.mjs — pure-function tests for .mcp.json rendering + merge.
//
// The merge is the load-bearing part: onboarding renders the config from the
// repo template, so a wholesale write drops every unrelated MCP server the user
// configured. These assertions pin that behaviour down.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  approvalNotice,
  projectServerApproval,
  mergeMcpConfig,
  readPriorConfig,
  renderTemplate,
  REPO_PATH_PLACEHOLDER,
} from './write-mcp-config.mjs';
import { TestRunner } from './test-helpers.mjs';

const t = new TestRunner('write-mcp-config');

const TEMPLATE = JSON.stringify({
  mcpServers: {
    uemcp: {
      command: 'node',
      args: [`${REPO_PATH_PLACEHOLDER}/server/server.mjs`],
      env: { UNREAL_TCP_TIMEOUT_MS: '10000' },
    },
  },
}, null, 2);

// ── renderTemplate ───────────────────────────────────────────────
{
  const rendered = renderTemplate(TEMPLATE, 'D:/Repo/UEMCP');
  t.assert(rendered.mcpServers.uemcp.args[0] === 'D:/Repo/UEMCP/server/server.mjs',
    'repo path placeholder substituted');
  t.assert(rendered.mcpServers.uemcp.env.UEMCP_PROJECT_ATTACH_MODE === undefined,
    'attach mode absent without env mode');

  const envMode = renderTemplate(TEMPLATE, 'D:/Repo/UEMCP', {
    envMode: true, projectRootFwd: 'D:/Proj', projectName: 'Proj',
  });
  const env = envMode.mcpServers.uemcp.env;
  t.assert(env.UEMCP_PROJECT_ATTACH_MODE === 'env', 'env mode sets attach mode');
  t.assert(env.UNREAL_PROJECT_ROOT === 'D:/Proj', 'env mode sets project root');
  t.assert(env.UNREAL_PROJECT_NAME === 'Proj', 'env mode sets project name');
  t.assert(env.UNREAL_TCP_TIMEOUT_MS === '10000', 'env mode preserves template env');
}

// ── mergeMcpConfig ───────────────────────────────────────────────
{
  const rendered = renderTemplate(TEMPLATE, 'D:/Repo/UEMCP');

  t.assert(mergeMcpConfig(rendered, null).mcpServers.uemcp !== undefined,
    'no prior config yields the rendered template');

  const prior = {
    mcpServers: {
      uemcp: { command: 'node', args: ['stale.mjs'] },
      'jira-bridge': { command: 'node', args: ['jira.mjs'] },
      'perforce-bridge': { command: 'node', args: ['p4.mjs'] },
    },
  };
  const merged = mergeMcpConfig(rendered, prior);
  t.assert(merged.mcpServers['jira-bridge'] !== undefined
    && merged.mcpServers['perforce-bridge'] !== undefined,
    'unrelated MCP servers survive onboarding');
  t.assert(merged.mcpServers.uemcp.args[0] === 'D:/Repo/UEMCP/server/server.mjs',
    'onboarding is authoritative for the uemcp entry');
  t.assert(Object.keys(merged.mcpServers).length === 3, 'no servers dropped or duplicated');

  // Non-mcpServers top-level keys are user data too.
  const withExtras = mergeMcpConfig(rendered, { ...prior, someOtherKey: { a: 1 } });
  t.assert(withExtras.someOtherKey?.a === 1, 'unrelated top-level keys survive');

  // A prior file with no mcpServers is not a merge source.
  t.assert(mergeMcpConfig(rendered, { unrelated: true }).mcpServers.uemcp !== undefined,
    'prior without mcpServers falls back to rendered');
}

// ── readPriorConfig: malformed input must not abort onboarding ────
{
  const dir = mkdtempSync(join(tmpdir(), 'uemcp-mcpcfg-'));
  try {
    const missing = join(dir, 'absent.json');
    t.assert(readPriorConfig(missing) === null, 'absent file reads as null');

    const bad = join(dir, 'bad.json');
    writeFileSync(bad, '{ this is not json');
    t.assert(readPriorConfig(bad) === null, 'malformed file reads as null rather than throwing');

    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify({ mcpServers: { other: {} } }));
    t.assert(readPriorConfig(good)?.mcpServers?.other !== undefined, 'valid file parses');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── approval: setup reports it, and never grants it ───────────────
{
  const root = mkdtempSync(join(tmpdir(), 'uemcp-mcpcfg-'));
  try {
    const home = join(root, 'home');
    const local = join(root, '.claude', 'settings.local.json');
    const approval = () => projectServerApproval(root, { home, configDir: undefined });
    const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };
    t.assert(approval() === 'pending', 'no settings means approval is pending');
    const notice = approvalNotice('pending', root);
    t.assert(notice.includes('"enabledMcpjsonServers": ["uemcp"]') && notice.includes(local), 'the notice names the setting and its file');
    t.assert(!existsSync(local), 'checking does not write an approval');
    write(local, { enabledMcpjsonServers: ['other'] });
    t.assert(approval() === 'pending', 'approval for another server does not count');
    write(local, { enabledMcpjsonServers: ['uemcp'] });
    t.assert(approval() === 'untrusted' && /trust/.test(approvalNotice('untrusted', root)), 'an approval in a folder the user has not trusted does not count yet');
    const userSettings = join(home, '.claude', 'settings.json');
    write(userSettings, { enabledMcpjsonServers: ['uemcp'] });
    t.assert(approval() === 'approved', "an approval in the user's own settings needs no folder trust");
    write(userSettings, {});
    write(join(home, '.claude.json'), { projects: { [root]: { hasTrustDialogAccepted: true } } });
    t.assert(approval() === 'approved' && approvalNotice('approved', root) === null, 'a saved approval in a trusted folder needs no notice');
    write(userSettings, { enableAllProjectMcpServers: true });
    write(local, { enableAllProjectMcpServers: false });
    t.assert(approval() === 'pending', "a trusted folder's own setting overrides the user's");
    write(userSettings, { disabledMcpjsonServers: ['uemcp'] });
    write(local, { enabledMcpjsonServers: ['uemcp'] });
    t.assert(approval() === 'disabled', 'a disabled server wins over an approval');
    const configDir = join(root, 'config');
    write(join(configDir, 'settings.json'), { enabledMcpjsonServers: ['uemcp'] });
    t.assert(projectServerApproval(root, { home, configDir }) === 'approved', 'CLAUDE_CONFIG_DIR replaces the home settings');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

process.exit(t.summary());
