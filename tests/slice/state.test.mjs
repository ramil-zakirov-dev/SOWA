import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import {
  acquireLock,
  allocationFilePath,
  defaultStateHome,
  deleteSandbox,
  deleteSlice,
  listSandboxes,
  listSlices,
  ownerLockPath,
  portproxyPaths,
  readAllocations,
  readJson,
  readSandbox,
  readSlice,
  resolveStatePaths,
  updateSlice,
  withGlobalAllocationLock,
  withLock,
  writeAllocations,
  writeJsonAtomic,
  writeSandbox,
  writeSlice,
} from '../../scripts/slice/state.mjs';

const makeTempRoot = (t, prefix = 'sowa-state-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makePaths = (t) => {
  const root = makeTempRoot(t);
  const commonDir = path.join(root, '.git');
  return resolveStatePaths(root, { commonDir });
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('writeJsonAtomic creates parent dirs, writes JSON, and leaves no temp files', (t) => {
  const root = makeTempRoot(t);
  const file = path.join(root, 'nested', 'dir', 'record.json');

  writeJsonAtomic(file, { alpha: 1, nested: { ok: true } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    alpha: 1,
    nested: { ok: true },
  });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['record.json']);

  writeJsonAtomic(file, { beta: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { beta: 2 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['record.json']);
});

test('readJson returns fallback for missing and corrupt files', (t) => {
  const root = makeTempRoot(t);
  const file = path.join(root, 'value.json');

  assert.equal(readJson(file), null);
  assert.deepEqual(readJson(file, { fallback: true }), { fallback: true });

  fs.writeFileSync(file, '{"value":', 'utf8');
  assert.equal(readJson(file), null);
  assert.deepEqual(readJson(file, []), []);

  fs.writeFileSync(file, '\uFEFF{"value":42}', 'utf8');
  assert.deepEqual(readJson(file, null), { value: 42 });
});

test('resolveStatePaths returns the state layout and validates slice ids', (t) => {
  const root = makeTempRoot(t);
  const paths = resolveStatePaths(root, { commonDir: '.git' });
  const sowaDir = path.join(root, '.git', 'sowa');

  assert.equal(paths.sowaDir, sowaDir);
  assert.equal(paths.slicesDir, path.join(sowaDir, 'slices'));
  assert.equal(paths.sandboxesDir, path.join(sowaDir, 'sandboxes'));
  assert.equal(paths.locksDir, path.join(sowaDir, 'locks'));
  assert.equal(paths.logsDir, path.join(sowaDir, 'logs'));
  assert.equal(paths.sliceFile('slice-one'), path.join(sowaDir, 'slices', 'slice-one.json'));
  assert.equal(
    paths.sandboxFile('slice-one'),
    path.join(sowaDir, 'sandboxes', 'slice-one.json'),
  );
  assert.equal(
    paths.docsBackupDir('slice-one'),
    path.join(sowaDir, 'slices', 'slice-one', 'docs'),
  );
  assert.ok(paths.sliceLockPath('slice-one').startsWith(paths.locksDir));
  assert.ok(paths.sliceLockPath('slice-one').includes('slice-one'));
  assert.equal(paths.globalLockPath, path.join(sowaDir, 'locks', 'global.lock'));
  assert.notEqual(paths.sliceLockPath('slice-one'), paths.sliceLockPath('slice-two'));

  const absolute = resolveStatePaths(root, { commonDir: path.join(root, '.git') });
  assert.equal(absolute.sowaDir, sowaDir);

  for (const bad of ['', '../escape', 'a/b', 'a\\b', 'UPPER', '-bad', 'bad!', 'a'.repeat(49)]) {
    assertSliceError(() => paths.sliceFile(bad));
    assertSliceError(() => paths.sandboxFile(bad));
    assertSliceError(() => paths.docsBackupDir(bad));
    assertSliceError(() => paths.sliceLockPath(bad));
  }
  assertSliceError(() => resolveStatePaths(root, {}));
});

test('slice record read/write/delete/list ignores corrupt and non-record files', (t) => {
  const paths = makePaths(t);

  assert.deepEqual(listSlices(paths), []);
  assert.equal(readSlice(paths, 'missing'), null);

  writeSlice(paths, 'beta', { sliceId: 'beta', phase: 'active' });
  writeSlice(paths, 'alpha', { sliceId: 'alpha', phase: 'starting' });
  assert.deepEqual(readSlice(paths, 'beta'), { sliceId: 'beta', phase: 'active' });
  assert.deepEqual(
    listSlices(paths).map((record) => record.sliceId),
    ['alpha', 'beta'],
  );

  fs.writeFileSync(path.join(paths.slicesDir, 'broken.json'), '{"sliceId":', 'utf8');
  fs.writeFileSync(path.join(paths.slicesDir, 'array.json'), '[]', 'utf8');
  fs.writeFileSync(path.join(paths.slicesDir, 'notes.txt'), 'not json', 'utf8');
  assert.equal(readSlice(paths, 'broken'), null);
  assert.deepEqual(readSlice(paths, 'broken', { fallback: true }), { fallback: true });
  assert.deepEqual(
    listSlices(paths).map((record) => record.sliceId),
    ['alpha', 'beta'],
  );

  deleteSlice(paths, 'beta');
  assert.equal(readSlice(paths, 'beta'), null);
  deleteSlice(paths, 'beta');
  assert.deepEqual(
    listSlices(paths).map((record) => record.sliceId),
    ['alpha'],
  );
});

test('sandbox record read/write/delete/list ignores corrupt files', (t) => {
  const paths = makePaths(t);

  assert.deepEqual(listSandboxes(paths), []);
  assert.equal(readSandbox(paths, 'missing'), null);

  writeSandbox(paths, 'one', { sliceId: 'one', ip: '127.0.0.2' });
  writeSandbox(paths, 'two', { sliceId: 'two', ip: '127.0.0.3' });
  assert.deepEqual(readSandbox(paths, 'one'), { sliceId: 'one', ip: '127.0.0.2' });
  assert.deepEqual(
    listSandboxes(paths).map((record) => record.sliceId),
    ['one', 'two'],
  );

  fs.writeFileSync(path.join(paths.sandboxesDir, 'corrupt.json'), 'not-json', 'utf8');
  assert.equal(readSandbox(paths, 'corrupt'), null);
  assert.deepEqual(
    listSandboxes(paths).map((record) => record.sliceId),
    ['one', 'two'],
  );

  deleteSandbox(paths, 'one');
  assert.equal(readSandbox(paths, 'one'), null);
  deleteSandbox(paths, 'one');
  assert.deepEqual(
    listSandboxes(paths).map((record) => record.sliceId),
    ['two'],
  );
});

test('acquireLock creates metadata, rejects contention with lock path, and releases idempotently', (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'test.lock');

  const release = acquireLock(lockPath);
  assert.equal(fs.existsSync(lockPath), true);
  const metadata = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(metadata.pid, process.pid);
  assert.ok(metadata.createdAt);

  assert.throws(
    () => acquireLock(lockPath, { attempts: 3, delayMs: 5 }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.ok(err.message.includes(lockPath));
      assert.equal(err.code, 'LOCK_TIMEOUT');
      assert.equal(
        err.message,
        `Failed to acquire lock "${lockPath}" after 3 attempt(s); another operation holds it`,
      );
      assert.equal(err.details.attempts, 3);
      assert.equal(err.details.delayMs, 5);
      assert.equal(err.details.lockPath, lockPath);
      return true;
    },
  );

  release();
  release();
  assert.equal(fs.existsSync(lockPath), false);

  const releaseAgain = acquireLock(lockPath, { attempts: 1, delayMs: 0 });
  releaseAgain();
  assert.equal(fs.existsSync(lockPath), false);
});

test('acquireLock reclaims a stale lock left by a dead process', (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'stale.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 2147483647, createdAt: '2026-12-22T00:00:00.000Z' }),
    'utf8',
  );

  const release = acquireLock(lockPath, { attempts: 1, delayMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  release();
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('withLock async path reclaims a stale lock left by a dead process', async (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'stale-async.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 2147483647, createdAt: '2026-12-22T00:00:00.000Z' }),
    'utf8',
  );

  const result = await withLock(
    lockPath,
    async () => {
      assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
      return 'ok';
    },
    { attempts: 1, delayMs: 0 },
  );
  assert.equal(result, 'ok');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

test('acquireLock reclaims aged invalid lock metadata but not fresh invalid metadata', (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'invalid.lock');
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, '', 'utf8');

  assert.throws(
    () => acquireLock(lockPath, { attempts: 1, delayMs: 0 }),
    (err) => err instanceof SliceError && err.code === 'LOCK_TIMEOUT',
  );
  assert.equal(fs.existsSync(lockPath), true);

  fs.writeFileSync(lockPath, '{broken', 'utf8');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, old, old);

  const release = acquireLock(lockPath, { attempts: 1, delayMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  release();
  assert.equal(fs.existsSync(lockPath), false);
});

test('reclaim directories block fresh reclaim and are cleared when aged', (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'claim.lock');
  const claimDir = `${lockPath}.reclaim`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 2147483647, createdAt: '2026-12-22T00:00:00.000Z' }),
    'utf8',
  );
  fs.mkdirSync(claimDir);

  assert.throws(
    () => acquireLock(lockPath, { attempts: 1, delayMs: 0 }),
    (err) => err instanceof SliceError && err.code === 'LOCK_TIMEOUT',
  );
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, 2147483647);

  const old = new Date(Date.now() - 60000);
  fs.utimesSync(claimDir, old, old);

  const release = acquireLock(lockPath, { attempts: 1, delayMs: 0 });
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, process.pid);
  release();
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(claimDir), false);
});

