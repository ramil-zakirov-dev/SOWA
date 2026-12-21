import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizePlanPath,
  normalizeRepositoryFilePath,
} from '../../scripts/compaction/plan-path.mjs';

const makeTempRoot = (t, prefix = 'sowa-plan-path-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const writeFile = (filePath, content = '') => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
};

const createRepo = (t) => {
  const root = makeTempRoot(t);
  writeFile(path.join(root, 'docs', 'superpowers', 'plans', 'foo.md'), '# Plan\n');
  writeFile(path.join(root, 'docs', 'plans with spaces', 'plan one.md'), '# Plan\n');
  return root;
};

test('normalizePlanPath accepts a repository-relative POSIX plan path', (t) => {
  const root = createRepo(t);
  assert.equal(
    normalizePlanPath(root, 'docs/superpowers/plans/foo.md'),
    'docs/superpowers/plans/foo.md',
  );
});

test('normalizePlanPath normalizes backslashes and leading ./', (t) => {
  const root = createRepo(t);
  assert.equal(
    normalizePlanPath(root, 'docs\\superpowers\\plans\\foo.md'),
    'docs/superpowers/plans/foo.md',
  );
  assert.equal(
    normalizePlanPath(root, './docs/superpowers/plans/foo.md'),
    'docs/superpowers/plans/foo.md',
  );
  assert.equal(
    normalizePlanPath(root, '.\\docs\\superpowers\\plans\\foo.md'),
    'docs/superpowers/plans/foo.md',
  );
  assert.equal(
    normalizePlanPath(root, '././docs//superpowers/plans/./foo.md'),
    'docs/superpowers/plans/foo.md',
  );
});

test('normalizePlanPath accepts paths containing spaces', (t) => {
  const root = createRepo(t);
  assert.equal(
    normalizePlanPath(root, 'docs/plans with spaces/plan one.md'),
    'docs/plans with spaces/plan one.md',
  );
});

test('normalizePlanPath rejects invalid and absolute paths', (t) => {
  const root = createRepo(t);
  const cases = [
    ['', /non-empty/i],
    ['   ', /non-empty/i],
    ['docs/\0foo.md', /NUL/i],
    ['/docs/superpowers/plans/foo.md', /relative|absolute/i],
    ['C:\\docs\\superpowers\\plans\\foo.md', /relative|absolute/i],
    ['C:/docs/superpowers/plans/foo.md', /relative|absolute/i],
    ['C:docs/superpowers/plans/foo.md', /relative|absolute/i],
    ['\\\\server\\share\\plan.md', /relative|absolute/i],
    ['//server/share/plan.md', /relative|absolute/i],
    ['../outside.md', /\.\./],
    ['docs/../docs/superpowers/plans/foo.md', /\.\./],
    ['docs/superpowers/plans/../../foo.md', /\.\./],
    ['.', /file|path/i],
    ['./', /file|path/i],
  ];

  for (const [input, pattern] of cases) {
    assert.throws(
      () => normalizePlanPath(root, input),
      (err) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, pattern);
        return true;
      },
      `expected rejection for ${JSON.stringify(input)}`,
    );
  }
});

test('normalizePlanPath rejects missing files and directories', (t) => {
  const root = createRepo(t);
  assert.throws(
    () => normalizePlanPath(root, 'docs/superpowers/plans/missing.md'),
    /exist|not found/i,
  );
  assert.throws(
    () => normalizePlanPath(root, 'docs/superpowers/plans'),
    /regular file|directory/i,
  );
  assert.throws(
    () => normalizePlanPath(root, 'docs/'),
    /regular file|directory/i,
  );
});

test('normalizePlanPath rejects symlink files escaping the repository root', (t) => {
  const root = createRepo(t);
  const outside = makeTempRoot(t, 'sowa-plan-path-outside-');
  const outsideFile = path.join(outside, 'secret.md');
  writeFile(outsideFile, 'secret');
  const linkPath = path.join(root, 'docs', 'escape.md');

  try {
    fs.symlinkSync(outsideFile, linkPath, 'file');
  } catch (err) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'EINVAL', 'UNKNOWN'].includes(err.code)) {
      t.skip(`file symlinks unavailable: ${err.code}`);
      return;
    }
    throw err;
  }

  assert.throws(
    () => normalizePlanPath(root, 'docs/escape.md'),
    /outside|contain|escape/i,
  );
});

test('normalizePlanPath rejects invalid repository roots', (t) => {
  const root = createRepo(t);
  assert.throws(
    () => normalizePlanPath('relative/root', 'docs/superpowers/plans/foo.md'),
    /absolute/i,
  );
  assert.throws(
    () => normalizePlanPath(path.join(root, 'missing'), 'docs/superpowers/plans/foo.md'),
    /exist|director/i,
  );
});

test('normalizeRepositoryFilePath applies repository-relative rules with a custom label', (t) => {
  const root = createRepo(t);
  writeFile(
    path.join(root, 'docs', 'superpowers', 'stages', 'demo-framing.md'),
    '# Stage Framing: demo\n',
  );
  const label = 'Stage framing path';
  const framingPath = 'docs/superpowers/stages/demo-framing.md';

  assert.equal(normalizeRepositoryFilePath(root, framingPath, label), framingPath);

  assert.throws(
    () => normalizeRepositoryFilePath(root, 'docs/superpowers/stages/missing.md', label),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Stage framing path/);
      assert.match(err.message, /exist|not found/i);
      return true;
    },
  );
  assert.throws(
    () => normalizeRepositoryFilePath(root, 'docs/superpowers/stages', label),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Stage framing path/);
      assert.match(err.message, /regular file|directory/i);
      return true;
    },
  );
  assert.throws(
    () => normalizeRepositoryFilePath(root, '../outside.md', label),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Stage framing path/);
      assert.match(err.message, /\.\./);
      return true;
    },
  );
  assert.throws(
    () => normalizeRepositoryFilePath(root, path.join(root, framingPath), label),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /Stage framing path/);
      assert.match(err.message, /absolute|relative/i);
      return true;
    },
  );
});
