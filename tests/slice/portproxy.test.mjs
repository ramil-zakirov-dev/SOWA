import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { portproxyPaths, readJson, writeJsonAtomic } from '../../scripts/slice/state.mjs';
import {
  HELPER_VERSION,
  clearPortproxyRules,
  helperInstallHint,
  isHelperInstalled,
  ownerKeyFor,
  portproxyTaskName,
  syncPortproxy,
  validatePortproxyRules,
} from '../../scripts/slice/portproxy.mjs';

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makeStateHome = (t) => makeTempDir(t, 'sowa-portproxy-state-');
const makeMainRoot = (t) => makeTempDir(t, 'sowa-portproxy-repo-');

const makeProgramData = (t, version = HELPER_VERSION) => {
  const dir = makeTempDir(t, 'sowa-portproxy-pd-');
  if (version !== null) {
    const file = path.join(dir, 'SOWA', 'portproxy', 'version.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ version })}\n`, 'utf8');
  }
  return dir;
};

const validRule = (overrides = {}) => ({
  listenAddress: '127.0.0.2',
  listenPort: 5432,
  connectAddress: '127.0.0.1',
  connectPort: 15432,
  ...overrides,
});

const assertSliceError = (fn, code, pattern) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('validatePortproxyRules accepts valid loopback rules and rejects invalid shapes', () => {
  assert.equal(validatePortproxyRules([]), undefined);
  assert.equal(
    validatePortproxyRules([
      validRule(),
      validRule({ listenAddress: '127.0.0.255', listenPort: 1, connectPort: 65535 }),
      validRule({ listenAddress: '127.0.0.3', listenPort: 5432, connectPort: 25432 }),
      validRule({ listenAddress: '127.0.0.2', listenPort: 6000, connectPort: 16000 }),
    ]),
    undefined,
  );

  const invalid = [
    { listenAddress: '127.0.0.2', listenPort: 5432, connectAddress: '127.0.0.1', connectPort: 5432 },
    [validRule({ listenAddress: '127.0.0.1' })],
    [validRule({ listenAddress: '127.0.0.256' })],
    [validRule({ listenAddress: '127.0.0.02' })],
    [validRule({ listenAddress: '127.0.1.2' })],
    [validRule({ listenAddress: 'localhost' })],
    [validRule({ connectAddress: '127.0.0.2' })],
    [validRule({ listenPort: '5432' })],
    [validRule({ listenPort: 0 })],
    [validRule({ listenPort: 65536 })],
    [validRule({ listenPort: 54.5 })],
    [validRule({ connectPort: 0 })],
    [validRule({ connectPort: 65536 })],
    [validRule(), validRule({ connectPort: 9999 })],
    [validRule({ extra: true })],
    [{ listenAddress: '127.0.0.2', listenPort: 5432, connectAddress: '127.0.0.1' }],
  ];

  for (const rules of invalid) {
    assertSliceError(() => validatePortproxyRules(rules), 'PORTROXY_INVALID_RULES');
  }
});

test('ownerKeyFor returns deterministic 16-hex keys for canonical project paths', () => {
  const root = path.join(os.tmpdir(), 'Sowa-Owner-Key-Repo');
  const key = ownerKeyFor(root);

  assert.match(key, /^[0-9a-f]{16}$/);
  assert.equal(ownerKeyFor(root), key);
  assert.equal(ownerKeyFor(`${root}${path.sep}`), key);
  assert.equal(ownerKeyFor(root.toUpperCase()), key);
  assert.notEqual(ownerKeyFor(root), ownerKeyFor(`${root}-other`));
  assertSliceError(() => ownerKeyFor(''), 'INVALID_REPO_ROOT', /non-empty/);
});

test('syncPortproxy holds owner lock before desired write through task and result verification', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  const rules = [validRule(), validRule({ listenAddress: '127.0.0.3', listenPort: 8080, connectPort: 18080 })];
  let lockPresentDuringTask = false;
  let desiredDuringTask = null;
  let lockPresentDuringWrite = false;
  let sleepCalls = 0;

  const result = await syncPortproxy({
    mainRoot,
    rules,
    stateHome,
    env,
    deps: {
      queryTask: () => true,
      now: () => 1000,
      timeoutMs: 50,
      sleep: () => {
        sleepCalls += 1;
      },
      runTask: (task) => {
        lockPresentDuringTask = fs.existsSync(paths.ownerLock);
        lockPresentDuringWrite = fs.existsSync(paths.ownerLock);
        desiredDuringTask = JSON.parse(fs.readFileSync(paths.ownerFile, 'utf8'));
        writeJsonAtomic(paths.resultFile, {
          ownerKey,
          requestId: task.requestId,
          ok: true,
          appliedRules: rules,
        });
      },
    },
  });

  assert.equal(lockPresentDuringWrite, true);
  assert.equal(lockPresentDuringTask, true);
  assert.equal(fs.existsSync(paths.ownerLock), false);
  assert.equal(sleepCalls, 0);
  assert.deepEqual(desiredDuringTask, { ownerKey, requestId: 1, rules });
  assert.deepEqual(result, { ownerKey, requestId: 1, ok: true, appliedRules: rules });
  assert.deepEqual(readJson(paths.ownerFile), { ownerKey, requestId: 1, rules });
  assert.deepEqual(fs.readdirSync(path.dirname(paths.ownerFile)), [`${ownerKey}.json`]);
});

