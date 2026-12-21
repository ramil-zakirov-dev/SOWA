import path from 'node:path';
import { resolvePolicyForDirectory } from './policy.mjs';
import { resolveSessionDirectory } from './root.mjs';

export const COMPACTION_EVENT_TYPES = Object.freeze([
  'session.execution.started',
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
  'session.compaction.started',
  'session.compaction.ended',
  'session.compaction.failed',
]);

export const PENDING_MAX = 256;
export const PENDING_TTL_MS = 15 * 60 * 1000;
export const AUTO_EXECUTE_METADATA_SOURCE = 'sowa.auto_execute';
export const NEXT_SLICE_BRAINSTORM_METADATA_SOURCE = 'sowa.next_slice_brainstorm';

const KNOWN_EVENT_TYPES = new Set(COMPACTION_EVENT_TYPES);
const STARTED_BUFFER_MAX = 16;
const STARTED_BUFFER_TTL_MS = 30 * 1000;
const EXECUTION_CANCEL_TYPES = new Set([
  'session.execution.started',
  'session.execution.failed',
  'session.execution.interrupted',
]);

const isNonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

const describeError = (value) => {
  if (value instanceof Error) return value.message;
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof value.message === 'string') {
    return value.message;
  }
  return String(value);
};

export function buildAutoExecutePrompt(planPath, { compactionSkipped = false } = {}) {
  if (!isNonEmptyString(planPath)) {
    throw new Error('buildAutoExecutePrompt requires a non-empty repository-relative plan path');
  }
  const reason = compactionSkipped
    ? 'context compaction was skipped for this small plan'
    : 'context compaction completed';
  return `SOWA: ${reason}. Execute the saved plan at ${planPath} now, following the SOWA workflow rules.`;
}

export function buildNextSlicePrompt({ stageId, sliceId, nextSliceId } = {}) {
  if (!isNonEmptyString(stageId)) {
    throw new Error('buildNextSlicePrompt requires a non-empty stageId');
  }
  if (!isNonEmptyString(sliceId)) {
    throw new Error('buildNextSlicePrompt requires a non-empty sliceId');
  }
  if (!isNonEmptyString(nextSliceId)) {
    throw new Error('buildNextSlicePrompt requires a non-empty nextSliceId');
  }
  return `SOWA: slice ${sliceId} completed successfully in stage ${stageId}. Begin brainstorming and deep exploration of next slice ${nextSliceId} from docs/superpowers/stages/${stageId}-framing.md, following the SOWA workflow rules.`;
}

