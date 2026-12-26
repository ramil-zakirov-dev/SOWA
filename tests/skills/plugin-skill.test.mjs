import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SESSION_HOOK_NAMES,
  loadSkills,
  parseSkillMarkdown,
  registerSkills,
  setup,
} from '../../index.js';

const silentLogger = { warn: () => {}, error: () => {} };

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

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const makeSkillMarkdown = ({
  name = 'Demo Skill',
  description = 'Demo skill description',
  body = 'Use {{SOWA_CLI}}.',
} = {}) =>
  ['---', `name: ${name}`, `description: ${description}`, '---', '', body].join('\n');

const makeSkill = (id, overrides = {}) => ({
  id,
  name: `Skill ${id}`,
  description: `Description for ${id}`,
  path: path.resolve(os.tmpdir(), id, 'SKILL.md'),
  content: `Body for ${id}`,
  ...overrides,
});

const createSkillsFixture = (t, skills = { demo: {} }) => {
  const dir = makeTempDir(t, 'sowa-skills-');
  for (const [id, spec] of Object.entries(skills)) {
    writeFile(dir, `${id}/SKILL.md`, `${makeSkillMarkdown(spec)}\n`);
  }
  return dir;
};

const createSetupContext = (options = {}) => {
  const agents = [];
  const tools = [];
  const hooks = new Map();
  const skills = [];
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
    },
  };
  if ('skill' in options) {
    if (options.skill !== undefined) ctx.skill = options.skill;
  } else if (options.noSkill !== true) {
    ctx.skill = {
      transform:
        options.skillTransform ??
        (async (fn) => {
          fn({ add: (skill) => skills.push(skill) });
        }),
    };
  }
  return { ctx, agents, tools, hooks, skills };
};

