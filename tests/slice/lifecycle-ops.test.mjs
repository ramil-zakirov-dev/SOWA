import test, { mock } from 'node:test';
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
  removeLocalExclude as realRemoveLocalExclude,
  removeWorktree as realRemoveWorktree,
} from '../../scripts/slice/git.mjs';
import {
  allocateSandbox as realAllocateSandbox,
  releaseSandboxAllocation as realReleaseSandboxAllocation,
  stopSandbox as realStopSandbox,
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
  onProbe,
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
  probeSandboxStack: (args) => {
    calls.push({ name: 'probeSandboxStack', args });
    if (onProbe) return onProbe(args);
    return { running: true, expectedServices: ['postgres'], runningServices: ['postgres'] };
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
    onProbe,
    onStart,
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
  const sandboxApi = createFakeSandboxRuntime({ calls: sandboxCalls, events, onProbe, onStart });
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

test('abortSlice volumes and containers regenerate missing/stale derived before stop and preserve worktree/derived/exclude', async (t) => {
  for (const mode of ['volumes', 'containers']) {
    for (const derivedState of ['missing', 'stale']) {
      const fixture = await setupDerivedSliceFixture(t, { onFailed: mode });
      const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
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

      const result = await abortSlice({
        mainRoot: fixture.repo,
        sliceId: fixture.sliceId,
        deps,
      });

      const label = `${mode}/${derivedState}`;
      assert.equal(result.phase, 'aborted', label);
      assert.equal(result.cleanup?.abort?.cleanupComplete, true, label);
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
      assert.equal(
        readSlice(fixture.statePaths, fixture.sliceId)?.derivedComposeFile,
        fixture.derivedRel,
        label,
      );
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
  }

  const noneFixture = await setupDerivedSliceFixture(t, { onFailed: 'none' });
  const noneExpected = fs.readFileSync(noneFixture.derivedPath, 'utf8');
  const noneSandboxBefore = noneFixture.readSandboxRecord();
  const noneCallsBefore = noneFixture.sandboxCalls.length;
  const noneResult = await abortSlice({
    mainRoot: noneFixture.repo,
    sliceId: noneFixture.sliceId,
    deps: noneFixture.deps,
  });
  assert.equal(noneResult.phase, 'aborted');
  assert.equal(noneResult.cleanup?.abort?.cleanupComplete, true);
  assert.equal(noneFixture.sandboxCalls.length, noneCallsBefore);
  assert.deepEqual(noneFixture.readSandboxRecord(), noneSandboxBefore);
  assert.ok(
    noneFixture.readAllocations().allocations[
      `${repoHash(noneFixture.repo)}:${noneFixture.sliceId}`
    ],
  );
  assert.equal(fs.existsSync(noneFixture.worktreePath), true);
  assert.equal(fs.readFileSync(noneFixture.derivedPath, 'utf8'), noneExpected);
  assert.match(noneFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.deepEqual(getDirty(noneFixture.worktreePath), []);
});

test('abortSlice ensure/stop failure leaves aborted checkpoint and retries idempotently', async (t) => {
  const invalidFixture = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
  const invalidDerivedBefore = fs.readFileSync(invalidFixture.derivedPath, 'utf8');
  const invalidSandboxBefore = invalidFixture.readSandboxRecord();
  invalidFixture.commitWorktreeFile(
    'docker-compose.yml',
    'services:\n  postgres:\n    image: postgres:16\n    extends: base.yml\n',
    'invalid original compose',
  );
  const invalidCallsBefore = invalidFixture.sandboxCalls.length;

  await assertSliceError(
    abortSlice({
      mainRoot: invalidFixture.repo,
      sliceId: invalidFixture.sliceId,
      deps: invalidFixture.deps,
    }),
    (err) => {
      assert.match(err.message, /abort/i);
      assert.equal(err.details?.operation, 'abort');
      assert.equal(err.details?.path, DERIVED_BASENAME);
      return true;
    },
    'COMPOSE_DERIVED_REGENERATION_FAILED',
  );

  const invalidFailed = invalidFixture.readSliceRecord();
  assert.ok(invalidFailed);
  assert.equal(invalidFailed.phase, 'aborted');
  assert.equal(invalidFailed.cleanup?.abort?.step, 'stop_sandbox');
  assert.notEqual(invalidFailed.cleanup?.abort?.cleanupComplete, true);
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
  const invalidRetried = await abortSlice({
    mainRoot: invalidFixture.repo,
    sliceId: invalidFixture.sliceId,
    deps: invalidFixture.deps,
  });
  assert.equal(invalidRetried.phase, 'aborted');
  assert.equal(invalidRetried.cleanup?.abort?.cleanupComplete, true);
  assert.equal(invalidFixture.readSandboxRecord(), null);
  assert.deepEqual(invalidFixture.readAllocations().allocations, {});
  assert.equal(
    invalidFixture.sandboxCalls
      .slice(invalidCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );
  assert.equal(fs.existsSync(invalidFixture.worktreePath), true);
  assert.equal(fs.readFileSync(invalidFixture.derivedPath, 'utf8'), invalidDerivedBefore);
  assert.match(invalidFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.deepEqual(getDirty(invalidFixture.worktreePath), []);

  const stopFixture = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const stopExpected = fs.readFileSync(stopFixture.derivedPath, 'utf8');
  fs.rmSync(stopFixture.derivedPath, { force: true });
  const stopCallsBefore = stopFixture.sandboxCalls.length;
  let stopAttempts = 0;
  const stopDeps = {
    ...stopFixture.deps,
    sandbox: {
      ...stopFixture.deps.sandbox,
      stopSandbox: (args) => {
        stopAttempts += 1;
        if (stopAttempts === 1) throw new Error('stop failed once');
        return stopFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  await assertSliceError(
    abortSlice({
      mainRoot: stopFixture.repo,
      sliceId: stopFixture.sliceId,
      deps: stopDeps,
    }),
    /stop failed once|stop sandbox/i,
    'SANDBOX_STOP_FAILED',
  );
  const stopFailed = stopFixture.readSliceRecord();
  assert.ok(stopFailed);
  assert.equal(stopFailed.phase, 'aborted');
  assert.equal(stopFailed.cleanup?.abort?.step, 'stop_sandbox');
  assert.equal(stopFailed.cleanup?.abort?.stopMode, 'containers');
  assert.notEqual(stopFailed.cleanup?.abort?.cleanupComplete, true);
  assert.notEqual(stopFailed.cleanup?.abort?.sandboxStopped, true);
  assert.equal(stopAttempts, 1);
  assert.equal(fs.readFileSync(stopFixture.derivedPath, 'utf8'), stopExpected);
  const stopExclude = stopFixture.readExcludeText();
  assert.match(stopExclude, /# >>> sowa derived compose >>>/);
  assert.ok(stopExclude.includes(`/${stopFixture.derivedRel}`));
  assert.equal(stopFixture.readSandboxRecord().stackStatus, 'running');
  assert.equal(
    stopFixture.sandboxCalls
      .slice(stopCallsBefore)
      .some((call) => call.name === 'stopSandbox'),
    false,
  );
  assert.deepEqual(getDirty(stopFixture.worktreePath), []);

  const stopRetried = await abortSlice({
    mainRoot: stopFixture.repo,
    sliceId: stopFixture.sliceId,
    deps: stopDeps,
  });
  assert.equal(stopRetried.phase, 'aborted');
  assert.equal(stopRetried.cleanup?.abort?.cleanupComplete, true);
  assert.equal(stopAttempts, 2);
  const stoppedSandbox = stopFixture.readSandboxRecord();
  assert.ok(stoppedSandbox);
  assert.equal(stoppedSandbox.stackStatus, 'stopped');
  assert.equal(stoppedSandbox.derivedComposeFile, stopFixture.derivedRel);
  assert.ok(
    stopFixture.readAllocations().allocations[
      `${repoHash(stopFixture.repo)}:${stopFixture.sliceId}`
    ],
  );
  assert.equal(fs.existsSync(stopFixture.worktreePath), true);
  assert.equal(fs.readFileSync(stopFixture.derivedPath, 'utf8'), stopExpected);
  assert.match(stopFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.deepEqual(getDirty(stopFixture.worktreePath), []);

  const driftFixture = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
  const driftDerivedBefore = fs.readFileSync(driftFixture.derivedPath, 'utf8');
  const driftSandboxBefore = driftFixture.readSandboxRecord();
  driftFixture.commitWorktreeFile(
    'docker-compose.yml',
    STANDARD_COMPOSE.replace('8234:5432', '8235:5432'),
    'drift logical port',
  );
  const driftCallsBefore = driftFixture.sandboxCalls.length;

  await assertSliceError(
    abortSlice({
      mainRoot: driftFixture.repo,
      sliceId: driftFixture.sliceId,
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
  assert.equal(driftFailed.phase, 'aborted');
  assert.equal(driftFailed.cleanup?.abort?.step, 'stop_sandbox');
  assert.notEqual(driftFailed.cleanup?.abort?.cleanupComplete, true);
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
  const driftRetried = await abortSlice({
    mainRoot: driftFixture.repo,
    sliceId: driftFixture.sliceId,
    deps: driftFixture.deps,
  });
  assert.equal(driftRetried.phase, 'aborted');
  assert.equal(driftRetried.cleanup?.abort?.cleanupComplete, true);
  assert.equal(driftFixture.readSandboxRecord(), null);
  assert.deepEqual(driftFixture.readAllocations().allocations, {});
  assert.equal(
    driftFixture.sandboxCalls
      .slice(driftCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );
  assert.equal(fs.existsSync(driftFixture.worktreePath), true);
  assert.equal(fs.readFileSync(driftFixture.derivedPath, 'utf8'), driftDerivedBefore);
  assert.match(driftFixture.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.deepEqual(getDirty(driftFixture.worktreePath), []);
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

test('discardSlice repairs a lost exclude entry before the non-force cleanliness gate and still rejects real dirty worktrees', async (t) => {
  const cleanFixture = await setupDerivedSliceFixture(t, {});
  realRemoveLocalExclude(cleanFixture.repo, cleanFixture.derivedRel);
  assert.equal(cleanFixture.readExcludeText().includes(cleanFixture.derivedRel), false);
  const cleanGateObservations = [];
  const cleanDeps = {
    ...cleanFixture.deps,
    git: {
      getDirty: (root) => {
        if (path.resolve(root) === path.resolve(cleanFixture.worktreePath)) {
          const excludeText = cleanFixture.readExcludeText();
          cleanGateObservations.push(excludeText);
          assert.match(excludeText, /# >>> sowa derived compose >>>/);
          assert.ok(excludeText.includes(`/${cleanFixture.derivedRel}`));
        }
        return getDirty(root);
      },
    },
  };

  const discarded = await discardSlice({
    mainRoot: cleanFixture.repo,
    sliceId: cleanFixture.sliceId,
    deps: cleanDeps,
  });
  assert.deepEqual(discarded, { deleted: true });
  assert.ok(cleanGateObservations.length >= 1);
  assert.equal(fs.existsSync(cleanFixture.worktreePath), false);
  assert.equal(cleanFixture.exists(cleanFixture.derivedPath), false);
  assert.equal(cleanFixture.readSliceRecord(), null);
  assert.equal(cleanFixture.readSandboxRecord(), null);
  const cleanedExclude = cleanFixture.readExcludeText();
  assert.equal(cleanedExclude.includes(cleanFixture.derivedRel), false);
  assert.equal(cleanedExclude.includes('# >>> sowa derived compose >>>'), false);
  assert.ok(
    cleanFixture.writeSnapshots.some(
      (record) =>
        record.phase === 'discarding' &&
        record.cleanup?.discard?.derivedComposeCleaned === true,
    ),
  );

  const dirtyFixture = await setupDerivedSliceFixture(t, {});
  realRemoveLocalExclude(dirtyFixture.repo, dirtyFixture.derivedRel);
  dirtyFixture.writeWorktreeFile('dirty.txt', 'uncommitted\n');
  const callsBefore = dirtyFixture.sandboxCalls.length;

  await assertSliceError(
    discardSlice({
      mainRoot: dirtyFixture.repo,
      sliceId: dirtyFixture.sliceId,
      deps: dirtyFixture.deps,
    }),
    /not clean|dirty/i,
    'WORKTREE_DIRTY',
  );
  const dirtyRecord = dirtyFixture.readSliceRecord();
  assert.equal(dirtyRecord.phase, 'active');
  assert.equal(fs.existsSync(dirtyFixture.worktreePath), true);
  assert.equal(fs.existsSync(dirtyFixture.derivedPath), true);
  assert.equal(dirtyFixture.exists('dirty.txt'), true);
  const repairedExclude = dirtyFixture.readExcludeText();
  assert.match(repairedExclude, /# >>> sowa derived compose >>>/);
  assert.ok(repairedExclude.includes(`/${dirtyFixture.derivedRel}`));
  assert.equal(
    dirtyFixture.sandboxCalls
      .slice(callsBefore)
      .some((call) => call.name === 'stopSandbox'),
    false,
  );

  const forced = await discardSlice({
    mainRoot: dirtyFixture.repo,
    sliceId: dirtyFixture.sliceId,
    force: true,
    deps: dirtyFixture.deps,
  });
  assert.deepEqual(forced, { deleted: true });
  assert.equal(dirtyFixture.readSliceRecord(), null);
  assert.equal(fs.existsSync(dirtyFixture.worktreePath), false);
  assert.equal(dirtyFixture.exists(dirtyFixture.derivedPath), false);
  assert.equal(dirtyFixture.readExcludeText().includes(dirtyFixture.derivedRel), false);
});

test('discardSlice regenerates missing/stale derived before down -v and fails closed on invalid original compose', async (t) => {
  for (const derivedState of ['missing', 'stale']) {
    const fixture = await setupDerivedSliceFixture(t, {});
    const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
    if (derivedState === 'missing') {
      fs.rmSync(fixture.derivedPath, { force: true });
    } else {
      fixture.writeWorktreeFile(fixture.derivedRel, 'corrupt derived content\n');
    }
    realRemoveLocalExclude(fixture.repo, fixture.derivedRel);
    const spawnCalls = [];
    const discardDeps = {
      ...fixture.deps,
      sandbox: { ...fixture.deps.sandbox, stopSandbox: realStopSandbox },
      sandboxDeps: {
        ...fixture.deps.sandboxDeps,
        spawn: (command, args) => {
          const derivedContent = fs.existsSync(fixture.derivedPath)
            ? fs.readFileSync(fixture.derivedPath, 'utf8')
            : null;
          spawnCalls.push({ command, args, derivedContent });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
    };

    const result = await discardSlice({
      mainRoot: fixture.repo,
      sliceId: fixture.sliceId,
      force: true,
      deps: discardDeps,
    });

    assert.deepEqual(result, { deleted: true }, derivedState);
    assert.equal(spawnCalls.length, 1, derivedState);
    const args = spawnCalls[0].args;
    const fileIndex = args.indexOf('-f');
    assert.ok(fileIndex >= 0, `${derivedState}: missing -f in ${args.join(' ')}`);
    assert.equal(args[fileIndex + 1], fixture.derivedRel, derivedState);
    assert.ok(args.includes('down'), derivedState);
    assert.ok(args.includes('-v'), derivedState);
    assert.equal(spawnCalls[0].derivedContent, expectedContent, derivedState);
    assert.equal(fs.existsSync(fixture.worktreePath), false, derivedState);
    assert.equal(fixture.exists(fixture.derivedPath), false, derivedState);
    assert.equal(fixture.readSliceRecord(), null, derivedState);
    assert.equal(fixture.readSandboxRecord(), null, derivedState);
    const excludeText = fixture.readExcludeText();
    assert.equal(excludeText.includes(fixture.derivedRel), false, derivedState);
    assert.equal(excludeText.includes('# >>> sowa derived compose >>>'), false, derivedState);
    assert.ok(
      fixture.writeSnapshots.some(
        (record) =>
          record.phase === 'discarding' &&
          record.cleanup?.discard?.derivedComposeCleaned === true,
      ),
      derivedState,
    );
  }

  const invalidFixture = await setupDerivedSliceFixture(t, {});
  const invalidDerivedBefore = fs.readFileSync(invalidFixture.derivedPath, 'utf8');
  const invalidSandboxBefore = invalidFixture.readSandboxRecord();
  const invalidCompose =
    'services:\n  postgres:\n    image: postgres:16\n    extends: base.yml\n';
  invalidFixture.commitWorktreeFile(
    'docker-compose.yml',
    invalidCompose,
    'invalid original compose',
  );
  const invalidCallsBefore = invalidFixture.sandboxCalls.length;
  await assertSliceError(
    discardSlice({
      mainRoot: invalidFixture.repo,
      sliceId: SLICE_ID,
      force: true,
      deps: invalidFixture.deps,
    }),
    (err) => {
      assert.match(err.message, /discard/i);
      assert.equal(err.details?.operation, 'discard');
      assert.equal(err.details?.path, DERIVED_BASENAME);
      return true;
    },
    'COMPOSE_DERIVED_REGENERATION_FAILED',
  );
  const invalidFailed = invalidFixture.readSliceRecord();
  assert.ok(invalidFailed);
  assert.equal(invalidFailed.phase, 'discarding');
  assert.equal(invalidFailed.cleanup?.discard?.step, 'stop_sandbox');
  assert.notEqual(invalidFailed.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(fs.existsSync(invalidFixture.worktreePath), true);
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
  const invalidRecovered = await recoverSlice({
    mainRoot: invalidFixture.repo,
    sliceId: SLICE_ID,
    deps: invalidFixture.deps,
  });
  assert.deepEqual(invalidRecovered, { deleted: true });
  assert.equal(invalidFixture.readSliceRecord(), null);
  assert.equal(fs.existsSync(invalidFixture.worktreePath), false);
  assert.equal(invalidFixture.readExcludeText().includes(DERIVED_BASENAME), false);
  assert.equal(
    invalidFixture.sandboxCalls
      .slice(invalidCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );

  const driftFixture = await setupDerivedSliceFixture(t, {});
  const driftDerivedBefore = fs.readFileSync(driftFixture.derivedPath, 'utf8');
  const driftSandboxBefore = driftFixture.readSandboxRecord();
  driftFixture.commitWorktreeFile(
    'docker-compose.yml',
    STANDARD_COMPOSE.replace('8234:5432', '8235:5432'),
    'drift logical port',
  );
  const driftCallsBefore = driftFixture.sandboxCalls.length;
  await assertSliceError(
    discardSlice({
      mainRoot: driftFixture.repo,
      sliceId: SLICE_ID,
      force: true,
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
  assert.equal(driftFailed.phase, 'discarding');
  assert.equal(driftFailed.cleanup?.discard?.step, 'stop_sandbox');
  assert.notEqual(driftFailed.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(fs.existsSync(driftFixture.worktreePath), true);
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
  const driftRecovered = await recoverSlice({
    mainRoot: driftFixture.repo,
    sliceId: SLICE_ID,
    deps: driftFixture.deps,
  });
  assert.deepEqual(driftRecovered, { deleted: true });
  assert.equal(driftFixture.readSliceRecord(), null);
  assert.equal(fs.existsSync(driftFixture.worktreePath), false);
  assert.equal(driftFixture.readExcludeText().includes(DERIVED_BASENAME), false);
  assert.equal(
    driftFixture.sandboxCalls
      .slice(driftCallsBefore)
      .filter((call) => call.name === 'stopSandbox').length,
    1,
  );
});

test('discardSlice cleanup failure after worktree removal stays discarding and retries idempotently', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, {});
  let attempts = 0;
  const removeCalls = [];
  const failingDeps = {
    ...fixture.deps,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        attempts += 1;
        removeCalls.push({ root, derivedRel });
        if (attempts === 1) throw new Error('exclude removal failed');
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };

  await assertSliceError(
    discardSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: failingDeps,
    }),
    /exclude removal failed|discard/i,
  );
  const failed = fixture.readSliceRecord();
  assert.ok(failed);
  assert.equal(failed.phase, 'discarding');
  assert.equal(failed.cleanup?.discard?.worktreeRemoved, true);
  assert.notEqual(failed.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(fs.existsSync(fixture.worktreePath), false);
  assert.equal(fixture.exists(fixture.derivedPath), false);
  assert.equal(readSandbox(fixture.statePaths, SLICE_ID), null);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), true);
  assert.equal(fixture.readExcludeText().includes(DERIVED_BASENAME), true);
  assert.equal(removeCalls.length, 1);
  assert.equal(
    fixture.writeSnapshots.some(
      (record) => record.cleanup?.discard?.derivedComposeCleaned === true,
    ),
    false,
  );

  const retryRemoves = [];
  const retryDeps = {
    ...fixture.deps,
    git: {
      removeWorktree: () => {
        throw new Error('removeWorktree must not be called when already checkpointed');
      },
      removeLocalExclude: (root, derivedRel) => {
        retryRemoves.push({ root, derivedRel });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };
  const retried = await recoverSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps: retryDeps,
  });
  assert.deepEqual(retried, { deleted: true });
  assert.equal(fixture.readSliceRecord(), null);
  assert.equal(fs.existsSync(fixture.statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(fixture.readExcludeText().includes(DERIVED_BASENAME), false);
  assert.equal(fixture.readExcludeText().includes('# >>> sowa derived compose >>>'), false);
  assert.equal(retryRemoves.length, 1);
  assert.equal(path.resolve(retryRemoves[0].root), path.resolve(fixture.repo));
  assert.equal(retryRemoves[0].derivedRel, DERIVED_BASENAME);
  const checkpointSnapshot = fixture.writeSnapshots.find(
    (record) =>
      record.phase === 'discarding' &&
      record.cleanup?.discard?.derivedComposeCleaned === true,
  );
  assert.ok(checkpointSnapshot);

  const boundaryFixture = await setupDerivedSliceFixture(t, { withSession: true });
  let boundaryAttempts = 0;
  const boundaryFailingDeps = {
    ...boundaryFixture.deps,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        boundaryAttempts += 1;
        if (boundaryAttempts === 1) throw new Error('exclude removal boundary failed');
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };
  await assertSliceError(
    discardSlice({
      mainRoot: boundaryFixture.repo,
      sliceId: SLICE_ID,
      sessionId: 'session-1',
      session: boundaryFixture.session,
      deps: boundaryFailingDeps,
    }),
    /exclude removal boundary failed|discard/i,
  );
  const boundaryFailed = boundaryFixture.readSliceRecord();
  assert.ok(boundaryFailed);
  assert.equal(boundaryFailed.phase, 'discarding');
  assert.equal(boundaryFailed.cleanup?.discard?.sessionConfirmed, true);
  assert.equal(boundaryFailed.cleanup?.discard?.worktreeRemoved, true);
  assert.notEqual(boundaryFailed.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(
    boundaryFixture.session.state.directory,
    path.resolve(boundaryFixture.repo),
  );
  writeSlice(boundaryFixture.statePaths, SLICE_ID, {
    ...boundaryFailed,
    sessionId: 'session-1',
  });
  const boundaryRetryRemoves = [];
  const boundaryRetryDeps = {
    ...boundaryFixture.deps,
    session: boundaryFixture.session,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        boundaryRetryRemoves.push({ root, derivedRel });
        return realRemoveLocalExclude(root, derivedRel);
      },
    },
  };
  const boundaryResult = await handleSessionBoundary({
    mainRoot: boundaryFixture.repo,
    sessionId: 'session-1',
    directory: path.resolve(boundaryFixture.repo),
    env: boundaryFixture.env,
    stateHome: boundaryFixture.stateHome,
    deps: boundaryRetryDeps,
  });
  assert.deepEqual(boundaryResult, {});
  assert.equal(boundaryFixture.readSliceRecord(), null);
  assert.equal(fs.existsSync(boundaryFixture.statePaths.docsBackupDir(SLICE_ID)), false);
  assert.equal(boundaryFixture.readExcludeText().includes(DERIVED_BASENAME), false);
  assert.equal(boundaryRetryRemoves.length, 1);
  assert.equal(boundaryRetryRemoves[0].derivedRel, DERIVED_BASENAME);

  for (const otherKind of ['slice', 'sandbox']) {
    const sharedFixture = await setupDerivedSliceFixture(t, {});
    const otherRecord = {
      schemaVersion: 1,
      sliceId: 'other-slice',
      derivedComposeFile: `./${DERIVED_BASENAME}`,
    };
    if (otherKind === 'slice') {
      writeSlice(sharedFixture.statePaths, 'other-slice', otherRecord);
    } else {
      writeSandbox(sharedFixture.statePaths, 'other-slice', otherRecord);
    }
    const sharedRemoves = [];
    const sharedDeps = {
      ...sharedFixture.deps,
      git: {
        removeLocalExclude: (root, derivedRel) => {
          sharedRemoves.push({ root, derivedRel });
          return realRemoveLocalExclude(root, derivedRel);
        },
      },
    };
    const sharedResult = await discardSlice({
      mainRoot: sharedFixture.repo,
      sliceId: SLICE_ID,
      deps: sharedDeps,
    });
    assert.deepEqual(sharedResult, { deleted: true });
    assert.equal(sharedRemoves.length, 0, otherKind);
    const sharedExcludeText = sharedFixture.readExcludeText();
    assert.match(sharedExcludeText, /# >>> sowa derived compose >>>/, otherKind);
    assert.ok(sharedExcludeText.includes(`/${DERIVED_BASENAME}`), otherKind);
    assert.equal(sharedFixture.readSliceRecord(), null, otherKind);
    assert.equal(fs.existsSync(sharedFixture.worktreePath), false, otherKind);
  }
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
  let probeCalls = 0;
  const guardedDeps = {
    ...deps,
    sandbox: {
      ...sandboxApi,
      probeSandboxStack: () => {
        probeCalls += 1;
        throw new Error('listStatus must not probe sandbox runtime');
      },
    },
  };
  const guardedRows = listStatus({ mainRoot: repo, deps: guardedDeps });
  assert.deepEqual(guardedRows, rows);
  const guardedDetail = listStatus({
    mainRoot: repo,
    sliceId: 'slice-two',
    deps: guardedDeps,
  });
  assert.deepEqual(guardedDetail, detail);
  assert.equal(probeCalls, 0);
  assert.equal(
    sandboxCalls.some((call) => call.name === 'probeSandboxStack'),
    false,
  );
  assert.throws(
    () => listStatus({ mainRoot: repo, sliceId: 'missing-slice', deps }),
    (err) => err instanceof SliceError && /does not exist/i.test(err.message),
  );
});

test('resumeSlice probes a persisted running sandbox, preserves a live stack, and syncs portproxy', async (t) => {
  const fixture = await setupActiveSlice(t, { sandbox: true });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const configBefore = readSlice(statePaths, SLICE_ID).config;
  const callsBefore = fixture.sandboxCalls.length;
  const portproxySyncBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'syncPortproxy',
  ).length;

  const resumed = await resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(resumed.phase, 'active');
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  const probes = newCalls.filter((call) => call.name === 'probeSandboxStack');
  assert.equal(probes.length, 1);
  assert.deepEqual(probes[0].args.sandboxRecord, sandboxBefore);
  assert.deepEqual(probes[0].args.config, configBefore);
  assert.equal(probes[0].args.worktreePath, worktreePath);
  assert.deepEqual(probes[0].args.deps, deps.sandboxDeps);
  assert.equal(newCalls.filter((call) => call.name === 'startSandbox').length, 0);
  assert.equal(newCalls.filter((call) => call.name === 'stopSandbox').length, 0);
  assert.equal(newCalls.filter((call) => call.name === 'waitForHealth').length, 1);
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
    portproxySyncBefore + 1,
  );
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
});

test('resumeSlice restarts a dead persisted-running sandbox even when health_service is null', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    configOverrides: { healthService: null },
    onProbe: () => ({
      running: false,
      expectedServices: ['postgres'],
      runningServices: [],
    }),
  });
  const { repo, statePaths, deps } = fixture;
  assert.equal(readSlice(statePaths, SLICE_ID).config.sandbox.healthService, null);
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;
  const portproxySyncBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'syncPortproxy',
  ).length;

  const resumed = await resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(resumed.phase, 'active');
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(newCalls.filter((call) => call.name === 'probeSandboxStack').length, 1);
  const starts = newCalls.filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].args.sandboxRecord, sandboxBefore);
  assert.equal(readSandbox(statePaths, SLICE_ID).stackStatus, 'running');
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
    portproxySyncBefore + 1,
  );
});

test('resumeSlice propagates a probe SliceError unchanged without stack mutation or portproxy sync', async (t) => {
  const probeError = new SliceError('sandbox runtime probe failed', {
    code: 'SANDBOX_STACK_PROBE_FAILED',
    details: { stage: 'running_services' },
  });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onProbe: () => {
      throw probeError;
    },
  });
  const { repo, statePaths, deps } = fixture;
  const sliceBefore = readSlice(statePaths, SLICE_ID);
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyMutationBefore = fixture.portproxy.calls.filter((call) =>
    ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
  ).length;

  await assert.rejects(
    resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps }),
    (err) => {
      assert.equal(err, probeError);
      return true;
    },
  );

  assert.equal(readSlice(statePaths, SLICE_ID).phase, sliceBefore.phase);
  assert.equal(readSandbox(statePaths, SLICE_ID).stackStatus, sandboxBefore.stackStatus);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(
    newCalls.filter((call) => ['startSandbox', 'stopSandbox'].includes(call.name)).length,
    0,
  );
  assert.equal(
    fixture.portproxy.calls.filter((call) =>
      ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
    ).length,
    portproxyMutationBefore,
  );
});

test('resumeSlice wraps non-SliceError probe failures as SANDBOX_STACK_PROBE_FAILED', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onProbe: () => {
      throw new Error('probe transport exploded');
    },
  });
  const { repo, statePaths, deps } = fixture;
  const sliceBefore = readSlice(statePaths, SLICE_ID);
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const callsBefore = fixture.sandboxCalls.length;
  const portproxyMutationBefore = fixture.portproxy.calls.filter((call) =>
    ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
  ).length;

  await assertSliceError(
    resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps }),
    (err) => {
      assert.match(
        err.message,
        /Sandbox stack probe failed for slice "demo-slice" during resume/,
      );
      assert.equal(err.details?.error, 'probe transport exploded');
      return true;
    },
    'SANDBOX_STACK_PROBE_FAILED',
  );

  assert.equal(readSlice(statePaths, SLICE_ID).phase, sliceBefore.phase);
  assert.equal(readSandbox(statePaths, SLICE_ID).stackStatus, sandboxBefore.stackStatus);
  assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(
    newCalls.filter((call) => ['startSandbox', 'stopSandbox'].includes(call.name)).length,
    0,
  );
  assert.equal(
    fixture.portproxy.calls.filter((call) =>
      ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
    ).length,
    portproxyMutationBefore,
  );
});

test('resumeSlice rejects invalid probe results with SANDBOX_STACK_PROBE_FAILED', async (t) => {
  for (const result of [null, { running: 'yes' }]) {
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onProbe: () => result,
    });
    const { repo, statePaths, deps } = fixture;
    const sandboxBefore = readSandbox(statePaths, SLICE_ID);
    const callsBefore = fixture.sandboxCalls.length;
    const portproxyMutationBefore = fixture.portproxy.calls.filter((call) =>
      ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
    ).length;

    await assertSliceError(
      resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps }),
      /invalid result/i,
      'SANDBOX_STACK_PROBE_FAILED',
    );

    assert.equal(readSlice(statePaths, SLICE_ID).phase, 'active');
    assert.equal(readSandbox(statePaths, SLICE_ID).stackStatus, sandboxBefore.stackStatus);
    assert.deepEqual(readSandbox(statePaths, SLICE_ID), sandboxBefore);
    const newCalls = fixture.sandboxCalls.slice(callsBefore);
    assert.equal(
      newCalls.filter((call) => ['startSandbox', 'stopSandbox'].includes(call.name)).length,
      0,
    );
    assert.equal(
      fixture.portproxy.calls.filter((call) =>
        ['syncPortproxy', 'clearPortproxyRules'].includes(call.name),
      ).length,
      portproxyMutationBefore,
    );
  }
});

test('resumeSlice starts a persisted stopped sandbox without probing runtime state', async (t) => {
  let probeCalls = 0;
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'containers',
    onProbe: () => {
      probeCalls += 1;
      throw new Error('probe must not run for a stopped sandbox');
    },
  });
  const { repo, statePaths, deps } = fixture;
  await abortSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });
  assert.equal(readSandbox(statePaths, SLICE_ID).stackStatus, 'stopped');
  const callsBefore = fixture.sandboxCalls.length;

  const resumed = await resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(resumed.phase, 'active');
  assert.equal(probeCalls, 0);
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(newCalls.filter((call) => call.name === 'probeSandboxStack').length, 0);
  assert.equal(newCalls.filter((call) => call.name === 'startSandbox').length, 1);
});

