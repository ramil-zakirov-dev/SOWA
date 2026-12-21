import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUTO_EXECUTE_METADATA_SOURCE,
  COMPACTION_EVENT_TYPES,
  NEXT_SLICE_BRAINSTORM_METADATA_SOURCE,
  PENDING_MAX,
  PENDING_TTL_MS,
  buildAutoExecutePrompt,
  buildNextSlicePrompt,
  createCompactionController,
} from '../../scripts/compaction/controller.mjs';

const PLAN_PATH = 'docs/superpowers/plans/2026-12-21-workflow-compaction-autostart.md';
const SLICE_CONTEXT = {
  stageId: 'stage-1',
  sliceId: 'S1',
  nextSliceId: 'S2',
};

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const makeHarness = (options = {}) => {
  const warnings = [];
  const logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    error: (...args) => warnings.push(args.map(String).join(' ')),
  };
  let currentTime = options.startTime ?? 1_000_000;
  const compactCalls = [];
  const promptCalls = [];
  const sessionGetCalls = [];
  const snapshotsAtPrompt = [];
  let controllerRef = null;

  const ctx = {
    session: {
      ...(options.sessionDirectory !== undefined
        ? {
            get: async (request) => {
              sessionGetCalls.push(request);
              if (typeof options.getSession === 'function') return options.getSession(request);
              return {
                data: {
                  id: request.sessionID,
                  location: { directory: options.sessionDirectory },
                },
              };
            },
          }
        : {}),
      compact: (args) => {
        compactCalls.push(args);
        if (typeof options.compact === 'function') {
          return options.compact(args, { compactCalls, promptCalls });
        }
        return Promise.resolve({ id: options.requestId ?? 'req-1' });
      },
      prompt: (args) => {
        promptCalls.push(args);
        if (controllerRef) snapshotsAtPrompt.push(controllerRef.inspect(args.sessionID));
        if (typeof options.prompt === 'function') {
          return options.prompt(args, { compactCalls, promptCalls });
        }
        return Promise.resolve({});
      },
    },
  };

  const policyState = {
    value: options.policy ?? { mode: 'auto', method: 'host', autoStart: true },
  };
  const resolveCalls = [];
  const resolvePolicy = (directory, resolverOptions) => {
    resolveCalls.push(directory);
    if (typeof options.resolvePolicy === 'function') {
      return options.resolvePolicy(directory, resolverOptions);
    }
    const policy = typeof policyState.value === 'function'
      ? policyState.value(directory)
      : policyState.value;
    return { root: directory, policy, fallback: false };
  };

  const controller = createCompactionController({
    ctx: options.ctx ?? ctx,
    logger: options.logger ?? logger,
    now: () => currentTime,
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.maxEntries !== undefined ? { maxEntries: options.maxEntries } : {}),
    resolvePolicy,
  });
  controllerRef = controller;

  return {
    controller,
    ctx,
    warnings,
    compactCalls,
    promptCalls,
    sessionGetCalls,
    resolveCalls,
    snapshotsAtPrompt,
    policyState,
    advance: (ms) => {
      currentTime += ms;
    },
  };
};

const baseEvent = (type, sessionID, directory = '/repo') => ({
  type,
  data: { sessionID },
  location: { directory },
});

const executionEvent = (type, sessionID, directory = '/repo') =>
  baseEvent(type, sessionID, directory);

const compactionStarted = (sessionID, inputID, directory = '/repo') => {
  const event = baseEvent('session.compaction.started', sessionID, directory);
  event.data.reason = 'user';
  if (inputID !== undefined) event.data.inputID = inputID;
  return event;
};

const compactionEnded = (sessionID, directory = '/repo') => {
  const event = baseEvent('session.compaction.ended', sessionID, directory);
  event.data.reason = 'user';
  return event;
};

const compactionFailed = (sessionID, directory = '/repo') =>
  baseEvent('session.compaction.failed', sessionID, directory);

const registerPending = (h, sessionID = 'session-1', gate = 'plan_ready', planPath = PLAN_PATH) => {
  h.controller.setSubscriptionActive(true);
  if (gate === 'slice_pass') {
    return h.controller.registerGate({ sessionID, gate, ...SLICE_CONTEXT });
  }
  return h.controller.registerGate({ sessionID, gate, planPath });
};

const toCorrelated = async (h, sessionID = 'session-1', options = {}) => {
  const gate = options.gate ?? 'plan_ready';
  const planPath = options.planPath ?? PLAN_PATH;
  registerPending(h, sessionID, gate, planPath);
  h.controller.handleEvent(
    executionEvent('session.execution.succeeded', sessionID, options.turnDirectory ?? '/repo'),
  );
  await flush();
  h.controller.handleEvent(
    compactionStarted(sessionID, options.inputID ?? 'req-1', options.startedDirectory ?? '/repo'),
  );
};

test('exports compaction event types, pending limits, and prompt builders', () => {
  assert.deepEqual(COMPACTION_EVENT_TYPES, [
    'session.execution.started',
    'session.execution.succeeded',
    'session.execution.failed',
    'session.execution.interrupted',
    'session.compaction.started',
    'session.compaction.ended',
    'session.compaction.failed',
  ]);
  assert.equal(PENDING_MAX, 256);
  assert.equal(PENDING_TTL_MS, 15 * 60 * 1000);
  assert.equal(AUTO_EXECUTE_METADATA_SOURCE, 'sowa.auto_execute');
  assert.equal(
    buildAutoExecutePrompt(PLAN_PATH),
    `SOWA: context compaction completed. Execute the saved plan at ${PLAN_PATH} now, following the SOWA workflow rules.`,
  );
  assert.equal(NEXT_SLICE_BRAINSTORM_METADATA_SOURCE, 'sowa.next_slice_brainstorm');
  assert.equal(
    buildNextSlicePrompt({ stageId: 'stage-1', sliceId: 'S1', nextSliceId: 'S2' }),
    'SOWA: slice S1 completed successfully in stage stage-1. Begin brainstorming and deep exploration of next slice S2 from docs/superpowers/stages/stage-1-framing.md, following the SOWA workflow rules.',
  );
  assert.throws(() => buildNextSlicePrompt(), /stageId/);
  for (const missing of ['stageId', 'sliceId', 'nextSliceId']) {
    const input = { stageId: 'stage-1', sliceId: 'S1', nextSliceId: 'S2' };
    delete input[missing];
    assert.throws(() => buildNextSlicePrompt(input), new RegExp(missing));
  }
  assert.throws(
    () => buildNextSlicePrompt({ stageId: '', sliceId: 'S1', nextSliceId: 'S2' }),
    /stageId/,
  );
  assert.throws(
    () => buildNextSlicePrompt({ stageId: 'stage-1', sliceId: 42, nextSliceId: 'S2' }),
    /sliceId/,
  );
  assert.throws(
    () => buildNextSlicePrompt({ stageId: 'stage-1', sliceId: 'S1', nextSliceId: '   ' }),
    /nextSliceId/,
  );
});

test('canAutomate requires an active subscription and compact plus prompt capabilities', () => {
  const h = makeHarness();
  assert.equal(h.controller.canAutomate(), false);

  h.controller.setSubscriptionActive(true);
  assert.equal(h.controller.canAutomate(), true);

  const noCompact = makeHarness({ ctx: { session: { prompt: async () => ({}) } } });
  noCompact.controller.setSubscriptionActive(true);
  assert.equal(noCompact.controller.canAutomate(), false);

  const noPrompt = makeHarness({ ctx: { session: { compact: async () => ({ id: 'cmp-1' }) } } });
  noPrompt.controller.setSubscriptionActive(true);
  assert.equal(noPrompt.controller.canAutomate(), false);

  h.ctx.session.compact = undefined;
  assert.equal(h.controller.canAutomate(), false);
});

