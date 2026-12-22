import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  commitDocs,
  copyWorktreeFiles,
  createWorktree,
  deleteDocsBackup,
  detectCompletedMerge,
  ensureLocalExclude,
  getBranchTip,
  getCurrentBranch,
  getDirty,
  getGitCommonDir,
  getHead,
  getInfoExcludePath,
  isAncestor,
  isIgnored,
  isTrackedAtHead,
  isTrackedAtRef,
  mergeFastForward,
  removeLocalExclude,
  removeWorktree,
  resolveMainRoot,
  restoreDocs,
  transferDocs,
} from '../../scripts/slice/git.mjs';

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

const gitOut = (cwd, args) => runGit(cwd, args).stdout;
const gitStatus = (cwd, args) => runGit(cwd, args, { allowFailure: true }).status;

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() =>
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
};

const initRepo = (t, prefix = 'sowa-git-') => {
  const dir = makeTempDir(t, prefix);
  runGit(dir, ['init', '-b', 'main']);
  runGit(dir, ['config', 'user.name', 'SOWA Test']);
  runGit(dir, ['config', 'user.email', 'sowa-test@example.com']);
  runGit(dir, ['config', 'commit.gpgsign', 'false']);
  runGit(dir, ['config', 'core.autocrlf', 'false']);
  return dir;
};

const pathOf = (root, relPath) => path.join(root, ...relPath.split('/'));

const writeBytes = (root, relPath, content) => {
  const target = pathOf(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const writeFile = (root, relPath, content) => {
  writeBytes(root, relPath, content);
};

const readBytes = (root, relPath) => fs.readFileSync(pathOf(root, relPath));

const commitAll = (root, message) => {
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-m', message]);
};

const assertSliceError = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const assertSliceErrorCode = (fn, code) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError);
    assert.equal(err.name, 'SliceError');
    assert.equal(err.code, code);
    return true;
  });
};

const mockFsMethod = (t, name, implementation) => {
  const original = fs[name].bind(fs);
  const handle = mock.method(fs, name, (...args) => implementation(original, ...args));
  t.after(() => handle.mock.restore());
  return handle;
};

const mockSpawnSync = (t, implementation) => {
  const handle = mock.method(childProcess, 'spawnSync', (...args) =>
    implementation(spawnSync, ...args),
  );
  t.after(() => handle.mock.restore());
  return handle;
};

const registeredWorktreePaths = (repo) =>
  gitOut(repo, ['worktree', 'list', '--porcelain'])
    .split(/\r?\n/)
    .filter((line) => line.startsWith('worktree '))
    .map((line) => path.resolve(line.slice('worktree '.length)));

const pathEquals = (left, right) => {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
};

test('getDirty parses NUL porcelain output with renames, spaces, untracked expansion, and ignored paths', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'tracked.txt', 'one\n');
  writeFile(repo, 'old name.txt', 'old\n');
  commitAll(repo, 'init');

  writeFile(repo, 'tracked.txt', 'changed\n');
  writeFile(repo, 'staged.txt', 'staged\n');
  runGit(repo, ['add', 'staged.txt']);
  runGit(repo, ['mv', 'old name.txt', 'new name.txt']);
  writeFile(repo, 'docs dir/spec with spaces.md', 'spec\n');
  writeFile(repo, 'docs dir/nested/plan file.md', 'plan\n');
  writeFile(repo, '.worktrees/slice-one/ignored.txt', 'ignored\n');

  const dirty = getDirty(repo);
  assert.equal(dirty.length, 5);
  const byPath = new Map(dirty.map((entry) => [entry.path, entry.status]));
  assert.equal(byPath.get('tracked.txt'), ' M');
  assert.equal(byPath.get('staged.txt'), 'A ');
  assert.equal(byPath.get('new name.txt'), 'R ');
  assert.equal(byPath.get('docs dir/spec with spaces.md'), '??');
  assert.equal(byPath.get('docs dir/nested/plan file.md'), '??');
  assert.equal(byPath.has('old name.txt'), false);
  assert.equal(byPath.has('.worktrees/slice-one/ignored.txt'), false);
});

test('isIgnored returns true only after ignore rules are committed', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');

  assert.equal(isIgnored(repo, '.worktrees/slice-one'), false);
  assert.equal(isIgnored(repo, '.env'), false);

  writeFile(repo, '.gitignore', '.worktrees/\n.env\n');
  commitAll(repo, 'ignore rules');

  assert.equal(isIgnored(repo, '.worktrees/slice-one'), true);
  assert.equal(isIgnored(repo, '.worktrees/slice-one/nested/file'), true);
  assert.equal(isIgnored(repo, '.env'), true);
  assert.equal(isIgnored(repo, 'README.md'), false);
  assert.equal(isIgnored(repo, 'src/index.js'), false);
  assertSliceError(() => isIgnored(repo, '../outside'));
});

test('isTrackedAtHead checks HEAD only and handles staged and untracked files', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'tracked.txt', 'a\n');
  writeFile(repo, 'dir/tracked file.txt', 'b\n');
  commitAll(repo, 'init');

  writeFile(repo, 'staged.txt', 's\n');
  runGit(repo, ['add', 'staged.txt']);
  writeFile(repo, 'untracked.txt', 'u\n');

  assert.equal(isTrackedAtHead(repo, 'tracked.txt'), true);
  assert.equal(isTrackedAtHead(repo, 'dir/tracked file.txt'), true);
  assert.equal(isTrackedAtHead(repo, 'staged.txt'), false);
  assert.equal(isTrackedAtHead(repo, 'untracked.txt'), false);
  assert.equal(isTrackedAtHead(repo, 'missing.txt'), false);
  assertSliceError(() => isTrackedAtHead(repo, '../outside.txt'));

  commitAll(repo, 'add staged');
  assert.equal(isTrackedAtHead(repo, 'staged.txt'), true);
});

test('isTrackedAtHead and isIgnored treat bracket and wildcard paths literally', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'docs/[draft].md', 'a\n');
  writeFile(repo, 'docs/normal.md', 'b\n');
  writeFile(repo, '.gitignore', 'docs/*.txt\n');
  commitAll(repo, 'init');

  assert.equal(isTrackedAtHead(repo, 'docs/[draft].md'), true);
  assert.equal(isTrackedAtHead(repo, 'docs/*.md'), false);
  assert.equal(isTrackedAtHead(repo, 'docs/[other].md'), false);
  assert.equal(isIgnored(repo, 'docs/[x].txt'), true);
  assert.equal(isIgnored(repo, 'docs/a.txt'), true);
});