const flush = async (ticks = 4) => {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const createReplaySkillHost = () => {
  const transforms = [];
  let state = new Map();
  let reloads = 0;
  const replay = () => {
    const next = new Map();
    for (const transform of transforms) {
      transform({
        list: () => Array.from(next.values()),
        get: (id) => next.get(id),
        add: (skill) => next.set(skill.id, { ...skill }),
        update: (id, updater) => {
          const current = next.get(id);
          if (current) updater(current);
        },
        remove: (id) => next.delete(id),
      });
    }
    state = next;
  };
  const skill = {
    transform: async (fn) => {
      transforms.push(fn);
      replay();
      return { dispose: () => {} };
    },
    reload: async () => {
      reloads += 1;
      replay();
    },
  };
  return {
    skill,
    current: () => Array.from(state.values()),
    reloads: () => reloads,
  };
};

const createFakeWatcher = () => {
  const listeners = [];
  let closed = false;
  return {
    watch: (_directory, _options, listener) => {
      listeners.push(listener);
      return {
        on: () => {},
        close: () => {
          closed = true;
        },
      };
    },
    emit: (...args) => {
      for (const listener of listeners) listener(...args);
    },
    isClosed: () => closed,
  };
};

test('parseSkillMarkdown parses CRLF frontmatter with quotes and comments', () => {
  const raw = [
    '---',
    '# comment',
    'name: "Demo Skill"',
    "description: 'Does demo things'",
    '---',
    '',
    '  Skill body  ',
    '',
  ].join('\r\n');

  const skill = parseSkillMarkdown(raw, 'demo');
  assert.deepEqual(skill, {
    id: 'demo',
    name: 'Demo Skill',
    description: 'Does demo things',
    content: 'Skill body',
  });
});

test('parseSkillMarkdown rejects missing frontmatter, required fields, and empty body', () => {
  assert.throws(() => parseSkillMarkdown('no frontmatter', 'bad'), {
    message: 'Skill "bad" is missing YAML frontmatter.',
  });
  assert.throws(
    () =>
      parseSkillMarkdown(
        ['---', 'description: Missing name', '---', '', 'Body'].join('\n'),
        'noname',
      ),
    { message: 'Skill "noname" is missing required frontmatter field "name".' },
  );
  assert.throws(
    () =>
      parseSkillMarkdown(
        ['---', 'name: Missing description', '---', '', 'Body'].join('\n'),
        'nodesc',
      ),
    { message: 'Skill "nodesc" is missing required frontmatter field "description".' },
  );
  assert.throws(
    () =>
      parseSkillMarkdown(
        ['---', 'name: Empty body', 'description: Empty body skill', '---', '   ', ''].join(
          '\n',
        ),
        'empty',
      ),
    { message: 'Skill "empty" has an empty skill body.' },
  );
});

test('loadSkills loads skill directories with absolute paths and substituted CLI content', (t) => {
  const skillsDir = makeTempDir(t, 'sowa-skills-');
  writeFile(
    skillsDir,
    'demo/SKILL.md',
    [
      '---',
      'name: "Demo Skill"',
      'description: "Demo description"',
      '---',
      '',
      '{{SOWA_CLI}}',
      '',
    ].join('\n'),
  );

  const skills = loadSkills(skillsDir);
  assert.equal(skills.length, 1);
  const [skill] = skills;
  assert.equal(skill.id, 'demo');
  assert.equal(skill.name, 'Demo Skill');
  assert.equal(skill.description, 'Demo description');
  assert.ok(path.isAbsolute(skill.path));
  assert.equal(skill.path, path.resolve(skillsDir, 'demo', 'SKILL.md'));
  assert.equal(fs.existsSync(skill.path), true);
  assert.match(skill.content, /^node ".+scripts[\\/]slice\.mjs"$/);
  assert.equal(skill.content.includes('{{SOWA_CLI}}'), false);

  const custom = loadSkills(skillsDir, { cliInvocation: 'node "custom/slice.mjs"' });
  assert.equal(custom[0].content, 'node "custom/slice.mjs"');
});

test('loadSkills ignores non-skill entries and sorts skills by id', (t) => {
  const skillsDir = makeTempDir(t, 'sowa-skills-');
  writeFile(skillsDir, 'zeta/SKILL.md', `${makeSkillMarkdown({ name: 'Zeta' })}\n`);
  writeFile(
    skillsDir,
    'alpha/SKILL.md',
    `${makeSkillMarkdown({ name: 'Alpha', body: '{{SOWA_CLI}}' })}\n`,
  );
  writeFile(skillsDir, 'readme.md', 'not a skill\n');
  writeFile(skillsDir, 'no-skill/NOTES.md', 'no skill here\n');
  fs.mkdirSync(path.join(skillsDir, 'fake-skill', 'SKILL.md'), { recursive: true });

  const skills = loadSkills(skillsDir);
  assert.deepEqual(
    skills.map((skill) => skill.id),
    ['alpha', 'zeta'],
  );
});

test('loadSkills returns an empty array for a missing directory', (t) => {
  const root = makeTempDir(t, 'sowa-skills-missing-');
  assert.deepEqual(loadSkills(path.join(root, 'missing')), []);
});

test('registerSkills registers skills through an add-only draft editor', async () => {
  const added = [];
  const skills = [makeSkill('beta'), makeSkill('alpha')];
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({ add: (skill) => added.push(skill) });
      },
    },
  };
  const { logger, warnings, errors } = makeLogger();

  const result = await registerSkills(ctx, skills, { logger });
  assert.deepEqual(result.registered, ['beta', 'alpha']);
  assert.deepEqual(added, skills);
  assert.equal(typeof result.dispose, 'undefined');
  assert.equal(warnings.length, 0);
  assert.equal(errors.length, 0);
});

test('registerSkills updates an existing skill when get returns an entry', async () => {
  const skill = makeSkill('existing', {
    name: 'Updated',
    description: 'Updated description',
    content: 'Updated body',
  });
  const updated = [];
  let addCalls = 0;
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({
          get: (id) =>
            id === 'existing' ? { id, name: 'Old', marker: 'keep' } : undefined,
          update: (id, updater) => {
            const target = { id, name: 'Old', marker: 'keep' };
            updater(target);
            updated.push(target);
          },
          add: () => {
            addCalls += 1;
          },
        });
      },
    },
  };

  const result = await registerSkills(ctx, [skill], { logger: silentLogger });
  assert.deepEqual(result.registered, ['existing']);
  assert.equal(addCalls, 0);
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0], { ...skill, marker: 'keep' });
});

test('registerSkills adds when get returns no entry', async () => {
  const added = [];
  let updateCalls = 0;
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({
          get: () => undefined,
          update: () => {
            updateCalls += 1;
          },
          add: (skill) => added.push(skill.id),
        });
      },
    },
  };

  const result = await registerSkills(ctx, [makeSkill('fresh')], {
    logger: silentLogger,
  });
  assert.deepEqual(result.registered, ['fresh']);
  assert.deepEqual(added, ['fresh']);
  assert.equal(updateCalls, 0);
});