test('setSubscriptionActive(false) makes automation unavailable and clears pending state', () => {
  const h = makeHarness();
  registerPending(h, 'session-1');
  assert.notEqual(h.controller.inspect('session-1'), null);

  h.controller.setSubscriptionActive(false);

  assert.equal(h.controller.canAutomate(), false);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.controller.size(), 0);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /^\[sowa\]/);
  assert.match(h.warnings[0], /cleared 1 pending/i);
});

test('registerGate stores awaiting_turn_end entries and overwrites with a warning', () => {
  const h = makeHarness();
  registerPending(h, 'session-1', 'plan_ready', PLAN_PATH);

  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_turn_end',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });
  assert.equal(h.controller.size(), 1);
  assert.equal(h.controller.inspect('missing-session'), null);

  h.controller.registerGate({
    sessionID: 'session-2',
    gate: 'slice_pass',
    stageId: 'stage-1',
    sliceId: 'S1',
    nextSliceId: 'S2',
  });
  assert.deepEqual(h.controller.inspect('session-2'), {
    phase: 'awaiting_turn_end',
    gate: 'slice_pass',
    planPath: null,
    stageId: 'stage-1',
    sliceId: 'S1',
    nextSliceId: 'S2',
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });
  assert.throws(
    () => h.controller.registerGate({ sessionID: 'session-3', gate: 'slice_pass' }),
    /stageId/,
  );
  for (const missing of ['stageId', 'sliceId', 'nextSliceId']) {
    const sliceContext = { ...SLICE_CONTEXT };
    delete sliceContext[missing];
    assert.throws(
      () =>
        h.controller.registerGate({
          sessionID: 'session-missing',
          gate: 'slice_pass',
          ...sliceContext,
        }),
      new RegExp(missing),
    );
  }
  assert.throws(
    () => h.controller.registerGate({ sessionID: 'session-no-plan', gate: 'plan_ready' }),
    /planPath/,
  );

  h.controller.registerGate({
    sessionID: 'session-1',
    gate: 'plan_ready',
    planPath: 'docs/plans/replacement.md',
  });

  assert.equal(h.controller.size(), 2);
  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_turn_end',
    gate: 'plan_ready',
    planPath: 'docs/plans/replacement.md',
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /^\[sowa\]/);
  assert.match(h.warnings[0], /overwrit/i);
});

test('registerGate bounds pending entries to PENDING_MAX and evicts the oldest', () => {
  const h = makeHarness();
  h.controller.setSubscriptionActive(true);

  for (let i = 0; i < PENDING_MAX; i += 1) {
    h.controller.registerGate({
      sessionID: `session-${i}`,
      gate: 'plan_ready',
      planPath: `docs/plans/${i}.md`,
    });
  }
  assert.equal(h.controller.size(), PENDING_MAX);
  assert.notEqual(h.controller.inspect('session-0'), null);

  h.controller.registerGate({
    sessionID: `session-${PENDING_MAX}`,
    gate: 'plan_ready',
    planPath: `docs/plans/${PENDING_MAX}.md`,
  });

  assert.equal(h.controller.size(), PENDING_MAX);
  assert.equal(h.controller.inspect('session-0'), null);
  assert.notEqual(h.controller.inspect('session-1'), null);
  assert.notEqual(h.controller.inspect(`session-${PENDING_MAX}`), null);
});

test('pending entries expire lazily after PENDING_TTL_MS on calls and events', async () => {
  const h = makeHarness();
  registerPending(h, 'session-calls');

  h.advance(PENDING_TTL_MS - 1);
  assert.equal(h.controller.size(), 1);
  assert.notEqual(h.controller.inspect('session-calls'), null);

  h.advance(1);
  assert.equal(h.controller.size(), 0);
  assert.equal(h.controller.inspect('session-calls'), null);

  registerPending(h, 'session-events');
  h.advance(PENDING_TTL_MS);
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-events'));
  await flush();

  assert.equal(h.controller.inspect('session-events'), null);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);

  registerPending(h, 'session-old');
  h.advance(PENDING_TTL_MS);
  h.controller.registerGate({
    sessionID: 'session-new',
    gate: 'plan_ready',
    planPath: 'docs/plans/new.md',
  });

  assert.equal(h.controller.size(), 1);
  assert.equal(h.controller.inspect('session-old'), null);
  assert.notEqual(h.controller.inspect('session-new'), null);
});

test('execution.succeeded re-reads policy from event location and requests compaction', async () => {
  const h = makeHarness();
  registerPending(h, 'session-1');

  h.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1', '/repo/nested/subdir'),
  );

  assert.deepEqual(h.resolveCalls, ['/repo/nested/subdir']);
  assert.deepEqual(h.compactCalls, [{ sessionID: 'session-1' }]);
  assert.equal(h.controller.inspect('session-1').phase, 'requesting');

  await flush();

  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_compaction',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-1',
    skipCompaction: false,
    correlated: false,
  });
  assert.deepEqual(h.warnings, []);
});

test('execution.succeeded clears pending without compacting when mode is no longer auto', async () => {
  for (const mode of ['manual', 'off']) {
    const h = makeHarness({ policy: { mode, method: 'host', autoStart: false } });
    registerPending(h, 'session-1');

    h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    await flush();

    assert.equal(h.controller.inspect('session-1'), null);
    assert.equal(h.compactCalls.length, 0);
    assert.equal(h.promptCalls.length, 0);
  }
});

test('compact rejection, missing request id, and synchronous throw clear pending with warnings', async () => {
  const rejection = makeHarness({
    compact: () => Promise.reject(new Error('compact exploded')),
  });
  registerPending(rejection, 'session-1');
  rejection.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(rejection.controller.inspect('session-1'), null);
  assert.equal(rejection.promptCalls.length, 0);
  assert.ok(rejection.warnings.some((w) => /\[sowa\].*compact exploded/.test(w)));

  const missingId = makeHarness({ compact: () => Promise.resolve({}) });
  registerPending(missingId, 'session-1');
  missingId.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(missingId.controller.inspect('session-1'), null);
  assert.equal(missingId.promptCalls.length, 0);
  assert.ok(missingId.warnings.some((w) => /^\[sowa\]/.test(w)));

  const syncThrow = makeHarness({
    compact: () => {
      throw new Error('sync compact boom');
    },
  });
  registerPending(syncThrow, 'session-1');
  syncThrow.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));

  assert.equal(syncThrow.controller.inspect('session-1'), null);
  assert.equal(syncThrow.promptCalls.length, 0);
  assert.ok(syncThrow.warnings.some((w) => /\[sowa\].*sync compact boom/.test(w)));
});

test('compaction.started correlates only an exact inputID match', async () => {
  const matched = makeHarness();
  registerPending(matched, 'session-1');
  matched.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.deepEqual(matched.controller.inspect('session-1'), {
    phase: 'awaiting_compaction',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-1',
    skipCompaction: false,
    correlated: false,
  });

  matched.controller.handleEvent(compactionStarted('session-1', 'req-1'));

  assert.deepEqual(matched.controller.inspect('session-1'), {
    phase: 'correlated',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-1',
    skipCompaction: false,
    correlated: true,
  });
  assert.deepEqual(matched.warnings, []);

  for (const [label, inputID] of [['mismatched', 'other-request'], ['missing', undefined]]) {
    const h = makeHarness();
    registerPending(h, 'session-1');
    h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    await flush();

    h.controller.handleEvent(compactionStarted('session-1', inputID));

    assert.equal(h.controller.inspect('session-1'), null, label);
    assert.equal(h.promptCalls.length, 0, label);
    assert.ok(
      h.warnings.some((w) => /^\[sowa\]/.test(w) && /match|correlat/i.test(w)),
      label,
    );
  }
});

