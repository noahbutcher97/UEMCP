// Offline package dependencies in both directions: list_asset_imports and
// find_asset_referencers (EN-37, EN-8 P3). Contract:
// docs/specs/offline-asset-references.md.
//
// Three kinds of evidence, all project-less:
//   1. Synthetic projects written by fixtures/synthetic-package.mjs cover the
//      cases: a montage that plays a sequence, no importers, a folder prefix,
//      soft and editor-only references, a level, plugin content, a missing
//      path, unreadable packages and cache revalidation.
//   2. The committed UE 5.8.4 Chooser packages and the synthetic packages are
//      compared with the editor's own asset registry, recorded in
//      dependencies-oracle.json files (no editor needed to run this file).
//   3. The real MCP server refuses unknown arguments and returns a missing
//      path as a tool error.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createUemcpServer } from './create-uemcp-server.mjs';
import { executeOfflineTool, resetOfflineAssetCache } from './offline-tools.mjs';
import { buildSyntheticPackage, packageImports } from './fixtures/synthetic-package.mjs';
import { FakeMcpTransport } from './test-mcp-fake-transport.mjs';
import { TestRunner, createCanonicalScratchRoot, cleanupCanonicalScratchRoot } from './test-helpers.mjs';

const t = new TestRunner('Offline imports and reverse references');
const here = dirname(fileURLToPath(import.meta.url));
const SCRATCH_PREFIX = 'uemcp-offline-refs-';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const EDITOR_SKIPPED_SCRIPT = new Set(['/Script/CoreUObject', '/Script/Engine', '/Script/BlueprintGraph', '/Script/UnrealEd']);

async function check(name, run) {
  try { await run(); t.assert(true, name); }
  catch (error) { t.assert(false, name, error.stack || error.message); }
}

const call = (tool, params, root) => executeOfflineTool(tool, params, root);

function writePackage(root, packageName, spec, ext = '.uasset') {
  const [, mount, ...rest] = packageName.split('/');
  const contentDir = mount === 'Game' ? join(root, 'Content') : join(root, 'Plugins', mount, 'Content');
  const file = join(contentDir, ...rest) + ext;
  mkdirSync(dirname(file), { recursive: true });
  const bytes = buildSyntheticPackage({ packageName, ...spec });
  writeFileSync(file, bytes);
  return { file, bytes };
}

const SEQ = '/Script/Engine.AnimSequence';
const refTo = (packageName, className, usedInGame = true) => ({ packageName, className, usedInGame });
const importsOf = (...refs) => refs.reduce((rows, ref) => packageImports(rows, ref), []);

/**
 * The main synthetic project. AM_Swing plays AS_Swing and keeps an editor-only
 * preview sequence; a data asset soft-references AS_Soft; a level places the
 * montage; a project plugin's Blueprint uses AS_PluginOnly. AS_Orphan has no importers.
 */
function writeMainProject(root) {
  writeFileSync(join(root, 'RefFixture.uproject'), '{"FileVersion":3}\n');
  mkdirSync(join(root, 'Plugins', 'RefPlugin'), { recursive: true });
  writeFileSync(join(root, 'Plugins', 'RefPlugin', 'RefPlugin.uplugin'), '{"FileVersion":3}\n');
  for (const name of ['AS_Swing', 'AS_Preview', 'AS_Soft', 'AS_Orphan', 'AS_PluginOnly']) {
    writePackage(root, `/Game/Anim/${name}`, { assetClass: SEQ, imports: importsOf(refTo('/Game/Characters/SK_Hero', 'Skeleton')) });
  }
  writePackage(root, '/Game/Characters/SK_Hero', { assetClass: '/Script/Engine.Skeleton' });
  writePackage(root, '/Game/Anim/AM_Swing', {
    assetClass: '/Script/Engine.AnimMontage',
    imports: importsOf(refTo('/Game/Anim/AS_Swing', 'AnimSequence'), refTo('/Game/Anim/AS_Preview', 'AnimSequence', false)),
  });
  writePackage(root, '/Game/Data/DA_Moves', { softPackages: [{ package: '/Game/Anim/AS_Soft' }] });
  writePackage(root, '/Game/Maps/L_Arena', { assetClass: '/Script/Engine.World', imports: importsOf(refTo('/Game/Anim/AM_Swing', 'AnimMontage')) }, '.umap');
  writePackage(root, '/RefPlugin/BP_PluginUser', { assetClass: '/Script/Engine.Blueprint', imports: importsOf(refTo('/Game/Anim/AS_PluginOnly', 'AnimSequence')) });
}

