import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { repoHash } from '../../scripts/slice/config.mjs';
import {
  getBranchTip,
  getDirty,
  getGitCommonDir,
  getHead,
  getInfoExcludePath,
  removeLocalExclude as realRemoveLocalExclude,
  removeWorktree as realRemoveWorktree,
} from '../../scripts/slice/git.mjs';
import {
  stopSandbox as realStopSandbox,
  waitForHealth as realWaitForHealth,
} from '../../scripts/slice/sandbox.mjs';
import * as stateModule from '../../scripts/slice/state.mjs';
import {
  readAllocations,
  readSandbox,
  readSlice,
  resolveStatePaths,
  writeSandbox,
  writeSlice,
} from '../../scripts/slice/state.mjs';
import {
  startSlice,
  closeSlice,
  teardownSlice,
  reconcileClosing,
  recoverSlice,
  handleSessionBoundary,
  abortSlice,
} from '../../scripts/slice/lifecycle.mjs';
import { setupDerivedSliceFixture } from './derived-lifecycle-harness.mjs';

const FIXED_MS = Date.parse('2026-12-20T10:00:00.000Z');
const DEFAULT_COMPOSE =
  'services:\n  postgres:\n    image: postgres:16\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_5432:?port}:5432"\n';
const PG_TEMPLATE = 'postgresql://u:${PG_PASS}@{ip}:5432/db';
const STANDARD_COMPOSE = [
  'services:',
  '  postgres:',
  '    image: postgres:16',
  '    container_name: my-postgres',
  '    ports:',
  '      - "8234:5432"',
  '',
].join('\n');
const DERIVED_BASENAME = '.sowa-compose.generated.yml';
const SLICE_ID = 'demo-slice';

const deferredWorktreeWarning = (sliceId, deferredDirectory) =>
  `Worktree contents and branch "feat/${sliceId}" for slice "${sliceId}" were removed, but empty directory "${deferredDirectory}" could not be deleted (a process likely still uses it as its working directory). Stop processes such as MCP servers, terminals, language servers, or watchers using it, then delete the empty directory manually before reusing slice "${sliceId}".`;

const runGit = (cwd, args, { allowFailure = false } = {}) => {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${result.stderr}`);
  }
  return result;
};

const branchExists = (repo, branch) =>
  runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    allowFailure: true,
  }).status === 0;

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const initRepo = (t) => {
  const dir = makeTempDir(t, 'sowa-close-repo-');
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'SOWA Test']);
  runGit(dir, ['config', 'user.email', 'sowa-test@example.com']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
};

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const commitAll = (repo, message) => {
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', message]);
};

const makeConfig = ({
  sandbox = false,
  copy = [],
  composeFile = 'docker-compose.yml',
  healthService = 'postgres',
  env = { PG_URL: PG_TEMPLATE },
  onVerifiedClosed = 'volumes',
  onFailed = 'containers',
} = {}) => ({
  worktree: { enabled: true, copy },
  sandbox: {
    enabled: sandbox,
    runtime: 'wsl-podman',
    wsl_distro: null,
    compose_file: composeFile,
    health_service: healthService,
    health_timeout: 5,
    env,
    teardown: { on_verified_closed: onVerifiedClosed, on_failed: onFailed },
  },
});

const writeConfig = (repo, config) => {
  writeFile(repo, '.sowa/config.json', `${JSON.stringify(config, null, 2)}\n`);
};

const setupRepo = (
  t,
  {
    config = makeConfig(),
    gitignore = '.worktrees/\n',
    files = {},
  } = {},
) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', gitignore);
  writeConfig(repo, config);
  writeFile(repo, 'README.md', 'base\n');
  for (const [relPath, content] of Object.entries(files)) {
    writeFile(repo, relPath, content);
  }
  commitAll(repo, 'init');
  return repo;
};

const setupSandboxRepo = (t, { configOverrides = {}, files = {} } = {}) => {
  const config = makeConfig({
    sandbox: true,
    healthService: 'postgres',
    env: { PG_URL: PG_TEMPLATE },
    ...configOverrides,
  });
  const repo = setupRepo(t, {
    config,
    files: {
      'docker-compose.yml': DEFAULT_COMPOSE,
      ...files,
    },
  });
  return { repo, config };
};

const writeDocs = (repo, { specContent = '# Spec\n', planContent = '# Plan\n' } = {}) => {
  const specPath = 'docs/superpowers/specs/demo-design.md';
  const planPath = 'docs/superpowers/plans/demo-slice.md';
  writeFile(repo, specPath, specContent);
  writeFile(repo, planPath, planContent);
  return {
    specPath,
    planPath,
    specBytes: Buffer.from(specContent),
    planBytes: Buffer.from(planContent),
  };
};

const statePathsFor = (repo) =>
  resolveStatePaths(repo, { commonDir: getGitCommonDir(repo) });

const readExcludeText = (repo) => {
  try {
    return fs.readFileSync(getInfoExcludePath(repo), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return '';
    throw err;
  }
};

const assertSliceError = async (promise, pattern, code) => {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}: ${err?.message}`);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (typeof pattern === 'function') {
      assert.equal(pattern(err), true);
    } else if (pattern) {
      assert.match(err.message, pattern);
    }
    return true;
  });
};

const forbiddenDep = (name) => () => {
  throw new Error(`unexpected dependency call: ${name}`);
};

const createFakeSession = ({ initialDirectory, onMove, onGetDirectory } = {}) => {
  const session = {
    state: { directory: initialDirectory },
    calls: [],
    async getDirectory(sessionId) {
      session.calls.push({ op: 'getDirectory', sessionId });
      if (typeof session.onGetDirectory === 'function') {
        return session.onGetDirectory(sessionId, session.state);
      }
      return session.state.directory;
    },
    async move(sessionId, directory) {
      session.calls.push({ op: 'move', sessionId, directory });
      if (typeof session.onMove === 'function') {
        return session.onMove(sessionId, directory, session.state);
      }
      session.state.directory = directory;
    },
  };
  if (typeof onMove === 'function') session.onMove = onMove;
  if (typeof onGetDirectory === 'function') session.onGetDirectory = onGetDirectory;
  return session;
};

const createFakePortproxy = ({ onSync, onClear, onHelper } = {}) => {
  const api = {
    calls: [],
    isHelperInstalled: (args) => {
      api.calls.push({ name: 'isHelperInstalled', args });
      if (onHelper) return onHelper(args);
      return { installed: true, versionMatches: true };
    },
    helperInstallHint: () => 'Run "node scripts/slice.mjs portproxy install" from an elevated terminal.',
    syncPortproxy: async (args) => {
      api.calls.push({ name: 'syncPortproxy', args });
      if (onSync) return onSync(args);
      return { ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules };
    },
    clearPortproxyRules: async (args) => {
      api.calls.push({ name: 'clearPortproxyRules', args });
      if (onClear) return onClear(args);
      return { ownerKey: 'owner', requestId: 2, ok: true, appliedRules: [] };
    },
  };
  return api;
};

const createFakeSandboxRuntime = ({ calls, onStart, onWait, onStop }) => ({
  probeSandboxStack: (args) => {
    calls.push({ name: 'probeSandboxStack', args });
    return { running: true, expectedServices: ['postgres'], runningServices: ['postgres'] };
  },
  startSandbox: (args) => {
    calls.push({ name: 'startSandbox', args });
    if (onStart) return onStart(args);
    return { ...args.sandboxRecord, stackStatus: 'running' };
  },
  waitForHealth: (args) => {
    calls.push({ name: 'waitForHealth', args });
    if (onWait) return onWait(args);
    return args.sandboxRecord;
  },
  stopSandbox: (args) => {
    calls.push({ name: 'stopSandbox', args });
    if (onStop) return onStop(args);
    return {
      ...args.sandboxRecord,
      stackStatus: args.mode === 'volumes' ? 'destroyed' : 'stopped',
    };
  },
});

const addWorktreeCommit = (repo, sliceId, relPath = 'work.txt', content = 'work\n') => {
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  writeFile(worktreePath, relPath, content);
  runGit(worktreePath, ['add', '--', relPath]);
  runGit(worktreePath, ['commit', '-m', `task ${relPath}`]);
  return getBranchTip(worktreePath, `feat/${sliceId}`);
};

const setupActiveSlice = async (
  t,
  {
    sandbox = false,
    onVerifiedClosed = 'volumes',
    withSession = false,
    extraCommit = true,
    session,
    composeText = DEFAULT_COMPOSE,
    configOverrides = {},
  } = {},
) => {
  const config = makeConfig({
    sandbox,
    healthService: sandbox ? 'postgres' : null,
    env: sandbox ? { PG_URL: PG_TEMPLATE } : {},
    onVerifiedClosed,
    ...configOverrides,
  });
  const repo = sandbox
    ? setupRepo(t, {
        config,
        files: { 'docker-compose.yml': composeText },
      })
    : setupRepo(t, { config });
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-close-home-');
  const statePaths = statePathsFor(repo);
  const sandboxCalls = [];
  const sandboxApi = createFakeSandboxRuntime({ calls: sandboxCalls });
  const portproxy = createFakePortproxy();
  const env = sandbox ? { PG_PASS: 'secret-value' } : {};
  const writeSnapshots = [];
  const deps = {
    env,
    stateHome,
    now: () => FIXED_MS,
    sandboxDeps: { probeIp: () => true, probePort: () => true, now: () => FIXED_MS },
    sandbox: sandboxApi,
    portproxy,
    state: {
      writeSlice: (paths, id, record) => {
        writeSnapshots.push(structuredClone(record));
        return stateModule.writeSlice(paths, id, record);
      },
    },
  };
  const integrationBaseSha = getHead(repo);
  const startOptions = {
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env,
    stateHome,
    deps,
  };
  if (withSession) {
    startOptions.sessionId = 'session-1';
    startOptions.session =
      session ??
      createFakeSession({
        initialDirectory: path.resolve(repo),
        onMove: (sessionId, directory, state) => {
          state.directory = directory;
        },
      });
  }
  const record = await startSlice(startOptions);
  const worktreePath = path.join(repo, '.worktrees', SLICE_ID);
  let sliceTip = record.sliceBaseSha;
  if (extraCommit) {
    sliceTip = addWorktreeCommit(repo, SLICE_ID);
  }
  const freshRecord = readSlice(statePaths, SLICE_ID);
  return {
    repo,
    docs,
    stateHome,
    statePaths,
    sandboxCalls,
    sandboxApi,
    portproxy,
    env,
    deps,
    writeSnapshots,
    worktreePath,
    sliceTip,
    integrationBaseSha,
    record: freshRecord,
    session: startOptions.session ?? null,
    sessionId: startOptions.sessionId ?? null,
  };
};

