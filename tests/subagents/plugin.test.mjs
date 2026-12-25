import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAgents, setup } from '../../index.js';
import { resolvePolicyForDirectory } from '../../scripts/compaction/policy.mjs';
import {
  SHELL_TIMEOUT_RULE_MARKER,
} from '../../scripts/subagents/shell-timeout.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-subagents-plugin-'));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const writeConfig = (root, raw) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
  const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw);
  fs.writeFileSync(path.join(dir, 'config.json'), rawText, 'utf8');
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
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

const shellTimeoutWarnings = (warnings) =>
  warnings.filter((line) => /shell[- ]timeout/i.test(line));

const createSetupContext = ({ location } = {}) => {
  const agents = [];
  const tools = [];
  const skills = [];
  const hooks = new Map();
  const ctx = {
    agent: {
      transform: async (fn) => {
        fn({ add: (agent) => agents.push(agent) });
      },
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (definition) => tools.push(definition.name) });
      },
    },
    skill: {
      transform: async (fn) => {
        fn({ add: (skill) => skills.push(skill) });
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
  if (location !== undefined) ctx.location = location;
  return { ctx, agents, tools, skills, hooks };
};

const customPolicyConfig = {
  subagents: {
    shell_timeout: {
      max_timeout_ms: 1800000,
      default_timeout_ms: 600000,
      rules: [
        { pattern: '^npm test(?:\\s|$)', timeout_ms: 900000 },
        { pattern: 'playwright', flags: 'i', timeout_ms: 1200000 },
      ],
    },
  },
};

test('loadAgents injects the shell timeout rule into all default agents', () => {
  const agents = loadAgents();
  assert.equal(agents.length, 7);

  const headingsByAgent = {
    'pipeline-auditor': ['## Report', '## Verdict'],
    'plan-executor': ['## Report', '## Verification', '## Blockers'],
    'slice-verifier': ['## Report', '## Verdict', '## Not verified'],
    'spec-reviewer': ['## Blocking', '## Minor', '## Questions'],
    'stage-framer': ['## Report', '## Verdict'],
    'stage-framing-reviewer': [
      '## Verdict',
      '## Fresh-context read',
      '## Gaps',
      '## Evidence',
    ],
    'task-verifier': ['## Report', '## Verdict', '## Blocking'],
  };

  for (const agent of agents) {
    assert.ok(
      agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER),
      `${agent.id} prompt must include the shell timeout marker`,
    );
    assert.ok(agent.prompt.includes('3600000'), `${agent.id} prompt must include the default max`);
    assert.equal(agent.prompt.split(SHELL_TIMEOUT_RULE_MARKER).length - 1, 1);
    const basePrompt = agent.prompt.slice(
      0,
      agent.prompt.indexOf(SHELL_TIMEOUT_RULE_MARKER),
    );
    for (const heading of headingsByAgent[agent.id]) {
      assert.ok(
        basePrompt.includes(heading),
        `${agent.id} prompt must retain existing contract heading "${heading}"`,
      );
    }
  }
});

test('loadAgents applies a custom shellTimeoutPolicy without reading project config', (t) => {
  const fixtureRoot = makeTempRoot(t);
  const agentsDir = path.join(fixtureRoot, 'agents');
  writeFile(
    agentsDir,
    'sample.md',
    [
      '---',
      'description: Sample agent',
      'mode: subagent',
      '---',
      '',
      'Base sample prompt.',
      '',
    ].join('\n'),
  );
  writeConfig(fixtureRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 2700000,
        default_timeout_ms: 300000,
        rules: [{ pattern: 'fixture-config-pattern', timeout_ms: 450000 }],
      },
    },
  });

  const ambientRoot = makeTempRoot(t);
  writeConfig(ambientRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 3000000,
        default_timeout_ms: 300000,
        rules: [{ pattern: 'cwd-config-pattern', timeout_ms: 450000 }],
      },
    },
  });

  const customPolicy = {
    maxTimeoutMs: 1800000,
    defaultTimeoutMs: 600000,
    rules: [
      { pattern: '^npm test(?:\\s|$)', flags: '', timeoutMs: 900000 },
      { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 },
    ],
  };

  const originalCwd = process.cwd();
  process.chdir(ambientRoot);
  let agents;
  try {
    agents = loadAgents(agentsDir, { shellTimeoutPolicy: customPolicy });
  } finally {
    process.chdir(originalCwd);
  }

  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.ok(agent.prompt.startsWith('Base sample prompt.\n\n---\n\n'));
  assert.ok(agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
  for (const token of ['1800000', '600000', '900000', '1200000']) {
    assert.ok(agent.prompt.includes(token), `expected custom timeout ${token}`);
  }
  for (const rule of customPolicy.rules) {
    assert.ok(agent.prompt.includes(JSON.stringify(rule.pattern)));
  }
  assert.ok(agent.prompt.includes('"i"'));
  assert.equal(agent.prompt.includes('3600000'), false);
  assert.equal(agent.prompt.includes('2700000'), false);
  assert.equal(agent.prompt.includes('fixture-config-pattern'), false);
  assert.equal(agent.prompt.includes('3000000'), false);
  assert.equal(agent.prompt.includes('cwd-config-pattern'), false);
});