function targetOf(result, pkg) {
  const row = result.targets.find(target => target.package === pkg);
  assert.ok(row, `${pkg} listed among targets`);
  return row;
}

const root = createCanonicalScratchRoot(SCRATCH_PREFIX);
try {
  writeMainProject(root);
  resetOfflineAssetCache();

  // ── list_asset_imports ──────────────────────────────────────
  await check('imports: a montage lists the sequence it plays as a hard, in-game dependency', async () => {
    const result = await call('list_asset_imports', { asset_path: '/Game/Anim/AM_Swing' }, root);
    assert.equal(result.package_name, '/Game/Anim/AM_Swing');
    assert.equal(result.class_name, '/Script/Engine.AnimMontage');
    assert.equal(result.dependency_flags, 'saved');
    assert.deepEqual(result.dependencies.hard, [
      { package: '/Game/Anim/AS_Preview', used_in_game: false },
      { package: '/Game/Anim/AS_Swing', used_in_game: true },
    ]);
    assert.deepEqual(result.dependencies.script, ['/Script/Engine']);
    assert.deepEqual(result.dependencies.soft, []);
    const object = result.imports.find(row => row.object_name === 'AS_Swing');
    assert.deepEqual(object, {
      import_index: object.import_index, class_package: '/Script/Engine', class_name: 'AnimSequence',
      object_name: 'AS_Swing', outer_import_index: 1, outer_name: '/Game/Anim/AS_Swing',
      package: '/Game/Anim/AS_Swing', optional: false, used_in_game: true,
    });
  });

  await check('imports: rows page with limit and offset', async () => {
    const all = await call('list_asset_imports', { asset_path: '/Game/Anim/AM_Swing' }, root);
    const page = await call('list_asset_imports', { asset_path: '/Game/Anim/AM_Swing', limit: 2, offset: 1 }, root);
    assert.equal(all.total_imports, 6);
    assert.equal(page.total_imports, 6);
    assert.equal(page.truncated, true);
    assert.deepEqual(page.imports, all.imports.slice(1, 3));
  });

  await check('imports: soft references are listed as soft dependencies', async () => {
    const result = await call('list_asset_imports', { asset_path: '/Game/Data/DA_Moves' }, root);
    assert.deepEqual(result.dependencies.soft, [{ package: '/Game/Anim/AS_Soft', used_in_game: true }]);
    assert.equal(result.total_imports, 0);
  });

  await check('imports: a level (.umap) reads like any package', async () => {
    const result = await call('list_asset_imports', { asset_path: '/Game/Maps/L_Arena' }, root);
    assert.deepEqual(result.dependencies.hard, [{ package: '/Game/Anim/AM_Swing', used_in_game: true }]);
  });

  await check('imports: a missing path is an error naming the path, not an empty result', async () => {
    await assert.rejects(call('list_asset_imports', { asset_path: '/Game/Anim/AS_Missing' }, root),
      error => error.code === 'ENOENT' && /Asset not found: \/Game\/Anim\/AS_Missing/.test(error.message));
  });

  // ── find_asset_referencers: one package ─────────────────────
  await check('referencers: the montage that plays a sequence is that sequence\'s referencer', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing' }, root);
    assert.equal(result.mode, 'package');
    assert.equal(result.scan_complete, true);
    assert.deepEqual(result.targets, [{
      package: '/Game/Anim/AS_Swing', class_name: SEQ, referencer_count: 1, in_game_referencer_count: 1,
      referencers: [{ package: '/Game/Anim/AM_Swing', kind: 'hard', used_in_game: true }],
    }]);
  });

  await check('referencers: an asset with no importers reports zero, with a complete scan', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Orphan' }, root);
    assert.equal(result.scan_complete, true);
    assert.equal(result.unreadable_count, 0);
    assert.equal(result.unreferenced_count, 1);
    assert.equal(targetOf(result, '/Game/Anim/AS_Orphan').referencer_count, 0);
    assert.equal(result.warning, undefined);
  });

  await check('referencers: an object path and an extension name the same package', async () => {
    for (const asset_path of ['/Game/Anim/AS_Swing.AS_Swing', '/Game/Anim/AS_Swing.uasset']) {
      const result = await call('find_asset_referencers', { asset_path }, root);
      assert.equal(result.targets[0].package, '/Game/Anim/AS_Swing');
      assert.equal(result.targets[0].referencer_count, 1);
    }
  });

  await check('referencers: a level and project plugin content count as referencers', async () => {
    const montage = await call('find_asset_referencers', { asset_path: '/Game/Anim/AM_Swing' }, root);
    assert.deepEqual(montage.targets[0].referencers, [{ package: '/Game/Maps/L_Arena', kind: 'hard', used_in_game: true }]);
    const plugin = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_PluginOnly' }, root);
    assert.deepEqual(plugin.targets[0].referencers, [{ package: '/RefPlugin/BP_PluginUser', kind: 'hard', used_in_game: true }]);
    assert.deepEqual(plugin.scan_roots, ['/Game/', '/RefPlugin/']);
  });

  await check('referencers: an editor-only reference counts, but not as an in-game use', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Preview' }, root);
    const row = result.targets[0];
    assert.deepEqual(row.referencers, [{ package: '/Game/Anim/AM_Swing', kind: 'hard', used_in_game: false }]);
    assert.equal(row.in_game_referencer_count, 0);
    assert.equal(result.unreferenced_count, 0);
    assert.equal(result.unreferenced_in_game_count, 1);
  });

  await check('referencers: soft references count unless include_soft is false', async () => {
    const soft = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Soft' }, root);
    assert.deepEqual(soft.targets[0].referencers, [{ package: '/Game/Data/DA_Moves', kind: 'soft', used_in_game: true }]);
    const hardOnly = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Soft', include_soft: false }, root);
    assert.equal(hardOnly.targets[0].referencer_count, 0);
  });

  await check('referencers: scan_prefix narrows where referencers are looked for', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing', scan_prefix: '/Game/Data' }, root);
    assert.deepEqual(result.scan_roots, ['/Game/Data/']);
    assert.equal(result.total_scanned, 1);
    assert.equal(result.targets[0].referencer_count, 0);
    assert.equal(result.targets[0].class_name, SEQ, 'a target outside the scan still gets its class');
  });

  // ── find_asset_referencers: a folder ────────────────────────
  await check('referencers: a folder prefix reports every package under it', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/' }, root);
    assert.equal(result.mode, 'folder');
    assert.deepEqual(result.targets.map(row => row.package), [
      '/Game/Anim/AM_Swing', '/Game/Anim/AS_Orphan', '/Game/Anim/AS_PluginOnly',
      '/Game/Anim/AS_Preview', '/Game/Anim/AS_Soft', '/Game/Anim/AS_Swing',
    ]);
    assert.equal(result.unreferenced_count, 1);
    assert.equal(result.unreferenced_in_game_count, 2);
  });

  await check('referencers: class_name and only_unreferenced filter folder targets', async () => {
    const sequences = await call('find_asset_referencers', { asset_path: '/Game/Anim/', class_name: 'AnimSequence' }, root);
    assert.equal(sequences.total_targets, 5);
    assert.ok(sequences.targets.every(row => row.class_name === SEQ));
    const full = await call('find_asset_referencers', { asset_path: '/Game/Anim/', class_name: SEQ, only_unreferenced: true }, root);
    assert.deepEqual(full.targets.map(row => row.package), ['/Game/Anim/AS_Orphan']);
    assert.equal(full.total_listed, 1);
  });

  await check('referencers: folder targets page with limit and offset', async () => {
    const page = await call('find_asset_referencers', { asset_path: '/Game/Anim/', limit: 2, offset: 3 }, root);
    assert.equal(page.total_targets, 6);
    assert.equal(page.truncated, true);
    assert.deepEqual(page.targets.map(row => row.package), ['/Game/Anim/AS_Preview', '/Game/Anim/AS_Soft']);
  });

  // ── errors ──────────────────────────────────────────────────
  await check('referencers: a missing package or folder is an error, not "no referencers"', async () => {
    for (const asset_path of ['/Game/Anim/AS_Missing', '/Game/Missing/', '/Unmounted/AS_Swing']) {
      await assert.rejects(call('find_asset_referencers', { asset_path }, root),
        error => error.code === 'ENOENT' && error.message.includes(`Asset not found: ${asset_path}`), asset_path);
    }
  });

  await check('referencers: malformed paths and unknown scan prefixes are refused', async () => {
    await assert.rejects(call('find_asset_referencers', { asset_path: 'Content/Anim/AS_Swing' }, root), /mounted package path/);
    await assert.rejects(call('find_asset_referencers', { asset_path: '/Game/../Anim/AS_Swing' }, root), /mounted package path/);
    await assert.rejects(call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing', scan_prefix: '/Engine/' }, root), /not under a project mount/);
  });

  await check('referencers: a scan_prefix that is not an existing folder is an error, not an empty complete scan', async () => {
    for (const scan_prefix of ['/Game/Missing/', '/Game/Missing', '/Game/Anim/AS_Swing', '/RefPlugin/Missing/']) {
      await assert.rejects(call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Orphan', scan_prefix }, root),
        error => error.code === 'ENOENT' && error.message.includes(`scan_prefix ${scan_prefix}`), scan_prefix);
    }
  });

  // ── cache and incomplete scans ──────────────────────────────
  await check('referencers: a repeat scan reuses headers, and a resaved package is reread', async () => {
    resetOfflineAssetCache();
    const first = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing' }, root);
    const second = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing' }, root);
    assert.equal(first.reparsed, first.total_scanned);
    assert.equal(second.reparsed, 0);
    // Resave the montage without the sequence; a later mtime forces a reread.
    const { file } = writePackage(root, '/Game/Anim/AM_Swing', { assetClass: '/Script/Engine.AnimMontage' });
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    const third = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing' }, root);
    assert.equal(third.reparsed, 1);
    assert.equal(third.targets[0].referencer_count, 0);
    writeMainProject(root);
    utimesSync(file, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  });

  await check('referencers: max_scan below the package count marks the scan incomplete', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Orphan', max_scan: 2 }, root);
    assert.equal(result.total_scanned, 2);
    assert.equal(result.scan_complete, false);
    assert.match(result.warning, /may still be referenced/);
  });

  await check('referencers: an unreadable package is listed and marks the scan incomplete', async () => {
    const broken = join(root, 'Content', 'Broken', 'Corrupt.uasset');
    mkdirSync(dirname(broken), { recursive: true });
    writeFileSync(broken, Buffer.from('not a package'));
    try {
      const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Orphan' }, root);
      assert.equal(result.scan_complete, false);
      assert.equal(result.unreadable_count, 1);
      assert.equal(result.unreadable[0].package, '/Game/Broken/Corrupt');
      assert.equal(result.targets[0].referencer_count, 0);
    } finally {
      writeFileSync(broken, buildSyntheticPackage({ packageName: '/Game/Broken/Corrupt' }));
    }
  });

  // ── read_package_inspection routes ordinary assets ──────────
  await check('read_package_inspection on an ordinary asset names list_asset_imports', async () => {
    const chooserRoot = join(here, 'fixtures', 'serialization', 'ue5.8-chooser-v1');
    const asset_path = '/Game/ChooserFixture/DA_Instances';
    for (const kind of ['rigvm', 'chooser']) {
      await assert.rejects(executeOfflineTool('read_package_inspection', { asset_path, kind }, chooserRoot, undefined, () => {}),
        error => /list_asset_imports/.test(error.message) && typeof error.code === 'string', kind);
    }
    await assert.rejects(executeOfflineTool('read_package_inspection', { asset_path }, chooserRoot),
      /Choose inspection kind rigvm or chooser\. To list an ordinary asset's imports/);
  });
} finally {
  resetOfflineAssetCache();
  cleanupCanonicalScratchRoot(root, SCRATCH_PREFIX);
}

// ── Package names compare without regard to case ──────────────
//
// Unreal package names are FNames, which compare case-insensitively, and a
// saved reference keeps whatever case its FName was first created with. A
// target spelled in another case, or a reference saved in another case, is the
// same package; matching them case-sensitively reports a used asset as unused.

const caseRoot = createCanonicalScratchRoot(SCRATCH_PREFIX);
try {
  writeFileSync(join(caseRoot, 'RefFixture.uproject'), '{"FileVersion":3}\n');
  for (const name of ['AS_Swing', 'AS_Kick', 'AS_Orphan']) writePackage(caseRoot, `/Game/Anim/${name}`, { assetClass: SEQ });
  writePackage(caseRoot, '/Game/Anim/AM_Swing', { assetClass: '/Script/Engine.AnimMontage', imports: importsOf(refTo('/Game/Anim/AS_Swing', 'AnimSequence')) });
  // A reference saved in another case than the file on disk.
  writePackage(caseRoot, '/Game/Data/DA_Kicks', { softPackages: [{ package: '/Game/anim/as_kick' }] });
  resetOfflineAssetCache();
  // Whether this file system finds a file under another case (Windows, macOS by default).
  const caseInsensitiveFs = (() => { try { readFileSync(join(caseRoot, 'Content', 'anim', 'as_swing.uasset')); return true; } catch { return false; } })();

  await check('case: a reference saved in another case still counts as a referencer', async () => {
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Kick' }, caseRoot);
    assert.equal(result.scan_complete, true);
    assert.deepEqual(result.targets[0].referencers, [{ package: '/Game/Data/DA_Kicks', kind: 'soft', used_in_game: true }]);
    const unused = await call('find_asset_referencers', { asset_path: '/Game/Anim/', only_unreferenced: true }, caseRoot);
    assert.deepEqual(unused.targets.map(row => row.package), ['/Game/Anim/AM_Swing', '/Game/Anim/AS_Orphan']);
  });

  await check('case: a target path in another case names the same package, in its saved case', async () => {
    if (!caseInsensitiveFs) {
      await assert.rejects(call('find_asset_referencers', { asset_path: '/Game/anim/as_swing' }, caseRoot), error => error.code === 'ENOENT');
      return;
    }
    const exact = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing' }, caseRoot);
    const other = await call('find_asset_referencers', { asset_path: '/Game/anim/as_swing' }, caseRoot);
    assert.equal(other.scan_complete, true);
    assert.deepEqual(other.targets, exact.targets);
    assert.equal(other.targets[0].package, '/Game/Anim/AS_Swing');
    assert.equal(other.targets[0].referencer_count, 1);
    const unused = await call('find_asset_referencers', { asset_path: '/Game/anim/as_swing', only_unreferenced: true }, caseRoot);
    assert.equal(unused.total_listed, 0, 'a referenced package is not listed as unreferenced');
  });

  await check('case: a folder and scan_prefix in another case match the same packages', async () => {
    if (!caseInsensitiveFs) return;
    const folder = await call('find_asset_referencers', { asset_path: '/Game/ANIM/', only_unreferenced: true }, caseRoot);
    assert.deepEqual(folder.targets.map(row => row.package), ['/Game/Anim/AM_Swing', '/Game/Anim/AS_Orphan']);
    const narrowed = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Kick', scan_prefix: '/Game/data/' }, caseRoot);
    assert.deepEqual(narrowed.targets[0].referencers.map(row => row.package), ['/Game/Data/DA_Kicks']);
  });

  await check('case: a package does not count as its own referencer under another case', async () => {
    writePackage(caseRoot, '/Game/Anim/AS_Self', { assetClass: SEQ, softPackages: [{ package: '/Game/anim/as_self' }] });
    const result = await call('find_asset_referencers', { asset_path: '/Game/Anim/AS_Self' }, caseRoot);
    assert.equal(result.targets[0].referencer_count, 0);
  });
} finally {
  resetOfflineAssetCache();
  cleanupCanonicalScratchRoot(caseRoot, SCRATCH_PREFIX);
}

// ── Editor oracle comparisons ─────────────────────────────────
//
// Mapping, read in source (UE 5.8.4): the editor's hard query returns
// import packages minus ScriptPackagesToSkip; its soft query returns saved
// soft references and build dependencies (neither carries the Hard property).

async function compareWithOracle(label, projectRoot, oracle) {
  resetOfflineAssetCache();
  const everything = await call('find_asset_referencers', { asset_path: '/Game/', limit: 5000 }, projectRoot);
  const byPackage = new Map(everything.targets.map(row => [row.package, row]));
  for (const [pkg, expected] of Object.entries(oracle.packages)) {
    if (oracle.excluded?.[pkg]) continue;
    await check(`${label}: ${pkg} matches the editor's dependencies and referencers`, async () => {
      const file = join(projectRoot, 'Content', pkg.slice('/Game/'.length));
      const bytes = (() => { try { return readFileSync(file + '.uasset'); } catch { return readFileSync(file + '.umap'); } })();
      assert.equal(sha256(bytes), expected.sha256, 'the oracle describes these exact bytes');
      const imports = await call('list_asset_imports', { asset_path: pkg }, projectRoot);
      const hard = [...imports.dependencies.hard.map(row => row.package), ...imports.dependencies.script]
        .filter(name => !EDITOR_SKIPPED_SCRIPT.has(name)).sort();
      const soft = [...imports.dependencies.soft.map(row => row.package), ...imports.dependencies.build].sort();
      assert.deepEqual(hard, expected.dependencies_hard, 'hard dependencies');
      assert.deepEqual(soft, expected.dependencies_soft, 'soft and build dependencies');
      const row = byPackage.get(pkg);
      assert.deepEqual(row.referencers.filter(r => r.kind === 'hard').map(r => r.package), expected.referencers_hard, 'hard referencers');
      assert.deepEqual(row.referencers.filter(r => r.kind !== 'hard').map(r => r.package), expected.referencers_soft, 'soft referencers');
    });
  }
}

const chooserFixture = join(here, 'fixtures', 'serialization', 'ue5.8-chooser-v1');
await compareWithOracle('UE 5.8.4 Chooser packages', chooserFixture,
  JSON.parse(readFileSync(join(chooserFixture, 'dependencies-oracle.json'), 'utf8')));

/** The exact synthetic packages the editor read for synthetic-dependencies-oracle.json. */
export function syntheticOracleSpecs() {
  const montageImports = importsOf(refTo('/Game/Synthetic/Anim/AS_Swing', 'AnimSequence'));
  packageImports(montageImports, refTo('/Game/Synthetic/Anim/AS_Preview', 'AnimSequence', false));
  const specs = [
    ['/Game/Synthetic/Anim/AM_Swing', '.uasset', {
      assetClass: '/Script/Engine.AnimMontage', imports: montageImports,
      softPackages: [{ package: '/Game/Synthetic/Anim/AS_Soft' }], build: ['/Game/Synthetic/Anim/AS_Build'],
    }],
    ['/Game/Synthetic/Maps/L_Test', '.umap', {
      assetClass: '/Script/Engine.World', imports: importsOf(refTo('/Game/Synthetic/Anim/AM_Swing', 'AnimMontage')),
    }],
  ];
  for (const name of ['AS_Swing', 'AS_Preview', 'AS_Soft', 'AS_Build', 'AS_Orphan']) {
    specs.push([`/Game/Synthetic/Anim/${name}`, '.uasset', { assetClass: SEQ }]);
  }
  return specs;
}

const syntheticRoot = createCanonicalScratchRoot(SCRATCH_PREFIX);
try {
  for (const [packageName, ext, spec] of syntheticOracleSpecs()) writePackage(syntheticRoot, packageName, spec, ext);
  await compareWithOracle('synthetic packages read by UE 5.8.4', syntheticRoot,
    JSON.parse(readFileSync(join(here, 'fixtures', 'synthetic-dependencies-oracle.json'), 'utf8')));
} finally {
  resetOfflineAssetCache();
  cleanupCanonicalScratchRoot(syntheticRoot, SCRATCH_PREFIX);
}

// ── MCP wire ──────────────────────────────────────────────────

async function withWire(projectRoot, run) {
  const cwd = createCanonicalScratchRoot(SCRATCH_PREFIX);
  let app;
  try {
    app = await createUemcpServer({
      env: {}, cwd, workspaceRoots: [], writeProjectCodenames: false,
      tcpCommandFn: async () => ({ status: 'success' }),
      httpCommandFn: async () => ({ Presets: [] }), stderr: { write() {} },
    });
    const transport = new FakeMcpTransport();
    await app.start(transport);
    await transport.sendClientRequest('initialize', {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'offline-references', version: '1.0' },
    });
    const callTool = (name, args = {}) => transport.sendClientRequest('tools/call', { name, arguments: args });
    const attached = await callTool('attach_project', { uproject_path: join(projectRoot, 'RefFixture.uproject') });
    assert.notEqual(attached.result?.isError, true, JSON.stringify(attached).slice(0, 400));
    await run(callTool, transport);
  } finally {
    try { if (app) await app.server.close(); }
    finally { cleanupCanonicalScratchRoot(cwd, SCRATCH_PREFIX); }
  }
}

