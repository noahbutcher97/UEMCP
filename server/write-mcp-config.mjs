// write-mcp-config.mjs — render .mcp.json from the repo template.
//
// Why this exists: setup-uemcp.bat used to inline this as a `node -e` one-liner.
// That string had to survive CMD quoting *and* JS escaping at once, which is how
// a `\n` ended up splitting the .bat line in half. Logic that needs escapes
// belongs in a file, where it can also be unit-tested.
//
// The merge behaviour is the point: the config is rendered from the template, so
// a wholesale write silently discarded every unrelated MCP server the user had
// configured whenever they onboarded a second project.
//
// Usage: node write-mcp-config.mjs <templatePath> <targetPath> <repoPathFwd>
// Env: SETUP_ENV_MODE=1 plus PROJECT_ROOT_FWD / PROJECT_NAME for env-mode attach.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isCliEntry } from './cli-entry.mjs';

export const REPO_PATH_PLACEHOLDER = '<UEMCP_REPO_PATH>';

/**
 * Merge a rendered template over any pre-existing config.
 *
 * Entries the template defines win (onboarding is authoritative for uemcp);
 * every other server the user had is preserved.
 *
 * @param {object} rendered parsed template, already path-substituted
 * @param {object|null} prior parsed existing .mcp.json, or null when absent/unreadable
 * @returns {object} the config to write
 */
export function mergeMcpConfig(rendered, prior) {
  if (!prior || typeof prior !== 'object' || !prior.mcpServers) return rendered;
  return {
    ...prior,
    ...rendered,
    mcpServers: { ...prior.mcpServers, ...rendered.mcpServers },
  };
}

/**
 * Parse an existing config defensively. A malformed file must not abort
 * onboarding — the template alone is still a valid result.
 *
 * @param {string} targetPath
 * @returns {object|null}
 */
export function readPriorConfig(targetPath) {
  try {
    if (!existsSync(targetPath)) return null;
    return JSON.parse(readFileSync(targetPath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {string} templateText
 * @param {string} repoPathFwd forward-slash repo path substituted into the template
 * @param {{envMode?: boolean, projectRootFwd?: string, projectName?: string}} [opts]
 */
export function renderTemplate(templateText, repoPathFwd, opts = {}) {
  const substituted = templateText.split(REPO_PATH_PLACEHOLDER).join(repoPathFwd);
  const parsed = JSON.parse(substituted);
  const uemcp = parsed?.mcpServers?.uemcp;
  if (uemcp && opts.envMode) {
    const env = uemcp.env || (uemcp.env = {});
    env.UEMCP_PROJECT_ATTACH_MODE = 'env';
    if (opts.projectRootFwd) env.UNREAL_PROJECT_ROOT = opts.projectRootFwd;
    if (opts.projectName) env.UNREAL_PROJECT_NAME = opts.projectName;
  }
  return parsed;
}

/**
 * Whether Claude Code settings already approve the project's uemcp server.
 * Read-only: approval is the user's to give, so setup reports it and never
 * writes it. An approval saved in the workspace counts only once the user
 * trusts that folder; one in the user's own settings always counts.
 *
 * @param {string} workspaceRoot folder that holds .mcp.json
 * @param {{home?: string, configDir?: string}} [where] configDir is CLAUDE_CONFIG_DIR, when set
 * @returns {'approved'|'disabled'|'untrusted'|'pending'}
 */
export function projectServerApproval(workspaceRoot, { home, configDir } = { home: homedir(), configDir: process.env.CLAUDE_CONFIG_DIR }) {
  const load = path => {
    const file = readPriorConfig(path);
    return file && typeof file === 'object' ? file : {};
  };
  const user = load(configDir ? join(configDir, 'settings.json') : join(home, '.claude', 'settings.json'));
  // Highest precedence first.
  const workspace = ['settings.local.json', 'settings.json'].map(name => load(join(workspaceRoot, '.claude', name)));
  const names = (file, key) => Array.isArray(file[key]) && file[key].includes('uemcp');
  if ([...workspace, user].some(file => names(file, 'disabledMcpjsonServers'))) return 'disabled';
  const approves = files => files.some(file => names(file, 'enabledMcpjsonServers'))
    || files.map(file => file.enableAllProjectMcpServers).find(value => typeof value === 'boolean') === true;
  const trusted = workspaceTrusted(load(join(configDir || home, '.claude.json')), workspaceRoot);
  if (approves(trusted ? [...workspace, user] : [user])) return 'approved';
  return !trusted && approves([...workspace, user]) ? 'untrusted' : 'pending';
}

/** Whether Claude Code's own state says the user accepted this folder. */
function workspaceTrusted(state, workspaceRoot) {
  const identity = path => {
    const full = resolve(path).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  const wanted = identity(workspaceRoot);
  return Object.entries(state.projects ?? {})
    .some(([path, project]) => identity(path) === wanted && project?.hasTrustDialogAccepted === true);
}

/** What the user has to do about approval, or null when nothing is left. */
export function approvalNotice(state, workspaceRoot) {
  if (state === 'approved') return null;
  const file = join(workspaceRoot, '.claude', 'settings.local.json');
  if (state === 'disabled') {
    return `[WARN] Claude Code settings disable the uemcp server. Remove "uemcp" from "disabledMcpjsonServers" in the .claude settings files to use it.`;
  }
  if (state === 'untrusted') {
    return `[INFO] The uemcp server is approved in ${join(workspaceRoot, '.claude')}, but Claude Code has no saved trust for that folder, so the approval does not count yet.\n`
      + '       Open Claude Code there once and accept the folder trust prompt.';
  }
  return '[INFO] Claude Code has no saved approval for the uemcp server in its settings files.\n'
    + '       An interactive session asks once. Unattended and Remote Control sessions cannot ask, and start without uemcp.\n'
    + `       To approve it for them, trust the folder in Claude Code and add this line to ${file}:\n`
    + '         "enabledMcpjsonServers": ["uemcp"]';
}

function main() {
  const [templatePath, targetPath, repoPathFwd] = process.argv.slice(2);
  if (!templatePath || !targetPath || !repoPathFwd) {
    console.error('usage: node write-mcp-config.mjs <templatePath> <targetPath> <repoPathFwd>');
    process.exit(1);
  }
  const rendered = renderTemplate(readFileSync(templatePath, 'utf8'), repoPathFwd, {
    envMode: process.env.SETUP_ENV_MODE === '1',
    projectRootFwd: process.env.PROJECT_ROOT_FWD,
    projectName: process.env.PROJECT_NAME,
  });
  const merged = mergeMcpConfig(rendered, readPriorConfig(targetPath));
  writeFileSync(targetPath, JSON.stringify(merged, null, 2) + '\n');
  const kept = Object.keys(merged.mcpServers || {}).filter((k) => k !== 'uemcp');
  if (kept.length > 0) console.log(`Preserved existing MCP servers: ${kept.join(', ')}`);
  const workspaceRoot = dirname(targetPath);
  const notice = approvalNotice(projectServerApproval(workspaceRoot), workspaceRoot);
  if (notice) console.log(notice);
}

// Entry-point detection by resolved path, not suffix: the test file's name
// also ends with this module's filename, so a suffix check fires main() on
// import. Mirrors sync-plugin-helper.mjs.
if (isCliEntry(import.meta.url)) main();
