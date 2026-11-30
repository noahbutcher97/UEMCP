import { fixture } from './owned-pie-test-fixture.mjs';
import { executeMenhanceTool } from './menhance-tcp-tools.mjs';
import { TestRunner } from './test-helpers.mjs';
import {
  createLiveSmokeCall,
  createSmokeOwnership,
  evaluateLiveSmokeGate,
  isNonMutatingNameConflict,
  isNotFoundCleanupError,
  isTransientPIEActorLookupError,
  loadLiveSmokeTools,
  pieSelectorFromSessionState,
  stopPIEAndWaitForStopped,
  unwrapLiveSmokeResponse,
} from './live-smoke-harness.mjs';

const epoch = '17e6c78c-95b3-4542-b8b9-8c541ff7ea94';
const runner = new TestRunner('live-smoke harness');

const skippedGate = evaluateLiveSmokeGate({});
runner.assert(skippedGate.shouldRun === false, 'missing UEMCP_LIVE_SMOKE does not run');
runner.assert(skippedGate.skipped === true, 'missing UEMCP_LIVE_SMOKE is a skip');
runner.assert(/UEMCP_LIVE_SMOKE/.test(skippedGate.reason), 'missing UEMCP_LIVE_SMOKE explains skip');
runner.assert(/live editor access/i.test(skippedGate.reason) && !/mutations/i.test(skippedGate.reason),
  'live opt-in describes editor access without claiming every smoke mutates');

const missingProjectRoot = evaluateLiveSmokeGate({ UEMCP_LIVE_SMOKE: '1' });
runner.assert(missingProjectRoot.shouldRun === false, 'live gate requires project root');
runner.assert(missingProjectRoot.exitCode === 2, 'missing project root is usage error');
runner.assert(missingProjectRoot.code === 'BLOCKED_CONFIG', 'missing explicit project reports BLOCKED_CONFIG');
runner.assert(/explicit project/.test(missingProjectRoot.reason), 'missing project explains explicit project requirement');

const ambientEnvRoot = evaluateLiveSmokeGate({
  UEMCP_LIVE_SMOKE: '1',
  UNREAL_PROJECT_ROOT: 'D:/Example/Project',
});
runner.assert(ambientEnvRoot.shouldRun === false, 'ambient UNREAL_PROJECT_ROOT is not enough for live smoke');
runner.assert(ambientEnvRoot.code === 'BLOCKED_CONFIG', 'ambient UNREAL_PROJECT_ROOT reports BLOCKED_CONFIG');

const readyGate = evaluateLiveSmokeGate({
  UEMCP_LIVE_SMOKE: '1',
  UEMCP_PROJECT_ATTACH_MODE: 'env',
  UNREAL_PROJECT_ROOT: 'D:/Example/Project',
});
runner.assert(readyGate.shouldRun === true, 'live gate runs with explicit env attach mode');

const explicitProjectGate = evaluateLiveSmokeGate({
  UEMCP_LIVE_SMOKE: '1',
  UEMCP_LIVE_PROJECT_ROOT: 'D:/Example/Project',
});
runner.assert(explicitProjectGate.shouldRun === true, 'live gate runs with explicit smoke project root');

const unwrapped = unwrapLiveSmokeResponse('compile_blueprint', {
  status: 'success',
  result: { compiled_ok: true },
});
runner.assert(unwrapped.compiled_ok === true, 'unwrap returns success result');

const directSample = unwrapLiveSmokeResponse('sample_pie_actor_state', {
  sample_count: 2,
  samples: [],
});
runner.assert(directSample.sample_count === 2, 'unwrap accepts local sample_pie_actor_state result');

await runner.assertRejects(
  () => Promise.resolve(unwrapLiveSmokeResponse('bad_tool', { status: 'error', error: 'bad' })),
  /bad_tool failed/,
  'unwrap throws on error envelope',
);

const logLines = [];
const call = createLiveSmokeCall({
  summarize: (label, result) => ({ label, id: result.id }),
  log: (line) => logLines.push(line),
});
const callResult = await call('create_blueprint', async () => ({
  status: 'success',
  result: { id: 'BP_Test' },
}));
runner.assert(callResult.id === 'BP_Test', 'call returns unwrapped result');
runner.assert(logLines.some((line) => /PASS create_blueprint/.test(line)), 'call logs PASS line');
runner.assert(logLines.some((line) => /"id":"BP_Test"/.test(line)), 'call logs summarized result');

runner.assert(isNotFoundCleanupError(new Error('asset_not_found: missing asset')), 'not-found cleanup classifier detects asset_not_found');
runner.assert(isNotFoundCleanupError(new Error('Actor does not exist')), 'not-found cleanup classifier detects does-not-exist');
runner.assert(!isNotFoundCleanupError(new Error('permission denied')), 'not-found cleanup classifier rejects unrelated error');