test('registerSkills falls back to add when draft has no get', async () => {
  const added = [];
  let updateCalls = 0;
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({
          add: (skill) => added.push(skill.id),
          update: () => {
            updateCalls += 1;
          },
        });
      },
    },
  };

  const result = await registerSkills(ctx, [makeSkill('new-skill')], {
    logger: silentLogger,
  });
  assert.deepEqual(result.registered, ['new-skill']);
  assert.deepEqual(added, ['new-skill']);
  assert.equal(updateCalls, 0);
});

test('registerSkills falls back to update when draft has neither get nor add', async () => {
  const updates = [];
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({
          update: (id, updater) => {
            const target = { id, name: 'Old' };
            updater(target);
            updates.push(target);
          },
        });
      },
    },
  };
  const skill = makeSkill('solo', { name: 'Solo' });

  const result = await registerSkills(ctx, [skill], { logger: silentLogger });
  assert.deepEqual(result.registered, ['solo']);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].name, 'Solo');
  assert.equal(updates[0].content, skill.content);
});

test('registerSkills warns and skips skills when the draft API is unsupported', async () => {
  const { logger, warnings, errors } = makeLogger();
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({ list: () => [] });
      },
    },
  };

  const result = await registerSkills(ctx, [makeSkill('unsupported')], { logger });
  assert.deepEqual(result.registered, []);
  assert.ok(
    warnings.includes('[sowa] skill draft API unsupported; skipped "unsupported"'),
  );
  assert.equal(errors.length, 0);
});

test('registerSkills isolates rejected skills and logs the failed id', async () => {
  const added = [];
  const { logger, warnings, errors } = makeLogger();
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({
          add: (skill) => {
            if (skill.id === 'bad') throw new Error('host rejected bad');
            added.push(skill.id);
          },
        });
      },
    },
  };

  const result = await registerSkills(ctx, [makeSkill('bad'), makeSkill('good')], {
    logger,
  });
  assert.deepEqual(result.registered, ['good']);
  assert.deepEqual(added, ['good']);
  assert.equal(warnings.length, 0);
  assert.ok(
    errors.some((line) =>
      line.includes('[sowa] skill "bad" rejected by host, skipping:'),
    ),
  );
  assert.ok(errors.some((line) => line.includes('host rejected bad')));
});

test('registerSkills warns and skips when ctx.skill.transform is unavailable', async () => {
  for (const ctx of [{}, { skill: {} }, { skill: { transform: 'nope' } }]) {
    const { logger, warnings, errors } = makeLogger();
    const result = await registerSkills(ctx, [makeSkill('demo')], { logger });
    assert.deepEqual(result, { registered: [] });
    assert.ok(
      warnings.includes(
        '[sowa] ctx.skill.transform is unavailable; skipping skill registration',
      ),
    );
    assert.equal(errors.length, 0);
  }
});

test('registerSkills propagates transform rejection', async () => {
  const ctx = {
    skill: {
      transform: async () => {
        throw new Error('transform rejected');
      },
    },
  };
  await assert.rejects(
    () => registerSkills(ctx, [makeSkill('demo')], { logger: silentLogger }),
    /transform rejected/,
  );
});

test('registerSkills exposes dispose from function and object transform results', async () => {
  let functionDisposals = 0;
  let objectDisposals = 0;
  const makeCtx = (result) => ({
    skill: {
      transform: async (fn) => {
        fn({ add: () => {} });
        return result;
      },
    },
  });

  const functionResult = await registerSkills(
    makeCtx(() => {
      functionDisposals += 1;
    }),
    [makeSkill('demo')],
    { logger: silentLogger },
  );
  assert.equal(typeof functionResult.dispose, 'function');
  functionResult.dispose();
  assert.equal(functionDisposals, 1);

  const objectResult = await registerSkills(
    makeCtx({
      dispose: () => {
        objectDisposals += 1;
      },
    }),
    [makeSkill('demo')],
    { logger: silentLogger },
  );
  assert.equal(typeof objectResult.dispose, 'function');
  objectResult.dispose();
  assert.equal(objectDisposals, 1);
});

