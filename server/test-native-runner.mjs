// test-native-runner.mjs — pure-helper tests for the native automation report
// parser plus the runner CLI's pure helpers (buildEditorCommand,
// resolveEngineRootForProject, parseRunnerArgs).
// Run: node test-native-runner.mjs
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTestProfile, sha256 } from './execution-manifest.mjs';
import { listEditorProcesses } from './editor-processes.mjs';
import { createProcessRunner } from './deployment/process-runner.mjs';
import { TestRunner } from './test-helpers.mjs';
import { parseAutomationReport, summarizeReport, reportExitCode } from './native-test-report.mjs';
import { buildEditorCommand, resolveEngineRootForProject, parseRunnerArgs, stripBom, loadReport, applyExtraArgs, main, resolvePluginBinary } from './run-native-tests.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = name => JSON.parse(readFileSync(join(here, 'fixtures', 'native-tests', name), 'utf8'));
const t = new TestRunner('native-test-runner');

const ok = parseAutomationReport(fixture('index.sample.json'));
t.assert(ok.total === 16, 'sample report has 16 tests', `got ${ok.total}`);
t.assert(ok.tests.every(x => x.path.startsWith('UEMCP.')), 'every test path is prefixed UEMCP.');
t.assert(reportExitCode(ok) === 0, 'exit code follows the sample outcome', 'sample report is all-pass so the exit code is 0');

const bad = parseAutomationReport(fixture('index.failing.json'));
t.assert(bad.failed === 1 && bad.passed === 1, 'failing fixture counts one pass and one fail');
t.assert(bad.tests.find(x => x.state === 'Fail').errors.length === 1, 'failing test carries its error message');
t.assert(reportExitCode(bad) === 1, 'any failure exits 1');
t.assert(summarizeReport(bad).some(l => l.startsWith('FAIL UEMCP.')), 'summary marks the failing test');

const empty = parseAutomationReport(fixture('index.empty.json'));
t.assert(empty.total === 0 && reportExitCode(empty) === 4, 'zero tests exits 4, never 0');

// Labelled skips (addendum C): a PASS that also recorded a `skipped:` info
// entry must surface in both the parse and the printed summary, without
// disturbing the exit code or an all-pass fixture's unrelated output.
const skips = parseAutomationReport(fixture('index.skips.json'));
const skippedTest = skips.tests.find(x => x.path === 'UEMCP.AssetEditorCapture.CaptureAssetEditor');
t.assert(
  Array.isArray(skippedTest?.skips) && skippedTest.skips.length === 1
    && skippedTest.skips[0].startsWith('skipped:'),
  'parseAutomationReport exposes a labelled skip on the test that recorded one',
);
const skipsSummary = summarizeReport(skips);
t.assert(
  skipsSummary.some(l => l === `PASS ${skippedTest.path} (skip: ${skippedTest.skips[0]})`),
  'the PASS line for a labelled-skip test carries the skip message',
);
t.assert(skipsSummary.includes('Labelled skips: 1'), 'the closing line counts the one labelled skip');
t.assert(!summarizeReport(ok).some(l => l.startsWith('Labelled skips:')), 'an all-pass fixture with no skips prints no Labelled skips line');

let threw = null;
try { parseAutomationReport({ nope: true }); } catch (e) { threw = e; }
t.assert(threw && threw.code === 'REPORT_SCHEMA_UNKNOWN', 'unknown schema throws REPORT_SCHEMA_UNKNOWN');

const cmd = buildEditorCommand({ engineRoot: 'C:/UE', uprojectPath: 'D:/P/P.uproject', filter: 'UEMCP', reportDir: 'C:/tmp/r', extraArgs: [] });
t.assert(!cmd.args.includes('-log') && cmd.args.includes('-stdout') && cmd.args.includes('-FullStdOutLogOutput'),
  'unattended tests stream the full log without asking Unreal to open a console window');
t.assert(cmd.file.endsWith('Engine/Binaries/Win64/UnrealEditor-Cmd.exe'), 'command targets UnrealEditor-Cmd.exe');
t.assert(cmd.args[0] === 'D:/P/P.uproject', 'first arg is the uproject');
t.assert(cmd.args.includes('-ExecCmds=Automation RunTests UEMCP;Quit'), 'exec command runs the filter and quits');
t.assert(cmd.args.includes('-ReportExportPath=C:/tmp/r') && cmd.args.includes('-unattended') && cmd.args.includes('-nullrhi'), 'headless flags present');
t.assert(cmd.args.some(arg => arg.startsWith('-ini:EditorSettings:')
  && arg.includes('bSendUnattendedBugReports=False') && arg.includes('bSendUsageData=False')),
  'standalone native automation defaults to explicit crash report and analytics opt-outs');