test('closeSlice rejects dirty worktree, dirty main, moved main HEAD, changed branch, missing commits, and unhealthy sandbox without mutation', async (t) => {
  const worktreeDirty = await setupActiveSlice(t);
  writeFile(worktreeDirty.worktreePath, 'uncommitted.txt', 'dirty\n');
  await assertSliceError(
    closeSlice({
      mainRoot: worktreeDirty.repo,
      sliceId: SLICE_ID,
      env: worktreeDirty.env,
      stateHome: worktreeDirty.stateHome,
      deps: worktreeDirty.deps,
    }),
    /worktree.*not clean|dirty/i,
    'WORKTREE_DIRTY',
  );
  assert.equal(readSlice(worktreeDirty.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(worktreeDirty.repo), worktreeDirty.integrationBaseSha);
  assert.equal(fs.existsSync(worktreeDirty.worktreePath), true);
  assert.equal(branchExists(worktreeDirty.repo, `feat/${SLICE_ID}`), true);

  const mainDirty = await setupActiveSlice(t);
  writeFile(mainDirty.repo, 'untracked-in-main.txt', 'dirty\n');
  await assertSliceError(
    closeSlice({
      mainRoot: mainDirty.repo,
      sliceId: SLICE_ID,
      env: mainDirty.env,
      stateHome: mainDirty.stateHome,
      deps: mainDirty.deps,
    }),
    /main.*not clean|dirty/i,
    'MAIN_WORKTREE_DIRTY',
  );
  assert.equal(readSlice(mainDirty.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(mainDirty.repo), mainDirty.integrationBaseSha);
  assert.equal(fs.existsSync(mainDirty.worktreePath), true);

  const movedMain = await setupActiveSlice(t);
  writeFile(movedMain.repo, 'main-extra.txt', 'moved\n');
  commitAll(movedMain.repo, 'move main');
  await assertSliceError(
    closeSlice({
      mainRoot: movedMain.repo,
      sliceId: SLICE_ID,
      env: movedMain.env,
      stateHome: movedMain.stateHome,
      deps: movedMain.deps,
    }),
    /main checkout|diverged|does not match/i,
  );
  assert.equal(readSlice(movedMain.statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(movedMain.worktreePath), true);
  assert.equal(branchExists(movedMain.repo, `feat/${SLICE_ID}`), true);

  const changedBranch = await setupActiveSlice(t);
  runGit(changedBranch.repo, ['checkout', '-b', 'other-branch']);
  await assertSliceError(
    closeSlice({
      mainRoot: changedBranch.repo,
      sliceId: SLICE_ID,
      env: changedBranch.env,
      stateHome: changedBranch.stateHome,
      deps: changedBranch.deps,
    }),
    /branch|main checkout/i,
  );
  assert.equal(readSlice(changedBranch.statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(changedBranch.worktreePath), true);

  const noCommit = await setupActiveSlice(t, { extraCommit: false });
  await assertSliceError(
    closeSlice({
      mainRoot: noCommit.repo,
      sliceId: SLICE_ID,
      env: noCommit.env,
      stateHome: noCommit.stateHome,
      deps: noCommit.deps,
    }),
    /no commits beyond|docs commit/i,
  );
  assert.equal(readSlice(noCommit.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(noCommit.repo), noCommit.integrationBaseSha);
  assert.equal(fs.existsSync(noCommit.worktreePath), true);

  const unhealthy = await setupActiveSlice(t, { sandbox: true });
  const sandboxRecord = readSandbox(unhealthy.statePaths, SLICE_ID);
  writeSandbox(unhealthy.statePaths, SLICE_ID, {
    ...sandboxRecord,
    stackStatus: 'stopped',
  });
  await assertSliceError(
    closeSlice({
      mainRoot: unhealthy.repo,
      sliceId: SLICE_ID,
      env: unhealthy.env,
      stateHome: unhealthy.stateHome,
      deps: unhealthy.deps,
    }),
    /sandbox.*unhealthy|health/i,
    'SANDBOX_UNHEALTHY',
  );
  assert.equal(readSlice(unhealthy.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(unhealthy.repo), unhealthy.integrationBaseSha);
  assert.equal(unhealthy.sandboxCalls.some((call) => call.name === 'stopSandbox'), false);

  const healthFailure = await setupActiveSlice(t, { sandbox: true });
  healthFailure.sandboxApi.waitForHealth = (args) => {
    healthFailure.sandboxCalls.push({ name: 'waitForHealth', args });
    throw new Error('service is unhealthy');
  };
  await assertSliceError(
    closeSlice({
      mainRoot: healthFailure.repo,
      sliceId: SLICE_ID,
      env: healthFailure.env,
      stateHome: healthFailure.stateHome,
      deps: healthFailure.deps,
    }),
    /sandbox.*unhealthy|health/i,
    'SANDBOX_UNHEALTHY',
  );
  assert.equal(readSlice(healthFailure.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(healthFailure.repo), healthFailure.integrationBaseSha);
});

test('closeSlice merges fast-forward, records phases and checkpoints, tears down volumes after session confirmation, and deletes state', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, sliceTip } = fixture;
  const events = [];
  const trackedSandbox = createFakeSandboxRuntime({
    calls: fixture.sandboxCalls,
    onWait: (args) => args.sandboxRecord,
    onStop: (args) => {
      events.push(`stop:${args.mode}:worktree=${fs.existsSync(worktreePath)}`);
      return {
        ...args.sandboxRecord,
        stackStatus: args.mode === 'volumes' ? 'destroyed' : 'stopped',
      };
    },
  });
  const trackedPortproxy = createFakePortproxy({
    onSync: (args) => {
      events.push('portproxy-sync');
      return { ownerKey: 'owner', requestId: 10, ok: true, appliedRules: args.rules };
    },
    onClear: () => {
      events.push('portproxy-clear');
      return { ownerKey: 'owner', requestId: 11, ok: true, appliedRules: [] };
    },
  });
  const session = fixture.session;
  const sessionCallsBefore = session.calls.length;
  session.onMove = (sessionId, directory, state) => {
    events.push(`session-move:${directory}:worktree=${fs.existsSync(worktreePath)}`);
    state.directory = directory;
  };
  const deps = {
    ...fixture.deps,
    sandbox: { ...fixture.sandboxApi, ...trackedSandbox },
    portproxy: trackedPortproxy,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        events.push(`remove-worktree:${sliceId}:worktree=${fs.existsSync(worktreePath)}`);
        return realRemoveWorktree(mainRoot, sliceId, options);
      },
    },
  };

  const result = await closeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome,
    sessionId: 'session-1',
    session,
    deps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(repo), sliceTip);
  assert.equal(getDirty(repo).length, 0);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);

  const stops = fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(trackedPortproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length, 1);
  const moveCalls = session.calls
    .slice(sessionCallsBefore)
    .filter((call) => call.op === 'move');
  assert.equal(moveCalls.length, 1);
  assert.equal(moveCalls[0].sessionId, 'session-1');
  assert.equal(path.resolve(moveCalls[0].directory), path.resolve(repo));

  const stopIndex = events.findIndex((event) => event.startsWith('stop:volumes:worktree=true'));
  const clearIndex = events.indexOf('portproxy-clear');
  const moveIndex = events.findIndex((event) => event.startsWith(`session-move:${path.resolve(repo)}:worktree=true`));
  const removeIndex = events.findIndex((event) => event.startsWith('remove-worktree:'));
  assert.ok(stopIndex >= 0, `events: ${events.join(', ')}`);
  assert.ok(clearIndex > stopIndex, `events: ${events.join(', ')}`);
  assert.ok(moveIndex > clearIndex, `events: ${events.join(', ')}`);
  assert.ok(removeIndex > moveIndex, `events: ${events.join(', ')}`);

  const phases = fixture.writeSnapshots.map((record) => record.phase);
  for (const phase of [
    'closing_merged',
    'closing_cleanup',
    'closing_return_session',
    'closing_remove_worktree',
  ]) {
    assert.ok(phases.includes(phase), `missing phase ${phase} in ${phases.join(', ')}`);
  }
  const mergedSnapshot = fixture.writeSnapshots.find((record) => record.phase === 'closing_merged');
  assert.equal(mergedSnapshot.mergedSha, sliceTip);
  const cleanupSnapshots = fixture.writeSnapshots.filter(
    (record) => record.phase === 'closing_cleanup',
  );
  assert.ok(
    cleanupSnapshots.some((record) => record.cleanup?.close?.sandboxStopped === true),
  );
  assert.ok(cleanupSnapshots.some((record) => record.cleanup?.close?.portproxyCleared === true));
  assert.ok(cleanupSnapshots.some((record) => record.cleanup?.close?.allocationReleased === true));
});

test('closeSlice without a bound session finalizes volumes cleanup directly and makes no session calls', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: false });
  const result = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: fixture.deps,
  });
  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(fixture.sandboxCalls.length, 0);
  assert.equal(fixture.portproxy.calls.length, 0);
});

test('closeSlice keeps closing_return_session when session move is not reflected and later close finalizes without re-merging', async (t) => {
  const customSession = createFakeSession({
    initialDirectory: '',
    onMove: (sessionId, directory, state) => {
      state.directory = directory;
    },
  });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    withSession: true,
    session: customSession,
  });
  let rejectedCloseMoves = 0;
  customSession.onMove = (sessionId, directory, state) => {
    if (directory === fixture.worktreePath) {
      state.directory = directory;
      return;
    }
    rejectedCloseMoves += 1;
    assert.equal(path.resolve(directory), path.resolve(fixture.repo));
  };
  customSession.state.directory = fixture.worktreePath;

  const first = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: customSession,
    deps: fixture.deps,
  });
  assert.equal(first.phase, 'closing_return_session');
  assert.deepEqual(first.pendingMove, {
    sessionId: 'session-1',
    targetDirectory: path.resolve(fixture.repo),
    reason: 'close',
  });
  assert.equal(rejectedCloseMoves, 1);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'closing_return_session');
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
  assert.equal(
    fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox').length,
    1,
  );

  customSession.state.directory = path.resolve(fixture.repo);
  const second = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: customSession,
    deps: fixture.deps,
  });
  assert.deepEqual(second, { deleted: true });
  assert.equal(rejectedCloseMoves, 1);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(
    fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox').length,
    1,
  );
});

test('closeSlice containers mode stops containers, clears portproxy, returns session to main, and keeps closed_pending_teardown records', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
  });
  const sandboxBefore = readSandbox(fixture.statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;
  const result = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: fixture.session,
    deps: fixture.deps,
  });
  assert.equal(result?.phase, 'closed_pending_teardown');
  assert.equal(result.mergedSha, fixture.sliceTip);
  assert.equal(result.pendingMove, null);
  assert.equal(result.sessionId, null);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  const sandboxAfter = readSandbox(fixture.statePaths, SLICE_ID);
  assert.ok(sandboxAfter);
  assert.equal(sandboxAfter.stackStatus, 'stopped');
  assert.equal(sandboxAfter.ip, sandboxBefore.ip);
  assert.deepEqual(sandboxAfter.portMap, sandboxBefore.portMap);
  assert.ok(readAllocations(fixture.stateHome).allocations[`${repoHash(fixture.repo)}:${SLICE_ID}`]);
  assert.ok(readSlice(fixture.statePaths, SLICE_ID));
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), true);
  const stops = fixture.sandboxCalls.slice(callsBefore).filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'containers');
  assert.equal(fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length, 1);
  const moves = fixture.session.calls.filter(
    (call) => call.op === 'move' && path.resolve(call.directory) === path.resolve(fixture.repo),
  );
  assert.equal(moves.length, 1);
});

