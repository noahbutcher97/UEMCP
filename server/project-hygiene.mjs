import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

const SKIP_LITERALS = new Set([
  'engine', 'ue5', 'unrealprojects', 'unrealengine', 'plugins', 'source',
  'content', 'config', 'saved', 'game', 'unrealeditor', 'intermediate',
  'binaries', 'deriveddatacache', 'programs', 'restricted', 'platforms',
  'editor', 'build', 'target', 'public', 'private', 'default', 'local',
  'staged', 'cooked', 'tools', 'batchfiles',
  'fixture', 'fixtures', 'uemcpfixture',
  // Container folders that group checkouts or projects by role. Attachment
  // registers the project folder's parent because a wrapper folder can carry
  // the private name; a container like these names no project.
  'worktrees', 'worktree', 'tests', 'test', 'temp', 'tmp', 'projects',
  'project', 'samples', 'sample', 'examples', 'example', 'sandbox', 'scratch',
  'repos', 'documents', 'desktop',
]);

// Compare names without case, spaces, hyphens or underscores, so the default
// "Unreal Projects" folder and "Work-Trees" match their listed generic forms.
function genericKey(name) {
  return name.toLowerCase().replace(/[\s_-]+/g, '');
}

function isGenericName(name) {
  // Dot folders (.worktrees, .claude) belong to tools, never to a project.
  return name.startsWith('.') || SKIP_LITERALS.has(genericKey(name));
}

const VERSION_PATTERN = /^\d+(\.\d+)*$/;

export function resolveGitInfoPath(repoRoot, relPath) {
  const fallback = join(repoRoot || '', '.git', relPath || '');
  if (!repoRoot || !relPath) return fallback;

  try {
    const out = execFileSync('git', ['-C', repoRoot, 'rev-parse', '--git-path', relPath], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return isAbsolute(out) ? out : join(repoRoot, out);
  } catch {
    // Non-git test fixtures and fresh directories use the historical fallback.
  }

  return fallback;
}

export function registerProjectCodenames({
  projectRoot,
  repoRoot,
  stderr = process.stderr,
} = {}) {
  const result = { registered: [], skipped: [], warnings: [] };
  const root = projectRoot || '';
  if (!root || !repoRoot) return result;

  const norm = root.replace(/[\\\/]+$/, '');
  const parts = norm.split(/[\\\/]/).filter(Boolean);
  const candidates = [];
  if (parts.length >= 1) candidates.push(parts[parts.length - 1]);
  if (parts.length >= 2) candidates.push(parts[parts.length - 2]);

  return registerNames(candidates, repoRoot, 'known-test-targets.txt', stderr);
}

// Setup and sync receive the descriptor stem, which may differ from the folder.
export function registerDeploymentCodenames(repoRoot, descriptor, parent, stderr = process.stderr) {
  return registerNames([descriptor, parent], repoRoot, 'forbidden-tokens', stderr);
}

function registerNames(candidates, repoRoot, ledger, stderr) {
  const result = { registered: [], skipped: [], warnings: [] };
  const targetsPath = resolveGitInfoPath(repoRoot, 'info/' + ledger);
  const config = spawnSync('git', ['-C', repoRoot, 'config', '--local', '--no-includes', '-z', '--get-all', 'uemcp.publicProjectName'], {
    encoding: 'utf8', windowsHide: true,
  });
  const publicNames = new Set(config.status === 0 ? config.stdout.split('\0').map(name => name.toLowerCase()) : []);
  const existing = new Set();
  let existingText = '';
  if (existsSync(targetsPath)) {
    try {
      existingText = readFileSync(targetsPath, 'utf8');
      for (const line of existingText.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        existing.add(t.toLowerCase());
      }
    } catch (err) {
      const warning = `${ledger} read failed: ${err.message}`;
      result.warnings.push(warning);
      stderr.write(`[uemcp] WARN: ${warning}\n`);
    }
  }

  const toAdd = [];
  for (const c of candidates) {
    if (!c) continue;
    if (/^[a-z]:$/i.test(c) || VERSION_PATTERN.test(c) || isGenericName(c) || publicNames.has(c.toLowerCase())) {
      result.skipped.push(c);
      continue;
    }
    if (existing.has(c.toLowerCase())) continue;
    existing.add(c.toLowerCase());
    toAdd.push(c);
  }
  if (toAdd.length === 0) return result;

  try {
    mkdirSync(dirname(targetsPath), { recursive: true });
    let prefix = existingText && !existingText.endsWith('\n') ? '\n' : '';
    if (!existsSync(targetsPath)) {
      prefix = ledger === 'forbidden-tokens' ?
        '# Private project names and regex: rules for this checkout.\n' :
        '# .git/info/known-test-targets.txt\n' +
        '# Codenames captured by UEMCP project attachment.\n' +
        '# Auto-merged into .git/info/forbidden-tokens by .githooks/pre-commit.\n' +
        '# Per-checkout, untracked. Safe to delete.\n\n';
    }
    appendFileSync(targetsPath, prefix + toAdd.join('\n') + '\n', 'utf8');
    result.registered.push(...toAdd);
    for (const c of toAdd) stderr.write(`[uemcp] Registered project codename ${c} to ${ledger}\n`);
  } catch (err) {
    const warning = `${ledger} write failed: ${err.message}`;
    result.warnings.push(warning);
    stderr.write(`[uemcp] WARN: ${warning}\n`);
  }

  return result;
}
