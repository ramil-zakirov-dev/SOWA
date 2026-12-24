import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { getBranchTip, getDirty, getHead } from '../../scripts/slice/git.mjs';
import { acceptPlan } from '../../scripts/slice/lifecycle.mjs';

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

const gitOut = (cwd, args) => runGit(cwd, args).stdout.trim();

const writeFile = (root, relPath, content) => {
  const target = path.join(root, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const commitAll = (repo, message) => {
  runGit(repo, ['add', '-A']);
  runGit(repo, ['commit', '-m', message]);
};

const initRepo = (t, { config = null } = {}) => {
  const repo = makeTempDir(t, 'sowa-plan-accept-repo-');
  runGit(repo, ['init', '-b', 'main']);
  runGit(repo, ['config', 'user.name', 'SOWA Plan Accept Test']);
  runGit(repo, ['config', 'user.email', 'sowa-plan-accept@example.com']);
  runGit(repo, ['config', 'commit.gpgsign', 'false']);
  runGit(repo, ['config', 'core.autocrlf', 'false']);
  writeFile(repo, 'README.md', 'base\n');
  if (config !== null) {
    writeFile(repo, '.gitignore', '.worktrees/\n');
    writeFile(repo, '.sowa/config.json', `${JSON.stringify(config, null, 2)}\n`);
  }
  commitAll(repo, 'init');
  return repo;
};

const disabledConfig = () => ({
  worktree: { enabled: false, copy: [] },
  sandbox: { enabled: false },
});

const enabledStateHome = (t) => makeTempDir(t, 'sowa-plan-accept-state-');

const SPEC_PATH = 'docs/superpowers/specs/2026-12-24-plan-accept-design.md';
const PLAN_PATH = 'docs/superpowers/plans/2026-12-24-plan-accept.md';

test('acceptPlan commits only spec and plan markdown on the current branch when isolation is disabled', async (t) => {
  const repo = initRepo(t, { config: disabledConfig() });
  const stateHome = enabledStateHome(t);
  const baseSha = getHead(repo);
  writeFile(repo, SPEC_PATH, 'spec\n');
  writeFile(repo, PLAN_PATH, 'plan\n');
  writeFile(repo, 'README.md', 'dirty tracked change\n');
  writeFile(repo, 'scratch.txt', 'unrelated\n');

  const result = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });

  assert.deepEqual(result, {
    mode: 'direct',
    sliceId: '2026-12-24-plan-accept',
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    docsCommit: getHead(repo),
    sliceBaseSha: getHead(repo),
  });
  assert.notEqual(result.docsCommit, baseSha);
  const committed = gitOut(repo, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    result.docsCommit,
  ])
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  assert.deepEqual(committed, [PLAN_PATH, SPEC_PATH]);
  assert.match(
    gitOut(repo, ['log', '-1', '--pretty=%s', result.docsCommit]),
    /^docs\(slice\): add spec and plan for 2026-12-24-plan-accept$/,
  );
  assert.equal(
    fs.existsSync(path.join(repo, '.worktrees', '2026-12-24-plan-accept')),
    false,
  );
  assert.notEqual(
    runGit(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/2026-12-24-plan-accept'], {
      allowFailure: true,
    }).status,
    0,
  );
  const dirtyPaths = getDirty(repo)
    .map((entry) => entry.path)
    .sort();
  assert.deepEqual(dirtyPaths, ['README.md', 'scratch.txt']);
});

test('acceptPlan works without a config file and is idempotent when docs are already committed', async (t) => {
  const repo = initRepo(t);
  const stateHome = enabledStateHome(t);
  writeFile(repo, SPEC_PATH, 'spec v1\n');
  writeFile(repo, PLAN_PATH, 'plan v1\n');

  const first = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });
  assert.equal(first.mode, 'direct');
  const headAfterFirst = getHead(repo);

  const second = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });
  assert.equal(second.mode, 'direct');
  assert.equal(second.docsCommit, headAfterFirst);
  assert.equal(second.sliceBaseSha, headAfterFirst);
  assert.equal(second.alreadyCommitted, true);
  assert.equal(getHead(repo), headAfterFirst);

  writeFile(repo, PLAN_PATH, 'plan v2\n');
  const third = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });
  assert.equal(third.mode, 'direct');
  assert.notEqual(third.docsCommit, headAfterFirst);
  assert.equal(getHead(repo), third.docsCommit);
  assert.deepEqual(
    gitOut(repo, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      third.docsCommit,
    ])
      .split(/\r?\n/)
      .filter(Boolean),
    [PLAN_PATH],
  );
  assert.deepEqual(getDirty(repo), []);
});

