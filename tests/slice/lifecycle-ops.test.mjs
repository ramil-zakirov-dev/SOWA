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
  removeWorktree as realRemoveWorktree,
} from '../../scripts/slice/git.mjs';
import {
  allocateSandbox as realAllocateSandbox,
  releaseSandboxAllocation as realReleaseSandboxAllocation,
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
  abortSlice,
  resumeSlice,
  discardSlice,
  recoverSlice,
  listStatus,
  handleSessionBoundary,
} from '../../scripts/slice/lifecycle.mjs';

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
const CONTAINER_NAME_ONLY_COMPOSE = [
  'services:',
  '  postgres:',
  '    image: postgres:16',
  '    container_name: solo-postgres',
  '',
].join('\n');
const LEGACY_CONTAINER_NAME_COMPOSE = [
  'services:',
  '  postgres:',
  '    image: postgres:16',
  '    container_name: legacy-postgres',
  '    ports:',
  '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?port}:5432"',
  '',
].join('\n');
const DERIVED_BASENAME = '.sowa-compose.generated.yml';
const SLICE_ID = 'demo-slice';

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
  const dir = makeTempDir(t, 'sowa-ops-repo-');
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

const readBytes = (root, relPath) => fs.readFileSync(path.join(root, ...relPath.split('/')));

const exists = (root, relPath) => fs.existsSync(path.join(root, ...relPath.split('/')));

const commitAll = (repo, message) => {
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', message]);
};

const makeConfig = ({
  sandbox = false,
  copy = [],
  composeFile = 'docker-compose.yml',
  healthService = 'postgres',
  env = sandbox ? { PG_URL: PG_TEMPLATE } : {},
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

const writeDocs = (
  repo,
  {
    sliceSlug = 'demo-slice',
    specRel = 'docs/superpowers/specs/demo-design.md',
    planRel = `docs/superpowers/plans/${sliceSlug}.md`,
    specContent = '# Spec\n',
    planContent = '# Plan\n',
  } = {},
) => {
  writeFile(repo, specRel, specContent);
  writeFile(repo, planRel, planContent);
  return {
    specPath: specRel,
    planPath: planRel,
    specBytes: Buffer.from(specContent),
    planBytes: Buffer.from(planContent),
  };
};

const statePathsFor = (repo) =>
  resolveStatePaths(repo, { commonDir: getGitCommonDir(repo) });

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

const createFakePortproxy = ({ events = [], onSync, onClear } = {}) => {
  const api = {
    calls: [],
    isHelperInstalled: (args) => {
      api.calls.push({ name: 'isHelperInstalled', args });
      return { installed: true, versionMatches: true };
    },
    helperInstallHint: () =>
      'Run "node scripts/slice.mjs portproxy install" from an elevated terminal.',
    syncPortproxy: async (args) => {
      api.calls.push({ name: 'syncPortproxy', args });
      events.push('portproxy-sync');
      if (onSync) return onSync(args);
      return { ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules };
    },
    clearPortproxyRules: async (args) => {
      api.calls.push({ name: 'clearPortproxyRules', args });
      events.push('portproxy-clear');
      if (onClear) return onClear(args);
      return { ownerKey: 'owner', requestId: 2, ok: true, appliedRules: [] };
    },
  };
  return api;
};

const createFakeSandboxRuntime = ({
  calls,
  events = [],
  onStart,
  onWait,
  onStop,
  onAllocate,
  onRelease,
} = {}) => ({
  allocateSandbox: (args) => {
    calls.push({ name: 'allocateSandbox', args });
    events.push('allocate');
    if (onAllocate) return onAllocate(args);
    return realAllocateSandbox(args);
  },
  releaseSandboxAllocation: (args) => {
    calls.push({ name: 'releaseSandboxAllocation', args });
    events.push('release');
    if (onRelease) return onRelease(args);
    return realReleaseSandboxAllocation(args);
  },
  startSandbox: (args) => {
    calls.push({ name: 'startSandbox', args });
    events.push(`start:${String(args.sandboxRecord.ip)}`);
    if (onStart) return onStart(args);
    return { ...args.sandboxRecord, stackStatus: 'running' };
  },
  waitForHealth: (args) => {
    calls.push({ name: 'waitForHealth', args });
    events.push('health');
    if (onWait) return onWait(args);
    return args.sandboxRecord;
  },
  stopSandbox: (args) => {
    calls.push({ name: 'stopSandbox', args });
    events.push(`stop:${args.mode}`);
    if (onStop) return onStop(args);
    return {
      ...args.sandboxRecord,
      stackStatus: args.mode === 'volumes' ? 'destroyed' : 'stopped',
    };
  },
});

const setupActiveSlice = async (
  t,
  {
    sandbox = true,
    onFailed = 'containers',
    onVerifiedClosed = 'volumes',
    withSession = false,
    session,
    extraCommit = true,
    sliceId = SLICE_ID,
    docs: docsOverride,
    composeText = DEFAULT_COMPOSE,
    configOverrides = {},
  } = {},
) => {
  const config = makeConfig({
    sandbox,
    healthService: sandbox ? 'postgres' : null,
    env: sandbox ? { PG_URL: PG_TEMPLATE } : {},
    onVerifiedClosed,
    onFailed,
    ...configOverrides,
  });
  const repo = setupRepo(t, {
    config,
    files: sandbox ? { 'docker-compose.yml': composeText } : {},
  });
  const docs = docsOverride ?? writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-ops-home-');
  const statePaths = statePathsFor(repo);
  const sandboxCalls = [];
  const events = [];
  const sandboxApi = createFakeSandboxRuntime({ calls: sandboxCalls, events });
  const portproxy = createFakePortproxy({ events });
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
    sliceId,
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
  const started = await startSlice(startOptions);
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  let sliceTip = started.sliceBaseSha;
  if (extraCommit) {
    writeFile(worktreePath, 'work.txt', 'work\n');
    runGit(worktreePath, ['add', '--', 'work.txt']);
    runGit(worktreePath, ['commit', '-m', 'task work']);
    sliceTip = getBranchTip(worktreePath, `feat/${sliceId}`);
  }
  const record = readSlice(statePaths, sliceId);
  return {
    repo,
    docs,
    config,
    stateHome,
    statePaths,
    sandboxCalls,
    sandboxApi,
    portproxy,
    events,
    env,
    deps,
    writeSnapshots,
    worktreePath,
    sliceTip,
    integrationBaseSha,
    record,
    session: startOptions.session ?? null,
    sessionId: startOptions.sessionId ?? null,
  };
};

test('abortSlice with on_failed volumes returns the session to main first, tears down volumes, and keeps slice record, worktree, and branch', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, session, deps, events } = fixture;
  const callsBefore = fixture.sandboxCalls.length;
  const eventStart = events.length;
  const originalMove = session.onMove;
  session.onMove = (sessionId, directory, state) => {
    events.push(`session-move:${directory}:worktree=${fs.existsSync(worktreePath)}`);
    return originalMove(sessionId, directory, state);
  };

  const result = await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });

  assert.equal(result.phase, 'aborted');
  assert.equal(result.sessionId, null);
  assert.equal(result.pendingMove, null);
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.ok(readSlice(statePaths, SLICE_ID));
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), true);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});

  const stops = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    1,
  );

  const sessionEvents = events.slice(eventStart);
  const moveIndex = sessionEvents.findIndex((event) =>
    event.startsWith(`session-move:${path.resolve(repo)}:worktree=true`),
  );
  const stopIndex = sessionEvents.indexOf('stop:volumes');
  assert.ok(moveIndex >= 0, `events: ${sessionEvents.join(', ')}`);
  assert.ok(stopIndex > moveIndex, `events: ${sessionEvents.join(', ')}`);

  const statusRows = listStatus({ mainRoot: repo, sliceId: SLICE_ID, deps });
  assert.equal(statusRows.length, 1);
  assert.equal(statusRows[0].phase, 'aborted');
  assert.equal(statusRows[0].sandbox, null);

  const callsAfterAbort = fixture.sandboxCalls.length;
  const clearBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'clearPortproxyRules',
  ).length;
  const again = await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });
  assert.equal(again.phase, 'aborted');
  assert.equal(fixture.sandboxCalls.length, callsAfterAbort);
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    clearBefore,
  );
});

