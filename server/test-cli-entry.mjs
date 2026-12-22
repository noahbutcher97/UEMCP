// A checkout reached through a directory junction must run the same commands as
// the real path. The entry guards used to compare unresolved paths, so a script
// started through a junction did nothing and exited 0.
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';
import { TestRunner, createCanonicalScratchRoot, cleanupCanonicalScratchRoot } from './test-helpers.mjs';

const t = new TestRunner('Command entry through a linked checkout');
const server = dirname(fileURLToPath(import.meta.url));
const prefix = 'uemcp-cli-entry-';
const root = createCanonicalScratchRoot(prefix);
const run = args => {
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 60_000 });
  return { status, stdout, stderr };
};

try {
  const linked = join(root, 'linked');
  symlinkSync(server, linked, 'junction');
  const compare = (script, args, expected) => {
    const direct = run([join(server, script), ...args]);
    const through = run([join(linked, script), ...args]);
    t.assert(expected(direct), `${script} ${args.join(' ')}: direct run answers`, JSON.stringify(direct).slice(0, 300));
    t.assert(JSON.stringify(direct) === JSON.stringify(through), `${script} ${args.join(' ')}: linked run answers the same`,
      JSON.stringify(through).slice(0, 300));
  };
  compare('run-native-tests.mjs', ['--help'], r => r.status === 0 && r.stdout.length > 0);
  compare('run-native-tests.mjs', ['--no-such-option'], r => r.status !== 0 && (r.stdout + r.stderr).includes('--no-such-option'));
  compare('verify-deploy.mjs', ['--no-such-option'], r => r.status !== 0 && (r.stdout + r.stderr).length > 0);

  const url = pathToFileURL(join(linked, 'run-native-tests.mjs')).href;
  const imported = run(['--input-type=module', '-e', `await import(${JSON.stringify(url)})`]);
  t.assert(imported.status === 0 && imported.stdout === '' && imported.stderr === '', 'importing the module leaves the command idle',
    JSON.stringify(imported));
  t.assert(!isCliEntry(import.meta.url, '') && !isCliEntry(import.meta.url, join(root, 'missing.mjs')),
    'no script path and a missing script path are not entries');

  const handRolled = readdirSync(server).filter(name => name.endsWith('.mjs') && !name.startsWith('test-') && name !== 'cli-entry.mjs')
    .filter(name => /if \(.*process\.argv\[1\]/.test(readFileSync(join(server, name), 'utf8')));
  t.assert(handRolled.length === 0, 'every command uses the shared entry check', handRolled.join(', '));
} finally {
  cleanupCanonicalScratchRoot(root, prefix);
}
process.exit(t.summary());