test('withLock holds the lock during the call and releases on success or throw', async (t) => {
  const root = makeTempRoot(t);
  const lockPath = path.join(root, 'locks', 'with.lock');

  const value = withLock(lockPath, () => {
    assert.equal(fs.existsSync(lockPath), true);
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(fs.existsSync(lockPath), false);

  assert.throws(
    () =>
      withLock(lockPath, () => {
        assert.equal(fs.existsSync(lockPath), true);
        throw new Error('boom');
      }),
    /boom/,
  );
  assert.equal(fs.existsSync(lockPath), false);

  const asyncValue = await withLock(lockPath, async () => {
    assert.equal(fs.existsSync(lockPath), true);
    await delay(5);
    assert.equal(fs.existsSync(lockPath), true);
    return 42;
  });
  assert.equal(asyncValue, 42);
  assert.equal(fs.existsSync(lockPath), false);
});

test('updateSlice performs locked read-modify-write and fails on missing records', async (t) => {
  const root = makeTempRoot(t);
  const commonDir = path.join(root, '.git');
  const paths = resolveStatePaths(root, { commonDir });
  const id = 'slice-one';

  assertSliceError(() => updateSlice(root, commonDir, id, () => ({})), /slice-one/);
  assert.equal(fs.existsSync(paths.sliceFile(id)), false);

  writeSlice(paths, id, { sliceId: id, counter: 0, keep: 'yes' });

  const first = updateSlice(root, commonDir, id, (record) => {
    assert.equal(fs.existsSync(paths.sliceLockPath(id)), true);
    record.counter += 1;
    record.touched = true;
    return record;
  });
  assert.equal(first.counter, 1);
  assert.equal(first.keep, 'yes');

  const second = updateSlice(root, commonDir, id, (record) => {
    record.counter += 1;
  });
  assert.equal(second.counter, 2);
  assert.deepEqual(readSlice(paths, id), {
    sliceId: id,
    counter: 2,
    keep: 'yes',
    touched: true,
  });

  writeSlice(paths, id, { sliceId: id, counter: 0 });
  const results = await Promise.all([
    updateSlice(root, commonDir, id, async (record) => {
      await delay(20);
      record.counter += 1;
      return record;
    }),
    updateSlice(root, commonDir, id, async (record) => {
      await delay(5);
      record.counter += 1;
      return record;
    }),
  ]);
  assert.equal(results[0].counter, 1);
  assert.equal(results[1].counter, 2);
  assert.equal(readSlice(paths, id).counter, 2);
  assert.equal(fs.existsSync(paths.sliceLockPath(id)), false);

  assert.throws(
    () =>
      updateSlice(root, commonDir, id, (record) => {
        record.counter = 99;
        throw new Error('abort update');
      }),
    /abort update/,
  );
  assert.equal(readSlice(paths, id).counter, 2);
  assert.equal(fs.existsSync(paths.sliceLockPath(id)), false);
});

test('allocation registry reads, writes, and ignores corrupt JSON', (t) => {
  const stateHome = makeTempRoot(t, 'sowa-home-');
  const file = allocationFilePath(stateHome);

  assert.equal(file, path.join(stateHome, 'allocations.json'));
  assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });

  const value = {
    schemaVersion: 1,
    allocations: { 'proj:slice': { ip: '127.0.0.2', ports: { 5432: 55432 } } },
  };
  writeAllocations(stateHome, value);
  assert.deepEqual(readAllocations(stateHome), value);

  fs.writeFileSync(file, '{broken', 'utf8');
  assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });
});

