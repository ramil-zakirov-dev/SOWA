import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { canonicalSliceId, repoHash } from '../../scripts/slice/config.mjs';
import { getBranchTip, getDirty, getGitCommonDir, getHead } from '../../scripts/slice/git.mjs';
import {
  readAllocations,
  readSandbox,
  readSlice,
  resolveStatePaths,
  writeAllocations,
  writeSandbox,
  writeSlice,
} from '../../scripts/slice/state.mjs';
import { startSlice, recoverStartPhases } from '../../scripts/slice/lifecycle.mjs';

const FIXED_MS = Date.parse('2026-12-20T10:00:00.000Z');
const FIXED_ISO = new Date(FIXED_MS).toISOString();
const DEFAULT_COMPOSE =
  'services:\n  postgres:\n    image: postgres:16\n    ports:\n      - "127.0.0.1:${SOWA_HOST_PORT_5432:?port}:5432"\n';
const PG_TEMPLATE = 'postgresql://u:${PG_PASS}@{ip}:5432/db';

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

const gitOut = (cwd, args) => runGit(cwd, args).stdout.trim();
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
  const dir = makeTempDir(t, 'sowa-lifecycle-repo-');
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
  healthService = null,
  env = {},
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
    teardown: { on_verified_closed: 'volumes', on_failed: 'containers' },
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
    commit = true,
  } = {},
) => {
  const repo = initRepo(t);
  if (gitignore !== null) writeFile(repo, '.gitignore', gitignore);
  if (config !== null) writeConfig(repo, config);
  writeFile(repo, 'README.md', 'base\n');
  for (const [relPath, content] of Object.entries(files)) {
    writeFile(repo, relPath, content);
  }
  if (commit) commitAll(repo, 'init');
  return repo;
};

