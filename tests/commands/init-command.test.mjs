import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SESSION_HOOK_NAMES,
  SOWA_INIT_COMMAND_NAME,
  SOWA_INIT_PROMPT,
  SOWA_INIT_SKILL_ID,
  registerInitCommand,
  setup,
} from '../../index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const README_PATH = path.join(REPO_ROOT, 'README.md');

const makeLogger = () => {
  const warnings = [];
  const errors = [];
  const errorArgs = [];
  const logger = {
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    error: (...args) => {
      errors.push(args.map(String).join(' '));
      errorArgs.push(args);
    },
  };
  return { warnings, errors, errorArgs, logger };
};

const createCommandContext = (options = {}) => {
  const definitions = [];
  const promptCalls = [];
  let transformCalls = 0;
  const ctx = {};

  if (!options.omitCommand) {
    ctx.command = {
      transform: async (fn) => {
        transformCalls += 1;
        if (options.commandTransform) {
          return options.commandTransform(fn, definitions);
        }
        const draft = 'draft' in options
          ? options.draft
          : { add: (definition) => definitions.push(definition) };
        fn(draft);
        return options.transformResult;
      },
    };
  }

  if ('session' in options) {
    ctx.session = options.session;
  } else if (!options.omitPrompt) {
    ctx.session = {
      prompt: async (args) => {
        promptCalls.push(args);
        if (options.prompt) return options.prompt(args);
        return {};
      },
    };
  }

  return { ctx, definitions, promptCalls, transformCalls: () => transformCalls };
};

const setupCommand = async () => {
  const { logger, warnings, errors, errorArgs } = makeLogger();
  const h = createCommandContext();
  const registration = await registerInitCommand(h.ctx, { logger });
  assert.equal(registration.registered, true);
  assert.equal(h.definitions.length, 1);
  return { ...h, registration, logger, warnings, errors, errorArgs };
};

test('init command constants expose the canonical name, skill id, and fixed prompt', () => {
  assert.equal(SOWA_INIT_COMMAND_NAME, 'sowa-init');
  assert.equal(SOWA_INIT_SKILL_ID, 'sowa-config');
  assert.equal(
    SOWA_INIT_PROMPT,
    'Help configure SOWA in this project by following the sowa-config skill workflow.',
  );
});

test('registerInitCommand registers one sowa-init definition with function disposal', async () => {
  const { logger, warnings, errors } = makeLogger();
  let disposed = 0;
  const h = createCommandContext({
    commandTransform: (fn, definitions) => {
      fn({ add: (definition) => definitions.push(definition) });
      return () => {
        disposed += 1;
      };
    },
  });

  const result = await registerInitCommand(h.ctx, { logger });

  assert.equal(result.registered, true);
  assert.equal(h.transformCalls(), 1);
  assert.equal(h.definitions.length, 1);
  const definition = h.definitions[0];
  assert.equal(definition.name, 'sowa-init');
  assert.equal(typeof definition.description, 'string');
  assert.ok(definition.description.trim().length > 0);
  assert.match(definition.description, /sowa-config/);
  assert.equal(typeof definition.execute, 'function');
  assert.equal(typeof result.dispose, 'function');
  result.dispose();
  assert.equal(disposed, 1);
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, []);
});

test('registerInitCommand normalizes disposal from an object transform result', async () => {
  const { logger, warnings, errors } = makeLogger();
  let disposed = 0;
  const h = createCommandContext({
    commandTransform: (fn, definitions) => {
      fn({ add: (definition) => definitions.push(definition) });
      return {
        dispose: () => {
          disposed += 1;
        },
      };
    },
  });

  const result = await registerInitCommand(h.ctx, { logger });

  assert.equal(result.registered, true);
  assert.equal(typeof result.dispose, 'function');
  result.dispose();
  assert.equal(disposed, 1);
  assert.deepEqual(warnings, []);
  assert.deepEqual(errors, []);
});