test('withGlobalAllocationLock serializes concurrent operations and second observes first write', async (t) => {
  const stateHome = makeTempRoot(t, 'sowa-home-');
  const events = [];
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const first = withGlobalAllocationLock(stateHome, async () => {
    events.push('first-start');
    releaseFirst();
    await delay(30);
    const current = readAllocations(stateHome);
    writeAllocations(stateHome, {
      schemaVersion: 1,
      allocations: {
        ...current.allocations,
        first: { ip: '127.0.0.2' },
      },
    });
    events.push('first-end');
  });

  await firstStarted;
  const second = withGlobalAllocationLock(stateHome, async () => {
    const current = readAllocations(stateHome);
    assert.deepEqual(current.allocations.first, { ip: '127.0.0.2' });
    events.push('second');
    writeAllocations(stateHome, {
      schemaVersion: 1,
      allocations: {
        ...current.allocations,
        second: { ip: '127.0.0.3' },
      },
    });
  });

  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second']);
  assert.deepEqual(readAllocations(stateHome), {
    schemaVersion: 1,
    allocations: {
      first: { ip: '127.0.0.2' },
      second: { ip: '127.0.0.3' },
    },
  });
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('defaultStateHome honors SOWA_STATE_HOME and platform defaults', () => {
  assert.equal(
    defaultStateHome({ SOWA_STATE_HOME: '/custom/state/home' }),
    '/custom/state/home',
  );
  assert.equal(
    defaultStateHome({ SOWA_STATE_HOME: '   ', LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }),
    process.platform === 'win32'
      ? path.join('C:\\Users\\demo\\AppData\\Local', 'SOWA')
      : path.join(os.homedir(), '.local', 'state', 'SOWA'),
  );
  assert.equal(
    defaultStateHome({ LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }),
    process.platform === 'win32'
      ? path.join('C:\\Users\\demo\\AppData\\Local', 'SOWA')
      : path.join(os.homedir(), '.local', 'state', 'SOWA'),
  );
  assert.equal(
    defaultStateHome({}),
    path.join(os.homedir(), '.local', 'state', 'SOWA'),
  );
});

test('owner and portproxy paths live under stateHome and are distinct per owner', (t) => {
  const stateHome = makeTempRoot(t, 'sowa-home-');
  const ownerA = '0123456789abcdef';
  const ownerB = 'fedcba9876543210';

  const pathsA = portproxyPaths(stateHome, ownerA);
  const pathsB = portproxyPaths(stateHome, ownerB);

  for (const key of Object.keys(pathsA)) {
    assert.ok(
      pathsA[key] === path.join(stateHome, 'portproxy') ||
        pathsA[key].startsWith(`${path.join(stateHome, 'portproxy')}${path.sep}`),
      `${key} should be under stateHome/portproxy`,
    );
  }
  assert.match(path.basename(pathsA.ownerFile), new RegExp(`^${ownerA}\\.json$`));
  assert.match(path.basename(pathsA.resultFile), new RegExp(`^${ownerA}\\.json$`));
  assert.notEqual(pathsA.ownerFile, pathsA.resultFile);
  assert.notEqual(pathsA.ownerLock, pathsA.ownerFile);
  assert.equal(ownerLockPath(stateHome, ownerA), pathsA.ownerLock);
  assert.notEqual(ownerLockPath(stateHome, ownerA), ownerLockPath(stateHome, ownerB));
  assert.notEqual(pathsA.ownerFile, pathsB.ownerFile);
  assert.notEqual(pathsA.resultFile, pathsB.resultFile);

  for (const bad of ['', '../evil', 'a/b', 'a\\b', '..', '.hidden']) {
    assertSliceError(() => ownerLockPath(stateHome, bad));
    assertSliceError(() => portproxyPaths(stateHome, bad));
  }
});