const setupSandboxRepo = (
  t,
  { configOverrides = {}, composeText = DEFAULT_COMPOSE, gitignore, files = {} } = {},
) => {
  const config = makeConfig({
    sandbox: true,
    healthService: 'postgres',
    env: { PG_URL: PG_TEMPLATE },
    ...configOverrides,
  });
  const repo = setupRepo(t, {
    config,
    gitignore,
    files: {
      'docker-compose.yml': composeText,
      ...files,
    },
  });
  return { repo, config };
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

const assertNoMutation = (repo, stateHome, sliceId) => {
  assert.equal(exists(repo, `.worktrees/${sliceId}`), false);
  assert.equal(exists(repo, '.git/sowa'), false);
  assert.equal(branchExists(repo, `feat/${sliceId}`), false);
  if (stateHome) {
    assert.equal(fs.existsSync(path.join(stateHome, 'allocations.json')), false);
  }
};

const forbiddenDep = (name) => () => {
  throw new Error(`unexpected dependency call: ${name}`);
};

const createFakeSession = ({ initialDirectory, onMove, onGetDirectory } = {}) => {
  const session = {
    state: { directory: initialDirectory },
    calls: [],
    onMove: null,
    onGetDirectory: null,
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

const createFakePortproxy = ({ overrides = {}, onSync, onClear, onHelper } = {}) => {
  const api = {
    calls: [],
    isHelperInstalled: (args) => {
      api.calls.push({ name: 'isHelperInstalled', args });
      if (onHelper) return onHelper(args);
      return { installed: true, versionMatches: true };
    },
    helperInstallHint: () =>
      'Run "node scripts/slice.mjs portproxy install" from an elevated terminal and approve the UAC prompt.',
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
  Object.assign(api, overrides);
  return api;
};

const createFakeSandboxRuntime = ({ paths, calls, onStart, onWait, onStop, sliceId }) => ({
  startSandbox: (args) => {
    calls.push({ name: 'startSandbox', args });
    assert.equal(
      fs.existsSync(paths.sliceLockPath(sliceId)),
      true,
      'slice lock must be held while starting sandbox',
    );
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

test('startSlice rejects missing or disabled config with zero mutation', async (t) => {
  const missingRepo = initRepo(t);
  writeFile(missingRepo, 'README.md', 'base\n');
  commitAll(missingRepo, 'init');
  const missingDocs = writeDocs(missingRepo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  await assertSliceError(
    startSlice({
      mainRoot: missingRepo,
      specPath: missingDocs.specPath,
      planPath: missingDocs.planPath,
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /disabled|config/i,
  );
  assertNoMutation(missingRepo, stateHome, 'demo-slice');

  const disabledRepo = setupRepo(t, {
    config: makeConfig({ sandbox: false }),
  });
  // Force worktree.enabled=false while keeping a valid config file.
  const disabledConfig = makeConfig();
  disabledConfig.worktree.enabled = false;
  writeConfig(disabledRepo, disabledConfig);
  commitAll(disabledRepo, 'disable isolation');
  const disabledDocs = writeDocs(disabledRepo);

  await assertSliceError(
    startSlice({
      mainRoot: disabledRepo,
      specPath: disabledDocs.specPath,
      planPath: disabledDocs.planPath,
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /disabled/i,
  );
  assertNoMutation(disabledRepo, stateHome, 'demo-slice');
});

test('startSlice requires session capability for plugin starts and refuses linked worktrees or detached HEAD', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      sessionId: 'session-1',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /session/i,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');

  const linkedPath = path.join(repo, '.worktrees', 'linked');
  runGit(repo, ['worktree', 'add', '-b', 'linked-branch', linkedPath]);
  const preexistingLinkedDirty = getDirty(linkedPath);
  await assertSliceError(
    startSlice({
      mainRoot: linkedPath,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /main worktree|linked worktree/i,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');
  assert.deepEqual(getDirty(linkedPath), preexistingLinkedDirty);

  const detachedRepo = setupRepo(t);
  const detachedDocs = writeDocs(detachedRepo);
  const head = getHead(detachedRepo);
  runGit(detachedRepo, ['checkout', '--detach', head]);

  await assertSliceError(
    startSlice({
      mainRoot: detachedRepo,
      specPath: detachedDocs.specPath,
      planPath: detachedDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /detached/i,
  );
  assertNoMutation(detachedRepo, stateHome, 'demo-slice');
});

test('startSlice requires .worktrees/<id> to be ignored before any mutation', async (t) => {
  const repo = setupRepo(t, { gitignore: '.env\n' });
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /\.gitignore|\.worktrees/i,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
});

test('startSlice rejects dirty extra paths and lists actual dirty paths with the rule', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  writeFile(repo, 'scratch.txt', 'extra\n');
  writeFile(repo, 'staged.txt', 'staged\n');
  runGit(repo, ['add', 'staged.txt']);
  writeFile(repo, 'README.md', 'modified\n');
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    (err) => {
      for (const dirtyPath of ['scratch.txt', 'staged.txt', 'README.md']) {
        assert.match(err.message, new RegExp(dirtyPath.replace('.', '\\.')));
      }
      assert.match(err.message, /untracked|clean/i);
      return true;
    },
  );
  assertNoMutation(repo, stateHome, 'demo-slice');
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
});

test('startSlice rejects tracked, staged, or ignored spec/plan files without mutation', async (t) => {
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  const trackedRepo = setupRepo(t);
  const trackedDocs = writeDocs(trackedRepo);
  commitAll(trackedRepo, 'track spec');
  await assertSliceError(
    startSlice({
      mainRoot: trackedRepo,
      specPath: trackedDocs.specPath,
      planPath: trackedDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /tracked|HEAD|untracked/i,
  );
  assertNoMutation(trackedRepo, stateHome, 'demo-slice');

  const stagedRepo = setupRepo(t);
  const stagedDocs = writeDocs(stagedRepo);
  runGit(stagedRepo, ['add', '--', stagedDocs.specPath]);
  await assertSliceError(
    startSlice({
      mainRoot: stagedRepo,
      specPath: stagedDocs.specPath,
      planPath: stagedDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /untracked|clean/i,
  );
  assertNoMutation(stagedRepo, stateHome, 'demo-slice');

  const ignoredRepo = setupRepo(t, { gitignore: '.worktrees/\ndocs/superpowers/plans/\n' });
  const ignoredDocs = writeDocs(ignoredRepo);
  await assertSliceError(
    startSlice({
      mainRoot: ignoredRepo,
      specPath: ignoredDocs.specPath,
      planPath: ignoredDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /untracked|clean|ignored/i,
  );
  assertNoMutation(ignoredRepo, stateHome, 'demo-slice');

  const ignoredConfigRepo = setupRepo(t, {
    gitignore: '.worktrees/\n.sowa/\n',
  });
  const ignoredConfigDocs = writeDocs(ignoredConfigRepo);
  await assertSliceError(
    startSlice({
      mainRoot: ignoredConfigRepo,
      specPath: ignoredConfigDocs.specPath,
      planPath: ignoredConfigDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /config\.json|committed|tracked/i,
  );
  assertNoMutation(ignoredConfigRepo, stateHome, 'demo-slice');
});

test('startSlice sandbox preflight rejects untracked/dirty compose, missing helper, missing env, and managed .env keys before mutation', async (t) => {
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeConfig(
    repo,
    makeConfig({
      sandbox: true,
      healthService: 'postgres',
      env: { PG_URL: PG_TEMPLATE },
    }),
  );
  writeFile(repo, 'README.md', 'base\n');
  commitAll(repo, 'init');
  writeFile(repo, 'docker-compose.yml', DEFAULT_COMPOSE);
  const docs = writeDocs(repo);
  const portproxy = createFakePortproxy();
  const sandbox = {
    allocateSandbox: forbiddenDep('allocateSandbox'),
    startSandbox: forbiddenDep('startSandbox'),
    waitForHealth: forbiddenDep('waitForHealth'),
    stopSandbox: forbiddenDep('stopSandbox'),
  };

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      env: { PG_PASS: 'secret-value' },
      stateHome,
      deps: { sandbox, portproxy, env: { PG_PASS: 'secret-value' }, now: () => FIXED_MS },
    }),
    /compose.*HEAD|commit|tracked/i,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');
  assert.equal(portproxy.calls.some((entry) => entry.name === 'syncPortproxy'), false);

  runGit(repo, ['add', '--', 'docker-compose.yml']);
  runGit(repo, ['commit', '-m', 'add compose']);
  writeFile(repo, 'docker-compose.yml', `${DEFAULT_COMPOSE}# dirty change\n`);
  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      env: { PG_PASS: 'secret-value' },
      stateHome,
      deps: { sandbox, portproxy, env: { PG_PASS: 'secret-value' }, now: () => FIXED_MS },
    }),
    /docker-compose\.yml/,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');

  runGit(repo, ['checkout', '--', 'docker-compose.yml']);
  const missingHelper = createFakePortproxy({
    onHelper: () => ({ installed: false, versionMatches: false, reason: 'helper files missing' }),
  });
  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      env: { PG_PASS: 'secret-value' },
      stateHome,
      deps: { sandbox, portproxy: missingHelper, env: { PG_PASS: 'secret-value' }, now: () => FIXED_MS },
    }),
    /portproxy install|helper/i,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      env: {},
      stateHome,
      deps: { sandbox, portproxy, env: {}, now: () => FIXED_MS },
    }),
    /PG_PASS/,
  );
  assertNoMutation(repo, stateHome, 'demo-slice');

  writeFile(repo, '.env', 'SOWA_HOST_PORT_5432=9999\nOTHER_KEY=do-not-leak\n');
  runGit(repo, ['add', '--', '.env']);
  runGit(repo, ['commit', '-m', 'managed env file']);
  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      sliceId: 'demo-slice',
      env: { PG_PASS: 'secret-value' },
      stateHome,
      deps: { sandbox, portproxy, env: { PG_PASS: 'secret-value' }, now: () => FIXED_MS },
    }),
    (err) => {
      assert.match(err.message, /SOWA_HOST_PORT_5432/);
      assert.doesNotMatch(err.message, /do-not-leak/);
      return true;
    },
  );
  assertNoMutation(repo, stateHome, 'demo-slice');
});

test('startSlice refuses existing slice record, sandbox record, worktree, branch, or allocation', async (t) => {
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  const branchRepo = setupRepo(t);
  const branchDocs = writeDocs(branchRepo);
  runGit(branchRepo, ['branch', 'feat/demo-slice']);
  await assertSliceError(
    startSlice({
      mainRoot: branchRepo,
      specPath: branchDocs.specPath,
      planPath: branchDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /branch.*exists|already exists/i,
  );
  assert.equal(exists(branchRepo, '.worktrees/demo-slice'), false);
  assert.equal(exists(branchRepo, '.git/sowa'), false);
  assert.equal(branchExists(branchRepo, 'feat/demo-slice'), true);
  assert.deepEqual(readBytes(branchRepo, branchDocs.specPath), branchDocs.specBytes);
  assert.deepEqual(readBytes(branchRepo, branchDocs.planPath), branchDocs.planBytes);

  const worktreeRepo = setupRepo(t);
  const worktreeDocs = writeDocs(worktreeRepo);
  fs.mkdirSync(path.join(worktreeRepo, '.worktrees', 'demo-slice'), { recursive: true });
  await assertSliceError(
    startSlice({
      mainRoot: worktreeRepo,
      specPath: worktreeDocs.specPath,
      planPath: worktreeDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /worktree.*exists|already exists/i,
  );
  assert.equal(branchExists(worktreeRepo, 'feat/demo-slice'), false);
  assert.equal(exists(worktreeRepo, '.git/sowa'), false);

  const sliceRepo = setupRepo(t);
  const sliceDocs = writeDocs(sliceRepo);
  const slicePaths = statePathsFor(sliceRepo);
  writeSlice(slicePaths, 'demo-slice', { schemaVersion: 1, sliceId: 'demo-slice' });
  await assertSliceError(
    startSlice({
      mainRoot: sliceRepo,
      specPath: sliceDocs.specPath,
      planPath: sliceDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /state|resume|recover|exists/i,
  );
  assert.equal(branchExists(sliceRepo, 'feat/demo-slice'), false);
  assert.equal(exists(sliceRepo, '.worktrees/demo-slice'), false);

  const sandboxRepo = setupRepo(t);
  const sandboxDocs = writeDocs(sandboxRepo);
  const sandboxPaths = statePathsFor(sandboxRepo);
  writeSandbox(sandboxPaths, 'demo-slice', { schemaVersion: 1, sliceId: 'demo-slice' });
  await assertSliceError(
    startSlice({
      mainRoot: sandboxRepo,
      specPath: sandboxDocs.specPath,
      planPath: sandboxDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /sandbox|teardown|discard|exists/i,
  );
  assert.equal(branchExists(sandboxRepo, 'feat/demo-slice'), false);

  const allocationRepo = setupRepo(t);
  const allocationDocs = writeDocs(allocationRepo);
  const allocations = readAllocations(stateHome);
  allocations.allocations[`${repoHash(allocationRepo)}:demo-slice`] = {
    ip: '127.0.0.9',
    ports: {},
  };
  writeAllocations(stateHome, allocations);
  await assertSliceError(
    startSlice({
      mainRoot: allocationRepo,
      specPath: allocationDocs.specPath,
      planPath: allocationDocs.planPath,
      sliceId: 'demo-slice',
      stateHome,
      deps: { env: {}, now: () => FIXED_MS },
    }),
    /allocation.*exists|already exists/i,
  );
  assert.equal(branchExists(allocationRepo, 'feat/demo-slice'), false);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      readAllocations(stateHome).allocations,
      `${repoHash(allocationRepo)}:demo-slice`,
    ),
    true,
  );
});

test('startSlice without session or sandbox transfers docs, copies ignored files, commits only docs, and becomes active', async (t) => {
  const repo = setupRepo(t, {
    config: makeConfig({ sandbox: false, copy: ['.env'] }),
    gitignore: '.worktrees/\n.env\n',
  });
  writeFile(repo, '.env', 'SECRET=copy-me\n');
  const docs = writeDocs(repo);
  const integrationBaseSha = getHead(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const deps = {
    env: {},
    stateHome,
    now: () => FIXED_MS,
    sandbox: {
      allocateSandbox: forbiddenDep('allocateSandbox'),
      startSandbox: forbiddenDep('startSandbox'),
      waitForHealth: forbiddenDep('waitForHealth'),
      stopSandbox: forbiddenDep('stopSandbox'),
      releaseSandboxAllocation: forbiddenDep('releaseSandboxAllocation'),
    },
    portproxy: {
      isHelperInstalled: forbiddenDep('isHelperInstalled'),
      syncPortproxy: forbiddenDep('syncPortproxy'),
      clearPortproxyRules: forbiddenDep('clearPortproxyRules'),
      helperInstallHint: () => 'hint',
    },
  };

  const record = await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env: {},
    stateHome,
    deps,
  });

  const expectedKeys = [
    'branch',
    'cleanup',
    'config',
    'createdAt',
    'integrationBaseSha',
    'integrationBranch',
    'mainRoot',
    'mergedSha',
    'pendingMove',
    'phase',
    'planPath',
    'sandboxEnabled',
    'schemaVersion',
    'sessionId',
    'sliceBaseSha',
    'sliceId',
    'specPath',
    'updatedAt',
    'worktreePath',
  ];
  assert.deepEqual(Object.keys(record).sort(), expectedKeys);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.sliceId, 'demo-slice');
  assert.equal(record.specPath, docs.specPath);
  assert.equal(record.planPath, docs.planPath);
  assert.equal(record.worktreePath, path.join(repo, '.worktrees', 'demo-slice'));
  assert.equal(record.branch, 'feat/demo-slice');
  assert.equal(record.integrationBranch, 'main');
  assert.equal(path.resolve(record.mainRoot), path.resolve(repo));
  assert.equal(record.integrationBaseSha, integrationBaseSha);
  assert.equal(record.sliceBaseSha, getBranchTip(repo, 'feat/demo-slice'));
  assert.notEqual(record.sliceBaseSha, integrationBaseSha);
  assert.equal(record.phase, 'active');
  assert.equal(record.pendingMove, null);
  assert.equal(record.sessionId, null);
  assert.equal(record.sandboxEnabled, false);
  assert.equal(record.mergedSha, null);
  assert.equal(typeof record.cleanup, 'object');
  assert.equal(record.createdAt, FIXED_ISO);
  assert.equal(record.updatedAt, FIXED_ISO);
  assert.deepEqual(record.config.worktree, { enabled: true, copy: ['.env'] });
  assert.equal(record.config.sandbox.enabled, false);
  assert.equal('filePresent' in record.config, false);

  assert.equal(getHead(repo), integrationBaseSha);
  assert.deepEqual(getDirty(repo), []);
  assert.equal(fs.existsSync(path.join(repo, docs.specPath)), false);
  assert.equal(fs.existsSync(path.join(repo, docs.planPath)), false);
  assert.deepEqual(readBytes(repo, `.worktrees/demo-slice/${docs.specPath}`), docs.specBytes);
  assert.deepEqual(readBytes(repo, `.worktrees/demo-slice/${docs.planPath}`), docs.planBytes);
  assert.equal(
    fs.readFileSync(path.join(repo, '.worktrees', 'demo-slice', '.env'), 'utf8'),
    'SECRET=copy-me\n',
  );
  assert.equal(
    gitOut(repo, ['rev-list', '--count', `${integrationBaseSha}..feat/demo-slice`]),
    '1',
  );
  const committedFiles = gitOut(repo, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    'feat/demo-slice',
  ])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(committedFiles, [docs.planPath, docs.specPath].sort());
  assert.equal(getDirty(path.join(repo, '.worktrees', 'demo-slice')).length, 0);

  assert.deepEqual(readSlice(statePaths, 'demo-slice'), record);
  assert.equal(fs.existsSync(statePaths.docsBackupDir('demo-slice')), true);
  assert.deepEqual(
    readBytes(statePaths.docsBackupDir('demo-slice'), docs.specPath),
    docs.specBytes,
  );
  assert.deepEqual(
    readBytes(statePaths.docsBackupDir('demo-slice'), docs.planPath),
    docs.planBytes,
  );
});

test('startSlice sandbox start allocates under lock order, starts stack, syncs portproxy, and keeps only templates', async (t) => {
  const { repo } = setupSandboxRepo(t);
  const docs = writeDocs(repo);
  const integrationBaseSha = getHead(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const sliceId = 'demo-slice';
  const env = { PG_PASS: 'supersecret-value' };
  const now = () => FIXED_MS;
  const sandboxCalls = [];
  const sandboxApi = createFakeSandboxRuntime({
    paths: statePaths,
    calls: sandboxCalls,
    sliceId,
  });
  const portproxy = createFakePortproxy({
    onSync: (args) => {
      assert.equal(fs.existsSync(statePaths.sliceLockPath(sliceId)), true);
      assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
      return { ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules };
    },
  });

  const record = await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env,
    stateHome,
    deps: {
      env,
      stateHome,
      now,
      sandboxDeps: { probeIp: () => true, probePort: () => true, now },
      sandbox: sandboxApi,
      portproxy,
    },
  });

  assert.equal(record.phase, 'active');
  assert.equal(record.sandboxEnabled, true);
  assert.equal(record.config.sandbox.env.PG_URL, PG_TEMPLATE);
  const serializedRecord = fs.readFileSync(statePaths.sliceFile(sliceId), 'utf8');
  assert.equal(serializedRecord.includes('supersecret-value'), false);
  assert.equal(serializedRecord.includes('${PG_PASS}'), true);
  assert.equal(record.integrationBaseSha, integrationBaseSha);

  const sandboxRecord = readSandbox(statePaths, sliceId);
  assert.ok(sandboxRecord);
  assert.equal(sandboxRecord.stackStatus, 'running');
  assert.match(sandboxRecord.ip, /^127\.0\.0\.\d+$/);
  assert.ok(Number.isInteger(sandboxRecord.portMap['5432']));
  const registry = readAllocations(stateHome);
  const allocationEntry = registry.allocations[`${repoHash(repo)}:${sliceId}`];
  assert.ok(allocationEntry);
  assert.equal(allocationEntry.ip, sandboxRecord.ip);
  assert.deepEqual(allocationEntry.ports, sandboxRecord.portMap);

  assert.equal(sandboxCalls.filter((entry) => entry.name === 'startSandbox').length, 1);
  assert.equal(sandboxCalls.filter((entry) => entry.name === 'waitForHealth').length, 1);
  assert.equal(sandboxCalls.filter((entry) => entry.name === 'stopSandbox').length, 0);
  const syncCalls = portproxy.calls.filter((entry) => entry.name === 'syncPortproxy');
  assert.equal(syncCalls.length, 1);
  assert.deepEqual(syncCalls[0].args.rules, [
    {
      listenAddress: sandboxRecord.ip,
      listenPort: 5432,
      connectAddress: '127.0.0.1',
      connectPort: sandboxRecord.portMap['5432'],
    },
  ]);
  assert.equal(portproxy.calls.some((entry) => entry.name === 'clearPortproxyRules'), false);
  assert.equal(
    portproxy.calls.some((entry) => entry.name === 'isHelperInstalled'),
    true,
  );
});

test('startSlice plugin start confirms session directory in worktree and becomes active', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const worktreePath = path.join(repo, '.worktrees', 'demo-slice');
  const session = createFakeSession({ initialDirectory: path.resolve(repo) });
  session.onMove = (sessionId, directory, state) => {
    assert.equal(sessionId, 'session-1');
    assert.equal(directory, worktreePath);
    state.directory = directory;
  };

  const record = await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env: {},
    stateHome,
    sessionId: 'session-1',
    session,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });

  assert.equal(record.phase, 'active');
  assert.equal(record.sessionId, 'session-1');
  assert.equal(record.pendingMove, null);
  assert.deepEqual(
    session.calls.filter((call) => call.op === 'move'),
    [{ op: 'move', sessionId: 'session-1', directory: worktreePath }],
  );
  assert.ok(session.calls.some((call) => call.op === 'getDirectory' && call.sessionId === 'session-1'));
  assert.equal(fs.existsSync(worktreePath), true);
});

test('startSlice plugin start persists awaiting_session_move when move is not reflected yet', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const worktreePath = path.join(repo, '.worktrees', 'demo-slice');
  const session = createFakeSession({ initialDirectory: path.resolve(repo) });
  session.onMove = (sessionId, directory) => {
    assert.equal(sessionId, 'session-1');
    assert.equal(directory, worktreePath);
  };

  const record = await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env: {},
    stateHome,
    sessionId: 'session-1',
    session,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });

  assert.equal(record.phase, 'awaiting_session_move');
  assert.equal(record.sessionId, 'session-1');
  assert.deepEqual(record.pendingMove, {
    sessionId: 'session-1',
    targetDirectory: worktreePath,
    reason: 'start',
  });
  assert.equal(fs.existsSync(worktreePath), true);
  assert.deepEqual(readSlice(statePaths, 'demo-slice'), record);
  assert.equal(fs.existsSync(statePaths.docsBackupDir('demo-slice')), true);
});

test('startSlice rolls back completely when session.move rejects, including stack, portproxy, docs, and allocation', async (t) => {
  const { repo } = setupSandboxRepo(t);
  const docs = writeDocs(repo);
  const integrationBaseSha = getHead(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const sliceId = 'demo-slice';
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  const env = { PG_PASS: 'rollback-secret' };
  const now = () => FIXED_MS;
  const sandboxCalls = [];
  const events = [];
  const sandboxApi = createFakeSandboxRuntime({
    paths: statePaths,
    calls: sandboxCalls,
    sliceId,
  });
  const portproxy = createFakePortproxy({
    onSync: (args) => {
      events.push('sync');
      return { ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules };
    },
    onClear: () => {
      events.push('clear');
      return { ownerKey: 'owner', requestId: 2, ok: true, appliedRules: [] };
    },
  });
  const session = createFakeSession({
    initialDirectory: path.resolve(repo),
    onGetDirectory: () => {
      events.push(`getDirectory:${fs.existsSync(worktreePath)}`);
      return path.resolve(repo);
    },
    onMove: () => {
      throw new Error('host rejected session move');
    },
  });

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      env,
      stateHome,
      sessionId: 'session-1',
      session,
      deps: {
        env,
        stateHome,
        now,
        sandboxDeps: { probeIp: () => true, probePort: () => true, now },
        sandbox: sandboxApi,
        portproxy,
      },
    }),
    /move|session/i,
  );

  const stops = sandboxCalls.filter((entry) => entry.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(portproxy.calls.some((entry) => entry.name === 'clearPortproxyRules'), true);
  assert.equal(portproxy.calls.some((entry) => entry.name === 'syncPortproxy'), true);
  assert.equal(events.includes('clear'), true);
  assert.equal(events.includes('getDirectory:true'), true);

  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, 'feat/demo-slice'), false);
  assert.equal(exists(repo, '.git/sowa/slices/demo-slice.json'), false);
  assert.equal(exists(repo, '.git/sowa/sandboxes/demo-slice.json'), false);
  assert.equal(fs.existsSync(statePaths.docsBackupDir('demo-slice')), false);
  assert.equal(fs.existsSync(path.join(statePaths.slicesDir, 'demo-slice')), false);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(getHead(repo), integrationBaseSha);
  const dirty = getDirty(repo);
  assert.deepEqual(
    dirty.map((entry) => entry.path).sort(),
    [docs.specPath, docs.planPath].sort(),
  );
  assert.ok(dirty.every((entry) => entry.status === '??'));
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
});

test('startSlice rolls back when worktree.copy fails and makes no sandbox or portproxy calls when sandbox is disabled', async (t) => {
  const repo = setupRepo(t, {
    config: makeConfig({ sandbox: false, copy: ['.env'] }),
    gitignore: '.worktrees/\n.env\n',
  });
  const docs = writeDocs(repo);
  const integrationBaseSha = getHead(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const deps = {
    env: {},
    stateHome,
    now: () => FIXED_MS,
    sandbox: {
      allocateSandbox: forbiddenDep('allocateSandbox'),
      startSandbox: forbiddenDep('startSandbox'),
      waitForHealth: forbiddenDep('waitForHealth'),
      stopSandbox: forbiddenDep('stopSandbox'),
      releaseSandboxAllocation: forbiddenDep('releaseSandboxAllocation'),
    },
    portproxy: {
      isHelperInstalled: forbiddenDep('isHelperInstalled'),
      syncPortproxy: forbiddenDep('syncPortproxy'),
      clearPortproxyRules: forbiddenDep('clearPortproxyRules'),
      helperInstallHint: () => 'hint',
    },
  };

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      env: {},
      stateHome,
      deps,
    }),
    /\.env|missing|copy/i,
  );

  assert.equal(exists(repo, '.worktrees/demo-slice'), false);
  assert.equal(branchExists(repo, 'feat/demo-slice'), false);
  assert.equal(exists(repo, '.git/sowa/slices/demo-slice.json'), false);
  const statePaths = statePathsFor(repo);
  assert.equal(fs.existsSync(statePaths.docsBackupDir('demo-slice')), false);
  assert.equal(getHead(repo), integrationBaseSha);
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
  assert.deepEqual(
    getDirty(repo)
      .map((entry) => entry.path)
      .sort(),
    [docs.specPath, docs.planPath].sort(),
  );
});

test('startSlice keeps rolling_back when the bound session cannot be confirmed in main, and recoverStartPhases resumes rollback', async (t) => {
  const { repo } = setupSandboxRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const sliceId = 'demo-slice';
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  const env = { PG_PASS: 'rollback-secret' };
  const now = () => FIXED_MS;
  const sandboxCalls = [];
  const sandboxApi = createFakeSandboxRuntime({
    paths: statePaths,
    calls: sandboxCalls,
    sliceId,
  });
  const portproxy = createFakePortproxy({
    onSync: (args) => ({ ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules }),
    onClear: () => ({ ownerKey: 'owner', requestId: 2, ok: true, appliedRules: [] }),
  });
  const session = createFakeSession({ initialDirectory: path.resolve(repo) });
  session.onMove = (sessionId, directory, state) => {
    if (directory === worktreePath) {
      state.directory = worktreePath;
      throw new Error('move rejected after relocation');
    }
    throw new Error('session is stuck in worktree');
  };
  const deps = {
    env,
    stateHome,
    now,
    sandboxDeps: { probeIp: () => true, probePort: () => true, now },
    sandbox: sandboxApi,
    portproxy,
  };

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      env,
      stateHome,
      sessionId: 'session-1',
      session,
      deps,
    }),
    /session|rollback/i,
  );

  const record = readSlice(statePaths, sliceId);
  assert.ok(record);
  assert.equal(record.phase, 'rolling_back');
  assert.deepEqual(record.pendingMove, {
    sessionId: 'session-1',
    targetDirectory: path.resolve(repo),
    reason: 'rollback',
  });
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, 'feat/demo-slice'), true);
  assert.equal(sandboxCalls.some((entry) => entry.name === 'stopSandbox'), false);
  assert.ok(readSandbox(statePaths, sliceId));
  assert.ok(readAllocations(stateHome).allocations[`${repoHash(repo)}:${sliceId}`]);
  assert.equal(fs.existsSync(statePaths.docsBackupDir(sliceId)), true);
  assert.equal(fs.existsSync(path.join(repo, docs.specPath)), false);

  session.onMove = (sessionId, directory, state) => {
    assert.equal(sessionId, 'session-1');
    assert.equal(directory, path.resolve(repo));
    assert.equal(fs.existsSync(worktreePath), true);
    state.directory = directory;
  };
  const result = await recoverStartPhases({
    mainRoot: repo,
    sliceId,
    session,
    deps,
  });

  assert.deepEqual(result, { deleted: true });
  const stops = sandboxCalls.filter((entry) => entry.name === 'stopSandbox');
  assert.equal(stops.length, 1);
  assert.equal(stops[0].args.mode, 'volumes');
  assert.equal(portproxy.calls.some((entry) => entry.name === 'clearPortproxyRules'), true);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, 'feat/demo-slice'), false);
  assert.equal(readSlice(statePaths, sliceId), null);
  assert.equal(readSandbox(statePaths, sliceId), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(sliceId)), false);
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
});