const renderedCommand = {
  engineRoot: join(tmpdir(), 'UE'), uprojectPath: join(tmpdir(), 'YourProject.uproject'),
  filter: 'UEMCP', reportDir: join(tmpdir(), 'native-report'), rendered: true,
};
const renderedArgs = buildEditorCommand(renderedCommand).args;
t.assert(renderedArgs.includes('-RenderOffscreen') && !renderedArgs.includes('-nullrhi'), 'offscreen qualification starts a real renderer');
let rejectedNull = false;
try { buildEditorCommand({ ...renderedCommand, extraArgs: ['-NullRHI'] }); } catch { rejectedNull = true; }
t.assert(rejectedNull, 'a rendered qualification refuses a conflicting NullRHI override');
for (const [rhi, instance, duplicate, expected] of [
  ['DirectX 11', 'worker', false, 0], ['NullRHI', 'worker', false, 1],
  ['', 'worker', false, 1], ['DirectX 11', 'other', false, 1], ['DirectX 11', 'worker', true, 1],
]) {
  const device = { instance, rHI: rhi };
  const report = parseAutomationReport({
    devices: duplicate ? [device, device] : [device],
    tests: [{ fullTestPath: 'Capture', state: 'Success', deviceInstance: ['worker'] }],
  });
  t.assert(reportExitCode(report, { requireRenderer: true }) === expected, `rendered evidence checks ${rhi || 'empty'} on ${instance}, duplicate=${duplicate}`);
}

// --extra-arg passthrough (spec §4.5). Unreal's FParse::Value returns the FIRST
// -Name= occurrence, so an extra that shares a -Name= prefix with a standard
// argument must replace it in place; anything else appends in order.
const extras = buildEditorCommand({
  engineRoot: 'C:/UE', uprojectPath: 'D:/P/P.uproject', filter: 'UEMCP', reportDir: 'C:/tmp/r',
  extraArgs: ['-ExecCmds=Automation RunTests UEMCP,Automation Quit', '-ddc=InstalledNoZenLocalFallback', '-NoSourceControl'],
});
t.assert(extras.args.filter(a => a.toLowerCase().startsWith('-execcmds=')).length === 1, 'an -ExecCmds= extra leaves exactly one -ExecCmds= in the argument list');
t.assert(extras.args[1] === '-ExecCmds=Automation RunTests UEMCP,Automation Quit', 'the extra -ExecCmds= replaces the standard one in its position');
t.assert(extras.args.slice(-2).join(' ') === '-ddc=InstalledNoZenLocalFallback -NoSourceControl', 'non-matching extras append after the standard flags, in order');
t.assert(applyExtraArgs(['D:/P/P.uproject', '-a=1'], ['-A=2']).join(' ') === 'D:/P/P.uproject -A=2', 'prefix matching is case-insensitive and never touches the uproject argument');
t.assert(parseRunnerArgs([]).outputLimitBytes === null, 'omitted output limit leaves runner defaults intact');
t.assert(parseRunnerArgs(['--output-limit-bytes', '123']).outputLimitBytes === 123, 'positive byte limit parses');
for (const value of [undefined, '--dry-run', '0', '-5', '1.5', 'abc', '9007199254740993', '1e3', ' 5']) {
  let error;
  try { parseRunnerArgs(value === undefined ? ['--output-limit-bytes'] : ['--output-limit-bytes', value]); }
  catch (e) { error = e; }
  t.assert(error?.message.includes('--output-limit-bytes'), `reject invalid byte limit ${value}`);
}
{
  const log = console.log;
  let usage;
  try {
    console.log = line => { usage = line; };
    await main(['--help']);
  } finally { console.log = log; }
  t.assert(usage.includes('[--output-limit-bytes <n>]'), 'help documents the output limit');
}

const parsedExtras = parseRunnerArgs(['--extra-arg', '-NoSourceControl', '--extra-arg', '-ddc=X']);
t.assert(parsedExtras.extraArgs.length === 2 && parsedExtras.extraArgs[0] === '-NoSourceControl' && parsedExtras.extraArgs[1] === '-ddc=X', '--extra-arg is repeatable and order-preserving');
t.assert(parseRunnerArgs([]).extraArgs.length === 0, 'no --extra-arg yields an empty list');
let extraErr = null;
try { parseRunnerArgs(['--extra-arg']); } catch (e) { extraErr = e; }
t.assert(extraErr && /--extra-arg/.test(extraErr.message), '--extra-arg without a value throws naming the flag');
t.assert(readFileSync(join(here, 'run-native-tests.mjs'), 'utf8').includes('[--extra-arg <value>]...'), 'the usage line names --extra-arg');

t.assert(resolveEngineRootForProject({ engineAssociation: '5.6', env: {}, existsImpl: p => p.endsWith('UE_5.6') }) === 'C:/Program Files/Epic Games/UE_5.6', 'EngineAssociation resolves to the matching install');
t.assert(resolveEngineRootForProject({ engineAssociation: '5.6', env: { UE_ENGINE_ROOT: 'X:/UE' }, existsImpl: () => true }) === 'X:/UE', 'UE_ENGINE_ROOT overrides EngineAssociation');
t.assert(resolveEngineRootForProject({ engineAssociation: '5.6', env: {}, existsImpl: () => false }) === null, 'no install found returns null');

const args = parseRunnerArgs(['--profile', 'smoke', '--target', 'alpha', '--timeout-ms', '60000', '--dry-run']);
t.assert(args.profile === 'smoke' && args.target === 'alpha' && args.timeoutMs === 60000 && args.dryRun === true, 'runner args parse');

t.assert(JSON.parse(stripBom('﻿{"a":1}')).a === 1 && stripBom('{"b":2}') === '{"b":2}', 'stripBom removes a leading BOM and leaves plain text alone');