test('abortSlice with on_failed containers stops containers, clears portproxy, and keeps stopped sandbox record and allocation', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'containers',
    withSession: false,
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;

  const result = await abortSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(result.phase, 'aborted');
  assert.equal(result.sessionId, null);
  assert.equal(result.pendingMove, null);
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  const sandboxAfter = readSandbox(statePaths, SLICE_ID);
  assert.ok(sandboxAfter);
  assert.equal(sandboxAfter.stackStatus, 'stopped');
  assert.equal(sandboxAfter.ip, sandboxBefore.ip);
  assert.deepEqual(sandboxAfter.portMap, sandboxBefore.portMap);
  assert.ok(readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`]);

  const stops = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'containers');
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    1,
  );
  assert.equal(fixture.sandboxCalls.some((call) => call.name === 'releaseSandboxAllocation'), false);
});

test('abortSlice with on_failed none leaves the stack and portproxy running and keeps all records', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'none',
    withSession: false,
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const allocationBefore = readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`];
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyCallsBefore = fixture.portproxy.calls.length;

  const result = await abortSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(result.phase, 'aborted');
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  assert.equal(sandboxBefore.stackStatus, 'running');
  assert.deepEqual(
    readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`],
    allocationBefore,
  );
  assert.equal(
    fixture.sandboxCalls
      .slice(callsBefore)
      .some((call) => call.name === 'stopSandbox' || call.name === 'startSandbox'),
    false,
  );
  assert.equal(fixture.portproxy.calls.length, portproxyCallsBefore);

  const resumed = await resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });
  assert.equal(resumed.phase, 'active');
  assert.equal(resumed.pendingMove, null);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  assert.deepEqual(
    readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`],
    allocationBefore,
  );
  assert.equal(
    fixture.sandboxCalls
      .slice(callsBefore)
      .some((call) => call.name === 'stopSandbox' || call.name === 'startSandbox'),
    false,
  );
  assert.equal(
    fixture.portproxy.calls
      .slice(portproxyCallsBefore)
      .filter((call) => call.name === 'syncPortproxy').length,
    1,
  );
});

test('abortSlice blocks before destructive cleanup when the bound session cannot return to main and repeated abort resumes after confirmation', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, worktreePath, session, deps } = fixture;
  session.onMove = () => {
    throw new Error('host rejected move to main');
  };
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyCallsBefore = fixture.portproxy.calls.length;

  await assertSliceError(
    abortSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      deps,
    }),
    /session|main|abort/i,
  );

  const stuck = readSlice(statePaths, SLICE_ID);
  assert.equal(stuck.phase, 'aborted');
  assert.equal(stuck.sessionId, 'session-1');
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.ok(readSandbox(statePaths, SLICE_ID));
  assert.ok(readAllocations(fixture.stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`]);
  assert.equal(
    fixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );
  assert.equal(fixture.portproxy.calls.length, portproxyCallsBefore);

  session.onMove = (sessionId, directory, state) => {
    state.directory = directory;
  };
  const resumed = await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });
  assert.equal(resumed.phase, 'aborted');
  assert.equal(resumed.sessionId, null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(fixture.stateHome).allocations, {});
  assert.equal(
    fixture.sandboxCalls
      .slice(callsBefore)
      .filter((call) => call.name === 'stopSandbox')
      .length,
    1,
  );
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
});

test('resumeSlice after volumes abort allocates a fresh sandbox allocation, starts the stack, confirms the session move, and transitions to active', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session: fixture.session,
    deps,
  });
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});

  const session2 = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: (sessionId, directory, state) => {
      state.directory = directory;
    },
  });
  const callsBefore = fixture.sandboxCalls.length;
  const eventStart = fixture.events.length;
  const originalMove = session2.onMove;
  session2.onMove = (sessionId, directory, state) => {
    fixture.events.push(`session-move:${sessionId}:${directory}`);
    return originalMove(sessionId, directory, state);
  };

  const resumed = await resumeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-2',
    session: session2,
    deps,
  });

  assert.equal(resumed.phase, 'active');
  assert.equal(resumed.sessionId, 'session-2');
  assert.equal(resumed.pendingMove, null);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  const sandboxRecord = readSandbox(statePaths, SLICE_ID);
  assert.ok(sandboxRecord);
  assert.equal(sandboxRecord.stackStatus, 'running');
  assert.match(sandboxRecord.ip, /^127\.0\.0\.\d+$/);
  assert.ok(Number.isInteger(sandboxRecord.portMap['5432']));
  assert.ok(readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`]);
  assert.notEqual(readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`], null);
  assert.equal(
    fixture.sandboxCalls
      .slice(callsBefore)
      .filter((call) => call.name === 'allocateSandbox').length,
    1,
  );
  const starts = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.equal(
    fixture.sandboxCalls
      .slice(callsBefore)
      .filter((call) => call.name === 'waitForHealth').length,
    1,
  );
  const syncs = fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy');
  assert.equal(syncs.at(-1).args.rules.length, 1);
  assert.equal(syncs.at(-1).args.rules[0].listenPort, 5432);
  assert.deepEqual(
    session2.calls.filter((call) => call.op === 'move'),
    [{ op: 'move', sessionId: 'session-2', directory: worktreePath }],
  );
  const sessionEvents = fixture.events.slice(eventStart);
  const moveIndex = sessionEvents.findIndex((event) =>
    event.startsWith(`session-move:session-2:${worktreePath}`),
  );
  assert.ok(moveIndex >= 0, `events: ${sessionEvents.join(', ')}`);
});

test('resumeSlice after containers abort reuses the same sandbox allocation and ports and starts the stopped stack', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'containers',
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, session, deps } = fixture;
  const sandboxBeforeAbort = readSandbox(statePaths, SLICE_ID);
  const allocationBeforeAbort =
    readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`];
  await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });
  const stopped = readSandbox(statePaths, SLICE_ID);
  assert.equal(stopped.stackStatus, 'stopped');
  const callsBefore = fixture.sandboxCalls.length;

  const resumed = await resumeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });

  assert.equal(resumed.phase, 'active');
  assert.equal(resumed.sessionId, 'session-1');
  assert.equal(resumed.pendingMove, null);
  const running = readSandbox(statePaths, SLICE_ID);
  assert.ok(running);
  assert.equal(running.stackStatus, 'running');
  assert.equal(running.ip, sandboxBeforeAbort.ip);
  assert.deepEqual(running.portMap, sandboxBeforeAbort.portMap);
  assert.equal(running.projectName, sandboxBeforeAbort.projectName);
  assert.deepEqual(
    readAllocations(stateHome).allocations[`${repoHash(repo)}:${SLICE_ID}`],
    allocationBeforeAbort,
  );
  const calls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(calls.filter((call) => call.name === 'allocateSandbox').length, 0);
  const starts = calls.filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args.sandboxRecord.ip, stopped.ip);
  assert.deepEqual(starts[0].args.sandboxRecord.portMap, stopped.portMap);
  assert.equal(calls.filter((call) => call.name === 'waitForHealth').length, 1);
  assert.ok(session.state.directory === worktreePath);
  assert.equal(fs.existsSync(worktreePath), true);
});

