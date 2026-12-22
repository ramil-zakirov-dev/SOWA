import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from './errors.mjs';

const SLICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const OWNER_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_LOCK_ATTEMPTS = 20;
const DEFAULT_LOCK_DELAY_MS = 50;
const STALE_LOCK_GRACE_MS = 5000;
const LOCK_RECLAIM_SUFFIX = '.reclaim';

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertStateHome = (stateHome) => {
  if (typeof stateHome !== 'string' || stateHome.trim().length === 0 || stateHome.includes('\0')) {
    throw new SliceError('State home must be a non-empty path', {
      code: 'STATE_INVALID_ARGS',
    });
  }
  return stateHome;
};

const assertSliceId = (id) => {
  if (typeof id !== 'string' || !SLICE_ID_PATTERN.test(id)) {
    throw new SliceError(
      `Invalid slice id "${String(id)}"; expected lowercase letters, digits, and dashes matching ^[a-z0-9][a-z0-9-]{0,47}$`,
      { code: 'INVALID_SLICE_ID', details: { sliceId: id } },
    );
  }
  return id;
};

const assertOwnerKey = (ownerKey) => {
  if (
    typeof ownerKey !== 'string' ||
    !OWNER_KEY_PATTERN.test(ownerKey) ||
    ownerKey.includes('..')
  ) {
    throw new SliceError(`Invalid portproxy owner key "${String(ownerKey)}"`, {
      code: 'INVALID_OWNER_KEY',
      details: { ownerKey },
    });
  }
  return ownerKey;
};

const assertStatePaths = (paths) => {
  if (
    !paths ||
    typeof paths !== 'object' ||
    typeof paths.sliceFile !== 'function' ||
    typeof paths.sandboxFile !== 'function' ||
    typeof paths.slicesDir !== 'string' ||
    typeof paths.sandboxesDir !== 'string'
  ) {
    throw new SliceError('State paths object is invalid; use resolveStatePaths', {
      code: 'STATE_INVALID_PATHS',
    });
  }
  return paths;
};

export function defaultStateHome(env = process.env) {
  const source = env && typeof env === 'object' ? env : {};
  const override = source.SOWA_STATE_HOME;
  if (typeof override === 'string' && override.trim().length > 0) {
    return override;
  }
  if (process.platform === 'win32') {
    const localAppData = source.LOCALAPPDATA ?? source.LocalAppData;
    if (typeof localAppData === 'string' && localAppData.trim().length > 0) {
      return path.join(localAppData, 'SOWA');
    }
  }
  return path.join(os.homedir(), '.local', 'state', 'SOWA');
}

export function resolveStatePaths(mainRoot, options = {}) {
  if (
    typeof mainRoot !== 'string' ||
    mainRoot.trim().length === 0 ||
    mainRoot.includes('\0')
  ) {
    throw new SliceError('resolveStatePaths requires a repository root path', {
      code: 'STATE_INVALID_ARGS',
    });
  }
  const commonDir = options?.commonDir;
  if (
    typeof commonDir !== 'string' ||
    commonDir.trim().length === 0 ||
    commonDir.includes('\0')
  ) {
    throw new SliceError('resolveStatePaths requires { commonDir } from git', {
      code: 'STATE_INVALID_ARGS',
    });
  }

  const commonAbs = path.resolve(mainRoot, commonDir);
  const sowaDir = path.join(commonAbs, 'sowa');
  const slicesDir = path.join(sowaDir, 'slices');
  const sandboxesDir = path.join(sowaDir, 'sandboxes');
  const locksDir = path.join(sowaDir, 'locks');
  const logsDir = path.join(sowaDir, 'logs');

  return {
    sowaDir,
    slicesDir,
    sandboxesDir,
    locksDir,
    logsDir,
    sliceFile: (id) => path.join(slicesDir, `${assertSliceId(id)}.json`),
    sandboxFile: (id) => path.join(sandboxesDir, `${assertSliceId(id)}.json`),
    docsBackupDir: (id) => path.join(slicesDir, assertSliceId(id), 'docs'),
    sliceLockPath: (id) => path.join(locksDir, `slice-${assertSliceId(id)}.lock`),
    globalLockPath: path.join(locksDir, 'global.lock'),
  };
}

