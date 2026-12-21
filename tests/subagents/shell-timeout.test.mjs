import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SHELL_TIMEOUT_POLICY,
  MAX_SHELL_TIMEOUT_MS,
  SHELL_TIMEOUT_RULE_MARKER,
  applyShellTimeoutRule,
  buildShellTimeoutRule,
  loadShellTimeoutPolicy,
} from '../../scripts/subagents/shell-timeout.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-shell-timeout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeConfig = (root, raw) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
  const rawText = typeof raw === 'string' ? raw : JSON.stringify(raw);
  fs.writeFileSync(path.join(dir, 'config.json'), rawText, 'utf8');
};

const makeLogger = () => {
  const warnings = [];
  return {
    warnings,
    logger: {
      warn: (...args) => warnings.push(args.map(String).join(' ')),
      error: (...args) => warnings.push(args.map(String).join(' ')),
    },
  };
};

test('exposes frozen default shell timeout policy and constants', () => {
  assert.equal(MAX_SHELL_TIMEOUT_MS, 3600000);
  assert.equal(SHELL_TIMEOUT_RULE_MARKER, '<!-- sowa:subagent-shell-timeout -->');
  assert.deepEqual(DEFAULT_SHELL_TIMEOUT_POLICY, {
    maxTimeoutMs: 3600000,
    defaultTimeoutMs: 3600000,
    rules: [],
  });
  assert.equal(Object.isFrozen(DEFAULT_SHELL_TIMEOUT_POLICY), true);
  assert.equal(Object.isFrozen(DEFAULT_SHELL_TIMEOUT_POLICY.rules), true);
});

test('loadShellTimeoutPolicy returns defaults without warning for empty project roots', () => {
  for (const projectRoot of [null, undefined, '', '   ']) {
    const { warnings, logger } = makeLogger();
    const policy = loadShellTimeoutPolicy(projectRoot, { logger });

    assert.deepEqual(policy, DEFAULT_SHELL_TIMEOUT_POLICY);
    assert.deepEqual(warnings, []);
  }
});

test('loadShellTimeoutPolicy returns defaults without warning when config is missing', (t) => {
  const root = makeTempRoot(t);
  const { warnings, logger } = makeLogger();

  const policy = loadShellTimeoutPolicy(root, { logger });

  assert.deepEqual(policy, DEFAULT_SHELL_TIMEOUT_POLICY);
  assert.deepEqual(warnings, []);
});

test('loadShellTimeoutPolicy loads normalized policy from root and nested directories', (t) => {
  const root = makeTempRoot(t);
  writeConfig(root, {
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
  });
  const nested = path.join(root, 'packages', 'app');
  fs.mkdirSync(nested, { recursive: true });
  const expected = {
    maxTimeoutMs: 1800000,
    defaultTimeoutMs: 600000,
    rules: [
      { pattern: '^npm test(?:\\s|$)', flags: '', timeoutMs: 900000 },
      { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 },
    ],
  };

  for (const directory of [root, nested]) {
    const { warnings, logger } = makeLogger();
    const policy = loadShellTimeoutPolicy(directory, { logger });

    assert.deepEqual(policy, expected);
    assert.deepEqual(warnings, []);
  }
});

test('loadShellTimeoutPolicy falls back with one warning on invalid config', (t) => {
  const invalidConfigs = [
    '{"subagents": ',
    {
      subagents: {
        shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
      },
    },
    { subagents: { shell_timeout: { extra: true } } },
    { subagents: { shell_timeout: { max_timeout_ms: 3600001 } } },
  ];

  for (const raw of invalidConfigs) {
    const root = makeTempRoot(t);
    writeConfig(root, raw);
    const { warnings, logger } = makeLogger();

    const policy = loadShellTimeoutPolicy(root, { logger });

    assert.deepEqual(policy, DEFAULT_SHELL_TIMEOUT_POLICY);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[sowa\]/);
  }
});

test('loadShellTimeoutPolicy falls back with one warning on invalid project roots', (t) => {
  const root = makeTempRoot(t);
  const missing = path.join(root, 'does-not-exist');

  for (const projectRoot of [missing, 'relative/dir', 42, {}]) {
    const { warnings, logger } = makeLogger();

    const policy = loadShellTimeoutPolicy(projectRoot, { logger });

    assert.deepEqual(policy, DEFAULT_SHELL_TIMEOUT_POLICY);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[sowa\]/);
  }
});

test('loadShellTimeoutPolicy never throws when logger.warn throws', (t) => {
  const missingRoot = makeTempRoot(t);
  const invalidRoot = makeTempRoot(t);
  writeConfig(invalidRoot, '{"subagents": ');
  const logger = {
    warn: () => {
      throw new Error('logger exploded');
    },
  };

  for (const projectRoot of [path.join(missingRoot, 'missing'), invalidRoot]) {
    const policy = loadShellTimeoutPolicy(projectRoot, { logger });
    assert.deepEqual(policy, DEFAULT_SHELL_TIMEOUT_POLICY);
  }
});