test('recoverStartPhases rolls back starting state and restores docs as untracked files', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const deps = { env: {}, stateHome, now: () => FIXED_MS };

  const record = await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env: {},
    stateHome,
    deps,
  });
  const statePaths = statePathsFor(repo);
  writeSlice(statePaths, 'demo-slice', {
    ...record,
    phase: 'starting',
    pendingMove: null,
  });

  const result = await recoverStartPhases({
    mainRoot: repo,
    sliceId: 'demo-slice',
    deps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(exists(repo, '.worktrees/demo-slice'), false);
  assert.equal(branchExists(repo, 'feat/demo-slice'), false);
  assert.equal(readSlice(statePaths, 'demo-slice'), null);
  assert.equal(fs.existsSync(statePaths.docsBackupDir('demo-slice')), false);
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
  const dirty = getDirty(repo);
  assert.deepEqual(
    dirty.map((entry) => entry.path).sort(),
    [docs.specPath, docs.planPath].sort(),
  );
  assert.ok(dirty.every((entry) => entry.status === '??'));
});

test('recoverStartPhases confirms awaiting_session_move as active and rolls back mismatch with session back in main first', async (t) => {
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  const confirmRepo = setupRepo(t);
  const confirmDocs = writeDocs(confirmRepo);
  const confirmStatePaths = statePathsFor(confirmRepo);
  const confirmWorktree = path.join(confirmRepo, '.worktrees', 'demo-slice');
  const confirmSession = createFakeSession({ initialDirectory: path.resolve(confirmRepo) });
  confirmSession.onMove = () => {};

  const awaiting = await startSlice({
    mainRoot: confirmRepo,
    specPath: confirmDocs.specPath,
    planPath: confirmDocs.planPath,
    env: {},
    stateHome,
    sessionId: 'session-1',
    session: confirmSession,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });
  assert.equal(awaiting.phase, 'awaiting_session_move');

  confirmSession.state.directory = confirmWorktree;
  const confirmed = await recoverStartPhases({
    mainRoot: confirmRepo,
    sliceId: 'demo-slice',
    session: confirmSession,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });
  assert.equal(confirmed.phase, 'active');
  assert.equal(confirmed.pendingMove, null);
  assert.equal(confirmed.sessionId, 'session-1');
  assert.equal(fs.existsSync(confirmWorktree), true);
  assert.deepEqual(readSlice(confirmStatePaths, 'demo-slice'), confirmed);

  const mismatchRepo = setupRepo(t);
  const mismatchDocs = writeDocs(mismatchRepo);
  const mismatchStatePaths = statePathsFor(mismatchRepo);
  const mismatchWorktree = path.join(mismatchRepo, '.worktrees', 'demo-slice');
  const mismatchSession = createFakeSession({ initialDirectory: path.resolve(mismatchRepo) });
  mismatchSession.onMove = () => {};
  await startSlice({
    mainRoot: mismatchRepo,
    specPath: mismatchDocs.specPath,
    planPath: mismatchDocs.planPath,
    env: {},
    stateHome,
    sessionId: 'session-2',
    session: mismatchSession,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });

  const events = [];
  mismatchSession.state.directory = path.join(os.tmpdir(), 'some-other-directory');
  mismatchSession.onMove = (sessionId, directory, state) => {
    events.push(`move:${sessionId}:${directory}:worktreeExisted=${fs.existsSync(mismatchWorktree)}`);
    state.directory = directory;
  };
  mismatchSession.onGetDirectory = (sessionId, state) => {
    events.push(`getDirectory:${state.directory}`);
    return state.directory;
  };

  const rolledBack = await recoverStartPhases({
    mainRoot: mismatchRepo,
    sliceId: 'demo-slice',
    session: mismatchSession,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });
  assert.deepEqual(rolledBack, { deleted: true });
  assert.ok(
    events.some(
      (event) =>
        event ===
        `move:session-2:${path.resolve(mismatchRepo)}:worktreeExisted=true`,
    ),
  );
  assert.equal(fs.existsSync(mismatchWorktree), false);
  assert.equal(branchExists(mismatchRepo, 'feat/demo-slice'), false);
  assert.equal(readSlice(mismatchStatePaths, 'demo-slice'), null);
  assert.equal(fs.existsSync(mismatchStatePaths.docsBackupDir('demo-slice')), false);
  assert.deepEqual(readBytes(mismatchRepo, mismatchDocs.specPath), mismatchDocs.specBytes);
  assert.deepEqual(readBytes(mismatchRepo, mismatchDocs.planPath), mismatchDocs.planBytes);
});