export function writeJsonAtomic(file, value) {
  if (typeof file !== 'string' || file.trim().length === 0) {
    throw new SliceError('writeJsonAtomic requires a file path', {
      code: 'STATE_INVALID_ARGS',
    });
  }

  let serialized;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch (err) {
    throw new SliceError(`Failed to serialize JSON for "${file}": ${err.message}`, {
      code: 'STATE_SERIALIZE_FAILED',
      details: { path: file },
    });
  }
  if (serialized === undefined) {
    throw new SliceError(`Failed to serialize JSON for "${file}": value is undefined`, {
      code: 'STATE_SERIALIZE_FAILED',
      details: { path: file },
    });
  }

  const dir = path.dirname(file);
  const tempPath = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  let fd;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, `${serialized}\n`, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup before removing the temp file.
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Temp file may not have been created.
    }
    if (err instanceof SliceError) throw err;
    throw new SliceError(`Failed to write JSON file "${file}": ${err.message}`, {
      code: 'STATE_WRITE_FAILED',
      details: { path: file },
    });
  }
}

export function readJson(file, fallback = null) {
  if (typeof file !== 'string' || file.trim().length === 0) {
    throw new SliceError('readJson requires a file path', {
      code: 'STATE_INVALID_ARGS',
    });
  }

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return fallback;
    throw new SliceError(`Failed to read JSON file "${file}": ${err.message}`, {
      code: 'STATE_READ_FAILED',
      details: { path: file },
    });
  }
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

const readRecord = (file, fallback) => {
  const parsed = readJson(file, null);
  if (!isPlainObject(parsed)) return fallback;
  return parsed;
};

const listRecords = (dir) => {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw new SliceError(`Failed to read state directory "${dir}": ${err.message}`, {
      code: 'STATE_READ_FAILED',
      details: { path: dir },
    });
  }

  const names = entries
    .filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'),
    )
    .map((entry) => entry.name)
    .sort();

  const records = [];
  for (const name of names) {
    const parsed = readJson(path.join(dir, name), null);
    if (isPlainObject(parsed)) records.push(parsed);
  }
  return records;
};

const deleteRecord = (file) => {
  try {
    fs.unlinkSync(file);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw new SliceError(`Failed to delete state file "${file}": ${err.message}`, {
      code: 'STATE_DELETE_FAILED',
      details: { path: file },
    });
  }
};

export function readSlice(paths, id, fallback = null) {
  assertStatePaths(paths);
  return readRecord(paths.sliceFile(id), fallback);
}

export function writeSlice(paths, id, record) {
  assertStatePaths(paths);
  const file = paths.sliceFile(id);
  if (!isPlainObject(record)) {
    throw new SliceError(`Slice record "${id}" must be a JSON object`, {
      code: 'STATE_INVALID_RECORD',
      details: { sliceId: id },
    });
  }
  writeJsonAtomic(file, record);
}

export function deleteSlice(paths, id) {
  assertStatePaths(paths);
  return deleteRecord(paths.sliceFile(id));
}

export function listSlices(paths) {
  assertStatePaths(paths);
  return listRecords(paths.slicesDir);
}

export function readSandbox(paths, id, fallback = null) {
  assertStatePaths(paths);
  return readRecord(paths.sandboxFile(id), fallback);
}

export function writeSandbox(paths, id, record) {
  assertStatePaths(paths);
  const file = paths.sandboxFile(id);
  if (!isPlainObject(record)) {
    throw new SliceError(`Sandbox record "${id}" must be a JSON object`, {
      code: 'STATE_INVALID_RECORD',
      details: { sliceId: id },
    });
  }
  writeJsonAtomic(file, record);
}

export function deleteSandbox(paths, id) {
  assertStatePaths(paths);
  return deleteRecord(paths.sandboxFile(id));
}

export function listSandboxes(paths) {
  assertStatePaths(paths);
  return listRecords(paths.sandboxesDir);
}

const normalizeLockOptions = (options = {}) => {
  if (options === null || typeof options !== 'object') {
    throw new SliceError('Lock options must be an object', {
      code: 'LOCK_INVALID_OPTIONS',
    });
  }
  const attempts = options.attempts === undefined ? DEFAULT_LOCK_ATTEMPTS : options.attempts;
  const delayMs = options.delayMs === undefined ? DEFAULT_LOCK_DELAY_MS : options.delayMs;
  if (!Number.isInteger(attempts) || attempts < 1) {
    throw new SliceError('Lock option "attempts" must be a positive integer', {
      code: 'LOCK_INVALID_OPTIONS',
      details: { attempts },
    });
  }
  if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs < 0) {
    throw new SliceError('Lock option "delayMs" must be a non-negative number', {
      code: 'LOCK_INVALID_OPTIONS',
      details: { delayMs },
    });
  }
  return { attempts, delayMs };
};

const assertLockPath = (lockPath) => {
  if (
    typeof lockPath !== 'string' ||
    lockPath.trim().length === 0 ||
    lockPath.includes('\0')
  ) {
    throw new SliceError('Lock path must be a non-empty path', {
      code: 'LOCK_INVALID_ARGS',
    });
  }
  return lockPath;
};