test('resolveMainRoot and getGitCommonDir resolve from subdirectories and linked worktrees', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const mainRoot = path.resolve(repo);

  writeFile(repo, 'sub/deep/file.txt', 'x\n');
  assert.equal(path.resolve(resolveMainRoot(path.join(repo, 'sub', 'deep'))), mainRoot);
  assert.equal(path.resolve(resolveMainRoot(repo)), mainRoot);
  assert.equal(path.resolve(getGitCommonDir(repo)), path.join(mainRoot, '.git'));
  assert.equal(
    path.resolve(getGitCommonDir(path.join(repo, 'sub'))),
    path.join(mainRoot, '.git'),
  );

  const linkedPath = path.join(repo, '.worktrees', 'linked');
  fs.mkdirSync(path.dirname(linkedPath), { recursive: true });
  runGit(repo, ['worktree', 'add', '-b', 'feat/linked', linkedPath]);
  writeFile(linkedPath, 'nested/file.txt', 'y\n');

  assert.equal(path.resolve(resolveMainRoot(linkedPath)), mainRoot);
  assert.equal(path.resolve(resolveMainRoot(path.join(linkedPath, 'nested'))), mainRoot);
  assert.equal(
    path.resolve(getGitCommonDir(linkedPath)),
    path.join(mainRoot, '.git'),
  );
  assert.equal(getCurrentBranch(linkedPath), 'feat/linked');
});

test('getHead, getCurrentBranch, getBranchTip, and isAncestor expose commit and ancestry state', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'a.txt', 'one\n');
  commitAll(repo, 'one');
  const first = getHead(repo);

  assert.match(first, /^[0-9a-f]{40}$/);
  assert.equal(getCurrentBranch(repo), 'main');
  assert.equal(getBranchTip(repo, 'main'), first);
  assert.equal(isAncestor(repo, first, first), true);

  writeFile(repo, 'b.txt', 'two\n');
  commitAll(repo, 'two');
  const second = getHead(repo);
  assert.notEqual(second, first);
  assert.equal(getBranchTip(repo, 'main'), second);
  assert.equal(isAncestor(repo, first, second), true);
  assert.equal(isAncestor(repo, second, first), false);

  assertSliceError(() => getBranchTip(repo, 'feat/missing'));

  runGit(repo, ['checkout', '--detach', first]);
  assertSliceError(() => getCurrentBranch(repo), /detached/i);
});

test('createWorktree creates .worktrees/<id> on feat/<id> and refuses existing worktree or branch', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);

  const created = createWorktree(repo, 'slice-one');
  const expectedPath = path.join(path.resolve(repo), '.worktrees', 'slice-one');
  assert.equal(path.resolve(created.worktreePath), expectedPath);
  assert.equal(created.branch, 'feat/slice-one');
  assert.equal(fs.statSync(created.worktreePath).isDirectory(), true);
  assert.equal(getCurrentBranch(created.worktreePath), 'feat/slice-one');
  assert.equal(getHead(created.worktreePath), base);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), base);
  assert.deepEqual(getDirty(repo), []);

  assertSliceError(() => createWorktree(repo, 'slice-one'), /already exists/);
  assert.equal(fs.existsSync(created.worktreePath), true);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), base);

  runGit(repo, ['branch', 'feat/branch-only', base]);
  assertSliceError(() => createWorktree(repo, 'branch-only'), /already exists/);
  assert.equal(fs.existsSync(path.join(repo, '.worktrees', 'branch-only')), false);
  assert.equal(getBranchTip(repo, 'feat/branch-only'), base);

  assertSliceError(() => createWorktree(repo, '../escape'));
});

test('transferDocs copies bytes to backup and worktree, removes main copies, and restoreDocs restores untracked docs', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'slice-one');
  const backupDir = path.join(repo, '.git', 'sowa', 'slices', 'slice-one', 'docs');
  const specBytes = Buffer.from('Spec line 1\r\nSpec line 2\n', 'utf8');
  const planBytes = Buffer.from('Plan bytes with unicode \u00e9 and no trailing newline', 'utf8');
  writeBytes(repo, 'docs/spec.md', specBytes);
  writeBytes(repo, 'plans/plan.md', planBytes);

  transferDocs({
    mainRoot: repo,
    worktreePath,
    paths: ['docs/spec.md', 'plans/plan.md'],
    backupDir,
  });

  assert.equal(fs.existsSync(path.join(repo, 'docs', 'spec.md')), false);
  assert.equal(fs.existsSync(path.join(repo, 'plans', 'plan.md')), false);
  assert.deepEqual(readBytes(backupDir, 'docs/spec.md'), specBytes);
  assert.deepEqual(readBytes(backupDir, 'plans/plan.md'), planBytes);
  assert.deepEqual(readBytes(worktreePath, 'docs/spec.md'), specBytes);
  assert.deepEqual(readBytes(worktreePath, 'plans/plan.md'), planBytes);
  assert.deepEqual(getDirty(repo), []);

  restoreDocs({ mainRoot: repo, backupDir, paths: ['docs/spec.md', 'plans/plan.md'] });

  assert.deepEqual(readBytes(repo, 'docs/spec.md'), specBytes);
  assert.deepEqual(readBytes(repo, 'plans/plan.md'), planBytes);
  assert.equal(fs.existsSync(backupDir), false);
  const restored = getDirty(repo)
    .map((entry) => `${entry.status} ${entry.path}`)
    .sort();
  assert.deepEqual(restored, ['?? docs/spec.md', '?? plans/plan.md'].sort());

  restoreDocs({ mainRoot: repo, backupDir, paths: ['docs/spec.md', 'plans/plan.md'] });
  assert.deepEqual(readBytes(repo, 'docs/spec.md'), specBytes);

  const strayBackup = path.join(repo, '.git', 'sowa', 'stray-backup');
  writeBytes(strayBackup, 'nested/file.txt', 'x');
  deleteDocsBackup(strayBackup);
  deleteDocsBackup(strayBackup);
  assert.equal(fs.existsSync(strayBackup), false);
  assert.throws(() => deleteDocsBackup('.'), SliceError);
  assert.throws(() => deleteDocsBackup('relative/backup'), SliceError);
});