const wireRoot = createCanonicalScratchRoot(SCRATCH_PREFIX);
try {
  writeMainProject(wireRoot);
  await withWire(wireRoot, async (callTool, transport) => {
    await check('wire: both tools are listed with the offline tools', async () => {
      const listed = await transport.sendClientRequest('tools/list', {});
      const names = listed.result.tools.map(tool => tool.name);
      assert.ok(names.includes('list_asset_imports') && names.includes('find_asset_referencers'));
    });
    await check('wire: a montage that plays a sequence is returned as its referencer', async () => {
      const response = await callTool('find_asset_referencers', { asset_path: '/Game/Anim/', class_name: 'AnimSequence', only_unreferenced: false });
      assert.notEqual(response.result.isError, true, response.result.content?.[0]?.text);
      const payload = JSON.parse(response.result.content[0].text);
      assert.deepEqual(targetOf(payload, '/Game/Anim/AS_Swing').referencers.map(row => row.package), ['/Game/Anim/AM_Swing']);
    });
    await check('wire: a stringified "false" from a client that stringifies booleans means false', async () => {
      const response = await callTool('find_asset_referencers', { asset_path: '/Game/Anim/', only_unreferenced: 'false', include_soft: 'false' });
      assert.notEqual(response.result.isError, true, response.result.content?.[0]?.text);
      const payload = JSON.parse(response.result.content[0].text);
      assert.equal(payload.only_unreferenced, false);
      assert.equal(payload.include_soft, false);
      assert.equal(payload.total_listed, 6, 'every target listed, not only the unreferenced');
    });
    await check('wire: a boolean sent as null takes its default', async () => {
      const response = await callTool('find_asset_referencers', { asset_path: '/Game/Anim/AS_Soft', only_unreferenced: null, include_soft: null });
      assert.notEqual(response.result.isError, true, response.result.content?.[0]?.text);
      const payload = JSON.parse(response.result.content[0].text);
      assert.equal(payload.include_soft, true, 'include_soft defaults to true');
      assert.equal(payload.only_unreferenced, false);
      assert.equal(payload.targets[0].referencer_count, 1, 'the soft referencer is counted');
    });
    await check('wire: a missing path is an isError tool result naming the path', async () => {
      for (const name of ['find_asset_referencers', 'list_asset_imports']) {
        const response = await callTool(name, { asset_path: '/Game/Anim/AS_Missing' });
        assert.equal(response.error, undefined, 'tool result, not a protocol failure');
        assert.equal(response.result.isError, true, name);
        assert.match(response.result.content[0].text, /Asset not found: \/Game\/Anim\/AS_Missing/);
      }
    });
    await check('wire: an undeclared argument is refused rather than silently widening the scan', async () => {
      const response = await callTool('find_asset_referencers', { asset_path: '/Game/Anim/AS_Swing', path_prefix: '/Game/Data' });
      assert.equal(response.result?.isError ?? Boolean(response.error), true);
      assert.match(JSON.stringify(response), /path_prefix/);
    });
    await check('wire: every tool layer names an undeclared argument and the accepted ones', async () => {
      const offline = await callTool('query_asset_registry', { class: 'DataTable' });
      assert.match(JSON.stringify(offline), /Unknown argument: class\. Accepted arguments: class_name/);
      const none = await callTool('list_plugins', { verbose: true });
      assert.match(JSON.stringify(none), /Unknown argument: verbose\. This tool takes no arguments/);
      const live = await callTool('call_tool', { tool: 'get_actors', arguments: { nmae: 'Hero' } });
      assert.match(JSON.stringify(live), /Unknown argument: nmae\. /);
    });
    await check('wire: read_package_inspection without kind is a tool error, not a thrown exception', async () => {
      const response = await callTool('read_package_inspection', { asset_path: '/Game/Anim/AM_Swing' });
      assert.equal(response.result?.isError ?? Boolean(response.error), true);
    });
  });
} finally {
  resetOfflineAssetCache();
  cleanupCanonicalScratchRoot(wireRoot, SCRATCH_PREFIX);
}

process.exitCode = t.summary() > 0 ? 1 : 0;
