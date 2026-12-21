import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveEventDirectory,
  resolveRepositoryRoot,
  resolveSessionDirectory,
} from '../../scripts/compaction/root.mjs';

const makeTempRoot = (t, prefix = 'sowa-root-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makeDir = (root, ...segments) => {
  const dir = path.join(root, ...segments);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const writeFile = (filePath, content = '') => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
};

const writeConfig = (root, raw = '{}') => {
  writeFile(path.join(root, '.sowa', 'config.json'), raw);
};

const makeSessionCtx = (getImpl) => ({ session: { get: getImpl } });

test('resolveRepositoryRoot returns nearest .git directory ancestor', (t) => {
  const root = makeTempRoot(t);
  makeDir(root, '.git');
  const nested = makeDir(root, 'packages', 'app', 'src');
  assert.equal(resolveRepositoryRoot(nested), path.resolve(root));

  const innerRoot = makeDir(root, 'packages', 'inner');
  makeDir(innerRoot, '.git');
  const innerNested = makeDir(innerRoot, 'src');
  assert.equal(resolveRepositoryRoot(innerNested), path.resolve(innerRoot));
});

test('resolveRepositoryRoot accepts a .git file worktree root', (t) => {
  const root = makeTempRoot(t);
  writeFile(path.join(root, '.git'), 'gitdir: C:/repo/.git/worktrees/example\n');
  const nested = makeDir(root, 'docs', 'plans');
  assert.equal(resolveRepositoryRoot(nested), path.resolve(root));
});

test('resolveRepositoryRoot ignores nested .sowa config inside a git repository', (t) => {
  const gitRoot = makeTempRoot(t);
  makeDir(gitRoot, '.git');
  const nested = makeDir(gitRoot, 'packages', 'app');
  writeConfig(nested, JSON.stringify({ compaction: { mode: 'auto' } }));
  const deeper = makeDir(nested, 'src');
  assert.equal(resolveRepositoryRoot(deeper), path.resolve(gitRoot));

  writeConfig(gitRoot, JSON.stringify({ compaction: { mode: 'off' } }));
  assert.equal(resolveRepositoryRoot(deeper), path.resolve(gitRoot));
});

test('resolveRepositoryRoot falls back to nearest .sowa ancestor in non-git directories', (t) => {
  const outer = makeTempRoot(t);
  writeConfig(outer, '{}');
  const inner = makeDir(outer, 'workspace');
  writeConfig(inner, '{}');
  const nested = makeDir(inner, 'src', 'feature');
  assert.equal(resolveRepositoryRoot(nested), path.resolve(inner));

  const stray = makeDir(outer, 'stray');
  makeDir(stray, '.sowa');
  const strayNested = makeDir(stray, 'src');
  assert.equal(resolveRepositoryRoot(strayNested), path.resolve(outer));
});

test('resolveRepositoryRoot returns the start directory when no git or .sowa ancestor exists', (t) => {
  const root = makeTempRoot(t);
  const nested = makeDir(root, 'plain', 'directory');
  assert.equal(resolveRepositoryRoot(nested), path.resolve(nested));
});

test('resolveRepositoryRoot rejects relative, missing, or non-directory start paths', (t) => {
  const root = makeTempRoot(t);
  assert.throws(() => resolveRepositoryRoot('relative/dir'), /absolute/i);
  assert.throws(() => resolveRepositoryRoot(''), /non-empty|absolute/i);
  assert.throws(() => resolveRepositoryRoot(path.join(root, 'missing')), /exist|director/i);

  const file = path.join(root, 'file.txt');
  writeFile(file, 'x');
  assert.throws(() => resolveRepositoryRoot(file), /directory/i);
});

test('resolveSessionDirectory unwraps data and reads session.location.directory', async (t) => {
  const root = makeTempRoot(t);
  const calls = [];
  const ctx = makeSessionCtx(async (input) => {
    calls.push(input);
    return { data: { id: 'ses_123', location: { directory: root } } };
  });

  const resolved = await resolveSessionDirectory(ctx, 'ses_123');
  assert.equal(resolved, path.resolve(root));
  assert.deepEqual(calls, [{ sessionID: 'ses_123' }]);

  const directCtx = makeSessionCtx(async () => ({
    id: 'ses_direct',
    location: { directory: root },
  }));
  assert.equal(await resolveSessionDirectory(directCtx, 'ses_direct'), path.resolve(root));
});

test('resolveSessionDirectory requires matching session ids when present', async (t) => {
  const root = makeTempRoot(t);
  const mismatchCtx = makeSessionCtx(async () => ({
    data: { id: 'other', location: { directory: root } },
  }));
  await assert.rejects(() => resolveSessionDirectory(mismatchCtx, 'ses_expected'), /id|session/i);

  const noIdCtx = makeSessionCtx(async () => ({
    data: { location: { directory: root } },
  }));
  assert.equal(await resolveSessionDirectory(noIdCtx, 'ses_missing_id'), path.resolve(root));
});

