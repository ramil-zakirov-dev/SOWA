import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  DEFAULT_COMPACTION,
  DEFAULT_EXECUTION,
  DEFAULT_SANDBOX,
  DEFAULT_SUBAGENTS,
  DEFAULT_WORKTREE,
  SowaConfigError,
  loadSowaConfig,
  parseTemplate,
  validateSowaConfigObject,
} from '../../scripts/config.mjs';
import {
  loadConfig,
  validateConfigObject,
} from '../../scripts/slice/config.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-shared-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeConfig = (root, rawText) => {
  const dir = path.join(root, '.sowa');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.json'), rawText, 'utf8');
};

const assertSowaConfigError = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SowaConfigError);
    assert.equal(err.name, 'SowaConfigError');
    assert.equal(typeof err.code, 'string');
    assert.ok(err.code.length > 0);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const assertSliceError = (fn, pattern, expectedCode) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (expectedCode) assert.equal(err.code, expectedCode);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const expectedSandboxDefaults = {
  enabled: false,
  runtime: 'wsl-podman',
  wslDistro: null,
  composeFile: 'docker-compose.yml',
  healthService: null,
  healthTimeout: 60,
  env: {},
  teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
  preStart: null,
  allowMutableImages: false,
};

test('loadSowaConfig returns defaults when config file is missing', (t) => {
  const root = makeTempRoot(t);
  const config = loadSowaConfig(root);

  assert.equal(config.filePresent, false);
  assert.deepEqual(config.worktree, { enabled: false, copy: [] });
  assert.deepEqual(config.sandbox, expectedSandboxDefaults);
  assert.deepEqual(config.compaction, { mode: 'manual', method: 'host' });
  assert.deepEqual(config.execution, { autoStart: false });
  assert.deepEqual(config.subagents, DEFAULT_SUBAGENTS);

  assert.deepEqual(DEFAULT_WORKTREE, { enabled: false, copy: [] });
  assert.deepEqual(DEFAULT_SANDBOX, expectedSandboxDefaults);
  assert.deepEqual(DEFAULT_COMPACTION, { mode: 'manual', method: 'host' });
  assert.deepEqual(DEFAULT_EXECUTION, { autoStart: false });
});

test('loadSowaConfig normalizes compaction and execution sections to camelCase', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: true },
    }),
  );

  const config = loadSowaConfig(root);
  assert.equal(config.filePresent, true);
  assert.deepEqual(config.worktree, { enabled: false, copy: [] });
  assert.deepEqual(config.sandbox, expectedSandboxDefaults);
  assert.deepEqual(config.compaction, { mode: 'auto', method: 'host' });
  assert.deepEqual(config.execution, { autoStart: true });
});

test('validateSowaConfigObject applies defaults for empty and partial sections', () => {
  const emptySections = validateSowaConfigObject({ compaction: {}, execution: {} });
  assert.deepEqual(emptySections.compaction, { mode: 'manual', method: 'host' });
  assert.deepEqual(emptySections.execution, { autoStart: false });

  const partialCompaction = validateSowaConfigObject({
    compaction: { mode: 'auto' },
  });
  assert.deepEqual(partialCompaction.compaction, { mode: 'auto', method: 'host' });
  assert.deepEqual(partialCompaction.execution, { autoStart: false });

  const partialExecution = validateSowaConfigObject({
    compaction: { mode: 'auto' },
    execution: { auto_start: false },
  });
  assert.deepEqual(partialExecution.compaction, { mode: 'auto', method: 'host' });
  assert.deepEqual(partialExecution.execution, { autoStart: false });

  const offMode = validateSowaConfigObject({ compaction: { mode: 'off' } });
  assert.deepEqual(offMode.compaction, { mode: 'off', method: 'host' });
  assert.deepEqual(offMode.execution, { autoStart: false });

  const full = validateSowaConfigObject({
    worktree: { enabled: true },
    sandbox: { enabled: true },
    compaction: { mode: 'auto', method: 'host' },
    execution: { auto_start: true },
  });
  assert.equal(full.worktree.enabled, true);
  assert.equal(full.sandbox.enabled, true);
  assert.deepEqual(full.compaction, { mode: 'auto', method: 'host' });
  assert.deepEqual(full.execution, { autoStart: true });
});

test('rejects unknown keys and malformed compaction or execution sections', () => {
  const cases = [
    [{ compaction: { mode: 'auto', delivery: 'queue' } }, /unknown.*compaction\.delivery/i],
    [{ execution: { auto_start: false, extra: true } }, /unknown.*execution\.extra/i],
    [{ compaction: { mode: 'never' } }, /compaction\.mode/],
    [{ compaction: { mode: 42 } }, /compaction\.mode/],
    [{ compaction: { mode: null } }, /compaction\.mode/],
    [{ compaction: { method: 'sowa' } }, /compaction\.method/],
    [{ compaction: { method: 7 } }, /compaction\.method/],
    [{ execution: { auto_start: 'true' } }, /execution\.auto_start/],
    [{ execution: { auto_start: 1 } }, /execution\.auto_start/],
    [{ execution: { auto_start: null } }, /execution\.auto_start/],
    [{ compaction: [] }, /compaction/],
    [{ compaction: null }, /compaction/],
    [{ compaction: 'auto' }, /compaction/],
    [{ execution: [] }, /execution/],
    [{ execution: null }, /execution/],
    [{ execution: true }, /execution/],
  ];

  for (const [raw, pattern] of cases) {
    assertSowaConfigError(() => validateSowaConfigObject(raw), pattern);
  }
});