test('setup registers agents, tools, hooks, and skills and disposes them on cleanup', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: { body: '{{SOWA_CLI}}' } });
  let disposed = 0;
  const { ctx, agents, tools, hooks, skills } = createSetupContext({
    skillTransform: async (fn) => {
      fn({ add: (skill) => skills.push(skill) });
      return () => {
        disposed += 1;
      };
    },
  });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, skillsDir, useChildCache: false });
  let ran = false;
  const runCleanup = () => {
    if (ran) return;
    ran = true;
    cleanup();
  };
  t.after(runCleanup);

  assert.equal(agents.length, 7);
  assert.ok(tools.includes('sowa_slice_start'));
  assert.ok(tools.includes('sowa_compact'));
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].id, 'demo');
  assert.equal(skills[0].path, path.resolve(skillsDir, 'demo', 'SKILL.md'));
  assert.match(skills[0].content, /^node ".+scripts[\\/]slice\.mjs"$/);
  assert.equal(skills[0].content.includes('{{SOWA_CLI}}'), false);
  assert.equal(errors.length, 0);

  runCleanup();
  assert.equal(disposed, 1);
});

test('setup with a missing skills directory still registers agents, tools, and hooks', async (t) => {
  const root = makeTempDir(t, 'sowa-skills-missing-');
  const { ctx, agents, tools, hooks, skills } = createSetupContext();
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    skillsDir: path.join(root, 'missing'),
    useChildCache: false,
  });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  assert.ok(tools.includes('sowa_slice_start'));
  assert.ok(tools.includes('sowa_compact'));
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.deepEqual(skills, []);
  assert.equal(errors.length, 0);
});

test('setup warns and continues when ctx.skill lacks a callable transform', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: {} });
  const { ctx, agents, tools, hooks } = createSetupContext({
    skill: { list: () => [] },
  });
  const { logger, warnings, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, skillsDir, useChildCache: false });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  assert.ok(tools.includes('sowa_slice_start'));
  assert.ok(tools.includes('sowa_compact'));
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(
    warnings.includes(
      '[sowa] ctx.skill.transform is unavailable; skipping skill registration',
    ),
  );
  assert.equal(errors.length, 0);
});

test('setup isolates skill registration rejection and continues setup', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: {} });
  const { ctx, agents, tools, hooks } = createSetupContext({
    skillTransform: async () => {
      throw new Error('skill transform exploded');
    },
  });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, skillsDir, useChildCache: false });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  assert.ok(tools.includes('sowa_slice_start'));
  assert.ok(tools.includes('sowa_compact'));
  assert.deepEqual([...hooks.keys()], [...SESSION_HOOK_NAMES, 'prompt']);
  assert.ok(
    errors.some((line) => line.includes('[sowa] skill registration failed:')),
  );
  assert.ok(errors.some((line) => line.includes('skill transform exploded')));
});

test('setup cleanup logs synchronous skill disposal failure without throwing', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: {} });
  const { ctx } = createSetupContext({
    skillTransform: async (fn) => {
      fn({ add: () => {} });
      return () => {
        throw new Error('sync dispose failed');
      };
    },
  });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, skillsDir, useChildCache: false });

  assert.doesNotThrow(() => cleanup());
  assert.ok(
    errors.some((line) =>
      line.includes('[sowa] skill registration cleanup failed:'),
    ),
  );
  assert.ok(errors.some((line) => line.includes('sync dispose failed')));
});

test('setup cleanup handles rejected async skill disposal without unhandled rejection', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: {} });
  const { ctx } = createSetupContext({
    skillTransform: async (fn) => {
      fn({ add: () => {} });
      return {
        dispose: () => Promise.reject(new Error('async dispose failed')),
      };
    },
  });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, skillsDir, useChildCache: false });
  const unhandled = [];
  const onUnhandled = (reason) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  assert.doesNotThrow(() => cleanup());
  await flush(6);
  assert.ok(
    errors.some((line) =>
      line.includes('[sowa] skill registration cleanup failed:'),
    ),
  );
  assert.ok(errors.some((line) => line.includes('async dispose failed')));
  assert.equal(unhandled.length, 0);
});

