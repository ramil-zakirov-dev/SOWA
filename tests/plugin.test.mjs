import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  BOOTSTRAP_MARKER,
  SESSION_HOOK_NAMES,
  createBootstrapHook,
  createSessionController,
  createSliceGuard,
  isChildSession,
  loadAgents,
  loadWorkflowBootstrap,
  parseAgentMarkdown,
  registerAgents,
  registerSliceTools,
  resolveCliInvocation,
  setup,
} from '../index.js';

test('default export matches OpenCode V2 plugin shape', () => {
  assert.equal(plugin.id, 'sowa');
  assert.equal(typeof plugin.setup, 'function');
});

test('loads all 7 canonical subagents without hardcoded model', () => {
  const agents = loadAgents();
  const ids = agents.map((a) => a.id);
  assert.deepEqual(ids, [
    'pipeline-auditor',
    'plan-executor',
    'slice-verifier',
    'spec-reviewer',
    'stage-framer',
    'stage-framing-reviewer',
    'task-verifier',
  ]);
  for (const agent of agents) {
    assert.equal(agent.mode, 'subagent');
    assert.ok(agent.description.length > 10);
    assert.ok(agent.prompt.length > 100);
    assert.ok(Array.isArray(agent.permissions) && agent.permissions.length > 0);
    assert.equal('model' in agent, false);
  }
});

test('parseAgentMarkdown parses CRLF frontmatter and permissions', () => {
  const raw = [
    '---',
    'description: "Test agent"',
    'mode: subagent',
    'permissions:',
    '  - action: "*"',
    '    resource: "*"',
    '    effect: deny',
    '  - action: read',
    '    resource: "*.md"',
    '    effect: allow',
    '---',
    '',
    'Hello prompt.',
  ].join('\r\n');

  const agent = parseAgentMarkdown(raw, 'sample');
  assert.equal(agent.id, 'sample');
  assert.equal(agent.description, 'Test agent');
  assert.equal(agent.mode, 'subagent');
  assert.equal(agent.prompt, 'Hello prompt.');
  assert.deepEqual(agent.permissions, [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*.md', effect: 'allow' },
  ]);
});

test('parseAgentMarkdown throws on missing frontmatter', () => {
  assert.throws(() => parseAgentMarkdown('no frontmatter', 'bad'), /frontmatter/i);
});

test('setup silently ignores V1-shaped contexts without session.hook', async () => {
  await assert.doesNotReject(() => setup({}));
  await assert.doesNotReject(() => setup({ skill: {} }));
});

test('registerAgents isolates rejected agent additions', async () => {
  const added = [];
  const errors = [];
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({
          add: (agent) => {
            if (agent.id === 'bad') throw new Error('rejected');
            added.push(agent.id);
          },
        });
      },
    },
  };

  await registerAgents(
    ctx,
    [{ id: 'good-1' }, { id: 'bad' }, { id: 'good-2' }],
    { logger: { error: (...args) => errors.push(args), warn: () => {} } },
  );

  assert.deepEqual(added, ['good-1', 'good-2']);
  assert.equal(errors.length, 1);
});

test('setup registers agents, all bootstrap session hooks, and the prompt hook', async () => {
  const registeredAgents = [];
  const hooks = new Map();
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => registeredAgents.push(agent.id) });
      },
    },
    session: {
      hook: async (name, fn) => hooks.set(name, fn),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
  };

  await setup(ctx, { logger: { error: () => {}, warn: () => {} }, useChildCache: false });

  assert.equal(registeredAgents.length, 7);
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('bootstrap hook injects once per top-level session and is idempotent', async () => {
  const bootstrap = loadWorkflowBootstrap();
  assert.ok(bootstrap && bootstrap.startsWith(BOOTSTRAP_MARKER));

  const hook = createBootstrapHook({
    ctx: { session: { get: async ({ sessionID }) => ({ id: sessionID }) } },
    getBootstrap: () => bootstrap,
    useChildCache: false,
  });

  const event = {
    sessionID: 'top-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Build feature X' }] }],
  };

  await hook(event);
  await hook(event);

  assert.equal(event.messages[0].content.length, 2);
  assert.equal(event.messages[0].content[0].text, bootstrap);
  assert.equal(event.messages[0].content[1].text, 'Build feature X');
});

test('bootstrap hook skips child/subagent sessions', async () => {
  const hook = createBootstrapHook({
    ctx: {
      session: {
        get: async ({ sessionID }) => ({ id: sessionID, parentID: 'parent-1' }),
      },
    },
    getBootstrap: () => `${BOOTSTRAP_MARKER}\nrules`,
    useChildCache: false,
  });

  const event = {
    sessionID: 'child-1',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Execute task 1' }] }],
  };

  await hook(event);
  assert.equal(event.messages[0].content.length, 1);
  assert.equal(event.messages[0].content[0].text, 'Execute task 1');
});