test('early started events are buffered while compact is unresolved and reconciled on resolve', async () => {
  const resolveDeferred = deferred();
  const matched = makeHarness({ compact: () => resolveDeferred.promise });
  registerPending(matched, 'session-1');
  matched.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));

  assert.equal(matched.compactCalls.length, 1);
  matched.controller.handleEvent(compactionStarted('session-1', 'req-early'));
  assert.deepEqual(matched.controller.inspect('session-1'), {
    phase: 'requesting',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });

  resolveDeferred.resolve({ id: 'req-early' });
  await flush();

  assert.deepEqual(matched.controller.inspect('session-1'), {
    phase: 'correlated',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-early',
    skipCompaction: false,
    correlated: true,
  });
  assert.deepEqual(matched.warnings, []);

  const mismatchDeferred = deferred();
  const mismatch = makeHarness({ compact: () => mismatchDeferred.promise });
  registerPending(mismatch, 'session-1');
  mismatch.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  mismatch.controller.handleEvent(compactionStarted('session-1', 'coalesced-host-id'));
  mismatchDeferred.resolve({ id: 'req-ours' });
  await flush();

  assert.equal(mismatch.controller.inspect('session-1'), null);
  assert.equal(mismatch.promptCalls.length, 0);
  assert.ok(mismatch.warnings.some((w) => /^\[sowa\]/.test(w)));

  const multiDeferred = deferred();
  const multiple = makeHarness({ compact: () => multiDeferred.promise });
  registerPending(multiple, 'session-1');
  multiple.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  multiple.controller.handleEvent(compactionStarted('session-1', 'req-1'));
  multiple.controller.handleEvent(compactionStarted('session-1', 'req-1'));
  multiDeferred.resolve({ id: 'req-1' });
  await flush();

  assert.equal(multiple.controller.inspect('session-1'), null);
  assert.equal(multiple.promptCalls.length, 0);
  assert.ok(multiple.warnings.some((w) => /^\[sowa\]/.test(w)));
});

test('early started events older than the buffer TTL are ignored during reconciliation', async () => {
  const resolveDeferred = deferred();
  const h = makeHarness({ compact: () => resolveDeferred.promise });
  registerPending(h, 'session-1');
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  h.controller.handleEvent(compactionStarted('session-1', 'req-stale'));

  h.advance(31_000);
  resolveDeferred.resolve({ id: 'req-stale' });
  await flush();

  assert.equal(h.controller.inspect('session-1').phase, 'awaiting_compaction');
  assert.equal(h.controller.inspect('session-1').correlated, false);

  h.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.promptCalls.length, 0);
  assert.ok(h.warnings.some((w) => /^\[sowa\]/.test(w) && /correlat|ended/i.test(w)));
});

test('a second started event while correlated clears pending and prevents injection', async () => {
  const h = makeHarness();
  await toCorrelated(h, 'session-1');

  h.controller.handleEvent(compactionStarted('session-1', 'req-1'));

  assert.equal(h.controller.inspect('session-1'), null);
  assert.ok(h.warnings.some((w) => /^\[sowa\]/.test(w)));
  assert.deepEqual(h.compactCalls, [{ sessionID: 'session-1' }]);

  h.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(h.promptCalls.length, 0);
});

test('correlated ended clears pending, re-reads policy from event location, and injects one prompt', async () => {
  const h = makeHarness();
  await toCorrelated(h, 'session-1', { turnDirectory: '/repo', startedDirectory: '/repo' });
  h.resolveCalls.length = 0;

  h.controller.handleEvent(compactionEnded('session-1', '/repo/after-slice-move'));

  assert.deepEqual(h.snapshotsAtPrompt, [null]);
  assert.deepEqual(h.promptCalls, [
    {
      sessionID: 'session-1',
      text: buildAutoExecutePrompt(PLAN_PATH),
      metadata: {
        source: AUTO_EXECUTE_METADATA_SOURCE,
        gate: 'plan_ready',
        plan_path: PLAN_PATH,
      },
      delivery: 'steer',
      resume: true,
    },
  ]);
  assert.deepEqual(h.resolveCalls, ['/repo/after-slice-move']);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.deepEqual(h.warnings, []);

  h.controller.handleEvent(compactionEnded('session-1', '/repo/after-slice-move'));
  assert.equal(h.promptCalls.length, 1);
});

test('ended does not prompt when autoStart is false for plan_ready or mode changed', async () => {
  const autoStartOff = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: false },
  });
  await toCorrelated(autoStartOff, 'session-1');
  autoStartOff.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(autoStartOff.controller.inspect('session-1'), null);
  assert.equal(autoStartOff.promptCalls.length, 0);

  for (const mode of ['manual', 'off']) {
    for (const gate of ['plan_ready', 'slice_pass']) {
      const changed = makeHarness();
      await toCorrelated(changed, 'session-1', { gate });
      changed.policyState.value = { mode, method: 'host', autoStart: false };
      changed.controller.handleEvent(compactionEnded('session-1'));
      assert.equal(changed.controller.inspect('session-1'), null, `${mode} ${gate}`);
      assert.equal(changed.promptCalls.length, 0, `${mode} ${gate}`);
    }
  }
});

test('ended injects one next-slice prompt for auto slice_pass regardless of autoStart', async () => {
  for (const autoStart of [false, true]) {
    const h = makeHarness({
      policy: { mode: 'auto', method: 'host', autoStart },
    });
    await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

    h.controller.handleEvent(compactionEnded('session-1'));

    assert.deepEqual(
      h.promptCalls,
      [
        {
          sessionID: 'session-1',
          text: buildNextSlicePrompt({
            stageId: 'stage-1',
            sliceId: 'S1',
            nextSliceId: 'S2',
          }),
          metadata: {
            source: NEXT_SLICE_BRAINSTORM_METADATA_SOURCE,
            gate: 'slice_pass',
            stage_id: 'stage-1',
            slice_id: 'S1',
            next_slice_id: 'S2',
          },
          delivery: 'steer',
          resume: true,
        },
      ],
      String(autoStart),
    );
    assert.deepEqual(h.snapshotsAtPrompt, [null], String(autoStart));
    assert.equal(h.controller.inspect('session-1'), null, String(autoStart));
    assert.deepEqual(h.warnings, [], String(autoStart));

    h.controller.handleEvent(compactionEnded('session-1'));
    assert.equal(h.promptCalls.length, 1, String(autoStart));
  }
});

test('owner cancel during finalizing async policy read prevents injection', async (t) => {
  const directory = makeTempDir(t);
  const lookup = deferred();
  const h = makeHarness({
    sessionDirectory: directory,
    getSession: () => lookup.promise,
  });
  await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));

  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'finalizing',
    gate: 'slice_pass',
    planPath: null,
    stageId: 'stage-1',
    sliceId: 'S1',
    nextSliceId: 'S2',
    requestId: 'req-1',
    skipCompaction: false,
    correlated: true,
  });

  assert.equal(h.controller.cancelPending('session-1', 'owner prompt admitted'), true);
  assert.equal(h.controller.inspect('session-1'), null);

  lookup.resolve({ data: { id: 'session-1', location: { directory } } });
  await flush();
  await flush();

  assert.equal(h.promptCalls.length, 0);
  assert.equal(h.controller.inspect('session-1'), null);
});