const ensureLockDirectory = (lockPath) => {
  const dir = path.dirname(lockPath);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw new SliceError(`Failed to create lock directory "${dir}": ${err.message}`, {
      code: 'LOCK_FAILED',
      details: { lockPath, path: dir },
    });
  }
};

const createLockFile = (lockPath) => {
  const fd = fs.openSync(lockPath, 'wx', 0o600);
  try {
    const metadata = JSON.stringify({
      pid: process.pid,
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(fd, `${metadata}\n`, 'utf8');
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Best-effort descriptor cleanup.
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Lock file may already be gone.
    }
    throw err;
  }
  fs.closeSync(fd);
};

const makeRelease = (lockPath) => {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw new SliceError(`Failed to release lock "${lockPath}": ${err.message}`, {
        code: 'LOCK_RELEASE_FAILED',
        details: { lockPath },
      });
    }
  };
};

const lockFailure = (err, lockPath) => {
  if (err instanceof SliceError) return err;
  return new SliceError(`Failed to create lock "${lockPath}": ${err.message}`, {
    code: 'LOCK_FAILED',
    details: { lockPath },
  });
};

const lockTimeoutError = (lockPath, options) =>
  new SliceError(
    `Failed to acquire lock "${lockPath}" after ${options.attempts} attempt(s); another operation holds it`,
    {
      code: 'LOCK_TIMEOUT',
      details: {
        lockPath,
        attempts: options.attempts,
        delayMs: options.delayMs,
      },
    },
  );

const sleepSync = (ms) => {
  if (ms <= 0) return;
  const view = new Int32Array(new SharedArrayBuffer(4));
  try {
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Busy wait fallback when Atomics.wait is unavailable.
    }
  }
};

const sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const isProcessAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    if (
      err &&
      (err.code === 'ESRCH' ||
        err.code === 'EINVAL' ||
        err.code === 'ERR_INVALID_ARG_TYPE' ||
        err.code === 'ERR_OUT_OF_RANGE')
    ) {
      return false;
    }
    return true;
  }
};

const inspectLockState = (lockPath) => {
  let stat;
  let text;
  try {
    stat = fs.statSync(lockPath);
    text = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'missing';
    return 'unknown';
  }

  let metadata = null;
  try {
    metadata = JSON.parse(text);
  } catch {
    metadata = null;
  }
  if (isPlainObject(metadata) && Number.isInteger(metadata.pid) && metadata.pid > 0) {
    return isProcessAlive(metadata.pid) ? 'alive' : 'stale';
  }
  return Date.now() - stat.mtimeMs > STALE_LOCK_GRACE_MS ? 'stale' : 'malformed-fresh';
};

const tryClaimReclaimDirectory = (claimPath) => {
  try {
    fs.mkdirSync(claimPath);
    return true;
  } catch (err) {
    if (!err || err.code !== 'EEXIST') return false;
  }

  let stat;
  try {
    stat = fs.statSync(claimPath);
  } catch {
    return false;
  }
  if (Date.now() - stat.mtimeMs <= STALE_LOCK_GRACE_MS) return false;

  try {
    fs.rmdirSync(claimPath);
  } catch {
    // An aged claim directory may already be removed by another reclaimer.
  }
  try {
    fs.mkdirSync(claimPath);
    return true;
  } catch {
    return false;
  }
};

const reclaimStaleLock = (lockPath) => {
  const state = inspectLockState(lockPath);
  if (state !== 'stale' && state !== 'missing') return false;

  const claimPath = `${lockPath}${LOCK_RECLAIM_SUFFIX}`;
  if (!tryClaimReclaimDirectory(claimPath)) return false;
  try {
    const recheck = inspectLockState(lockPath);
    if (recheck !== 'stale' && recheck !== 'missing') return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
      return false;
    }
  } finally {
    try {
      fs.rmdirSync(claimPath);
    } catch {
      // Best-effort claim cleanup.
    }
  }
};

const tryCreateLock = (lockPath) => {
  try {
    createLockFile(lockPath);
    return makeRelease(lockPath);
  } catch (err) {
    if (err && err.code === 'EEXIST') return null;
    throw lockFailure(err, lockPath);
  }
};

export function acquireLock(lockPath, opts = {}) {
  const resolvedPath = assertLockPath(lockPath);
  const options = normalizeLockOptions(opts);
  ensureLockDirectory(resolvedPath);

  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    const release = tryCreateLock(resolvedPath);
    if (release) return release;
    if (reclaimStaleLock(resolvedPath)) {
      const reclaimedRelease = tryCreateLock(resolvedPath);
      if (reclaimedRelease) return reclaimedRelease;
    }
    if (attempt < options.attempts) {
      sleepSync(options.delayMs);
    }
  }

  throw lockTimeoutError(resolvedPath, options);
}

