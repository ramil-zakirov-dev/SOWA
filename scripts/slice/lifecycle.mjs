import fs from 'node:fs';
import path from 'node:path';
import { SliceError } from './errors.mjs';
import * as configModule from './config.mjs';
import * as composeModule from './compose.mjs';
import * as gitModule from './git.mjs';
import * as stateModule from './state.mjs';
import * as sandboxModule from './sandbox.mjs';
import * as portproxyModule from './portproxy.mjs';

const SLICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const LOGICAL_PORT_PATTERN = /^[1-9][0-9]{0,4}$/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

const cloneJson = (value) => JSON.parse(JSON.stringify(value));

const toSliceError = (err, code, context) => {
  if (err instanceof SliceError) return err;
  const detail = err instanceof Error ? err.message : String(err);
  return new SliceError(`${context}: ${detail}`, {
    code,
    details: { error: detail },
  });
};

const pickModuleFn = (deps, namespace, name, fallback) => {
  if (typeof deps[name] === 'function') return deps[name];
  const nested = deps[namespace];
  if (isPlainObject(nested) && typeof nested[name] === 'function') return nested[name];
  const modules = deps.modules;
  if (
    isPlainObject(modules) &&
    isPlainObject(modules[namespace]) &&
    typeof modules[namespace][name] === 'function'
  ) {
    return modules[namespace][name];
  }
  return fallback;
};

const resolveSandboxInnerDeps = (deps) => {
  let explicit = null;
  if (deps.sandboxDeps !== undefined && deps.sandboxDeps !== null) {
    if (!isPlainObject(deps.sandboxDeps)) {
      throw new SliceError('Lifecycle dependency "sandboxDeps" must be an object', {
        code: 'LIFECYCLE_INVALID_DEPS',
      });
    }
    explicit = deps.sandboxDeps;
  } else if (isPlainObject(deps.sandbox) && isPlainObject(deps.sandbox.deps)) {
    explicit = deps.sandbox.deps;
  }

  const picked = {};
  for (const key of ['spawn', 'probePort', 'probeIp', 'sleep', 'now', 'timeoutMs']) {
    if (deps[key] !== undefined) picked[key] = deps[key];
  }
  if (explicit) return { ...picked, ...explicit };
  return Object.keys(picked).length > 0 ? picked : undefined;
};

const resolvePortproxyInnerDeps = (deps) => {
  let explicit = null;
  if (deps.portproxyDeps !== undefined && deps.portproxyDeps !== null) {
    if (!isPlainObject(deps.portproxyDeps)) {
      throw new SliceError('Lifecycle dependency "portproxyDeps" must be an object', {
        code: 'LIFECYCLE_INVALID_DEPS',
      });
    }
    explicit = deps.portproxyDeps;
  } else if (isPlainObject(deps.portproxy) && isPlainObject(deps.portproxy.deps)) {
    explicit = deps.portproxy.deps;
  }

  const picked = {};
  for (const key of [
    'runTask',
    'sleep',
    'now',
    'queryTask',
    'readVersion',
    'spawn',
    'timeoutMs',
    'pollIntervalMs',
    'lockOptions',
    'fs',
  ]) {
    if (deps[key] !== undefined) picked[key] = deps[key];
  }
  if (explicit) return { ...picked, ...explicit };
  return Object.keys(picked).length > 0 ? picked : undefined;
};

const toIsoTimestamp = (value) => {
  let date = null;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value);
  } else if (typeof value === 'string') {
    date = new Date(value);
  }
  if (!date || Number.isNaN(date.getTime())) {
    throw new SliceError('Clock function returned an invalid timestamp', {
      code: 'LIFECYCLE_INVALID_CLOCK',
    });
  }
  return date.toISOString();
};

const buildContext = (options) => {
  const deps =
    options.deps === undefined || options.deps === null ? {} : options.deps;
  if (!isPlainObject(deps)) {
    throw new SliceError('Lifecycle dependencies must be an object', {
      code: 'LIFECYCLE_INVALID_DEPS',
    });
  }

  const env = options.env ?? deps.env ?? process.env;
  if (env === null || typeof env !== 'object') {
    throw new SliceError('Lifecycle environment must be an object', {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }

  const defaultHomeFn = pickModuleFn(
    deps,
    'state',
    'defaultStateHome',
    stateModule.defaultStateHome,
  );
  let stateHome = options.stateHome ?? deps.stateHome;
  if (stateHome === undefined || stateHome === null) {
    stateHome = defaultHomeFn(env);
  }
  if (
    typeof stateHome !== 'string' ||
    stateHome.trim().length === 0 ||
    stateHome.includes('\0')
  ) {
    throw new SliceError('Lifecycle stateHome must be a non-empty path', {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }

  const nowFn = deps.now ?? Date.now;
  if (typeof nowFn !== 'function') {
    throw new SliceError('Lifecycle dependency "now" must be a function', {
      code: 'LIFECYCLE_INVALID_DEPS',
    });
  }

  const session = options.session ?? deps.session ?? null;
  if (session !== null && session !== undefined && typeof session !== 'object') {
    throw new SliceError('Session adapter must be an object', {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }

  const lockOptions = isPlainObject(deps.lockOptions) ? deps.lockOptions : undefined;

  return {
    deps,
    env,
    stateHome,
    session: session ?? null,
    nowFn,
    nowIso: () => toIsoTimestamp(nowFn()),
    lockOptions,
    warnings: [],
    sandboxDeps: resolveSandboxInnerDeps(deps),
    portproxyDeps: resolvePortproxyInnerDeps(deps),
    config: {
      loadConfig: pickModuleFn(deps, 'config', 'loadConfig', configModule.loadConfig),
      renderEnv: pickModuleFn(deps, 'config', 'renderEnv', configModule.renderEnv),
      canonicalSliceId: pickModuleFn(
        deps,
        'config',
        'canonicalSliceId',
        configModule.canonicalSliceId,
      ),
      repoHash: pickModuleFn(deps, 'config', 'repoHash', configModule.repoHash),
      composeProjectName: pickModuleFn(
        deps,
        'config',
        'composeProjectName',
        configModule.composeProjectName,
      ),
    },
    compose: {
      validateCompose: pickModuleFn(
        deps,
        'compose',
        'validateCompose',
        composeModule.validateCompose,
      ),
      deriveComposePath: pickModuleFn(
        deps,
        'compose',
        'deriveComposePath',
        composeModule.deriveComposePath,
      ),
      deriveCompose: pickModuleFn(
        deps,
        'compose',
        'deriveCompose',
        composeModule.deriveCompose,
      ),
      scanManagedDotEnv: pickModuleFn(
        deps,
        'compose',
        'scanManagedDotEnv',
        composeModule.scanManagedDotEnv,
      ),
    },
    git: {
      getGitCommonDir: pickModuleFn(
        deps,
        'git',
        'getGitCommonDir',
        gitModule.getGitCommonDir,
      ),
      resolveMainRoot: pickModuleFn(deps, 'git', 'resolveMainRoot', gitModule.resolveMainRoot),
      getHead: pickModuleFn(deps, 'git', 'getHead', gitModule.getHead),
      getCurrentBranch: pickModuleFn(
        deps,
        'git',
        'getCurrentBranch',
        gitModule.getCurrentBranch,
      ),
      getDirty: pickModuleFn(deps, 'git', 'getDirty', gitModule.getDirty),
      isIgnored: pickModuleFn(deps, 'git', 'isIgnored', gitModule.isIgnored),
      isTrackedAtHead: pickModuleFn(
        deps,
        'git',
        'isTrackedAtHead',
        gitModule.isTrackedAtHead,
      ),
      isTrackedAtRef: pickModuleFn(
        deps,
        'git',
        'isTrackedAtRef',
        gitModule.isTrackedAtRef,
      ),
      getInfoExcludePath: pickModuleFn(
        deps,
        'git',
        'getInfoExcludePath',
        gitModule.getInfoExcludePath,
      ),
      ensureLocalExclude: pickModuleFn(
        deps,
        'git',
        'ensureLocalExclude',
        gitModule.ensureLocalExclude,
      ),
      removeLocalExclude: pickModuleFn(
        deps,
        'git',
        'removeLocalExclude',
        gitModule.removeLocalExclude,
      ),
      createWorktree: pickModuleFn(
        deps,
        'git',
        'createWorktree',
        gitModule.createWorktree,
      ),
      removeWorktree: pickModuleFn(
        deps,
        'git',
        'removeWorktree',
        gitModule.removeWorktree,
      ),
      transferDocs: pickModuleFn(deps, 'git', 'transferDocs', gitModule.transferDocs),
      restoreDocs: pickModuleFn(deps, 'git', 'restoreDocs', gitModule.restoreDocs),
      deleteDocsBackup: pickModuleFn(
        deps,
        'git',
        'deleteDocsBackup',
        gitModule.deleteDocsBackup,
      ),
      commitDocs: pickModuleFn(deps, 'git', 'commitDocs', gitModule.commitDocs),
      copyWorktreeFiles: pickModuleFn(
        deps,
        'git',
        'copyWorktreeFiles',
        gitModule.copyWorktreeFiles,
      ),
      getBranchTip: pickModuleFn(deps, 'git', 'getBranchTip', gitModule.getBranchTip),
      isAncestor: pickModuleFn(deps, 'git', 'isAncestor', gitModule.isAncestor),
      detectCompletedMerge: pickModuleFn(
        deps,
        'git',
        'detectCompletedMerge',
        gitModule.detectCompletedMerge,
      ),
      mergeFastForward: pickModuleFn(
        deps,
        'git',
        'mergeFastForward',
        gitModule.mergeFastForward,
      ),
    },
    state: {
      defaultStateHome: defaultHomeFn,
      resolveStatePaths: pickModuleFn(
        deps,
        'state',
        'resolveStatePaths',
        stateModule.resolveStatePaths,
      ),
      writeJsonAtomic: pickModuleFn(
        deps,
        'state',
        'writeJsonAtomic',
        stateModule.writeJsonAtomic,
      ),
      readJson: pickModuleFn(deps, 'state', 'readJson', stateModule.readJson),
      readSlice: pickModuleFn(deps, 'state', 'readSlice', stateModule.readSlice),
      writeSlice: pickModuleFn(deps, 'state', 'writeSlice', stateModule.writeSlice),
      deleteSlice: pickModuleFn(deps, 'state', 'deleteSlice', stateModule.deleteSlice),
      listSlices: pickModuleFn(deps, 'state', 'listSlices', stateModule.listSlices),
      readSandbox: pickModuleFn(deps, 'state', 'readSandbox', stateModule.readSandbox),
      writeSandbox: pickModuleFn(deps, 'state', 'writeSandbox', stateModule.writeSandbox),
      deleteSandbox: pickModuleFn(deps, 'state', 'deleteSandbox', stateModule.deleteSandbox),
      listSandboxes: pickModuleFn(deps, 'state', 'listSandboxes', stateModule.listSandboxes),
      acquireLock: pickModuleFn(deps, 'state', 'acquireLock', stateModule.acquireLock),
      withLock: pickModuleFn(deps, 'state', 'withLock', stateModule.withLock),
      readAllocations: pickModuleFn(
        deps,
        'state',
        'readAllocations',
        stateModule.readAllocations,
      ),
      writeAllocations: pickModuleFn(
        deps,
        'state',
        'writeAllocations',
        stateModule.writeAllocations,
      ),
      withGlobalAllocationLock: pickModuleFn(
        deps,
        'state',
        'withGlobalAllocationLock',
        stateModule.withGlobalAllocationLock,
      ),
      allocationFilePath: pickModuleFn(
        deps,
        'state',
        'allocationFilePath',
        stateModule.allocationFilePath,
      ),
      portproxyPaths: pickModuleFn(
        deps,
        'state',
        'portproxyPaths',
        stateModule.portproxyPaths,
      ),
      ownerLockPath: pickModuleFn(
        deps,
        'state',
        'ownerLockPath',
        stateModule.ownerLockPath,
      ),
      updateSlice: pickModuleFn(deps, 'state', 'updateSlice', stateModule.updateSlice),
    },
    sandbox: {
      allocateSandbox: pickModuleFn(
        deps,
        'sandbox',
        'allocateSandbox',
        sandboxModule.allocateSandbox,
      ),
      releaseSandboxAllocation: pickModuleFn(
        deps,
        'sandbox',
        'releaseSandboxAllocation',
        sandboxModule.releaseSandboxAllocation,
      ),
      buildManagedComposeEnv: pickModuleFn(
        deps,
        'sandbox',
        'buildManagedComposeEnv',
        sandboxModule.buildManagedComposeEnv,
      ),
      wslPath: pickModuleFn(deps, 'sandbox', 'wslPath', sandboxModule.wslPath),
      buildComposeCommand: pickModuleFn(
        deps,
        'sandbox',
        'buildComposeCommand',
        sandboxModule.buildComposeCommand,
      ),
      startSandbox: pickModuleFn(deps, 'sandbox', 'startSandbox', sandboxModule.startSandbox),
      waitForHealth: pickModuleFn(
        deps,
        'sandbox',
        'waitForHealth',
        sandboxModule.waitForHealth,
      ),
      stopSandbox: pickModuleFn(deps, 'sandbox', 'stopSandbox', sandboxModule.stopSandbox),
      probeSandboxStack: pickModuleFn(
        deps,
        'sandbox',
        'probeSandboxStack',
        sandboxModule.probeSandboxStack,
      ),
    },
    portproxy: {
      syncPortproxy: pickModuleFn(
        deps,
        'portproxy',
        'syncPortproxy',
        portproxyModule.syncPortproxy,
      ),
      clearPortproxyRules: pickModuleFn(
        deps,
        'portproxy',
        'clearPortproxyRules',
        portproxyModule.clearPortproxyRules,
      ),
      isHelperInstalled: pickModuleFn(
        deps,
        'portproxy',
        'isHelperInstalled',
        portproxyModule.isHelperInstalled,
      ),
      ownerKeyFor: pickModuleFn(deps, 'portproxy', 'ownerKeyFor', portproxyModule.ownerKeyFor),
      helperInstallHint: pickModuleFn(
        deps,
        'portproxy',
        'helperInstallHint',
        portproxyModule.helperInstallHint,
      ),
      validatePortproxyRules: pickModuleFn(
        deps,
        'portproxy',
        'validatePortproxyRules',
        portproxyModule.validatePortproxyRules,
      ),
    },
  };
};

const attachWarnings = (result, ctx) => {
  if (!isPlainObject(result) || !Array.isArray(ctx.warnings) || ctx.warnings.length === 0) {
    return result;
  }
  return { ...result, warnings: [...ctx.warnings] };
};

const getDeferredWorktreeDirectory = (removal) => {
  if (!isPlainObject(removal)) return null;
  const deferredDirectory = removal.deferredDirectory;
  return typeof deferredDirectory === 'string' && deferredDirectory.trim().length > 0
    ? deferredDirectory
    : null;
};

const recordDeferredWorktreeWarning = (ctx, sliceId, removal) => {
  const deferredDirectory = getDeferredWorktreeDirectory(removal);
  if (deferredDirectory === null) return;
  ctx.warnings.push(
    `Worktree contents and branch "feat/${sliceId}" for slice "${sliceId}" were removed, but empty directory "${deferredDirectory}" could not be deleted (a process likely still uses it as its working directory). Stop processes such as MCP servers, terminals, language servers, or watchers using it, then delete the empty directory manually before reusing slice "${sliceId}".`,
  );
};

const normalizePathForComparison = (value) => {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  let resolved = path.resolve(value);
  if (process.platform === 'win32') resolved = resolved.toLowerCase();
  return resolved;
};

const sameDirectory = (left, right) => {
  const a = normalizePathForComparison(left);
  const b = normalizePathForComparison(right);
  return a !== null && b !== null && a === b;
};

const realPathOrResolved = (value) => {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
};

const sameLocation = (left, right) =>
  sameDirectory(realPathOrResolved(left), realPathOrResolved(right));

const isPathInside = (parent, child) => {
  const relative = path.relative(parent, child);
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const cloneCleanup = (cleanup) => {
  if (!isPlainObject(cleanup)) return {};
  try {
    const cloned = cloneJson(cleanup);
    return isPlainObject(cloned) ? cloned : {};
  } catch {
    return {};
  }
};

const withStartCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const start = isPlainObject(cleanup.start) ? cleanup.start : {};
  cleanup.start = { ...start, ...patch };
  return { ...record, cleanup };
};

const withRollbackCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const rollback = isPlainObject(cleanup.rollback) ? cleanup.rollback : {};
  cleanup.rollback = { ...rollback, ...patch };
  return { ...record, cleanup };
};

const configForRecord = (config) => ({
  worktree: cloneJson(config.worktree),
  sandbox: cloneJson(config.sandbox),
});

const createSliceRecord = ({
  sliceId,
  specPath,
  planPath,
  worktreePath,
  branch,
  integrationBranch,
  mainRoot,
  integrationBaseSha,
  sessionId,
  config,
  timestamp,
}) => ({
  schemaVersion: 1,
  sliceId,
  specPath,
  planPath,
  worktreePath,
  branch,
  integrationBranch,
  mainRoot,
  integrationBaseSha,
  sliceBaseSha: null,
  phase: 'starting',
  pendingMove: null,
  sessionId,
  config: configForRecord(config),
  sandboxEnabled: config.sandbox?.enabled === true,
  mergedSha: null,
  cleanup: {},
  createdAt: timestamp,
  updatedAt: timestamp,
});

const invokeWithLock = (ctx, paths, sliceId, fn) => {
  try {
    return Promise.resolve(
      ctx.state.withLock(
        paths.sliceLockPath(sliceId),
        async () => fn(),
        ctx.lockOptions ?? {},
      ),
    );
  } catch (err) {
    return Promise.reject(err);
  }
};

const withLocalExcludeLock = (ctx, paths, fn) => {
  try {
    return Promise.resolve(
      ctx.state.withLock(
        path.join(paths.locksDir, 'local-exclude.lock'),
        fn,
        ctx.lockOptions ?? {},
      ),
    );
  } catch (err) {
    return Promise.reject(err);
  }
};

const normalizeRepoRelPath = (value) => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    return null;
  }
  const slashPath = value.replace(/\\/g, '/');
  if (
    slashPath.startsWith('/') ||
    /^[A-Za-z]:/.test(slashPath) ||
    path.posix.isAbsolute(slashPath) ||
    path.win32.isAbsolute(value)
  ) {
    return null;
  }
  const segments = [];
  for (const segment of slashPath.split('/')) {
    if (segment === '') return null;
    if (segment === '.') continue;
    if (segment === '..') return null;
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : null;
};

const sameNormalizedRepoRel = (left, right) => {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (process.platform === 'win32') return left.toLowerCase() === right.toLowerCase();
  return left === right;
};

const resolveDerivedRelFromRecordOrConfig = (ctx, record) => {
  if (!isPlainObject(record)) return null;
  const direct = normalizeRepoRelPath(record.derivedComposeFile);
  if (direct !== null) return direct;
  const composeFile =
    record.config?.sandbox?.composeFile ?? record.config?.sandbox?.compose_file;
  if (typeof composeFile !== 'string' || composeFile.trim().length === 0) return null;
  try {
    return normalizeRepoRelPath(ctx.compose.deriveComposePath(composeFile));
  } catch {
    return null;
  }
};

const assertDerivedComposeNotTrackedOnBranch = async (ctx, { mainRoot, record, sliceId }) => {
  if (!isPlainObject(record) || record.sandboxEnabled !== true) return;
  const derivedRel = resolveDerivedRelFromRecordOrConfig(ctx, record);
  if (derivedRel === null) return;
  const tracked = await Promise.resolve(
    ctx.git.isTrackedAtRef(mainRoot, record.branch, derivedRel),
  );
  if (tracked === true) {
    throw new SliceError(
      `Cannot close slice "${sliceId}": generated compose file "${derivedRel}" is tracked on branch "${record.branch}"; remove it from the branch before closing`,
      {
        code: 'COMPOSE_DERIVED_PATH_CONFLICT',
        details: { sliceId, path: derivedRel, branch: record.branch },
      },
    );
  }
};

const isPathInsideRoot = (rootAbs, absPath) => {
  const relative = path.relative(path.resolve(rootAbs), path.resolve(absPath));
  return (
    relative !== '' &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

const normalizeCopyRelEntry = (rootAbs, entry) => {
  if (typeof entry !== 'string' || entry.trim().length === 0 || entry.includes('\0')) {
    return null;
  }
  if (
    path.posix.isAbsolute(entry) ||
    path.win32.isAbsolute(entry) ||
    /^[A-Za-z]:/.test(entry)
  ) {
    return null;
  }
  const rootResolved = path.resolve(rootAbs);
  const abs = path.resolve(rootResolved, entry);
  const rel = path.relative(rootResolved, abs);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join('/');
};

const lstatEntryExists = (absPath) => {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    if (err && err.code === 'ENOTDIR') return true;
    throw err;
  }
};

const isDerivedComposeResultValid = (compose) =>
  isPlainObject(compose) &&
  Array.isArray(compose.logicalPorts) &&
  typeof compose.composeAbs === 'string' &&
  compose.composeAbs.trim().length > 0 &&
  typeof compose.baseDir === 'string' &&
  compose.baseDir.trim().length > 0 &&
  typeof compose.derivedRel === 'string' &&
  typeof compose.derivedAbs === 'string' &&
  compose.derivedAbs.trim().length > 0 &&
  Array.isArray(compose.interpolatedVars) &&
  typeof compose.requiresDerivation === 'boolean' &&
  typeof compose.content === 'string';

const assertDerivedComposeResult = (compose) => {
  if (!isDerivedComposeResultValid(compose)) {
    throw new SliceError('Compose derivation returned an invalid result', {
      code: 'COMPOSE_INVALID_RESULT',
    });
  }
  const derivedRel = normalizeRepoRelPath(compose.derivedRel);
  if (derivedRel === null) {
    throw new SliceError('Compose derivation returned an invalid derived compose path', {
      code: 'COMPOSE_INVALID_RESULT',
    });
  }
  return derivedRel;
};

const writeDerivedComposeFileExclusive = (
  filePath,
  content,
  derivedRel,
  { skipIfExists = false } = {},
) => {
  let fd;
  try {
    fd = fs.openSync(filePath, 'wx', 0o644);
  } catch (err) {
    if (skipIfExists && err && err.code === 'EEXIST') return false;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Failed to write generated compose file "${derivedRel}": ${detail}`,
      {
        code: 'COMPOSE_DERIVED_WRITE_FAILED',
        details: {
          path: derivedRel,
          ...(err && typeof err.code === 'string' ? { causeCode: err.code } : {}),
          error: detail,
        },
      },
    );
  }
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup after a failed write.
      }
    }
    try {
      fs.unlinkSync(filePath);
    } catch {
      // Partial file may already be gone.
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Failed to write generated compose file "${derivedRel}": ${detail}`,
      {
        code: 'COMPOSE_DERIVED_WRITE_FAILED',
        details: {
          path: derivedRel,
          ...(err && typeof err.code === 'string' ? { causeCode: err.code } : {}),
          error: detail,
        },
      },
    );
  }
  return true;
};

const cleanupDerivedComposeExclude = async (
  ctx,
  { mainRoot, paths, sliceId, record, sandboxRecord, worktreePath },
) => {
  const normalizeCandidate = (value) => {
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    return normalizeRepoRelPath(value);
  };
  const sliceDerivedRel = normalizeCandidate(record?.derivedComposeFile);
  const sandboxDerivedRel = normalizeCandidate(sandboxRecord?.derivedComposeFile);
  let derivedRel = sliceDerivedRel;
  let fromConfigFallback = false;
  if (!derivedRel) derivedRel = sandboxDerivedRel;
  if (!derivedRel) {
    if (record?.sandboxEnabled !== true) return;
    try {
      const composeFile =
        record?.config?.sandbox?.composeFile ?? record?.config?.sandbox?.compose_file;
      if (typeof composeFile === 'string' && composeFile.trim().length > 0) {
        derivedRel = normalizeCandidate(ctx.compose.deriveComposePath(composeFile));
        fromConfigFallback = derivedRel !== null;
      }
    } catch {
      derivedRel = null;
    }
  }
  if (!derivedRel) return;

  if (typeof worktreePath === 'string' && worktreePath.trim().length > 0) {
    const derivedAbs = path.resolve(worktreePath, ...derivedRel.split('/'));
    const sandboxOwnsFile =
      isPlainObject(sandboxRecord) &&
      sandboxDerivedRel !== null &&
      sameNormalizedRepoRel(sandboxDerivedRel, derivedRel);
    const shouldRemoveFile =
      !fromConfigFallback &&
      (record?.cleanup?.start?.derivedComposeWritten === true ||
        record?.cleanup?.resume?.derivedComposeWritten === true ||
        sandboxOwnsFile);
    if (shouldRemoveFile) {
      try {
        const stat = fs.lstatSync(derivedAbs);
        if (stat.isFile()) {
          fs.unlinkSync(derivedAbs);
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
  }

  const hasOtherReferences = () => {
    const slices = ctx.state.listSlices(paths);
    if (Array.isArray(slices)) {
      for (const item of slices) {
        if (!isPlainObject(item) || item.sliceId === sliceId) continue;
        const otherRel = normalizeCandidate(item.derivedComposeFile);
        if (otherRel && sameNormalizedRepoRel(otherRel, derivedRel)) return true;
      }
    }
    const sandboxes = ctx.state.listSandboxes(paths);
    if (Array.isArray(sandboxes)) {
      for (const item of sandboxes) {
        if (!isPlainObject(item) || item.sliceId === sliceId) continue;
        const otherRel = normalizeCandidate(item.derivedComposeFile);
        if (otherRel && sameNormalizedRepoRel(otherRel, derivedRel)) return true;
      }
    }
    return false;
  };

  await Promise.resolve(
    withLocalExcludeLock(ctx, paths, async () => {
      if (hasOtherReferences()) return;
      await Promise.resolve(ctx.git.removeLocalExclude(mainRoot, derivedRel));
    }),
  );
};

const ensureDerivedComposeForRollback = async (
  ctx,
  { mainRoot, paths, sliceId, record, sandboxRecord },
) => {
  if (!isPlainObject(sandboxRecord) || sandboxRecord.stackStatus === 'destroyed') {
    return sandboxRecord;
  }
  const projectName =
    typeof sandboxRecord.projectName === 'string' &&
    sandboxRecord.projectName.trim().length > 0
      ? sandboxRecord.projectName
      : ctx.config.composeProjectName(sliceId, mainRoot);
  const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
    mainRoot,
    paths,
    sliceId,
    record,
    sandboxRecord,
    worktreePath: recordWorktreePath(record, mainRoot, sliceId),
    operation: 'rollback',
    projectName,
    onWritten: () => {},
  });
  return ensured.sandboxRecord;
};

const readRecordedDerivedPath = ({ source, record, field, sliceId }) => {
  if (!isPlainObject(record) || !hasOwn(record, field) || record[field] === undefined) {
    return { present: false, normalized: null };
  }
  const raw = record[field];
  const normalized = normalizeRepoRelPath(raw);
  if (normalized === null) {
    throw new SliceError(
      `Recorded generated compose path in ${source}.${field} is invalid; expected a canonical repo-relative path`,
      {
        code: 'COMPOSE_DERIVED_PATH_CONFLICT',
        details: {
          ...(sliceId !== undefined && sliceId !== null ? { sliceId } : {}),
          field,
          source,
          path: raw,
        },
      },
    );
  }
  return { present: true, raw, normalized };
};

const assertRecordedDerivedPathMatches = ({
  recorded,
  source,
  field,
  sliceId,
  derivedRel,
}) => {
  if (!recorded.present) return;
  if (sameNormalizedRepoRel(recorded.normalized, derivedRel)) return;
  throw new SliceError(
    `Recorded generated compose path "${recorded.normalized}" in ${source}.${field} conflicts with the derived compose path "${derivedRel}" for slice "${sliceId}"`,
    {
      code: 'COMPOSE_DERIVED_PATH_CONFLICT',
      details: {
        sliceId,
        field,
        source,
        expected: derivedRel,
        actual: recorded.normalized,
      },
    },
  );
};

const assertComposeValidationResult = (compose) => {
  if (
    !isPlainObject(compose) ||
    !Array.isArray(compose.logicalPorts) ||
    !compose.logicalPorts.every(
      (port) => Number.isInteger(port) && port >= 1 && port <= 65535,
    ) ||
    typeof compose.composeAbs !== 'string' ||
    compose.composeAbs.trim().length === 0 ||
    typeof compose.baseDir !== 'string' ||
    compose.baseDir.trim().length === 0 ||
    typeof compose.derivedRel !== 'string' ||
    !Array.isArray(compose.interpolatedVars) ||
    !compose.interpolatedVars.every((item) => typeof item === 'string') ||
    typeof compose.requiresDerivation !== 'boolean'
  ) {
    throw new SliceError('Compose validation returned an invalid result', {
      code: 'COMPOSE_INVALID_RESULT',
    });
  }
  const derivedRel = normalizeRepoRelPath(compose.derivedRel);
  if (derivedRel === null) {
    throw new SliceError('Compose validation returned an invalid result', {
      code: 'COMPOSE_INVALID_RESULT',
    });
  }
  return derivedRel;
};

const assertSandboxRecordPortMap = (sandboxRecord, logicalPorts) => {
  if (!isPlainObject(sandboxRecord)) return;
  if (!isPlainObject(sandboxRecord.portMap)) {
    throw new SliceError('Sandbox record is missing its port allocation map', {
      code: 'SANDBOX_INVALID_RECORD',
    });
  }
  const recordedPorts = [];
  for (const key of Object.keys(sandboxRecord.portMap)) {
    if (!LOGICAL_PORT_PATTERN.test(key)) {
      throw new SliceError(`Invalid logical port key "${key}"`, {
        code: 'SANDBOX_INVALID_PORT_MAP',
        details: { key },
      });
    }
    const logicalPort = Number(key);
    if (logicalPort < 1 || logicalPort > 65535) {
      throw new SliceError(`Logical port ${logicalPort} is outside 1..65535`, {
        code: 'SANDBOX_INVALID_PORT_MAP',
        details: { key },
      });
    }
    recordedPorts.push(logicalPort);
  }
  recordedPorts.sort((left, right) => left - right);
  for (const logicalPort of recordedPorts) {
    const hostPort = sandboxRecord.portMap[String(logicalPort)];
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      throw new SliceError(
        `Invalid host port for logical port ${logicalPort}; expected integer 1..65535`,
        {
          code: 'SANDBOX_INVALID_PORT_MAP',
          details: { logicalPort, hostPort },
        },
      );
    }
  }
  const composePorts = (Array.isArray(logicalPorts) ? [...logicalPorts] : []).sort(
    (left, right) => left - right,
  );
  if (
    recordedPorts.length !== composePorts.length ||
    recordedPorts.some((port, index) => port !== composePorts[index])
  ) {
    throw new SliceError(
      `Compose logical ports (${composePorts.join(', ') || 'none'}) do not match the recorded sandbox allocation (${recordedPorts.join(', ') || 'none'}); restore the original compose file to the recorded logical ports and retry, or discard or recreate the slice sandbox instead of resuming`,
      {
        code: 'COMPOSE_PORTS_MISMATCH',
        details: { recordedPorts, composePorts },
      },
    );
  }
};

const derivedWriteFailedError = (derivedRel, err) => {
  const detail = err instanceof Error ? err.message : String(err);
  return new SliceError(
    `Failed to write generated compose file "${derivedRel}": ${detail}`,
    {
      code: 'COMPOSE_DERIVED_WRITE_FAILED',
      details: {
        path: derivedRel,
        ...(err && typeof err.code === 'string' ? { causeCode: err.code } : {}),
        error: detail,
      },
    },
  );
};

const ensureDerivedComposeForLifecycle = async (
  ctx,
  {
    mainRoot,
    paths,
    sliceId,
    record,
    sandboxRecord,
    worktreePath,
    operation,
    projectName,
    onPrepared,
    onWritten,
  },
) => {
  const sandboxConfig = record?.config?.sandbox;
  const composeFile =
    isPlainObject(sandboxRecord) &&
    typeof sandboxRecord.composeFile === 'string' &&
    sandboxRecord.composeFile.trim().length > 0
      ? sandboxRecord.composeFile
      : sandboxConfig?.composeFile ?? sandboxConfig?.compose_file;
  if (typeof composeFile !== 'string' || composeFile.trim().length === 0) {
    throw new SliceError('Sandbox compose file path is invalid', {
      code: 'CONFIG_INVALID',
    });
  }

  const sandboxDerived = readRecordedDerivedPath({
    source: 'sandbox',
    record: sandboxRecord,
    field: 'derivedComposeFile',
    sliceId,
  });

  const validation = await Promise.resolve(
    ctx.compose.validateCompose({ root: worktreePath, composeFile }),
  );
  assertComposeValidationResult(validation);

  const needsDerived =
    sandboxDerived.present || validation.requiresDerivation === true;
  if (!needsDerived) {
    assertSandboxRecordPortMap(sandboxRecord, validation.logicalPorts);
    return {
      used: false,
      derivedRel: null,
      content: null,
      changed: false,
      requiresDerivation: false,
      sandboxRecord,
    };
  }

  const sliceDerived = readRecordedDerivedPath({
    source: 'slice',
    record,
    field: 'derivedComposeFile',
    sliceId,
  });

  const effectiveProjectName =
    typeof projectName === 'string' && projectName.trim().length > 0
      ? projectName
      : ctx.config.composeProjectName(sliceId, mainRoot);
  const derived = await Promise.resolve(
    ctx.compose.deriveCompose({
      root: worktreePath,
      composeFile,
      projectName: effectiveProjectName,
    }),
  );
  const derivedRel = assertDerivedComposeResult(derived);
  if (!isPathInsideRoot(worktreePath, derived.derivedAbs)) {
    throw new SliceError(
      'Compose derivation returned a derived compose path outside the slice worktree',
      { code: 'COMPOSE_INVALID_RESULT' },
    );
  }
  assertRecordedDerivedPathMatches({
    recorded: sandboxDerived,
    source: 'sandbox',
    field: 'derivedComposeFile',
    sliceId,
    derivedRel,
  });
  assertRecordedDerivedPathMatches({
    recorded: sliceDerived,
    source: 'slice',
    field: 'derivedComposeFile',
    sliceId,
    derivedRel,
  });
  assertSandboxRecordPortMap(sandboxRecord, derived.logicalPorts);

  const branch =
    isPlainObject(record) &&
    typeof record.branch === 'string' &&
    record.branch.trim().length > 0
      ? record.branch
      : null;
  const tracked =
    branch !== null
      ? await Promise.resolve(ctx.git.isTrackedAtRef(mainRoot, branch, derivedRel))
      : await Promise.resolve(ctx.git.isTrackedAtHead(worktreePath, derivedRel));
  if (tracked === true) {
    throw new SliceError(
      branch !== null
        ? `Generated compose path "${derivedRel}" is tracked on branch "${branch}" for slice "${sliceId}"; remove it from the branch before continuing`
        : `Generated compose path "${derivedRel}" is tracked in the slice worktree for slice "${sliceId}"; remove it before continuing`,
      {
        code: 'COMPOSE_DERIVED_PATH_CONFLICT',
        details: {
          sliceId,
          path: derivedRel,
          ...(branch !== null ? { branch } : {}),
        },
      },
    );
  }

  const derivedAbs = path.resolve(worktreePath, ...derivedRel.split('/'));
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(derivedAbs);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  const owned =
    sandboxDerived.present ||
    sliceDerived.present ||
    record?.cleanup?.start?.derivedComposeWritten === true ||
    record?.cleanup?.resume?.derivedComposeWritten === true;
  if (existingStat !== null) {
    if (!existingStat.isFile()) {
      throw new SliceError(
        `Generated compose path "${derivedRel}" already exists in the slice worktree and is not a regular file; refusing to overwrite it`,
        {
          code: 'COMPOSE_DERIVED_PATH_CONFLICT',
          details: { sliceId, path: derivedRel },
        },
      );
    }
    if (!owned) {
      throw new SliceError(
        `Generated compose path "${derivedRel}" already exists in the slice worktree and is not owned by SOWA; refusing to overwrite it`,
        {
          code: 'COMPOSE_DERIVED_PATH_CONFLICT',
          details: { sliceId, path: derivedRel },
        },
      );
    }
  }

  if (typeof onPrepared === 'function') {
    await Promise.resolve(onPrepared({ derivedRel }));
  }

  await Promise.resolve(
    withLocalExcludeLock(ctx, paths, async () => {
      await Promise.resolve(ctx.git.ensureLocalExclude(worktreePath, derivedRel));
    }),
  );

  let changed = false;
  if (existingStat === null) {
    writeDerivedComposeFileExclusive(derivedAbs, derived.content, derivedRel);
    changed = true;
  } else {
    let existingContent;
    try {
      existingContent = fs.readFileSync(derivedAbs, 'utf8');
    } catch (err) {
      throw derivedWriteFailedError(derivedRel, err);
    }
    if (existingContent !== derived.content) {
      try {
        fs.unlinkSync(derivedAbs);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') {
          throw derivedWriteFailedError(derivedRel, err);
        }
      }
      writeDerivedComposeFileExclusive(derivedAbs, derived.content, derivedRel);
      changed = true;
    }
  }

  const dirty = await Promise.resolve(ctx.git.getDirty(worktreePath));
  if (!Array.isArray(dirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const derivedIsDirty = dirty.some((entry) => {
    const dirtyPath = isPlainObject(entry) ? entry.path : null;
    const normalizedDirty = normalizeRepoRelPath(dirtyPath);
    return normalizedDirty !== null && sameNormalizedRepoRel(normalizedDirty, derivedRel);
  });
  if (derivedIsDirty) {
    throw new SliceError(
      `Generated compose file "${derivedRel}" is still reported as dirty in the slice worktree; the local git exclude entry was not applied`,
      { code: 'COMPOSE_DERIVED_NOT_IGNORED', details: { path: derivedRel } },
    );
  }

  if (typeof onWritten === 'function') {
    await Promise.resolve(onWritten({ derivedRel, changed }));
  }

  const updatedSandboxRecord = isPlainObject(sandboxRecord)
    ? { ...sandboxRecord, derivedComposeFile: derivedRel }
    : sandboxRecord;
  return {
    used: true,
    derivedRel,
    content: derived.content,
    changed,
    requiresDerivation: derived.requiresDerivation === true,
    sandboxRecord: updatedSandboxRecord,
  };
};

const derivedLifecycleFailedError = (sliceId, derivedRel, err, operation) => {
  const detail = err instanceof Error ? err.message : String(err);
  const label = derivedRel ?? '(unknown)';
  const op =
    typeof operation === 'string' && operation.trim().length > 0 ? operation : 'lifecycle';
  const causeCode = err && typeof err.code === 'string' && err.code.length > 0 ? err.code : null;
  return new SliceError(
    `Cannot regenerate generated compose file "${label}" for slice "${sliceId}" during ${op}: ${detail}. Worktree and state were kept; restore the original compose file and run slice recover --slice ${sliceId}.`,
    {
      code: 'COMPOSE_DERIVED_REGENERATION_FAILED',
      details: {
        sliceId,
        path: derivedRel ?? null,
        operation: op,
        ...(causeCode !== null ? { causeCode } : {}),
        error: detail,
      },
    },
  );
};

const resolveLifecycleDerivedRelFallback = (ctx, args) => {
  if (!isPlainObject(args)) return null;
  if (isPlainObject(args.sandboxRecord)) {
    const fromSandbox = normalizeRepoRelPath(args.sandboxRecord.derivedComposeFile);
    if (fromSandbox !== null) return fromSandbox;
  }
  if (isPlainObject(args.record)) {
    const fromSlice = normalizeRepoRelPath(args.record.derivedComposeFile);
    if (fromSlice !== null) return fromSlice;
  }
  const composeFile =
    isPlainObject(args.sandboxRecord) &&
    typeof args.sandboxRecord.composeFile === 'string' &&
    args.sandboxRecord.composeFile.trim().length > 0
      ? args.sandboxRecord.composeFile
      : args.record?.config?.sandbox?.composeFile ??
        args.record?.config?.sandbox?.compose_file;
  if (typeof composeFile === 'string' && composeFile.trim().length > 0) {
    try {
      const derived = normalizeRepoRelPath(ctx.compose.deriveComposePath(composeFile));
      if (derived !== null) return derived;
    } catch {
      // Best-effort fallback when the configured compose path is invalid.
    }
  }
  return null;
};

const ensureDerivedComposeOrThrow = async (ctx, args) => {
  try {
    return await ensureDerivedComposeForLifecycle(ctx, args);
  } catch (err) {
    if (
      err instanceof SliceError &&
      (err.code === 'COMPOSE_PORTS_MISMATCH' ||
        err.code === 'COMPOSE_DERIVED_PATH_CONFLICT')
    ) {
      throw err;
    }
    const fallback = resolveLifecycleDerivedRelFallback(ctx, args);
    const detailPath =
      err instanceof SliceError &&
      isPlainObject(err.details) &&
      typeof err.details.path === 'string'
        ? normalizeRepoRelPath(err.details.path)
        : null;
    const derivedRel = fallback ?? detailPath;
    throw derivedLifecycleFailedError(
      args?.sliceId ?? null,
      derivedRel,
      err,
      args?.operation,
    );
  }
};

const updateSliceUnderLock = (ctx, paths, sliceId, mutate) => {
  const current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) {
    throw new SliceError(`Slice record "${sliceId}" does not exist`, {
      code: 'SLICE_NOT_FOUND',
      details: { sliceId },
    });
  }
  const next = mutate({ ...current, cleanup: cloneCleanup(current.cleanup) });
  if (!isPlainObject(next)) {
    throw new SliceError(`Slice update for "${sliceId}" must produce a record object`, {
      code: 'STATE_INVALID_RECORD',
      details: { sliceId },
    });
  }
  const updated = { ...next, updatedAt: ctx.nowIso() };
  ctx.state.writeSlice(paths, sliceId, updated);
  return updated;
};

const persistSliceDerivedComposeFileLocked = async (ctx, paths, sliceId, derivedRel) => {
  const current = ctx.state.readSlice(paths, sliceId, null);
  if (!isPlainObject(current)) return current;
  if (normalizeRepoRelPath(current.derivedComposeFile) !== null) return current;
  return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
    ...record,
    derivedComposeFile: derivedRel,
  }));
};

const ensureDerivedComposeWithOwnershipLocked = async (
  ctx,
  {
    mainRoot,
    paths,
    sliceId,
    record,
    sandboxRecord,
    worktreePath,
    operation,
    projectName,
    onPrepared,
    onWritten,
  },
) => {
  let latestRecord = record;
  const result = await ensureDerivedComposeOrThrow(ctx, {
    mainRoot,
    paths,
    sliceId,
    record,
    sandboxRecord,
    worktreePath,
    operation,
    projectName,
    onPrepared: async ({ derivedRel }) => {
      const persisted = await persistSliceDerivedComposeFileLocked(
        ctx,
        paths,
        sliceId,
        derivedRel,
      );
      if (isPlainObject(persisted)) latestRecord = persisted;
      if (typeof onPrepared === 'function') {
        await Promise.resolve(onPrepared({ derivedRel, record: latestRecord }));
      }
    },
    onWritten,
  });
  let latestSandboxRecord = sandboxRecord;
  if (isPlainObject(result.sandboxRecord)) {
    if (
      isPlainObject(sandboxRecord) &&
      result.sandboxRecord.derivedComposeFile !== sandboxRecord.derivedComposeFile
    ) {
      ctx.state.writeSandbox(paths, sliceId, result.sandboxRecord);
    }
    latestSandboxRecord = result.sandboxRecord;
  }
  return {
    result,
    record: latestRecord,
    sandboxRecord: latestSandboxRecord,
  };
};

const checkpointStart = (ctx, paths, sliceId, patch) =>
  updateSliceUnderLock(ctx, paths, sliceId, (current) =>
    withStartCheckpoint(current, patch),
  );

const persistRollbackProgress = (ctx, paths, sliceId, patch) => {
  const current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) return null;
  const next = {
    ...withRollbackCheckpoint(current, patch),
    updatedAt: ctx.nowIso(),
  };
  ctx.state.writeSlice(paths, sliceId, next);
  return next;
};

