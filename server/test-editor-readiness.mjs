// test-editor-readiness.mjs — editor readiness classification + bounded wait.
//
// Design: docs/superpowers/specs/2026-08-25-editor-readiness-wait-design.md

import { classifyProcessPhase, clampWaitTimeout, createEditorProbe, readinessHint, remainingLivePrerequisite, waitForEditorReady } from './editor-readiness.mjs';
import { TestRunner } from './test-helpers.mjs';
import { ConnectionManager } from './connection-manager.mjs';

const t = new TestRunner('editor readiness');

// ── classifyProcessPhase ─────────────────────────────────────────
// Waiting is futile when nothing is running: the caller has not launched the
// editor, and no amount of polling changes that.
{
  const phase = classifyProcessPhase({ processes: [], attachedUproject: 'D:/Proj/Proj.uproject' });
  t.assert(phase === 'no_editor_process', `empty process list classifies as no_editor_process (got ${phase})`);
}

// An editor running a DIFFERENT project can never become ready for this one,
// so waiting on it is futile in a way worth naming (the D136 drift class).
{
  const processes = [{ pid: 1, cmdLine: 'UnrealEditor.exe D:/Other/Other.uproject', commandLineAvailable: true, uprojectPath: 'D:/Other/Other.uproject' }];
  const phase = classifyProcessPhase({ processes, attachedUproject: 'D:/Proj/Proj.uproject' });
  t.assert(phase === 'wrong_project', `editor for another project classifies as wrong_project (got ${phase})`);
}

// ── waitForEditorReady ───────────────────────────────────────────
// The naive version burns the whole budget to tell a caller they never
// launched the editor. A futile phase must cost nothing.
{
  let slept = 0;
  let probes = 0;
  const res = await waitForEditorReady({
    listProcesses: () => [],
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe: async () => { probes++; return { ok: false }; },
    timeoutMs: 30000,
    sleep: async (ms) => { slept += ms; },
  });
  t.assert(res.ready === false, 'no editor process is not ready');
  t.assert(res.phase === 'no_editor_process', `phase surfaces the reason (got ${res.phase})`);
  t.assert(slept === 0, `futile phase sleeps zero ms (slept ${slept})`);
  t.assert(probes === 0, `futile phase issues no transport probe (probed ${probes})`);
}

// The real case: our editor is up but still initializing, so the probe
// refuses until it does not.
{
  const processes = [{ pid: 7, cmdLine: 'x', commandLineAvailable: true, uprojectPath: 'D:/Proj/Proj.uproject' }];
  let probes = 0;
  const res = await waitForEditorReady({
    listProcesses: () => processes,
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe: async () => {
      probes++;
      if (probes < 3) return { ok: false, error: { nativeCode: 'ECONNREFUSED' } };
      return { ok: true, editor: { project_name: 'Proj', world_path: '/Game/Maps/M' } };
    },
    timeoutMs: 30000,
    sleep: async () => {},
  });
  t.assert(res.ready === true, `becomes ready once the probe answers (ready=${res.ready})`);
  t.assert(res.phase === 'ready', `terminal phase is ready (got ${res.phase})`);
  t.assert(res.attempts === 3, `reports how many probes it took (got ${res.attempts})`);
  t.assert(res.editor?.world_path === '/Game/Maps/M', 'carries editor identity from the successful probe');
}

