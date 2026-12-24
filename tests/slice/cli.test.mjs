import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { getDirty, getGitCommonDir, getHead, removeLocalExclude } from '../../scripts/slice/git.mjs';
import {
  resolveStatePaths,
  writeSandbox,
  writeSlice,
} from '../../scripts/slice/state.mjs';
import {
  abortSlice,
  closeSlice,
  discardSlice,
  recoverSlice,
  resumeSlice,
  teardownSlice,
} from '../../scripts/slice/lifecycle.mjs';
import { main, runCli } from '../../scripts/slice.mjs';
import { setupDerivedSliceFixture } from './derived-lifecycle-harness.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts', 'slice.mjs');
const PORT_PROXY_DIR = path.join(REPO_ROOT, 'scripts', 'portproxy');

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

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

const initRepo = (t) => {
  const repo = makeTempDir(t, 'sowa-cli-repo-');
  runGit(repo, ['init', '-b', 'main']);
  runGit(repo, ['config', 'user.name', 'SOWA CLI Test']);
  runGit(repo, ['config', 'user.email', 'sowa-cli-test@example.com']);
  runGit(repo, ['config', 'commit.gpgsign', 'false']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, '.gitignore'), '.worktrees/\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  runGit(repo, ['add', '.gitignore', 'README.md']);
  runGit(repo, ['commit', '-m', 'init']);
  return repo;
};

const isolatedEnv = (t) => {
  const base = makeTempDir(t, 'sowa-cli-env-');
  const stateHome = path.join(base, 'state');
  const localAppData = path.join(base, 'local');
  const programData = path.join(base, 'programdata');
  return {
    stateHome,
    env: {
      ...process.env,
      SOWA_STATE_HOME: stateHome,
      LOCALAPPDATA: localAppData,
      LocalAppData: localAppData,
      ProgramData: programData,
      PROGRAMDATA: programData,
    },
  };
};