test('recoverStartPhases resumes rolling_back after a failed sandbox stop and never deletes worktree before session confirmation', async (t) => {
  const { repo } = setupSandboxRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const sliceId = 'demo-slice';
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  const env = { PG_PASS: 'rollback-secret' };
  const now = () => FIXED_MS;
  const sandboxCalls = [];
  let stopAttempts = 0;
  const sandboxApi = createFakeSandboxRuntime({
    paths: statePaths,
    calls: sandboxCalls,
    sliceId,
    onStop: (args) => {
      stopAttempts += 1;
      if (stopAttempts === 1) throw new Error('podman compose down failed');
      return { ...args.sandboxRecord, stackStatus: 'destroyed' };
    },
  });
  const portproxy = createFakePortproxy({
    onSync: (args) => ({ ownerKey: 'owner', requestId: 1, ok: true, appliedRules: args.rules }),
  });
  const session = createFakeSession({
    initialDirectory: path.resolve(repo),
    onMove: () => {
      throw new Error('session move rejected');
    },
  });
  const deps = {
    env,
    stateHome,
    now,
    sandboxDeps: { probeIp: () => true, probePort: () => true, now },
    sandbox: sandboxApi,
    portproxy,
  };

  await assertSliceError(
    startSlice({
      mainRoot: repo,
      specPath: docs.specPath,
      planPath: docs.planPath,
      env,
      stateHome,
      sessionId: 'session-1',
      session,
      deps,
    }),
    /move|session|rollback/i,
  );

  const record = readSlice(statePaths, sliceId);
  assert.ok(record);
  assert.equal(record.phase, 'rolling_back');
  assert.equal(stopAttempts, 1);
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(branchExists(repo, 'feat/demo-slice'), true);
  assert.ok(readSandbox(statePaths, sliceId));
  assert.ok(readAllocations(stateHome).allocations[`${repoHash(repo)}:${sliceId}`]);

  session.onGetDirectory = undefined;
  session.onMove = undefined;
  const result = await recoverStartPhases({
    mainRoot: repo,
    sliceId,
    session,
    deps,
  });

  assert.deepEqual(result, { deleted: true });
  assert.equal(stopAttempts, 2);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(branchExists(repo, 'feat/demo-slice'), false);
  assert.equal(readSlice(statePaths, sliceId), null);
  assert.equal(readSandbox(statePaths, sliceId), null);
  assert.deepEqual(readAllocations(stateHome).allocations, {});
  assert.equal(fs.existsSync(statePaths.docsBackupDir(sliceId)), false);
  assert.deepEqual(readBytes(repo, docs.specPath), docs.specBytes);
  assert.deepEqual(readBytes(repo, docs.planPath), docs.planBytes);
});