test('resumeSlice fails closed on managed compose .env before allocation or stack start for fresh and reused sandboxes', async (t) => {
  for (const onFailed of ['volumes', 'containers']) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onFailed,
      withSession: true,
    });
    const { repo, statePaths, worktreePath, session, deps } = fixture;
    await abortSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      deps,
    });
    const sandboxBefore = readSandbox(statePaths, SLICE_ID);
    const sandboxCallsBefore = fixture.sandboxCalls.length;
    const portproxyMutationsBefore = fixture.portproxy.calls.filter((call) =>
      ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
    ).length;
    fs.writeFileSync(
      path.join(worktreePath, '.env'),
      'SOWA_HOST_PORT_5432=1\nLOOPBACK_IP=127.0.0.99\nOTHER_SECRET=do-not-leak\n',
    );

    await assertSliceError(
      resumeSlice({
        mainRoot: repo,
        sliceId: SLICE_ID,
        sessionId: 'session-1',
        session,
        deps,
      }),
      (err) => {
        assert.match(err.message, /SOWA_HOST_PORT_5432/);
        assert.doesNotMatch(err.message, /do-not-leak/);
        assert.deepEqual(err.details?.keys, ['SOWA_HOST_PORT_5432']);
        return true;
      },
      'COMPOSE_DOTENV_MANAGED_KEY',
    );

    assert.equal(fixture.sandboxCalls.length, sandboxCallsBefore);
    assert.equal(
      fixture.portproxy.calls.filter((call) =>
        ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
      ).length,
      portproxyMutationsBefore,
    );
    assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
    assert.equal(readSlice(statePaths, SLICE_ID).phase, 'aborted');
    assert.equal(session.state.directory, path.resolve(repo));
    fs.unlinkSync(path.join(worktreePath, '.env'));
  }
});

test('resumeSlice validates helper readiness and env templates before allocation or stack start', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, worktreePath, session, deps, config } = fixture;
  await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session,
    deps,
  });
  const callsBefore = fixture.sandboxCalls.length;

  const missingHelperDeps = {
    ...deps,
    portproxy: {
      ...fixture.portproxy,
      isHelperInstalled: () => ({
        installed: false,
        versionMatches: false,
        reason: 'helper missing',
      }),
    },
  };
  await assertSliceError(
    resumeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      deps: missingHelperDeps,
    }),
    /Portproxy helper/i,
    'PORTROXY_HELPER_MISSING',
  );
  assert.equal(fixture.sandboxCalls.length, callsBefore);

  const missingEnvDeps = { ...deps, env: {} };
  await assertSliceError(
    resumeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      deps: missingEnvDeps,
    }),
    /PG_PASS/,
  );
  assert.equal(fixture.sandboxCalls.length, callsBefore);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'aborted');
  assert.equal(fs.existsSync(worktreePath), true);
  assert.ok(config.sandbox.env.PG_URL.includes('${PG_PASS}'));
});

test('resumeSlice binds a different session only after directory confirmation and leaves pendingMove on mismatch', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const session2 = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: () => {},
  });

  const pending = await resumeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-2',
    session: session2,
    deps,
  });

  assert.equal(pending.phase, 'active');
  assert.equal(pending.sessionId, 'session-1');
  assert.deepEqual(pending.pendingMove, {
    sessionId: 'session-2',
    targetDirectory: worktreePath,
    reason: 'resume',
  });
  assert.deepEqual(readSlice(statePaths, SLICE_ID), pending);

  const blocked = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-2',
    directory: path.resolve(repo),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session: session2 },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.match(blocked.blocked, /resume|worktree|session/i);
  const stillPending = readSlice(statePaths, SLICE_ID);
  assert.equal(stillPending.phase, 'active');
  assert.equal(stillPending.sessionId, 'session-1');
  assert.deepEqual(stillPending.pendingMove, {
    sessionId: 'session-2',
    targetDirectory: worktreePath,
    reason: 'resume',
  });

  session2.state.directory = worktreePath;
  const confirmed = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-2',
    directory: worktreePath,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session: session2 },
  });
  assert.deepEqual(confirmed, {});
  const active = readSlice(statePaths, SLICE_ID);
  assert.equal(active.phase, 'active');
  assert.equal(active.sessionId, 'session-2');
  assert.equal(active.pendingMove, null);
  assert.equal(fs.existsSync(worktreePath), true);
});

test('resumeSlice persists pendingMove and keeps the phase on session move rejection or mismatch', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: false,
    withSession: true,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const rejecting = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: () => {
      throw new Error('move rejected by host');
    },
  });

  await assertSliceError(
    resumeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-2',
      session: rejecting,
      deps,
    }),
    /move|session|resume/i,
  );
  const afterReject = readSlice(statePaths, SLICE_ID);
  assert.equal(afterReject.phase, 'active');
  assert.equal(afterReject.sessionId, 'session-1');
  assert.deepEqual(afterReject.pendingMove, {
    sessionId: 'session-2',
    targetDirectory: worktreePath,
    reason: 'resume',
  });

  const mismatching = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: (sessionId, directory, state) => {
      state.directory = path.join(os.tmpdir(), 'sowa-resume-mismatch');
    },
  });
  await assertSliceError(
    resumeSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-3',
      session: mismatching,
      deps,
    }),
    /session|worktree|mismatch/i,
  );
  const afterMismatch = readSlice(statePaths, SLICE_ID);
  assert.equal(afterMismatch.phase, 'active');
  assert.equal(afterMismatch.sessionId, 'session-1');
  assert.deepEqual(afterMismatch.pendingMove, {
    sessionId: 'session-3',
    targetDirectory: worktreePath,
    reason: 'resume',
  });
});

test('resumeSlice is refused for closed slices and closeSlice is refused for aborted slices', async (t) => {
  const abortedFixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'none',
  });
  await abortSlice({
    mainRoot: abortedFixture.repo,
    sliceId: SLICE_ID,
    deps: abortedFixture.deps,
  });
  await assertSliceError(
    closeSlice({
      mainRoot: abortedFixture.repo,
      sliceId: SLICE_ID,
      env: abortedFixture.env,
      stateHome: abortedFixture.stateHome,
      deps: abortedFixture.deps,
    }),
    /phase|aborted/i,
    'SLICE_PHASE_UNSUPPORTED',
  );
  assert.equal(readSlice(abortedFixture.statePaths, SLICE_ID).phase, 'aborted');
  assert.equal(getHead(abortedFixture.repo), abortedFixture.integrationBaseSha);
  assert.equal(fs.existsSync(abortedFixture.worktreePath), true);

  const pendingFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
  });
  const closed = await closeSlice({
    mainRoot: pendingFixture.repo,
    sliceId: SLICE_ID,
    env: pendingFixture.env,
    stateHome: pendingFixture.stateHome,
    sessionId: 'session-1',
    session: pendingFixture.session,
    deps: pendingFixture.deps,
  });
  assert.equal(closed.phase, 'closed_pending_teardown');
  const callsBefore = pendingFixture.sandboxCalls.length;
  const sessionCallsBefore = pendingFixture.session.calls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: pendingFixture.repo,
      sliceId: SLICE_ID,
      env: pendingFixture.env,
      stateHome: pendingFixture.stateHome,
      deps: pendingFixture.deps,
    }),
    /phase|closed_pending_teardown/i,
    'SLICE_PHASE_UNSUPPORTED',
  );
  assert.equal(readSlice(pendingFixture.statePaths, SLICE_ID).phase, 'closed_pending_teardown');
  assert.equal(pendingFixture.sandboxCalls.length, callsBefore);
  assert.equal(pendingFixture.session.calls.length, sessionCallsBefore);
});

test('discardSlice refuses dirty worktrees without force and force destroys the unmerged slice, always using down -v', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'containers',
  });
  const { repo, statePaths, stateHome, worktreePath, deps } = fixture;
  writeFile(worktreePath, 'dirty.txt', 'uncommitted\n');
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyCallsBefore = fixture.portproxy.calls.length;

  await assertSliceError(
    discardSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome,
      deps,
    }),
    /dirty|force|clean/i,
    'WORKTREE_DIRTY',
  );
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(fixture.sandboxCalls.length, callsBefore);
  assert.equal(fixture.portproxy.calls.length, portproxyCallsBefore);

  const result = await discardSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    force: true,
    env: fixture.env,
    stateHome,
    deps,
  });
  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(repo), fixture.integrationBaseSha);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);
  const stops = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    1,
  );
});