test('syncPortproxy increments requestId and ignores stale result request ids', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  const oldRule = validRule({ listenAddress: '127.0.0.9', listenPort: 4000, connectPort: 14000 });
  const rules = [validRule()];
  writeJsonAtomic(paths.ownerFile, { ownerKey, requestId: 4, rules: [oldRule] });
  writeJsonAtomic(paths.resultFile, { ownerKey, requestId: 4, ok: true, appliedRules: [oldRule] });

  let now = 1000;
  let sleeps = 0;
  const result = await syncPortproxy({
    mainRoot,
    rules,
    stateHome,
    env,
    deps: {
      queryTask: () => true,
      now: () => now,
      timeoutMs: 100,
      sleep: (ms) => {
        sleeps += 1;
        now += ms;
        if (sleeps === 1) {
          writeJsonAtomic(paths.resultFile, {
            ownerKey,
            requestId: 5,
            ok: true,
            appliedRules: rules,
          });
        }
      },
      runTask: (task) => {
        assert.equal(task.requestId, 5);
      },
    },
  });

  assert.equal(sleeps, 1);
  assert.deepEqual(result, { ownerKey, requestId: 5, ok: true, appliedRules: rules });
  assert.deepEqual(readJson(paths.ownerFile), { ownerKey, requestId: 5, rules });
  assert.equal(fs.existsSync(paths.ownerLock), false);
});

test('syncPortproxy fails closed on timeout and releases the owner lock', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  const rules = [validRule()];
  writeJsonAtomic(paths.resultFile, { ownerKey, requestId: 0, ok: true, appliedRules: [] });

  let now = 5000;
  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env,
        deps: {
          queryTask: () => true,
          now: () => now,
          timeoutMs: 50,
          sleep: (ms) => {
            now += ms;
          },
          runTask: () => {},
          lockOptions: { attempts: 2, delayMs: 1 },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_TIMEOUT');
      assert.match(err.message, /SOWA-PortProxy-Sync/);
      assert.ok(err.message.includes(ownerKey));
      return true;
    },
  );

  assert.equal(fs.existsSync(paths.ownerLock), false);
  assert.deepEqual(readJson(paths.ownerFile), { ownerKey, requestId: 1, rules });
});

