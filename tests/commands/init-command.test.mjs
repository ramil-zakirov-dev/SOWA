import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SOWA_INIT_COMMAND_NAME,
  SOWA_INIT_PROMPT,
  SOWA_INIT_SKILL_ID,
  registerInitCommand,
} from '../../index.js';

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
