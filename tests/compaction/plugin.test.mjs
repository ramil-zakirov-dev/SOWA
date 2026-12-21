import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPACTION_TOOL_NAME,
  SESSION_HOOK_NAMES,
  buildCompactionDirective,
  registerCompactionTool,
  setup,
  startCompactionEvents,
} from '../../index.js';
import {
  AUTO_EXECUTE_METADATA_SOURCE,
  COMPACTION_EVENT_TYPES,
  buildAutoExecutePrompt,
  createCompactionController,
} from '../../scripts/compaction/controller.mjs';

const PLAN_PATH = 'docs/superpowers/plans/demo.md';

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const writeRepoFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const writeConfig = (root, config) => {
  writeRepoFile(
    root,
    '.sowa/config.json',
    typeof config === 'string' ? config : JSON.stringify(config),
  );
};

const flush = async (ticks = 4) => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const makeLogger = () => {
  const warnings = [];
  const errors = [];
  return {
    warnings,
    errors,
    logger: {
      warn: (...args) => warnings.push(args.map(String).join(' ')),
      error: (...args) => errors.push(args.map(String).join(' ')),
    },
  };
};

const createEventStream = (signal) => {
  const queue = [];
  const waiters = [];
  let ended = false;
  let failure = null;

  const settleDone = () => {
    while (waiters.length > 0) {
      waiters.shift().resolve({ done: true, value: undefined });
    }
  };
  if (signal) {
    signal.addEventListener('abort', settleDone, { once: true });
  }

  return {
    emit(event) {
      if (failure || ended) return;
      if (waiters.length > 0) {
        waiters.shift().resolve({ done: false, value: event });
      } else {
        queue.push(event);
      }
    },
    fail(err) {
      failure = err;
      while (waiters.length > 0) {
        waiters.shift().reject(err);
      }
    },
    end() {
      ended = true;
      settleDone();
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (failure) return Promise.reject(failure);
          if (queue.length > 0) return Promise.resolve({ done: false, value: queue.shift() });
          if (ended || signal?.aborted) {
            return Promise.resolve({ done: true, value: undefined });
          }
          return new Promise((resolve, reject) => {
            waiters.push({ resolve, reject });
          });
        },
        return() {
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
};

const makeEvent = (type, sessionID, directory) => ({
  type,
  data: { sessionID },
  location: { directory },
});

const compactionStarted = (sessionID, inputID, directory) => {
  const event = makeEvent('session.compaction.started', sessionID, directory);
  event.data.reason = 'user';
  event.data.inputID = inputID;
  return event;
};

const createHarness = async (t, options = {}) => {
  const repo = options.repo ?? makeTempDir(t, 'sowa-compaction-plugin-');
  if (options.config !== undefined) writeConfig(repo, options.config);
  if (options.planPath) writeRepoFile(repo, options.planPath, '# plan\n');

  const { warnings, errors, logger } = makeLogger();
  const registeredAgents = [];
  const tools = new Map();
  const hooks = new Map();
  const compactCalls = [];
  const promptCalls = [];
  let subscribeArgs = null;
  let signal = null;
  let eventStream = null;
  let emit = null;

  const sessionID = options.sessionID ?? 'session-1';
  const defaultSession = {
    id: sessionID,
    location: { directory: options.sessionDirectory ?? repo },
    ...(options.parentID ? { parentID: options.parentID } : {}),
  };

  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => registeredAgents.push(agent.id) });
      },
    },
    session: {
      hook: async (name, fn) => {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(fn);
      },
      get: async ({ sessionID: requested }) => {
        if (options.getSession) return options.getSession(requested);
        if (options.sessions && options.sessions[requested]) {
          return options.sessions[requested];
        }
        if (requested === defaultSession.id) return defaultSession;
        return {
          id: requested,
          location: { directory: options.sessionDirectory ?? repo },
        };
      },
      compact: async (args) => {
        compactCalls.push(args);
        if (options.compact) return options.compact(args);
        return { id: options.requestId ?? 'req-1' };
      },
      prompt: async (args) => {
        promptCalls.push(args);
        if (options.prompt) return options.prompt(args);
        return {};
      },
    },
  };

  if (!options.noTool) {
    ctx.tool = {
      transform: async (fn) => {
        fn({ add: (def) => tools.set(def.name, def) });
      },
    };
  }

  if (!options.noEvent) {
    ctx.event = {
      subscribe: (opts) => {
        subscribeArgs = opts;
        signal = opts.signal;
        if (options.subscribe) return options.subscribe(opts);
        eventStream = createEventStream(opts.signal);
        emit = eventStream.emit;
        return eventStream;
      },
    };
  }

  const cleanup = await setup(ctx, { logger, useChildCache: false });
  t.after(() => {
    try {
      if (typeof cleanup === 'function') cleanup();
    } catch {
      // Cleanup failures must not mask test results.
    }
  });

  const execute = async (input, context = { sessionID }) => {
    const tool = tools.get(COMPACTION_TOOL_NAME);
    assert.ok(tool, 'sowa_compact tool should be registered');
    const result = await tool.execute(input, context);
    assert.equal(typeof result, 'object');
    assert.notEqual(result, null);
    assert.equal(Array.isArray(result), false);
    assert.equal(typeof result.content, 'string');
    return result.content;
  };

  return {
    repo,
    ctx,
    logger,
    warnings,
    errors,
    registeredAgents,
    tools,
    hooks,
    compactCalls,
    promptCalls,
    subscribeArgs,
    signal,
    cleanup,
    execute,
    emit: (event) => {
      assert.equal(typeof emit, 'function', 'event emitter should be available');
      emit(event);
    },
    failEvents: (err) => {
      assert.ok(eventStream, 'event stream should be available');
      eventStream.fail(err);
    },
  };
};