const normalizeDocsFile = (mainRoot, input, label) => {
  if (typeof input !== 'string' || input.trim().length === 0 || input.includes('\0')) {
    throw new SliceError(`A ${label} file path is required`, {
      code: 'DOCS_PATH_INVALID',
      details: { label, path: input },
    });
  }
  const abs = path.resolve(mainRoot, input);
  const relRaw = path.relative(mainRoot, abs);
  if (
    !relRaw ||
    relRaw === '..' ||
    relRaw.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relRaw)
  ) {
    throw new SliceError(
      `The ${label} file "${input}" must be inside the repository root`,
      { code: 'DOCS_PATH_INVALID', details: { label, path: input } },
    );
  }
  const rel = relRaw.split(path.sep).join('/');

  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new SliceError(`The ${label} file "${rel}" does not exist`, {
        code: 'DOCS_FILE_MISSING',
        details: { label, path: rel },
      });
    }
    throw new SliceError(`Failed to access ${label} file "${rel}": ${err.message}`, {
      code: 'DOCS_FILE_ACCESS_FAILED',
      details: { label, path: rel },
    });
  }
  if (!stat.isFile()) {
    throw new SliceError(`The ${label} path "${rel}" is not a regular file`, {
      code: 'DOCS_NOT_REGULAR_FILE',
      details: { label, path: rel },
    });
  }

  let rootReal;
  let fileReal;
  try {
    rootReal = fs.realpathSync(mainRoot);
    fileReal = fs.realpathSync(abs);
  } catch (err) {
    throw new SliceError(`Failed to resolve ${label} file "${rel}": ${err.message}`, {
      code: 'DOCS_PATH_RESOLVE_FAILED',
      details: { label, path: rel },
    });
  }
  if (!isPathInside(rootReal, fileReal)) {
    throw new SliceError(
      `The ${label} file "${rel}" resolves outside the repository root`,
      { code: 'DOCS_PATH_ESCAPE', details: { label, path: rel } },
    );
  }
  return { abs, rel, realPath: fileReal };
};

const backupDocsFiles = (mainRoot, backupDir, items) => {
  const backupAbs = path.resolve(backupDir);
  try {
    fs.mkdirSync(backupAbs, { recursive: true });
  } catch (err) {
    throw new SliceError(`Failed to create docs backup directory "${backupAbs}": ${err.message}`, {
      code: 'DOCS_BACKUP_FAILED',
      details: { path: backupAbs },
    });
  }
  for (const item of items) {
    const destination = path.resolve(backupAbs, ...item.rel.split('/'));
    try {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.copyFileSync(item.realPath ?? item.abs, destination);
    } catch (err) {
      throw new SliceError(
        `Failed to back up ${item.label} file "${item.rel}" to "${destination}": ${err.message}`,
        {
          code: 'DOCS_BACKUP_FAILED',
          details: { label: item.label, path: item.rel, destination },
        },
      );
    }
  }
};

const removeDirectoryQuietly = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup for partial directories created before state existed.
  }
};

const removeEmptySliceStateDir = (paths, sliceId) => {
  const dir = path.dirname(paths.docsBackupDir(sliceId));
  try {
    fs.rmdirSync(dir);
  } catch {
    // Directory is absent or still holds unexpected entries; leave it for inspection.
  }
};

const sessionSupports = (session, capability) => {
  if (!session || typeof session !== 'object') return false;
  const caps = session.capabilities;
  if (isPlainObject(caps) && caps[capability] === false) return false;
  return typeof session[capability] === 'function';
};

const getSessionDirectoryResult = async (session, sessionId) => {
  if (!sessionSupports(session, 'getDirectory')) {
    return { ok: false, reason: 'session adapter with getDirectory is unavailable' };
  }
  try {
    const directory = await Promise.resolve(session.getDirectory(sessionId));
    return { ok: true, directory };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `session.getDirectory failed: ${detail}` };
  }
};

const sessionMove = async (session, sessionId, directory, context) => {
  if (!sessionSupports(session, 'move')) {
    throw new SliceError(`${context}: session adapter with move is unavailable`, {
      code: 'SESSION_CAPABILITY_MISSING',
      details: { sessionId },
    });
  }
  try {
    await Promise.resolve(session.move(sessionId, directory));
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`${context}: ${detail}`, {
      code: 'SESSION_MOVE_FAILED',
      details: { sessionId, directory, error: detail },
    });
  }
};

const observeSessionAfterMove = async (session, sessionId, { worktreePath, mainRoot }) => {
  const result = await getSessionDirectoryResult(session, sessionId);
  if (!result.ok) {
    return { outcome: 'pending', directory: null, reason: result.reason };
  }
  const directory = result.directory;
  if (typeof directory === 'string' && sameDirectory(directory, worktreePath)) {
    return { outcome: 'worktree', directory };
  }
  if (directory === null || directory === undefined) {
    return { outcome: 'pending', directory };
  }
  if (typeof directory !== 'string' || directory.trim().length === 0) {
    return { outcome: 'pending', directory };
  }
  if (sameDirectory(directory, mainRoot)) {
    return { outcome: 'pending', directory };
  }
  return { outcome: 'mismatch', directory };
};

const ensureSessionAtMain = async ({ session, sessionId, mainRoot }) => {
  const initial = await getSessionDirectoryResult(session, sessionId);
  if (initial.ok && sameDirectory(initial.directory, mainRoot)) {
    return { ok: true };
  }
  if (!sessionSupports(session, 'move')) {
    return {
      ok: false,
      code: 'SESSION_ADAPTER_REQUIRED',
      reason: initial.ok
        ? `session directory is "${String(initial.directory)}" and session.move is unavailable`
        : initial.reason,
    };
  }
  let moveError = null;
  try {
    await Promise.resolve(session.move(sessionId, mainRoot));
  } catch (err) {
    moveError = err instanceof Error ? err.message : String(err);
  }
  const afterMove = await getSessionDirectoryResult(session, sessionId);
  if (afterMove.ok && sameDirectory(afterMove.directory, mainRoot)) {
    return { ok: true };
  }
  if (!afterMove.ok) {
    return {
      ok: false,
      code: 'ROLLBACK_SESSION_UNCONFIRMED',
      reason: moveError
        ? `session.move to main failed: ${moveError}; ${afterMove.reason}`
        : afterMove.reason,
    };
  }
  return {
    ok: false,
    code: 'ROLLBACK_SESSION_UNCONFIRMED',
    reason: moveError
      ? `session.move to main failed: ${moveError}; session directory is "${String(afterMove.directory)}" instead of "${mainRoot}"`
      : `session directory is "${String(afterMove.directory)}" instead of "${mainRoot}"`,
  };
};

const isBoundSessionId = (value) =>
  typeof value === 'string' && value.trim().length > 0;

const recordWorktreePath = (record, mainRoot, sliceId) =>
  typeof record?.worktreePath === 'string' && record.worktreePath.trim().length > 0
    ? path.resolve(mainRoot, record.worktreePath)
    : path.join(mainRoot, '.worktrees', sliceId);

const buildRulesForSandboxRecord = (sandboxRecord) => {
  const rules = [];
  if (!isPlainObject(sandboxRecord) || typeof sandboxRecord.ip !== 'string') {
    return rules;
  }
  const portMap = isPlainObject(sandboxRecord.portMap) ? sandboxRecord.portMap : {};
  for (const [logicalPort, hostPort] of Object.entries(portMap)) {
    if (!LOGICAL_PORT_PATTERN.test(logicalPort)) continue;
    const listenPort = Number(logicalPort);
    if (listenPort < 1 || listenPort > 65535) continue;
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) continue;
    rules.push({
      listenAddress: sandboxRecord.ip,
      listenPort,
      connectAddress: '127.0.0.1',
      connectPort: hostPort,
    });
  }
  rules.sort((a, b) => a.listenPort - b.listenPort);
  return rules;
};

const collectOwnerRules = (ctx, paths, { excludeSliceId, includeSliceId } = {}) => {
  const records = ctx.state.listSandboxes(paths);
  if (!Array.isArray(records)) return [];
  const rules = [];
  for (const record of records) {
    if (!isPlainObject(record)) continue;
    const id = typeof record.sliceId === 'string' ? record.sliceId : null;
    if (excludeSliceId && id === excludeSliceId) continue;
    const include = id !== null && id === includeSliceId;
    const status = record.stackStatus;
    if (status === 'destroyed' || status === 'stopped') continue;
    if (!include && status !== 'running' && status !== 'starting') continue;
    rules.push(...buildRulesForSandboxRecord(record));
  }
  return rules;
};

const assertPortproxyClear = (result, sliceId) => {
  if (result === undefined) return;
  if (!isPlainObject(result) || result.ok !== true) {
    throw new SliceError(`Portproxy clear did not confirm empty rules for slice "${sliceId}"`, {
      code: 'PORTROXY_SYNC_FAILED',
      details: { sliceId },
    });
  }
};