test('duplicate ended during finalizing is ignored and policy resolution injects once', async (t) => {
  const directory = makeTempDir(t);
  const lookup = deferred();
  const h = makeHarness({
    sessionDirectory: directory,
    getSession: () => lookup.promise,
  });
  await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'finalizing');

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  h.controller.handleEvent(compactionEnded('session-1', '/repo'));
  assert.equal(h.sessionGetCalls.length, 1);
  assert.equal(h.promptCalls.length, 0);
  assert.equal(h.controller.inspect('session-1').phase, 'finalizing');

  lookup.resolve({ data: { id: 'session-1', location: { directory } } });
  await flush();
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.deepEqual(h.promptCalls[0], {
    sessionID: 'session-1',
    text: buildNextSlicePrompt({
      stageId: 'stage-1',
      sliceId: 'S1',
      nextSliceId: 'S2',
    }),
    metadata: {
      source: NEXT_SLICE_BRAINSTORM_METADATA_SOURCE,
      gate: 'slice_pass',
      stage_id: 'stage-1',
      slice_id: 'S1',
      next_slice_id: 'S2',
    },
    delivery: 'steer',
    resume: true,
  });
  assert.deepEqual(h.snapshotsAtPrompt, [null]);
  assert.equal(h.controller.inspect('session-1'), null);

  h.controller.handleEvent(compactionEnded('session-1', '/repo'));
  await flush();
  assert.equal(h.promptCalls.length, 1);
});

test('execution and compaction failures during finalizing clear pending and prevent late injection', async (t) => {
  const eventFactories = {
    'session.execution.started': (sessionID) =>
      executionEvent('session.execution.started', sessionID),
    'session.execution.failed': (sessionID) =>
      executionEvent('session.execution.failed', sessionID),
    'session.execution.interrupted': (sessionID) =>
      executionEvent('session.execution.interrupted', sessionID),
    'session.compaction.failed': (sessionID) => compactionFailed(sessionID),
  };

  for (const [label, makeEvent] of Object.entries(eventFactories)) {
    const directory = makeTempDir(t);
    const lookup = deferred();
    const h = makeHarness({
      sessionDirectory: directory,
      getSession: () => lookup.promise,
    });
    await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

    h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
    assert.equal(h.controller.inspect('session-1').phase, 'finalizing', label);

    h.controller.handleEvent(makeEvent('session-1'));

    assert.equal(h.controller.inspect('session-1'), null, label);
    assert.equal(h.controller.size(), 0, label);
    assert.ok(h.warnings.some((w) => /^\[sowa\]/.test(w)), label);

    lookup.resolve({ data: { id: 'session-1', location: { directory } } });
    await flush();
    await flush();

    assert.equal(h.promptCalls.length, 0, label);
    assert.equal(h.controller.inspect('session-1'), null, label);
  }
});

test('policy change to manual or off during finalizing async read clears pending without prompt', async (t) => {
  for (const mode of ['manual', 'off']) {
    const directory = makeTempDir(t);
    const lookup = deferred();
    const h = makeHarness({
      sessionDirectory: directory,
      getSession: () => lookup.promise,
    });
    await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

    h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
    h.policyState.value = { mode, method: 'host', autoStart: false };

    lookup.resolve({ data: { id: 'session-1', location: { directory } } });
    await flush();
    await flush();

    assert.equal(h.promptCalls.length, 0, mode);
    assert.equal(h.controller.inspect('session-1'), null, mode);
    assert.deepEqual(h.warnings, [], mode);
  }
});

test('dispose and subscription deactivation during finalizing prevent late prompt injection', async (t) => {
  const disposeDirectory = makeTempDir(t);
  const disposeLookup = deferred();
  const disposed = makeHarness({
    sessionDirectory: disposeDirectory,
    getSession: () => disposeLookup.promise,
  });
  await toCorrelated(disposed, 'session-1', { gate: 'slice_pass' });
  disposed.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  assert.equal(disposed.controller.inspect('session-1').phase, 'finalizing');

  disposed.controller.dispose();
  assert.equal(disposed.controller.inspect('session-1'), null);
  assert.equal(disposed.controller.size(), 0);

  disposeLookup.resolve({
    data: { id: 'session-1', location: { directory: disposeDirectory } },
  });
  await flush();
  await flush();
  assert.equal(disposed.promptCalls.length, 0);
  assert.equal(disposed.controller.inspect('session-1'), null);

  const inactiveDirectory = makeTempDir(t);
  const inactiveLookup = deferred();
  const inactive = makeHarness({
    sessionDirectory: inactiveDirectory,
    getSession: () => inactiveLookup.promise,
  });
  await toCorrelated(inactive, 'session-1', { gate: 'slice_pass' });
  inactive.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  assert.equal(inactive.controller.inspect('session-1').phase, 'finalizing');

  inactive.controller.setSubscriptionActive(false);
  assert.equal(inactive.controller.inspect('session-1'), null);
  assert.equal(inactive.controller.size(), 0);
  assert.ok(inactive.warnings.some((w) => /cleared 1 pending/i.test(w)));

  inactiveLookup.resolve({
    data: { id: 'session-1', location: { directory: inactiveDirectory } },
  });
  await flush();
  await flush();
  assert.equal(inactive.promptCalls.length, 0);
  assert.equal(inactive.controller.inspect('session-1'), null);
});

test('policy read failure during finalizing clears pending with a warning and never injects', async (t) => {
  const directory = makeTempDir(t);
  const lookup = deferred();
  const h = makeHarness({
    sessionDirectory: directory,
    getSession: () => lookup.promise,
  });
  await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'finalizing');

  lookup.reject(new Error('session lookup exploded'));
  await flush();
  await flush();

  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.controller.size(), 0);
  assert.equal(h.promptCalls.length, 0);
  assert.ok(
    h.warnings.some((w) => /^\[sowa\]/.test(w) && /session lookup exploded/.test(w)),
  );

  let failPolicy = false;
  const policyDirectory = makeTempDir(t);
  const policyLookup = deferred();
  const policyFailure = makeHarness({
    sessionDirectory: policyDirectory,
    getSession: () => policyLookup.promise,
    resolvePolicy: (dir) => {
      if (failPolicy) throw new Error('late policy exploded');
      return {
        root: dir,
        policy: { mode: 'auto', method: 'host', autoStart: true },
        fallback: false,
      };
    },
  });
  await toCorrelated(policyFailure, 'session-1', { gate: 'slice_pass' });
  policyFailure.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  failPolicy = true;
  policyLookup.resolve({
    data: { id: 'session-1', location: { directory: policyDirectory } },
  });
  await flush();
  await flush();

  assert.equal(policyFailure.controller.inspect('session-1'), null);
  assert.equal(policyFailure.promptCalls.length, 0);
  assert.ok(policyFailure.warnings.some((w) => /late policy exploded/.test(w)));
});