test('resumeSlice persists stopped status when restarting a dead stack throws a SliceError', async (t) => {
  const startError = new SliceError('stack unavailable', { code: 'SANDBOX_START_FAILED' });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onProbe: () => ({
      running: false,
      expectedServices: ['postgres'],
      runningServices: [],
    }),
  });
  const { repo, statePaths, deps } = fixture;
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const phaseBefore = readSlice(statePaths, SLICE_ID).phase;
  const portproxySyncBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'syncPortproxy',
  ).length;
  const failingDeps = {
    ...deps,
    sandbox: {
      ...fixture.deps.sandbox,
      startSandbox: (args) => {
        fixture.sandboxCalls.push({ name: 'startSandbox', args });
        throw startError;
      },
    },
  };

  await assert.rejects(
    resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps: failingDeps }),
    (err) => {
      assert.equal(err, startError);
      assert.equal(err.code, 'SANDBOX_START_FAILED');
      assert.equal(err.message, 'stack unavailable');
      return true;
    },
  );

  const sandboxAfter = readSandbox(statePaths, SLICE_ID);
  assert.ok(sandboxAfter);
  assert.equal(sandboxAfter.stackStatus, 'stopped');
  assert.equal(sandboxAfter.ip, sandboxBefore.ip);
  assert.deepEqual(sandboxAfter.portMap, sandboxBefore.portMap);
  assert.equal(sandboxAfter.projectName, sandboxBefore.projectName);
  assert.equal(sandboxAfter.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(sandboxAfter.derivedComposeFile, sandboxBefore.derivedComposeFile);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, phaseBefore);
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
    portproxySyncBefore,
  );
});