const rollbackStartTransaction = async (ctx, { mainRoot, paths, sliceId }) => {
  const prepared = await invokeWithLock(ctx, paths, sliceId, async () => {
    const current = ctx.state.readSlice(paths, sliceId, null);
    if (!current) return null;
    const bound = isBoundSessionId(current.sessionId);
    const next = {
      ...withRollbackCheckpoint(current, {
        step: 'session_return',
        sessionConfirmed: !bound,
      }),
      phase: 'rolling_back',
      pendingMove: bound
        ? {
            sessionId: current.sessionId,
            targetDirectory: mainRoot,
            reason: 'rollback',
          }
        : null,
      updatedAt: ctx.nowIso(),
    };
    ctx.state.writeSlice(paths, sliceId, next);
    return next;
  });

  if (!prepared) return { deleted: true };

  const boundSessionId = isBoundSessionId(prepared.sessionId) ? prepared.sessionId : null;
  if (boundSessionId) {
    const outcome = await ensureSessionAtMain({
      session: ctx.session,
      sessionId: boundSessionId,
      mainRoot,
    });
    if (!outcome.ok) {
      throw new SliceError(
        `Cannot roll back slice "${sliceId}": bound session "${boundSessionId}" could not be confirmed in the main checkout (${outcome.reason}). Worktree and state were kept in phase rolling_back; resolve the session location and run slice recover --slice ${sliceId}.`,
        {
          code: outcome.code ?? 'ROLLBACK_SESSION_UNCONFIRMED',
          details: { sliceId, sessionId: boundSessionId, reason: outcome.reason },
        },
      );
    }
  }

  const cleanup = await invokeWithLock(ctx, paths, sliceId, async () => {
    const current = ctx.state.readSlice(paths, sliceId, null);
    if (!current) return { deleted: true };
    try {
      persistRollbackProgress(ctx, paths, sliceId, {
        step: 'sandbox_cleanup',
        sessionConfirmed: true,
      });

      let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
      const hadSandboxRecord = Boolean(sandboxRecord);
      if (sandboxRecord) {
        persistRollbackProgress(ctx, paths, sliceId, { step: 'stop_sandbox' });
        if (sandboxRecord.stackStatus !== 'destroyed') {
          sandboxRecord = await ensureDerivedComposeForRollback(ctx, {
            mainRoot,
            paths,
            sliceId,
            record: current,
            sandboxRecord,
          });
          let stopped;
          try {
            stopped = await Promise.resolve(
              ctx.sandbox.stopSandbox({
                sandboxRecord,
                config: current.config,
                worktreePath: recordWorktreePath(current, mainRoot, sliceId),
                mode: 'volumes',
                deps: ctx.sandboxDeps,
              }),
            );
          } catch (err) {
            throw toSliceError(
              err,
              'SANDBOX_STOP_FAILED',
              `Failed to stop sandbox for slice "${sliceId}"`,
            );
          }
          const destroyed = isPlainObject(stopped)
            ? { ...stopped, stackStatus: 'destroyed' }
            : { ...sandboxRecord, stackStatus: 'destroyed' };
          ctx.state.writeSandbox(paths, sliceId, destroyed);
        }
      }

      if (current.sandboxEnabled === true || hadSandboxRecord) {
        persistRollbackProgress(ctx, paths, sliceId, { step: 'release_allocation' });
        await Promise.resolve(
          ctx.sandbox.releaseSandboxAllocation({
            mainRoot,
            sliceId,
            stateHome: ctx.stateHome,
          }),
        );
        persistRollbackProgress(ctx, paths, sliceId, { step: 'delete_sandbox' });
        ctx.state.deleteSandbox(paths, sliceId);

        persistRollbackProgress(ctx, paths, sliceId, { step: 'clear_portproxy' });
        const remainingRules = collectOwnerRules(ctx, paths, { excludeSliceId: sliceId });
        if (remainingRules.length > 0) {
          const syncResult = await Promise.resolve(
            ctx.portproxy.syncPortproxy({
              mainRoot,
              rules: remainingRules,
              stateHome: ctx.stateHome,
              env: ctx.env,
              deps: ctx.portproxyDeps,
            }),
          );
          if (!isPlainObject(syncResult) || syncResult.ok !== true) {
            throw new SliceError(
              `Portproxy sync did not confirm remaining rules for slice "${sliceId}" during rollback`,
              { code: 'PORTROXY_SYNC_FAILED', details: { sliceId } },
            );
          }
        } else {
          const clearResult = await Promise.resolve(
            ctx.portproxy.clearPortproxyRules({
              mainRoot,
              stateHome: ctx.stateHome,
              env: ctx.env,
              deps: ctx.portproxyDeps,
            }),
          );
          assertPortproxyClear(clearResult, sliceId);
        }
        persistRollbackProgress(ctx, paths, sliceId, { portproxyCleared: true });
      }

      if (boundSessionId) {
        persistRollbackProgress(ctx, paths, sliceId, {
          step: 'confirm_session_before_worktree_removal',
        });
        const beforeRemove = await getSessionDirectoryResult(ctx.session, boundSessionId);
        if (!beforeRemove.ok || !sameDirectory(beforeRemove.directory, mainRoot)) {
          const reason = beforeRemove.ok
            ? `session directory is "${String(beforeRemove.directory)}" instead of "${mainRoot}"`
            : beforeRemove.reason;
          throw new SliceError(
            `Cannot remove worktree for slice "${sliceId}": bound session "${boundSessionId}" is not confirmed in the main checkout (${reason}). State remains in phase rolling_back; run slice recover --slice ${sliceId}.`,
            {
              code: 'ROLLBACK_SESSION_UNCONFIRMED',
              details: { sliceId, sessionId: boundSessionId, reason },
            },
          );
        }
      }

      persistRollbackProgress(ctx, paths, sliceId, { step: 'remove_worktree' });
      const removal = await Promise.resolve(
        ctx.git.removeWorktree(mainRoot, sliceId, { force: true }),
      );
      recordDeferredWorktreeWarning(ctx, sliceId, removal);

      persistRollbackProgress(ctx, paths, sliceId, { step: 'restore_docs' });
      const docsPaths = [current.specPath, current.planPath];
      if (docsPaths.some((item) => typeof item !== 'string' || item.length === 0)) {
        throw new SliceError(
          `Slice record "${sliceId}" is missing spec/plan paths; cannot restore docs`,
          { code: 'SLICE_RECORD_INVALID', details: { sliceId } },
        );
      }
      await Promise.resolve(
        ctx.git.restoreDocs({
          mainRoot,
          backupDir: paths.docsBackupDir(sliceId),
          paths: docsPaths,
        }),
      );
      removeEmptySliceStateDir(paths, sliceId);

      const rollbackCheckpoint = isPlainObject(current.cleanup?.rollback)
        ? current.cleanup.rollback
        : {};
      if (rollbackCheckpoint.derivedComposeCleaned !== true) {
        await cleanupDerivedComposeExclude(ctx, {
          mainRoot,
          paths,
          sliceId,
          record: current,
          sandboxRecord,
          worktreePath: recordWorktreePath(current, mainRoot, sliceId),
        });
        persistRollbackProgress(ctx, paths, sliceId, { derivedComposeCleaned: true });
      }

      persistRollbackProgress(ctx, paths, sliceId, { step: 'delete_state' });
      ctx.state.deleteSlice(paths, sliceId);
      return { deleted: true };
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw toSliceError(err, 'ROLLBACK_FAILED', `Rollback failed for slice "${sliceId}"`);
    }
  });

  return cleanup ?? { deleted: true };
};

const validateSandboxRuntimePreflight = async (ctx, config) => {
  const sandbox = config.sandbox;
  if (!isPlainObject(sandbox)) {
    throw new SliceError('Sandbox configuration is invalid', { code: 'CONFIG_INVALID' });
  }
  const hintFn = ctx.portproxy.helperInstallHint;
  const hint = typeof hintFn === 'function' ? hintFn() : '';
  const helper = await Promise.resolve(
    ctx.portproxy.isHelperInstalled({
      stateHome: ctx.stateHome,
      env: ctx.env,
      deps: ctx.portproxyDeps,
    }),
  );
  if (!isPlainObject(helper) || helper.installed !== true) {
    const reason =
      isPlainObject(helper) && typeof helper.reason === 'string' && helper.reason.length > 0
        ? `${helper.reason}; `
        : '';
    throw new SliceError(
      `Portproxy helper is not installed or unreachable: ${reason}${hint}`.trim(),
      {
        code: 'PORTROXY_HELPER_MISSING',
        details: { installed: Boolean(helper?.installed) },
      },
    );
  }
  if (helper.versionMatches !== true) {
    const reason =
      typeof helper.reason === 'string' && helper.reason.length > 0 ? `${helper.reason}; ` : '';
    throw new SliceError(
      `Portproxy helper version is not supported: ${reason}${hint}`.trim(),
      {
        code: 'PORTROXY_HELPER_VERSION_MISMATCH',
        details: { installed: true, versionMatches: false },
      },
    );
  }

  await Promise.resolve(
    ctx.config.renderEnv(config, {
      ip: '127.0.0.2',
      project: 'sowa-preflight',
      env: ctx.env,
    }),
  );
};

const validateSandboxPreflight = async (ctx, { mainRoot, config, sliceId }) => {
  const sandbox = config.sandbox;
  await validateSandboxRuntimePreflight(ctx, config);

  const projectName = ctx.config.composeProjectName(sliceId, mainRoot);
  const compose = await Promise.resolve(
    ctx.compose.deriveCompose({
      root: mainRoot,
      composeFile: sandbox.composeFile,
      projectName,
    }),
  );
  const derivedRel = assertDerivedComposeResult(compose);
  if (!isPathInsideRoot(mainRoot, compose.derivedAbs)) {
    throw new SliceError(
      'Compose derivation returned a derived compose path outside the repository root',
      { code: 'COMPOSE_INVALID_RESULT' },
    );
  }
  const composeRelRaw = path.relative(mainRoot, path.resolve(compose.composeAbs));
  if (
    !composeRelRaw ||
    composeRelRaw === '..' ||
    composeRelRaw.startsWith(`..${path.sep}`) ||
    path.isAbsolute(composeRelRaw)
  ) {
    throw new SliceError(
      `Compose file "${sandbox.composeFile}" must resolve inside the repository root`,
      { code: 'COMPOSE_PATH_INVALID' },
    );
  }
  const composeRel = composeRelRaw.split(path.sep).join('/');
  const tracked = await Promise.resolve(ctx.git.isTrackedAtHead(mainRoot, composeRel));
  if (!tracked) {
    throw new SliceError(
      `Compose file "${composeRel}" must be committed at HEAD in the main working tree before starting a slice`,
      { code: 'COMPOSE_NOT_TRACKED', details: { composeFile: composeRel } },
    );
  }

  const conflictError = (reason) =>
    new SliceError(
      `Generated compose path "${derivedRel}" conflicts with ${reason}; use a different sandbox.compose_file or remove the conflicting entry`,
      { code: 'COMPOSE_DERIVED_PATH_CONFLICT', details: { path: derivedRel } },
    );
  if (sameNormalizedRepoRel(derivedRel, composeRel)) {
    throw conflictError('the original compose file');
  }
  const copyEntries = Array.isArray(config.worktree?.copy) ? config.worktree.copy : [];
  for (const copyEntry of copyEntries) {
    const copyRel = normalizeCopyRelEntry(mainRoot, copyEntry);
    if (copyRel && sameNormalizedRepoRel(derivedRel, copyRel)) {
      throw conflictError('a worktree.copy entry');
    }
  }
  const derivedTracked = await Promise.resolve(ctx.git.isTrackedAtHead(mainRoot, derivedRel));
  if (derivedTracked) {
    throw conflictError('a file tracked at HEAD');
  }
  const derivedAbs = path.resolve(mainRoot, ...derivedRel.split('/'));
  if (lstatEntryExists(derivedAbs)) {
    throw conflictError('an existing file or directory in the main working tree');
  }

  await Promise.resolve(
    ctx.compose.scanManagedDotEnv(compose.baseDir, {
      interpolatedVars: compose.interpolatedVars,
    }),
  );

  return {
    logicalPorts: compose.logicalPorts,
    composeRel,
    composeAbs: compose.composeAbs,
    baseDir: compose.baseDir,
    derivedRel,
  };
};

const validateResumeSandboxPreflight = async (
  ctx,
  { worktreePath, config, sandboxRecord, sliceId },
) => {
  const sandbox = config.sandbox;
  if (!isPlainObject(sandbox)) {
    throw new SliceError('Sandbox configuration is invalid', { code: 'CONFIG_INVALID' });
  }
  await validateSandboxRuntimePreflight(ctx, config);

  const composeFile =
    isPlainObject(sandboxRecord) &&
    typeof sandboxRecord.composeFile === 'string' &&
    sandboxRecord.composeFile.trim().length > 0
      ? sandboxRecord.composeFile
      : sandbox.composeFile;
  if (typeof composeFile !== 'string' || composeFile.trim().length === 0) {
    throw new SliceError('Sandbox compose file path is invalid', { code: 'CONFIG_INVALID' });
  }

  const compose = await Promise.resolve(
    ctx.compose.validateCompose({ root: worktreePath, composeFile }),
  );
  const derivedRel = assertComposeValidationResult(compose);
  const composeRelRaw = path.relative(worktreePath, path.resolve(compose.composeAbs));
  if (
    !composeRelRaw ||
    composeRelRaw === '..' ||
    composeRelRaw.startsWith(`..${path.sep}`) ||
    path.isAbsolute(composeRelRaw)
  ) {
    throw new SliceError(
      `Compose file "${String(composeFile)}" must resolve inside the slice worktree root`,
      { code: 'COMPOSE_PATH_INVALID' },
    );
  }
  await Promise.resolve(
    ctx.compose.scanManagedDotEnv(compose.baseDir, {
      interpolatedVars: compose.interpolatedVars,
    }),
  );

  assertSandboxRecordPortMap(sandboxRecord, compose.logicalPorts);
  const recordedDerived = readRecordedDerivedPath({
    source: 'sandbox',
    record: sandboxRecord,
    field: 'derivedComposeFile',
    sliceId,
  });
  assertRecordedDerivedPathMatches({
    recorded: recordedDerived,
    source: 'sandbox',
    field: 'derivedComposeFile',
    sliceId,
    derivedRel,
  });

  return {
    logicalPorts: compose.logicalPorts,
    composeAbs: compose.composeAbs,
    baseDir: compose.baseDir,
    derivedRel,
    interpolatedVars: compose.interpolatedVars,
    requiresDerivation: compose.requiresDerivation,
  };
};

const formatDirtyList = (dirty) => {
  if (dirty.length === 0) return '(clean)';
  return dirty
    .map((entry) => {
      if (!isPlainObject(entry)) return String(entry);
      const status =
        typeof entry.status === 'string' && entry.status.trim().length > 0
          ? entry.status
          : '??';
      return `${status} ${entry.path}`;
    })
    .join(', ');
};

