import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SliceError } from './errors.mjs';
import { portproxyPaths, readJson, withLock, writeJsonAtomic } from './state.mjs';

export const HELPER_VERSION = '1.0.0';
export const portproxyTaskName = 'SOWA-PortProxy-Sync';

const POLL_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_ERROR_DETAIL_LENGTH = 500;
const RULE_KEYS = ['listenAddress', 'listenPort', 'connectAddress', 'connectPort'];
const LISTEN_ADDRESS_PATTERN =
  /^127\.0\.0\.(?:2[0-4][0-9]|25[0-5]|1[0-9]{2}|[1-9][0-9]|[2-9])$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const assertNonEmptyPath = (value, label, code = 'PORTROXY_INVALID_ARGS') => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError(`${label} must be a non-empty path`, {
      code,
      details: { field: label },
    });
  }
  return value;
};

const assertEnvObject = (env) => {
  const source = env === undefined ? process.env : env;
  if (!isPlainObject(source)) {
    throw new SliceError('Portproxy environment must be an object', {
      code: 'PORTROXY_INVALID_ARGS',
    });
  }
  return source;
};

export function ownerKeyFor(mainRoot) {
  if (
    typeof mainRoot !== 'string' ||
    mainRoot.trim().length === 0 ||
    mainRoot.includes('\0')
  ) {
    throw new SliceError('Repository root must be a non-empty path', {
      code: 'INVALID_REPO_ROOT',
    });
  }
  let resolved = path.resolve(mainRoot).replace(/\\/g, '/');
  resolved = resolved.replace(/\/+$/, '');
  if (!resolved) resolved = '/';
  const canonical = resolved.toLowerCase();
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

const normalizePortproxyRules = (rules) => {
  if (!Array.isArray(rules)) {
    throw new SliceError('Portproxy rules must be an array', {
      code: 'PORTROXY_INVALID_RULES',
    });
  }

  const seenEndpoints = new Set();
  return rules.map((rule, index) => {
    const context = `rules[${index}]`;
    if (!isPlainObject(rule)) {
      throw new SliceError(`Portproxy ${context} must be an object`, {
        code: 'PORTROXY_INVALID_RULES',
        details: { index },
      });
    }
    for (const key of Object.keys(rule)) {
      if (!RULE_KEYS.includes(key)) {
        throw new SliceError(`Portproxy ${context} has unknown key "${key}"`, {
          code: 'PORTROXY_INVALID_RULES',
          details: { index, key },
        });
      }
    }
    for (const key of RULE_KEYS) {
      if (!hasOwn(rule, key)) {
        throw new SliceError(`Portproxy ${context} is missing "${key}"`, {
          code: 'PORTROXY_INVALID_RULES',
          details: { index, key },
        });
      }
    }

    const { listenAddress, listenPort, connectAddress, connectPort } = rule;
    if (typeof listenAddress !== 'string' || !LISTEN_ADDRESS_PATTERN.test(listenAddress)) {
      throw new SliceError(
        `Portproxy ${context}.listenAddress must be in 127.0.0.2..127.0.0.255`,
        { code: 'PORTROXY_INVALID_RULES', details: { index, field: 'listenAddress' } },
      );
    }
    if (connectAddress !== '127.0.0.1') {
      throw new SliceError(`Portproxy ${context}.connectAddress must be 127.0.0.1`, {
        code: 'PORTROXY_INVALID_RULES',
        details: { index, field: 'connectAddress' },
      });
    }
    if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
      throw new SliceError(`Portproxy ${context}.listenPort must be an integer in 1..65535`, {
        code: 'PORTROXY_INVALID_RULES',
        details: { index, field: 'listenPort' },
      });
    }
    if (!Number.isInteger(connectPort) || connectPort < 1 || connectPort > 65535) {
      throw new SliceError(`Portproxy ${context}.connectPort must be an integer in 1..65535`, {
        code: 'PORTROXY_INVALID_RULES',
        details: { index, field: 'connectPort' },
      });
    }

    const endpoint = `${listenAddress}:${listenPort}`;
    if (seenEndpoints.has(endpoint)) {
      throw new SliceError(`Duplicate portproxy listen endpoint "${endpoint}"`, {
        code: 'PORTROXY_INVALID_RULES',
        details: { index, listenAddress, listenPort },
      });
    }
    seenEndpoints.add(endpoint);

    return { listenAddress, listenPort, connectAddress, connectPort };
  });
};

