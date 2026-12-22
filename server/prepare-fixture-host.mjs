#!/usr/bin/env node
// Source-only, invocation-owned host staging. Build/runtime tools own generated output.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isCliEntry } from './cli-entry.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = 'server/fixtures/uemcp-fixture';
const PLUGIN = 'plugin/UEMCP';
const ALLOWLIST = 'server/fixtures/host-source-files.json';
const GENERATED = new Set(['Binaries', 'Intermediate', 'Saved', 'DerivedDataCache', '.vs']);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));

// Shared with explicit author/export commands. Source-verified for UE 5.3/5.6;
// the canonical host config defines the isolated graph and safe fallback roots.
export const unattendedPrivacyArg = '-ini:EditorSettings:[/Script/UnrealEd.CrashReportsPrivacySettings]:bSendUnattendedBugReports=False,[/Script/UnrealEd.AnalyticsPrivacySettings]:bSendUsageData=False';

export const ownedHostEngineArgs = Object.freeze([
  '-nowrite', '-ddc=UEMCPOwnedDDC', '-NoDDCCleanup',
  '-UDPMESSAGING_TRANSPORT_ENABLE=False',
  '-DisablePlugins=Fab',
  unattendedPrivacyArg,
  '-ini:Engine:[Zen]:AutoLaunch=False,[Zen.ConnectExisting]:HostName=127.0.0.1,[Zen.ConnectExisting]:Port=0',
]);

// Reviewed runtime policy, independent of historical manifests or mutable repo
// bytes. Only LF/CRLF differences are ignored. Policy edits require review.
const OWNED_CONFIG_SHA256 = '7c651ad2491cd42d99b6152c15a90917c9477eaedfd2e6ce591f75d6c29c0195';
export function validateOwnedHostIsolation({ outputRoot, engineRoot }) {
  outputRoot = safePath(outputRoot);
  const manifest = json(safePath(join(outputRoot, 'host-manifest.json')));
  if (manifest.schemaVersion !== 1 || manifest.outputRoot !== outputRoot || !manifest.invocationId) throw new Error('Host ownership mismatch');
  if (JSON.stringify(engineIdentity(engineRoot ?? manifest.engine.root)) !== JSON.stringify(manifest.engine)) throw new Error('Requested engine identity differs from staged engine');
  const config = readFileSync(safePath(join(outputRoot, 'host/Config/DefaultEngine.ini')), 'utf8').replace(/\r\n/g, '\n');
  if (hash(config) !== OWNED_CONFIG_SHA256) throw new Error('Staged isolation configuration differs from reviewed owned DDC policy');
  for (const prefix of ['host', 'host/Plugins/UEMCP']) {
    const savedConfig = safePath(join(outputRoot, prefix, 'Saved/Config'));
    if (existsSync(savedConfig) && walk(savedConfig).length) throw new Error('Generated Saved/Config overrides are not permitted for owned isolation');
  }
  safePath(join(manifest.engine.root, 'Engine/Binaries/Win64/UnrealEditor-Cmd.exe'));
  return manifest;
}

// Creates only invocation-owned scratch paths. This is launch policy, not proof
// of an OS sandbox: Windows known-folder APIs do not obey UserDir/TEMP.
export function prepareOwnedHostRuntime({ outputRoot, engineRoot, env = process.env }) {
  outputRoot = safePath(outputRoot);
  const manifest = validateOwnedHostIsolation({ outputRoot, engineRoot });
  const hostRoot = safePath(join(outputRoot, 'host'));
  const ddcRoot = safePath(join(hostRoot, 'DerivedDataCache'));
  if (process.platform === 'win32' && ddcRoot.length >= 119) throw new Error('Owned DDC path exceeds conservative UE Windows path limit; use a shorter stage root');
  const runtimeRoot = safePath(join(hostRoot, 'Saved', `runtime-${randomUUID()}`));
  const paths = Object.fromEntries(['User', 'Shaders', 'Temp'].map(name => [name, join(runtimeRoot, name)]));
  for (const path of [ddcRoot, ...Object.values(paths)]) mkdirSync(path, { recursive: true });
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (['TEMP', 'TMP'].includes(key.toUpperCase())) delete childEnv[key];
  childEnv.TEMP = paths.Temp;
  childEnv.TMP = paths.Temp;
  const args = [...ownedHostEngineArgs, `-UserDir=${paths.User}`, `-ShaderWorkingDir=${paths.Shaders}`];
  const record = { invocationId: manifest.invocationId, runtimeRoot, ddcRoot, args, environmentOverrides: { TEMP: paths.Temp, TMP: paths.Temp }, isolationStatus: 'source-reviewed; runtime validation required; not an OS sandbox' };
  writeFileSync(join(runtimeRoot, 'isolation.json'), JSON.stringify(record, null, 2), { flag: 'wx' });
  return { ...record, env: childEnv };
}

