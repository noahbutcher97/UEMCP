#!/usr/bin/env node
// run-native-tests.mjs — runs the plugin's UE automation tests headless on one
// target and exits non-zero on any failure. Resolves the target from
// .uemcp-targets.json (like verify-deploy), the engine from UE_ENGINE_ROOT or
// the .uproject's EngineAssociation, spawns UnrealEditor-Cmd through the
// bounded process runner, and parses the exported report.
// Exit: 0 pass · 1 failures/not-run · 2 preflight/config · 3 timeout · 4 no tests

import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createProcessRunner } from './deployment/process-runner.mjs';
import { normalizeComparisonPath } from './project-identity.mjs';
import { listEditorProcesses } from './editor-processes.mjs';
import { resolveEngineRoot } from './engine-fixtures.mjs';
import { parseAutomationReport, reportExitCode, reportProblems, summarizeReport, NativeReportError } from './native-test-report.mjs';
import { loadTestProfile, collectSourceState, collectFixtureIdentity, validateExecution } from './execution-manifest.mjs';
import { readProjectTargets } from './project-targets.mjs';
import { iniPort, TRANSPORT_FILES } from './project-transport.mjs';
import { unattendedPrivacyArg } from './prepare-fixture-host.mjs';
import { configureFailureEvidence, prepareFailureEvidence, recordNativeFailure, recordNativeLaunch } from './native-failure-evidence.mjs';
import { isCliEntry } from './cli-entry.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