test('loadSkills with defaults loads the repository skills', () => {
  const skills = loadSkills();
  assert.equal(skills.length, 3);
  assert.deepEqual(
    skills.map((skill) => skill.id),
    ['sowa-config', 'spec-review-triage', 'stage-framing-capture'],
  );
  const [sowaConfig, triage, capture] = skills;
  assert.equal(sowaConfig.id, 'sowa-config');
  assert.ok(sowaConfig.name.trim().length > 0);
  assert.ok(sowaConfig.description.trim().length > 0);
  assert.ok(path.isAbsolute(sowaConfig.path));
  assert.equal(fs.existsSync(sowaConfig.path), true);
  assert.ok(sowaConfig.path.endsWith(path.join('skills', 'sowa-config', 'SKILL.md')));
  assert.match(sowaConfig.content, /node ".+scripts[\\/]slice\.mjs" config validate/);
  assert.equal(sowaConfig.content.includes('{{SOWA_CLI}}'), false);
  for (const ref of ['references/schema.md', 'references/assessment.md']) {
    const refPath = path.resolve(path.dirname(sowaConfig.path), ...ref.split('/'));
    assert.equal(fs.existsSync(refPath), true, `${ref} must exist`);
    assert.equal(fs.statSync(refPath).isFile(), true, `${ref} must be a file`);
  }
  assert.equal(triage.id, 'spec-review-triage');
  assert.ok(triage.name.trim().length > 0);
  assert.ok(triage.description.trim().length > 0);
  assert.ok(path.isAbsolute(triage.path));
  assert.equal(fs.existsSync(triage.path), true);
  assert.ok(
    triage.path.endsWith(path.join('skills', 'spec-review-triage', 'SKILL.md')),
  );
  assert.match(triage.content, /owner_blocker/);
  assert.equal(triage.content.includes('{{SOWA_CLI}}'), false);
  assert.equal(capture.id, 'stage-framing-capture');
  assert.ok(capture.name.trim().length > 0);
  assert.ok(capture.description.trim().length > 0);
  assert.ok(path.isAbsolute(capture.path));
  assert.equal(fs.existsSync(capture.path), true);
  assert.ok(
    capture.path.endsWith(path.join('skills', 'stage-framing-capture', 'SKILL.md')),
  );
  assert.match(capture.content, /fresh-context/);
  assert.equal(capture.content.includes('{{SOWA_CLI}}'), false);
});

test('setup registers the repository skills by default', async (t) => {
  const { ctx, agents, tools, skills } = createSetupContext();
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, useChildCache: false });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  assert.ok(tools.includes('sowa_slice_start'));
  assert.ok(tools.includes('sowa_compact'));
  assert.equal(skills.length, 3);
  assert.deepEqual(
    skills.map((skill) => skill.id),
    ['sowa-config', 'spec-review-triage', 'stage-framing-capture'],
  );
  const sowaConfig = skills.find((skill) => skill.id === 'sowa-config');
  const triage = skills.find((skill) => skill.id === 'spec-review-triage');
  const capture = skills.find((skill) => skill.id === 'stage-framing-capture');
  assert.ok(sowaConfig.name.trim().length > 0);
  assert.ok(sowaConfig.description.trim().length > 0);
  assert.ok(path.isAbsolute(sowaConfig.path));
  assert.equal(fs.existsSync(sowaConfig.path), true);
  assert.match(sowaConfig.content, /node ".+scripts[\\/]slice\.mjs" config validate/);
  assert.equal(sowaConfig.content.includes('{{SOWA_CLI}}'), false);
  assert.ok(triage.name.trim().length > 0);
  assert.ok(triage.description.trim().length > 0);
  assert.ok(path.isAbsolute(triage.path));
  assert.equal(fs.existsSync(triage.path), true);
  assert.ok(
    triage.path.endsWith(path.join('skills', 'spec-review-triage', 'SKILL.md')),
  );
  assert.match(triage.content, /owner_blocker/);
  assert.equal(triage.content.includes('{{SOWA_CLI}}'), false);
  assert.ok(capture.name.trim().length > 0);
  assert.ok(capture.description.trim().length > 0);
  assert.ok(path.isAbsolute(capture.path));
  assert.equal(fs.existsSync(capture.path), true);
  assert.match(capture.content, /fresh-context/);
  assert.equal(capture.content.includes('{{SOWA_CLI}}'), false);
  assert.equal(errors.length, 0);
});

test('registerSkills accepts a loader function and re-reads skills on each transform replay', async () => {
  let provided = [makeSkill('first')];
  const added = [];
  let replay;
  const ctx = {
    skill: {
      transform: async (fn) => {
        replay = () => fn({ add: (skill) => added.push(skill) });
        replay();
      },
    },
  };

  const result = await registerSkills(ctx, () => provided, { logger: silentLogger });
  assert.deepEqual(result.registered, ['first']);
  assert.deepEqual(added.map((skill) => skill.id), ['first']);

  provided = [makeSkill('second')];
  added.length = 0;
  replay();
  assert.deepEqual(result.registered, ['second']);
  assert.deepEqual(added.map((skill) => skill.id), ['second']);
});