function safePath(path) {
  const absolute = resolve(path);
  let cursor = absolute;
  while (true) {
    if (existsSync(cursor) || (() => { try { lstatSync(cursor); return true; } catch { return false; } })()) {
      if (lstatSync(cursor).isSymbolicLink()) throw new Error(`Symlink/reparse path refused: ${cursor}`);
      if (resolve(realpathSync(cursor)).toLowerCase() !== cursor.toLowerCase()) throw new Error(`Path alias refused: ${cursor}`);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return absolute;
}

function walk(root, { generated = false, sourceGenerated = new Set() } = {}) {
  safePath(root);
  const files = [];
  function visit(dir, prefix = '') {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      const path = join(dir, entry.name);
      safePath(path);
      if (sourceGenerated.has(resolve(path))) {
        if (!entry.isDirectory()) throw new Error('Generated source root is not an ordinary directory: ' + path);
        continue;
      }
      if (entry.isDirectory()) {
        if (generated && GENERATED.has(entry.name) && (prefix === '' || prefix === 'Plugins/UEMCP/')) continue;
        visit(path, name + '/');
      } else if (entry.isFile()) files.push(name);
      else throw new Error(`Nonregular staging input: ${path}`);
    }
  }
  visit(root);
  return files.sort();
}

function expectedFiles(repoRoot) {
  safePath(join(repoRoot, ALLOWLIST));
  const allow = json(join(repoRoot, ALLOWLIST));
  if (allow.schemaVersion !== 1 || !Array.isArray(allow.files)) throw new Error('Invalid host allowlist');
  const seen = new Set();
  for (const name of allow.files) {
    if (typeof name !== 'string' || name.includes('\\') || name.split('/').some(p => !p || p === '.' || p === '..' || p.includes(':')) || !(name.startsWith(HOST + '/') || name.startsWith(PLUGIN + '/'))) throw new Error(`Invalid allowed path: ${name}`);
    if (seen.has(name.toLowerCase())) throw new Error(`Path collision: ${name}`);
    seen.add(name.toLowerCase());
  }
  // Only these two plugin build-output roots are excluded from source staging.
  // Inspect HEAD and index even when absent; staged deletions remain source.
  const generatedRoots = [PLUGIN + '/Binaries', PLUGIN + '/Intermediate'];
  const beneathGenerated = name => generatedRoots.some(root => name.toLowerCase() === root.toLowerCase() || name.toLowerCase().startsWith(root.toLowerCase() + '/'));
  if (allow.files.some(beneathGenerated)) throw new Error('Generated plugin roots cannot be allowlisted source');
  let tracked;
  try {
    const git = args => execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean);
    tracked = [...git(['ls-files', '--cached', '-z']), ...git(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])];
  } catch { throw new Error('Cannot inspect Git tracked source membership'); }
  if (tracked.some(beneathGenerated)) throw new Error('Generated plugin roots contain Git tracked source');
  const sourceGenerated = new Set(generatedRoots.map(root => safePath(join(repoRoot, root))));
  const actual = [HOST, PLUGIN].flatMap(root => walk(join(repoRoot, root), { sourceGenerated }).map(name => root + '/' + name)).sort();
  if (JSON.stringify(actual) !== JSON.stringify([...allow.files].sort())) throw new Error('Source membership differs from reviewed host allowlist');
  return actual.map(source => ({ source, destination: source.startsWith(HOST + '/') ? source.slice(HOST.length + 1) : 'Plugins/UEMCP/' + source.slice(PLUGIN.length + 1), sha256: hash(readFileSync(join(repoRoot, source))) }));
}

function engineIdentity(engineRoot) {
  const root = safePath(engineRoot);
  const path = safePath(join(root, 'Engine/Build/Build.version'));
  const build = json(path);
  for (const key of ['MajorVersion', 'MinorVersion', 'PatchVersion', 'Changelist']) if (!Number.isSafeInteger(build[key])) throw new Error(`Invalid engine identity: ${key}`);
  return { root, build, sha256: hash(readFileSync(path)) };
}