test('registerCompactionTool registers sowa_compact as a direct tool with strict schema', async () => {
  const added = [];
  const { logger, warnings } = makeLogger();
  const result = await registerCompactionTool(
    {
      tool: {
        transform: async (fn) => {
          fn({ add: (def) => added.push(def) });
        },
      },
    },
    { logger },
  );

  assert.equal(result.registered, true);
  assert.equal(added.length, 1);
  const definition = added[0];
  assert.equal(definition.name, COMPACTION_TOOL_NAME);
  assert.equal(definition.name, 'sowa_compact');
  assert.deepEqual(definition.options, { codemode: false });
  assert.equal(definition.input.type, 'object');
  assert.deepEqual(definition.input.required, ['gate']);
  assert.deepEqual(definition.input.properties.gate.enum, ['plan_ready', 'slice_pass']);
  assert.equal(definition.input.properties.plan_path.type, 'string');
  assert.equal(definition.input.additionalProperties, false);
  assert.equal('inputSchema' in definition, false);
  assert.equal(warnings.length, 0);
});

test('sowa_compact returns structured Tool.Result content', async (t) => {
  const h = await createHarness(t, { planPath: PLAN_PATH });
  const tool = h.tools.get(COMPACTION_TOOL_NAME);
  const result = await tool.execute(
    { gate: 'plan_ready', plan_path: PLAN_PATH },
    { sessionID: 'session-1' },
  );
  assert.equal(typeof result, 'object');
  assert.notEqual(result, null);
  assert.equal(Array.isArray(result), false);
  assert.equal(typeof result.content, 'string');
  assert.match(result.content, /manual/i);
  assert.equal('output' in result, false);
});

test('registerCompactionTool warns and returns unregistered without ctx.tool.transform', async () => {
  const { logger, warnings } = makeLogger();
  const result = await registerCompactionTool({}, { logger });
  assert.equal(result.registered, false);
  assert.ok(warnings.some((line) => line.includes('tool.transform')));
});

test('setup without ctx.tool.transform still registers agents and hooks and returns cleanup', async (t) => {
  const h = await createHarness(t, { noTool: true, noEvent: true });
  assert.equal(h.registeredAgents.length, 6);
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.equal(typeof h.cleanup, 'function');
});

