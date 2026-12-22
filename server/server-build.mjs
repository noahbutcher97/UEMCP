// server-build.mjs — say which build of the server this process is running.
//
// The manifest version tracks plugin releases, so two checkouts with different
// tools can share it, and a long-lived process keeps running the code it loaded
// after the checkout moves on. Both have produced reports against the wrong
// build. This identifies the loaded files instead.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const isServerModule = (name) => name.endsWith('.mjs') && !/^(test-|_|live-smoke)/.test(name);

/** Digest of tools.yaml and the server modules, or null when unreadable. */
export function hashServerFiles(repoRoot) {
  try {
    const serverDir = join(repoRoot, 'server');
    const files = [
      join(repoRoot, 'tools.yaml'),
      ...readdirSync(serverDir).filter(isServerModule).sort().map((name) => join(serverDir, name)),
    ];
    const hash = createHash('sha256');
    for (const file of files) {
      // Line endings depend on the checkout, not on the build.
      hash.update(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).update('\0');
    }
    return hash.digest('hex').slice(0, 12);
  } catch {
    return null;
  }
}

function readVersion(repoRoot) {
  try {
    return JSON.parse(readFileSync(join(repoRoot, 'manifest.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

function readCommit(repoRoot) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', '--short=12', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true }).trim() || null;
  } catch {
    return null; // an archive without git history still has a build hash
  }
}

/**
 * Capture the running build once, at startup.
 *
 * @param {string} repoRoot
 * @returns {() => object} describes that build, and whether the files on disk have changed since
 */
export function captureServerBuild(repoRoot) {
  const loaded = Object.freeze({
    version: readVersion(repoRoot),
    commit: readCommit(repoRoot),
    build: hashServerFiles(repoRoot),
    startedAt: new Date().toISOString(),
  });
  return () => {
    const onDisk = hashServerFiles(repoRoot);
    const changed = loaded.build !== null && onDisk !== null && onDisk !== loaded.build;
    return {
      ...loaded,
      restartRequired: changed,
      ...(changed ? {
        buildOnDisk: onDisk,
        message: 'The server files changed after this process started. Restart the MCP server to use them.',
      } : {}),
    };
  };
}