test('prompt rejection during finalizing warns once, clears pending, and does not retry', async (t) => {
  const directory = makeTempDir(t);
  const lookup = deferred();
  const h = makeHarness({
    sessionDirectory: directory,
    getSession: () => lookup.promise,
    prompt: () => Promise.reject(new Error('slice prompt exploded')),
  });
  await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'finalizing');

  lookup.resolve({ data: { id: 'session-1', location: { directory } } });
  await flush();
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.deepEqual(h.snapshotsAtPrompt, [null]);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.warnings.filter((w) => /slice prompt exploded/.test(w)).length, 1);

  h.controller.handleEvent(compactionEnded('session-1', '/repo'));
  await flush();
  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.warnings.filter((w) => /slice prompt exploded/.test(w)).length, 1);
});

test('sync prompt throw during finalizing warns once, clears pending, and does not retry', async (t) => {
  const directory = makeTempDir(t);
  const lookup = deferred();
  const h = makeHarness({
    sessionDirectory: directory,
    getSession: () => lookup.promise,
    prompt: () => {
      throw new Error('sync slice prompt boom');
    },
  });
  await toCorrelated(h, 'session-1', { gate: 'slice_pass' });

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));

  lookup.resolve({ data: { id: 'session-1', location: { directory } } });
  await flush();
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.warnings.filter((w) => /sync slice prompt boom/.test(w)).length, 1);

  h.controller.handleEvent(compactionEnded('session-1', '/repo'));
  await flush();
  assert.equal(h.promptCalls.length, 1);
});

test('compaction.failed clears correlated pending state with a warning', async () => {
  const h = makeHarness();
  await toCorrelated(h, 'session-1');

  h.controller.handleEvent(compactionFailed('session-1'));

  assert.equal(h.controller.inspect('session-1'), null);
  assert.ok(h.warnings.some((w) => /^\[sowa\]/.test(w)));
  assert.equal(h.promptCalls.length, 0);

  h.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(h.promptCalls.length, 0);
});

test('uncorrelated ended and failed events in awaiting states fail closed without prompt', async () => {
  for (const makeEvent of [
    (sessionID) => compactionEnded(sessionID),
    (sessionID) => compactionFailed(sessionID),
  ]) {
    const awaitingCompaction = makeHarness();
    registerPending(awaitingCompaction, 'session-1');
    awaitingCompaction.controller.handleEvent(
      executionEvent('session.execution.succeeded', 'session-1'),
    );
    await flush();

    awaitingCompaction.controller.handleEvent(makeEvent('session-1'));

    assert.equal(awaitingCompaction.controller.inspect('session-1'), null);
    assert.equal(awaitingCompaction.promptCalls.length, 0);
    assert.ok(awaitingCompaction.warnings.some((w) => /^\[sowa\]/.test(w)));
  }

  const requestDeferred = deferred();
  const requesting = makeHarness({ compact: () => requestDeferred.promise });
  registerPending(requesting, 'session-1');
  requesting.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));

  requesting.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(requesting.controller.inspect('session-1'), null);

  requestDeferred.resolve({ id: 'req-1' });
  await flush();

  assert.equal(requesting.controller.inspect('session-1'), null);
  assert.equal(requesting.controller.size(), 0);
  assert.equal(requesting.promptCalls.length, 0);
});

test('execution cancel events during pending phases fail closed and late compact resolution cannot resurrect', async () => {
  for (const type of [
    'session.execution.started',
    'session.execution.failed',
    'session.execution.interrupted',
  ]) {
    const awaiting = makeHarness();
    registerPending(awaiting, 'session-1');
    awaiting.controller.handleEvent(executionEvent(type, 'session-1'));
    assert.equal(awaiting.controller.inspect('session-1'), null, `awaiting ${type}`);
    assert.equal(awaiting.compactCalls.length, 0, `awaiting ${type}`);
    assert.equal(awaiting.promptCalls.length, 0, `awaiting ${type}`);

    const correlated = makeHarness();
    await toCorrelated(correlated, 'session-1');
    correlated.controller.handleEvent(executionEvent(type, 'session-1'));
    assert.equal(correlated.controller.inspect('session-1'), null, `correlated ${type}`);
    assert.equal(correlated.promptCalls.length, 0, `correlated ${type}`);
    correlated.controller.handleEvent(compactionEnded('session-1'));
    assert.equal(correlated.promptCalls.length, 0, `correlated ended ${type}`);
  }

  for (const type of ['session.execution.failed', 'session.execution.interrupted']) {
    const compactDeferred = deferred();
    const requesting = makeHarness({ compact: () => compactDeferred.promise });
    registerPending(requesting, 'session-1');
    requesting.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    requesting.controller.handleEvent(executionEvent(type, 'session-1'));
    assert.equal(requesting.controller.inspect('session-1'), null, `requesting ${type}`);

    compactDeferred.resolve({ id: 'req-1' });
    await flush();
    assert.equal(requesting.controller.inspect('session-1'), null, `late resolve ${type}`);
    assert.equal(requesting.promptCalls.length, 0, `late resolve prompt ${type}`);

    const awaitingCompaction = makeHarness();
    registerPending(awaitingCompaction, 'session-1');
    awaitingCompaction.controller.handleEvent(
      executionEvent('session.execution.succeeded', 'session-1'),
    );
    await flush();
    awaitingCompaction.controller.handleEvent(executionEvent(type, 'session-1'));
    assert.equal(awaitingCompaction.controller.inspect('session-1'), null, `awaiting_compaction ${type}`);
    assert.equal(awaitingCompaction.promptCalls.length, 0, `awaiting_compaction prompt ${type}`);
  }
});

test('execution.started from the compaction wake does not cancel awaiting_compaction correlation', async () => {
  const h = makeHarness();
  registerPending(h, 'session-1');

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  assert.equal(h.controller.inspect('session-1').phase, 'awaiting_compaction');

  h.controller.handleEvent(executionEvent('session.execution.started', 'session-1'));
  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_compaction',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-1',
    skipCompaction: false,
    correlated: false,
  });
  assert.deepEqual(h.warnings, []);

  h.controller.handleEvent(compactionStarted('session-1', 'req-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'correlated');

  h.controller.handleEvent(compactionEnded('session-1'));
  assert.deepEqual(h.promptCalls, [
    {
      sessionID: 'session-1',
      text: buildAutoExecutePrompt(PLAN_PATH),
      metadata: {
        source: AUTO_EXECUTE_METADATA_SOURCE,
        gate: 'plan_ready',
        plan_path: PLAN_PATH,
      },
      delivery: 'steer',
      resume: true,
    },
  ]);
  assert.deepEqual(h.warnings, []);
});

test('execution.started while requesting compaction does not clear a buffered started correlation', async () => {
  const compactDeferred = deferred();
  const h = makeHarness({ compact: () => compactDeferred.promise });
  registerPending(h, 'session-1');

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'requesting');

  h.controller.handleEvent(executionEvent('session.execution.started', 'session-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'requesting');
  h.controller.handleEvent(compactionStarted('session-1', 'req-1'));

  compactDeferred.resolve({ id: 'req-1' });
  await flush();
  assert.equal(h.controller.inspect('session-1').phase, 'correlated');

  h.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.deepEqual(h.warnings, []);
});

test('host auto-compaction while awaiting_turn_end and events for other sessions are ignored', async () => {
  const h = makeHarness();
  registerPending(h, 'session-1');

  h.controller.handleEvent(compactionStarted('session-1', 'host-auto'));
  h.controller.handleEvent(compactionEnded('session-1'));
  h.controller.handleEvent(compactionFailed('session-1'));

  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_turn_end',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });
  assert.deepEqual(h.warnings, []);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);

  h.controller.handleEvent(compactionStarted('other-session', 'req-1'));
  h.controller.handleEvent(compactionEnded('other-session'));
  h.controller.handleEvent(compactionFailed('other-session'));
  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_turn_end',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: false,
    correlated: false,
  });
  assert.equal(h.warnings.length, 0);

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  h.controller.handleEvent(compactionStarted('other-session', 'req-1'));
  h.controller.handleEvent(compactionEnded('other-session'));
  assert.equal(h.controller.inspect('session-1').phase, 'awaiting_compaction');
  assert.equal(h.promptCalls.length, 0);
});