test('transferDocs and restoreDocs reject path escape, tracked-at-HEAD, and missing docs without mutating', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  writeBytes(repo, 'docs/tracked.md', Buffer.from('tracked\n'));
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'slice-one');
  const backupDir = path.join(repo, '.git', 'sowa', 'slices', 'slice-one', 'docs');

  assertSliceError(
    () => transferDocs({ mainRoot: repo, worktreePath, paths: ['../escape.md'], backupDir }),
    /escape|outside|relative/i,
  );
  assertSliceError(
    () =>
      transferDocs({
        mainRoot: repo,
        worktreePath,
        paths: [path.join(repo, 'docs', 'abs.md')],
        backupDir,
      }),
    /escape|outside|relative/i,
  );
  assertSliceError(
    () => transferDocs({ mainRoot: repo, worktreePath, paths: ['docs/tracked.md'], backupDir }),
    /tracked/i,
  );
  assertSliceError(
    () => transferDocs({ mainRoot: repo, worktreePath, paths: ['docs/missing.md'], backupDir }),
    /missing/i,
  );

  assert.equal(fs.existsSync(backupDir), false);
  assert.equal(fs.readFileSync(path.join(repo, 'docs', 'tracked.md'), 'utf8'), 'tracked\n');
  assert.equal(fs.existsSync(path.join(worktreePath, 'docs', 'tracked.md')), true);
  assert.deepEqual(getDirty(repo), []);

  const restoreBackup = path.join(repo, '.git', 'sowa', 'restore-backup');
  writeBytes(restoreBackup, 'docs/tracked.md', Buffer.from('backup\n'));
  assertSliceError(
    () => restoreDocs({ mainRoot: repo, backupDir: restoreBackup, paths: ['docs/tracked.md'] }),
    /tracked/i,
  );
  assertSliceError(
    () => restoreDocs({ mainRoot: repo, backupDir: restoreBackup, paths: ['../escape.md'] }),
    /escape|outside|relative/i,
  );
  assert.equal(fs.existsSync(path.join(restoreBackup, 'docs', 'tracked.md')), true);
  assert.equal(fs.readFileSync(path.join(repo, 'docs', 'tracked.md'), 'utf8'), 'tracked\n');
  assert.deepEqual(getDirty(repo), []);
});

test('commitDocs commits only docs paths on the slice branch and returns the new SHA', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'initial\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  const { worktreePath } = createWorktree(repo, 'slice-one');

  writeFile(worktreePath, 'docs/spec.md', 'spec\n');
  writeFile(worktreePath, 'docs/plan.md', 'plan\n');
  writeFile(worktreePath, 'README.md', 'changed\n');
  writeFile(worktreePath, 'other.txt', 'other\n');
  runGit(worktreePath, ['add', 'other.txt']);

  const sha = commitDocs(worktreePath, ['docs/spec.md', 'docs/plan.md'], 'slice-one');
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.notEqual(sha, base);
  assert.equal(getHead(worktreePath), sha);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), sha);
  assert.equal(getHead(repo), base);

  const committedPaths = gitOut(worktreePath, [
    'diff-tree',
    '--no-commit-id',
    '--name-only',
    '-r',
    '-z',
    sha,
  ])
    .split('\0')
    .filter(Boolean)
    .sort();
  assert.deepEqual(committedPaths, ['docs/plan.md', 'docs/spec.md']);
  const subject = gitOut(worktreePath, ['log', '-1', '--pretty=%s', sha]).trim();
  assert.match(subject, /^docs\(slice\):.*slice-one/);

  const worktreeDirty = new Map(
    getDirty(worktreePath).map((entry) => [entry.path, entry.status]),
  );
  assert.equal(worktreeDirty.get('README.md'), ' M');
  assert.equal(worktreeDirty.get('other.txt'), 'A ');

  assertSliceError(() => commitDocs(worktreePath, ['../escape.md'], 'slice-one'));
  assert.equal(getHead(worktreePath), sha);
});

test('copyWorktreeFiles copies ignored files and enforces missing, outside, tracked, and ignored checks', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n.env\nconfig/local.json\nignored-link\n');
  writeFile(repo, 'README.md', 'hi\n');
  writeFile(repo, 'tracked-secret.txt', 'original\n');
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'slice-one');

  const envBytes = Buffer.from('SECRET=abc\r\n', 'utf8');
  const configBytes = Buffer.from('{"x":1}\n', 'utf8');
  writeBytes(repo, '.env', envBytes);
  writeBytes(repo, 'config/local.json', configBytes);
  writeFile(repo, 'not-ignored.txt', 'plain\n');

  copyWorktreeFiles(repo, worktreePath, ['.env', 'config/local.json']);
  assert.deepEqual(readBytes(worktreePath, '.env'), envBytes);
  assert.deepEqual(readBytes(worktreePath, 'config/local.json'), configBytes);
  assert.deepEqual(readBytes(repo, '.env'), envBytes);
  assert.deepEqual(getDirty(worktreePath), []);

  assertSliceError(
    () => copyWorktreeFiles(repo, worktreePath, ['.env.missing']),
    /missing/i,
  );
  assert.equal(fs.existsSync(path.join(worktreePath, '.env.missing')), false);

  assertSliceError(
    () => copyWorktreeFiles(repo, worktreePath, ['../outside.txt']),
    /escape|outside|relative/i,
  );
  assertSliceError(
    () => copyWorktreeFiles(repo, worktreePath, [path.join(repo, '..', 'outside.txt')]),
    /escape|outside|relative/i,
  );

  writeFile(repo, 'tracked-secret.txt', 'changed\n');
  assertSliceError(
    () => copyWorktreeFiles(repo, worktreePath, ['tracked-secret.txt']),
    /tracked/i,
  );
  assert.equal(
    fs.readFileSync(path.join(worktreePath, 'tracked-secret.txt'), 'utf8'),
    'original\n',
  );

  assertSliceError(
    () => copyWorktreeFiles(repo, worktreePath, ['not-ignored.txt']),
    /ignored/i,
  );
  assert.equal(fs.existsSync(path.join(worktreePath, 'not-ignored.txt')), false);

  const outsideDir = makeTempDir(t, 'sowa-git-outside-');
  const outsideFile = path.join(outsideDir, 'outside.txt');
  fs.writeFileSync(outsideFile, 'outside\n', 'utf8');
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideFile, path.join(repo, 'ignored-link'), 'file');
    linkCreated = true;
  } catch {
    linkCreated = false;
  }
  if (linkCreated) {
    assertSliceError(
      () => copyWorktreeFiles(repo, worktreePath, ['ignored-link']),
      /escape|outside|root/i,
    );
    assert.equal(fs.existsSync(path.join(worktreePath, 'ignored-link')), false);
  }
});