// loadReport (Item 3/7): a report left over from an earlier run, or one that
// never got written, or one the editor left half-written must never be
// scored as this run's result — each gets its own NativeReportError code.
const scratchDir = mkdtempSync(join(tmpdir(), 'uemcp-native-test-'));
try {
  let missingErr = null;
  try { loadReport(join(scratchDir, 'missing.json'), Date.now()); } catch (e) { missingErr = e; }
  t.assert(missingErr?.code === 'REPORT_MISSING', 'loadReport on an absent file throws REPORT_MISSING');

  const stalePath = join(scratchDir, 'stale.json');
  writeFileSync(stalePath, '{}');
  const past = new Date(Date.now() - 60_000);
  utimesSync(stalePath, past, past);
  let staleErr = null;
  try { loadReport(stalePath, Date.now()); } catch (e) { staleErr = e; }
  t.assert(staleErr?.code === 'REPORT_STALE', 'loadReport on a report older than startedAt throws REPORT_STALE');

  const badPath = join(scratchDir, 'bad.json');
  writeFileSync(badPath, '{not json');
  let badErr = null;
  try { loadReport(badPath, Date.now()); } catch (e) { badErr = e; }
  t.assert(badErr?.code === 'REPORT_UNREADABLE', 'loadReport on invalid JSON throws REPORT_UNREADABLE');
} finally {
  rmSync(scratchDir, { recursive: true, force: true });
}

// Required full-name contract, including false-green mutations of a real report.
const required = ok.tests.map(test => test.path);
const requiredOptions = { expectedNames: required };
t.assert(reportExitCode(ok, requiredOptions) === 0, 'complete required report passes');
for (const [label, mutate] of [
  ['missing', tests => tests.slice(1)],
  ['duplicate', tests => [...tests, tests[0]]],
  ['NotRun', tests => [{ ...tests[0], state: 'NotRun' }, ...tests.slice(1)]],
  ['labelled skip', tests => [{ ...tests[0], skips: ['skipped: unavailable'] }, ...tests.slice(1)]],
  ['Error on Success', tests => [{ ...tests[0], errors: ['fatal assertion'] }, ...tests.slice(1)]],
]) {
  const tests = mutate(ok.tests);
  t.assert(reportExitCode({ ...ok, tests, total: tests.length }, requiredOptions) === 1, `required report rejects ${label}`);
}
t.assert(reportExitCode(skips) === 0, 'optional legacy mode still exposes and permits labelled skips');
t.assert(reportExitCode(ok, { editorResult: { status: 'exited', exitCode: 7 } }) === 1, 'nonzero editor exit defeats a good report');
t.assert(reportExitCode(ok, { editorResult: { status: 'signaled', exitCode: null } }) === 1, 'abnormal editor termination defeats a good report');
const separateProfiles = parseRunnerArgs(['--profile', 'target-selection', '--test-profile', 'native-smoke']);
t.assert(separateProfiles.profile === 'target-selection' && separateProfiles.testProfile === 'native-smoke', 'test profile does not repurpose target profile');
let missingProfile = false;
try { parseRunnerArgs(['--test-profile']); } catch { missingProfile = true; }
t.assert(missingProfile, 'test profile needs an explicit value');

const displayOnly = parseAutomationReport({ tests: [{ testDisplayName: 'UEMCP.MCPResponseBuilder.BuildSuccess', state: 'Success' }] });
t.assert(reportExitCode(displayOnly, { expectedNames: ['UEMCP.MCPResponseBuilder.BuildSuccess'] }) === 1, 'required identity rejects display-name-only records');
t.assert(reportExitCode(displayOnly) === 0, 'optional report retains display-name fallback');
for (const [label, response] of [
  ['failed CIM query', { status: 1, stdout: '', stderr: '' }],
  ['nonterminating CIM error', { status: 0, stdout: '', stderr: 'access denied' }],
  ['malformed process output', { status: 0, stdout: 'unreadable', stderr: '' }],
]) {
  let blocked = false;
  try { listEditorProcesses({ strict: true, spawnSyncImpl: () => response }); } catch { blocked = true; }
  t.assert(blocked, `strict enumeration rejects ${label}`);
}
let strictCommand;
const noEditors = listEditorProcesses({ strict: true, spawnSyncImpl: (_file, args) => {
  strictCommand = args.at(-1);
  return { status: 0, stdout: '', stderr: '' };
} });
t.assert(noEditors.length === 0 && strictCommand.includes("$ErrorActionPreference = 'Stop'"), 'strict query makes PowerShell errors terminating');
t.assert(listEditorProcesses({ spawnSyncImpl: () => ({ status: 1 }) }).length === 0, 'legacy failed enumeration behavior remains compatible');

const transportProfile = loadTestProfile('native-transport');
const transportNames = transportProfile.suites[0].cases;
const transportReport = { tests: transportNames.map(fullTestPath => ({ fullTestPath, state: 'Success' })) };
for (const name of transportNames) {
  const missing = parseAutomationReport({ tests: transportReport.tests.filter(test => test.fullTestPath !== name) });
  t.assert(reportExitCode(missing, { expectedNames: transportNames }) === 1, `transport rejects omission of ${name} despite the other passing cases`);
}

