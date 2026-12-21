import crypto from 'node:crypto';
import path from 'node:path';
import {
  SowaConfigError,
  loadSowaConfig,
  parseTemplate,
  validateSowaConfigObject,
} from '../config.mjs';
import { SliceError } from './errors.mjs';

const RESERVED_ENV_KEYS = new Set(['LOOPBACK_IP', 'COMPOSE_PROJECT_NAME']);

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const mapConfigError = (err) => {
  if (err instanceof SowaConfigError) {
    return new SliceError(err.message, { code: err.code, details: err.details });
  }
  return err;
};

export function validateConfigObject(raw) {
  let config;
  try {
    config = validateSowaConfigObject(raw);
  } catch (err) {
    throw mapConfigError(err);
  }
  return { worktree: config.worktree, sandbox: config.sandbox };
}

const hasEnvValue = (env, name) =>
  env !== null && typeof env === 'object' && env[name] !== undefined;

const assertTemplateEnvAvailable = (config, env) => {
  for (const [key, template] of Object.entries(config.sandbox.env)) {
    let variables;
    try {
      variables = parseTemplate(template, `sandbox.env.${key}`);
    } catch (err) {
      throw mapConfigError(err);
    }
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

  let config;
  try {
    config = loadSowaConfig(mainRoot);
  } catch (err) {
    throw mapConfigError(err);
  }

  if (config.sandbox.enabled) {
    assertTemplateEnvAvailable(config, opts.env ?? process.env);
  }
  return { filePresent: config.filePresent, worktree: config.worktree, sandbox: config.sandbox };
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

    try {
      parseTemplate(template, `sandbox.env.${key}`);
    } catch (err) {
      throw mapConfigError(err);
    }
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
