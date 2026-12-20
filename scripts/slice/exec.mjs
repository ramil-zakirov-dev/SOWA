import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { canonicalSliceId, renderEnv } from './config.mjs';
import { SliceError } from './errors.mjs';
import { listSlices, readSandbox, resolveStatePaths } from './state.mjs';

const SLICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const DEFAULT_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD'];
const SHIM_EXTENSIONS = new Set(['.cmd', '.bat']);
const DIRECT_EXTENSIONS = new Set(['.exe', '.com']);
const SAFE_CMD_TOKEN = /^[A-Za-z0-9_./:\\@+=-]+$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertNonEmptyString = (value, message, code = 'EXEC_INVALID_ARGS', details) => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError(message, { code, details });
  }
  return value;
};

const isPathInsideOrEqual = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
};

export function resolveExecSlice({ mainRoot, commonDir, sliceId, cwd } = {}) {
  assertNonEmptyString(mainRoot, 'resolveExecSlice requires a repository root path');
  assertNonEmptyString(commonDir, 'resolveExecSlice requires { commonDir }');
  const paths = resolveStatePaths(mainRoot, { commonDir });
  const slices = listSlices(paths);

  let slice = null;
  if (sliceId !== undefined && sliceId !== null && sliceId !== '') {
    if (typeof sliceId !== 'string' || sliceId.includes('\0')) {
      throw new SliceError(`Invalid slice id "${String(sliceId)}"`, {
        code: 'INVALID_SLICE_ID',
        details: { sliceId },
      });
    }
    const canonicalId = canonicalSliceId(sliceId);
    slice = slices.find((record) => record.sliceId === canonicalId) ?? null;
    if (slice === null) {
      throw new SliceError(`Slice "${canonicalId}" does not exist`, {
        code: 'SLICE_NOT_FOUND',
        details: { sliceId: canonicalId },
      });
    }
  } else {
    assertNonEmptyString(
      cwd,
      'resolveExecSlice requires cwd when sliceId is omitted',
      'EXEC_INVALID_ARGS',
      { cwd },
    );
    const cwdAbs = path.resolve(cwd);
    const matches = slices.filter((record) => {
      if (typeof record.worktreePath !== 'string' || record.worktreePath.trim().length === 0) {
        return false;
      }
      const worktreeAbs = path.resolve(mainRoot, record.worktreePath);
      return isPathInsideOrEqual(worktreeAbs, cwdAbs);
    });
    if (matches.length === 0) {
      throw new SliceError(
        `Working directory "${cwdAbs}" is not inside a recorded slice worktree; pass --slice <id>`,
        { code: 'SLICE_NOT_FOUND', details: { cwd: cwdAbs } },
      );
    }
    if (matches.length > 1) {
      const ids = matches
        .map((record) => record.sliceId)
        .filter((value) => typeof value === 'string');
      throw new SliceError(
        `Working directory "${cwdAbs}" matches multiple slice worktrees (${ids.join(', ')}); pass --slice <id>`,
        { code: 'SLICE_AMBIGUOUS', details: { cwd: cwdAbs, sliceIds: ids } },
      );
    }
    slice = matches[0];
  }

  let sandbox = null;
  if (typeof slice.sliceId === 'string' && SLICE_ID_PATTERN.test(slice.sliceId)) {
    sandbox = readSandbox(paths, slice.sliceId, null);
  }
  return { slice, sandbox };
}

const hasSandboxEnvTemplates = (sandboxConfig) => {
  if (!isPlainObject(sandboxConfig)) return false;
  const container = isPlainObject(sandboxConfig.sandbox)
    ? sandboxConfig.sandbox
    : sandboxConfig;
  return isPlainObject(container.env) && Object.keys(container.env).length > 0;
};