const checkStartCleanliness = async (ctx, { mainRoot, specItem, planItem }) => {
  const dirty = await Promise.resolve(ctx.git.getDirty(mainRoot));
  if (!Array.isArray(dirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const dirtyList = formatDirtyList(dirty);

  for (const [label, item] of [
    ['spec', specItem],
    ['plan', planItem],
  ]) {
    const tracked = await Promise.resolve(ctx.git.isTrackedAtHead(mainRoot, item.rel));
    if (tracked) {
      throw new SliceError(
        `The ${label} file "${item.rel}" is tracked at HEAD; spec and plan must be new untracked files in the main working tree. Actual dirty paths: ${dirtyList}. Rule: only "${specItem.rel}" and "${planItem.rel}" may exist as new untracked files; commit, stash, or remove every other change.`,
        {
          code: 'DOCS_TRACKED_AT_HEAD',
          details: { label, path: item.rel, dirty: dirty.map((entry) => entry?.path) },
        },
      );
    }
  }

  const expected = new Map([
    [specItem.rel, 'spec'],
    [planItem.rel, 'plan'],
  ]);
  const dirtyByPath = new Map();
  for (const entry of dirty) {
    if (isPlainObject(entry) && typeof entry.path === 'string') {
      dirtyByPath.set(entry.path, entry);
    }
  }
  const extra = dirty.filter(
    (entry) => isPlainObject(entry) && typeof entry.path === 'string' && !expected.has(entry.path),
  );
  const missing = [...expected.keys()].filter((rel) => !dirtyByPath.has(rel));
  const wrongStatus = [];
  for (const rel of expected.keys()) {
    const entry = dirtyByPath.get(rel);
    if (entry && entry.status !== '??') {
      wrongStatus.push({ rel, status: entry.status });
    }
  }

  if (extra.length > 0 || missing.length > 0 || wrongStatus.length > 0) {
    const parts = [];
    if (extra.length > 0) {
      parts.push(`Other dirty paths: ${extra.map((entry) => entry.path).join(', ')}.`);
    }
    if (missing.length > 0) {
      parts.push(`Not reported as untracked: ${missing.join(', ')}.`);
    }
    if (wrongStatus.length > 0) {
      parts.push(
        `Not untracked: ${wrongStatus
          .map((entry) => `${entry.rel} (${entry.status})`)
          .join(', ')}.`,
      );
    }
    throw new SliceError(
      `Cannot start slice: the main working tree must contain only the supplied spec and plan as new untracked files. Actual dirty paths: ${dirtyList}. Rule: only "${specItem.rel}" and "${planItem.rel}" may be untracked; commit, stash, or remove every other change and keep spec/plan untracked and unignored. ${parts.join(' ')}`.trim(),
      {
        code: 'MAIN_WORKTREE_DIRTY',
        details: {
          dirty: dirty.map((entry) => (isPlainObject(entry) ? entry.path : String(entry))),
          extra: extra.map((entry) => entry.path),
          missing,
          wrongStatus,
          specPath: specItem.rel,
          planPath: planItem.rel,
        },
      },
    );
  }
};

const ensureNoExistingSliceResources = async (ctx, { mainRoot, paths, sliceId }) => {
  const existingSlice = ctx.state.readSlice(paths, sliceId, null);
  if (existingSlice) {
    throw new SliceError(
      `Slice "${sliceId}" already has state; use slice resume, slice recover, slice teardown, or slice discard instead`,
      { code: 'SLICE_EXISTS', details: { sliceId } },
    );
  }
  const existingSandbox = ctx.state.readSandbox(paths, sliceId, null);
  if (existingSandbox) {
    throw new SliceError(
      `Slice "${sliceId}" already has a sandbox record; use slice teardown or slice discard instead of start`,
      { code: 'SANDBOX_EXISTS', details: { sliceId } },
    );
  }

  const worktreePath = path.join(mainRoot, '.worktrees', sliceId);
  if (fs.existsSync(worktreePath)) {
    throw new SliceError(
      `Worktree path "${worktreePath}" already exists; use another slice id or remove it before starting`,
      { code: 'WORKTREE_EXISTS', details: { sliceId, worktreePath } },
    );
  }

  const branch = `feat/${sliceId}`;
  let branchPresent = false;
  try {
    await Promise.resolve(ctx.git.getBranchTip(mainRoot, branch));
    branchPresent = true;
  } catch (err) {
    if (err instanceof SliceError && err.code === 'GIT_COMMAND_FAILED') {
      branchPresent = false;
    } else {
      throw err;
    }
  }
  if (branchPresent) {
    throw new SliceError(
      `Branch "${branch}" already exists; delete it or use another slice id before starting`,
      { code: 'BRANCH_EXISTS', details: { sliceId, branch } },
    );
  }

  const registry = ctx.state.readAllocations(ctx.stateHome);
  const allocations = isPlainObject(registry?.allocations) ? registry.allocations : {};
  const allocationKey = `${ctx.config.repoHash(mainRoot)}:${sliceId}`;
  if (hasOwn(allocations, allocationKey)) {
    throw new SliceError(
      `Sandbox allocation already exists for slice "${sliceId}"; use slice teardown or slice discard instead of start`,
      { code: 'ALLOCATION_EXISTS', details: { sliceId } },
    );
  }
};

const preflightStart = async (ctx, options) => {
  if (
    typeof options.mainRoot !== 'string' ||
    options.mainRoot.trim().length === 0 ||
    options.mainRoot.includes('\0')
  ) {
    throw new SliceError('startSlice requires a repository root path', {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }
  if (
    options.inputRoot !== undefined &&
    options.inputRoot !== null &&
    (typeof options.inputRoot !== 'string' ||
      options.inputRoot.trim().length === 0 ||
      options.inputRoot.includes('\0'))
  ) {
    throw new SliceError('startSlice inputRoot must be a non-empty path', {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }
  const configRoot = path.resolve(options.mainRoot);
  const inputRoot = path.resolve(
    options.inputRoot !== undefined && options.inputRoot !== null
      ? options.inputRoot
      : options.mainRoot,
  );

  const loaded = await Promise.resolve(ctx.config.loadConfig(configRoot, { env: ctx.env }));
  if (
    !isPlainObject(loaded) ||
    !isPlainObject(loaded.worktree) ||
    loaded.worktree.enabled !== true
  ) {
    throw new SliceError(
      'Slice isolation is disabled: .sowa/config.json is missing or worktree.enabled is not true. Enable worktree isolation in .sowa/config.json before starting a slice.',
      { code: 'ISOLATION_DISABLED' },
    );
  }
  if (!isPlainObject(loaded.sandbox)) {
    throw new SliceError('Sandbox configuration is invalid', { code: 'CONFIG_INVALID' });
  }
  const config = { worktree: loaded.worktree, sandbox: loaded.sandbox };

  let sessionId = options.sessionId ?? null;
  if (sessionId !== null) {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new SliceError('sessionId must be a non-empty string', {
        code: 'INVALID_SESSION_ID',
        details: { sessionId },
      });
    }
    if (
      !ctx.session ||
      typeof ctx.session !== 'object' ||
      !sessionSupports(ctx.session, 'move') ||
      !sessionSupports(ctx.session, 'getDirectory')
    ) {
      throw new SliceError(
        'Plugin slice start requires a session adapter with move and getDirectory capabilities before any mutation',
        { code: 'SESSION_CAPABILITY_MISSING' },
      );
    }
  }

  const resolvedMainRaw = await Promise.resolve(ctx.git.resolveMainRoot(inputRoot));
  if (typeof resolvedMainRaw !== 'string' || resolvedMainRaw.trim().length === 0) {
    throw new SliceError('Git returned an invalid main worktree path', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const mainRoot = path.resolve(resolvedMainRaw);
  if (!sameLocation(inputRoot, mainRoot) || !sameLocation(configRoot, mainRoot)) {
    throw new SliceError(
      `Slice start must run from the main worktree "${mainRoot}", not from a linked worktree or subdirectory ("${inputRoot}")`,
      { code: 'NOT_MAIN_WORKTREE', details: { inputRoot, mainRoot } },
    );
  }

  const integrationBranch = await Promise.resolve(ctx.git.getCurrentBranch(mainRoot));
  if (typeof integrationBranch !== 'string' || integrationBranch.trim().length === 0) {
    throw new SliceError('Git returned an invalid integration branch', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const integrationBaseSha = await Promise.resolve(ctx.git.getHead(mainRoot));
  if (typeof integrationBaseSha !== 'string' || integrationBaseSha.trim().length === 0) {
    throw new SliceError('Git returned an invalid integration base commit', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }

  const specItem = normalizeDocsFile(mainRoot, options.specPath, 'spec');
  const planItem = normalizeDocsFile(mainRoot, options.planPath, 'plan');
  if (specItem.rel === planItem.rel) {
    throw new SliceError('specPath and planPath must refer to different files', {
      code: 'DOCS_PATH_INVALID',
      details: { path: specItem.rel },
    });
  }

  const rawSliceId =
    options.sliceId === undefined || options.sliceId === null
      ? path.posix.basename(planItem.rel).replace(/\.md$/i, '')
      : options.sliceId;
  const sliceId = ctx.config.canonicalSliceId(rawSliceId);
  if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
    throw new SliceError(`Invalid slice id "${String(rawSliceId)}"`, {
      code: 'INVALID_SLICE_ID',
      details: { sliceId: rawSliceId },
    });
  }

  const sandboxEnabled = config.sandbox.enabled === true;
  let sandboxInfo = null;
  if (sandboxEnabled) {
    sandboxInfo = await validateSandboxPreflight(ctx, { mainRoot, config, sliceId });
  }

  const worktreeRel = `.worktrees/${sliceId}`;
  const ignored = await Promise.resolve(ctx.git.isIgnored(mainRoot, worktreeRel));
  if (!ignored) {
    throw new SliceError(
      `Worktree path "${worktreeRel}" is not ignored by git. Add ".worktrees/" to the committed .gitignore in the main working tree, then rerun slice start.`,
      { code: 'WORKTREE_NOT_IGNORED', details: { sliceId, path: worktreeRel } },
    );
  }

  await checkStartCleanliness(ctx, { mainRoot, specItem, planItem });

  const configTracked = await Promise.resolve(
    ctx.git.isTrackedAtHead(mainRoot, '.sowa/config.json'),
  );
  if (!configTracked) {
    throw new SliceError(
      '.sowa/config.json must be committed at HEAD in the main working tree before starting a slice',
      { code: 'CONFIG_NOT_TRACKED' },
    );
  }

  const commonDir = await Promise.resolve(ctx.git.getGitCommonDir(mainRoot));
  const paths = ctx.state.resolveStatePaths(mainRoot, { commonDir });
  await ensureNoExistingSliceResources(ctx, { mainRoot, paths, sliceId });

  return {
    mainRoot,
    integrationBranch,
    integrationBaseSha,
    config,
    sandboxEnabled,
    sandboxInfo,
    specItem,
    planItem,
    sliceId,
    sessionId,
    paths,
  };
};

const handleStartFailure = async (ctx, { mainRoot, paths, sliceId }, rawError) => {
  const failure =
    rawError instanceof SliceError
      ? rawError
      : toSliceError(rawError, 'SLICE_START_FAILED', 'Slice start failed');
  let rollbackError = null;
  try {
    await rollbackStartTransaction(ctx, { mainRoot, paths, sliceId });
  } catch (err) {
    rollbackError =
      err instanceof SliceError
        ? err
        : toSliceError(err, 'ROLLBACK_FAILED', `Rollback failed for slice "${sliceId}"`);
  }
  if (rollbackError) {
    throw new SliceError(
      `Slice start failed: ${failure.message}; rollback is incomplete: ${rollbackError.message}. State remains in phase rolling_back; resolve the cause and run slice recover --slice ${sliceId}.`,
      {
        code: 'SLICE_START_ROLLBACK_INCOMPLETE',
        details: {
          sliceId,
          originalCode: failure.code,
          rollbackCode: rollbackError.code,
        },
      },
    );
  }
  throw failure;
};

const executeStart = async (ctx, pre) => {
  const {
    mainRoot,
    paths,
    sliceId,
    specItem,
    planItem,
    config,
    sandboxEnabled,
    sandboxInfo,
    integrationBranch,
    integrationBaseSha,
    sessionId,
  } = pre;
  const worktreePath = path.join(mainRoot, '.worktrees', sliceId);
  const branch = `feat/${sliceId}`;
  const docsRels = [specItem.rel, planItem.rel];
  const backupDir = paths.docsBackupDir(sliceId);
  const pluginMode = sessionId !== null;
  let createdState = false;
  let backupOwned = false;
  let activeRecord = null;

  try {
    // The slice lock stays outermost; allocation and portproxy helpers acquire
    // the global allocation lock and owner lock in the fixed order beneath it.
    await invokeWithLock(ctx, paths, sliceId, async () => {
      if (ctx.state.readSlice(paths, sliceId, null) !== null) {
        throw new SliceError(
          `Slice "${sliceId}" already has state; use slice resume, slice recover, slice teardown, or slice discard instead`,
          { code: 'SLICE_EXISTS', details: { sliceId } },
        );
      }

      const currentBranch = await Promise.resolve(ctx.git.getCurrentBranch(mainRoot));
      const currentHead = await Promise.resolve(ctx.git.getHead(mainRoot));
      if (currentBranch !== integrationBranch || currentHead !== integrationBaseSha) {
        throw new SliceError(
          `Main checkout changed during slice start preflight (branch "${currentBranch}", HEAD ${currentHead}); rerun slice start`,
          {
            code: 'MAIN_STATE_CHANGED',
            details: {
              integrationBranch,
              integrationBaseSha,
              currentBranch,
              currentHead,
            },
          },
        );
      }

      backupOwned = true;
      backupDocsFiles(mainRoot, backupDir, [
        { ...specItem, label: 'spec' },
        { ...planItem, label: 'plan' },
      ]);

      const timestamp = ctx.nowIso();
      const initial = createSliceRecord({
        sliceId,
        specPath: specItem.rel,
        planPath: planItem.rel,
        worktreePath,
        branch,
        integrationBranch,
        mainRoot,
        integrationBaseSha,
        sessionId,
        config,
        timestamp,
      });
      ctx.state.writeSlice(paths, sliceId, initial);
      createdState = true;

      const created = await Promise.resolve(ctx.git.createWorktree(mainRoot, sliceId));
      const actualWorktreePath =
        isPlainObject(created) && typeof created.worktreePath === 'string'
          ? created.worktreePath
          : worktreePath;
      const actualBranch =
        isPlainObject(created) && typeof created.branch === 'string' ? created.branch : branch;
      if (!sameDirectory(actualWorktreePath, worktreePath) || actualBranch !== branch) {
        throw new SliceError(
          `Worktree creation returned unexpected location "${actualWorktreePath}" or branch "${actualBranch}"`,
          { code: 'WORKTREE_CREATE_FAILED' },
        );
      }
      await checkpointStart(ctx, paths, sliceId, { worktreeCreated: true });

      await Promise.resolve(
        ctx.git.transferDocs({
          mainRoot,
          worktreePath,
          paths: docsRels,
          backupDir,
        }),
      );
      await checkpointStart(ctx, paths, sliceId, { docsTransferred: true });

      await Promise.resolve(
        ctx.git.copyWorktreeFiles(mainRoot, worktreePath, config.worktree.copy ?? []),
      );
      await checkpointStart(ctx, paths, sliceId, { filesCopied: true });

      const dirtyAfterTransfer = await Promise.resolve(ctx.git.getDirty(mainRoot));
      if (!Array.isArray(dirtyAfterTransfer)) {
        throw new SliceError('Git status returned an invalid result', {
          code: 'GIT_INVALID_OUTPUT',
        });
      }
      if (dirtyAfterTransfer.length > 0) {
        const dirtyPaths = dirtyAfterTransfer
          .map((entry) => (isPlainObject(entry) ? entry.path : String(entry)))
          .join(', ');
        throw new SliceError(
          `Main working tree is not clean after transferring spec and plan (dirty: ${dirtyPaths})`,
          {
            code: 'MAIN_WORKTREE_DIRTY_AFTER_TRANSFER',
            details: {
              paths: dirtyAfterTransfer.map((entry) =>
                isPlainObject(entry) ? entry.path : String(entry),
              ),
            },
          },
        );
      }

      const sliceBaseSha = await Promise.resolve(
        ctx.git.commitDocs(worktreePath, docsRels, sliceId),
      );
      if (typeof sliceBaseSha !== 'string' || sliceBaseSha.trim().length === 0) {
        throw new SliceError('Git returned an invalid docs commit id', {
          code: 'GIT_INVALID_OUTPUT',
        });
      }
      await updateSliceUnderLock(ctx, paths, sliceId, (current) =>
        withStartCheckpoint({ ...current, sliceBaseSha }, { docsCommitted: true }),
      );

      if (sandboxEnabled) {
        const projectName = ctx.config.composeProjectName(sliceId, mainRoot);
        const derived = await Promise.resolve(
          ctx.compose.deriveCompose({
            root: worktreePath,
            composeFile: config.sandbox.composeFile,
            projectName,
          }),
        );
        const derivedRel = assertDerivedComposeResult(derived);
        if (!isPathInsideRoot(worktreePath, derived.derivedAbs)) {
          throw new SliceError(
            'Compose derivation returned a derived compose path outside the slice worktree',
            { code: 'COMPOSE_INVALID_RESULT' },
          );
        }
        const derivedAbs = path.resolve(worktreePath, ...derivedRel.split('/'));
        await updateSliceUnderLock(ctx, paths, sliceId, (current) =>
          withStartCheckpoint(
            { ...current, derivedComposeFile: derivedRel },
            { derivedComposePrepared: true },
          ),
        );
        await Promise.resolve(
          withLocalExcludeLock(ctx, paths, async () => {
            await Promise.resolve(ctx.git.ensureLocalExclude(worktreePath, derivedRel));
          }),
        );
        if (lstatEntryExists(derivedAbs)) {
          throw new SliceError(
            `Generated compose path "${derivedRel}" already exists in the slice worktree; refusing to overwrite it`,
            { code: 'COMPOSE_DERIVED_PATH_CONFLICT', details: { path: derivedRel } },
          );
        }
        writeDerivedComposeFileExclusive(derivedAbs, derived.content, derivedRel);
        const dirtyAfterDerivedWrite = await Promise.resolve(ctx.git.getDirty(worktreePath));
        if (!Array.isArray(dirtyAfterDerivedWrite)) {
          throw new SliceError('Git status returned an invalid result', {
            code: 'GIT_INVALID_OUTPUT',
          });
        }
        const derivedIsDirty = dirtyAfterDerivedWrite.some((entry) => {
          const dirtyPath = isPlainObject(entry) ? entry.path : null;
          const normalizedDirty = normalizeRepoRelPath(dirtyPath);
          return (
            normalizedDirty !== null &&
            sameNormalizedRepoRel(normalizedDirty, derivedRel)
          );
        });
        if (derivedIsDirty) {
          throw new SliceError(
            `Generated compose file "${derivedRel}" is still reported as dirty in the slice worktree; the local git exclude entry was not applied`,
            { code: 'COMPOSE_DERIVED_NOT_IGNORED', details: { path: derivedRel } },
          );
        }
        await checkpointStart(ctx, paths, sliceId, { derivedComposeWritten: true });

        const recordConfig = configForRecord(config);
        const sandboxRecord = await Promise.resolve(
          ctx.sandbox.allocateSandbox({
            mainRoot,
            sliceId,
            branch,
            config: recordConfig,
            logicalPorts: sandboxInfo.logicalPorts,
            stateHome: ctx.stateHome,
            deps: ctx.sandboxDeps,
            derivedComposeFile: derivedRel,
          }),
        );
        if (!isPlainObject(sandboxRecord)) {
          throw new SliceError('Sandbox allocation returned an invalid record', {
            code: 'SANDBOX_INVALID_RECORD',
          });
        }
        ctx.state.writeSandbox(paths, sliceId, sandboxRecord);
        await checkpointStart(ctx, paths, sliceId, { sandboxAllocated: true });

        const started = await Promise.resolve(
          ctx.sandbox.startSandbox({
            sandboxRecord,
            config: recordConfig,
            worktreePath,
            deps: ctx.sandboxDeps,
            onWarning: (warning) => ctx.warnings.push(warning),
          }),
        );
        const runningRecord = isPlainObject(started)
          ? started
          : { ...sandboxRecord, stackStatus: 'running' };
        ctx.state.writeSandbox(paths, sliceId, runningRecord);

        const healthy = await Promise.resolve(
          ctx.sandbox.waitForHealth({
            sandboxRecord: runningRecord,
            config: recordConfig,
            worktreePath,
            deps: ctx.sandboxDeps,
          }),
        );
        const finalSandbox = isPlainObject(healthy) ? healthy : runningRecord;
        ctx.state.writeSandbox(paths, sliceId, finalSandbox);
        await checkpointStart(ctx, paths, sliceId, { sandboxStarted: true });

        const rules = collectOwnerRules(ctx, paths, { includeSliceId: sliceId });
        const syncResult = await Promise.resolve(
          ctx.portproxy.syncPortproxy({
            mainRoot,
            rules,
            stateHome: ctx.stateHome,
            env: ctx.env,
            deps: ctx.portproxyDeps,
          }),
        );
        if (!isPlainObject(syncResult) || syncResult.ok !== true) {
          throw new SliceError(
            `Portproxy sync did not confirm active rules for slice "${sliceId}"`,
            { code: 'PORTROXY_SYNC_FAILED', details: { sliceId } },
          );
        }
        await checkpointStart(ctx, paths, sliceId, { portproxySynced: true });
      }

      if (pluginMode) {
        await checkpointStart(ctx, paths, sliceId, { sessionMoveRequested: true });
      } else {
        activeRecord = await updateSliceUnderLock(ctx, paths, sliceId, (current) => ({
          ...current,
          phase: 'active',
          pendingMove: null,
        }));
      }
    });
  } catch (err) {
    if (!createdState) {
      const failure =
        err instanceof SliceError
          ? err
          : toSliceError(err, 'SLICE_START_FAILED', 'Slice start failed');
      if (backupOwned) removeDirectoryQuietly(backupDir);
      throw failure;
    }
    return handleStartFailure(ctx, { mainRoot, paths, sliceId }, err);
  }

  if (!pluginMode) return activeRecord;

  // The slice lock is released before waiting on session.move so host hooks
  // for the same slice cannot deadlock against the in-flight move.
  try {
    await sessionMove(
      ctx.session,
      sessionId,
      worktreePath,
      `Failed to move session "${sessionId}" to worktree "${worktreePath}"`,
    );
    const observed = await observeSessionAfterMove(ctx.session, sessionId, {
      worktreePath,
      mainRoot,
    });
    if (observed.outcome === 'mismatch') {
      throw new SliceError(
        `Session "${sessionId}" directory is "${String(observed.directory)}" instead of worktree "${worktreePath}" after move; rolling back start`,
        {
          code: 'SESSION_MOVE_MISMATCH',
          details: {
            sessionId,
            expected: worktreePath,
            actual: observed.directory,
          },
        },
      );
    }

    return await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = ctx.state.readSlice(paths, sliceId, null);
      if (!current) {
        throw new SliceError(`Slice record "${sliceId}" is missing after starting`, {
          code: 'SLICE_NOT_FOUND',
          details: { sliceId },
        });
      }
      if (current.phase !== 'starting') {
        throw new SliceError(
          `Slice "${sliceId}" changed phase to "${current.phase}" while moving the session; run slice recover --slice ${sliceId}`,
          {
            code: 'SLICE_STATE_CHANGED',
            details: { sliceId, phase: current.phase },
          },
        );
      }
      if (observed.outcome === 'worktree') {
        return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
          ...record,
          phase: 'active',
          pendingMove: null,
        }));
      }
      return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...record,
        phase: 'awaiting_session_move',
        pendingMove: {
          sessionId,
          targetDirectory: worktreePath,
          reason: 'start',
        },
      }));
    });
  } catch (err) {
    return handleStartFailure(ctx, { mainRoot, paths, sliceId }, err);
  }
};

export async function startSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('startSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const pre = await preflightStart(ctx, options);
    const result = await executeStart(ctx, pre);
    return attachWarnings(result, ctx);
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice start failed: ${detail}`, {
      code: 'SLICE_START_FAILED',
      details: { error: detail },
    });
  }
}

export async function acceptPlan(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('acceptPlan options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.mainRoot !== 'string' ||
      options.mainRoot.trim().length === 0 ||
      options.mainRoot.includes('\0')
    ) {
      throw new SliceError('acceptPlan requires a repository root path', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const mainRoot = path.resolve(options.mainRoot);
    const loaded = await Promise.resolve(ctx.config.loadConfig(mainRoot, { env: ctx.env }));
    if (!isPlainObject(loaded) || !isPlainObject(loaded.worktree) || !isPlainObject(loaded.sandbox)) {
      throw new SliceError('SOWA configuration is invalid', { code: 'CONFIG_INVALID' });
    }
    if (loaded.worktree.enabled === true) {
      const record = await startSlice(options);
      return { ...record, mode: 'isolated' };
    }

    const specItem = normalizeDocsFile(mainRoot, options.specPath, 'spec');
    const planItem = normalizeDocsFile(mainRoot, options.planPath, 'plan');
    if (specItem.rel === planItem.rel) {
      throw new SliceError('specPath and planPath must refer to different files', {
        code: 'DOCS_PATH_INVALID',
        details: { path: specItem.rel },
      });
    }
    const rawSliceId =
      options.sliceId === undefined || options.sliceId === null
        ? path.posix.basename(planItem.rel).replace(/\.md$/i, '')
        : options.sliceId;
    const sliceId = ctx.config.canonicalSliceId(rawSliceId);
    if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
      throw new SliceError(`Invalid slice id "${String(rawSliceId)}"`, {
        code: 'INVALID_SLICE_ID',
        details: { sliceId: rawSliceId },
      });
    }

    const docsRels = [specItem.rel, planItem.rel];
    const dirty = await Promise.resolve(ctx.git.getDirty(mainRoot));
    if (!Array.isArray(dirty)) {
      throw new SliceError('Git status returned an invalid result', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    const docsDirty = dirty.some(
      (entry) =>
        isPlainObject(entry) &&
        typeof entry.path === 'string' &&
        docsRels.includes(entry.path),
    );
    if (!docsDirty) {
      const tracked = [];
      for (const rel of docsRels) {
        tracked.push(await Promise.resolve(ctx.git.isTrackedAtHead(mainRoot, rel)));
      }
      if (tracked.every(Boolean)) {
        const head = await Promise.resolve(ctx.git.getHead(mainRoot));
        if (typeof head !== 'string' || head.trim().length === 0) {
          throw new SliceError('Git returned an invalid HEAD commit id', {
            code: 'GIT_INVALID_OUTPUT',
          });
        }
        return {
          mode: 'direct',
          sliceId,
          specPath: specItem.rel,
          planPath: planItem.rel,
          docsCommit: head,
          sliceBaseSha: head,
          alreadyCommitted: true,
        };
      }
      throw new SliceError(
        `No changes to commit for spec "${specItem.rel}" and plan "${planItem.rel}"; ensure both are tracked or unignored in the current checkout`,
        {
          code: 'DOCS_NOT_COMMITTED',
          details: { specPath: specItem.rel, planPath: planItem.rel },
        },
      );
    }

    const docsCommit = await Promise.resolve(
      ctx.git.commitDocs(mainRoot, docsRels, sliceId),
    );
    if (typeof docsCommit !== 'string' || docsCommit.trim().length === 0) {
      throw new SliceError('Git returned an invalid docs commit id', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    return {
      mode: 'direct',
      sliceId,
      specPath: specItem.rel,
      planPath: planItem.rel,
      docsCommit,
      sliceBaseSha: docsCommit,
    };
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Plan acceptance failed: ${detail}`, {
      code: 'PLAN_ACCEPT_FAILED',
      details: { error: detail },
    });
  }
}

