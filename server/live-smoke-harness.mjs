// Shared scaffold for opt-in live-editor smoke scripts.
//
// The harness keeps live smokes safe to invoke from automation: no live opt-in
// means a clean skip, an opted-in run requires an explicit project source, and
// a down editor is reported as a skip rather than as a feature failure.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import yaml from 'js-yaml';
import { ConnectionManager } from './connection-manager.mjs';
import { isPieSessionId, isRejectedOwnedPieStart, readPieOwnership } from './pie-ownership.mjs';
import { createProjectIdentity, canonicalizePath } from './project-identity.mjs';
import { initActorsTools } from './actors-tcp-tools.mjs';
import { initBlueprintsWriteTools } from './blueprints-write-tcp-tools.mjs';
import { initMenhanceTools } from './menhance-tcp-tools.mjs';
import { initM5EditorUtilityTools } from './m5-editor-utility-tools.mjs';

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOOLS_YAML = join(SERVER_DIR, '..', 'tools.yaml');
const DEFAULT_CLEANUP_DELAYS_MS = [500, 1500, 5000, 15000];
const smokeFixtureWireCommands = Object.freeze({
  spawn: 'spawn_fixture_actor', inspect: 'inspect_fixture_actor', retire: 'retire_fixture_actor',
  removeAsset: 'delete_unreferenced_asset',
});