const acquireLockAsync = async (lockPath, opts = {}) => {
  const resolvedPath = assertLockPath(lockPath);
  const options = normalizeLockOptions(opts);
  ensureLockDirectory(resolvedPath);

  for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
    const release = tryCreateLock(resolvedPath);
    if (release) return release;
    if (reclaimStaleLock(resolvedPath)) {
      const reclaimedRelease = tryCreateLock(resolvedPath);
      if (reclaimedRelease) return reclaimedRelease;
    }
    if (attempt < options.attempts) {
      if (options.delayMs > 0) await sleepAsync(options.delayMs);
    }
  }

  throw lockTimeoutError(resolvedPath, options);
};

const isAsyncFunction = (fn) => Object.prototype.toString.call(fn) === '[object AsyncFunction]';

export function withLock(lockPath, fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new SliceError('withLock requires a callback function', {
      code: 'LOCK_INVALID_ARGS',
    });
  }

  const options = opts === undefined ? {} : opts;
  const asyncMode = isAsyncFunction(fn) || (options && options.async === true);
  if (asyncMode) {
    return (async () => {
      const release = await acquireLockAsync(lockPath, options);
      try {
        return await fn();
      } finally {
        release();
      }
    })();
  }

  const release = acquireLock(lockPath, options);
  let result;
  try {
    result = fn();
  } catch (err) {
    release();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return Promise.resolve(result).then(
      (value) => {
        release();
        return value;
      },
      (err) => {
        release();
        throw err;
      },
    );
  }
  release();
  return result;
}

const emptyAllocations = () => ({ schemaVersion: 1, allocations: {} });

export function allocationFilePath(stateHome) {
  assertStateHome(stateHome);
  return path.join(stateHome, 'allocations.json');
}

export function readAllocations(stateHome) {
  const parsed = readJson(allocationFilePath(stateHome), null);
  if (!isPlainObject(parsed) || !isPlainObject(parsed.allocations)) {
    return emptyAllocations();
  }
  return parsed;
}

export function writeAllocations(stateHome, value) {
  if (!isPlainObject(value)) {
    throw new SliceError('Allocations registry must be a JSON object', {
      code: 'ALLOCATIONS_INVALID',
    });
  }
  writeJsonAtomic(allocationFilePath(stateHome), value);
}

export function withGlobalAllocationLock(stateHome, fn, opts = {}) {
  assertStateHome(stateHome);
  const lockPath = path.join(stateHome, 'allocations.lock');
  return withLock(lockPath, fn, opts);
}

export function portproxyPaths(stateHome, ownerKey) {
  assertStateHome(stateHome);
  const key = assertOwnerKey(ownerKey);
  const base = path.join(stateHome, 'portproxy');
  return {
    ownerFile: path.join(base, 'owners', `${key}.json`),
    resultFile: path.join(base, 'results', `${key}.json`),
    ownerLock: path.join(base, 'locks', `${key}.lock`),
  };
}

export function ownerLockPath(stateHome, ownerKey) {
  return portproxyPaths(stateHome, ownerKey).ownerLock;
}

export function updateSlice(mainRoot, commonDir, id, fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new SliceError('updateSlice requires an update function', {
      code: 'STATE_INVALID_ARGS',
    });
  }
  const paths = resolveStatePaths(mainRoot, { commonDir });
  const lockPath = paths.sliceLockPath(id);

  const readCurrent = () => {
    const current = readSlice(paths, id);
    if (current === null) {
      throw new SliceError(`Slice record "${id}" does not exist`, {
        code: 'SLICE_NOT_FOUND',
        details: { sliceId: id },
      });
    }
    return current;
  };

  const commit = (current, result) => {
    const next = result === undefined ? current : result;
    if (!isPlainObject(next)) {
      throw new SliceError(`Slice update for "${id}" must produce a record object`, {
        code: 'STATE_INVALID_RECORD',
        details: { sliceId: id },
      });
    }
    writeSlice(paths, id, next);
    return next;
  };

  if (isAsyncFunction(fn) || opts?.async === true) {
    return withLock(
      lockPath,
      async () => {
        const current = readCurrent();
        const result = await fn(current);
        return commit(current, result);
      },
      opts,
    );
  }

  return withLock(
    lockPath,
    () => {
      const current = readCurrent();
      const result = fn(current);
      if (result && typeof result.then === 'function') {
        return Promise.resolve(result).then((resolved) => commit(current, resolved));
      }
      return commit(current, result);
    },
    opts,
  );
}
