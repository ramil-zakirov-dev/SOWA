import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_POLICY,
  policyFromConfig,
  resolvePolicyForDirectory,
} from '../../scripts/compaction/policy.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeConfig = (root, rawText) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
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

test('DEFAULT_POLICY exposes manual host defaults', () => {
  assert.deepEqual(DEFAULT_POLICY, { mode: 'manual', method: 'host', autoStart: false });
});

test('resolvePolicyForDirectory returns defaults without warning when config is missing', (t) => {
  const root = makeTempRoot(t);
  const { warnings, logger } = makeLogger();

  const result = resolvePolicyForDirectory(root, { logger });

  assert.equal(result.root, path.resolve(root));
  assert.deepEqual(result.policy, { mode: 'manual', method: 'host', autoStart: false });
  assert.equal(result.fallback, false);
  assert.deepEqual(warnings, []);
});

test('resolvePolicyForDirectory returns normalized policy for valid config', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: true },
    }),
  );
  const { warnings, logger } = makeLogger();

  const result = resolvePolicyForDirectory(root, { logger });

  assert.equal(result.root, path.resolve(root));
  assert.deepEqual(result.policy, { mode: 'auto', method: 'host', autoStart: true });
  assert.equal(result.fallback, false);
  assert.deepEqual(warnings, []);
});

test('resolvePolicyForDirectory falls back with warning on invalid config', (t) => {
  const cases = [
    '{"compaction": ',
    JSON.stringify({ compaction: { mode: 'bogus' } }),
    JSON.stringify({ compaction: { mode: 'auto', unknown: true } }),
    JSON.stringify({ execution: { auto_start: true } }),
    JSON.stringify({
      compaction: { mode: 'auto' },
      subagents: {
        shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
      },
    }),
  ];

  for (const rawText of cases) {
    const root = makeTempRoot(t);
    writeConfig(root, rawText);
    const { warnings, logger } = makeLogger();

    const result = resolvePolicyForDirectory(root, { logger });

    assert.equal(result.root, path.resolve(root));
    assert.deepEqual(result.policy, { mode: 'manual', method: 'host', autoStart: false });
    assert.equal(result.fallback, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[sowa\]/);
  }
});

test('resolvePolicyForDirectory ignores missing sandbox environment variables', (t) => {
  const root = makeTempRoot(t);
  const variableName = 'SOWA_TEST_POLICY_UNSET_VAR';
  const previous = process.env[variableName];
  delete process.env[variableName];
  t.after(() => {
    if (previous === undefined) delete process.env[variableName];
    else process.env[variableName] = previous;
  });

  writeConfig(
    root,
    JSON.stringify({
      worktree: { enabled: true },
      sandbox: {
        enabled: true,
        env: { dsn: `postgresql://\${${variableName}}@{ip}:5432/db` },
      },
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: false },
    }),
  );
  const { warnings, logger } = makeLogger();

  const result = resolvePolicyForDirectory(root, { logger });

  assert.equal(result.root, path.resolve(root));
  assert.deepEqual(result.policy, { mode: 'auto', method: 'host', autoStart: false });
  assert.equal(result.fallback, false);
  assert.deepEqual(warnings, []);
});

test('resolvePolicyForDirectory falls back with warning when the directory cannot be resolved', (t) => {
  const root = makeTempRoot(t);
  const missing = path.join(root, 'does-not-exist');

  for (const directory of [missing, 'relative/dir']) {
    const { warnings, logger } = makeLogger();
    const result = resolvePolicyForDirectory(directory, { logger });

    assert.equal(result.root, null);
    assert.deepEqual(result.policy, { mode: 'manual', method: 'host', autoStart: false });
    assert.equal(result.fallback, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[sowa\]/);
  }
});

test('resolvePolicyForDirectory uses nearest .sowa ancestor in non-git directories', (t) => {
  const root = makeTempRoot(t);
  writeConfig(root, JSON.stringify({ compaction: { mode: 'off' } }));
  const nested = path.join(root, 'nested', 'dir');
  fs.mkdirSync(nested, { recursive: true });
  const { warnings, logger } = makeLogger();

  const result = resolvePolicyForDirectory(nested, { logger });

  assert.equal(result.root, path.resolve(root));
  assert.deepEqual(result.policy, { mode: 'off', method: 'host', autoStart: false });
  assert.equal(result.fallback, false);
  assert.deepEqual(warnings, []);
});

test('policyFromConfig maps compaction and execution sections', () => {
  assert.deepEqual(
    policyFromConfig({
      compaction: { mode: 'off', method: 'host' },
      execution: { autoStart: false },
    }),
    { mode: 'off', method: 'host', autoStart: false },
  );
  assert.deepEqual(
    policyFromConfig({
      compaction: { mode: 'auto', method: 'host' },
      execution: { autoStart: true },
    }),
    { mode: 'auto', method: 'host', autoStart: true },
  );
  assert.deepEqual(policyFromConfig({}), { mode: 'manual', method: 'host', autoStart: false });
});

test('policyFromConfig normalizes malformed input and enforces defaults', () => {
  assert.deepEqual(policyFromConfig(null), {
    mode: 'manual',
    method: 'host',
    autoStart: false,
  });
  assert.deepEqual(policyFromConfig({ compaction: 'auto', execution: { autoStart: true } }), {
    mode: 'manual',
    method: 'host',
    autoStart: false,
  });
  assert.deepEqual(
    policyFromConfig({
      compaction: { mode: 'auto', method: 'bogus' },
      execution: { autoStart: true },
    }),
    { mode: 'auto', method: 'host', autoStart: true },
  );
  assert.deepEqual(
    policyFromConfig({
      compaction: { mode: 'off', method: 'host' },
      execution: { autoStart: true },
    }),
    { mode: 'off', method: 'host', autoStart: false },
  );
});

test('resolvePolicyForDirectory never throws when the logger throws', (t) => {
  const root = makeTempRoot(t);
  writeConfig(root, '{"compaction": ');
  const logger = {
    warn: () => {
      throw new Error('logger exploded');
    },
  };

  const result = resolvePolicyForDirectory(root, { logger });

  assert.equal(result.root, path.resolve(root));
  assert.deepEqual(result.policy, { mode: 'manual', method: 'host', autoStart: false });
  assert.equal(result.fallback, true);
});