test('cancelPending clears state, logs a reason, and prevents injection', async () => {
  const h = makeHarness();
  registerPending(h, 'session-1');

  assert.equal(h.controller.cancelPending('session-1', 'owner prompt admitted'), true);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.controller.size(), 0);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /^\[sowa\]/);
  assert.match(h.warnings[0], /owner prompt admitted/);

  assert.equal(h.controller.cancelPending('missing-session', 'nothing pending'), false);
  assert.equal(h.warnings.length, 1);

  const correlated = makeHarness();
  await toCorrelated(correlated, 'session-1');
  correlated.controller.cancelPending('session-1', 'owner prompt admitted');
  correlated.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(correlated.promptCalls.length, 0);

  const lateDeferred = deferred();
  const late = makeHarness({ compact: () => lateDeferred.promise });
  registerPending(late, 'session-1');
  late.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  late.controller.cancelPending('session-1', 'owner prompt admitted');
  lateDeferred.resolve({ id: 'req-1' });
  await flush();
  assert.equal(late.controller.inspect('session-1'), null);
  assert.equal(late.controller.size(), 0);
});

test('policy resolution failures on scheduling and post-compaction fail closed with warnings', async () => {
  const missingLocation = makeHarness();
  registerPending(missingLocation, 'session-1');
  missingLocation.controller.handleEvent({
    type: 'session.execution.succeeded',
    data: { sessionID: 'session-1' },
  });
  await flush();
  await flush();
  assert.equal(missingLocation.controller.inspect('session-1'), null);
  assert.equal(missingLocation.compactCalls.length, 0);
  assert.ok(missingLocation.warnings.some((w) => /^\[sowa\]/.test(w)));

  const resolverThrows = makeHarness({
    resolvePolicy: () => {
      throw new Error('policy resolver exploded');
    },
  });
  registerPending(resolverThrows, 'session-1');
  resolverThrows.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  assert.equal(resolverThrows.controller.inspect('session-1'), null);
  assert.equal(resolverThrows.compactCalls.length, 0);
  assert.ok(resolverThrows.warnings.some((w) => /policy resolver exploded/.test(w)));

  let failEnded = false;
  const endedThrows = makeHarness({
    resolvePolicy: (directory) => {
      if (failEnded) throw new Error('ended policy failure');
      return {
        root: directory,
        policy: { mode: 'auto', method: 'host', autoStart: true },
        fallback: false,
      };
    },
  });
  await toCorrelated(endedThrows, 'session-1');
  failEnded = true;
  endedThrows.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(endedThrows.controller.inspect('session-1'), null);
  assert.equal(endedThrows.promptCalls.length, 0);
  assert.ok(endedThrows.warnings.some((w) => /ended policy failure/.test(w)));

  let useFallback = false;
  const fallback = makeHarness({
    resolvePolicy: (directory) => {
      if (useFallback) {
        return {
          root: directory,
          policy: { mode: 'manual', method: 'host', autoStart: false },
          fallback: true,
        };
      }
      return {
        root: directory,
        policy: { mode: 'auto', method: 'host', autoStart: true },
        fallback: false,
      };
    },
  });
  await toCorrelated(fallback, 'session-1');
  useFallback = true;
  fallback.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(fallback.controller.inspect('session-1'), null);
  assert.equal(fallback.promptCalls.length, 0);
});

test('missing capabilities fail closed at scheduling and post-compaction boundaries', async () => {
  const lostCompact = makeHarness();
  registerPending(lostCompact, 'session-1');
  lostCompact.ctx.session.compact = undefined;
  lostCompact.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  assert.equal(lostCompact.controller.inspect('session-1'), null);
  assert.equal(lostCompact.compactCalls.length, 0);
  assert.ok(lostCompact.warnings.some((w) => /^\[sowa\]/.test(w)));

  const lostPrompt = makeHarness();
  await toCorrelated(lostPrompt, 'session-1');
  lostPrompt.ctx.session.prompt = undefined;
  lostPrompt.controller.handleEvent(compactionEnded('session-1'));
  assert.equal(lostPrompt.controller.inspect('session-1'), null);
  assert.equal(lostPrompt.promptCalls.length, 0);
  assert.ok(lostPrompt.warnings.some((w) => /^\[sowa\]/.test(w)));
});

test('prompt rejection logs a warning, does not retry, and leaves pending cleared', async () => {
  const h = makeHarness({
    prompt: () => Promise.reject(new Error('prompt exploded')),
  });
  await toCorrelated(h, 'session-1');

  h.controller.handleEvent(compactionEnded('session-1'));
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.ok(h.warnings.some((w) => /\[sowa\].*prompt exploded/.test(w)));
  assert.equal(h.controller.inspect('session-1'), null);

  h.controller.handleEvent(compactionEnded('session-1'));
  await flush();
  assert.equal(h.promptCalls.length, 1);
});

test('dispose clears all pending state and prevents later automation or registration', () => {
  const h = makeHarness();
  registerPending(h, 'session-1');
  registerPending(h, 'session-2');
  assert.equal(h.controller.size(), 2);

  h.controller.dispose();

  assert.equal(h.controller.size(), 0);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.controller.inspect('session-2'), null);
  assert.equal(h.controller.canAutomate(), false);

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  assert.equal(h.controller.size(), 0);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(
    h.controller.registerGate({
      sessionID: 'session-3',
      gate: 'plan_ready',
      planPath: 'docs/plans/c.md',
    }),
    null,
  );
  assert.equal(h.controller.size(), 0);

  h.controller.setSubscriptionActive(true);
  assert.equal(h.controller.canAutomate(), false);
});

const makeTempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-controller-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};

const executionWithoutLocation = (type, sessionID) => ({
  type,
  data: { sessionID },
});

const compactionStartedWithoutLocation = (sessionID, inputID) => ({
  type: 'session.compaction.started',
  data: { sessionID, reason: 'user', inputID },
});

const compactionEndedWithoutLocation = (sessionID) => ({
  type: 'session.compaction.ended',
  data: { sessionID, reason: 'user' },
});

test('execution.succeeded without event location resolves session directory and requests compaction', async (t) => {
  const sessionDirectory = makeTempDir(t);
  const h = makeHarness({ sessionDirectory });
  registerPending(h, 'session-1');

  h.controller.handleEvent(
    executionWithoutLocation('session.execution.succeeded', 'session-1'),
  );
  await flush();
  await flush();

  assert.deepEqual(h.sessionGetCalls, [{ sessionID: 'session-1' }]);
  assert.deepEqual(h.resolveCalls, [path.resolve(sessionDirectory)]);
  assert.deepEqual(h.compactCalls, [{ sessionID: 'session-1' }]);
  assert.deepEqual(h.controller.inspect('session-1'), {
    phase: 'awaiting_compaction',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: 'req-1',
    skipCompaction: false,
    correlated: false,
  });
  assert.deepEqual(h.warnings, []);
});