test('registerInitCommand warns and skips when ctx.command.transform is unavailable', async () => {
  for (const ctx of [{}, { command: {} }, { command: { transform: 'nope' } }]) {
    const { logger, warnings } = makeLogger();
    const result = await registerInitCommand(ctx, { logger });
    assert.deepEqual(result, { registered: false });
    assert.deepEqual(warnings, [
      '[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration',
    ]);
  }
});

test('registerInitCommand warns and skips when ctx.session.prompt is unavailable without calling transform', async () => {
  const variants = [
    { omitPrompt: true },
    { session: undefined },
    { session: {} },
    { session: { prompt: 'nope' } },
  ];

  for (const options of variants) {
    const { logger, warnings } = makeLogger();
    const h = createCommandContext(options);
    const result = await registerInitCommand(h.ctx, { logger });
    assert.deepEqual(result, { registered: false });
    assert.deepEqual(warnings, [
      '[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration',
    ]);
    assert.equal(h.transformCalls(), 0);
  }
});

test('registerInitCommand warns and skips when draft.add is unsupported', async () => {
  for (const draft of [null, {}, { add: 'nope' }]) {
    const { logger, warnings, errors } = makeLogger();
    const h = createCommandContext({ draft });
    const result = await registerInitCommand(h.ctx, { logger });
    assert.deepEqual(result, { registered: false });
    assert.deepEqual(warnings, [
      '[sowa] command draft API unsupported; skipped "sowa-init"',
    ]);
    assert.deepEqual(errors, []);
  }
});

test('registerInitCommand logs host add rejection and leaves registered false', async () => {
  const { logger, warnings, errors, errorArgs } = makeLogger();
  const rejection = new Error('command rejected');
  const h = createCommandContext({
    draft: {
      add: () => {
        throw rejection;
      },
    },
  });

  const result = await registerInitCommand(h.ctx, { logger });

  assert.deepEqual(result, { registered: false });
  assert.deepEqual(warnings, []);
  assert.equal(errors.length, 1);
  assert.equal(errorArgs.length, 1);
  assert.equal(
    errorArgs[0][0],
    '[sowa] command "sowa-init" rejected by host, skipping:',
  );
  assert.equal(errorArgs[0][1], rejection);
});

test('registerInitCommand propagates transform rejection unchanged', async () => {
  const { logger } = makeLogger();
  const failure = new Error('transform rejected');
  const h = createCommandContext({
    commandTransform: async () => {
      throw failure;
    },
  });

  await assert.rejects(
    () => registerInitCommand(h.ctx, { logger }),
    (err) => err === failure,
  );
});

test('sowa-init execute submits fixed argument-less prompt with merged skills and delivery', async () => {
  const { ctx, definitions, promptCalls } = await setupCommand();
  const execute = definitions[0].execute;

  const result = await execute({
    sessionID: 'session-1',
    delivery: 'queue',
    prompt: {
      text: 'enable sandbox',
      files: [{ id: 'file-1' }],
      agents: [{ id: 'agent-1' }],
      skills: [{ id: 'other' }],
    },
  });

  assert.equal(result, undefined);
  assert.equal(promptCalls.length, 1);
  assert.deepEqual(promptCalls[0], {
    text: SOWA_INIT_PROMPT,
    files: [{ id: 'file-1' }],
    agents: [{ id: 'agent-1' }],
    skills: [{ id: 'other' }, { id: 'sowa-config' }],
    sessionID: 'session-1',
    delivery: 'queue',
  });
  assert.equal(promptCalls[0].text.includes('enable sandbox'), false);
  assert.equal('get' in ctx.session, false);
});

test('sowa-init execute omits delivery when input.delivery is undefined', async () => {
  const { definitions, promptCalls } = await setupCommand();

  await definitions[0].execute({
    sessionID: 'session-1',
    prompt: {
      files: [{ id: 'file-1' }],
      agents: [{ id: 'agent-1' }],
      skills: [],
    },
  });

  assert.equal(promptCalls.length, 1);
  assert.equal('delivery' in promptCalls[0], false);
  assert.deepEqual(promptCalls[0], {
    files: [{ id: 'file-1' }],
    agents: [{ id: 'agent-1' }],
    skills: [{ id: 'sowa-config' }],
    sessionID: 'session-1',
    text: SOWA_INIT_PROMPT,
  });
});