export async function recoverStartPhases(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('recoverStartPhases options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.mainRoot !== 'string' ||
      options.mainRoot.trim().length === 0 ||
      options.mainRoot.includes('\0')
    ) {
      throw new SliceError('recoverStartPhases requires a repository root path', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.sliceId !== 'string' ||
      options.sliceId.trim().length === 0 ||
      options.sliceId.includes('\0')
    ) {
      throw new SliceError('recoverStartPhases requires a slice id', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }

    const ctx = buildContext(options);
    const sliceId = ctx.config.canonicalSliceId(options.sliceId);
    const resolvedMainRaw = await Promise.resolve(
      ctx.git.resolveMainRoot(path.resolve(options.mainRoot)),
    );
    if (typeof resolvedMainRaw !== 'string' || resolvedMainRaw.trim().length === 0) {
      throw new SliceError('Git returned an invalid main worktree path', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    const mainRoot = path.resolve(resolvedMainRaw);
    const commonDir = await Promise.resolve(ctx.git.getGitCommonDir(mainRoot));
    const paths = ctx.state.resolveStatePaths(mainRoot, { commonDir });

    const record = await invokeWithLock(ctx, paths, sliceId, async () =>
      ctx.state.readSlice(paths, sliceId, null),
    );
    if (!record) {
      throw new SliceError(`Slice "${sliceId}" does not exist`, {
        code: 'SLICE_NOT_FOUND',
        details: { sliceId },
      });
    }

    if (record.phase === 'starting' || record.phase === 'rolling_back') {
      const result = await rollbackStartTransaction(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(result?.deleted ? { deleted: true } : result, ctx);
    }

    if (record.phase === 'awaiting_session_move') {
      const bound = isBoundSessionId(record.sessionId);
      if (bound) {
        if (!sessionSupports(ctx.session, 'getDirectory')) {
          throw new SliceError(
            `Slice "${sliceId}" is awaiting a session move for session "${record.sessionId}"; a session adapter is required to confirm or roll back the start`,
            {
              code: 'SESSION_ADAPTER_REQUIRED',
              details: { sliceId, sessionId: record.sessionId },
            },
          );
        }
        const observed = await getSessionDirectoryResult(ctx.session, record.sessionId);
        const expectedWorktree = recordWorktreePath(record, mainRoot, sliceId);
        const confirmed =
          observed.ok &&
          typeof observed.directory === 'string' &&
          sameDirectory(observed.directory, expectedWorktree);
        if (confirmed) {
          const confirmedRecord = await invokeWithLock(ctx, paths, sliceId, async () => {
            const current = ctx.state.readSlice(paths, sliceId, null);
            if (!current) {
              throw new SliceError(`Slice record "${sliceId}" does not exist`, {
                code: 'SLICE_NOT_FOUND',
                details: { sliceId },
              });
            }
            if (current.phase !== 'awaiting_session_move') {
              throw new SliceError(
                `Slice "${sliceId}" changed phase to "${current.phase}" while confirming the session move`,
                {
                  code: 'SLICE_STATE_CHANGED',
                  details: { sliceId, phase: current.phase },
                },
              );
            }
            return updateSliceUnderLock(ctx, paths, sliceId, (rec) => ({
              ...rec,
              phase: 'active',
              pendingMove: null,
            }));
          });
          return attachWarnings(confirmedRecord, ctx);
        }
      }
      const result = await rollbackStartTransaction(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(result?.deleted ? { deleted: true } : result, ctx);
    }

    throw new SliceError(
      `Slice "${sliceId}" is in phase "${record.phase}"; recoverStartPhases handles starting, awaiting_session_move, and rolling_back states only`,
      {
        code: 'SLICE_PHASE_UNSUPPORTED',
        details: { sliceId, phase: record.phase },
      },
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Failed to recover slice start: ${detail}`, {
      code: 'SLICE_RECOVERY_FAILED',
      details: { error: detail },
    });
  }
}

const TEARDOWN_MODES = new Set(['volumes', 'containers', 'none']);
const CLOSING_PHASES = new Set([
  'closing_merged',
  'closing_cleanup',
  'closing_return_session',
  'closing_remove_worktree',
]);

const withCloseCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const close = isPlainObject(cleanup.close) ? cleanup.close : {};
  cleanup.close = { ...close, ...patch };
  return { ...record, cleanup };
};

const withTeardownCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const teardown = isPlainObject(cleanup.teardown) ? cleanup.teardown : {};
  cleanup.teardown = { ...teardown, ...patch };
  return { ...record, cleanup };
};

const closeModeForRecord = (record) => {
  if (!isPlainObject(record)) {
    throw new SliceError('Slice record is invalid', { code: 'SLICE_RECORD_INVALID' });
  }
  if (record.sandboxEnabled !== true) return 'volumes';
  const stored = isPlainObject(record.cleanup) && isPlainObject(record.cleanup.close)
    ? record.cleanup.close.mode
    : undefined;
  const configured =
    record.config?.sandbox?.teardown?.onVerifiedClosed ??
    record.config?.sandbox?.teardown?.on_verified_closed;
  const mode = stored !== undefined ? stored : configured !== undefined ? configured : 'volumes';
  if (typeof mode !== 'string' || !TEARDOWN_MODES.has(mode)) {
    throw new SliceError(
      `Slice "${record.sliceId}" has invalid verified-close teardown mode "${String(mode)}"`,
      {
        code: 'CONFIG_INVALID',
        details: { sliceId: record.sliceId, mode },
      },
    );
  }
  return mode;
};

const hasBoundSessionAdapter = (ctx) =>
  Boolean(
    ctx.session &&
      typeof ctx.session === 'object' &&
      sessionSupports(ctx.session, 'getDirectory') &&
      sessionSupports(ctx.session, 'move'),
  );

const assertBoundSessionAdapter = (ctx, sliceId, record, actionLabel) => {
  if (!isBoundSessionId(record.sessionId)) return;
  if (hasBoundSessionAdapter(ctx)) return;
  throw new SliceError(
    `Cannot ${actionLabel} slice "${sliceId}": slice is bound to session "${record.sessionId}" and requires a session adapter with move and getDirectory capabilities`,
    {
      code: 'SESSION_ADAPTER_REQUIRED',
      details: { sliceId, sessionId: record.sessionId },
    },
  );
};

const resolveLifecycleTarget = async (ctx, options, label) => {
  if (
    typeof options.mainRoot !== 'string' ||
    options.mainRoot.trim().length === 0 ||
    options.mainRoot.includes('\0')
  ) {
    throw new SliceError(`${label} requires a repository root path`, {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }
  if (
    typeof options.sliceId !== 'string' ||
    options.sliceId.trim().length === 0 ||
    options.sliceId.includes('\0')
  ) {
    throw new SliceError(`${label} requires a slice id`, {
      code: 'LIFECYCLE_INVALID_ARGS',
    });
  }
  const sliceId = ctx.config.canonicalSliceId(options.sliceId);
  if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
    throw new SliceError(`Invalid slice id "${String(options.sliceId)}"`, {
      code: 'INVALID_SLICE_ID',
      details: { sliceId: options.sliceId },
    });
  }
  const resolvedMainRaw = await Promise.resolve(
    ctx.git.resolveMainRoot(path.resolve(options.mainRoot)),
  );
  if (typeof resolvedMainRaw !== 'string' || resolvedMainRaw.trim().length === 0) {
    throw new SliceError('Git returned an invalid main worktree path', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  const mainRoot = path.resolve(resolvedMainRaw);
  const commonDir = await Promise.resolve(ctx.git.getGitCommonDir(mainRoot));
  const paths = ctx.state.resolveStatePaths(mainRoot, { commonDir });
  return { mainRoot, paths, sliceId };
};

const getSliceRecordOrThrow = (ctx, paths, sliceId) => {
  const record = ctx.state.readSlice(paths, sliceId, null);
  if (!record) {
    throw new SliceError(`Slice record "${sliceId}" does not exist`, {
      code: 'SLICE_NOT_FOUND',
      details: { sliceId },
    });
  }
  return record;
};

const setCloseCheckpointLocked = (ctx, paths, sliceId, patch) =>
  updateSliceUnderLock(ctx, paths, sliceId, (record) => withCloseCheckpoint(record, patch));

const reconcileOwnerPortproxyAfterStop = async (ctx, { mainRoot, paths, sliceId }) => {
  const remainingRules = collectOwnerRules(ctx, paths, { excludeSliceId: sliceId });
  if (remainingRules.length > 0) {
    const syncResult = await Promise.resolve(
      ctx.portproxy.syncPortproxy({
        mainRoot,
        rules: remainingRules,
        stateHome: ctx.stateHome,
        env: ctx.env,
        deps: ctx.portproxyDeps,
      }),
    );
    if (!isPlainObject(syncResult) || syncResult.ok !== true) {
      throw new SliceError(
        `Portproxy sync did not confirm remaining rules for slice "${sliceId}"`,
        { code: 'PORTROXY_SYNC_FAILED', details: { sliceId } },
      );
    }
    return;
  }
  const clearResult = await Promise.resolve(
    ctx.portproxy.clearPortproxyRules({
      mainRoot,
      stateHome: ctx.stateHome,
      env: ctx.env,
      deps: ctx.portproxyDeps,
    }),
  );
  assertPortproxyClear(clearResult, sliceId);
};

const hasSandboxWrapperOverride = (ctx) => {
  const deps = ctx.deps;
  if (!isPlainObject(deps)) return false;
  if (deps.sandbox !== undefined) return true;
  if (isPlainObject(deps.modules) && deps.modules.sandbox !== undefined) return true;
  for (const key of [
    'allocateSandbox',
    'startSandbox',
    'waitForHealth',
    'stopSandbox',
    'releaseSandboxAllocation',
    'buildManagedComposeEnv',
    'wslPath',
    'buildComposeCommand',
    'probeSandboxStack',
  ]) {
    if (typeof deps[key] === 'function') return true;
  }
  return false;
};

const hasExplicitWaitForHealth = (ctx) => {
  const deps = ctx.deps;
  if (!isPlainObject(deps)) return false;
  if (typeof deps.waitForHealth === 'function') return true;
  if (isPlainObject(deps.sandbox) && typeof deps.sandbox.waitForHealth === 'function') {
    return true;
  }
  if (
    isPlainObject(deps.modules) &&
    isPlainObject(deps.modules.sandbox) &&
    typeof deps.modules.sandbox.waitForHealth === 'function'
  ) {
    return true;
  }
  return false;
};

const shouldRunCloseHealthCheck = (ctx) =>
  hasExplicitWaitForHealth(ctx) || !hasSandboxWrapperOverride(ctx);

const verifyClosingConsistency = async (ctx, { mainRoot, record }) => {
  const sliceId = record.sliceId;
  if (
    typeof record.mergedSha !== 'string' ||
    record.mergedSha.trim().length === 0 ||
    typeof record.integrationBaseSha !== 'string' ||
    record.integrationBaseSha.trim().length === 0 ||
    typeof record.integrationBranch !== 'string' ||
    record.integrationBranch.trim().length === 0
  ) {
    throw new SliceError(
      `Slice "${sliceId}" is in phase "${record.phase}" without a consistent recorded merge state`,
      {
        code: 'SLICE_STATE_INVALID',
        details: { sliceId, phase: record.phase },
      },
    );
  }
  let branch;
  try {
    branch = await Promise.resolve(ctx.git.getCurrentBranch(mainRoot));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot continue closing slice "${sliceId}": main checkout "${mainRoot}" is not on integration branch "${record.integrationBranch}" (${detail})`,
      {
        code: 'MAIN_BRANCH_CHANGED',
        details: { sliceId, integrationBranch: record.integrationBranch },
      },
    );
  }
  if (branch !== record.integrationBranch) {
    throw new SliceError(
      `Cannot continue closing slice "${sliceId}": main checkout is on branch "${branch}" instead of integration branch "${record.integrationBranch}"`,
      {
        code: 'MAIN_BRANCH_CHANGED',
        details: { sliceId, branch, integrationBranch: record.integrationBranch },
      },
    );
  }
  const head = await Promise.resolve(ctx.git.getHead(mainRoot));
  if (head !== record.mergedSha) {
    throw new SliceError(
      `Cannot continue closing slice "${sliceId}": main HEAD ${String(head)} does not match recorded merged commit ${record.mergedSha}`,
      {
        code: 'MAIN_STATE_CHANGED',
        details: { sliceId, head, mergedSha: record.mergedSha },
      },
    );
  }
  const ancestor = await Promise.resolve(
    ctx.git.isAncestor(mainRoot, record.integrationBaseSha, record.mergedSha),
  );
  if (ancestor !== true) {
    throw new SliceError(
      `Cannot continue closing slice "${sliceId}": recorded merged commit ${record.mergedSha} does not descend from integration_base_sha ${record.integrationBaseSha}`,
      {
        code: 'MAIN_DIVERGED',
        details: { sliceId, mergedSha: record.mergedSha, integrationBaseSha: record.integrationBaseSha },
      },
    );
  }
};

const prepareActiveCloseLocked = async (ctx, { mainRoot, paths, sliceId, record: initialRecord }) => {
  let record = initialRecord;
  const worktreePath = recordWorktreePath(record, mainRoot, sliceId);
  for (const [field, label] of [
    ['integrationBaseSha', 'integration_base_sha'],
    ['sliceBaseSha', 'slice_base_sha'],
    ['integrationBranch', 'integration branch'],
    ['branch', 'slice branch'],
  ]) {
    if (typeof record[field] !== 'string' || record[field].trim().length === 0) {
      throw new SliceError(`Slice "${sliceId}" record is missing ${label}`, {
        code: 'SLICE_RECORD_INVALID',
        details: { sliceId, field },
      });
    }
  }

  if (record.sandboxEnabled === true && fs.existsSync(worktreePath)) {
    const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
      mainRoot,
      paths,
      sliceId,
      record,
      sandboxRecord: ctx.state.readSandbox(paths, sliceId, null),
      worktreePath,
      operation: 'close',
    });
    record = ensured.record;
  }

  let worktreeDirty;
  try {
    worktreeDirty = await Promise.resolve(ctx.git.getDirty(worktreePath));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot close slice "${sliceId}": worktree "${worktreePath}" is unavailable: ${detail}`,
      {
        code: 'WORKTREE_UNAVAILABLE',
        details: { sliceId, worktreePath },
      },
    );
  }
  if (!Array.isArray(worktreeDirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (worktreeDirty.length > 0) {
    const dirtyPaths = worktreeDirty.map((entry) =>
      isPlainObject(entry) ? entry.path : String(entry),
    );
    throw new SliceError(
      `Cannot close slice "${sliceId}": worktree "${worktreePath}" is not clean (${formatDirtyList(worktreeDirty)}). Commit, stash, or remove those changes before closing.`,
      {
        code: 'WORKTREE_DIRTY',
        details: { sliceId, worktreePath, paths: dirtyPaths },
      },
    );
  }

  const mainDirty = await Promise.resolve(ctx.git.getDirty(mainRoot));
  if (!Array.isArray(mainDirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (mainDirty.length > 0) {
    const dirtyPaths = mainDirty.map((entry) =>
      isPlainObject(entry) ? entry.path : String(entry),
    );
    throw new SliceError(
      `Cannot close slice "${sliceId}": main working tree "${mainRoot}" is not clean (${formatDirtyList(mainDirty)}). Commit, stash, or remove those changes before closing.`,
      {
        code: 'MAIN_WORKTREE_DIRTY',
        details: { sliceId, mainRoot, paths: dirtyPaths },
      },
    );
  }

  let mainBranch;
  try {
    mainBranch = await Promise.resolve(ctx.git.getCurrentBranch(mainRoot));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot close slice "${sliceId}": main checkout is not on integration branch "${record.integrationBranch}" (${detail})`,
      {
        code: 'MAIN_BRANCH_CHANGED',
        details: { sliceId, integrationBranch: record.integrationBranch },
      },
    );
  }
  if (mainBranch !== record.integrationBranch) {
    throw new SliceError(
      `Cannot close slice "${sliceId}": main checkout is on branch "${mainBranch}" instead of integration branch "${record.integrationBranch}"`,
      {
        code: 'MAIN_BRANCH_CHANGED',
        details: { sliceId, mainBranch, integrationBranch: record.integrationBranch },
      },
    );
  }

  let sliceTip;
  try {
    sliceTip = await Promise.resolve(ctx.git.getBranchTip(mainRoot, record.branch));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot close slice "${sliceId}": slice branch "${record.branch}" is unavailable: ${detail}`,
      {
        code: 'SLICE_BRANCH_MISSING',
        details: { sliceId, branch: record.branch },
      },
    );
  }
  if (typeof sliceTip !== 'string' || sliceTip.trim().length === 0) {
    throw new SliceError('Git returned an invalid slice branch tip', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (sliceTip === record.sliceBaseSha) {
    throw new SliceError(
      `Cannot close slice "${sliceId}": branch "${record.branch}" has no commits beyond the docs commit ${record.sliceBaseSha}`,
      {
        code: 'SLICE_NO_COMMITS',
        details: { sliceId, branch: record.branch, sliceBaseSha: record.sliceBaseSha },
      },
    );
  }
  const sliceDescends = await Promise.resolve(
    ctx.git.isAncestor(mainRoot, record.sliceBaseSha, sliceTip),
  );
  if (sliceDescends !== true) {
    throw new SliceError(
      `Cannot close slice "${sliceId}": branch "${record.branch}" does not descend from docs commit ${record.sliceBaseSha}`,
      {
        code: 'SLICE_BRANCH_DIVERGED',
        details: { sliceId, branch: record.branch, sliceBaseSha: record.sliceBaseSha, sliceTip },
      },
    );
  }

  const mainHead = await Promise.resolve(ctx.git.getHead(mainRoot));
  if (typeof mainHead !== 'string' || mainHead.trim().length === 0) {
    throw new SliceError('Git returned an invalid main HEAD', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  let completedMergeSha = null;
  if (mainHead !== record.integrationBaseSha) {
    const detected = await Promise.resolve(
      ctx.git.detectCompletedMerge({
        mainRoot,
        integrationBranch: record.integrationBranch,
        integrationBaseSha: record.integrationBaseSha,
        sliceBranch: record.branch,
      }),
    );
    if (!isPlainObject(detected)) {
      throw new SliceError('Git merge detection returned an invalid result', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    if (detected.state === 'merged' && detected.tip === mainHead && mainHead === sliceTip) {
      const baseAncestor = await Promise.resolve(
        ctx.git.isAncestor(mainRoot, record.integrationBaseSha, mainHead),
      );
      if (baseAncestor !== true) {
        throw new SliceError(
          `Cannot close slice "${sliceId}": completed merge HEAD ${mainHead} does not descend from integration_base_sha ${record.integrationBaseSha}`,
          {
            code: 'MAIN_DIVERGED',
            details: { sliceId, mainHead, integrationBaseSha: record.integrationBaseSha },
          },
        );
      }
      completedMergeSha = mainHead;
    } else {
      throw new SliceError(
        `Cannot close slice "${sliceId}": main checkout HEAD ${mainHead} does not match integration_base_sha ${record.integrationBaseSha} and is not a completed fast-forward merge of "${record.branch}". Worktree, branch, stack, and state were left unchanged.`,
        {
          code: 'MAIN_DIVERGED',
          details: {
            sliceId,
            mainHead,
            integrationBaseSha: record.integrationBaseSha,
            sliceTip,
            detectedState: detected.state,
          },
        },
      );
    }
  }

  await assertDerivedComposeNotTrackedOnBranch(ctx, { mainRoot, record, sliceId });

  if (record.sandboxEnabled === true) {
    let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
    if (!isPlainObject(sandboxRecord)) {
      throw new SliceError(
        `Cannot close slice "${sliceId}": sandbox record is missing; the sandbox is not healthy`,
        {
          code: 'SANDBOX_UNHEALTHY',
          details: { sliceId },
        },
      );
    }
    if (sandboxRecord.stackStatus !== 'running') {
      throw new SliceError(
        `Cannot close slice "${sliceId}": sandbox stack is unhealthy (status "${String(sandboxRecord.stackStatus)}")`,
        {
          code: 'SANDBOX_UNHEALTHY',
          details: { sliceId, status: sandboxRecord.stackStatus },
        },
      );
    }
    const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
      mainRoot,
      paths,
      sliceId,
      record,
      sandboxRecord,
      worktreePath,
      operation: 'close',
    });
    record = ensured.record;
    sandboxRecord = ensured.sandboxRecord;
    if (shouldRunCloseHealthCheck(ctx)) {
      try {
        const health = await Promise.resolve(
          ctx.sandbox.waitForHealth({
            sandboxRecord,
            config: record.config,
            worktreePath,
            deps: ctx.sandboxDeps,
          }),
        );
        if (
          isPlainObject(health) &&
          typeof health.stackStatus === 'string' &&
          health.stackStatus !== 'running'
        ) {
          throw new Error(`stack status is "${health.stackStatus}"`);
        }
      } catch (err) {
        if (err instanceof SliceError && err.code === 'SANDBOX_UNHEALTHY') throw err;
        const detail = err instanceof Error ? err.message : String(err);
        throw new SliceError(
          `Cannot close slice "${sliceId}": sandbox health check failed: ${detail}`,
          {
            code: 'SANDBOX_UNHEALTHY',
            details: { sliceId, error: detail },
          },
        );
      }
    }
  }

  assertBoundSessionAdapter(ctx, sliceId, record, 'close');
  const mode = closeModeForRecord(record);
  let mergedSha;
  if (completedMergeSha !== null) {
    mergedSha = completedMergeSha;
  } else {
    let merged;
    try {
      merged = await Promise.resolve(
        ctx.git.mergeFastForward({
          mainRoot,
          integrationBranch: record.integrationBranch,
          sliceBranch: record.branch,
          expectedBaseHead: record.integrationBaseSha,
        }),
      );
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw toSliceError(
        err,
        'MERGE_FAILED',
        `Failed to fast-forward merge branch "${record.branch}" for slice "${sliceId}"`,
      );
    }
    if (
      !isPlainObject(merged) ||
      typeof merged.sha !== 'string' ||
      merged.sha.trim().length === 0
    ) {
      throw new SliceError('Git fast-forward merge returned an invalid commit id', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    mergedSha = merged.sha;
  }

  return await updateSliceUnderLock(ctx, paths, sliceId, (current) => {
    if (current.phase !== 'active') {
      throw new SliceError(
        `Slice "${sliceId}" changed phase to "${current.phase}" while closing`,
        {
          code: 'SLICE_STATE_CHANGED',
          details: { sliceId, phase: current.phase },
        },
      );
    }
    const cleanup = cloneCleanup(current.cleanup);
    cleanup.close = {
      mode,
      step: 'merged',
      ...(completedMergeSha !== null ? { detectedCompletedMerge: true } : {}),
    };
    return {
      ...current,
      phase: 'closing_merged',
      pendingMove: null,
      mergedSha,
      cleanup,
    };
  });
};

const advanceCleanupLocked = async (ctx, { mainRoot, paths, sliceId }) => {
  let current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) {
    throw new SliceError(`Slice record "${sliceId}" does not exist`, {
      code: 'SLICE_NOT_FOUND',
      details: { sliceId },
    });
  }
  if (current.phase !== 'closing_merged' && current.phase !== 'closing_cleanup') {
    return current;
  }
  await verifyClosingConsistency(ctx, { mainRoot, record: current });
  assertBoundSessionAdapter(ctx, sliceId, current, 'continue closing');

  if (current.phase === 'closing_merged') {
    const mode = closeModeForRecord(current);
    current = await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
      ...withCloseCheckpoint(record, { mode, step: 'cleanup' }),
      phase: 'closing_cleanup',
    }));
  } else {
    const mode = closeModeForRecord(current);
    if (current.cleanup?.close?.mode !== mode) {
      current = await setCloseCheckpointLocked(ctx, paths, sliceId, { mode });
    }
  }

  const mode = closeModeForRecord(current);
  const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
  const checkpoint = () =>
    isPlainObject(current.cleanup?.close) ? current.cleanup.close : {};
  const update = async (patch) => {
    current = await setCloseCheckpointLocked(ctx, paths, sliceId, patch);
    return current;
  };

  let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
  if (current.sandboxEnabled === true) {
    if (mode === 'volumes') {
      if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'destroyed') {
        const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
          mainRoot,
          paths,
          sliceId,
          record: current,
          sandboxRecord,
          worktreePath,
          operation: 'close',
        });
        current = ensured.record;
        sandboxRecord = ensured.sandboxRecord;
        await update({ step: 'stop_sandbox', stopMode: 'volumes' });
        let stopped;
        try {
          stopped = await Promise.resolve(
            ctx.sandbox.stopSandbox({
              sandboxRecord,
              config: current.config,
              worktreePath,
              mode: 'volumes',
              deps: ctx.sandboxDeps,
            }),
          );
        } catch (err) {
          throw toSliceError(
            err,
            'SANDBOX_STOP_FAILED',
            `Failed to stop sandbox with volumes for slice "${sliceId}" during close`,
          );
        }
        const destroyed = isPlainObject(stopped)
          ? { ...stopped, stackStatus: 'destroyed' }
          : { ...sandboxRecord, stackStatus: 'destroyed' };
        ctx.state.writeSandbox(paths, sliceId, destroyed);
        sandboxRecord = destroyed;
        await update({ sandboxStopped: true, stopMode: 'volumes' });
      }
      if (checkpoint().portproxyCleared !== true) {
        await update({ step: 'portproxy' });
        try {
          await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
        } catch (err) {
          throw toSliceError(
            err,
            'PORTROXY_SYNC_FAILED',
            `Failed to clear portproxy rules for slice "${sliceId}" during close`,
          );
        }
        await update({ portproxyCleared: true });
      }
      if (checkpoint().allocationReleased !== true) {
        await update({ step: 'release_allocation' });
        try {
          await Promise.resolve(
            ctx.sandbox.releaseSandboxAllocation({
              mainRoot,
              sliceId,
              stateHome: ctx.stateHome,
            }),
          );
        } catch (err) {
          throw toSliceError(
            err,
            'SANDBOX_RELEASE_FAILED',
            `Failed to release sandbox allocation for slice "${sliceId}" during close`,
          );
        }
        await update({ allocationReleased: true });
      }
      if (checkpoint().sandboxRecordDeleted !== true) {
        await update({ step: 'delete_sandbox' });
        ctx.state.deleteSandbox(paths, sliceId);
        await update({ sandboxRecordDeleted: true });
      }
    } else if (mode === 'containers') {
      if (!isPlainObject(sandboxRecord)) {
        throw new SliceError(
          `Cannot continue closing slice "${sliceId}": sandbox record is missing while volumes are still retained`,
          {
            code: 'SANDBOX_RECORD_MISSING',
            details: { sliceId },
          },
        );
      }
      if (sandboxRecord.stackStatus !== 'stopped') {
        const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
          mainRoot,
          paths,
          sliceId,
          record: current,
          sandboxRecord,
          worktreePath,
          operation: 'close',
        });
        current = ensured.record;
        sandboxRecord = ensured.sandboxRecord;
        await update({ step: 'stop_sandbox', stopMode: 'containers' });
        let stopped;
        try {
          stopped = await Promise.resolve(
            ctx.sandbox.stopSandbox({
              sandboxRecord,
              config: current.config,
              worktreePath,
              mode: 'containers',
              deps: ctx.sandboxDeps,
            }),
          );
        } catch (err) {
          throw toSliceError(
            err,
            'SANDBOX_STOP_FAILED',
            `Failed to stop sandbox containers for slice "${sliceId}" during close`,
          );
        }
        const stoppedRecord = isPlainObject(stopped)
          ? { ...stopped, stackStatus: 'stopped' }
          : { ...sandboxRecord, stackStatus: 'stopped' };
        ctx.state.writeSandbox(paths, sliceId, stoppedRecord);
        sandboxRecord = stoppedRecord;
        await update({ sandboxStopped: true, stopMode: 'containers' });
      }
      if (checkpoint().portproxyCleared !== true) {
        await update({ step: 'portproxy' });
        try {
          await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
        } catch (err) {
          throw toSliceError(
            err,
            'PORTROXY_SYNC_FAILED',
            `Failed to clear portproxy rules for slice "${sliceId}" during close`,
          );
        }
        await update({ portproxyCleared: true });
      }
      await update({
        stackRetained: true,
        volumesRetained: true,
        sandboxRecordRetained: true,
        allocationRetained: true,
      });
    } else if (mode === 'none') {
      if (!isPlainObject(sandboxRecord)) {
        throw new SliceError(
          `Cannot continue closing slice "${sliceId}": sandbox record is missing while the stack is retained`,
          {
            code: 'SANDBOX_RECORD_MISSING',
            details: { sliceId },
          },
        );
      }
      await update({
        step: 'retain_stack',
        stackRetained: true,
        portproxyRetained: true,
      });
    } else {
      throw new SliceError(
        `Slice "${sliceId}" has invalid verified-close teardown mode "${String(mode)}"`,
        {
          code: 'CONFIG_INVALID',
          details: { sliceId, mode },
        },
      );
    }
  }

  current = await update({ cleanupComplete: true, step: 'cleanup_complete' });
  const boundSessionId = isBoundSessionId(current.sessionId) ? current.sessionId : null;
  if (boundSessionId) {
    return await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
      ...withCloseCheckpoint(record, { step: 'return_session' }),
      phase: 'closing_return_session',
      pendingMove: {
        sessionId: boundSessionId,
        targetDirectory: mainRoot,
        reason: 'close',
      },
    }));
  }
  if (mode === 'volumes') {
    return await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
      ...withCloseCheckpoint(record, {
        step: 'remove_worktree',
        sessionConfirmed: true,
      }),
      phase: 'closing_remove_worktree',
      pendingMove: null,
      sessionId: null,
    }));
  }
  return await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
    ...withCloseCheckpoint(record, {
      step: 'closed_pending_teardown',
      sessionConfirmed: true,
    }),
    phase: 'closed_pending_teardown',
    pendingMove: null,
    sessionId: null,
  }));
};

const resolveReturnSessionId = (record) => {
  if (isBoundSessionId(record.sessionId)) return record.sessionId;
  if (isPlainObject(record.pendingMove) && isBoundSessionId(record.pendingMove.sessionId)) {
    return record.pendingMove.sessionId;
  }
  return null;
};

const requestSessionToMain = async ({ session, sessionId, mainRoot }) => {
  const before = await getSessionDirectoryResult(session, sessionId);
  if (before.ok && sameDirectory(before.directory, mainRoot)) {
    return { confirmed: true, already: true, reason: null };
  }
  if (!sessionSupports(session, 'move')) {
    return {
      confirmed: false,
      already: false,
      reason: before.ok
        ? `session directory is "${String(before.directory)}" and session.move is unavailable`
        : before.reason,
    };
  }
  let moveError = null;
  try {
    await Promise.resolve(session.move(sessionId, mainRoot));
  } catch (err) {
    moveError = err instanceof Error ? err.message : String(err);
  }
  const after = await getSessionDirectoryResult(session, sessionId);
  if (after.ok && sameDirectory(after.directory, mainRoot)) {
    return { confirmed: true, already: false, reason: null };
  }
  if (!after.ok) {
    return {
      confirmed: false,
      already: false,
      reason: moveError
        ? `session.move to main failed: ${moveError}; ${after.reason}`
        : after.reason,
    };
  }
  return {
    confirmed: false,
    already: false,
    reason: moveError
      ? `session.move to main failed: ${moveError}; session directory is "${String(after.directory)}" instead of "${mainRoot}"`
      : `session directory is "${String(after.directory)}" instead of "${mainRoot}"`,
  };
};

const finalizeCloseRemovalLocked = async (ctx, { mainRoot, paths, sliceId }) => {
  let current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) return { deleted: true };
  if (current.phase !== 'closing_remove_worktree') {
    throw new SliceError(
      `Slice "${sliceId}" is in phase "${current.phase}"; expected closing_remove_worktree`,
      {
        code: 'SLICE_STATE_CHANGED',
        details: { sliceId, phase: current.phase },
      },
    );
  }
  await verifyClosingConsistency(ctx, { mainRoot, record: current });
  const sessionConfirmed =
    current.cleanup?.close?.sessionConfirmed === true ||
    !isBoundSessionId(current.sessionId);
  if (!sessionConfirmed) {
    throw new SliceError(
      `Cannot remove worktree for slice "${sliceId}" before session "${current.sessionId}" return to main is confirmed`,
      {
        code: 'SESSION_CONFIRMATION_REQUIRED',
        details: { sliceId, sessionId: current.sessionId },
      },
    );
  }
  if (isPlainObject(current.pendingMove) && current.pendingMove.reason === 'close') {
    throw new SliceError(
      `Cannot remove worktree for slice "${sliceId}" while a close session move is still pending`,
      {
        code: 'SESSION_CONFIRMATION_REQUIRED',
        details: { sliceId },
      },
    );
  }

  if (current.cleanup?.close?.step !== 'remove_worktree') {
    current = await setCloseCheckpointLocked(ctx, paths, sliceId, { step: 'remove_worktree' });
  }
  if (current.cleanup?.close?.worktreeRemoved !== true) {
    let removal;
    try {
      removal = await Promise.resolve(
        ctx.git.removeWorktree(mainRoot, sliceId, { force: true }),
      );
    } catch (err) {
      throw toSliceError(
        err,
        'WORKTREE_REMOVE_FAILED',
        `Failed to remove worktree for slice "${sliceId}" during close`,
      );
    }
    recordDeferredWorktreeWarning(ctx, sliceId, removal);
    if (getDeferredWorktreeDirectory(removal) === null) {
      current = await setCloseCheckpointLocked(ctx, paths, sliceId, { worktreeRemoved: true });
    }
  }

  if (current.cleanup?.close?.derivedComposeCleaned !== true) {
    await cleanupDerivedComposeExclude(ctx, {
      mainRoot,
      paths,
      sliceId,
      record: current,
      sandboxRecord: ctx.state.readSandbox(paths, sliceId, null),
      worktreePath: recordWorktreePath(current, mainRoot, sliceId),
    });
    current = await setCloseCheckpointLocked(ctx, paths, sliceId, {
      derivedComposeCleaned: true,
    });
  }

  current = await setCloseCheckpointLocked(ctx, paths, sliceId, {
    step: 'delete_docs_backup',
  });
  try {
    await Promise.resolve(ctx.git.deleteDocsBackup(paths.docsBackupDir(sliceId)));
  } catch (err) {
    throw toSliceError(
      err,
      'DOCS_BACKUP_DELETE_FAILED',
      `Failed to delete docs backup for slice "${sliceId}" during close`,
    );
  }
  removeEmptySliceStateDir(paths, sliceId);
  await setCloseCheckpointLocked(ctx, paths, sliceId, { docsBackupDeleted: true });
  ctx.state.deleteSlice(paths, sliceId);
  return { deleted: true };
};

const runClosingFlow = async (ctx, { mainRoot, paths, sliceId }) => {
  for (let iteration = 0; iteration < 32; iteration += 1) {
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      ctx.state.readSlice(paths, sliceId, null),
    );
    if (!snapshot) return { kind: 'deleted' };

    if (snapshot.phase === 'closed_pending_teardown') {
      await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = ctx.state.readSlice(paths, sliceId, null);
        if (!current || current.phase !== 'closed_pending_teardown') return;
        await verifyClosingConsistency(ctx, { mainRoot, record: current });
      });
      const latest = await invokeWithLock(ctx, paths, sliceId, async () =>
        ctx.state.readSlice(paths, sliceId, null),
      );
      if (!latest) return { kind: 'deleted' };
      return { kind: 'record', record: latest };
    }

    if (snapshot.phase === 'closing_merged' || snapshot.phase === 'closing_cleanup') {
      await invokeWithLock(ctx, paths, sliceId, async () =>
        advanceCleanupLocked(ctx, { mainRoot, paths, sliceId }),
      );
      continue;
    }

    if (snapshot.phase === 'closing_return_session') {
      const prepared = await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = ctx.state.readSlice(paths, sliceId, null);
        if (!current) return { kind: 'deleted' };
        if (current.phase !== 'closing_return_session') return { kind: 'changed' };
        await verifyClosingConsistency(ctx, { mainRoot, record: current });
        const sessionId = resolveReturnSessionId(current);
        if (!sessionId) {
          throw new SliceError(
            `Slice "${sliceId}" is in phase closing_return_session without a bound session`,
            {
              code: 'SLICE_STATE_INVALID',
              details: { sliceId },
            },
          );
        }
        if (!hasBoundSessionAdapter(ctx)) {
          throw new SliceError(
            `Cannot continue closing slice "${sliceId}": session "${sessionId}" is bound and must be confirmed in the main checkout; provide a session adapter with getDirectory and move`,
            {
              code: 'SESSION_ADAPTER_REQUIRED',
              details: { sliceId, sessionId },
            },
          );
        }
        if (isPlainObject(current.pendingMove)) {
          const pending = current.pendingMove;
          if (
            pending.sessionId !== sessionId ||
            !sameDirectory(pending.targetDirectory, mainRoot) ||
            pending.reason !== 'close'
          ) {
            throw new SliceError(
              `Slice "${sliceId}" has an inconsistent pending move in phase closing_return_session`,
              {
                code: 'SLICE_STATE_INVALID',
                details: { sliceId, pendingMove: pending },
              },
            );
          }
        } else {
          await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
            ...withCloseCheckpoint(record, { step: 'return_session' }),
            pendingMove: {
              sessionId,
              targetDirectory: mainRoot,
              reason: 'close',
            },
          }));
        }
        return { kind: 'ready', sessionId };
      });
      if (prepared.kind === 'deleted') return { kind: 'deleted' };
      if (prepared.kind === 'changed') continue;

      const outcome = await requestSessionToMain({
        session: ctx.session,
        sessionId: prepared.sessionId,
        mainRoot,
      });
      if (!outcome.confirmed) {
        const latest = await invokeWithLock(ctx, paths, sliceId, async () =>
          ctx.state.readSlice(paths, sliceId, null),
        );
        if (!latest) return { kind: 'deleted' };
        return {
          kind: 'session_pending',
          record: latest,
          sessionId: prepared.sessionId,
          reason: outcome.reason,
        };
      }

      const finalized = await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = ctx.state.readSlice(paths, sliceId, null);
        if (!current) return { kind: 'deleted' };
        if (current.phase !== 'closing_return_session') return { kind: 'changed' };
        await verifyClosingConsistency(ctx, { mainRoot, record: current });
        const mode = closeModeForRecord(current);
        if (mode === 'volumes') {
          const updated = await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
            ...withCloseCheckpoint(record, {
              sessionConfirmed: true,
              step: 'remove_worktree',
              cleanupComplete: true,
            }),
            phase: 'closing_remove_worktree',
            pendingMove: null,
            sessionId: null,
          }));
          return { kind: 'transitioned', record: updated };
        }
        const updated = await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
          ...withCloseCheckpoint(record, {
            sessionConfirmed: true,
            step: 'closed_pending_teardown',
            cleanupComplete: true,
          }),
          phase: 'closed_pending_teardown',
          pendingMove: null,
          sessionId: null,
        }));
        return { kind: 'transitioned', record: updated };
      });
      if (finalized.kind === 'deleted') return { kind: 'deleted' };
      continue;
    }

    if (snapshot.phase === 'closing_remove_worktree') {
      const result = await invokeWithLock(ctx, paths, sliceId, async () =>
        finalizeCloseRemovalLocked(ctx, { mainRoot, paths, sliceId }),
      );
      return { kind: 'deleted', result };
    }

    throw new SliceError(
      `Slice "${sliceId}" is in phase "${snapshot.phase}"; expected a closing phase`,
      {
        code: 'SLICE_PHASE_UNSUPPORTED',
        details: { sliceId, phase: snapshot.phase },
      },
    );
  }
  throw new SliceError(
    `Slice "${sliceId}" closing did not reach a stable phase`,
    {
      code: 'SLICE_CLOSE_NOT_CONVERGED',
      details: { sliceId },
    },
  );
};

export async function closeSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('closeSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'closeSlice',
    );
    await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (current.phase === 'active') {
        await prepareActiveCloseLocked(ctx, { mainRoot, paths, sliceId, record: current });
        return current;
      }
      if (CLOSING_PHASES.has(current.phase) || current.phase === 'closed_pending_teardown') {
        return current;
      }
      throw new SliceError(
        `Slice "${sliceId}" is in phase "${current.phase}"; close handles active, closing, and closed_pending_teardown slices only`,
        {
          code: 'SLICE_PHASE_UNSUPPORTED',
          details: { sliceId, phase: current.phase },
        },
      );
    });
    const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
    if (outcome.kind === 'deleted') return attachWarnings({ deleted: true }, ctx);
    return attachWarnings(outcome.record, ctx);
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice close failed: ${detail}`, {
      code: 'SLICE_CLOSE_FAILED',
      details: { error: detail },
    });
  }
}

export async function reconcileClosing(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('reconcileClosing options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'reconcileClosing',
    );
    await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (current.phase === 'active') {
        await reconcileActiveCompletedMergeLocked(ctx, { mainRoot, paths, sliceId });
        return current;
      }
      if (CLOSING_PHASES.has(current.phase) || current.phase === 'closed_pending_teardown') {
        return current;
      }
      throw new SliceError(
        `Slice "${sliceId}" is in phase "${current.phase}"; reconcileClosing handles active post-merge and closing phases only`,
        {
          code: 'SLICE_PHASE_UNSUPPORTED',
          details: { sliceId, phase: current.phase },
        },
      );
    });
    const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
    if (outcome.kind === 'deleted') return attachWarnings({ deleted: true }, ctx);
    return attachWarnings(outcome.record, ctx);
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice closing reconciliation failed: ${detail}`, {
      code: 'SLICE_RECOVERY_FAILED',
      details: { error: detail },
    });
  }
}

const reconcileActiveCompletedMergeLocked = async (ctx, { mainRoot, paths, sliceId }) => {
  let current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) {
    throw new SliceError(`Slice record "${sliceId}" does not exist`, {
      code: 'SLICE_NOT_FOUND',
      details: { sliceId },
    });
  }
  if (current.phase !== 'active') return current;
  assertBoundSessionAdapter(ctx, sliceId, current, 'reconcile closing');

  let detected;
  try {
    detected = await Promise.resolve(
      ctx.git.detectCompletedMerge({
        mainRoot,
        integrationBranch: current.integrationBranch,
        integrationBaseSha: current.integrationBaseSha,
        sliceBranch: current.branch,
      }),
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    throw toSliceError(
      err,
      'GIT_COMMAND_FAILED',
      `Failed to detect a completed merge for slice "${sliceId}"`,
    );
  }
  if (!isPlainObject(detected)) {
    throw new SliceError('Git merge detection returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (detected.state === 'diverged') {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": main checkout diverged from integration_base_sha ${current.integrationBaseSha} or a completed merge of "${current.branch}"`,
      {
        code: 'MAIN_DIVERGED',
        details: { sliceId },
      },
    );
  }
  if (detected.state !== 'merged') {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": no completed fast-forward merge of "${current.branch}" was detected`,
      {
        code: 'MERGE_NOT_COMPLETED',
        details: { sliceId },
      },
    );
  }
  const mergedSha = detected.tip;
  if (typeof mergedSha !== 'string' || mergedSha.trim().length === 0) {
    throw new SliceError('Git merge detection returned an invalid commit id', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  let sliceTip;
  try {
    sliceTip = await Promise.resolve(ctx.git.getBranchTip(mainRoot, current.branch));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": slice branch "${current.branch}" is unavailable: ${detail}`,
      {
        code: 'SLICE_BRANCH_MISSING',
        details: { sliceId, branch: current.branch },
      },
    );
  }
  if (sliceTip !== mergedSha) {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": main HEAD ${mergedSha} does not match slice branch tip ${String(sliceTip)}`,
      {
        code: 'MAIN_DIVERGED',
        details: { sliceId, mergedSha, sliceTip },
      },
    );
  }
  if (sliceTip === current.sliceBaseSha) {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": branch "${current.branch}" has no commits beyond the docs commit ${current.sliceBaseSha}`,
      {
        code: 'SLICE_NO_COMMITS',
        details: { sliceId },
      },
    );
  }
  const descends = await Promise.resolve(
    ctx.git.isAncestor(mainRoot, current.sliceBaseSha, sliceTip),
  );
  if (descends !== true) {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": branch "${current.branch}" does not descend from docs commit ${current.sliceBaseSha}`,
      {
        code: 'SLICE_BRANCH_DIVERGED',
        details: { sliceId },
      },
    );
  }
  const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
  if (current.sandboxEnabled === true && fs.existsSync(worktreePath)) {
    const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
      mainRoot,
      paths,
      sliceId,
      record: current,
      sandboxRecord: ctx.state.readSandbox(paths, sliceId, null),
      worktreePath,
      operation: 'close',
    });
    current = ensured.record;
  }
  let worktreeDirty;
  try {
    worktreeDirty = await Promise.resolve(ctx.git.getDirty(worktreePath));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": worktree "${worktreePath}" is unavailable: ${detail}`,
      {
        code: 'WORKTREE_UNAVAILABLE',
        details: { sliceId, worktreePath },
      },
    );
  }
  if (!Array.isArray(worktreeDirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (worktreeDirty.length > 0) {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": worktree "${worktreePath}" is not clean (${formatDirtyList(worktreeDirty)})`,
      {
        code: 'WORKTREE_DIRTY',
        details: { sliceId, worktreePath },
      },
    );
  }
  const mainDirty = await Promise.resolve(ctx.git.getDirty(mainRoot));
  if (!Array.isArray(mainDirty)) {
    throw new SliceError('Git status returned an invalid result', {
      code: 'GIT_INVALID_OUTPUT',
    });
  }
  if (mainDirty.length > 0) {
    throw new SliceError(
      `Cannot reconcile closing for slice "${sliceId}": main working tree is not clean (${formatDirtyList(mainDirty)})`,
      {
        code: 'MAIN_WORKTREE_DIRTY',
        details: { sliceId },
      },
    );
  }

  await assertDerivedComposeNotTrackedOnBranch(ctx, { mainRoot, record: current, sliceId });

  const mode = closeModeForRecord(current);
  return await updateSliceUnderLock(ctx, paths, sliceId, (record) => {
    if (record.phase !== 'active') {
      throw new SliceError(
        `Slice "${sliceId}" changed phase to "${record.phase}" during closing reconciliation`,
        {
          code: 'SLICE_STATE_CHANGED',
          details: { sliceId, phase: record.phase },
        },
      );
    }
    const cleanup = cloneCleanup(record.cleanup);
    cleanup.close = { mode, step: 'merged', detectedCompletedMerge: true };
    return {
      ...record,
      phase: 'closing_merged',
      pendingMove: null,
      mergedSha,
      cleanup,
    };
  });
};