test('compaction.ended without event location resolves session directory and injects the auto-execute prompt', async (t) => {
  const sessionDirectory = makeTempDir(t);
  const h = makeHarness({ sessionDirectory });
  registerPending(h, 'session-1');

  h.controller.handleEvent(
    executionWithoutLocation('session.execution.succeeded', 'session-1'),
  );
  await flush();
  await flush();
  h.controller.handleEvent(compactionStartedWithoutLocation('session-1', 'req-1'));
  assert.equal(h.controller.inspect('session-1').phase, 'correlated');

  h.controller.handleEvent(compactionEndedWithoutLocation('session-1'));
  await flush();
  await flush();

  assert.deepEqual(h.sessionGetCalls, [{ sessionID: 'session-1' }, { sessionID: 'session-1' }]);
  assert.deepEqual(h.resolveCalls, [path.resolve(sessionDirectory), path.resolve(sessionDirectory)]);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.deepEqual(h.promptCalls, [
    {
      sessionID: 'session-1',
      text: buildAutoExecutePrompt(PLAN_PATH),
      metadata: {
        source: AUTO_EXECUTE_METADATA_SOURCE,
        gate: 'plan_ready',
        plan_path: PLAN_PATH,
      },
      delivery: 'steer',
      resume: true,
    },
  ]);
  assert.deepEqual(h.snapshotsAtPrompt, [null]);
  assert.deepEqual(h.warnings, []);
});

test('event location takes precedence over session lookup when present', async (t) => {
  const sessionDirectory = makeTempDir(t);
  const h = makeHarness({ sessionDirectory });
  registerPending(h, 'session-1');

  h.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1', '/repo/from-event'),
  );
  await flush();

  assert.deepEqual(h.sessionGetCalls, []);
  assert.deepEqual(h.resolveCalls, ['/repo/from-event']);
  assert.deepEqual(h.compactCalls, [{ sessionID: 'session-1' }]);
});

test('missing event location fails closed with warning when session lookup is unavailable or fails', async (t) => {
  const noLookup = makeHarness();
  registerPending(noLookup, 'session-1');
  noLookup.controller.handleEvent(
    executionWithoutLocation('session.execution.succeeded', 'session-1'),
  );
  await flush();
  await flush();
  assert.equal(noLookup.controller.inspect('session-1'), null);
  assert.equal(noLookup.compactCalls.length, 0);
  assert.ok(
    noLookup.warnings.some(
      (warning) => /^\[sowa\]/.test(warning) && /failed to resolve session directory/i.test(warning),
    ),
  );

  const failingLookup = makeHarness({
    sessionDirectory: makeTempDir(t),
    getSession: async () => {
      throw new Error('session lookup exploded');
    },
  });
  registerPending(failingLookup, 'session-1');
  failingLookup.controller.handleEvent(
    executionWithoutLocation('session.execution.succeeded', 'session-1'),
  );
  await flush();
  await flush();
  assert.equal(failingLookup.controller.inspect('session-1'), null);
  assert.equal(failingLookup.compactCalls.length, 0);
  assert.ok(
    failingLookup.warnings.some(
      (warning) =>
        /^\[sowa\]/.test(warning) && /failed to resolve session directory/i.test(warning),
    ),
  );
  assert.ok(failingLookup.warnings.some((warning) => /session lookup exploded/.test(warning)));
});

test('malformed event location fails closed without falling back to session lookup', async (t) => {
  const sessionDirectory = makeTempDir(t);
  const h = makeHarness({ sessionDirectory });
  registerPending(h, 'session-1');

  h.controller.handleEvent({
    type: 'session.execution.succeeded',
    data: { sessionID: 'session-1' },
    location: { directory: 'relative/dir' },
  });
  await flush();

  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.sessionGetCalls.length, 0);
  assert.ok(
    h.warnings.some(
      (warning) => /^\[sowa\]/.test(warning) && /location\.directory/i.test(warning),
    ),
  );
});

const registerSkipPending = (h, sessionID = 'session-1') => {
  h.controller.registerGate({
    sessionID,
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    skipCompaction: true,
  });
};

test('buildAutoExecutePrompt distinguishes skipped compaction and validates planPath', () => {
  assert.equal(
    buildAutoExecutePrompt(PLAN_PATH),
    `SOWA: context compaction completed. Execute the saved plan at ${PLAN_PATH} now, following the SOWA workflow rules.`,
  );
  assert.equal(
    buildAutoExecutePrompt(PLAN_PATH, {}),
    `SOWA: context compaction completed. Execute the saved plan at ${PLAN_PATH} now, following the SOWA workflow rules.`,
  );
  assert.equal(
    buildAutoExecutePrompt(PLAN_PATH, { compactionSkipped: true }),
    `SOWA: context compaction was skipped for this small plan. Execute the saved plan at ${PLAN_PATH} now, following the SOWA workflow rules.`,
  );
  for (const bad of ['', '   ', null, undefined, 42]) {
    assert.throws(() => buildAutoExecutePrompt(bad), /plan path/);
    assert.throws(
      () => buildAutoExecutePrompt(bad, { compactionSkipped: true }),
      /plan path/,
    );
  }
});

test('registerGate stores skipCompaction only as a boolean plan-gate flag', () => {
  const h = makeHarness();
  h.controller.setSubscriptionActive(true);

  assert.deepEqual(
    h.controller.registerGate({
      sessionID: 'session-skip',
      gate: 'plan_ready',
      planPath: PLAN_PATH,
      skipCompaction: true,
    }),
    {
      phase: 'awaiting_turn_end',
      gate: 'plan_ready',
      planPath: PLAN_PATH,
      stageId: null,
      sliceId: null,
      nextSliceId: null,
      requestId: null,
      skipCompaction: true,
      correlated: false,
    },
  );
  assert.deepEqual(h.controller.inspect('session-skip'), {
    phase: 'awaiting_turn_end',
    gate: 'plan_ready',
    planPath: PLAN_PATH,
    stageId: null,
    sliceId: null,
    nextSliceId: null,
    requestId: null,
    skipCompaction: true,
    correlated: false,
  });
  assert.deepEqual(
    h.controller.registerGate({
      sessionID: 'session-slice',
      gate: 'slice_pass',
      ...SLICE_CONTEXT,
      skipCompaction: false,
    }),
    {
      phase: 'awaiting_turn_end',
      gate: 'slice_pass',
      planPath: null,
      stageId: 'stage-1',
      sliceId: 'S1',
      nextSliceId: 'S2',
      requestId: null,
      skipCompaction: false,
      correlated: false,
    },
  );

  for (const value of [null, 1, 0, 'true', {}, []]) {
    assert.throws(
      () =>
        h.controller.registerGate({
          sessionID: 'session-invalid',
          gate: 'plan_ready',
          planPath: PLAN_PATH,
          skipCompaction: value,
        }),
      /skipCompaction.*boolean/,
    );
  }
  assert.throws(
    () =>
      h.controller.registerGate({
        sessionID: 'session-invalid-slice',
        gate: 'slice_pass',
        ...SLICE_CONTEXT,
        skipCompaction: true,
      }),
    /skipCompaction.*slice_pass/,
  );
  assert.equal(h.controller.inspect('session-invalid'), null);
  assert.equal(h.controller.inspect('session-invalid-slice'), null);
  assert.deepEqual(h.warnings, []);
});

test('skipCompaction gate injects the skipped prompt on execution.succeeded without compacting', async () => {
  const h = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
  });
  h.controller.setSubscriptionActive(true);
  registerSkipPending(h);

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 1);
  assert.deepEqual(h.promptCalls, [
    {
      sessionID: 'session-1',
      text: buildAutoExecutePrompt(PLAN_PATH, { compactionSkipped: true }),
      metadata: {
        source: AUTO_EXECUTE_METADATA_SOURCE,
        gate: 'plan_ready',
        plan_path: PLAN_PATH,
      },
      delivery: 'steer',
      resume: true,
    },
  ]);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.deepEqual(h.snapshotsAtPrompt, [null]);
  assert.deepEqual(h.warnings, []);
});