test('bootstrap hook appends user message during compaction when only checkpoint exists', async () => {
  const hook = createBootstrapHook({
    ctx: { session: { get: async ({ sessionID }) => ({ id: sessionID }) } },
    getBootstrap: () => `${BOOTSTRAP_MARKER}\nrules`,
    useChildCache: false,
  });

  const event = {
    sessionID: 'compact-1',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: 'checkpoint' }] }],
  };

  await hook(event);
  assert.equal(event.messages.length, 2);
  assert.equal(event.messages[1].role, 'user');
  assert.equal(event.messages[1].content[0].text, `${BOOTSTRAP_MARKER}\nrules`);
});

test('isChildSession fails open on lookup errors', async () => {
  const originalError = console.error;
  console.error = () => {};
  try {
    const result = await isChildSession(
      async () => {
        throw new Error('network error');
      },
      's-err',
      { useCache: false },
    );
    assert.equal(result, false);
  } finally {
    console.error = originalError;
  }
});

test('resolveCliInvocation points at the absolute slice CLI script', () => {
  const invocation = resolveCliInvocation();
  assert.match(invocation, /^node ".+scripts[\\/]slice\.mjs"$/);
});

test('loaded default agents and workflow contain no unresolved CLI placeholders', () => {
  for (const agent of loadAgents()) {
    assert.equal(agent.prompt.includes('{{SOWA_CLI}}'), false);
  }
  const bootstrap = loadWorkflowBootstrap();
  assert.ok(bootstrap);
  assert.equal(bootstrap.includes('{{SOWA_CLI}}'), false);
});

test('createSessionController requires V2 session get and move capabilities', async () => {
  const controller = createSessionController({ session: {} });
  await assert.rejects(controller.getDirectory('s-1'), /session\.get/i);
  await assert.rejects(controller.move('s-1', '/tmp'), /session\.move/i);
});

test('setup without ctx.tool.transform warns and still registers agents and hooks', async () => {
  const registeredAgents = [];
  const warnings = [];
  const hooks = [];
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => registeredAgents.push(agent.id) });
      },
    },
    session: {
      hook: async (name) => hooks.push(name),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
  };

  await setup(ctx, {
    logger: { error: () => {}, warn: (...args) => warnings.push(args) },
    useChildCache: false,
  });

  assert.equal(registeredAgents.length, 7);
  assert.deepEqual(hooks, [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(warnings.some((args) => String(args[0]).includes('tool.transform')));
});

test('setup registers slice tools alongside agents and hooks', async () => {
  const registeredAgents = [];
  const registeredTools = [];
  const hooks = new Map();
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => registeredAgents.push(agent.id) });
      },
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (def) => registeredTools.push(def.name) });
      },
    },
    session: {
      hook: async (name, fn) => hooks.set(name, fn),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
  };

  await setup(ctx, {
    logger: { error: () => {}, warn: () => {} },
    useChildCache: false,
  });

  assert.equal(registeredAgents.length, 7);
  assert.deepEqual(registeredTools, [
    'sowa_plan_accept',
    'sowa_slice_start',
    'sowa_slice_resume',
    'sowa_slice_close',
    'sowa_slice_abort',
    'sowa_slice_discard',
    'sowa_slice_recover',
    'sowa_slice_status',
    'sowa_compact',
  ]);
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup isolates slice tool registration failures', async () => {
  const registeredAgents = [];
  const hooks = [];
  const errors = [];
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => registeredAgents.push(agent.id) });
      },
    },
    tool: {
      transform: async () => {
        throw new Error('tool registration rejected');
      },
    },
    session: {
      hook: async (name) => hooks.push(name),
      get: async ({ sessionID }) => ({ id: sessionID }),
    },
  };

  await assert.doesNotReject(() =>
    setup(ctx, {
      logger: { error: (...args) => errors.push(args), warn: () => {} },
      useChildCache: false,
    }),
  );

  assert.equal(registeredAgents.length, 7);
  assert.deepEqual(hooks, [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(errors.some((args) => String(args[0]).includes('slice tool registration failed')));
});

test('createSliceGuard returns without session lookup when no slice is bound', async () => {
  let lookedUp = false;
  const guard = createSliceGuard({
    ctx: {
      session: {
        get: async () => {
          lookedUp = true;
          return { id: 's-1', directory: '/tmp' };
        },
        move: async () => {},
      },
    },
    logger: { error: () => {}, warn: () => {} },
    deps: {
      mainRoot: '/tmp/sowa-guard-repo',
      isSessionBound: async () => false,
    },
  });
  await guard({ sessionID: 's-1' });
  assert.equal(lookedUp, false);
});

test('registerSliceTools returns empty without ctx.tool.transform and does not break setup', async () => {
  const warns = [];
  const result = await registerSliceTools(
    {},
    { logger: { error: () => {}, warn: (...args) => warns.push(args) } },
  );
  assert.deepEqual(result.registered, []);
  assert.ok(warns.length > 0);
});
