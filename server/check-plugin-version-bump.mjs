#!/usr/bin/env node
// check-plugin-version-bump.mjs — CI gate for the plugin versioning convention.
//
// CLAUDE.md §Plugin versioning convention: every deploy-visible change under
// plugin/UEMCP/ must bump manifest.json `version` and UEMCP.uplugin `Version`
// (integer) / `VersionName` in lockstep. test-plugin-manifest.mjs checks that
// the two files agree with each other, but nothing checked that a plugin change
// came WITH a bump: 48 plugin commits shipped on 1.0.24 between 2026-11-07 and
// 2026-11-30, and sync-plugin.bat's version-keyed cache bust never fired for
// them. This gate closes that hole; the deploy marker's structureHash is the
// second line of defence for changes that still slip through.
//
// Run: node server/check-plugin-version-bump.mjs <baseRef>
//   Compares the working tree's HEAD against <baseRef> (a commit the caller
//   has fetched). Tree diff, not merge-base, so a shallow single-commit fetch
//   of the base is enough.
// Exit: 0 = no plugin change, or plugin change with a valid bump
//       1 = plugin change without a valid bump, or the check could not run

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_PREFIX = 'plugin/UEMCP/';
const UPLUGIN_PATH = 'plugin/UEMCP/UEMCP.uplugin';

/** Paths under plugin/UEMCP/ that sync-plugin.bat would deploy. */
export function deployVisiblePluginChanges(changedPaths) {
  return changedPaths
    .map((p) => p.replace(/\\/g, '/'))
    .filter((p) => p.startsWith(PLUGIN_PREFIX))
    .filter((p) => !/\/(Binaries|Intermediate)\//.test(p));
}

/**
 * Pure verdict. `base`/`head` are { manifestVersion, upluginVersion,
 * upluginVersionName }. Returns { ok, reason, problems[] }.
 */
export function evaluateVersionBump({ changedPaths, base, head }) {
  const pluginChanges = deployVisiblePluginChanges(changedPaths);
  if (pluginChanges.length === 0) {
    return { ok: true, reason: 'no-plugin-change', problems: [], pluginChanges };
  }
  const problems = [];
  if (head.manifestVersion === base.manifestVersion) {
    problems.push(`manifest.json version is still ${head.manifestVersion}`);
  }
  if (!(Number.isInteger(head.upluginVersion) && head.upluginVersion > base.upluginVersion)) {
    problems.push(`UEMCP.uplugin Version must increase (base ${base.upluginVersion}, head ${head.upluginVersion})`);
  }
  if (head.upluginVersionName !== head.manifestVersion) {
    problems.push(`UEMCP.uplugin VersionName ${head.upluginVersionName} must equal manifest.json version ${head.manifestVersion}`);
  }
  return problems.length === 0
    ? { ok: true, reason: 'bumped', problems, pluginChanges }
    : { ok: false, reason: 'missing-bump', problems, pluginChanges };
}

function git(args) {
  return execFileSync('git', ['-C', REPO_ROOT, ...args], { encoding: 'utf8' });
}

function versionsAt(ref) {
  const read = (path) => JSON.parse(git(['show', `${ref}:${path}`]));
  const manifest = read('manifest.json');
  const uplugin = read(UPLUGIN_PATH);
  return {
    manifestVersion: String(manifest.version ?? ''),
    upluginVersion: Number(uplugin.Version),
    upluginVersionName: String(uplugin.VersionName ?? ''),
  };
}

function main() {
  const baseRef = process.argv[2];
  if (!baseRef) {
    console.error('Usage: node check-plugin-version-bump.mjs <baseRef>');
    process.exit(1);
  }
  let verdict;
  try {
    const changedPaths = git(['diff', '--name-only', baseRef, 'HEAD', '--', 'plugin/UEMCP'])
      .split('\n').map((s) => s.trim()).filter(Boolean);
    verdict = evaluateVersionBump({ changedPaths, base: versionsAt(baseRef), head: versionsAt('HEAD') });
  } catch (e) {
    console.error(`[ERROR] could not compare against ${baseRef}: ${e.message}`);
    process.exit(1);
  }
  if (verdict.reason === 'no-plugin-change') {
    console.log('OK no deploy-visible plugin change; no version bump required.');
    process.exit(0);
  }
  console.log(`${verdict.pluginChanges.length} deploy-visible plugin file(s) changed since ${baseRef}.`);
  if (verdict.ok) {
    console.log('OK plugin version bumped.');
    process.exit(0);
  }
  for (const p of verdict.problems) console.error(`[ERROR] ${p}`);
  console.error('Plugin changes need a version bump: increment manifest.json "version", UEMCP.uplugin "Version" and "VersionName" (lockstep), and EXPECTED_* in server/test-plugin-manifest.mjs.');
  process.exit(1);
}

if (isCliEntry(import.meta.url)) main();