test('closeSlice none mode keeps the stack and portproxy active and transitions to closed_pending_teardown', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'none',
    withSession: true,
  });
  const sandboxBefore = readSandbox(fixture.statePaths, SLICE_ID);
  const sandboxCallCount = fixture.sandboxCalls.length;
  const portproxyCallCount = fixture.portproxy.calls.length;
  const result = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: fixture.session,
    deps: fixture.deps,
  });
  assert.equal(result.phase, 'closed_pending_teardown');
  assert.equal(result.pendingMove, null);
  assert.equal(result.sessionId, null);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  const sandboxAfter = readSandbox(fixture.statePaths, SLICE_ID);
  assert.deepEqual(sandboxAfter, sandboxBefore);
  assert.equal(sandboxAfter.stackStatus, 'running');
  assert.ok(readAllocations(fixture.stateHome).allocations[`${repoHash(fixture.repo)}:${SLICE_ID}`]);
  const mutatingCalls = fixture.sandboxCalls
    .slice(sandboxCallCount)
    .filter((call) => ['stopSandbox', 'startSandbox'].includes(call.name));
  assert.equal(mutatingCalls.length, 0);
  assert.equal(fixture.portproxy.calls.length, portproxyCallCount);
});

test('teardownSlice --volumes on closed_pending_teardown removes stack, worktree, branch, and records', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
  });
  const pending = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: fixture.session,
    deps: fixture.deps,
  });
  assert.equal(pending.phase, 'closed_pending_teardown');
  const stopsBefore = fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox').length;
  const result = await teardownSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    volumes: true,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: fixture.deps,
  });
  assert.deepEqual(result, { deleted: true });
  const stops = fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, stopsBefore + 1);
  assert.equal(stops.at(-1).args.mode, 'volumes');
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
});

test('teardownSlice without volumes on closed_pending_teardown and active slices keeps volumes, worktree, branch, and records', async (t) => {
  const pendingFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'none',
    withSession: true,
  });
  const pending = await closeSlice({
    mainRoot: pendingFixture.repo,
    sliceId: SLICE_ID,
    env: pendingFixture.env,
    stateHome: pendingFixture.stateHome,
    sessionId: 'session-1',
    session: pendingFixture.session,
    deps: pendingFixture.deps,
  });
  assert.equal(pending.phase, 'closed_pending_teardown');
  assert.equal(readSandbox(pendingFixture.statePaths, SLICE_ID).stackStatus, 'running');
  const pendingResult = await teardownSlice({
    mainRoot: pendingFixture.repo,
    sliceId: SLICE_ID,
    env: pendingFixture.env,
    stateHome: pendingFixture.stateHome,
    deps: pendingFixture.deps,
  });
  assert.ok(pendingResult && pendingResult.phase === 'closed_pending_teardown');
  assert.equal(readSlice(pendingFixture.statePaths, SLICE_ID).phase, 'closed_pending_teardown');
  const pendingSandbox = readSandbox(pendingFixture.statePaths, SLICE_ID);
  assert.ok(pendingSandbox);
  assert.equal(pendingSandbox.stackStatus, 'stopped');
  assert.ok(
    readAllocations(pendingFixture.stateHome).allocations[
      `${repoHash(pendingFixture.repo)}:${SLICE_ID}`
    ],
  );
  assert.equal(fs.existsSync(pendingFixture.worktreePath), true);
  assert.equal(branchExists(pendingFixture.repo, `feat/${SLICE_ID}`), true);
  assert.equal(fs.existsSync(pendingFixture.statePaths.docsBackupDir(SLICE_ID)), true);
  const pendingStops = pendingFixture.sandboxCalls.filter((call) => call.name === 'stopSandbox');
  assert.equal(pendingStops.length, 1);
  assert.equal(pendingStops[0].args.mode, 'containers');
  assert.equal(
    pendingFixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    1,
  );

  const activeFixture = await setupActiveSlice(t, { sandbox: true });
  const activeResult = await teardownSlice({
    mainRoot: activeFixture.repo,
    sliceId: SLICE_ID,
    env: activeFixture.env,
    stateHome: activeFixture.stateHome,
    deps: activeFixture.deps,
  });
  assert.equal(activeResult.phase, 'active');
  assert.equal(readSandbox(activeFixture.statePaths, SLICE_ID).stackStatus, 'stopped');
  assert.ok(
    readAllocations(activeFixture.stateHome).allocations[
      `${repoHash(activeFixture.repo)}:${SLICE_ID}`
    ],
  );
  assert.equal(fs.existsSync(activeFixture.worktreePath), true);
  assert.equal(branchExists(activeFixture.repo, `feat/${SLICE_ID}`), true);
  const activeStops = activeFixture.sandboxCalls.filter((call) => call.name === 'stopSandbox');
  assert.equal(activeStops.length, 1);
  assert.equal(activeStops[0].args.mode, 'containers');

  const volumeFixture = await setupActiveSlice(t, { sandbox: true });
  const volumeResult = await teardownSlice({
    mainRoot: volumeFixture.repo,
    sliceId: SLICE_ID,
    volumes: true,
    env: volumeFixture.env,
    stateHome: volumeFixture.stateHome,
    deps: volumeFixture.deps,
  });
  assert.equal(volumeResult.phase, 'active');
  assert.equal(readSandbox(volumeFixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(volumeFixture.stateHome).allocations, {});
  assert.equal(fs.existsSync(volumeFixture.worktreePath), true);
  assert.equal(branchExists(volumeFixture.repo, `feat/${SLICE_ID}`), true);
  assert.ok(readSlice(volumeFixture.statePaths, SLICE_ID));
  const volumeStops = volumeFixture.sandboxCalls.filter((call) => call.name === 'stopSandbox');
  assert.equal(volumeStops.length, 1);
  assert.equal(volumeStops[0].args.mode, 'volumes');
});

test('closeSlice detects a completed fast-forward merge for an active record and resumes cleanup without re-merging', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: true });
  runGit(fixture.repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  const deps = {
    ...fixture.deps,
    git: {
      mergeFastForward: forbiddenDep('mergeFastForward'),
    },
  };
  const result = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps,
  });
  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
  assert.equal(
    fixture.sandboxCalls.filter((call) => call.name === 'stopSandbox').length,
    1,
  );
  const mergedSnapshot = fixture.writeSnapshots.find(
    (record) =>
      record.phase === 'closing_merged' &&
      record.cleanup?.close?.detectedCompletedMerge === true,
  );
  assert.ok(mergedSnapshot);
  assert.equal(mergedSnapshot.mergedSha, fixture.sliceTip);
});

test('closeSlice cleanup failure after merge leaves phase and checkpoint persisted and a later reconcile resumes', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: true });
  let stopAttempts = 0;
  const flakySandbox = {
    ...fixture.sandboxApi,
    stopSandbox: (args) => {
      stopAttempts += 1;
      fixture.sandboxCalls.push({ name: 'stopSandbox', args });
      if (stopAttempts === 1) {
        throw new Error('podman compose down failed');
      }
      return {
        ...args.sandboxRecord,
        stackStatus: args.mode === 'volumes' ? 'destroyed' : 'stopped',
      };
    },
  };
  const deps = { ...fixture.deps, sandbox: flakySandbox };

  await assertSliceError(
    closeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps,
    }),
    /stop|sandbox|down|failed/i,
  );

  const failedRecord = readSlice(fixture.statePaths, SLICE_ID);
  assert.ok(failedRecord);
  assert.equal(failedRecord.phase, 'closing_cleanup');
  assert.equal(failedRecord.mergedSha, fixture.sliceTip);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(failedRecord.cleanup?.close?.step, 'stop_sandbox');
  assert.equal(failedRecord.cleanup?.close?.sandboxStopped, undefined);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID).stackStatus, 'running');
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'closing_cleanup');
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), true);

  const result = await reconcileClosing({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps,
  });
  assert.deepEqual(result, { deleted: true });
  assert.equal(stopAttempts, 2);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
});

test('reconcileClosing detects a completed merge from active and fails closed when no merge or main diverged', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: false });
  await assertSliceError(
    reconcileClosing({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: fixture.deps,
    }),
    /no completed|merge/i,
  );
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(fixture.repo), fixture.integrationBaseSha);

  runGit(fixture.repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  const result = await reconcileClosing({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps: fixture.deps,
  });
  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);

  const diverged = await setupActiveSlice(t, { sandbox: false });
  writeFile(diverged.repo, 'extra.txt', 'x\n');
  commitAll(diverged.repo, 'main diverged');
  await assertSliceError(
    reconcileClosing({
      mainRoot: diverged.repo,
      sliceId: SLICE_ID,
      deps: diverged.deps,
    }),
    /diverged|main/i,
  );
  assert.equal(readSlice(diverged.statePaths, SLICE_ID).phase, 'active');
});

test('handleSessionBoundary confirms close return only on the main directory and mismatch re-requests move without deleting the worktree', async (t) => {
  const customSession = createFakeSession({ initialDirectory: '' });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    withSession: true,
    session: customSession,
  });
  customSession.state.directory = fixture.worktreePath;
  customSession.onMove = (sessionId, directory, state) => {
    if (directory === fixture.worktreePath) {
      state.directory = directory;
    }
  };
  const pending = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: customSession,
    deps: fixture.deps,
  });
  assert.equal(pending.phase, 'closing_return_session');
  const movesBefore = customSession.calls.filter((call) => call.op === 'move').length;

  const mismatch = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-1',
    directory: fixture.worktreePath,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...fixture.deps, session: customSession },
  });
  assert.ok(typeof mismatch.blocked === 'string' && mismatch.blocked.length > 0);
  assert.match(mismatch.blocked, /session|main|close/i);
  assert.equal(
    customSession.calls.filter((call) => call.op === 'move').length,
    movesBefore + 1,
  );
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'closing_return_session');
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);

  const confirmed = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-1',
    directory: path.resolve(fixture.repo),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...fixture.deps, session: customSession },
  });
  assert.deepEqual(confirmed, {});
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
});

test('handleSessionBoundary confirms closed_pending_teardown for containers/none only when session directory is main', async (t) => {
  const customSession = createFakeSession({ initialDirectory: '' });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
    session: customSession,
  });
  customSession.state.directory = fixture.worktreePath;
  customSession.onMove = (sessionId, directory, state) => {
    if (directory === fixture.worktreePath) state.directory = directory;
  };
  const pending = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    sessionId: 'session-1',
    session: customSession,
    deps: fixture.deps,
  });
  assert.equal(pending.phase, 'closing_return_session');

  const mismatch = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-1',
    directory: fixture.worktreePath,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...fixture.deps, session: customSession },
  });
  assert.ok(mismatch.blocked);
  assert.equal(fs.existsSync(fixture.worktreePath), true);

  const confirmed = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-1',
    directory: path.resolve(fixture.repo),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...fixture.deps, session: customSession },
  });
  assert.deepEqual(confirmed, {});
  const record = readSlice(fixture.statePaths, SLICE_ID);
  assert.equal(record.phase, 'closed_pending_teardown');
  assert.equal(record.pendingMove, null);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  assert.ok(readSandbox(fixture.statePaths, SLICE_ID));
});

