import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { SliceError } from './errors.mjs';
import { analyzeComposeServices, evaluateComposeImagePolicy } from './compose.mjs';
import { composeProjectName, repoHash } from './config.mjs';
import { readAllocations, withGlobalAllocationLock, writeAllocations } from './state.mjs';

const SLICE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;
const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const LOGICAL_PORT_PATTERN = /^[1-9][0-9]{0,4}$/;
const IP_OCTET_START = 2;
const IP_SPACE_SIZE = 254;
const PORT_RANGE_START = 10000;
const PORT_RANGE_END = 65535;
const PORT_RANGE_SIZE = PORT_RANGE_END - PORT_RANGE_START + 1;
const HEALTH_POLL_INTERVAL_MS = 500;
const MAX_BUFFER = 16 * 1024 * 1024;
const WINDOWS_PORT_PROBE_TIMEOUT_MS = 5000;
const WSL_PORT_PROBE_TIMEOUT_MS = 10000;
const ALLOCATION_COMMIT_ATTEMPTS = 5;
const DEFAULT_COMPOSE_FILE = 'docker-compose.yml';
const DEFAULT_HEALTH_TIMEOUT = 60;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/;

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const assertString = (value, message, code = 'SANDBOX_INVALID_ARGS', details) => {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError(message, { code, details });
  }
  return value;
};

const assertMainRoot = (mainRoot) =>
  assertString(mainRoot, 'A repository root path is required', 'SANDBOX_INVALID_ARGS', {
    mainRoot,
  });

const assertSliceId = (sliceId) => {
  if (typeof sliceId !== 'string' || !SLICE_ID_PATTERN.test(sliceId)) {
    throw new SliceError(`Invalid slice id "${String(sliceId)}"`, {
      code: 'INVALID_SLICE_ID',
      details: { sliceId },
    });
  }
  return sliceId;
};

const assertStateHome = (stateHome) =>
  assertString(stateHome, 'stateHome must be a non-empty path', 'SANDBOX_INVALID_ARGS', {
    stateHome,
  });

const assertRepoRelativePath = (value, { name, code, details }) => {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.includes('\0') ||
    value.includes('\r') ||
    value.includes('\n') ||
    value.includes('\\') ||
    value.startsWith('/') ||
    /^[A-Za-z]:/.test(value) ||
    value.split('/').some((segment) => segment.length === 0 || segment === '..')
  ) {
    throw new SliceError(`${name} must be a repo-relative POSIX path`, {
      code,
      details,
    });
  }
  return value;
};