test('removeWorktree removes clean and dirty worktrees with branches and is idempotent', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');

  const clean = createWorktree(repo, 'clean-one');
  writeFile(clean.worktreePath, 'slice.txt', 'slice\n');
  runGit(clean.worktreePath, ['add', 'slice.txt']);
  runGit(clean.worktreePath, ['commit', '-m', 'slice work']);

  removeWorktree(repo, 'clean-one');
  assert.equal(fs.existsSync(clean.worktreePath), false);
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/clean-one']),
    1,
  );
  removeWorktree(repo, 'clean-one');
  removeWorktree(repo, 'never-created');

  const dirty = createWorktree(repo, 'dirty-one');
  writeFile(dirty.worktreePath, 'dirty.txt', 'dirty\n');
  assertSliceError(() => removeWorktree(repo, 'dirty-one'), /worktree|modified|untracked/i);
  assert.equal(fs.existsSync(dirty.worktreePath), true);
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/dirty-one']),
    0,
  );

  removeWorktree(repo, 'dirty-one', { force: true });
  assert.equal(fs.existsSync(dirty.worktreePath), false);
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/dirty-one']),
    1,
  );
  removeWorktree(repo, 'dirty-one', { force: true });
});

test('removeWorktree defers an unregistered empty worktree directory when deletion is locked', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  runGit(repo, ['branch', 'feat/locked']);
  const worktreePath = path.join(path.resolve(repo), '.worktrees', 'locked');
  fs.mkdirSync(worktreePath, { recursive: true });

  let failedOnce = false;
  mockFsMethod(t, 'rmSync', (original, target, ...rest) => {
    if (
      !failedOnce &&
      typeof target === 'string' &&
      path.resolve(target) === path.resolve(worktreePath)
    ) {
      failedOnce = true;
      throw Object.assign(new Error('simulated locked dir'), { code: 'EPERM' });
    }
    return original(target, ...rest);
  });

  const first = removeWorktree(repo, 'locked', { force: true });
  assert.deepEqual(first, {
    removedWorktree: true,
    removedBranch: true,
    deferredDirectory: worktreePath,
  });
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/locked']),
    1,
  );
  assert.equal(fs.existsSync(worktreePath), true);
  assert.deepEqual(fs.readdirSync(worktreePath), []);

  const second = removeWorktree(repo, 'locked', { force: true });
  assert.deepEqual(second, { removedWorktree: true, removedBranch: false });
  assert.equal('deferredDirectory' in second, false);
  assert.equal(fs.existsSync(worktreePath), false);
});

test('removeWorktree throws actionable WORKTREE_REMOVE_FAILED for non-empty unregistered directory', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  runGit(repo, ['branch', 'feat/blocked']);
  const worktreePath = path.join(path.resolve(repo), '.worktrees', 'blocked');
  writeFile(repo, '.worktrees/blocked/file.txt', 'locked content\n');

  mockFsMethod(t, 'rmSync', (original, target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(worktreePath)) {
      throw Object.assign(new Error('simulated locked dir'), { code: 'EPERM' });
    }
    return original(target, ...rest);
  });

  assert.throws(
    () => removeWorktree(repo, 'blocked', { force: true }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.name, 'SliceError');
      assert.equal(err.code, 'WORKTREE_REMOVE_FAILED');
      assert.match(err.message, /blocked/);
      assert.match(err.message, /feat\/blocked/);
      assert.match(err.message, /MCP servers/);
      assert.match(err.message, /slice recover --slice blocked/);
      assert.match(err.message, /State remains recoverable/);
      assert.match(err.message, /simulated locked dir/);
      assert.ok(err.message.includes(worktreePath));
      assert.deepEqual(err.details, {
        sliceId: 'blocked',
        worktreePath,
        branch: 'feat/blocked',
        error: 'simulated locked dir',
        causeCode: 'EPERM',
      });
      return true;
    },
  );
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/blocked']),
    0,
  );
  assert.equal(fs.existsSync(path.join(worktreePath, 'file.txt')), true);
});

test('removeWorktree preserves successful removal of non-directory paths and rejects failed removal', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');

  writeFile(repo, '.worktrees/file-one', 'file one\n');
  const fileOnePath = path.join(path.resolve(repo), '.worktrees', 'file-one');
  runGit(repo, ['branch', 'feat/file-one']);
  const first = removeWorktree(repo, 'file-one', { force: true });
  assert.deepEqual(first, { removedWorktree: true, removedBranch: true });
  assert.equal('deferredDirectory' in first, false);
  assert.equal(fs.existsSync(fileOnePath), false);
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/file-one']),
    1,
  );

  writeFile(repo, '.worktrees/file-two', 'file two\n');
  const fileTwoPath = path.join(path.resolve(repo), '.worktrees', 'file-two');
  runGit(repo, ['branch', 'feat/file-two']);
  mockFsMethod(t, 'rmSync', (original, target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(fileTwoPath)) {
      throw Object.assign(new Error('simulated file lock'), { code: 'EBUSY' });
    }
    return original(target, ...rest);
  });

  assert.throws(
    () => removeWorktree(repo, 'file-two', { force: true }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'WORKTREE_REMOVE_FAILED');
      assert.equal(err.details.sliceId, 'file-two');
      assert.equal(err.details.worktreePath, fileTwoPath);
      assert.equal(err.details.branch, 'feat/file-two');
      assert.match(err.details.error, /simulated file lock/);
      assert.equal(err.details.causeCode, 'EBUSY');
      return true;
    },
  );
  assert.equal(fs.existsSync(fileTwoPath), true);
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/file-two']),
    0,
  );
});