test('discardSlice returns the bound session to main before removing worktree, branch, and records, and works on closed_pending_teardown', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, session, deps } = fixture;
  const closed = await closeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome,
    sessionId: 'session-1',
    session,
    deps,
  });
  assert.equal(closed.phase, 'closed_pending_teardown');
  assert.equal(closed.sessionId, null);
  assert.ok(readSandbox(statePaths, SLICE_ID));
  assert.equal(fs.existsSync(worktreePath), true);
  const eventStart = fixture.events.length;
  const callsBefore = fixture.sandboxCalls.length;
  const clearBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'clearPortproxyRules',
  ).length;
  const portproxySyncBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'syncPortproxy',
  ).length;
  const trackedPendingDeps = {
    ...deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        fixture.events.push(`remove-worktree:${sliceId}:worktree=${fs.existsSync(worktreePath)}`);
        return realRemoveWorktree(mainRoot, sliceId, options);
      },
    },
  };

  const result = await discardSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome,
    sessionId: 'session-1',
    session,
    deps: trackedPendingDeps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(getHead(repo), fixture.sliceTip);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);
  const stops = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'clearPortproxyRules').length,
    clearBefore + 1,
  );
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
    portproxySyncBefore,
  );
  const removeEvent = fixture.events
    .slice(eventStart)
    .find((event) => event.startsWith('remove-worktree:'));
  assert.equal(removeEvent, `remove-worktree:${SLICE_ID}:worktree=true`);

  const activeFixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'containers',
    withSession: true,
  });
  const activeSessionCallsBefore = activeFixture.session.calls.length;
  const activeEventStart = activeFixture.events.length;
  activeFixture.session.onMove = (sessionId, directory, state) => {
    activeFixture.events.push(
      `discard-direct-move:${directory}:worktree=${fs.existsSync(activeFixture.worktreePath)}`,
    );
    state.directory = directory;
  };
  const activeDeps = {
    ...activeFixture.deps,
    git: {
      removeWorktree: (mainRoot, sliceId, options) => {
        activeFixture.events.push(
          `discard-remove-worktree:${sliceId}:worktree=${fs.existsSync(activeFixture.worktreePath)}`,
        );
        return realRemoveWorktree(mainRoot, sliceId, options);
      },
    },
  };
  const direct = await discardSlice({
    mainRoot: activeFixture.repo,
    sliceId: SLICE_ID,
    env: activeFixture.env,
    stateHome: activeFixture.stateHome,
    sessionId: 'session-1',
    session: activeFixture.session,
    deps: activeDeps,
  });
  assert.deepEqual(direct, { deleted: true });
  assert.equal(getHead(activeFixture.repo), activeFixture.integrationBaseSha);
  assert.equal(fs.existsSync(activeFixture.worktreePath), false);
  assert.equal(branchExists(activeFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSandbox(activeFixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(activeFixture.stateHome).allocations, {});
  const activeMoveCalls = activeFixture.session.calls
    .slice(activeSessionCallsBefore)
    .filter((call) => call.op === 'move');
  assert.equal(activeMoveCalls.length, 1);
  assert.equal(path.resolve(activeMoveCalls[0].directory), path.resolve(activeFixture.repo));
  const activeEvents = activeFixture.events.slice(activeEventStart);
  const moveIndex = activeEvents.findIndex((event) =>
    event.startsWith(`discard-direct-move:${path.resolve(activeFixture.repo)}`),
  );
  const removeIndex = activeEvents.findIndex((event) =>
    event.startsWith(`discard-remove-worktree:${SLICE_ID}:worktree=true`),
  );
  assert.ok(moveIndex >= 0, `events: ${activeEvents.join(', ')}`);
  assert.ok(removeIndex > moveIndex, `events: ${activeEvents.join(', ')}`);
  const stopIndex = activeEvents.indexOf('stop:volumes');
  assert.ok(stopIndex > moveIndex, `events: ${activeEvents.join(', ')}`);
  const phases = activeFixture.writeSnapshots.map((record) => record.phase);
  assert.ok(phases.includes('discarding'));
});

test('destructive lifecycle operations refuse live session bindings when no session adapter is supplied', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyCallsBefore = fixture.portproxy.calls.length;

  await assertSliceError(
    abortSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps: {
        ...deps,
        session: undefined,
      },
    }),
    /session|adapter/i,
    'SESSION_ADAPTER_REQUIRED',
  );
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(worktreePath), true);

  await assertSliceError(
    discardSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      force: true,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps: {
        ...deps,
        session: undefined,
      },
    }),
    /session|adapter/i,
    'SESSION_ADAPTER_REQUIRED',
  );
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(fixture.sandboxCalls.length, callsBefore);
  assert.equal(fixture.portproxy.calls.length, portproxyCallsBefore);
});