export function parseRunnerArgs(argv) {
  const out = { profile: null, testProfile: null, target: null, uproject: null, engineRoot: null, filter: 'UEMCP', timeoutMs: DEFAULT_TIMEOUT_MS, outputLimitBytes: null, reportDir: null, dryRun: false, help: false, extraArgs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--profile') out.profile = argv[++i];
    else if (a === '--test-profile') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--test-profile needs a value');
      out.testProfile = value;
    }
    else if (a === '--target') out.target = argv[++i];
    else if (a === '--uproject') out.uproject = argv[++i];
    else if (a === '--engine-root') out.engineRoot = argv[++i];
    else if (a === '--filter') out.filter = argv[++i];
    else if (a === '--timeout-ms') out.timeoutMs = parseInt(argv[++i], 10);
    else if (a === '--output-limit-bytes') {
      const value = argv[++i];
      const n = Number(value);
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 1) {
        throw new Error('--output-limit-bytes requires a positive safe integer');
      }
      out.outputLimitBytes = n;
    }
    else if (a === '--report-dir') out.reportDir = argv[++i];
    else if (a === '--failure-evidence-dir') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--failure-evidence-dir needs a fresh private directory');
      out.failureEvidenceDir = value;
    }
    else if (a === '--extra-arg') {
      if (i + 1 >= argv.length) throw new Error('--extra-arg needs a value (an argument for UnrealEditor-Cmd)');
      out.extraArgs.push(argv[++i]);
    }
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown arg: ${a}`);
  }
  return out;
}

// UnrealEditor's -ReportExportPath writer emits index.json with a UTF-8 BOM
// (verified against a live report: bytes EF BB BF before the opening brace);
// JSON.parse does not strip it, so read it off before parsing.
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// 2s slack for coarse filesystem timestamp resolution (some filesystems round
// mtime to whole seconds), so a report written just before `startedAt` isn't
// misclassified as stale.
const REPORT_STALE_SLACK_MS = 2000;

/**
 * Read and parse the automation report at `reportPath`, refusing a report
 * left over from an earlier run instead of silently scoring this run against
 * it. Throws NativeReportError with code REPORT_MISSING (file absent),
 * REPORT_STALE (mtime predates `startedAt` — the editor died before writing
 * a fresh one), or REPORT_UNREADABLE (not valid JSON); otherwise returns
 * parseAutomationReport's result (which still throws REPORT_SCHEMA_UNKNOWN
 * on an unrecognized shape).
 */
export function loadReport(reportPath, startedAt) {
  if (!existsSync(reportPath)) {
    throw new NativeReportError(`no report at ${reportPath}`, 'REPORT_MISSING');
  }
  if (statSync(reportPath).mtimeMs < startedAt - REPORT_STALE_SLACK_MS) {
    throw new NativeReportError(`report at ${reportPath} predates this run — left over from an earlier invocation`, 'REPORT_STALE');
  }
  let json;
  try {
    json = JSON.parse(stripBom(readFileSync(reportPath, 'utf8')));
  } catch (e) {
    throw new NativeReportError(`could not parse ${reportPath}: ${e.message}`, 'REPORT_UNREADABLE');
  }
  return parseAutomationReport(json);
}

export function resolveEngineRootForProject({ engineAssociation, env = process.env, existsImpl }) {
  if (env.UE_ENGINE_ROOT && existsImpl(env.UE_ENGINE_ROOT)) return env.UE_ENGINE_ROOT;
  const version = /^\d+\.\d+$/.test(engineAssociation ?? '') ? engineAssociation : null;
  return resolveEngineRoot({ env: {}, preferVersion: version, existsImpl });
}

/**
 * Merges caller-supplied editor arguments into the standard list. Unreal's
 * FParse::Value takes the FIRST -Name= occurrence, so an extra that shares a
 * -Name= prefix with a standard argument replaces it in place (case-insensitive,
 * never the uproject at index 0); every other extra appends in the order given.
 */
export function applyExtraArgs(standardArgs, extraArgs) {
  const args = [...standardArgs];
  for (const extra of extraArgs) {
    const eq = extra.indexOf('=');
    const prefix = extra.startsWith('-') && eq > 0 ? extra.slice(0, eq + 1).toLowerCase() : null;
    const at = prefix ? args.findIndex((a, i) => i > 0 && a.toLowerCase().startsWith(prefix)) : -1;
    if (at >= 0) args[at] = extra;
    else args.push(extra);
  }
  return args;
}

export function buildEditorCommand({ engineRoot, uprojectPath, filter, reportDir, rendered = false, extraArgs = [] }) {
  if (rendered && extraArgs.some(arg => /^[-/]nullrhi$/i.test(arg))) {
    throw new Error('Rendered native qualification requires a rendering device. Remove the NullRHI override.');
  }
  return {
    // Forward-slash join, not node:path's join(): engineRoot and uprojectPath
    // are repo-convention forward-slash paths (see project-identity.mjs
    // displayPath()), and join() would emit backslashes on Windows here.
    // Windows accepts forward-slash paths for spawned executables fine.
    file: `${engineRoot.replace(/[\\/]+$/, '')}/Engine/Binaries/Win64/UnrealEditor-Cmd.exe`,
    args: applyExtraArgs([
      uprojectPath,
      `-ExecCmds=Automation RunTests ${filter};Quit`,
      '-TestExit=Automation Test Queue Empty',
      `-ReportExportPath=${reportDir}`,
      '-unattended', '-nopause', '-nosplash', rendered ? '-RenderOffscreen' : '-nullrhi',
      '-NoSound', '-nop4', '-stdout', '-FullStdOutLogOutput',
      unattendedPrivacyArg,
    ], extraArgs),
  };
}

// Where Unreal looks for the UEMCP plugin, read in UE 5.8 UnrealBuildTool:
// - ProjectDescriptor.cs: AdditionalPluginDirectories entries are combined
//   with the .uproject's directory (absolute entries stay absolute).
// - EpicGames.Build PluginsBase.EnumeratePluginsInternal: each plugin root is
//   searched through its child directories, recursively, stopping in any
//   directory that holds a .uplugin or a .ubtignore.
// - UEBuildTarget.GetBaseOutputDirectory: a plugin from an additional
//   directory is External, and a shared-environment editor build writes its
//   modules to the project's Binaries; otherwise a module lands in its own
//   plugin's Binaries.
const PLUGIN_NAME = 'UEMCP';
const PLUGIN_DLL = 'UnrealEditor-UEMCP.dll';

function findPluginDescriptors(root, found, seen) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const child = join(root, entry.name);
    let isDir = entry.isDirectory();
    // A submodule or shared checkout is often mounted through a junction or symlink.
    if (!isDir && entry.isSymbolicLink()) { try { isDir = statSync(child).isDirectory(); } catch { isDir = false; } }
    if (!isDir) continue;
    let identity;
    try { identity = normalizeComparisonPath(realpathSync(child)); } catch { continue; }
    if (seen.has(identity)) continue;
    seen.add(identity);
    let files;
    try { files = readdirSync(child); } catch { continue; }
    const descriptors = files.filter(name => name.toLowerCase().endsWith('.uplugin'));
    if (descriptors.length || files.includes('.ubtignore')) {
      for (const name of descriptors) if (name.toLowerCase() === `${PLUGIN_NAME.toLowerCase()}.uplugin`) found.push(child);
      continue;
    }
    findPluginDescriptors(child, found, seen);
  }
}

/**
 * Resolve the UEMCP editor module for a project the way Unreal finds it:
 * <project>/Plugins first, then each AdditionalPluginDirectories entry.
 * Returns { dll, pluginDirs, roots, candidates }; dll is null when no
 * candidate exists, and pluginDirs is empty when no UEMCP.uplugin was found.
 */
export function resolvePluginBinary(uprojectPath, descriptor = {}) {
  const projectDir = dirname(uprojectPath);
  const extra = Array.isArray(descriptor?.AdditionalPluginDirectories) ? descriptor.AdditionalPluginDirectories : [];
  const roots = [join(projectDir, 'Plugins'), ...extra.filter(dir => typeof dir === 'string' && dir).map(dir => resolve(projectDir, dir))];
  const pluginDirs = [];
  const seen = new Set();
  for (const root of roots) findPluginDescriptors(root, pluginDirs, seen);
  // The fixed Plugins/UEMCP path the runner always used stays the first
  // candidate, so a host that ships a built Plugins/UEMCP resolves as before.
  const candidates = [join(projectDir, 'Plugins', PLUGIN_NAME, 'Binaries', 'Win64', PLUGIN_DLL)];
  const add = path => { if (!candidates.some(known => normalizeComparisonPath(known) === normalizeComparisonPath(path))) candidates.push(path); };
  for (const dir of pluginDirs) add(join(dir, 'Binaries', 'Win64', PLUGIN_DLL));
  // The project's Binaries holds UEMCP only when a found plugin was built into it.
  if (pluginDirs.length) add(join(projectDir, 'Binaries', 'Win64', PLUGIN_DLL));
  return { dll: candidates.find(path => existsSync(path)) ?? null, pluginDirs, roots, candidates };
}

function pickTarget(args) {
  if (args.uproject) return { uprojectPath: resolve(args.uproject), targetAlias: null };
  const targets = readProjectTargets({ repoRoot: REPO_ROOT, profile: args.profile ?? undefined });
  const candidates = targets.candidates ?? [];
  if (candidates.length === 0) throw Object.assign(new Error(`no targets resolved (status ${targets.status}); pass --uproject or add .uemcp-targets.json`), { exitCode: 2 });
  if (args.target) {
    const hit = candidates.find(c => c.targetAlias === args.target);
    if (!hit) throw Object.assign(new Error(`target alias not found: ${args.target}`), { exitCode: 2 });
    return hit;
  }
  return candidates[0];
}

// Bind only for preflight, close immediately; never connect to or stop another listener.
export function nativePortAvailable(port = 55558) {
  return new Promise(resolveResult => {
    const probe = createServer();
    probe.once('error', () => resolveResult(false));
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolveResult(true)));
  });
}

export async function main(argv, { runner = createProcessRunner({ defaultOutputLimitBytes: DEFAULT_OUTPUT_LIMIT_BYTES }), env = process.env, listEditors = listEditorProcesses, portAvailable = nativePortAvailable } = {}) {
  const args = parseRunnerArgs(argv);
  if (args.help) {
    console.log('Usage: run-native-tests.bat [--profile <name>] [--test-profile <name>] [--target <alias>] [--uproject <path>] [--engine-root <path>] [--filter <prefix>] [--timeout-ms <n>] [--output-limit-bytes <n>] [--report-dir <dir>] [--failure-evidence-dir <new-private-dir>] [--dry-run] [--extra-arg <value>]...');
    return 0;
  }
  const testProfile = args.testProfile ? loadTestProfile(args.testProfile) : null;
  const requireRenderer = testProfile?.capabilities?.includes('rendered') ?? false;
  if (testProfile && (testProfile.runner !== 'native' || testProfile.suites.length !== 1 || testProfile.suites[0].name !== 'native')) throw new Error('--test-profile must select a native profile with one native suite');
  const expectedNames = testProfile ? testProfile.suites.flatMap(suite => suite.cases) : null;
  // A required profile chooses its own complete filter unless explicitly overridden.
  if (expectedNames && !argv.includes('--filter')) args.filter = expectedNames.join('+');
  const sourceState = testProfile ? collectSourceState(REPO_ROOT) : null;
  const fixtureIdentity = testProfile ? collectFixtureIdentity(REPO_ROOT, testProfile.fixturePaths) : null;
  const reportDir = args.reportDir ? resolve(args.reportDir) : mkdtempSync(join(tmpdir(), 'uemcp-native-'));
  const indexPath = join(reportDir, 'index.json');
  const profileReceipt = join(reportDir, 'execution-evidence.json');
  const reservation = join(reportDir, 'native-invocation.json');
  // Reserve once before preflight can write a replacement receipt. This also
  // prevents concurrent required runs from scoring each other's index.
  if (!args.dryRun && (existsSync(reservation) || existsSync(profileReceipt))) {
    console.error(`[ERROR] REPORT_PREEXISTING: use a fresh --report-dir; previous results preserved at ${reportDir}`);
    return 4;
  }
  if ((testProfile || args.failureEvidenceDir) && !args.dryRun) {
    try {
      if (existsSync(indexPath)) {
        console.error(`[ERROR] REPORT_PREEXISTING: existing report at ${indexPath}`);
        return 4;
      }
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(reservation, JSON.stringify({ startedAt: new Date().toISOString(), pid: process.pid }) + '\n', { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      console.error(`[ERROR] REPORT_PREEXISTING: use a fresh --report-dir; previous results preserved at ${reportDir}`);
      return 4;
    }
  }
  let started = Date.now();
  let result = { status: 'not_started', exitCode: null };
  let parsed = { tests: [] };
  let capture = null, launchedProject, launchedPlugin;
  function finish(exitCode, problems = []) {
    if (testProfile && !args.dryRun) {
      const evidence = {
        schemaVersion: 1, profile: testProfile.name, manifestDigest: testProfile.manifestDigest,
        sourceState, fixtureIdentity,
        suites: [{ name: 'native', state: exitCode === 0 ? 'passed' : 'failed', cases: parsed.tests.map(test => ({
          name: test.path, state: test.state === 'Success' && test.hasFullPath && !test.errors.length && !test.skips.length ? 'passed' : 'failed',
          ...(test.errors.length ? { errors: test.errors } : {}),
          ...(requireRenderer ? { renderers: test.renderers } : {}),
        })) }],
        editor: { status: result.status, exitCode: result.exitCode },
        startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(),
      };
      try {
        problems.push(...validateExecution(evidence, testProfile, collectSourceState(REPO_ROOT)));
        if (collectFixtureIdentity(REPO_ROOT, testProfile.fixturePaths).digest !== fixtureIdentity.digest) problems.push('fixtures changed during native execution');
      } catch (error) { problems.push(`evidence validation failed: ${error.message}`); }
      if (problems.length) exitCode = exitCode || 1;
      evidence.suites[0].state = exitCode === 0 ? 'passed' : 'failed';
      evidence.problems = problems;
      evidence.exitCode = exitCode;
      mkdirSync(reportDir, { recursive: true });
      writeFileSync(profileReceipt, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    }
    for (const problem of problems) console.error(`[ERROR] ${problem}`);
    if (capture && exitCode !== 0) {
      try {
        recordNativeFailure(capture, { result, exitCode, problems, project: launchedProject, pluginDll: launchedPlugin, reportDir });
        console.error(`[EVIDENCE] First failure: ${join(capture.dir, 'failure.json')}`);
      } catch (error) { console.error(`[ERROR] Failure evidence incomplete in ${capture.dir}: ${error.message}`); }
    }
    if (!testProfile && !args.reportDir && exitCode === 0) rmSync(reportDir, { recursive: true, force: true });
    return exitCode;
  }
  try {
    const target = pickTarget(args);
    const uprojectPath = target.uprojectPath;
    if (!existsSync(uprojectPath)) { console.error(`[ERROR] uproject not found: ${uprojectPath}`); return finish(2, ['native preflight failed']); }
    const uproject = JSON.parse(readFileSync(uprojectPath, 'utf8'));
    const engineRoot = args.engineRoot ?? resolveEngineRootForProject({ engineAssociation: uproject.EngineAssociation, env, existsImpl: existsSync });
    if (!engineRoot) { console.error(`[ERROR] no engine root: set UE_ENGINE_ROOT or pass --engine-root (EngineAssociation=${uproject.EngineAssociation})`); return finish(2, ['native preflight failed']); }
    const plugin = resolvePluginBinary(uprojectPath, uproject);
    const dll = plugin.dll;
    if (!dll) {
      if (!plugin.pluginDirs.length && !existsSync(join(dirname(uprojectPath), 'Plugins', PLUGIN_NAME))) {
        console.error(`[ERROR] plugin not found: no ${PLUGIN_NAME}.uplugin under ${plugin.roots.join(', ')} (Plugins/ and the .uproject's AdditionalPluginDirectories)`);
      } else {
        console.error(`[ERROR] plugin DLL not built: none of ${plugin.candidates.join(', ')} exists (run Build.bat; verify-deploy.bat reports NEEDS-BUILD)`);
      }
      return finish(2, ['native preflight failed']);
    }
    const command = buildEditorCommand({ engineRoot, uprojectPath, filter: args.filter, reportDir,
      rendered: requireRenderer, extraArgs: args.extraArgs });
    if (args.failureEvidenceDir) configureFailureEvidence(args.failureEvidenceDir, command, reportDir);
    console.log(`Target : ${uprojectPath}${target.targetAlias ? ` (${target.targetAlias})` : ''}`);
    console.log(`Engine : ${engineRoot}`);
    console.log(`Plugin : ${dll}`);
    console.log(`Filter : ${args.filter}`);
    console.log(`Report : ${reportDir}`);
    if (args.dryRun) { console.log(`Command: "${command.file}" ${command.args.map(a => (a.includes(' ') ? `"${a}"` : a)).join(' ')}`); return 0; }

    const editors = listEditors({ strict: Boolean(testProfile) });
    if (testProfile && editors.some(editor => !editor.uprojectPath || normalizeComparisonPath(editor.uprojectPath) === normalizeComparisonPath(uprojectPath))) {
      console.error('[ERROR] required native run refuses an existing editor for this project or an editor with unknown project identity'); return finish(2, ['existing or unidentified editor']);
    }
    if (!testProfile && editors.length > 0) console.warn(`[WARN] ${editors.length} other editor process(es) detected during optional native run.`);
    if (testProfile) {
      const override = command.args.find(arg => /^[-/]UEMCPTcpPort=/i.test(arg));
      const configured = override?.slice(override.indexOf('=') + 1);
      if (override && (!/^\d+$/.test(configured) || Number(configured) < 1 || Number(configured) > 65535)) {
        return finish(2, ['invalid native TCP port override']);
      }
      const ini = join(dirname(uprojectPath), TRANSPORT_FILES[0]);
      const port = override ? Number(configured) : (existsSync(ini) && iniPort(readFileSync(ini, 'utf8'), 'UEMCP', 'TcpPort')) || 55558;
      if (!await portAvailable(port)) return finish(2, [`occupied or unavailable port ${port}`]);
    }
    started = Date.now();
    if (args.failureEvidenceDir) {
      capture = prepareFailureEvidence(args.failureEvidenceDir, command);
      launchedProject = uprojectPath;
      launchedPlugin = dll;
      recordNativeLaunch(capture, { command, reportDir, started, filter: args.filter, engineRoot, pluginDll: dll });
    }
    // process-runner: run(executable, args, { cwd, env, timeoutMs, outputLimitBytes, stdin })
    // resolves { status: 'exited' | 'timed_out' | 'spawn_failed' | ..., exitCode, signal, stdout, stderr }.
    // executable and cwd must be absolute paths.
    result = await runner.run(command.file, command.args, {
      timeoutMs: args.timeoutMs,
      cwd: dirname(uprojectPath),
      ...(args.outputLimitBytes !== null ? { outputLimitBytes: args.outputLimitBytes } : {}),
    });
    console.log(`Editor ${result.status}, exit ${result.exitCode ?? 'null'}, after ${Math.round((Date.now() - started) / 1000)}s`);
    if (result.status === 'timed_out') { console.error(`[ERROR] timed out after ${args.timeoutMs}ms; process tree killed`); return finish(3, ['editor timed out']); }
    if (result.status === 'spawn_failed') { console.error(`[ERROR] could not start ${command.file}: ${result.stderr}`); return finish(2, ['editor spawn failed']); }

    if (result.status === 'output_limit') {
      const limit = args.outputLimitBytes ?? DEFAULT_OUTPUT_LIMIT_BYTES;
      console.error(`[ERROR] output_limit: editor output exceeded ${limit} bytes per stream. Raise the limit with --output-limit-bytes <n>.`);
      return finish(1, ['editor output limit exceeded']);
    }

    try { parsed = loadReport(indexPath, started); }
    catch (e) {
      if (!(e instanceof NativeReportError)) throw e;
      const stderrDetail = e.code === 'REPORT_MISSING' ? `\nlast stderr:\n${(result.stderr ?? '').slice(-2000)}` : '';
      console.error(`[ERROR] ${e.code}: ${e.message}${stderrDetail}`);
      return finish(4, [`${e.code}: ${e.message}`]);
    }
    for (const line of summarizeReport(parsed)) console.log(line);
    const requirements = { expectedNames, editorResult: result, requireRenderer };
    return finish(reportExitCode(parsed, requirements), reportProblems(parsed, requirements));
  } catch (error) {
    return finish(2, [`native runner error: ${error.message}`]);
  }
}

if (isCliEntry(import.meta.url)) {
  main(process.argv.slice(2)).then(code => process.exit(code), err => { console.error(`[ERROR] ${err.message}`); process.exit(err.exitCode ?? 2); });
}