test('handleSessionBoundary confirms awaiting_session_move into active and rolls back mismatch, blocking when rollback cannot confirm main', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: false,
    extraCommit: false,
  });
  const awaitingSession = createFakeSession({ initialDirectory: path.resolve(fixture.repo) });
  awaitingSession.onMove = () => {};
  writeFile(fixture.repo, 'awaiting-spec.md', '# Spec awaiting\n');
  writeFile(fixture.repo, 'awaiting-plan.md', '# Plan awaiting\n');
  const awaiting = await startSlice({
    mainRoot: fixture.repo,
    sliceId: 'awaiting-slice',
    specPath: 'awaiting-spec.md',
    planPath: 'awaiting-plan.md',
    env: {},
    stateHome: fixture.stateHome,
    sessionId: 'session-2',
    session: awaitingSession,
    deps: { env: {}, stateHome: fixture.stateHome, now: () => FIXED_MS },
  });
  assert.equal(awaiting.phase, 'awaiting_session_move');
  const awaitingWorktree = path.join(fixture.repo, '.worktrees', 'awaiting-slice');
  const confirm = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-2',
    directory: awaitingWorktree,
    env: {},
    stateHome: fixture.stateHome,
    deps: { env: {}, stateHome: fixture.stateHome, now: () => FIXED_MS },
  });
  assert.deepEqual(confirm, {});
  const active = readSlice(fixture.statePaths, 'awaiting-slice');
  assert.equal(active.phase, 'active');
  assert.equal(active.pendingMove, null);
  assert.equal(fs.existsSync(awaitingWorktree), true);

  writeFile(fixture.repo, 'mismatch-spec.md', '# Spec mismatch\n');
  writeFile(fixture.repo, 'mismatch-plan.md', '# Plan mismatch\n');
  const rollbackSession = createFakeSession({ initialDirectory: path.resolve(fixture.repo) });
  rollbackSession.onMove = (sessionId, directory, state) => {
    if (directory === path.resolve(fixture.repo)) {
      state.directory = directory;
    }
  };
  const awaitingMismatch = await startSlice({
    mainRoot: fixture.repo,
    sliceId: 'mismatch-slice',
    specPath: 'mismatch-spec.md',
    planPath: 'mismatch-plan.md',
    env: {},
    stateHome: fixture.stateHome,
    sessionId: 'session-3',
    session: rollbackSession,
    deps: { env: {}, stateHome: fixture.stateHome, now: () => FIXED_MS },
  });
  assert.equal(awaitingMismatch.phase, 'awaiting_session_move');
  const mismatchWorktree = path.join(fixture.repo, '.worktrees', 'mismatch-slice');
  rollbackSession.state.directory = path.join(os.tmpdir(), 'session-elsewhere');
  const rolled = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-3',
    directory: path.join(os.tmpdir(), 'session-elsewhere'),
    env: {},
    stateHome: fixture.stateHome,
    deps: {
      env: {},
      stateHome: fixture.stateHome,
      now: () => FIXED_MS,
      session: rollbackSession,
    },
  });
  assert.deepEqual(rolled, {});
  assert.equal(readSlice(fixture.statePaths, 'mismatch-slice'), null);
  assert.equal(fs.existsSync(mismatchWorktree), false);
  assert.equal(branchExists(fixture.repo, 'feat/mismatch-slice'), false);
  assert.equal(fs.existsSync(path.join(fixture.repo, 'mismatch-spec.md')), true);
  assert.equal(fs.existsSync(path.join(fixture.repo, 'mismatch-plan.md')), true);
  fs.unlinkSync(path.join(fixture.repo, 'mismatch-spec.md'));
  fs.unlinkSync(path.join(fixture.repo, 'mismatch-plan.md'));

  const stuckSession = createFakeSession({ initialDirectory: path.resolve(fixture.repo) });
  const stuckWorktree = path.join(fixture.repo, '.worktrees', 'stuck-slice');
  stuckSession.onMove = (sessionId, directory) => {
    if (directory === stuckWorktree) return;
    throw new Error('move rejected');
  };
  writeFile(fixture.repo, 'stuck-spec.md', '# Spec stuck\n');
  writeFile(fixture.repo, 'stuck-plan.md', '# Plan stuck\n');
  const stuckAwaiting = await startSlice({
    mainRoot: fixture.repo,
    sliceId: 'stuck-slice',
    specPath: 'stuck-spec.md',
    planPath: 'stuck-plan.md',
    env: {},
    stateHome: fixture.stateHome,
    sessionId: 'session-4',
    session: stuckSession,
    deps: { env: {}, stateHome: fixture.stateHome, now: () => FIXED_MS },
  });
  assert.equal(stuckAwaiting.phase, 'awaiting_session_move');
  stuckSession.state.directory = stuckWorktree;
  const blocked = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-4',
    directory: path.join(os.tmpdir(), 'stuck-boundary-mismatch'),
    env: {},
    stateHome: fixture.stateHome,
    deps: {
      env: {},
      stateHome: fixture.stateHome,
      now: () => FIXED_MS,
      session: stuckSession,
    },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.equal(readSlice(fixture.statePaths, 'stuck-slice').phase, 'rolling_back');
  assert.equal(fs.existsSync(stuckWorktree), true);
});