export function retireSmokeBlueprint(cm, assetPath, scope) {
  return cm.send('tcp-55558', smokeFixtureWireCommands.removeAsset, {
    asset_path: assetPath, force: true, permanent: true, expected_ownership_epoch: scope.ownership_epoch,
  }, { skipCache: true });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseEnvInt(env, key, fallback) {
  const value = Number.parseInt(env[key] || String(fallback), 10);
  return Number.isFinite(value) ? value : fallback;
}

export function evaluateLiveSmokeGate(env = process.env) {
  if (env.UEMCP_LIVE_SMOKE !== '1') {
    return {
      shouldRun: false,
      skipped: true,
      exitCode: 0,
      reason: 'set UEMCP_LIVE_SMOKE=1 to allow explicit live editor access',
    };
  }

  const explicitSmokeRoot = (env.UEMCP_LIVE_PROJECT_ROOT || '').trim();
  const explicitEnvRoot = env.UEMCP_PROJECT_ATTACH_MODE === 'env'
    ? (env.UNREAL_PROJECT_ROOT || '').trim()
    : '';
  const projectRoot = explicitSmokeRoot || explicitEnvRoot;
  if (!projectRoot) {
    return {
      shouldRun: false,
      skipped: false,
      exitCode: 2,
      code: 'BLOCKED_CONFIG',
      reason: 'An explicit project is required when UEMCP_LIVE_SMOKE=1; pass --project, select a target, or set UEMCP_PROJECT_ATTACH_MODE=env with UNREAL_PROJECT_ROOT.',
    };
  }

  return {
    shouldRun: true,
    skipped: false,
    exitCode: 0,
    projectRoot,
  };
}

export function loadLiveSmokeTools({
  toolsYamlPath = DEFAULT_TOOLS_YAML,
  pythonExecEnabled = false,
} = {}) {
  const toolsData = yaml.load(readFileSync(toolsYamlPath, 'utf8'));
  initBlueprintsWriteTools(toolsData);
  initActorsTools(toolsData);
  initMenhanceTools(toolsData);
  initM5EditorUtilityTools(toolsData, { pythonExecEnabled });
  return toolsData;
}

export function createLiveSmokeConnectionManager(projectRoot, env = process.env, overrides = {}) {
  const cm = new ConnectionManager({
    projectRoot,
    projectName: env.UNREAL_PROJECT_NAME || '',
    tcpPortCustom: parseEnvInt(env, 'UNREAL_TCP_PORT_CUSTOM', 55558),
    tcpTimeoutMs: parseEnvInt(env, 'UNREAL_TCP_TIMEOUT_MS', 30000),
    rcPort: parseEnvInt(env, 'UNREAL_RC_PORT', 30010),
    autoDetect: true,
    ...overrides,
  });
  cm.setAttachedProject(createProjectIdentity({ projectRoot }));
  if (cm.projectTransport.source === 'invalid') throw new Error(cm.projectTransport.error);
  return cm;
}

export async function probeEditor(connectionManager) {
  let reachable = false;
  try {
    reachable = await connectionManager.isLayerAvailable('tcp-55558', true);
    if (reachable) {
      const reply = await connectionManager.send('tcp-55558', 'get_editor_state', {}, { skipCache: true });
      const state = reply?.result ?? reply;
      const path = (state?.project_identity ?? state)?.uproject_path;
      if (!path || canonicalizePath(path) !== connectionManager._attachedProjectIdentity.canonicalUprojectPath) {
        throw new Error('Live smoke TCP editor does not match the selected project');
      }
    }
    const status = connectionManager.getStatus()?.['tcp-55558'];
    return {
      reachable,
      status,
      reason: reachable ? '' : `tcp-55558 unavailable: ${JSON.stringify(status)}`,
    };
  } catch (err) {
    if (reachable) throw err; // A responding editor with unverifiable ownership is a failure, not an offline skip.
    return {
      reachable: false,
      status: null,
      reason: err?.message || String(err),
    };
  }
}

export function formatLiveSmokeSkip(name, reason) {
  return `⊘ skipped ${name}: ${reason}`;
}

export async function prepareLiveSmoke({
  name = 'live-smoke',
  env = process.env,
  log = console.log,
  errorLog = console.error,
  probe = true,
  connectionManagerOverrides = {},
} = {}) {
  const gate = evaluateLiveSmokeGate(env);
  if (!gate.shouldRun) {
    const line = gate.skipped
      ? formatLiveSmokeSkip(name, gate.reason)
      : `${name}: ${gate.reason}`;
    (gate.skipped ? log : errorLog)(line);
    return {
      ready: false,
      skipped: gate.skipped,
      exitCode: gate.exitCode,
      reason: gate.reason,
    };
  }

  loadLiveSmokeTools();
  const cm = createLiveSmokeConnectionManager(gate.projectRoot, env, connectionManagerOverrides);

  if (probe) {
    const probeResult = await probeEditor(cm);
    if (!probeResult.reachable) {
      log(formatLiveSmokeSkip(name, probeResult.reason));
      return {
        ready: false,
        skipped: true,
        exitCode: 0,
        reason: probeResult.reason,
        cm,
      };
    }
    log(`PASS tcp-55558 layer: ${JSON.stringify(probeResult.status)}`);
  }

  return {
    ready: true,
    skipped: false,
    exitCode: 0,
    projectRoot: gate.projectRoot,
    cm,
  };
}

export function unwrapLiveSmokeResponse(label, response) {
  if (label === 'sample_pie_actor_state' && typeof response?.sample_count === 'number') {
    return response;
  }
  if ((label === 'wait_for_pie_actor_stable' || label === 'actor_readiness') && typeof response?.stable === 'boolean') {
    return response;
  }
  if (label === 'get_pie_actor_state' && response?.transform) {
    return response;
  }
  if (!response || response.status !== 'success') {
    throw new Error(`${label} failed: ${JSON.stringify(response)}`);
  }
  return response.result ?? response;
}

export function pieSelectorFromSessionState(session) {
  const defaultPIEInstance = session?.default_pie_instance;
  if (Number.isInteger(defaultPIEInstance) && defaultPIEInstance >= 0) {
    return { pie_instance: defaultPIEInstance };
  }

  const firstContext = Array.isArray(session?.contexts)
    ? session.contexts.find((context) => Number.isInteger(context?.pie_instance) && context.pie_instance >= 0)
    : null;
  return firstContext ? { pie_instance: firstContext.pie_instance } : {};
}

export function createLiveSmokeCall({
  summarize = (_label, result) => result,
  log = console.log,
  unwrap = unwrapLiveSmokeResponse,
} = {}) {
  return async function call(label, fn) {
    const result = unwrap(label, await fn());
    log(`PASS ${label}: ${JSON.stringify(summarize(label, result))}`);
    return result;
  };
}

// These smoke fixtures have single-use UUID asset/actor names. Arm their
// retirement before sending a request: an editor mutation can outlive its reply.
export function createSmokeOwnership({ getOwnership, stop, cleanupOptions = {} }) {
  const sessionId = randomUUID();
  const retirements = [];
  let startAttempted = false;
  let ownershipEpoch;
  async function status() {
    const result = readPieOwnership(unwrapLiveSmokeResponse('get_pie_ownership', await getOwnership(sessionId)), sessionId, ownershipEpoch);
    ownershipEpoch ??= result.ownership_epoch;
    return result;
  }

  async function requireIdlePIE() {
    const ownership = await status();
    if (ownership.editor_busy || ownership.owned || ownership.active_context_count !== 0) {
      throw Object.assign(new Error('Live smoke requires idle PIE. Finish the existing play session before running it.'), { code: 'PIE_EDITOR_BUSY' });
    }
    return ownership;
  }
  return {
    requireIdlePIE,
    async requireOwnedPIE() {
      const ownership = await status();
      if (ownership.state !== 'active') throw new Error(`PIE session ${sessionId} is ${ownership.state}.`);
    },
    async create(label, resource, operation, retire, confirmAbsent) {
      const scope = await requireIdlePIE();
      const entry = { label, resource, retire, confirmAbsent, scope };
      retirements.push(entry);
      try {
        return await operation(scope);
      } catch (error) {
        if (['BLUEPRINT_EXISTS', 'ACTOR_EXISTS', 'ACTOR_NAME_EXISTS'].includes(error.code ?? error.wireError?.code)) {
          retirements.splice(retirements.indexOf(entry), 1);
        }
        throw error;
      }
    },
    async createActor(cm, name, blueprint, location) {
      const owner = randomUUID();
      const send = (command, scope, extra = {}) => cm.send('tcp-55558', command, {
        actor_name: name, owner_id: owner, expected_ownership_epoch: scope.ownership_epoch,
        world_path: scope.world_path, level_path: scope.level_path, ...extra,
      }, { skipCache: true });
      return this.create('delete_actor', name, scope => {
        if (!scope.world_path || !scope.level_path) throw new Error('The editor must identify the fixture level.');
        return send(smokeFixtureWireCommands.spawn, scope, { blueprint_name: blueprint, location });
      }, scope => send(smokeFixtureWireCommands.retire, scope), async scope => {
        const state = unwrapLiveSmokeResponse(smokeFixtureWireCommands.inspect, await send(smokeFixtureWireCommands.inspect, scope));
        return state.level_path === scope.level_path && state.absent === true;
      });
    },
    async startPIE(operation) {
      await requireIdlePIE();
      startAttempted = true;
      try {
        const result = readPieOwnership(await operation(sessionId, ownershipEpoch), sessionId, ownershipEpoch);
        if (!result.owned || result.requested !== true) throw new Error('Missing owned PIE start acknowledgment');
        return result;
      } catch (error) {
        if (isRejectedOwnedPieStart(error)) startAttempted = false;
        throw error;
      }
    },
    async cleanup() {
      try {
        if (startAttempted) {
          await stopPIEAndWaitForStopped({ ...cleanupOptions, sessionId, ownershipEpoch, stop, getOwnership });
          startAttempted = false;
        }
        while (retirements.length) {
          const { label, retire, scope, confirmAbsent } = retirements.at(-1);
          try {
            await cleanupWithBackoff(label, async () => {
              await requireIdlePIE();
              try { return await retire(scope); }
              catch (error) {
                if (label === 'delete_asset_safe' && (error.code ?? error.wireError?.code) === 'ASSET_NOT_FOUND') return { already_absent: true };
                throw error;
              }
            }, cleanupOptions);
          } catch (error) {
            if (!confirmAbsent) throw error;
            await requireIdlePIE();
            if (!await confirmAbsent(scope)) throw error;
            (cleanupOptions.log ?? console.log)(`CLEAN ${label}: confirmed absent after ${error.message}`);
          }
          retirements.pop();
        }
      } catch (error) {
        const pending = retirements.map(({ label, resource, scope }) => label === 'delete_actor' && scope.level_path
          ? resource + ' in ' + scope.level_path : resource).reverse().join(', ');
        throw new Error(`Cleanup of PIE session ${sessionId}: ${error.message}${pending ? '. Pending smoke fixtures: ' + pending : ''}`, { cause: error });
      }
    },
  };
}

export async function cleanupWithBackoff(label, fn, {
  delaysMs = DEFAULT_CLEANUP_DELAYS_MS,
  log = console.log,
} = {}) {
  let lastError = null;
  for (const delay of delaysMs) {
    await sleep(delay);
    try {
      const response = await fn();
      log(`CLEAN ${label}: ${JSON.stringify(response)}`);
      return response;
    } catch (err) {
      if (['PIE_EDITOR_BUSY', 'PIE_OWNERSHIP_EPOCH_CHANGED', 'FIXTURE_SCOPE_CHANGED', 'ASSET_HAS_DEPENDENCIES',
        'FIXTURE_DELETE_INCOMPLETE'].includes(err.code ?? err.wireError?.code)) throw err;
      lastError = err;
      log(`CLEAN ${label} retry after ${delay}ms failed: ${err.message}`);
    }
  }
  throw lastError;
}

export async function stopPIEAndWaitForStopped({
  sessionId, ownershipEpoch, stop, getOwnership, delaysMs = DEFAULT_CLEANUP_DELAYS_MS, log = console.log,
}) {
  if (!isPieSessionId(sessionId)) throw new Error('Guarded PIE cleanup requires the session UUID.');
  if (!isPieSessionId(ownershipEpoch)) throw new Error('Guarded PIE cleanup requires the editor ownership epoch.');
  let lastError;
  for (const delay of delaysMs) {
    // Stopping an unknown ID also retires it. A delayed start carrying this ID
    // then cannot create a session after the caller has deleted its fixtures.
    let stopState;
    try {
      stopState = readPieOwnership(unwrapLiveSmokeResponse('stop_pie', await stop(sessionId, ownershipEpoch)), sessionId, ownershipEpoch);
    } catch (error) {
      if (error.code === 'PIE_OWNERSHIP_EPOCH_CHANGED') throw error;
      lastError = error;
      log(`CLEAN guarded PIE stop: ${error.message}`);
    }
    if (stopState?.state === 'foreign') throw new Error(`PIE session ${sessionId} is foreign. The other session remains active.`);
    await sleep(delay);
    let ownership;
    try {
      ownership = readPieOwnership(unwrapLiveSmokeResponse('get_pie_ownership', await getOwnership(sessionId)), sessionId, ownershipEpoch);
      if (ownership.state === 'released' && !ownership.editor_busy && ownership.active_context_count === 0) {
        return { ownership, state: { pie_running: false, active_context_count: 0, contexts: [] } };
      }
      lastError = new Error(`PIE session ${sessionId} is ${ownership.state}, editor_busy=${ownership.editor_busy}.`);
    } catch (error) {
      if (error.code === 'PIE_OWNERSHIP_EPOCH_CHANGED') throw error;
      lastError = error;
    }
    if (ownership?.state === 'foreign') break;
  }
  throw lastError || new Error('Could not verify retirement of the owned PIE session.');
}

export function isNotFoundCleanupError(err) {
  return /not found|does not exist|missing asset|missing actor|asset_not_found|actor_not_found|not_found/i.test(err?.message || '');
}

export function isNonMutatingNameConflict(err) {
  return /already exists|exists already|duplicate|blueprint_exists|actor_exists|name conflict|name.*exists|object.*exists/i.test(err?.message || '');
}

export function isTransientPIEActorLookupError(err) {
  const code = err?.code || err?.wireError?.code;
  if (code === 'ACTOR_NOT_FOUND' || code === 'PIE_WORLD_NOT_FOUND') {
    return true;
  }
  return /Actor was not found in the selected PIE world|PIE world instance \d+ was not found/i.test(err?.message || '');
}

export async function runCleanup(label, fn, errors, {
  tolerateNotFound = false,
  delaysMs = DEFAULT_CLEANUP_DELAYS_MS,
  log = console.log,
  errorLog = console.error,
} = {}) {
  try {
    await cleanupWithBackoff(label, fn, { delaysMs, log });
  } catch (err) {
    if (tolerateNotFound && isNotFoundCleanupError(err)) {
      log(`CLEAN ${label}: tolerated not-found cleanup result: ${err.message}`);
      return;
    }
    errors.push(new Error(`${label}: ${err.message}`));
    errorLog(`CLEAN ${label} failed permanently: ${err.stack || err.message}`);
  }
}