test('recoverSlice rolls back starting and rolling_back slices idempotently and never deletes the worktree before session confirmation', async (t) => {
  const startingFixture = await setupActiveSlice(t, { sandbox: false, extraCommit: false });
  writeSlice(startingFixture.statePaths, SLICE_ID, {
    ...startingFixture.record,
    phase: 'starting',
    pendingMove: null,
    sliceBaseSha: null,
    cleanup: {},
  });
  const startingResult = await recoverSlice({
    mainRoot: startingFixture.repo,
    sliceId: SLICE_ID,
    env: {},
    stateHome: startingFixture.stateHome,
    deps: startingFixture.deps,
  });
  assert.deepEqual(startingResult, { deleted: true });
  assert.equal(fs.existsSync(startingFixture.worktreePath), false);
  assert.equal(branchExists(startingFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(startingFixture.statePaths, SLICE_ID), null);
  assert.equal(
    fs.existsSync(startingFixture.statePaths.docsBackupDir(SLICE_ID)),
    false,
  );
  assert.deepEqual(readBytes(startingFixture.repo, startingFixture.docs.specPath), startingFixture.docs.specBytes);
  assert.deepEqual(readBytes(startingFixture.repo, startingFixture.docs.planPath), startingFixture.docs.planBytes);
  await assertSliceError(
    recoverSlice({
      mainRoot: startingFixture.repo,
      sliceId: SLICE_ID,
      env: {},
      stateHome: startingFixture.stateHome,
      deps: startingFixture.deps,
    }),
    /does not exist/i,
    'SLICE_NOT_FOUND',
  );

  const rollingFixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  writeSlice(rollingFixture.statePaths, SLICE_ID, {
    ...rollingFixture.record,
    phase: 'rolling_back',
    pendingMove: {
      sessionId: 'session-1',
      targetDirectory: path.resolve(rollingFixture.repo),
      reason: 'rollback',
    },
    cleanup: { rollback: { step: 'session_return', sessionConfirmed: false } },
  });
  rollingFixture.session.onMove = () => {
    throw new Error('session stuck');
  };
  const callsBefore = rollingFixture.sandboxCalls.length;
  await assertSliceError(
    recoverSlice({
      mainRoot: rollingFixture.repo,
      sliceId: SLICE_ID,
      session: rollingFixture.session,
      env: rollingFixture.env,
      stateHome: rollingFixture.stateHome,
      deps: rollingFixture.deps,
    }),
    /session|main|rollback/i,
  );
  assert.equal(fs.existsSync(rollingFixture.worktreePath), true);
  assert.equal(branchExists(rollingFixture.repo, `feat/${SLICE_ID}`), true);
  const stuckRecord = readSlice(rollingFixture.statePaths, SLICE_ID);
  assert.equal(stuckRecord.phase, 'rolling_back');
  assert.equal(
    rollingFixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );

  rollingFixture.session.onMove = (sessionId, directory, state) => {
    state.directory = directory;
  };
  const rolledBack = await recoverSlice({
    mainRoot: rollingFixture.repo,
    sliceId: SLICE_ID,
    session: rollingFixture.session,
    env: rollingFixture.env,
    stateHome: rollingFixture.stateHome,
    deps: rollingFixture.deps,
  });
  assert.deepEqual(rolledBack, { deleted: true });
  assert.equal(fs.existsSync(rollingFixture.worktreePath), false);
  assert.equal(branchExists(rollingFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(rollingFixture.statePaths, SLICE_ID), null);
  assert.equal(readSandbox(rollingFixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(rollingFixture.stateHome).allocations, {});
  assert.equal(
    rollingFixture.sandboxCalls
      .slice(callsBefore)
      .filter((call) => call.name === 'stopSandbox')
      .length,
    1,
  );
});

test('recoverSlice confirms awaiting_session_move as active or rolls back a mismatch with the session returned to main first', async (t) => {
  const confirmedFixture = await setupActiveSlice(t, {
    sandbox: false,
    withSession: true,
  });
  writeSlice(confirmedFixture.statePaths, SLICE_ID, {
    ...confirmedFixture.record,
    phase: 'awaiting_session_move',
    pendingMove: {
      sessionId: 'session-1',
      targetDirectory: confirmedFixture.worktreePath,
      reason: 'start',
    },
  });
  const confirmed = await recoverSlice({
    mainRoot: confirmedFixture.repo,
    sliceId: SLICE_ID,
    session: confirmedFixture.session,
    env: {},
    stateHome: confirmedFixture.stateHome,
    deps: confirmedFixture.deps,
  });
  assert.equal(confirmed.phase, 'active');
  assert.equal(confirmed.pendingMove, null);
  assert.equal(fs.existsSync(confirmedFixture.worktreePath), true);

  const mismatchFixture = await setupActiveSlice(t, {
    sandbox: false,
    withSession: true,
  });
  writeSlice(mismatchFixture.statePaths, SLICE_ID, {
    ...mismatchFixture.record,
    phase: 'awaiting_session_move',
    pendingMove: {
      sessionId: 'session-1',
      targetDirectory: mismatchFixture.worktreePath,
      reason: 'start',
    },
  });
  const events = [];
  mismatchFixture.session.state.directory = path.join(os.tmpdir(), 'sowa-awaiting-mismatch');
  mismatchFixture.session.onMove = (sessionId, directory, state) => {
    events.push(`move:${directory}:worktree=${fs.existsSync(mismatchFixture.worktreePath)}`);
    state.directory = directory;
  };
  mismatchFixture.session.onGetDirectory = (sessionId, state) => state.directory;
  const rolled = await recoverSlice({
    mainRoot: mismatchFixture.repo,
    sliceId: SLICE_ID,
    session: mismatchFixture.session,
    env: {},
    stateHome: mismatchFixture.stateHome,
    deps: mismatchFixture.deps,
  });
  assert.deepEqual(rolled, { deleted: true });
  assert.equal(
    events.some((event) =>
      event.startsWith(`move:${path.resolve(mismatchFixture.repo)}:worktree=true`),
    ),
    true,
  );
  assert.equal(fs.existsSync(mismatchFixture.worktreePath), false);
  assert.equal(branchExists(mismatchFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(mismatchFixture.statePaths, SLICE_ID), null);
});

test('recoverSlice continues closing phases, detects completed merges, and leaves aborted slices unchanged', async (t) => {
  const closingFixture = await setupActiveSlice(t, { sandbox: true });
  let stopAttempts = 0;
  const flakySandbox = {
    ...closingFixture.sandboxApi,
    stopSandbox: (args) => {
      stopAttempts += 1;
      closingFixture.sandboxCalls.push({ name: 'stopSandbox', args });
      if (stopAttempts === 1) throw new Error('podman compose down failed');
      return { ...args.sandboxRecord, stackStatus: 'destroyed' };
    },
  };
  const closeDeps = { ...closingFixture.deps, sandbox: flakySandbox };
  await assertSliceError(
    closeSlice({
      mainRoot: closingFixture.repo,
      sliceId: SLICE_ID,
      env: closingFixture.env,
      stateHome: closingFixture.stateHome,
      deps: closeDeps,
    }),
    /stop|sandbox|down|failed/i,
  );
  assert.equal(readSlice(closingFixture.statePaths, SLICE_ID).phase, 'closing_cleanup');
  const recoverDeps = {
    ...closingFixture.deps,
    sandbox: flakySandbox,
    git: {
      mergeFastForward: () => {
        throw new Error('mergeFastForward must not run during recovery');
      },
    },
  };
  const recovered = await recoverSlice({
    mainRoot: closingFixture.repo,
    sliceId: SLICE_ID,
    env: closingFixture.env,
    stateHome: closingFixture.stateHome,
    deps: recoverDeps,
  });
  assert.deepEqual(recovered, { deleted: true });
  assert.equal(stopAttempts, 2);
  assert.equal(getHead(closingFixture.repo), closingFixture.sliceTip);
  assert.equal(fs.existsSync(closingFixture.worktreePath), false);
  assert.equal(branchExists(closingFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(closingFixture.statePaths, SLICE_ID), null);
  assert.equal(readSandbox(closingFixture.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(closingFixture.stateHome).allocations, {});

  const mergeFixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  runGit(mergeFixture.repo, ['merge', '--ff-only', `feat/${SLICE_ID}`]);
  assert.equal(getHead(mergeFixture.repo), mergeFixture.sliceTip);
  mergeFixture.session.onMove = () => {};
  const blockedMerge = await recoverSlice({
    mainRoot: mergeFixture.repo,
    sliceId: SLICE_ID,
    session: mergeFixture.session,
    env: mergeFixture.env,
    stateHome: mergeFixture.stateHome,
    deps: {
      ...mergeFixture.deps,
      git: {
        mergeFastForward: () => {
          throw new Error('mergeFastForward must not run during active recovery');
        },
      },
    },
  });
  assert.equal(blockedMerge.phase, 'closing_return_session');
  assert.deepEqual(blockedMerge.pendingMove, {
    sessionId: 'session-1',
    targetDirectory: path.resolve(mergeFixture.repo),
    reason: 'close',
  });
  assert.equal(fs.existsSync(mergeFixture.worktreePath), true);
  assert.equal(branchExists(mergeFixture.repo, `feat/${SLICE_ID}`), true);
  assert.ok(readSlice(mergeFixture.statePaths, SLICE_ID));
  assert.equal(blockedMerge.mergedSha, mergeFixture.sliceTip);

  mergeFixture.session.onMove = (sessionId, directory, state) => {
    state.directory = directory;
  };
  const finalizedMerge = await recoverSlice({
    mainRoot: mergeFixture.repo,
    sliceId: SLICE_ID,
    session: mergeFixture.session,
    env: mergeFixture.env,
    stateHome: mergeFixture.stateHome,
    deps: mergeFixture.deps,
  });
  assert.deepEqual(finalizedMerge, { deleted: true });
  assert.equal(fs.existsSync(mergeFixture.worktreePath), false);
  assert.equal(branchExists(mergeFixture.repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(mergeFixture.statePaths, SLICE_ID), null);
  assert.equal(readSandbox(mergeFixture.statePaths, SLICE_ID), null);

  const divergedFixture = await setupActiveSlice(t, { sandbox: false });
  writeFile(divergedFixture.repo, 'diverged.txt', 'x\n');
  commitAll(divergedFixture.repo, 'move main');
  await assertSliceError(
    recoverSlice({
      mainRoot: divergedFixture.repo,
      sliceId: SLICE_ID,
      env: {},
      stateHome: divergedFixture.stateHome,
      deps: divergedFixture.deps,
    }),
    /diverged|main/i,
  );
  assert.equal(readSlice(divergedFixture.statePaths, SLICE_ID).phase, 'active');
  assert.equal(fs.existsSync(divergedFixture.worktreePath), true);

  const abortedFixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'containers',
  });
  await abortSlice({
    mainRoot: abortedFixture.repo,
    sliceId: SLICE_ID,
    deps: abortedFixture.deps,
  });
  const sandboxBefore = readSandbox(abortedFixture.statePaths, SLICE_ID);
  const callsBefore = abortedFixture.sandboxCalls.length;
  const portproxyCallsBefore = abortedFixture.portproxy.calls.length;
  const stable = await recoverSlice({
    mainRoot: abortedFixture.repo,
    sliceId: SLICE_ID,
    env: abortedFixture.env,
    stateHome: abortedFixture.stateHome,
    deps: abortedFixture.deps,
  });
  assert.equal(stable.phase, 'aborted');
  assert.deepEqual(readSandbox(abortedFixture.statePaths, SLICE_ID), sandboxBefore);
  assert.equal(abortedFixture.sandboxCalls.length, callsBefore);
  assert.equal(abortedFixture.portproxy.calls.length, portproxyCallsBefore);
  assert.equal(fs.existsSync(abortedFixture.worktreePath), true);
});

test('recoverSlice completes interrupted discard cleanup with session confirmation and retries failed sandbox teardown', async (t) => {
  const stuckFixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, session, deps } = stuckFixture;
  session.onMove = () => {
    throw new Error('move rejected');
  };
  const callsBefore = stuckFixture.sandboxCalls.length;
  await assertSliceError(
    discardSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      env: stuckFixture.env,
      stateHome,
      deps,
    }),
    /session|main|discard/i,
  );
  const stuck = readSlice(statePaths, SLICE_ID);
  assert.equal(stuck.phase, 'discarding');
  assert.deepEqual(stuck.pendingMove, {
    sessionId: 'session-1',
    targetDirectory: path.resolve(repo),
    reason: 'discard',
  });
  assert.equal(fs.existsSync(worktreePath), true);
  assert.ok(readSandbox(statePaths, SLICE_ID));
  assert.equal(
    stuckFixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );

  const blockedRecover = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: worktreePath,
    env: stuckFixture.env,
    stateHome,
    deps: { ...deps, session },
  });
  assert.ok(typeof blockedRecover.blocked === 'string' && blockedRecover.blocked.length > 0);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'discarding');

  session.onMove = (sessionId, directory, state) => {
    state.directory = directory;
  };
  const events = [];
  const originalMove = session.onMove;
  session.onMove = (sessionId, directory, state) => {
    events.push(`move:${directory}:worktree=${fs.existsSync(worktreePath)}`);
    return originalMove(sessionId, directory, state);
  };
  let stopAttempts = 0;
  const flakySandbox = {
    ...stuckFixture.sandboxApi,
    stopSandbox: (args) => {
      stopAttempts += 1;
      stuckFixture.sandboxCalls.push({ name: 'stopSandbox', args });
      events.push(`stop:${args.mode}:worktree=${fs.existsSync(worktreePath)}`);
      if (stopAttempts === 1) throw new Error('down -v failed');
      return { ...args.sandboxRecord, stackStatus: 'destroyed' };
    },
  };
  const recoverDeps = { ...deps, session, sandbox: flakySandbox };
  await assertSliceError(
    recoverSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      session,
      env: stuckFixture.env,
      stateHome,
      deps: recoverDeps,
    }),
    /stop|sandbox|down|failed/i,
  );
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'discarding');
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(stuckFixture.writeSnapshots.some((record) => record.phase === 'discarding'), true);

  const deleted = await recoverSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    session,
    env: stuckFixture.env,
    stateHome,
    deps: recoverDeps,
  });
  assert.deepEqual(deleted, { deleted: true });
  assert.equal(stopAttempts, 2);
  assert.equal(getHead(repo), stuckFixture.integrationBaseSha);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(SLICE_ID)), false);
  const moveIndex = events.findIndex((event) => event.startsWith(`move:${path.resolve(repo)}`));
  const stopIndex = events.findIndex((event) => event.startsWith('stop:volumes'));
  assert.ok(moveIndex >= 0, `events: ${events.join(', ')}`);
  assert.ok(stopIndex > moveIndex, `events: ${events.join(', ')}`);
});