test('closeSlice volumes runs compose from the derived path and removes the derived file and unused exclude entry', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const derivedPath = path.join(worktreePath, DERIVED_BASENAME);
  const sliceBefore = readSlice(statePaths, SLICE_ID);
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  assert.equal(sliceBefore.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(sandboxBefore.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(fs.existsSync(derivedPath), true);
  assert.match(readExcludeText(repo), /# >>> sowa derived compose >>>/);
  assert.match(readExcludeText(repo), /\/\.sowa-compose\.generated\.yml/);

  const spawnCalls = [];
  const removeCalls = [];
  const closeDeps = {
    ...deps,
    sandbox: { ...fixture.sandboxApi, stopSandbox: realStopSandbox },
    sandboxDeps: {
      ...deps.sandboxDeps,
      spawn: (command, args) => {
        spawnCalls.push({ command, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    },
    git: {
      removeLocalExclude: (root, derivedRel) => {
        removeCalls.push({
          root,
          derivedRel,
          sandboxRecord: readSandbox(statePaths, SLICE_ID),
          lockExists: fs.existsSync(path.join(statePaths.locksDir, 'local-exclude.lock')),
        });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  const result = await closeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: closeDeps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(spawnCalls.length, 1);
  const args = spawnCalls[0].args;
  const fileIndex = args.indexOf('-f');
  const projectIndex = args.indexOf('-p');
  assert.ok(fileIndex >= 0, `missing -f in ${args.join(' ')}`);
  assert.equal(args[fileIndex + 1], DERIVED_BASENAME);
  assert.ok(projectIndex >= 0, `missing -p in ${args.join(' ')}`);
  assert.equal(args[projectIndex + 1], sandboxBefore.projectName);
  assert.ok(args.includes('down'));
  assert.ok(args.includes('-v'));
  assert.ok(args.includes(`SOWA_HOST_PORT_8234=${sandboxBefore.portMap['8234']}`));
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(fs.existsSync(path.join(repo, DERIVED_BASENAME)), false);
  assert.equal(readExcludeText(repo).includes(DERIVED_BASENAME), false);
  assert.equal(readExcludeText(repo).includes('# >>> sowa derived compose >>>'), false);
  assert.equal(removeCalls.length, 1);
  assert.equal(path.resolve(removeCalls[0].root), path.resolve(repo));
  assert.equal(removeCalls[0].derivedRel, DERIVED_BASENAME);
  assert.equal(removeCalls[0].sandboxRecord, null);
  assert.equal(removeCalls[0].lockExists, true);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
});

test('closeSlice volumes keeps the managed exclude entry while another slice or sandbox record references the derived path', async (t) => {
  for (const otherKind of ['slice', 'sandbox']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: 'volumes',
      composeText: STANDARD_COMPOSE,
    });
    const { repo, statePaths, worktreePath, deps } = fixture;
    const otherRecord = {
      schemaVersion: 1,
      sliceId: 'other-slice',
      derivedComposeFile: `./${DERIVED_BASENAME}`,
    };
    if (otherKind === 'slice') {
      writeSlice(statePaths, 'other-slice', otherRecord);
    } else {
      writeSandbox(statePaths, 'other-slice', otherRecord);
    }
    const removeCalls = [];
    const closeDeps = {
      ...deps,
      git: {
        removeLocalExclude: (root, derivedRel) => {
          removeCalls.push({ root, derivedRel });
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };

    const result = await closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps: closeDeps,
    });

    assert.deepEqual(result, { deleted: true });
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(removeCalls.length, 0);
    const excludeText = readExcludeText(repo);
    assert.match(excludeText, /# >>> sowa derived compose >>>/);
    assert.match(excludeText, /\/\.sowa-compose\.generated\.yml/);
    assert.equal(readSlice(statePaths, SLICE_ID), null);
    assert.ok(
      otherKind === 'slice'
        ? readSlice(statePaths, 'other-slice')
        : readSandbox(statePaths, 'other-slice'),
    );
  }
});

test('closeSlice volumes regenerates a missing or stale derived compose file before health and stop', async (t) => {
  for (const derivedState of ['missing', 'stale']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: 'volumes',
      composeText: STANDARD_COMPOSE,
    });
    const { repo, statePaths, worktreePath, deps } = fixture;
    const derivedPath = path.join(worktreePath, DERIVED_BASENAME);
    const expectedContent = fs.readFileSync(derivedPath, 'utf8');
    if (derivedState === 'missing') {
      fs.rmSync(derivedPath, { force: true });
    } else {
      fs.writeFileSync(derivedPath, '# stale generated compose\n');
    }
    assert.notEqual(
      derivedState === 'missing' ? null : fs.readFileSync(derivedPath, 'utf8'),
      expectedContent,
    );

    const spawnCalls = [];
    const closeDeps = {
      ...deps,
      sandbox: {
        ...fixture.sandboxApi,
        waitForHealth: realWaitForHealth,
        stopSandbox: realStopSandbox,
      },
      sandboxDeps: {
        ...deps.sandboxDeps,
        spawn: (command, args) => {
          const derivedContent = fs.existsSync(derivedPath)
            ? fs.readFileSync(derivedPath, 'utf8')
            : null;
          spawnCalls.push({ command, args, derivedContent });
          if (args.includes('ps')) {
            return { status: 0, stdout: 'healthy\n', stderr: '' };
          }
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    };

    const result = await closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps: closeDeps,
    });

    assert.deepEqual(result, { deleted: true });
    assert.ok(spawnCalls.length >= 2, `${derivedState}: expected health and stop calls`);
    for (const call of spawnCalls) {
      assert.equal(
        call.derivedContent,
        expectedContent,
        `${derivedState}: compose call saw missing or stale derived content`,
      );
    }
    const healthCall = spawnCalls.find((call) => call.args.includes('ps'));
    const stopCall = spawnCalls.find((call) => call.args.includes('down'));
    assert.ok(healthCall, `${derivedState}: missing health check call`);
    assert.ok(stopCall, `${derivedState}: missing stop call`);
    const fileIndex = stopCall.args.indexOf('-f');
    assert.ok(fileIndex >= 0, `${derivedState}: missing -f in stop args`);
    assert.equal(stopCall.args[fileIndex + 1], DERIVED_BASENAME);
    assert.ok(stopCall.args.includes('-v'));
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(fs.existsSync(derivedPath), false);
    assert.equal(readExcludeText(repo).includes(DERIVED_BASENAME), false);
    assert.equal(readExcludeText(repo).includes('# >>> sowa derived compose >>>'), false);
    assert.equal(readSlice(statePaths, SLICE_ID), null);
    assert.equal(readSandbox(statePaths, SLICE_ID), null);
  }
});

test('closeSlice fails closed with COMPOSE_DERIVED_REGENERATION_FAILED when the original compose is invalid before merge', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const derivedPath = path.join(worktreePath, DERIVED_BASENAME);
  const derivedBefore = fs.readFileSync(derivedPath, 'utf8');
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const invalidCompose =
    'services:\n  postgres:\n    image: postgres:16\n    extends: base.yml\n';
  const invalidTip = addWorktreeCommit(repo, SLICE_ID, 'docker-compose.yml', invalidCompose);
  const callsBefore = fixture.sandboxCalls.length;

  await assertSliceError(
    closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps,
    }),
    /regenerate|generated compose|compose|extends/i,
    'COMPOSE_DERIVED_REGENERATION_FAILED',
  );

  const failed = readSlice(statePaths, SLICE_ID);
  assert.equal(failed.phase, 'active');
  assert.equal(failed.mergedSha, null);
  assert.equal(failed.cleanup?.close, undefined);
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(getBranchTip(worktreePath, `feat/${SLICE_ID}`), invalidTip);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(fs.readFileSync(derivedPath, 'utf8'), derivedBefore);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  assert.match(readExcludeText(repo), /# >>> sowa derived compose >>>/);
  assert.ok(readExcludeText(repo).includes(`/${DERIVED_BASENAME}`));
  assert.equal(
    fixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );
});

test('closeSlice fails closed with COMPOSE_PORTS_MISMATCH when logical ports drift before merge', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const derivedPath = path.join(worktreePath, DERIVED_BASENAME);
  const derivedBefore = fs.readFileSync(derivedPath, 'utf8');
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const driftedCompose = STANDARD_COMPOSE.replace('8234:5432', '8235:5432');
  const driftedTip = addWorktreeCommit(repo, SLICE_ID, 'docker-compose.yml', driftedCompose);
  const callsBefore = fixture.sandboxCalls.length;

  await assertSliceError(
    closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps,
    }),
    /logical|port|mismatch/i,
    'COMPOSE_PORTS_MISMATCH',
  );

  const failed = readSlice(statePaths, SLICE_ID);
  assert.equal(failed.phase, 'active');
  assert.equal(failed.mergedSha, null);
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(getBranchTip(worktreePath, `feat/${SLICE_ID}`), driftedTip);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(fs.readFileSync(derivedPath, 'utf8'), derivedBefore);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  assert.match(readExcludeText(repo), /# >>> sowa derived compose >>>/);
  assert.ok(readExcludeText(repo).includes(`/${DERIVED_BASENAME}`));
  assert.equal(
    fixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );
});

test('closeSlice and reconcileClosing repair a lost exclude entry before the worktree cleanliness gate', async (t) => {
  const closeFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  realRemoveLocalExclude(closeFixture.repo, DERIVED_BASENAME);
  assert.equal(readExcludeText(closeFixture.repo).includes(DERIVED_BASENAME), false);
  const closeObservations = [];
  const closeDeps = {
    ...closeFixture.deps,
    git: {
      getDirty: (root) => {
        if (path.resolve(root) === path.resolve(closeFixture.worktreePath)) {
          const excludeText = readExcludeText(closeFixture.repo);
          closeObservations.push(excludeText);
          assert.match(excludeText, /# >>> sowa derived compose >>>/);
          assert.ok(excludeText.includes(`/${DERIVED_BASENAME}`));
        }
        return getDirty(root);
      },
    },
  };

  const closed = await closeSlice({
    mainRoot: closeFixture.repo,
    sliceId: SLICE_ID,
    env: closeFixture.env,
    stateHome: closeFixture.stateHome,
    deps: closeDeps,
  });
  assert.deepEqual(closed, { deleted: true });
  assert.ok(closeObservations.length >= 1);
  assert.equal(readExcludeText(closeFixture.repo).includes(DERIVED_BASENAME), false);
  assert.equal(readSlice(closeFixture.statePaths, SLICE_ID), null);

  const reconcileFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  runGit(reconcileFixture.repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(reconcileFixture.repo), reconcileFixture.sliceTip);
  realRemoveLocalExclude(reconcileFixture.repo, DERIVED_BASENAME);
  assert.equal(readExcludeText(reconcileFixture.repo).includes(DERIVED_BASENAME), false);
  const reconcileObservations = [];
  const reconcileDeps = {
    ...reconcileFixture.deps,
    git: {
      getDirty: (root) => {
        if (path.resolve(root) === path.resolve(reconcileFixture.worktreePath)) {
          const excludeText = readExcludeText(reconcileFixture.repo);
          reconcileObservations.push(excludeText);
          assert.match(excludeText, /# >>> sowa derived compose >>>/);
          assert.ok(excludeText.includes(`/${DERIVED_BASENAME}`));
        }
        return getDirty(root);
      },
    },
  };

  const reconciled = await reconcileClosing({
    mainRoot: reconcileFixture.repo,
    sliceId: SLICE_ID,
    deps: reconcileDeps,
  });
  assert.deepEqual(reconciled, { deleted: true });
  assert.ok(reconcileObservations.length >= 1);
  assert.equal(readExcludeText(reconcileFixture.repo).includes(DERIVED_BASENAME), false);
  assert.equal(readSlice(reconcileFixture.statePaths, SLICE_ID), null);

  const dirtyFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  realRemoveLocalExclude(dirtyFixture.repo, DERIVED_BASENAME);
  writeFile(dirtyFixture.worktreePath, 'uncommitted.txt', 'dirty\n');
  await assertSliceError(
    closeSlice({
      mainRoot: dirtyFixture.repo,
      sliceId: SLICE_ID,
      env: dirtyFixture.env,
      stateHome: dirtyFixture.stateHome,
      deps: dirtyFixture.deps,
    }),
    /not clean|dirty/i,
    'WORKTREE_DIRTY',
  );
  assert.equal(readSlice(dirtyFixture.statePaths, SLICE_ID).phase, 'active');
  assert.equal(getHead(dirtyFixture.repo), dirtyFixture.integrationBaseSha);
  assert.equal(fs.existsSync(dirtyFixture.worktreePath), true);
  assert.match(readExcludeText(dirtyFixture.repo), /\/\.sowa-compose\.generated\.yml/);
  assert.equal(
    dirtyFixture.sandboxCalls.some((call) => call.name === 'stopSandbox'),
    false,
  );
});

test('closeSlice containers and none preserve derived compose and exclude in closed_pending_teardown', async (t) => {
  for (const mode of ['containers', 'none']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: mode,
      composeText: STANDARD_COMPOSE,
      withSession: true,
    });
    const derivedPath = path.join(fixture.worktreePath, DERIVED_BASENAME);
    const expectedContent = fs.readFileSync(derivedPath, 'utf8');
    fs.rmSync(derivedPath, { force: true });
    realRemoveLocalExclude(fixture.repo, DERIVED_BASENAME);

    const result = await closeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      sessionId: 'session-1',
      session: fixture.session,
      deps: fixture.deps,
    });

    assert.equal(result?.phase, 'closed_pending_teardown');
    assert.equal(fs.existsSync(fixture.worktreePath), true);
    assert.equal(fs.existsSync(derivedPath), true);
    assert.equal(fs.readFileSync(derivedPath, 'utf8'), expectedContent);
    const excludeText = readExcludeText(fixture.repo);
    assert.match(excludeText, /# >>> sowa derived compose >>>/);
    assert.ok(excludeText.includes(`/${DERIVED_BASENAME}`));
    assert.deepEqual(getDirty(fixture.worktreePath), []);
    assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'closed_pending_teardown');
    assert.ok(readSandbox(fixture.statePaths, SLICE_ID));
    assert.equal(branchExists(fixture.repo, `feat/${SLICE_ID}`), true);
  }
});

test('closeSlice finalize cleanup failure stays in closing_remove_worktree and retries idempotently', async (t) => {
  for (const retryKind of ['reconcileClosing', 'recoverSlice']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: 'volumes',
      composeText: STANDARD_COMPOSE,
    });
    let attempts = 0;
    const failingDeps = {
      ...fixture.deps,
      git: {
        removeLocalExclude: (root, derivedRel) => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error('exclude removal failed');
          }
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };

    await assertSliceError(
      closeSlice({
        mainRoot: fixture.repo,
        sliceId: SLICE_ID,
        env: fixture.env,
        stateHome: fixture.stateHome,
        deps: failingDeps,
      }),
      /exclude removal failed|close failed/i,
    );

    const failed = readSlice(fixture.statePaths, SLICE_ID);
    assert.ok(failed);
    assert.equal(failed.phase, 'closing_remove_worktree');
    assert.equal(failed.cleanup?.close?.worktreeRemoved, true);
    assert.notEqual(failed.cleanup?.close?.derivedComposeCleaned, true);
    assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), true);
    assert.ok(readExcludeText(fixture.repo).includes(`/${DERIVED_BASENAME}`));
    assert.equal(fs.existsSync(fixture.worktreePath), false);
    assert.equal(
      fixture.writeSnapshots.some(
        (record) => record.cleanup?.close?.derivedComposeCleaned === true,
      ),
      false,
    );

    const retryFn = retryKind === 'reconcileClosing' ? reconcileClosing : recoverSlice;
    const retried = await retryFn({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: fixture.deps,
    });
    assert.deepEqual(retried, { deleted: true });
    assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
    assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
    assert.equal(readExcludeText(fixture.repo).includes(DERIVED_BASENAME), false);
    const checkpointSnapshot = fixture.writeSnapshots.find(
      (record) => record.cleanup?.close?.derivedComposeCleaned === true,
    );
    assert.ok(checkpointSnapshot);
    assert.equal(checkpointSnapshot.phase, 'closing_remove_worktree');
  }
});