export function createCompactionController(options = {}) {
  const ctx = options.ctx ?? {};
  const logger = options.logger ?? console;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : PENDING_TTL_MS;
  const maxEntries =
    typeof options.maxEntries === 'number' &&
    Number.isInteger(options.maxEntries) &&
    options.maxEntries > 0
      ? options.maxEntries
      : PENDING_MAX;
  const resolvePolicy =
    typeof options.resolvePolicy === 'function' ? options.resolvePolicy : resolvePolicyForDirectory;

  const pending = new Map();
  let subscriptionActive = false;
  let disposed = false;
  let generationSeq = 0;

  const nextGeneration = () => {
    generationSeq += 1;
    return generationSeq;
  };

  const warn = (message, err) => {
    const detail = err === undefined ? '' : describeError(err);
    const line = detail ? `[sowa] ${message}: ${detail}` : `[sowa] ${message}`;
    try {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(line);
      } else {
        console.warn(line);
      }
    } catch {
      // Logging must never break event handling.
    }
  };

  const currentTime = () => {
    const value = now();
    return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  };

  const invalidateRecord = (record) => {
    if (!record) return;
    record.generation = nextGeneration();
    record.startedBuffer = [];
  };

  const pruneExpired = () => {
    if (pending.size === 0) return;
    const current = currentTime();
    for (const [sessionID, record] of pending) {
      if (current - record.createdAt >= ttlMs) {
        pending.delete(sessionID);
        invalidateRecord(record);
      }
    }
  };

  const snapshot = (record) => ({
    phase: record.phase,
    gate: record.gate,
    planPath: record.planPath ?? null,
    stageId: record.stageId ?? null,
    sliceId: record.sliceId ?? null,
    nextSliceId: record.nextSliceId ?? null,
    requestId: record.requestId ?? null,
    skipCompaction: record.skipCompaction === true,
    correlated: record.phase === 'correlated' || record.phase === 'finalizing',
  });

  const clearRecord = (sessionID, record, message) => {
    if (pending.get(sessionID) !== record) return false;
    pending.delete(sessionID);
    invalidateRecord(record);
    if (message) warn(message, undefined);
    return true;
  };

  const isCurrent = (sessionID, record, token) =>
    !disposed && pending.get(sessionID) === record && record.generation === token;

  const canAutomate = () => {
    const sessionApi = ctx?.session;
    return (
      !disposed &&
      subscriptionActive &&
      typeof sessionApi?.compact === 'function' &&
      typeof sessionApi?.prompt === 'function'
    );
  };

  const setSubscriptionActive = (active) => {
    if (disposed) return;
    subscriptionActive = Boolean(active);
    if (!subscriptionActive && pending.size > 0) {
      const cleared = pending.size;
      for (const record of pending.values()) invalidateRecord(record);
      pending.clear();
      warn(
        `event subscription became inactive; cleared ${cleared} pending compaction gate(s)`,
      );
    }
  };

  const registerGate = ({
    sessionID,
    gate,
    planPath,
    stageId,
    sliceId,
    nextSliceId,
    skipCompaction,
  } = {}) => {
    if (disposed) return null;
    if (!isNonEmptyString(sessionID)) {
      throw new Error('registerGate requires a non-empty sessionID');
    }
    if (gate !== 'plan_ready' && gate !== 'slice_pass') {
      throw new Error('registerGate gate must be "plan_ready" or "slice_pass"');
    }
    if (skipCompaction !== undefined && typeof skipCompaction !== 'boolean') {
      throw new Error('registerGate skipCompaction must be a boolean when provided');
    }
    if (skipCompaction === true && gate === 'slice_pass') {
      throw new Error('registerGate skipCompaction cannot be true for gate "slice_pass"');
    }
    if (gate === 'plan_ready' && !isNonEmptyString(planPath)) {
      throw new Error('registerGate requires a non-empty planPath for gate "plan_ready"');
    }
    if (gate === 'slice_pass') {
      if (!isNonEmptyString(stageId)) {
        throw new Error('registerGate requires a non-empty stageId for gate "slice_pass"');
      }
      if (!isNonEmptyString(sliceId)) {
        throw new Error('registerGate requires a non-empty sliceId for gate "slice_pass"');
      }
      if (!isNonEmptyString(nextSliceId)) {
        throw new Error('registerGate requires a non-empty nextSliceId for gate "slice_pass"');
      }
    }

    pruneExpired();

    const existing = pending.get(sessionID);
    if (existing) {
      pending.delete(sessionID);
      invalidateRecord(existing);
      warn(`overwriting existing pending compaction gate for session "${sessionID}"`);
    }

    const record = {
      sessionID,
      gate,
      planPath: gate === 'plan_ready' ? planPath : null,
      stageId: gate === 'slice_pass' ? stageId : null,
      sliceId: gate === 'slice_pass' ? sliceId : null,
      nextSliceId: gate === 'slice_pass' ? nextSliceId : null,
      skipCompaction: gate === 'plan_ready' && skipCompaction === true,
      phase: 'awaiting_turn_end',
      generation: nextGeneration(),
      createdAt: currentTime(),
      requestId: null,
      startedBuffer: [],
    };
    pending.set(sessionID, record);

    while (pending.size > maxEntries) {
      const oldestKey = pending.keys().next().value;
      const oldest = pending.get(oldestKey);
      pending.delete(oldestKey);
      invalidateRecord(oldest);
    }

    return snapshot(record);
  };

  const cancelPending = (sessionID, reason) => {
    if (!isNonEmptyString(sessionID)) return false;
    pruneExpired();
    const record = pending.get(sessionID);
    if (!record) return false;
    pending.delete(sessionID);
    invalidateRecord(record);
    const detail = isNonEmptyString(reason) ? `: ${reason}` : '';
    warn(`cancelled pending compaction gate for session "${sessionID}"${detail}`);
    return true;
  };

  const readPolicyForDirectory = (directory, sessionID) => {
    if (
      !isNonEmptyString(directory) ||
      directory.includes('\0') ||
      !path.isAbsolute(directory)
    ) {
      warn(`event for session "${sessionID}" is missing a valid absolute location.directory`);
      return null;
    }

    let result;
    try {
      result = resolvePolicy(directory, { logger });
    } catch (err) {
      warn(`failed to resolve compaction policy for session "${sessionID}"`, err);
      return null;
    }

    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      warn(`compaction policy resolution for session "${sessionID}" returned no result`);
      return null;
    }
    if (result.fallback === true) return null;

    const policy =
      Object.prototype.hasOwnProperty.call(result, 'policy') && result.policy !== undefined
        ? result.policy
        : result;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
      warn(`compaction policy resolution for session "${sessionID}" returned no policy`);
      return null;
    }

    return {
      mode: policy.mode,
      method: policy.method,
      autoStart: policy.autoStart === true,
    };
  };

  const readPolicy = (event, sessionID) => {
    if (event?.location === undefined || event?.location === null) {
      return resolveSessionDirectory(ctx, sessionID).then(
        (directory) => readPolicyForDirectory(directory, sessionID),
        (err) => {
          warn(`failed to resolve session directory for session "${sessionID}"`, err);
          return null;
        },
      );
    }
    return readPolicyForDirectory(event.location?.directory, sessionID);
  };

  const extractRequestId = (response) => {
    if (isNonEmptyString(response)) return response;
    if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
    const item =
      'data' in response &&
      response.data &&
      typeof response.data === 'object' &&
      !Array.isArray(response.data)
        ? response.data
        : response;
    const id = item.id ?? item.inputID ?? response.id ?? response.inputID;
    return isNonEmptyString(id) ? id : null;
  };

  const extractInputId = (data) => {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const inputID = data.inputID;
    return isNonEmptyString(inputID) ? inputID : null;
  };

  const requestCompaction = (sessionID, record) => {
    record.phase = 'requesting';
    record.requestId = null;
    record.startedBuffer = [];
    record.generation = nextGeneration();
    const token = record.generation;
    const sessionApi = ctx.session;

    let result;
    try {
      result = sessionApi.compact.call(sessionApi, { sessionID });
    } catch (err) {
      clearRecord(
        sessionID,
        record,
        `failed to request compaction for session "${sessionID}": ${describeError(err)}`,
      );
      return;
    }

    Promise.resolve(result).then(
      (admitted) => {
        if (!isCurrent(sessionID, record, token) || record.phase !== 'requesting') return;
        const requestId = extractRequestId(admitted);
        if (!requestId) {
          clearRecord(
            sessionID,
            record,
            `compaction request for session "${sessionID}" returned no usable request id`,
          );
          return;
        }

        record.requestId = requestId;
        const now = currentTime();
        const buffered = record.startedBuffer
          .filter((entry) => now - entry.at <= STARTED_BUFFER_TTL_MS)
          .map((entry) => entry.inputID);
        record.startedBuffer = [];

        if (buffered.length > 1) {
          clearRecord(
            sessionID,
            record,
            `multiple session.compaction.started events arrived before correlation for session "${sessionID}"`,
          );
          return;
        }

        if (buffered.length === 1) {
          if (buffered[0] === requestId) {
            record.phase = 'correlated';
            record.generation = nextGeneration();
          } else {
            clearRecord(
              sessionID,
              record,
              `session.compaction.started inputID did not match the compaction request for session "${sessionID}"`,
            );
          }
          return;
        }

        record.phase = 'awaiting_compaction';
        record.generation = nextGeneration();
      },
      (err) => {
        if (!isCurrent(sessionID, record, token) || record.phase !== 'requesting') return;
        clearRecord(
          sessionID,
          record,
          `compaction request rejected for session "${sessionID}": ${describeError(err)}`,
        );
      },
    );
  };

  const handleExecutionSucceeded = (event, sessionID) => {
    const record = pending.get(sessionID);
    if (!record) return;

    if (record.phase !== 'awaiting_turn_end') {
      clearRecord(
        sessionID,
        record,
        `session.execution.succeeded received in phase "${record.phase}" for session "${sessionID}"; automation cancelled`,
      );
      return;
    }

    const token = record.generation;
    const applyPolicy = (policy) => {
      if (!isCurrent(sessionID, record, token) || record.phase !== 'awaiting_turn_end') return;
      if (!policy || policy.mode !== 'auto') {
        clearRecord(sessionID, record, null);
        return;
      }

      if (record.skipCompaction === true) {
        if (policy.autoStart !== true) {
          clearRecord(sessionID, record, null);
          return;
        }
        if (!canAutomate()) {
          clearRecord(
            sessionID,
            record,
            `automatic execution capabilities are unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        if (!isNonEmptyString(record.planPath)) {
          clearRecord(
            sessionID,
            record,
            `automatic execution prompt is unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        const payload = {
          sessionID,
          text: buildAutoExecutePrompt(record.planPath, { compactionSkipped: true }),
          metadata: {
            source: AUTO_EXECUTE_METADATA_SOURCE,
            gate: 'plan_ready',
            plan_path: record.planPath,
          },
          delivery: 'steer',
          resume: true,
        };
        clearRecord(sessionID, record, null);
        submitPrompt(sessionID, payload, 'failed to inject automatic execution prompt');
        return;
      }

      if (!canAutomate()) {
        clearRecord(
          sessionID,
          record,
          `automatic compaction capabilities are unavailable for session "${sessionID}"; pending gate cleared`,
        );
        return;
      }

      requestCompaction(sessionID, record);
    };
    const failClosed = (err) => {
      if (!isCurrent(sessionID, record, token) || record.phase !== 'awaiting_turn_end') return;
      clearRecord(
        sessionID,
        record,
        `failed to evaluate compaction policy for session "${sessionID}": ${describeError(err)}`,
      );
    };

    const policy = readPolicy(event, sessionID);
    if (policy && typeof policy.then === 'function') {
      policy.then((value) => applyPolicy(value)).catch(failClosed);
      return;
    }
    applyPolicy(policy);
  };

  const handleExecutionCancel = (type, sessionID) => {
    const record = pending.get(sessionID);
    if (!record) return;
    // Requesting compaction wakes the runner, which emits execution.started
    // before compaction.started; that expected start must not cancel the gate.
    if (
      type === 'session.execution.started' &&
      (record.phase === 'requesting' || record.phase === 'awaiting_compaction')
    ) {
      return;
    }
    clearRecord(
      sessionID,
      record,
      `${type} received while pending in phase "${record.phase}" for session "${sessionID}"; automation cancelled`,
    );
  };

  const handleCompactionStarted = (event, sessionID, data) => {
    const record = pending.get(sessionID);
    if (!record) return;
    if (record.phase === 'awaiting_turn_end') return;

    const inputID = extractInputId(data);

    if (record.phase === 'requesting') {
      const now = currentTime();
      record.startedBuffer = record.startedBuffer.filter(
        (entry) => now - entry.at <= STARTED_BUFFER_TTL_MS,
      );
      if (record.startedBuffer.length >= STARTED_BUFFER_MAX) {
        clearRecord(
          sessionID,
          record,
          `too many early session.compaction.started events for session "${sessionID}"; automation cancelled`,
        );
        return;
      }
      record.startedBuffer.push({ inputID, at: now });
      return;
    }

    if (record.phase === 'awaiting_compaction') {
      if (inputID !== null && inputID === record.requestId) {
        record.phase = 'correlated';
        record.generation = nextGeneration();
      } else {
        clearRecord(
          sessionID,
          record,
          `session.compaction.started inputID did not match the pending request for session "${sessionID}"`,
        );
      }
      return;
    }

    if (record.phase === 'correlated') {
      clearRecord(
        sessionID,
        record,
        `duplicate session.compaction.started received while correlated for session "${sessionID}"; automation cancelled`,
      );
    }
  };

  const submitPrompt = (sessionID, payload, failureMessage) => {
    let promptResult;
    try {
      const sessionApi = ctx.session;
      promptResult = sessionApi.prompt.call(sessionApi, payload);
    } catch (err) {
      warn(`${failureMessage} for session "${sessionID}"`, err);
      return;
    }
    Promise.resolve(promptResult).catch((err) => {
      warn(`${failureMessage} for session "${sessionID}"`, err);
    });
  };

  const handleCompactionEnded = (event, sessionID) => {
    const record = pending.get(sessionID);
    if (!record) return;
    if (record.phase === 'awaiting_turn_end') return;
    if (record.phase === 'requesting' || record.phase === 'awaiting_compaction') {
      clearRecord(
        sessionID,
        record,
        `session.compaction.ended received without a correlated request for session "${sessionID}"`,
      );
      return;
    }
    if (record.phase === 'finalizing') return;
    if (record.phase !== 'correlated') return;

    record.phase = 'finalizing';
    record.generation = nextGeneration();
    const token = record.generation;
    const { gate, planPath, stageId, sliceId, nextSliceId } = record;

    const applyPolicy = (policy) => {
      if (!isCurrent(sessionID, record, token) || record.phase !== 'finalizing') return;
      if (!policy || typeof policy !== 'object') {
        clearRecord(
          sessionID,
          record,
          `failed to evaluate compaction policy after compaction for session "${sessionID}"`,
        );
        return;
      }
      if (policy.mode !== 'auto') {
        clearRecord(sessionID, record, null);
        return;
      }

      if (gate === 'plan_ready') {
        if (policy.autoStart !== true) {
          clearRecord(sessionID, record, null);
          return;
        }
        if (!isNonEmptyString(planPath)) {
          clearRecord(
            sessionID,
            record,
            `automatic execution prompt is unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        if (!canAutomate()) {
          clearRecord(
            sessionID,
            record,
            `automatic execution prompt is unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        const payload = {
          sessionID,
          text: buildAutoExecutePrompt(planPath),
          metadata: {
            source: AUTO_EXECUTE_METADATA_SOURCE,
            gate: 'plan_ready',
            plan_path: planPath,
          },
          delivery: 'steer',
          resume: true,
        };
        clearRecord(sessionID, record, null);
        submitPrompt(sessionID, payload, 'failed to inject automatic execution prompt');
        return;
      }

      if (gate === 'slice_pass') {
        if (
          !isNonEmptyString(stageId) ||
          !isNonEmptyString(sliceId) ||
          !isNonEmptyString(nextSliceId)
        ) {
          clearRecord(
            sessionID,
            record,
            `next-slice brainstorming prompt is unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        if (!canAutomate()) {
          clearRecord(
            sessionID,
            record,
            `next-slice brainstorming prompt is unavailable for session "${sessionID}"; pending gate cleared`,
          );
          return;
        }
        let text;
        try {
          text = buildNextSlicePrompt({ stageId, sliceId, nextSliceId });
        } catch (err) {
          clearRecord(
            sessionID,
            record,
            `next-slice brainstorming prompt is unavailable for session "${sessionID}": ${describeError(err)}`,
          );
          return;
        }
        const payload = {
          sessionID,
          text,
          metadata: {
            source: NEXT_SLICE_BRAINSTORM_METADATA_SOURCE,
            gate: 'slice_pass',
            stage_id: stageId,
            slice_id: sliceId,
            next_slice_id: nextSliceId,
          },
          delivery: 'steer',
          resume: true,
        };
        clearRecord(sessionID, record, null);
        submitPrompt(sessionID, payload, 'failed to inject next-slice brainstorming prompt');
        return;
      }

      clearRecord(sessionID, record, null);
    };

    const failClosed = (err) => {
      if (!isCurrent(sessionID, record, token) || record.phase !== 'finalizing') return;
      clearRecord(
        sessionID,
        record,
        `failed to evaluate compaction policy after compaction for session "${sessionID}": ${describeError(err)}`,
      );
    };

    let policy;
    try {
      policy = readPolicy(event, sessionID);
    } catch (err) {
      failClosed(err);
      return;
    }
    if (policy && typeof policy.then === 'function') {
      policy.then(
        (value) => applyPolicy(value),
        (err) => failClosed(err),
      );
      return;
    }
    applyPolicy(policy);
  };

  const handleCompactionFailed = (sessionID) => {
    const record = pending.get(sessionID);
    if (!record) return;
    if (record.phase === 'awaiting_turn_end') return;
    clearRecord(
      sessionID,
      record,
      `session.compaction.failed received while compaction was pending for session "${sessionID}"; automation cancelled`,
    );
  };

  const handleEvent = (event) => {
    if (disposed) return;
    pruneExpired();
    if (!event || typeof event !== 'object' || Array.isArray(event)) return;
    const type = event.type;
    if (!KNOWN_EVENT_TYPES.has(type)) return;

    const data =
      event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {};
    const sessionID = data.sessionID ?? event.sessionID;
    if (!isNonEmptyString(sessionID)) return;

    if (type === 'session.execution.succeeded') {
      handleExecutionSucceeded(event, sessionID);
      return;
    }
    if (EXECUTION_CANCEL_TYPES.has(type)) {
      handleExecutionCancel(type, sessionID);
      return;
    }
    if (type === 'session.compaction.started') {
      handleCompactionStarted(event, sessionID, data);
      return;
    }
    if (type === 'session.compaction.ended') {
      handleCompactionEnded(event, sessionID);
      return;
    }
    if (type === 'session.compaction.failed') {
      handleCompactionFailed(sessionID);
    }
  };

  const inspect = (sessionID) => {
    if (!isNonEmptyString(sessionID)) return null;
    pruneExpired();
    const record = pending.get(sessionID);
    return record ? snapshot(record) : null;
  };

  const size = () => {
    pruneExpired();
    return pending.size;
  };

  const dispose = () => {
    disposed = true;
    subscriptionActive = false;
    for (const record of pending.values()) invalidateRecord(record);
    pending.clear();
  };

  return {
    setSubscriptionActive,
    canAutomate,
    registerGate,
    cancelPending,
    handleEvent,
    inspect,
    size,
    dispose,
  };
}