test('removeWorktree treats inspection errors as non-deferrable', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  runGit(repo, ['branch', 'feat/inspect']);
  const worktreePath = path.join(path.resolve(repo), '.worktrees', 'inspect');
  fs.mkdirSync(worktreePath, { recursive: true });

  mockFsMethod(t, 'rmSync', (original, target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(worktreePath)) {
      throw Object.assign(new Error('simulated locked dir'), { code: 'EPERM' });
    }
    return original(target, ...rest);
  });
  mockFsMethod(t, 'readdirSync', (original, target, ...rest) => {
    if (typeof target === 'string' && path.resolve(target) === path.resolve(worktreePath)) {
      throw Object.assign(new Error('inspection failed'), { code: 'EACCES' });
    }
    return original(target, ...rest);
  });

  assert.throws(
    () => removeWorktree(repo, 'inspect', { force: true }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'WORKTREE_REMOVE_FAILED');
      assert.equal(err.details.sliceId, 'inspect');
      assert.equal(err.details.worktreePath, worktreePath);
      assert.equal(err.details.branch, 'feat/inspect');
      assert.equal(err.details.causeCode, 'EPERM');
      assert.match(err.details.error, /simulated locked dir/);
      return true;
    },
  );
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(fs.statSync(worktreePath).isDirectory(), true);
});

test('removeWorktree reports still-registered git worktree removal failure', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'still-registered');

  mockSpawnSync(t, (original, cmd, args, options) => {
    if (
      cmd === 'git' &&
      Array.isArray(args) &&
      args.includes('worktree') &&
      args.includes('remove')
    ) {
      return { status: 1, stdout: '', stderr: 'simulated git remove failure' };
    }
    return original(cmd, args, options);
  });

  assert.throws(
    () => removeWorktree(repo, 'still-registered', { force: true }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'WORKTREE_REMOVE_FAILED');
      assert.equal(err.details.sliceId, 'still-registered');
      assert.equal(err.details.worktreePath, worktreePath);
      assert.equal(err.details.branch, 'feat/still-registered');
      assert.equal(err.details.causeCode, 'GIT_COMMAND_FAILED');
      assert.match(err.details.error, /simulated git remove failure/);
      assert.match(err.message, /still-registered/);
      assert.ok(err.message.includes(worktreePath));
      assert.match(err.message, /feat\/still-registered/);
      assert.match(err.message, /MCP servers/);
      assert.match(err.message, /slice recover --slice still-registered/);
      assert.match(err.message, /State remains recoverable/);
      return true;
    },
  );
  assert.equal(
    gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/still-registered']),
    0,
  );
  assert.equal(fs.existsSync(worktreePath), true);
  assert.equal(
    registeredWorktreePaths(repo).some((entry) => pathEquals(entry, worktreePath)),
    true,
  );
});

test('removeWorktree handles git removal failure after deregistration', (t) => {
  let mode = 'fallback-success';
  mockSpawnSync(t, (original, cmd, args, options) => {
    if (
      cmd === 'git' &&
      Array.isArray(args) &&
      args.includes('worktree') &&
      args.includes('remove')
    ) {
      original(cmd, args, options);
      const target = args[args.length - 1];
      if (mode !== 'missing') {
        fs.mkdirSync(target, { recursive: true });
      }
      return { status: 255, stdout: '', stderr: 'simulated post-deregister failure' };
    }
    return original(cmd, args, options);
  });

  const setup = () => {
    const repo = initRepo(t);
    writeFile(repo, '.gitignore', '.worktrees/\n');
    writeFile(repo, 'README.md', 'hi\n');
    commitAll(repo, 'init');
    const { worktreePath } = createWorktree(repo, 'post-remove');
    return { repo, worktreePath };
  };

  {
    mode = 'fallback-success';
    const { repo, worktreePath } = setup();
    const result = removeWorktree(repo, 'post-remove', { force: true });
    assert.deepEqual(result, { removedWorktree: true, removedBranch: true });
    assert.equal('deferredDirectory' in result, false);
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(
      gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/post-remove']),
      1,
    );
  }

  {
    mode = 'missing';
    const { repo, worktreePath } = setup();
    const result = removeWorktree(repo, 'post-remove', { force: true });
    assert.deepEqual(result, { removedWorktree: true, removedBranch: true });
    assert.equal('deferredDirectory' in result, false);
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(
      gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/post-remove']),
      1,
    );
  }

  {
    mode = 'fallback-success';
    const { repo, worktreePath } = setup();
    mockFsMethod(t, 'rmSync', (original, target, ...rest) => {
      if (typeof target === 'string' && path.resolve(target) === path.resolve(worktreePath)) {
        throw Object.assign(new Error('simulated locked dir'), { code: 'EPERM' });
      }
      return original(target, ...rest);
    });
    const result = removeWorktree(repo, 'post-remove', { force: true });
    assert.deepEqual(result, {
      removedWorktree: true,
      removedBranch: true,
      deferredDirectory: worktreePath,
    });
    assert.equal(
      gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/post-remove']),
      1,
    );
    assert.equal(fs.existsSync(worktreePath), true);
    assert.deepEqual(fs.readdirSync(worktreePath), []);
  }
});