runner.assert(isNonMutatingNameConflict(new Error('blueprint_exists already exists')), 'name-conflict classifier detects existing Blueprint');
runner.assert(isNonMutatingNameConflict(new Error('name conflict: actor exists')), 'name-conflict classifier detects actor conflict');
runner.assert(!isNonMutatingNameConflict(new Error('compile failed')), 'name-conflict classifier rejects unrelated error');

runner.assert(
  isTransientPIEActorLookupError(new Error('tcp-55558: Actor was not found in the selected PIE world')),
  'PIE transient classifier detects actor-not-found during startup',
);
runner.assert(
  isTransientPIEActorLookupError(new Error('tcp-55558: PIE world instance 0 was not found')),
  'PIE transient classifier detects missing PIE instance during startup',
);
{
  const actorNotFound = new Error('tcp-55558: structured actor lookup failure');
  actorNotFound.code = 'ACTOR_NOT_FOUND';
  runner.assert(
    isTransientPIEActorLookupError(actorNotFound),
    'PIE transient classifier detects structured ACTOR_NOT_FOUND code',
  );
}
{
  const worldNotFound = new Error('tcp-55558: structured PIE world lookup failure');
  worldNotFound.wireError = { code: 'PIE_WORLD_NOT_FOUND' };
  runner.assert(
    isTransientPIEActorLookupError(worldNotFound),
    'PIE transient classifier detects structured wireError PIE_WORLD_NOT_FOUND code',
  );
}
runner.assert(
  !isTransientPIEActorLookupError(new Error('tcp-55558: compile failed')),
  'PIE transient classifier rejects unrelated errors',
);

{
  const id = '370e489b-c4f7-4061-9353-54a815433e7d';
  const stops = [];
  const reply = (state, busy) => ({ status: 'success', result: {
    session_id: id, ownership_epoch: epoch, state, owned: busy, editor_busy: busy, requested_stop: true, active_context_count: busy ? 1 : 0,
  } });
  const result = await stopPIEAndWaitForStopped({
    sessionId: id, ownershipEpoch: epoch,
    stop: async (token) => { stops.push(token); return reply('stopping', true); },
    getOwnership: async () => stops.length < 2 ? reply('stopping', true) : reply('released', false),
    getState: async () => ({ status: 'success', result: { pie_running: false, active_context_count: 0, contexts: [] } }),
    delaysMs: [0, 0, 0],
    log: () => {},
  });
  runner.assert(stops.length === 2 && stops.every(token => token === id), 'stop retries use the same owned session UUID');
  runner.assert(result.state.pie_running === false, 'stopPIEAndWaitForStopped returns stopped PIE state');
  await runner.assertRejects(() => stopPIEAndWaitForStopped({ stop: () => stops.push(null) }), /requires the session UUID/,
    'a missing token fails before any stop call');
  runner.assert(stops.length === 2, 'missing ownership never reaches a legacy stop');
}

const explicitDefaultPIE = pieSelectorFromSessionState({
  pie_running: true,
  active_context_count: 2,
  default_pie_instance: 0,
  contexts: [
    { pie_instance: 0, world_name: 'UEDPIE_0_TestMap', net_mode: 'ListenServer' },
    { pie_instance: 1, world_name: 'Untitled', net_mode: 'Client' },
  ],
});
runner.assert(explicitDefaultPIE.pie_instance === 0, 'PIE selector uses explicit default_pie_instance for multi-PIE');

const firstContextPIE = pieSelectorFromSessionState({
  pie_running: true,
  active_context_count: 1,
  contexts: [
    { pie_instance: 4, world_name: 'UEDPIE_4_TestMap' },
  ],
});
runner.assert(firstContextPIE.pie_instance === 4, 'PIE selector falls back to first context pie_instance');

const noPIESelector = pieSelectorFromSessionState({
  pie_running: false,
  active_context_count: 0,
  default_pie_instance: -1,
  contexts: [],
});
runner.assert(Object.keys(noPIESelector).length === 0, 'PIE selector is empty without an active context');