test('closeSlice cleanup tolerates a null sandbox record and does not unlink a non-regular entry at the derived path', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const derivedPath = path.join(worktreePath, DERIVED_BASENAME);
  const linkTarget = makeTempDir(t, 'sowa-derived-cleanup-link-');
  let entryKind = 'symlink';
  const removeCalls = [];
  const closeDeps = {
    ...deps,
    git: {
      removeWorktree: () => {
        fs.rmSync(derivedPath, { recursive: true, force: true });
        try {
          fs.symlinkSync(
            linkTarget,
            derivedPath,
            process.platform === 'win32' ? 'junction' : 'dir',
          );
        } catch (err) {
          if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
            entryKind = 'directory';
            fs.mkdirSync(derivedPath);
          } else {
            throw err;
          }
        }
      },
      removeLocalExclude: (root, derivedRel) => {
        removeCalls.push({
          root,
          derivedRel,
          sandboxRecord: readSandbox(statePaths, SLICE_ID),
        });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  const result = await closeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: closeDeps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(removeCalls.length, 1);
  assert.equal(path.resolve(removeCalls[0].root), path.resolve(repo));
  assert.equal(removeCalls[0].derivedRel, DERIVED_BASENAME);
  assert.equal(removeCalls[0].sandboxRecord, null);
  assert.equal(fs.existsSync(worktreePath), true);
  const entryStat = fs.lstatSync(derivedPath);
  assert.equal(entryStat.isFile(), false);
  if (entryKind === 'symlink') {
    assert.equal(entryStat.isSymbolicLink(), true);
  } else {
    assert.equal(entryStat.isDirectory(), true);
  }
  assert.equal(readExcludeText(repo).includes(DERIVED_BASENAME), false);
  assert.equal(readExcludeText(repo).includes('# >>> sowa derived compose >>>'), false);
});

test('closeSlice rejects a force-added derived compose file tracked on the slice branch before merge', async (t) => {
  for (const recordHasDerivedField of [true, false]) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: 'volumes',
      composeText: STANDARD_COMPOSE,
    });
    const { repo, statePaths, worktreePath, deps } = fixture;
    runGit(worktreePath, ['add', '-f', DERIVED_BASENAME]);
    runGit(worktreePath, ['commit', '-m', 'track derived compose']);
    const trackedTip = getBranchTip(repo, `feat/${SLICE_ID}`);
    if (!recordHasDerivedField) {
      const current = readSlice(statePaths, SLICE_ID);
      const { derivedComposeFile: _removedDerived, ...withoutDerived } = current;
      writeSlice(statePaths, SLICE_ID, withoutDerived);
    }
    const callsBefore = fixture.sandboxCalls.length;

    await assertSliceError(
      closeSlice({
        mainRoot: repo,
        sliceId: SLICE_ID,
        env: fixture.env,
        stateHome: fixture.stateHome,
        deps,
      }),
      /tracked|derived|conflict/i,
      'COMPOSE_DERIVED_PATH_CONFLICT',
    );

    assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
    assert.equal(getHead(repo), fixture.integrationBaseSha);
    assert.equal(getBranchTip(repo, `feat/${SLICE_ID}`), trackedTip);
    assert.equal(fs.existsSync(worktreePath), true);
    assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
    assert.equal(
      fixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
      false,
    );
  }
});

test('reconcileClosing rejects a completed merge whose slice branch tracks the derived compose file', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  runGit(worktreePath, ['add', '-f', DERIVED_BASENAME]);
  runGit(worktreePath, ['commit', '-m', 'track derived compose']);
  const trackedTip = getBranchTip(repo, `feat/${SLICE_ID}`);
  runGit(repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(repo), trackedTip);
  const snapshotsBefore = fixture.writeSnapshots.length;
  const callsBefore = fixture.sandboxCalls.length;

  await assertSliceError(
    reconcileClosing({
      mainRoot: repo,
      sliceId: SLICE_ID,
      deps,
    }),
    /tracked|derived|conflict/i,
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );

  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
  assert.equal(fixture.writeSnapshots.length, snapshotsBefore);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(
    fixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );
});