test('sowa-init execute replaces missing or non-array prompt.skills with one sowa-config attachment', async () => {
  const cases = [
    { label: 'missing prompt', input: { sessionID: 'session-1' } },
    {
      label: 'missing skills',
      input: { sessionID: 'session-1', prompt: {} },
    },
    {
      label: 'null skills',
      input: { sessionID: 'session-1', prompt: { skills: null } },
    },
    {
      label: 'string skills',
      input: { sessionID: 'session-1', prompt: { skills: 'other' } },
    },
    {
      label: 'object skills',
      input: { sessionID: 'session-1', prompt: { skills: { id: 'other' } } },
    },
  ];

  for (const { label, input } of cases) {
    const { definitions, promptCalls } = await setupCommand();
    await definitions[0].execute(input);
    assert.equal(promptCalls.length, 1, label);
    assert.deepEqual(promptCalls[0].skills, [{ id: 'sowa-config' }], label);
  }
});

test('sowa-init execute preserves malformed skill entries and existing mention without mutation or duplication', async () => {
  const { definitions, promptCalls } = await setupCommand();
  const mention = { start: 0, end: 12, text: '@sowa-config' };
  const matchingEntry = { id: 'sowa-config', mention };
  const originalSkills = [null, 'raw', matchingEntry, 3];
  const originalSnapshot = [...originalSkills];

  await definitions[0].execute({
    sessionID: 'session-1',
    prompt: { skills: originalSkills },
  });

  assert.equal(promptCalls.length, 1);
  assert.deepEqual(promptCalls[0].skills, [
    null,
    'raw',
    { id: 'sowa-config', mention: { start: 0, end: 12, text: '@sowa-config' } },
    3,
  ]);
  assert.notEqual(promptCalls[0].skills, originalSkills);
  assert.equal(promptCalls[0].skills[2], matchingEntry);
  assert.deepEqual(originalSkills, originalSnapshot);
  assert.equal(originalSkills[2], matchingEntry);
  assert.equal(originalSkills.length, 4);
  assert.deepEqual(Object.keys(matchingEntry), ['id', 'mention']);
  assert.equal(matchingEntry.mention, mention);
});

test('sowa-init execute appends sowa-config after malformed entries without mutating the original array', async () => {
  const { definitions, promptCalls } = await setupCommand();
  const originalSkills = [null, 'raw', 3, { id: 'other' }];
  const originalSnapshot = [...originalSkills];

  await definitions[0].execute({
    sessionID: 'session-1',
    prompt: { skills: originalSkills },
  });

  assert.equal(promptCalls.length, 1);
  assert.deepEqual(promptCalls[0].skills, [
    null,
    'raw',
    3,
    { id: 'other' },
    { id: 'sowa-config' },
  ]);
  assert.notEqual(promptCalls[0].skills, originalSkills);
  assert.deepEqual(originalSkills, originalSnapshot);
});

test('sowa-init execute does not append a duplicate when sowa-config is already attached', async () => {
  const { definitions, promptCalls } = await setupCommand();

  await definitions[0].execute({
    sessionID: 'session-1',
    prompt: { skills: [{ id: 'sowa-config' }] },
  });

  assert.equal(promptCalls.length, 1);
  assert.deepEqual(promptCalls[0].skills, [{ id: 'sowa-config' }]);
});

test('sowa-init execute rejects missing or empty sessionID and non-object input', async () => {
  const { definitions, promptCalls } = await setupCommand();
  const execute = definitions[0].execute;
  const invalidInputs = [
    undefined,
    null,
    'session-1',
    [],
    {},
    { sessionID: '' },
    { sessionID: '   ' },
    { sessionID: 42 },
    { sessionID: null },
  ];

  for (const input of invalidInputs) {
    await assert.rejects(
      () => execute(input),
      (err) =>
        err instanceof Error && err.message === 'sowa-init requires a non-empty sessionID',
    );
  }
  assert.equal(promptCalls.length, 0);
});