test('setup silently ignores V1-shaped contexts', async () => {
  assert.equal(await setup({}), undefined);
  assert.equal(await setup({ skill: {} }), undefined);
});

test('setup registers sowa_compact alongside slice tools and all hooks', async (t) => {
  const h = await createHarness(t, {});
  assert.equal(h.registeredAgents.length, 6);
  assert.ok(h.tools.has('sowa_slice_start'));
  assert.ok(h.tools.has('sowa_compact'));
  assert.equal(typeof h.cleanup, 'function');
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup isolates sowa_compact registration failure and still starts events and hooks', async (t) => {
  const { logger, errors } = makeLogger();
  const hooks = new Map();
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: () => {} });
      },
    },
    tool: {
      transform: async () => {
        throw new Error('tool registration rejected');
      },
    },
    session: {
      hook: async (name, fn) => hooks.set(name, fn),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
  };
  const cleanup = await setup(ctx, { logger, useChildCache: false });
  t.after(() => {
    if (typeof cleanup === 'function') cleanup();
  });
  assert.equal(typeof cleanup, 'function');
  assert.ok(errors.some((line) => /compaction tool registration failed/i.test(line)));
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('buildCompactionDirective returns mode and gate specific directives', () => {
  const manual = buildCompactionDirective({
    mode: 'manual',
    gate: 'plan_ready',
    autoStart: false,
  });
  assert.match(manual, /manual/i);
  assert.match(manual, /compact/i);
  assert.match(manual, /owner/i);
  assert.match(manual, /wait/i);

  const off = buildCompactionDirective({ mode: 'off', gate: 'plan_ready', autoStart: false });
  assert.match(off, /off/i);
  assert.match(off, /without/i);
  assert.match(off, /wait|owner/i);

  const autoSlice = buildCompactionDirective({
    mode: 'auto',
    gate: 'slice_pass',
    autoStart: false,
  });
  assert.match(autoSlice, /auto/i);
  assert.match(autoSlice, /slice/i);
  assert.match(autoSlice, /automatically/i);
  assert.match(autoSlice, /owner|wait/i);

  const autoPlan = buildCompactionDirective({
    mode: 'auto',
    gate: 'plan_ready',
    autoStart: false,
  });
  assert.match(autoPlan, /auto/i);
  assert.match(autoPlan, /automatically|scheduled/i);
  assert.match(autoPlan, /owner/i);
  assert.match(autoPlan, /no execution/i);

  const autoExec = buildCompactionDirective({
    mode: 'auto',
    gate: 'plan_ready',
    autoStart: true,
  });
  assert.match(autoExec, /auto/i);
  assert.match(autoExec, /execution/i);
  assert.match(autoExec, /automatically/i);
  assert.match(autoExec, /stop-gate|report|this turn/i);
});

test('sowa_compact returns manual directive and records no pending state', async (t) => {
  const h = await createHarness(t, { planPath: PLAN_PATH });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
  assert.match(directive, /owner/i);
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);
});

test('sowa_compact returns off directive without pending state', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'off' } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /off/i);
  assert.match(directive, /wait|owner/i);
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);
});

test('sowa_compact auto plan_ready with auto_start false returns scheduled compaction directive', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: false } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /auto/i);
  assert.match(directive, /automatically|scheduled/i);
  assert.match(directive, /owner/i);
  assert.match(directive, /no execution/i);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);
});

test('sowa_compact auto plan_ready with auto_start true returns automatic execution directive', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /auto/i);
  assert.match(directive, /execution/i);
  assert.match(directive, /automatically/i);
  assert.match(directive, /stop-gate|report|this turn/i);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);
});