// Exhausting the budget is a normal outcome, not an error: the caller simply
// calls again. It must terminate, and it must report enough for the caller to
// see progress across calls.
{
  const processes = [{ pid: 7, cmdLine: 'x', commandLineAvailable: true, uprojectPath: 'D:/Proj/Proj.uproject' }];
  let clock = 0;
  const res = await waitForEditorReady({
    listProcesses: () => processes,
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe: async () => ({ ok: false, error: { nativeCode: 'ECONNREFUSED' } }),
    timeoutMs: 5000,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  t.assert(res.ready === false, 'budget exhaustion reports not-ready');
  t.assert(res.attempts > 1, `retried while the budget lasted (attempts ${res.attempts})`);
  t.assert(res.elapsed_ms >= 5000, `stopped at or after the ceiling (elapsed ${res.elapsed_ms})`);
  t.assert(res.last_error?.nativeCode === 'ECONNREFUSED', 'surfaces the last transport error');
}

// Backoff must actually grow, or a long wait becomes a probe flood.
{
  const processes = [{ pid: 7, cmdLine: 'x', commandLineAvailable: true, uprojectPath: 'D:/Proj/Proj.uproject' }];
  const sleeps = [];
  let clock = 0;
  await waitForEditorReady({
    listProcesses: () => processes,
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe: async () => ({ ok: false }),
    timeoutMs: 10000,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
  });
  t.assert(sleeps.length >= 3, `slept between probes (${sleeps.length} sleeps)`);
  t.assert(sleeps[1] > sleeps[0], `backoff grows (${sleeps[0]} -> ${sleeps[1]})`);
  t.assert(Math.max(...sleeps) <= 2000, `backoff is capped (max ${Math.max(...sleeps)})`);
}

// ── clampWaitTimeout ─────────────────────────────────────────────
// The ceiling exists to stay under MCP client timeouts we cannot inspect, so
// an over-large request is clamped rather than honoured or rejected.
{
  t.assert(clampWaitTimeout(undefined) === 30000, `default is the safe ceiling (got ${clampWaitTimeout(undefined)})`);
  t.assert(clampWaitTimeout(600000) === 55000, `over-large clamps down (got ${clampWaitTimeout(600000)})`);
  t.assert(clampWaitTimeout(10) === 1000, `too-small clamps up (got ${clampWaitTimeout(10)})`);
  t.assert(clampWaitTimeout(12000) === 12000, `in-range passes through (got ${clampWaitTimeout(12000)})`);
  t.assert(clampWaitTimeout('nonsense') === 30000, 'non-numeric falls back to the default');
}

// ── createEditorProbe ────────────────────────────────────────────
// Takes a transport function directly rather than a ConnectionManager, so it
// structurally cannot enqueue: a wait serialized behind the per-layer queue
// would freeze the layer it exists to make usable.
{
  const probe = createEditorProbe({
    tcpFn: async (_port, type) => (type === 'get_editor_state'
      ? { status: 'success', result: { project_name: 'Proj', world_path: '/Game/Maps/M' } }
      : { status: 'success' }),
    port: 55558,
  });
  const res = await probe();
  t.assert(res.ok === true, `full readiness reports ok (got ${res.ok})`);
  t.assert(res.editor?.project_name === 'Proj', 'carries project identity');
  t.assert(res.editor?.world_path === '/Game/Maps/M', 'carries world context');
}

// Listener bound but the world not resolved yet is its own phase, so a caller
// is not told 'ready' while the map is still loading.
{
  const probe = createEditorProbe({
    tcpFn: async (_port, type) => { if (type === 'ping') return { status: 'success' }; throw new Error('not ready'); },
    port: 55558,
  });
  const res = await probe();
  t.assert(res.ok === false, 'ping alone is not readiness');
  t.assert(res.phase === 'transport_ready', `names the intermediate phase (got ${res.phase})`);
}

{
  const { z } = await import('zod');
  const { WAIT_FOR_EDITOR_OUTPUT_SHAPE } = await import('./project-tools.mjs');
  const schema = z.object(WAIT_FOR_EDITOR_OUTPUT_SHAPE).strict();
  const liveness = {
    classification: 'alive_game_thread_busy',
    in_flight_command: 'get_editor_state',
    in_flight_ms: 42.5,
    queued_commands: 2,
  };
  const probe = createEditorProbe({
    tcpFn: async () => {
      throw Object.assign(new Error('Listener answered, game thread busy.'), { code: 'RESPONSE_TIMEOUT', liveness });
    },
    port: 55558,
  });
  const res = await probe();
  t.assert(res.error?.liveness?.classification === liveness.classification, 'readiness retains the timeout diagnosis');
  let clock = 0;
  const outcome = await waitForEditorReady({
    listProcesses: () => [{ pid: 7, cmdLine: 'x', commandLineAvailable: true, uprojectPath: 'D:/Proj/Proj.uproject' }],
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe,
    timeoutMs: 1000,
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
  });
  const parsed = schema.safeParse({
    ok: true,
    effective_timeout_ms: 1000,
    hint: readinessHint(outcome),
    next_step: null,
    ...outcome,
  });
  t.assert(parsed.success, `wait_for_editor output with liveness validates against outputSchema (${parsed.success ? 'ok' : parsed.error.message})`);
  t.assert(outcome.last_error?.liveness?.in_flight_command === 'get_editor_state', 'wait_for_editor preserves structured liveness in last_error');
}

// Nothing listening at all is the ordinary pre-init case.
{
  const probe = createEditorProbe({ tcpFn: async () => { const e = new Error('refused'); e.code = 'ECONNREFUSED'; throw e; }, port: 55558 });
  const res = await probe();
  t.assert(res.ok === false, 'refused connection is not ready');
  t.assert(res.phase === 'initializing', `classifies as initializing (got ${res.phase})`);
  t.assert(res.error?.nativeCode === 'ECONNREFUSED', 'surfaces the native cause');
}
// ── ConnectionManager.getTcpTransport ────────────────────────────
// The probe needs the effective transport without going through send().
// It must honour the mock seam, or readiness becomes untestable offline.
{
  let sawPort = null;
  const fake = async (port) => { sawPort = port; return { status: 'success' }; };
  const cm = new ConnectionManager({ tcpPortCustom: 55558, tcpTimeoutMs: 5000, tcpCommandFn: fake });
  const transport = cm.getTcpTransport();
  t.assert(typeof transport === 'function', 'exposes a transport function');
  await transport(1234, 'ping', {}, 100);
  t.assert(sawPort === 1234, `returns the injected mock when configured (sawPort=${sawPort})`);

  const real = new ConnectionManager({ tcpPortCustom: 55558, tcpTimeoutMs: 5000 });
  t.assert(typeof real.getTcpTransport() === 'function', 'falls back to the real transport with no mock');
  t.assert(real.getTcpTransport() !== transport, "fallback is not the mock");
}

// ── readinessHint ────────────────────────────────────────────────
// The hint is what stops a caller re-polling a futile phase forever, so each
// phase must say something different and actionable.
{
  const launch = readinessHint({ ready: false, phase: 'no_editor_process' });
  t.assert(/launch/i.test(launch), `no_editor_process tells the caller to launch (got: ${launch})`);

  const drift = readinessHint({ ready: false, phase: 'wrong_project' });
  t.assert(/different project|another project/i.test(drift), `wrong_project names the drift (got: ${drift})`);
  t.assert(!/call .*again/i.test(drift), 'wrong_project does NOT invite re-polling a futile wait');

  const again = readinessHint({ ready: false, phase: 'initializing' });
  t.assert(/again/i.test(again), `initializing invites another call (got: ${again})`);

  const done = readinessHint({ ready: true, phase: 'ready' });
  t.assert(/ready/i.test(done) && !/again/i.test(done), `ready does not ask for another call (got: ${done})`);
}

// A ready listener is not a verified editor: live tools stay gated on identity.
{
  const verified = { identity: {}, editorIdentityState: 'verified', transportOwnershipState: 'verified' };
  t.assert(remainingLivePrerequisite(verified) === null, 'a verified session has nothing left to do');
  for (const gap of [{ editorIdentityState: 'not_checked' }, { transportOwnershipState: 'not_checked' }]) {
    const step = remainingLivePrerequisite({ ...verified, ...gap });
    t.assert(step?.tool === 'connection_info' && step.arguments.force_reconnect === true, `${Object.keys(gap)[0]} asks for the identity check`);
    const hint = readinessHint({ ready: true, phase: 'ready', next_step: step });
    t.assert(/connection_info/.test(hint) && !/can be used/.test(hint), `the hint names the check instead of claiming readiness (got: ${hint})`);
  }
  const stale = remainingLivePrerequisite({ ...verified, deployFreshnessState: 'stale' });
  t.assert(/DEPLOY_STALE/.test(stale?.reason) && /rebuild/.test(stale.reason), 'a stale plugin build is named before an edit fails on it');
  t.assert(remainingLivePrerequisite({ ...verified, identity: null })?.tool === 'attach_project', 'no project asks for attachment');
}

// A missing transport is a wiring bug, not a slow editor. Without this it
// throws inside the probe, gets swallowed by the not-ready path, and reports
// phase=initializing forever — indistinguishable from a real cold start.
// Observed live: a bad call site produced 3 minutes of "initializing".
{
  let threw = null;
  try { createEditorProbe({ tcpFn: undefined, port: 55558 }); }
  catch (e) { threw = e; }
  t.assert(threw !== null, 'constructing a probe without a transport throws');
  t.assert(/transport|tcpFn/i.test(String(threw?.message)), `error names the missing dependency (got: ${threw?.message})`);
}

{
  let threw = null;
  try { createEditorProbe({ tcpFn: async () => ({}), port: undefined }); }
  catch (e) { threw = e; }
  t.assert(threw !== null, 'constructing a probe without a port throws');
  t.assert(/port/i.test(String(threw?.message)), `error names the missing port (got: ${threw?.message})`);
}

// Observed live: get_editor_state answers before any map is loaded, so
// world_path can be null on a genuinely ready editor. Requiring a world would
// mean never becoming ready for asset-only work with no map open. Readiness is
// therefore "the editor answers", and the null world is reported rather than
// hidden.
{
  const probe = createEditorProbe({
    tcpFn: async () => ({ status: 'success', result: { project_name: 'P', world_path: null } }),
    port: 55558,
  });
  const res = await probe();
  t.assert(res.ok === true, 'an editor with no map loaded is still ready');
  t.assert(res.editor.world_path === null, 'the absent world is reported, not concealed');
}

// ── EN-25: the listener is not necessarily OUR editor ────────────
// The plugin binds with SetReuseAddr(true), so a second editor shares port
// 55558 and the OS decides which one answers. A probe that treats "something
// replied" as readiness is how an agent ends up mutating the wrong project.
{
  const probe = createEditorProbe({
    tcpFn: async () => ({
      status: 'success',
      result: { project_name: 'Other', uproject_path: 'D:/Other/Other.uproject', world_path: '/Game/Maps/M' },
    }),
    port: 55558,
    attachedUproject: 'D:/Proj/Proj.uproject',
  });
  const res = await probe();
  t.assert(res.ok === false, 'a listener answering for another project is not ready');
  t.assert(res.phase === 'identity_mismatch', `names the phase (got ${res.phase})`);
  t.assert(res.code === 'EDITOR_PROJECT_MISMATCH',
    `reuses the existing mismatch code rather than minting a new one (got ${res.code})`);
  t.assert(res.mismatch?.attached_uproject === 'D:/Proj/Proj.uproject' &&
    res.mismatch?.editor_uproject === 'D:/Other/Other.uproject',
    'carries both paths so the caller can see which editor answered');
}

// Path comparison goes through normalizeComparisonPath, the same rule
// ProjectContext uses, so separators and case cannot manufacture a mismatch.
{
  const probe = createEditorProbe({
    tcpFn: async () => ({ status: 'success', result: { project_name: 'Proj', uproject_path: 'D:\\Proj\\Proj.uproject' } }),
    port: 55558,
    attachedUproject: 'D:/Proj/Proj.uproject',
  });
  const res = await probe();
  t.assert(res.ok === true, `the same project written with other separators is still ours (got phase ${res.phase})`);
}

// wait_for_editor runs before anything is attached, so a missing attached path
// disables the check instead of failing construction — unlike tcpFn and port,
// whose absence is a wiring bug.
{
  const probe = createEditorProbe({
    tcpFn: async () => ({ status: 'success', result: { project_name: 'Any', uproject_path: 'D:/Any/Any.uproject' } }),
    port: 55558,
  });
  const res = await probe();
  t.assert(res.ok === true, 'with no project attached there is no identity to contradict');
}

// Unknown identity is not wrong identity: an editor whose get_editor_state
// omits uproject_path is treated the way ProjectContext treats it, as
// EDITOR_IDENTITY_UNKNOWN rather than as a mismatch.
{
  const probe = createEditorProbe({
    tcpFn: async () => ({ status: 'success', result: { project_name: 'Proj' } }),
    port: 55558,
    attachedUproject: 'D:/Proj/Proj.uproject',
  });
  const res = await probe();
  t.assert(res.ok === true, 'an editor that reports no uproject_path is unknown, not wrong');
}

// A mismatch cannot resolve itself, so the wait must end on the first probe
// rather than spending the caller's budget discovering the same fact 15 times.
{
  const processes = [{ pid: 7, cmdLine: 'x', commandLineAvailable: true, uprojectPath: 'D:/Proj/Proj.uproject' }];
  let probes = 0;
  let slept = 0;
  const res = await waitForEditorReady({
    listProcesses: () => processes,
    attachedUproject: 'D:/Proj/Proj.uproject',
    probe: async () => {
      probes++;
      return {
        ok: false,
        phase: 'identity_mismatch',
        code: 'EDITOR_PROJECT_MISMATCH',
        mismatch: { attached_uproject: 'D:/Proj/Proj.uproject', editor_uproject: 'D:/Other/Other.uproject' },
      };
    },
    timeoutMs: 30000,
    sleep: async (ms) => { slept += ms; },
  });
  t.assert(res.ready === false, 'identity mismatch is not ready');
  t.assert(res.attempts === 1, `stops after the first probe (got ${res.attempts})`);
  t.assert(slept === 0, `spends no budget on a wait that cannot converge (slept ${slept})`);
  t.assert(res.mismatch?.editor_uproject === 'D:/Other/Other.uproject',
    'surfaces the foreign path through the wait, not just through the probe');
}

// The hint is what stops a caller re-polling a futile phase forever.
{
  const hint = readinessHint({ ready: false, phase: 'identity_mismatch' });
  t.assert(/different project|another project/i.test(hint),
    `identity_mismatch names the wrong editor (got: ${hint})`);
  t.assert(!/call .*again/i.test(hint),
    'identity_mismatch does NOT invite re-polling a futile wait');
}

process.exit(t.summary());