test('setup loads the shell timeout policy from ctx.location.directory', async (t) => {
  const projectRoot = makeTempRoot(t);
  writeConfig(projectRoot, customPolicyConfig);
  const { ctx, agents } = createSetupContext({
    location: { directory: projectRoot },
  });
  const { logger, warnings, errors } = makeLogger();
  const cleanup = await setup(ctx, { logger, useChildCache: false });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  for (const agent of agents) {
    assert.ok(agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
    for (const token of ['1800000', '600000', '900000', '1200000']) {
      assert.ok(agent.prompt.includes(token), `expected custom timeout ${token}`);
    }
    for (const rule of customPolicyConfig.subagents.shell_timeout.rules) {
      assert.ok(agent.prompt.includes(JSON.stringify(rule.pattern)));
    }
    assert.ok(agent.prompt.includes('"i"'));
  }
  assert.deepEqual(shellTimeoutWarnings(warnings), []);
  assert.deepEqual(errors, []);
});

test('setup prefers options.projectRoot over ctx.location.directory', async (t) => {
  const projectRoot = makeTempRoot(t);
  writeConfig(projectRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        default_timeout_ms: 600000,
        rules: [{ pattern: 'project-root-rule', timeout_ms: 900000 }],
      },
    },
  });
  const ctxRoot = makeTempRoot(t);
  writeConfig(ctxRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 2400000,
        default_timeout_ms: 300000,
        rules: [{ pattern: 'ctx-location-rule', timeout_ms: 450000 }],
      },
    },
  });
  const { ctx, agents } = createSetupContext({
    location: { directory: ctxRoot },
  });
  const { logger, warnings } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    projectRoot,
    useChildCache: false,
  });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  for (const agent of agents) {
    assert.ok(agent.prompt.includes('project-root-rule'));
    assert.ok(agent.prompt.includes('1800000'));
    assert.ok(agent.prompt.includes('600000'));
    assert.equal(agent.prompt.includes('ctx-location-rule'), false);
    assert.equal(agent.prompt.includes('2400000'), false);
  }
  assert.deepEqual(shellTimeoutWarnings(warnings), []);
});

test('setup treats a missing options.projectRoot as authoritative and falls back to defaults', async (t) => {
  const missingRoot = path.join(makeTempRoot(t), 'missing-project');
  const ctxRoot = makeTempRoot(t);
  writeConfig(ctxRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        default_timeout_ms: 600000,
        rules: [{ pattern: 'ctx-location-rule', timeout_ms: 900000 }],
      },
    },
  });
  const { ctx, agents } = createSetupContext({
    location: { directory: ctxRoot },
  });
  const { logger, warnings } = makeLogger();
  const cleanup = await setup(ctx, {
    logger,
    projectRoot: missingRoot,
    useChildCache: false,
  });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  for (const agent of agents) {
    assert.ok(agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
    assert.ok(agent.prompt.includes('3600000'));
    assert.equal(agent.prompt.includes('ctx-location-rule'), false);
    assert.equal(agent.prompt.includes('1800000'), false);
    assert.equal(agent.prompt.includes('900000'), false);
  }
  const timeoutWarnings = shellTimeoutWarnings(warnings);
  assert.equal(timeoutWarnings.length, 1);
  assert.match(timeoutWarnings[0], /^\[sowa\]/);
});

test('setup uses defaults without warning when no project directory is available', async (t) => {
  const ambientRoot = makeTempRoot(t);
  writeConfig(ambientRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        default_timeout_ms: 600000,
        rules: [{ pattern: 'cwd-config-rule', timeout_ms: 900000 }],
      },
    },
  });
  const { ctx, agents } = createSetupContext();
  const { logger, warnings, errors } = makeLogger();

  const originalCwd = process.cwd();
  process.chdir(ambientRoot);
  let cleanup;
  try {
    cleanup = await setup(ctx, { logger, useChildCache: false });
  } finally {
    process.chdir(originalCwd);
  }
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  for (const agent of agents) {
    assert.ok(agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
    assert.ok(agent.prompt.includes('3600000'));
    assert.equal(agent.prompt.includes('cwd-config-rule'), false);
    assert.equal(agent.prompt.includes('1800000'), false);
    assert.equal(agent.prompt.includes('900000'), false);
  }
  assert.deepEqual(shellTimeoutWarnings(warnings), []);
  assert.deepEqual(errors, []);
});

test('setup warns and uses the default rule on invalid subagents config while compaction falls back', async (t) => {
  const projectRoot = makeTempRoot(t);
  writeConfig(projectRoot, {
    compaction: { mode: 'auto', method: 'host' },
    execution: { auto_start: true },
    subagents: {
      shell_timeout: {
        rules: [{ pattern: '(', timeout_ms: 1000 }],
      },
    },
  });
  const { ctx, agents } = createSetupContext({
    location: { directory: projectRoot },
  });
  const { logger, warnings } = makeLogger();
  const cleanup = await setup(ctx, { logger, useChildCache: false });
  t.after(() => cleanup());

  assert.equal(agents.length, 7);
  for (const agent of agents) {
    assert.ok(agent.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
    assert.ok(agent.prompt.includes('3600000'));
  }
  const timeoutWarnings = shellTimeoutWarnings(warnings);
  assert.equal(timeoutWarnings.length, 1);
  assert.match(timeoutWarnings[0], /^\[sowa\]/);

  const policyLogger = makeLogger();
  const resolved = resolvePolicyForDirectory(projectRoot, {
    logger: policyLogger.logger,
  });
  assert.deepEqual(resolved.policy, {
    mode: 'manual',
    method: 'host',
    autoStart: false,
  });
  assert.equal(resolved.fallback, true);
  assert.equal(policyLogger.warnings.length, 1);
  assert.match(policyLogger.warnings[0], /^\[sowa\]/);
});