test('sowa_compact auto slice_pass records pending and returns non-execution directive', async (t) => {
  const h = await createHarness(t, { config: { compaction: { mode: 'auto' } } });
  const directive = await h.execute({ gate: 'slice_pass' });
  assert.match(directive, /auto/i);
  assert.match(directive, /automatically|after this turn/i);
  assert.match(directive, /owner|wait/i);
  assert.match(directive, /no .*slice|no automatic execution/i);
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 1);
  assert.deepEqual(h.compactCalls[0], { sessionID: 'session-1' });
});

test('sowa_compact rejects child sessions with directive and no pending state', async (t) => {
  const h = await createHarness(t, {
    sessionID: 'child-1',
    parentID: 'parent-1',
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute(
    { gate: 'plan_ready', plan_path: PLAN_PATH },
    { sessionID: 'child-1' },
  );
  assert.match(directive, /top-level/i);
  assert.match(directive, /child|subagent/i);
  h.emit(makeEvent('session.execution.succeeded', 'child-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);
});

test('sowa_compact manual and off modes reject invalid plan_path for plan_ready', async (t) => {
  const variants = [
    { label: 'manual', options: { planPath: PLAN_PATH } },
    { label: 'off', options: { config: { compaction: { mode: 'off' } }, planPath: PLAN_PATH } },
  ];

  for (const variant of variants) {
    const h = await createHarness(t, variant.options);
    await assert.rejects(
      () => h.execute({ gate: 'plan_ready', plan_path: 'docs/superpowers/plans/missing.md' }),
      /plan path|plan_path|does not exist/i,
      variant.label,
    );
    await assert.rejects(
      () => h.execute({ gate: 'plan_ready', plan_path: '../outside.md' }),
      /\.\.|relative|plan path/i,
      variant.label,
    );
  }
});

test('sowa_compact rejects invalid gate and missing plan_path', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' } },
    planPath: PLAN_PATH,
  });
  await assert.rejects(() => h.execute({ gate: 'bogus', plan_path: PLAN_PATH }), /gate/i);
  await assert.rejects(() => h.execute({ gate: 'plan_ready' }), /plan_path/i);
  await assert.rejects(() => h.execute({ gate: 'plan_ready', plan_path: '   ' }), /plan_path/i);
  await assert.rejects(() => h.execute(null), /input/i);
});

test('sowa_compact auto plan_ready rejects invalid, nonexistent, and escaping plan paths without pending', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });

  await assert.rejects(
    () => h.execute({ gate: 'plan_ready', plan_path: 'docs/superpowers/plans/missing.md' }),
    /plan path|plan_path|does not exist/i,
  );
  await assert.rejects(
    () => h.execute({ gate: 'plan_ready', plan_path: '../outside.md' }),
    /\.\.|relative|plan path/i,
  );
  await assert.rejects(
    () =>
      h.execute({
        gate: 'plan_ready',
        plan_path: path.join(h.repo, 'docs', 'superpowers', 'plans', 'demo.md'),
      }),
    /absolute|relative/i,
  );
  await assert.rejects(
    () => h.execute({ gate: 'plan_ready', plan_path: 'docs/superpowers/plans' }),
    /regular file|file/i,
  );

  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
});

test('sowa_compact falls back to manual directive with warning when event subscription is unavailable', async (t) => {
  const h = await createHarness(t, {
    noEvent: true,
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
  assert.ok(h.warnings.some((line) => line.includes('event.subscribe')));
  assert.ok(h.warnings.some((line) => /unavailable/i.test(line) && /manual/i.test(line)));
});

test('sowa_compact falls back to manual directive with warning when compact capability is missing', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  h.ctx.session.compact = undefined;
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
  assert.ok(h.warnings.some((line) => /unavailable/i.test(line) && /manual/i.test(line)));
});

test('sowa_compact reads policy from nearest .sowa ancestor in a non-git repository', async (t) => {
  const repo = makeTempDir(t, 'sowa-compaction-nongit-');
  const subdir = path.join(repo, 'packages', 'app');
  fs.mkdirSync(subdir, { recursive: true });
  writeConfig(repo, { compaction: { mode: 'auto' }, execution: { auto_start: true } });
  writeRepoFile(repo, PLAN_PATH, '# plan\n');
  const h = await createHarness(t, { repo, sessionDirectory: subdir });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /auto/i);
  assert.match(directive, /execution/i);
});

