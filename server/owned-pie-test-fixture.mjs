// Engine-free responder model, not a saved/native fixture or qualification claim.
import { fileURLToPath } from 'node:url';
import { ConnectionManager } from './connection-manager.mjs';
import { ProjectContext } from './project-context.mjs';
import { FakeTcpResponder, createTestConfig } from './test-helpers.mjs';
import { createOwnedPieTransport } from './owned-pie-transport.mjs';

export const testEpoch = '17e6c78c-95b3-4542-b8b9-8c541ff7ea94';
export const oracle = Object.freeze({
  mapPath: '/Game/OwnedPIE/Lifecycle', name: 'OwnedLifecycleActor',
  class: '/Script/Engine.StaticMeshActor', missingActorName: 'DefinitelyAbsentOwnedProbe',
  location: [120, -240, 360], rotation: [0, 90, 0], scale: [1, 2, 1], CustomTimeDilation: 0.5,
});
export const world = Object.freeze({
  pie_instance: 0, world_name: 'Lifecycle',
  world_path: '/Game/OwnedPIE/UEDPIE_0_Lifecycle.Lifecycle', net_mode: 'Standalone', is_default: true,
});
export const stopped = { pie_running: false, active_context_count: 0, default_pie_instance: -1, contexts: [] };
export const running = { pie_running: true, active_context_count: 1, default_pie_instance: 0, contexts: [world] };
export const actor = {
  world, resolved: { matched_by: 'name', name: oracle.name, class: oracle.class },
  transform: { location: oracle.location, rotation: oracle.rotation, scale: oracle.scale },
  properties: { CustomTimeDilation: oracle.CustomTimeDilation },
};
export const success = result => ({ status: 'success', result: structuredClone(result) });
export const wireError = code => ({ status: 'error', code, error: `Typed ${code}`, detail: { witness: true } });
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
export const nextTurn = () => new Promise(resolve => setImmediate(resolve));

export async function fixture(options = {}) {
  const projectRoot = fileURLToPath(new URL('./fixtures/uemcp-fixture/', import.meta.url));
  const context = new ProjectContext({ cwd: projectRoot, repoRoot: projectRoot });
  await context.attachProject({ project_root: projectRoot });
  context.refreshEditorHandshake({ uproject_path: context.identity.uprojectPath });
  context.setDeployReadiness({ state: 'fresh' });
  const fake = new FakeTcpResponder();
  let activeId;
  let epoch = testEpoch;
  const retired = new Set();
  function ownership(id) {
    const owned = activeId === id && id !== undefined;
    const state = owned ? 'active' : activeId ? 'foreign' : retired.has(id) ? 'released' : 'absent';
    return { session_id: id, ownership_epoch: epoch, state, owned, editor_busy: !!activeId, active_context_count: activeId ? 1 : 0 };
  }
  fake.on('get_pie_session_state', () => success(activeId ? running : stopped));
  fake.on('get_pie_ownership', (_port, _type, { session_id }) => success(ownership(session_id)));
  fake.on('start_pie_owned', (_port, _type, { session_id, expected_ownership_epoch }) => {
    if (expected_ownership_epoch && expected_ownership_epoch !== epoch) return wireError('PIE_OWNERSHIP_EPOCH_CHANGED');
    if (retired.has(session_id)) return wireError('PIE_SESSION_RELEASED');
    if (activeId && activeId !== session_id) return wireError('PIE_SESSION_CONFLICT');
    const requested = activeId !== session_id;
    activeId = session_id;
    return success({ ...ownership(session_id), requested, mode: 'viewport' });
  });
  fake.on('stop_pie_owned', (_port, _type, { session_id, expected_ownership_epoch }) => {
    if (expected_ownership_epoch && expected_ownership_epoch !== epoch) return wireError('PIE_OWNERSHIP_EPOCH_CHANGED');
    const requested_stop = activeId === session_id;
    if (requested_stop) activeId = undefined;
    retired.add(session_id);
    return success({ ...ownership(session_id), requested_stop });
  });
  fake.on('get_pie_actor_state', (_port, _type, params) => {
    if (!activeId) return wireError('PIE_NOT_RUNNING');
    return params.actor_ref.name === oracle.name ? success(actor) : wireError('ACTOR_NOT_FOUND');
  });
  const { config } = createTestConfig(projectRoot, fake);
  const cm = new ConnectionManager(config);
  const callbacks = { verify: [], reconcile: [] };
  const adapter = createOwnedPieTransport({ projectContext: context, connectionManager: cm,
    verifyOwnedHost: async args => {
      callbacks.verify.push(args);
      if (options.verifyOwnedHost) return options.verifyOwnedHost(args);
      return { owned: true, mapPath: oracle.mapPath, missingActorAbsent: true, standalone: true };
    },
    reconcileOwnedSession: async args => {
      callbacks.reconcile.push(args);
      if (options.reconcile) return options.reconcile(args);
      if (args.session_id) {
        if (args.ownership_epoch !== epoch) throw Object.assign(new Error('Editor ownership epoch changed.'), { code: 'PIE_OWNERSHIP_EPOCH_CHANGED' });
        retired.add(args.session_id);
        if (activeId === args.session_id) activeId = undefined;
      }
      return { owned: true, stopped: true, pendingOperationsDrained: true, session_id: args.session_id, ownership_epoch: args.ownership_epoch };
    },
  });
  return {
    adapter, context, cm, fake, callbacks,
    restartEditor() {
      epoch = '9204928f-60fd-40bc-8cd2-9f7b6014a0f4';
      retired.clear();
      activeId = undefined;
    },
    replaceSession() {
      if (activeId) retired.add(activeId);
      activeId = 'foreign-editor-session';
    },
  };
}