test('recoverStartPhases refuses awaiting_session_move without a session adapter and keeps worktree intact', async (t) => {
  const repo = setupRepo(t);
  const docs = writeDocs(repo);
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');
  const statePaths = statePathsFor(repo);
  const worktreePath = path.join(repo, '.worktrees', 'demo-slice');
  const session = createFakeSession({ initialDirectory: path.resolve(repo) });
  session.onMove = () => {};

  await startSlice({
    mainRoot: repo,
    specPath: docs.specPath,
    planPath: docs.planPath,
    env: {},
    stateHome,
    sessionId: 'session-1',
    session,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });

  await assertSliceError(
    recoverStartPhases({
      mainRoot: repo,
      sliceId: 'demo-slice',
      deps: { env: {}, stateHome, now: () => FIXED_MS },
    }),
    /session/i,
  );
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(readSlice(statePaths, 'demo-slice').phase, 'awaiting_session_move');
});

test('startSlice resolves default and custom slice ids through canonicalSliceId', async (t) => {
  const stateHome = makeTempDir(t, 'sowa-lifecycle-home-');

  const defaultRepo = setupRepo(t);
  const defaultDocs = writeDocs(defaultRepo, {
    sliceSlug: 'Demo Slice 2026',
    specContent: '# Spec default\n',
    planContent: '# Plan default\n',
  });
  const defaultRecord = await startSlice({
    mainRoot: defaultRepo,
    specPath: defaultDocs.specPath,
    planPath: defaultDocs.planPath,
    env: {},
    stateHome,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });
  assert.equal(defaultRecord.sliceId, canonicalSliceId('Demo Slice 2026'));
  assert.equal(defaultRecord.sliceId, 'demo-slice-2026');

  const customRepo = setupRepo(t);
  const customDocs = writeDocs(customRepo, {
    sliceSlug: 'ignored-plan-name',
    specContent: '# Spec custom\n',
    planContent: '# Plan custom\n',
  });
  const customRecord = await startSlice({
    mainRoot: customRepo,
    specPath: customDocs.specPath,
    planPath: customDocs.planPath,
    sliceId: '  My_Custom--Slice  ',
    env: {},
    stateHome,
    deps: { env: {}, stateHome, now: () => FIXED_MS },
  });
  assert.equal(customRecord.sliceId, canonicalSliceId('  My_Custom--Slice  '));
  assert.equal(customRecord.sliceId, 'my-custom-slice');
  assert.equal(customRecord.branch, 'feat/my-custom-slice');
});