{
  const events = [];
  let active = 'borrowed';
  const retired = new Set();
  const envelope = result => ({ status: 'success', result });
  const ownershipStatus = id => ({
    session_id: id, ownership_epoch: epoch, owned: active === id, editor_busy: !!active,
    active_context_count: active ? 1 : 0,
    state: active === id ? 'active' : active ? 'foreign' : retired.has(id) ? 'released' : 'absent',
  });
  const stoppedTokens = [];
  const ownership = (extra = {}) => createSmokeOwnership({
    getState: async () => envelope({
      pie_running: !!active, active_context_count: active ? 1 : 0, contexts: active ? [{ pie_instance: 0 }] : [],
    }),
    getOwnership: async id => envelope(ownershipStatus(id)),
    stop: async id => {
      stoppedTokens.push(id);
      const matched = active === id;
      if (matched) { active = undefined; events.push('stop'); }
      retired.add(id);
      return envelope({ ...ownershipStatus(id), requested_stop: matched });
    },
    cleanupOptions: { delaysMs: [0], log: () => {}, errorLog: () => {} },
    ...extra,
  });
  const borrowed = ownership();
  await runner.assertRejects(() => borrowed.requireIdlePIE(), /requires idle PIE/, 'refuses preexisting PIE');
  await borrowed.cleanup();
  runner.assert(active === 'borrowed' && events.length === 0, 'leaves borrowed play session running');

  active = undefined;
  const interrupted = ownership();
  await interrupted.create('delete_asset_safe', '/Game/UniqueFixture', async () => {}, async () => events.push('asset'));
  await runner.assertRejects(() => interrupted.create('delete_actor', 'UniqueActor', async () => {
    throw new Error('editor spawned actor but reply was lost');
  }, async () => events.push('actor')), /reply was lost/, 'propagates lost spawn reply');
  await interrupted.cleanup();
  runner.assert(events.join() === 'actor,asset', 'retires attempted actor before its Blueprint on reply loss');
  const conflict = ownership();
  await runner.assertRejects(() => conflict.create('delete_asset_safe', '/Game/Borrowed', async () => {
    throw Object.assign(new Error('name conflict'), { code: 'BLUEPRINT_EXISTS' });
  }, async () => events.push('borrowed')), /name conflict/, 'reports existing asset');
  await conflict.cleanup();
  runner.assert(!events.includes('borrowed'), 'does not delete a conflicting existing asset');

  let retireCalls = 0;
  const incomplete = ownership({ cleanupOptions: { delaysMs: [0, 0], log: () => {} } });
  await incomplete.create('delete_asset_safe', '/Game/StillOnDisk', async () => {}, async () => {
    ++retireCalls;
    throw Object.assign(new Error('Package still exists'), { wireError: { code: 'FIXTURE_DELETE_INCOMPLETE' } });
  });
  await runner.assertRejects(() => incomplete.cleanup(), /Pending smoke fixtures: \/Game\/StillOnDisk/,
    'a surviving file remains in the cleanup ledger');
  runner.assert(retireCalls === 1, 'partial native deletion stops automatic retries');

  // Acked and lost starts alike can be replaced by another client or the editor.
  for (const dropped of [false, true]) {
    const scenario = dropped ? 'lost start reply' : 'acknowledged start';
    let id;
    const own = ownership();
    await own.create('delete_asset_safe', '/Game/UniqueFixture', async () => {}, async () => events.push('ambiguous'));
    active = undefined;
    const start = own.startPIE(async token => {
      id = active = token;
      if (dropped) throw new Error('start reply lost');
      return { ...ownershipStatus(id), requested: true };
    });
    if (dropped) await runner.assertRejects(() => start, /reply lost/, 'propagates original dropped start');
    else await start;
    active = 'replacement';
    await runner.assertRejects(() => own.requireOwnedPIE(), /foreign/, `${scenario}: rejects observation of a replacement with reused runtime selectors`);
    await runner.assertRejects(() => own.cleanup(), /foreign.*UniqueFixture/, `${scenario}: names deferred fixture while a foreign session is running`);
    runner.assert(active === 'replacement' && !events.includes('ambiguous') && stoppedTokens.at(-1) === id,
      `${scenario}: replacement survives scoped stop and independent fixtures survive cleanup`);
    active = undefined;
    await own.cleanup();
    events.length = 0;
  }

  let attempted;
  const lostStart = ownership();
  await runner.assertRejects(() => lostStart.startPIE(async id => {
    active = attempted = id; throw new Error('lost before acknowledgement');
  }), /lost before acknowledgement/, 'lost owned start preserves the original error');
  await lostStart.cleanup();
  runner.assert(active === undefined && retired.has(attempted), 'reconciles and stops a still-owned session after losing start reply');

  const delayed = ownership();
  await runner.assertRejects(() => delayed.startPIE(async id => {
    attempted = id; throw new Error('request was delayed');
  }), /delayed/, 'simulates an in-flight queued start');
  await delayed.cleanup();
  runner.assert(retired.has(attempted) && stoppedTokens.at(-1) === attempted, 'isolated stop tombstones the ID before a delayed start can arrive');

  const lostStop = ownership({
    stop: async id => { retired.add(id); active = undefined; throw new Error('stop reply lost'); },
  });
  await lostStop.startPIE(async id => { active = id; return { ...ownershipStatus(id), requested: true }; });
  await lostStop.cleanup();
  runner.assert(active === undefined, 'independent released readback confirms a dropped stop reply');

  const unsupported = ownership({ getOwnership: async () => { throw new Error('unknown ownership command'); } });
  const count = stoppedTokens.length;
  await runner.assertRejects(() => unsupported.startPIE(() => { throw new Error('legacy start dispatched'); }),
    /unknown ownership command/, 'older plugin fails the guard before any start');
  await unsupported.cleanup();
  runner.assert(stoppedTokens.length === count, 'unsupported guard never falls back to a legacy mutation');
}

