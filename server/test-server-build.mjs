// The server must identify the build it loaded, not only the manifest version.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { captureServerBuild, hashServerFiles } from './server-build.mjs';
import { TestRunner } from './test-helpers.mjs';

const t = new TestRunner('Server Build Identity Tests');
const root = mkdtempSync(join(tmpdir(), 'uemcp-server-build-'));
try {
  mkdirSync(join(root, 'server'));
  writeFileSync(join(root, 'manifest.json'), '{"version":"9.8.7"}');
  writeFileSync(join(root, 'tools.yaml'), 'tools: one\n');
  writeFileSync(join(root, 'server', 'a.mjs'), 'export const a = 1;\n');
  writeFileSync(join(root, 'server', 'test-a.mjs'), '// test\n');

  const describe = captureServerBuild(root);
  const first = describe();
  t.assert(first.version === '9.8.7' && /^[0-9a-f]{12}$/.test(first.build), 'reports the version and a build digest');
  t.assert(first.restartRequired === false && !('message' in first), 'an unchanged checkout needs no restart');

  writeFileSync(join(root, 'server', 'test-a.mjs'), '// another test\n');
  writeFileSync(join(root, 'server', 'a.mjs'), 'export const a = 1;\r\n');
  t.assert(describe().restartRequired === false, 'tests and line endings are not part of the build');

  writeFileSync(join(root, 'tools.yaml'), 'tools: two\n');
  const changed = describe();
  t.assert(changed.build === first.build && changed.buildOnDisk === hashServerFiles(root) && changed.restartRequired === true,
    'the same version with different tools is a different build, and the loaded one is still named');
  t.assert(captureServerBuild(root)().build !== first.build, 'a new process reports the new build');
  t.assert(captureServerBuild(join(root, 'absent'))().restartRequired === false, 'unreadable files are unknown, not changed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
process.exit(t.summary());
