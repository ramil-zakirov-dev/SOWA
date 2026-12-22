import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { composeProjectName } from '../../scripts/slice/config.mjs';
import {
  allocateSandbox,
  buildComposeCommand,
  buildManagedComposeEnv,
  createDefaultProbePort,
  probeSandboxStack,
  probeWindowsPortFree,
  probeWslPortFree,
  releaseSandboxAllocation,
  startSandbox,
  stopSandbox,
  waitForHealth,
  wslPath,
} from '../../scripts/slice/sandbox.mjs';
import { readAllocations, writeAllocations } from '../../scripts/slice/state.mjs';

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const makeStateHome = (t) => makeTempDir(t, 'sowa-sandbox-home-');
const makeMainRoot = (t) => makeTempDir(t, 'sowa-sandbox-repo-');

const makeConfig = (overrides = {}) => ({
  worktree: { enabled: true, copy: [] },
  sandbox: {
    enabled: true,
    runtime: 'wsl-podman',
    wslDistro: null,
    composeFile: 'docker-compose.yml',
    healthService: null,
    healthTimeout: 60,
    env: {},
    teardown: { onVerifiedClosed: 'volumes', onFailed: 'containers' },
    ...overrides,
  },
});

const fixedNow = () => Date.parse('2026-12-20T10:00:00.000Z');

const freeDeps = (overrides = {}) => ({
  probeIp: () => true,
  probePort: () => true,
  now: fixedNow,
  ...overrides,
});

const makeRecord = (overrides = {}) => ({
  schemaVersion: 1,
  sliceId: 'slice-one',
  branch: 'feat/slice-one',
  projectName: 'sowa-slice-one-abcd1234',
  ip: '127.0.0.7',
  portMap: { 5432: 55432 },
  composeFile: 'docker-compose.yml',
  stackStatus: 'starting',
  startedAt: '2026-12-20T10:00:00.000Z',
  ...overrides,
});

const DEFAULT_WORKTREE_COMPOSE = [
  'services:',
  '  app:',
  `    image: postgres@sha256:${'a'.repeat(64)}`,
];

const makeWorktree = (t, composeLines = DEFAULT_WORKTREE_COMPOSE) => {
  const worktreePath = makeTempDir(t, 'sowa-sandbox-wt-');
  const composeFile = 'docker-compose.yml';
  if (composeLines !== null) {
    const text = Array.isArray(composeLines) ? composeLines.join('\n') : composeLines;
    fs.writeFileSync(path.join(worktreePath, composeFile), `${text}\n`, 'utf8');
  }
  return { worktreePath, composeFile };
};

const assertSliceError = (fn, pattern, code) => {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const assertSliceErrorAsync = async (fn, pattern, code) => {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
    assert.equal(err.name, 'SliceError');
    assert.equal(typeof err.code, 'string');
    if (code) assert.equal(err.code, code);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const lastOctet = (ip) => Number(ip.split('.')[3]);

test('allocateSandbox deterministically allocates loopback IP and free ports without holding the global lock during probes', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const lockPath = path.join(stateHome, 'allocations.lock');
  let ipProbeCalls = 0;
  let portProbeCalls = 0;

  const makeDeps = (expectedLockPath) => ({
    probeIp: (ip) => {
      ipProbeCalls += 1;
      assert.match(ip, /^127\.0\.0\.\d+$/);
      assert.equal(fs.existsSync(expectedLockPath), false);
      return true;
    },
    probePort: (port) => {
      portProbeCalls += 1;
      assert.ok(Number.isInteger(port));
      assert.equal(fs.existsSync(expectedLockPath), false);
      return true;
    },
    now: fixedNow,
  });

  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'slice-one',
    branch: 'feat/slice-one',
    config: makeConfig(),
    logicalPorts: [6379, 5432],
    stateHome,
    deps: makeDeps(lockPath),
  });

  assert.equal(record.schemaVersion, 1);
  assert.equal(record.sliceId, 'slice-one');
  assert.equal(record.branch, 'feat/slice-one');
  assert.equal(record.projectName, composeProjectName('slice-one', mainRoot));
  assert.match(record.ip, /^127\.0\.0\.\d+$/);
  const octet = lastOctet(record.ip);
  assert.ok(octet >= 2 && octet <= 255);
  assert.deepEqual(Object.keys(record.portMap), ['5432', '6379']);
  for (const port of Object.values(record.portMap)) {
    assert.ok(Number.isInteger(port));
    assert.ok(port >= 1 && port <= 65535);
  }
  assert.notEqual(record.portMap[5432], record.portMap[6379]);
  assert.equal(record.composeFile, 'docker-compose.yml');
  assert.equal(record.stackStatus, 'starting');
  assert.equal(record.startedAt, '2026-12-20T10:00:00.000Z');
  assert.ok(ipProbeCalls >= 1);
  assert.ok(portProbeCalls >= 2);
  assert.equal(fs.existsSync(lockPath), false);

  const registry = readAllocations(stateHome);
  const entries = Object.values(registry.allocations);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ip, record.ip);
  assert.deepEqual(entries[0].ports, record.portMap);

  const secondHome = makeStateHome(t);
  const again = await allocateSandbox({
    mainRoot,
    sliceId: 'slice-one',
    branch: 'feat/slice-one',
    config: makeConfig(),
    logicalPorts: [6379, 5432],
    stateHome: secondHome,
    deps: makeDeps(path.join(secondHome, 'allocations.lock')),
  });
  assert.equal(again.ip, record.ip);
  assert.deepEqual(again.portMap, record.portMap);
  assert.equal(again.startedAt, record.startedAt);
});

test('allocateSandbox retries from a fresh snapshot when coordinates change before commit', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  let injectedIp = null;
  let injectedPort = null;
  let portProbeCalls = 0;

  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'retry-slice',
    branch: 'feat/retry-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps: {
      probeIp: async (ip) => {
        if (injectedIp === null) injectedIp = ip;
        return true;
      },
      probePort: async (port) => {
        portProbeCalls += 1;
        if (portProbeCalls === 1) {
          injectedPort = port;
          const registry = readAllocations(stateHome);
          writeAllocations(stateHome, {
            schemaVersion: 1,
            allocations: {
              ...registry.allocations,
              'other-repo:other-slice': {
                ip: injectedIp,
                ports: { 5432: port },
              },
            },
          });
        }
        return true;
      },
      now: fixedNow,
    },
  });

  assert.notEqual(record.ip, injectedIp);
  assert.notEqual(record.portMap[5432], injectedPort);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
  const registry = readAllocations(stateHome);
  const entries = Object.values(registry.allocations);
  assert.equal(entries.length, 2);
  assert.equal(entries.some((entry) => entry.ip === injectedIp), true);
  assert.equal(entries.some((entry) => entry.ip === record.ip), true);
  assert.equal(
    entries.some((entry) => entry.ports && entry.ports[5432] === injectedPort),
    true,
  );
  assert.equal(entries.some((entry) => entry.sliceId === 'retry-slice'), true);
});

