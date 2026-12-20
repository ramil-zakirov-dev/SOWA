import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SliceError } from './errors.mjs';

const RESERVED_ENV_KEYS = new Set(['LOOPBACK_IP', 'COMPOSE_PROJECT_NAME']);
const TEARDOWN_MODES = new Set(['volumes', 'containers', 'none']);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertPlainObject = (value, label) => {
  if (!isPlainObject(value)) {
    throw new SliceError(`Configuration field "${label}" must be a JSON object`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
};

const assertKnownKeys = (obj, allowed, label) => {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const fullKey = label ? `${label}.${key}` : key;
    throw new SliceError(`Unknown configuration key "${fullKey}"`, {
      code: 'CONFIG_UNKNOWN_KEY',
      details: { key: fullKey },
    });
  }
};

const defaultConfig = () => ({
  worktree: { enabled: false, copy: [] },
  sandbox: {
    enabled: false,
    runtime: 'wsl-podman',
    wslDistro: null,
    composeFile: 'docker-compose.yml',
    healthService: null,
    healthTimeout: 60,
    env: {},
    teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
  },
});

const parseTemplate = (template, context) => {
  const variables = [];

  for (let i = 0; i < template.length; ) {
    const ch = template[i];

    if (ch === '$' && template[i + 1] === '{') {
      const end = template.indexOf('}', i + 2);
      if (end === -1) {
        throw new SliceError(
          `Unterminated template expression in ${context}; expected \${VAR}`,
          { code: 'TEMPLATE_INVALID', details: { context } },
        );
      }
      const name = template.slice(i + 2, end);
      if (!ENV_VAR_PATTERN.test(name)) {
        throw new SliceError(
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
        throw new SliceError(
          `Unterminated template token in ${context}; allowed tokens are {ip} and {project}`,
          { code: 'TEMPLATE_INVALID', details: { context } },
        );
      }
      const token = template.slice(i + 1, end);
      if (token !== 'ip' && token !== 'project') {
        throw new SliceError(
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
    throw new SliceError(`Configuration field "${label}" must be a boolean`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

const readNullableString = (value, fallback, label) => {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new SliceError(`Configuration field "${label}" must be a non-empty string or null`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

const clampNonEmptyString = (value, fallback, label) => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError(`Configuration field "${label}" must be a non-empty string`, {
      code: 'CONFIG_INVALID',
      details: { field: label },
    });
  }
  return value;
};

export function validateConfigObject(raw) {
  if (!isPlainObject(raw)) {
    throw new SliceError('Configuration must be a JSON object', {
      code: 'CONFIG_INVALID',
    });
  }
  assertKnownKeys(raw, ['worktree', 'sandbox'], '');

  const rawWorktree = raw.worktree === undefined ? {} : raw.worktree;
  assertPlainObject(rawWorktree, 'worktree');
  assertKnownKeys(rawWorktree, ['enabled', 'copy'], 'worktree');

  const worktreeEnabled = readBoolean(rawWorktree.enabled, false, 'worktree.enabled');
  let copy = [];
  if (rawWorktree.copy !== undefined) {
    if (!Array.isArray(rawWorktree.copy)) {
      throw new SliceError('Configuration field "worktree.copy" must be an array of paths', {
        code: 'CONFIG_INVALID',
        details: { field: 'worktree.copy' },
      });
    }
    copy = rawWorktree.copy.map((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0 || item.includes('\0')) {
        throw new SliceError(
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
    ],
    'sandbox',
  );

  const sandboxEnabled = readBoolean(rawSandbox.enabled, false, 'sandbox.enabled');

  const runtime = rawSandbox.runtime === undefined ? 'wsl-podman' : rawSandbox.runtime;
  if (runtime !== 'wsl-podman') {
    throw new SliceError(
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

  let healthTimeout = 60;
  if (rawSandbox.health_timeout !== undefined) {
    const value = rawSandbox.health_timeout;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new SliceError(
        'Configuration field "sandbox.health_timeout" must be a positive number of seconds',
        { code: 'CONFIG_INVALID', details: { field: 'sandbox.health_timeout' } },
      );
    }
    healthTimeout = value;
  }

  const env = {};
  if (rawSandbox.env !== undefined) {
    if (!isPlainObject(rawSandbox.env)) {
      throw new SliceError('Configuration field "sandbox.env" must be an object of strings', {
        code: 'CONFIG_INVALID',
        details: { field: 'sandbox.env' },
      });
    }
    for (const [key, value] of Object.entries(rawSandbox.env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new SliceError(
          `Configuration field "sandbox.env" has invalid variable name "${key}"`,
          { code: 'CONFIG_INVALID', details: { field: 'sandbox.env', key } },
        );
      }
      if (RESERVED_ENV_KEYS.has(key.toUpperCase())) {
        throw new SliceError(
          `Configuration field "sandbox.env.${key}" is reserved and cannot be declared`,
          { code: 'CONFIG_RESERVED_ENV', details: { key } },
        );
      }
      if (typeof value !== 'string') {
        throw new SliceError(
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
    throw new SliceError(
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
    throw new SliceError(
      `Configuration field "sandbox.teardown.on_failed" must be one of volumes, containers, none`,
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.teardown.on_failed' } },
    );
  }

  if (sandboxEnabled && !worktreeEnabled) {
    throw new SliceError(
      'Configuration field "sandbox.enabled" requires "worktree.enabled": true',
      { code: 'CONFIG_INVALID', details: { field: 'sandbox.enabled' } },
    );
  }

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
    },
  };
}

const hasEnvValue = (env, name) =>
  env !== null && typeof env === 'object' && env[name] !== undefined;

const assertTemplateEnvAvailable = (config, env) => {
  for (const [key, template] of Object.entries(config.sandbox.env)) {
    const variables = parseTemplate(template, `sandbox.env.${key}`);
    for (const name of variables) {
      if (hasEnvValue(env, name)) continue;
      throw new SliceError(
        `sandbox.env.${key} references missing environment variable ${name}`,
        { code: 'CONFIG_MISSING_ENV', details: { key, variable: name } },
      );
    }
  }
};

export function loadConfig(mainRoot, opts = {}) {
  if (typeof mainRoot !== 'string' || mainRoot.trim().length === 0) {
    throw new SliceError('loadConfig requires a repository root path', {
      code: 'INVALID_REPO_ROOT',
    });
  }

  const configPath = path.join(mainRoot, '.sowa', 'config.json');
  let rawText;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { filePresent: false, ...defaultConfig() };
    }
    throw new SliceError(
      `Failed to read configuration file "${configPath}": ${err.message}`,
      { code: 'CONFIG_READ_FAILED', details: { path: configPath } },
    );
  }

  let raw;
  try {
    raw = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new SliceError(
      `Invalid JSON in configuration file "${configPath}": ${err.message}`,
      { code: 'CONFIG_PARSE_ERROR', details: { path: configPath } },
    );
  }

  const config = validateConfigObject(raw);
  if (config.sandbox.enabled) {
    assertTemplateEnvAvailable(config, opts.env ?? process.env);
  }
  return { filePresent: true, ...config };
}

const extractSandboxTemplates = (sandboxConfig) => {
  if (!isPlainObject(sandboxConfig)) {
    throw new SliceError('sandbox configuration must be an object', {
      code: 'CONFIG_INVALID',
    });
  }
  if (isPlainObject(sandboxConfig.sandbox)) {
    return isPlainObject(sandboxConfig.sandbox.env) ? sandboxConfig.sandbox.env : {};
  }
  return isPlainObject(sandboxConfig.env) ? sandboxConfig.env : {};
};

export function renderEnv(sandboxConfig, { ip, project, env = process.env } = {}) {
  if (typeof ip !== 'string' || ip.length === 0) {
    throw new SliceError('renderEnv requires a non-empty ip address', {
      code: 'TEMPLATE_INVALID',
    });
  }
  if (typeof project !== 'string' || project.length === 0) {
    throw new SliceError('renderEnv requires a non-empty project name', {
      code: 'TEMPLATE_INVALID',
    });
  }
  if (env === null || typeof env !== 'object') {
    throw new SliceError('renderEnv requires an environment object', {
      code: 'TEMPLATE_INVALID',
    });
  }

  const templates = extractSandboxTemplates(sandboxConfig);
  const result = {
    ...env,
    LOOPBACK_IP: ip,
    COMPOSE_PROJECT_NAME: project,
  };

  for (const [key, template] of Object.entries(templates)) {
    if (RESERVED_ENV_KEYS.has(key.toUpperCase())) {
      throw new SliceError(`sandbox.env.${key} is reserved and cannot be declared`, {
        code: 'CONFIG_RESERVED_ENV',
        details: { key },
      });
    }
    if (typeof template !== 'string') {
      throw new SliceError(`sandbox.env.${key} must be a string template`, {
        code: 'CONFIG_INVALID',
        details: { key },
      });
    }

    parseTemplate(template, `sandbox.env.${key}`);
    const expanded = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
      const value = env[name];
      if (value === undefined) {
        throw new SliceError(
          `sandbox.env.${key} references missing environment variable ${name}`,
          { code: 'CONFIG_MISSING_ENV', details: { key, variable: name } },
        );
      }
      return String(value);
    });
    const rendered = expanded.replace(/\{(ip|project)\}/g, (_match, name) =>
      name === 'ip' ? ip : project,
    );
    result[key] = rendered;
  }

  return result;
}

export function canonicalSliceId(input) {
  if (typeof input !== 'string') {
    throw new SliceError('Slice id must be a string', {
      code: 'INVALID_SLICE_ID',
    });
  }

  const normalized = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized) {
    throw new SliceError(`Slice id "${input}" is invalid after normalization`, {
      code: 'INVALID_SLICE_ID',
    });
  }

  if (normalized.length <= 48) {
    return normalized;
  }

  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8);
  const prefix = normalized.slice(0, 39).replace(/-+$/, '');
  return `${prefix}-${hash}`;
}

export function repoHash(mainRoot) {
  if (typeof mainRoot !== 'string' || mainRoot.trim().length === 0) {
    throw new SliceError('Repository root must be a non-empty path', {
      code: 'INVALID_REPO_ROOT',
    });
  }

  let resolved = path.resolve(mainRoot).replace(/\\/g, '/');
  resolved = resolved.replace(/\/+$/, '');
  if (!resolved) resolved = '/';
  const canonical = resolved.toLowerCase();
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 8);
}

export function composeProjectName(sliceId, mainRoot) {
  const slice = canonicalSliceId(sliceId);
  return `sowa-${slice}-${repoHash(mainRoot)}`;
}