test('skipCompaction clears without compacting or prompting when autoStart is false or mode is not auto', async () => {
  for (const policy of [
    { mode: 'auto', method: 'host', autoStart: false },
    { mode: 'manual', method: 'host', autoStart: false },
    { mode: 'off', method: 'host', autoStart: false },
  ]) {
    const h = makeHarness({ policy });
    h.controller.setSubscriptionActive(true);
    registerSkipPending(h);

    h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    await flush();

    const label = JSON.stringify(policy);
    assert.equal(h.controller.inspect('session-1'), null, label);
    assert.equal(h.compactCalls.length, 0, label);
    assert.equal(h.promptCalls.length, 0, label);
    assert.deepEqual(h.warnings, [], label);
  }
});

test('skipCompaction re-reads policy at turn end and honors policy changes', async () => {
  const enableBeforeEnd = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: false },
  });
  enableBeforeEnd.controller.setSubscriptionActive(true);
  registerSkipPending(enableBeforeEnd);
  enableBeforeEnd.policyState.value = { mode: 'auto', method: 'host', autoStart: true };
  enableBeforeEnd.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1'),
  );
  await flush();

  assert.equal(enableBeforeEnd.compactCalls.length, 0);
  assert.equal(enableBeforeEnd.promptCalls.length, 1);
  assert.equal(
    enableBeforeEnd.promptCalls[0].text,
    buildAutoExecutePrompt(PLAN_PATH, { compactionSkipped: true }),
  );
  assert.equal(enableBeforeEnd.controller.inspect('session-1'), null);
  assert.deepEqual(enableBeforeEnd.warnings, []);

  const disableBeforeEnd = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
  });
  disableBeforeEnd.controller.setSubscriptionActive(true);
  registerSkipPending(disableBeforeEnd);
  disableBeforeEnd.policyState.value = { mode: 'auto', method: 'host', autoStart: false };
  disableBeforeEnd.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1'),
  );
  await flush();

  assert.equal(disableBeforeEnd.compactCalls.length, 0);
  assert.equal(disableBeforeEnd.promptCalls.length, 0);
  assert.equal(disableBeforeEnd.controller.inspect('session-1'), null);
  assert.deepEqual(disableBeforeEnd.warnings, []);

  const modeChanged = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
  });
  modeChanged.controller.setSubscriptionActive(true);
  registerSkipPending(modeChanged);
  modeChanged.policyState.value = { mode: 'manual', method: 'host', autoStart: false };
  modeChanged.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1'),
  );
  await flush();

  assert.equal(modeChanged.compactCalls.length, 0);
  assert.equal(modeChanged.promptCalls.length, 0);
  assert.equal(modeChanged.controller.inspect('session-1'), null);
  assert.deepEqual(modeChanged.warnings, []);
});

test('skipCompaction clears pending with a warning when capabilities or policy resolution fail', async () => {
  const scenarios = [
    {
      label: 'inactive subscription',
      setup: (h) => {
        registerSkipPending(h);
      },
    },
    {
      label: 'missing compact',
      setup: (h) => {
        h.controller.setSubscriptionActive(true);
        registerSkipPending(h);
        h.ctx.session.compact = undefined;
      },
    },
    {
      label: 'missing prompt',
      setup: (h) => {
        h.controller.setSubscriptionActive(true);
        registerSkipPending(h);
        h.ctx.session.prompt = undefined;
      },
    },
  ];

  for (const { label, setup } of scenarios) {
    const h = makeHarness({
      policy: { mode: 'auto', method: 'host', autoStart: true },
    });
    setup(h);
    h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    await flush();

    assert.equal(h.controller.inspect('session-1'), null, label);
    assert.equal(h.compactCalls.length, 0, label);
    assert.equal(h.promptCalls.length, 0, label);
    assert.ok(
      h.warnings.some((w) => /^\[sowa\]/.test(w) && /capabilit/i.test(w)),
      label,
    );
  }

  const resolverThrows = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
    resolvePolicy: () => {
      throw new Error('skip policy exploded');
    },
  });
  resolverThrows.controller.setSubscriptionActive(true);
  registerSkipPending(resolverThrows);
  resolverThrows.controller.handleEvent(
    executionEvent('session.execution.succeeded', 'session-1'),
  );
  await flush();

  assert.equal(resolverThrows.controller.inspect('session-1'), null);
  assert.equal(resolverThrows.compactCalls.length, 0);
  assert.equal(resolverThrows.promptCalls.length, 0);
  assert.ok(resolverThrows.warnings.some((w) => /skip policy exploded/.test(w)));
});

test('skipCompaction prompt rejection warns once, clears pending, and does not retry', async () => {
  const h = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
    prompt: () => Promise.reject(new Error('skip prompt exploded')),
  });
  h.controller.setSubscriptionActive(true);
  registerSkipPending(h);
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.warnings.filter((w) => /skip prompt exploded/.test(w)).length, 1);

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.warnings.filter((w) => /skip prompt exploded/.test(w)).length, 1);
});

test('skipCompaction is single-shot across duplicate succeeded events and owner cancellation', async () => {
  const h = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
  });
  h.controller.setSubscriptionActive(true);
  registerSkipPending(h);
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(h.promptCalls.length, 1);
  assert.equal(h.compactCalls.length, 0);

  const cancelled = makeHarness({
    policy: { mode: 'auto', method: 'host', autoStart: true },
  });
  cancelled.controller.setSubscriptionActive(true);
  registerSkipPending(cancelled);
  assert.equal(cancelled.controller.cancelPending('session-1', 'owner prompt admitted'), true);
  cancelled.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(cancelled.controller.inspect('session-1'), null);
  assert.equal(cancelled.promptCalls.length, 0);
  assert.equal(cancelled.compactCalls.length, 0);
  assert.ok(cancelled.warnings.some((w) => /owner prompt admitted/.test(w)));
});

test('skipCompaction is cancelled by execution failure or interruption before succeeded', async () => {
  for (const type of ['session.execution.failed', 'session.execution.interrupted']) {
    const h = makeHarness({
      policy: { mode: 'auto', method: 'host', autoStart: true },
    });
    h.controller.setSubscriptionActive(true);
    registerSkipPending(h);
    h.controller.handleEvent(executionEvent(type, 'session-1'));
    h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
    await flush();

    assert.equal(h.controller.inspect('session-1'), null, type);
    assert.equal(h.promptCalls.length, 0, type);
    assert.equal(h.compactCalls.length, 0, type);
    assert.ok(h.warnings.some((w) => /^\[sowa\]/.test(w)), type);
  }
});

test('execution.succeeded in a non-awaiting phase still cancels fail-closed', async () => {
  const h = makeHarness();
  registerPending(h, 'session-1');
  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();
  assert.equal(h.controller.inspect('session-1').phase, 'awaiting_compaction');

  h.controller.handleEvent(executionEvent('session.execution.succeeded', 'session-1'));
  await flush();

  assert.equal(h.controller.inspect('session-1'), null);
  assert.equal(h.compactCalls.length, 1);
  assert.equal(h.promptCalls.length, 0);
  assert.ok(h.warnings.some((w) => /phase "awaiting_compaction"/.test(w)));
});