test('syncPortproxy fails closed with install hint when helper is missing or outdated', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const rules = [validRule()];
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  let runTaskCalls = 0;
  const deps = {
    queryTask: () => true,
    runTask: () => {
      runTaskCalls += 1;
    },
  };

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env: { ProgramData: makeProgramData(t, null) },
        deps,
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_HELPER_MISSING');
      assert.match(err.message, /portproxy install/);
      return true;
    },
  );
  assert.equal(fs.existsSync(paths.ownerFile), false);

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env: { ProgramData: makeProgramData(t, '0.9.0') },
        deps,
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_HELPER_VERSION_MISMATCH');
      assert.match(err.message, /portproxy install/);
      return true;
    },
  );

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env: { ProgramData: makeProgramData(t) },
        deps: { ...deps, queryTask: () => false },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_HELPER_MISSING');
      assert.match(err.message, /SOWA-PortProxy-Sync/);
      assert.match(err.message, /portproxy install/);
      return true;
    },
  );
  assert.equal(runTaskCalls, 0);
  assert.equal(fs.existsSync(paths.ownerFile), false);
});

test('syncPortproxy surfaces helper errors and applied rule mismatches', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  const rules = [validRule()];

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env,
        deps: {
          queryTask: () => true,
          now: () => 1000,
          timeoutMs: 50,
          sleep: () => {},
          runTask: (task) => {
            writeJsonAtomic(paths.resultFile, {
              ownerKey,
              requestId: task.requestId,
              ok: false,
              error: 'listen endpoint conflict with unowned rule',
            });
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_SYNC_FAILED');
      assert.match(err.message, /listen endpoint conflict with unowned rule/);
      return true;
    },
  );
  assert.equal(fs.existsSync(paths.ownerLock), false);

  const otherRule = validRule({ listenPort: 9999, connectPort: 19999 });
  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env,
        deps: {
          queryTask: () => true,
          now: () => 1000,
          timeoutMs: 50,
          sleep: () => {},
          runTask: (task) => {
            writeJsonAtomic(paths.resultFile, {
              ownerKey,
              requestId: task.requestId,
              ok: true,
              appliedRules: [otherRule],
            });
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_VERIFY_FAILED');
      assert.match(err.message, /do not match/);
      return true;
    },
  );
  assert.equal(fs.existsSync(paths.ownerLock), false);

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules,
        stateHome,
        env,
        deps: {
          queryTask: () => true,
          runTask: () => {
            throw new Error('task start failed');
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'PORTROXY_TASK_FAILED');
      assert.match(err.message, /task start failed/);
      return true;
    },
  );
  assert.equal(fs.existsSync(paths.ownerLock), false);
});

test('concurrent syncs for the same owner serialize on the owner lock', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);
  const firstRules = [validRule({ listenPort: 5432, connectPort: 15432 })];
  const secondRules = [validRule({ listenPort: 6000, connectPort: 16000 })];

  let firstEntered;
  const firstEnteredPromise = new Promise((resolve) => {
    firstEntered = resolve;
  });
  let releaseFirst;
  const releasePromise = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const calls = [];

  const deps = {
    queryTask: () => true,
    now: () => Date.now(),
    timeoutMs: 2000,
    lockOptions: { attempts: 200, delayMs: 5 },
    sleep: sleepMs,
    runTask: async (task) => {
      calls.push({
        requestId: task.requestId,
        lockExists: fs.existsSync(paths.ownerLock),
      });
      if (calls.length === 1) {
        firstEntered();
        await releasePromise;
      }
      const desired = readJson(paths.ownerFile);
      assert.equal(desired.requestId, task.requestId);
      writeJsonAtomic(paths.resultFile, {
        ownerKey,
        requestId: task.requestId,
        ok: true,
        appliedRules: desired.rules,
      });
    },
  };

  const first = syncPortproxy({ mainRoot, rules: firstRules, stateHome, env, deps });
  await firstEnteredPromise;
  const second = syncPortproxy({ mainRoot, rules: secondRules, stateHome, env, deps });
  await sleepMs(30);
  assert.equal(fs.existsSync(paths.ownerLock), true);
  assert.equal(calls.length, 1);
  releaseFirst();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.requestId), [1, 2]);
  assert.equal(calls[0].lockExists, true);
  assert.equal(calls[1].lockExists, true);
  assert.equal(firstResult.requestId, 1);
  assert.equal(secondResult.requestId, 2);
  assert.deepEqual(readJson(paths.ownerFile), {
    ownerKey,
    requestId: 2,
    rules: secondRules,
  });
  assert.equal(fs.existsSync(paths.ownerLock), false);
});