// Use the same public executor and real ConnectionManager as the three live CLIs.
{
  const original = '/Game/Maps/First.First';
  let worldPath = original;
  let present = false;
  let blueprint = true;
  let marker;
  const query = async id => ({ status: 'success', result: {
    session_id: id, ownership_epoch: epoch, state: 'absent', owned: false, editor_busy: false,
    active_context_count: 0, world_path: worldPath, level_path: worldPath + ':PersistentLevel',
  } });
  const ownership = createSmokeOwnership({ getOwnership: query, cleanupOptions: { delaysMs: [0], log() {} } });
  const cm = { async send(_port, command, scope) {
    if (scope.world_path !== worldPath || scope.level_path !== worldPath + ':PersistentLevel' ||
        scope.expected_ownership_epoch !== epoch) throw Object.assign(new Error('map changed'), { code: 'FIXTURE_SCOPE_CHANGED' });
    if (command === 'spawn_fixture_actor') { marker = scope.owner_id; present = true; return { status: 'success', result: {} }; }
    if (scope.owner_id !== marker) throw new Error('wrong actor owner');
    if (command === 'retire_fixture_actor') { present = false; throw new Error('retirement reply lost'); }
    if (command !== 'inspect_fixture_actor') throw new Error('unexpected wire command');
    return { status: 'success', result: { level_path: scope.level_path, absent: !present } };
  } };
  await ownership.create('delete_asset_safe', '/Game/Smoke', async () => {}, async () => { blueprint = false; });
  await ownership.createActor(cm, 'ScopedActor', '/Game/Smoke', [0, 0, 120]);
  worldPath = '/Game/Maps/Second.Second';
  await runner.assertRejects(() => ownership.cleanup(), /ScopedActor in .*First.*\/Game\/Smoke/,
    'map change keeps the actor and dependent Blueprint pending under their original identities');
  runner.assert(present && blueprint, 'cleanup in the wrong map preserves both original fixtures');
  worldPath = original;
  await ownership.cleanup();
  runner.assert(!present && !blueprint, 'same-level independent absence proof recovers a dropped retire reply');
}

{
  loadLiveSmokeTools();
  const f = await fixture();
  const call = (name, params) => executeMenhanceTool(name, params, f.cm);
  const wire = createSmokeOwnership({
    getState: () => call('get_pie_session_state', {}),
    getOwnership: session_id => call('get_pie_ownership', { session_id }),
    stop: (session_id, expected_ownership_epoch) => call('stop_pie', { session_id, expected_ownership_epoch }),
    cleanupOptions: { delaysMs: [0], log: () => {} },
  });
  let deleted = false;
  await wire.create('delete_asset_safe', '/Game/OwnedSmoke', async () => {}, async () => { deleted = true; });
  await wire.startPIE(async (session_id, expected_ownership_epoch) => {
    const response = await call('start_pie', { mode: 'viewport', session_id, expected_ownership_epoch });
    return unwrapLiveSmokeResponse('start_pie', response);
  });
  await wire.requireOwnedPIE();
  f.replaceSession();
  await runner.assertRejects(() => wire.cleanup(), /foreign.*OwnedSmoke/, 'normal public dispatch protects replacement and names the retained asset');
  const sent = f.fake.lastCall('start_pie_owned').params;
  const stop = f.fake.lastCall('stop_pie_owned').params;
  runner.assert(!deleted && stop.session_id === sent.session_id && sent.expected_ownership_epoch === epoch && stop.expected_ownership_epoch === epoch,
    'real smoke dispatch uses matching IDs and epochs on guarded wire verbs');
  runner.assert(!f.fake.callsFor('stop_pie').length && !f.fake.callsFor('start_pie').length,
    'public smoke dispatcher sends zero unguarded commands');
  f.restartEditor();
  await runner.assertRejects(() => wire.cleanup(), /epoch.*OwnedSmoke/i, 'retains named fixture when the editor ownership ledger changes');
  runner.assert(!deleted && (await call('get_pie_ownership', { session_id: sent.session_id })).result.state === 'absent',
    'new editor instance retains earlier assets and never adds the old token to its ledger');
}

process.exit(runner.summary());
