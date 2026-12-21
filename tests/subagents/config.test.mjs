import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  DEFAULT_SUBAGENTS,
  MAX_SHELL_TIMEOUT_MS,
  SowaConfigError,
  loadSowaConfig,
  validateSowaConfigObject,
} from '../../scripts/config.mjs';
import {
  loadConfig,
  validateConfigObject,
} from '../../scripts/slice/config.mjs';
import { resolvePolicyForDirectory } from '../../scripts/compaction/policy.mjs';

const makeTempRoot = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sowa-subagents-config-'));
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
    },
  };
};

const assertConfigError = (fn, { code = 'CONFIG_INVALID', field, pattern }) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SowaConfigError);
    assert.equal(err.name, 'SowaConfigError');
    assert.equal(err.code, code);
    if (field !== undefined) {
      assert.ok(
        err.message.includes(field),
        `expected message "${err.message}" to include "${field}"`,
      );
      assert.equal(err.details?.field ?? err.details?.key, field);
    }
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

test('exposes frozen shell timeout defaults and ceiling', (t) => {
  assert.equal(MAX_SHELL_TIMEOUT_MS, 3600000);
  assert.deepEqual(DEFAULT_SUBAGENTS, {
    shellTimeout: {
      maxTimeoutMs: 3600000,
      defaultTimeoutMs: 3600000,
      rules: [],
    },
  });
  assert.equal(Object.isFrozen(DEFAULT_SUBAGENTS), true);
  assert.equal(Object.isFrozen(DEFAULT_SUBAGENTS.shellTimeout), true);
  assert.equal(Object.isFrozen(DEFAULT_SUBAGENTS.shellTimeout.rules), true);

  const validated = validateSowaConfigObject({});
  assert.deepEqual(validated.subagents, DEFAULT_SUBAGENTS);

  const root = makeTempRoot(t);
  const loaded = loadSowaConfig(root);
  assert.equal(loaded.filePresent, false);
  assert.deepEqual(loaded.subagents, DEFAULT_SUBAGENTS);
});

test('validateSowaConfigObject normalizes valid subagents.shell_timeout sections', () => {
  const config = validateSowaConfigObject({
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

  assert.deepEqual(config.subagents, {
    shellTimeout: {
      maxTimeoutMs: 1800000,
      defaultTimeoutMs: 600000,
      rules: [
        { pattern: '^npm test(?:\\s|$)', flags: '', timeoutMs: 900000 },
        { pattern: 'playwright', flags: 'i', timeoutMs: 1200000 },
      ],
    },
  });

  const loweredDefault = validateSowaConfigObject({
    subagents: { shell_timeout: { max_timeout_ms: 1800000 } },
  });
  assert.deepEqual(loweredDefault.subagents.shellTimeout, {
    maxTimeoutMs: 1800000,
    defaultTimeoutMs: 1800000,
    rules: [],
  });

  const acceptedFlags = validateSowaConfigObject({
    subagents: {
      shell_timeout: {
        rules: [{ pattern: 'NO_COLOR', flags: 'ims', timeout_ms: 3600000 }],
      },
    },
  });
  assert.deepEqual(acceptedFlags.subagents.shellTimeout.rules[0], {
    pattern: 'NO_COLOR',
    flags: 'ims',
    timeoutMs: 3600000,
  });
});

test('validateSowaConfigObject rejects non-object subagents containers', () => {
  for (const value of [null, [], 'strict', true, 7]) {
    assertConfigError(() => validateSowaConfigObject({ subagents: value }), {
      field: 'subagents',
    });
  }

  for (const value of [null, [], 'strict', true, 7]) {
    assertConfigError(
      () => validateSowaConfigObject({ subagents: { shell_timeout: value } }),
      { field: 'subagents.shell_timeout' },
    );
  }

  for (const value of [null, [], 'strict', true, 7]) {
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { rules: [value] } },
        }),
      { field: 'subagents.shell_timeout.rules[0]' },
    );
  }
});