test('recoverSlice finalizes closing_remove_worktree after a crash in docs backup deletion', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: false });
  let failDelete = true;
  const deps = {
    ...fixture.deps,
    git: {
      deleteDocsBackup: (backupDir) => {
        if (failDelete) {
          failDelete = false;
          throw new Error('backup delete failed');
        }
        fs.rmSync(backupDir, { recursive: true, force: true });
      },
    },
  };
  await assertSliceError(
    closeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      env: fixture.env,
      stateHome: fixture.stateHome,
      deps,
    }),
    /backup|delete|close/i,
  );
  const crashed = readSlice(fixture.statePaths, SLICE_ID);
  assert.equal(crashed.phase, 'closing_remove_worktree');
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  const recovered = await recoverSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps,
  });
  assert.deepEqual(recovered, { deleted: true });
  assert.equal(readSlice(fixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
});

test('listStatus lists all live slices and reports detail rows with the exact status fields', async (t) => {
  const config = makeConfig({
    sandbox: true,
    healthService: 'postgres',
    env: { PG_URL: PG_TEMPLATE },
  });
  const repo = setupRepo(t, {
    config,
    files: { 'docker-compose.yml': DEFAULT_COMPOSE },
  });
  const stateHome = makeTempDir(t, 'sowa-ops-home-');
  const sandboxCalls = [];
  const sandboxApi = createFakeSandboxRuntime({ calls: sandboxCalls });
  const portproxy = createFakePortproxy();
  const env = { PG_PASS: 'secret-value' };
  const deps = {
    env,
    stateHome,
    now: () => FIXED_MS,
    sandboxDeps: { probeIp: () => true, probePort: () => true, now: () => FIXED_MS },
    sandbox: sandboxApi,
    portproxy,
  };
  const firstDocs = writeDocs(repo);
  const first = await startSlice({
    mainRoot: repo,
    specPath: firstDocs.specPath,
    planPath: firstDocs.planPath,
    sliceId: 'slice-one',
    env,
    stateHome,
    deps,
  });
  const secondDocs = writeDocs(repo, {
    sliceSlug: 'slice-two',
    specRel: 'docs/superpowers/specs/two-design.md',
    planRel: 'docs/superpowers/plans/slice-two.md',
  });
  const second = await startSlice({
    mainRoot: repo,
    specPath: secondDocs.specPath,
    planPath: secondDocs.planPath,
    sliceId: 'slice-two',
    env,
    stateHome,
    deps,
  });

  const rows = listStatus({ mainRoot: repo, deps });
  assert.equal(Array.isArray(rows), true);
  assert.deepEqual(rows.map((row) => row.sliceId), ['slice-one', 'slice-two']);
  const expectedKeys = [
    'branch',
    'integrationBaseSha',
    'pendingMove',
    'phase',
    'sandbox',
    'sliceBaseSha',
    'sliceId',
    'worktreePath',
  ];
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), expectedKeys);
    assert.equal(row.phase, 'active');
    assert.equal(row.pendingMove, null);
    assert.equal(row.integrationBaseSha, first.integrationBaseSha);
    assert.match(row.branch, /^feat\/slice-/);
    assert.match(row.sliceBaseSha, /^[0-9a-f]{40,64}$/);
    assert.equal(row.sandbox.stackStatus, 'running');
    assert.match(row.sandbox.ip, /^127\.0\.0\.\d+$/);
    assert.ok(Number.isInteger(row.sandbox.portMap['5432']));
    assert.equal(path.resolve(row.worktreePath), path.resolve(repo, '.worktrees', row.sliceId));
  }
  assert.equal(rows[0].branch, 'feat/slice-one');
  assert.equal(rows[1].branch, 'feat/slice-two');
  assert.notEqual(rows[0].sandbox.ip, rows[1].sandbox.ip);
  assert.equal(rows[0].sliceBaseSha, first.sliceBaseSha);
  assert.equal(rows[1].sliceBaseSha, second.sliceBaseSha);

  const detail = listStatus({ mainRoot: repo, sliceId: 'slice-two', deps });
  assert.equal(detail.length, 1);
  assert.deepEqual(detail[0], rows[1]);
  assert.throws(
    () => listStatus({ mainRoot: repo, sliceId: 'missing-slice', deps }),
    (err) => err instanceof SliceError && /does not exist/i.test(err.message),
  );
});

test('handleSessionBoundary completes a pending resume from an aborted slice only after worktree confirmation', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  await abortSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-1',
    session: fixture.session,
    deps,
  });
  const session2 = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: () => {},
  });
  const pending = await resumeSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    sessionId: 'session-2',
    session: session2,
    deps,
  });
  assert.equal(pending.phase, 'aborted');
  assert.equal(pending.sessionId, null);
  assert.deepEqual(pending.pendingMove, {
    sessionId: 'session-2',
    targetDirectory: worktreePath,
    reason: 'resume',
  });
  const blocked = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-2',
    directory: path.resolve(repo),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session: session2 },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'aborted');
  assert.equal(fs.existsSync(worktreePath), true);

  session2.state.directory = worktreePath;
  const confirmed = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-2',
    directory: worktreePath,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session: session2 },
  });
  assert.deepEqual(confirmed, {});
  const active = readSlice(statePaths, SLICE_ID);
  assert.equal(active.phase, 'active');
  assert.equal(active.sessionId, 'session-2');
  assert.equal(active.pendingMove, null);
});