async function sourceIdentity(repoRoot) {
  const { collectSourceState } = await import('./execution-manifest.mjs');
  return collectSourceState(repoRoot);
}

async function requestedCorpus(repoRoot, version, verifyOwnedFixtureImpl) {
  if (version === null || version === undefined) return null;
  const { fixtureVersions, verifyOwnedFixture } = await import('./owned-serialization.mjs');
  if (typeof version !== 'string' || !fixtureVersions.includes(version)) throw new Error('Unsupported owned fixture version');
  const root = `server/fixtures/serialization/${version}`;
  const directory = safePath(join(repoRoot, root));
  // The canonical verifier proves saved-package layout, ownership, hashes and
  // independent UE oracle agreement. Staging additionally locks the whole corpus.
  const before = walk(directory).map(path => ({ path, sha256: hash(readFileSync(join(directory, path))) }));
  await (verifyOwnedFixtureImpl ?? verifyOwnedFixture)(directory, version);
  const manifest = json(join(directory, 'manifest.json'));
  const paths = ['manifest.json', ...Object.keys(manifest.files)].sort();
  if (JSON.stringify(before.map(f => f.path)) !== JSON.stringify(paths)) throw new Error('Owned corpus membership mismatch');
  const provenance = manifest.provenance;
  if (!provenance || !/^[a-f0-9-]{36}$/.test(provenance.invocationId) || !/^[a-f0-9]{40}$/.test(provenance.sourceHead) || typeof provenance.sourceDirty !== 'boolean') throw new Error('Owned corpus provenance missing');
  for (const key of ['hostManifestSha256', 'sourcePatchSha256', 'engineBuildSha256', 'allowlistSha256']) if (!/^[a-f0-9]{64}$/.test(provenance[key])) throw new Error(`Owned corpus provenance invalid: ${key}`);
  const after = walk(directory).map(path => ({ path, sha256: hash(readFileSync(join(directory, path))) }));
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Owned corpus changed during verification');
  // One bounded first-generation asset, not an arbitrary content-copy facility.
  const destination = 'Content/Serialization/BP_OwnedLink.uasset';
  if (!manifest.files[destination]) throw new Error('Owned corpus asset missing');
  const asset = after.find(file => file.path === destination);
  return { version, files: after, stagedFiles: [{ source: `${root}/${destination}`, destination, sha256: asset.sha256 }] };
}

function combinedFiles(sourceFiles, corpus) {
  const files = [...sourceFiles, ...(corpus?.stagedFiles ?? [])];
  const destinations = new Set();
  for (const file of files) {
    if (destinations.has(file.destination.toLowerCase())) throw new Error(`Staged destination collision: ${file.destination}`);
    destinations.add(file.destination.toLowerCase());
  }
  return files;
}

