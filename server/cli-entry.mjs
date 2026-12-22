// cli-entry.mjs — whether a module is the script Node was started with.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * True when `moduleUrl` (the caller's import.meta.url) is the running script.
 *
 * Node resolves links in a module's own URL but leaves process.argv[1] as
 * typed. Comparing the two directly fails when the checkout is reached through
 * a directory junction or symlink: the script then does nothing and exits 0.
 */
export function isCliEntry(moduleUrl, scriptPath = process.argv[1]) {
  if (!scriptPath) return false;
  try {
    return realpathSync.native(scriptPath) === realpathSync.native(fileURLToPath(moduleUrl));
  } catch {
    return false; // `node -e`, or a script path that no longer exists
  }
}