test('allocateSandbox rejects with SANDBOX_ALLOCATION_CONFLICT after five commit conflicts', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  let currentIp = null;
  let attempt = 0;
  let ipProbeCalls = 0;

  await assert.rejects(
    async () =>
      allocateSandbox({
        mainRoot,
        sliceId: 'conflict-slice',
        branch: 'feat/conflict-slice',
        config: makeConfig(),
        logicalPorts: [5432],
        stateHome,
        deps: {
          probeIp: async (ip) => {
            ipProbeCalls += 1;
            currentIp = ip;
            return true;
          },
          probePort: async (port) => {
            attempt += 1;
            const registry = readAllocations(stateHome);
            writeAllocations(stateHome, {
              schemaVersion: 1,
              allocations: {
                ...registry.allocations,
                [`other-repo:other-${attempt}`]: {
                  ip: currentIp,
                  ports: { 5432: port },
                },
              },
            });
            return true;
          },
          now: fixedNow,
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
      assert.equal(err.name, 'SliceError');
      assert.equal(err.code, 'SANDBOX_ALLOCATION_CONFLICT');
      assert.equal(
        err.message,
        'Unable to commit sandbox allocation for slice "conflict-slice" after 5 attempt(s); selected coordinates changed concurrently',
      );
      assert.deepEqual(err.details, {
        sliceId: 'conflict-slice',
        projectName: composeProjectName('conflict-slice', mainRoot),
        attempts: 5,
      });
      return true;
    },
  );

  assert.equal(ipProbeCalls, 5);
  const registry = readAllocations(stateHome);
  const entries = Object.values(registry.allocations);
  assert.equal(entries.length, 5);
  for (let index = 1; index <= 5; index += 1) {
    assert.equal(Object.hasOwn(registry.allocations, `other-repo:other-${index}`), true);
  }
  assert.equal(entries.some((entry) => entry.sliceId === 'conflict-slice'), false);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('allocateSandbox commit rejects duplicate slice key after concurrent snapshot', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  let markEntered;
  const entered = new Promise((resolve) => {
    markEntered = resolve;
  });
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const args = {
    mainRoot,
    sliceId: 'slice-one',
    branch: 'feat/slice-one',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
  };

  const first = allocateSandbox({
    ...args,
    deps: {
      probeIp: () => true,
      probePort: async () => {
        markEntered();
        await gate;
        return true;
      },
      now: fixedNow,
    },
  });

  await entered;
  const second = await allocateSandbox({ ...args, deps: freeDeps() });

  const rejection = assertSliceErrorAsync(
    first,
    /already exists/i,
    'SANDBOX_ALLOCATION_EXISTS',
  );
  const exactRejection = assert.rejects(first, (err) => {
    assert.equal(err.message, 'Sandbox allocation already exists for slice "slice-one"');
    assert.deepEqual(err.details, {
      sliceId: 'slice-one',
      projectName: composeProjectName('slice-one', mainRoot),
    });
    return true;
  });
  releaseGate();
  await rejection;
  await exactRejection;

  const registry = readAllocations(stateHome);
  const entries = Object.values(registry.allocations);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].ip, second.ip);
  assert.deepEqual(entries[0].ports, second.portMap);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('allocateSandbox reclaims a stale allocation lock from a dead process', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const lockPath = path.join(stateHome, 'allocations.lock');
  fs.mkdirSync(stateHome, { recursive: true });
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({ pid: 2147483647, createdAt: '2026-12-22T00:00:00.000Z' })}\n`,
    'utf8',
  );

  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'stale-lock-slice',
    branch: 'feat/stale-lock-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps: freeDeps(),
  });

  assert.equal(record.sliceId, 'stale-lock-slice');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
  const registry = readAllocations(stateHome);
  assert.equal(Object.keys(registry.allocations).length, 1);
});

test('allocateSandbox rejects a duplicate allocation for the same repository and slice', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const args = {
    mainRoot,
    sliceId: 'slice-one',
    branch: 'feat/slice-one',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps: freeDeps(),
  };
  await allocateSandbox(args);
  await assertSliceErrorAsync(
    async () => allocateSandbox(args),
    /already exists/i,
    'SANDBOX_ALLOCATION_EXISTS',
  );
  assert.equal(Object.keys(readAllocations(stateHome).allocations).length, 1);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('two slices get distinct IPs and disjoint ports; release is per-slice and idempotent', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const deps = freeDeps();

  const alpha = await allocateSandbox({
    mainRoot,
    sliceId: 'alpha',
    branch: 'feat/alpha',
    config: makeConfig(),
    logicalPorts: [5432, 8080],
    stateHome,
    deps,
  });
  const beta = await allocateSandbox({
    mainRoot,
    sliceId: 'beta',
    branch: 'feat/beta',
    config: makeConfig(),
    logicalPorts: [5432, 8080],
    stateHome,
    deps,
  });

  assert.notEqual(alpha.ip, beta.ip);
  const alphaPorts = new Set(Object.values(alpha.portMap));
  for (const port of Object.values(beta.portMap)) {
    assert.equal(alphaPorts.has(port), false);
  }
  assert.equal(Object.keys(readAllocations(stateHome).allocations).length, 2);

  releaseSandboxAllocation({ mainRoot, sliceId: 'alpha', stateHome });
  const remaining = Object.values(readAllocations(stateHome).allocations);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].ip, beta.ip);
  releaseSandboxAllocation({ mainRoot, sliceId: 'alpha', stateHome });
  assert.equal(Object.values(readAllocations(stateHome).allocations).length, 1);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);

  releaseSandboxAllocation({ mainRoot, sliceId: 'beta', stateHome });
  assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });
});

test('releaseSandboxAllocation frees registry coordinates for a later allocation', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const deps = freeDeps();
  const args = {
    mainRoot,
    sliceId: 'rollback-slice',
    branch: 'feat/rollback-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps,
  };

  const first = await allocateSandbox(args);
  releaseSandboxAllocation({ mainRoot, sliceId: 'rollback-slice', stateHome });
  assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });

  const second = await allocateSandbox(args);
  assert.equal(second.ip, first.ip);
  assert.deepEqual(second.portMap, first.portMap);
});

test('allocateSandbox skips IPs and ports already held in the global registry', async (t) => {
  const mainRoot = makeMainRoot(t);
  const baselineHome = makeStateHome(t);
  const baseline = await allocateSandbox({
    mainRoot,
    sliceId: 'skip-me',
    branch: 'feat/skip-me',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome: baselineHome,
    deps: freeDeps(),
  });

  const stateHome = makeStateHome(t);
  writeAllocations(stateHome, {
    schemaVersion: 1,
    allocations: {
      'other-repo:other-slice': {
        ip: baseline.ip,
        ports: { 5432: baseline.portMap[5432] },
      },
    },
  });

  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'skip-me',
    branch: 'feat/skip-me',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps: freeDeps(),
  });

  assert.notEqual(record.ip, baseline.ip);
  assert.notEqual(record.portMap[5432], baseline.portMap[5432]);
  assert.ok(lastOctet(record.ip) >= 2 && lastOctet(record.ip) <= 255);
  assert.ok(record.portMap[5432] >= 1 && record.portMap[5432] <= 65535);
  assert.equal(Object.keys(readAllocations(stateHome).allocations).length, 2);
});

test('allocateSandbox uses injected probes and fails with SliceError on exhaustion', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);

  let ipCalls = 0;
  let portCalls = 0;
  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'selective-probe',
    branch: 'feat/selective-probe',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome,
    deps: {
      probeIp: () => {
        ipCalls += 1;
        return ipCalls > 3;
      },
      probePort: () => {
        portCalls += 1;
        return portCalls > 4;
      },
      now: fixedNow,
    },
  });
  assert.ok(ipCalls >= 4);
  assert.ok(portCalls >= 5);
  assert.match(record.ip, /^127\.0\.0\.\d+$/);

  const exhaustedIpHome = makeStateHome(t);
  await assertSliceErrorAsync(
    async () =>
      allocateSandbox({
        mainRoot,
        sliceId: 'no-ip-slice',
        branch: 'feat/no-ip-slice',
        config: makeConfig(),
        logicalPorts: [5432],
        stateHome: exhaustedIpHome,
        deps: { probeIp: () => false, probePort: () => true, now: fixedNow },
      }),
    /loopback/i,
    'SANDBOX_IP_EXHAUSTED',
  );
  assert.deepEqual(readAllocations(exhaustedIpHome), { schemaVersion: 1, allocations: {} });
  assert.equal(fs.existsSync(path.join(exhaustedIpHome, 'allocations.lock')), false);

  let portProbeCalls = 0;
  const exhaustedPortHome = makeStateHome(t);
  await assertSliceErrorAsync(
    async () =>
      allocateSandbox({
        mainRoot,
        sliceId: 'no-port-slice',
        branch: 'feat/no-port-slice',
        config: makeConfig(),
        logicalPorts: [5432],
        stateHome: exhaustedPortHome,
        deps: {
          probeIp: () => true,
          probePort: () => {
            portProbeCalls += 1;
            return false;
          },
          now: fixedNow,
        },
      }),
    /logical port 5432/i,
    'SANDBOX_PORT_EXHAUSTED',
  );
  assert.ok(portProbeCalls > 1000);
  assert.deepEqual(readAllocations(exhaustedPortHome), { schemaVersion: 1, allocations: {} });
  assert.equal(fs.existsSync(path.join(exhaustedPortHome, 'allocations.lock')), false);
});

test('probeWindowsPortFree checks loopback bind availability without process.execPath', async (t) => {
  const listen = (port) =>
    new Promise((resolve, reject) => {
      const server = net.createServer();
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve(server));
    });
  const close = (server) =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });

  const occupiedServer = await listen(0);
  t.after(() => close(occupiedServer));
  const occupiedPort = occupiedServer.address().port;

  const releasedServer = await listen(0);
  const freePort = releasedServer.address().port;
  await close(releasedServer);

  const originalExecPath = Object.getOwnPropertyDescriptor(process, 'execPath');
  Object.defineProperty(process, 'execPath', {
    value: path.join(os.tmpdir(), 'sowa-missing-node'),
    configurable: true,
    writable: true,
  });
  t.after(() => {
    if (originalExecPath) Object.defineProperty(process, 'execPath', originalExecPath);
    else delete process.execPath;
  });

  assert.equal(await probeWindowsPortFree(occupiedPort), false);
  assert.equal(await probeWindowsPortFree(freePort), true);
});

test('probeWslPortFree maps spawn exit, error, throw, and timeout to boolean', async () => {
  const spawnCalls = [];
  const children = [];
  const makeSpawn = (behavior) => (command, args, options) => {
    spawnCalls.push({ command, args, options });
    const child = new EventEmitter();
    child.kills = 0;
    child.kill = () => {
      child.kills += 1;
    };
    children.push(child);
    queueMicrotask(() => behavior(child));
    return child;
  };

  assert.equal(
    await probeWslPortFree(5432, 'Ubuntu', {
      spawn: makeSpawn((child) => child.emit('exit', 0)),
      timeoutMs: 15,
    }),
    true,
  );
  assert.equal(spawnCalls.length, 1);
  const [{ command, args, options }] = spawnCalls;
  assert.equal(command, 'wsl');
  assert.equal(args[0], '-d');
  assert.equal(args[1], 'Ubuntu');
  assert.equal(args[2], '-e');
  assert.equal(args[3], 'python3');
  assert.equal(args[4], '-c');
  assert.match(args[5], /socket/);
  assert.equal(args[6], '5432');
  assert.deepEqual(options, { stdio: 'ignore', windowsHide: true });
  assert.equal(children[0].kills, 0);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(children[0].kills, 0);

  assert.equal(
    await probeWslPortFree(5432, null, {
      spawn: makeSpawn((child) => child.emit('exit', 1)),
      timeoutMs: 15,
    }),
    false,
  );
  assert.equal(spawnCalls[1].args[0], '-e');
  assert.equal(children[1].kills, 0);

  assert.equal(
    await probeWslPortFree(5432, 'Ubuntu', {
      spawn: makeSpawn((child) => child.emit('error', new Error('spawn wsl ENOENT'))),
      timeoutMs: 15,
    }),
    false,
  );
  assert.equal(children[2].kills, 0);

  assert.equal(
    await probeWslPortFree(5432, 'Ubuntu', {
      spawn: () => {
        throw new Error('spawn boom');
      },
      timeoutMs: 15,
    }),
    false,
  );

  const started = Date.now();
  const timeoutChildIndex = children.length;
  assert.equal(
    await probeWslPortFree(5432, 'Ubuntu', {
      spawn: makeSpawn(() => {}),
      timeoutMs: 20,
    }),
    false,
  );
  assert.ok(Date.now() - started < 1000);
  assert.equal(children[timeoutChildIndex].kills, 1);
});

test('createDefaultProbePort skips WSL probe when Windows probe is busy', async () => {
  const windowsCalls = [];
  const wslCalls = [];
  const busyProbe = createDefaultProbePort('Ubuntu', {
    probeWindows: async (port) => {
      windowsCalls.push(port);
      return false;
    },
    probeWsl: async (port) => {
      wslCalls.push(port);
      return true;
    },
  });
  assert.equal(await busyProbe(5432), false);
  assert.deepEqual(windowsCalls, [5432]);
  assert.deepEqual(wslCalls, []);

  const windowsCallsTwo = [];
  const wslCallsTwo = [];
  const freeProbe = createDefaultProbePort('Ubuntu', {
    probeWindows: async (port) => {
      windowsCallsTwo.push(port);
      return true;
    },
    probeWsl: async (port) => {
      wslCallsTwo.push(port);
      return 'yes';
    },
  });
  assert.equal(await freeProbe(6379), true);
  assert.deepEqual(windowsCallsTwo, [6379]);
  assert.deepEqual(wslCallsTwo, [6379]);
});

test('allocateSandbox wraps sync throw and rejected Promise from probes as SANDBOX_PROBE_FAILED', async (t) => {
  const cases = [
    {
      sliceId: 'probe-fail-ip-sync',
      overrides: {
        probeIp: () => {
          throw new Error('ip boom');
        },
      },
      pattern: /Loopback IP probe failed: ip boom/,
      expectedError: 'ip boom',
      coordinate: 'ip',
    },
    {
      sliceId: 'probe-fail-ip-async',
      overrides: {
        probeIp: async () => {
          throw new Error('ip boom');
        },
      },
      pattern: /Loopback IP probe failed: ip boom/,
      expectedError: 'ip boom',
      coordinate: 'ip',
    },
    {
      sliceId: 'probe-fail-port-sync',
      overrides: {
        probePort: () => {
          throw new Error('port boom');
        },
      },
      pattern: /TCP port probe failed: port boom/,
      expectedError: 'port boom',
      coordinate: 'port',
    },
    {
      sliceId: 'probe-fail-port-async',
      overrides: {
        probePort: async () => {
          throw new Error('port boom');
        },
      },
      pattern: /TCP port probe failed: port boom/,
      expectedError: 'port boom',
      coordinate: 'port',
    },
  ];

  for (const testCase of cases) {
    const mainRoot = makeMainRoot(t);
    const stateHome = makeStateHome(t);
    await assert.rejects(
      async () =>
        allocateSandbox({
          mainRoot,
          sliceId: testCase.sliceId,
          branch: `feat/${testCase.sliceId}`,
          config: makeConfig(),
          logicalPorts: [5432],
          stateHome,
          deps: freeDeps(testCase.overrides),
        }),
      (err) => {
        assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
        assert.equal(err.code, 'SANDBOX_PROBE_FAILED');
        assert.match(err.message, testCase.pattern);
        assert.equal(err.details.error, testCase.expectedError);
        assert.equal(err.details.sliceId, testCase.sliceId);
        if (testCase.coordinate === 'ip') {
          assert.match(err.details.ip, /^127\.0\.0\.\d+$/);
        } else {
          assert.ok(Number.isInteger(err.details.port));
          assert.equal(err.details.logicalPort, 5432);
        }
        return true;
      },
    );
    assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });
    assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
  }
});

test('allocateSandbox awaits async injected probes', async (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const ipCalls = [];
  const portCalls = [];
  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'async-probe',
    branch: 'feat/async-probe',
    config: makeConfig(),
    logicalPorts: [5432, 6379],
    stateHome,
    deps: {
      probeIp: async (ip) => {
        ipCalls.push(ip);
        return true;
      },
      probePort: async (port) => {
        portCalls.push(port);
        return true;
      },
      now: fixedNow,
    },
  });

  assert.match(record.ip, /^127\.0\.0\.\d+$/);
  assert.deepEqual(ipCalls, [record.ip]);
  assert.ok(portCalls.includes(record.portMap[5432]));
  assert.ok(portCalls.includes(record.portMap[6379]));
  assert.notEqual(record.portMap[5432], record.portMap[6379]);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('buildManagedComposeEnv emits explicit managed variables without LOOPBACK_IP or inherited env', (t) => {
  const previous = process.env.LOOPBACK_IP;
  process.env.LOOPBACK_IP = '127.0.0.99';
  t.after(() => {
    if (previous === undefined) delete process.env.LOOPBACK_IP;
    else process.env.LOOPBACK_IP = previous;
  });

  const env = buildManagedComposeEnv({
    projectName: 'sowa-slice-one-abcd1234',
    portMap: { 6379: 56379, 5432: 55432 },
  });
  assert.deepEqual(env, {
    COMPOSE_PROJECT_NAME: 'sowa-slice-one-abcd1234',
    SOWA_HOST_PORT_5432: '55432',
    SOWA_HOST_PORT_6379: '56379',
  });
  assert.deepEqual(Object.keys(env), [
    'COMPOSE_PROJECT_NAME',
    'SOWA_HOST_PORT_5432',
    'SOWA_HOST_PORT_6379',
  ]);
  assert.equal('LOOPBACK_IP' in env, false);

  const stripped = buildManagedComposeEnv({
    projectName: 'proj',
    portMap: {},
    env: { LOOPBACK_IP: '127.0.0.5', OTHER: 'value' },
  });
  assert.deepEqual(stripped, { COMPOSE_PROJECT_NAME: 'proj' });

  assertSliceError(() => buildManagedComposeEnv({ projectName: '', portMap: {} }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: null }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { 0: 1234 } }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { 70000: 1234 } }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { 5432: 0 } }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { 5432: 70000 } }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { 5432: '55432' } }));
  assertSliceError(() => buildManagedComposeEnv({ projectName: 'proj', portMap: { abc: 55432 } }));
});

test('wslPath converts Windows drive paths and rejects relative or non-Windows paths', () => {
  assert.equal(wslPath('C:\\repo\\wt'), '/mnt/c/repo/wt');
  assert.equal(wslPath('c:\\repo\\wt'), '/mnt/c/repo/wt');
  assert.equal(wslPath('D:/Repo/WT/'), '/mnt/d/Repo/WT');
  assert.equal(wslPath('C:\\My Repo\\a b'), '/mnt/c/My Repo/a b');
  assert.equal(wslPath('C:\\'), '/mnt/c');
  assert.equal(wslPath('C:\\repo\\\\nested\\..\\wt'), '/mnt/c/repo/wt');

  for (const bad of [
    '',
    'repo\\wt',
    './repo',
    '/home/user/repo',
    '\\\\server\\share\\repo',
    'C:relative',
    'C:\\bad\0path',
    null,
    undefined,
  ]) {
    assertSliceError(() => wslPath(bad));
  }
});

test('buildComposeCommand builds explicit WSL podman compose invocation', () => {
  const worktreePath = 'C:\\repo\\.worktrees\\slice-one';
  const projectName = 'sowa-slice-one-abcd1234';
  const portMap = { 6379: 56379, 5432: 55432 };

  const { command, args } = buildComposeCommand({
    config: makeConfig(),
    worktreePath,
    projectName,
    portMap,
    composeArgs: ['up', '-d'],
  });

  assert.equal(command, 'wsl');
  assert.deepEqual(args, [
    '--cd',
    worktreePath,
    '--',
    'env',
    '-u',
    'LOOPBACK_IP',
    `COMPOSE_PROJECT_NAME=${projectName}`,
    'SOWA_HOST_PORT_5432=55432',
    'SOWA_HOST_PORT_6379=56379',
    'podman',
    'compose',
    '-p',
    projectName,
    '-f',
    'docker-compose.yml',
    'up',
    '-d',
  ]);
  assert.equal(args.some((arg) => arg.startsWith('LOOPBACK_IP=')), false);

  const withDistro = buildComposeCommand({
    config: makeConfig({ wslDistro: 'Ubuntu-22.04', composeFile: 'infra/docker-compose.yml' }),
    worktreePath: 'C:\\repo with spaces\\.worktrees\\slice-one',
    projectName,
    portMap: { 5432: 55432 },
  });
  assert.equal(withDistro.command, 'wsl');
  assert.deepEqual(withDistro.args.slice(0, 4), [
    '-d',
    'Ubuntu-22.04',
    '--cd',
    'C:\\repo with spaces\\.worktrees\\slice-one',
  ]);
  assert.equal(withDistro.args.includes('-p'), true);
  assert.equal(withDistro.args[withDistro.args.indexOf('-p') + 1], projectName);
  assert.equal(withDistro.args[withDistro.args.indexOf('-f') + 1], 'infra/docker-compose.yml');
  assert.equal(withDistro.args[withDistro.args.length - 1], 'infra/docker-compose.yml');

  const directSandboxConfig = buildComposeCommand({
    config: makeConfig().sandbox,
    worktreePath,
    projectName,
    portMap,
    composeArgs: ['ps'],
  });
  assert.deepEqual(directSandboxConfig.args.slice(-7), [
    'podman',
    'compose',
    '-p',
    projectName,
    '-f',
    'docker-compose.yml',
    'ps',
  ]);

  assertSliceError(() =>
    buildComposeCommand({
      config: makeConfig(),
      worktreePath,
      projectName,
      portMap,
      composeArgs: 'up -d',
    }),
  );
});

test('startSandbox runs compose up -d and updates stack status on success', (t) => {
  const { worktreePath } = makeWorktree(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord({ stackStatus: 'starting' });

  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath,
    deps: { spawn },
  });

  assert.equal(updated.stackStatus, 'running');
  assert.notEqual(updated, record);
  assert.equal(record.stackStatus, 'starting');
  assert.equal(updated.projectName, record.projectName);
  assert.equal(updated.ip, record.ip);
  assert.deepEqual(updated.portMap, record.portMap);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'wsl');
  const args = calls[0].args;
  assert.ok(args.includes('up'));
  assert.ok(args.includes('-d'));
  assert.ok(args.indexOf('up') < args.indexOf('-d'));
  assert.equal(args[args.indexOf('-p') + 1], record.projectName);
  assert.equal(args[args.indexOf('-f') + 1], 'docker-compose.yml');
  assert.ok(args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));
  assert.ok(args.includes('SOWA_HOST_PORT_5432=55432'));
  assert.ok(args.includes('--cd'));
  assert.equal(args[args.indexOf('--cd') + 1], worktreePath);
});

test('startSandbox surfaces compose failures and spawn errors with stderr context', (t) => {
  const { worktreePath } = makeWorktree(t);
  const record = makeRecord({ stackStatus: 'starting' });

  assertSliceError(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath,
        deps: {
          spawn: () => ({
            status: 125,
            stdout: '',
            stderr: 'Error: port 55432 is already allocated',
          }),
        },
      }),
    /port 55432 is already allocated/,
    'SANDBOX_START_FAILED',
  );

  assertSliceError(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath,
        deps: {
          spawn: () => ({ error: new Error('spawn wsl ENOENT'), status: null }),
        },
      }),
    /ENOENT/,
    'SANDBOX_SPAWN_FAILED',
  );
});

test('startSandbox runs pre_start hook then compose down then up -d', (t) => {
  const { worktreePath } = makeWorktree(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord();

  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig({ preStart: 'make build' }),
    worktreePath,
    deps: { spawn },
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 3);

  assert.equal(calls[0].command, 'wsl');
  assert.deepEqual(calls[0].args, [
    '--cd',
    worktreePath,
    '--',
    'env',
    '-u',
    'LOOPBACK_IP',
    `COMPOSE_PROJECT_NAME=${record.projectName}`,
    'SOWA_HOST_PORT_5432=55432',
    'sh',
    '-lc',
    'make build',
  ]);
  assert.deepEqual(calls[0].options, { encoding: 'utf8', windowsHide: true });

  assert.equal(calls[1].command, 'wsl');
  assert.ok(calls[1].args.includes('compose'));
  assert.ok(calls[1].args.includes('down'));
  assert.equal(calls[1].args.includes('-v'), false);

  assert.equal(calls[2].command, 'wsl');
  assert.ok(calls[2].args.includes('up'));
  assert.ok(calls[2].args.includes('-d'));
  assert.ok(calls[2].args.indexOf('up') < calls[2].args.indexOf('-d'));
});

test('startSandbox pre_start hook and compose calls honor wslDistro', (t) => {
  const { worktreePath } = makeWorktree(t);
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord();

  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig({ wslDistro: 'Ubuntu-22.04', preStart: 'make build' }),
    worktreePath,
    deps: { spawn },
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].command, 'wsl');
  assert.deepEqual(calls[0].args, [
    '-d',
    'Ubuntu-22.04',
    '--cd',
    worktreePath,
    '--',
    'env',
    '-u',
    'LOOPBACK_IP',
    `COMPOSE_PROJECT_NAME=${record.projectName}`,
    'SOWA_HOST_PORT_5432=55432',
    'sh',
    '-lc',
    'make build',
  ]);
  for (const call of calls) {
    assert.equal(call.command, 'wsl');
    assert.deepEqual(call.args.slice(0, 2), ['-d', 'Ubuntu-22.04']);
  }
  assert.ok(calls[1].args.includes('down'));
  assert.ok(calls[2].args.includes('up'));
});

test('startSandbox fails on non-zero pre_start hook before compose mutation', (t) => {
  const { worktreePath } = makeWorktree(t);
  const calls = [];
  const record = makeRecord();
  const hookArgs = [
    '--cd',
    worktreePath,
    '--',
    'env',
    '-u',
    'LOOPBACK_IP',
    `COMPOSE_PROJECT_NAME=${record.projectName}`,
    'SOWA_HOST_PORT_5432=55432',
    'sh',
    '-lc',
    'make build',
  ];

  assert.throws(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig({ preStart: 'make build' }),
        worktreePath,
        deps: {
          spawn: (command, args) => {
            calls.push({ command, args });
            return { status: 2, stdout: '', stderr: 'build failed\n' };
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
      assert.equal(err.name, 'SliceError');
      assert.equal(err.code, 'SANDBOX_PRE_START_FAILED');
      assert.match(err.message, /Pre-start hook for slice "slice-one" failed/);
      assert.ok(err.message.includes('build failed'));
      assert.deepEqual(err.details, {
        sliceId: 'slice-one',
        projectName: record.projectName,
        command: 'wsl',
        args: hookArgs,
        status: 2,
        output: 'build failed',
      });
      return true;
    },
  );
  assert.equal(calls.length, 1);
});

test('startSandbox bounds pre_start hook output to the last 2000 characters', (t) => {
  const { worktreePath } = makeWorktree(t);
  const record = makeRecord();
  const longOutput = 'b'.repeat(2500);

  assert.throws(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig({ preStart: 'make build' }),
        worktreePath,
        deps: {
          spawn: () => ({ status: 1, stdout: '', stderr: longOutput }),
        },
      }),
    (err) => {
      assert.equal(err.code, 'SANDBOX_PRE_START_FAILED');
      const tail = longOutput.slice(-2000);
      assert.equal(err.details.output, `...[truncated] ${tail}`);
      assert.ok(err.details.output.startsWith('...[truncated] '));
      assert.ok(err.details.output.endsWith(tail));
      assert.ok(err.message.includes(err.details.output));
      return true;
    },
  );
});

test('startSandbox pre_start hook failure falls back to stdout when stderr is empty', (t) => {
  const { worktreePath } = makeWorktree(t);

  assert.throws(
    () =>
      startSandbox({
        sandboxRecord: makeRecord(),
        config: makeConfig({ preStart: 'make build' }),
        worktreePath,
        deps: {
          spawn: () => ({ status: 1, stdout: '  stdout detail \n', stderr: '' }),
        },
      }),
    (err) => {
      assert.equal(err.code, 'SANDBOX_PRE_START_FAILED');
      assert.equal(err.details.status, 1);
      assert.equal(err.details.output, 'stdout detail');
      return true;
    },
  );
});

test('startSandbox maps pre_start hook spawn failures to SANDBOX_PRE_START_FAILED', (t) => {
  const record = makeRecord();
  const cases = [
    {
      label: 'throws',
      behavior: () => {
        throw new Error('spawn boom');
      },
      error: 'spawn boom',
    },
    {
      label: 'result error',
      behavior: () => ({ error: new Error('boom'), status: null }),
      error: 'boom',
    },
    {
      label: 'null result',
      behavior: () => null,
      error: 'invalid spawn result',
    },
  ];

  for (const testCase of cases) {
    const { worktreePath } = makeWorktree(t);
    const calls = [];
    const hookArgs = [
      '--cd',
      worktreePath,
      '--',
      'env',
      '-u',
      'LOOPBACK_IP',
      `COMPOSE_PROJECT_NAME=${record.projectName}`,
      'SOWA_HOST_PORT_5432=55432',
      'sh',
      '-lc',
      'make build',
    ];

    assert.throws(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: makeConfig({ preStart: 'make build' }),
          worktreePath,
          deps: {
            spawn: (command, args) => {
              calls.push({ command, args });
              return testCase.behavior();
            },
          },
        }),
      (err) => {
        assert.equal(err.code, 'SANDBOX_PRE_START_FAILED', testCase.label);
        assert.deepEqual(
          err.details,
          {
            sliceId: 'slice-one',
            projectName: record.projectName,
            command: 'wsl',
            args: hookArgs,
            error: testCase.error,
          },
          testCase.label,
        );
        assert.equal(Object.hasOwn(err.details, 'status'), false, testCase.label);
        assert.equal(Object.hasOwn(err.details, 'output'), false, testCase.label);
        return true;
      },
    );
    assert.equal(calls.length, 1, testCase.label);
  }
});

test('startSandbox blocks compose up -d when compose down fails after pre_start hook', (t) => {
  const { worktreePath } = makeWorktree(t);
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    if (calls.length === 1) return { status: 0, stdout: '', stderr: '' };
    return { status: 125, stdout: '', stderr: 'down failed' };
  };

  assertSliceError(
    () =>
      startSandbox({
        sandboxRecord: makeRecord(),
        config: makeConfig({ preStart: 'make build' }),
        worktreePath,
        deps: { spawn },
      }),
    /down failed/,
    'SANDBOX_START_FAILED',
  );
  assert.equal(calls.length, 2);
  assert.ok(calls[0].args.includes('sh'));
  assert.ok(calls[1].args.includes('down'));
});

test('startSandbox rejects invalid preStart config and skips hook when absent', (t) => {
  const { worktreePath } = makeWorktree(t);
  const record = makeRecord();
  let spawnCalls = 0;
  const spawn = () => {
    spawnCalls += 1;
    return { status: 0, stdout: '', stderr: '' };
  };

  for (const preStart of ['', '   ', 'a\nb', 'a\rb', 'a\0b', 'a\u2028b', 'a\u2029b', 'a\u0007b', 123, true, [], {}]) {
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: makeConfig({ preStart }),
          worktreePath,
          deps: { spawn },
        }),
      /preStart/,
      'SANDBOX_INVALID_CONFIG',
    );
  }
  assert.equal(spawnCalls, 0);

  const calls = [];
  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath,
    deps: {
      spawn: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    },
  });
  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'wsl');
  assert.ok(calls[0].args.includes('up'));
  assert.ok(calls[0].args.includes('-d'));
  assert.ok(calls[0].args.indexOf('up') < calls[0].args.indexOf('-d'));
});

test('startSandbox rejects mutable latest/untagged images before any spawn', (t) => {
  const cases = [
    {
      label: 'latest tag',
      composeLines: ['services:', '  app:', '    image: app:latest'],
      image: 'app:latest',
      kind: 'latest',
      reason: 'latest tag',
    },
    {
      label: 'untagged image',
      composeLines: ['services:', '  app:', '    image: worker'],
      image: 'worker',
      kind: 'untagged',
      reason: 'untagged image (implicit latest)',
    },
    {
      label: 'dynamic image',
      composeLines: ['services:', '  app:', '    image: "${APP_IMAGE}"'],
      image: '${APP_IMAGE}',
      kind: 'unclassifiable',
      reason: 'unclassifiable image expression',
    },
    {
      label: 'unsupported image',
      composeLines: ['services:', '  app:', '    image: { name: app }'],
      image: '{ name: app }',
      kind: 'unclassifiable',
      reason: 'unclassifiable image expression',
    },
    {
      label: 'build with latest tag',
      composeLines: ['services:', '  app:', '    build: .', '    image: app:latest'],
      image: 'app:latest',
      kind: 'latest',
      reason: 'latest tag',
    },
  ];

  for (const testCase of cases) {
    const { worktreePath } = makeWorktree(t, testCase.composeLines);
    const record = makeRecord();
    let spawnCalls = 0;

    assert.throws(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: makeConfig({ env: { DB_PASS: 'super-secret' } }),
          worktreePath,
          deps: {
            spawn: () => {
              spawnCalls += 1;
              return { status: 0, stdout: '', stderr: '' };
            },
          },
        }),
      (err) => {
        assert.ok(err instanceof SliceError, testCase.label);
        assert.equal(err.name, 'SliceError', testCase.label);
        assert.equal(err.code, 'SANDBOX_IMAGE_POLICY_VIOLATION', testCase.label);
        assert.match(err.message, /sandbox\.pre_start/, testCase.label);
        assert.match(err.message, /sandbox\.allow_mutable_images/, testCase.label);
        assert.match(err.message, /digest/i, testCase.label);
        assert.ok(err.message.includes('slice-one'), testCase.label);
        assert.ok(err.message.includes('app'), testCase.label);
        assert.ok(err.message.includes(testCase.image), testCase.label);
        assert.equal(err.message.includes('super-secret'), false, testCase.label);
        assert.deepEqual(
          err.details,
          {
            sliceId: 'slice-one',
            projectName: record.projectName,
            composeFile: 'docker-compose.yml',
            violations: [
              {
                service: 'app',
                image: testCase.image,
                kind: testCase.kind,
                reason: testCase.reason,
              },
            ],
          },
          testCase.label,
        );
        assert.equal(JSON.stringify(err.details).includes('super-secret'), false, testCase.label);
        return true;
      },
    );
    assert.equal(spawnCalls, 0, testCase.label);
  }
});

test('startSandbox pre_start exempts image policy and runs hook before compose', (t) => {
  const { worktreePath } = makeWorktree(t, [
    'services:',
    '  app:',
    '    image: app:latest',
  ]);
  const calls = [];
  const warnings = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord();

  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig({ preStart: 'make build' }),
    worktreePath,
    deps: { spawn },
    onWarning: (warning) => warnings.push(warning),
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 3);
  assert.ok(calls[0].args.includes('sh'));
  assert.ok(calls[1].args.includes('down'));
  assert.ok(calls[2].args.includes('up'));
  assert.deepEqual(warnings, []);
});

test('startSandbox accepts sha256 and sha512 digest pins without warnings', (t) => {
  const images = [
    `app:latest@sha256:${'aB'.repeat(32)}`,
    `app@sha512:${'cD'.repeat(64)}`,
  ];

  for (const image of images) {
    const { worktreePath } = makeWorktree(t, [
      'services:',
      '  app:',
      `    image: ${image}`,
    ]);
    const calls = [];
    const warnings = [];
    const spawn = (command, args) => {
      calls.push({ command, args });
      return { status: 0, stdout: '', stderr: '' };
    };

    const updated = startSandbox({
      sandboxRecord: makeRecord(),
      config: makeConfig(),
      worktreePath,
      deps: { spawn },
      onWarning: (warning) => warnings.push(warning),
    });

    assert.equal(updated.stackStatus, 'running');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('up'));
    assert.deepEqual(warnings, []);
  }
});

test('startSandbox warns for other mutable tags and starts without attaching warnings', (t) => {
  const { worktreePath } = makeWorktree(t, [
    'services:',
    '  app:',
    '    image: postgres:16',
  ]);
  const calls = [];
  const warnings = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: '', stderr: '' };
  };

  const updated = startSandbox({
    sandboxRecord: makeRecord(),
    config: makeConfig(),
    worktreePath,
    deps: { spawn },
    onWarning: (warning) => warnings.push(warning),
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('up'));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('slice-one'));
  assert.ok(warnings[0].includes('app'));
  assert.ok(warnings[0].includes('postgres:16'));
  assert.ok(warnings[0].includes('mutable tag'));
  assert.ok(warnings[0].includes('sandbox.pre_start'));
  assert.match(warnings[0], /digest/i);
  assert.equal(Object.hasOwn(updated, 'warnings'), false);
});

test('startSandbox allowMutableImages downgrades fail-closed image cases to warnings', (t) => {
  const { worktreePath } = makeWorktree(t, [
    'services:',
    '  app:',
    '    image: app:latest',
  ]);
  const calls = [];
  const warnings = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: '', stderr: '' };
  };

  const updated = startSandbox({
    sandboxRecord: makeRecord(),
    config: makeConfig({ allowMutableImages: true }),
    worktreePath,
    deps: { spawn },
    onWarning: (warning) => warnings.push(warning),
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('up'));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('app:latest'));
  assert.ok(warnings[0].includes('latest tag'));
});

test('startSandbox propagates onWarning callback errors before compose spawn', (t) => {
  const { worktreePath } = makeWorktree(t, [
    'services:',
    '  app:',
    '    image: postgres:16',
  ]);
  const calls = [];

  assert.throws(
    () =>
      startSandbox({
        sandboxRecord: makeRecord(),
        config: makeConfig(),
        worktreePath,
        deps: {
          spawn: (command, args) => {
            calls.push({ command, args });
            return { status: 0, stdout: '', stderr: '' };
          },
        },
        onWarning: () => {
          throw new Error('callback boom');
        },
      }),
    /callback boom/,
  );
  assert.equal(calls.length, 0);
});

test('startSandbox falls back to console.warn when onWarning is omitted', (t) => {
  const { worktreePath } = makeWorktree(t, [
    'services:',
    '  app:',
    '    image: postgres:16',
  ]);
  const originalWarn = console.warn;
  const warnCalls = [];
  console.warn = (...args) => {
    warnCalls.push(args);
  };
  t.after(() => {
    console.warn = originalWarn;
  });
  const calls = [];

  const updated = startSandbox({
    sandboxRecord: makeRecord(),
    config: makeConfig(),
    worktreePath,
    deps: {
      spawn: (command, args) => {
        calls.push({ command, args });
        return { status: 0, stdout: '', stderr: '' };
      },
    },
  });

  assert.equal(updated.stackStatus, 'running');
  assert.equal(calls.length, 1);
  assert.equal(warnCalls.length, 1);
  assert.equal(typeof warnCalls[0][0], 'string');
  assert.ok(warnCalls[0][0].startsWith('Warning: '));
  assert.ok(warnCalls[0][0].includes('app'));
  assert.ok(warnCalls[0][0].includes('postgres:16'));
});

test('startSandbox validates onWarning and preserves validation precedence before image policy', (t) => {
  const latestCompose = ['services:', '  app:', '    image: app:latest'];
  const baseConfig = makeConfig();
  const record = makeRecord();
  let spawnCalls = 0;
  const spawn = () => {
    spawnCalls += 1;
    return { status: 0, stdout: '', stderr: '' };
  };

  {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: baseConfig,
          worktreePath,
          deps: { spawn },
          onWarning: 'nope',
        }),
      /onWarning/,
      'SANDBOX_INVALID_ARGS',
    );
  }

  for (const derivedComposeFile of ['../evil.yml', null]) {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ derivedComposeFile }),
          config: baseConfig,
          worktreePath,
          deps: { spawn },
        }),
      /derivedComposeFile/,
      'SANDBOX_INVALID_RECORD',
    );
  }

  {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ projectName: 'bad project' }),
          config: baseConfig,
          worktreePath,
          deps: { spawn },
        }),
      /project name/i,
      'SANDBOX_INVALID_PROJECT_NAME',
    );
  }

  for (const portMap of [null, { 5432: '55432' }, { 5432: 70000 }, { abc: 55432 }]) {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ portMap }),
          config: baseConfig,
          worktreePath,
          deps: { spawn },
        }),
      /port/i,
      'SANDBOX_INVALID_PORT_MAP',
    );
  }

  {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: baseConfig,
          worktreePath: '',
          deps: { spawn },
        }),
      /worktree path/,
      'SANDBOX_INVALID_ARGS',
    );
    assert.ok(worktreePath.length > 0);
  }

  {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: makeConfig({ allowMutableImages: 'yes' }),
          worktreePath,
          deps: { spawn },
        }),
      /allowMutableImages/,
      'SANDBOX_INVALID_CONFIG',
    );
  }

  {
    const { worktreePath } = makeWorktree(t, latestCompose);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ composeFile: undefined }),
          config: makeConfig({ composeFile: '' }),
          worktreePath,
          deps: { spawn },
        }),
      /composeFile/,
      'SANDBOX_INVALID_CONFIG',
    );
  }

  {
    const { worktreePath } = makeWorktree(t, null);
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: baseConfig,
          worktreePath,
          deps: { spawn },
        }),
      /docker-compose\.yml/,
      'COMPOSE_FILE_MISSING',
    );
  }

  {
    const { worktreePath } = makeWorktree(t, 'services:\n\tapp:\n\t\timage: app:latest');
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: record,
          config: baseConfig,
          worktreePath,
          deps: { spawn },
        }),
      /Compose file/,
      'COMPOSE_UNSUPPORTED_SYNTAX',
    );
  }

  assert.equal(spawnCalls, 0);
});

test('startSandbox analyzes the effective derived compose ahead of the original compose', (t) => {
  const derivedComposeFile = 'infra/.sowa-compose.generated.yml';
  const worktreePath = makeTempDir(t, 'sowa-sandbox-wt-');
  fs.writeFileSync(
    path.join(worktreePath, 'docker-compose.yml'),
    `services:\n  app:\n    image: postgres@sha256:${'a'.repeat(64)}\n`,
    'utf8',
  );
  fs.mkdirSync(path.join(worktreePath, 'infra'), { recursive: true });
  fs.writeFileSync(
    path.join(worktreePath, derivedComposeFile),
    'services:\n  app:\n    image: app:latest\n',
    'utf8',
  );
  const record = makeRecord({ derivedComposeFile });
  let spawnCalls = 0;

  assert.throws(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath,
        deps: {
          spawn: () => {
            spawnCalls += 1;
            return { status: 0, stdout: '', stderr: '' };
          },
        },
      }),
    (err) => {
      assert.equal(err.code, 'SANDBOX_IMAGE_POLICY_VIOLATION');
      assert.deepEqual(err.details, {
        sliceId: 'slice-one',
        projectName: record.projectName,
        composeFile: derivedComposeFile,
        violations: [
          {
            service: 'app',
            image: 'app:latest',
            kind: 'latest',
            reason: 'latest tag',
          },
        ],
      });
      return true;
    },
  );
  assert.equal(spawnCalls, 0);
});

test('startSandbox treats missing preStart and allowMutableImages config fields as unset', (t) => {
  const legacySandbox = makeConfig().sandbox;
  assert.equal(Object.hasOwn(legacySandbox, 'preStart'), false);
  assert.equal(Object.hasOwn(legacySandbox, 'allowMutableImages'), false);
  const config = { worktree: { enabled: true, copy: [] }, sandbox: legacySandbox };

  {
    const { worktreePath } = makeWorktree(t, [
      'services:',
      '  app:',
      '    image: app:latest',
    ]);
    let spawnCalls = 0;
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord(),
          config,
          worktreePath,
          deps: {
            spawn: () => {
              spawnCalls += 1;
              return { status: 0, stdout: '', stderr: '' };
            },
          },
        }),
      /image policy/i,
      'SANDBOX_IMAGE_POLICY_VIOLATION',
    );
    assert.equal(spawnCalls, 0);
  }

  {
    const { worktreePath } = makeWorktree(t, [
      'services:',
      '  app:',
      '    image: postgres:16',
    ]);
    const calls = [];
    const warnings = [];
    const updated = startSandbox({
      sandboxRecord: makeRecord(),
      config,
      worktreePath,
      deps: {
        spawn: (command, args) => {
          calls.push({ command, args });
          return { status: 0, stdout: '', stderr: '' };
        },
      },
      onWarning: (warning) => warnings.push(warning),
    });
    assert.equal(updated.stackStatus, 'running');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes('up'));
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('mutable tag'));
  }

  {
    const { worktreePath } = makeWorktree(t, [
      'services:',
      '  app:',
      '    image: app:latest',
    ]);
    let spawnCalls = 0;
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ composeFile: undefined }),
          config: makeConfig({ composeFile: '../x.yml' }),
          worktreePath,
          deps: {
            spawn: () => {
              spawnCalls += 1;
              return { status: 0, stdout: '', stderr: '' };
            },
          },
        }),
      /composeFile/,
      'SANDBOX_INVALID_CONFIG',
    );
    assert.equal(spawnCalls, 0);
  }

  {
    const { worktreePath } = makeWorktree(t, [
      'services:',
      '  app:',
      '    image: app:latest',
    ]);
    let spawnCalls = 0;
    assertSliceError(
      () =>
        startSandbox({
          sandboxRecord: makeRecord({ derivedComposeFile: '../evil.yml' }),
          config: makeConfig(),
          worktreePath,
          deps: {
            spawn: () => {
              spawnCalls += 1;
              return { status: 0, stdout: '', stderr: '' };
            },
          },
        }),
      /derivedComposeFile/,
      'SANDBOX_INVALID_RECORD',
    );
    assert.equal(spawnCalls, 0);
  }
});

test('waitForHealth polls compose ps until stdout reports healthy', () => {
  const outputs = [
    { status: 0, stdout: '[{"Health":"starting"}]', stderr: '' },
    { status: 0, stdout: '[{"Health":"healthy"}]', stderr: '' },
  ];
  const calls = [];
  const sleeps = [];
  let clock = 0;
  const record = makeRecord({ stackStatus: 'running' });

  const deps = {
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return outputs.shift();
    },
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    timeoutMs: 5000,
  };

  const result = waitForHealth({
    sandboxRecord: record,
    config: makeConfig({ healthService: 'postgres', healthTimeout: 60 }),
    worktreePath: 'C:\\repo\\wt',
    deps,
  });

  assert.deepEqual(result, record);
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
  assert.ok(sleeps[0] > 0);
  assert.equal(calls[0].command, 'wsl');
  assert.ok(calls[0].args.includes('ps'));
  assert.ok(calls[0].args.includes('postgres'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-p') + 1], record.projectName);
  assert.equal(calls[0].args[calls[0].args.indexOf('-f') + 1], 'docker-compose.yml');
});

test('waitForHealth skips polling when no health service is configured', () => {
  let spawnCalls = 0;
  const record = makeRecord({ stackStatus: 'running' });
  const result = waitForHealth({
    sandboxRecord: record,
    config: makeConfig({ healthService: null }),
    worktreePath: 'C:\\repo\\wt',
    deps: {
      spawn: () => {
        spawnCalls += 1;
        return { status: 0, stdout: 'healthy', stderr: '' };
      },
    },
  });
  assert.equal(spawnCalls, 0);
  assert.deepEqual(result, record);
});

test('waitForHealth times out with service and branch context', () => {
  const sleeps = [];
  let clock = 0;
  let spawnCalls = 0;
  const record = makeRecord({ branch: 'feat/slice-timeout', stackStatus: 'running' });

  assertSliceError(
    () =>
      waitForHealth({
        sandboxRecord: record,
        config: makeConfig({ healthService: 'postgres', healthTimeout: 1.2 }),
        worktreePath: 'C:\\repo\\wt',
        deps: {
          spawn: () => {
            spawnCalls += 1;
            return { status: 0, stdout: '[{"Health":"starting"}]', stderr: '' };
          },
          now: () => clock,
          sleep: (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        },
      }),
    /postgres[\s\S]*feat\/slice-timeout|feat\/slice-timeout[\s\S]*postgres/,
    'SANDBOX_HEALTH_TIMEOUT',
  );
  assert.ok(spawnCalls >= 2);
  assert.equal(
    sleeps.reduce((total, ms) => total + ms, 0),
    1200,
  );

  let unhealthyCalls = 0;
  const unhealthyClock = { value: 0 };
  assertSliceError(
    () =>
      waitForHealth({
        sandboxRecord: record,
        config: makeConfig({ healthService: 'postgres' }),
        worktreePath: 'C:\\repo\\wt',
        deps: {
          spawn: () => {
            unhealthyCalls += 1;
            return { status: 0, stdout: '[{"Health":"unhealthy"}]', stderr: '' };
          },
          now: () => unhealthyClock.value,
          sleep: (ms) => {
            unhealthyClock.value += ms;
          },
          timeoutMs: 500,
        },
      }),
    /postgres/,
    'SANDBOX_HEALTH_TIMEOUT',
  );
  assert.ok(unhealthyCalls >= 1);
});

test('waitForHealth surfaces nonzero compose ps errors immediately', () => {
  let spawnCalls = 0;
  let sleepCalls = 0;
  const record = makeRecord({ branch: 'feat/slice-error', stackStatus: 'running' });

  assertSliceError(
    () =>
      waitForHealth({
        sandboxRecord: record,
        config: makeConfig({ healthService: 'postgres' }),
        worktreePath: 'C:\\repo\\wt',
        deps: {
          spawn: () => {
            spawnCalls += 1;
            return { status: 1, stdout: '', stderr: 'Error: no such service postgres' };
          },
          sleep: () => {
            sleepCalls += 1;
          },
        },
      }),
    /no such service postgres/,
    'SANDBOX_HEALTH_CHECK_FAILED',
  );
  assert.equal(spawnCalls, 1);
  assert.equal(sleepCalls, 0);

  let errorSpawnCalls = 0;
  assertSliceError(
    () =>
      waitForHealth({
        sandboxRecord: record,
        config: makeConfig({ healthService: 'postgres' }),
        worktreePath: 'C:\\repo\\wt',
        deps: {
          spawn: () => {
            errorSpawnCalls += 1;
            return { error: new Error('spawn wsl ENOENT'), status: null };
          },
        },
      }),
    /ENOENT/,
  );
  assert.equal(errorSpawnCalls, 1);
});

test('stopSandbox uses down -v only for volumes and down for containers', () => {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord({ stackStatus: 'running' });

  const destroyed = stopSandbox({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath: 'C:\\repo\\wt',
    mode: 'volumes',
    deps: { spawn },
  });
  assert.equal(destroyed.stackStatus, 'destroyed');
  assert.equal(record.stackStatus, 'running');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'wsl');
  assert.ok(calls[0].args.includes('down'));
  assert.ok(calls[0].args.includes('-v'));
  assert.equal(calls[0].args[calls[0].args.indexOf('-p') + 1], record.projectName);
  assert.ok(calls[0].args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));

  const stopped = stopSandbox({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath: 'C:\\repo\\wt',
    mode: 'containers',
    deps: { spawn },
  });
  assert.equal(stopped.stackStatus, 'stopped');
  assert.equal(calls.length, 2);
  assert.ok(calls[1].args.includes('down'));
  assert.equal(calls[1].args.includes('-v'), false);

  assertSliceError(
    () =>
      stopSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath: 'C:\\repo\\wt',
        mode: 'none',
        deps: {
          spawn: () => {
            throw new Error('should not spawn');
          },
        },
      }),
    /mode/i,
    'SANDBOX_INVALID_MODE',
  );

  assertSliceError(
    () =>
      stopSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath: 'C:\\repo\\wt',
        mode: 'volumes',
        deps: {
          spawn: () => ({ status: 2, stdout: '', stderr: 'Error: failed to remove volumes' }),
        },
      }),
    /failed to remove volumes/,
    'SANDBOX_STOP_FAILED',
  );
});

test('allocateSandbox stores derivedComposeFile when provided and omits it otherwise', async (t) => {
  const mainRoot = makeMainRoot(t);
  const derivedComposeFile = 'infra/.sowa-compose.generated.yml';
  const record = await allocateSandbox({
    mainRoot,
    sliceId: 'derived-slice',
    branch: 'feat/derived-slice',
    config: makeConfig({ composeFile: 'infra/docker-compose.yml' }),
    logicalPorts: [5432],
    stateHome: makeStateHome(t),
    deps: freeDeps(),
    derivedComposeFile,
  });

  assert.equal(record.composeFile, 'infra/docker-compose.yml');
  assert.equal(record.derivedComposeFile, derivedComposeFile);
  assert.equal(Object.hasOwn(record, 'derivedComposeFile'), true);

  const plain = await allocateSandbox({
    mainRoot,
    sliceId: 'plain-slice',
    branch: 'feat/plain-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome: makeStateHome(t),
    deps: freeDeps(),
  });
  assert.equal(Object.hasOwn(plain, 'derivedComposeFile'), false);

  const explicitUndefined = await allocateSandbox({
    mainRoot,
    sliceId: 'undefined-slice',
    branch: 'feat/undefined-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome: makeStateHome(t),
    deps: freeDeps(),
    derivedComposeFile: undefined,
  });
  assert.equal(Object.hasOwn(explicitUndefined, 'derivedComposeFile'), false);
});

test('allocateSandbox rejects invalid derivedComposeFile paths without mutating allocations', (t) => {
  const mainRoot = makeMainRoot(t);
  const invalidPaths = [
    '',
    '   ',
    null,
    123,
    ['x'],
    '/abs/.sowa-compose.generated.yml',
    'C:\\repo\\.sowa-compose.generated.yml',
    'C:/repo/.sowa-compose.generated.yml',
    '\\\\server\\share\\compose.yml',
    '..\\outside.yml',
    'infra\\compose.yml',
    '../outside.yml',
    'infra/../outside.yml',
    '..',
    'infra//compose.yml',
    'infra/',
    'bad\0path',
    'bad\npath',
  ];

  for (const derivedComposeFile of invalidPaths) {
    const stateHome = makeStateHome(t);
    assertSliceError(
      () =>
        allocateSandbox({
          mainRoot,
          sliceId: 'invalid-slice',
          branch: 'feat/invalid-slice',
          config: makeConfig(),
          logicalPorts: [5432],
          stateHome,
          deps: freeDeps(),
          derivedComposeFile,
        }),
      /derivedComposeFile/,
      'SANDBOX_INVALID_ARGS',
    );
    assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });
    assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
  }
});

test('buildComposeCommand resolves -f from derivedComposeFile, composeFile, then config', () => {
  const worktreePath = 'C:\\repo\\.worktrees\\slice-one';
  const projectName = 'sowa-slice-one-abcd1234';
  const portMap = { 5432: 55432 };

  const derived = buildComposeCommand({
    sandboxRecord: makeRecord({ derivedComposeFile: 'infra/.sowa-compose.generated.yml' }),
    config: makeConfig({ composeFile: 'other/docker-compose.yml', wslDistro: 'Ubuntu-22.04' }),
    worktreePath,
    projectName,
    portMap,
    composeArgs: ['up', '-d'],
  });
  assert.equal(derived.command, 'wsl');
  assert.deepEqual(derived.args, [
    '-d',
    'Ubuntu-22.04',
    '--cd',
    worktreePath,
    '--',
    'env',
    '-u',
    'LOOPBACK_IP',
    `COMPOSE_PROJECT_NAME=${projectName}`,
    'SOWA_HOST_PORT_5432=55432',
    'podman',
    'compose',
    '-p',
    projectName,
    '-f',
    'infra/.sowa-compose.generated.yml',
    'up',
    '-d',
  ]);

  const recordCompose = buildComposeCommand({
    sandboxRecord: makeRecord({ composeFile: 'compose/stack.yml' }),
    config: makeConfig({ composeFile: 'other/docker-compose.yml' }),
    worktreePath,
    projectName,
    portMap,
  });
  assert.equal(recordCompose.args[recordCompose.args.indexOf('-p') + 1], projectName);
  assert.equal(recordCompose.args[recordCompose.args.indexOf('-f') + 1], 'compose/stack.yml');
  assert.ok(recordCompose.args.includes(`COMPOSE_PROJECT_NAME=${projectName}`));
  assert.ok(recordCompose.args.includes('SOWA_HOST_PORT_5432=55432'));

  const configFallback = buildComposeCommand({
    sandboxRecord: makeRecord({ composeFile: undefined }),
    config: makeConfig({ composeFile: 'config/docker-compose.yml' }),
    worktreePath,
    projectName,
    portMap,
  });
  assert.equal(configFallback.args[configFallback.args.indexOf('-f') + 1], 'config/docker-compose.yml');

  const noRecord = buildComposeCommand({
    config: makeConfig({ composeFile: 'config/docker-compose.yml' }),
    worktreePath,
    projectName,
    portMap,
  });
  assert.equal(noRecord.args[noRecord.args.indexOf('-f') + 1], 'config/docker-compose.yml');

  const invalidConfigIgnored = buildComposeCommand({
    sandboxRecord: makeRecord({ derivedComposeFile: '.sowa-compose.generated.yml' }),
    config: makeConfig({ composeFile: '' }),
    worktreePath,
    projectName,
    portMap,
  });
  assert.equal(
    invalidConfigIgnored.args[invalidConfigIgnored.args.indexOf('-f') + 1],
    '.sowa-compose.generated.yml',
  );
});

test('buildComposeCommand rejects invalid sandbox record paths with SANDBOX_INVALID_RECORD', () => {
  const baseArgs = {
    config: makeConfig(),
    worktreePath: 'C:\\repo\\wt',
    projectName: 'sowa-slice-one-abcd1234',
    portMap: { 5432: 55432 },
  };
  const invalidPaths = [
    '',
    '   ',
    null,
    42,
    '/abs/docker-compose.yml',
    'C:\\repo\\docker-compose.yml',
    'C:/repo/docker-compose.yml',
    '\\\\server\\share\\compose.yml',
    '..\\docker-compose.yml',
    'infra\\compose.yml',
    '../outside.yml',
    'infra/../outside.yml',
    '..',
    'infra//compose.yml',
    'infra/',
    'bad\0path',
    'bad\npath',
  ];

  for (const invalidPath of invalidPaths) {
    const derivedRecord = makeRecord({ derivedComposeFile: invalidPath });
    assertSliceError(
      () => buildComposeCommand({ ...baseArgs, sandboxRecord: derivedRecord }),
      /derivedComposeFile/,
      'SANDBOX_INVALID_RECORD',
    );
    const composeRecord = makeRecord({
      derivedComposeFile: undefined,
      composeFile: invalidPath,
    });
    assertSliceError(
      () => buildComposeCommand({ ...baseArgs, sandboxRecord: composeRecord }),
      /composeFile/,
      'SANDBOX_INVALID_RECORD',
    );
  }

  assertSliceError(
    () => buildComposeCommand({ ...baseArgs, sandboxRecord: 'not-an-object' }),
    /sandboxRecord/,
    'SANDBOX_INVALID_RECORD',
  );
  assertSliceError(
    () =>
      buildComposeCommand({
        ...baseArgs,
        sandboxRecord: makeRecord({
          derivedComposeFile: '../evil.yml',
          composeFile: 'docker-compose.yml',
        }),
      }),
    /derivedComposeFile/,
    'SANDBOX_INVALID_RECORD',
  );
});

test('startSandbox, waitForHealth, and stopSandbox pass the derived compose path from the record', (t) => {
  const derivedComposeFile = 'infra/.sowa-compose.generated.yml';
  const worktreePath = makeTempDir(t, 'sowa-sandbox-wt-');
  fs.mkdirSync(path.join(worktreePath, 'infra'), { recursive: true });
  fs.writeFileSync(
    path.join(worktreePath, derivedComposeFile),
    `${DEFAULT_WORKTREE_COMPOSE.join('\n')}\n`,
    'utf8',
  );
  const record = makeRecord({
    derivedComposeFile,
    stackStatus: 'starting',
    branch: 'feat/derived',
  });
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    return { status: 0, stdout: '[{"Health":"healthy"}]', stderr: '' };
  };

  const started = startSandbox({
    sandboxRecord: record,
    config: makeConfig({ composeFile: 'ignored/docker-compose.yml' }),
    worktreePath,
    deps: { spawn },
  });
  assert.equal(started.stackStatus, 'running');
  assert.equal(started.derivedComposeFile, derivedComposeFile);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'wsl');
  assert.equal(calls[0].args[calls[0].args.indexOf('-p') + 1], record.projectName);
  assert.equal(calls[0].args[calls[0].args.indexOf('-f') + 1], derivedComposeFile);
  assert.ok(calls[0].args.includes('up'));
  assert.ok(calls[0].args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));
  assert.ok(calls[0].args.includes('SOWA_HOST_PORT_5432=55432'));

  const health = waitForHealth({
    sandboxRecord: { ...started, stackStatus: 'running' },
    config: makeConfig({ healthService: 'postgres', composeFile: 'ignored/docker-compose.yml' }),
    worktreePath,
    deps: { spawn },
  });
  assert.equal(health.stackStatus, 'running');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args[calls[1].args.indexOf('-p') + 1], record.projectName);
  assert.equal(calls[1].args[calls[1].args.indexOf('-f') + 1], derivedComposeFile);
  assert.ok(calls[1].args.includes('ps'));

  const stoppedVolumes = stopSandbox({
    sandboxRecord: health,
    config: makeConfig({ composeFile: 'ignored/docker-compose.yml' }),
    worktreePath,
    mode: 'volumes',
    deps: { spawn },
  });
  assert.equal(stoppedVolumes.stackStatus, 'destroyed');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args[calls[2].args.indexOf('-p') + 1], record.projectName);
  assert.equal(calls[2].args[calls[2].args.indexOf('-f') + 1], derivedComposeFile);
  assert.deepEqual(calls[2].args.slice(-2), ['down', '-v']);
  assert.ok(calls[2].args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));

  const stoppedContainers = stopSandbox({
    sandboxRecord: { ...stoppedVolumes, stackStatus: 'running' },
    config: makeConfig({ composeFile: 'ignored/docker-compose.yml' }),
    worktreePath,
    mode: 'containers',
    deps: { spawn },
  });
  assert.equal(stoppedContainers.stackStatus, 'stopped');
  assert.equal(calls.length, 4);
  assert.equal(calls[3].args[calls[3].args.indexOf('-f') + 1], derivedComposeFile);
  assert.equal(calls[3].args.includes('-v'), false);
});

test('probeSandboxStack reports live single-service and multi-service stacks with normalized arrays', () => {
  const singleCalls = [];
  const single = probeSandboxStack({
    sandboxRecord: makeRecord({ stackStatus: 'running' }),
    config: makeConfig(),
    worktreePath: 'C:\\repo\\.worktrees\\slice-one',
    deps: {
      spawn: (command, args) => {
        singleCalls.push({ command, args });
        if (args.includes('compose')) {
          return { status: 0, stdout: 'postgres\n', stderr: '' };
        }
        return { status: 0, stdout: 'postgres\n', stderr: '' };
      },
    },
  });
  assert.deepEqual(single, {
    running: true,
    expectedServices: ['postgres'],
    runningServices: ['postgres'],
  });
  assert.equal(singleCalls.length, 2);

  const multiCalls = [];
  const multi = probeSandboxStack({
    sandboxRecord: makeRecord({ stackStatus: 'running' }),
    config: makeConfig(),
    worktreePath: 'C:\\repo\\.worktrees\\slice-one',
    deps: {
      spawn: (command, args) => {
        multiCalls.push({ command, args });
        if (args.includes('compose')) {
          return { status: 0, stdout: 'postgres\nredis\n', stderr: '' };
        }
        return { status: 0, stdout: ' redis \n\npostgres\npostgres\n', stderr: '' };
      },
    },
  });
  assert.deepEqual(multi, {
    running: true,
    expectedServices: ['postgres', 'redis'],
    runningServices: ['postgres', 'redis'],
  });
  assert.equal(multiCalls.length, 2);

  const extraCalls = [];
  const extra = probeSandboxStack({
    sandboxRecord: makeRecord({ stackStatus: 'running' }),
    config: makeConfig(),
    worktreePath: 'C:\\repo\\.worktrees\\slice-one',
    deps: {
      spawn: (command, args) => {
        extraCalls.push({ command, args });
        if (args.includes('compose')) {
          return { status: 0, stdout: 'postgres\nredis\n', stderr: '' };
        }
        return { status: 0, stdout: 'worker\npostgres\nredis\n', stderr: '' };
      },
    },
  });
  assert.deepEqual(extra, {
    running: true,
    expectedServices: ['postgres', 'redis'],
    runningServices: ['postgres', 'redis', 'worker'],
  });
  assert.equal(extraCalls.length, 2);
});

test('probeSandboxStack returns running false when expected services are missing or no containers run', () => {
  const cases = [
    { label: 'partial subset', runningStdout: 'postgres\n', expectedRunning: ['postgres'] },
    { label: 'empty output', runningStdout: '', expectedRunning: [] },
    { label: 'blank lines', runningStdout: ' \n\r\n\t\n', expectedRunning: [] },
  ];

  for (const { label, runningStdout, expectedRunning } of cases) {
    const calls = [];
    const result = probeSandboxStack({
      sandboxRecord: makeRecord({ stackStatus: 'running' }),
      config: makeConfig(),
      worktreePath: 'C:\\repo\\wt',
      deps: {
        spawn: (command, args) => {
          calls.push({ command, args });
          if (args.includes('compose')) {
            return { status: 0, stdout: 'postgres\nredis\n', stderr: '' };
          }
          return { status: 0, stdout: runningStdout, stderr: '' };
        },
      },
    });
    assert.deepEqual(
      result,
      {
        running: false,
        expectedServices: ['postgres', 'redis'],
        runningServices: expectedRunning,
      },
      label,
    );
    assert.equal(calls.length, 2, label);
  }
});

test('probeSandboxStack emits expected compose services and podman ps commands independent of healthService', () => {
  const record = makeRecord({ stackStatus: 'running' });
  const worktreePath = 'C:\\repo\\.worktrees\\slice-one';
  const { command: expectedCommand, args: expectedArgs } = buildComposeCommand({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath,
    projectName: record.projectName,
    portMap: record.portMap,
    composeArgs: ['config', '--services'],
  });

  const makeSpawn = (calls) => (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes('compose')) {
      return { status: 0, stdout: 'postgres\n', stderr: '' };
    }
    return { status: 0, stdout: 'postgres\n', stderr: '' };
  };

  const withoutHealthCalls = [];
  const withoutHealth = probeSandboxStack({
    sandboxRecord: record,
    config: makeConfig({ healthService: null }),
    worktreePath,
    deps: { spawn: makeSpawn(withoutHealthCalls) },
  });

  const withHealthCalls = [];
  const withHealth = probeSandboxStack({
    sandboxRecord: record,
    config: makeConfig({ healthService: 'redis' }),
    worktreePath,
    deps: { spawn: makeSpawn(withHealthCalls) },
  });

  assert.deepEqual(withHealth, withoutHealth);
  assert.deepEqual(withHealthCalls, withoutHealthCalls);
  assert.equal(withoutHealthCalls.length, 2);

  const [expectedCall, runningCall] = withoutHealthCalls;
  assert.equal(expectedCall.command, expectedCommand);
  assert.deepEqual(expectedCall.args, expectedArgs);
  assert.deepEqual(expectedCall.options, { encoding: 'utf8', windowsHide: true });
  assert.ok(expectedCall.args.includes('compose'));
  assert.ok(expectedCall.args.includes('config'));
  assert.ok(expectedCall.args.includes('--services'));
  assert.equal(
    expectedCall.args[expectedCall.args.indexOf('-p') + 1],
    record.projectName,
  );
  assert.equal(expectedCall.args[expectedCall.args.indexOf('-f') + 1], 'docker-compose.yml');
  assert.ok(expectedCall.args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));
  assert.ok(expectedCall.args.includes('SOWA_HOST_PORT_5432=55432'));
  assert.equal(expectedCall.args[expectedCall.args.indexOf('--cd') + 1], worktreePath);

  assert.equal(runningCall.command, 'wsl');
  assert.deepEqual(runningCall.args, [
    '--',
    'podman',
    'ps',
    '--filter',
    `label=io.podman.compose.project=${record.projectName}`,
    '--filter',
    'status=running',
    '--format',
    '{{ index .Labels "com.docker.compose.service"}}',
  ]);
  assert.deepEqual(runningCall.options, { encoding: 'utf8', windowsHide: true });
  assert.equal(runningCall.args.includes('-p'), false);
  assert.equal(runningCall.args.includes('-f'), false);
  assert.equal(runningCall.args.includes('compose'), false);

  const distroCalls = [];
  const distroResult = probeSandboxStack({
    sandboxRecord: record,
    config: makeConfig({ wslDistro: 'Debian' }),
    worktreePath,
    deps: { spawn: makeSpawn(distroCalls) },
  });
  assert.deepEqual(distroResult, withoutHealth);
  assert.deepEqual(distroCalls[0].args.slice(0, 2), ['-d', 'Debian']);
  assert.deepEqual(distroCalls[1].args, [
    '-d',
    'Debian',
    '--',
    'podman',
    'ps',
    '--filter',
    `label=io.podman.compose.project=${record.projectName}`,
    '--filter',
    'status=running',
    '--format',
    '{{ index .Labels "com.docker.compose.service"}}',
  ]);
});

test('probeSandboxStack propagates derivedComposeFile ahead of composeFile and config compose paths', () => {
  const calls = [];
  const record = makeRecord({
    stackStatus: 'running',
    composeFile: 'record/docker-compose.yml',
    derivedComposeFile: 'infra/.sowa-compose.generated.yml',
  });
  const result = probeSandboxStack({
    sandboxRecord: record,
    config: makeConfig({
      composeFile: 'config/docker-compose.yml',
      wslDistro: 'Ubuntu-22.04',
    }),
    worktreePath: 'C:\\repo\\wt',
    deps: {
      spawn: (command, args) => {
        calls.push({ command, args });
        if (args.includes('compose')) {
          return { status: 0, stdout: 'postgres\n', stderr: '' };
        }
        return { status: 0, stdout: 'postgres\n', stderr: '' };
      },
    },
  });

  assert.deepEqual(result, {
    running: true,
    expectedServices: ['postgres'],
    runningServices: ['postgres'],
  });
  const [expectedCall] = calls;
  assert.equal(expectedCall.command, 'wsl');
  assert.equal(expectedCall.args[0], '-d');
  assert.equal(expectedCall.args[1], 'Ubuntu-22.04');
  assert.equal(
    expectedCall.args[expectedCall.args.indexOf('-f') + 1],
    'infra/.sowa-compose.generated.yml',
  );
  assert.equal(expectedCall.args.includes('record/docker-compose.yml'), false);
  assert.equal(expectedCall.args.includes('config/docker-compose.yml'), false);
  assert.equal(expectedCall.args[expectedCall.args.indexOf('-p') + 1], record.projectName);
  assert.ok(expectedCall.args.includes(`COMPOSE_PROJECT_NAME=${record.projectName}`));
  assert.ok(expectedCall.args.includes('SOWA_HOST_PORT_5432=55432'));
});

test('probeSandboxStack remaps spawn failures, non-zero exits, and empty expected services to SANDBOX_STACK_PROBE_FAILED', () => {
  const record = makeRecord({ stackStatus: 'running' });
  const worktreePath = 'C:\\repo\\wt';
  const config = makeConfig();
  const expectedCommand = buildComposeCommand({
    sandboxRecord: record,
    config,
    worktreePath,
    projectName: record.projectName,
    portMap: record.portMap,
    composeArgs: ['config', '--services'],
  });
  const runningArgs = [
    '--',
    'podman',
    'ps',
    '--filter',
    `label=io.podman.compose.project=${record.projectName}`,
    '--filter',
    'status=running',
    '--format',
    '{{ index .Labels "com.docker.compose.service"}}',
  ];

  const expectFailure = ({ stage, behavior, expectedDetails }) => {
    const calls = [];
    const spawn = (command, args) => {
      calls.push({ command, args });
      const isExpectedQuery = args.includes('compose') && args.includes('--services');
      if (isExpectedQuery) {
        if (stage === 'expected_services') return behavior();
        return { status: 0, stdout: 'postgres\n', stderr: '' };
      }
      if (stage === 'running_services') return behavior();
      return { status: 0, stdout: 'postgres\n', stderr: '' };
    };

    assert.throws(
      () => probeSandboxStack({ sandboxRecord: record, config, worktreePath, deps: { spawn } }),
      (err) => {
        assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
        assert.equal(err.name, 'SliceError');
        assert.equal(err.code, 'SANDBOX_STACK_PROBE_FAILED');
        assert.notEqual(err.code, 'SANDBOX_SPAWN_FAILED');
        assert.match(err.message, /Sandbox stack probe for slice "slice-one" failed/);
        assert.deepEqual(err.details, {
          sliceId: 'slice-one',
          projectName: record.projectName,
          stage,
          command: stage === 'expected_services' ? expectedCommand.command : 'wsl',
          args: stage === 'expected_services' ? expectedCommand.args : runningArgs,
          ...expectedDetails,
        });
        return true;
      },
    );
    assert.equal(calls.length, stage === 'expected_services' ? 1 : 2);
  };

  for (const stage of ['expected_services', 'running_services']) {
    expectFailure({
      stage,
      behavior: () => {
        throw new Error('spawn boom');
      },
      expectedDetails: { error: 'spawn boom' },
    });
    expectFailure({
      stage,
      behavior: () => ({ error: new Error('boom'), status: null }),
      expectedDetails: { error: 'boom' },
    });
    expectFailure({
      stage,
      behavior: () => ({ status: 125, stdout: 'partial out', stderr: 'stderr detail' }),
      expectedDetails: { status: 125, stdout: 'partial out', stderr: 'stderr detail' },
    });
    expectFailure({
      stage,
      behavior: () => null,
      expectedDetails: {},
    });
  }

  const emptyCalls = [];
  assert.throws(
    () =>
      probeSandboxStack({
        sandboxRecord: record,
        config,
        worktreePath,
        deps: {
          spawn: (command, args) => {
            emptyCalls.push({ command, args });
            return { status: 0, stdout: ' \n\r\n\t\n', stderr: '' };
          },
        },
      }),
    (err) => {
      assert.ok(err instanceof SliceError, `expected SliceError, got ${err?.name}`);
      assert.equal(err.name, 'SliceError');
      assert.equal(err.code, 'SANDBOX_STACK_PROBE_FAILED');
      assert.match(err.message, /Sandbox stack probe for slice "slice-one" failed/);
      assert.equal(err.details.sliceId, 'slice-one');
      assert.equal(err.details.projectName, record.projectName);
      assert.equal(err.details.stage, 'expected_services');
      assert.equal(err.details.command, expectedCommand.command);
      assert.deepEqual(err.details.args, expectedCommand.args);
      assert.equal(err.details.status, 0);
      return true;
    },
  );
  assert.equal(emptyCalls.length, 1);
});

test('probeSandboxStack validates arguments and propagates existing validation codes unchanged', () => {
  const worktreePath = 'C:\\repo\\wt';
  let spawnCalls = 0;
  const spawn = () => {
    spawnCalls += 1;
    throw new Error('spawn must not be invoked for invalid probe arguments');
  };

  assertSliceError(
    () => probeSandboxStack(),
    /requires a sandbox record/,
    'SANDBOX_INVALID_ARGS',
  );
  for (const sandboxRecord of [null, 'record', 42, []]) {
    assertSliceError(
      () =>
        probeSandboxStack({
          sandboxRecord,
          config: makeConfig(),
          worktreePath,
          deps: { spawn },
        }),
      /requires a sandbox record/,
      'SANDBOX_INVALID_ARGS',
    );
  }

  for (const config of [undefined, null, 'config', 42, []]) {
    assertSliceError(
      () =>
        probeSandboxStack({
          sandboxRecord: makeRecord({ stackStatus: 'running' }),
          config,
          worktreePath,
          deps: { spawn },
        }),
      /requires a configuration object/,
      'SANDBOX_INVALID_ARGS',
    );
  }

  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running' }),
        config: makeConfig({ wslDistro: ' ' }),
        worktreePath,
        deps: { spawn },
      }),
    /wslDistro/,
    'SANDBOX_INVALID_CONFIG',
  );

  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running', projectName: 'bad project' }),
        config: makeConfig(),
        worktreePath,
        deps: { spawn },
      }),
    /project name/i,
    'SANDBOX_INVALID_PROJECT_NAME',
  );

  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running', composeFile: '../outside.yml' }),
        config: makeConfig(),
        worktreePath,
        deps: { spawn },
      }),
    /composeFile/,
    'SANDBOX_INVALID_RECORD',
  );

  for (const portMap of [null, { 5432: '55432' }, { 5432: 70000 }, { abc: 55432 }]) {
    assertSliceError(
      () =>
        probeSandboxStack({
          sandboxRecord: makeRecord({ stackStatus: 'running', portMap }),
          config: makeConfig(),
          worktreePath,
          deps: { spawn },
        }),
      /port/i,
      'SANDBOX_INVALID_PORT_MAP',
    );
  }

  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running' }),
        config: makeConfig(),
        worktreePath,
        deps: 'invalid',
      }),
    /dependencies must be an object/,
    'SANDBOX_INVALID_DEPS',
  );
  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running' }),
        config: makeConfig(),
        worktreePath,
        deps: { spawn: 'not-a-function' },
      }),
    /spawn/,
    'SANDBOX_INVALID_DEPS',
  );
  assertSliceError(
    () =>
      probeSandboxStack({
        sandboxRecord: makeRecord({ stackStatus: 'running' }),
        config: makeConfig(),
        worktreePath: '',
        deps: { spawn },
      }),
    /worktree path/,
    'SANDBOX_INVALID_ARGS',
  );

  assert.equal(spawnCalls, 0);
});