test('sowa_compact returns manual directive in a git repository without config', async (t) => {
  const repo = makeTempDir(t, 'sowa-compaction-git-');
  fs.mkdirSync(path.join(repo, '.git'));
  writeRepoFile(repo, PLAN_PATH, '# plan\n');
  const h = await createHarness(t, { repo });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
});

test('sowa_compact warns and falls back to manual directive on invalid config', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'invalid' } },
    planPath: PLAN_PATH,
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
  assert.ok(
    h.warnings.some((line) => line.startsWith('[sowa]') && /falling back to manual/i.test(line)),
  );
});

test('sowa_compact fails closed to manual directive with warning when session lookup fails', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
    getSession: async () => ({ id: 'session-1' }),
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
  assert.ok(h.warnings.some((line) => /failed to resolve session directory/i.test(line)));
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
});

test('setup registers a separate prompt hook that cancels pending state for its session', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  assert.ok(h.hooks.has('prompt'));
  assert.equal(h.hooks.get('prompt').length, 1);
  assert.notEqual(h.hooks.get('prompt')[0], h.hooks.get('context')[0]);

  await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  const promptHook = h.hooks.get('prompt')[0];
  await promptHook({ sessionID: 'session-1' });
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);

  await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  await promptHook({ session: { id: 'other-session' } });
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 1);
});

test('prompt hook cancels pending using nested session fallback', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  await h.hooks.get('prompt')[0]({ session: { id: 'session-1' } });
  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 0);
});

test('setup subscribes to compaction events with filtered types and an AbortSignal', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' } },
    planPath: PLAN_PATH,
  });
  assert.ok(h.subscribeArgs);
  assert.deepEqual(h.subscribeArgs.types, [...COMPACTION_EVENT_TYPES]);
  assert.ok(h.subscribeArgs.signal instanceof AbortSignal);
  assert.equal(h.subscribeArgs.signal.aborted, false);
});

test('auto flow correlates compaction events and injects one execution prompt after plan_ready compaction', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
    requestId: 'req-42',
  });
  const directive = await h.execute({ gate: 'plan_ready', plan_path: `./${PLAN_PATH}` });
  assert.match(directive, /automatically/i);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.promptCalls.length, 0);

  h.emit(makeEvent('session.execution.succeeded', 'session-1', h.repo));
  await flush();
  assert.equal(h.compactCalls.length, 1);
  assert.deepEqual(h.compactCalls[0], { sessionID: 'session-1' });

  h.emit(compactionStarted('session-1', 'req-42', h.repo));
  await flush();
  h.emit(makeEvent('session.compaction.ended', 'session-1', h.repo));
  await flush();
  assert.equal(h.promptCalls.length, 1);
  assert.deepEqual(h.promptCalls[0], {
    sessionID: 'session-1',
    text: buildAutoExecutePrompt(PLAN_PATH),
    metadata: {
      source: AUTO_EXECUTE_METADATA_SOURCE,
      gate: 'plan_ready',
      plan_path: PLAN_PATH,
    },
    delivery: 'steer',
    resume: true,
  });

  h.emit(makeEvent('session.compaction.ended', 'session-1', h.repo));
  await flush();
  assert.equal(h.promptCalls.length, 1);
});

test('setup cleanup aborts subscription, stops loop, and disposes pending state', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
  });
  await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  const { signal } = h;
  assert.equal(signal.aborted, false);
  h.cleanup();
  assert.equal(signal.aborted, true);
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
});