test('removeWorktree preserves git errors from branch deletion and worktree prune', (t) => {
  let failBranchDelete = false;
  let failPrune = false;
  mockSpawnSync(t, (original, cmd, args, options) => {
    if (
      failBranchDelete &&
      cmd === 'git' &&
      Array.isArray(args) &&
      args.includes('branch') &&
      args.includes('-D')
    ) {
      return { status: 1, stdout: '', stderr: 'simulated branch delete failure' };
    }
    if (
      failPrune &&
      cmd === 'git' &&
      Array.isArray(args) &&
      args.includes('worktree') &&
      args.includes('prune')
    ) {
      return { status: 1, stdout: '', stderr: 'simulated prune failure' };
    }
    return original(cmd, args, options);
  });

  {
    const repo = initRepo(t);
    writeFile(repo, '.gitignore', '.worktrees/\n');
    writeFile(repo, 'README.md', 'hi\n');
    commitAll(repo, 'init');
    const { worktreePath } = createWorktree(repo, 'branch-fail');
    failBranchDelete = true;
    try {
      assert.throws(
        () => removeWorktree(repo, 'branch-fail', { force: true }),
        (err) => {
          assert.ok(err instanceof SliceError);
          assert.equal(err.code, 'GIT_COMMAND_FAILED');
          assert.match(err.message, /simulated branch delete failure/);
          return true;
        },
      );
    } finally {
      failBranchDelete = false;
    }
    assert.equal(fs.existsSync(worktreePath), false);
    assert.equal(
      gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/branch-fail']),
      0,
    );
  }

  {
    const repo = initRepo(t);
    writeFile(repo, '.gitignore', '.worktrees/\n');
    writeFile(repo, 'README.md', 'hi\n');
    commitAll(repo, 'init');
    const { worktreePath } = createWorktree(repo, 'prune-fail');
    fs.rmSync(worktreePath, { recursive: true, force: true });
    failPrune = true;
    try {
      assert.throws(
        () => removeWorktree(repo, 'prune-fail', { force: true }),
        (err) => {
          assert.ok(err instanceof SliceError);
          assert.equal(err.code, 'GIT_COMMAND_FAILED');
          assert.match(err.message, /simulated prune failure/);
          return true;
        },
      );
    } finally {
      failPrune = false;
    }
    assert.equal(fs.existsSync(worktreePath), false);
  }
});

test(
  'removeWorktree defers empty locked directory held by child process cwd',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const repo = initRepo(t);
    writeFile(repo, '.gitignore', '.worktrees/\n');
    writeFile(repo, 'README.md', 'hi\n');
    commitAll(repo, 'init');
    const { worktreePath } = createWorktree(repo, 'locked-cwd');

    const script = "process.stdout.write('ready\\n'); setInterval(() => {}, 10000)";
    let child = null;
    try {
      child = childProcess.spawn(process.execPath, ['-e', script], {
        cwd: worktreePath,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('timed out waiting for child process ready')),
          15000,
        );
        let output = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          output += chunk;
          if (output.includes('ready')) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          reject(
            new Error(`child process exited before ready (code ${code}, signal ${signal})`),
          );
        });
      });

      const result = removeWorktree(repo, 'locked-cwd', { force: true });
      assert.deepEqual(result, {
        removedWorktree: true,
        removedBranch: true,
        deferredDirectory: worktreePath,
      });
      assert.equal(
        gitStatus(repo, ['show-ref', '--verify', '--quiet', 'refs/heads/feat/locked-cwd']),
        1,
      );
      assert.equal(fs.existsSync(worktreePath), true);
      assert.deepEqual(fs.readdirSync(worktreePath), []);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        await new Promise((resolve) => {
          child.once('exit', resolve);
          child.kill();
        });
      }
    }

    const second = removeWorktree(repo, 'locked-cwd', { force: true });
    assert.deepEqual(second, { removedWorktree: true, removedBranch: false });
    assert.equal('deferredDirectory' in second, false);
    assert.equal(fs.existsSync(worktreePath), false);
  },
);

test('detectCompletedMerge reports none, merged, and diverged states', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  const { worktreePath } = createWorktree(repo, 'slice-one');
  writeFile(worktreePath, 'feature.txt', 'feature\n');
  runGit(worktreePath, ['add', 'feature.txt']);
  runGit(worktreePath, ['commit', '-m', 'feature']);
  const tip = getHead(worktreePath);
  const args = {
    mainRoot: repo,
    integrationBranch: 'main',
    integrationBaseSha: base,
    sliceBranch: 'feat/slice-one',
  };

  assert.deepEqual(detectCompletedMerge(args), { state: 'none' });

  runGit(repo, ['merge', '--ff-only', 'feat/slice-one']);
  assert.equal(getHead(repo), tip);
  assert.deepEqual(detectCompletedMerge(args), { state: 'merged', tip });

  writeFile(repo, 'main-extra.txt', 'extra\n');
  commitAll(repo, 'main extra');
  assert.deepEqual(detectCompletedMerge(args), { state: 'diverged' });

  runGit(repo, ['checkout', '-b', 'other', tip]);
  assert.deepEqual(detectCompletedMerge(args), { state: 'diverged' });

  runGit(repo, ['checkout', '--detach', tip]);
  assert.deepEqual(detectCompletedMerge(args), { state: 'diverged' });
});

test('mergeFastForward fast-forwards integration branch from expected base', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  const { worktreePath } = createWorktree(repo, 'slice-one');
  writeFile(worktreePath, 'feature.txt', 'feature\n');
  runGit(worktreePath, ['add', 'feature.txt']);
  runGit(worktreePath, ['commit', '-m', 'feature']);
  const tip = getHead(worktreePath);

  const result = mergeFastForward({
    mainRoot: repo,
    integrationBranch: 'main',
    sliceBranch: 'feat/slice-one',
    expectedBaseHead: base,
  });
  assert.deepEqual(result, { sha: tip });
  assert.equal(getHead(repo), tip);
  assert.equal(getCurrentBranch(repo), 'main');
  assert.deepEqual(getDirty(repo), []);
  assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'feature\n');
});

test('mergeFastForward refuses dirty main without changing refs', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  const { worktreePath } = createWorktree(repo, 'slice-one');
  writeFile(worktreePath, 'feature.txt', 'feature\n');
  runGit(worktreePath, ['add', 'feature.txt']);
  runGit(worktreePath, ['commit', '-m', 'feature']);
  const tip = getHead(worktreePath);

  writeFile(repo, 'README.md', 'dirty\n');
  assertSliceError(
    () =>
      mergeFastForward({
        mainRoot: repo,
        integrationBranch: 'main',
        sliceBranch: 'feat/slice-one',
        expectedBaseHead: base,
      }),
    /clean|dirty/i,
  );
  assert.equal(getHead(repo), base);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), tip);
  assert.equal(fs.readFileSync(path.join(repo, 'README.md'), 'utf8'), 'dirty\n');

  runGit(repo, ['checkout', '--', 'README.md']);
  writeFile(repo, 'untracked.txt', 'u\n');
  assertSliceError(
    () =>
      mergeFastForward({
        mainRoot: repo,
        integrationBranch: 'main',
        sliceBranch: 'feat/slice-one',
        expectedBaseHead: base,
      }),
    /clean|dirty/i,
  );
  assert.equal(getHead(repo), base);
  assert.equal(fs.existsSync(path.join(repo, 'untracked.txt')), true);
});

