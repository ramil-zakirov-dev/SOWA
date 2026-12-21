import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SliceError } from '../../scripts/slice/errors.mjs';
import { composeProjectName } from '../../scripts/slice/config.mjs';
import {
  allocateSandbox,
  buildComposeCommand,
  buildManagedComposeEnv,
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

const lastOctet = (ip) => Number(ip.split('.')[3]);

test('allocateSandbox deterministically allocates loopback IP and free ports under the global lock', (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const lockPath = path.join(stateHome, 'allocations.lock');
  let ipProbeCalls = 0;
  let portProbeCalls = 0;

  const makeDeps = (expectedLockPath) => ({
    probeIp: (ip) => {
      ipProbeCalls += 1;
      assert.match(ip, /^127\.0\.0\.\d+$/);
      assert.equal(fs.existsSync(expectedLockPath), true);
      return true;
    },
    probePort: (port) => {
      portProbeCalls += 1;
      assert.ok(Number.isInteger(port));
      assert.equal(fs.existsSync(expectedLockPath), true);
      return true;
    },
    now: fixedNow,
  });

  const record = allocateSandbox({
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
  const again = allocateSandbox({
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

test('allocateSandbox rejects a duplicate allocation for the same repository and slice', (t) => {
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
  allocateSandbox(args);
  assertSliceError(() => allocateSandbox(args), /already exists/i, 'SANDBOX_ALLOCATION_EXISTS');
  assert.equal(Object.keys(readAllocations(stateHome).allocations).length, 1);
  assert.equal(fs.existsSync(path.join(stateHome, 'allocations.lock')), false);
});

test('two slices get distinct IPs and disjoint ports; release is per-slice and idempotent', (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);
  const deps = freeDeps();

  const alpha = allocateSandbox({
    mainRoot,
    sliceId: 'alpha',
    branch: 'feat/alpha',
    config: makeConfig(),
    logicalPorts: [5432, 8080],
    stateHome,
    deps,
  });
  const beta = allocateSandbox({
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

test('releaseSandboxAllocation frees registry coordinates for a later allocation', (t) => {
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

  const first = allocateSandbox(args);
  releaseSandboxAllocation({ mainRoot, sliceId: 'rollback-slice', stateHome });
  assert.deepEqual(readAllocations(stateHome), { schemaVersion: 1, allocations: {} });

  const second = allocateSandbox(args);
  assert.equal(second.ip, first.ip);
  assert.deepEqual(second.portMap, first.portMap);
});

test('allocateSandbox skips IPs and ports already held in the global registry', (t) => {
  const mainRoot = makeMainRoot(t);
  const baselineHome = makeStateHome(t);
  const baseline = allocateSandbox({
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

  const record = allocateSandbox({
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

test('allocateSandbox uses injected probes and fails with SliceError on exhaustion', (t) => {
  const mainRoot = makeMainRoot(t);
  const stateHome = makeStateHome(t);

  let ipCalls = 0;
  let portCalls = 0;
  const record = allocateSandbox({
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
  assertSliceError(
    () =>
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
  assertSliceError(
    () =>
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

test('startSandbox runs compose up -d and updates stack status on success', () => {
  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    return { status: 0, stdout: '', stderr: '' };
  };
  const record = makeRecord({ stackStatus: 'starting' });

  const updated = startSandbox({
    sandboxRecord: record,
    config: makeConfig(),
    worktreePath: 'C:\\repo\\.worktrees\\slice-one',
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
  assert.equal(args[args.indexOf('--cd') + 1], 'C:\\repo\\.worktrees\\slice-one');
});

test('startSandbox surfaces compose failures and spawn errors with stderr context', () => {
  const record = makeRecord({ stackStatus: 'starting' });

  assertSliceError(
    () =>
      startSandbox({
        sandboxRecord: record,
        config: makeConfig(),
        worktreePath: 'C:\\repo\\wt',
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
        worktreePath: 'C:\\repo\\wt',
        deps: {
          spawn: () => ({ error: new Error('spawn wsl ENOENT'), status: null }),
        },
      }),
    /ENOENT/,
    'SANDBOX_SPAWN_FAILED',
  );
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

test('allocateSandbox stores derivedComposeFile when provided and omits it otherwise', (t) => {
  const mainRoot = makeMainRoot(t);
  const derivedComposeFile = 'infra/.sowa-compose.generated.yml';
  const record = allocateSandbox({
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

  const plain = allocateSandbox({
    mainRoot,
    sliceId: 'plain-slice',
    branch: 'feat/plain-slice',
    config: makeConfig(),
    logicalPorts: [5432],
    stateHome: makeStateHome(t),
    deps: freeDeps(),
  });
  assert.equal(Object.hasOwn(plain, 'derivedComposeFile'), false);

  const explicitUndefined = allocateSandbox({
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

test('startSandbox, waitForHealth, and stopSandbox pass the derived compose path from the record', () => {
  const derivedComposeFile = 'infra/.sowa-compose.generated.yml';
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
    worktreePath: 'C:\\repo\\wt',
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
    worktreePath: 'C:\\repo\\wt',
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
    worktreePath: 'C:\\repo\\wt',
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
    worktreePath: 'C:\\repo\\wt',
    mode: 'containers',
    deps: { spawn },
  });
  assert.equal(stoppedContainers.stackStatus, 'stopped');
  assert.equal(calls.length, 4);
  assert.equal(calls[3].args[calls[3].args.indexOf('-f') + 1], derivedComposeFile);
  assert.equal(calls[3].args.includes('-v'), false);
});