test('startCompactionEvents stop aborts signal, stops loop, and clears pending state', async (t) => {
  const repo = makeTempDir(t, 'sowa-compaction-events-');
  writeConfig(repo, { compaction: { mode: 'auto' }, execution: { auto_start: true } });
  writeRepoFile(repo, PLAN_PATH, '# plan\n');
  const { logger, warnings } = makeLogger();
  let toolDef = null;
  let capturedSignal = null;
  let stream = null;
  const ctx = {
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: repo } }),
      compact: async () => ({ id: 'req-1' }),
      prompt: async () => ({}),
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => { toolDef = def; } });
      },
    },
    event: {
      subscribe: (opts) => {
        capturedSignal = opts.signal;
        stream = createEventStream(opts.signal);
        return stream;
      },
    },
  };
  const controller = createCompactionController({ ctx, logger });
  const registration = await registerCompactionTool(ctx, {
    logger,
    controller,
    useChildCache: false,
  });
  assert.equal(registration.registered, true);
  const handle = startCompactionEvents(ctx, { controller, logger });
  assert.equal(handle.active(), true);

  const directive = await toolDef.execute(
    { gate: 'plan_ready', plan_path: PLAN_PATH },
    { sessionID: 'session-1' },
  );
  assert.equal(typeof directive.content, 'string');
  assert.match(directive.content, /auto/i);
  assert.notEqual(controller.inspect('session-1'), null);

  handle.stop();
  assert.equal(handle.active(), false);
  assert.equal(capturedSignal.aborted, true);
  assert.equal(controller.inspect('session-1'), null);
  assert.equal(controller.size(), 0);
  assert.equal(controller.canAutomate(), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^\[sowa\]/);
  assert.match(warnings[0], /cleared 1 pending/i);
  stream.end();
});

test('subscription start failure warns, marks automation unavailable, and tool falls back to manual', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
    subscribe: () => {
      throw new Error('subscribe exploded');
    },
  });
  assert.ok(h.warnings.some((line) => /subscription failed/i.test(line)));
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
});

test('async subscription rejection warns and disables automation', async (t) => {
  const h = await createHarness(t, {
    config: { compaction: { mode: 'auto' }, execution: { auto_start: true } },
    planPath: PLAN_PATH,
    subscribe: async () => {
      throw new Error('async subscribe exploded');
    },
  });
  await flush();
  assert.ok(h.warnings.some((line) => /subscription failed/i.test(line)));
  const directive = await h.execute({ gate: 'plan_ready', plan_path: PLAN_PATH });
  assert.match(directive, /manual/i);
});

test('event subscription failure clears pending state on the controller', async (t) => {
  const repo = makeTempDir(t, 'sowa-compaction-events-fail-');
  writeConfig(repo, { compaction: { mode: 'auto' }, execution: { auto_start: true } });
  writeRepoFile(repo, PLAN_PATH, '# plan\n');
  const { logger, warnings } = makeLogger();
  let toolDef = null;
  let stream = null;
  const ctx = {
    session: {
      get: async ({ sessionID }) => ({ id: sessionID, location: { directory: repo } }),
      compact: async () => ({ id: 'req-1' }),
      prompt: async () => ({}),
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => { toolDef = def; } });
      },
    },
    event: {
      subscribe: (opts) => {
        stream = createEventStream(opts.signal);
        return stream;
      },
    },
  };
  const controller = createCompactionController({ ctx, logger });
  await registerCompactionTool(ctx, { logger, controller, useChildCache: false });
  const handle = startCompactionEvents(ctx, { controller, logger });
  assert.equal(handle.active(), true);

  const directive = await toolDef.execute(
    { gate: 'plan_ready', plan_path: PLAN_PATH },
    { sessionID: 'session-1' },
  );
  assert.equal(typeof directive.content, 'string');
  assert.match(directive.content, /auto/i);
  assert.notEqual(controller.inspect('session-1'), null);

  stream.fail(new Error('stream exploded'));
  await flush();
  assert.equal(handle.active(), false);
  assert.equal(controller.inspect('session-1'), null);
  assert.equal(controller.size(), 0);
  assert.equal(controller.canAutomate(), false);
  assert.ok(warnings.some((line) => /subscription failed/i.test(line)));
});