test('handleSessionBoundary blocks active directory mismatch without rolling back active work', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  const { repo, statePaths, worktreePath, session, deps } = fixture;
  const movesBefore = session.calls.filter((call) => call.op === 'move').length;
  const callsBefore = fixture.sandboxCalls.length;
  const blocked = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: path.join(os.tmpdir(), 'sowa-active-mismatch'),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.match(blocked.blocked, /resume|abort|worktree/i);
  const record = readSlice(statePaths, SLICE_ID);
  assert.equal(record.phase, 'active');
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.pendingMove, null);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), true);
  assert.equal(
    session.calls.filter((call) => call.op === 'move').length,
    movesBefore,
  );
  assert.equal(fixture.sandboxCalls.length, callsBefore);
});

test('handleSessionBoundary auto-rolls back awaiting_session_move mismatch and completes rollback only from main', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: false,
    withSession: true,
  });
  fixture.session.onMove = () => {
    throw new Error('move rejected');
  };
  writeSlice(fixture.statePaths, SLICE_ID, {
    ...fixture.record,
    phase: 'awaiting_session_move',
    pendingMove: {
      sessionId: 'session-1',
      targetDirectory: fixture.worktreePath,
      reason: 'start',
    },
  });
  const blocked = await handleSessionBoundary({
    mainRoot: fixture.repo,
    sessionId: 'session-1',
    directory: path.join(os.tmpdir(), 'sowa-awaiting-other'),
    env: {},
    stateHome: fixture.stateHome,
    deps: { ...fixture.deps, session: fixture.session },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.equal(fs.existsSync(fixture.worktreePath), true);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'rolling_back');
});

test('handleSessionBoundary completes rollback and discard only after the directory is confirmed in main', async (t) => {
  const rollingFixture = await setupActiveSlice(t, {
    sandbox: false,
    withSession: true,
  });
  writeSlice(rollingFixture.statePaths, SLICE_ID, {
    ...rollingFixture.record,
    phase: 'rolling_back',
    pendingMove: {
      sessionId: 'session-1',
      targetDirectory: path.resolve(rollingFixture.repo),
      reason: 'rollback',
    },
    cleanup: { rollback: { step: 'session_return', sessionConfirmed: false } },
  });
  rollingFixture.session.onMove = () => {
    throw new Error('move rejected');
  };
  const rollingBlocked = await handleSessionBoundary({
    mainRoot: rollingFixture.repo,
    sessionId: 'session-1',
    directory: rollingFixture.worktreePath,
    env: {},
    stateHome: rollingFixture.stateHome,
    deps: { ...rollingFixture.deps, session: rollingFixture.session },
  });
  assert.ok(typeof rollingBlocked.blocked === 'string' && rollingBlocked.blocked.length > 0);
  assert.equal(fs.existsSync(rollingFixture.worktreePath), true);
  assert.equal(branchExists(rollingFixture.repo, `feat/${SLICE_ID}`), true);
  assert.equal(readSlice(rollingFixture.statePaths, SLICE_ID).phase, 'rolling_back');

  const rollingDone = await handleSessionBoundary({
    mainRoot: rollingFixture.repo,
    sessionId: 'session-1',
    directory: path.resolve(rollingFixture.repo),
    env: {},
    stateHome: rollingFixture.stateHome,
    deps: { ...rollingFixture.deps, session: rollingFixture.session },
  });
  assert.deepEqual(rollingDone, {});
  assert.equal(readSlice(rollingFixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(rollingFixture.worktreePath), false);
  assert.equal(branchExists(rollingFixture.repo, `feat/${SLICE_ID}`), false);

  const discardFixture = await setupActiveSlice(t, {
    sandbox: true,
    withSession: true,
  });
  const { repo, statePaths, stateHome, worktreePath, session, deps } = discardFixture;
  session.onMove = () => {
    throw new Error('move rejected');
  };
  const callsBefore = discardFixture.sandboxCalls.length;
  await assertSliceError(
    discardSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      env: discardFixture.env,
      stateHome,
      deps,
    }),
    /session|discard|main/i,
  );
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'discarding');
  const discardBlocked = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: worktreePath,
    env: discardFixture.env,
    stateHome,
    deps: { ...deps, session },
  });
  assert.ok(typeof discardBlocked.blocked === 'string' && discardBlocked.blocked.length > 0);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(
    discardFixture.sandboxCalls.slice(callsBefore).some((call) => call.name === 'stopSandbox'),
    false,
  );
  const discardDone = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: path.resolve(repo),
    env: discardFixture.env,
    stateHome,
    deps: { ...deps, session },
  });
  assert.deepEqual(discardDone, {});
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, `feat/${SLICE_ID}`), false);
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(
    discardFixture.sandboxCalls
      .slice(callsBefore)
      .filter((call) => call.name === 'stopSandbox')
      .length,
    1,
  );
});

test('handleSessionBoundary blocks an aborted slice whose bound session is not in main without deleting the worktree', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    withSession: true,
  });
  const { repo, statePaths, worktreePath, session, deps } = fixture;
  session.onMove = () => {
    throw new Error('move rejected');
  };
  await assertSliceError(
    abortSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session,
      deps,
    }),
    /session|main|abort/i,
  );
  const blocked = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: worktreePath,
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session },
  });
  assert.ok(typeof blocked.blocked === 'string' && blocked.blocked.length > 0);
  assert.equal(fs.existsSync(worktreePath), true);
  const record = readSlice(statePaths, SLICE_ID);
  assert.equal(record.phase, 'aborted');
  assert.equal(record.sessionId, 'session-1');

  const mainBoundary = await handleSessionBoundary({
    mainRoot: repo,
    sessionId: 'session-1',
    directory: path.resolve(repo),
    env: fixture.env,
    stateHome: fixture.stateHome,
    deps: { ...deps, session },
  });
  assert.deepEqual(mainBoundary, {});
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'aborted');
});

const stripSandboxDerivedComposeFile = (statePaths, sliceId) => {
  const current = readSandbox(statePaths, sliceId);
  const { derivedComposeFile: _removedDerived, ...rest } = current;
  writeSandbox(statePaths, sliceId, rest);
  return rest;
};

