import { isPieSessionId, isRejectedOwnedPieStart, readPieOwnership } from './pie-ownership.mjs';
import { TOOL_REQUIREMENT_KINDS } from './tool-requirements.mjs';

export class PieLifecycleError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PieLifecycleError';
    this.code = code;
    this.details = details;
  }
}

export function remainingMs(deadlineAt) {
  if (!Number.isFinite(deadlineAt)) throw new PieLifecycleError('INVALID_DEADLINE', 'A finite absolute deadline is required.');
  const remaining = Math.floor(deadlineAt - Date.now());
  if (remaining <= 0) throw new PieLifecycleError('PIE_DEADLINE_EXCEEDED', 'PIE operation deadline expired.');
  return remaining;
}

// Expiry bounds the local wait. It does NOT cancel a dispatched Unreal command.
export async function withinDeadline(operation, deadlineAt) {
  const timeoutMs = remainingMs(deadlineAt);
  const controller = new AbortController();
  let timer;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => operation({ deadlineAt, timeoutMs, signal: controller.signal })),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new PieLifecycleError('PIE_DEADLINE_EXCEEDED', 'PIE operation deadline expired.'));
        }, timeoutMs);
      }),
    ]);
    // Synchronous callbacks can block the event loop beyond the timer budget.
    remainingMs(deadlineAt);
    return result;
  } catch (error) {
    if (error.code === 'PIE_DEADLINE_EXCEEDED') controller.abort();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const COMMANDS = new Set(['start_pie', 'stop_pie', 'get_pie_ownership', 'get_pie_session_state', 'get_pie_actor_state']);
const MUTATIONS = new Set(['start_pie', 'stop_pie']);
const stopRejections = new Set(['NO_EDITOR', 'INVALID_SESSION_ID', 'INVALID_OWNERSHIP_EPOCH',
  'PIE_OWNERSHIP_EPOCH_CHANGED', 'PIE_OWNERSHIP_LIMIT']);

// A dedicated adapter/ConnectionManager belongs to one owned-host qualification.
// Reconciliation is out of band: it must drain late commands before confirming stopped.
export function createOwnedPieTransport({ projectContext, connectionManager, verifyOwnedHost, reconcileOwnedSession }) {
  if (!projectContext || !connectionManager || typeof verifyOwnedHost !== 'function' || typeof reconcileOwnedSession !== 'function') {
    throw new TypeError('ProjectContext, ConnectionManager, verifyOwnedHost and session-scoped reconcileOwnedSession are required.');
  }
  const generation = projectContext.generation;
  const identity = projectContext.identity?.canonicalUprojectPath;
  let state = 'open';
  let busy = false;
  let retainedMutation;
  let ambiguity;
  let ownershipEpoch;
  let startedSession;
  let reconciliationAttempted = false;
  let verificationSettled;

  function ready() {
    if (state !== 'open') throw new PieLifecycleError('PIE_ADAPTER_LOCKED', `PIE adapter is ${state}.`, { ambiguity });
    if (projectContext.generation !== generation || projectContext.identity?.canonicalUprojectPath !== identity) {
      throw new PieLifecycleError('PROJECT_CONTEXT_CHANGED', 'PIE adapter project binding changed.');
    }
    const readiness = projectContext.evaluateToolReadiness({ requirement: TOOL_REQUIREMENT_KINDS.LIVE_MUTATION });
    if (!readiness.ok) throw new PieLifecycleError(readiness.error.code, readiness.error.message, readiness.error);
  }

  function lock(reason) {
    state = 'locked';
    ambiguity = reason;
  }

  return {
    get state() { return state; },
    async verifyOwnedHost(oracle, deadlineAt) {
      ready();
      if (busy) throw new PieLifecycleError('PIE_ADAPTER_BUSY', 'PIE adapter already has an operation in flight.');
      busy = true;
      let started = false;
      try {
        const proof = await withinDeadline(options => {
          started = true;
          const verification = Promise.resolve().then(() => verifyOwnedHost({ ...options, oracle, identity, generation }));
          // Settlement is separate from the bounded local wait. Rejection also
          // settles the callback, but neither outcome proves remote drainage.
          verificationSettled = verification.then(() => undefined, () => undefined);
          return verification;
        }, deadlineAt);
        ready();
        if (proof?.owned !== true || proof.mapPath !== oracle.mapPath || proof.missingActorAbsent !== true || proof.standalone !== true) {
          throw new PieLifecycleError('OWNED_HOST_UNVERIFIED', 'Owned map, absent probe and standalone settings must be verified.');
        }
        return proof;
      } catch (error) {
        if (started && error.code === 'PIE_DEADLINE_EXCEEDED') {
          lock({ command: 'verify_owned_host', code: error.code });
        }
        throw error;
      } finally { busy = false; }
    },
    async call(command, params = {}, { deadlineAt } = {}) {
      ready();
      if (!COMMANDS.has(command)) throw new PieLifecycleError('PIE_COMMAND_UNSUPPORTED', `Unsupported command: ${command}`);
      remainingMs(deadlineAt);
      const guarded = MUTATIONS.has(command) || command === 'get_pie_ownership';
      if (guarded && !isPieSessionId(params.session_id)) {
        throw new PieLifecycleError('INVALID_SESSION_ID', 'A canonical PIE session UUID is required.');
      }
      if (MUTATIONS.has(command) && !isPieSessionId(params.expected_ownership_epoch)) {
        throw new PieLifecycleError('INVALID_OWNERSHIP_EPOCH', 'A pinned editor ownership epoch is required.');
      }
      if (MUTATIONS.has(command) && ownershipEpoch && params.expected_ownership_epoch !== ownershipEpoch) {
        throw new PieLifecycleError('PIE_OWNERSHIP_EPOCH_CHANGED', 'A different ownership epoch was supplied.');
      }
      const wireCommand = MUTATIONS.has(command) ? command + '_owned' : command;
      if (busy) throw new PieLifecycleError('PIE_ADAPTER_BUSY', 'PIE adapter already has an operation in flight.');
      busy = true;
      let dispatched = false;
      let mutation;
      try {
        const response = await withinDeadline(() => connectionManager.send('tcp-55558', wireCommand, params, {
          skipCache: true,
          deadlineAt,
          timeoutMs: remainingMs(deadlineAt),
          beforeDispatch: () => {
            ready();
            remainingMs(deadlineAt);
            dispatched = true;
            if (MUTATIONS.has(command)) mutation = projectContext.beginMutation({ command, deadlineAt });
          },
        }), deadlineAt);
        ready();
        remainingMs(deadlineAt);
        if (response?.status !== 'success' || !response.result || typeof response.result !== 'object' || Array.isArray(response.result)) {
          throw new PieLifecycleError('PIE_INVALID_ENVELOPE', 'Expected a bridge success/result object.');
        }
        if (guarded) {
          const result = readPieOwnership(response.result, params.session_id, ownershipEpoch ?? params.expected_ownership_epoch);
          ownershipEpoch ??= result.ownership_epoch;
          if ((command === 'start_pie' && (!result.owned || result.mode !== 'viewport' || typeof result.requested !== 'boolean'))
            || (command === 'stop_pie' && typeof result.requested_stop !== 'boolean')) {
            throw new PieLifecycleError('PIE_INVALID_ENVELOPE', 'Owned PIE mutation acknowledgement is incomplete.');
          }
          if (command === 'start_pie') startedSession = params.session_id;
        }
        return response.result;
      } catch (error) {
        // Only source-verified pre-mutation handler errors confirm rejection.
        // Unknown wire, transport and timeout failures may follow a remote mutation.
        const confirmedRejection = command === 'start_pie' ? isRejectedOwnedPieStart(error)
          : command === 'stop_pie' && error.wireError && stopRejections.has(error.code);
        if (dispatched && MUTATIONS.has(command) && !confirmedRejection) {
          lock({ command, session_id: params.session_id, ownership_epoch: params.expected_ownership_epoch, code: error.code || 'TRANSPORT_ERROR' });
          retainedMutation = mutation;
          mutation = undefined;
        }
        // Preserve the original transport error, even if readiness also changed.
        throw error;
      } finally {
        if (mutation !== undefined) projectContext.endMutation(mutation);
        busy = false;
      }
    },
    async reconcile(reason, deadlineAt, sessionId = ambiguity?.session_id ?? startedSession) {
      if (state === 'closed') throw new PieLifecycleError('PIE_ADAPTER_LOCKED', 'PIE adapter is closed.');
      if (busy) throw new PieLifecycleError('PIE_ADAPTER_BUSY', 'PIE adapter already has an operation in flight.');
      if (reconciliationAttempted) throw new PieLifecycleError('PIE_ADAPTER_LOCKED', 'Reconciliation was already attempted; the owner must handle any pending callback out of band.');
      const dispatchedSession = ambiguity?.session_id ?? startedSession;
      if (dispatchedSession && dispatchedSession !== sessionId) {
        throw new PieLifecycleError('INVALID_SESSION_ID', 'Reconciliation must use the dispatched session ID.');
      }
      const epoch = ambiguity?.ownership_epoch ?? ownershipEpoch;
      reconciliationAttempted = true;
      lock(ambiguity || { code: reason?.code || 'LIFECYCLE_FAILED' });
      busy = true;
      try {
        // Do not overlap a timed-out verifier with reconciliation. If this wait
        // expires, later settlement cannot invoke the owner or close the adapter.
        if (verificationSettled) await withinDeadline(() => verificationSettled, deadlineAt);
        const proof = await withinDeadline(options => reconcileOwnedSession({ ...options, identity, generation, reason, ambiguity, session_id: sessionId, ownership_epoch: epoch }), deadlineAt);
        if (proof?.owned !== true || proof.stopped !== true || proof.pendingOperationsDrained !== true
          || (sessionId !== undefined && (proof.session_id !== sessionId || !epoch || proof.ownership_epoch !== epoch))) {
          throw new PieLifecycleError('PIE_RECONCILIATION_UNVERIFIED', 'Reconciliation must prove that the scoped PIE session was retired and pending operations drained.');
        }
        if (retainedMutation !== undefined) projectContext.endMutation(retainedMutation);
        retainedMutation = undefined;
        state = 'closed';
        return proof;
      } finally { busy = false; }
    },
  };
}