test('resumeSlice wraps a non-SliceError failed restart as SANDBOX_START_FAILED and persists stopped status', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onProbe: () => ({
      running: false,
      expectedServices: ['postgres'],
      runningServices: [],
    }),
  });
  const { repo, statePaths, deps } = fixture;
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  const phaseBefore = readSlice(statePaths, SLICE_ID).phase;
  const portproxySyncBefore = fixture.portproxy.calls.filter(
    (call) => call.name === 'syncPortproxy',
  ).length;
  const failingDeps = {
    ...deps,
    sandbox: {
      ...fixture.deps.sandbox,
      startSandbox: (args) => {
        fixture.sandboxCalls.push({ name: 'startSandbox', args });
        throw new Error('start exploded');
      },
    },
  };

  await assertSliceError(
    resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps: failingDeps }),
    (err) => {
      assert.match(
        err.message,
        /Failed to start sandbox stack for slice "demo-slice" during resume: start exploded/,
      );
      assert.equal(err.details?.error, 'start exploded');
      return true;
    },
    'SANDBOX_START_FAILED',
  );

  const sandboxAfter = readSandbox(statePaths, SLICE_ID);
  assert.ok(sandboxAfter);
  assert.equal(sandboxAfter.stackStatus, 'stopped');
  assert.equal(sandboxAfter.ip, sandboxBefore.ip);
  assert.deepEqual(sandboxAfter.portMap, sandboxBefore.portMap);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, phaseBefore);
  assert.equal(
    fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
    portproxySyncBefore,
  );
});