test('registerSkills logs loader failures from a loader function and skips registration', async () => {
  const added = [];
  const ctx = {
    skill: {
      transform: async (fn) => {
        fn({ add: (skill) => added.push(skill) });
      },
    },
  };
  const { logger, errors } = makeLogger();

  const result = await registerSkills(
    ctx,
    () => {
      throw new Error('disk unavailable');
    },
    { logger },
  );
  assert.deepEqual(result.registered, []);
  assert.deepEqual(added, []);
  assert.ok(
    errors.some((line) =>
      line.includes('[sowa] skill loading failed; skipping skill registration:'),
    ),
  );
  assert.ok(errors.some((line) => line.includes('disk unavailable')));
});

test('setup reloads skills when the skills directory changes after activation', async (t) => {
  const skillsDir = makeTempDir(t, 'sowa-skills-hot-');
  const host = createReplaySkillHost();
  const watcher = createFakeWatcher();
  const { ctx } = createSetupContext({ skill: host.skill });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    skillsDir,
    useChildCache: false,
    watchSkills: watcher.watch,
    skillWatchDebounceMs: 5,
  });
  t.after(() => cleanup());

  assert.deepEqual(host.current(), []);

  writeFile(
    skillsDir,
    'demo/SKILL.md',
    `${makeSkillMarkdown({ name: 'Demo Hot', description: 'Initial description' })}\n`,
  );
  watcher.emit('rename', 'demo/SKILL.md');
  await wait(30);
  assert.equal(host.current().length, 1);
  assert.equal(host.current()[0].id, 'demo');
  assert.equal(host.current()[0].name, 'Demo Hot');
  assert.equal(host.current()[0].description, 'Initial description');
  assert.ok(host.reloads() > 0);

  writeFile(
    skillsDir,
    'demo/SKILL.md',
    `${makeSkillMarkdown({ name: 'Demo Hot', description: 'Updated description' })}\n`,
  );
  watcher.emit('change', 'demo/SKILL.md');
  await wait(30);
  assert.equal(host.current()[0].description, 'Updated description');

  fs.rmSync(path.join(skillsDir, 'demo'), { recursive: true, force: true });
  watcher.emit('rename', 'demo');
  await wait(30);
  assert.deepEqual(host.current(), []);
  assert.equal(errors.length, 0);

  cleanup();
  assert.equal(watcher.isClosed(), true);
  const reloadsAfterCleanup = host.reloads();
  watcher.emit('change', 'demo/SKILL.md');
  await wait(30);
  assert.equal(host.reloads(), reloadsAfterCleanup);
});

test('setup keeps previously loaded skills when a skill file becomes invalid', async (t) => {
  const skillsDir = createSkillsFixture(t, {
    demo: { name: 'Demo', description: 'Valid description' },
  });
  const host = createReplaySkillHost();
  const watcher = createFakeWatcher();
  const { ctx } = createSetupContext({ skill: host.skill });
  const { logger, errors } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    skillsDir,
    useChildCache: false,
    watchSkills: watcher.watch,
    skillWatchDebounceMs: 5,
  });
  t.after(() => cleanup());

  assert.equal(host.current()[0].description, 'Valid description');

  writeFile(skillsDir, 'demo/SKILL.md', 'broken frontmatter\n');
  watcher.emit('change', 'demo/SKILL.md');
  await wait(30);
  assert.equal(host.current().length, 1);
  assert.equal(host.current()[0].description, 'Valid description');
  assert.ok(
    errors.some((line) =>
      line.includes('[sowa] skill loading failed; keeping previously loaded skills:'),
    ),
  );
  assert.ok(errors.some((line) => line.includes('missing YAML frontmatter')));
});

test('setup warns and continues when the skills watcher cannot start', async (t) => {
  const skillsDir = createSkillsFixture(t, { demo: {} });
  const host = createReplaySkillHost();
  const { ctx, agents } = createSetupContext({ skill: host.skill });
  const { logger, warnings, errors } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    skillsDir,
    useChildCache: false,
    watchSkills: () => {
      throw new Error('watch unsupported');
    },
  });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  assert.equal(host.current().length, 1);
  assert.ok(
    warnings.some((line) =>
      line.includes('[sowa] skills watcher unavailable; skill updates require a plugin reload:'),
    ),
  );
  assert.ok(warnings.some((line) => line.includes('watch unsupported')));
  assert.equal(errors.length, 0);
});