test('sowa-init execute rejects when ctx.session.prompt is removed after registration', async () => {
  for (const replacement of [undefined, null, 'nope']) {
    const { ctx, definitions, promptCalls } = await setupCommand();
    ctx.session.prompt = replacement;

    await assert.rejects(
      () => definitions[0].execute({ sessionID: 'session-1', prompt: {} }),
      (err) => err instanceof Error && err.message === 'sowa-init requires ctx.session.prompt',
    );
    assert.equal(promptCalls.length, 0);
  }
});

test('sowa-init execute propagates ctx.session.prompt rejection unchanged', async () => {
  const { logger } = makeLogger();
  const failure = new Error('prompt rejected');
  let promptCalls = 0;
  const h = createCommandContext({
    session: {
      prompt: async () => {
        promptCalls += 1;
        throw failure;
      },
    },
  });
  const registration = await registerInitCommand(h.ctx, { logger });
  assert.equal(registration.registered, true);

  await assert.rejects(
    () => h.definitions[0].execute({ sessionID: 'session-1', prompt: {} }),
    (err) => err === failure,
  );
  assert.equal(promptCalls, 1);
});

const flush = async (ticks = 6) => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const createSetupContext = (options = {}) => {
  const agents = [];
  const tools = [];
  const skills = [];
  const commands = [];
  const hooks = new Map();
  const promptCalls = [];
  let commandTransformCalls = 0;
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => agents.push(agent.id) });
      },
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (definition) => tools.push(definition.name) });
      },
    },
    session: {
      hook: async (name, fn) => {
        if (!hooks.has(name)) hooks.set(name, []);
        hooks.get(name).push(fn);
      },
      get: async ({ sessionID }) => ({
        id: sessionID,
        location: { directory: path.resolve(os.tmpdir()) },
      }),
      prompt: async (args) => {
        promptCalls.push(args);
        return {};
      },
    },
  };

  if (options.omitPrompt) {
    delete ctx.session.prompt;
  }

  if (!options.noSkill) {
    const skillTransform =
      options.skillTransform ??
      (async (fn) => {
        fn({ add: (skill) => skills.push(skill) });
      });
    ctx.skill = {
      transform: async (fn) => skillTransform(fn),
    };
    if (options.skillList) {
      ctx.skill.list = options.skillList;
    }
  }

  if (!options.noCommand) {
    const commandTransform =
      options.commandTransform ??
      (async (fn) => {
        fn({ add: (definition) => commands.push(definition) });
      });
    ctx.command = {
      transform: async (fn) => {
        commandTransformCalls += 1;
        return commandTransform(fn);
      },
    };
  }

  return {
    ctx,
    agents,
    tools,
    skills,
    commands,
    hooks,
    promptCalls,
    commandTransformCalls: () => commandTransformCalls,
  };
};

const runSetup = async (
  t,
  { context = {}, setup: setupOptions = {}, autoCleanup = true } = {},
) => {
  const h = createSetupContext(context);
  const { logger, warnings, errors, errorArgs } = makeLogger();
  const cleanup = await setup(h.ctx, {
    logger,
    useChildCache: false,
    ...setupOptions,
  });
  if (autoCleanup) {
    t.after(() => {
      if (typeof cleanup === 'function') cleanup();
    });
  }
  return { ...h, cleanup, logger, warnings, errors, errorArgs };
};