test('resumeSlice persists stopped status for a newly allocated sandbox when start fails on the missing-record path', async (t) => {
  const startError = new SliceError('fresh stack start failed', {
    code: 'SANDBOX_START_FAILED',
  });
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onFailed: 'volumes',
  });
  const { repo, statePaths, deps } = fixture;
  await abortSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });
  assert.equal(readSandbox(statePaths, SLICE_ID), null);
  const callsBefore = fixture.sandboxCalls.length;
  const failingDeps = {
    ...deps,
    sandbox: {
      ...fixture.deps.sandbox,
      startSandbox: (args) => {
        fixture.sandboxCalls.push({ name: 'startSandbox', args });
        throw startError;
      },
    },
  };

  await assert.rejects(
    resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps: failingDeps }),
    (err) => {
      assert.equal(err, startError);
      assert.equal(err.code, 'SANDBOX_START_FAILED');
      assert.equal(err.message, 'fresh stack start failed');
      return true;
    },
  );

  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  assert.equal(newCalls.filter((call) => call.name === 'allocateSandbox').length, 1);
  const starts = newCalls.filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  const persisted = readSandbox(statePaths, SLICE_ID);
  assert.ok(persisted);
  assert.equal(persisted.stackStatus, 'stopped');
  assert.equal(persisted.ip, starts[0].args.sandboxRecord.ip);
  assert.deepEqual(persisted.portMap, starts[0].args.sandboxRecord.portMap);
  assert.equal(persisted.projectName, starts[0].args.sandboxRecord.projectName);
  assert.equal(readSlice(statePaths, SLICE_ID).phase, 'aborted');
});

