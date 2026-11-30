// test-plugin-version-bump.mjs — unit tests for the CI plugin-version gate.
// Pure verdict only; the git-reading CLI runs in the rotation workflow.
//
// Run: cd server && node test-plugin-version-bump.mjs

import { evaluateVersionBump, deployVisiblePluginChanges } from './check-plugin-version-bump.mjs';
import { TestRunner } from './test-helpers.mjs';

const t = new TestRunner('plugin version bump gate Tests');

const v24 = { manifestVersion: '1.0.24', upluginVersion: 25, upluginVersionName: '1.0.24' };
const v25 = { manifestVersion: '1.0.25', upluginVersion: 26, upluginVersionName: '1.0.25' };
const cpp = 'plugin/UEMCP/Source/UEMCP/Private/ActorHandlers.cpp';

t.assert(
  evaluateVersionBump({ changedPaths: ['server/server.mjs', 'docs/a.md'], base: v24, head: v24 }).ok,
  'a server-only change needs no bump',
);
t.assert(
  !evaluateVersionBump({ changedPaths: [cpp], base: v24, head: v24 }).ok,
  'a plugin source change without a bump fails',
);
t.assert(
  evaluateVersionBump({ changedPaths: [cpp, 'manifest.json', 'plugin/UEMCP/UEMCP.uplugin'], base: v24, head: v25 }).ok,
  'a plugin source change with a lockstep bump passes',
);
t.assert(
  !evaluateVersionBump({ changedPaths: [cpp], base: v24, head: { ...v25, upluginVersion: 25 } }).ok,
  'bumping the manifest but not the uplugin integer fails',
);
t.assert(
  !evaluateVersionBump({ changedPaths: [cpp], base: v24, head: { ...v24, upluginVersion: 26 } }).ok,
  'bumping the uplugin integer but not the manifest fails',
);
t.assert(
  !evaluateVersionBump({ changedPaths: [cpp], base: v24, head: { ...v25, upluginVersionName: '1.0.24' } }).ok,
  'a VersionName out of lockstep with the manifest fails',
);
t.assert(
  !evaluateVersionBump({ changedPaths: [cpp], base: v25, head: { ...v24, manifestVersion: '1.0.26', upluginVersionName: '1.0.26' } }).ok,
  'a decreasing uplugin Version fails',
);
t.assert(
  !evaluateVersionBump({ changedPaths: ['plugin/UEMCP/UEMCP.uplugin'], base: v24, head: { ...v24, upluginVersionName: '1.0.24' } }).ok,
  'a uplugin dependency change without a bump fails',
);
t.assert(
  deployVisiblePluginChanges(['plugin/UEMCP/Binaries/Win64/x.dll', 'plugin/UEMCP/Intermediate/a.obj']).length === 0,
  'Binaries/ and Intermediate/ paths are not deploy-visible',
);
t.assert(
  deployVisiblePluginChanges(['plugin\\UEMCP\\Source\\a.cpp']).length === 1,
  'backslash paths are normalised',
);

process.exit(t.summary());