test('validateSowaConfigObject rejects unknown subagents keys', () => {
  const cases = [
    [{ subagents: { extra: true } }, 'subagents.extra'],
    [
      { subagents: { shell_timeout: { extra: true } } },
      'subagents.shell_timeout.extra',
    ],
    [
      {
        subagents: {
          shell_timeout: {
            rules: [{ pattern: 'npm test', timeout_ms: 1000, extra: true }],
          },
        },
      },
      'subagents.shell_timeout.rules[0].extra',
    ],
  ];

  for (const [raw, field] of cases) {
    assertConfigError(() => validateSowaConfigObject(raw), {
      code: 'CONFIG_UNKNOWN_KEY',
      field,
    });
  }
});

test('validateSowaConfigObject rejects invalid subagents timeout bounds', () => {
  for (const value of [0, -1, 1.5, '3600000', 3600001, null, true]) {
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { max_timeout_ms: value } },
        }),
      { field: 'subagents.shell_timeout.max_timeout_ms' },
    );
  }

  for (const value of [0, 1.5, '5', null, true]) {
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { default_timeout_ms: value } },
        }),
      { field: 'subagents.shell_timeout.default_timeout_ms' },
    );
  }

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: {
          shell_timeout: { max_timeout_ms: 1800000, default_timeout_ms: 1800001 },
        },
      }),
    { field: 'subagents.shell_timeout.default_timeout_ms' },
  );

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: { shell_timeout: { default_timeout_ms: 3600001 } },
      }),
    { field: 'subagents.shell_timeout.default_timeout_ms' },
  );
});

test('validateSowaConfigObject rejects non-array rules', () => {
  for (const value of [null, {}, 'rules', true, 7]) {
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { rules: value } },
        }),
      { field: 'subagents.shell_timeout.rules' },
    );
  }
});

test('validateSowaConfigObject rejects invalid rule patterns and regexes', () => {
  const invalidPatterns = [
    undefined,
    null,
    5,
    '',
    '   ',
    'bad\npattern',
    'bad\rpattern',
    'bad\0pattern',
    'bad\u001fpattern',
    'bad\u007fpattern',
    'bad\u2028pattern',
    'bad\u2029pattern',
    '\t',
  ];

  for (const pattern of invalidPatterns) {
    const rule = { pattern, timeout_ms: 1000 };
    if (pattern === undefined) delete rule.pattern;
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { rules: [rule] } },
        }),
      { field: 'subagents.shell_timeout.rules[0].pattern' },
    );
  }

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: {
          shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
        },
      }),
    { field: 'subagents.shell_timeout.rules[0].pattern' },
  );

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: {
          shell_timeout: {
            rules: [
              { pattern: 'npm test', timeout_ms: 1000 },
              { pattern: '(', timeout_ms: 1000 },
            ],
          },
        },
      }),
    { field: 'subagents.shell_timeout.rules[1].pattern' },
  );
});

test('validateSowaConfigObject rejects invalid rule flags', () => {
  for (const flags of ['g', 'y', 'x', 'ii', 'mm', 'ss', 'u', 'gi', 5, null, ['i']]) {
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: {
            shell_timeout: {
              rules: [{ pattern: 'npm test', flags, timeout_ms: 1000 }],
            },
          },
        }),
      { field: 'subagents.shell_timeout.rules[0].flags' },
    );
  }
});

test('validateSowaConfigObject rejects invalid rule timeouts', () => {
  for (const timeout of [undefined, 0, -1, 1.5, '5', null, true]) {
    const rule = { pattern: 'npm test' };
    if (timeout !== undefined) rule.timeout_ms = timeout;
    assertConfigError(
      () =>
        validateSowaConfigObject({
          subagents: { shell_timeout: { rules: [rule] } },
        }),
      { field: 'subagents.shell_timeout.rules[0].timeout_ms' },
    );
  }

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: {
          shell_timeout: {
            max_timeout_ms: 1800000,
            rules: [{ pattern: 'npm test', timeout_ms: 1800001 }],
          },
        },
      }),
    { field: 'subagents.shell_timeout.rules[0].timeout_ms' },
  );

  assertConfigError(
    () =>
      validateSowaConfigObject({
        subagents: {
          shell_timeout: {
            rules: [{ pattern: 'npm test', timeout_ms: 3600001 }],
          },
        },
      }),
    { field: 'subagents.shell_timeout.rules[0].timeout_ms' },
  );
});