test('buildShellTimeoutRule renders the default rule with required guidance', () => {
  const rule = buildShellTimeoutRule(DEFAULT_SHELL_TIMEOUT_POLICY);

  assert.ok(rule.startsWith(SHELL_TIMEOUT_RULE_MARKER));
  for (const token of [
    '3600000',
    'shell',
    'Code Mode',
    'execute',
    'timeout',
    'milliseconds',
    'background: true',
    'wait',
    'poll',
    'blocker',
    'report contract',
    'report section',
    'final response',
    'heading',
  ]) {
    assert.ok(rule.includes(token), `expected rule to include "${token}"`);
  }
  assert.ok(rule.endsWith('\n'));
});

test('buildShellTimeoutRule renders custom policy values and ordered regex rules', () => {
  const policy = {
    maxTimeoutMs: 1800000,
    defaultTimeoutMs: 600000,
    rules: [
      { pattern: '^npm test(?:\\s|$)', flags: '', timeoutMs: 900000 },
      { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 },
    ],
  };
  const rule = buildShellTimeoutRule(policy);

  assert.ok(rule.startsWith(SHELL_TIMEOUT_RULE_MARKER));
  for (const token of ['1800000', '600000', '900000', '1200000']) {
    assert.ok(rule.includes(token), `expected rule to include "${token}"`);
  }
  for (const item of policy.rules) {
    assert.ok(
      rule.includes(JSON.stringify(item.pattern)),
      `expected rule to include pattern ${item.pattern}`,
    );
    assert.ok(
      rule.includes(`"${item.flags}"`),
      `expected rule to include flags "${item.flags}"`,
    );
  }
  assert.ok(
    rule.indexOf(JSON.stringify(policy.rules[0].pattern)) <
      rule.indexOf(JSON.stringify(policy.rules[1].pattern)),
  );
  assert.match(rule, /first matching rule/i);
  assert.equal(rule, buildShellTimeoutRule(policy));
  assert.ok(rule.endsWith('\n'));
});

test('buildShellTimeoutRule quotes patterns with JSON.stringify', () => {
  const pattern = 'npm "test" \\ path';
  const rule = buildShellTimeoutRule({
    maxTimeoutMs: 3600000,
    defaultTimeoutMs: 3600000,
    rules: [{ pattern, flags: 'i', timeoutMs: 1000 }],
  });

  assert.ok(rule.includes(JSON.stringify(pattern)));
});

test('applyShellTimeoutRule appends the rendered rule without mutating the input agent', () => {
  const original = {
    id: 'a',
    name: 'agent-a',
    description: 'd',
    mode: 'subagent',
    prompt: 'Base prompt.',
    permissions: [{ action: 'shell', resource: '*', effect: 'allow' }],
  };
  const rule = buildShellTimeoutRule(DEFAULT_SHELL_TIMEOUT_POLICY);
  const applied = applyShellTimeoutRule(original, DEFAULT_SHELL_TIMEOUT_POLICY);

  assert.notEqual(applied, original);
  assert.equal(original.prompt, 'Base prompt.');
  assert.equal(applied.id, 'a');
  assert.equal(applied.name, 'agent-a');
  assert.equal(applied.description, 'd');
  assert.equal(applied.mode, 'subagent');
  assert.deepEqual(applied.permissions, original.permissions);
  assert.ok(applied.prompt.startsWith('Base prompt.\n\n---\n\n'));
  assert.ok(applied.prompt.includes(SHELL_TIMEOUT_RULE_MARKER));
  assert.ok(applied.prompt.includes(rule));
  assert.equal(applied.prompt, `Base prompt.\n\n---\n\n${rule}`);
});

test('applyShellTimeoutRule is idempotent and preserves premarked prompts', () => {
  const original = { id: 'a', description: 'd', prompt: 'Base prompt.' };
  const first = applyShellTimeoutRule(original, DEFAULT_SHELL_TIMEOUT_POLICY);
  const second = applyShellTimeoutRule(first, DEFAULT_SHELL_TIMEOUT_POLICY);

  assert.equal(second.prompt, first.prompt);
  assert.equal(second.prompt.split(SHELL_TIMEOUT_RULE_MARKER).length - 1, 1);
  assert.equal(original.prompt, 'Base prompt.');

  const premarked = {
    id: 'b',
    description: 'pre',
    prompt: `Already has ${SHELL_TIMEOUT_RULE_MARKER}\ncontent`,
  };
  const applied = applyShellTimeoutRule(premarked, DEFAULT_SHELL_TIMEOUT_POLICY);

  assert.notEqual(applied, premarked);
  assert.equal(applied.prompt, premarked.prompt);
  assert.equal(applied.id, 'b');
  assert.equal(applied.description, 'pre');
});

test('applyShellTimeoutRule trims trailing whitespace before appending', () => {
  const rule = buildShellTimeoutRule(DEFAULT_SHELL_TIMEOUT_POLICY);
  const applied = applyShellTimeoutRule(
    { id: 'a', description: 'd', prompt: 'Base prompt.\n\n  ' },
    DEFAULT_SHELL_TIMEOUT_POLICY,
  );

  assert.equal(applied.prompt, `Base prompt.\n\n---\n\n${rule}`);
});