test('rejects execution.auto_start true unless compaction.mode is auto', () => {
  const invalid = [
    { execution: { auto_start: true } },
    { compaction: { mode: 'manual' }, execution: { auto_start: true } },
    { compaction: { mode: 'off' }, execution: { auto_start: true } },
  ];

  for (const raw of invalid) {
    assert.throws(
      () => validateSowaConfigObject(raw),
      (err) => {
        assert.ok(err instanceof SowaConfigError);
        assert.equal(err.name, 'SowaConfigError');
        assert.equal(err.code, 'CONFIG_INVALID');
        assert.match(err.message, /auto_start/);
        assert.match(err.message, /compaction\.mode/);
        return true;
      },
    );
  }

  assert.deepEqual(
    validateSowaConfigObject({
      compaction: { mode: 'auto' },
      execution: { auto_start: true },
    }).execution,
    { autoStart: true },
  );
});

test('loadSowaConfig maps JSON parse errors and read errors to typed config errors', (t) => {
  const parseRoot = makeTempRoot(t);
  writeConfig(parseRoot, '{"compaction": ');
  const configPath = path.join(parseRoot, '.sowa', 'config.json');

  assert.throws(
    () => loadSowaConfig(parseRoot),
    (err) => {
      assert.ok(err instanceof SowaConfigError);
      assert.equal(err.name, 'SowaConfigError');
      assert.equal(err.code, 'CONFIG_PARSE_ERROR');
      assert.match(err.message, /Invalid JSON in configuration file/);
      assert.ok(err.message.includes(configPath));
      assert.equal(err.details.path, configPath);
      return true;
    },
  );

  const readRoot = makeTempRoot(t);
  const readConfigPath = path.join(readRoot, '.sowa', 'config.json');
  fs.mkdirSync(readConfigPath, { recursive: true });

  assert.throws(
    () => loadSowaConfig(readRoot),
    (err) => {
      assert.ok(err instanceof SowaConfigError);
      assert.equal(err.name, 'SowaConfigError');
      assert.equal(err.code, 'CONFIG_READ_FAILED');
      assert.match(err.message, /Failed to read configuration file/);
      assert.ok(err.message.includes(readConfigPath));
      assert.equal(err.details.path, readConfigPath);
      return true;
    },
  );
});

test('loadSowaConfig does not require sandbox environment variables', (t) => {
  const root = makeTempRoot(t);
  const variableName = 'SOWA_TEST_UNSET_SANDBOX_VAR';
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
      execution: { auto_start: true },
    }),
  );

  const config = loadSowaConfig(root);
  assert.equal(config.filePresent, true);
  assert.equal(config.sandbox.env.dsn, `postgresql://\${${variableName}}@{ip}:5432/db`);
  assert.deepEqual(config.compaction, { mode: 'auto', method: 'host' });
  assert.deepEqual(config.execution, { autoStart: true });
});

test('parseTemplate validates ${VAR} and {ip}/{project} tokens', () => {
  assert.deepEqual(parseTemplate('postgres://${USER}@{ip}/{project}', 'test.env'), ['USER']);
  assertSowaConfigError(() => parseTemplate('value-{unknown}', 'test.env'), /unknown/);
  assertSowaConfigError(() => parseTemplate('value-${MISSING', 'test.env'), /template/i);
});

test('slice loadConfig keeps exact shape and slice-only sandbox env preflight', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      worktree: { enabled: true },
      sandbox: { enabled: true, env: { tag: '${TAG}-{ip}' } },
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: true },
    }),
  );

  const loaded = loadConfig(root, { env: { TAG: 'local' } });
  assert.deepEqual(Object.keys(loaded).sort(), ['filePresent', 'sandbox', 'worktree']);
  assert.equal(loaded.filePresent, true);
  assert.deepEqual(loaded.worktree, { enabled: true, copy: [] });
  assert.equal(loaded.sandbox.enabled, true);
  assert.equal(loaded.sandbox.env.tag, '${TAG}-{ip}');

  const validated = validateConfigObject({
    compaction: { mode: 'auto' },
    execution: { auto_start: true },
  });
  assert.deepEqual(Object.keys(validated).sort(), ['sandbox', 'worktree']);

  assertSliceError(
    () => loadConfig(root, { env: {} }),
    /TAG/,
    'CONFIG_MISSING_ENV',
  );
});

test('slice config still fails closed with SliceError on invalid compaction or execution', (t) => {
  const root = makeTempRoot(t);
  writeConfig(
    root,
    JSON.stringify({
      compaction: { mode: 'auto' },
      execution: { auto_start: true },
    }),
  );
  assert.equal(loadConfig(root).filePresent, true);

  const invalidRoot = makeTempRoot(t);
  writeConfig(
    invalidRoot,
    JSON.stringify({
      compaction: { mode: 'bogus' },
    }),
  );
  assertSliceError(
    () => loadConfig(invalidRoot),
    /compaction\.mode/,
    'CONFIG_INVALID',
  );

  const dependencyRoot = makeTempRoot(t);
  writeConfig(
    dependencyRoot,
    JSON.stringify({
      execution: { auto_start: true },
    }),
  );
  assertSliceError(
    () => loadConfig(dependencyRoot),
    /auto_start/,
    'CONFIG_INVALID',
  );

  assertSliceError(
    () => validateConfigObject({ compaction: { mode: 'auto', extra: true } }),
    /unknown.*compaction\.extra/i,
    'CONFIG_UNKNOWN_KEY',
  );
});