test('setup registers sowa-init and execute submits the fixed prompt with sowa-config attached', async (t) => {
  const h = await runSetup(t);

  assert.equal(h.skills.length, 3);
  assert.deepEqual(h.skills.map((skill) => skill.id), [
    'sowa-config',
    'spec-review-triage',
    'stage-framing-capture',
  ]);
  assert.ok(h.skills.some((skill) => skill.id === SOWA_INIT_SKILL_ID));
  assert.equal(h.commands.length, 1);
  const definition = h.commands[0];
  assert.equal(definition.name, SOWA_INIT_COMMAND_NAME);
  assert.equal(typeof definition.execute, 'function');

  await definition.execute({
    sessionID: 'session-1',
    prompt: { text: 'enable sandbox' },
  });

  assert.equal(h.promptCalls.length, 1);
  assert.deepEqual(h.promptCalls[0], {
    sessionID: 'session-1',
    text: SOWA_INIT_PROMPT,
    skills: [{ id: SOWA_INIT_SKILL_ID }],
  });
  assert.equal(h.promptCalls[0].text.includes('enable sandbox'), false);
});

test('setup registers sowa-init when the host defers skill transform callbacks', async (t) => {
  const transforms = [];
  const state = [];
  const replay = () => {
    state.length = 0;
    for (const fn of transforms) {
      fn({ add: (skill) => state.push(skill) });
    }
  };
  const h = await runSetup(t, {
    context: {
      skillTransform: async (fn) => {
        transforms.push(fn);
        setImmediate(replay);
        return { dispose: () => {} };
      },
      skillList: async () => {
        replay();
        return { data: state.slice() };
      },
    },
  });

  assert.equal(h.commandTransformCalls(), 1);
  assert.equal(h.commands.length, 1);
  assert.equal(h.commands[0].name, SOWA_INIT_COMMAND_NAME);
  assert.equal(
    h.warnings.includes(
      '[sowa] sowa-config skill is unavailable; skipping sowa-init command registration',
    ),
    false,
  );
});

test('setup skips sowa-init with warning when ctx.skill API is unavailable', async (t) => {
  const h = await runSetup(t, { context: { noSkill: true } });

  assert.equal(h.commandTransformCalls(), 0);
  assert.deepEqual(h.commands, []);
  assert.ok(
    h.warnings.includes(
      '[sowa] sowa-config skill is unavailable; skipping sowa-init command registration',
    ),
  );
});