test('reconcileClosing finalizes closing_remove_worktree cleanup when worktreeRemoved is already checkpointed', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps, sliceTip } = fixture;
  runGit(repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(repo), sliceTip);
  realRemoveWorktree(repo, SLICE_ID, { force: true });
  assert.equal(fs.existsSync(worktreePath), false);
  assert.match(readExcludeText(repo), /# >>> sowa derived compose >>>/);
  const current = readSlice(statePaths, SLICE_ID);
  writeSlice(statePaths, SLICE_ID, {
    ...current,
    phase: 'closing_remove_worktree',
    mergedSha: sliceTip,
    pendingMove: null,
    sessionId: null,
    cleanup: {
      ...current.cleanup,
      close: {
        mode: 'volumes',
        step: 'remove_worktree',
        worktreeRemoved: true,
        cleanupComplete: true,
        sessionConfirmed: true,
      },
    },
  });
  const removeCalls = [];
  const finalizeDeps = {
    ...deps,
    git: {
      removeWorktree: forbiddenDep('removeWorktree'),
      removeLocalExclude: (root, derivedRel) => {
        removeCalls.push({ root, derivedRel });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  const result = await reconcileClosing({
    mainRoot: repo,
    sliceId: SLICE_ID,
    deps: finalizeDeps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(readExcludeText(repo).includes(DERIVED_BASENAME), false);
  assert.equal(readExcludeText(repo).includes('# >>> sowa derived compose >>>'), false);
  assert.equal(removeCalls.length, 1);
  assert.equal(path.resolve(removeCalls[0].root), path.resolve(repo));
  assert.equal(removeCalls[0].derivedRel, DERIVED_BASENAME);
});

test('teardownSlice active/aborted volumes and containers regenerate derived before stop and preserve worktree/derived/exclude', async (t) => {
  const cases = [
    { phase: 'active', mode: 'volumes', derivedState: 'missing' },
    { phase: 'active', mode: 'containers', derivedState: 'stale' },
    { phase: 'aborted', mode: 'volumes', derivedState: 'stale' },
    { phase: 'aborted', mode: 'containers', derivedState: 'missing' },
  ];
  for (const { phase, mode, derivedState } of cases) {
    const fixture = await setupDerivedSliceFixture(t, { onFailed: 'none' });
    const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
    if (phase === 'aborted') {
      const aborted = await abortSlice({
        mainRoot: fixture.repo,
        sliceId: fixture.sliceId,
        deps: fixture.deps,
      });
      assert.equal(aborted.phase, 'aborted');
    }
    if (derivedState === 'missing') {
      fs.rmSync(fixture.derivedPath, { force: true });
    } else {
      fixture.writeWorktreeFile(fixture.derivedRel, '# stale generated compose\n');
    }
    let stopObservation = null;
    const deps = {
      ...fixture.deps,
      sandbox: {
        ...fixture.deps.sandbox,
        stopSandbox: (args) => {
          stopObservation = {
            mode: args.mode,
            derivedComposeFile: args.sandboxRecord.derivedComposeFile,
            derivedContent: fs.existsSync(fixture.derivedPath)
              ? fs.readFileSync(fixture.derivedPath, 'utf8')
              : null,
          };
          return fixture.deps.sandbox.stopSandbox(args);
        },
      },
    };

    const result = await teardownSlice({
      mainRoot: fixture.repo,
      sliceId: fixture.sliceId,
      volumes: mode === 'volumes',
      deps,
    });

    const label = `${phase}/${mode}/${derivedState}`;
    assert.equal(result?.phase, phase, label);
    assert.equal(result?.cleanup?.teardown?.cleanupComplete, true, label);
    assert.ok(stopObservation, `${label}: stopSandbox was not called`);
    assert.equal(stopObservation.mode, mode, label);
    assert.equal(stopObservation.derivedComposeFile, fixture.derivedRel, label);
    assert.equal(stopObservation.derivedContent, expectedContent, label);
    assert.equal(fs.existsSync(fixture.worktreePath), true, label);
    assert.equal(fs.existsSync(fixture.derivedPath), true, label);
    assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), expectedContent, label);
    const excludeText = fixture.readExcludeText();
    assert.match(excludeText, /# >>> sowa derived compose >>>/, label);
    assert.ok(excludeText.includes(`/${fixture.derivedRel}`), label);
    assert.deepEqual(getDirty(fixture.worktreePath), [], label);
    assert.equal(branchExists(fixture.repo, `feat/${fixture.sliceId}`), true, label);
    assert.equal(fixture.readSliceRecord()?.phase, phase, label);
    assert.equal(fixture.readSliceRecord()?.derivedComposeFile, fixture.derivedRel, label);
    if (mode === 'volumes') {
      assert.equal(fixture.readSandboxRecord(), null, label);
      assert.deepEqual(fixture.readAllocations().allocations, {}, label);
    } else {
      const sandboxAfter = fixture.readSandboxRecord();
      assert.ok(sandboxAfter, label);
      assert.equal(sandboxAfter.stackStatus, 'stopped', label);
      assert.equal(sandboxAfter.derivedComposeFile, fixture.derivedRel, label);
      assert.ok(
        fixture.readAllocations().allocations[`${repoHash(fixture.repo)}:${fixture.sliceId}`],
        label,
      );
    }
  }
});

test('teardownSlice closed_pending_teardown containers preserves derived/exclude and volumes removes worktree/derived/unshared exclude idempotently', async (t) => {
  const containerFixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'none' });
  const containerExpected = fs.readFileSync(containerFixture.derivedPath, 'utf8');
  const containerClosed = await closeSlice({
    mainRoot: containerFixture.repo,
    sliceId: containerFixture.sliceId,
    deps: containerFixture.deps,
  });
  assert.equal(containerClosed.phase, 'closed_pending_teardown');
  fs.rmSync(containerFixture.derivedPath, { force: true });
  realRemoveLocalExclude(containerFixture.repo, containerFixture.derivedRel);
  let containerStopObservation = null;
  const containerDeps = {
    ...containerFixture.deps,
    sandbox: {
      ...containerFixture.deps.sandbox,
      stopSandbox: (args) => {
        containerStopObservation = {
          mode: args.mode,
          derivedComposeFile: args.sandboxRecord.derivedComposeFile,
          derivedContent: fs.existsSync(containerFixture.derivedPath)
            ? fs.readFileSync(containerFixture.derivedPath, 'utf8')
            : null,
        };
        return containerFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const containerResult = await teardownSlice({
    mainRoot: containerFixture.repo,
    sliceId: containerFixture.sliceId,
    volumes: false,
    deps: containerDeps,
  });

  assert.equal(containerResult?.phase, 'closed_pending_teardown');
  assert.equal(containerResult?.cleanup?.teardown?.cleanupComplete, true);
  assert.ok(containerStopObservation, 'stopSandbox was not called');
  assert.equal(containerStopObservation.mode, 'containers');
  assert.equal(containerStopObservation.derivedComposeFile, containerFixture.derivedRel);
  assert.equal(containerStopObservation.derivedContent, containerExpected);
  assert.equal(fs.existsSync(containerFixture.worktreePath), true);
  assert.equal(fs.existsSync(containerFixture.derivedPath), true);
  assert.equal(fs.readFileSync(containerFixture.derivedPath, 'utf8'), containerExpected);
  const containerExclude = containerFixture.readExcludeText();
  assert.match(containerExclude, /# >>> sowa derived compose >>>/);
  assert.ok(containerExclude.includes(`/${containerFixture.derivedRel}`));
  assert.deepEqual(getDirty(containerFixture.worktreePath), []);
  assert.equal(branchExists(containerFixture.repo, `feat/${containerFixture.sliceId}`), true);
  const containerSandbox = containerFixture.readSandboxRecord();
  assert.ok(containerSandbox);
  assert.equal(containerSandbox.stackStatus, 'stopped');
  assert.equal(containerSandbox.derivedComposeFile, containerFixture.derivedRel);
  assert.ok(
    containerFixture.readAllocations().allocations[
      `${repoHash(containerFixture.repo)}:${containerFixture.sliceId}`
    ],
  );
  assert.equal(
    fs.existsSync(containerFixture.statePaths.docsBackupDir(containerFixture.sliceId)),
    true,
  );
  assert.ok(containerFixture.readSliceRecord());

  const volumeFixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' });
  const volumeClosed = await closeSlice({
    mainRoot: volumeFixture.repo,
    sliceId: volumeFixture.sliceId,
    deps: volumeFixture.deps,
  });
  assert.equal(volumeClosed.phase, 'closed_pending_teardown');
  const volumeRemoveCalls = [];
  const volumeDeps = {
    ...volumeFixture.deps,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        volumeRemoveCalls.push({ root, derivedRel });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  const volumeResult = await teardownSlice({
    mainRoot: volumeFixture.repo,
    sliceId: volumeFixture.sliceId,
    volumes: true,
    deps: volumeDeps,
  });

  assert.deepEqual(volumeResult, { deleted: true });
  assert.equal(volumeFixture.readSliceRecord(), null);
  assert.equal(volumeFixture.readSandboxRecord(), null);
  assert.deepEqual(volumeFixture.readAllocations().allocations, {});
  assert.equal(volumeFixture.exists(volumeFixture.worktreePath), false);
  assert.equal(volumeFixture.exists(volumeFixture.derivedPath), false);
  assert.equal(branchExists(volumeFixture.repo, `feat/${volumeFixture.sliceId}`), false);
  assert.equal(
    fs.existsSync(volumeFixture.statePaths.docsBackupDir(volumeFixture.sliceId)),
    false,
  );
  assert.equal(getHead(volumeFixture.repo), volumeFixture.sliceTip);
  assert.equal(volumeRemoveCalls.length, 1);
  assert.equal(path.resolve(volumeRemoveCalls[0].root), path.resolve(volumeFixture.repo));
  assert.equal(volumeRemoveCalls[0].derivedRel, volumeFixture.derivedRel);
  const volumeExclude = volumeFixture.readExcludeText();
  assert.equal(volumeExclude.includes(volumeFixture.derivedRel), false);
  assert.equal(volumeExclude.includes('# >>> sowa derived compose >>>'), false);
  assert.deepEqual(getDirty(volumeFixture.repo), []);
  assert.ok(
    volumeFixture.writeSnapshots.some(
      (record) =>
        record.phase === 'closing_remove_worktree' &&
        record.cleanup?.close?.derivedComposeCleaned === true,
    ),
  );

  for (const retryKind of ['teardownSlice', 'recoverSlice']) {
    const fixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' });
    const closed = await closeSlice({
      mainRoot: fixture.repo,
      sliceId: fixture.sliceId,
      deps: fixture.deps,
    });
    assert.equal(closed.phase, 'closed_pending_teardown');
    let attempts = 0;
    const failingDeps = {
      ...fixture.deps,
      git: {
        removeLocalExclude: (root, derivedRel) => {
          attempts += 1;
          if (attempts === 1) throw new Error('exclude removal failed');
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };

    await assertSliceError(
      teardownSlice({
        mainRoot: fixture.repo,
        sliceId: fixture.sliceId,
        volumes: true,
        deps: failingDeps,
      }),
      /exclude removal failed|teardown/i,
    );
    const failed = fixture.readSliceRecord();
    assert.ok(failed, retryKind);
    assert.equal(failed.phase, 'closing_remove_worktree', retryKind);
    assert.equal(failed.cleanup?.close?.worktreeRemoved, true, retryKind);
    assert.notEqual(failed.cleanup?.close?.derivedComposeCleaned, true, retryKind);
    assert.equal(fs.existsSync(fixture.worktreePath), false, retryKind);
    assert.equal(
      fs.existsSync(fixture.statePaths.docsBackupDir(fixture.sliceId)),
      true,
      retryKind,
    );
    assert.equal(
      fixture.readExcludeText().includes(fixture.derivedRel),
      true,
      retryKind,
    );
    assert.equal(
      fixture.writeSnapshots.some(
        (record) => record.cleanup?.close?.derivedComposeCleaned === true,
      ),
      false,
      retryKind,
    );

    const retryRemoveCalls = [];
    const retryDeps = {
      ...fixture.deps,
      git: {
        removeWorktree: () => {
          throw new Error('removeWorktree must not be called after worktreeRemoved checkpoint');
        },
        removeLocalExclude: (root, derivedRel) => {
          retryRemoveCalls.push({ root, derivedRel });
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };
    const retried =
      retryKind === 'teardownSlice'
        ? await teardownSlice({
            mainRoot: fixture.repo,
            sliceId: fixture.sliceId,
            volumes: true,
            deps: retryDeps,
          })
        : await recoverSlice({
            mainRoot: fixture.repo,
            sliceId: fixture.sliceId,
            deps: retryDeps,
          });

    assert.deepEqual(retried, { deleted: true }, retryKind);
    assert.equal(fixture.readSliceRecord(), null, retryKind);
    assert.equal(fixture.readSandboxRecord(), null, retryKind);
    assert.equal(
      fs.existsSync(fixture.statePaths.docsBackupDir(fixture.sliceId)),
      false,
      retryKind,
    );
    const retryExclude = fixture.readExcludeText();
    assert.equal(retryExclude.includes(fixture.derivedRel), false, retryKind);
    assert.equal(retryExclude.includes('# >>> sowa derived compose >>>'), false, retryKind);
    assert.equal(retryRemoveCalls.length, 1, retryKind);
    assert.equal(retryRemoveCalls[0].derivedRel, fixture.derivedRel, retryKind);
    assert.equal(path.resolve(retryRemoveCalls[0].root), path.resolve(fixture.repo), retryKind);
  }

  for (const otherKind of ['slice', 'sandbox']) {
    const fixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' });
    const closed = await closeSlice({
      mainRoot: fixture.repo,
      sliceId: fixture.sliceId,
      deps: fixture.deps,
    });
    assert.equal(closed.phase, 'closed_pending_teardown');
    const otherRecord = {
      schemaVersion: 1,
      sliceId: 'other-slice',
      derivedComposeFile: `./${fixture.derivedRel}`,
    };
    if (otherKind === 'slice') {
      writeSlice(fixture.statePaths, 'other-slice', otherRecord);
    } else {
      writeSandbox(fixture.statePaths, 'other-slice', otherRecord);
    }
    const sharedRemoves = [];
    const sharedDeps = {
      ...fixture.deps,
      git: {
        removeLocalExclude: (root, derivedRel) => {
          sharedRemoves.push({ root, derivedRel });
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };

    const sharedResult = await teardownSlice({
      mainRoot: fixture.repo,
      sliceId: fixture.sliceId,
      volumes: true,
      deps: sharedDeps,
    });

    assert.deepEqual(sharedResult, { deleted: true }, otherKind);
    assert.equal(sharedRemoves.length, 0, otherKind);
    const sharedExclude = fixture.readExcludeText();
    assert.match(sharedExclude, /# >>> sowa derived compose >>>/, otherKind);
    assert.ok(sharedExclude.includes(`/${fixture.derivedRel}`), otherKind);
    assert.equal(fixture.readSliceRecord(), null, otherKind);
    assert.equal(fixture.exists(fixture.worktreePath), false, otherKind);
    assert.ok(
      otherKind === 'slice'
        ? readSlice(fixture.statePaths, 'other-slice')
        : readSandbox(fixture.statePaths, 'other-slice'),
      otherKind,
    );
  }
});

test('teardownSlice fails closed on invalid original compose and retries after restore', async (t) => {
  const invalidFixture = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const invalidDerivedBefore = fs.readFileSync(invalidFixture.derivedPath, 'utf8');
  const invalidSandboxBefore = invalidFixture.readSandboxRecord();
  invalidFixture.commitWorktreeFile(
    'docker-compose.yml',
    'services:\n  postgres:\n    image: postgres:16\n    extends: base.yml\n',
    'invalid original compose',
  );
  const invalidCallsBefore = invalidFixture.sandboxCalls.length;

  await assertSliceError(
    teardownSlice({
      mainRoot: invalidFixture.repo,
      sliceId: invalidFixture.sliceId,
      volumes: true,
      deps: invalidFixture.deps,
    }),
    (err) => {
      assert.match(err.message, /teardown/i);
      assert.equal(err.details?.operation, 'teardown');
      assert.equal(err.details?.path, invalidFixture.derivedRel);
      return true;
    },
    'COMPOSE_DERIVED_REGENERATION_FAILED',
  );

  const invalidFailed = invalidFixture.readSliceRecord();
  assert.ok(invalidFailed);
  assert.equal(invalidFailed.phase, 'active');
  assert.equal(invalidFailed.cleanup?.teardown?.step, 'stop_sandbox');
  assert.notEqual(invalidFailed.cleanup?.teardown?.cleanupComplete, true);
  assert.equal(fs.existsSync(invalidFixture.worktreePath), true);
  assert.equal(fs.existsSync(invalidFixture.derivedPath), true);
  assert.equal(fs.readFileSync(invalidFixture.derivedPath, 'utf8'), invalidDerivedBefore);
  assert.deepEqual(invalidFixture.readSandboxRecord(), invalidSandboxBefore);
  assert.match(invalidFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.equal(
    invalidFixture.sandboxCalls
      .slice(invalidCallsBefore)
      .some((call) => call.name === 'stopSandbox'),
    false,
  );

  invalidFixture.commitWorktreeFile(
    'docker-compose.yml',
    STANDARD_COMPOSE,
    'restore original compose',
  );
  const invalidRetried = await teardownSlice({
    mainRoot: invalidFixture.repo,
    sliceId: invalidFixture.sliceId,
    volumes: true,
    deps: invalidFixture.deps,
  });
  assert.equal(invalidRetried.phase, 'active');
  assert.equal(invalidRetried.cleanup?.teardown?.cleanupComplete, true);
  assert.equal(invalidFixture.readSandboxRecord(), null);
  assert.deepEqual(invalidFixture.readAllocations().allocations, {});
  assert.ok(invalidFixture.readSliceRecord());
  assert.equal(fs.existsSync(invalidFixture.worktreePath), true);
  assert.equal(fs.readFileSync(invalidFixture.derivedPath, 'utf8'), invalidDerivedBefore);
  const restoredExclude = invalidFixture.readExcludeText();
  assert.match(restoredExclude, /# >>> sowa derived compose >>>/);
  assert.ok(restoredExclude.includes(`/${invalidFixture.derivedRel}`));
  assert.deepEqual(getDirty(invalidFixture.worktreePath), []);
  assert.equal(
    invalidFixture.sandboxCalls
      .slice(invalidCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );

  const driftFixture = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const driftDerivedBefore = fs.readFileSync(driftFixture.derivedPath, 'utf8');
  const driftSandboxBefore = driftFixture.readSandboxRecord();
  driftFixture.commitWorktreeFile(
    'docker-compose.yml',
    STANDARD_COMPOSE.replace('8234:5432', '8235:5432'),
    'drift logical port',
  );
  const driftCallsBefore = driftFixture.sandboxCalls.length;

  await assertSliceError(
    teardownSlice({
      mainRoot: driftFixture.repo,
      sliceId: driftFixture.sliceId,
      volumes: true,
      deps: driftFixture.deps,
    }),
    (err) => {
      assert.match(err.message, /logical|port|mismatch/i);
      assert.deepEqual(err.details?.recordedPorts, [8234]);
      assert.deepEqual(err.details?.composePorts, [8235]);
      return true;
    },
    'COMPOSE_PORTS_MISMATCH',
  );

  const driftFailed = driftFixture.readSliceRecord();
  assert.ok(driftFailed);
  assert.equal(driftFailed.phase, 'active');
  assert.equal(driftFailed.cleanup?.teardown?.step, 'stop_sandbox');
  assert.notEqual(driftFailed.cleanup?.teardown?.cleanupComplete, true);
  assert.equal(fs.readFileSync(driftFixture.derivedPath, 'utf8'), driftDerivedBefore);
  assert.deepEqual(driftFixture.readSandboxRecord(), driftSandboxBefore);
  assert.match(driftFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.equal(
    driftFixture.sandboxCalls
      .slice(driftCallsBefore)
      .some((call) => call.name === 'stopSandbox'),
    false,
  );

  driftFixture.commitWorktreeFile(
    'docker-compose.yml',
    STANDARD_COMPOSE,
    'restore original compose ports',
  );
  const driftRetried = await teardownSlice({
    mainRoot: driftFixture.repo,
    sliceId: driftFixture.sliceId,
    volumes: true,
    deps: driftFixture.deps,
  });
  assert.equal(driftRetried.phase, 'active');
  assert.equal(driftRetried.cleanup?.teardown?.cleanupComplete, true);
  assert.equal(driftFixture.readSandboxRecord(), null);
  assert.deepEqual(driftFixture.readAllocations().allocations, {});
  assert.equal(fs.readFileSync(driftFixture.derivedPath, 'utf8'), driftDerivedBefore);
  assert.match(driftFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.deepEqual(getDirty(driftFixture.worktreePath), []);
  assert.equal(
    driftFixture.sandboxCalls
      .slice(driftCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );
});

test('closeSlice returns transient deferred worktree warning without persisting it', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  const removeCalls = [];
  const closeDeps = {
    ...deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        removeCalls.push({ mainRoot, sliceId, options });
        return {
          removedWorktree: true,
          removedBranch: true,
          deferredDirectory: worktreePath,
        };
      },
    },
  };

  const result = await closeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome,
    deps: closeDeps,
  });

  assert.deepEqual(result, {
    deleted: true,
    warnings: [deferredWorktreeWarning(SLICE_ID, worktreePath)],
  });
  assert.equal(removeCalls.length, 1);
  assert.equal(path.resolve(removeCalls[0].mainRoot), path.resolve(repo));
  assert.equal(removeCalls[0].sliceId, SLICE_ID);
  assert.deepEqual(removeCalls[0].options, { force: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
    assert.notEqual(record.cleanup?.close?.worktreeRemoved, true);
  }
});

test('deferred close warning is re-emitted after a later cleanup failure', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  const removeCalls = [];
  let excludeAttempts = 0;
  const deferredDeps = {
    ...deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        removeCalls.push({ mainRoot, sliceId, options });
        return {
          removedWorktree: true,
          removedBranch: true,
          deferredDirectory: worktreePath,
        };
      },
      removeLocalExclude: (root, derivedRel) => {
        excludeAttempts += 1;
        if (excludeAttempts === 1) throw new Error('exclude removal failed');
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  await assertSliceError(
    closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome,
      deps: deferredDeps,
    }),
    /exclude removal failed|close failed/i,
  );

  const failed = readSlice(statePaths, SLICE_ID);
  assert.ok(failed);
  assert.equal(failed.phase, 'closing_remove_worktree');
  assert.notEqual(failed.cleanup?.close?.worktreeRemoved, true);
  assert.equal(removeCalls.length, 1);

  const recovered = await recoverSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    deps: deferredDeps,
  });
  assert.deepEqual(recovered, {
    deleted: true,
    warnings: [deferredWorktreeWarning(SLICE_ID, worktreePath)],
  });
  assert.equal(removeCalls.length, 2);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }

  const releasedFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const releasedCalls = [];
  let releasedExcludeAttempts = 0;
  const releasedDeps = {
    ...releasedFixture.deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        releasedCalls.push({ mainRoot, sliceId, options });
        if (releasedCalls.length === 1) {
          return {
            removedWorktree: true,
            removedBranch: true,
            deferredDirectory: releasedFixture.worktreePath,
          };
        }
        return { removedWorktree: true, removedBranch: true };
      },
      removeLocalExclude: (root, derivedRel) => {
        releasedExcludeAttempts += 1;
        if (releasedExcludeAttempts === 1) throw new Error('exclude removal failed');
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  await assertSliceError(
    closeSlice({
      mainRoot: releasedFixture.repo,
      sliceId: SLICE_ID,
      env: releasedFixture.env,
      stateHome: releasedFixture.stateHome,
      deps: releasedDeps,
    }),
    /exclude removal failed|close failed/i,
  );
  const released = await recoverSlice({
    mainRoot: releasedFixture.repo,
    sliceId: SLICE_ID,
    deps: releasedDeps,
  });
  assert.deepEqual(released, { deleted: true });
  assert.equal(releasedCalls.length, 2);
  assert.equal(readSlice(releasedFixture.statePaths, SLICE_ID), null);
  for (const record of releasedFixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }
});

test('closeSlice keeps resumable state when worktree removal fails and retry finishes', async (t) => {
  for (const retryKind of ['closeSlice', 'recoverSlice']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onVerifiedClosed: 'volumes',
      composeText: STANDARD_COMPOSE,
    });
    const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
    const failingDeps = {
      ...deps,
      git: {
        removeWorktree: () => {
          throw new SliceError('worktree locked', { code: 'WORKTREE_REMOVE_FAILED' });
        },
      },
    };

    await assertSliceError(
      closeSlice({
        mainRoot: repo,
        sliceId: SLICE_ID,
        env: fixture.env,
        stateHome,
        deps: failingDeps,
      }),
      /worktree locked/i,
      'WORKTREE_REMOVE_FAILED',
    );
    const failed = readSlice(statePaths, SLICE_ID);
    assert.ok(failed);
    assert.equal(failed.phase, 'closing_remove_worktree');
    assert.notEqual(failed.cleanup?.close?.worktreeRemoved, true);
    assert.equal(fs.existsSync(worktreePath), true);

    const retryCalls = [];
    const retryDeps = {
      ...deps,
      git: {
        removeWorktree: (mainRoot, sliceId, options) => {
          retryCalls.push({ mainRoot, sliceId, options });
          return { removedWorktree: true, removedBranch: true };
        },
      },
    };
    const retried =
      retryKind === 'closeSlice'
        ? await closeSlice({
            mainRoot: repo,
            sliceId: SLICE_ID,
            env: fixture.env,
            stateHome,
            deps: retryDeps,
          })
        : await recoverSlice({
            mainRoot: repo,
            sliceId: SLICE_ID,
            deps: retryDeps,
          });
    assert.deepEqual(retried, { deleted: true });
    assert.equal(retryCalls.length, 1);
    assert.deepEqual(retryCalls[0].options, { force: true });
    assert.equal(readSlice(statePaths, SLICE_ID), null);
    for (const record of fixture.writeSnapshots) {
      assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
    }
  }
});

test('reconcileClosing returns transient deferred warning', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps, sliceTip } = fixture;
  runGit(repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(repo), sliceTip);
  const current = readSlice(statePaths, SLICE_ID);
  writeSlice(statePaths, SLICE_ID, {
    ...current,
    phase: 'closing_remove_worktree',
    mergedSha: sliceTip,
    pendingMove: null,
    sessionId: null,
    cleanup: {
      ...current.cleanup,
      close: {
        mode: 'volumes',
        step: 'remove_worktree',
        cleanupComplete: true,
        sessionConfirmed: true,
      },
    },
  });
  const removeCalls = [];
  const reconcileDeps = {
    ...deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        removeCalls.push({ mainRoot, sliceId, options });
        return {
          removedWorktree: true,
          removedBranch: true,
          deferredDirectory: worktreePath,
        };
      },
    },
  };

  const result = await reconcileClosing({
    mainRoot: repo,
    sliceId: SLICE_ID,
    deps: reconcileDeps,
  });

  assert.deepEqual(result, {
    deleted: true,
    warnings: [deferredWorktreeWarning(SLICE_ID, worktreePath)],
  });
  assert.equal(removeCalls.length, 1);
  assert.deepEqual(removeCalls[0].options, { force: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }
});

test('teardownSlice closing flow returns transient deferred warning', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' });
  const closed = await closeSlice({
    mainRoot: fixture.repo,
    sliceId: fixture.sliceId,
    deps: fixture.deps,
  });
  assert.equal(closed.phase, 'closed_pending_teardown');
  const removeCalls = [];
  const teardownDeps = {
    ...fixture.deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        removeCalls.push({ mainRoot, sliceId, options });
        return {
          removedWorktree: true,
          removedBranch: true,
          deferredDirectory: fixture.worktreePath,
        };
      },
    },
  };

  const result = await teardownSlice({
    mainRoot: fixture.repo,
    sliceId: fixture.sliceId,
    volumes: true,
    deps: teardownDeps,
  });

  assert.deepEqual(result, {
    deleted: true,
    warnings: [deferredWorktreeWarning(fixture.sliceId, fixture.worktreePath)],
  });
  assert.equal(removeCalls.length, 1);
  assert.deepEqual(removeCalls[0].options, { force: true });
  assert.equal(fixture.readSliceRecord(), null);
  assert.equal(fixture.readSandboxRecord(), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }
});

test('recoverSlice finalizes closing_remove_worktree with deferred warning', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: false });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  const failingDeps = {
    ...deps,
    git: {
      removeWorktree: () => {
        throw new SliceError('worktree locked', { code: 'WORKTREE_REMOVE_FAILED' });
      },
    },
  };

  await assertSliceError(
    closeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome,
      deps: failingDeps,
    }),
    /worktree locked/i,
    'WORKTREE_REMOVE_FAILED',
  );
  const failed = readSlice(statePaths, SLICE_ID);
  assert.ok(failed);
  assert.equal(failed.phase, 'closing_remove_worktree');
  assert.notEqual(failed.cleanup?.close?.worktreeRemoved, true);
  assert.equal(fs.existsSync(worktreePath), true);

  const removeCalls = [];
  const recoverDeps = {
    ...deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        removeCalls.push({ mainRoot, sliceId, options });
        return {
          removedWorktree: true,
          removedBranch: true,
          deferredDirectory: worktreePath,
        };
      },
    },
  };

  const recovered = await recoverSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    deps: recoverDeps,
  });

  assert.deepEqual(recovered, {
    deleted: true,
    warnings: [deferredWorktreeWarning(SLICE_ID, worktreePath)],
  });
  assert.equal(removeCalls.length, 1);
  assert.deepEqual(removeCalls[0].options, { force: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }
});