test('resumeSlice returns transient warnings without persisting them', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onProbe: () => ({
      running: false,
      expectedServices: ['postgres'],
      runningServices: [],
    }),
    onStart: (args) => {
      args.onWarning('resume warning');
      return { ...args.sandboxRecord, stackStatus: 'running' };
    },
  });
  const { repo, statePaths, deps } = fixture;
  const sliceBefore = readSlice(statePaths, SLICE_ID);
  const sandboxBefore = readSandbox(statePaths, SLICE_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(sliceBefore, 'warnings'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(sandboxBefore, 'warnings'), false);
  const callsBefore = fixture.sandboxCalls.length;

  const resumed = await resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps });

  assert.equal(resumed.phase, 'active');
  assert.deepEqual(resumed.warnings, ['resume warning']);
  const starts = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  const sliceAfter = readSlice(statePaths, SLICE_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(sliceAfter, 'warnings'), false);
  const sandboxAfter = readSandbox(statePaths, SLICE_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(sandboxAfter, 'warnings'), false);

  const liveFixture = await setupActiveSlice(t, { sandbox: true });
  const liveCallsBefore = liveFixture.sandboxCalls.length;
  const liveResumed = await resumeSlice({
    mainRoot: liveFixture.repo,
    sliceId: SLICE_ID,
    deps: {
      ...liveFixture.deps,
      sandbox: {
        ...liveFixture.deps.sandbox,
        startSandbox: () => {
          throw new Error('unexpected startSandbox call');
        },
      },
    },
  });

  assert.equal(liveResumed.phase, 'active');
  assert.equal(liveResumed.warnings, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(liveResumed, 'warnings'), false);
  assert.equal(
    liveFixture.sandboxCalls
      .slice(liveCallsBefore)
      .some((call) => call.name === 'startSandbox'),
    false,
  );
});