export async function prepareFixtureHost({ repoRoot = ROOT, outputRoot, engineRoot, fixtureVersion, sourceIdentityImpl = sourceIdentity, verifyOwnedFixtureImpl }) {
  if (!outputRoot || !engineRoot) throw new Error('Explicit outputRoot and engineRoot required');
  repoRoot = safePath(repoRoot);
  outputRoot = safePath(outputRoot);
  const rel = relative(repoRoot, outputRoot);
  if (!rel || (!rel.startsWith('..' + sep) && rel !== '..' && !rel.includes(':'))) throw new Error('Output must be outside source checkout');
  if (existsSync(outputRoot)) throw new Error('Output root must be fresh and absent');
  const corpus = await requestedCorpus(repoRoot, fixtureVersion, verifyOwnedFixtureImpl);
  const files = combinedFiles(expectedFiles(repoRoot), corpus);
  const engine = engineIdentity(engineRoot);
  const source = await sourceIdentityImpl(repoRoot);
  mkdirSync(outputRoot); // Deliberately no recursive creation of unowned parents.
  const manifest = { schemaVersion: 1, invocationId: randomUUID(), repoRoot, outputRoot, engine, source, corpus, files, allowlistSha256: hash(readFileSync(join(repoRoot, ALLOWLIST))), createdAt: new Date().toISOString() };
  writeFileSync(join(outputRoot, 'host-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
  for (const file of files) {
    const destination = join(outputRoot, 'host', file.destination);
    mkdirSync(dirname(destination), { recursive: true });
    const bytes = readFileSync(safePath(join(repoRoot, file.source)));
    if (hash(bytes) !== file.sha256) throw new Error(`Source changed while staging: ${file.source}`);
    writeFileSync(destination, bytes, { flag: 'wx' });
  }
  await validateFixtureHost({ repoRoot, outputRoot, sourceIdentityImpl, verifyOwnedFixtureImpl });
  return { manifestPath: join(outputRoot, 'host-manifest.json'), uprojectPath: join(outputRoot, 'host/UEMCPFixture.uproject'), manifest };
}

export async function validateFixtureHost({ repoRoot = ROOT, outputRoot, fixtureVersion, sourceIdentityImpl = sourceIdentity, verifyOwnedFixtureImpl, authoredAsset, materialLifecycleAssets, materialGraphAssets, projectPorts, worldRun }) {
  outputRoot = safePath(outputRoot);
  const manifest = json(safePath(join(outputRoot, 'host-manifest.json')));
  if (manifest.schemaVersion !== 1 || manifest.outputRoot !== outputRoot || manifest.repoRoot !== resolve(repoRoot) || !manifest.invocationId) throw new Error('Host ownership mismatch');
  if (hash(readFileSync(join(repoRoot, ALLOWLIST))) !== manifest.allowlistSha256) throw new Error('Host allowlist changed');
  if (fixtureVersion !== undefined && fixtureVersion !== manifest.corpus?.version) throw new Error('Requested fixture version differs from stage');
  const corpus = await requestedCorpus(repoRoot, manifest.corpus?.version, verifyOwnedFixtureImpl);
  if (JSON.stringify(corpus) !== JSON.stringify(manifest.corpus ?? null)) throw new Error('Owned corpus identity changed since staging');
  if (JSON.stringify(combinedFiles(expectedFiles(repoRoot), corpus)) !== JSON.stringify(manifest.files)) throw new Error('Source bytes changed since staging');
  if (JSON.stringify(await sourceIdentityImpl(repoRoot)) !== JSON.stringify(manifest.source)) throw new Error('Checkout identity changed since staging');
  if (JSON.stringify(engineIdentity(manifest.engine.root)) !== JSON.stringify(manifest.engine)) throw new Error('Engine identity changed since staging');
  const actual = walk(join(outputRoot, 'host'), { generated: true });
  const expected = manifest.files.map(f => f.destination).sort();
  if (authoredAsset !== undefined) {
    if (!['optional', 'required'].includes(authoredAsset) || manifest.corpus) throw new Error('Authored asset validation requires a source-only host');
    const asset = 'Content/Serialization/BP_OwnedLink.uasset';
    if (manifest.files.some(file => file.destination === asset)) throw new Error('Authored asset must not replace staged source');
    if (authoredAsset === 'required' || actual.includes(asset)) expected.push(asset);
    expected.sort();
  }
  if (materialGraphAssets !== undefined) {
    if (!['optional', 'required'].includes(materialGraphAssets) || manifest.corpus || authoredAsset !== undefined) throw new Error('Material graph assets require a source-only host');
    for (const name of ['MF_Scale', 'MF_Nested', 'M_Consumer', 'M_Invalid']) {
      const asset = `Content/MaterialGraphVerification/${name}.uasset`;
      if (materialGraphAssets === 'required' || actual.includes(asset)) expected.push(asset);
    }
    expected.sort();
  }
  if (materialLifecycleAssets !== undefined) {
    if (!['optional', 'required'].includes(materialLifecycleAssets) || manifest.corpus || authoredAsset !== undefined) throw new Error('Material lifecycle assets require a source-only host');
    for (const name of ['M_Parameters', 'MI_Parameters']) {
      const asset = `Content/MaterialVerification/${name}.uasset`;
      if (manifest.files.some(file => file.destination === asset)) throw new Error('Material lifecycle asset must not replace staged source');
      if (materialLifecycleAssets === 'required' || actual.includes(asset)) expected.push(asset);
    }
    expected.sort();
  }
  if (worldRun !== undefined) {
    if (!/^[a-f0-9]{32}$/.test(worldRun)) throw new Error('Invalid World fixture run');
    const map = `Content/__UEMCPWorld/${worldRun}/L_PlacedActors.umap`;
    if (actual.includes(map)) expected.push(map);
    expected.sort();
  }
  if (projectPorts !== undefined) {
    const ports = Object.values(projectPorts);
    if (ports.length !== 2 || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535) || ports[0] === ports[1] || manifest.corpus) throw new Error('Invalid generated transport config ports');
    const configs = {
      'Config/DefaultUEMCP.ini': `[UEMCP]\nTcpPort=${projectPorts.tcpPortCustom}`,
      'Config/DefaultRemoteControl.ini': `[/Script/RemoteControlCommon.RemoteControlSettings]\nRemoteControlHttpServerPort=${projectPorts.rcPort}`,
    };
    for (const [path, text] of Object.entries(configs)) {
      if (manifest.files.some(f => f.destination === path)) throw new Error('Generated transport config cannot replace staged source');
      if (readFileSync(safePath(join(outputRoot, 'host', path)), 'utf8').replace(/\r\n/g, '\n').trim() !== text) throw new Error('Unexpected generated transport config content');
      expected.push(path);
    }
    expected.sort();
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Staged source membership mismatch');
  for (const file of manifest.files) if (hash(readFileSync(join(outputRoot, 'host', file.destination))) !== file.sha256) throw new Error(`Staged bytes changed: ${file.destination}`);
  return manifest;
}

// Delegate process ownership, timeout/tree cleanup and report evaluation to the
// existing native runner. Never remove retained staging or evidence on failure.
export async function runFixtureHostNative({ repoRoot = ROOT, outputRoot, testProfile, timeoutMs = 900000, sourceIdentityImpl = sourceIdentity, fixtureVersion, verifyOwnedFixtureImpl }, { nativeMain } = {}) {
  if (!testProfile || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Native host requires testProfile and positive bounded timeout');
  const manifest = await validateFixtureHost({ repoRoot, outputRoot, sourceIdentityImpl, fixtureVersion, verifyOwnedFixtureImpl });
  const reportDir = join(outputRoot, `native-${randomUUID()}`);
  const runtime = prepareOwnedHostRuntime({ outputRoot });
  const { createProcessRunner } = await import('./deployment/process-runner.mjs');
  const processRunner = createProcessRunner({ defaultOutputLimitBytes: 8 * 1024 * 1024 });
  const run = nativeMain ?? (await import('./run-native-tests.mjs')).main;
  let code;
  let failure;
  try {
    code = await run(['--uproject', join(outputRoot, 'host/UEMCPFixture.uproject'), '--engine-root', manifest.engine.root,
      '--test-profile', testProfile, '--timeout-ms', String(timeoutMs), '--report-dir', reportDir,
      ...runtime.args.flatMap(arg => ['--extra-arg', arg])], {
      runner: { run: (file, args, options) => processRunner.run(file, args, { ...options, env: runtime.env }) },
    });
  } catch (error) { failure = error; }
  try { await validateFixtureHost({ repoRoot, outputRoot, sourceIdentityImpl, fixtureVersion, verifyOwnedFixtureImpl }); }
  catch (error) { failure = error; }
  writeFileSync(join(outputRoot, `lifecycle-${randomUUID()}.json`), JSON.stringify({ invocationId: manifest.invocationId, reportDir, testProfile, timeoutMs, exitCode: code ?? null, failure: failure?.message ?? null, completedAt: new Date().toISOString() }, null, 2));
  if (failure) throw failure;
  return code;
}

export async function main(argv) {
  const options = {};
  let validate = false;
  let native = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--validate') { validate = true; continue; }
    if (argv[i] === '--native') { native = true; continue; }
    const key = { '--repo-root': 'repoRoot', '--output-root': 'outputRoot', '--engine-root': 'engineRoot', '--test-profile': 'testProfile', '--timeout-ms': 'timeoutMs', '--fixture-version': 'fixtureVersion' }[argv[i]];
    if (!key || !argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Invalid argument: ${argv[i]}`);
    if (key === 'fixtureVersion' && options.fixtureVersion !== undefined) throw new Error('Only one --fixture-version may be staged');
    options[key] = argv[++i];
  }
  if (!options.outputRoot) throw new Error('--output-root required');
  if (options.timeoutMs) options.timeoutMs = Number(options.timeoutMs);
  if (native) { process.exitCode = await runFixtureHostNative(options); return; }
  const result = validate ? await validateFixtureHost(options) : await prepareFixtureHost(options);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
if (isCliEntry(import.meta.url)) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 2; });