const blueprintProfile = loadTestProfile('native-blueprint');
const blueprintNames = blueprintProfile.suites[0].cases;
const blueprintReport = { tests: blueprintNames.map(fullTestPath => ({ fullTestPath, state: 'Success' })) };
// An expected compiler failure asserted by a passing native test is not an
// Automation Error event. Preserve that successful case in the positive report.
blueprintReport.tests.at(-1).entries = [{ event: { type: 'Info', message: 'Expected compiler failure observed and asserted' } }];
for (const name of blueprintNames) {
  const missing = parseAutomationReport({ tests: blueprintReport.tests.filter(test => test.fullTestPath !== name) });
  t.assert(reportExitCode(missing, { expectedNames: blueprintNames }) === 1, `blueprint rejects omission of ${name} despite thirteen passing cases`);
}

// Drive the actual runner through an injected process boundary; no engine runs.
const fakeHost = mkdtempSync(join(tmpdir(), 'uemcp-native-fake-'));
try {
  const project = join(fakeHost, 'Fake.uproject');
  writeFileSync(project, JSON.stringify({ EngineAssociation: '5.6' }));
  const binaries = join(fakeHost, 'Plugins', 'UEMCP', 'Binaries', 'Win64');
  mkdirSync(binaries, { recursive: true });
  writeFileSync(join(binaries, 'UnrealEditor-UEMCP.dll'), 'fake preflight marker');
  const reportDir = join(fakeHost, 'reports');
  mkdirSync(reportDir);
  const argv = ['--uproject', project, '--engine-root', fakeHost, '--report-dir', reportDir];
  const dest = join(fakeHost, 'first-failure');
  const user = join(fakeHost, 'isolated user');
  const crashRoot = join(user, 'Saved/Crashes');
  const guid = n => 'UECC-Windows-' + String(n).padStart(32, '0') + '_0000';
  // This dir predates launch, even if its XML later presents this process ID.
  mkdirSync(join(crashRoot, guid(1)), { recursive: true });
  writeFileSync(join(binaries, 'UnrealEditor-UEMCP.pdb'), 'fake symbol file');
  const captureArgs = [...argv, '--report-dir', join(fakeHost, 'captured-report'), '--failure-evidence-dir', dest,
    '--extra-arg', '-fullcrashdump', '--extra-arg', '-UserDir=' + user];
  let childPid;
  const standIn = { run: async (_editor, args, options) => {
    const script = `
      const fs = require('node:fs'), path = require('node:path');
      const [roots, log] = process.argv.slice(1);
      fs.writeFileSync(log, 'Test Started. Name={Sample} Path={UEMCP.Sample}');
      for (const [n, pid, kind] of [[1,process.pid,'Crash'],[2,process.pid+1,'Crash'],[3,process.pid,'Ensure'],[4,process.pid,'Crash']]) {
        const guid = 'UECC-Windows-' + String(n).padStart(32,'0') + '_0000';
        const dir = path.join(roots, guid);
        fs.mkdirSync(dir, {recursive:true});
        fs.writeFileSync(path.join(dir,'CrashContext.runtime-xml'), '<CrashGUID>'+guid+'</CrashGUID><GameName>UE-Fake</GameName><ProcessId>'+pid+'</ProcessId><ExecutableName>UnrealEditor-Cmd</ExecutableName><CrashType>'+kind+'</CrashType><CommandLine>CommandLineRemoved</CommandLine>');
        const header = Buffer.alloc(32);
        header.write('MDMP'); header.writeBigUInt64LE(2n, 24);
        fs.writeFileSync(path.join(dir, 'UEMinidump.dmp'), header);
      }
      process.stdout.write('x'.repeat(70000)+'bounded-tail');
      process.stderr.write('interrupted before index');
      process.exitCode=17;
    `;
    const log = args.find(a => a.startsWith('-abslog=')).slice(8);
    const result = await createProcessRunner().run(process.execPath, ['-e', script, '--', crashRoot, log], options);
    childPid = result.pid;
    return result;
  } };
  const failed = await main(captureArgs, { runner: standIn, listEditors: () => [] });
  const receipt = JSON.parse(readFileSync(join(dest, 'failure.json')));
  const launch = JSON.parse(readFileSync(join(dest, 'launch.json')));
  t.assert(failed === 4 && Number.isInteger(childPid) && receipt.process.pid === childPid && receipt.problems.some(p => p.includes('REPORT_MISSING')),
    'interrupted editor preserves the child identity and original no-index outcome');
  t.assert(launch.fullCrashDumpRequested && launch.command.args.includes('-fullcrashdump') && launch.command.args.includes('-abslog=' + join(dest, 'editor.log')) &&
    readFileSync(join(dest, 'editor.log'), 'utf8').includes('UEMCP.Sample'), 'effective launch and editor test-order log survive the interruption');
  t.assert(receipt.crashes.length === 1 && receipt.crashes[0].guid === guid(4) && receipt.crashes[0].minidump.fullMemoryFlag &&
    receipt.crashes[0].artifacts.find(a => a.file === 'UEMinidump.dmp')?.sha256.length === 64 &&
    receipt.pluginArtifacts.length === 2, 'only the fresh fatal crash of the child is retained with artifact identities');
  t.assert(receipt.streams.stdout.bytes === 65536 && receipt.streams.stdout.omittedCapturedBytes > 0 &&
    readFileSync(join(dest, 'stdout.tail'), 'utf8').endsWith('bounded-tail') &&
    readFileSync(join(dest, 'stderr.tail'), 'utf8') === 'interrupted before index', 'both bounded streams and truncation metadata survive');
  let retried = false;
  const retryRunner = { run: async () => { retried = true; } };
  const firstReceipt = readFileSync(join(dest, 'failure.json'));
  const retry = await main([...captureArgs, '--report-dir', join(fakeHost, 'second-report')], { runner: retryRunner, listEditors: () => [] });
  t.assert(retry === 2 && !retried && firstReceipt.equals(readFileSync(join(dest, 'failure.json'))), 'a retry cannot overwrite the first receipt');
  const early = join(fakeHost, 'early');
  const quitCode = await main([...argv, '--report-dir', join(fakeHost, 'early-report'), '--failure-evidence-dir', early], {
    runner: { run: async () => ({ status: 'exited', exitCode: 0, pid: childPid }) }, listEditors: () => [],
  });
  t.assert(quitCode === 4 && JSON.parse(readFileSync(join(early, 'failure.json'))).crashes.length === 0 && !existsSync(join(early, 'UnrealEditor-UEMCP.pdb')),
    'early graceful exit preserves missing-index evidence without claiming or copying a crash');
  t.assert(!JSON.parse(readFileSync(join(early, 'launch.json'))).fullCrashDumpRequested,
    'passive evidence capture preserves default Unreal dump behavior');
  for (const [status, editorExit, expected] of [['exited', 0, 0], ['exited', 17, 1], ['timed_out', null, 3], ['spawn_failed', null, 2]]) {
    const runner = { run: async () => {
      writeFileSync(join(reportDir, 'index.json'), JSON.stringify(fixture('index.sample.json')));
      return { status, exitCode: editorExit, stderr: '' };
    } };
    const code = await main(argv, { runner, listEditors: () => [], portAvailable: async () => true });
    t.assert(code === expected, `runner preserves ${status}/${editorExit} result with good report`);
  }
  const smoke = { tests: [{ fullTestPath: 'UEMCP.MCPResponseBuilder.BuildSuccess', state: 'Success' }] };
  const runner = { run: async () => {
    writeFileSync(join(reportDir, 'index.json'), JSON.stringify(smoke));
    return { status: 'exited', exitCode: 0 };
  } };
  rmSync(join(reportDir, 'index.json'), { force: true });
  const code = await main([...argv, '--test-profile', 'native-smoke'], { runner, listEditors: () => [], portAvailable: async () => true });
  t.assert(code === 0, 'required smoke profile succeeds through runner');
  const evidence = JSON.parse(readFileSync(join(reportDir, 'execution-evidence.json'), 'utf8'));
  t.assert(evidence.profile === 'native-smoke' && evidence.sourceState.digest && evidence.suites[0].cases.length === 1, 'required runner retains source-bound exact execution evidence');
  for (const [label, tests, editorExit, expected] of [
    ['complete', transportReport.tests, 0, 0],
    ['missing', transportReport.tests.slice(1), 0, 1],
    ['duplicate', [...transportReport.tests, transportReport.tests[0]], 0, 1],
    ['labelled skip', [{ ...transportReport.tests[0], entries: [{ event: { type: 'Info', message: 'skipped: fixture unavailable' } }] }, ...transportReport.tests.slice(1)], 0, 1],
    ['nonzero exit', transportReport.tests, 19, 1],
    ['zero cases', [], 0, 4],
  ]) {
    const transportReportDir = join(fakeHost, `transport-${label.replaceAll(' ', '-')}`);
    mkdirSync(transportReportDir);
    const transportCode = await main(['--uproject', project, '--engine-root', fakeHost, '--report-dir', transportReportDir, '--test-profile', 'native-transport'], {
      runner: { run: async () => {
        writeFileSync(join(transportReportDir, 'index.json'), JSON.stringify({ tests }));
        return { status: 'exited', exitCode: editorExit };
      } },
      listEditors: () => [], portAvailable: async () => true,
    });
    const transportEvidence = JSON.parse(readFileSync(join(transportReportDir, 'execution-evidence.json'), 'utf8'));
    t.assert(transportCode === expected && transportEvidence.exitCode === expected && transportEvidence.sourceState.digest && transportEvidence.profile === 'native-transport' && (expected === 0 ? transportEvidence.problems.length === 0 : transportEvidence.problems.length > 0), `transport runner ${label} retains correct source-bound outcome`);
    if (label === 'complete') {
      const resourcePath = transportProfile.fixturePaths[0];
      const resourceHash = sha256(readFileSync(join(here, '..', resourcePath)));
      t.assert(transportEvidence.fixtureIdentity.files.length === 1 && transportEvidence.fixtureIdentity.files[0].path === resourcePath && transportEvidence.fixtureIdentity.files[0].sha256 === resourceHash && JSON.stringify(transportEvidence.suites[0].cases.map(test => test.name)) === JSON.stringify(transportNames), 'transport runner retains exact transport names and raw shared-resource hash');
    }
  }
  for (const [label, tests, editorExit, expected, problem] of [
    ['complete', blueprintReport.tests, 0, 0, null],
    ['duplicate', [...blueprintReport.tests, blueprintReport.tests[0]], 0, 1, 'duplicate test:'],
    ['unexpected', [...blueprintReport.tests, { fullTestPath: 'UEMCP.BlueprintHandlers.Unreviewed', state: 'Success' }], 0, 1, 'unexpected test:'],
    ['display only', blueprintReport.tests.map(({ fullTestPath, ...test }) => ({ ...test, testDisplayName: fullTestPath })), 0, 1, 'missing fullTestPath:'],
    ['NotRun', [{ ...blueprintReport.tests[0], state: 'NotRun' }, ...blueprintReport.tests.slice(1)], 0, 1, ': NotRun'],
    ['labelled skip', [{ ...blueprintReport.tests[0], entries: [{ event: { type: 'Info', message: 'skipped: blueprint unavailable' } }] }, ...blueprintReport.tests.slice(1)], 0, 1, ': labelled skip'],
    ['Error on Success', [...blueprintReport.tests.slice(0, -1), { ...blueprintReport.tests.at(-1), entries: [{ event: { type: 'Error', message: 'Unexpected assertion failure' } }] }], 0, 1, ': Error events'],
    ['nonzero exit', blueprintReport.tests, 23, 1, 'editor did not exit successfully'],
    ['stale report', blueprintReport.tests, 0, 4, 'REPORT_STALE:'],
  ]) {
    const blueprintReportDir = join(fakeHost, `blueprint-${label.replaceAll(' ', '-')}`);
    mkdirSync(blueprintReportDir);
    let selectedCommand;
    const blueprintCode = await main(['--uproject', project, '--engine-root', fakeHost, '--report-dir', blueprintReportDir, '--test-profile', 'native-blueprint'], {
      runner: { run: async (_file, args) => {
        selectedCommand = args.find(arg => arg.startsWith('-ExecCmds='));
        const reportPath = join(blueprintReportDir, 'index.json');
        writeFileSync(reportPath, JSON.stringify({ tests }));
        if (label === 'stale report') {
          const oldTime = new Date(Date.now() - 60_000);
          utimesSync(reportPath, oldTime, oldTime);
        }
        return { status: 'exited', exitCode: editorExit };
      } },
      listEditors: () => [], portAvailable: async () => true,
    });
    const blueprintEvidence = JSON.parse(readFileSync(join(blueprintReportDir, 'execution-evidence.json'), 'utf8'));
    t.assert(blueprintCode === expected && blueprintEvidence.exitCode === expected && blueprintEvidence.sourceState.digest && blueprintEvidence.profile === 'native-blueprint' && (problem ? blueprintEvidence.problems.some(message => message.includes(problem)) : blueprintEvidence.problems.length === 0), `blueprint runner ${label} retains correct source-bound outcome`);
    if (label === 'complete') {
      t.assert(selectedCommand === `-ExecCmds=Automation RunTests ${blueprintNames.join('+')};Quit`, 'blueprint runner selects exactly the fifteen required names');
      t.assert(blueprintEvidence.fixtureIdentity.files.length === 0 && blueprintEvidence.suites[0].state === 'passed' && blueprintEvidence.suites[0].cases.every(test => test.state === 'passed') && JSON.stringify(blueprintEvidence.suites[0].cases.map(test => test.name)) === JSON.stringify(blueprintNames), 'blueprint runner retains exact successful cases including expected compile failure without claiming saved fixtures');
    }
  }
  const preexistingPath = join(reportDir, 'index.json');
  const preexistingText = JSON.stringify(smoke);
  writeFileSync(preexistingPath, preexistingText);
  const recentReportTime = new Date(Date.now() - 1000);
  utimesSync(preexistingPath, recentReportTime, recentReportTime);
  t.assert(loadReport(preexistingPath, recentReportTime.getTime() + 1000).total === 1, 'negative control is inside legacy report timestamp tolerance');
  let replayLaunched = false;
  const replayCode = await main([...argv, '--test-profile', 'native-smoke'], {
    runner: { run: async () => { replayLaunched = true; return { status: 'exited', exitCode: 0 }; } },
    listEditors: () => [], portAvailable: async () => true,
  });
  const replayEvidence = JSON.parse(readFileSync(join(reportDir, 'execution-evidence.json'), 'utf8'));
  t.assert(replayCode === 4 && !replayLaunched && JSON.stringify(replayEvidence) === JSON.stringify(evidence), 'required runner rejects a preexisting report while preserving its completed receipt');
  t.assert(readFileSync(preexistingPath, 'utf8') === preexistingText, 'required freshness rejection preserves previous report bytes');
  rmSync(preexistingPath);
  let portConflictLaunched = false;
  const profileArgs = label => [...argv, '--report-dir', join(fakeHost, label), '--test-profile', 'native-smoke'];
  for (const limit of [null, 12345]) {
    const label = 'limit-' + limit;
    const captureDir = join(fakeHost, label + '-failure');
    const params = [...profileArgs(label), '--failure-evidence-dir', captureDir];
    if (limit !== null) params.push('--output-limit-bytes', String(limit));
    const errors = [];
    const originalError = console.error;
    let options, exit;
    try {
      console.error = message => errors.push(message);
      exit = await main(params, {
        listEditors: () => [],
        portAvailable: async () => true,
        runner: { run: async (_file, _args, opts) => {
          options = opts;
          return { status: 'output_limit', exitCode: null, stdout: '', stderr: 'too much output' };
        } },
      });
    } finally { console.error = originalError; }
    t.assert(limit === null ? !Object.hasOwn(options, 'outputLimitBytes') : options.outputLimitBytes === limit,
      `runner receives only explicit output limits (${label})`);
    const receipt = JSON.parse(readFileSync(join(fakeHost, label, 'execution-evidence.json')));
    const failure = JSON.parse(readFileSync(join(captureDir, 'failure.json')));
    t.assert(exit === 1 && errors.some(line => line.startsWith('[ERROR] output_limit:') &&
      line.includes(String(limit ?? 8388608)) && line.includes('--output-limit-bytes')) &&
      !errors.join(' ').includes('REPORT_MISSING'), `output limit takes precedence over missing report (${label})`);
    t.assert(receipt.exitCode === 1 && receipt.editor.status === 'output_limit' &&
      receipt.problems.includes('editor output limit exceeded') && failure.process.status === 'output_limit',
      `both receipts preserve output limit failure (${label})`);
  }
  const failedProfile = join(fakeHost, 'assertion-failed');
  const assertionDir = join(fakeHost, 'assertion-evidence');
  const assertionArgs = [...profileArgs('assertion-failed'), '--failure-evidence-dir', assertionDir];
  const detailedFailure = { tests: [{ ...smoke.tests[0], state: 'Fail',
    entries: [{ event: { type: 'Error', message: 'Expected fixture owner to survive' } }] }] };
  const failedAssert = await main(assertionArgs, { listEditors: () => [], portAvailable: async () => true,
    runner: { run: async () => {
      writeFileSync(join(failedProfile, 'index.json'), JSON.stringify(detailedFailure));
      return { status: 'exited', exitCode: 1 };
    } },
  });
  const original = readFileSync(join(failedProfile, 'execution-evidence.json'));
  const blocked = await main(assertionArgs, { runner: retryRunner, listEditors: () => [] });
  t.assert(failedAssert === 1 && blocked === 4 && !retried &&
    original.equals(readFileSync(join(failedProfile, 'execution-evidence.json'))) &&
    original.equals(readFileSync(join(assertionDir, 'execution-evidence.json'))) &&
    JSON.parse(original).suites[0].cases[0].errors[0] === 'Expected fixture owner to survive' &&
    JSON.parse(readFileSync(join(assertionDir, 'index.json'))).tests[0].state === 'Fail',
  'rejected retry preserves the first failed assertion, profile receipt and private copy of the index');
  const portConflict = await main(profileArgs('port-conflict'), { runner: { run: async () => { portConflictLaunched = true; return { status: 'exited', exitCode: 0 }; } }, listEditors: () => [], portAvailable: async () => false });
  t.assert(portConflict === 2 && !portConflictLaunched, 'occupied native listener port blocks required launch before process starts');
  let inspectedPort;
  const rejectedPort = await main([...profileArgs('private-port'), '--extra-arg', '-UEMCPTcpPort=61763'], {
    runner: retryRunner, listEditors: () => [], portAvailable: async port => { inspectedPort = port; return false; },
  });
  t.assert(rejectedPort === 2 && inspectedPort === 61763 && !retried, 'required native run checks the actual overridden listener port before launch');
  for (const [label, fakeRun, expected] of [
    ['timeout', async () => ({ status: 'timed_out', exitCode: null }), 3],
    ['spawn failure', async () => ({ status: 'spawn_failed', exitCode: null }), 2],
    ['runner throw', async () => { throw new Error('injected runner failure'); }, 2],
    ['missing report', async () => ({ status: 'exited', exitCode: 0 }), 4],
    ['invalid report', async () => { writeFileSync(join(fakeHost, 'invalid report/index.json'), '{bad'); return { status: 'exited', exitCode: 0 }; }, 4],
  ]) {
    const failureCode = await main(profileArgs(label), { runner: { run: fakeRun }, listEditors: () => [], portAvailable: async () => true });
    const failure = JSON.parse(readFileSync(join(fakeHost, label, 'execution-evidence.json'), 'utf8'));
    t.assert(failureCode === expected && failure.exitCode === expected && failure.sourceState.digest && failure.suites[0].state === 'failed' && failure.problems.length > 0, `${label} retains source-bound failure evidence`);
  }
  let launched = false;
  const enumerationFailure = await main(profileArgs('enumeration-failure'), {
    runner: { run: async () => { launched = true; } },
    listEditors: ({ strict }) => { if (strict) throw new Error('enumeration unavailable'); return []; },
  });
  t.assert(enumerationFailure === 2 && !launched, 'strict enumeration failure prevents launch');
  const conflict = await main(profileArgs('editor-conflict'), { runner, listEditors: () => [{ uprojectPath: project }] });
  t.assert(conflict === 2, 'same-project editor blocks required launch');
} finally {
  rmSync(fakeHost, { recursive: true, force: true });
}