const getSandboxConfig = (config, fnName) => {
  if (!isPlainObject(config)) {
    throw new SliceError(`${fnName} requires a configuration object`, {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const sandbox = Object.prototype.hasOwnProperty.call(config, 'sandbox')
    ? config.sandbox
    : config;
  if (!isPlainObject(sandbox)) {
    throw new SliceError(`${fnName} requires a sandbox configuration object`, {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  return sandbox;
};

const readWslDistro = (sandbox) => {
  const value = sandbox.wslDistro;
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.includes('\0') ||
    /[\r\n]/.test(value)
  ) {
    throw new SliceError('sandbox.wslDistro must be a non-empty string or null', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return value;
};

const readPreStart = (sandbox) => {
  const value = sandbox.preStart;
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    CONTROL_CHARACTER_PATTERN.test(value)
  ) {
    throw new SliceError('sandbox.preStart must be a non-empty single-line string or null', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return value;
};

const readAllowMutableImages = (sandbox) => {
  const value = sandbox.allowMutableImages;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new SliceError('sandbox.allowMutableImages must be a boolean', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return value;
};

const readComposeFile = (sandbox) => {
  const value =
    sandbox.composeFile === undefined ? DEFAULT_COMPOSE_FILE : sandbox.composeFile;
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError('sandbox.composeFile must be a non-empty path', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return value;
};

const readHealthService = (sandbox) => {
  const value = sandbox.healthService;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new SliceError('sandbox.healthService must be a non-empty string or null', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return value;
};

const normalizeDeps = (deps) => {
  if (deps === undefined || deps === null) return {};
  if (!isPlainObject(deps)) {
    throw new SliceError('Sandbox dependencies must be an object', {
      code: 'SANDBOX_INVALID_DEPS',
    });
  }
  for (const key of ['spawn', 'probePort', 'probeIp', 'sleep', 'now']) {
    if (deps[key] !== undefined && typeof deps[key] !== 'function') {
      throw new SliceError(`Sandbox dependency "${key}" must be a function`, {
        code: 'SANDBOX_INVALID_DEPS',
        details: { key },
      });
    }
  }
  return deps;
};

const sleepSync = (ms) => {
  if (!(ms > 0)) return;
  const view = new Int32Array(new SharedArrayBuffer(4));
  try {
    Atomics.wait(view, 0, 0, ms);
  } catch {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      // Busy wait fallback when Atomics.wait is unavailable.
    }
  }
};

const defaultSpawn = (command, args, options = {}) =>
  spawnSync(command, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
    ...options,
  });

const invokeSpawn = (spawnFn, command, args, context) => {
  let result;
  try {
    result = spawnFn(command, args, { encoding: 'utf8', windowsHide: true });
  } catch (err) {
    if (err instanceof SliceError) throw err;
    throw new SliceError(`${context} failed to run ${command}: ${err.message}`, {
      code: 'SANDBOX_SPAWN_FAILED',
      details: { command, args, error: err.message },
    });
  }
  if (result === null || typeof result !== 'object') {
    throw new SliceError(`${context} returned an invalid spawn result`, {
      code: 'SANDBOX_SPAWN_FAILED',
      details: { command, args },
    });
  }
  if (result.error) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new SliceError(`${context} failed to run ${command}: ${message}`, {
      code: 'SANDBOX_SPAWN_FAILED',
      details: { command, args, error: message },
    });
  }
  return {
    status: result.status,
    stdout: result.stdout === undefined || result.stdout === null ? '' : String(result.stdout),
    stderr: result.stderr === undefined || result.stderr === null ? '' : String(result.stderr),
  };
};

const failureDetail = (result) => (result.stderr || result.stdout || '').trim();

const executeCompose = ({
  sandboxRecord,
  config,
  worktreePath,
  composeArgs,
  deps,
  context,
  failureCode,
}) => {
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError(`${context} requires a sandbox record`, {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const options = normalizeDeps(deps);
  const spawnFn = options.spawn ?? defaultSpawn;
  const { command, args } = buildComposeCommand({
    sandboxRecord,
    config,
    worktreePath,
    projectName: sandboxRecord.projectName,
    portMap: sandboxRecord.portMap,
    composeArgs,
  });
  const result = invokeSpawn(spawnFn, command, args, context);
  if (result.status !== 0) {
    const detail = failureDetail(result);
    throw new SliceError(
      `${context} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`,
      {
        code: failureCode,
        details: {
          command,
          args,
          status: result.status,
          stdout: result.stdout,
          stderr: result.stderr,
          projectName: sandboxRecord.projectName,
          sliceId: sandboxRecord.sliceId,
        },
      },
    );
  }
  return result;
};

export const probeWindowsPortFree = (port) =>
  new Promise((resolve) => {
    const server = net.createServer();
    let settled = false;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!server.listening) {
        resolve(free);
        return;
      }
      server.close(() => resolve(free));
    };
    const timer = setTimeout(() => finish(false), WINDOWS_PORT_PROBE_TIMEOUT_MS);
    server.once('error', () => finish(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      if (settled) {
        server.close();
        return;
      }
      finish(true);
    });
  });

export const probeWslPortFree = (port, wslDistro, options = {}) => {
  const spawnFn = options.spawn ?? spawn;
  const timeoutMs = options.timeoutMs ?? WSL_PORT_PROBE_TIMEOUT_MS;
  const script =
    "import socket,sys;s=socket.socket();s.bind(('127.0.0.1',int(sys.argv[1])));s.close()";
  const args = [];
  if (wslDistro) args.push('-d', wslDistro);
  args.push('-e', 'python3', '-c', script, String(port));
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let child = null;
    const finish = (free) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve(free);
    };
    try {
      child = spawnFn('wsl', args, { stdio: 'ignore', windowsHide: true });
    } catch {
      finish(false);
      return;
    }
    if (!child || typeof child.once !== 'function') {
      finish(false);
      return;
    }
    timer = setTimeout(() => {
      try {
        if (typeof child.kill === 'function') child.kill();
      } catch {
        // Best-effort termination of a timed-out probe.
      }
      finish(false);
    }, timeoutMs);
    child.once('error', () => finish(false));
    child.once('exit', (code) => finish(code === 0));
  });
};

export const createDefaultProbePort = (wslDistro, deps = {}) => {
  const probeWindows = deps.probeWindows ?? probeWindowsPortFree;
  const probeWsl = deps.probeWsl ?? ((port) => probeWslPortFree(port, wslDistro, deps));
  return async (port) => {
    if (!(await probeWindows(port))) return false;
    return Boolean(await probeWsl(port));
  };
};

export function buildManagedComposeEnv({ projectName, portMap } = {}) {
  if (typeof projectName !== 'string' || !PROJECT_NAME_PATTERN.test(projectName)) {
    throw new SliceError(`Invalid compose project name "${String(projectName)}"`, {
      code: 'SANDBOX_INVALID_PROJECT_NAME',
      details: { projectName },
    });
  }
  if (!isPlainObject(portMap)) {
    throw new SliceError('portMap must be an object mapping logical ports to host ports', {
      code: 'SANDBOX_INVALID_PORT_MAP',
    });
  }

  const logicalPorts = Object.keys(portMap)
    .map((key) => {
      if (!LOGICAL_PORT_PATTERN.test(key)) {
        throw new SliceError(`Invalid logical port key "${key}"`, {
          code: 'SANDBOX_INVALID_PORT_MAP',
          details: { key },
        });
      }
      const value = Number(key);
      if (value < 1 || value > 65535) {
        throw new SliceError(`Logical port ${value} is outside 1..65535`, {
          code: 'SANDBOX_INVALID_PORT_MAP',
          details: { key },
        });
      }
      return value;
    })
    .sort((a, b) => a - b);

  const managed = { COMPOSE_PROJECT_NAME: projectName };
  for (const logicalPort of logicalPorts) {
    const hostPort = portMap[String(logicalPort)];
    if (!Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) {
      throw new SliceError(
        `Invalid host port for logical port ${logicalPort}; expected integer 1..65535`,
        {
          code: 'SANDBOX_INVALID_PORT_MAP',
          details: { logicalPort, hostPort },
        },
      );
    }
    managed[`SOWA_HOST_PORT_${logicalPort}`] = String(hostPort);
  }
  return managed;
}

export function wslPath(winPath) {
  if (typeof winPath !== 'string' || winPath.length === 0 || winPath.includes('\0')) {
    throw new SliceError('wslPath requires a Windows drive path', {
      code: 'SANDBOX_INVALID_PATH',
      details: { path: winPath },
    });
  }
  if (!/^[A-Za-z]:[\\/]/.test(winPath)) {
    throw new SliceError(`Path "${winPath}" must be an absolute Windows drive path`, {
      code: 'SANDBOX_INVALID_PATH',
      details: { path: winPath },
    });
  }
  const normalized = path.win32.normalize(winPath);
  const drive = normalized[0].toLowerCase();
  const rest = normalized.slice(2).replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}${rest}` : `/mnt/${drive}`;
}

const resolveComposeFile = ({ sandboxRecord, sandbox }) => {
  if (sandboxRecord !== undefined && sandboxRecord !== null) {
    if (!isPlainObject(sandboxRecord)) {
      throw new SliceError('sandboxRecord must be an object', {
        code: 'SANDBOX_INVALID_RECORD',
      });
    }
    if (sandboxRecord.derivedComposeFile !== undefined) {
      return {
        composeFile: assertRepoRelativePath(sandboxRecord.derivedComposeFile, {
          name: 'sandboxRecord.derivedComposeFile',
          code: 'SANDBOX_INVALID_RECORD',
          details: { field: 'derivedComposeFile' },
        }),
        source: 'record',
      };
    }
    if (sandboxRecord.composeFile !== undefined) {
      return {
        composeFile: assertRepoRelativePath(sandboxRecord.composeFile, {
          name: 'sandboxRecord.composeFile',
          code: 'SANDBOX_INVALID_RECORD',
          details: { field: 'composeFile' },
        }),
        source: 'record',
      };
    }
  }
  return { composeFile: readComposeFile(sandbox), source: 'config' };
};

export function buildComposeCommand({
  sandboxRecord,
  config,
  worktreePath,
  projectName,
  portMap,
  composeArgs,
} = {}) {
  const sandbox = getSandboxConfig(config, 'buildComposeCommand');
  const wslDistro = readWslDistro(sandbox);
  const { composeFile } = resolveComposeFile({ sandboxRecord, sandbox });
  const managed = buildManagedComposeEnv({ projectName, portMap });
  assertString(worktreePath, 'buildComposeCommand requires a worktree path');

  let extraArgs = [];
  if (composeArgs !== undefined) {
    if (!Array.isArray(composeArgs) || composeArgs.some((arg) => typeof arg !== 'string')) {
      throw new SliceError('composeArgs must be an array of strings', {
        code: 'SANDBOX_INVALID_ARGS',
      });
    }
    extraArgs = [...composeArgs];
  }

  const args = [];
  if (wslDistro !== null) args.push('-d', wslDistro);
  args.push('--cd', worktreePath, '--', 'env', '-u', 'LOOPBACK_IP');
  for (const [key, value] of Object.entries(managed)) {
    args.push(`${key}=${value}`);
  }
  args.push('podman', 'compose', '-p', projectName, '-f', composeFile, ...extraArgs);
  return { command: 'wsl', args };
}

const parseProbeServiceLines = (stdout) => {
  const unique = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) unique.add(trimmed);
  }
  return [...unique].sort();
};

const runProbeSpawn = ({ spawnFn, command, args, context, details }) => {
  let result;
  try {
    result = spawnFn(command, args, { encoding: 'utf8', windowsHide: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new SliceError(`${context}: ${message}`, {
      code: 'SANDBOX_STACK_PROBE_FAILED',
      details: { ...details, command, args, error: message },
    });
  }
  if (result === null || typeof result !== 'object') {
    throw new SliceError(`${context}: invalid spawn result`, {
      code: 'SANDBOX_STACK_PROBE_FAILED',
      details: { ...details, command, args },
    });
  }
  if (result.error) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new SliceError(`${context}: ${message}`, {
      code: 'SANDBOX_STACK_PROBE_FAILED',
      details: { ...details, command, args, error: message },
    });
  }
  const stdout = result.stdout === undefined || result.stdout === null ? '' : String(result.stdout);
  const stderr = result.stderr === undefined || result.stderr === null ? '' : String(result.stderr);
  if (result.status !== 0) {
    const detail = (stderr || stdout || '').trim();
    throw new SliceError(`${context} with exit code ${result.status}${detail ? `: ${detail}` : ''}`, {
      code: 'SANDBOX_STACK_PROBE_FAILED',
      details: {
        ...details,
        command,
        args,
        status: result.status,
        stdout,
        stderr,
      },
    });
  }
  return { status: result.status, stdout, stderr };
};

export function probeSandboxStack({ sandboxRecord, config, worktreePath, deps } = {}) {
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError('probeSandboxStack requires a sandbox record', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const sandbox = getSandboxConfig(config, 'probeSandboxStack');
  const options = normalizeDeps(deps);
  const spawnFn = options.spawn ?? defaultSpawn;
  const sliceId = sandboxRecord.sliceId ?? '';
  const projectName = sandboxRecord.projectName;

  const expectedQuery = buildComposeCommand({
    sandboxRecord,
    config,
    worktreePath,
    projectName,
    portMap: sandboxRecord.portMap,
    composeArgs: ['config', '--services'],
  });
  const expectedDetails = {
    sliceId,
    projectName,
    stage: 'expected_services',
  };
  const expectedContext = `Sandbox stack probe for slice "${sliceId}" failed during expected_services`;
  const expectedResult = runProbeSpawn({
    spawnFn,
    command: expectedQuery.command,
    args: expectedQuery.args,
    context: expectedContext,
    details: expectedDetails,
  });
  const expectedServices = parseProbeServiceLines(expectedResult.stdout);
  if (expectedServices.length === 0) {
    throw new SliceError(`${expectedContext}: no expected services reported`, {
      code: 'SANDBOX_STACK_PROBE_FAILED',
      details: {
        ...expectedDetails,
        command: expectedQuery.command,
        args: expectedQuery.args,
        status: expectedResult.status,
        stdout: expectedResult.stdout,
        stderr: expectedResult.stderr,
      },
    });
  }

  const wslDistro = readWslDistro(sandbox);
  const runningArgs = [];
  if (wslDistro !== null) runningArgs.push('-d', wslDistro);
  runningArgs.push(
    '--',
    'podman',
    'ps',
    '--filter',
    `label=io.podman.compose.project=${projectName}`,
    '--filter',
    'status=running',
    '--format',
    '{{ index .Labels "com.docker.compose.service"}}',
  );
  const runningResult = runProbeSpawn({
    spawnFn,
    command: 'wsl',
    args: runningArgs,
    context: `Sandbox stack probe for slice "${sliceId}" failed during running_services`,
    details: {
      sliceId,
      projectName,
      stage: 'running_services',
    },
  });
  const runningServices = parseProbeServiceLines(runningResult.stdout);
  const runningSet = new Set(runningServices);
  return {
    running:
      expectedServices.length > 0 &&
      expectedServices.every((service) => runningSet.has(service)),
    expectedServices,
    runningServices,
  };
}

const allocationKey = (mainRoot, sliceId) => `${repoHash(mainRoot)}:${sliceId}`;

const normalizeLogicalPorts = (logicalPorts) => {
  if (!Array.isArray(logicalPorts)) {
    throw new SliceError('logicalPorts must be an array', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const unique = new Set();
  for (const port of logicalPorts) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SliceError(`Invalid logical port "${String(port)}"; expected integer 1..65535`, {
        code: 'SANDBOX_INVALID_ARGS',
        details: { port },
      });
    }
    unique.add(port);
  }
  return [...unique].sort((a, b) => a - b);
};

const collectUsedIps = (allocations) => {
  const used = new Set();
  for (const entry of Object.values(allocations)) {
    if (!isPlainObject(entry)) continue;
    if (typeof entry.ip === 'string' && entry.ip.trim().length > 0) {
      used.add(entry.ip.trim());
    }
  }
  return used;
};

const collectUsedPorts = (allocations) => {
  const used = new Set();
  const add = (value) => {
    const port = typeof value === 'number' ? value : Number(value);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) used.add(port);
  };
  for (const entry of Object.values(allocations)) {
    if (!isPlainObject(entry)) continue;
    for (const field of ['ports', 'portMap']) {
      const value = entry[field];
      if (isPlainObject(value)) {
        for (const port of Object.values(value)) add(port);
      } else if (Array.isArray(value)) {
        for (const port of value) add(port);
      }
    }
  }
  return used;
};

const callProbe = async (probe, args, message, details) => {
  try {
    return Boolean(await probe(...args));
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    throw new SliceError(`${message}: ${error}`, {
      code: 'SANDBOX_PROBE_FAILED',
      details: { ...details, error },
    });
  }
};

const deriveIpOffset = (sliceId) => {
  const digest = crypto.createHash('sha256').update(sliceId).digest();
  return digest.readUInt32BE(0) % IP_SPACE_SIZE;
};

const selectIp = async ({ sliceId, usedIps, probeIp }) => {
  const start = deriveIpOffset(sliceId);
  for (let index = 0; index < IP_SPACE_SIZE; index += 1) {
    const octet = IP_OCTET_START + ((start + index) % IP_SPACE_SIZE);
    const candidate = `127.0.0.${octet}`;
    if (usedIps.has(candidate)) continue;
    if (
      !(await callProbe(probeIp, [candidate, sliceId], 'Loopback IP probe failed', {
        ip: candidate,
        sliceId,
      }))
    ) {
      continue;
    }
    return candidate;
  }
  throw new SliceError('No free loopback IP address available in 127.0.0.2..127.0.0.255', {
    code: 'SANDBOX_IP_EXHAUSTED',
    details: { sliceId },
  });
};

const derivePortOffset = (sliceId, logicalPort) => {
  const digest = crypto
    .createHash('sha256')
    .update(`${sliceId}:${logicalPort}`)
    .digest();
  return digest.readUInt32BE(0) % PORT_RANGE_SIZE;
};

const selectPort = async ({ sliceId, logicalPort, usedPorts, probePort }) => {
  const start = derivePortOffset(sliceId, logicalPort);
  for (let index = 0; index < PORT_RANGE_SIZE; index += 1) {
    const port = PORT_RANGE_START + ((start + index) % PORT_RANGE_SIZE);
    if (usedPorts.has(port)) continue;
    if (
      !(await callProbe(probePort, [port, { sliceId, logicalPort }], 'TCP port probe failed', {
        port,
        sliceId,
        logicalPort,
      }))
    ) {
      continue;
    }
    return port;
  }
  throw new SliceError(
    `No free TCP host port available for logical port ${logicalPort} of slice "${sliceId}"`,
    {
      code: 'SANDBOX_PORT_EXHAUSTED',
      details: { sliceId, logicalPort },
    },
  );
};

const toIsoTimestamp = (value) => {
  let date = null;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value);
  } else if (typeof value === 'string') {
    date = new Date(value);
  }
  if (!date || Number.isNaN(date.getTime())) {
    throw new SliceError('Clock function returned an invalid timestamp', {
      code: 'SANDBOX_INVALID_CLOCK',
    });
  }
  return date.toISOString();
};

const allocationExistsError = ({ sliceId, projectName }) =>
  new SliceError(`Sandbox allocation already exists for slice "${sliceId}"`, {
    code: 'SANDBOX_ALLOCATION_EXISTS',
    details: { sliceId, projectName },
  });

const selectAllocationCoordinates = async ({
  sliceId,
  allocations,
  ports,
  probeIp,
  probePort,
}) => {
  const usedIps = collectUsedIps(allocations);
  const usedPorts = collectUsedPorts(allocations);
  const ip = await selectIp({ sliceId, usedIps, probeIp });
  const portMap = {};
  for (const logicalPort of ports) {
    const hostPort = await selectPort({ sliceId, logicalPort, usedPorts, probePort });
    usedPorts.add(hostPort);
    portMap[String(logicalPort)] = hostPort;
  }
  return { ip, portMap };
};

export function allocateSandbox({
  mainRoot,
  sliceId,
  branch,
  config,
  logicalPorts,
  stateHome,
  deps,
  derivedComposeFile,
} = {}) {
  assertMainRoot(mainRoot);
  assertSliceId(sliceId);
  assertString(branch, 'allocateSandbox requires a branch name', 'SANDBOX_INVALID_ARGS', {
    branch,
  });
  assertStateHome(stateHome);
  const sandbox = getSandboxConfig(config, 'allocateSandbox');
  if (sandbox.enabled === false) {
    throw new SliceError('Sandbox is disabled; cannot allocate a sandbox', {
      code: 'SANDBOX_DISABLED',
    });
  }
  const composeFile = readComposeFile(sandbox);
  const wslDistro = readWslDistro(sandbox);
  const resolvedDerivedComposeFile =
    derivedComposeFile === undefined
      ? null
      : assertRepoRelativePath(derivedComposeFile, {
          name: 'derivedComposeFile',
          code: 'SANDBOX_INVALID_ARGS',
          details: { field: 'derivedComposeFile' },
        });
  const ports = normalizeLogicalPorts(logicalPorts);
  const projectName = composeProjectName(sliceId, mainRoot);
  const key = allocationKey(mainRoot, sliceId);
  const options = normalizeDeps(deps);
  const probeIp = options.probeIp ?? (() => true);
  const probePort = options.probePort ?? createDefaultProbePort(wslDistro);
  const nowFn = options.now ?? Date.now;

  return (async () => {
    for (let attempt = 1; attempt <= ALLOCATION_COMMIT_ATTEMPTS; attempt += 1) {
      const snapshot = readAllocations(stateHome);
      const snapshotAllocations = isPlainObject(snapshot.allocations)
        ? snapshot.allocations
        : {};
      if (Object.prototype.hasOwnProperty.call(snapshotAllocations, key)) {
        throw allocationExistsError({ sliceId, projectName });
      }
      const { ip, portMap } = await selectAllocationCoordinates({
        sliceId,
        allocations: snapshotAllocations,
        ports,
        probeIp,
        probePort,
      });

      const committed = await withGlobalAllocationLock(
        stateHome,
        () => {
          const registry = readAllocations(stateHome);
          const allocations = isPlainObject(registry.allocations) ? registry.allocations : {};
          if (Object.prototype.hasOwnProperty.call(allocations, key)) {
            throw allocationExistsError({ sliceId, projectName });
          }
          const usedIps = collectUsedIps(allocations);
          const usedPorts = collectUsedPorts(allocations);
          const conflictsIp = usedIps.has(ip);
          const conflictsPort = Object.values(portMap).some((port) => usedPorts.has(port));
          if (conflictsIp || conflictsPort) return null;
          const startedAt = toIsoTimestamp(nowFn());
          const record = {
            schemaVersion: 1,
            sliceId,
            branch,
            projectName,
            ip,
            portMap,
            composeFile,
            ...(resolvedDerivedComposeFile === null
              ? {}
              : { derivedComposeFile: resolvedDerivedComposeFile }),
            stackStatus: 'starting',
            startedAt,
          };
          allocations[key] = {
            projectName,
            sliceId,
            branch,
            mainRoot: path.resolve(mainRoot),
            ip,
            ports: { ...portMap },
            createdAt: startedAt,
          };
          writeAllocations(stateHome, { ...registry, schemaVersion: 1, allocations });
          return record;
        },
        { async: true },
      );
      if (committed !== null) return committed;
    }

    throw new SliceError(
      `Unable to commit sandbox allocation for slice "${sliceId}" after ${ALLOCATION_COMMIT_ATTEMPTS} attempt(s); selected coordinates changed concurrently`,
      {
        code: 'SANDBOX_ALLOCATION_CONFLICT',
        details: { sliceId, projectName, attempts: ALLOCATION_COMMIT_ATTEMPTS },
      },
    );
  })();
}

export function releaseSandboxAllocation({ mainRoot, sliceId, stateHome } = {}) {
  assertMainRoot(mainRoot);
  assertSliceId(sliceId);
  assertStateHome(stateHome);
  const key = allocationKey(mainRoot, sliceId);
  return withGlobalAllocationLock(stateHome, () => {
    const registry = readAllocations(stateHome);
    const allocations = isPlainObject(registry.allocations) ? registry.allocations : {};
    if (!Object.prototype.hasOwnProperty.call(allocations, key)) return false;
    delete allocations[key];
    writeAllocations(stateHome, { ...registry, schemaVersion: 1, allocations });
    return true;
  });
}

const buildHookArgs = ({ sandboxRecord, sandbox, worktreePath, preStart }) => {
  const wslDistro = readWslDistro(sandbox);
  const args = [];
  if (wslDistro !== null) args.push('-d', wslDistro);
  args.push('--cd', worktreePath, '--', 'env', '-u', 'LOOPBACK_IP');
  const managed = buildManagedComposeEnv({
    projectName: sandboxRecord.projectName,
    portMap: sandboxRecord.portMap,
  });
  for (const [key, value] of Object.entries(managed)) {
    args.push(`${key}=${value}`);
  }
  args.push('sh', '-lc', preStart);
  return args;
};

const runPreStartHook = ({ sandboxRecord, command, args, spawnFn }) => {
  const sliceId = sandboxRecord.sliceId ?? '';
  const projectName = sandboxRecord.projectName;
  const baseDetails = { sliceId, projectName, command, args };
  let result;
  try {
    result = spawnFn(command, args, { encoding: 'utf8', windowsHide: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new SliceError(
      `Pre-start hook for slice "${sliceId}" failed to run ${command}: ${message}`,
      {
        code: 'SANDBOX_PRE_START_FAILED',
        details: { ...baseDetails, error: message },
      },
    );
  }
  if (result === null || typeof result !== 'object') {
    throw new SliceError(
      `Pre-start hook for slice "${sliceId}" returned an invalid spawn result`,
      {
        code: 'SANDBOX_PRE_START_FAILED',
        details: { ...baseDetails, error: 'invalid spawn result' },
      },
    );
  }
  if (result.error) {
    const message = result.error instanceof Error ? result.error.message : String(result.error);
    throw new SliceError(
      `Pre-start hook for slice "${sliceId}" failed to run ${command}: ${message}`,
      {
        code: 'SANDBOX_PRE_START_FAILED',
        details: { ...baseDetails, error: message },
      },
    );
  }
  if (result.status !== 0) {
    const stderr =
      result.stderr === undefined || result.stderr === null ? '' : String(result.stderr);
    const stdout =
      result.stdout === undefined || result.stdout === null ? '' : String(result.stdout);
    let output = (stderr || stdout || '').trim();
    if (output.length > 2000) {
      output = `...[truncated] ${output.slice(-2000)}`;
    }
    throw new SliceError(
      `Pre-start hook for slice "${sliceId}" failed with exit code ${result.status}${output ? `: ${output}` : ''}`,
      {
        code: 'SANDBOX_PRE_START_FAILED',
        details: { ...baseDetails, status: result.status, output },
      },
    );
  }
  return result;
};

const formatPolicyEntry = (entry) =>
  `service "${entry.service}" uses image "${entry.image}" (${entry.reason})`;

const formatPolicyViolationMessage = ({ sliceId, violations }) =>
  `Sandbox image policy violation for slice "${sliceId}": ${violations
    .map(formatPolicyEntry)
    .join('; ')}. Configure sandbox.pre_start, pin each image to a digest (image@sha256:<64 hex> or image@sha512:<128 hex>), or set sandbox.allow_mutable_images: true.`;

const formatPolicyWarning = ({ sliceId, entry }) =>
  `Sandbox image policy warning for slice "${sliceId}": ${formatPolicyEntry(
    entry,
  )}. Configure sandbox.pre_start or pin the image to a digest.`;

export function startSandbox({ sandboxRecord, config, worktreePath, deps, onWarning } = {}) {
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError('startSandbox requires a sandbox record', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const sandbox = getSandboxConfig(config, 'startSandbox');
  const preStart = readPreStart(sandbox);
  const allowMutableImages = readAllowMutableImages(sandbox);
  if (onWarning !== undefined && typeof onWarning !== 'function') {
    throw new SliceError('startSandbox onWarning must be a function', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const options = normalizeDeps(deps);
  const spawnFn = options.spawn ?? defaultSpawn;
  assertString(worktreePath, 'startSandbox requires a worktree path');
  buildManagedComposeEnv({
    projectName: sandboxRecord.projectName,
    portMap: sandboxRecord.portMap,
  });
  const resolvedCompose = resolveComposeFile({ sandboxRecord, sandbox });
  const composeFile =
    resolvedCompose.source === 'config'
      ? assertRepoRelativePath(resolvedCompose.composeFile, {
          name: 'sandbox.composeFile',
          code: 'SANDBOX_INVALID_CONFIG',
          details: { field: 'composeFile' },
        })
      : resolvedCompose.composeFile;

  const sliceId = sandboxRecord.sliceId ?? '';
  const { services } = analyzeComposeServices({ root: worktreePath, composeFile });
  const policy = evaluateComposeImagePolicy({
    services,
    hasPreStartHook: preStart !== null,
    allowMutableImages,
  });
  if (policy.violations.length > 0) {
    throw new SliceError(
      formatPolicyViolationMessage({ sliceId, violations: policy.violations }),
      {
        code: 'SANDBOX_IMAGE_POLICY_VIOLATION',
        details: {
          sliceId,
          projectName: sandboxRecord.projectName,
          composeFile,
          violations: policy.violations,
        },
      },
    );
  }
  for (const entry of policy.warnings) {
    const warning = formatPolicyWarning({ sliceId, entry });
    if (onWarning !== undefined) {
      onWarning(warning);
    } else {
      console.warn(`Warning: ${warning}`);
    }
  }
  if (preStart !== null) {
    const args = buildHookArgs({ sandboxRecord, sandbox, worktreePath, preStart });
    runPreStartHook({ sandboxRecord, command: 'wsl', args, spawnFn });
    executeCompose({
      sandboxRecord,
      config,
      worktreePath,
      composeArgs: ['down'],
      deps,
      context: `Resetting sandbox stack for slice "${sandboxRecord.sliceId ?? ''}"`,
      failureCode: 'SANDBOX_START_FAILED',
    });
  }
  executeCompose({
    sandboxRecord,
    config,
    worktreePath,
    composeArgs: ['up', '-d'],
    deps,
    context: `Starting sandbox stack for slice "${sandboxRecord.sliceId ?? ''}"`,
    failureCode: 'SANDBOX_START_FAILED',
  });
  return { ...sandboxRecord, stackStatus: 'running' };
}

const resolveHealthTimeoutMs = (sandbox, options) => {
  if (options.timeoutMs !== undefined) {
    if (
      typeof options.timeoutMs !== 'number' ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs < 0
    ) {
      throw new SliceError('Sandbox dependency "timeoutMs" must be a non-negative number', {
        code: 'SANDBOX_INVALID_DEPS',
        details: { timeoutMs: options.timeoutMs },
      });
    }
    return options.timeoutMs;
  }
  const seconds =
    sandbox.healthTimeout === undefined ? DEFAULT_HEALTH_TIMEOUT : sandbox.healthTimeout;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new SliceError('sandbox.healthTimeout must be a positive number of seconds', {
      code: 'SANDBOX_INVALID_CONFIG',
    });
  }
  return seconds * 1000;
};

export function waitForHealth({ sandboxRecord, config, worktreePath, deps } = {}) {
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError('waitForHealth requires a sandbox record', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  const sandbox = getSandboxConfig(config, 'waitForHealth');
  const healthService = readHealthService(sandbox);
  if (healthService === null) return sandboxRecord;

  const options = normalizeDeps(deps);
  const spawnFn = options.spawn ?? defaultSpawn;
  const sleepFn = options.sleep ?? sleepSync;
  const nowFn = options.now ?? Date.now;
  const timeoutMs = resolveHealthTimeoutMs(sandbox, options);
  const branch = typeof sandboxRecord.branch === 'string' ? sandboxRecord.branch : '';
  const serviceLabel = `service "${healthService}" for branch "${branch}"`;
  const { command, args } = buildComposeCommand({
    sandboxRecord,
    config,
    worktreePath,
    projectName: sandboxRecord.projectName,
    portMap: sandboxRecord.portMap,
    composeArgs: ['ps', '--format', 'json', healthService],
  });

  const readNow = () => {
    const value = nowFn();
    if (value instanceof Date) return value.getTime();
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new SliceError('Clock function returned an invalid time value', {
        code: 'SANDBOX_INVALID_CLOCK',
      });
    }
    return value;
  };

  const startedAt = readNow();
  let virtualElapsed = 0;
  for (;;) {
    const context = `Health check for ${serviceLabel}`;
    const result = invokeSpawn(spawnFn, command, args, context);
    if (result.status !== 0) {
      const detail = failureDetail(result);
      throw new SliceError(
        `${context} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`,
        {
          code: 'SANDBOX_HEALTH_CHECK_FAILED',
          details: {
            service: healthService,
            branch,
            command,
            args,
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
          },
        },
      );
    }
    if (/\bhealthy\b/i.test(result.stdout)) return sandboxRecord;

    const elapsed = Math.max(readNow() - startedAt, virtualElapsed);
    if (elapsed >= timeoutMs) break;
    const waitMs = Math.min(HEALTH_POLL_INTERVAL_MS, timeoutMs - elapsed);
    sleepFn(waitMs);
    virtualElapsed += waitMs;
  }

  throw new SliceError(
    `Timed out after ${timeoutMs}ms waiting for ${serviceLabel} to become healthy`,
    {
      code: 'SANDBOX_HEALTH_TIMEOUT',
      details: { service: healthService, branch, timeoutMs },
    },
  );
}

export function stopSandbox({ sandboxRecord, config, worktreePath, mode, deps } = {}) {
  if (!isPlainObject(sandboxRecord)) {
    throw new SliceError('stopSandbox requires a sandbox record', {
      code: 'SANDBOX_INVALID_ARGS',
    });
  }
  if (mode !== 'volumes' && mode !== 'containers') {
    throw new SliceError('stopSandbox mode must be "volumes" or "containers"', {
      code: 'SANDBOX_INVALID_MODE',
      details: { mode },
    });
  }
  const composeArgs = mode === 'volumes' ? ['down', '-v'] : ['down'];
  executeCompose({
    sandboxRecord,
    config,
    worktreePath,
    composeArgs,
    deps,
    context: `Stopping sandbox stack for slice "${sandboxRecord.sliceId ?? ''}"`,
    failureCode: 'SANDBOX_STOP_FAILED',
  });
  return {
    ...sandboxRecord,
    stackStatus: mode === 'volumes' ? 'destroyed' : 'stopped',
  };
}