test('mergeFastForward refuses wrong branch and diverged history', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  const { worktreePath } = createWorktree(repo, 'slice-one');
  writeFile(worktreePath, 'feature.txt', 'feature\n');
  runGit(worktreePath, ['add', 'feature.txt']);
  runGit(worktreePath, ['commit', '-m', 'feature']);
  const tip = getHead(worktreePath);

  runGit(repo, ['checkout', '-b', 'other']);
  assertSliceError(
    () =>
      mergeFastForward({
        mainRoot: repo,
        integrationBranch: 'main',
        sliceBranch: 'feat/slice-one',
        expectedBaseHead: base,
      }),
    /branch/i,
  );
  assert.equal(getCurrentBranch(repo), 'other');
  assert.equal(getHead(repo), base);

  runGit(repo, ['checkout', 'main']);
  writeFile(repo, 'main-extra.txt', 'extra\n');
  commitAll(repo, 'main extra');
  const mainHead = getHead(repo);

  assertSliceError(
    () =>
      mergeFastForward({
        mainRoot: repo,
        integrationBranch: 'main',
        sliceBranch: 'feat/slice-one',
        expectedBaseHead: base,
      }),
    /expected base|does not match/i,
  );
  assert.equal(getHead(repo), mainHead);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), tip);

  assertSliceError(
    () =>
      mergeFastForward({
        mainRoot: repo,
        integrationBranch: 'main',
        sliceBranch: 'feat/slice-one',
        expectedBaseHead: mainHead,
      }),
    /descendant|diverg/i,
  );
  assert.equal(getHead(repo), mainHead);
  assert.equal(getBranchTip(repo, 'feat/slice-one'), tip);
});

test('getInfoExcludePath resolves the shared absolute exclude path for main and linked worktrees', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'slice-one');

  const mainExclude = getInfoExcludePath(repo);
  const expected = path.join(path.resolve(repo), '.git', 'info', 'exclude');
  assert.equal(path.isAbsolute(mainExclude), true);
  assert.equal(mainExclude, expected);
  assert.equal(fs.existsSync(mainExclude), true);
  assert.equal(getInfoExcludePath(worktreePath), mainExclude);
});

test('getInfoExcludePath wraps git failures as GIT_LOCAL_EXCLUDE_FAILED', (t) => {
  const notRepo = makeTempDir(t, 'sowa-git-not-repo-');
  assertSliceErrorCode(() => getInfoExcludePath(notRepo), 'GIT_LOCAL_EXCLUDE_FAILED');
  assertSliceErrorCode(() => getInfoExcludePath(''), 'GIT_INVALID_ARGS');
});

test('ensureLocalExclude creates missing info files and manages sorted unique entries idempotently', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const infoDir = path.join(repo, '.git', 'info');
  const excludePath = path.join(infoDir, 'exclude');
  fs.rmSync(infoDir, { recursive: true, force: true });
  assert.equal(fs.existsSync(excludePath), false);

  ensureLocalExclude(repo, '.sowa-compose.generated.yml');
  assert.equal(fs.existsSync(excludePath), true);
  const expectedOne =
    '# >>> sowa derived compose >>>\n' +
    '/.sowa-compose.generated.yml\n' +
    '# <<< sowa derived compose <<<\n';
  assert.equal(fs.readFileSync(excludePath, 'utf8'), expectedOne);

  ensureLocalExclude(repo, '.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), expectedOne);

  ensureLocalExclude(repo, 'zeta/.sowa-compose.generated.yml');
  ensureLocalExclude(repo, 'infra/.sowa-compose.generated.yml');
  const expectedMulti =
    '# >>> sowa derived compose >>>\n' +
    '/.sowa-compose.generated.yml\n' +
    '/infra/.sowa-compose.generated.yml\n' +
    '/zeta/.sowa-compose.generated.yml\n' +
    '# <<< sowa derived compose <<<\n';
  assert.equal(fs.readFileSync(excludePath, 'utf8'), expectedMulti);

  ensureLocalExclude(repo, 'zeta/.sowa-compose.generated.yml');
  ensureLocalExclude(repo, 'infra/.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), expectedMulti);
});

test('ensureLocalExclude preserves unrelated content, CRLF, and files without a final newline', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const excludePath = getInfoExcludePath(repo);
  const original = '# user comment\r\nuser-rule\r\nlast-rule';
  fs.writeFileSync(excludePath, original, 'utf8');

  ensureLocalExclude(repo, '.sowa-compose.generated.yml');
  const text = fs.readFileSync(excludePath, 'utf8');
  assert.equal(
    text,
    `${original}\n# >>> sowa derived compose >>>\n/.sowa-compose.generated.yml\n# <<< sowa derived compose <<<\n`,
  );
  assert.equal(text.startsWith(original), true);
  assert.equal(text.includes('user-rule\r\n'), true);

  ensureLocalExclude(repo, 'infra/.sowa-compose.generated.yml');
  assert.equal(
    fs.readFileSync(excludePath, 'utf8'),
    `${original}\n# >>> sowa derived compose >>>\n/.sowa-compose.generated.yml\n/infra/.sowa-compose.generated.yml\n# <<< sowa derived compose <<<\n`,
  );

  fs.writeFileSync(
    excludePath,
    'keep\r\n# >>> sowa derived compose >>>\n/old.yml\n# <<< sowa derived compose <<<\r\ntail\r\n',
    'utf8',
  );
  ensureLocalExclude(repo, 'new.yml');
  assert.equal(
    fs.readFileSync(excludePath, 'utf8'),
    'keep\r\n# >>> sowa derived compose >>>\n/new.yml\n/old.yml\n# <<< sowa derived compose <<<\ntail\r\n',
  );
});

test('ensureLocalExclude escapes glob, comment, and trailing-space characters', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const excludePath = getInfoExcludePath(repo);

  ensureLocalExclude(repo, '#hash/a*b?c[0]/file ');
  ensureLocalExclude(repo, '!bang/file.yml');
  ensureLocalExclude(repo, '#hash/a*b?c[0]/file ');
  const text = fs.readFileSync(excludePath, 'utf8');
  assert.equal(
    text.split('/\\#hash/a\\*b\\?c\\[0\\]/file\\ \n').length - 1,
    1,
  );
  assert.ok(text.includes('/\\!bang/file.yml\n'));
  assert.ok(
    text.includes(
      '# >>> sowa derived compose >>>\n/\\!bang/file.yml\n/\\#hash/a\\*b\\?c\\[0\\]/file\\ \n# <<< sowa derived compose <<<\n',
    ),
  );
});