// BUG-13: the preflight finds UEMCP wherever Unreal does. A project that
// mounts the plugin through AdditionalPluginDirectories (a tools folder, or a
// submodule outside the project) used to fail with exit 2 "plugin DLL not
// built" because only <project>/Plugins/UEMCP was checked.
const layoutRoot = mkdtempSync(join(tmpdir(), 'uemcp-native-layout-'));
try {
  const writeFile = (path, text = '') => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const host = (name, descriptor) => {
    const dir = join(layoutRoot, name, 'Host');
    const uproject = join(dir, 'Host.uproject');
    writeFile(uproject, JSON.stringify({ EngineAssociation: '5.8', ...descriptor }));
    return { dir, uproject };
  };
  const dllUnder = dir => join(dir, 'Binaries', 'Win64', 'UnrealEditor-UEMCP.dll');
  const preflight = async uproject => {
    const errors = [];
    const originalError = console.error, originalLog = console.log;
    console.error = (...parts) => errors.push(parts.join(' '));
    console.log = () => {};
    let exitCode;
    try {
      exitCode = await main(['--uproject', uproject, '--engine-root', layoutRoot, '--report-dir', join(dirname(uproject), 'reports'), '--dry-run'], { listEditors: () => [] });
    } finally {
      console.error = originalError;
      console.log = originalLog;
    }
    return { exitCode, errors: errors.join('\n') };
  };

  // A plugin under a tools folder, built into its own Binaries.
  const tools = host('tools', { AdditionalPluginDirectories: ['Tools/UEMCP'] });
  const toolsPlugin = join(tools.dir, 'Tools', 'UEMCP', 'plugin');
  writeFile(join(toolsPlugin, 'UEMCP.uplugin'), '{}');
  writeFile(dllUnder(toolsPlugin), 'fake');
  let run = await preflight(tools.uproject);
  t.assert(run.exitCode === 0, 'BUG-13: preflight accepts UEMCP mounted through AdditionalPluginDirectories', run.errors);
  t.assert(resolvePluginBinary(tools.uproject, { AdditionalPluginDirectories: ['Tools/UEMCP'] }).dll === dllUnder(toolsPlugin), 'BUG-13: resolver returns the additional directory plugin DLL');

  // A submodule outside the project whose editor build wrote the module to the project's Binaries.
  const outside = host('outside', { AdditionalPluginDirectories: ['../vendor'] });
  writeFile(join(outside.dir, '..', 'vendor', 'UEMCP', 'plugin', 'UEMCP.uplugin'), '{}');
  writeFile(dllUnder(outside.dir), 'fake');
  run = await preflight(outside.uproject);
  t.assert(run.exitCode === 0, 'BUG-13: preflight accepts an external plugin built into the project Binaries', run.errors);

  // The classic layout and a nested Plugins/ folder keep working.
  const classic = host('classic', {});
  writeFile(join(classic.dir, 'Plugins', 'UEMCP', 'UEMCP.uplugin'), '{}');
  writeFile(dllUnder(join(classic.dir, 'Plugins', 'UEMCP')), 'fake');
  run = await preflight(classic.uproject);
  t.assert(run.exitCode === 0, 'BUG-13: classic Plugins/UEMCP layout still passes', run.errors);
  const nested = host('nested', {});
  writeFile(join(nested.dir, 'Plugins', 'Vendor', 'UEMCP', 'UEMCP.uplugin'), '{}');
  writeFile(dllUnder(join(nested.dir, 'Plugins', 'Vendor', 'UEMCP')), 'fake');
  run = await preflight(nested.uproject);
  t.assert(run.exitCode === 0, 'BUG-13: a plugin nested under Plugins/ is found like UBT finds it', run.errors);

  // A found plugin with no built module fails clearly and names where it looked.
  const unbuilt = host('unbuilt', { AdditionalPluginDirectories: ['Tools/UEMCP'] });
  writeFile(join(unbuilt.dir, 'Tools', 'UEMCP', 'plugin', 'UEMCP.uplugin'), '{}');
  run = await preflight(unbuilt.uproject);
  t.assert(run.exitCode === 2 && /plugin DLL not built/.test(run.errors) && run.errors.includes(dllUnder(join(unbuilt.dir, 'Tools', 'UEMCP', 'plugin'))),
    'BUG-13: unbuilt plugin fails with the candidate DLL paths', run.errors);

  // No UEMCP anywhere fails as "not found", not as "not built", and a DLL in the
  // project Binaries alone does not count without a plugin descriptor.
  const absent = host('absent', { AdditionalPluginDirectories: ['Tools/Other'] });
  writeFile(join(absent.dir, 'Tools', 'Other', 'Other', 'Other.uplugin'), '{}');
  writeFile(dllUnder(absent.dir), 'stale');
  run = await preflight(absent.uproject);
  t.assert(run.exitCode === 2 && /plugin not found: no UEMCP\.uplugin/.test(run.errors) && run.errors.includes(join(absent.dir, 'Tools', 'Other')),
    'BUG-13: a project without UEMCP fails with the searched roots', run.errors);

  // A .ubtignore folder is skipped, as UBT skips it.
  const ignored = host('ignored', {});
  writeFile(join(ignored.dir, 'Plugins', 'Disabled', '.ubtignore'));
  writeFile(join(ignored.dir, 'Plugins', 'Disabled', 'UEMCP', 'UEMCP.uplugin'), '{}');
  writeFile(dllUnder(join(ignored.dir, 'Plugins', 'Disabled', 'UEMCP')), 'fake');
  t.assert(resolvePluginBinary(ignored.uproject, {}).dll === null, 'BUG-13: plugins under a .ubtignore folder are not used');
} finally {
  rmSync(layoutRoot, { recursive: true, force: true });
}

process.exit(t.summary() === 0 ? 0 : 1);