test('resumeSlice rejects hook/policy restart failures and persists stopped', async (t) => {
  for (const code of ['SANDBOX_PRE_START_FAILED', 'SANDBOX_IMAGE_POLICY_VIOLATION']) {
    const startError = new SliceError('restart failed', { code });
    const fixture = await setupActiveSlice(t, {
      sandbox: true,
      onProbe: () => ({
        running: false,
        expectedServices: ['postgres'],
        runningServices: [],
      }),
    });
    const { repo, statePaths, deps } = fixture;
    const sandboxBefore = readSandbox(statePaths, SLICE_ID);
    const phaseBefore = readSlice(statePaths, SLICE_ID).phase;
    const portproxySyncBefore = fixture.portproxy.calls.filter(
      (call) => call.name === 'syncPortproxy',
    ).length;
    const failingDeps = {
      ...deps,
      sandbox: {
        ...fixture.deps.sandbox,
        startSandbox: (args) => {
          fixture.sandboxCalls.push({ name: 'startSandbox', args });
          throw startError;
        },
      },
    };

    await assert.rejects(
      resumeSlice({ mainRoot: repo, sliceId: SLICE_ID, deps: failingDeps }),
      (err) => {
        assert.equal(err, startError);
        assert.equal(err.code, code);
        assert.equal(err.message, 'restart failed');
        assert.equal(Object.prototype.hasOwnProperty.call(err, 'warnings'), false);
        return true;
      },
    );

    const sandboxAfter = readSandbox(statePaths, SLICE_ID);
    assert.ok(sandboxAfter);
    assert.equal(sandboxAfter.stackStatus, 'stopped');
    assert.equal(sandboxAfter.ip, sandboxBefore.ip);
    assert.deepEqual(sandboxAfter.portMap, sandboxBefore.portMap);
    assert.equal(sandboxAfter.projectName, sandboxBefore.projectName);
    assert.equal(sandboxAfter.derivedComposeFile, sandboxBefore.derivedComposeFile);
    assert.equal(readSlice(statePaths, SLICE_ID).phase, phaseBefore);
    assert.equal(
      fixture.portproxy.calls.filter((call) => call.name === 'syncPortproxy').length,
      portproxySyncBefore,
    );
  }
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

const stripSliceDerivedComposeFile = (fixture, { clearWritten = false } = {}) => {
  const current = fixture.readSliceRecord();
  const { derivedComposeFile: _removedDerived, ...rest } = current;
  if (!clearWritten) {
    writeSlice(fixture.statePaths, fixture.sliceId, rest);
    return rest;
  }
  const cleanup = { ...(rest.cleanup ?? {}) };
  for (const key of ['start', 'resume']) {
    if (cleanup[key] && typeof cleanup[key] === 'object') {
      const checkpoint = { ...cleanup[key] };
      delete checkpoint.derivedComposeWritten;
      delete checkpoint.derivedComposePrepared;
      cleanup[key] = checkpoint;
    }
  }
  const next = { ...rest, cleanup };
  writeSlice(fixture.statePaths, fixture.sliceId, next);
  return next;
};

test('resumeSlice regenerates missing derived records and files for standard compose', async (t) => {
  const stopped = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const expectedStopped = fs.readFileSync(stopped.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: stopped.repo,
    sliceId: SLICE_ID,
    deps: stopped.deps,
  });
  stripSandboxDerivedComposeFile(stopped.statePaths, SLICE_ID);
  stripSliceDerivedComposeFile(stopped);
  fs.rmSync(stopped.derivedPath, { force: true });
  realRemoveLocalExclude(stopped.repo, DERIVED_BASENAME);
  const stoppedCallsBefore = stopped.sandboxCalls.length;
  const stoppedResumed = await resumeSlice({
    mainRoot: stopped.repo,
    sliceId: SLICE_ID,
    deps: stopped.deps,
  });
  assert.equal(stoppedResumed.phase, 'active');
  assert.equal(
    stopped.sandboxCalls.slice(stoppedCallsBefore).filter((call) => call.name === 'allocateSandbox')
      .length,
    0,
  );
  const stoppedNewCalls = stopped.sandboxCalls.slice(stoppedCallsBefore);
  assert.equal(stoppedNewCalls.filter((call) => call.name === 'startSandbox').length, 1);
  assert.equal(stoppedNewCalls.filter((call) => call.name === 'waitForHealth').length, 1);
  assert.equal(stoppedNewCalls.find((call) => call.name === 'startSandbox').args.sandboxRecord.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(fs.readFileSync(stopped.derivedPath, 'utf8'), expectedStopped);
  const stoppedSlice = stopped.readSliceRecord();
  assert.equal(stoppedSlice.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(stoppedSlice.cleanup.resume.derivedComposePrepared, true);
  assert.equal(stoppedSlice.cleanup.resume.derivedComposeWritten, true);
  assert.equal(stopped.readSandboxRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.deepEqual(getDirty(stopped.worktreePath), []);
  assert.match(stopped.readExcludeText(), /# >>> sowa derived compose >>>/);
  assert.ok(stopped.readExcludeText().includes(`/${DERIVED_BASENAME}`));

  const destroyed = await setupDerivedSliceFixture(t, {});
  const expectedDestroyed = fs.readFileSync(destroyed.derivedPath, 'utf8');
  const destroyedSandbox = destroyed.readSandboxRecord();
  const { derivedComposeFile: _destroyedSandboxDerived, ...destroyedSandboxRest } = destroyedSandbox;
  writeSandbox(destroyed.statePaths, SLICE_ID, {
    ...destroyedSandboxRest,
    stackStatus: 'destroyed',
  });
  const { derivedComposeFile: _destroyedSliceDerived, ...destroyedSliceRest } =
    destroyed.readSliceRecord();
  writeSlice(destroyed.statePaths, SLICE_ID, { ...destroyedSliceRest, phase: 'aborted' });
  fs.rmSync(destroyed.derivedPath, { force: true });
  realRemoveLocalExclude(destroyed.repo, DERIVED_BASENAME);
  const destroyedCallsBefore = destroyed.sandboxCalls.length;
  const destroyedResumed = await resumeSlice({
    mainRoot: destroyed.repo,
    sliceId: SLICE_ID,
    deps: destroyed.deps,
  });
  assert.equal(destroyedResumed.phase, 'active');
  const destroyedNewCalls = destroyed.sandboxCalls.slice(destroyedCallsBefore);
  assert.equal(destroyedNewCalls.filter((call) => call.name === 'releaseSandboxAllocation').length, 1);
  assert.equal(destroyedNewCalls.filter((call) => call.name === 'allocateSandbox').length, 1);
  assert.equal(destroyedNewCalls.filter((call) => call.name === 'startSandbox').length, 1);
  assert.equal(destroyedNewCalls.filter((call) => call.name === 'waitForHealth').length, 1);
  assert.equal(
    destroyedNewCalls.find((call) => call.name === 'allocateSandbox').args.derivedComposeFile,
    DERIVED_BASENAME,
  );
  assert.equal(
    destroyedNewCalls.find((call) => call.name === 'startSandbox').args.sandboxRecord
      .derivedComposeFile,
    DERIVED_BASENAME,
  );
  assert.equal(fs.readFileSync(destroyed.derivedPath, 'utf8'), expectedDestroyed);
  assert.equal(destroyed.readSliceRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.equal(destroyed.readSliceRecord().cleanup.resume.derivedComposePrepared, true);
  assert.equal(destroyed.readSliceRecord().cleanup.resume.derivedComposeWritten, true);
  assert.equal(destroyed.readSandboxRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.ok(
    destroyed.readAllocations().allocations[`${repoHash(destroyed.repo)}:${SLICE_ID}`],
  );
  assert.deepEqual(getDirty(destroyed.worktreePath), []);

  const absent = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
  const expectedAbsent = fs.readFileSync(absent.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: absent.repo,
    sliceId: SLICE_ID,
    deps: absent.deps,
  });
  assert.equal(absent.readSandboxRecord(), null);
  assert.deepEqual(absent.readAllocations().allocations, {});
  stripSliceDerivedComposeFile(absent);
  fs.rmSync(absent.derivedPath, { force: true });
  realRemoveLocalExclude(absent.repo, DERIVED_BASENAME);
  const absentCallsBefore = absent.sandboxCalls.length;
  const absentResumed = await resumeSlice({
    mainRoot: absent.repo,
    sliceId: SLICE_ID,
    deps: absent.deps,
  });
  assert.equal(absentResumed.phase, 'active');
  assert.equal(
    absent.sandboxCalls.slice(absentCallsBefore).filter((call) => call.name === 'allocateSandbox')
      .length,
    1,
  );
  assert.equal(fs.readFileSync(absent.derivedPath, 'utf8'), expectedAbsent);
  const absentAllocates = absent.sandboxCalls
    .slice(absentCallsBefore)
    .filter((call) => call.name === 'allocateSandbox');
  assert.equal(absentAllocates[0].args.derivedComposeFile, DERIVED_BASENAME);
  const absentStarts = absent.sandboxCalls
    .slice(absentCallsBefore)
    .filter((call) => call.name === 'startSandbox');
  assert.equal(absentStarts.length, 1);
  assert.equal(absentStarts[0].args.sandboxRecord.derivedComposeFile, DERIVED_BASENAME);
  assert.equal(absent.readSliceRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.equal(absent.readSliceRecord().cleanup.resume.derivedComposePrepared, true);
  assert.equal(absent.readSliceRecord().cleanup.resume.derivedComposeWritten, true);
  assert.equal(absent.readSandboxRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.ok(absent.readAllocations().allocations[`${repoHash(absent.repo)}:${SLICE_ID}`]);
  assert.deepEqual(getDirty(absent.worktreePath), []);

  const containerOnly = await setupDerivedSliceFixture(t, {
    composeText: CONTAINER_NAME_ONLY_COMPOSE,
    onFailed: 'containers',
  });
  const expectedContainerOnly = fs.readFileSync(containerOnly.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: containerOnly.repo,
    sliceId: SLICE_ID,
    deps: containerOnly.deps,
  });
  stripSandboxDerivedComposeFile(containerOnly.statePaths, SLICE_ID);
  stripSliceDerivedComposeFile(containerOnly);
  fs.rmSync(containerOnly.derivedPath, { force: true });
  realRemoveLocalExclude(containerOnly.repo, DERIVED_BASENAME);
  const containerOnlyCallsBefore = containerOnly.sandboxCalls.length;
  const containerOnlyResumed = await resumeSlice({
    mainRoot: containerOnly.repo,
    sliceId: SLICE_ID,
    deps: containerOnly.deps,
  });
  assert.equal(containerOnlyResumed.phase, 'active');
  const containerOnlyNewCalls = containerOnly.sandboxCalls.slice(containerOnlyCallsBefore);
  assert.equal(containerOnlyNewCalls.filter((call) => call.name === 'startSandbox').length, 1);
  assert.equal(
    containerOnlyNewCalls.find((call) => call.name === 'startSandbox').args.sandboxRecord
      .derivedComposeFile,
    DERIVED_BASENAME,
  );
  assert.equal(fs.readFileSync(containerOnly.derivedPath, 'utf8'), expectedContainerOnly);
  assert.equal(containerOnly.readSliceRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.equal(containerOnly.readSliceRecord().cleanup.resume.derivedComposePrepared, true);
  assert.equal(containerOnly.readSliceRecord().cleanup.resume.derivedComposeWritten, true);
  assert.equal(containerOnly.readSandboxRecord().derivedComposeFile, DERIVED_BASENAME);
  assert.deepEqual(getDirty(containerOnly.worktreePath), []);
});

test('resumeSlice fails closed before stack mutation on invalid portMap, logical-port drift, recorded path mismatch, tracked derived path, and unowned existing derived file', async (t) => {
  const invalidPortFixture = await setupDerivedSliceFixture(t, {});
  const invalidBaseSandbox = invalidPortFixture.readSandboxRecord();
  const invalidVariants = [
    {
      code: 'SANDBOX_INVALID_RECORD',
      mutate: (record) => {
        const { portMap: _removed, ...rest } = record;
        return rest;
      },
    },
    {
      code: 'SANDBOX_INVALID_RECORD',
      mutate: (record) => ({ ...record, portMap: null }),
    },
    {
      code: 'SANDBOX_INVALID_RECORD',
      mutate: (record) => ({ ...record, portMap: [] }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({
        ...record,
        portMap: { '08234': record.portMap['8234'] },
      }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, abc: 12345 } }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, '70000': 12345 } }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, '8234': 0 } }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, '8234': '12345' } }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, '8234': 12345.5 } }),
    },
    {
      code: 'SANDBOX_INVALID_PORT_MAP',
      mutate: (record) => ({ ...record, portMap: { ...record.portMap, '8234': 65536 } }),
    },
  ];
  for (const variant of invalidVariants) {
    const mutated = variant.mutate(invalidBaseSandbox);
    writeSandbox(invalidPortFixture.statePaths, SLICE_ID, mutated);
    const callsBefore = invalidPortFixture.sandboxCalls.length;
    await assertSliceError(
      resumeSlice({
        mainRoot: invalidPortFixture.repo,
        sliceId: SLICE_ID,
        deps: invalidPortFixture.deps,
      }),
      /port|allocation|map/i,
      variant.code,
    );
    assert.equal(invalidPortFixture.sandboxCalls.length, callsBefore);
    assert.deepEqual(invalidPortFixture.readSandboxRecord(), mutated);
    assert.equal(invalidPortFixture.readSliceRecord().phase, 'active');
  }

  const destroyedFailure = await setupDerivedSliceFixture(t, {});
  const destroyedBase = destroyedFailure.readSandboxRecord();
  writeSandbox(destroyedFailure.statePaths, SLICE_ID, {
    ...destroyedBase,
    stackStatus: 'destroyed',
    portMap: { ...destroyedBase.portMap, '8234': 0 },
  });
  const destroyedBefore = destroyedFailure.readSandboxRecord();
  const destroyedCallsBefore = destroyedFailure.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: destroyedFailure.repo,
      sliceId: SLICE_ID,
      deps: destroyedFailure.deps,
    }),
    /port|allocation|map/i,
    'SANDBOX_INVALID_PORT_MAP',
  );
  assert.equal(destroyedFailure.sandboxCalls.length, destroyedCallsBefore);
  assert.deepEqual(destroyedFailure.readSandboxRecord(), destroyedBefore);
  assert.ok(
    destroyedFailure.readAllocations().allocations[
      `${repoHash(destroyedFailure.repo)}:${SLICE_ID}`
    ],
  );

  const drift = await setupDerivedSliceFixture(t, {});
  const driftedCompose = STANDARD_COMPOSE.replace('8234:5432', '8235:5432');
  drift.commitWorktreeFile('docker-compose.yml', driftedCompose, 'drift logical port');
  const driftCallsBefore = drift.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: drift.repo,
      sliceId: SLICE_ID,
      deps: drift.deps,
    }),
    (err) => {
      assert.match(err.message, /logical ports|recorded/i);
      assert.deepEqual(err.details?.recordedPorts, [8234]);
      assert.deepEqual(err.details?.composePorts, [8235]);
      return true;
    },
    'COMPOSE_PORTS_MISMATCH',
  );
  assert.equal(drift.sandboxCalls.length, driftCallsBefore);
  assert.equal(drift.readSliceRecord().phase, 'active');

  const pathFixture = await setupDerivedSliceFixture(t, {});
  const pathBaseSandbox = pathFixture.readSandboxRecord();
  const pathBaseSlice = pathFixture.readSliceRecord();
  const pathCallsBefore = pathFixture.sandboxCalls.length;
  const sandboxMismatch = {
    ...pathBaseSandbox,
    derivedComposeFile: 'other/.sowa-compose.generated.yml',
  };
  writeSandbox(pathFixture.statePaths, SLICE_ID, sandboxMismatch);
  await assertSliceError(
    resumeSlice({
      mainRoot: pathFixture.repo,
      sliceId: SLICE_ID,
      deps: pathFixture.deps,
    }),
    (err) => {
      assert.equal(err.details?.expected, DERIVED_BASENAME);
      assert.equal(err.details?.actual, 'other/.sowa-compose.generated.yml');
      return true;
    },
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(pathFixture.sandboxCalls.length, pathCallsBefore);
  assert.deepEqual(pathFixture.readSandboxRecord(), sandboxMismatch);

  const invalidSandboxPath = { ...pathBaseSandbox, derivedComposeFile: '../outside.yml' };
  writeSandbox(pathFixture.statePaths, SLICE_ID, invalidSandboxPath);
  await assertSliceError(
    resumeSlice({
      mainRoot: pathFixture.repo,
      sliceId: SLICE_ID,
      deps: pathFixture.deps,
    }),
    /generated|path|field/i,
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(pathFixture.sandboxCalls.length, pathCallsBefore);

  const { derivedComposeFile: _pathSandboxDerived, ...pathSandboxWithoutDerived } =
    pathBaseSandbox;
  writeSandbox(pathFixture.statePaths, SLICE_ID, pathSandboxWithoutDerived);
  writeSlice(pathFixture.statePaths, SLICE_ID, {
    ...pathBaseSlice,
    derivedComposeFile: 'other/.sowa-compose.generated.yml',
  });
  await assertSliceError(
    resumeSlice({
      mainRoot: pathFixture.repo,
      sliceId: SLICE_ID,
      deps: pathFixture.deps,
    }),
    (err) => {
      assert.equal(err.details?.expected, DERIVED_BASENAME);
      assert.equal(err.details?.actual, 'other/.sowa-compose.generated.yml');
      return true;
    },
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(pathFixture.sandboxCalls.length, pathCallsBefore);

  const tracked = await setupDerivedSliceFixture(t, {});
  tracked.writeWorktreeFile(DERIVED_BASENAME, 'tracked user content\n');
  tracked.runGit(['add', '-f', '--', DERIVED_BASENAME]);
  tracked.runGit(['commit', '-m', 'track derived compose']);
  const trackedCallsBefore = tracked.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: tracked.repo,
      sliceId: SLICE_ID,
      deps: tracked.deps,
    }),
    /tracked|generated|conflict/i,
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(tracked.sandboxCalls.length, trackedCallsBefore);
  assert.equal(fs.readFileSync(tracked.derivedPath, 'utf8'), 'tracked user content\n');
  assert.equal(tracked.readSliceRecord().phase, 'active');

  const unowned = await setupDerivedSliceFixture(t, {});
  stripSandboxDerivedComposeFile(unowned.statePaths, SLICE_ID);
  stripSliceDerivedComposeFile(unowned, { clearWritten: true });
  unowned.writeWorktreeFile(DERIVED_BASENAME, 'unowned user content\n');
  const unownedCallsBefore = unowned.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: unowned.repo,
      sliceId: SLICE_ID,
      deps: unowned.deps,
    }),
    /generated|conflict|owned/i,
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(unowned.sandboxCalls.length, unownedCallsBefore);
  assert.equal(fs.readFileSync(unowned.derivedPath, 'utf8'), 'unowned user content\n');

  fs.rmSync(unowned.derivedPath, { force: true });
  fs.mkdirSync(unowned.derivedPath);
  await assertSliceError(
    resumeSlice({
      mainRoot: unowned.repo,
      sliceId: SLICE_ID,
      deps: unowned.deps,
    }),
    /generated|conflict|regular/i,
    'COMPOSE_DERIVED_PATH_CONFLICT',
  );
  assert.equal(unowned.sandboxCalls.length, unownedCallsBefore);
  assert.equal(fs.lstatSync(unowned.derivedPath).isDirectory(), true);
});