export function buildExecEnv({ sandboxConfig, sandboxRecord, env = process.env } = {}) {
  if (env === null || typeof env !== 'object') {
    throw new SliceError('buildExecEnv requires an environment object', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  if (!isPlainObject(sandboxConfig)) {
    throw new SliceError('buildExecEnv requires a sandbox configuration object', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  if (sandboxRecord === null || sandboxRecord === undefined) {
    if (hasSandboxEnvTemplates(sandboxConfig)) {
      throw new SliceError('Sandbox environment templates require a sandbox record', {
        code: 'EXEC_SANDBOX_RECORD_MISSING',
      });
    }
    return { ...env };
  }
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError('buildExecEnv requires a sandbox record object or null', {
      code: 'EXEC_INVALID_SANDBOX_RECORD',
    });
  }
  const { ip, projectName } = sandboxRecord;
  if (typeof ip !== 'string' || ip.trim().length === 0) {
    throw new SliceError('Sandbox record is missing a loopback IP address', {
      code: 'EXEC_INVALID_SANDBOX_RECORD',
    });
  }
  if (typeof projectName !== 'string' || projectName.trim().length === 0) {
    throw new SliceError('Sandbox record is missing a compose project name', {
      code: 'EXEC_INVALID_SANDBOX_RECORD',
    });
  }
  return renderEnv(sandboxConfig, { ip, project: projectName, env });
}

const getEnvValue = (env, name) => {
  if (env === null || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
};

const parsePathExt = (env) => {
  const raw = getEnvValue(env, 'PATHEXT');
  const source =
    typeof raw === 'string' && raw.trim().length > 0 ? raw : DEFAULT_PATHEXT.join(';');
  const exts = [];
  for (const part of source.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = (trimmed.startsWith('.') ? trimmed : `.${trimmed}`).toLowerCase();
    if (!exts.includes(normalized)) exts.push(normalized);
  }
  if (exts.length === 0) {
    return DEFAULT_PATHEXT.map((ext) => ext.toLowerCase());
  }
  return exts;
};

const getExtension = (value) => {
  const slash = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  const base = slash === -1 ? value : value.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
};

const isPathLike = (command) => /[/\\]/.test(command) || /^[A-Za-z]:/.test(command);

const isRegularFile = (file) => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

const findWindowsCommand = (command, env, pathExt) => {
  const ext = getExtension(command);
  const knownExt =
    ext.length > 0 &&
    (pathExt.includes(ext) || SHIM_EXTENSIONS.has(ext) || DIRECT_EXTENSIONS.has(ext));

  if (isPathLike(command)) {
    const candidates = [];
    if (knownExt) {
      candidates.push(command);
    } else {
      for (const item of pathExt) candidates.push(`${command}${item}`);
      candidates.push(command);
    }
    for (const candidate of candidates) {
      if (isRegularFile(candidate)) return candidate;
    }
    return null;
  }

  const rawPath = getEnvValue(env, 'PATH');
  const dirs = [];
  if (typeof rawPath === 'string') {
    for (const entry of rawPath.split(';')) {
      const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
      if (trimmed) dirs.push(trimmed);
    }
  }
  for (const dir of dirs) {
    if (knownExt) {
      const candidate = path.join(dir, command);
      if (isRegularFile(candidate)) return candidate;
      continue;
    }
    for (const item of pathExt) {
      const candidate = path.join(dir, `${command}${item}`);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return null;
};

const quoteCmdToken = (value, forceQuotes = false) => {
  if (value.length === 0) return '""';
  if (!forceQuotes && SAFE_CMD_TOKEN.test(value)) return value;
  let result = '"';
  let backslashes = 0;
  for (const ch of value) {
    if (ch === '\\') {
      backslashes += 1;
      result += ch;
      continue;
    }
    if (ch === '"') {
      result += `${'\\'.repeat(backslashes + 1)}"`;
      backslashes = 0;
      continue;
    }
    backslashes = 0;
    result += ch;
  }
  result += `${'\\'.repeat(backslashes)}"`;
  return result;
};

export function resolveCommandForPlatform(
  command,
  { platform = process.platform, env = process.env } = {},
) {
  assertNonEmptyString(command, 'resolveCommandForPlatform requires a command');
  if (typeof platform !== 'string' || platform.trim().length === 0) {
    throw new SliceError('resolveCommandForPlatform requires a platform name', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  if (env === null || typeof env !== 'object') {
    throw new SliceError('resolveCommandForPlatform requires an environment object', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  if (platform !== 'win32') {
    return { file: command, argsPrefix: [] };
  }

  const pathExt = parsePathExt(env);
  const resolved = findWindowsCommand(command, env, pathExt);
  const effective = resolved ?? command;
  const ext = getExtension(effective);
  if (SHIM_EXTENSIONS.has(ext)) {
    return {
      file: 'cmd.exe',
      argsPrefix: ['/d', '/s', '/c', quoteCmdToken(effective, true)],
    };
  }
  return { file: effective, argsPrefix: [] };
}

export async function runExecCommand({
  command,
  args = [],
  cwd,
  env = process.env,
  platform = process.platform,
  spawn: spawnFn,
} = {}) {
  assertNonEmptyString(command, 'runExecCommand requires a command');
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new SliceError('runExecCommand args must be an array of strings', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  assertNonEmptyString(cwd, 'runExecCommand requires a working directory', 'EXEC_INVALID_ARGS', {
    cwd,
  });
  if (env === null || typeof env !== 'object') {
    throw new SliceError('runExecCommand requires an environment object', {
      code: 'EXEC_INVALID_ARGS',
    });
  }
  const spawnChild = spawnFn ?? nodeSpawn;
  if (typeof spawnChild !== 'function') {
    throw new SliceError('runExecCommand spawn option must be a function', {
      code: 'EXEC_INVALID_ARGS',
    });
  }

  const resolved = resolveCommandForPlatform(command, { platform, env });
  const file = resolved.file;
  let spawnArgs = [...args];
  const spawnOptions = { cwd, env, stdio: 'inherit', shell: false };
  const isCmdShim =
    resolved.argsPrefix.length >= 4 &&
    resolved.argsPrefix[0] === '/d' &&
    resolved.argsPrefix[1] === '/s' &&
    resolved.argsPrefix[2] === '/c';
  if (isCmdShim) {
    const inner = [
      resolved.argsPrefix[3],
      ...args.map((arg) => quoteCmdToken(arg)),
    ].join(' ');
    spawnArgs = ['/d', '/s', '/c', `"${inner}"`];
    spawnOptions.windowsVerbatimArguments = true;
  } else if (resolved.argsPrefix.length > 0) {
    spawnArgs = [...resolved.argsPrefix, ...args];
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };

    let child;
    try {
      child = spawnChild(file, spawnArgs, spawnOptions);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      reject(
        new SliceError(`Failed to start command "${command}": ${message}`, {
          code: 'EXEC_SPAWN_FAILED',
          details: { command, file, error: message },
        }),
      );
      return;
    }
    if (!child || typeof child.on !== 'function') {
      reject(
        new SliceError(
          `Failed to start command "${command}": spawn returned an invalid child process`,
          { code: 'EXEC_SPAWN_FAILED', details: { command, file } },
        ),
      );
      return;
    }

    child.on('error', (err) => {
      const message = err instanceof Error ? err.message : String(err);
      settle(
        reject,
        new SliceError(`Failed to run command "${command}": ${message}`, {
          code: 'EXEC_SPAWN_FAILED',
          details: { command, file, error: message },
        }),
      );
    });
    const onExit = (code) => {
      settle(resolve, code === null || code === undefined ? 1 : code);
    };
    child.on('exit', onExit);
    child.on('close', onExit);
  });
}