const captureCli = async (argv, options = {}) => {
  const out = [];
  const err = [];
  const code = await runCli(argv, {
    ...options,
    stdout: (text) => out.push(String(text)),
    stderr: (text) => err.push(String(text)),
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
};

const normalizePath = (value) => {
  let resolved = path.resolve(value);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    resolved = path.resolve(value);
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

const makeSliceRecord = (mainRoot, sliceId, overrides = {}) => ({
  schemaVersion: 1,
  sliceId,
  specPath: `docs/superpowers/specs/${sliceId}-design.md`,
  planPath: `docs/superpowers/plans/${sliceId}.md`,
  worktreePath: path.join(mainRoot, '.worktrees', sliceId),
  branch: `feat/${sliceId}`,
  integrationBranch: 'main',
  mainRoot,
  integrationBaseSha: '1'.repeat(40),
  sliceBaseSha: '2'.repeat(40),
  phase: 'active',
  pendingMove: null,
  sessionId: null,
  config: {
    worktree: { enabled: true, copy: [] },
    sandbox: {
      enabled: true,
      runtime: 'wsl-podman',
      wslDistro: null,
      composeFile: 'docker-compose.yml',
      healthService: null,
      healthTimeout: 60,
      env: { DEMO_URL: 'http://{ip}:8080/{project}' },
      teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
    },
  },
  sandboxEnabled: true,
  mergedSha: null,
  cleanup: {},
  createdAt: '2026-12-20T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

const makeSandboxRecord = (sliceId, overrides = {}) => ({
  schemaVersion: 1,
  sliceId,
  branch: `feat/${sliceId}`,
  projectName: `sowa-${sliceId}-abcd1234`,
  ip: '127.0.0.7',
  portMap: { 5432: 15432 },
  composeFile: 'docker-compose.yml',
  stackStatus: 'running',
  startedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

const setupExecFixture = (t, { sliceId = 'cli-exec', env: templateEnv } = {}) => {
  const repo = initRepo(t);
  const commonDir = getGitCommonDir(repo);
  const paths = resolveStatePaths(repo, { commonDir });
  const worktreePath = path.join(repo, '.worktrees', sliceId);
  fs.mkdirSync(worktreePath, { recursive: true });
  fs.writeFileSync(path.join(worktreePath, 'package.json'), '{"name":"cli-fixture"}\n');
  const record = makeSliceRecord(repo, sliceId, {
    config: {
      worktree: { enabled: true, copy: [] },
      sandbox: {
        enabled: true,
        runtime: 'wsl-podman',
        wslDistro: null,
        composeFile: 'docker-compose.yml',
        healthService: null,
        healthTimeout: 60,
        env: templateEnv ?? {
          DEMO_URL: 'http://{ip}:8080/{project}',
          DEMO_TOKEN: '${CLI_DEMO_TOKEN}',
        },
        teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
      },
    },
  });
  writeSlice(paths, sliceId, record);
  writeSandbox(
    paths,
    sliceId,
    makeSandboxRecord(sliceId, {
      projectName: `sowa-${sliceId}-abcd1234`,
      ip: '127.0.0.9',
      portMap: { 5432: 15432 },
    }),
  );
  return { repo, commonDir, paths, worktreePath, sliceId };
};

const makeDispatchHarness = (overrides = {}) => {
  const root = path.resolve(os.tmpdir(), 'sowa-cli-dispatch-repo');
  const stateHome = path.resolve(os.tmpdir(), 'sowa-cli-dispatch-state');
  const calls = { git: {}, lifecycle: {} };
  const env = { SOWA_CLI_TEST: 'dispatch' };
  const base = {
    cwd: path.join(root, 'subdir'),
    env,
    stateHome,
    resolveMainRoot: (cwd) => {
      calls.git.resolveMainRoot = cwd;
      return root;
    },
    getGitCommonDir: (mainRoot) => {
      calls.git.getGitCommonDir = mainRoot;
      return path.join(root, '.git');
    },
    isHelperInstalled: () => ({ installed: true, versionMatches: true }),
    helperInstallHint: () => 'install hint',
  };
  const recordLifecycle = (name, result) => async (options) => {
    calls.lifecycle[name] = options;
    return typeof result === 'function' ? result(options) : result;
  };
  const defaults = {
    acceptPlan: recordLifecycle('acceptPlan', {
      mode: 'direct',
      sliceId: 'alpha',
      specPath: 'docs/spec.md',
      planPath: 'docs/plan.md',
      docsCommit: 'a'.repeat(40),
      sliceBaseSha: 'a'.repeat(40),
    }),
    startSlice: recordLifecycle('startSlice', {
      sliceId: 'alpha',
      phase: 'active',
      worktreePath: path.join(root, '.worktrees', 'alpha'),
      branch: 'feat/alpha',
    }),
    resumeSlice: recordLifecycle('resumeSlice', { sliceId: 'alpha', phase: 'active' }),
    closeSlice: recordLifecycle('closeSlice', { deleted: true }),
    abortSlice: recordLifecycle('abortSlice', { sliceId: 'alpha', phase: 'aborted' }),
    discardSlice: recordLifecycle('discardSlice', { deleted: true }),
    recoverSlice: recordLifecycle('recoverSlice', { sliceId: 'alpha', phase: 'active' }),
    teardownSlice: recordLifecycle('teardownSlice', {
      sliceId: 'alpha',
      phase: 'closed_pending_teardown',
    }),
    listStatus: recordLifecycle('listStatus', []),
  };
  const options = { ...base, ...defaults, ...overrides };
  return { options, calls, root, stateHome, env };
};

test('CLI usage errors exit 2 with message and usage on stderr', async () => {
  const noGit = {
    resolveMainRoot: () => {
      throw new Error('git must not be called for usage errors');
    },
    getGitCommonDir: () => {
      throw new Error('git must not be called for usage errors');
    },
  };
  const cases = [
    { argv: [], pattern: /Missing command/i },
    { argv: ['bogus', 'action'], pattern: /Unknown command/i },
    { argv: ['plan'], pattern: /Missing plan action/i },
    { argv: ['plan', 'nope'], pattern: /Unknown plan action/i },
    { argv: ['plan', 'accept'], pattern: /Missing required option "--spec"/ },
    {
      argv: ['plan', 'accept', '--spec', 'a.md'],
      pattern: /Missing required option "--plan"/,
    },
    { argv: ['slice'], pattern: /Missing slice action/i },
    { argv: ['slice', 'nope'], pattern: /Unknown slice action/i },
    { argv: ['slice', 'start'], pattern: /Missing required option "--spec"/ },
    {
      argv: ['slice', 'start', '--spec', 'a.md'],
      pattern: /Missing required option "--plan"/,
    },
    {
      argv: ['slice', 'start', '--spec', 'a.md', '--plan', 'b.md', '--unknown'],
      pattern: /Unknown option "--unknown"/,
    },
    {
      argv: ['slice', 'status', '--json', '--bogus'],
      pattern: /Unknown option "--bogus"/,
    },
    { argv: ['slice', 'status', '--slice'], pattern: /requires a value/ },
    { argv: ['slice', 'status', '--slice', '--json'], pattern: /requires a value/ },
    { argv: ['slice', 'resume'], pattern: /Missing required option "--slice"/ },
    { argv: ['slice', 'close'], pattern: /Missing required option "--slice"/ },
    { argv: ['slice', 'abort'], pattern: /Missing required option "--slice"/ },
    { argv: ['slice', 'discard'], pattern: /Missing required option "--slice"/ },
    { argv: ['slice', 'recover'], pattern: /Missing required option "--slice"/ },
    { argv: ['slice', 'teardown'], pattern: /Missing required option "--slice"/ },
    {
      argv: ['slice', 'discard', '--slice', 'alpha', '--force=yes'],
      pattern: /does not take a value/,
    },
    { argv: ['slice', 'exec', '--'], pattern: /command after "--"/ },
    {
      argv: ['slice', 'exec', '--slice', 'alpha'],
      pattern: /"--" followed by a command/,
    },
    {
      argv: ['slice', 'exec', '--bogus', '--', 'node'],
      pattern: /Unknown option "--bogus"/,
    },
    {
      argv: ['slice', 'exec', 'node', '-e', 'x'],
      pattern: /Unexpected argument "node"/,
    },
    { argv: ['portproxy'], pattern: /Missing portproxy action/i },
    { argv: ['portproxy', 'bogus'], pattern: /Unknown portproxy action/i },
    { argv: ['portproxy', 'status', '--json'], pattern: /Unknown option "--json"/ },
    {
      argv: ['portproxy', 'install', 'extra'],
      pattern: /Unexpected argument "extra"/,
    },
  ];

  for (const { argv, pattern } of cases) {
    const result = await captureCli(argv, {
      ...noGit,
      cwd: path.resolve('.'),
      env: { ...process.env },
    });
    assert.equal(
      result.code,
      2,
      `expected exit 2 for ${JSON.stringify(argv)}, stderr=${result.stderr}`,
    );
    assert.match(result.stderr, pattern);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, '');
  }
});

test('unknown slice id exits 1 with message on stderr', async (t) => {
  const repo = initRepo(t);
  const { env } = isolatedEnv(t);

  const closeResult = await captureCli(['slice', 'close', '--slice', 'missing-slice'], {
    cwd: repo,
    env,
  });
  assert.equal(closeResult.code, 1);
  assert.equal(closeResult.stdout, '');
  assert.match(closeResult.stderr, /missing-slice/);
  assert.match(closeResult.stderr, /does not exist/i);
  assert.doesNotMatch(closeResult.stderr, /Usage:/);

  const injected = await captureCli(['slice', 'abort', '--slice', 'missing-slice'], {
    cwd: repo,
    env,
    resolveMainRoot: () => repo,
    getGitCommonDir: () => path.join(repo, '.git'),
    abortSlice: async () => {
      throw new SliceError('Slice "missing-slice" does not exist', {
        code: 'SLICE_NOT_FOUND',
        details: { sliceId: 'missing-slice' },
      });
    },
  });
  assert.equal(injected.code, 1);
  assert.equal(injected.stdout, '');
  assert.match(injected.stderr, /does not exist/);
  assert.doesNotMatch(injected.stderr, /Usage:/);
});

test('plan accept dispatches to acceptPlan and prints the direct docs commit', async () => {
  const harness = makeDispatchHarness();
  const result = await captureCli(
    ['plan', 'accept', '--spec', 'docs/spec.md', '--plan', 'docs/plan.md', '--slice', 'Alpha'],
    harness.options,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const options = harness.calls.lifecycle.acceptPlan;
  assert.deepEqual(options, {
    mainRoot: harness.root,
    inputRoot: path.resolve(harness.options.cwd),
    specPath: 'docs/spec.md',
    planPath: 'docs/plan.md',
    sliceId: 'Alpha',
    env: harness.env,
    stateHome: harness.stateHome,
  });
  assert.match(result.stdout, /Plan accepted: slice alpha/);
  assert.match(result.stdout, /Mode: direct \(worktree isolation disabled\)/);
  assert.match(result.stdout, /Docs commit: a{40}/);
  assert.match(result.stdout, /Spec: docs\/spec\.md/);
  assert.match(result.stdout, /Plan: docs\/plan\.md/);
});

test('plan accept prints the isolated slice start output with its docs commit', async () => {
  const harness = makeDispatchHarness();
  harness.options.acceptPlan = async (options) => {
    harness.calls.lifecycle.acceptPlan = options;
    return {
      mode: 'isolated',
      sliceId: 'alpha',
      phase: 'active',
      worktreePath: path.join(harness.root, '.worktrees', 'alpha'),
      branch: 'feat/alpha',
      sliceBaseSha: 'b'.repeat(40),
    };
  };
  const result = await captureCli(
    ['plan', 'accept', '--spec', 'docs/spec.md', '--plan', 'docs/plan.md'],
    harness.options,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Slice alpha started/);
  assert.match(result.stdout, /Phase: active/);
  assert.match(result.stdout, /Worktree: .*worktrees/);
  assert.match(result.stdout, /Branch: feat\/alpha/);
  assert.match(result.stdout, /Docs commit: b{40}/);
});

test('slice start dispatches to startSlice without a session and prints worktree path', async () => {
  const harness = makeDispatchHarness();
  const result = await captureCli(
    ['slice', 'start', '--spec', 'docs/spec.md', '--plan', 'docs/plan.md', '--slice', 'Alpha'],
    harness.options,
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const options = harness.calls.lifecycle.startSlice;
  assert.deepEqual(options, {
    mainRoot: harness.root,
    inputRoot: path.resolve(harness.options.cwd),
    specPath: 'docs/spec.md',
    planPath: 'docs/plan.md',
    sliceId: 'Alpha',
    env: harness.env,
    stateHome: harness.stateHome,
  });
  assert.equal('session' in options, false);
  assert.equal('sessionId' in options, false);
  assert.equal(harness.calls.git.resolveMainRoot, harness.options.cwd);
  assert.equal(harness.calls.git.getGitCommonDir, harness.root);
  assert.match(result.stdout, /alpha/);
  assert.match(result.stdout, /Phase: active/);
  assert.match(result.stdout, /worktrees/);
  assert.match(result.stdout, /feat\/alpha/);
});

test('slice start omits sliceId when not supplied', async () => {
  const harness = makeDispatchHarness();
  const result = await captureCli(
    ['slice', 'start', '--spec', 'spec.md', '--plan', 'plan.md'],
    harness.options,
  );
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const options = harness.calls.lifecycle.startSlice;
  assert.equal(options.sliceId, undefined);
  assert.equal(options.specPath, 'spec.md');
  assert.equal(options.planPath, 'plan.md');
  assert.equal('session' in options, false);
});

test('slice start prints lifecycle warnings to stderr while keeping stdout unchanged', async () => {
  const harness = makeDispatchHarness();
  const warning = 'service "app" uses mutable image "app:1.2" (mutable tag)';
  harness.options.startSlice = async (options) => {
    harness.calls.lifecycle.startSlice = options;
    return {
      sliceId: 'alpha',
      phase: 'active',
      worktreePath: path.join(harness.root, '.worktrees', 'alpha'),
      branch: 'feat/alpha',
      warnings: [warning],
    };
  };
  const result = await captureCli(
    ['slice', 'start', '--spec', 'docs/spec.md', '--plan', 'docs/plan.md', '--slice', 'Alpha'],
    harness.options,
  );
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Slice alpha started/);
  assert.match(result.stdout, /Phase: active/);
  assert.match(result.stdout, /worktrees/);
  assert.match(result.stdout, /feat\/alpha/);
  assert.equal(result.stderr, `Warning: ${warning}\n`);
});

test('slice resume prints lifecycle warnings to stderr while keeping stdout unchanged', async () => {
  const harness = makeDispatchHarness();
  harness.options.resumeSlice = async (options) => {
    harness.calls.lifecycle.resumeSlice = options;
    return { sliceId: 'alpha', phase: 'active', warnings: ['resume warning'] };
  };
  const result = await captureCli(['slice', 'resume', '--slice', 'alpha'], harness.options);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, 'Slice alpha: phase active\n');
  assert.equal(result.stderr, 'Warning: resume warning\n');
});

test('slice close and recover print lifecycle warnings for deleted results to stderr', async () => {
  const cases = [
    { action: 'close', fn: 'closeSlice', warning: 'close warning', label: 'closed' },
    { action: 'recover', fn: 'recoverSlice', warning: 'recover warning', label: 'recovered' },
  ];
  for (const { action, fn, warning, label } of cases) {
    const harness = makeDispatchHarness();
    harness.options[fn] = async (options) => {
      harness.calls.lifecycle[fn] = options;
      return { deleted: true, warnings: [warning] };
    };
    const result = await captureCli(['slice', action, '--slice', 'alpha'], harness.options);
    assert.equal(result.code, 0, `${action}: ${result.stderr}`);
    assert.equal(result.stdout, `Slice alpha: ${label}; record removed\n`);
    assert.equal(result.stderr, `Warning: ${warning}\n`);
  }
});

test('slice lifecycle commands pass mainRoot, sliceId, and flags to lifecycle functions', async () => {
  const cases = [
    {
      argv: ['slice', 'resume', '--slice', 'alpha'],
      fn: 'resumeSlice',
      result: { sliceId: 'alpha', phase: 'active' },
      outPattern: /phase active/,
    },
    {
      argv: ['slice', 'close', '--slice', 'alpha'],
      fn: 'closeSlice',
      result: { deleted: true },
      outPattern: /removed/,
    },
    {
      argv: ['slice', 'abort', '--slice', 'alpha'],
      fn: 'abortSlice',
      result: { sliceId: 'alpha', phase: 'aborted' },
      outPattern: /phase aborted/,
    },
    {
      argv: ['slice', 'discard', '--slice', 'alpha'],
      fn: 'discardSlice',
      result: { deleted: true },
      outPattern: /removed/,
      extra: { force: false },
    },
    {
      argv: ['slice', 'discard', '--slice', 'alpha', '--force'],
      fn: 'discardSlice',
      result: { deleted: true },
      outPattern: /removed/,
      extra: { force: true },
    },
    {
      argv: ['slice', 'recover', '--slice', 'alpha'],
      fn: 'recoverSlice',
      result: { sliceId: 'alpha', phase: 'rolling_back' },
      outPattern: /phase rolling_back/,
    },
    {
      argv: ['slice', 'teardown', '--slice', 'alpha'],
      fn: 'teardownSlice',
      result: { sliceId: 'alpha', phase: 'closed_pending_teardown' },
      outPattern: /closed_pending_teardown/,
      extra: { volumes: false },
    },
    {
      argv: ['slice', 'teardown', '--slice', 'alpha', '--volumes'],
      fn: 'teardownSlice',
      result: { deleted: true },
      outPattern: /removed/,
      extra: { volumes: true },
    },
  ];

  for (const entry of cases) {
    const harness = makeDispatchHarness();
    harness.options[entry.fn] = async (options) => {
      harness.calls.lifecycle[entry.fn] = options;
      return entry.result;
    };
    const result = await captureCli(entry.argv, harness.options);
    assert.equal(result.code, 0, `${JSON.stringify(entry.argv)}: ${result.stderr}`);
    assert.equal(result.stderr, '');
    assert.deepEqual(Object.keys(harness.calls.lifecycle), [entry.fn]);
    const options = harness.calls.lifecycle[entry.fn];
    assert.equal(options.mainRoot, harness.root);
    assert.equal(options.sliceId, 'alpha');
    assert.equal(options.env, harness.env);
    assert.equal(options.stateHome, harness.stateHome);
    assert.equal('session' in options, false);
    assert.equal('sessionId' in options, false);
    if (entry.extra) {
      for (const [key, value] of Object.entries(entry.extra)) {
        assert.equal(options[key], value);
      }
    }
    assert.match(result.stdout, entry.outPattern);
  }
});

test('slice status dispatches listStatus for list and detail output', async () => {
  const rows = [
    {
      sliceId: 'alpha',
      phase: 'active',
      pendingMove: null,
      worktreePath: '/worktrees/alpha',
      branch: 'feat/alpha',
      integrationBaseSha: 'a'.repeat(40),
      sliceBaseSha: 'b'.repeat(40),
      sandbox: { ip: '127.0.0.7', portMap: { 5432: 15432 }, stackStatus: 'running' },
    },
    {
      sliceId: 'beta',
      phase: 'aborted',
      pendingMove: { sessionId: 's-1', targetDirectory: '/repo', reason: 'rollback' },
      worktreePath: '/worktrees/beta',
      branch: 'feat/beta',
      integrationBaseSha: 'c'.repeat(40),
      sliceBaseSha: 'd'.repeat(40),
      sandbox: null,
    },
  ];

  const listHarness = makeDispatchHarness();
  listHarness.options.listStatus = async (options) => {
    listHarness.calls.lifecycle.listStatus = options;
    return rows;
  };
  const listed = await captureCli(['slice', 'status', '--json'], listHarness.options);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stderr, '');
  assert.deepEqual(listHarness.calls.lifecycle.listStatus, {
    mainRoot: listHarness.root,
    sliceId: undefined,
    env: listHarness.env,
    stateHome: listHarness.stateHome,
  });
  const payload = JSON.parse(listed.stdout);
  assert.ok(Array.isArray(payload));
  assert.equal(payload.length, 2);
  assert.equal(payload[0].sliceId, 'alpha');
  assert.equal(payload[0].phase, 'active');
  assert.equal(payload[0].pendingMove, null);
  assert.equal(payload[0].worktreePath, '/worktrees/alpha');
  assert.equal(payload[0].branch, 'feat/alpha');
  assert.equal(payload[0].integrationBaseSha, 'a'.repeat(40));
  assert.equal(payload[0].sliceBaseSha, 'b'.repeat(40));
  assert.deepEqual(payload[0].sandbox, rows[0].sandbox);
  assert.deepEqual(payload[0].helper, { installed: true, versionMatches: true });
  assert.equal(payload[1].sliceId, 'beta');
  assert.equal(payload[1].sandbox, null);
  assert.equal(payload[1].pendingMove.reason, 'rollback');

  const detailHarness = makeDispatchHarness();
  detailHarness.options.listStatus = async (options) => {
    detailHarness.calls.lifecycle.listStatus = options;
    return rows;
  };
  const detail = await captureCli(
    ['slice', 'status', '--slice', 'alpha', '--json'],
    detailHarness.options,
  );
  assert.equal(detail.code, 0, detail.stderr);
  assert.equal(detailHarness.calls.lifecycle.listStatus.sliceId, 'alpha');
  const detailPayload = JSON.parse(detail.stdout);
  assert.equal(Array.isArray(detailPayload), false);
  assert.equal(detailPayload.sliceId, 'alpha');
  assert.equal(detailPayload.phase, 'active');

  const missingHarness = makeDispatchHarness({
    listStatus: async () => [],
  });
  const missing = await captureCli(
    ['slice', 'status', '--slice', 'missing', '--json'],
    missingHarness.options,
  );
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /does not exist/);
  assert.equal(missing.stdout, '');

  const humanHarness = makeDispatchHarness();
  humanHarness.options.listStatus = async () => rows;
  const human = await captureCli(['slice', 'status'], humanHarness.options);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /Slice: alpha/);
  assert.match(human.stdout, /Phase: active/);
  assert.match(human.stdout, /Worktree: \/worktrees\/alpha/);
  assert.match(human.stdout, /Pending move: rollback -> \/repo \(session s-1\)/);
  assert.match(human.stdout, /Helper: installed \(version matches\)/);
});

test('slice status outputs JSON and human summary from real state fixtures', async (t) => {
  const repo = initRepo(t);
  const commonDir = getGitCommonDir(repo);
  const paths = resolveStatePaths(repo, { commonDir });
  const alpha = makeSliceRecord(repo, 'alpha');
  const beta = makeSliceRecord(repo, 'beta', {
    phase: 'aborted',
    sandboxEnabled: false,
    integrationBaseSha: '3'.repeat(40),
    sliceBaseSha: null,
  });
  writeSlice(paths, 'alpha', alpha);
  writeSlice(paths, 'beta', beta);
  writeSandbox(paths, 'alpha', makeSandboxRecord('alpha'));
  const { env } = isolatedEnv(t);

  const jsonList = await captureCli(['slice', 'status', '--json'], { cwd: repo, env });
  assert.equal(jsonList.code, 0, jsonList.stderr);
  assert.equal(jsonList.stderr, '');
  const rows = JSON.parse(jsonList.stdout);
  assert.ok(Array.isArray(rows));
  assert.deepEqual(
    rows.map((row) => row.sliceId),
    ['alpha', 'beta'],
  );
  const alphaRow = rows.find((row) => row.sliceId === 'alpha');
  assert.equal(alphaRow.phase, 'active');
  assert.equal(alphaRow.pendingMove, null);
  assert.equal(alphaRow.worktreePath, path.join(repo, '.worktrees', 'alpha'));
  assert.equal(alphaRow.branch, 'feat/alpha');
  assert.equal(alphaRow.integrationBranch, 'main');
  assert.equal(alphaRow.integrationBaseSha, alpha.integrationBaseSha);
  assert.equal(alphaRow.sliceBaseSha, alpha.sliceBaseSha);
  assert.deepEqual(alphaRow.sandbox, {
    ip: '127.0.0.7',
    portMap: { 5432: 15432 },
    stackStatus: 'running',
  });
  assert.equal(alphaRow.helper.installed, false);
  assert.equal(alphaRow.helper.versionMatches, false);
  assert.equal(typeof alphaRow.helper.reason, 'string');
  const betaRow = rows.find((row) => row.sliceId === 'beta');
  assert.equal(betaRow.phase, 'aborted');
  assert.equal(betaRow.sandbox, null);
  assert.equal(betaRow.integrationBaseSha, '3'.repeat(40));

  const jsonDetail = await captureCli(['slice', 'status', '--slice', 'alpha', '--json'], {
    cwd: repo,
    env,
  });
  assert.equal(jsonDetail.code, 0, jsonDetail.stderr);
  assert.equal(jsonDetail.stderr, '');
  const detail = JSON.parse(jsonDetail.stdout);
  assert.equal(Array.isArray(detail), false);
  assert.equal(detail.sliceId, 'alpha');
  assert.equal(detail.phase, 'active');
  assert.equal(detail.integrationBranch, 'main');
  assert.ok(detail.helper);

  const human = await captureCli(['slice', 'status'], { cwd: repo, env });
  assert.equal(human.code, 0, human.stderr);
  assert.equal(human.stderr, '');
  assert.match(human.stdout, /alpha/);
  assert.match(human.stdout, /active/);
  assert.ok(human.stdout.includes(path.join(repo, '.worktrees', 'alpha')));
  assert.match(human.stdout, /feat\/alpha/);
  assert.match(human.stdout, /Integration branch: main/);
  assert.match(human.stdout, /127\.0\.0\.7/);
  assert.match(human.stdout, /5432->15432/);
  assert.match(human.stdout, /beta/);
  assert.match(human.stdout, /aborted/);
  assert.match(human.stdout, /Helper: not installed/);

  const humanDetail = await captureCli(['slice', 'status', '--slice', 'alpha'], {
    cwd: repo,
    env,
  });
  assert.equal(humanDetail.code, 0, humanDetail.stderr);
  assert.match(humanDetail.stdout, /Slice: alpha/);
  assert.doesNotMatch(humanDetail.stdout, /Slice: beta/);

  const missing = await captureCli(['slice', 'status', '--slice', 'missing', '--json'], {
    cwd: repo,
    env,
  });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /missing/);
  assert.equal(missing.stdout, '');

  const child = spawnSync(process.execPath, [CLI_PATH, 'slice', 'status', '--json'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr);
  const childRows = JSON.parse(child.stdout);
  assert.equal(childRows.length, 2);
  assert.equal(childRows[0].sliceId, 'alpha');
});

test('CLI slice start refuses to run from a linked worktree without creating slice state', (t) => {
  const repo = initRepo(t);
  fs.mkdirSync(path.join(repo, '.sowa'), { recursive: true });
  fs.writeFileSync(
    path.join(repo, '.sowa', 'config.json'),
    `${JSON.stringify({
      worktree: { enabled: true, copy: [] },
      sandbox: {
        enabled: false,
        runtime: 'wsl-podman',
        wsl_distro: null,
        compose_file: 'docker-compose.yml',
        health_service: null,
        health_timeout: 5,
        env: {},
        teardown: { on_verified_closed: 'volumes', on_failed: 'containers' },
      },
    })}\n`,
  );
  runGit(repo, ['add', '.sowa/config.json']);
  runGit(repo, ['commit', '-m', 'enable isolation']);
  const linked = path.join(path.dirname(repo), `${path.basename(repo)}-linked`);
  t.after(() => {
    spawnSync('git', ['worktree', 'remove', '--force', linked], {
      cwd: repo,
      encoding: 'utf8',
      windowsHide: true,
    });
    fs.rmSync(linked, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  runGit(repo, ['worktree', 'add', '-b', 'linked-work', linked]);
  fs.mkdirSync(path.join(linked, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(linked, 'docs', 'spec.md'), '# Spec\n');
  fs.writeFileSync(path.join(linked, 'docs', 'plan.md'), '# Plan\n');
  const { env } = isolatedEnv(t);

  const child = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      'slice',
      'start',
      '--spec',
      'docs/spec.md',
      '--plan',
      'docs/plan.md',
      '--slice',
      'alpha',
    ],
    { cwd: linked, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
  );
  assert.equal(child.error, undefined);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /main worktree/i);
  assert.equal(fs.existsSync(path.join(repo, '.worktrees', 'alpha')), false);
  const commonDir = getGitCommonDir(repo);
  const paths = resolveStatePaths(repo, { commonDir });
  assert.equal(fs.existsSync(paths.sliceFile('alpha')), false);
});

test('portproxy install and uninstall spawn elevated PowerShell with checkout scripts', async () => {
  for (const action of ['install', 'uninstall']) {
    const calls = [];
    let helperCalled = false;
    let gitCalled = false;
    const result = await captureCli(['portproxy', action], {
      cwd: os.tmpdir(),
      env: { ...process.env },
      resolveMainRoot: () => {
        gitCalled = true;
        throw new Error('git should not be called');
      },
      getGitCommonDir: () => {
        gitCalled = true;
        throw new Error('git should not be called');
      },
      isHelperInstalled: () => {
        helperCalled = true;
        return { installed: false, versionMatches: false };
      },
      spawnElevated: async (request) => {
        calls.push(request);
        return 0;
      },
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(gitCalled, false);
    assert.equal(helperCalled, false);
    assert.equal(calls.length, 1);
    const request = calls[0];
    const expectedScript = path.join(PORT_PROXY_DIR, `${action}.ps1`);
    assert.equal(request.action, action);
    assert.equal(request.scriptPath, expectedScript);
    assert.equal(request.file, 'powershell.exe');
    assert.equal(request.powershellPath, 'powershell.exe');
    assert.deepEqual(request.powershellArgs, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      expectedScript,
    ]);
    assert.ok(request.args.includes('-NoProfile'));
    assert.ok(request.args.includes('-Command'));
    assert.match(request.command, /Start-Process/);
    assert.match(request.command, /-Verb RunAs/);
    assert.match(request.command, /-Wait/);
    assert.match(request.command, /-PassThru/);
    assert.match(request.command, /-ArgumentList/);
    assert.ok(request.command.includes(expectedScript));
    assert.match(result.stdout, action === 'install' ? /installed/i : /uninstalled/i);
  }
});

test('portproxy install reports elevation failure with exit 1', async () => {
  const result = await captureCli(['portproxy', 'install'], {
    cwd: os.tmpdir(),
    env: {},
    spawnElevated: async () => ({ status: 5 }),
  });
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /exit code 5/);
  assert.doesNotMatch(result.stderr, /Usage:/);
});

test('portproxy status reports helper state unelevated', async () => {
  const root = path.resolve(os.tmpdir(), 'sowa-cli-portproxy-status');
  const stateHome = path.join(root, 'state');
  let sawOptions = null;
  let elevatedCalled = false;
  const installed = await captureCli(['portproxy', 'status'], {
    cwd: root,
    env: { SOWA_CLI_PROBE: '1' },
    stateHome,
    resolveMainRoot: () => {
      throw new Error('git should not be called');
    },
    getGitCommonDir: () => {
      throw new Error('git should not be called');
    },
    spawnElevated: () => {
      elevatedCalled = true;
      return 0;
    },
    isHelperInstalled: (options) => {
      sawOptions = options;
      return { installed: true, versionMatches: true };
    },
    helperInstallHint: () => 'HINT: run install',
  });
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(installed.stderr, '');
  assert.equal(elevatedCalled, false);
  assert.deepEqual(sawOptions, { stateHome, env: { SOWA_CLI_PROBE: '1' } });
  assert.match(installed.stdout, /installed/i);
  assert.match(installed.stdout, /Version matches: yes/);

  let sawMissingOptions = null;
  const missing = await captureCli(['portproxy', 'status'], {
    cwd: root,
    env: { SOWA_CLI_PROBE: '2' },
    stateHome,
    spawnElevated: () => {
      elevatedCalled = true;
      return 0;
    },
    isHelperInstalled: (options) => {
      sawMissingOptions = options;
      return { installed: false, versionMatches: false, reason: 'helper missing' };
    },
    helperInstallHint: () => 'HINT: run install',
  });
  assert.equal(missing.code, 0, missing.stderr);
  assert.equal(elevatedCalled, false);
  assert.deepEqual(sawMissingOptions, { stateHome, env: { SOWA_CLI_PROBE: '2' } });
  assert.match(missing.stdout, /not installed/);
  assert.match(missing.stdout, /Version matches: no/);
  assert.match(missing.stdout, /helper missing/);
  assert.match(missing.stdout, /HINT: run install/);
});

test('CLI slice exec runs in worktree with rendered environment and propagates exit code', async (t) => {
  const { repo, worktreePath, sliceId } = setupExecFixture(t);
  const { env } = isolatedEnv(t);
  const childEnv = { ...env, CLI_DEMO_TOKEN: 'token-from-env' };
  const script = [
    'console.log(JSON.stringify({',
    'cwd: process.cwd(),',
    'loopback: process.env.LOOPBACK_IP,',
    'url: process.env.DEMO_URL,',
    'token: process.env.DEMO_TOKEN,',
    'project: process.env.COMPOSE_PROJECT_NAME,',
    '}));',
    'process.exit(3);',
  ].join(' ');

  const result = spawnSync(
    process.execPath,
    [CLI_PATH, 'slice', 'exec', '--slice', sliceId, '--', process.execPath, '-e', script],
    {
      cwd: repo,
      env: childEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 3, `stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(normalizePath(parsed.cwd), normalizePath(worktreePath));
  assert.equal(parsed.loopback, '127.0.0.9');
  assert.equal(parsed.url, 'http://127.0.0.9:8080/sowa-cli-exec-abcd1234');
  assert.equal(parsed.token, 'token-from-env');
  assert.equal(parsed.project, 'sowa-cli-exec-abcd1234');

  const missing = await captureCli(
    ['slice', 'exec', '--slice', 'missing', '--', process.execPath, '-e', 'process.exit(0)'],
    { cwd: repo, env: childEnv },
  );
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /missing/);
  assert.match(missing.stderr, /does not exist/i);
});

test('CLI slice exec resolves slice from cwd inside worktree without --slice', (t) => {
  const { repo, worktreePath } = setupExecFixture(t);
  const { env } = isolatedEnv(t);
  const childEnv = { ...env, CLI_DEMO_TOKEN: 'token-from-env' };
  const script =
    "console.log(JSON.stringify({ cwd: process.cwd(), loopback: process.env.LOOPBACK_IP }));";

  const result = spawnSync(
    process.execPath,
    [CLI_PATH, 'slice', 'exec', '--', process.execPath, '-e', script],
    {
      cwd: worktreePath,
      env: childEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout.trim());
  assert.equal(normalizePath(parsed.cwd), normalizePath(worktreePath));
  assert.equal(parsed.loopback, '127.0.0.9');
});

test('CLI slice exec fails closed when a template variable is missing', (t) => {
  const { repo, sliceId } = setupExecFixture(t, {
    env: { DEMO_TOKEN: '${SOWA_CLI_MISSING_VAR_XYZ}' },
  });
  const { env } = isolatedEnv(t);
  const childEnv = { ...env };
  delete childEnv.SOWA_CLI_MISSING_VAR_XYZ;

  const result = spawnSync(
    process.execPath,
    [CLI_PATH, 'slice', 'exec', '--slice', sliceId, '--', process.execPath, '-e', 'process.exit(0)'],
    {
      cwd: repo,
      env: childEnv,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, `stderr: ${result.stderr}`);
  assert.match(result.stderr, /SOWA_CLI_MISSING_VAR_XYZ/);
  assert.equal(result.stdout, '');
});

test('CLI slice resume regenerates a missing derived compose file through real lifecycle', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
  const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
  await abortSlice({
    mainRoot: fixture.repo,
    sliceId: fixture.sliceId,
    deps: fixture.deps,
  });
  assert.equal(fixture.readSandboxRecord(), null);
  fs.rmSync(fixture.derivedPath, { force: true });
  removeLocalExclude(fixture.repo, fixture.derivedRel);
  const callsBefore = fixture.sandboxCalls.length;

  const result = await captureCli(['slice', 'resume', '--slice', fixture.sliceId], {
    cwd: fixture.repo,
    env: fixture.env,
    stateHome: fixture.stateHome,
    resumeSlice: (request) =>
      resumeSlice({
        ...request,
        deps: fixture.deps,
      }),
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /phase active/);
  assert.equal(fixture.readSliceRecord().phase, 'active');
  assert.equal(fs.readFileSync(fixture.derivedPath, 'utf8'), expectedContent);
  const excludeText = fixture.readExcludeText();
  assert.match(excludeText, /# >>> sowa derived compose >>>/);
  assert.ok(excludeText.includes(`/${fixture.derivedRel}`));
  assert.deepEqual(getDirty(fixture.worktreePath), []);
  const starts = fixture.sandboxCalls
    .slice(callsBefore)
    .filter((call) => call.name === 'startSandbox');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].args.sandboxRecord.derivedComposeFile, fixture.derivedRel);
  assert.equal(fixture.readSandboxRecord().derivedComposeFile, fixture.derivedRel);
});

test('CLI slice close runs real lifecycle with derived compose and removes derived/exclude state', async (t) => {
  const fixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'volumes' });
  const expectedContent = fs.readFileSync(fixture.derivedPath, 'utf8');
  fs.rmSync(fixture.derivedPath, { force: true });
  let stopSawContent = null;
  const deps = {
    ...fixture.deps,
    sandbox: {
      ...fixture.deps.sandbox,
      stopSandbox: (args) => {
        stopSawContent = fs.existsSync(fixture.derivedPath)
          ? fs.readFileSync(fixture.derivedPath, 'utf8')
          : null;
        return fixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const result = await captureCli(['slice', 'close', '--slice', fixture.sliceId], {
    cwd: fixture.repo,
    env: fixture.env,
    stateHome: fixture.stateHome,
    closeSlice: (request) =>
      closeSlice({
        ...request,
        deps,
      }),
  });

  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /closed|removed/);
  assert.equal(stopSawContent, expectedContent);
  assert.equal(getHead(fixture.repo), fixture.sliceTip);
  assert.equal(fixture.exists(fixture.worktreePath), false);
  assert.equal(fixture.exists(fixture.derivedPath), false);
  assert.equal(fixture.readSliceRecord(), null);
  assert.equal(fixture.readSandboxRecord(), null);
  const excludeText = fixture.readExcludeText();
  assert.equal(excludeText.includes(fixture.derivedRel), false);
  assert.equal(excludeText.includes('# >>> sowa derived compose >>>'), false);
  assert.deepEqual(getDirty(fixture.repo), []);
});

test('CLI slice discard and recover run real lifecycle and clean derived/exclude state', async (t) => {
  const discardFixture = await setupDerivedSliceFixture(t, {});
  const expectedContent = fs.readFileSync(discardFixture.derivedPath, 'utf8');
  fs.rmSync(discardFixture.derivedPath, { force: true });
  let stopSawContent = null;
  const discardDeps = {
    ...discardFixture.deps,
    sandbox: {
      ...discardFixture.deps.sandbox,
      stopSandbox: (args) => {
        stopSawContent = fs.existsSync(discardFixture.derivedPath)
          ? fs.readFileSync(discardFixture.derivedPath, 'utf8')
          : null;
        return discardFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const discardResult = await captureCli(
    ['slice', 'discard', '--slice', discardFixture.sliceId, '--force'],
    {
      cwd: discardFixture.repo,
      env: discardFixture.env,
      stateHome: discardFixture.stateHome,
      discardSlice: (request) =>
        discardSlice({
          ...request,
          deps: discardDeps,
        }),
    },
  );

  assert.equal(discardResult.code, 0, discardResult.stderr);
  assert.equal(discardResult.stderr, '');
  assert.match(discardResult.stdout, /discarded|removed/i);
  assert.equal(stopSawContent, expectedContent);
  assert.equal(discardFixture.exists(discardFixture.worktreePath), false);
  assert.equal(discardFixture.exists(discardFixture.derivedPath), false);
  assert.equal(discardFixture.readSliceRecord(), null);
  assert.equal(discardFixture.readSandboxRecord(), null);
  const discardExcludeText = discardFixture.readExcludeText();
  assert.equal(discardExcludeText.includes(discardFixture.derivedRel), false);
  assert.equal(discardExcludeText.includes('# >>> sowa derived compose >>>'), false);
  assert.deepEqual(getDirty(discardFixture.repo), []);

  const recoverFixture = await setupDerivedSliceFixture(t, {});
  let cleanupAttempts = 0;
  const failingDeps = {
    ...recoverFixture.deps,
    git: {
      removeLocalExclude: (root, derivedRel) => {
        cleanupAttempts += 1;
        if (cleanupAttempts === 1) throw new Error('exclude removal failed');
        return removeLocalExclude(root, derivedRel);
      },
    },
  };
  await assert.rejects(
    () =>
      discardSlice({
        mainRoot: recoverFixture.repo,
        sliceId: recoverFixture.sliceId,
        deps: failingDeps,
      }),
    /exclude removal failed|discard/i,
  );
  const failedRecord = recoverFixture.readSliceRecord();
  assert.ok(failedRecord);
  assert.equal(failedRecord.phase, 'discarding');
  assert.equal(failedRecord.cleanup?.discard?.worktreeRemoved, true);
  assert.notEqual(failedRecord.cleanup?.discard?.derivedComposeCleaned, true);
  assert.equal(recoverFixture.readExcludeText().includes(recoverFixture.derivedRel), true);

  const recoverResult = await captureCli(
    ['slice', 'recover', '--slice', recoverFixture.sliceId],
    {
      cwd: recoverFixture.repo,
      env: recoverFixture.env,
      stateHome: recoverFixture.stateHome,
      recoverSlice: (request) =>
        recoverSlice({
          ...request,
          deps: recoverFixture.deps,
        }),
    },
  );

  assert.equal(recoverResult.code, 0, recoverResult.stderr);
  assert.equal(recoverResult.stderr, '');
  assert.match(recoverResult.stdout, /recovered|removed/i);
  assert.equal(recoverFixture.exists(recoverFixture.worktreePath), false);
  assert.equal(recoverFixture.exists(recoverFixture.derivedPath), false);
  assert.equal(recoverFixture.readSliceRecord(), null);
  assert.equal(recoverFixture.readSandboxRecord(), null);
  assert.equal(fs.existsSync(recoverFixture.statePaths.docsBackupDir(recoverFixture.sliceId)), false);
  const recoverExcludeText = recoverFixture.readExcludeText();
  assert.equal(recoverExcludeText.includes(recoverFixture.derivedRel), false);
  assert.equal(recoverExcludeText.includes('# >>> sowa derived compose >>>'), false);
  assert.deepEqual(getDirty(recoverFixture.repo), []);
});

test('CLI slice abort preserves derived state and CLI slice teardown --volumes cleans derived/exclude through real lifecycle', async (t) => {
  const abortFixture = await setupDerivedSliceFixture(t, { onFailed: 'volumes' });
  const abortExpected = fs.readFileSync(abortFixture.derivedPath, 'utf8');
  fs.rmSync(abortFixture.derivedPath, { force: true });
  removeLocalExclude(abortFixture.repo, abortFixture.derivedRel);
  let abortStopSawContent = null;
  const abortDeps = {
    ...abortFixture.deps,
    sandbox: {
      ...abortFixture.deps.sandbox,
      stopSandbox: (args) => {
        abortStopSawContent = fs.existsSync(abortFixture.derivedPath)
          ? fs.readFileSync(abortFixture.derivedPath, 'utf8')
          : null;
        return abortFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const abortResult = await captureCli(['slice', 'abort', '--slice', abortFixture.sliceId], {
    cwd: abortFixture.repo,
    env: abortFixture.env,
    stateHome: abortFixture.stateHome,
    abortSlice: (request) =>
      abortSlice({
        ...request,
        deps: abortDeps,
      }),
  });

  assert.equal(abortResult.code, 0, abortResult.stderr);
  assert.equal(abortResult.stderr, '');
  assert.match(abortResult.stdout, /phase aborted/);
  assert.equal(abortStopSawContent, abortExpected);
  const abortedRecord = abortFixture.readSliceRecord();
  assert.ok(abortedRecord);
  assert.equal(abortedRecord.phase, 'aborted');
  assert.equal(fs.existsSync(abortFixture.derivedPath), true);
  assert.equal(fs.readFileSync(abortFixture.derivedPath, 'utf8'), abortExpected);
  const abortExclude = abortFixture.readExcludeText();
  assert.match(abortExclude, /# >>> sowa derived compose >>>/);
  assert.ok(abortExclude.includes(`/${abortFixture.derivedRel}`));
  assert.deepEqual(getDirty(abortFixture.worktreePath), []);
  assert.equal(abortFixture.readSandboxRecord(), null);
  assert.deepEqual(abortFixture.readAllocations().allocations, {});
  assert.equal(fs.existsSync(abortFixture.statePaths.docsBackupDir(abortFixture.sliceId)), true);

  const teardownFixture = await setupDerivedSliceFixture(t, { onVerifiedClosed: 'containers' });
  const teardownExpected = fs.readFileSync(teardownFixture.derivedPath, 'utf8');
  const closed = await closeSlice({
    mainRoot: teardownFixture.repo,
    sliceId: teardownFixture.sliceId,
    deps: teardownFixture.deps,
  });
  assert.equal(closed.phase, 'closed_pending_teardown');
  fs.rmSync(teardownFixture.derivedPath, { force: true });
  let teardownStopSawContent = null;
  const teardownDeps = {
    ...teardownFixture.deps,
    sandbox: {
      ...teardownFixture.deps.sandbox,
      stopSandbox: (args) => {
        teardownStopSawContent = fs.existsSync(teardownFixture.derivedPath)
          ? fs.readFileSync(teardownFixture.derivedPath, 'utf8')
          : null;
        return teardownFixture.deps.sandbox.stopSandbox(args);
      },
    },
  };

  const teardownResult = await captureCli(
    ['slice', 'teardown', '--slice', teardownFixture.sliceId, '--volumes'],
    {
      cwd: teardownFixture.repo,
      env: teardownFixture.env,
      stateHome: teardownFixture.stateHome,
      teardownSlice: (request) =>
        teardownSlice({
          ...request,
          deps: teardownDeps,
        }),
    },
  );

  assert.equal(teardownResult.code, 0, teardownResult.stderr);
  assert.equal(teardownResult.stderr, '');
  assert.match(teardownResult.stdout, /torn down|removed/i);
  assert.equal(teardownStopSawContent, teardownExpected);
  assert.equal(getHead(teardownFixture.repo), teardownFixture.sliceTip);
  assert.equal(teardownFixture.exists(teardownFixture.worktreePath), false);
  assert.equal(teardownFixture.exists(teardownFixture.derivedPath), false);
  assert.equal(teardownFixture.readSliceRecord(), null);
  assert.equal(teardownFixture.readSandboxRecord(), null);
  assert.deepEqual(teardownFixture.readAllocations().allocations, {});
  assert.equal(
    fs.existsSync(teardownFixture.statePaths.docsBackupDir(teardownFixture.sliceId)),
    false,
  );
  const teardownExclude = teardownFixture.readExcludeText();
  assert.equal(teardownExclude.includes(teardownFixture.derivedRel), false);
  assert.equal(teardownExclude.includes('# >>> sowa derived compose >>>'), false);
  assert.deepEqual(getDirty(teardownFixture.repo), []);
});

test('CLI module exports runCli and main', () => {
  assert.equal(typeof runCli, 'function');
  assert.equal(typeof main, 'function');
});