const teardownStackLocked = async (
  ctx,
  { mainRoot, paths, sliceId, volumes, allowedPhases },
) => {
  let current = ctx.state.readSlice(paths, sliceId, null);
  if (!current) {
    throw new SliceError(`Slice record "${sliceId}" does not exist`, {
      code: 'SLICE_NOT_FOUND',
      details: { sliceId },
    });
  }
  if (!allowedPhases.includes(current.phase)) {
    throw new SliceError(
      `Slice "${sliceId}" changed phase to "${current.phase}" during teardown`,
      {
        code: 'SLICE_STATE_CHANGED',
        details: { sliceId, phase: current.phase },
      },
    );
  }
  const liveIds = boundSessionIdsForRecord(current);
  if (liveIds.length > 0 && !hasBoundSessionAdapter(ctx)) {
    throw new SliceError(
      `Cannot tear down slice "${sliceId}": slice is bound to session "${liveIds[0]}" and requires a session adapter with move and getDirectory capabilities`,
      {
        code: 'SESSION_ADAPTER_REQUIRED',
        details: { sliceId, sessionId: liveIds[0] },
      },
    );
  }
  const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
  let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
  const hasSandboxWork = current.sandboxEnabled === true || isPlainObject(sandboxRecord);
  if (!hasSandboxWork) return current;

  const update = async (patch) => {
    current = await updateSliceUnderLock(ctx, paths, sliceId, (record) =>
      withTeardownCheckpoint(record, patch),
    );
    return current;
  };
  const checkpoint = () =>
    isPlainObject(current.cleanup?.teardown) ? current.cleanup.teardown : {};
  const mode = volumes ? 'volumes' : 'containers';

  if (mode === 'volumes') {
    if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'destroyed') {
      await update({ mode, step: 'stop_sandbox', stopMode: 'volumes' });
      const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
        mainRoot,
        paths,
        sliceId,
        record: current,
        sandboxRecord,
        worktreePath,
        operation: 'teardown',
      });
      current = ensured.record;
      sandboxRecord = ensured.sandboxRecord;
      let stopped;
      try {
        stopped = await Promise.resolve(
          ctx.sandbox.stopSandbox({
            sandboxRecord,
            config: current.config,
            worktreePath,
            mode: 'volumes',
            deps: ctx.sandboxDeps,
          }),
        );
      } catch (err) {
        throw toSliceError(
          err,
          'SANDBOX_STOP_FAILED',
          `Failed to stop sandbox with volumes for slice "${sliceId}" during teardown`,
        );
      }
      const destroyed = isPlainObject(stopped)
        ? { ...stopped, stackStatus: 'destroyed' }
        : { ...sandboxRecord, stackStatus: 'destroyed' };
      ctx.state.writeSandbox(paths, sliceId, destroyed);
      sandboxRecord = destroyed;
      await update({ sandboxStopped: true });
    }
    if (checkpoint().portproxyCleared !== true) {
      await update({ mode, step: 'portproxy' });
      try {
        await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
      } catch (err) {
        throw toSliceError(
          err,
          'PORTROXY_SYNC_FAILED',
          `Failed to clear portproxy rules for slice "${sliceId}" during teardown`,
        );
      }
      await update({ portproxyCleared: true });
    }
    if (checkpoint().allocationReleased !== true) {
      await update({ mode, step: 'release_allocation' });
      try {
        await Promise.resolve(
          ctx.sandbox.releaseSandboxAllocation({
            mainRoot,
            sliceId,
            stateHome: ctx.stateHome,
          }),
        );
      } catch (err) {
        throw toSliceError(
          err,
          'SANDBOX_RELEASE_FAILED',
          `Failed to release sandbox allocation for slice "${sliceId}" during teardown`,
        );
      }
      await update({ allocationReleased: true });
    }
    if (checkpoint().sandboxRecordDeleted !== true) {
      await update({ mode, step: 'delete_sandbox' });
      ctx.state.deleteSandbox(paths, sliceId);
      await update({ sandboxRecordDeleted: true });
    }
    await update({ mode, cleanupComplete: true, step: 'complete' });
    return current;
  }

  if (!isPlainObject(sandboxRecord)) {
    return current;
  }
  if (sandboxRecord.stackStatus !== 'stopped') {
    await update({ mode: 'containers', step: 'stop_sandbox' });
    const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
      mainRoot,
      paths,
      sliceId,
      record: current,
      sandboxRecord,
      worktreePath,
      operation: 'teardown',
    });
    current = ensured.record;
    sandboxRecord = ensured.sandboxRecord;
    let stopped;
    try {
      stopped = await Promise.resolve(
        ctx.sandbox.stopSandbox({
          sandboxRecord,
          config: current.config,
          worktreePath,
          mode: 'containers',
          deps: ctx.sandboxDeps,
        }),
      );
    } catch (err) {
      throw toSliceError(
        err,
        'SANDBOX_STOP_FAILED',
        `Failed to stop sandbox containers for slice "${sliceId}" during teardown`,
      );
    }
    const stoppedRecord = isPlainObject(stopped)
      ? { ...stopped, stackStatus: 'stopped' }
      : { ...sandboxRecord, stackStatus: 'stopped' };
    ctx.state.writeSandbox(paths, sliceId, stoppedRecord);
    sandboxRecord = stoppedRecord;
    await update({ sandboxStopped: true });
  }
  if (checkpoint().portproxyCleared !== true) {
    await update({ mode: 'containers', step: 'portproxy' });
    try {
      await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
    } catch (err) {
      throw toSliceError(
        err,
        'PORTROXY_SYNC_FAILED',
        `Failed to clear portproxy rules for slice "${sliceId}" during teardown`,
      );
    }
    await update({ portproxyCleared: true });
  }
  await update({
    mode: 'containers',
    stackRetained: true,
    volumesRetained: true,
    sandboxRecordRetained: true,
    allocationRetained: true,
    cleanupComplete: true,
    step: 'complete',
  });
  return current;
};

export async function teardownSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('teardownSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (options.volumes !== undefined && typeof options.volumes !== 'boolean') {
      throw new SliceError('teardownSlice option "volumes" must be a boolean', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const volumes = options.volumes === true;
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'teardownSlice',
    );
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      getSliceRecordOrThrow(ctx, paths, sliceId),
    );

    if (snapshot.phase === 'closed_pending_teardown') {
      if (volumes) {
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          if (current.phase !== 'closed_pending_teardown') {
            throw new SliceError(
              `Slice "${sliceId}" changed phase to "${current.phase}" during teardown`,
              {
                code: 'SLICE_STATE_CHANGED',
                details: { sliceId, phase: current.phase },
              },
            );
          }
          await verifyClosingConsistency(ctx, { mainRoot, record: current });
          return updateSliceUnderLock(ctx, paths, sliceId, (record) => {
            const cleanup = cloneCleanup(record.cleanup);
            cleanup.close = {
              mode: 'volumes',
              step: 'teardown_volumes',
              teardown: true,
              sessionConfirmed: true,
            };
            return {
              ...record,
              phase: 'closing_cleanup',
              pendingMove: null,
              sessionId: null,
              cleanup,
            };
          });
        });
        const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
        return attachWarnings(
          outcome.kind === 'deleted' ? { deleted: true } : outcome.record,
          ctx,
        );
      }
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          if (current.phase !== 'closed_pending_teardown') {
            throw new SliceError(
              `Slice "${sliceId}" changed phase to "${current.phase}" during teardown`,
              {
                code: 'SLICE_STATE_CHANGED',
                details: { sliceId, phase: current.phase },
              },
            );
          }
          await verifyClosingConsistency(ctx, { mainRoot, record: current });
          return await teardownStackLocked(ctx, {
            mainRoot,
            paths,
            sliceId,
            volumes: false,
            allowedPhases: ['closed_pending_teardown'],
          });
        }),
        ctx,
      );
    }

    if (snapshot.phase === 'active' || snapshot.phase === 'aborted') {
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () =>
          teardownStackLocked(ctx, {
            mainRoot,
            paths,
            sliceId,
            volumes,
            allowedPhases: ['active', 'aborted'],
          }),
        ),
        ctx,
      );
    }

    if (
      (snapshot.phase === 'closing_cleanup' || snapshot.phase === 'closing_remove_worktree') &&
      snapshot.cleanup?.close?.teardown === true
    ) {
      const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(
        outcome.kind === 'deleted' ? { deleted: true } : outcome.record,
        ctx,
      );
    }

    throw new SliceError(
      `Slice "${sliceId}" is in phase "${snapshot.phase}"; teardown supports active, aborted, closed_pending_teardown, and resumable teardown phases only`,
      {
        code: 'SLICE_PHASE_UNSUPPORTED',
        details: { sliceId, phase: snapshot.phase },
      },
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice teardown failed: ${detail}`, {
      code: 'SLICE_TEARDOWN_FAILED',
      details: { error: detail },
    });
  }
}

const RESUME_PHASES = new Set(['active', 'aborted']);
const DISCARD_ALLOWED_PHASES = new Set([
  'active',
  'aborted',
  'closed_pending_teardown',
  'discarding',
]);

const withAbortCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const abort = isPlainObject(cleanup.abort) ? cleanup.abort : {};
  cleanup.abort = { ...abort, ...patch };
  return { ...record, cleanup };
};

const withResumeCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const resume = isPlainObject(cleanup.resume) ? cleanup.resume : {};
  cleanup.resume = { ...resume, ...patch };
  return { ...record, cleanup };
};

const withDiscardCheckpoint = (record, patch) => {
  const cleanup = cloneCleanup(record.cleanup);
  const discard = isPlainObject(cleanup.discard) ? cleanup.discard : {};
  cleanup.discard = { ...discard, ...patch };
  return { ...record, cleanup };
};

const abortModeForRecord = (record) => {
  if (!isPlainObject(record)) {
    throw new SliceError('Slice record is invalid', { code: 'SLICE_RECORD_INVALID' });
  }
  if (record.sandboxEnabled !== true) return 'none';
  const stored = record.cleanup?.abort?.mode;
  const configured =
    record.config?.sandbox?.teardown?.onFailed ??
    record.config?.sandbox?.teardown?.on_failed;
  const mode = stored !== undefined ? stored : configured !== undefined ? configured : 'containers';
  if (typeof mode !== 'string' || !TEARDOWN_MODES.has(mode)) {
    throw new SliceError(
      `Slice "${record.sliceId}" has invalid failed-slice teardown mode "${String(mode)}"`,
      {
        code: 'CONFIG_INVALID',
        details: { sliceId: record.sliceId, mode },
      },
    );
  }
  return mode;
};

const boundSessionIdsForRecord = (record) => {
  const ids = [];
  if (!isPlainObject(record)) return ids;
  if (isBoundSessionId(record.sessionId)) ids.push(record.sessionId);
  if (
    isPlainObject(record.pendingMove) &&
    isBoundSessionId(record.pendingMove.sessionId) &&
    !ids.includes(record.pendingMove.sessionId)
  ) {
    ids.push(record.pendingMove.sessionId);
  }
  return ids;
};

const assertOperationsSessionAdapter = (ctx, sliceId, record, actionLabel) => {
  const ids = boundSessionIdsForRecord(record);
  if (ids.length === 0) return;
  if (hasBoundSessionAdapter(ctx)) return;
  throw new SliceError(
    `Cannot ${actionLabel} slice "${sliceId}": slice is bound to session "${ids[0]}" and requires a session adapter with move and getDirectory capabilities`,
    {
      code: 'SESSION_ADAPTER_REQUIRED',
      details: { sliceId, sessionId: ids[0] },
    },
  );
};

const withAbortStarted = (record) => {
  const boundIds = boundSessionIdsForRecord(record);
  const mode = record.sandboxEnabled === true ? abortModeForRecord(record) : 'none';
  return {
    ...withAbortCheckpoint(record, {
      mode,
      step: boundIds.length > 0 ? 'session_return' : 'cleanup',
      sessionConfirmed: boundIds.length === 0,
      sessionIds: boundIds,
    }),
    phase: 'aborted',
    pendingMove: null,
  };
};

const runAbortFlow = async (ctx, { mainRoot, paths, sliceId }) => {
  const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
    getSliceRecordOrThrow(ctx, paths, sliceId),
  );
  if (snapshot.phase !== 'aborted') {
    throw new SliceError(
      `Slice "${sliceId}" changed phase to "${snapshot.phase}"; expected aborted`,
      {
        code: 'SLICE_STATE_CHANGED',
        details: { sliceId, phase: snapshot.phase },
      },
    );
  }
  const checkpointBefore = isPlainObject(snapshot.cleanup?.abort) ? snapshot.cleanup.abort : {};
  if (checkpointBefore.cleanupComplete === true && !isBoundSessionId(snapshot.sessionId)) {
    return snapshot;
  }

  const recordedIds = Array.isArray(checkpointBefore.sessionIds)
    ? checkpointBefore.sessionIds.filter(isBoundSessionId)
    : [];
  const returnIds = recordedIds.length > 0 ? recordedIds : boundSessionIdsForRecord(snapshot);
  const sessionConfirmed =
    checkpointBefore.sessionConfirmed === true || returnIds.length === 0;

  if (!sessionConfirmed) {
    if (!hasBoundSessionAdapter(ctx)) {
      throw new SliceError(
        `Cannot abort slice "${sliceId}": bound session "${returnIds[0]}" must be confirmed in the main checkout and requires a session adapter with move and getDirectory capabilities`,
        {
          code: 'SESSION_ADAPTER_REQUIRED',
          details: { sliceId, sessionId: returnIds[0] },
        },
      );
    }
    for (const returnId of returnIds) {
      const outcome = await ensureSessionAtMain({
        session: ctx.session,
        sessionId: returnId,
        mainRoot,
      });
      if (!outcome.ok) {
        throw new SliceError(
          `Cannot abort slice "${sliceId}": bound session "${returnId}" could not be confirmed in the main checkout (${outcome.reason}). Phase remains aborted and destructive cleanup was not started; resolve the session location and rerun slice abort or slice recover --slice ${sliceId}.`,
          {
            code: outcome.code ?? 'ABORT_SESSION_UNCONFIRMED',
            details: { sliceId, sessionId: returnId, reason: outcome.reason },
          },
        );
      }
    }
    await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (current.phase !== 'aborted') {
        throw new SliceError(
          `Slice "${sliceId}" changed phase to "${current.phase}" while returning the session to main`,
          {
            code: 'SLICE_STATE_CHANGED',
            details: { sliceId, phase: current.phase },
          },
        );
      }
      return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...withAbortCheckpoint(record, {
          step: 'cleanup',
          sessionConfirmed: true,
          sessionReturned: true,
        }),
        sessionId: null,
        pendingMove: null,
      }));
    });
  }

  return await invokeWithLock(ctx, paths, sliceId, async () => {
    let current = getSliceRecordOrThrow(ctx, paths, sliceId);
    if (current.phase !== 'aborted') {
      throw new SliceError(
        `Slice "${sliceId}" changed phase to "${current.phase}" during abort cleanup`,
        {
          code: 'SLICE_STATE_CHANGED',
          details: { sliceId, phase: current.phase },
        },
      );
    }
    const checkpoint = () =>
      isPlainObject(current.cleanup?.abort) ? current.cleanup.abort : {};
    if (checkpoint().cleanupComplete === true) return current;

    const update = async (patch) => {
      current = await updateSliceUnderLock(ctx, paths, sliceId, (record) =>
        withAbortCheckpoint(record, patch),
      );
      return current;
    };

    const mode = abortModeForRecord(current);
    const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
    let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
    const hasSandboxWork = current.sandboxEnabled === true || isPlainObject(sandboxRecord);

    if (hasSandboxWork) {
      if (mode === 'volumes') {
        if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'destroyed') {
          await update({ mode, step: 'stop_sandbox', stopMode: 'volumes' });
          const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
            mainRoot,
            paths,
            sliceId,
            record: current,
            sandboxRecord,
            worktreePath,
            operation: 'abort',
          });
          current = ensured.record;
          sandboxRecord = ensured.sandboxRecord;
          let stopped;
          try {
            stopped = await Promise.resolve(
              ctx.sandbox.stopSandbox({
                sandboxRecord,
                config: current.config,
                worktreePath,
                mode: 'volumes',
                deps: ctx.sandboxDeps,
              }),
            );
          } catch (err) {
            throw toSliceError(
              err,
              'SANDBOX_STOP_FAILED',
              `Failed to stop sandbox with volumes for slice "${sliceId}" during abort`,
            );
          }
          const destroyed = isPlainObject(stopped)
            ? { ...stopped, stackStatus: 'destroyed' }
            : { ...sandboxRecord, stackStatus: 'destroyed' };
          ctx.state.writeSandbox(paths, sliceId, destroyed);
          sandboxRecord = destroyed;
          await update({ sandboxStopped: true });
        }
        if (checkpoint().portproxyCleared !== true) {
          await update({ mode, step: 'portproxy' });
          try {
            await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
          } catch (err) {
            throw toSliceError(
              err,
              'PORTROXY_SYNC_FAILED',
              `Failed to clear portproxy rules for slice "${sliceId}" during abort`,
            );
          }
          await update({ portproxyCleared: true });
        }
        if (checkpoint().allocationReleased !== true) {
          await update({ mode, step: 'release_allocation' });
          try {
            await Promise.resolve(
              ctx.sandbox.releaseSandboxAllocation({
                mainRoot,
                sliceId,
                stateHome: ctx.stateHome,
              }),
            );
          } catch (err) {
            throw toSliceError(
              err,
              'SANDBOX_RELEASE_FAILED',
              `Failed to release sandbox allocation for slice "${sliceId}" during abort`,
            );
          }
          await update({ allocationReleased: true });
        }
        if (checkpoint().sandboxRecordDeleted !== true) {
          await update({ mode, step: 'delete_sandbox' });
          ctx.state.deleteSandbox(paths, sliceId);
          await update({ sandboxRecordDeleted: true });
        }
      } else if (mode === 'containers') {
        if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'stopped') {
          await update({ mode, step: 'stop_sandbox', stopMode: 'containers' });
          const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
            mainRoot,
            paths,
            sliceId,
            record: current,
            sandboxRecord,
            worktreePath,
            operation: 'abort',
          });
          current = ensured.record;
          sandboxRecord = ensured.sandboxRecord;
          let stopped;
          try {
            stopped = await Promise.resolve(
              ctx.sandbox.stopSandbox({
                sandboxRecord,
                config: current.config,
                worktreePath,
                mode: 'containers',
                deps: ctx.sandboxDeps,
              }),
            );
          } catch (err) {
            throw toSliceError(
              err,
              'SANDBOX_STOP_FAILED',
              `Failed to stop sandbox containers for slice "${sliceId}" during abort`,
            );
          }
          const stoppedRecord = isPlainObject(stopped)
            ? { ...stopped, stackStatus: 'stopped' }
            : { ...sandboxRecord, stackStatus: 'stopped' };
          ctx.state.writeSandbox(paths, sliceId, stoppedRecord);
          sandboxRecord = stoppedRecord;
          await update({ sandboxStopped: true });
        }
        if (checkpoint().portproxyCleared !== true) {
          await update({ mode, step: 'portproxy' });
          try {
            await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
          } catch (err) {
            throw toSliceError(
              err,
              'PORTROXY_SYNC_FAILED',
              `Failed to clear portproxy rules for slice "${sliceId}" during abort`,
            );
          }
          await update({ portproxyCleared: true });
        }
        await update({
          mode,
          stackRetained: true,
          volumesRetained: true,
          sandboxRecordRetained: true,
          allocationRetained: true,
        });
      } else if (mode === 'none') {
        await update({
          mode,
          stackRetained: true,
          portproxyRetained: true,
          sandboxRecordRetained: true,
          allocationRetained: true,
        });
      } else {
        throw new SliceError(
          `Slice "${sliceId}" has invalid failed-slice teardown mode "${String(mode)}"`,
          {
            code: 'CONFIG_INVALID',
            details: { sliceId, mode },
          },
        );
      }
    }

    current = await update({ mode, step: 'complete', cleanupComplete: true });
    return current;
  });
};

export async function abortSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('abortSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'abortSlice',
    );
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      getSliceRecordOrThrow(ctx, paths, sliceId),
    );
    if (snapshot.phase !== 'active' && snapshot.phase !== 'aborted') {
      throw new SliceError(
        `Slice "${sliceId}" is in phase "${snapshot.phase}"; abort handles active and aborted slices only`,
        {
          code: 'SLICE_PHASE_UNSUPPORTED',
          details: { sliceId, phase: snapshot.phase },
        },
      );
    }
    assertOperationsSessionAdapter(ctx, sliceId, snapshot, 'abort');
    if (snapshot.phase === 'active') {
      await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = getSliceRecordOrThrow(ctx, paths, sliceId);
        if (current.phase === 'aborted') return current;
        if (current.phase !== 'active') {
          throw new SliceError(
            `Slice "${sliceId}" changed phase to "${current.phase}" while aborting`,
            {
              code: 'SLICE_STATE_CHANGED',
              details: { sliceId, phase: current.phase },
            },
          );
        }
        return updateSliceUnderLock(ctx, paths, sliceId, (record) => withAbortStarted(record));
      });
    }
    return await runAbortFlow(ctx, { mainRoot, paths, sliceId });
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice abort failed: ${detail}`, {
      code: 'SLICE_ABORT_FAILED',
      details: { error: detail },
    });
  }
}