test('acceptPlan handles mixed committed and new docs without staging unrelated changes', async (t) => {
  const repo = initRepo(t, { config: disabledConfig() });
  const stateHome = enabledStateHome(t);
  writeFile(repo, SPEC_PATH, 'spec committed\n');
  commitAll(repo, 'track spec');
  writeFile(repo, PLAN_PATH, 'plan new\n');
  writeFile(repo, 'scratch.txt', 'unrelated\n');

  const result = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });

  assert.equal(result.mode, 'direct');
  assert.equal(result.alreadyCommitted, undefined);
  assert.equal(result.docsCommit, getHead(repo));
  const committed = gitOut(repo, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    result.docsCommit,
  ])
    .split(/\r?\n/)
    .filter(Boolean);
  assert.deepEqual(committed, [PLAN_PATH]);
  assert.deepEqual(
    getDirty(repo)
      .map((entry) => entry.path)
      .sort(),
    ['scratch.txt'],
  );
});

test('acceptPlan delegates to the isolated slice lifecycle when worktree isolation is enabled', async (t) => {
  const repo = initRepo(t, {
    config: {
      worktree: { enabled: true, copy: [] },
      sandbox: { enabled: false },
    },
  });
  const stateHome = enabledStateHome(t);
  const baseSha = getHead(repo);
  writeFile(repo, SPEC_PATH, 'spec\n');
  writeFile(repo, PLAN_PATH, 'plan\n');

  const result = await acceptPlan({
    mainRoot: repo,
    specPath: SPEC_PATH,
    planPath: PLAN_PATH,
    env: process.env,
    stateHome,
  });

  assert.equal(result.mode, 'isolated');
  assert.equal(result.sliceId, '2026-12-24-plan-accept');
  assert.equal(result.phase, 'active');
  assert.equal(result.integrationBaseSha, baseSha);
  assert.equal(result.sliceBaseSha, getHead(result.worktreePath));
  assert.equal(fs.existsSync(result.worktreePath), true);
  assert.equal(getHead(repo), baseSha);
  assert.equal(getBranchTip(repo, result.branch), result.sliceBaseSha);
  assert.equal(
    fs.existsSync(path.join(repo, ...SPEC_PATH.split('/'))),
    false,
  );
  assert.equal(
    fs.existsSync(path.join(repo, ...PLAN_PATH.split('/'))),
    false,
  );
  assert.deepEqual(
    gitOut(result.worktreePath, [
      'diff-tree',
      '--no-commit-id',
      '--name-only',
      '-r',
      result.sliceBaseSha,
    ])
      .split(/\r?\n/)
      .filter(Boolean)
      .sort(),
    [PLAN_PATH, SPEC_PATH],
  );
  assert.deepEqual(getDirty(repo), []);
});

test('acceptPlan rejects tracked or modified docs in isolated mode without worktree mutation', async (t) => {
  const repo = initRepo(t, {
    config: {
      worktree: { enabled: true, copy: [] },
      sandbox: { enabled: false },
    },
  });
  const stateHome = enabledStateHome(t);
  writeFile(repo, SPEC_PATH, 'spec tracked\n');
  writeFile(repo, PLAN_PATH, 'plan tracked\n');
  commitAll(repo, 'track slice docs');
  const trackedHead = getHead(repo);

  for (const mutate of [
    () => {},
    () => writeFile(repo, PLAN_PATH, 'plan tracked modified\n'),
  ]) {
    mutate();
    await assert.rejects(
      () =>
        acceptPlan({
          mainRoot: repo,
          specPath: SPEC_PATH,
          planPath: PLAN_PATH,
          env: process.env,
          stateHome,
        }),
      (err) =>
        err instanceof SliceError &&
        (err.code === 'DOCS_TRACKED_AT_HEAD' || err.code === 'MAIN_WORKTREE_DIRTY'),
    );
    assert.equal(getHead(repo), trackedHead);
    assert.equal(
      fs.existsSync(path.join(repo, '.worktrees', '2026-12-24-plan-accept')),
      false,
    );
    assert.notEqual(
      runGit(
        repo,
        ['show-ref', '--verify', '--quiet', 'refs/heads/feat/2026-12-24-plan-accept'],
        { allowFailure: true },
      ).status,
      0,
    );
  }
});

test('acceptPlan rejects missing docs paths without creating a commit', async (t) => {
  const repo = initRepo(t, { config: disabledConfig() });
  const head = getHead(repo);
  await assert.rejects(
    () =>
      acceptPlan({
        mainRoot: repo,
        specPath: 'docs/superpowers/specs/missing.md',
        planPath: PLAN_PATH,
        env: process.env,
        stateHome: enabledStateHome(t),
      }),
    (err) =>
      err instanceof SliceError &&
      (err.code === 'DOCS_FILE_MISSING' || err.code === 'GIT_COMMAND_FAILED'),
  );
  assert.equal(getHead(repo), head);
});
