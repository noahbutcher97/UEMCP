// Reconcile the fixture inventory with the profiles the native runner actually selects.
// A match establishes test discovery. Unreal's exported results establish behavior.
import { readdirSync, readFileSync } from 'node:fs';
import { loadTestProfile } from './execution-manifest.mjs';
import { TestRunner } from './test-helpers.mjs';

const test = new TestRunner('native fixture lifetime inventory');
const staging = JSON.parse(readFileSync(new URL('./fixtures/host-source-files.json', import.meta.url))).files;
const base = 'plugin/UEMCP/Source/UEMCP/Private/Tests/';
const core = 'native-fixture-lifetime';
const rendered = 'native-fixture-lifetime-rendered';
const rig = 'native-fixture-lifetime-rigvm';
const rigEditing = 'native-rigvm-graph-editing';
const abilities = 'native-gameplay-abilities';
const materialGraph = 'native-material-graph-editing';
const families = [
  ['EdgeOnlyBPSerializerTests.cpp', core, ['UEMCP.SerializationOracle.PinDefaultSupplement']],
  ['UEMCPAssetEditorCaptureTests.cpp', core, ['UEMCP.AssetEditorCapture.CaptureUnsupportedHelper', 'UEMCP.AssetEditorCapture.FixtureExternalOwner', 'UEMCP.AssetEditorCapture.FixturePartialSetup']],
  ['UEMCPAssetEditorCaptureTests.cpp', rendered, ['Borrowed', 'Capture', 'Interrupt'].map(name => `UEMCP.AssetEditorCapture.FixtureEditorCloseAfterTick.${name}`)],
  ['UEMCPBlueprintHandlerTests.cpp', core, ['UEMCP.BlueprintHandlers.FixtureExternalOwner', 'UEMCP.BlueprintHandlers.PawnFixtureEarlyReturn', 'UEMCP.BlueprintHandlers.WriterPinDefaults']],
  ['UEMCPBlueprintHelperTests.cpp', core, ['UEMCP.BlueprintHelpers.VariableDefaults']],
  ['UEMCPCachePoseTests.cpp', core, ['UEMCP.Animation.CachedPoseReferences']],
  ['UEMCPGraphActionPlacementTests.cpp', core, ['UEMCP.GraphActions.AssetPlacement']],
  ['UEMCPMaterialParameterTests.cpp', core, ['UEMCP.MaterialParameters.AssociatedValues']],
  ['UEMCPGameplayAbilityTests.cpp', abilities, ['UEMCP.GameplayAbilities.Authoring']],
  ['UEMCPMaterialGraphTests.cpp', materialGraph, ['UEMCP.MaterialGraph.Editing']],
  ['UEMCPMontageTimelineTests.cpp', core, ['UEMCP.Animation.MontageTimeline']],
  ['UEMCPOwnedComponentEditTests.cpp', core, ['FixtureExternalOwner', 'FixtureInterruptedEdit', 'FixturePartialSetup'].map(name => `UEMCP.OwnedComponentEdit.${name}`)],
  ['UEMCPOwnedPieTests.cpp', core, ['UEMCP.PIEOwnership.QueuedReplacement', 'UEMCP.PIEOwnership.TimedOutStart']],
  ['UEMCPRigVMAuthoringTests.cpp', rigEditing, ['UEMCP.RigVM.GraphEditing']],
  ['UEMCPRigVMInspectionTests.cpp', rig, ['UEMCP.RigVM.RuntimeAssetInspection']],
];
// Transport and pixels exercise values. UEMCPTestObject supplies a reflected type.
// UEMCPTests uses transient objects and one test-only dispatch entry whose owner is
// the editor process. Its registration check belongs to native-core.
const otherUnits = ['MCPServerTransportPolicyTests.cpp', 'MCPThreadMarshalTests.cpp', 'UEMCPPieViewportPixelsTests.cpp', 'UEMCPTestObject.cpp', 'UEMCPTests.cpp'];
// Author and reload each need their own editor process, so run-world-fixture.mjs runs these cases, not a profile.
const worldFixture = ['UEMCPWorldMapFixtureTests.proposal.cpp', 'WorldPackageReader.proposal.h', 'SummaryAllocationPreflight.proposal.h', 'BoundedPackageArchive.proposal.h'];
const sharedHeaders = ['UEMCPAnimationFixtureChecks.h', 'UEMCPFixtureLifetime.h', 'UEMCPTestObject.h'];
const isNativeSource = file => /\.(?:cpp|h|inl|hpp|cxx|cc)$/i.test(file);
function checkSources(root, classified) {
  const known = new Set(classified);
  const files = readdirSync(new URL('../' + root, import.meta.url), { recursive: true })
    .map(file => file.replaceAll('\\', '/')).filter(isNativeSource);
  const staged = staging.filter(file => file.startsWith(root) && isNativeSource(file)).map(file => file.slice(root.length));
  for (const file of new Set([...known, ...files, ...staged])) {
    test.assert(known.has(file) && files.includes(file), `source has an ownership disposition: ${root}${file}`);
    test.assert(staged.includes(file), `owned host stages ${file}`);
  }
  return files;
}
checkSources(base, [...families.map(([file]) => file), ...otherUnits, ...worldFixture, ...sharedHeaders]);
for (const profile of [core, rendered, rig, rigEditing, abilities, materialGraph]) {
  const required = families.filter(([, route]) => route === profile).flatMap(([, , cases]) => cases);
  const manifest = loadTestProfile(profile);
  const actual = manifest.suites[0].cases;
  for (const name of new Set([...required, ...actual])) {
    test.assert(required.includes(name) && actual.includes(name), `${profile} accounts for ${name}`);
  }
  test.assert(manifest.capabilities.includes(profile === rendered ? 'rendered' : 'nullrhi'), `${profile} selects its required renderer mode`);
  for (const file of manifest.fixturePaths) test.assert(staging.includes(file), `host includes ${file} required by ${profile}`);
}
const chooser = loadTestProfile('native-fixture-lifetime-chooser');
const chooserCase = 'UEMCPFixture.Chooser.ExistingResultPreservesCaller';
const fixtureSource = 'server/fixtures/uemcp-fixture/Source/';
const fixtureModule = fixtureSource + 'UEMCPFixture/';
// UBT compiles sources throughout each module. A new module also needs an inventory.
const moduleRules = readdirSync(new URL('../' + fixtureSource, import.meta.url), { recursive: true })
  .map(file => file.replaceAll('\\', '/')).filter(file => file.endsWith('.Build.cs'));