const ensureResumeStackLocked = async (ctx, { mainRoot, paths, sliceId }) => {
  let current = getSliceRecordOrThrow(ctx, paths, sliceId);
  if (!RESUME_PHASES.has(current.phase)) {
    throw new SliceError(
      `Slice "${sliceId}" is in phase "${current.phase}"; resume handles active and aborted slices only`,
      {
        code: 'SLICE_PHASE_UNSUPPORTED',
        details: { sliceId, phase: current.phase },
      },
    );
  }
  const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
  if (current.sandboxEnabled !== true) {
    return { record: current, worktreePath };
  }

  const initialSandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
  const resumeCompose = await validateResumeSandboxPreflight(ctx, {
    worktreePath,
    config: current.config,
    sandboxRecord: initialSandboxRecord,
    sliceId,
  });
  const recordedProjectName =
    isPlainObject(initialSandboxRecord) &&
    typeof initialSandboxRecord.projectName === 'string' &&
    initialSandboxRecord.projectName.trim().length > 0
      ? initialSandboxRecord.projectName
      : ctx.config.composeProjectName(sliceId, mainRoot);
  const ensureResult = await ensureDerivedComposeForLifecycle(ctx, {
    mainRoot,
    paths,
    sliceId,
    record: current,
    sandboxRecord: initialSandboxRecord,
    worktreePath,
    operation: 'resume',
    projectName: recordedProjectName,
    onPrepared: ({ derivedRel }) => {
      current = updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...withResumeCheckpoint(record, { derivedComposePrepared: true }),
        derivedComposeFile: derivedRel,
      }));
    },
    onWritten: () => {
      current = updateSliceUnderLock(ctx, paths, sliceId, (record) =>
        withResumeCheckpoint(record, { derivedComposeWritten: true }),
      );
    },
  });

  let sandboxRecord = initialSandboxRecord;
  if (ensureResult.used && isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'destroyed') {
    const updatedSandbox = isPlainObject(ensureResult.sandboxRecord)
      ? ensureResult.sandboxRecord
      : { ...sandboxRecord, derivedComposeFile: ensureResult.derivedRel };
    if (updatedSandbox.derivedComposeFile !== sandboxRecord.derivedComposeFile) {
      ctx.state.writeSandbox(paths, sliceId, updatedSandbox);
    }
    sandboxRecord = updatedSandbox;
  }
  if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus === 'destroyed') {
    try {
      await Promise.resolve(
        ctx.sandbox.releaseSandboxAllocation({
          mainRoot,
          sliceId,
          stateHome: ctx.stateHome,
        }),
      );
    } catch (err) {
      throw toSliceError(
        err,
        'SANDBOX_RELEASE_FAILED',
        `Failed to release destroyed sandbox allocation for slice "${sliceId}" during resume`,
      );
    }
    ctx.state.deleteSandbox(paths, sliceId);
    sandboxRecord = null;
  }

  const startAndWait = async (recordToStart) => {
    let started;
    try {
      started = await Promise.resolve(
        ctx.sandbox.startSandbox({
          sandboxRecord: recordToStart,
          config: current.config,
          worktreePath,
          deps: ctx.sandboxDeps,
          onWarning: (warning) => ctx.warnings.push(warning),
        }),
      );
    } catch (err) {
      ctx.state.writeSandbox(paths, sliceId, { ...recordToStart, stackStatus: 'stopped' });
      if (err instanceof SliceError) throw err;
      throw toSliceError(
        err,
        'SANDBOX_START_FAILED',
        `Failed to start sandbox stack for slice "${sliceId}" during resume`,
      );
    }
    const running = isPlainObject(started)
      ? started
      : { ...recordToStart, stackStatus: 'running' };
    ctx.state.writeSandbox(paths, sliceId, running);
    if (!shouldRunCloseHealthCheck(ctx) && !hasExplicitWaitForHealth(ctx)) {
      return running;
    }
    let healthy;
    try {
      healthy = await Promise.resolve(
        ctx.sandbox.waitForHealth({
          sandboxRecord: running,
          config: current.config,
          worktreePath,
          deps: ctx.sandboxDeps,
        }),
      );
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw toSliceError(
        err,
        'SANDBOX_HEALTH_CHECK_FAILED',
        `Sandbox health check failed for slice "${sliceId}" during resume`,
      );
    }
    const finalRecord = isPlainObject(healthy) ? healthy : running;
    ctx.state.writeSandbox(paths, sliceId, finalRecord);
    return finalRecord;
  };

  if (isPlainObject(sandboxRecord)) {
    if (sandboxRecord.stackStatus === 'running') {
      let probe;
      try {
        probe = await Promise.resolve(
          ctx.sandbox.probeSandboxStack({
            sandboxRecord,
            config: current.config,
            worktreePath,
            deps: ctx.sandboxDeps,
          }),
        );
      } catch (err) {
        if (err instanceof SliceError) throw err;
        throw toSliceError(
          err,
          'SANDBOX_STACK_PROBE_FAILED',
          `Sandbox stack probe failed for slice "${sliceId}" during resume`,
        );
      }
      if (!isPlainObject(probe) || typeof probe.running !== 'boolean') {
        throw new SliceError(
          `Sandbox stack probe for slice "${sliceId}" returned an invalid result`,
          {
            code: 'SANDBOX_STACK_PROBE_FAILED',
            details: { sliceId },
          },
        );
      }
      if (probe.running === false) {
        await startAndWait(sandboxRecord);
      } else if (shouldRunCloseHealthCheck(ctx) || hasExplicitWaitForHealth(ctx)) {
        let healthy;
        try {
          healthy = await Promise.resolve(
            ctx.sandbox.waitForHealth({
              sandboxRecord,
              config: current.config,
              worktreePath,
              deps: ctx.sandboxDeps,
            }),
          );
        } catch (err) {
          if (err instanceof SliceError) throw err;
          throw toSliceError(
            err,
            'SANDBOX_HEALTH_CHECK_FAILED',
            `Sandbox health check failed for slice "${sliceId}" during resume`,
          );
        }
        if (isPlainObject(healthy)) {
          ctx.state.writeSandbox(paths, sliceId, healthy);
        }
      }
    } else {
      await startAndWait(sandboxRecord);
    }
  } else {
    let allocated;
    try {
      allocated = await Promise.resolve(
        ctx.sandbox.allocateSandbox({
          mainRoot,
          sliceId,
          branch: current.branch,
          config: current.config,
          logicalPorts: resumeCompose.logicalPorts,
          stateHome: ctx.stateHome,
          deps: ctx.sandboxDeps,
          ...(ensureResult.used ? { derivedComposeFile: ensureResult.derivedRel } : {}),
        }),
      );
    } catch (err) {
      if (err instanceof SliceError) throw err;
      throw toSliceError(
        err,
        'SANDBOX_ALLOCATE_FAILED',
        `Failed to allocate sandbox for slice "${sliceId}" during resume`,
      );
    }
    if (!isPlainObject(allocated)) {
      throw new SliceError('Sandbox allocation returned an invalid record', {
        code: 'SANDBOX_INVALID_RECORD',
      });
    }
    ctx.state.writeSandbox(paths, sliceId, allocated);
    await startAndWait(allocated);
  }

  const rules = collectOwnerRules(ctx, paths, { includeSliceId: sliceId });
  let syncResult;
  try {
    syncResult = await Promise.resolve(
      ctx.portproxy.syncPortproxy({
        mainRoot,
        rules,
        stateHome: ctx.stateHome,
        env: ctx.env,
        deps: ctx.portproxyDeps,
      }),
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    throw toSliceError(
      err,
      'PORTROXY_SYNC_FAILED',
      `Failed to sync portproxy rules for slice "${sliceId}" during resume`,
    );
  }
  if (!isPlainObject(syncResult) || syncResult.ok !== true) {
    throw new SliceError(
      `Portproxy sync did not confirm active rules for slice "${sliceId}" during resume`,
      { code: 'PORTROXY_SYNC_FAILED', details: { sliceId } },
    );
  }

  current = await updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
    ...withResumeCheckpoint(record, {
      step: 'stack_ready',
      sandboxReady: true,
      portproxySynced: true,
    }),
  }));
  return { record: current, worktreePath };
};

export async function resumeSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('resumeSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const explicitSessionId = options.sessionId;
    if (explicitSessionId !== undefined && explicitSessionId !== null) {
      if (
        typeof explicitSessionId !== 'string' ||
        explicitSessionId.trim().length === 0 ||
        explicitSessionId.includes('\0')
      ) {
        throw new SliceError('resumeSlice sessionId must be a non-empty string', {
          code: 'INVALID_SESSION_ID',
          details: { sessionId: explicitSessionId },
        });
      }
    }
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'resumeSlice',
    );
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      getSliceRecordOrThrow(ctx, paths, sliceId),
    );
    if (!RESUME_PHASES.has(snapshot.phase)) {
      throw new SliceError(
        `Slice "${sliceId}" is in phase "${snapshot.phase}"; resume handles active and aborted slices only`,
        {
          code: 'SLICE_PHASE_UNSUPPORTED',
          details: { sliceId, phase: snapshot.phase },
        },
      );
    }

    let pluginSessionId = null;
    if (isBoundSessionId(explicitSessionId)) {
      pluginSessionId = explicitSessionId;
    } else if (
      (explicitSessionId === undefined || explicitSessionId === null) &&
      options.session !== undefined &&
      options.session !== null &&
      isBoundSessionId(snapshot.sessionId)
    ) {
      pluginSessionId = snapshot.sessionId;
    }
    if (pluginSessionId !== null && !hasBoundSessionAdapter(ctx)) {
      throw new SliceError(
        'resumeSlice with a session requires a session adapter with move and getDirectory capabilities before stack or binding changes',
        {
          code: 'SESSION_ADAPTER_REQUIRED',
          details: { sliceId, sessionId: pluginSessionId },
        },
      );
    }

    await invokeWithLock(ctx, paths, sliceId, async () =>
      ensureResumeStackLocked(ctx, { mainRoot, paths, sliceId }),
    );

    if (pluginSessionId === null) {
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          if (!RESUME_PHASES.has(current.phase)) {
            throw new SliceError(
              `Slice "${sliceId}" changed phase to "${current.phase}" during resume`,
              {
                code: 'SLICE_STATE_CHANGED',
                details: { sliceId, phase: current.phase },
              },
            );
          }
          return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
            ...withResumeCheckpoint(record, { step: 'cli_active' }),
            phase: 'active',
            pendingMove: null,
          }));
        }),
        ctx,
      );
    }

    const worktreePath = recordWorktreePath(snapshot, mainRoot, sliceId);
    const targetSessionId = pluginSessionId;
    const before = await getSessionDirectoryResult(ctx.session, targetSessionId);
    const confirmedAlready =
      before.ok &&
      typeof before.directory === 'string' &&
      sameDirectory(before.directory, worktreePath);
    if (confirmedAlready) {
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          if (!RESUME_PHASES.has(current.phase)) {
            throw new SliceError(
              `Slice "${sliceId}" changed phase to "${current.phase}" during resume confirmation`,
              {
                code: 'SLICE_STATE_CHANGED',
                details: { sliceId, phase: current.phase },
              },
            );
          }
          return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
            ...withResumeCheckpoint(record, {
              step: 'session_confirmed',
              sessionConfirmed: true,
              sessionId: targetSessionId,
            }),
            phase: 'active',
            sessionId: targetSessionId,
            pendingMove: null,
          }));
        }),
        ctx,
      );
    }

    const pending = await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (!RESUME_PHASES.has(current.phase)) {
        throw new SliceError(
          `Slice "${sliceId}" changed phase to "${current.phase}" during resume`,
          {
            code: 'SLICE_STATE_CHANGED',
            details: { sliceId, phase: current.phase },
          },
        );
      }
      return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...withResumeCheckpoint(record, { step: 'session_move', sessionConfirmed: false }),
        pendingMove: {
          sessionId: targetSessionId,
          targetDirectory: worktreePath,
          reason: 'resume',
        },
      }));
    });

    let moveError = null;
    try {
      await Promise.resolve(ctx.session.move(targetSessionId, worktreePath));
    } catch (err) {
      moveError = err instanceof Error ? err.message : String(err);
    }
    if (moveError !== null) {
      throw new SliceError(
        `Failed to resume slice "${sliceId}": session.move for session "${targetSessionId}" to worktree "${worktreePath}" failed: ${moveError}; previous phase remains "${pending.phase}" with pending resume recorded. Run slice recover --slice ${sliceId}.`,
        {
          code: 'SESSION_MOVE_FAILED',
          details: { sliceId, sessionId: targetSessionId, error: moveError },
        },
      );
    }

    const after = await getSessionDirectoryResult(ctx.session, targetSessionId);
    const confirmedWorktree =
      after.ok &&
      typeof after.directory === 'string' &&
      sameDirectory(after.directory, worktreePath);
    if (confirmedWorktree) {
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          if (!RESUME_PHASES.has(current.phase)) {
            throw new SliceError(
              `Slice "${sliceId}" changed phase to "${current.phase}" during resume confirmation`,
              {
                code: 'SLICE_STATE_CHANGED',
                details: { sliceId, phase: current.phase },
              },
            );
          }
          return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
            ...withResumeCheckpoint(record, {
              step: 'session_confirmed',
              sessionConfirmed: true,
              sessionId: targetSessionId,
            }),
            phase: 'active',
            sessionId: targetSessionId,
            pendingMove: null,
          }));
        }),
        ctx,
      );
    }

    const pendingOutcome =
      !after.ok ||
      after.directory === null ||
      after.directory === undefined ||
      (typeof after.directory === 'string' && after.directory.trim().length === 0);
    const unchanged =
      after.ok &&
      before.ok &&
      typeof after.directory === 'string' &&
      typeof before.directory === 'string' &&
      sameDirectory(after.directory, before.directory);
    const movedToMainPending =
      after.ok &&
      typeof after.directory === 'string' &&
      sameDirectory(after.directory, mainRoot) &&
      !before.ok;
    if (pendingOutcome || unchanged || movedToMainPending) {
      return attachWarnings(
        await invokeWithLock(ctx, paths, sliceId, async () =>
          getSliceRecordOrThrow(ctx, paths, sliceId),
        ),
        ctx,
      );
    }
    throw new SliceError(
      `Failed to resume slice "${sliceId}": session "${targetSessionId}" directory is "${String(after.directory)}" instead of worktree "${worktreePath}" after move; previous phase remains "${pending.phase}" with pending resume recorded. Run slice recover --slice ${sliceId}.`,
      {
        code: 'SESSION_MOVE_MISMATCH',
        details: {
          sliceId,
          sessionId: targetSessionId,
          expected: worktreePath,
          actual: after.ok ? after.directory : null,
        },
      },
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice resume failed: ${detail}`, {
      code: 'SLICE_RESUME_FAILED',
      details: { error: detail },
    });
  }
}

const runDiscardFlow = async (ctx, { mainRoot, paths, sliceId }) => {
  const snapshot = await invokeWithLock(ctx, paths, sliceId, async () => {
    const current = getSliceRecordOrThrow(ctx, paths, sliceId);
    if (current.phase !== 'discarding') {
      throw new SliceError(
        `Slice "${sliceId}" changed phase to "${current.phase}"; expected discarding`,
        {
          code: 'SLICE_STATE_CHANGED',
          details: { sliceId, phase: current.phase },
        },
      );
    }
    return current;
  });
  const checkpoint = isPlainObject(snapshot.cleanup?.discard) ? snapshot.cleanup.discard : {};
  if (checkpoint.sessionConfirmed !== true) {
    const recordedIds = Array.isArray(checkpoint.sessionIds)
      ? checkpoint.sessionIds.filter(isBoundSessionId)
      : [];
    const returnIds = recordedIds.length > 0 ? recordedIds : boundSessionIdsForRecord(snapshot);
    if (returnIds.length > 0) {
      if (!hasBoundSessionAdapter(ctx)) {
        throw new SliceError(
          `Cannot discard slice "${sliceId}": slice is bound to session "${returnIds[0]}" and requires a session adapter with move and getDirectory capabilities; worktree and state were kept in phase discarding`,
          {
            code: 'SESSION_ADAPTER_REQUIRED',
            details: { sliceId, sessionId: returnIds[0] },
          },
        );
      }
      for (const returnId of returnIds) {
        const outcome = await ensureSessionAtMain({
          session: ctx.session,
          sessionId: returnId,
          mainRoot,
        });
        if (!outcome.ok) {
          throw new SliceError(
            `Cannot discard slice "${sliceId}": bound session "${returnId}" could not be confirmed in the main checkout (${outcome.reason}). Phase remains discarding; worktree, branch, stack, and records were kept. Resolve the session location and rerun slice discard or slice recover --slice ${sliceId}.`,
            {
              code: outcome.code ?? 'DISCARD_SESSION_UNCONFIRMED',
              details: { sliceId, sessionId: returnId, reason: outcome.reason },
            },
          );
        }
      }
      await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = getSliceRecordOrThrow(ctx, paths, sliceId);
        if (current.phase !== 'discarding') {
          throw new SliceError(
            `Slice "${sliceId}" changed phase to "${current.phase}" while returning the session to main`,
            {
              code: 'SLICE_STATE_CHANGED',
              details: { sliceId, phase: current.phase },
            },
          );
        }
        return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
          ...withDiscardCheckpoint(record, {
            step: 'cleanup',
            sessionConfirmed: true,
            sessionReturned: true,
          }),
          sessionId: null,
          pendingMove: null,
        }));
      });
    } else {
      await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = getSliceRecordOrThrow(ctx, paths, sliceId);
        if (current.phase !== 'discarding') {
          throw new SliceError(
            `Slice "${sliceId}" changed phase to "${current.phase}" during discard`,
            {
              code: 'SLICE_STATE_CHANGED',
              details: { sliceId, phase: current.phase },
            },
          );
        }
        return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
          ...withDiscardCheckpoint(record, { step: 'cleanup', sessionConfirmed: true }),
          sessionId: null,
          pendingMove: null,
        }));
      });
    }
  } else if (
    isBoundSessionId(snapshot.sessionId) ||
    isPlainObject(snapshot.pendingMove)
  ) {
    await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (current.phase !== 'discarding') return current;
      return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...record,
        sessionId: null,
        pendingMove: null,
      }));
    });
  }

  return await invokeWithLock(ctx, paths, sliceId, async () => {
    let current = getSliceRecordOrThrow(ctx, paths, sliceId);
    if (current.phase !== 'discarding') {
      throw new SliceError(
        `Slice "${sliceId}" changed phase to "${current.phase}" during discard cleanup`,
        {
          code: 'SLICE_STATE_CHANGED',
          details: { sliceId, phase: current.phase },
        },
      );
    }
    const checkpoint = () =>
      isPlainObject(current.cleanup?.discard) ? current.cleanup.discard : {};
    const stillBound = boundSessionIdsForRecord(current);
    if (checkpoint().sessionConfirmed !== true || stillBound.length > 0) {
      throw new SliceError(
        `Cannot discard slice "${sliceId}": session return to main is not confirmed; worktree, branch, and records were kept`,
        {
          code: 'SESSION_CONFIRMATION_REQUIRED',
          details: { sliceId, sessionIds: stillBound },
        },
      );
    }

    const update = async (patch) => {
      current = await updateSliceUnderLock(ctx, paths, sliceId, (record) =>
        withDiscardCheckpoint(record, patch),
      );
      return current;
    };

    const worktreePath = recordWorktreePath(current, mainRoot, sliceId);
    let sandboxRecord = ctx.state.readSandbox(paths, sliceId, null);
    const hasSandboxWork = current.sandboxEnabled === true || isPlainObject(sandboxRecord);
    if (hasSandboxWork) {
      if (isPlainObject(sandboxRecord) && sandboxRecord.stackStatus !== 'destroyed') {
        await update({ step: 'stop_sandbox', mode: 'volumes' });
        const ensured = await ensureDerivedComposeWithOwnershipLocked(ctx, {
          mainRoot,
          paths,
          sliceId,
          record: current,
          sandboxRecord,
          worktreePath,
          operation: 'discard',
        });
        current = ensured.record;
        sandboxRecord = ensured.sandboxRecord;
        let stopped;
        try {
          stopped = await Promise.resolve(
            ctx.sandbox.stopSandbox({
              sandboxRecord,
              config: current.config,
              worktreePath,
              mode: 'volumes',
              deps: ctx.sandboxDeps,
            }),
          );
        } catch (err) {
          throw toSliceError(
            err,
            'SANDBOX_STOP_FAILED',
            `Failed to stop sandbox with volumes for slice "${sliceId}" during discard`,
          );
        }
        const destroyed = isPlainObject(stopped)
          ? { ...stopped, stackStatus: 'destroyed' }
          : { ...sandboxRecord, stackStatus: 'destroyed' };
        ctx.state.writeSandbox(paths, sliceId, destroyed);
        sandboxRecord = destroyed;
        await update({ sandboxStopped: true });
      } else if (checkpoint().sandboxStopped !== true) {
        await update({ sandboxStopped: true });
      }
      if (checkpoint().portproxyCleared !== true) {
        await update({ step: 'portproxy' });
        try {
          await reconcileOwnerPortproxyAfterStop(ctx, { mainRoot, paths, sliceId });
        } catch (err) {
          throw toSliceError(
            err,
            'PORTROXY_SYNC_FAILED',
            `Failed to clear portproxy rules for slice "${sliceId}" during discard`,
          );
        }
        await update({ portproxyCleared: true });
      }
      if (checkpoint().allocationReleased !== true) {
        await update({ step: 'release_allocation' });
        try {
          await Promise.resolve(
            ctx.sandbox.releaseSandboxAllocation({
              mainRoot,
              sliceId,
              stateHome: ctx.stateHome,
            }),
          );
        } catch (err) {
          throw toSliceError(
            err,
            'SANDBOX_RELEASE_FAILED',
            `Failed to release sandbox allocation for slice "${sliceId}" during discard`,
          );
        }
        await update({ allocationReleased: true });
      }
      if (checkpoint().sandboxRecordDeleted !== true) {
        await update({ step: 'delete_sandbox' });
        ctx.state.deleteSandbox(paths, sliceId);
        await update({ sandboxRecordDeleted: true });
      }
    }

    if (checkpoint().worktreeRemoved !== true) {
      await update({ step: 'remove_worktree' });
      let removal;
      try {
        removal = await Promise.resolve(
          ctx.git.removeWorktree(mainRoot, sliceId, { force: true }),
        );
      } catch (err) {
        throw toSliceError(
          err,
          'WORKTREE_REMOVE_FAILED',
          `Failed to remove worktree and branch for slice "${sliceId}" during discard`,
        );
      }
      recordDeferredWorktreeWarning(ctx, sliceId, removal);
      if (getDeferredWorktreeDirectory(removal) === null) {
        await update({ worktreeRemoved: true, branchRemoved: true });
      }
    }

    if (checkpoint().derivedComposeCleaned !== true) {
      await update({ step: 'cleanup_derived' });
      await cleanupDerivedComposeExclude(ctx, {
        mainRoot,
        paths,
        sliceId,
        record: current,
        sandboxRecord,
        worktreePath,
      });
      await update({ derivedComposeCleaned: true });
    }

    if (checkpoint().docsBackupDeleted !== true) {
      await update({ step: 'delete_docs_backup' });
      try {
        await Promise.resolve(ctx.git.deleteDocsBackup(paths.docsBackupDir(sliceId)));
      } catch (err) {
        throw toSliceError(
          err,
          'DOCS_BACKUP_DELETE_FAILED',
          `Failed to delete docs backup for slice "${sliceId}" during discard`,
        );
      }
      removeEmptySliceStateDir(paths, sliceId);
      await update({ docsBackupDeleted: true });
    }

    ctx.state.deleteSlice(paths, sliceId);
    return { deleted: true };
  });
};

export async function discardSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('discardSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (options.force !== undefined && typeof options.force !== 'boolean') {
      throw new SliceError('discardSlice option "force" must be a boolean', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const force = options.force === true;
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'discardSlice',
    );
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      getSliceRecordOrThrow(ctx, paths, sliceId),
    );
    if (!DISCARD_ALLOWED_PHASES.has(snapshot.phase)) {
      throw new SliceError(
        `Slice "${sliceId}" is in phase "${snapshot.phase}"; discard handles active, aborted, closed_pending_teardown, and discarding slices only`,
        {
          code: 'SLICE_PHASE_UNSUPPORTED',
          details: { sliceId, phase: snapshot.phase },
        },
      );
    }
    if (snapshot.phase === 'discarding') {
      return attachWarnings(
        await runDiscardFlow(ctx, { mainRoot, paths, sliceId }),
        ctx,
      );
    }

    assertOperationsSessionAdapter(ctx, sliceId, snapshot, 'discard');
    if (!force) {
      const worktreePath = recordWorktreePath(snapshot, mainRoot, sliceId);
      if (snapshot.sandboxEnabled === true && fs.existsSync(worktreePath)) {
        await invokeWithLock(ctx, paths, sliceId, async () => {
          const current = getSliceRecordOrThrow(ctx, paths, sliceId);
          await ensureDerivedComposeWithOwnershipLocked(ctx, {
            mainRoot,
            paths,
            sliceId,
            record: current,
            sandboxRecord: ctx.state.readSandbox(paths, sliceId, null),
            worktreePath,
            operation: 'discard',
          });
        });
      }
      let dirty;
      try {
        dirty = await Promise.resolve(ctx.git.getDirty(worktreePath));
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new SliceError(
          `Cannot discard slice "${sliceId}": worktree "${worktreePath}" is unavailable: ${detail}. Rerun slice discard with --force to remove it without a cleanliness check.`,
          {
            code: 'WORKTREE_UNAVAILABLE',
            details: { sliceId, worktreePath },
          },
        );
      }
      if (!Array.isArray(dirty)) {
        throw new SliceError('Git status returned an invalid result', {
          code: 'GIT_INVALID_OUTPUT',
        });
      }
      if (dirty.length > 0) {
        const dirtyPaths = dirty.map((entry) =>
          isPlainObject(entry) ? entry.path : String(entry),
        );
        throw new SliceError(
          `Cannot discard slice "${sliceId}": worktree "${worktreePath}" is not clean (${formatDirtyList(dirty)}). Commit, stash, or remove those changes, or rerun slice discard with --force to destroy uncommitted changes.`,
          {
            code: 'WORKTREE_DIRTY',
            details: { sliceId, worktreePath, paths: dirtyPaths },
          },
        );
      }
    }

    await invokeWithLock(ctx, paths, sliceId, async () => {
      const current = getSliceRecordOrThrow(ctx, paths, sliceId);
      if (current.phase === 'discarding') return current;
      if (!DISCARD_ALLOWED_PHASES.has(current.phase)) {
        throw new SliceError(
          `Slice "${sliceId}" changed phase to "${current.phase}" while starting discard`,
          {
            code: 'SLICE_STATE_CHANGED',
            details: { sliceId, phase: current.phase },
          },
        );
      }
      const boundIds = boundSessionIdsForRecord(current);
      const primary = boundIds[0] ?? null;
      return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
        ...withDiscardCheckpoint(record, {
          force,
          step: boundIds.length > 0 ? 'return_session' : 'cleanup',
          sessionConfirmed: boundIds.length === 0,
          sessionIds: boundIds,
        }),
        phase: 'discarding',
        pendingMove: primary
          ? {
              sessionId: primary,
              targetDirectory: mainRoot,
              reason: 'discard',
            }
          : null,
      }));
    });
    return attachWarnings(
      await runDiscardFlow(ctx, { mainRoot, paths, sliceId }),
      ctx,
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice discard failed: ${detail}`, {
      code: 'SLICE_DISCARD_FAILED',
      details: { error: detail },
    });
  }
}

