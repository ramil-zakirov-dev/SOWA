import fs from 'node:fs';
import path from 'node:path';

const RESERVED_ENV_KEYS = new Set(['LOOPBACK_IP', 'COMPOSE_PROJECT_NAME']);
const TEARDOWN_MODES = new Set(['volumes', 'containers', 'none']);
const COMPACTION_MODES = new Set(['manual', 'auto', 'off']);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SHELL_TIMEOUT_FLAGS = new Set(['i', 'm', 's']);
const SHELL_TIMEOUT_PATTERN_FORBIDDEN = /[\u0000-\u001f\u007f\u2028\u2029]/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/;

export class SowaConfigError extends Error {
  constructor(message, options = {}, details) {
    super(message);
    this.name = 'SowaConfigError';

    let code = 'CONFIG_ERROR';
    let resolvedDetails = details;

    if (typeof options === 'string') {
      code = options;
    } else if (options && typeof options === 'object') {
      if (typeof options.code === 'string' && options.code.length > 0) {
        code = options.code;
      }
      if (details === undefined && 'details' in options) {
        resolvedDetails = options.details;
      }
    }

    this.code = code;
    this.details = resolvedDetails;
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, SowaConfigError);
    }
  }
}

const deepFreeze = (value) => {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
};

export const DEFAULT_WORKTREE = deepFreeze({
  enabled: false,
  copy: [],
});

export const DEFAULT_SANDBOX = deepFreeze({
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
});

export const DEFAULT_COMPACTION = deepFreeze({
  mode: 'manual',
  method: 'host',
});

export const DEFAULT_EXECUTION = deepFreeze({
  autoStart: false,
});

export const MAX_SHELL_TIMEOUT_MS = 3600000;

export const DEFAULT_SUBAGENTS = deepFreeze({
  shellTimeout: {
    maxTimeoutMs: MAX_SHELL_TIMEOUT_MS,
    defaultTimeoutMs: MAX_SHELL_TIMEOUT_MS,
    rules: [],
  },
});

const defaultWorktree = () => ({
  enabled: DEFAULT_WORKTREE.enabled,
  copy: [...DEFAULT_WORKTREE.copy],
});

const defaultSandbox = () => ({
  enabled: DEFAULT_SANDBOX.enabled,
  runtime: DEFAULT_SANDBOX.runtime,
  wslDistro: DEFAULT_SANDBOX.wslDistro,
  composeFile: DEFAULT_SANDBOX.composeFile,
  healthService: DEFAULT_SANDBOX.healthService,
  healthTimeout: DEFAULT_SANDBOX.healthTimeout,
  env: { ...DEFAULT_SANDBOX.env },
  teardown: { ...DEFAULT_SANDBOX.teardown },
  preStart: DEFAULT_SANDBOX.preStart,
  allowMutableImages: DEFAULT_SANDBOX.allowMutableImages,
});

const defaultCompaction = () => ({
  mode: DEFAULT_COMPACTION.mode,
  method: DEFAULT_COMPACTION.method,
});

const defaultExecution = () => ({
  autoStart: DEFAULT_EXECUTION.autoStart,
});

const defaultSubagents = () => ({
  shellTimeout: {
    maxTimeoutMs: DEFAULT_SUBAGENTS.shellTimeout.maxTimeoutMs,
    defaultTimeoutMs: DEFAULT_SUBAGENTS.shellTimeout.defaultTimeoutMs,
    rules: [],
  },
});