export function validatePortproxyRules(rules) {
  normalizePortproxyRules(rules);
}

const normalizeFsOverrides = (value) => {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw new SliceError('Portproxy dependency "fs" must be an object', {
      code: 'PORTROXY_INVALID_DEPS',
    });
  }
  const allowed = ['readJson', 'writeJsonAtomic', 'existsSync', 'readFileSync'];
  const result = {};
  for (const key of allowed) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'function') {
      throw new SliceError(`Portproxy dependency "fs.${key}" must be a function`, {
        code: 'PORTROXY_INVALID_DEPS',
        details: { key: `fs.${key}` },
      });
    }
    result[key] = value[key];
  }
  return result;
};

const normalizeDeps = (value) => {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) {
    throw new SliceError('Portproxy dependencies must be an object', {
      code: 'PORTROXY_INVALID_DEPS',
    });
  }
  for (const key of ['runTask', 'sleep', 'now', 'queryTask', 'readVersion', 'spawn']) {
    if (value[key] !== undefined && typeof value[key] !== 'function') {
      throw new SliceError(`Portproxy dependency "${key}" must be a function`, {
        code: 'PORTROXY_INVALID_DEPS',
        details: { key },
      });
    }
  }
  if (
    value.timeoutMs !== undefined &&
    (typeof value.timeoutMs !== 'number' ||
      !Number.isFinite(value.timeoutMs) ||
      value.timeoutMs <= 0)
  ) {
    throw new SliceError('Portproxy dependency "timeoutMs" must be a positive number', {
      code: 'PORTROXY_INVALID_DEPS',
    });
  }
  if (
    value.pollIntervalMs !== undefined &&
    (typeof value.pollIntervalMs !== 'number' ||
      !Number.isFinite(value.pollIntervalMs) ||
      value.pollIntervalMs <= 0)
  ) {
    throw new SliceError('Portproxy dependency "pollIntervalMs" must be a positive number', {
      code: 'PORTROXY_INVALID_DEPS',
    });
  }
  if (value.lockOptions !== undefined && !isPlainObject(value.lockOptions)) {
    throw new SliceError('Portproxy dependency "lockOptions" must be an object', {
      code: 'PORTROXY_INVALID_DEPS',
    });
  }
  const fsOverrides = normalizeFsOverrides(value.fs);
  return { ...value, fsOverrides };
};

const getFsImpl = (deps) => ({
  readJson: deps.fsOverrides?.readJson ?? readJson,
  writeJsonAtomic: deps.fsOverrides?.writeJsonAtomic ?? writeJsonAtomic,
  existsSync: deps.fsOverrides?.existsSync ?? fs.existsSync,
  readFileSync: deps.fsOverrides?.readFileSync ?? fs.readFileSync,
  raw: deps.fsOverrides ?? {},
});

const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function helperInstallHint() {
  return 'Run "node scripts/slice.mjs portproxy install" from an elevated terminal and approve the UAC prompt to install or update the elevated portproxy helper.';
}

const defaultSpawn = (command, args, options = {}) =>
  spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    ...options,
  });

const pickEnvValue = (source, name) => {
  if (typeof source[name] === 'string' && source[name].trim().length > 0) {
    return source[name];
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(source)) {
    if (
      key.toLowerCase() === lower &&
      typeof source[key] === 'string' &&
      source[key].trim().length > 0
    ) {
      return source[key];
    }
  }
  return null;
};

const parseVersionText = (text) => {
  if (typeof text !== 'string') return null;
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed === 'string' && parsed.trim().length > 0) return parsed.trim();
    if (isPlainObject(parsed) && typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
    return null;
  } catch {
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
      return null;
    }
    return trimmed;
  }
};