test('a concurrent sync fails bounded when the owner lock stays held', async (t) => {
  const stateHome = makeStateHome(t);
  const mainRoot = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerKey = ownerKeyFor(mainRoot);
  const paths = portproxyPaths(stateHome, ownerKey);

  let entered;
  const enteredPromise = new Promise((resolve) => {
    entered = resolve;
  });
  let release;
  const releasePromise = new Promise((resolve) => {
    release = resolve;
  });

  const holder = syncPortproxy({
    mainRoot,
    rules: [validRule()],
    stateHome,
    env,
    deps: {
      queryTask: () => true,
      now: () => 1000,
      timeoutMs: 1000,
      sleep: () => {},
      lockOptions: { attempts: 10, delayMs: 5 },
      runTask: async (task) => {
        entered();
        await releasePromise;
        writeJsonAtomic(paths.resultFile, {
          ownerKey,
          requestId: task.requestId,
          ok: true,
          appliedRules: [validRule()],
        });
      },
    },
  });
  await enteredPromise;

  await assert.rejects(
    () =>
      syncPortproxy({
        mainRoot,
        rules: [validRule({ listenPort: 7000, connectPort: 17000 })],
        stateHome,
        env,
        deps: {
          queryTask: () => true,
          now: () => 1000,
          timeoutMs: 1000,
          sleep: () => {},
          runTask: () => {
            throw new Error('second sync must not trigger the task');
          },
          lockOptions: { attempts: 2, delayMs: 5 },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError);
      assert.equal(err.code, 'LOCK_TIMEOUT');
      return true;
    },
  );
  assert.deepEqual(readJson(paths.ownerFile), {
    ownerKey,
    requestId: 1,
    rules: [validRule()],
  });
  release();
  const result = await holder;
  assert.equal(result.requestId, 1);
  assert.equal(fs.existsSync(paths.ownerLock), false);
});

test('two owners keep separate desired files and clearing one preserves the other', async (t) => {
  const stateHome = makeStateHome(t);
  const rootA = makeMainRoot(t);
  const rootB = makeMainRoot(t);
  const env = { ProgramData: makeProgramData(t) };
  const ownerA = ownerKeyFor(rootA);
  const ownerB = ownerKeyFor(rootB);
  const pathsA = portproxyPaths(stateHome, ownerA);
  const pathsB = portproxyPaths(stateHome, ownerB);
  const ruleA = validRule({ listenPort: 5432, connectPort: 15432 });
  const ruleB = validRule({ listenAddress: '127.0.0.7', listenPort: 6379, connectPort: 16379 });

  assert.notEqual(ownerA, ownerB);
  assert.notEqual(pathsA.ownerFile, pathsB.ownerFile);
  assert.notEqual(pathsA.resultFile, pathsB.resultFile);

  const depsFor = (expectedOwner) => ({
    queryTask: () => true,
    now: () => 1000,
    timeoutMs: 100,
    sleep: () => {},
    runTask: (task) => {
      const paths = portproxyPaths(stateHome, expectedOwner);
      const desired = readJson(paths.ownerFile);
      assert.equal(desired.ownerKey, expectedOwner);
      assert.equal(desired.requestId, task.requestId);
      writeJsonAtomic(paths.resultFile, {
        ownerKey: expectedOwner,
        requestId: task.requestId,
        ok: true,
        appliedRules: desired.rules,
      });
    },
  });

  const syncA = await syncPortproxy({
    mainRoot: rootA,
    rules: [ruleA],
    stateHome,
    env,
    deps: depsFor(ownerA),
  });
  const syncB = await syncPortproxy({
    mainRoot: rootB,
    rules: [ruleB],
    stateHome,
    env,
    deps: depsFor(ownerB),
  });

  assert.equal(syncA.requestId, 1);
  assert.equal(syncB.requestId, 1);
  assert.deepEqual(readJson(pathsA.ownerFile), { ownerKey: ownerA, requestId: 1, rules: [ruleA] });
  assert.deepEqual(readJson(pathsB.ownerFile), { ownerKey: ownerB, requestId: 1, rules: [ruleB] });

  const cleared = await clearPortproxyRules({
    mainRoot: rootA,
    stateHome,
    env,
    deps: depsFor(ownerA),
  });

  assert.deepEqual(cleared, { ownerKey: ownerA, requestId: 2, ok: true, appliedRules: [] });
  assert.deepEqual(readJson(pathsA.ownerFile), { ownerKey: ownerA, requestId: 2, rules: [] });
  assert.deepEqual(readJson(pathsB.ownerFile), { ownerKey: ownerB, requestId: 1, rules: [ruleB] });
  assert.equal(readJson(pathsA.resultFile).requestId, 2);
  assert.equal(readJson(pathsB.resultFile).requestId, 1);
});

test('isHelperInstalled checks protected version marker and scheduled task', (t) => {
  const stateHome = makeStateHome(t);
  const matchingProgramData = makeProgramData(t, HELPER_VERSION);
  let queryCalls = 0;

  const ok = isHelperInstalled({
    stateHome,
    env: { ProgramData: matchingProgramData },
    deps: {
      queryTask: (info) => {
        queryCalls += 1;
        assert.equal(info.taskName, portproxyTaskName);
        return true;
      },
    },
  });
  assert.deepEqual(ok, { installed: true, versionMatches: true });
  assert.equal(queryCalls, 1);

  const wrongVersion = isHelperInstalled({
    stateHome,
    env: { ProgramData: makeProgramData(t, '0.0.1') },
    deps: { queryTask: () => true },
  });
  assert.equal(wrongVersion.installed, true);
  assert.equal(wrongVersion.versionMatches, false);
  assert.match(wrongVersion.reason, /portproxy install/);

  const missing = isHelperInstalled({
    stateHome,
    env: { ProgramData: makeProgramData(t, null) },
    deps: { queryTask: () => false },
  });
  assert.equal(missing.installed, false);
  assert.equal(missing.versionMatches, false);
  assert.match(missing.reason, /portproxy install/);

  const taskMissing = isHelperInstalled({
    stateHome,
    env: { ProgramData: matchingProgramData },
    deps: { queryTask: () => false },
  });
  assert.equal(taskMissing.installed, false);
  assert.equal(taskMissing.versionMatches, true);
  assert.match(taskMissing.reason, /SOWA-PortProxy-Sync/);
  assert.match(taskMissing.reason, /portproxy install/);

  assert.match(helperInstallHint(), /portproxy install/);
  assert.equal(portproxyTaskName, 'SOWA-PortProxy-Sync');
});

test('isHelperInstalled queries the scheduled task through injected spawn', (t) => {
  const stateHome = makeStateHome(t);
  const env = { ProgramData: makeProgramData(t) };
  const calls = [];

  const installed = isHelperInstalled({
    stateHome,
    env,
    deps: {
      spawn: (command, args) => {
        calls.push([command, args]);
        return { status: 0, stdout: '', stderr: '' };
      },
    },
  });
  assert.deepEqual(installed, { installed: true, versionMatches: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'schtasks.exe');
  assert.deepEqual(calls[0][1], ['/Query', '/TN', portproxyTaskName]);

  const missingTask = isHelperInstalled({
    stateHome,
    env,
    deps: {
      spawn: () => ({ status: 1, stdout: '', stderr: 'not found' }),
    },
  });
  assert.equal(missingTask.installed, false);
  assert.match(missingTask.reason, /SOWA-PortProxy-Sync/);
});