test.assert(moduleRules.length === 1 && moduleRules[0] === 'UEMCPFixture/UEMCPFixture.Build.cs',
  'every owned fixture module has a source inventory');
// External callers exercise several of these files without registering a native test.
const fixtureFiles = checkSources(fixtureModule, [
  'AuthorSerializationFixtureCommandlet.cpp', 'AuthorSerializationFixtureCommandlet.h', // saved Blueprint and graph dump
  'ChooserFixtureLibrary.cpp', 'ChooserFixtureLibrary.h', // native collision test and saved-data author
  'MaterialGraphOracle.cpp', 'MaterialGraphOracle.h', // editor material graph observations
  'VerifyMaterialLifecycleCommandlet.cpp', 'VerifyMaterialLifecycleCommandlet.h', // live and commandlet material callers
  'PhysicsAssetProbe.cpp', 'PhysicsAssetProbe.h', // borrowed world and transient preview component
  'WorldTickProbe.cpp', 'WorldTickProbe.h', // saved map owns the mover, observer and component during a game tick job
  'UEMCPFixture.cpp', // process-scoped material Remote Control setup
  'UEMCPFixtureEvaluationConfig.h', // saved input borrowed by the evaluation commandlet
]);
const registered = [];
for (const file of fixtureFiles) {
  const path = fixtureModule + file;
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  for (const match of source.matchAll(/IMPLEMENT_(?:SIMPLE|COMPLEX)_AUTOMATION_TEST\s*\(\s*\w+\s*,\s*"(UEMCPFixture\.[^"]+)"/g)) {
    registered.push(match[1]);
    test.assert(chooser.suites.some(suite => suite.cases.includes(match[1])),
      `fixture-module caller has a qualification disposition: ${match[1]}`);
  }
}
test.assert(registered.includes(chooserCase), 'owned fixture module registers the Chooser collision case');
test.assert(chooser.suites.length === 1 && chooser.suites[0].cases.length === 1 && chooser.suites[0].cases[0] === chooserCase,
  'fresh host qualification requires the exact Chooser collision case');
test.assert(chooser.capabilities.includes('owned-host') && chooser.capabilities.includes('nullrhi'),
  'Chooser provisioning selects an owned headless host');
test.summary();
process.exitCode = test.failed ? 1 : 0;