const normalizeVersionValue = (value) => {
  if (typeof value === 'string') return parseVersionText(value);
  if (isPlainObject(value) && typeof value.version === 'string') {
    const trimmed = value.version.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
};

export function isHelperInstalled(options = {}) {
  if (!isPlainObject(options)) {
    throw new SliceError('isHelperInstalled options must be an object', {
      code: 'PORTROXY_INVALID_ARGS',
    });
  }
  const sourceEnv = assertEnvObject(options.env);
  const deps = normalizeDeps(options.deps);
  const fsImpl = getFsImpl(deps);

  const programData =
    pickEnvValue(sourceEnv, 'ProgramData') ?? pickEnvValue(sourceEnv, 'PROGRAMDATA') ?? 'C:\\ProgramData';
  if (programData.includes('\0')) {
    throw new SliceError('ProgramData path is invalid', {
      code: 'PORTROXY_INVALID_ARGS',
    });
  }
  const installDir = path.join(programData, 'SOWA', 'portproxy');
  const versionFile = path.join(installDir, 'version.json');

  let version = null;
  if (typeof deps.readVersion === 'function') {
    try {
      version = normalizeVersionValue(
        deps.readVersion({ versionFile, installDir, env: sourceEnv }),
      );
    } catch {
      version = null;
    }
  } else {
    try {
      if (fsImpl.existsSync(versionFile)) {
        version = parseVersionText(fsImpl.readFileSync(versionFile, 'utf8'));
      }
    } catch {
      version = null;
    }
  }

  if (!version) {
    return {
      installed: false,
      versionMatches: false,
      reason: `Portproxy helper files are not installed under "${installDir}"; ${helperInstallHint()}`,
    };
  }

  const queryTask =
    typeof deps.queryTask === 'function'
      ? deps.queryTask
      : ({ taskName }) => {
          const spawnFn = typeof deps.spawn === 'function' ? deps.spawn : defaultSpawn;
          try {
            const result = spawnFn('schtasks.exe', ['/Query', '/TN', taskName], {
              encoding: 'utf8',
              windowsHide: true,
            });
            return Boolean(result && result.status === 0);
          } catch {
            return false;
          }
        };

  let taskExists = false;
  try {
    const raw = queryTask({ taskName: portproxyTaskName, env: sourceEnv });
    if (typeof raw === 'boolean') {
      taskExists = raw;
    } else if (isPlainObject(raw)) {
      taskExists = raw.exists === true || raw.status === 0;
    }
  } catch {
    taskExists = false;
  }

  const versionMatches = version === HELPER_VERSION;
  if (!taskExists) {
    return {
      installed: false,
      versionMatches,
      reason: `Portproxy scheduled task "${portproxyTaskName}" is not registered; ${helperInstallHint()}`,
    };
  }
  if (!versionMatches) {
    return {
      installed: true,
      versionMatches: false,
      reason: `Portproxy helper version "${version}" does not match required version "${HELPER_VERSION}"; ${helperInstallHint()}`,
    };
  }
  return { installed: true, versionMatches: true };
}

const defaultRunTask = () => {
  let result;
  try {
    result = defaultSpawn('schtasks.exe', ['/Run', '/TN', portproxyTaskName]);
  } catch (err) {
    throw new SliceError(
      `Failed to start scheduled task "${portproxyTaskName}": ${err.message}; ${helperInstallHint()}`,
      { code: 'PORTROXY_TASK_FAILED', details: { taskName: portproxyTaskName } },
    );
  }
  if (result && result.error) {
    throw new SliceError(
      `Failed to start scheduled task "${portproxyTaskName}": ${result.error.message}; ${helperInstallHint()}`,
      { code: 'PORTROXY_TASK_FAILED', details: { taskName: portproxyTaskName } },
    );
  }
  if (!result || result.status !== 0) {
    const detail = [result?.stderr, result?.stdout]
      .filter((text) => typeof text === 'string' && text.trim().length > 0)
      .map((text) => text.trim())
      .join(' ')
      .slice(0, MAX_ERROR_DETAIL_LENGTH);
    const statusText =
      result && typeof result.status === 'number' ? ` (exit ${result.status})` : '';
    throw new SliceError(
      `Failed to start scheduled task "${portproxyTaskName}"${statusText}${detail ? `: ${detail}` : ''}; ${helperInstallHint()}`,
      {
        code: 'PORTROXY_TASK_FAILED',
        details: { taskName: portproxyTaskName, status: result?.status ?? null },
      },
    );
  }
  return result;
};

const ruleSignature = (rule) =>
  `${rule.listenAddress}|${rule.listenPort}|${rule.connectAddress}|${rule.connectPort}`;

const verifyAppliedRules = (appliedRaw, desiredRules, ownerKey, requestId) => {
  if (appliedRaw === undefined) return desiredRules;
  let applied;
  try {
    applied = normalizePortproxyRules(appliedRaw);
  } catch (err) {
    throw new SliceError(
      `Portproxy helper returned invalid appliedRules for owner ${ownerKey} (request ${requestId}): ${err.message}`,
      {
        code: 'PORTROXY_VERIFY_FAILED',
        details: { ownerKey, requestId },
      },
    );
  }
  const desiredSignatures = desiredRules.map(ruleSignature).sort();
  const appliedSignatures = applied.map(ruleSignature).sort();
  const matches =
    desiredSignatures.length === appliedSignatures.length &&
    desiredSignatures.every((signature, index) => signature === appliedSignatures[index]);
  if (!matches) {
    throw new SliceError(
      `Portproxy helper applied ${applied.length} rule(s) that do not match the requested ${desiredRules.length} rule(s) for owner ${ownerKey} (request ${requestId})`,
      {
        code: 'PORTROXY_VERIFY_FAILED',
        details: { ownerKey, requestId },
      },
    );
  }
  return applied;
};

const assertHelperReady = (stateHome, env, deps) => {
  const helper = isHelperInstalled({ stateHome, env, deps });
  if (!helper.installed) {
    throw new SliceError(`Portproxy helper is not installed: ${helper.reason}`, {
      code: 'PORTROXY_HELPER_MISSING',
      details: { installed: helper.installed, versionMatches: helper.versionMatches },
    });
  }
  if (!helper.versionMatches) {
    throw new SliceError(`Portproxy helper version is not supported: ${helper.reason}`, {
      code: 'PORTROXY_HELPER_VERSION_MISMATCH',
      details: { installed: helper.installed, versionMatches: helper.versionMatches },
    });
  }
};

export async function syncPortproxy(options) {
  if (!isPlainObject(options)) {
    throw new SliceError('syncPortproxy options must be an object', {
      code: 'PORTROXY_INVALID_ARGS',
    });
  }
  const { mainRoot, rules, stateHome } = options;
  assertNonEmptyPath(mainRoot, 'mainRoot');
  assertNonEmptyPath(stateHome, 'stateHome');
  const sourceEnv = assertEnvObject(options.env);
  const deps = normalizeDeps(options.deps);
  const fsImpl = getFsImpl(deps);
  const normalizedRules = normalizePortproxyRules(rules);
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);

  assertHelperReady(stateHome, sourceEnv, deps);

  const runTask = deps.runTask ?? defaultRunTask;
  const sleep = deps.sleep ?? sleepAsync;
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollIntervalMs = Math.min(deps.pollIntervalMs ?? POLL_INTERVAL_MS, timeoutMs);
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / pollIntervalMs)) + 1;
  const lockOptions = deps.lockOptions ? { ...deps.lockOptions } : undefined;

  const execute = async () => {
    const readRequestId = (doc) =>
      isPlainObject(doc) && Number.isSafeInteger(doc.requestId) && doc.requestId >= 0
        ? doc.requestId
        : 0;
    const existingDesired = fsImpl.readJson(paths.ownerFile, null);
    const existingResult = fsImpl.readJson(paths.resultFile, null);
    const nextRequestId =
      Math.max(readRequestId(existingDesired), readRequestId(existingResult)) + 1;
    if (!Number.isSafeInteger(nextRequestId)) {
      throw new SliceError('Portproxy request id space is exhausted', {
        code: 'PORTROXY_REQUEST_ID_EXHAUSTED',
        details: { ownerKey },
      });
    }

    const desired = {
      ownerKey,
      requestId: nextRequestId,
      rules: normalizedRules,
    };
    try {
      fsImpl.writeJsonAtomic(paths.ownerFile, desired);
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw new SliceError(
        `Failed to write portproxy desired state for owner ${ownerKey}: ${err.message}`,
        { code: 'PORTROXY_WRITE_FAILED', details: { ownerKey } },
      );
    }

    let taskResult;
    try {
      taskResult = await runTask({
        taskName: portproxyTaskName,
        ownerKey,
        requestId: nextRequestId,
        stateHome,
        env: sourceEnv,
        ownerFile: paths.ownerFile,
        resultFile: paths.resultFile,
        ownerLock: paths.ownerLock,
      });
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw new SliceError(
        `Failed to start scheduled task "${portproxyTaskName}": ${err?.message ?? String(err)}`,
        { code: 'PORTROXY_TASK_FAILED', details: { taskName: portproxyTaskName } },
      );
    }
    if (
      isPlainObject(taskResult) &&
      typeof taskResult.status === 'number' &&
      taskResult.status !== 0
    ) {
      const detail =
        typeof taskResult.stderr === 'string' && taskResult.stderr.trim().length > 0
          ? taskResult.stderr.trim().slice(0, MAX_ERROR_DETAIL_LENGTH)
          : 'no detail';
      throw new SliceError(
        `Failed to start scheduled task "${portproxyTaskName}" (exit ${taskResult.status}): ${detail}; ${helperInstallHint()}`,
        {
          code: 'PORTROXY_TASK_FAILED',
          details: { taskName: portproxyTaskName, status: taskResult.status },
        },
      );
    }

    const startedAt = now();
    let polls = 0;
    for (;;) {
      const resultDoc = fsImpl.readJson(paths.resultFile, null);
      if (
        isPlainObject(resultDoc) &&
        resultDoc.ownerKey === ownerKey &&
        resultDoc.requestId === nextRequestId
      ) {
        if (resultDoc.ok === true) {
          const applied = verifyAppliedRules(
            resultDoc.appliedRules,
            normalizedRules,
            ownerKey,
            nextRequestId,
          );
          return {
            ownerKey,
            requestId: nextRequestId,
            ok: true,
            appliedRules: applied,
          };
        }
        const helperError =
          typeof resultDoc.error === 'string' && resultDoc.error.trim().length > 0
            ? resultDoc.error.trim().slice(0, MAX_ERROR_DETAIL_LENGTH)
            : 'helper reported failure without detail';
        throw new SliceError(
          `Portproxy sync failed for owner ${ownerKey} (request ${nextRequestId}): ${helperError}`,
          {
            code: 'PORTROXY_SYNC_FAILED',
            details: { ownerKey, requestId: nextRequestId, error: helperError },
          },
        );
      }

      const elapsed = now() - startedAt;
      if (elapsed >= timeoutMs || polls >= maxPolls) {
        throw new SliceError(
          `Timed out after ${timeoutMs}ms waiting for scheduled task "${portproxyTaskName}" to confirm portproxy sync for owner ${ownerKey} (request ${nextRequestId}); ${helperInstallHint()}`,
          {
            code: 'PORTROXY_TIMEOUT',
            details: {
              ownerKey,
              requestId: nextRequestId,
              timeoutMs,
              taskName: portproxyTaskName,
            },
          },
        );
      }
      await sleep(pollIntervalMs);
      polls += 1;
    }
  };

  return withLock(paths.ownerLock, execute, lockOptions);
}

export async function clearPortproxyRules(options = {}) {
  if (!isPlainObject(options)) {
    throw new SliceError('clearPortproxyRules options must be an object', {
      code: 'PORTROXY_INVALID_ARGS',
    });
  }
  return syncPortproxy({
    mainRoot: options.mainRoot,
    rules: [],
    stateHome: options.stateHome,
    env: options.env,
    deps: options.deps,
  });
}
