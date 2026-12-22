#!/usr/bin/env node
// Runs the World map fixture on an already staged and built owned host: author a
// map, then read it back in a second editor process. Contract and cases:
// docs/world-fixture-native.md. Exit 0 only when every expectation holds.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { isCliEntry } from './cli-entry.mjs';
import { createProcessRunner } from './deployment/process-runner.mjs';
import { parseAutomationReport } from './native-test-report.mjs';
import { prepareOwnedHostRuntime, validateOwnedHostIsolation } from './prepare-fixture-host.mjs';
import { main as runNative, stripBom } from './run-native-tests.mjs';

export const WORLD_CASES = Object.freeze({
  author: 'UEMCP.WorldMapFixture.AuthorMap',
  reload: 'UEMCP.WorldMapFixture.ReloadAndReadOracle',
});
const id = () => randomBytes(16).toString('hex');
const digest = path => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : null;

/** Compares one single-case report with what that step must produce. Returns problems. */
export function checkWorldStep(report, { name, error = null }) {
  const problems = [];
  if (report.tests.length !== 1 || report.tests[0].path !== name) {
    return [`expected only ${name}, got ${report.tests.map(test => test.path).join(', ') || 'no tests'}`];
  }
  const [test] = report.tests;
  if (test.skips.length) problems.push(`${name} was skipped`);
  if (error === null) {
    if (test.state !== 'Success' || test.errors.length) problems.push(`${name} did not pass: ${test.errors.join(' | ') || test.state}`);
  } else if (test.state === 'Success' || !test.errors.some(text => text.includes(error))) {
    problems.push(`${name} should fail with "${error}", got ${test.state}: ${test.errors.join(' | ')}`);
  }
  return problems;
}

export async function runWorldFixture({ outputRoot, reportRoot, timeoutMs = 900000, native = runNative }) {
  outputRoot = resolve(outputRoot);
  reportRoot = resolve(reportRoot);
  const { engine } = validateOwnedHostIsolation({ outputRoot });
  const host = join(outputRoot, 'host');
  const supported = engine.build.MajorVersion === 5 && engine.build.MinorVersion === 6;
  const run = id();
  const stage = id();
  const saved = join(host, 'Saved/UEMCPWorld', run);
  const map = join(host, 'Content/__UEMCPWorld', run, 'L_PlacedActors.umap');
  const processes = createProcessRunner({ defaultOutputLimitBytes: 8 * 1024 * 1024 });
  mkdirSync(reportRoot, { recursive: true });
  mkdirSync(saved, { recursive: true });

  // Unreal's project directory ends in a slash, and FPaths::IsSamePath compares it.
  const projectDir = `${host.replaceAll('\\', '/')}/`;
  async function step(label, phase, { authority = true, error = null } = {}) {
    const attempt = id();
    if (authority) {
      writeFileSync(join(saved, `${phase}.authority.json`), JSON.stringify({
        schema: 'owned-world-authority-v1', run_id: run, stage_id: stage, attempt_id: attempt, phase, project_dir: projectDir,
      }));
    }
    const runtime = prepareOwnedHostRuntime({ outputRoot });
    const reportDir = join(reportRoot, label);
    const extra = [...runtime.args, `-UEMCPWorldRun=${run}`, `-UEMCPWorldStage=${stage}`,
      `-UEMCPWorldAttempt=${attempt}`, `-UEMCPWorldPhase=${phase}`];
    const code = await native(['--uproject', join(host, 'UEMCPFixture.uproject'), '--engine-root', engine.root,
      '--filter', WORLD_CASES[phase], '--timeout-ms', String(timeoutMs), '--report-dir', reportDir,
      ...extra.flatMap(arg => ['--extra-arg', arg])], {
      runner: { run: (file, args, options) => processes.run(file, args, { ...options, env: runtime.env }) },
    });
    const index = join(reportDir, 'index.json');
    if (!existsSync(index)) return { label, problems: [`no test report (runner exit ${code})`] };
    const problems = checkWorldStep(parseAutomationReport(JSON.parse(stripBom(readFileSync(index, 'utf8')))), { name: WORLD_CASES[phase], error });
    if ((code === 0) !== (error === null)) problems.push(`unexpected runner exit ${code}`);
    return { label, problems };
  }

  const steps = [];
  const record = async (...args) => { const result = await step(...args); steps.push(result); return result.problems.length === 0; };
  if (!supported) {
    const error = 'Unsupported World fixture engine';
    await record('author-unsupported', 'author', { error });
    await record('reload-unsupported', 'reload', { error });
    if (existsSync(map)) steps.push({ label: 'no map written', problems: ['an unsupported engine wrote a map'] });
  } else {
    await record('author-without-authority', 'author', { authority: false, error: 'owned World authority' });
    if (existsSync(map)) steps.push({ label: 'refusal writes nothing', problems: ['a refused author run wrote a map'] });
    if (await record('author', 'author')) {
      const authored = digest(map);
      if (!authored) steps.push({ label: 'authored map', problems: [`missing ${map}`] });
      await record('reload', 'reload');
      await record('author-again', 'author', { error: 'Refusing existing owned World' });
      if (digest(map) !== authored) steps.push({ label: 'map unchanged', problems: ['the authored map changed after it was saved'] });
    }
  }
  const result = { engine: engine.build, supported, run, steps, mapSha256: digest(map), passed: steps.every(entry => entry.problems.length === 0) };
  writeFileSync(join(reportRoot, 'world-fixture.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}

if (isCliEntry(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const outputRoot = value('--output-root');
  const reportRoot = value('--report-dir');
  if (!outputRoot || !reportRoot) {
    console.error('Usage: node server/run-world-fixture.mjs --output-root <built stage> --report-dir <fresh dir> [--timeout-ms <n>]');
    process.exitCode = 2;
  } else {
    runWorldFixture({ outputRoot, reportRoot, ...(value('--timeout-ms') ? { timeoutMs: Number(value('--timeout-ms')) } : {}) }).then(result => {
      for (const { label, problems } of result.steps) process.stdout.write(`${problems.length ? 'FAIL' : 'PASS'} ${label}${problems.length ? `: ${problems.join('; ')}` : ''}\n`);
      process.exitCode = result.passed ? 0 : 1;
    }, error => { console.error(error.message); process.exitCode = 2; });
  }
}