test('resumeSlice refreshes stale and missing derived compose before health/start and repairs lost exclude', async (t) => {
  const assertRefreshResume = async (fixture, expectedContent, { expectStart }) => {
    const callsBefore = fixture.sandboxCalls.length;
    const resumed = await resumeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: fixture.deps,
    });
    assert.equal(resumed.phase, 'active');
    assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), expectedContent);
    assert.deepEqual(getDirty(fixture.worktreePath), []);
    const newCalls = fixture.sandboxCalls.slice(callsBefore);
    assert.equal(newCalls.filter((call) => call.name === 'startSandbox').length, expectStart ? 1 : 0);
    if (expectStart) {
      assert.equal(
        newCalls.find((call) => call.name === 'startSandbox').args.sandboxRecord.derivedComposeFile,
        DERIVED_BASENAME,
      );
    }
    const health = newCalls.filter((call) => call.name === 'waitForHealth');
    assert.equal(health.length, 1);
    assert.equal(health[0].args.sandboxRecord.derivedComposeFile, DERIVED_BASENAME);
    const excludeText = fixture.readExcludeText();
    assert.match(excludeText, /# >>> sowa derived compose >>>/);
    assert.ok(excludeText.includes(`/${DERIVED_BASENAME}`));
    const sliceRecord = fixture.readSliceRecord();
    assert.equal(sliceRecord.derivedComposeFile, DERIVED_BASENAME);
    assert.equal(sliceRecord.cleanup.resume.derivedComposePrepared, true);
    assert.equal(sliceRecord.cleanup.resume.derivedComposeWritten, true);
    assert.equal(fixture.readSandboxRecord().derivedComposeFile, DERIVED_BASENAME);
  };

  const running = await setupDerivedSliceFixture(t, {});
  const expectedRunning = fs.readFileSync(running.derivedPath, 'utf8');
  running.writeWorktreeFile(DERIVED_BASENAME, 'corrupt derived content\n');
  realRemoveLocalExclude(running.repo, DERIVED_BASENAME);
  await assertRefreshResume(running, expectedRunning, { expectStart: false });
  fs.rmSync(running.derivedPath, { force: true });
  realRemoveLocalExclude(running.repo, DERIVED_BASENAME);
  await assertRefreshResume(running, expectedRunning, { expectStart: false });

  const stopped = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const expectedStopped = fs.readFileSync(stopped.derivedPath, 'utf8');
  await abortSlice({ mainRoot: stopped.repo, sliceId: SLICE_ID, deps: stopped.deps });
  stopped.writeWorktreeFile(DERIVED_BASENAME, 'corrupt derived content\n');
  realRemoveLocalExclude(stopped.repo, DERIVED_BASENAME);
  await assertRefreshResume(stopped, expectedStopped, { expectStart: true });

  const stoppedMissing = await setupDerivedSliceFixture(t, { onFailed: 'containers' });
  const expectedStoppedMissing = fs.readFileSync(stoppedMissing.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: stoppedMissing.repo,
    sliceId: SLICE_ID,
    deps: stoppedMissing.deps,
  });
  fs.rmSync(stoppedMissing.derivedPath, { force: true });
  realRemoveLocalExclude(stoppedMissing.repo, DERIVED_BASENAME);
  await assertRefreshResume(stoppedMissing, expectedStoppedMissing, { expectStart: true });
});