const defaultConfig = () => ({
  worktree: defaultWorktree(),
  sandbox: defaultSandbox(),
  compaction: defaultCompaction(),
  execution: defaultExecution(),
  subagents: defaultSubagents(),
});

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertPlainObject = (value, label) => {
  if (!isPlainObject(value)) {
    throw new SowaConfigError(`Configuration field "${label}" must be a JSON object`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
};

const assertKnownKeys = (obj, allowed, label) => {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const fullKey = label ? `${label}.${key}` : key;
    throw new SowaConfigError(`Unknown configuration key "${fullKey}"`, {
      code: 'CONFIG_UNKNOWN_KEY',
      details: { key: fullKey },
    });
  }
};

export const parseTemplate = (template, context) => {
  const variables = [];

  for (let i = 0; i < template.length; ) {
    const ch = template[i];

    if (ch === '$' && template[i + 1] === '{') {
      const end = template.indexOf('}', i + 2);
      if (end === -1) {
        throw new SowaConfigError(
          `Unterminated template expression in ${context}; expected \${VAR}`,
          { code: 'TEMPLATE_INVALID', details: { context } },
        );
      }
      const name = template.slice(i + 2, end);
      if (!ENV_VAR_PATTERN.test(name)) {
        throw new SowaConfigError(
          `Invalid template expression "\${${name}}" in ${context}; expected \${VAR}`,
          { code: 'TEMPLATE_INVALID', details: { context, variable: name } },
        );
      }
      variables.push(name);
      i = end + 1;
      continue;
    }

    if (ch === '{') {
      const end = template.indexOf('}', i + 1);
      if (end === -1) {
        throw new SowaConfigError(
          `Unterminated template token in ${context}; allowed tokens are {ip} and {project}`,
          { code: 'TEMPLATE_INVALID', details: { context } },
        );
      }
      const token = template.slice(i + 1, end);
      if (token !== 'ip' && token !== 'project') {
        throw new SowaConfigError(
          `Unknown template token "{${token}}" in ${context}; allowed tokens are {ip} and {project}`,
          { code: 'TEMPLATE_INVALID', details: { context, token } },
        );
      }
      i = end + 1;
      continue;
    }

    i += 1;
  }

  return variables;
};

const readBoolean = (value, fallback, label) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new SowaConfigError(`Configuration field "${label}" must be a boolean`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

const readNullableString = (value, fallback, label) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SowaConfigError(`Configuration field "${label}" must be a non-empty string or null`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

const readPreStart = (value) => {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw new SowaConfigError(
      'Configuration field "sandbox.pre_start" must be a non-empty single-line string or null',
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.pre_start' } },
    );
  }
  return value;
};

const clampNonEmptyString = (value, fallback, label) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SowaConfigError(`Configuration field "${label}" must be a non-empty string`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

const readIntegerInRange = (value, min, max, label) => {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new SowaConfigError(
      `Configuration field "${label}" must be an integer between ${min} and ${max}`,
      { code: 'CONFIG_INVALID', details: { field: label } },
    );
  }
  return value;
};

const validateShellTimeoutRules = (rawRules, maxTimeoutMs) => {
  if (!Array.isArray(rawRules)) {
    throw new SowaConfigError(
      'Configuration field "subagents.shell_timeout.rules" must be an array',
      {
        code: 'CONFIG_INVALID',
        details: { field: 'subagents.shell_timeout.rules' },
      },
    );
  }

  return rawRules.map((rawRule, index) => {
    const ruleLabel = `subagents.shell_timeout.rules[${index}]`;
    assertPlainObject(rawRule, ruleLabel);
    assertKnownKeys(rawRule, ['pattern', 'flags', 'timeout_ms'], ruleLabel);

    const patternLabel = `${ruleLabel}.pattern`;
    const pattern = rawRule.pattern;
    if (
      typeof pattern !== 'string' ||
      pattern.trim().length === 0 ||
      SHELL_TIMEOUT_PATTERN_FORBIDDEN.test(pattern)
    ) {
      throw new SowaConfigError(
        `Configuration field "${patternLabel}" must be a non-empty single-line string`,
        { code: 'CONFIG_INVALID', details: { field: patternLabel } },
      );
    }

    const flagsLabel = `${ruleLabel}.flags`;
    const flags = rawRule.flags === undefined ? '' : rawRule.flags;
    if (typeof flags !== 'string') {
      throw new SowaConfigError(
        `Configuration field "${flagsLabel}" must be a string containing only unique i, m, s flags`,
        {
          code: 'CONFIG_INVALID',
          details: { field: flagsLabel },
        },
      );
    }
    const usedFlags = new Set();
    for (const flag of flags) {
      if (!SHELL_TIMEOUT_FLAGS.has(flag) || usedFlags.has(flag)) {
        throw new SowaConfigError(
          `Configuration field "${flagsLabel}" must be a string containing only unique i, m, s flags`,
          {
            code: 'CONFIG_INVALID',
            details: { field: flagsLabel },
          },
        );
      }
      usedFlags.add(flag);
    }

    try {
      new RegExp(pattern, flags);
    } catch (err) {
      throw new SowaConfigError(
        `Configuration field "${patternLabel}" must be a valid regular expression: ${err.message}`,
        { code: 'CONFIG_INVALID', details: { field: patternLabel } },
      );
    }

    const timeoutMs = readIntegerInRange(
      rawRule.timeout_ms,
      1,
      maxTimeoutMs,
      `${ruleLabel}.timeout_ms`,
    );

    return { pattern, flags, timeoutMs };
  });
};

export function validateSowaConfigObject(raw) {
  if (!isPlainObject(raw)) {
    throw new SowaConfigError('Configuration must be a JSON object', {
      code: 'CONFIG_INVALID',
    });
  }
  assertKnownKeys(
    raw,
    ['worktree', 'sandbox', 'compaction', 'execution', 'subagents'],
    '',
  );

  const rawWorktree = raw.worktree === undefined ? {} : raw.worktree;
  assertPlainObject(rawWorktree, 'worktree');
  assertKnownKeys(rawWorktree, ['enabled', 'copy'], 'worktree');

  const worktreeEnabled = readBoolean(rawWorktree.enabled, false, 'worktree.enabled');
  let copy = [];
  if (rawWorktree.copy !== undefined) {
    if (!Array.isArray(rawWorktree.copy)) {
      throw new SowaConfigError('Configuration field "worktree.copy" must be an array of paths', {
        code: 'CONFIG_INVALID',
        details: { field: 'worktree.copy' },
      });
    }
    copy = rawWorktree.copy.map((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0 || item.includes('\0')) {
        throw new SowaConfigError(
          `Configuration field "worktree.copy[${index}]" must be a non-empty path`,
          { code: 'CONFIG_INVALID', details: { field: `worktree.copy[${index}]` } },
        );
      }
      return item;
    });
  }

  const rawSandbox = raw.sandbox === undefined ? {} : raw.sandbox;
  assertPlainObject(rawSandbox, 'sandbox');
  assertKnownKeys(
    rawSandbox,
    [
      'enabled',
      'runtime',
      'wsl_distro',
      'compose_file',
      'health_service',
      'health_timeout',
      'env',
      'teardown',
      'pre_start',
      'allow_mutable_images',
    ],
    'sandbox',
  );

  const sandboxEnabled = readBoolean(rawSandbox.enabled, false, 'sandbox.enabled');

  const runtime = rawSandbox.runtime === undefined ? 'wsl-podman' : rawSandbox.runtime;
  if (runtime !== 'wsl-podman') {
    throw new SowaConfigError(
      `Configuration field "sandbox.runtime" only supports "wsl-podman"`,
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.runtime', value: runtime } },
    );
  }

  const wslDistro = readNullableString(rawSandbox.wsl_distro, null, 'sandbox.wsl_distro');
  const composeFile = clampNonEmptyString(
    rawSandbox.compose_file,
    'docker-compose.yml',
    'sandbox.compose_file',
  );
  const healthService = readNullableString(
    rawSandbox.health_service,
    null,
    'sandbox.health_service',
  );
  const preStart = readPreStart(rawSandbox.pre_start);
  const allowMutableImages = readBoolean(
    rawSandbox.allow_mutable_images,
    false,
    'sandbox.allow_mutable_images',
  );

  let healthTimeout = 60;
  if (rawSandbox.health_timeout !== undefined) {
    const value = rawSandbox.health_timeout;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new SowaConfigError(
        'Configuration field "sandbox.health_timeout" must be a positive number of seconds',
        { code: 'CONFIG_INVALID', details: { field: 'sandbox.health_timeout' } },
      );
    }
    healthTimeout = value;
  }

  const env = {};
  if (rawSandbox.env !== undefined) {
    if (!isPlainObject(rawSandbox.env)) {
      throw new SowaConfigError('Configuration field "sandbox.env" must be an object of strings', {
        code: 'CONFIG_INVALID',
        details: { field: 'sandbox.env' },
      });
    }
    for (const [key, value] of Object.entries(rawSandbox.env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new SowaConfigError(
          `Configuration field "sandbox.env" has invalid variable name "${key}"`,
          { code: 'CONFIG_INVALID', details: { field: 'sandbox.env', key } },
        );
      }
      if (RESERVED_ENV_KEYS.has(key.toUpperCase())) {
        throw new SowaConfigError(
          `Configuration field "sandbox.env.${key}" is reserved and cannot be declared`,
          { code: 'CONFIG_RESERVED_ENV', details: { key } },
        );
      }
      if (typeof value !== 'string') {
        throw new SowaConfigError(
          `Configuration field "sandbox.env.${key}" must be a string template`,
          { code: 'CONFIG_INVALID', details: { field: `sandbox.env.${key}` } },
        );
      }
      parseTemplate(value, `sandbox.env.${key}`);
      env[key] = value;
    }
  }

  const rawTeardown = rawSandbox.teardown === undefined ? {} : rawSandbox.teardown;
  assertPlainObject(rawTeardown, 'sandbox.teardown');
  assertKnownKeys(rawTeardown, ['on_verified_closed', 'on_failed'], 'sandbox.teardown');

  const onVerifiedClosed =
    rawTeardown.on_verified_closed === undefined
      ? 'volumes'
      : rawTeardown.on_verified_closed;
  if (!TEARDOWN_MODES.has(onVerifiedClosed)) {
    throw new SowaConfigError(
      `Configuration field "sandbox.teardown.on_verified_closed" must be one of volumes, containers, none`,
      {
        code: 'CONFIG_INVALID',
        details: { field: 'sandbox.teardown.on_verified_closed' },
      },
    );
  }

  const onFailed =
    rawTeardown.on_failed === undefined ? 'containers' : rawTeardown.on_failed;
  if (!TEARDOWN_MODES.has(onFailed)) {
    throw new SowaConfigError(
      `Configuration field "sandbox.teardown.on_failed" must be one of volumes, containers, none`,
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.teardown.on_failed' } },
    );
  }

  if (sandboxEnabled && !worktreeEnabled) {
    throw new SowaConfigError(
      'Configuration field "sandbox.enabled" requires "worktree.enabled": true',
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.enabled' } },
    );
  }

  const rawCompaction = raw.compaction === undefined ? {} : raw.compaction;
  assertPlainObject(rawCompaction, 'compaction');
  assertKnownKeys(rawCompaction, ['mode', 'method'], 'compaction');

  const compactionMode = rawCompaction.mode === undefined ? 'manual' : rawCompaction.mode;
  if (typeof compactionMode !== 'string' || !COMPACTION_MODES.has(compactionMode)) {
    throw new SowaConfigError(
      'Configuration field "compaction.mode" must be one of manual, auto, off',
      {
        code: 'CONFIG_INVALID',
        details: { field: 'compaction.mode', value: compactionMode },
      },
    );
  }

  const compactionMethod = rawCompaction.method === undefined ? 'host' : rawCompaction.method;
  if (compactionMethod !== 'host') {
    throw new SowaConfigError(
      'Configuration field "compaction.method" only supports "host"',
      {
        code: 'CONFIG_INVALID',
        details: { field: 'compaction.method', value: compactionMethod },
      },
    );
  }

  const rawExecution = raw.execution === undefined ? {} : raw.execution;
  assertPlainObject(rawExecution, 'execution');
  assertKnownKeys(rawExecution, ['auto_start'], 'execution');

  const autoStart = readBoolean(rawExecution.auto_start, false, 'execution.auto_start');
  if (autoStart && compactionMode !== 'auto') {
    throw new SowaConfigError(
      'Configuration field "execution.auto_start" requires "compaction.mode": "auto"',
      { code: 'CONFIG_INVALID', details: { field: 'execution.auto_start' } },
    );
  }

  const rawSubagents = raw.subagents === undefined ? {} : raw.subagents;
  assertPlainObject(rawSubagents, 'subagents');
  assertKnownKeys(rawSubagents, ['shell_timeout'], 'subagents');

  const rawShellTimeout =
    rawSubagents.shell_timeout === undefined ? {} : rawSubagents.shell_timeout;
  assertPlainObject(rawShellTimeout, 'subagents.shell_timeout');
  assertKnownKeys(
    rawShellTimeout,
    ['max_timeout_ms', 'default_timeout_ms', 'rules'],
    'subagents.shell_timeout',
  );

  const maxTimeoutMs = readIntegerInRange(
    rawShellTimeout.max_timeout_ms === undefined
      ? MAX_SHELL_TIMEOUT_MS
      : rawShellTimeout.max_timeout_ms,
    1,
    MAX_SHELL_TIMEOUT_MS,
    'subagents.shell_timeout.max_timeout_ms',
  );
  const defaultTimeoutMs = readIntegerInRange(
    rawShellTimeout.default_timeout_ms === undefined
      ? maxTimeoutMs
      : rawShellTimeout.default_timeout_ms,
    1,
    maxTimeoutMs,
    'subagents.shell_timeout.default_timeout_ms',
  );
  const rules = validateShellTimeoutRules(
    rawShellTimeout.rules === undefined ? [] : rawShellTimeout.rules,
    maxTimeoutMs,
  );

  return {
    worktree: { enabled: worktreeEnabled, copy },
    sandbox: {
      enabled: sandboxEnabled,
      runtime,
      wslDistro,
      composeFile,
      healthService,
      healthTimeout,
      env,
      teardown: { onVerifiedClosed, onFailed },
      preStart,
      allowMutableImages,
    },
    compaction: { mode: compactionMode, method: compactionMethod },
    execution: { autoStart },
    subagents: {
      shellTimeout: { maxTimeoutMs, defaultTimeoutMs, rules },
    },
  };
}

export function loadSowaConfig(root) {
  if (typeof root !== 'string' || root.trim().length === 0) {
    throw new SowaConfigError('loadSowaConfig requires a repository root path', {
      code: 'INVALID_REPO_ROOT',
    });
  }

  const configPath = path.join(root, '.sowa', 'config.json');
  let rawText;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { filePresent: false, ...defaultConfig() };
    }
    throw new SowaConfigError(
      `Failed to read configuration file "${configPath}": ${err.message}`,
      { code: 'CONFIG_READ_FAILED', details: { path: configPath } },
    );
  }

  let raw;
  try {
    raw = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new SowaConfigError(
      `Invalid JSON in configuration file "${configPath}": ${err.message}`,
      { code: 'CONFIG_PARSE_ERROR', details: { path: configPath } },
    );
  }

  const config = validateSowaConfigObject(raw);
  return { filePresent: true, ...config };
}