test('ensureLocalExclude keeps git status clean for escaped derived paths in a worktree', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const { worktreePath } = createWorktree(repo, 'slice-one');
  const bracketRel = 'nested/[draft]/.sowa-compose.generated.yml';
  const hashRel = '#hash/.sowa-compose.generated.yml';

  ensureLocalExclude(worktreePath, bracketRel);
  ensureLocalExclude(worktreePath, hashRel);
  writeFile(worktreePath, bracketRel, 'derived\n');
  writeFile(worktreePath, hashRel, 'derived\n');

  assert.equal(
    gitOut(worktreePath, ['status', '--porcelain=v1', '--untracked-files=all']),
    '',
  );
  const text = fs.readFileSync(getInfoExcludePath(repo), 'utf8');
  assert.ok(text.includes('/nested/\\[draft\\]/.sowa-compose.generated.yml\n'));
  assert.ok(text.includes('/\\#hash/.sowa-compose.generated.yml\n'));
});

test('removeLocalExclude removes only the matching entry and drops an empty block idempotently', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const excludePath = getInfoExcludePath(repo);
  const original = '# keep\r\ncustom-rule\r\n';
  fs.writeFileSync(excludePath, original, 'utf8');

  ensureLocalExclude(repo, 'a/.sowa-compose.generated.yml');
  ensureLocalExclude(repo, 'b/.sowa-compose.generated.yml');
  removeLocalExclude(repo, 'a/.sowa-compose.generated.yml');

  const afterOne = fs.readFileSync(excludePath, 'utf8');
  assert.equal(
    afterOne,
    `${original}# >>> sowa derived compose >>>\n/b/.sowa-compose.generated.yml\n# <<< sowa derived compose <<<\n`,
  );

  removeLocalExclude(repo, 'missing/.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), afterOne);

  removeLocalExclude(repo, 'b/.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), original);

  removeLocalExclude(repo, 'b/.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), original);
});

test('removeLocalExclude is idempotent when the exclude file or block is missing', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const excludePath = getInfoExcludePath(repo);
  fs.rmSync(excludePath, { force: true });
  assert.equal(fs.existsSync(excludePath), false);

  removeLocalExclude(repo, '.sowa-compose.generated.yml');
  assert.equal(fs.existsSync(excludePath), false);

  const unrelated = 'only-user-rule\r\n';
  fs.writeFileSync(excludePath, unrelated, 'utf8');
  removeLocalExclude(repo, '.sowa-compose.generated.yml');
  assert.equal(fs.readFileSync(excludePath, 'utf8'), unrelated);
});

test('ensureLocalExclude and removeLocalExclude reject unsafe derived paths', (t) => {
  const repo = initRepo(t);
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const excludePath = getInfoExcludePath(repo);
  const before = fs.readFileSync(excludePath, 'utf8');
  const invalidPaths = [
    '',
    'bad\0path',
    'bad\npath',
    'bad\rpath',
    '/absolute',
    '../escape',
    'a/../b',
    'a\\b',
    'C:/drive',
    'a//b',
    './a',
  ];
  for (const invalidPath of invalidPaths) {
    assertSliceErrorCode(
      () => ensureLocalExclude(repo, invalidPath),
      'GIT_LOCAL_EXCLUDE_FAILED',
    );
    assertSliceErrorCode(
      () => removeLocalExclude(repo, invalidPath),
      'GIT_LOCAL_EXCLUDE_FAILED',
    );
  }
  assert.equal(fs.readFileSync(excludePath, 'utf8'), before);
});

test('isTrackedAtRef checks a specific revision and treats pathspecs literally', (t) => {
  const repo = initRepo(t);
  writeFile(repo, '.gitignore', '.worktrees/\n');
  writeFile(repo, 'README.md', 'hi\n');
  commitAll(repo, 'init');
  const base = getHead(repo);
  runGit(repo, ['branch', 'other', base]);
  const { worktreePath } = createWorktree(repo, 'slice-one');

  writeFile(worktreePath, 'tracked.txt', 'tracked\n');
  writeFile(worktreePath, 'docs/[draft].md', 'draft\n');
  writeFile(worktreePath, 'docs/plain.md', 'plain\n');
  runGit(worktreePath, ['add', '-A']);
  runGit(worktreePath, ['commit', '-m', 'slice feature']);
  writeFile(worktreePath, 'untracked.txt', 'untracked\n');

  assert.equal(isTrackedAtRef(repo, 'feat/slice-one', 'tracked.txt'), true);
  assert.equal(isTrackedAtRef(repo, 'main', 'tracked.txt'), false);
  assert.equal(isTrackedAtRef(repo, 'other', 'tracked.txt'), false);
  assert.equal(isTrackedAtRef(repo, 'feat/slice-one', 'untracked.txt'), false);
  assert.equal(isTrackedAtRef(repo, 'feat/slice-one', 'docs/[draft].md'), true);
  assert.equal(isTrackedAtRef(repo, 'feat/slice-one', 'docs/[other].md'), false);
  assert.equal(isTrackedAtRef(repo, 'feat/slice-one', 'docs/*.md'), false);

  assertSliceErrorCode(
    () => isTrackedAtRef(repo, '--all', 'tracked.txt'),
    'GIT_INVALID_ARGS',
  );
  assertSliceErrorCode(
    () => isTrackedAtRef(repo, 'bad ref', 'tracked.txt'),
    'GIT_INVALID_ARGS',
  );
  assertSliceErrorCode(
    () => isTrackedAtRef(repo, '', 'tracked.txt'),
    'GIT_INVALID_ARGS',
  );
  assertSliceErrorCode(
    () => isTrackedAtRef(repo, 'refs/heads/missing', 'tracked.txt'),
    'GIT_COMMAND_FAILED',
  );
  assertSliceErrorCode(
    () => isTrackedAtRef(repo, 'feat/slice-one', '../escape.txt'),
    'GIT_PATH_ESCAPE',
  );
});