test('setup skips sowa-init with warning when the skills directory has no sowa-config skill', async (t) => {
  const skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-init-empty-skills-'));
  t.after(() =>
    fs.rmSync(skillsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );

  const h = await runSetup(t, { setup: { skillsDir } });

  assert.equal(h.skills.length, 0);
  assert.equal(h.commandTransformCalls(), 0);
  assert.deepEqual(h.commands, []);
  assert.ok(
    h.warnings.includes(
      '[sowa] sowa-config skill is unavailable; skipping sowa-init command registration',
    ),
  );
});

test('setup warns and skips sowa-init when skill registration fails while other registrations continue', async (t) => {
  const h = await runSetup(t, {
    context: {
      skillTransform: async () => {
        throw new Error('skill transform exploded');
      },
    },
  });

  assert.ok(h.errors.some((line) => line.includes('[sowa] skill registration failed:')));
  assert.ok(h.errors.some((line) => line.includes('skill transform exploded')));
  assert.ok(
    h.warnings.includes(
      '[sowa] sowa-config skill is unavailable; skipping sowa-init command registration',
    ),
  );
  assert.equal(h.commandTransformCalls(), 0);
  assert.equal(h.agents.length, 7);
  assert.ok(h.tools.includes('sowa_slice_start'));
  assert.ok(h.tools.includes('sowa_compact'));
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup warns and skips sowa-init when ctx.command.transform is unavailable while other registrations continue', async (t) => {
  const h = await runSetup(t, { context: { noCommand: true } });

  assert.equal(h.skills.length, 3);
  assert.ok(
    h.warnings.includes(
      '[sowa] ctx.command.transform is unavailable; skipping sowa-init command registration',
    ),
  );
  assert.equal(h.agents.length, 7);
  assert.ok(h.tools.includes('sowa_slice_start'));
  assert.ok(h.tools.includes('sowa_compact'));
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup warns and skips sowa-init when ctx.session.prompt is unavailable without calling command transform', async (t) => {
  const h = await runSetup(t, { context: { omitPrompt: true } });

  assert.equal(h.skills.length, 3);
  assert.equal(h.commandTransformCalls(), 0);
  assert.ok(
    h.warnings.includes(
      '[sowa] ctx.session.prompt is unavailable; skipping sowa-init command registration',
    ),
  );
  assert.equal(h.agents.length, 7);
  assert.ok(h.tools.includes('sowa_slice_start'));
  assert.ok(h.tools.includes('sowa_compact'));
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup isolates sowa-init command registration failure and continues tools and hooks', async (t) => {
  const h = await runSetup(t, {
    context: {
      commandTransform: async () => {
        throw new Error('command transform exploded');
      },
    },
  });

  assert.equal(h.commandTransformCalls(), 1);
  assert.ok(
    h.errors.some((line) =>
      line.includes('[sowa] sowa-init command registration failed:'),
    ),
  );
  assert.ok(h.errors.some((line) => line.includes('command transform exploded')));
  assert.equal(h.agents.length, 7);
  assert.equal(h.tools.filter((name) => name.startsWith('sowa_slice_')).length, 7);
  assert.ok(h.tools.includes('sowa_compact'));
  assert.deepEqual([...h.hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
});

test('setup cleanup disposes the sowa-init command registration', async (t) => {
  let disposed = 0;
  const h = await runSetup(t, {
    autoCleanup: false,
    context: {
      commandTransform: async (fn) => {
        fn({ add: () => {} });
        return () => {
          disposed += 1;
        };
      },
    },
  });

  h.cleanup();
  assert.equal(disposed, 1);
  assert.equal(
    h.errors.some((line) =>
      line.includes('[sowa] sowa-init command registration cleanup failed:'),
    ),
    false,
  );
});

test('setup cleanup logs synchronous sowa-init disposal failure without throwing', async (t) => {
  let skillDisposed = 0;
  const h = await runSetup(t, {
    autoCleanup: false,
    context: {
      skillTransform: async (fn) => {
        fn({ add: () => {} });
        return () => {
          skillDisposed += 1;
        };
      },
      commandTransform: async (fn) => {
        fn({ add: () => {} });
        return () => {
          throw new Error('sync command dispose failed');
        };
      },
    },
  });

  assert.doesNotThrow(() => h.cleanup());
  assert.equal(skillDisposed, 1);
  assert.ok(
    h.errors.some((line) =>
      line.includes('[sowa] sowa-init command registration cleanup failed:'),
    ),
  );
  assert.ok(h.errors.some((line) => line.includes('sync command dispose failed')));
});

test('setup cleanup handles rejected async sowa-init disposal without unhandled rejection', async (t) => {
  const h = await runSetup(t, {
    autoCleanup: false,
    context: {
      commandTransform: async (fn) => {
        fn({ add: () => {} });
        return {
          dispose: () => Promise.reject(new Error('async command dispose failed')),
        };
      },
    },
  });
  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  assert.doesNotThrow(() => h.cleanup());
  await flush(6);
  assert.ok(
    h.errors.some((line) =>
      line.includes('[sowa] sowa-init command registration cleanup failed:'),
    ),
  );
  assert.ok(h.errors.some((line) => line.includes('async command dispose failed')));
  assert.equal(unhandled.length, 0);
});

test('README documents the sowa-init command and its live-host caveat', () => {
  const readme = fs.readFileSync(README_PATH, 'utf8');

  assert.match(readme, /\/sowa-init/);
  assert.ok(readme.includes('ctx.command.transform'));
  assert.match(readme, /argument-less/i);
  assert.match(readme, /fixed prompt/i);
  assert.match(readme, /ignored/i);
  assert.ok(readme.includes('setup-time snapshot'));
  assert.match(readme, /live OpenCode V2 host command discovery/i);
  assert.match(readme, /Not verified/);
});