test('resumeSlice fails closed with COMPOSE_DERIVED_RECORD_MISSING when a standard compose has no derived compose record', async (t) => {
  const assertResumeFailsWithoutStackCalls = async (fixture) => {
    const callsBefore = fixture.sandboxCalls.length;
    await assertSliceError(
      resumeSlice({
        mainRoot: fixture.repo,
        sliceId: SLICE_ID,
        deps: fixture.deps,
      }),
      /derived|compose|resume/i,
      'COMPOSE_DERIVED_RECORD_MISSING',
    );
    const newCalls = fixture.sandboxCalls.slice(callsBefore).map((call) => call.name);
    assert.equal(newCalls.includes('allocateSandbox'), false);
    assert.equal(newCalls.includes('startSandbox'), false);
    assert.equal(newCalls.includes('waitForHealth'), false);
  };

  const stopped = await setupActiveSlice(t, {
    sandbox: true,
    composeText: STANDARD_COMPOSE,
  });
  await abortSlice({
    mainRoot: stopped.repo,
    sliceId: SLICE_ID,
    deps: stopped.deps,
  });
  const stoppedSandbox = stripSandboxDerivedComposeFile(stopped.statePaths, SLICE_ID);
  await assertResumeFailsWithoutStackCalls(stopped);
  assert.deepEqual(readSandbox(stopped.statePaths, SLICE_ID), stoppedSandbox);
  assert.equal(readSlice(stopped.statePaths, SLICE_ID).phase, 'aborted');

  const containerOnly = await setupActiveSlice(t, {
    sandbox: true,
    composeText: CONTAINER_NAME_ONLY_COMPOSE,
  });
  await abortSlice({
    mainRoot: containerOnly.repo,
    sliceId: SLICE_ID,
    deps: containerOnly.deps,
  });
  stripSandboxDerivedComposeFile(containerOnly.statePaths, SLICE_ID);
  await assertResumeFailsWithoutStackCalls(containerOnly);
  assert.equal(readSlice(containerOnly.statePaths, SLICE_ID).phase, 'aborted');

  const destroyed = await setupActiveSlice(t, {
    sandbox: true,
    composeText: STANDARD_COMPOSE,
  });
  writeSlice(destroyed.statePaths, SLICE_ID, {
    ...readSlice(destroyed.statePaths, SLICE_ID),
    phase: 'aborted',
  });
  writeSandbox(destroyed.statePaths, SLICE_ID, {
    ...readSandbox(destroyed.statePaths, SLICE_ID),
    stackStatus: 'destroyed',
  });
  await assertResumeFailsWithoutStackCalls(destroyed);
  assert.equal(readSandbox(destroyed.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(destroyed.stateHome).allocations, {});
  assert.equal(readSlice(destroyed.statePaths, SLICE_ID).phase, 'aborted');

  const absent = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  await abortSlice({
    mainRoot: absent.repo,
    sliceId: SLICE_ID,
    deps: absent.deps,
  });
  assert.equal(readSandbox(absent.statePaths, SLICE_ID), null);
  assert.deepEqual(readAllocations(absent.stateHome).allocations, {});
  await assertResumeFailsWithoutStackCalls(absent);
  assert.equal(readSandbox(absent.statePaths, SLICE_ID), null);
  assert.equal(readSlice(absent.statePaths, SLICE_ID).phase, 'aborted');
});

test('resumeSlice keeps legacy tokenized compose compatible without a derived compose record including literal container_name', async (t) => {
  const assertLegacyResume = async (fixture, { expectAllocate }) => {
    const callsBefore = fixture.sandboxCalls.length;
    const resumed = await resumeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: fixture.deps,
    });
    assert.equal(resumed.phase, 'active');
    const newCalls = fixture.sandboxCalls.slice(callsBefore);
    const allocates = newCalls.filter((call) => call.name === 'allocateSandbox');
    const starts = newCalls.filter((call) => call.name === 'startSandbox');
    assert.equal(allocates.length, expectAllocate ? 1 : 0);
    assert.equal(starts.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(starts[0].args.sandboxRecord, 'derivedComposeFile'),
      false,
    );
    assert.equal(starts[0].args.sandboxRecord.composeFile, 'docker-compose.yml');
    const running = readSandbox(fixture.statePaths, SLICE_ID);
    assert.equal(running.stackStatus, 'running');
    assert.equal(running.composeFile, 'docker-compose.yml');
    assert.equal(
      Object.prototype.hasOwnProperty.call(running, 'derivedComposeFile'),
      false,
    );
  };

  const stoppedLegacy = await setupActiveSlice(t, { sandbox: true });
  await abortSlice({
    mainRoot: stoppedLegacy.repo,
    sliceId: SLICE_ID,
    deps: stoppedLegacy.deps,
  });
  stripSandboxDerivedComposeFile(stoppedLegacy.statePaths, SLICE_ID);
  await assertLegacyResume(stoppedLegacy, { expectAllocate: false });

  const stoppedContainerName = await setupActiveSlice(t, {
    sandbox: true,
    composeText: LEGACY_CONTAINER_NAME_COMPOSE,
  });
  await abortSlice({
    mainRoot: stoppedContainerName.repo,
    sliceId: SLICE_ID,
    deps: stoppedContainerName.deps,
  });
  stripSandboxDerivedComposeFile(stoppedContainerName.statePaths, SLICE_ID);
  await assertLegacyResume(stoppedContainerName, { expectAllocate: false });

  const freshContainerName = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
    composeText: LEGACY_CONTAINER_NAME_COMPOSE,
  });
  await abortSlice({
    mainRoot: freshContainerName.repo,
    sliceId: SLICE_ID,
    deps: freshContainerName.deps,
  });
  assert.equal(readSandbox(freshContainerName.statePaths, SLICE_ID), null);
  await assertLegacyResume(freshContainerName, { expectAllocate: true });
});

test('resumeSlice .env preflight allows LOOPBACK_IP and non-interpolated COMPOSE_PROJECT_NAME and rejects interpolated COMPOSE_PROJECT_NAME', async (t) => {
  const allowed = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
  });
  await abortSlice({
    mainRoot: allowed.repo,
    sliceId: SLICE_ID,
    deps: allowed.deps,
  });
  assert.equal(readSandbox(allowed.statePaths, SLICE_ID), null);
  writeFile(
    allowed.worktreePath,
    '.env',
    'LOOPBACK_IP=127.0.0.99\nCOMPOSE_PROJECT_NAME=custom-name\nOTHER_KEY=ok\n',
  );
  const allowedResult = await resumeSlice({
    mainRoot: allowed.repo,
    sliceId: SLICE_ID,
    deps: allowed.deps,
  });
  assert.equal(allowedResult.phase, 'active');
  assert.equal(readSandbox(allowed.statePaths, SLICE_ID).stackStatus, 'running');
  assert.equal(
    fs.readFileSync(path.join(allowed.worktreePath, '.env'), 'utf8'),
    'LOOPBACK_IP=127.0.0.99\nCOMPOSE_PROJECT_NAME=custom-name\nOTHER_KEY=ok\n',
  );

  const interpolatedCompose = [
    'services:',
    '  postgres:',
    '    image: postgres:16',
    '    environment:',
    '      PROJECT_NAME: "${COMPOSE_PROJECT_NAME}"',
    '    ports:',
    '      - "8234:5432"',
    '',
  ].join('\n');
  const interpolated = await setupActiveSlice(t, {
    sandbox: true,
    composeText: interpolatedCompose,
  });
  await abortSlice({
    mainRoot: interpolated.repo,
    sliceId: SLICE_ID,
    deps: interpolated.deps,
  });
  writeFile(
    interpolated.worktreePath,
    '.env',
    'COMPOSE_PROJECT_NAME=custom-secret\nOTHER_SECRET=do-not-leak\n',
  );
  const callsBefore = interpolated.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: interpolated.repo,
      sliceId: SLICE_ID,
      deps: interpolated.deps,
    }),
    (err) => {
      assert.match(err.message, /COMPOSE_PROJECT_NAME/);
      assert.doesNotMatch(err.message, /custom-secret/);
      assert.doesNotMatch(err.message, /do-not-leak/);
      assert.deepEqual(err.details?.keys, ['COMPOSE_PROJECT_NAME']);
      return true;
    },
    'COMPOSE_DOTENV_MANAGED_KEY',
  );
  assert.equal(interpolated.sandboxCalls.length, callsBefore);
  assert.equal(readSlice(interpolated.statePaths, SLICE_ID).phase, 'aborted');
});

test('resumeSlice rejects invalid compose validation results with COMPOSE_INVALID_RESULT', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: true });
  await abortSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps: fixture.deps,
  });
  const sandboxBefore = readSandbox(fixture.statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;
  const base = {
    logicalPorts: [5432],
    composeAbs: path.join(fixture.worktreePath, 'docker-compose.yml'),
    baseDir: fixture.worktreePath,
    derivedRel: DERIVED_BASENAME,
    interpolatedVars: [],
    requiresDerivation: false,
  };
  const variants = [
    { ...base, derivedRel: undefined },
    { ...base, derivedRel: '../outside.yml' },
    { ...base, derivedRel: '' },
    { ...base, interpolatedVars: undefined },
    { ...base, interpolatedVars: ['OK', 42] },
    { ...base, requiresDerivation: undefined },
    { ...base, requiresDerivation: 'false' },
  ];
  for (const variant of variants) {
    await assertSliceError(
      resumeSlice({
        mainRoot: fixture.repo,
        sliceId: SLICE_ID,
        deps: {
          ...fixture.deps,
          compose: {
            validateCompose: () => variant,
          },
        },
      }),
      /invalid result/i,
      'COMPOSE_INVALID_RESULT',
    );
  }
  assert.equal(fixture.sandboxCalls.length, callsBefore);
  assert.deepEqual(readSandbox(fixture.statePaths, SLICE_ID), sandboxBefore);
  assert.equal(readSlice(fixture.statePaths, SLICE_ID).phase, 'aborted');
});