test('loadSowaConfig returns normalized subagents and rejects invalid subagents', (t) => {
  const validRoot = makeTempRoot(t);
  writeConfig(validRoot, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        default_timeout_ms: 600000,
        rules: [{ pattern: 'playwright', flags: 'i', timeout_ms: 1200000 }],
      },
    },
  });

  const config = loadSowaConfig(validRoot);
  assert.equal(config.filePresent, true);
  assert.deepEqual(config.subagents, {
    shellTimeout: {
      maxTimeoutMs: 1800000,
      defaultTimeoutMs: 600000,
      rules: [{ pattern: 'playwright', flags: 'i', timeoutMs: 1200000 }],
    },
  });

  const invalidConfigs = [
    {
      subagents: {
        shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
      },
    },
    { subagents: { shell_timeout: { max_timeout_ms: 0 } } },
  ];
  for (const raw of invalidConfigs) {
    const root = makeTempRoot(t);
    writeConfig(root, raw);
    assert.throws(
      () => loadSowaConfig(root),
      (err) => {
        assert.ok(err instanceof SowaConfigError);
        assert.equal(err.code, 'CONFIG_INVALID');
        assert.match(err.message, /subagents\.shell_timeout/);
        return true;
      },
    );
  }
});

test('slice config wrappers keep exact shape for valid subagents and map invalid subagents errors', (t) => {
  const root = makeTempRoot(t);
  writeConfig(root, {
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        rules: [{ pattern: 'npm test', timeout_ms: 900000 }],
      },
    },
  });

  const loaded = loadConfig(root);
  assert.deepEqual(Object.keys(loaded).sort(), [
    'filePresent',
    'sandbox',
    'worktree',
  ]);
  assert.equal(loaded.filePresent, true);

  const validated = validateConfigObject({
    subagents: {
      shell_timeout: {
        rules: [{ pattern: 'npm test', timeout_ms: 900000 }],
      },
    },
  });
  assert.deepEqual(Object.keys(validated).sort(), ['sandbox', 'worktree']);

  assert.throws(
    () =>
      validateConfigObject({
        subagents: {
          shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.name, 'SliceError');
      assert.equal(err.code, 'CONFIG_INVALID');
      assert.match(err.message, /subagents\.shell_timeout/);
      assert.equal(err.details?.field, 'subagents.shell_timeout.rules[0].pattern');
      return true;
    },
  );
});

test('resolvePolicyForDirectory falls back on invalid subagents and accepts valid subagents', (t) => {
  const invalidConfigs = [
    {
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: true },
      subagents: {
        shell_timeout: { rules: [{ pattern: '(', timeout_ms: 1000 }] },
      },
    },
    {
      compaction: { mode: 'auto', method: 'host' },
      execution: { auto_start: true },
      subagents: {
        shell_timeout: {
          max_timeout_ms: 1800000,
          default_timeout_ms: 1800001,
        },
      },
    },
  ];

  for (const raw of invalidConfigs) {
    const root = makeTempRoot(t);
    writeConfig(root, raw);
    const { warnings, logger } = makeLogger();

    const result = resolvePolicyForDirectory(root, { logger });

    assert.equal(result.root, path.resolve(root));
    assert.deepEqual(result.policy, {
      mode: 'manual',
      method: 'host',
      autoStart: false,
    });
    assert.equal(result.fallback, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^\[sowa\]/);
  }

  const validRoot = makeTempRoot(t);
  writeConfig(validRoot, {
    compaction: { mode: 'auto', method: 'host' },
    execution: { auto_start: true },
    subagents: {
      shell_timeout: {
        max_timeout_ms: 1800000,
        default_timeout_ms: 600000,
        rules: [{ pattern: 'npm test', flags: 'i', timeout_ms: 900000 }],
      },
    },
  });
  const { warnings, logger } = makeLogger();

  const result = resolvePolicyForDirectory(validRoot, { logger });

  assert.equal(result.root, path.resolve(validRoot));
  assert.deepEqual(result.policy, {
    mode: 'auto',
    method: 'host',
    autoStart: true,
  });
  assert.equal(result.fallback, false);
  assert.deepEqual(warnings, []);
});