test('resolveSessionDirectory rejects malformed locations and top-level directories', async (t) => {
  const root = makeTempRoot(t);
  const topLevelOnly = makeSessionCtx(async () => ({
    data: { id: 'ses_1', directory: root },
  }));
  await assert.rejects(() => resolveSessionDirectory(topLevelOnly, 'ses_1'), /location/i);

  const relativeLocation = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: { directory: 'relative/dir' } },
  }));
  await assert.rejects(() => resolveSessionDirectory(relativeLocation, 'ses_1'), /absolute/i);

  const missingDirectory = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: { directory: path.join(root, 'missing') } },
  }));
  await assert.rejects(() => resolveSessionDirectory(missingDirectory, 'ses_1'), /exist|director/i);

  const fileLocation = path.join(root, 'file.txt');
  writeFile(fileLocation, 'x');
  const fileCtx = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: { directory: fileLocation } },
  }));
  await assert.rejects(() => resolveSessionDirectory(fileCtx, 'ses_1'), /directory/i);

  const nullLocation = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: null },
  }));
  await assert.rejects(() => resolveSessionDirectory(nullLocation, 'ses_1'), /location/i);
});

test('resolveSessionDirectory rejects lookup failures and malformed responses', async (t) => {
  const root = makeTempRoot(t);
  const validLocation = { data: { id: 'ses_1', location: { directory: root } } };

  await assert.rejects(() => resolveSessionDirectory({}, 'ses_1'), /session/i);
  await assert.rejects(() => resolveSessionDirectory({ session: {} }, 'ses_1'), /session/i);
  await assert.rejects(
    () => resolveSessionDirectory(makeSessionCtx(async () => validLocation), ''),
    /sessionID/i,
  );

  const throwingCtx = makeSessionCtx(async () => {
    throw new Error('lookup exploded');
  });
  await assert.rejects(() => resolveSessionDirectory(throwingCtx, 'ses_1'), /lookup exploded|failed/i);

  const errorFieldCtx = makeSessionCtx(async () => ({ error: { message: 'session missing' } }));
  await assert.rejects(() => resolveSessionDirectory(errorFieldCtx, 'ses_1'), /session missing/i);

  const nullCtx = makeSessionCtx(async () => null);
  await assert.rejects(() => resolveSessionDirectory(nullCtx, 'ses_1'), /usable|session/i);

  const nullDataCtx = makeSessionCtx(async () => ({ data: null }));
  await assert.rejects(() => resolveSessionDirectory(nullDataCtx, 'ses_1'), /usable|session/i);

  const responseEnvelopeFailureCtx = makeSessionCtx(async () => ({
    response: { ok: false, error: 'not ok' },
  }));
  await assert.rejects(
    () => resolveSessionDirectory(responseEnvelopeFailureCtx, 'ses_1'),
    /failed|not ok/i,
  );

  const notOkCtx = makeSessionCtx(async () => ({ ok: false, error: 'denied' }));
  await assert.rejects(() => resolveSessionDirectory(notOkCtx, 'ses_1'), /failed|denied/i);

  const okFalseWithDataCtx = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: { directory: root } },
    ok: false,
  }));
  await assert.rejects(() => resolveSessionDirectory(okFalseWithDataCtx, 'ses_1'), /failed/i);

  const okWrappedCtx = makeSessionCtx(async () => ({
    data: { id: 'ses_1', location: { directory: root } },
    ok: true,
  }));
  assert.equal(await resolveSessionDirectory(okWrappedCtx, 'ses_1'), path.resolve(root));
});

test('resolveEventDirectory reads event.location.directory', (t) => {
  const root = makeTempRoot(t);
  const nested = makeDir(root, 'src');
  assert.equal(resolveEventDirectory({ location: { directory: nested } }), path.resolve(nested));
});

test('resolveEventDirectory rejects missing or malformed locations', (t) => {
  const root = makeTempRoot(t);
  const invalid = [
    null,
    {},
    { directory: root },
    { location: null },
    { location: {} },
    { location: { directory: '' } },
    { location: { directory: 'relative/dir' } },
    { location: { directory: path.join(root, 'missing') } },
  ];

  for (const event of invalid) {
    assert.throws(() => resolveEventDirectory(event), Error);
  }

  assert.throws(
    () => resolveEventDirectory({ location: { directory: 'relative/dir' } }),
    /absolute/i,
  );
  assert.throws(
    () => resolveEventDirectory({ location: { directory: path.join(root, 'missing') } }),
    /exist|director/i,
  );
});