test('resumeSlice after destroyed/absent sandbox reallocates host port values while derived content stays unchanged', async (t) => {
  const runReallocationCase = async ({ mode }) => {
    const fixture = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
    const oldSandbox = fixture.readSandboxRecord();
    const oldPort = oldSandbox.portMap['8234'];
    const derivedBefore = fs.readFileSync(fixture.derivedPath);
    if (mode === 'absent') {
      await abortSlice({
        mainRoot: fixture.repo,
        sliceId: SLICE_ID,
        deps: fixture.deps,
      });
      assert.equal(fixture.readSandboxRecord(), null);
      assert.deepEqual(fixture.readAllocations().allocations, {});
    } else {
      writeSandbox(fixture.statePaths, SLICE_ID, {
        ...oldSandbox,
        stackStatus: 'destroyed',
      });
      writeSlice(fixture.statePaths, SLICE_ID, {
        ...fixture.readSliceRecord(),
        phase: 'aborted',
      });
    }
    const baseSandboxApi = fixture.deps.sandbox;
    const resumeDeps = {
      ...fixture.deps,
      sandbox: {
        ...baseSandboxApi,
        allocateSandbox: (args) =>
          baseSandboxApi.allocateSandbox({
            ...args,
            deps: {
              ...(args.deps ?? {}),
              probePort: (port) => port !== oldPort,
            },
          }),
      },
    };
    const callsBefore = fixture.sandboxCalls.length;
    const resumed = await resumeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: resumeDeps,
    });
    assert.equal(resumed.phase, 'active');
    const derivedAfter = fs.readFileSync(fixture.derivedPath);
    assert.equal(Buffer.compare(derivedAfter, derivedBefore), 0);
    const newSandbox = fixture.readSandboxRecord();
    assert.ok(newSandbox);
    assert.notEqual(newSandbox.portMap['8234'], oldPort);
    assert.equal(newSandbox.derivedComposeFile, DERIVED_BASENAME);
    assert.equal(fixture.readSliceRecord().derivedComposeFile, DERIVED_BASENAME);
    assert.equal(fixture.readSliceRecord().cleanup.resume.derivedComposePrepared, true);
    assert.equal(fixture.readSliceRecord().cleanup.resume.derivedComposeWritten, true);
    const newCalls = fixture.sandboxCalls.slice(callsBefore);
    const allocates = newCalls.filter((call) => call.name === 'allocateSandbox');
    assert.equal(allocates.length, 1);
    assert.equal(allocates[0].args.derivedComposeFile, DERIVED_BASENAME);
    const starts = newCalls.filter((call) => call.name === 'startSandbox');
    assert.equal(starts.length, 1);
    assert.equal(starts[0].args.sandboxRecord.portMap['8234'], newSandbox.portMap['8234']);
    assert.notEqual(starts[0].args.sandboxRecord.portMap['8234'], oldPort);
    assert.equal(starts[0].args.sandboxRecord.derivedComposeFile, DERIVED_BASENAME);
    assert.equal(
      fixture.readAllocations().allocations[`${repoHash(fixture.repo)}:${SLICE_ID}`].ports['8234'],
      newSandbox.portMap['8234'],
    );
    assert.deepEqual(getDirty(fixture.worktreePath), []);
    assert.match(fixture.readExcludeText(), /# >>> sowa derived compose >>>/);
    return { mode, oldPort, newPort: newSandbox.portMap['8234'] };
  };

  const absentResult = await runReallocationCase({ mode: 'absent' });
  assert.notEqual(absentResult.newPort, absentResult.oldPort);
  const destroyedResult = await runReallocationCase({ mode: 'destroyed' });
  assert.notEqual(destroyedResult.newPort, destroyedResult.oldPort);
});

test('resumeSlice wraps stale-refresh unlink failure as COMPOSE_DERIVED_WRITE_FAILED', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, {});
  fixture.writeWorktreeFile(DERIVED_BASENAME, 'corrupt derived content\n');
  const originalUnlink = fs.unlinkSync;
  const unlinkTargets = [];
  const unlinkMock = mock.method(fs, 'unlinkSync', (target) => {
    if (path.resolve(String(target)) === path.resolve(fixture.derivedPath)) {
      unlinkTargets.push(String(target));
      const err = new Error('simulated unlink failure');
      err.code = 'EPERM';
      throw err;
    }
    return originalUnlink(target);
  });
  t.after(() => unlinkMock.mock.restore());
  const callsBefore = fixture.sandboxCalls.length;
  await assertSliceError(
    resumeSlice({
      mainRoot: fixture.repo,
      sliceId: SLICE_ID,
      deps: fixture.deps,
    }),
    (err) => {
      assert.equal(err.details?.path, DERIVED_BASENAME);
      assert.equal(err.details?.causeCode, 'EPERM');
      assert.match(err.details?.error ?? '', /simulated unlink failure/);
      assert.match(err.message, /generated compose|write/i);
      return true;
    },
    'COMPOSE_DERIVED_WRITE_FAILED',
  );
  assert.equal(unlinkTargets.length, 1);
  assert.equal(fixture.sandboxCalls.length, callsBefore);
  assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), 'corrupt derived content\n');
  const sliceRecord = fixture.readSliceRecord();
  assert.equal(sliceRecord.phase, 'active');
  assert.notEqual(sliceRecord.cleanup?.resume?.derivedComposeWritten, true);
});

test('resumeSlice keeps legacy tokenized compose with long literal container_name on the original path', async (t) => {
  const legacyBaseCompose = [
    'services:',
    '  postgres:',
    '    image: postgres:16',
    '    container_name: legacy-postgres',
    '    ports:',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?port}:5432"',
    '',
  ].join('\n');
  const longLegacyCompose = [
    'services:',
    '  postgres:',
    '    image: postgres:16',
    `    container_name: ${'a'.repeat(240)}`,
    '    ports:',
    '      - "127.0.0.1:${SOWA_HOST_PORT_5432:?port}:5432"',
    '',
  ].join('\n');
  const fixture = await setupDerivedSliceFixture(t, {
    composeText: legacyBaseCompose,
    onFailed: 'containers',
  });
  await abortSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps: fixture.deps,
  });
  stripSandboxDerivedComposeFile(fixture.statePaths, SLICE_ID);
  assert.equal(fixture.readSliceRecord().derivedComposeFile, DERIVED_BASENAME);
  fixture.commitWorktreeFile(
    'docker-compose.yml',
    longLegacyCompose,
    'use long legacy container name',
  );
  let deriveCalls = 0;
  const resumeDeps = {
    ...fixture.deps,
    compose: {
      deriveCompose: () => {
        deriveCalls += 1;
        throw new Error('deriveCompose must not be called for legacy compose');
      },
    },
  };
  const callsBefore = fixture.sandboxCalls.length;
  const resumed = await resumeSlice({
    mainRoot: fixture.repo,
    sliceId: SLICE_ID,
    deps: resumeDeps,
  });
  assert.equal(resumed.phase, 'active');
  assert.equal(deriveCalls, 0);
  const newCalls = fixture.sandboxCalls.slice(callsBefore);
  const starts = newCalls.filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.equal(
    Object.hasOwn(starts[0].args.sandboxRecord, 'derivedComposeFile'),
    false,
  );
  assert.equal(starts[0].args.sandboxRecord.composeFile, 'docker-compose.yml');
  const health = newCalls.filter((call) => call.name === 'waitForHealth');
  assert.equal(health.length, 1);
  assert.equal(Object.hasOwn(health[0].args.sandboxRecord, 'derivedComposeFile'), false);
  const running = fixture.readSandboxRecord();
  assert.equal(running.stackStatus, 'running');
  assert.equal(running.composeFile, 'docker-compose.yml');
  assert.equal(Object.hasOwn(running, 'derivedComposeFile'), false);
  const sliceRecord = fixture.readSliceRecord();
  assert.equal(sliceRecord.phase, 'active');
  assert.notEqual(sliceRecord.cleanup?.resume?.derivedComposePrepared, true);
  assert.notEqual(sliceRecord.cleanup?.resume?.derivedComposeWritten, true);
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

test('discardSlice returns transient deferred warning and retries after cleanup failure', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  const removeCalls = [];
  let excludeAttempts = 0;
  const discardDeps = {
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
    discardSlice({
      mainRoot: repo,
      sliceId: SLICE_ID,
      force: true,
      deps: discardDeps,
    }),
    /exclude removal failed|discard/i,
  );
  const failed = readSlice(statePaths, SLICE_ID);
  assert.ok(failed);
  assert.equal(failed.phase, 'discarding');
  assert.notEqual(failed.cleanup?.discard?.worktreeRemoved, true);
  assert.equal(removeCalls.length, 1);

  const retried = await discardSlice({
    mainRoot: repo,
    sliceId: SLICE_ID,
    force: true,
    deps: discardDeps,
  });

  assert.deepEqual(retried, {
    deleted: true,
    warnings: [deferredWorktreeWarning(SLICE_ID, worktreePath)],
  });
  assert.equal(removeCalls.length, 2);
  assert.equal(path.resolve(removeCalls[0].mainRoot), path.resolve(repo));
  assert.equal(removeCalls[0].sliceId, SLICE_ID);
  assert.deepEqual(removeCalls[0].options, { force: true });
  assert.equal(readSlice(statePaths, SLICE_ID), null);
  for (const record of fixture.writeSnapshots) {
    assert.equal(Object.prototype.hasOwnProperty.call(record, 'warnings'), false);
  }
});

test('recoverSlice returns transient deferred warning for resumed discard', async (t) => {
  const fixture = await setupActiveSlice(t, {
    sandbox: true,
    onVerifiedClosed: 'volumes',
    composeText: STANDARD_COMPOSE,
  });
  const { repo, statePaths, worktreePath, deps } = fixture;
  writeSlice(statePaths, SLICE_ID, {
    ...fixture.record,
    phase: 'discarding',
    pendingMove: null,
    sessionId: null,
    cleanup: {
      ...(fixture.record.cleanup ?? {}),
      discard: {
        force: true,
        step: 'cleanup',
        sessionConfirmed: true,
        sessionIds: [],
      },
    },
  });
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
