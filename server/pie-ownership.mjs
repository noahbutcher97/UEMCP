const ownedStates = new Set(['queued', 'starting', 'active', 'stopping']);
const otherStates = new Set(['released', 'absent', 'foreign']);
const startRejections = new Set(['NO_EDITOR', 'INVALID_SESSION_ID', 'INVALID_OWNERSHIP_EPOCH',
  'PIE_OWNERSHIP_EPOCH_CHANGED', 'INVALID_PIE_MODE', 'PIE_SESSION_CONFLICT', 'PIE_SESSION_RELEASED',
  'PIE_OWNERSHIP_LIMIT', 'PIE_VIEWPORT_UNAVAILABLE']);

export function isRejectedOwnedPieStart(error) {
  return !!error?.wireError && startRejections.has(error.code);
}

export function isPieSessionId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
    && value !== '00000000-0000-0000-0000-000000000000';
}

export function readPieOwnership(result, sessionId, expectedEpoch) {
  if (!isPieSessionId(sessionId) || result?.session_id !== sessionId
    || !isPieSessionId(result.ownership_epoch)
    || !(ownedStates.has(result.state) || otherStates.has(result.state))
    || result.owned !== ownedStates.has(result.state)
    || result.editor_busy !== (result.owned || result.state === 'foreign')) {
    throw Object.assign(new Error('Invalid session-specific PIE ownership response.'), { code: 'PIE_INVALID_ENVELOPE' });
  }
  if (expectedEpoch !== undefined && result.ownership_epoch !== expectedEpoch) {
    throw Object.assign(new Error('The editor PIE ownership epoch changed.'), { code: 'PIE_OWNERSHIP_EPOCH_CHANGED' });
  }
  return result;
}