export async function recoverSlice(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('recoverSlice options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const { mainRoot, paths, sliceId } = await resolveLifecycleTarget(
      ctx,
      options,
      'recoverSlice',
    );
    const snapshot = await invokeWithLock(ctx, paths, sliceId, async () =>
      getSliceRecordOrThrow(ctx, paths, sliceId),
    );

    if (snapshot.phase === 'aborted' || snapshot.phase === 'closed_pending_teardown') {
      return attachWarnings(snapshot, ctx);
    }

    if (snapshot.phase === 'starting' || snapshot.phase === 'rolling_back') {
      const result = await rollbackStartTransaction(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(result?.deleted ? { deleted: true } : result, ctx);
    }

    if (snapshot.phase === 'awaiting_session_move') {
      const bound = isBoundSessionId(snapshot.sessionId);
      if (bound) {
        if (!sessionSupports(ctx.session, 'getDirectory')) {
          throw new SliceError(
            `Slice "${sliceId}" is awaiting a session move for session "${snapshot.sessionId}"; a session adapter with getDirectory is required to confirm or roll back recovery`,
            {
              code: 'SESSION_ADAPTER_REQUIRED',
              details: { sliceId, sessionId: snapshot.sessionId },
            },
          );
        }
        const observed = await getSessionDirectoryResult(ctx.session, snapshot.sessionId);
        const expectedWorktree = recordWorktreePath(snapshot, mainRoot, sliceId);
        const confirmed =
          observed.ok &&
          typeof observed.directory === 'string' &&
          sameDirectory(observed.directory, expectedWorktree);
        if (confirmed) {
          const confirmedRecord = await invokeWithLock(ctx, paths, sliceId, async () => {
            const current = getSliceRecordOrThrow(ctx, paths, sliceId);
            if (current.phase !== 'awaiting_session_move') {
              throw new SliceError(
                `Slice "${sliceId}" changed phase to "${current.phase}" while confirming the session move`,
                {
                  code: 'SLICE_STATE_CHANGED',
                  details: { sliceId, phase: current.phase },
                },
              );
            }
            return updateSliceUnderLock(ctx, paths, sliceId, (record) => ({
              ...record,
              phase: 'active',
              pendingMove: null,
            }));
          });
          return attachWarnings(confirmedRecord, ctx);
        }
      }
      const result = await rollbackStartTransaction(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(result?.deleted ? { deleted: true } : result, ctx);
    }

    if (snapshot.phase === 'active') {
      let detected;
      try {
        detected = await Promise.resolve(
          ctx.git.detectCompletedMerge({
            mainRoot,
            integrationBranch: snapshot.integrationBranch,
            integrationBaseSha: snapshot.integrationBaseSha,
            sliceBranch: snapshot.branch,
          }),
        );
      } catch (err) {
        if (err instanceof SliceError) throw err;
        throw toSliceError(
          err,
          'GIT_COMMAND_FAILED',
          `Failed to detect a completed merge for slice "${sliceId}"`,
        );
      }
      if (!isPlainObject(detected)) {
        throw new SliceError('Git merge detection returned an invalid result', {
          code: 'GIT_INVALID_OUTPUT',
        });
      }
      if (detected.state === 'none') return attachWarnings(snapshot, ctx);
      if (detected.state !== 'merged') {
        throw new SliceError(
          `Cannot recover slice "${sliceId}": main checkout diverged from integration_base_sha ${snapshot.integrationBaseSha} or a completed merge of "${snapshot.branch}"`,
          {
            code: 'MAIN_DIVERGED',
            details: { sliceId },
          },
        );
      }
      await invokeWithLock(ctx, paths, sliceId, async () => {
        const current = getSliceRecordOrThrow(ctx, paths, sliceId);
        if (current.phase !== 'active') {
          throw new SliceError(
            `Slice "${sliceId}" changed phase to "${current.phase}" during active recovery`,
            {
              code: 'SLICE_STATE_CHANGED',
              details: { sliceId, phase: current.phase },
            },
          );
        }
        return reconcileActiveCompletedMergeLocked(ctx, { mainRoot, paths, sliceId });
      });
      const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(
        outcome.kind === 'deleted' ? { deleted: true } : outcome.record,
        ctx,
      );
    }

    if (CLOSING_PHASES.has(snapshot.phase)) {
      const outcome = await runClosingFlow(ctx, { mainRoot, paths, sliceId });
      return attachWarnings(
        outcome.kind === 'deleted' ? { deleted: true } : outcome.record,
        ctx,
      );
    }

    if (snapshot.phase === 'discarding') {
      return attachWarnings(
        await runDiscardFlow(ctx, { mainRoot, paths, sliceId }),
        ctx,
      );
    }

    throw new SliceError(
      `Slice "${sliceId}" is in phase "${snapshot.phase}"; recover handles starting, awaiting_session_move, rolling_back, active post-merge, closing, discarding, aborted, and closed_pending_teardown slices only`,
      {
        code: 'SLICE_PHASE_UNSUPPORTED',
        details: { sliceId, phase: snapshot.phase },
      },
    );
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice recovery failed: ${detail}`, {
      code: 'SLICE_RECOVERY_FAILED',
      details: { error: detail },
    });
  }
}

export function listStatus(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('listStatus options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.mainRoot !== 'string' ||
      options.mainRoot.trim().length === 0 ||
      options.mainRoot.includes('\0')
    ) {
      throw new SliceError('listStatus requires a repository root path', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      options.sliceId !== undefined &&
      options.sliceId !== null &&
      (typeof options.sliceId !== 'string' ||
        options.sliceId.trim().length === 0 ||
        options.sliceId.includes('\0'))
    ) {
      throw new SliceError('listStatus sliceId must be a non-empty string', {
        code: 'LIFECYCLE_INVALID_ARGS',
        details: { sliceId: options.sliceId },
      });
    }
    const ctx = buildContext(options);
    const resolvedMainRaw = ctx.git.resolveMainRoot(path.resolve(options.mainRoot));
    if (typeof resolvedMainRaw !== 'string' || resolvedMainRaw.trim().length === 0) {
      throw new SliceError('Git returned an invalid main worktree path', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    const mainRoot = path.resolve(resolvedMainRaw);
    const commonDir = ctx.git.getGitCommonDir(mainRoot);
    const paths = ctx.state.resolveStatePaths(mainRoot, { commonDir });

    const buildRow = (record) => {
      const id = record.sliceId;
      const sandboxRecord = ctx.state.readSandbox(paths, id, null);
      const pendingMove = isPlainObject(record.pendingMove)
        ? { ...record.pendingMove }
        : null;
      return {
        sliceId: id,
        phase: record.phase ?? null,
        pendingMove,
        worktreePath: recordWorktreePath(record, mainRoot, id),
        branch: record.branch ?? null,
        integrationBaseSha: record.integrationBaseSha ?? null,
        sliceBaseSha: record.sliceBaseSha ?? null,
        sandbox: isPlainObject(sandboxRecord)
          ? {
              ip: sandboxRecord.ip ?? null,
              portMap: isPlainObject(sandboxRecord.portMap)
                ? { ...sandboxRecord.portMap }
                : {},
              stackStatus: sandboxRecord.stackStatus ?? null,
            }
          : null,
      };
    };

    if (options.sliceId !== undefined && options.sliceId !== null) {
      const sliceId = ctx.config.canonicalSliceId(options.sliceId);
      if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
        throw new SliceError(`Invalid slice id "${String(options.sliceId)}"`, {
          code: 'INVALID_SLICE_ID',
          details: { sliceId: options.sliceId },
        });
      }
      const record = ctx.state.readSlice(paths, sliceId, null);
      if (!isPlainObject(record)) {
        throw new SliceError(`Slice "${sliceId}" does not exist`, {
          code: 'SLICE_NOT_FOUND',
          details: { sliceId },
        });
      }
      return [buildRow(record)];
    }

    const records = ctx.state.listSlices(paths);
    const rows = [];
    for (const record of records) {
      if (
        !isPlainObject(record) ||
        typeof record.sliceId !== 'string' ||
        !SLICE_ID_PATTERN.test(record.sliceId)
      ) {
        continue;
      }
      rows.push(buildRow(record));
    }
    rows.sort((left, right) => left.sliceId.localeCompare(right.sliceId));
    return rows;
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Slice status failed: ${detail}`, {
      code: 'SLICE_STATUS_FAILED',
      details: { error: detail },
    });
  }
}

const createPinnedDirectorySession = (base, directory) => ({
  capabilities: { getDirectory: true, move: sessionSupports(base, 'move') },
  async getDirectory() {
    return directory;
  },
  async move(sessionId, targetDirectory) {
    if (sessionSupports(base, 'move')) {
      return await base.move(sessionId, targetDirectory);
    }
    throw new Error('session.move capability is unavailable in the boundary handler');
  },
});

const createBoundarySession = (base, directory) => ({
  capabilities: { getDirectory: true, move: sessionSupports(base, 'move') },
  async getDirectory(sessionId) {
    if (sessionSupports(base, 'getDirectory')) {
      return await base.getDirectory(sessionId);
    }
    return directory;
  },
  async move(sessionId, targetDirectory) {
    if (sessionSupports(base, 'move')) {
      return await base.move(sessionId, targetDirectory);
    }
    throw new Error('session.move capability is unavailable in the boundary handler');
  },
});

export async function handleSessionBoundary(options = {}) {
  try {
    if (!isPlainObject(options)) {
      throw new SliceError('handleSessionBoundary options must be an object', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.mainRoot !== 'string' ||
      options.mainRoot.trim().length === 0 ||
      options.mainRoot.includes('\0')
    ) {
      throw new SliceError('handleSessionBoundary requires a repository root path', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    if (
      typeof options.sessionId !== 'string' ||
      options.sessionId.trim().length === 0 ||
      options.sessionId.includes('\0')
    ) {
      throw new SliceError('handleSessionBoundary requires a session id', {
        code: 'LIFECYCLE_INVALID_ARGS',
      });
    }
    const ctx = buildContext(options);
    const resolvedMainRaw = await Promise.resolve(
      ctx.git.resolveMainRoot(path.resolve(options.mainRoot)),
    );
    if (typeof resolvedMainRaw !== 'string' || resolvedMainRaw.trim().length === 0) {
      throw new SliceError('Git returned an invalid main worktree path', {
        code: 'GIT_INVALID_OUTPUT',
      });
    }
    const mainRoot = path.resolve(resolvedMainRaw);
    const commonDir = await Promise.resolve(ctx.git.getGitCommonDir(mainRoot));
    const paths = ctx.state.resolveStatePaths(mainRoot, { commonDir });
    const directory = options.directory;
    const sessionId = options.sessionId;
    const flowCtx = { ...ctx, session: createBoundarySession(ctx.session, directory) };

    const records = ctx.state.listSlices(paths);
    const bound = records.filter(
      (record) =>
        isPlainObject(record) &&
        (record.sessionId === sessionId ||
          (isPlainObject(record.pendingMove) && record.pendingMove.sessionId === sessionId)),
    );
    if (bound.length === 0) return {};
    if (bound.length > 1) {
      return {
        blocked: `Session "${sessionId}" is bound to multiple slices (${bound
          .map((record) => record.sliceId)
          .join(', ')}); resolve the slice bindings before continuing`,
      };
    }
    const record = bound[0];
    const sliceId = record.sliceId;
    if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
      throw new SliceError(`Invalid slice id "${String(sliceId)}" in state`, {
        code: 'INVALID_SLICE_ID',
        details: { sliceId },
      });
    }

    if (
      (record.phase === 'active' || record.phase === 'aborted') &&
      isPlainObject(record.pendingMove) &&
      record.pendingMove.reason === 'resume'
    ) {
      const pending = record.pendingMove;
      const expectedWorktree = recordWorktreePath(record, mainRoot, sliceId);
      const targetSessionId = isBoundSessionId(pending.sessionId)
        ? pending.sessionId
        : sessionId;
      const targetDirectory =
        typeof pending.targetDirectory === 'string'
          ? path.resolve(mainRoot, pending.targetDirectory)
          : expectedWorktree;
      if (targetSessionId !== sessionId) {
        return {
          blocked: `Slice "${sliceId}" has a pending resume for session "${targetSessionId}"; session "${sessionId}" cannot continue until the pending resume is confirmed or cleared. Run slice recover --slice ${sliceId}.`,
        };
      }
      if (
        !sameDirectory(directory, targetDirectory) ||
        !sameDirectory(directory, expectedWorktree)
      ) {
        return {
          blocked: `Session "${sessionId}" is at "${String(directory)}" but slice "${sliceId}" needs the worktree "${expectedWorktree}" to complete its pending resume; the phase "${record.phase}" and pending move were kept. Run slice resume --slice ${sliceId} or slice recover --slice ${sliceId}.`,
        };
      }
      try {
        await invokeWithLock(flowCtx, paths, sliceId, async () => {
          const current = flowCtx.state.readSlice(paths, sliceId, null);
          if (
            !current ||
            (current.phase !== 'active' && current.phase !== 'aborted') ||
            !isPlainObject(current.pendingMove) ||
            current.pendingMove.reason !== 'resume'
          ) {
            return null;
          }
          return updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
            ...withResumeCheckpoint(rec, {
              step: 'session_confirmed',
              sessionConfirmed: true,
              sessionId: targetSessionId,
            }),
            phase: 'active',
            sessionId: targetSessionId,
            pendingMove: null,
          }));
        });
        return {};
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          blocked: `Slice "${sliceId}" did not clear its pending resume: ${detail}. Run slice recover --slice ${sliceId}.`,
        };
      }
    }

    if (record.phase === 'rolling_back') {
      if (sameDirectory(directory, mainRoot)) {
        try {
          const pinned = { ...ctx, session: createPinnedDirectorySession(ctx.session, directory) };
          await rollbackStartTransaction(pinned, { mainRoot, paths, sliceId });
          return {};
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return {
            blocked: `Slice "${sliceId}" rollback did not finish: ${detail}. Run slice recover --slice ${sliceId}.`,
          };
        }
      }
      const boundId = resolveReturnSessionId(record) ?? sessionId;
      let moveError = null;
      try {
        if (boundId && sessionSupports(ctx.session, 'move')) {
          await Promise.resolve(ctx.session.move(boundId, mainRoot));
        } else {
          moveError = 'session.move is unavailable';
        }
      } catch (err) {
        moveError = err instanceof Error ? err.message : String(err);
      }
      return {
        blocked: `Slice "${sliceId}" is rolling back and session "${boundId ?? sessionId}" is at "${String(directory)}" instead of main checkout "${mainRoot}"; the worktree is kept until the session is confirmed in main${moveError ? ` (move failed: ${moveError})` : ''}. Run slice recover --slice ${sliceId}.`,
      };
    }

    if (record.phase === 'discarding') {
      if (sameDirectory(directory, mainRoot)) {
        try {
          const pinned = { ...ctx, session: createPinnedDirectorySession(ctx.session, directory) };
          await runDiscardFlow(pinned, { mainRoot, paths, sliceId });
          return {};
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return {
            blocked: `Slice "${sliceId}" discard cleanup did not finish: ${detail}. Run slice recover --slice ${sliceId}.`,
          };
        }
      }
      const boundId = resolveReturnSessionId(record) ?? sessionId;
      let moveError = null;
      try {
        if (boundId && sessionSupports(ctx.session, 'move')) {
          await Promise.resolve(ctx.session.move(boundId, mainRoot));
        } else {
          moveError = 'session.move is unavailable';
        }
      } catch (err) {
        moveError = err instanceof Error ? err.message : String(err);
      }
      return {
        blocked: `Slice "${sliceId}" is being discarded and session "${boundId ?? sessionId}" is at "${String(directory)}" instead of main checkout "${mainRoot}"; the worktree is kept until the session is confirmed in main${moveError ? ` (move failed: ${moveError})` : ''}. Run slice recover --slice ${sliceId}.`,
      };
    }

    if (record.phase === 'aborted') {
      if (sameDirectory(directory, mainRoot)) return {};
      const boundId = resolveReturnSessionId(record) ?? sessionId;
      let moveError = null;
      try {
        if (boundId && sessionSupports(ctx.session, 'move')) {
          await Promise.resolve(ctx.session.move(boundId, mainRoot));
        } else {
          moveError = 'session.move is unavailable';
        }
      } catch (err) {
        moveError = err instanceof Error ? err.message : String(err);
      }
      return {
        blocked: `Aborted slice "${sliceId}" requires session "${boundId ?? sessionId}" to return to main checkout "${mainRoot}" before continuing; session is at "${String(directory)}"${moveError ? ` (move failed: ${moveError})` : ''}. Run slice abort or slice recover --slice ${sliceId}.`,
      };
    }

    if (record.phase === 'awaiting_session_move') {
      const expectedWorktree = recordWorktreePath(record, mainRoot, sliceId);
      if (sameDirectory(directory, expectedWorktree)) {
        await invokeWithLock(flowCtx, paths, sliceId, async () => {
          const current = flowCtx.state.readSlice(paths, sliceId, null);
          if (!current || current.phase !== 'awaiting_session_move') return null;
          return updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
            ...rec,
            phase: 'active',
            pendingMove: null,
          }));
        });
        return {};
      }
      try {
        await rollbackStartTransaction(flowCtx, { mainRoot, paths, sliceId });
        return {};
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          blocked: `Slice "${sliceId}" could not be confirmed in the worktree after start and automatic rollback did not finish: ${detail}`,
        };
      }
    }

    if (record.phase === 'closing_return_session') {
      if (sameDirectory(directory, mainRoot)) {
        try {
          await invokeWithLock(flowCtx, paths, sliceId, async () => {
            const current = flowCtx.state.readSlice(paths, sliceId, null);
            if (!current) return { deleted: true };
            if (current.phase !== 'closing_return_session') return { changed: true };
            await verifyClosingConsistency(flowCtx, { mainRoot, record: current });
            const returnId = resolveReturnSessionId(current);
            if (!returnId) {
              throw new SliceError(
                `Slice "${sliceId}" is in phase closing_return_session without a bound session`,
                {
                  code: 'SLICE_STATE_INVALID',
                  details: { sliceId },
                },
              );
            }
            if (isPlainObject(current.pendingMove)) {
              const pending = current.pendingMove;
              if (
                pending.reason !== 'close' ||
                !sameDirectory(pending.targetDirectory, mainRoot)
              ) {
                throw new SliceError(
                  `Slice "${sliceId}" has an inconsistent pending close move`,
                  {
                    code: 'SLICE_STATE_INVALID',
                    details: { sliceId, pendingMove: pending },
                  },
                );
              }
            }
            const mode = closeModeForRecord(current);
            if (mode === 'volumes') {
              await updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
                ...withCloseCheckpoint(rec, {
                  sessionConfirmed: true,
                  step: 'remove_worktree',
                  cleanupComplete: true,
                }),
                phase: 'closing_remove_worktree',
                pendingMove: null,
                sessionId: null,
              }));
              return await finalizeCloseRemovalLocked(flowCtx, {
                mainRoot,
                paths,
                sliceId,
              });
            }
            await updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
              ...withCloseCheckpoint(rec, {
                sessionConfirmed: true,
                step: 'closed_pending_teardown',
                cleanupComplete: true,
              }),
              phase: 'closed_pending_teardown',
              pendingMove: null,
              sessionId: null,
            }));
            return { record: true };
          });
          return {};
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          return {
            blocked: `Failed to finalize close for slice "${sliceId}" after session returned to main: ${detail}`,
          };
        }
      }

      let moveError = null;
      try {
        await invokeWithLock(flowCtx, paths, sliceId, async () => {
          const current = flowCtx.state.readSlice(paths, sliceId, null);
          if (!current || current.phase !== 'closing_return_session') return current;
          const returnId = resolveReturnSessionId(current) ?? sessionId;
          if (!returnId) return current;
          const pending = current.pendingMove;
          if (
            !isPlainObject(pending) ||
            pending.sessionId !== returnId ||
            !sameDirectory(pending.targetDirectory, mainRoot) ||
            pending.reason !== 'close'
          ) {
            return updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
              ...withCloseCheckpoint(rec, { step: 'return_session' }),
              pendingMove: {
                sessionId: returnId,
                targetDirectory: mainRoot,
                reason: 'close',
              },
            }));
          }
          return current;
        });
        const current = await invokeWithLock(flowCtx, paths, sliceId, async () =>
          flowCtx.state.readSlice(paths, sliceId, null),
        );
        if (!current) return {};
        const returnId =
          isPlainObject(current.pendingMove) && isBoundSessionId(current.pendingMove.sessionId)
            ? current.pendingMove.sessionId
            : sessionId;
        try {
          await flowCtx.session.move(returnId, mainRoot);
        } catch (err) {
          moveError = err instanceof Error ? err.message : String(err);
        }
      } catch (err) {
        moveError = err instanceof Error ? err.message : String(err);
      }
      return {
        blocked: `Session "${sessionId}" is at "${String(directory)}" instead of main checkout "${mainRoot}"; slice "${sliceId}" close cannot finalize until the session returns to main${moveError ? ` (move failed: ${moveError})` : ''}.`,
      };
    }

    if (record.phase === 'closing_merged' || record.phase === 'closing_cleanup') {
      try {
        const outcome = await runClosingFlow(flowCtx, { mainRoot, paths, sliceId });
        if (outcome.kind === 'session_pending') {
          return {
            blocked: `Slice "${sliceId}" close is waiting for session "${outcome.sessionId ?? sessionId}" to return to main checkout "${mainRoot}": ${outcome.reason ?? 'session move not confirmed'}`,
          };
        }
        return {};
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          blocked: `Slice "${sliceId}" closing reconciliation failed: ${detail}`,
        };
      }
    }

    if (record.phase === 'active') {
      const expectedWorktree = recordWorktreePath(record, mainRoot, sliceId);
      if (isPlainObject(record.pendingMove)) {
        const pending = record.pendingMove;
        if (pending.reason === 'resume') {
          const targetSessionId = isBoundSessionId(pending.sessionId)
            ? pending.sessionId
            : sessionId;
          const targetDirectory =
            typeof pending.targetDirectory === 'string'
              ? path.resolve(pending.targetDirectory)
              : expectedWorktree;
          if (targetSessionId !== sessionId) {
            return {
              blocked: `Slice "${sliceId}" has a pending resume for session "${targetSessionId}"; session "${sessionId}" cannot continue until the pending resume is confirmed or cleared. Run slice recover --slice ${sliceId}.`,
            };
          }
          if (
            !sameDirectory(directory, targetDirectory) ||
            !sameDirectory(directory, expectedWorktree)
          ) {
            return {
              blocked: `Session "${sessionId}" is at "${String(directory)}" but slice "${sliceId}" needs the worktree "${expectedWorktree}" to complete its pending resume; the previous phase and pending move were kept. Run slice resume --slice ${sliceId} or slice recover --slice ${sliceId}.`,
            };
          }
          try {
            await invokeWithLock(flowCtx, paths, sliceId, async () => {
              const current = flowCtx.state.readSlice(paths, sliceId, null);
              if (
                !current ||
                current.phase !== 'active' ||
                !isPlainObject(current.pendingMove) ||
                current.pendingMove.reason !== 'resume'
              ) {
                return null;
              }
              return updateSliceUnderLock(flowCtx, paths, sliceId, (rec) => ({
                ...withResumeCheckpoint(rec, {
                  step: 'session_confirmed',
                  sessionConfirmed: true,
                  sessionId: targetSessionId,
                }),
                phase: 'active',
                sessionId: targetSessionId,
                pendingMove: null,
              }));
            });
            return {};
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            return {
              blocked: `Slice "${sliceId}" did not clear its pending resume: ${detail}. Run slice recover --slice ${sliceId}.`,
            };
          }
        }
        return {};
      }
      if (record.sessionId === sessionId && !sameDirectory(directory, expectedWorktree)) {
        return {
          blocked: `Session "${sessionId}" is at "${String(directory)}" but active slice "${sliceId}" expects worktree "${expectedWorktree}". Run slice resume to return the session to the worktree or slice abort to stop the slice.`,
        };
      }
      return {};
    }

    return {};
  } catch (err) {
    if (err instanceof SliceError) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new SliceError(`Session boundary handling failed: ${detail}`, {
      code: 'SLICE_BOUNDARY_FAILED',
      details: { error: detail },
    });
  }
}
